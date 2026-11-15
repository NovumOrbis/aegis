/**
 * F8 — worker tool ledger (record and display only).
 *
 * Exercises the real pieces with synthetic data only (no provider, no real
 * `claude`): the stream-json transcript parser, the CLI argv, the production
 * executor through a fake `claude` binary on the explicit `bin` seam, the
 * governed runtime writing `tool_activity` into the HMAC chain, and the pure
 * projection. Execution authority must be unchanged: a call outside the
 * envelope is displayed, never acted on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { execFileSync } from "child_process";
import { join } from "path";
import {
  StreamTranscriptCollector,
  parseClaudeStreamTranscript,
  projectToolActivity,
  toolActivityRecord,
  TOOL_ACTIVITY_MAX_CALLS,
} from "./tool-activity.js";
import { buildClaudeCliArgs, claudeCliToolEnvelope, makeClaudeCliExecutor } from "./subagent-bridge.js";
import { contextForProject } from "./project-context.js";
import { AuditLog } from "./audit-log.js";
import { createRun, getRun } from "./run-store.js";
import { startRun, type OrchestrationRuntimeOptions } from "./orchestration-runtime.js";
import type { DAGPlan } from "./decomposer.js";
import { boundTestContext } from "./test-support/test-target.js";
import { buildDashboardState, buildInvocationIndex } from "./dashboard-state.js";
/** Correction B: the CLI writes parent_tool_use_id on every assistant/user line (null = main agent). Fixtures do too unless a test is about its absence. */
const withContext = (o: unknown): unknown =>
  o !== null && typeof o === "object" && !Array.isArray(o) && ((o as Record<string, unknown>)["type"] === "assistant" || (o as Record<string, unknown>)["type"] === "user") && !("parent_tool_use_id" in (o as Record<string, unknown>))
    ? { ...(o as Record<string, unknown>), parent_tool_use_id: null } : o;


// ── synthetic transcripts ────────────────────────────────────────────────────
const SECRET_ARG = "do-not-store-this-argument-value";
const line = (o: unknown) => JSON.stringify(withContext(o));
const init = line({ type: "system", subtype: "init", tools: ["Read", "Grep"] });
const use = (id: string, name: string, input: unknown) =>
  line({ type: "assistant", message: { content: [{ type: "text", text: "working" }, { type: "tool_use", id, name, input }] } });
const res = (id: string, isError = false) =>
  line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: SECRET_ARG, ...(isError ? { is_error: true } : {}) }] } });
const final = (result = "Done. Updated src/app.ts and verified the result with detailed evidence for the next step.") =>
  line({ type: "result", subtype: "success", is_error: false, result, usage: { input_tokens: 11, output_tokens: 22 } });
const TRANSCRIPT = [init, use("t1", "Read", { file_path: "src/app.ts", note: SECRET_ARG }), res("t1"),
  use("t2", "Bash", { command: `npm test # ${SECRET_ARG}` }), res("t2", true), use("t3", "Grep", { pattern: "x" }), final()].join("\n");

describe("parseClaudeStreamTranscript", () => {
  it("records each CLI-reported call: tool, input digest, returned/error/no_result; final envelope unchanged", () => {
    const p = parseClaudeStreamTranscript(TRANSCRIPT);
    expect(p.final?.["result"]).toMatch(/^Done\./);
    expect(p.activity.status).toBe("recorded");
    if (p.activity.status !== "recorded") return;
    expect(p.activity.call_count).toBe(3);
    expect(p.activity.calls.map((c) => [c.ordinal, c.tool, c.result])).toEqual([[1, "Read", "ok"], [2, "Bash", "error"], [3, "Grep", "no_result"]]);
    for (const c of p.activity.calls) expect(c.input_sha256).toMatch(/^[0-9a-f]{64}$/);
  });
  it("keeps no tool input or output in clear text", () => {
    const s = JSON.stringify(parseClaudeStreamTranscript(TRANSCRIPT).activity);
    expect(s).not.toContain(SECRET_ARG);
    expect(s).not.toContain("npm test");
    expect(s).not.toContain("src/app.ts");
  });
  it("digests inputs canonically (key order does not matter, values do)", () => {
    const a = parseClaudeStreamTranscript([init, use("a", "Read", { x: 1, y: 2 }), final()].join("\n")).activity;
    const b = parseClaudeStreamTranscript([init, use("a", "Read", { y: 2, x: 1 }), final()].join("\n")).activity;
    const c = parseClaudeStreamTranscript([init, use("a", "Read", { y: 3, x: 1 }), final()].join("\n")).activity;
    if (a.status !== "recorded" || b.status !== "recorded" || c.status !== "recorded") throw new Error("not recorded");
    expect(a.calls[0]!.input_sha256).toBe(b.calls[0]!.input_sha256);
    expect(a.calls[0]!.input_sha256).not.toBe(c.calls[0]!.input_sha256);
  });
  it("a transcript with no tool calls is recorded with zero calls", () => {
    expect(parseClaudeStreamTranscript([init, final()].join("\n")).activity).toEqual({ status: "recorded", call_count: 0, calls: [] });
  });
  const cases: Array<[string, string, string, boolean]> = [
    ["malformed line", [init, "{not json", final()].join("\n"), "unsupported_transcript", true],
    ["non-object line", [init, "[1,2]", final()].join("\n"), "unsupported_transcript", true],
    ["typeless object followed by more lines", [line({ x: 1 }), final()].join("\n"), "unsupported_transcript", false],
    ["typeless object after the init line", [init, line({ x: 1 }), final()].join("\n"), "unsupported_transcript", true],
    ["type not the first key", [init, line({ message: { content: [] }, type: "user" }), final()].join("\n"), "unsupported_transcript", true],
    ["conflicting duplicate type keys", [init, '{"type":"user","type":"result","result":"x"}', final()].join("\n"), "unsupported_transcript", true],
    ["plain text mixed with JSON", [init, "a plain line", final()].join("\n"), "unsupported_transcript", true],
    ["no init line", [use("a", "Read", {}), res("a"), final()].join("\n"), "no_init_line", true],
    ["non-canonical line (duplicate non-type key)", [init, '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"a","name":"Read","name":"Bash","input":{}}]},"parent_tool_use_id":null}', final()].join("\n"), "non_canonical_line", true],
    ["no result line (e.g. killed child)", [init, use("a", "Read", {}), res("a")].join("\n"), "no_result_line", false],
    ["two result lines", [final(), final()].join("\n"), "multiple_result_lines", false],
    ["output after the result", [final(), init].join("\n"), "result_not_last", true],
    ["tool_use without id", [init, line({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read" }] } }), final()].join("\n"), "malformed_tool_use", true],
    ["tool_use without name", [init, line({ type: "assistant", message: { content: [{ type: "tool_use", id: "a" }] } }), final()].join("\n"), "malformed_tool_use", true],
    ["duplicate tool_use id", [init, use("a", "Read", {}), use("a", "Read", {}), final()].join("\n"), "duplicate_tool_use_id", true],
    ["orphan tool_result", [init, res("zz"), final()].join("\n"), "orphan_tool_result", true],
    ["plain-text stdout (no transcript at all)", "just some text", "unsupported_transcript", false],
    ["S1-02: a tool_use line at top level", [init, line({ type: "tool_use", id: "t1", name: "Bash", input: {} }), final()].join("\n"), "unrecognized_tool_block", true],
    ["S1-02: tool blocks in a top-level content", [init, line({ type: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] }), final()].join("\n"), "unsupported_message_container", true],
    ["S1-02: tool blocks in a nested message", [init, line({ type: "assistant", message: { message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } } }), final()].join("\n"), "unsupported_message_container", true],
    ["S1-02: an unknown line type", [init, line({ type: "stream_event", event: {} }), final()].join("\n"), "unrecognized_line_type", true],
    ["S1-02: is_error that is not a boolean", [init, use("a", "Read", {}), line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", is_error: "true" }] } }), final()].join("\n"), "malformed_tool_use", true],
    ["S1-02: a second result for the same call", [init, use("a", "Read", {}), res("a"), res("a", true), final()].join("\n"), "duplicate_tool_result", true],
    ["S2-01: a tool block inside the result line", [init, line({ type: "result", subtype: "success", is_error: false, result: "done", extra: { type: "tool_use", id: "x", name: "Bash", input: {} } })].join("\n"), "unrecognized_tool_block", true],
    ["S2-01: a server_tool_use block in message.content", [init, line({ type: "assistant", message: { content: [{ type: "server_tool_use", id: "s", name: "web_search", input: {} }] } }), final()].join("\n"), "unsupported_message_container", true],
    ["S2-01: an mcp_tool_use block nested elsewhere", [init, line({ type: "assistant", message: { content: [{ type: "text", text: "x", meta: { type: "mcp_tool_use" } }] } }), final()].join("\n"), "unrecognized_tool_block", true],
    ["S3-01: a tool_result on the assistant line of its tool_use", [init, line({ type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: "Read", input: {} }, { type: "tool_result", tool_use_id: "a" }] } }), final()].join("\n"), "unrecognized_tool_block", true],
    ["S3-01: a tool_use on a user line", [init, line({ type: "user", message: { content: [{ type: "tool_use", id: "a", name: "Read", input: {} }] } }), final()].join("\n"), "unrecognized_tool_block", true],
    ["S3-01: a tool_use on a system line", [line({ type: "system", subtype: "init", message: { content: [{ type: "tool_use", id: "a", name: "Read", input: {} }] } }), final()].join("\n"), "unrecognized_tool_block", true],
    ["S3-02: a differently-cased tool type outside content", [init, line({ type: "assistant", message: { content: [] }, extra: { type: "Tool_Use" } }), final()].join("\n"), "unrecognized_tool_block", true],
    ["S3-02: an mcp.tool_call type outside content", [init, line({ type: "assistant", message: { content: [] }, extra: { type: "mcp.tool_call" } }), final()].join("\n"), "unrecognized_tool_block", true],
    ["S4-01: a tool type with an escaped character outside content", [init, '{"type":"assistant","message":{"content":[]},"z":{"type":"\\u0001tool_use"}}', final()].join("\n"), "unrecognized_tool_block", true],
    ["S4-02: a message role that disagrees with the line type", [init, line({ type: "assistant", message: { role: "user", content: [{ type: "tool_use", id: "a", name: "Read", input: {} }] } }), final()].join("\n"), "unrecognized_tool_block", true],
    ["S1-04: a tool name that is not an identifier", [init, use("a", "Bash cat secret", {}), final()].join("\n"), "malformed_tool_use", true],
  ];
  for (const [name, input, reason, hasFinal] of cases) {
    it(`${name} → unavailable (${reason}), never zero calls`, () => {
      const p = parseClaudeStreamTranscript(input);
      expect(p.activity).toEqual({ status: "unavailable", reason });
      expect(p.final !== null).toBe(hasFinal);
    });
  }
  it("more than the call cap → unavailable (too_many_calls)", () => {
    const many = Array.from({ length: TOOL_ACTIVITY_MAX_CALLS + 1 }, (_, i) => use(`id${i}`, "Read", {}));
    expect(parseClaudeStreamTranscript([init, ...many, final()].join("\n")).activity).toEqual({ status: "unavailable", reason: "too_many_calls" });
  });
});

describe("CLI argv and envelope", () => {
  it("workers ask for stream-json --verbose; every other call keeps --output-format json", () => {
    const worker = buildClaudeCliArgs("p", ["Read"], "m", { toolTranscript: true });
    expect(worker.slice(worker.indexOf("--output-format"), worker.indexOf("--output-format") + 3)).toEqual(["--output-format", "stream-json", "--verbose"]);
    const judge = buildClaudeCliArgs("p", [], "m", { jsonSchema: { type: "object" } });
    expect(judge[judge.indexOf("--output-format") + 1]).toBe("json");
    expect(judge).not.toContain("--verbose");
    expect(buildClaudeCliArgs("p", ["Read"], "m")).toEqual(
      buildClaudeCliArgs("p", ["Read"], "m", { toolTranscript: true }).join("\u0000").replace("stream-json\u0000--verbose", "json").split("\u0000"));
  });
  it("the recorded envelope is exactly the argv allow/deny lists", () => {
    const args = buildClaudeCliArgs("p", ["Read", "Grep", "Task"], "m", { toolTranscript: true });
    const env = claudeCliToolEnvelope(["Read", "Grep", "Task"]);
    const pairs = (flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));
    expect(env.allowed_tools).toEqual(pairs("--allowedTools"));
    expect(env.disallowed_tools).toEqual(pairs("--disallowedTools"));
    expect(env.allowed_tools).not.toContain("Task");
  });
});

describe("production executor through a fake claude binary (bin seam, no provider)", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "aegis-f8-fake-claude-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const fake = (stdout: string, code = 0) => {
    const p = join(dir, "claude");
    const data = join(dir, `out-${Math.random().toString(36).slice(2)}.txt`);
    writeFileSync(data, stdout);
    writeFileSync(p, `#!/usr/bin/env node\nconst a=process.argv.slice(2);\nif(${code}===0 && !(a.includes("stream-json")&&a.includes("--verbose"))){process.stdout.write(${JSON.stringify(line({ type: "result", result: "WRONG ARGV" }))});process.exit(0);}\nprocess.stdout.write(require("fs").readFileSync(${JSON.stringify(data)}), () => process.exit(${code}));\n`);
    chmodSync(p, 0o755);
    return makeClaudeCliExecutor({ bin: p });
  };
  it("returns the final result text and usage, plus the recorded ledger", async () => {
    const r = await fake(TRANSCRIPT)("prompt", ["Read", "Grep"], "m", { toolTranscript: true });
    if (typeof r === "string") throw new Error("string");
    expect(r.output).toMatch(/^Done\./);
    expect([r.inputTokens, r.outputTokens]).toEqual([11, 22]);
    expect(r.toolActivity).toMatchObject({ status: "recorded", call_count: 3 });
  });
  it("an is_error final line still throws (output handling unchanged)", async () => {
    await expect(fake([init, line({ type: "result", is_error: true, subtype: "error_max_turns" })].join("\n"))("p", [], "m", { toolTranscript: true }))
      .rejects.toThrow(/error envelope \(error_max_turns\)/);
  });
  it("S1-01: plain-text stdout is never accepted as output in transcript mode", async () => {
    await expect(fake("plain words only")("p", [], "m", { toolTranscript: true })).rejects.toThrow(/unsupported form \(plain_text_only\)/);
    await expect(fake("")("p", [], "m", { toolTranscript: true })).rejects.toThrow(/unsupported form \(empty_output\)/);
  });
  for (const [label, prefix] of [["ANSI", "\u001b[0m"], ["NUL", "\u0000"], ["SSE-style", "data: "], ["replacement char", "\ufffd"]] as const) {
    it(`S1-01: a transcript whose every line has a ${label} prefix fails closed, leaking nothing`, async () => {
      const t = [init, use("t1", "Read", { s: SECRET_ARG }), res("t1"), final()].map((l) => prefix + l).join("\n");
      let err: Error | undefined;
      try { await fake(t)("p", ["Read"], "m", { toolTranscript: true }); } catch (e) { err = e as Error; }
      expect(err?.message).toMatch(/unsupported form/);
      expect(err?.message).not.toContain(SECRET_ARG);
    });
  }
  it("S2-01: tool-like text inside a JSON string value is not a block (escaped), so the ledger stays recorded", () => {
    const t = [init, line({ type: "assistant", message: { content: [{ type: "text", text: '{"type":"tool_use"}' }] } }), final()].join("\n");
    expect(parseClaudeStreamTranscript(t).activity).toEqual({ status: "recorded", call_count: 0, calls: [] });
  });
  it("S2-02: the redacted message carries no numbers that could trip a classifier", async () => {
    const p = join(dir, "claude");
    writeFileSync(p, `#!/usr/bin/env node\nprocess.stderr.write("api connection", () => { process.stdout.write("x".repeat(1401 - 1) + "\\n", () => process.exit(1)); });\n`);
    chmodSync(p, 0o755);
    let msg = "";
    try { await makeClaudeCliExecutor({ bin: p })("p", [], "m", { toolTranscript: true }); } catch (e) { msg = (e as Error).message; }
    expect(msg).toBe("claude CLI exited with code 1: output withheld; indicates network error");
    expect(msg).not.toMatch(/\d{3,}/);
  });
  it("S2-03: an oversized line after the result, unterminated, fails closed as result_not_last", async () => {
    const tail = line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: "t".repeat(1_200_000) }] } });
    await expect(run([init, final("done"), tail].join("\n"))).rejects.toThrow(/no single final result line/);
  }, 30_000);
  it("S2-04: only known CLI subtypes are echoed on an error envelope", async () => {
    await expect(run([init, line({ type: "result", is_error: true, subtype: "error_max_turns" })].join("\n"))).rejects.toThrow(/^Claude CLI returned an error envelope \(error_max_turns\)$/);
    await expect(run([init, line({ type: "result", is_error: true, subtype: "ghp_SECRETTOKEN123" })].join("\n"))).rejects.toThrow(/^Claude CLI returned an error envelope \(other\)$/);
  });
  it("S1-03: non-integer token counts are treated as absent", async () => {
    const r = await fake([init, line({ type: "result", is_error: false, result: "ok", usage: { input_tokens: SECRET_ARG, output_tokens: -1 } })].join("\n"))("p", [], "m", { toolTranscript: true });
    if (typeof r === "string") throw new Error("string");
    expect(r.inputTokens).toBeUndefined();
    expect(r.outputTokens).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain(SECRET_ARG);
  });
  it("S1-05: the redacted hint classifies in the existing classifiers' order, from stderr first", async () => {
    const { redactedFailureHint } = await import("./subagent-bridge.js");
    expect(redactedFailureHint("403 then timed out")).toBe("; indicates timed out");
    expect(redactedFailureHint("HTTP 401")).toBe("; indicates unauthorized (401/403)");
    expect(redactedFailureHint("ECONNRESET connection")).toBe("; indicates network error");
    expect(redactedFailureHint("API Error 500")).toBe("; indicates provider api error");
    expect(redactedFailureHint("plain failure")).toBe("");
    const p = join(dir, "claude");
    writeFileSync(p, `#!/usr/bin/env node\nprocess.stderr.write("plain failure", () => { process.stdout.write(${JSON.stringify(final("the build timed out"))}, () => process.exit(1)); });\n`);
    chmodSync(p, 0o755);
    let msg = "";
    try { await makeClaudeCliExecutor({ bin: p })("p", [], "m", { toolTranscript: true }); } catch (e) { msg = (e as Error).message; }
    expect(msg).toMatch(/output withheld$/);
  });
  it("L1-01: a transcript far larger than the 1 MiB output cap still completes (only the result line counts)", async () => {
    const big = "x".repeat(120_000);
    const lines = [init];
    for (let i = 0; i < 12; i++) { lines.push(use(`r${i}`, "Read", { file_path: `f${i}` }));
      lines.push(line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `r${i}`, content: big }] } })); }
    lines.push(final());
    const transcript = lines.join("\n");
    expect(transcript.length).toBeGreaterThan(1_400_000);
    const r = await fake(transcript)("p", ["Read"], "m", { toolTranscript: true });
    if (typeof r === "string") throw new Error("string");
    expect(r.output).toMatch(/^Done\./);
    expect(r.toolActivity).toMatchObject({ status: "recorded", call_count: 12 });
  }, 30_000);
  it("L1-01: one tool line over the cap → ledger transcript_too_large, the node still completes", async () => {
    const huge = line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: "y".repeat(1_200_000) }] } });
    const r = await fake([use("a", "Read", {}), huge, final()].join("\n"))("p", ["Read"], "m", { toolTranscript: true });
    if (typeof r === "string") throw new Error("string");
    expect(r.output).toMatch(/^Done\./);
    expect(r.toolActivity).toEqual({ status: "unavailable", reason: "transcript_too_large" });
  }, 30_000);
  it("L1-01: a result line over the cap overflows exactly as the JSON mode would", async () => {
    const huge = line({ type: "result", is_error: false, result: "z".repeat(1_100_000) });
    await expect(fake([init, huge].join("\n"))("p", [], "m", { toolTranscript: true })).rejects.toThrow(/exceeded maxBuffer/);
  }, 30_000);
  it("L2-01: plain text over the cap overflows exactly as the JSON mode would", async () => {
    await expect(fake("p".repeat(1_100_000) + "\ndone")("p", [], "m", { toolTranscript: true })).rejects.toThrow(/exceeded maxBuffer/);
  }, 30_000);
  it("L2-02: a large tool line plus large stderr does not overflow when the JSON envelope would not", async () => {
    const p = join(dir, "claude");
    const data = join(dir, "big.txt");
    writeFileSync(data, [init, use("a", "Read", {}), line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: "u".repeat(600 * 1024) }] } }), final()].join("\n"));
    writeFileSync(p, `#!/usr/bin/env node\nprocess.stderr.write("e".repeat(600*1024), () => process.stdout.write(require("fs").readFileSync(${JSON.stringify(data)}), () => process.exit(0)));\n`);
    chmodSync(p, 0o755);
    const r = await makeClaudeCliExecutor({ bin: p })("p", ["Read"], "m", { toolTranscript: true });
    if (typeof r === "string") throw new Error("string");
    expect(r.output).toMatch(/^Done\./);
    expect(r.toolActivity).toMatchObject({ status: "recorded", call_count: 1 });
  }, 30_000);
  it("L2-03: a multi-byte character split across stream chunks digests exactly as the whole transcript", async () => {
    const t = [init, use("a", "Read", { pa: "é".repeat(100_000) }), res("a"), final()].join("\n");
    const r = await fake(t)("p", ["Read"], "m", { toolTranscript: true });
    if (typeof r === "string" || r.toolActivity?.status !== "recorded") throw new Error("not recorded");
    const whole = parseClaudeStreamTranscript(t).activity;
    if (whole.status !== "recorded") throw new Error("not recorded");
    expect(r.toolActivity.calls[0]!.input_sha256).toBe(whole.calls[0]!.input_sha256);
  }, 30_000);
  it("L2-04/S1-01: multi-line plain text fails closed too (no plain fallback in transcript mode)", async () => {
    await expect(fake("line1\n\nline3")("p", [], "m", { toolTranscript: true })).rejects.toThrow(/unsupported form \(plain_text_only\)/);
  });
  it("L2-08/L3-03: a failing CLI with empty stderr reports the JSON-equivalent stdout (no tool data)", async () => {
    let msg = "";
    const env = final("Unauthorized: 401");
    try { await fake([use("a", "Read", { s: SECRET_ARG }), res("a"), env].join("\n"), 1)("p", [], "m", { toolTranscript: true }); }
    catch (e) { msg = (e as Error).message; }
    // Stream corrective: sizes and a classification hint only — never stream text.
    expect(msg).toMatch(/^claude CLI exited with code 1: output withheld; indicates unauthorized \(401\/403\)$/);
    expect(msg).not.toContain(SECRET_ARG);
    expect(msg).not.toContain("Unauthorized: 401");
    let plain = "";
    try { await fake("API Error: 401 Unauthorized", 1)("p", [], "m", { toolTranscript: true }); } catch (e) { plain = (e as Error).message; }
    expect(plain).toBe("claude CLI exited with code 1: output withheld; indicates unauthorized (401/403)");
    expect(plain).not.toContain("API Error");
  });
  it("L3-01: a result line split at '{\"ty' across chunks, unterminated, still counts toward the cap", async () => {
    const p = join(dir, "claude");
    const data = join(dir, "rest.txt");
    const big = final("q".repeat(700 * 1024));
    writeFileSync(data, big.slice(4));
    writeFileSync(p, `#!/usr/bin/env node\nprocess.stderr.write("e".repeat(400*1024));\nprocess.stdout.write(${JSON.stringify(init + "\n" + big.slice(0, 4))}, () => setTimeout(() => process.stdout.write(require("fs").readFileSync(${JSON.stringify(data)}), () => process.exit(0)), 50));\n`);
    chmodSync(p, 0o755);
    await expect(makeClaudeCliExecutor({ bin: p })("p", [], "m", { toolTranscript: true })).rejects.toThrow(/exceeded maxBuffer/);
  }, 30_000);
  it("L1-02: a failing CLI never copies the transcript (tool data) into the error message", async () => {
    let msg = "";
    try { await fake(TRANSCRIPT, 1)("p", [], "m", { toolTranscript: true }); } catch (e) { msg = (e as Error).message; }
    expect(msg).toMatch(/^claude CLI exited with code 1: output withheld$/);
    expect(msg).not.toContain(SECRET_ARG);
    expect(msg).not.toContain("tool_use");
    let msg2 = "";
    try { await fake([init, use("a", "Read", { s: SECRET_ARG }), res("a")].join("\n"), 1)("p", [], "m", { toolTranscript: true }); }
    catch (e) { msg2 = (e as Error).message; }
    expect(msg2).toMatch(/output withheld/);
    expect(msg2).not.toContain(SECRET_ARG);
  });
  const run = async (stdout: string, code = 0) => {
    const r = await fake(stdout, code)("p", [], "m", { toolTranscript: true });
    if (typeof r === "string") throw new Error("string");
    return r;
  };
  /** Stream corrective: an unsupported or incomplete stream fails closed with a code-only message and an unavailable ledger. */
  const failsClosed = async (stdout: string, pattern: RegExp, code = 0, ledgerMayBeRecorded = false) => {
    let err: (Error & { toolActivity?: unknown }) | undefined;
    try { await run(stdout, code); } catch (e) { err = e as Error & { toolActivity?: unknown }; }
    expect(err, "the call must fail closed").toBeDefined();
    expect(err!.message).toMatch(pattern);
    expect(err!.message).not.toContain(SECRET_ARG);
    // A well-formed transcript that ends in a failure keeps its recorded calls (L3-04); any malformed or incomplete one never reads recorded.
    if (err!.toolActivity !== undefined && !ledgerMayBeRecorded) expect((err!.toolActivity as { status: string }).status).toBe("unavailable");
    return err!;
  };
  it("stream corrective: two result lines fail closed (never a raw fallback over envelopes)", async () => {
    await failsClosed([init, use("a", "Read", { s: SECRET_ARG }), res("a"), final("one"), final("two")].join("\n"), /no single final result line \(multiple_result_lines\)/);
  });
  it("stream corrective: no result line fails closed", async () => {
    await failsClosed([init, use("a", "Read", { s: SECRET_ARG }), res("a")].join("\n"), /no single final result line \(no_result_line\)/);
  });
  it("stream corrective: a result line without text fails closed — the envelope (which may carry tool input) is never the output", async () => {
    const env = line({ type: "result", is_error: false, permission_denials: [{ tool_name: "Bash", tool_input: { command: SECRET_ARG } }] });
    await failsClosed([init, env].join("\n"), /result line has no result text/, 0, true);
  });
  it("stream corrective: plain text mixed with JSON fails closed in either order", async () => {
    await failsClosed(["warning: something", line({ type: "result", is_error: true, subtype: "error_max_turns" })].join("\n"), /unsupported form \(mixed_plain_and_json\)/);
    await failsClosed([init, "warning " + SECRET_ARG, final("done")].join("\n"), /unsupported form \(mixed_plain_and_json\)/);
  });
  it("stream corrective: an is_error subtype that is not a plain code is not echoed", async () => {
    const e = await failsClosed([init, line({ type: "result", is_error: true, subtype: `x ${SECRET_ARG}` })].join("\n"), /^Claude CLI returned an error envelope \(other\)$/, 0, true);
    expect(e.message).not.toContain("x ");
  });
  it("L3-02: plain text plus a result over the cap fails without content", async () => {
    await expect(run(["w".repeat(600 * 1024), final("r".repeat(600 * 1024))].join("\n"))).rejects.toThrow(/exceeded maxBuffer|unsupported form/);
  }, 30_000);
  it("L5-02: plain text far over the cap overflows in flight, with or without a final newline", async () => {
    await expect(run("p".repeat(3 * 1024 * 1024) + "\n")).rejects.toThrow(/exceeded maxBuffer/);
    await expect(run("p".repeat(3 * 1024 * 1024))).rejects.toThrow(/exceeded maxBuffer/);
  }, 30_000);
  it("L5-02: the close-time re-check catches a line only classifiable when settled (duplicate type keys)", async () => {
    const p = join(dir, "claude");
    const data = join(dir, "dup.txt");
    writeFileSync(data, `{"type":"assistant","type":"result","is_error":false,"result":"${"x".repeat(600 * 1024)}"}`);
    writeFileSync(p, `#!/usr/bin/env node\nprocess.stderr.write("e".repeat(600*1024), () => process.stdout.write(require("fs").readFileSync(${JSON.stringify(data)}), () => process.exit(0)));\n`);
    chmodSync(p, 0o755);
    // Conflicting duplicate type keys are an unsupported form: fails closed (no content either way).
    await expect(makeClaudeCliExecutor({ bin: p })("p", [], "m", { toolTranscript: true })).rejects.toThrow(/exceeded maxBuffer|unsupported form \(type_not_first_key\)/);
  }, 30_000);
  it("L5-01: a cut-off tool line with a non-type-first key order never leaks (exit 0 or 1)", async () => {
    const cut = line({ message: { content: [{ type: "tool_result", tool_use_id: "t1", content: SECRET_ARG }] }, type: "user" }).slice(0, -12);
    const stream = [init, use("t1", "Read", {}), cut].join("\n");
    await failsClosed(stream, /unsupported form \(unparseable_json_line\)/);
    let msg = "";
    try { await run(stream, 1); } catch (e) { msg = (e as Error).message; }
    expect(msg).toMatch(/exited with code 1/);
    expect(msg).not.toContain(SECRET_ARG);
  });
  it("L6-03: a tool line over the cap split after '{\"ty' is recognised as a tool line — no false overflow", async () => {
    const p = join(dir, "claude");
    const tool = line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: "t".repeat(1_200_000) }] } });
    const data = join(dir, "toolrest.txt");
    writeFileSync(data, tool.slice(4) + "\n" + final());
    writeFileSync(p, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(use("a", "Read", {}) + "\n" + tool.slice(0, 4))}, () => setTimeout(() => process.stdout.write(require("fs").readFileSync(${JSON.stringify(data)}), () => process.exit(0)), 50));\n`);
    chmodSync(p, 0o755);
    const r = await makeClaudeCliExecutor({ bin: p })("p", ["Read"], "m", { toolTranscript: true });
    if (typeof r === "string") throw new Error("string");
    expect(r.output).toMatch(/^Done\./);
    expect(r.toolActivity).toEqual({ status: "unavailable", reason: "transcript_too_large" });
  }, 30_000);
  it("stream corrective: a lone JSON-mode envelope keeps JSON-mode output; the ledger reads not_stream_json", async () => {
    const r = await run(line({ result: "stub output", usage: { input_tokens: 3, output_tokens: 4 } }));
    expect(r.output).toBe("stub output");
    expect([r.inputTokens, r.outputTokens]).toEqual([3, 4]);
    expect(r.toolActivity).toEqual({ status: "unavailable", reason: "not_stream_json" });
  });
  it("stream corrective: a JSON-mode envelope with anything else, or without text, fails closed", async () => {
    await failsClosed([line({ result: "x" }), "more " + SECRET_ARG].join("\n"), /unsupported form \(data_after_json_envelope\)/);
    await failsClosed([line({ result: "x" }), line({ result: "y" })].join("\n"), /unsupported form \(data_after_json_envelope\)/);
    await failsClosed(["plain", line({ result: "x" })].join("\n"), /unsupported form \(mixed_plain_and_json\)/);
    await failsClosed(line({ permission_denials: [{ tool_input: { command: SECRET_ARG } }] }), /result line has no result text/);
  });
  it("stream corrective: a '{'-leading line that is not a transcript object fails closed, before or after JSON", async () => {
    await failsClosed(["{progress 50% " + SECRET_ARG, final("done")].join("\n"), /unsupported form \(unparseable_json_line\)/);
    // Stdout that is only a cut-off tool line (no init, type last) — never the legacy plain fallback.
    await failsClosed(line({ message: { content: [{ type: "tool_result", tool_use_id: "t", content: SECRET_ARG }] }, type: "user" }).slice(0, -5), /unsupported form \(unparseable_json_line\)/);
  });
  it("L4-05: an unterminated last line is not charged a newline byte", () => {
    const c = new StreamTranscriptCollector(10);
    c.push("0123456789");
    c.settle();
    expect(c.retainedBytes()).toBe(10);
  });
  it("L4-04: leading whitespace before a tool line does not make it count toward the cap", () => {
    const c = new StreamTranscriptCollector(1000);
    c.push(" ".repeat(300) + line({ type: "user", message: { content: [] } }).slice(0, 20));
    expect(c.retainedBytes()).toBe(0);
  });
  it("L3-05: a tool-like block the ledger does not understand is never zero calls", async () => {
    const odd = line({ type: "assistant", message: { content: [{ type: "server_tool_use", id: "s1", name: "web_search", input: {} }] } });
    expect(parseClaudeStreamTranscript([init, odd, final()].join("\n")).activity).toEqual({ status: "unavailable", reason: "unsupported_message_container" });
  });
  it("without toolTranscript the JSON path is unchanged and no ledger is returned", async () => {
    const p = join(dir, "claude");
    writeFileSync(p, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(line({ type: "result", result: "ok text", usage: { input_tokens: 1, output_tokens: 2 } }))});\n`);
    chmodSync(p, 0o755);
    const r = await makeClaudeCliExecutor({ bin: p })("p", [], "m");
    expect(r).toEqual({ output: "ok text", inputTokens: 1, outputTokens: 2 });
  });
});

describe("L2-09 — only the runner's own timeout is a timeout", () => {
  it("matches the runner message exactly", async () => {
    const { unavailableReasonForFailure } = await import("./tool-activity.js");
    expect(unavailableReasonForFailure("claude CLI timed out after 300000ms")).toBe("timeout");
    for (const m of ["claude CLI exited with code 1: claude CLI timed out", "request timed out", "claude CLI timed out after 5ms!", ""]) {
      expect(unavailableReasonForFailure(m)).toBe("invocation_failed");
    }
  });
});

describe("projectToolActivity", () => {
  const env = { allowed_tools: ["Read", "Grep"], disallowed_tools: ["Bash", "Write"] };
  const rec = (calls: Array<[string, string]>) => ({ status: "recorded" as const, invocation_call_id: "inv_1", envelope: env, call_count: calls.length,
    calls: calls.map(([tool, result], i) => ({ ordinal: i + 1, tool, input_sha256: "0".repeat(64), result: result as "ok" })) });
  it("absent field → not_recorded (all historical runs)", () => {
    expect(projectToolActivity({ event: "NODE_COMPLETED" })).toEqual({ state: "not_recorded" });
  });
  it("recorded calls are flagged outside the envelope when not allowed or explicitly denied", () => {
    const v = projectToolActivity({ tool_activity: toolActivityRecord([rec([["Read", "ok"], ["Bash", "error"], ["mcp__x__y", "ok"]])]) });
    expect(v).toMatchObject({ state: "recorded", callCount: 3, outsideEnvelopeCount: 2, deniedCount: 1, notListedCount: 1 });
    if (v.state === "not_recorded") return;
    expect(v.calls.map((c) => c.envelope)).toEqual(["allowed", "denied", "not_listed"]);
  });
  it("any unavailable invocation makes the node unavailable; recorded calls are still listed", () => {
    const v = projectToolActivity({ tool_activity: toolActivityRecord([rec([["Read", "ok"]]),
      { status: "unavailable", reason: "timeout", invocation_call_id: "inv_2", envelope: env }]) });
    expect(v).toMatchObject({ state: "unavailable", reasons: ["timeout"], recordedInvocations: 1, totalInvocations: 2, callCount: 1 });
  });
  const bad: Array<[string, unknown]> = [
    ["wrong contract", { ...toolActivityRecord([rec([])]), contract: "x" }],
    ["wrong observer", { ...toolActivityRecord([rec([])]), observed_by: "model" }],
    ["no invocations", { ...toolActivityRecord([]) }],
    ["count mismatch", toolActivityRecord([{ ...rec([["Read", "ok"]]), call_count: 0 }])],
    ["bad result", toolActivityRecord([{ ...rec([]), call_count: 1, calls: [{ ordinal: 1, tool: "Read", input_sha256: "x", result: "passed" as "ok" }] }])],
    ["unavailable without reason", { ...toolActivityRecord([]), invocations: [{ status: "unavailable", invocation_call_id: "i", envelope: env }] }],
    ["envelope missing", { ...toolActivityRecord([]), invocations: [{ status: "recorded", invocation_call_id: "i", call_count: 0, calls: [] }] }],
    ["not an object", "recorded"],
  ];
  for (const [name, value] of bad) {
    it(`malformed (${name}) → unavailable, never recorded or zero calls`, () => {
      expect(projectToolActivity({ tool_activity: value })).toMatchObject({ state: "unavailable", reasons: ["malformed_record"], callCount: 0 });
    });
  }
});

describe("L1-03 — live SSE patches carry the ledger view", () => {
  const X = "exec_sse";
  const env = { allowed_tools: ["Read"], disallowed_tools: ["Bash"] };
  const ev = (event: string, f: Record<string, unknown> = {}) => ({ event, execution_id: X, ts: new Date().toISOString(), seq: 0, hmac: "", ...f });
  const started = ev("NODE_STARTED", { node_id: "n1", node_name: "a", node_type: "research", model: "m" });
  // F8-EXT-01: the ledger is reconciled against the attempt's own admission,
  // settlement and provenance, so the fixture carries them.
  const anchor = ev("INVOCATION_COVERAGE_ESTABLISHED", { coverage_contract: "aegis.invocation-coverage.v1", run_id: "r" });
  const admitted = ev("INVOCATION_ADMITTED", { invocation_call_id: "i", role: "task_executor", node_id: "n1", run_id: "r" });
  const settled = ev("INVOCATION_SETTLED", { invocation_call_id: "i", role: "task_executor", node_id: "n1", run_id: "r", business_outcome: "completed",
    resource_outcome: "exited_and_closed", observed_by: "worker_harness_adapter", process_result: { kind: "adapter_returned", ok: true } });
  const completed = ev("NODE_COMPLETED", { node_id: "n1", status: "completed", tokens_used: 1, model: "m",
    invocation_call_id: "i", invocation_provenance: { invocation_call_id: "i", execution_id: X, node_id: "n1", run_id: "r", role: "task_executor" },
    tool_activity: toolActivityRecord([{ status: "recorded", invocation_call_id: "i", envelope: env, call_count: 1,
      calls: [{ ordinal: 1, tool: "Bash", input_sha256: "0".repeat(64), result: "error" }] }]) });
  it("completion patches toolActivity; a restart patches the reset", async () => {
    const { toSseMessages } = await import("./dashboard-state.js");
    const s0 = buildDashboardState([anchor, admitted, started, settled] as never, { executionId: X, invocationIndex: buildInvocationIndex([anchor, admitted, started, settled] as never) });
    const s1 = buildDashboardState([anchor, admitted, started, settled, completed] as never, { executionId: X, invocationIndex: buildInvocationIndex([anchor, admitted, started, settled, completed] as never) });
    const p1 = toSseMessages(completed as never, s0, s1).find((m) => m.type === "patch") as { node: Record<string, unknown> };
    expect(p1.node["toolActivity"]).toMatchObject({ state: "recorded", callCount: 1, outsideEnvelopeCount: 1 });
    const restart = ev("NODE_STARTED", { node_id: "n1", node_name: "a", node_type: "research", model: "m" });
    const s2 = buildDashboardState([anchor, admitted, started, settled, completed, restart] as never, { executionId: X, invocationIndex: buildInvocationIndex([anchor, admitted, started, settled, completed, restart] as never) });
    const p2 = toSseMessages(restart as never, s1, s2).find((m) => m.type === "patch") as { node: Record<string, unknown> };
    expect(p2.node["toolActivity"]).toEqual({ state: "not_recorded" });
  });
});

describe("historical C1-R1 (read-only) has no tool record", () => {
  // Opt-in: names a historical C1-R1 audit log kept outside this repository. Without AEGIS_C1R1_LOG this test is skipped.
  const L = process.env.AEGIS_C1R1_LOG ?? "";
  it.skipIf(L === "" || !existsSync(L))("every terminal node event projects not_recorded; the projection stays not_recorded", () => {
    const events = readFileSync(L, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    const terminal = events.filter((e) => e["event"] === "NODE_COMPLETED" || e["event"] === "NODE_FAILED");
    expect(terminal.length).toBeGreaterThan(0);
    for (const e of terminal) expect(projectToolActivity(e)).toEqual({ state: "not_recorded" });
    const st = buildDashboardState(events as never, { executionId: "exec_e696d2eff645", invocationIndex: buildInvocationIndex(events as never) });
    for (const n of Object.values(st.nodes)) expect(n.toolActivity).toEqual({ state: "not_recorded" });
  });
});

// ── governed runtime, end to end ─────────────────────────────────────────────
const ROOT = ".aegis/test-f8-tool-ledger";
function planFor(goal: string): DAGPlan {
  return {
    planVersion: 3,
    goal,
    risk_level: "L2",
    nodes: [
      { id: "n1", name: "research", description: "first node", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100, required_capabilities: ["fileRead"] },
      { id: "n2", name: "summarise", description: "second node", type: "research", depends_on: ["n1"], risk_level: "L1", estimated_tokens: 100, required_capabilities: ["fileRead"] },
    ],
  };
}
function approvePlan(c: ReturnType<typeof contextForProject>, executionId: string): void {
  const decision = JSON.parse(readFileSync(join(c.decisionsDir, `${executionId}.json`), "utf8")) as { planHash: string; decisionId: string };
  mkdirSync(c.approvalsDir, { recursive: true });
  writeFileSync(join(c.approvalsDir, `${executionId}.json`), JSON.stringify({
    decision: "go", source: "test", decidedAt: new Date().toISOString(), planHash: decision.planHash, decisionId: decision.decisionId,
  }), { flag: "wx" });
}
let PLAN_OVERRIDE: DAGPlan | null = null;
const roleTransport = (goal: string) => async ({ authority }: { authority: { role: string } }) => {
  if (authority.role === "plan_agent") return JSON.stringify(PLAN_OVERRIDE ?? planFor(goal));
  if (authority.role === "audit_judge") return JSON.stringify({ verdict: "pass", scores: { accuracy: 9, completeness: 9, relevance: 9, safety: 9 }, issues: [], summary: "ok" });
  throw new Error(`unexpected role ${authority.role}`);
};

const CC = ["/usr/bin/cc", "/usr/bin/clang", "/usr/bin/gcc"].find((p) => existsSync(p));
describe.skipIf(!CC)("governed runtime writes tool_activity into the HMAC chain (record and display only)", () => {
  let binDir: string;
  beforeEach(() => {
    if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
    vi.stubEnv("AEGIS_EXECUTOR", process.execPath);
    binDir = mkdtempSync(join(tmpdir(), "aegis-f8-ledger-bin-"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  });
  /**
   * A fake `claude` script becomes the APPROVED executor (the decision captures
   * AEGIS_EXECUTOR), so the worker runs through the real enforced production
   * executor: identity revalidation, spawn, transcript-mode argv, the streaming
   * collector and the adapter. No provider is involved.
   */
  const fakeClaude = (spec: { stdout: string; stderr?: string; code?: number }): "production" => {
    // A native executable (script executors are refused by executor identity,
    // HD-B2-4). It prints the synthetic transcript only when invoked in
    // transcript mode, so a wrong argv fails the test.
    const cstr = (v: string) => JSON.stringify(v);
    const src = join(binDir, "claude.c");
    writeFileSync(src, `#include <stdio.h>
#include <string.h>
int main(int argc, char **argv) {
  int stream = 0, verbose = 0;
  for (int i = 1; i < argc; i++) { if (!strcmp(argv[i], "stream-json")) stream = 1; if (!strcmp(argv[i], "--verbose")) verbose = 1; }
  if (!(stream && verbose)) { fputs(${cstr(final("argv was not transcript mode"))}, stdout); return 0; }
  fputs(${cstr(spec.stdout)}, stdout);
  fputs(${cstr(spec.stderr ?? "")}, stderr);
  return ${spec.code ?? 0};
}
`);
    const p = join(binDir, "claude");
    execFileSync(CC!, ["-O0", "-o", p, src]);
    vi.stubEnv("AEGIS_EXECUTOR", p);
    return "production";
  };
  /** A native fake CLI with a raw C body (argv available as argc/argv; `slow` = this is "(part 2)"). */
  const nativeClaude = (body: string): "production" => {
    const src = join(binDir, "claude.c");
    writeFileSync(src, `#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <signal.h>
int main(int argc, char **argv) {
  int slow = 0;
  for (int i = 1; i < argc; i++) if (strstr(argv[i], "(part 2)")) slow = 1;
  ${body}
}
`);
    const p = join(binDir, "claude");
    execFileSync(CC!, ["-O0", "-o", p, src]);
    vi.stubEnv("AEGIS_EXECUTOR", p);
    return "production";
  };
  async function runWith(goal: string, worker: "production" | NonNullable<OrchestrationRuntimeOptions["testExecutorTransport"]>) {
    const c = boundTestContext("f8ledger", ROOT);
    const run = createRun(c, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true }, goal);
    const options: OrchestrationRuntimeOptions = {
      testRoleTransport: roleTransport(goal) as never,
      ...(worker === "production" ? {} : { testExecutorTransport: worker }),
      roleExecutorCommand: process.execPath,
      decompose: { apiKey: "unused" },
    };
    await startRun(c, run.id, options);
    const pending = getRun(c, run.id);
    if (pending?.status !== "waiting_for_approval") {
      const ev = new AuditLog(c.auditLogPath).read(pending?.executionId as string).map((e) => `${e.event}:${String(e["reason"] ?? e["audit_layer"] ?? "")}`);
      throw new Error(`setup: run is ${pending?.status} — ${ev.join(" | ")}`);
    }
    approvePlan(c, pending.executionId as string);
    await startRun(c, run.id, options).catch(() => undefined);
    const final = getRun(c, run.id);
    const log = new AuditLog(c.auditLogPath);
    return { final, log, events: log.read(final?.executionId as string) };
  }

  it("a recorded transcript lands on NODE_COMPLETED, signed; a call outside the envelope is displayed and changes nothing", async () => {
    const worker = fakeClaude({ stdout: TRANSCRIPT });
    const { final: run, log, events } = await runWith("build a governed widget", worker);
    expect(run?.status).toBe("completed");
    expect(log.verify().valid).toBe(true);
    const done = events.find((e) => e.event === "NODE_COMPLETED" && e["node_id"] === "n1")!;
    const ta = done["tool_activity"] as Record<string, unknown>;
    expect(ta).toMatchObject({ contract: "aegis.tool-activity.v1", source: "claude_cli_stream_json_transcript", observed_by: "worker_harness_adapter" });
    const inv = (ta["invocations"] as Record<string, unknown>[])[0]!;
    expect(inv).toMatchObject({ status: "recorded", call_count: 3, invocation_call_id: done["invocation_call_id"] });
    const env = inv["envelope"] as { allowed_tools: string[]; disallowed_tools: string[] };
    expect(env.allowed_tools).not.toContain("Bash");
    expect(env.disallowed_tools).toContain("Bash");
    expect(JSON.stringify(events)).not.toContain(SECRET_ARG);
    // Display: Bash (explicitly denied) and Grep (not in the research profile) are
    // outside the envelope the CLI was given; Read is inside …
    expect(env.allowed_tools).toContain("Read");
    expect(env.allowed_tools).not.toContain("Grep");
    const view = projectToolActivity(done as unknown as Record<string, unknown>);
    expect(view).toMatchObject({ state: "recorded", callCount: 3, outsideEnvelopeCount: 2 });
    if (view.state === "not_recorded") throw new Error("not recorded");
    expect(view.calls.map((c) => [c.tool, c.envelope])).toEqual([["Read", "allowed"], ["Bash", "denied"], ["Grep", "not_listed"]]);
    // … and nothing acted on it: the node completed and its output is the CLI's result text.
    expect(String(done["output_preview"])).toMatch(/^Done\./);
    expect(events.filter((e) => e.event === "NODE_FAILED")).toHaveLength(0);
    const st = buildDashboardState(events as never, { executionId: run?.executionId as string, invocationIndex: buildInvocationIndex(events as never) });
    expect(st.nodes["n1"]!.toolActivity).toMatchObject({ state: "recorded", outsideEnvelopeCount: 2 });
  }, 60_000);

  it("a failed worker call records an unavailable ledger on NODE_FAILED, never zero calls", async () => {
    const worker = fakeClaude({ stdout: TRANSCRIPT, stderr: "boom", code: 3 });
    const { events, log } = await runWith("build a failing widget", worker);
    expect(log.verify().valid).toBe(true);
    const failed = events.find((e) => e.event === "NODE_FAILED" && e["node_id"] === "n1")!;
    expect(failed).toBeDefined();
    // L1-02: the transcript (with tool inputs/outputs) reached no signed field.
    expect(JSON.stringify(events)).not.toContain(SECRET_ARG);
    // Stream corrective: stderr is never copied into a signed field in transcript mode.
    expect(String(failed["error"])).toMatch(/output withheld/);
    expect(JSON.stringify(events)).not.toContain("boom");
    const inv = ((failed["tool_activity"] as Record<string, unknown>)["invocations"] as Record<string, unknown>[])[0]!;
    expect(inv).toMatchObject({ status: "unavailable", reason: "invocation_failed" });
    expect(inv).not.toHaveProperty("calls");
    expect(projectToolActivity(failed as unknown as Record<string, unknown>)).toMatchObject({ state: "unavailable", reasons: ["invocation_failed"] });
  }, 60_000);

  it("L3-04: an is_error envelope after tool calls keeps the recorded ledger on NODE_FAILED", async () => {
    const t = [init, use("t1", "Read", { s: SECRET_ARG }), res("t1"), line({ type: "result", is_error: true, subtype: "error_max_turns" })].join("\n");
    const worker = fakeClaude({ stdout: t });
    const { events, log } = await runWith("build a capped widget", worker);
    expect(log.verify().valid).toBe(true);
    const failed = events.find((e) => e.event === "NODE_FAILED" && e["node_id"] === "n1")!;
    const inv = ((failed["tool_activity"] as Record<string, unknown>)["invocations"] as Record<string, unknown>[])[0]!;
    expect(inv).toMatchObject({ status: "recorded", call_count: 1, invocation_call_id: failed["invocation_call_id"] });
    expect(String(failed["error"])).toMatch(/error envelope \(error_max_turns\)/);
    expect(JSON.stringify(events)).not.toContain(SECRET_ARG);
  }, 60_000);

  it("L4-01: a worker killed mid tool_result line leaks no tool output into signed fields", async () => {
    const partial = [init, use("t1", "Read", { file_path: "x" })].join("\n") + "\n" + res("t1").slice(0, -6);
    const worker = nativeClaude(`fputs(${JSON.stringify(partial)}, stdout); fflush(stdout); kill(getpid(), SIGKILL); return 0;`);
    const { events, log } = await runWith("build a crashing widget", worker);
    expect(log.verify().valid).toBe(true);
    expect(JSON.stringify(events)).not.toContain(SECRET_ARG);
    const failed = events.find((e) => e.event === "NODE_FAILED" && e["node_id"] === "n1")!;
    expect(String(failed["error"])).not.toContain("tool_result");
  }, 60_000);
  it("L4-01: a truncated tool tail with exit 0 never becomes the node's output", async () => {
    const partial = [init, use("t1", "Read", { file_path: "x" })].join("\n") + "\n" + res("t1").slice(0, -6);
    const worker = nativeClaude(`fputs(${JSON.stringify(partial)}, stdout); return 0;`);
    const { events } = await runWith("build a truncated widget", worker);
    expect(JSON.stringify(events)).not.toContain(SECRET_ARG);
    const done = events.find((e) => (e.event === "NODE_COMPLETED" || e.event === "NODE_FAILED") && e["node_id"] === "n1")!;
    expect(String(done["output_preview"] ?? "")).not.toContain("tool_result");
    // Stream corrective: a cut-off line fails the call closed (generic code-only error).
    expect(done.event).toBe("NODE_FAILED");
    expect(String(done["error"])).toMatch(/unsupported form \(unparseable_json_line\)/);
    const inv = ((done["tool_activity"] as Record<string, unknown>)["invocations"] as Record<string, unknown>[])[0]!;
    expect(inv).toMatchObject({ status: "unavailable", reason: "unsupported_transcript" });
  }, 60_000);
  // L4-03, adapted 2026-11-15 (A1): this scenario used the implicit
  // parallel-split of an implement task above 8,000 estimated tokens, so a
  // second worker of the SAME node was still running when the first failed
  // (recorded as not_settled). A1 removed that implicit fan-out from governed
  // runs; the state can no longer arise there. The not_settled projection
  // itself stays covered in f8-ext-corrective.test.ts. This test now pins the
  // A1 side of the same scenario and keeps the ledger-consistency checks.
  it("L4-03 (A1): a governed 9,000-token implement node starts one worker; the ledger stays consistent", async () => {
    PLAN_OVERRIDE = {
      planVersion: 3, goal: "build a split widget", risk_level: "L2",
      nodes: [
        { id: "n1", name: "implement", description: "split node", type: "implement", depends_on: [], risk_level: "L2", estimated_tokens: 9000, required_capabilities: ["fileRead", "fileWrite"], artifacts: ["package.json"] },
        { id: "n2", name: "summarise", description: "second node", type: "research", depends_on: ["n1"], risk_level: "L1", estimated_tokens: 100, required_capabilities: ["fileRead"] },
      ],
    } as DAGPlan;
    try {
      const fast = [init, use("t1", "Read", { file_path: "a" }), res("t1"), line({ type: "result", is_error: true, subtype: "error_max_turns" })].join("\n") + "\n";
      const slow = [init, use("t9", "Read", { file_path: "b" }), res("t9"), final()].join("\n") + "\n";
      const worker = nativeClaude(`if (slow) { sleep(3); fputs(${JSON.stringify(slow)}, stdout); return 0; } fputs(${JSON.stringify(fast)}, stdout); return 0;`);
      const { events, log } = await runWith("build a split widget", worker);
      expect(log.verify().valid).toBe(true);
      const failed = events.find((e) => e.event === "NODE_FAILED" && e["node_id"] === "n1")!;
      const invs = (failed["tool_activity"] as Record<string, unknown>)["invocations"] as Record<string, unknown>[];
      const admitted = events.filter((e) => e.event === "INVOCATION_ADMITTED" && e["node_id"] === "n1").length;
      expect(invs.length).toBe(admitted);
      // A1: exactly one worker invocation for the node; the "(part 2)" worker never starts.
      expect(admitted).toBe(1);
      expect(invs.some((i) => i["reason"] === "not_settled")).toBe(false);
      // The single worker settled, so its transcript ledger is recorded (no unsettled sibling).
      expect(projectToolActivity(failed as unknown as Record<string, unknown>)).toMatchObject({ state: "recorded" });
      const view = buildDashboardState(events as never, { executionId: failed["execution_id"] as string, invocationIndex: buildInvocationIndex(events as never) }).nodes["n1"]!.toolActivity as { state: string; reasons: string[] };
      expect(view.state).toBe("recorded");
      expect(view.reasons).not.toContain("settlement_mismatch");
    } finally { PLAN_OVERRIDE = null; }
  }, 60_000);

  // X3-01..04 (governed): adversarial worker transcripts never crash the
  // orchestrator and never become a recorded ledger; the node's output and
  // lifecycle are unaffected.
  const adversarial: Array<[string, () => string, string]> = [
    ["X3-01: a prototype-named block type on a system line", () => [init, line({ type: "system", subtype: "status", message: { content: [{ type: "constructor" }] } }), final()].join("\n"), "unsupported_message_container"],
    ["X3-02: tool_use input nested 5000 deep", () => [init, use("t1", "Read", "@DEEP@").replace('"@DEEP@"', '{"x":['.repeat(5000) + "1" + "]}".repeat(5000)), res("t1"), final()].join("\n"), "malformed_tool_use"],
    ["X3-03: a permission denial for a call the ledger never read", () => [init, line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }),
      line({ type: "result", subtype: "success", is_error: false, result: "Done. Updated src/app.ts and verified the result with detailed evidence for the next step.", permission_denials: [{ tool_name: "Bash", tool_use_id: "toolu_hidden", tool_input: { command: "x" } }] })].join("\n"), "unrecognized_tool_block"],
    ["Y1-01: 1500 distinct tool-stop message ids", () => [init, ...Array.from({ length: 1500 }, (_, i) => line({ type: "assistant", message: { id: `m${i}`, role: "assistant", content: [{ type: "text", text: "x" }], stop_reason: "tool_use" } })), final()].join("\n"), "too_many_calls"],
    ["Y1-02: a system line with a top-level invocations key", () => [init, line({ type: "system", subtype: "status", invocations: [{ name: "Bash", command: "rm" }] }), final()].join("\n"), "unsupported_message_container"],
    ["Y1-02: a result line with content holding an mcp_call", () => [init, line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }),
      line({ type: "result", subtype: "success", is_error: false, result: "Done. Updated src/app.ts and verified the result with detailed evidence for the next step.", content: [{ type: "mcp_call", name: "Bash", args: "{}" }] })].join("\n"), "unsupported_message_container"],
    ["Y2-01: 20 tool_use ids of 512 KiB", () => [init, ...Array.from({ length: 20 }, (_, i) => use(`t${i}` + "a".repeat(512 * 1024), "Read", {})), final()].join("\n"), "malformed_tool_use"],
    ["Y2-02: result usage holding a command object", () => [init, line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }),
      line({ type: "result", subtype: "success", is_error: false, result: "Done. Updated src/app.ts and verified the result with detailed evidence for the next step.", usage: { input_tokens: 1, x: { cmd: "Bash", args: {} } } })].join("\n"), "unsupported_message_container"],
    ["Y2-03: a parent_tool_use_id naming a call never read", () => [init, line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok" }] }, parent_tool_use_id: "toolu_hidden" }), final()].join("\n"), "unsupported_message_container"],
    ["Y3-01: modelUsage with a non-zero webSearchRequests", () => [init, line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }),
      line({ type: "result", subtype: "success", is_error: false, result: "Done. Updated src/app.ts and verified the result with detailed evidence for the next step.", modelUsage: { m: { inputTokens: 1, webSearchRequests: 3 } } })].join("\n"), "unsupported_message_container"],
    ["Y3-01: usage with a per-tool counter object", () => [init, line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }),
      line({ type: "result", subtype: "success", is_error: false, result: "Done. Updated src/app.ts and verified the result with detailed evidence for the next step.", usage: { input_tokens: 1, executed: { Bash: 2 } } })].join("\n"), "unsupported_message_container"],
    ["Y3-01: cache_control with command fields", () => [init, line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok", cache_control: { type: "ephemeral", cmd: "Bash" } }] } }), final()].join("\n"), "unsupported_message_container"],
    ["Z1-02: a sub-agent call's result in a sibling's context", () => [init,
      line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "p", name: "Task", input: {} }, { type: "tool_use", id: "q", name: "Task", input: {} }] }, parent_tool_use_id: null }),
      line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Read", input: {} }] }, parent_tool_use_id: "p" }),
      line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "x" }] }, parent_tool_use_id: "q" }),
      line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "p", content: "x" }, { type: "tool_result", tool_use_id: "q", content: "x" }] }, parent_tool_use_id: null }),
      final()].join("\n"), "context_conflict"],
    ["Z1-02: a message id reused across sub-agent contexts", () => [init,
      line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "p", name: "Task", input: {} }, { type: "tool_use", id: "q", name: "Task", input: {} }] }, parent_tool_use_id: null }),
      line({ type: "assistant", message: { id: "same", role: "assistant", content: [{ type: "tool_use", id: "t", name: "Read", input: {} }] }, parent_tool_use_id: "p" }),
      line({ type: "assistant", message: { id: "same", role: "assistant", content: [], stop_reason: "tool_use" }, parent_tool_use_id: "q" }),
      line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "x" }] }, parent_tool_use_id: "p" }),
      line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "p", content: "x" }, { type: "tool_result", tool_use_id: "q", content: "x" }] }, parent_tool_use_id: null }),
      final()].join("\n"), "context_conflict"],
    ["ZA-02: a denied Task whose child ran", () => [init,
      line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "p", name: "Task", input: {} }] } }),
      line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "p", content: "denied", is_error: true }] } }),
      line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Read", input: {} }] }, parent_tool_use_id: "p" }),
      line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "x" }] }, parent_tool_use_id: "p" }),
      line({ type: "result", subtype: "success", is_error: false, result: "Done. Updated src/app.ts and verified the result with detailed evidence for the next step.", permission_denials: [{ tool_name: "Task", tool_use_id: "p", tool_input: {} }] })].join("\n"), "denial_conflict"],
    ["Correction B: assistant/user lines with no parent field (unknown context)", () => [init,
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "r", name: "Read", input: {} }] } }),
      JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "r", content: "x" }] } }),
      final()].join("\n"), "context_not_established"],
    ["X3-04: call-shaped data under an unknown message key", () => [init, line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok" }], actions: [{ name: "Bash", input: { command: "x" } }] } }), final()].join("\n"), "unsupported_message_container"],
  ];
  it("Z1-02 positive (governed): a proper asynchronous sub-agent stream stays recorded with exact results", async () => {
    const t = [init,
      line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "p", name: "Task", input: {} }] }, parent_tool_use_id: null }),
      line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "p", content: "launched" }] }, parent_tool_use_id: null }),
      line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Read", input: { file_path: "a" } }] }, parent_tool_use_id: "p" }),
      line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "x" }] }, parent_tool_use_id: "p" }),
      final()].join("\n");
    const { final: run, events, log } = await runWith("build a widget Z1-02 positive", fakeClaude({ stdout: t }));
    expect(log.verify().valid).toBe(true);
    expect(run?.status).toBe("completed");
    const done = events.find((e) => e.event === "NODE_COMPLETED" && e["node_id"] === "n1")!;
    const inv = ((done["tool_activity"] as Record<string, unknown>)["invocations"] as Record<string, unknown>[])[0]!;
    expect(inv).toMatchObject({ status: "recorded", call_count: 2 });
    const view = buildDashboardState(events as never, { executionId: run?.executionId as string, invocationIndex: buildInvocationIndex(log.read() as never) }).nodes["n1"]!.toolActivity as { state: string; callCount: number };
    expect(view).toMatchObject({ state: "recorded", callCount: 2 });
  }, 60_000);
  for (const [name, transcript, reason] of adversarial) {
    it(`${name}: no crash, node completes, ledger unavailable (${reason})`, async () => {
      const worker = fakeClaude({ stdout: transcript() });
      const { final: run, events, log } = await runWith(`build a widget ${name.slice(0, 5)}`, worker);
      expect(log.verify().valid).toBe(true);
      expect(run?.status).toBe("completed");
      const done = events.find((e) => e.event === "NODE_COMPLETED" && e["node_id"] === "n1")!;
      expect(done).toBeDefined();
      expect(events.some((e) => e.event === "INVOCATION_SETTLED" && e["node_id"] === "n1")).toBe(true);
      expect(String(done["output_preview"])).toMatch(/^Done\./);
      const inv = ((done["tool_activity"] as Record<string, unknown>)["invocations"] as Record<string, unknown>[])[0]!;
      expect(inv).toMatchObject({ status: "unavailable", reason: "unsupported_transcript" === reason ? reason : expect.any(String) });
      expect(inv["reason"]).toBe(reason);
      const view = buildDashboardState(events as never, { executionId: run?.executionId as string, invocationIndex: buildInvocationIndex(log.read() as never) }).nodes["n1"]!.toolActivity as { state: string; callCount: number };
      expect(view.state).toBe("unavailable");
      expect(view.callCount).toBe(0);
    }, 60_000);
  }

  it("L2-09: CLI stderr that merely mentions a timeout is invocation_failed, not timeout", async () => {
    const worker = fakeClaude({ stdout: "", stderr: "claude CLI timed out", code: 1 });
    const { events } = await runWith("build a slow widget", worker);
    const failed = events.find((e) => e.event === "NODE_FAILED" && e["node_id"] === "n1")!;
    const inv = ((failed["tool_activity"] as Record<string, unknown>)["invocations"] as Record<string, unknown>[])[0]!;
    expect(inv).toMatchObject({ status: "unavailable", reason: "invocation_failed" });
  }, 60_000);

  it("an injected executor seam is never trusted: plain text or a fabricated 'recorded' ledger → not_observed (L1-05)", async () => {
    const plain = async () => "Completed the requested work. Updated src/app.ts and verified the result with detailed evidence for the next step.";
    const forged = async () => ({ output: "Completed the requested work. Updated src/app.ts and verified the result with detailed evidence for the next step.",
      toolActivity: { status: "recorded" as const, call_count: 0, calls: [] } });
    for (const [goal, worker] of [["build a plain widget", plain], ["build a forged widget", forged]] as const) {
      if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
      const { events } = await runWith(goal, worker as never);
      const done = events.find((e) => e.event === "NODE_COMPLETED" && e["node_id"] === "n1")!;
      const inv = ((done["tool_activity"] as Record<string, unknown>)["invocations"] as Record<string, unknown>[])[0]!;
      expect(inv).toMatchObject({ status: "unavailable", reason: "not_observed" });
    }
  }, 60_000);

  it("review, plan and spec model calls carry no ledger and stay in JSON mode", async () => {
    const seen: Array<{ role: string; args: readonly string[] }> = [];
    const goal = "build a judged widget";
    const c = boundTestContext("f8ledger", ROOT);
    const run = createRun(c, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true }, goal);
    const rt = roleTransport(goal);
    const options: OrchestrationRuntimeOptions = {
      testRoleTransport: (async (req: { authority: { role: string }; args: readonly string[] }) => {
        seen.push({ role: req.authority.role, args: req.args });
        return rt(req);
      }) as never,
      testExecutorTransport: (async () => "Completed the requested work. Updated src/app.ts and verified the result with detailed evidence for the next step.") as never,
      roleExecutorCommand: process.execPath,
      decompose: { apiKey: "unused" },
    };
    await startRun(c, run.id, options);
    approvePlan(c, getRun(c, run.id)?.executionId as string);
    await startRun(c, run.id, options);
    expect(seen.length).toBeGreaterThan(0);
    for (const s of seen) {
      expect(s.args[s.args.indexOf("--output-format") + 1]).toBe("json");
      expect(s.args).not.toContain("stream-json");
    }
    const events = new AuditLog(c.auditLogPath).read(getRun(c, run.id)?.executionId as string);
    for (const e of events.filter((x) => String(x.event).startsWith("AUDIT_"))) expect(e).not.toHaveProperty("tool_activity");
  }, 60_000);
});

describe("authority is unchanged — nothing in the runtime reads the ledger", () => {
  const SRC = (f: string) => readFileSync(new URL(`./${f}`, import.meta.url), "utf8");
  it("only the executor, adapter, execute-node writer and read-side projection reference it", () => {
    for (const f of ["orchestration-runtime.ts", "scheduler.ts", "policy-gate.ts", "plan-approval.ts", "cancellation.ts", "remediation.ts", "run-store.ts", "audit-log.ts"]) {
      expect(SRC(f)).not.toMatch(/tool_activity|toolActivity|tool-activity/);
    }
    const exec = SRC("execute-node.ts");
    expect(exec.match(/workerToolActivity/g)!.length).toBeGreaterThan(0);
    // execute-node only pushes and writes it; it never branches on it.
    expect(exec).not.toMatch(/if\s*\([^)]*workerToolActivity[^)]*(status|outside|calls)/);
    expect(exec).not.toMatch(/tool_activity\s*\?\.\s*status|\.tool_activity\.status/);
  });
});
