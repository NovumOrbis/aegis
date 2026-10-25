/**
 * F8 external corrective — EXT-01 (ledger invocation binding and completeness)
 * and EXT-02 (stream container evidence validation).
 *
 * Signed histories are written with the real guarded coverage, admission and
 * settlement publishers and AuditLog (synthetic data, disposable secret), then
 * projected through the real dashboard projection and SSE patches. A valid
 * HMAC chain proves bytes, not truth: every inconsistent history must project
 * `unavailable`, never `recorded`; consistent histories must stay `recorded`.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AuditLog, type AuditEvent } from "./audit-log.js";
import { appendInvocationAdmission, appendInvocationSettlement, ensureCoverageAnchor } from "./cancellation.js";
import { buildDashboardState, buildInvocationIndex, toSseMessages } from "./dashboard-state.js";
import { parseClaudeStreamTranscript, projectToolActivity, StreamTranscriptCollector, toolActivityRecord, type ToolActivityInvocation } from "./tool-activity.js";
import { makeClaudeCliExecutor } from "./subagent-bridge.js";
import { chmodSync, readFileSync, writeFileSync } from "fs";
/** Correction B: the CLI writes parent_tool_use_id on every assistant/user line (null = main agent). Fixtures do too unless a test is about its absence. */
const withContext = (o: unknown): unknown =>
  o !== null && typeof o === "object" && !Array.isArray(o) && ((o as Record<string, unknown>)["type"] === "assistant" || (o as Record<string, unknown>)["type"] === "user") && !("parent_tool_use_id" in (o as Record<string, unknown>))
    ? { ...(o as Record<string, unknown>), parent_tool_use_id: null } : o;


const ENV = { allowed_tools: ["Read"], disallowed_tools: ["Bash"] };
const rec = (id: string, calls = 1, envelope = ENV): ToolActivityInvocation => ({
  status: "recorded", invocation_call_id: id, envelope, call_count: calls,
  calls: Array.from({ length: calls }, (_, i) => ({ ordinal: i + 1, tool: "Read", input_sha256: "0".repeat(64), result: "ok" as const })),
});

let dir: string;
let log: AuditLog;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "aegis-f8-ext-")); log = new AuditLog(join(dir, "audit.jsonl"), "f8-ext-disposable-secret"); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function admit(execution_id: string, invocation_call_id: string, node_id: string, settle: "completed" | "failed" | null = "completed"): void {
  // Y1-03: production anchors name their run.
  ensureCoverageAnchor(log, execution_id, { run_id: `run_${execution_id}` });
  expect(appendInvocationAdmission(log, { execution_id, invocation_call_id, node_id, run_id: `run_${execution_id}`, role: "task_executor" })).not.toBeNull();
  if (settle !== null) {
    expect(appendInvocationSettlement(log, { execution_id, invocation_call_id, node_id, run_id: `run_${execution_id}`, role: "task_executor",
      business_outcome: settle, resource_outcome: settle === "completed" ? "exited_and_closed" : "unknown", observed_by: "worker_harness_adapter",
      process_result: settle === "completed" ? { kind: "adapter_returned", ok: true } : { kind: "adapter_error", message: "x" } })).not.toBeNull();
  }
}
// X3-06: provenance names its execution, node, run and role, as production writes it.
const prov = (id: string, execution_id = "exec_A", node_id = "node_A") => ({ invocation_call_id: id, execution_id, node_id, run_id: `run_${execution_id}`, role: "task_executor" });
function terminal(fields: Record<string, unknown>, event: "NODE_COMPLETED" | "NODE_FAILED" = "NODE_COMPLETED"): AuditEvent {
  return log.append(event, "exec_A", { node_id: "node_A", status: "completed", tokens_used: 0, ...fields });
}
function project() {
  const events = log.read("exec_A");
  expect(log.verify().valid).toBe(true);
  const state = buildDashboardState(events as never, { executionId: "exec_A", invocationIndex: buildInvocationIndex(log.read() as never) });
  const sse = toSseMessages(events[events.length - 1] as never, buildDashboardState(events.slice(0, -1) as never, { executionId: "exec_A", invocationIndex: buildInvocationIndex(log.read() as never) }), state)
    .filter((m) => m.type === "patch") as Array<{ node: Record<string, unknown> }>;
  return { view: state.nodes["node_A"]!.toolActivity, sse: sse.map((m) => m.node["toolActivity"]) };
}
const notRecorded = (r: { view: { state: string }; sse: unknown[] }, reason: string) => {
  expect(r.view.state).toBe("unavailable");
  expect((r.view as unknown as { reasons: string[] }).reasons).toContain(reason);
  expect((r.view as unknown as { callCount: number }).callCount).toBe(0);
  for (const s of r.sse) expect((s as { state: string }).state).toBe("unavailable");
};

describe("F8-EXT-01 — signed histories that are internally inconsistent never project recorded", () => {
  it("positive control: one admitted, settled invocation with matching ledger and provenance stays recorded (REST and SSE)", () => {
    admit("exec_A", "inv_A", "node_A");
    terminal({ invocation_call_id: "inv_A", invocation_provenance: prov("inv_A"), tool_activity: toolActivityRecord([rec("inv_A")]) });
    const r = project();
    expect(r.view).toMatchObject({ state: "recorded", callCount: 1 });
    expect(r.sse[0]).toMatchObject({ state: "recorded", callCount: 1 });
  });
  it("positive control: a recorded zero-call ledger with full coverage stays recorded zero", () => {
    admit("exec_A", "inv_A", "node_A");
    terminal({ invocation_call_id: "inv_A", invocation_provenance: prov("inv_A"), tool_activity: toolActivityRecord([rec("inv_A", 0)]) });
    expect(project().view).toMatchObject({ state: "recorded", callCount: 0 });
  });
  it("positive control: two admitted split invocations, both in the ledger and provenance, stay recorded", () => {
    admit("exec_A", "inv_1", "node_A");
    admit("exec_A", "inv_2", "node_A");
    terminal({ invocation_call_id: "inv_2", invocation_provenance: [prov("inv_1"), prov("inv_2")], tool_activity: toolActivityRecord([rec("inv_1"), rec("inv_2")]) });
    expect(project().view).toMatchObject({ state: "recorded", callCount: 2, totalInvocations: 2 });
  });
  it("wrong node/execution attribution: the ledger id was admitted for exec_B/node_B", () => {
    admit("exec_A", "inv_A", "node_A");
    admit("exec_B", "inv_foreign", "node_B");
    terminal({ invocation_call_id: "inv_A", invocation_provenance: prov("inv_A"), tool_activity: toolActivityRecord([rec("inv_foreign")]) });
    notRecorded(project(), "invocation_set_mismatch");
  });
  it("wrong node in the same execution: the id was admitted for node_B", () => {
    admit("exec_A", "inv_A", "node_A");
    admit("exec_A", "inv_B", "node_B");
    terminal({ invocation_call_id: "inv_A", invocation_provenance: [prov("inv_A"), prov("inv_B")], tool_activity: toolActivityRecord([rec("inv_A"), rec("inv_B")]) });
    notRecorded(project(), "invocation_set_mismatch");
  });
  it("distinct duplicate invocation records in one ledger", () => {
    admit("exec_A", "inv_A", "node_A");
    terminal({ invocation_call_id: "inv_A", invocation_provenance: prov("inv_A"), tool_activity: toolActivityRecord([rec("inv_A"), rec("inv_A")]) });
    notRecorded(project(), "duplicate_invocation");
  });
  it("a missing admitted invocation: two admitted and settled, one omitted from the ledger", () => {
    admit("exec_A", "inv_A", "node_A");
    admit("exec_A", "inv_missing", "node_A");
    terminal({ invocation_call_id: "inv_A", invocation_provenance: prov("inv_A"), tool_activity: toolActivityRecord([rec("inv_A")]) });
    notRecorded(project(), "invocation_set_mismatch");
  });
  it("conflicting signed provenance: provenance names exec_B/node_B", () => {
    admit("exec_A", "inv_A", "node_A");
    terminal({ invocation_call_id: "inv_A", invocation_provenance: prov("inv_A", "exec_B", "node_B"), tool_activity: toolActivityRecord([rec("inv_A")]) });
    notRecorded(project(), "provenance_conflict");
  });
  it("a recorded invocation with no settlement", () => {
    admit("exec_A", "inv_A", "node_A", null);
    terminal({ invocation_call_id: "inv_A", invocation_provenance: prov("inv_A"), tool_activity: toolActivityRecord([rec("inv_A")]) });
    notRecorded(project(), "settlement_mismatch");
  });
  it("a not_settled entry whose invocation did settle", () => {
    admit("exec_A", "inv_A", "node_A");
    terminal({ invocation_call_id: "inv_A", tool_activity: toolActivityRecord([{ status: "unavailable", reason: "not_settled", invocation_call_id: "inv_A", envelope: ENV }]) }, "NODE_FAILED");
    notRecorded(project(), "settlement_mismatch");
  });
  it("a ledger with no admission at all", () => {
    terminal({ tool_activity: toolActivityRecord([rec("inv_A")]), invocation_provenance: prov("inv_A") });
    notRecorded(project(), "no_admitted_invocation");
  });
  it("conflicting envelopes across the node's invocations", () => {
    admit("exec_A", "inv_1", "node_A");
    admit("exec_A", "inv_2", "node_A");
    terminal({ invocation_provenance: [prov("inv_1"), prov("inv_2")],
      tool_activity: toolActivityRecord([rec("inv_1"), rec("inv_2", 1, { allowed_tools: ["Read", "Bash"], disallowed_tools: [] })]) });
    notRecorded(project(), "envelope_conflict");
  });
  it("a previous attempt's admissions do not count for the current attempt", () => {
    admit("exec_A", "inv_old", "node_A");
    log.append("NODE_FAILED", "exec_A", { node_id: "node_A", error: "first attempt failed" });
    admit("exec_A", "inv_new", "node_A");
    terminal({ invocation_call_id: "inv_new", invocation_provenance: prov("inv_new"), tool_activity: toolActivityRecord([rec("inv_new")]) });
    const pv = project().view; if ((pv as { state: string }).state !== "recorded") console.log("DBG", JSON.stringify(pv));
    expect(pv).toMatchObject({ state: "recorded", callCount: 1 });
  });
  it("a ledger that names the previous attempt's invocation", () => {
    admit("exec_A", "inv_old", "node_A");
    log.append("NODE_FAILED", "exec_A", { node_id: "node_A", error: "first attempt failed" });
    admit("exec_A", "inv_new", "node_A");
    terminal({ invocation_call_id: "inv_new", invocation_provenance: [prov("inv_old"), prov("inv_new")], tool_activity: toolActivityRecord([rec("inv_old"), rec("inv_new")]) });
    notRecorded(project(), "invocation_set_mismatch");
  });
  it("an exact replay of a row collapses; a distinct second admission row for the same id does not", () => {
    admit("exec_A", "inv_A", "node_A");
    terminal({ invocation_call_id: "inv_A", invocation_provenance: prov("inv_A"), tool_activity: toolActivityRecord([rec("inv_A")]) });
    const events = log.read("exec_A");
    const admission = events.find((e) => e.event === "INVOCATION_ADMITTED")!;
    const replayed = [...events.slice(0, -1), admission, events[events.length - 1]!];
    expect(buildDashboardState(replayed as never, { executionId: "exec_A", invocationIndex: buildInvocationIndex(replayed as never) }).nodes["node_A"]!.toolActivity).toMatchObject({ state: "recorded" });
    const distinct = [...events.slice(0, -1), { ...admission, seq: 999, ts: "2026-10-20T00:00:00.000Z" }, events[events.length - 1]!];
    const v = buildDashboardState(distinct as never, { executionId: "exec_A", invocationIndex: buildInvocationIndex(distinct as never) }).nodes["node_A"]!.toolActivity as { state: string; reasons: string[] };
    expect(v.state).toBe("unavailable");
    expect(v.reasons).toContain("duplicate_admission");
  });
  it("stored call contract: entries without digest or ordinal are malformed", () => {
    const bad = { ...rec("inv_A"), calls: [{ tool: "Read", result: "ok" }] } as unknown as ToolActivityInvocation;
    expect(projectToolActivity({ tool_activity: toolActivityRecord([bad]) })).toMatchObject({ state: "unavailable", reasons: ["malformed_record"] });
    const gap = { ...rec("inv_A", 2), calls: [{ ordinal: 1, tool: "Read", input_sha256: "0".repeat(64), result: "ok" }, { ordinal: 3, tool: "Read", input_sha256: "0".repeat(64), result: "ok" }] } as unknown as ToolActivityInvocation;
    expect(projectToolActivity({ tool_activity: toolActivityRecord([gap]) })).toMatchObject({ state: "unavailable" });
  });
  // ── X1 (internal review) extensions ──
  const settleRaw = (id: string, extra: Record<string, unknown> = {}) =>
    appendInvocationSettlement(log, { execution_id: "exec_A", invocation_call_id: id, node_id: "node_A", run_id: "run_exec_A", role: "task_executor",
      business_outcome: "completed", resource_outcome: "exited_and_closed", observed_by: "worker_harness_adapter", process_result: { kind: "adapter_returned", ok: true }, ...extra } as never);
  it("X1-01: duplicate provenance entries for one call", () => {
    admit("exec_A", "inv_A", "node_A");
    terminal({ invocation_call_id: "inv_A", invocation_provenance: [prov("inv_A"), { ...prov("inv_A"), outcome: "failed" }], tool_activity: toolActivityRecord([rec("inv_A")]) });
    notRecorded(project(), "provenance_conflict");
  });
  it("X1-01: provenance run_id or role that differs from the admission", () => {
    admit("exec_A", "inv_A", "node_A");
    terminal({ invocation_call_id: "inv_A", invocation_provenance: { ...prov("inv_A"), run_id: "run_other" }, tool_activity: toolActivityRecord([rec("inv_A")]) });
    notRecorded(project(), "provenance_conflict");
  });
  it("X1-01: provenance role audit_judge for a task_executor admission", () => {
    admit("exec_A", "inv_A", "node_A");
    terminal({ invocation_call_id: "inv_A", invocation_provenance: { ...prov("inv_A"), role: "audit_judge" }, tool_activity: toolActivityRecord([rec("inv_A")]) });
    notRecorded(project(), "provenance_conflict");
  });
  it("X1-01: a settlement whose run_id differs from the admission", () => {
    admit("exec_A", "inv_A", "node_A", null);
    settleRaw("inv_A", { run_id: "run_other" });
    terminal({ invocation_call_id: "inv_A", invocation_provenance: prov("inv_A"), tool_activity: toolActivityRecord([rec("inv_A")]) });
    notRecorded(project(), "settlement_mismatch");
  });
  it("X1-01: two admissions for the node under different runs", () => {
    ensureCoverageAnchor(log, "exec_A");
    appendInvocationAdmission(log, { execution_id: "exec_A", invocation_call_id: "inv_1", node_id: "node_A", run_id: "run_1", role: "task_executor" });
    appendInvocationAdmission(log, { execution_id: "exec_A", invocation_call_id: "inv_2", node_id: "node_A", run_id: "run_2", role: "task_executor" });
    terminal({ invocation_provenance: [prov("inv_1"), prov("inv_2")], tool_activity: toolActivityRecord([rec("inv_1"), rec("inv_2")]) });
    notRecorded(project(), "run_conflict");
  });
  it("X1-01: a recorded transcript whose settlement says the process never spawned", () => {
    admit("exec_A", "inv_A", "node_A", null);
    settleRaw("inv_A", { resource_outcome: "spawn_failed", business_outcome: "failed" });
    terminal({ invocation_call_id: "inv_A", invocation_provenance: prov("inv_A"), tool_activity: toolActivityRecord([rec("inv_A")]) });
    notRecorded(project(), "settlement_mismatch");
  });
  it("X1-03: a settlement written before its admission", () => {
    ensureCoverageAnchor(log, "exec_A");
    log.append("INVOCATION_SETTLED", "exec_A", { invocation_call_id: "inv_A", node_id: "node_A", run_id: "run_exec_A", role: "task_executor",
      business_outcome: "completed", resource_outcome: "exited_and_closed", observed_by: "worker_harness_adapter", settlement_contract: "aegis.invocation-coverage.v1" });
    log.append("INVOCATION_ADMITTED", "exec_A", { invocation_call_id: "inv_A", node_id: "node_A", run_id: "run_exec_A", role: "task_executor", admission_contract: "aegis.invocation-coverage.v1" });
    terminal({ invocation_call_id: "inv_A", invocation_provenance: prov("inv_A"), tool_activity: toolActivityRecord([rec("inv_A")]) });
    notRecorded(project(), "settlement_mismatch");
  });
  it("X1-03: admissions with no coverage anchor", () => {
    log.append("INVOCATION_ADMITTED", "exec_A", { invocation_call_id: "inv_A", node_id: "node_A", run_id: "run_exec_A", role: "task_executor", admission_contract: "aegis.invocation-coverage.v1" });
    log.append("INVOCATION_SETTLED", "exec_A", { invocation_call_id: "inv_A", node_id: "node_A", run_id: "run_exec_A", role: "task_executor",
      business_outcome: "completed", resource_outcome: "exited_and_closed", observed_by: "worker_harness_adapter", settlement_contract: "aegis.invocation-coverage.v1" });
    terminal({ invocation_call_id: "inv_A", invocation_provenance: prov("inv_A"), tool_activity: toolActivityRecord([rec("inv_A")]) });
    notRecorded(project(), "coverage_not_established");
  });
  it("X1-03: an id re-admitted after the node's previous terminal in the same execution", () => {
    admit("exec_A", "inv_A", "node_A");
    log.append("NODE_FAILED", "exec_A", { node_id: "node_A", error: "first attempt" });
    log.append("INVOCATION_ADMITTED", "exec_A", { invocation_call_id: "inv_A", node_id: "node_A", run_id: "run_exec_A", role: "task_executor", admission_contract: "aegis.invocation-coverage.v1" });
    log.append("INVOCATION_SETTLED", "exec_A", { invocation_call_id: "inv_A", node_id: "node_A", run_id: "run_exec_A", role: "task_executor",
      business_outcome: "completed", resource_outcome: "exited_and_closed", observed_by: "worker_harness_adapter", settlement_contract: "aegis.invocation-coverage.v1" });
    terminal({ invocation_call_id: "inv_A", invocation_provenance: prov("inv_A"), tool_activity: toolActivityRecord([rec("inv_A")]) });
    notRecorded(project(), "duplicate_admission");
  });
  it("X1-06: extra fields on a ledger invocation entry are malformed", () => {
    const extra = { ...rec("inv_A"), node_id: "node_B", execution_id: "exec_B" } as unknown as ToolActivityInvocation;
    expect(projectToolActivity({ tool_activity: toolActivityRecord([extra]) })).toMatchObject({ state: "unavailable", reasons: ["malformed_record"] });
  });
  it("historical events without a ledger stay not_recorded, even with admissions", () => {
    admit("exec_A", "inv_A", "node_A");
    terminal({ invocation_call_id: "inv_A", invocation_provenance: prov("inv_A") });
    expect(project().view).toEqual({ state: "not_recorded" });
  });
});

// ── F8-EXT-02 ────────────────────────────────────────────────────────────────
const line = (o: unknown) => JSON.stringify(withContext(o));
const init = line({ type: "system", subtype: "init", session_id: "s1" });
const final = (extra: Record<string, unknown> = {}) => line({ type: "result", subtype: "success", is_error: false, result: "Done.", session_id: "s1", ...extra });
const msg = (type: "assistant" | "user", message: unknown) => line({ type, session_id: "s1", message });

describe("F8-EXT-02 — unsupported message containers never become recorded zero", () => {
  const cases: Array<[string, string, string]> = [
    ["assistant content is a string", [init, msg("assistant", { role: "assistant", content: "unsupported-shape" }), final()].join("\n"), "unsupported_message_container"],
    ["assistant message is a number", [init, msg("assistant", 42), final()].join("\n"), "unsupported_message_container"],
    ["user content is an object", [init, msg("user", { role: "user", content: { type: "tool_result" } }), final()].join("\n"), "unsupported_message_container"],
    ["assistant message missing", [init, line({ type: "assistant", session_id: "s1" }), final()].join("\n"), "unsupported_message_container"],
    ["a content element that is not a typed object", [init, msg("assistant", { role: "assistant", content: ["text"] }), final()].join("\n"), "unsupported_message_container"],
    ["X1-05: an unknown block type (function_call)", [init, msg("assistant", { role: "assistant", content: [{ type: "function_call", name: "Bash" }] }), final()].join("\n"), "unsupported_message_container"],
    ["X1-05: a tool_calls key on the message", [init, msg("assistant", { role: "assistant", content: [], tool_calls: [{ name: "Bash" }] }), final()].join("\n"), "unsupported_message_container"],
    ["a content element whose type is not a string", [init, msg("assistant", { role: "assistant", content: [{ type: 3 }] }), final()].join("\n"), "unsupported_message_container"],
    ["a final is_error that is not boolean", [init, final({ is_error: "true" })].join("\n"), "malformed_result_flag"],
    ["a final subtype that is not a string", [init, final({ subtype: 1 })].join("\n"), "malformed_result_flag"],
    ["a repeated init line", [init, init, final()].join("\n"), "repeated_init"],
    ["conflicting session ids", [init, final({ session_id: "s2" })].join("\n"), "session_mismatch"],
    ["a non-string session id", [init, msg("assistant", { role: "assistant", content: [] }).replace('"s1"', "7"), final()].join("\n"), "session_mismatch"],
  ];
  for (const [name, stream, reason] of cases) {
    it(`${name} → unavailable (${reason})`, () => {
      expect(parseClaudeStreamTranscript(stream).activity).toEqual({ status: "unavailable", reason });
    });
  }
  it("positive control: a supported no-tool stream with a well-formed container stays recorded zero", () => {
    expect(parseClaudeStreamTranscript([init, msg("assistant", { role: "assistant", content: [{ type: "text", text: "hi" }] }), final()].join("\n")).activity)
      .toEqual({ status: "recorded", call_count: 0, calls: [] });
  });
  it("positive control: thinking, text and image blocks are supported", () => {
    const t = [init, msg("assistant", { role: "assistant", content: [{ type: "thinking", thinking: "x" }, { type: "text", text: "y" }, { type: "redacted_thinking", data: "z" }] }),
      msg("user", { role: "user", content: [{ type: "image", source: {} }] }), final()].join("\n");
    expect(parseClaudeStreamTranscript(t).activity).toEqual({ status: "recorded", call_count: 0, calls: [] });
  });
  it("positive control: a supported stream with a tool call stays recorded", () => {
    const t = [init,
      msg("assistant", { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: { p: 1 } }] }),
      msg("user", { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x" }] }), final()].join("\n");
    expect(parseClaudeStreamTranscript(t).activity).toMatchObject({ status: "recorded", call_count: 1 });
  });
  it("missing init keeps output and only downgrades evidence (documented behaviour)", () => {
    expect(parseClaudeStreamTranscript([final()].join("\n")).activity).toEqual({ status: "unavailable", reason: "no_init_line" });
  });
});

describe("F8-EXT-02 — executor outcomes (fake CLI on the bin seam)", () => {
  const fake = (stdout: string, code = 0) => {
    const p = join(dir, "claude");
    const data = join(dir, "out.txt");
    writeFileSync(data, stdout);
    writeFileSync(p, `#!/usr/bin/env node\nprocess.stdout.write(require("fs").readFileSync(${JSON.stringify(data)}), () => process.exit(${code}));\n`);
    chmodSync(p, 0o755);
    return makeClaudeCliExecutor({ bin: p });
  };
  it("an unsupported container keeps the normal output but the ledger is unavailable", async () => {
    const r = await fake([init, msg("assistant", { role: "assistant", content: "unsupported-shape" }), final()].join("\n"))("p", ["Read"], "m", { toolTranscript: true });
    if (typeof r === "string") throw new Error("string");
    expect(r.output).toBe("Done.");
    expect(r.toolActivity).toEqual({ status: "unavailable", reason: "unsupported_message_container" });
  });
  it("a final is_error that is not boolean fails the call closed (ambiguous success), ledger unavailable", async () => {
    let err: (Error & { toolActivity?: { status: string } }) | undefined;
    try { await fake([init, final({ is_error: "true" })].join("\n"))("p", [], "m", { toolTranscript: true }); } catch (e) { err = e as Error & { toolActivity?: { status: string } }; }
    expect(err?.message).toBe("Claude CLI stream-json transcript is in an unsupported form (malformed_result_flag)");
    expect(err?.toolActivity?.status).toBe("unavailable");
  });
  it("a lone JSON-mode envelope with a non-boolean is_error fails closed too", async () => {
    await expect(fake(line({ result: "x", is_error: "false" }))("p", [], "m", { toolTranscript: true })).rejects.toThrow(/malformed_result_flag/);
  });
  it("a normal supported stream keeps output and tokens", async () => {
    const r = await fake([init, final({ usage: { input_tokens: 3, output_tokens: 4 } })].join("\n"))("p", [], "m", { toolTranscript: true });
    if (typeof r === "string") throw new Error("string");
    expect([r.output, r.inputTokens, r.outputTokens]).toEqual(["Done.", 3, 4]);
    expect(r.toolActivity).toEqual({ status: "recorded", call_count: 0, calls: [] });
  });
  it("JSON mode (no transcript) is unaffected by the new checks", async () => {
    const r = await fake(line({ result: "plain envelope", is_error: "true" }))("p", [], "m");
    expect(r).toEqual({ output: "plain envelope", inputTokens: undefined, outputTokens: undefined });
  });
});

describe("X1-02 — the exported skills do not report the raw ledger as recorded", () => {
  const read = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  it("replay and audit-report require reconciliation before reporting recorded calls", () => {
    const replay = read("skills/replay/SKILL.md");
    expect(replay).toMatch(/raw `tool_activity` field is unreconciled/);
    expect(replay).toMatch(/Tool use: not established \(<reason>\)/);
    const report = read("skills/audit-report/SKILL.md");
    expect(report).toMatch(/The raw field is unreconciled/);
    expect(report).toMatch(/tool use not\s+established \(reason\)/);
  });
});

describe("X2-01 — uniqueness across the whole log, as the dashboard server supplies it", () => {
  it("an id also admitted in another execution is not recorded (execution-scoped history alone cannot see it)", () => {
    admit("exec_B", "inv_shared", "node_B");
    admit("exec_A", "inv_shared", "node_A");
    terminal({ invocation_call_id: "inv_shared", invocation_provenance: prov("inv_shared"), tool_activity: toolActivityRecord([rec("inv_shared")]) });
    const r = project();
    notRecorded(r, "foreign_invocation");
    expect((r.view as unknown as { reasons: string[] }).reasons).not.toContain("malformed_record");
    expect((r.view as unknown as { reasons: string[] }).reasons).toContain("duplicate_admission");
  });
  it("positive control: the same history with a distinct id in the other execution is recorded", () => {
    admit("exec_B", "inv_other", "node_B");
    admit("exec_A", "inv_mine", "node_A");
    terminal({ invocation_call_id: "inv_mine", invocation_provenance: prov("inv_mine"), tool_activity: toolActivityRecord([rec("inv_mine")]) });
    const pv = project().view;
    expect(pv).toMatchObject({ state: "recorded", callCount: 1 });
  });
  it("without a log-wide index the record is never recorded (uniqueness_not_established)", () => {
    admit("exec_A", "inv_mine", "node_A");
    terminal({ invocation_call_id: "inv_mine", invocation_provenance: prov("inv_mine"), tool_activity: toolActivityRecord([rec("inv_mine")]) });
    const v = buildDashboardState(log.read("exec_A") as never, { executionId: "exec_A" }).nodes["node_A"]!.toolActivity as unknown as { state: string; reasons: string[]; callCount: number };
    expect(v.state).toBe("unavailable");
    expect(v.reasons).toEqual(["uniqueness_not_established"]);
    expect(v.callCount).toBe(0);
  });
});

describe("X2-02 — tool-call data under keys the ledger does not read is never zero calls", () => {
  const init = { type: "system", subtype: "init", session_id: "s", tools: ["Bash"], mcp_servers: [] };
  const res = (x: Record<string, unknown> = {}) => ({ type: "result", subtype: "success", is_error: false, result: "done", session_id: "s",
    usage: { input_tokens: 1, output_tokens: 1, server_tool_use: { web_search_requests: 0 } }, permission_denials: [], ...x });
  const asst = (msg: Record<string, unknown>, x: Record<string, unknown> = {}) => ({ type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 1, server_tool_use: { web_search_requests: 0 } }, ...msg }, session_id: "s", ...x });
  const parse = (lines: unknown[]) => parseClaudeStreamTranscript(lines.map((l) => JSON.stringify(withContext(l))).join("\n") + "\n");
  const cases: Array<[string, unknown[]]> = [
    ["line-level tool_calls", [init, asst({}, { tool_calls: [{ name: "Bash" }] }), res()]],
    ["message.extra.tool_calls", [init, asst({ extra: { tool_calls: [1] } }), res()]],
    ["text block carrying calls", [init, asst({ content: [{ type: "text", text: "x", calls: [1] }] }), res()]],
    ["thinking block carrying tool_use", [init, asst({ content: [{ type: "thinking", thinking: "x", tool_use: { name: "Bash" } }] }), res()]],
    ["image block carrying function_call", [init, asst({ content: [{ type: "image", source: {}, function_call: {} }] }), res()]],
    ["system line with tool_calls", [init, { type: "system", subtype: "status", session_id: "s", tool_calls: [1] }, res()]],
    ["result line with tool_calls", [init, asst({}), res({ tool_calls: [1] })]],
    ["non-zero server tool counter", [init, asst({ usage: { server_tool_use: { web_search_requests: 2 } } }), res()]],
    ["user tool_use_result without a tool_result block", [init, { type: "user", message: { role: "user", content: [{ type: "text", text: "x" }] }, tool_use_result: { stdout: "s" }, session_id: "s" }, res()]],
    ["image block with an unknown key (name/input)", [init, asst({ content: [{ type: "image", source: { type: "base64", data: "x" }, name: "Bash", input: {} }] }), res()]],
    ["text block with an unknown key", [init, asst({ content: [{ type: "text", text: "x", extra: { name: "Bash" } }] }), res()]],
    ["non-zero result server tool counter", [init, asst({}), res({ usage: { server_tool_use: { web_search_requests: 1 } } })]],
  ];
  for (const [name, lines] of cases) {
    it(name, () => {
      const t = parse(lines);
      expect(t.activity).toMatchObject({ status: "unavailable", reason: "unsupported_message_container" });
      expect(t.final?.["result"]).toBe("done");
    });
  }
  it("positive controls: zero counters, denial list, tool input/output data with tool-like keys", () => {
    expect(parse([init, asst({}), res()]).activity).toMatchObject({ status: "recorded", call_count: 0 });
    const t = parse([init, asst({ content: [{ type: "tool_use", id: "t1", name: "Bash", input: { tool_calls: 1, function: "x" } }] }),
      // Z1-02: the CLI reports a denied call's result as an error, never as returned.
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "tool" }], is_error: true }] }, session_id: "s", parent_tool_use_id: null, tool_use_result: { stdout: "x", tool: "y" } },
      res({ permission_denials: [{ tool_name: "Bash", tool_use_id: "t1", tool_input: { tool_calls: 1, function: "x" } }] })]); // Y3-02: a denial repeats its call's input
    expect(t.activity).toMatchObject({ status: "recorded", call_count: 1 });
  });
});

describe("X3 — adversarial transcripts never crash and never read as zero calls", () => {
  const L = (o: unknown) => JSON.stringify(withContext(o));
  const init = L({ type: "system", subtype: "init", session_id: "s1", tools: [] });
  const fin = (x: Record<string, unknown> = {}) => L({ type: "result", subtype: "success", is_error: false, result: "Done.", session_id: "s1", ...x });
  const text = L({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok" }] }, session_id: "s1" });
  const nest = (n: number, leaf = "1") => '{"x":['.repeat(n) + leaf + "]}".repeat(n);
  const parse = (lines: string[]) => parseClaudeStreamTranscript(lines.join("\n") + "\n");
  const expectUnavailable = (lines: string[], reason?: string) => {
    let t: ReturnType<typeof parse> | undefined;
    expect(() => { t = parse(lines); }).not.toThrow();
    expect(t!.activity.status).toBe("unavailable");
    if (reason !== undefined) expect(t!.activity).toMatchObject({ reason });
    expect(t!.final?.["result"]).toBe("Done.");
  };
  for (const type of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__", "__defineGetter__"]) {
    it(`X3-01: block type ${type} on a system or result line`, () => {
      expectUnavailable([init, L({ type: "system", subtype: "status", message: { content: [{ type }] }, session_id: "s1" }), fin()]);
      expectUnavailable([init, text, fin({ message: { content: [{ type }] } })]);
    });
  }
  it("X3-02: tool_use input nested 5000 deep → malformed_tool_use, output kept", () => {
    const line = `{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Read","input":${nest(5000)}}]},"session_id":"s1"}`;
    expectUnavailable([init, line, fin()], "malformed_tool_use");
  });
  it("X3-02: any line nested 20000 deep (text block, system line, result line) → unavailable, output kept", () => {
    expectUnavailable([init, `{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"x","citations":${nest(20000)}}]},"session_id":"s1"}`, fin()]);
    expectUnavailable([init, `{"type":"system","subtype":"status","session_id":"s1","data":${nest(20000)}}`, fin()]);
    expectUnavailable([init, text, `{"type":"result","subtype":"success","is_error":false,"result":"Done.","session_id":"s1","extra":${nest(20000)}}`]);
  });
  it("X3-03: denials must repeat read calls with the same tool name", () => {
    const use = L({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] }, session_id: "s1" });
    const res = L({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "denied", is_error: true }] }, session_id: "s1" });
    expectUnavailable([init, text, fin({ permission_denials: [{ tool_name: "Bash", tool_use_id: "toolu_hidden", tool_input: {} }] })], "unrecognized_tool_block");
    expectUnavailable([init, use, res, fin({ permission_denials: [{ tool_name: "Write", tool_use_id: "t1", tool_input: {} }] })], "unrecognized_tool_block");
    expectUnavailable([init, use, res, fin({ permission_denials: { tool_name: "Bash", tool_use_id: "t1" } })], "unrecognized_tool_block");
    expect(parse([init, use, res, fin({ permission_denials: [{ tool_name: "Bash", tool_use_id: "t1", tool_input: {} }] })]).activity).toMatchObject({ status: "recorded", call_count: 1 });
    expect(parse([init, text, fin({ permission_denials: [] })]).activity).toMatchObject({ status: "recorded", call_count: 0 });
  });
  const x304: Array<[string, string[]]> = [
    ["message.actions with name/input", [init, L({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok" }], actions: [{ name: "Bash", input: { command: "rm" } }] }, session_id: "s1" }), fin()]],
    ["top-level content with an mcp_call", [init, L({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok" }] }, content: [{ type: "mcp_call", name: "Bash", arguments: "{}" }], session_id: "s1" }), fin()]],
    ["system line message with invocations", [init, L({ type: "system", subtype: "status", message: { invocations: [{ name: "Bash" }] }, session_id: "s1" }), fin()]],
    ["object parent_tool_use_id", [init, L({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok" }] }, parent_tool_use_id: { name: "Bash", input: {} }, session_id: "s1" }), fin()]],
    ["stop_reason tool_use without a tool_use block", [init, L({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "tool_use" }, session_id: "s1" }), fin()]],
    ["stop_reason tool_use on an id never carrying tool_use", [init, L({ type: "assistant", message: { id: "m1", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "tool_use" }, session_id: "s1" }), fin()]],
    ["unknown assistant line key", [init, L({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok" }] }, steps: [1], session_id: "s1" }), fin()]],
    ["unknown user message key", [init, L({ type: "user", message: { role: "user", content: [{ type: "text", text: "ok" }], extra: 1 }, session_id: "s1" }), fin()]],
    ["name+arguments inside a result line", [init, text, fin({ extra: { name: "Bash", arguments: "{}" } })]],
  ];
  for (const [name, lines] of x304) it(`X3-04: ${name}`, () => expectUnavailable(lines));
  it("X3-04 positive controls: real-CLI line keys, null parent_tool_use_id, a split message whose tool_use arrives on a later line", () => {
    const a1 = L({ type: "assistant", message: { id: "m1", type: "message", role: "assistant", model: "x", content: [{ type: "text", text: "ok" }], stop_reason: "tool_use", stop_sequence: null, usage: { input_tokens: 1 } }, parent_tool_use_id: null, session_id: "s1", uuid: "u1" });
    const a2 = L({ type: "assistant", message: { id: "m1", type: "message", role: "assistant", model: "x", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }], stop_reason: "tool_use", stop_sequence: null, usage: { input_tokens: 1 } }, parent_tool_use_id: null, session_id: "s1", uuid: "u2" });
    const u = L({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x" }] }, parent_tool_use_id: null, session_id: "s1", uuid: "u3", tool_use_result: { stdout: "x" } });
    expect(parse([init, a1, a2, u, fin()]).activity).toMatchObject({ status: "recorded", call_count: 1 });
  });
  describe("executor level: the call settles normally", () => {
    const fake = (stdout: string) => {
      const p = join(dir, "claude");
      const data = join(dir, "out.txt");
      writeFileSync(data, stdout);
      writeFileSync(p, `#!/usr/bin/env node\nprocess.stdout.write(require("fs").readFileSync(${JSON.stringify(data)}), () => process.exit(0));\n`);
      chmodSync(p, 0o755);
      return makeClaudeCliExecutor({ bin: p });
    };
    const cases: Array<[string, string[]]> = [
      ["prototype-named block on a system line", [init, L({ type: "system", subtype: "status", message: { content: [{ type: "constructor" }] }, session_id: "s1" }), fin()]],
      ["prototype-named block on an unterminated last line", [init, text, fin({ message: { content: [{ type: "constructor" }] } })]],
      ["tool_use input nested 5000 deep", [init, `{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Read","input":${nest(5000)}}]},"session_id":"s1"}`, fin()]],
      ["a line nested 20000 deep", [init, `{"type":"system","subtype":"status","session_id":"s1","data":${nest(20000)}}`, fin()]],
    ];
    for (const [name, lines] of cases) {
      it(name, async () => {
        const stdout = name.includes("unterminated") ? lines.join("\n") : lines.join("\n") + "\n";
        const r = await fake(stdout)("p", ["Read"], "m", { toolTranscript: true });
        if (typeof r === "string") throw new Error("string");
        expect(r.output).toBe("Done.");
        expect((r.toolActivity as { status: string }).status).toBe("unavailable");
      });
    }
  });
});

describe("X3-05..08 — read side: settlement, provenance, run and index binding", () => {
  type St = Record<string, unknown>;
  const GOOD: St = { business_outcome: "completed", resource_outcome: "exited_and_closed", observed_by: "worker_harness_adapter", process_result: { kind: "adapter_returned", ok: true } };
  function history(st: St, opts: { provExtra?: Record<string, unknown>; provOnly?: Record<string, unknown>; runId?: string; anchorRun?: string } = {}) {
    const run = opts.runId ?? "run_exec_A";
    expect(ensureCoverageAnchor(log, "exec_A", { run_id: opts.anchorRun ?? "run_exec_A" })).not.toBeNull();
    expect(appendInvocationAdmission(log, { execution_id: "exec_A", invocation_call_id: "inv_A", node_id: "node_A", run_id: run, role: "task_executor" })).not.toBeNull();
    expect(appendInvocationSettlement(log, { execution_id: "exec_A", invocation_call_id: "inv_A", node_id: "node_A", run_id: run, role: "task_executor", ...(st as Record<string, never>) } as never)).not.toBeNull();
    const p = opts.provOnly ?? { ...prov("inv_A"), run_id: run, ...(opts.provExtra ?? {}) };
    terminal({ invocation_call_id: "inv_A", invocation_provenance: p, tool_activity: toolActivityRecord([rec("inv_A")]) });
  }
  it("positive control: the settlement execute-node writes for a returned worker call", () => {
    history(GOOD);
    expect(project().view).toMatchObject({ state: "recorded", callCount: 1 });
  });
  it("positive control: the settlement execute-node writes for a worker call that returned an error", () => {
    history({ business_outcome: "failed", resource_outcome: "unknown", observed_by: "worker_harness_adapter", process_result: { kind: "adapter_error", message: "x" } });
    expect(project().view).toMatchObject({ state: "recorded", callCount: 1 });
  });
  const bad: Array<[string, St]> = [
    ["business_outcome skipped", { ...GOOD, business_outcome: "skipped" }],
    ["business_outcome timed_out", { ...GOOD, business_outcome: "timed_out" }],
    ["business_outcome not_started", { ...GOOD, business_outcome: "not_started" }],
    ["observed_by execute_node", { ...GOOD, observed_by: "execute_node" }],
    ["process_result executor_error", { ...GOOD, process_result: { kind: "executor_error", message: "x" } }],
    ["resource_outcome orphaned", { ...GOOD, resource_outcome: "orphaned" }],
    ["adapter_returned with business failed", { ...GOOD, business_outcome: "failed" }],
  ];
  for (const [name, st] of bad) {
    it(`X3-05: ${name} cannot carry a recorded transcript`, () => {
      history(st);
      notRecorded(project(), "settlement_mismatch");
    });
  }
  for (const missing of ["execution_id", "node_id", "run_id", "role"]) {
    it(`X3-06: provenance without ${missing} is a conflict`, () => {
      const p: Record<string, unknown> = { ...prov("inv_A") };
      delete p[missing];
      history(GOOD, { provOnly: p });
      notRecorded(project(), "provenance_conflict");
    });
  }
  it("X3-07: admissions naming a run other than the execution's anchor", () => {
    history(GOOD, { runId: "run_of_exec_B", anchorRun: "run_exec_A" });
    notRecorded(project(), "run_conflict");
  });
  it("X3-08: an index from another log, or an empty one, cannot establish uniqueness", () => {
    history(GOOD);
    const events = log.read("exec_A");
    for (const index of [buildInvocationIndex([]), buildInvocationIndex([{ event: "INVOCATION_ADMITTED", execution_id: "exec_Z", node_id: "n", invocation_call_id: "other" }])]) {
      const v = buildDashboardState(events as never, { executionId: "exec_A", invocationIndex: index }).nodes["node_A"]!.toolActivity as unknown as { state: string; reasons: string[] };
      expect(v.state).toBe("unavailable");
      expect(v.reasons).toContain("uniqueness_not_established");
    }
  });
});

describe("Y1 — bounded bookkeeping, closed system/result key sets, anchor run", () => {
  const L = (o: unknown) => JSON.stringify(withContext(o));
  const init = L({ type: "system", subtype: "init", session_id: "s1", tools: ["Read"] });
  const fin = (x: Record<string, unknown> = {}) => L({ type: "result", subtype: "success", is_error: false, result: "Done.", session_id: "s1", ...x });
  const text = (x: Record<string, unknown> = {}, m: Record<string, unknown> = {}) => L({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok" }], ...m }, session_id: "s1", ...x });
  const stop = (id: string) => text({}, { id, stop_reason: "tool_use" });
  const parse = (lines: string[]) => parseClaudeStreamTranscript(lines.join("\n") + "\n");
  it("Y1-01: many distinct tool-stop ids keep the pending set bounded and make the ledger unavailable", () => {
    const c = new StreamTranscriptCollector(1 << 20);
    c.push(init + "\n");
    for (let i = 0; i < 5000; i++) c.push(stop(`m${i}`) + "\n");
    expect((c as unknown as { toolStopIds: Set<string> }).toolStopIds.size).toBeLessThanOrEqual(1000);
    c.push(fin() + "\n");
    const t = c.end();
    expect(t.activity).toMatchObject({ status: "unavailable", reason: "too_many_calls" });
    expect(t.final?.["result"]).toBe("Done.");
  });
  it("Y1-01: an over-long message id is never kept", () => {
    const c = new StreamTranscriptCollector(1 << 20);
    c.push([init, stop("m" + "a".repeat(100_000))].join("\n") + "\n");
    expect((c as unknown as { toolStopIds: Set<string> }).toolStopIds.size).toBe(0);
    c.push(fin() + "\n");
    expect(c.end().activity).toMatchObject({ status: "unavailable", reason: "unrecognized_tool_block" });
  });
  it("Y1-01: a pending stop id resolved by its later tool_use leaves the set", () => {
    const use = L({ type: "assistant", message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }], stop_reason: "tool_use" }, session_id: "s1" });
    const res = L({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x" }] }, session_id: "s1" });
    expect(parse([init, stop("m1"), use, res, fin()]).activity).toMatchObject({ status: "recorded", call_count: 1 });
  });
  const y102: Array<[string, string[]]> = [
    ["system line with a top-level invocations key", [init, L({ type: "system", subtype: "status", invocations: [{ name: "Bash", command: "rm" }], session_id: "s1" }), fin()]],
    ["system hook line with executed commands", [init, L({ type: "system", subtype: "hook_response", executed: [{ cmd: "Bash", args: { command: "rm" } }], session_id: "s1" }), fin()]],
    ["unknown system subtype", [init, L({ type: "system", subtype: "status", session_id: "s1" }), fin()]],
    ["init with an unknown key", [L({ type: "system", subtype: "init", session_id: "s1", tools: ["Read"], ran: [{ cmd: "Bash" }] }), fin()]],
    ["init tools that are not strings", [L({ type: "system", subtype: "init", session_id: "s1", tools: [{ cmd: "Bash" }] }), fin()]],
    ["result line with content holding an mcp_call", [init, text(), fin({ content: [{ type: "mcp_call", name: "Bash", args: "{}" }] })]],
    ["result line with a ran key", [init, text(), fin({ ran: [{ name: "Bash", params: {} }] })]],
    ["result line with a __proto__ key", [init, text(), '{"type":"result","subtype":"success","is_error":false,"result":"Done.","session_id":"s1","__proto__":{"cmd":"Bash"}}'].map((x) => x)],
    ["object uuid", [init, text({ uuid: { cmd: "Bash", args: {} } }), fin()]],
    ["object error", [init, text({ error: { actions: [{ cmd: "Bash" }] } }), fin()]],
    ["array isSynthetic", [init, L({ type: "user", message: { role: "user", content: [{ type: "text", text: "x" }] }, isSynthetic: [{ cmd: "Bash" }], session_id: "s1" }), fin()]],
    ["message.container with extra keys", [init, text({}, { container: { id: "c", executed: [{ cmd: "rm" }] } }), fin()]],
  ];
  for (const [name, lines] of y102) {
    it(`Y1-02: ${name} → unavailable, output kept`, () => {
      const t = parse(lines);
      expect(t.activity.status).toBe("unavailable");
      expect(t.final?.["result"]).toBe("Done.");
    });
  }
  it("Y1-02 positive controls: real-CLI init, compact_boundary and full result envelope stay recorded", () => {
    const fullInit = L({ type: "system", subtype: "init", cwd: "/w", session_id: "s1", tools: ["Read", "Grep"], mcp_servers: [], model: "m", permissionMode: "default",
      slash_commands: ["compact"], apiKeySource: "none", claude_code_version: "2.0.0", output_style: "default", agents: [], skills: [], plugins: [], uuid: "u0" });
    const compact = L({ type: "system", subtype: "compact_boundary", session_id: "s1", uuid: "u1", compact_metadata: { trigger: "auto", pre_tokens: 10 } });
    const full = fin({ duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1, server_tool_use: { web_search_requests: 0 } },
      modelUsage: { m: { inputTokens: 1, outputTokens: 1 } }, permission_denials: [], uuid: "u9" });
    expect(parse([fullInit, compact, text({ uuid: "u2", parent_tool_use_id: null }, { container: null }), full]).activity).toMatchObject({ status: "recorded", call_count: 0 });
  });
  it("Y1-03: an anchor without a run_id is never agreement (run_conflict)", () => {
    expect(ensureCoverageAnchor(log, "exec_A", {})).not.toBeNull();
    expect(appendInvocationAdmission(log, { execution_id: "exec_A", invocation_call_id: "inv_A", node_id: "node_A", run_id: "run_of_exec_B", role: "task_executor" })).not.toBeNull();
    expect(appendInvocationSettlement(log, { execution_id: "exec_A", invocation_call_id: "inv_A", node_id: "node_A", run_id: "run_of_exec_B", role: "task_executor",
      business_outcome: "completed", resource_outcome: "exited_and_closed", observed_by: "worker_harness_adapter", process_result: { kind: "adapter_returned", ok: true } })).not.toBeNull();
    terminal({ invocation_call_id: "inv_A", invocation_provenance: { ...prov("inv_A"), run_id: "run_of_exec_B" }, tool_activity: toolActivityRecord([rec("inv_A")]) });
    notRecorded(project(), "run_conflict");
  });
  it("Y1-01 executor level: 3000 distinct tool-stop lines settle the call normally", async () => {
    const p = join(dir, "claude");
    const data = join(dir, "out.txt");
    writeFileSync(data, [init, ...Array.from({ length: 3000 }, (_, i) => stop(`m${i}`)), fin()].join("\n") + "\n");
    writeFileSync(p, `#!/usr/bin/env node\nprocess.stdout.write(require("fs").readFileSync(${JSON.stringify(data)}), () => process.exit(0));\n`);
    chmodSync(p, 0o755);
    const r = await makeClaudeCliExecutor({ bin: p })("p", ["Read"], "m", { toolTranscript: true });
    if (typeof r === "string") throw new Error("string");
    expect(r.output).toBe("Done.");
    expect(r.toolActivity).toMatchObject({ status: "unavailable", reason: "too_many_calls" });
  });
});

describe("Y2 — bounded ids, shaped values, parent calls", () => {
  const L = (o: unknown) => JSON.stringify(withContext(o));
  const init = L({ type: "system", subtype: "init", session_id: "s1", tools: ["Read"] });
  const fin = (x: Record<string, unknown> = {}) => L({ type: "result", subtype: "success", is_error: false, result: "Done.", session_id: "s1", ...x });
  const text = (x: Record<string, unknown> = {}, m: Record<string, unknown> = {}, block: Record<string, unknown> = {}) =>
    L({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok", ...block }], ...m }, session_id: "s1", ...x });
  const use = (id: string) => L({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: {} }] }, session_id: "s1" });
  const res = (id: string, x: Record<string, unknown> = {}) => L({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "x" }] }, session_id: "s1", ...x });
  const parse = (lines: string[]) => parseClaudeStreamTranscript(lines.join("\n") + "\n");
  it("Y2-01: a long tool_use id is never kept (malformed_tool_use), and kept ids stay short", () => {
    const c = new StreamTranscriptCollector(1 << 20);
    c.push([init, ...Array.from({ length: 50 }, (_, i) => use(`t${i}` + "a".repeat(200_000)))].join("\n") + "\n");
    const keys = [...(c as unknown as { byId: Map<string, number> }).byId.keys()];
    expect(keys.every((k) => k.length <= 256)).toBe(true);
    c.push(fin() + "\n");
    const t = c.end();
    expect(t.activity).toMatchObject({ status: "unavailable", reason: "malformed_tool_use" });
    expect(t.final?.["result"]).toBe("Done.");
  });
  it("Y2-01 positive control: a 256-character tool_use id is still recorded", () => {
    const id = "t".repeat(256);
    expect(parse([init, use(id), res(id), fin()]).activity).toMatchObject({ status: "recorded", call_count: 1 });
  });
  const shaped: Array<[string, string[]]> = [
    ["result usage holding a command object", [init, text(), fin({ usage: { input_tokens: 1, extra: { cmd: "Bash", args: {} } } })]],
    ["result modelUsage holding an executed list", [init, text(), fin({ modelUsage: { m: { inputTokens: 1, executed: [{ cmd: "rm" }] } } })]],
    ["result errors holding objects", [init, text(), fin({ errors: [{ cmd: "Bash" }] })]],
    ["result structured_output (not requested by the worker argv)", [init, text(), fin({ structured_output: { ran: [{ cmd: "Bash" }] } })]],
    ["result duration_ms that is an object", [init, text(), fin({ duration_ms: { cmd: "Bash" } })]],
    ["result total_cost_usd that is a string", [init, text(), fin({ total_cost_usd: "rm -rf /" })]],
    ["message usage holding a command object", [init, text({}, { usage: { input_tokens: 1, x: { cmd: "Bash" } } }), fin()]],
    ["message context_management with applied edits", [init, text({}, { context_management: { applied_edits: [{ type: "clear", cleared: 2 }] } }), fin()]],
    ["text citations holding nested objects", [init, text({}, {}, { citations: [{ cmd: { args: {} } }] }), fin()]],
    ["text that is not a string", [init, text({}, {}, { text: { cmd: "Bash" } }), fin()]],
    ["image source holding nested objects", [init, L({ type: "assistant", message: { role: "assistant", content: [{ type: "image", source: { type: "base64", data: { cmd: "Bash" } } }] }, session_id: "s1" }), fin()]],
    ["init mcp_servers holding nested objects", [L({ type: "system", subtype: "init", session_id: "s1", tools: ["Read"], mcp_servers: [{ name: "x", ran: { cmd: "Bash" } }] }), fin()]],
    ["compact_metadata holding nested objects", [init, L({ type: "system", subtype: "compact_boundary", session_id: "s1", compact_metadata: { executed: { cmd: "Bash" } } }), fin()]],
    ["a stop_reason that is an object", [init, text({}, { stop_reason: { cmd: "Bash" } }), fin()]],
  ];
  for (const [name, lines] of shaped) {
    it(`Y2-02: ${name} → unavailable, output kept`, () => {
      const t = parse(lines);
      expect(t.activity).toMatchObject({ status: "unavailable", reason: "unsupported_message_container" });
      expect(t.final?.["result"]).toBe("Done.");
    });
  }
  it("Y2-02 positive control: real-shaped usage, modelUsage, citations, image and cache_control stay recorded", () => {
    const a = L({ type: "assistant", message: { id: "m1", type: "message", role: "assistant", model: "x", stop_reason: "end_turn", stop_sequence: null, context_management: null,
      usage: { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 }, service_tier: "standard", server_tool_use: { web_search_requests: 0 } },
      content: [{ type: "text", text: "ok", citations: null, cache_control: { type: "ephemeral" } }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }] }, session_id: "s1", uuid: "u1", parent_tool_use_id: null });
    const f = fin({ duration_ms: 10, duration_api_ms: 9, num_turns: 1, total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 2, server_tool_use: { web_search_requests: 0 }, service_tier: "standard" },
      modelUsage: { x: { inputTokens: 1, outputTokens: 2, costUSD: 0.01, contextWindow: 200000 } }, permission_denials: [], uuid: "u2" });
    expect(parse([init, a, f]).activity).toMatchObject({ status: "recorded", call_count: 0 });
  });
  it("Y2: a denial entry with extra keys → unavailable", () => {
    const u = L({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] }, session_id: "s1" });
    const r = L({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "denied", is_error: true }] }, session_id: "s1" });
    expect(parse([init, u, r, fin({ permission_denials: [{ tool_name: "Bash", tool_use_id: "t1", tool_input: {}, executed: [{ cmd: "rm" }] }] })]).activity)
      .toMatchObject({ status: "unavailable", reason: "unrecognized_tool_block" });
  });
  it("Y2-03: a parent_tool_use_id naming a call the ledger never read → unavailable", () => {
    expect(parse([init, text({ parent_tool_use_id: "toolu_hidden" }), fin()]).activity).toMatchObject({ status: "unavailable", reason: "unsupported_message_container" });
    expect(parse([init, use("t1"), res("t1"), res("t9", { parent_tool_use_id: "toolu_hidden" }).replace('"tool_use_id":"t9"', '"tool_use_id":"t1"'), fin()]).activity.status).toBe("unavailable");
  });
  it("Y2-03 positive control: a sub-agent line whose parent is a call the ledger read stays recorded", () => {
    // Z1-02: the parent is a sub-agent tool (Task), and every line names its context.
    const task = L({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Task", input: {} }] }, session_id: "s1", parent_tool_use_id: null });
    const done = L({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x" }] }, session_id: "s1", parent_tool_use_id: null });
    expect(parse([init, task, text({ parent_tool_use_id: "t1" }), done, fin()]).activity).toMatchObject({ status: "recorded", call_count: 1 });
  });
  it("Y2-01 executor level: 50 lines of 512 KiB tool_use ids settle the call with bounded retention", async () => {
    const p = join(dir, "claude");
    const data = join(dir, "out.txt");
    writeFileSync(data, [init, ...Array.from({ length: 50 }, (_, i) => use(`t${i}` + "a".repeat(512 * 1024))), fin()].join("\n") + "\n");
    writeFileSync(p, `#!/usr/bin/env node\nprocess.stdout.write(require("fs").readFileSync(${JSON.stringify(data)}), () => process.exit(0));\n`);
    chmodSync(p, 0o755);
    const r = await makeClaudeCliExecutor({ bin: p })("p", ["Read"], "m", { toolTranscript: true });
    if (typeof r === "string") throw new Error("string");
    expect(r.output).toBe("Done.");
    expect(r.toolActivity).toMatchObject({ status: "unavailable", reason: "malformed_tool_use" });
  });
});

describe("Y3 — closed nested shapes, denial input, self-parent, settlement allow-list", () => {
  const L = (o: unknown) => JSON.stringify(withContext(o));
  const init = L({ type: "system", subtype: "init", session_id: "s1", tools: ["Read"] });
  const fin = (x: Record<string, unknown> = {}) => L({ type: "result", subtype: "success", is_error: false, result: "Done.", session_id: "s1", ...x });
  const text = (m: Record<string, unknown> = {}, block: Record<string, unknown> = {}) =>
    L({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok", ...block }], ...m }, session_id: "s1" });
  const parse = (lines: string[]) => parseClaudeStreamTranscript(lines.join("\n") + "\n");
  const y301: Array<[string, string[]]> = [
    ["usage with a per-tool counter object", [init, text(), fin({ usage: { input_tokens: 1, executed: { Bash: 2, Write: 1 } } })]],
    ["usage with flat command fields", [init, text(), fin({ usage: { input_tokens: 1, cmd: "Bash", command: "rm -rf /", exit_code: 0 } })]],
    ["usage with a non-zero web_search_requests outside server_tool_use", [init, text(), fin({ usage: { input_tokens: 1, web_search_requests: 3 } })]],
    ["usage server_tool_use with a non-zero web_fetch_requests", [init, text(), fin({ usage: { input_tokens: 1, server_tool_use: { web_search_requests: 0, web_fetch_requests: 2 } } })]],
    ["modelUsage with a non-zero webSearchRequests (real CLI per-model counter)", [init, text(), fin({ modelUsage: { m: { inputTokens: 1, webSearchRequests: 3, costUSD: 0.01 } } })]],
    ["modelUsage with an unknown counter", [init, text(), fin({ modelUsage: { m: { inputTokens: 1, executed: 3 } } })]],
    ["message usage with command fields", [init, text({ usage: { input_tokens: 1, cmd: "Bash", command: "rm -rf /" } }), fin()]],
    ["message usage with web_fetch_requests", [init, text({ usage: { input_tokens: 1, web_fetch_requests: 2 } }), fin()]],
    ["cache_control with command fields", [init, text({}, { cache_control: { type: "ephemeral", cmd: "Bash", command: "rm -rf /" } }), fin()]],
    ["citations with command fields", [init, text({}, { citations: [{ cmd: "Bash", command: "rm -rf /" }] }), fin()]],
    ["image source with command fields", [init, L({ type: "assistant", message: { role: "assistant", content: [{ type: "image", source: { type: "base64", cmd: "Bash", command: "rm" } }] }, session_id: "s1" }), fin()]],
    ["init mcp_servers with command fields", [L({ type: "system", subtype: "init", session_id: "s1", tools: ["Read"], mcp_servers: [{ name: "x", status: "ok", cmd: "Bash", command: "rm" }] }), fin()]],
    ["init plugins with command fields", [L({ type: "system", subtype: "init", session_id: "s1", tools: ["Read"], plugins: [{ name: "x", path: "/p", cmd: "Bash" }] }), fin()]],
    ["compact_metadata with command fields", [init, L({ type: "system", subtype: "compact_boundary", session_id: "s1", compact_metadata: { trigger: "auto", pre_tokens: 1, cmd: "Bash" } }), fin()]],
    ["a negative token count", [init, text(), fin({ usage: { input_tokens: -5 } })]],
    ["a negative num_turns", [init, text(), fin({ num_turns: -1 })]],
  ];
  for (const [name, lines] of y301) {
    it(`Y3-01: ${name} → unavailable, output kept`, () => {
      const t = parse(lines);
      expect(t.activity).toMatchObject({ status: "unavailable" });
      expect(t.final?.["result"]).toBe("Done.");
    });
  }
  it("Y3-01 positive control: the CLI's own usage, modelUsage, citations, image, cache_control, MCP and plugin entries stay recorded", () => {
    const fullInit = L({ type: "system", subtype: "init", session_id: "s1", tools: ["Read"], mcp_servers: [{ name: "srv", status: "connected" }], plugins: [{ name: "p", path: "/p" }] });
    const a = L({ type: "assistant", message: { id: "m1", type: "message", role: "assistant", model: "x", stop_reason: "end_turn", stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
        service_tier: "standard", server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 } },
      content: [{ type: "text", text: "ok", citations: [{ type: "char_location", cited_text: "x", document_index: 0, document_title: null, start_char_index: 0, end_char_index: 1 }], cache_control: { type: "ephemeral", ttl: "5m" } },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }] }, session_id: "s1" });
    const compact = L({ type: "system", subtype: "compact_boundary", session_id: "s1", compact_metadata: { trigger: "auto", pre_tokens: 10 } });
    const f = fin({ duration_ms: 10, duration_api_ms: 9, num_turns: 1, total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 2, service_tier: "standard" },
      modelUsage: { x: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0.01, contextWindow: 200000, maxOutputTokens: 32000 } } });
    expect(parse([fullInit, a, compact, f]).activity).toMatchObject({ status: "recorded", call_count: 0 });
  });
  const use = (input: unknown, x: Record<string, unknown> = {}) => L({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input }] }, session_id: "s1", ...x });
  const res = L({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "denied", is_error: true }] }, session_id: "s1" });
  it("Y3-02: a denial whose tool_input differs from its call's input → unavailable", () => {
    expect(parse([init, use({ command: "ls" }), res, fin({ permission_denials: [{ tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "rm -rf /" } }] })]).activity)
      .toMatchObject({ status: "unavailable", reason: "unrecognized_tool_block" });
    expect(parse([init, use({ command: "ls" }), res, fin({ permission_denials: [{ tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "ls" } }] })]).activity)
      .toMatchObject({ status: "recorded", call_count: 1 });
  });
  it("Y3-02: a line whose parent_tool_use_id names a tool_use on the same line → unavailable", () => {
    expect(parse([init, use({}, { parent_tool_use_id: "t1" }), res, fin()]).activity).toMatchObject({ status: "unavailable", reason: "unsupported_message_container" });
  });
  type St = Record<string, unknown>;
  function history(st: St) {
    expect(ensureCoverageAnchor(log, "exec_A", { run_id: "run_exec_A" })).not.toBeNull();
    expect(appendInvocationAdmission(log, { execution_id: "exec_A", invocation_call_id: "inv_A", node_id: "node_A", run_id: "run_exec_A", role: "task_executor" })).not.toBeNull();
    expect(appendInvocationSettlement(log, { execution_id: "exec_A", invocation_call_id: "inv_A", node_id: "node_A", run_id: "run_exec_A", role: "task_executor", ...(st as Record<string, never>) } as never)).not.toBeNull();
    terminal({ invocation_call_id: "inv_A", invocation_provenance: prov("inv_A"), tool_activity: toolActivityRecord([rec("inv_A")]) });
  }
  const OK: St = { business_outcome: "completed", resource_outcome: "exited_and_closed", observed_by: "worker_harness_adapter", process_result: { kind: "adapter_returned", ok: true } };
  const ERR: St = { business_outcome: "failed", resource_outcome: "unknown", observed_by: "worker_harness_adapter", process_result: { kind: "adapter_error", message: "x" } };
  const y303: Array<[string, St]> = [
    ["completed with resource_outcome unknown", { ...OK, resource_outcome: "unknown" }],
    ["completed with exited_pipes_open", { ...OK, resource_outcome: "exited_pipes_open" }],
    ["adapter_returned with ok:false", { ...OK, process_result: { kind: "adapter_returned", ok: false } }],
    ["adapter_returned without ok", { ...OK, process_result: { kind: "adapter_returned" } }],
    ["failed with exited_and_closed", { ...ERR, resource_outcome: "exited_and_closed" }],
    ["failed with spawn_failed", { ...ERR, resource_outcome: "spawn_failed" }],
  ];
  for (const [name, st] of y303) {
    it(`Y3-03: a settlement ${name} cannot carry a recorded transcript`, () => {
      history(st);
      notRecorded(project(), "settlement_mismatch");
    });
  }
  for (const [name, st] of [["returned", OK], ["error", ERR]] as const) {
    it(`Y3-03 positive control: execute-node's ${name} settlement stays recorded`, () => {
      history(st);
      expect(project().view).toMatchObject({ state: "recorded", callCount: 1 });
    });
  }
});

describe("Z1-02 — call, result and message context must agree", () => {
  const L = (o: unknown) => JSON.stringify(withContext(o));
  const init = L({ type: "system", subtype: "init", session_id: "s1", tools: ["Task", "Agent", "Read", "Bash"] });
  const fin = (x: Record<string, unknown> = {}) => L({ type: "result", subtype: "success", is_error: false, result: "Done.", session_id: "s1", ...x });
  const call = (parent: string | null, calls: Array<[string, string]>, m: Record<string, unknown> = {}) =>
    L({ type: "assistant", message: { role: "assistant", content: calls.map(([id, name]) => ({ type: "tool_use", id, name, input: {} })), ...m }, session_id: "s1", parent_tool_use_id: parent });
  const ret = (parent: string | null, ids: string[], isError = false) =>
    L({ type: "user", message: { role: "user", content: ids.map((id) => ({ type: "tool_result", tool_use_id: id, content: "x", is_error: isError })) }, session_id: "s1", parent_tool_use_id: parent });
  const say = (parent: string | null, m: Record<string, unknown> = {}) =>
    L({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok" }], ...m }, session_id: "s1", parent_tool_use_id: parent });
  const parse = (lines: string[]) => parseClaudeStreamTranscript(lines.join("\n") + "\n");
  const negatives: Array<[string, string[], string]> = [
    ["conflicting_result_parent: a call under p, its result under q", [init, call(null, [["p", "Task"], ["q", "Task"]]), call("p", [["t", "Read"]]), ret("q", ["t"]), ret(null, ["p", "q"]), fin()], "context_conflict"],
    ["missing_result_parent: a call under p, its result at root", [init, call(null, [["p", "Task"]]), call("p", [["t", "Read"]]), ret(null, ["t"]), ret(null, ["p"]), fin()], "context_conflict"],
    ["a root call's result inside a sub-agent context", [init, call(null, [["p", "Task"], ["r", "Read"]]), ret("p", ["r"]), ret(null, ["p"]), fin()], "context_conflict"],
    ["own_result_parent: a Task's result inside its own context", [init, call(null, [["p", "Task"]]), ret("p", ["p"]), fin()], "context_conflict"],
    ["result_in_child_of_self: a Task's result under its child call", [init, call(null, [["p", "Task"]]), call("p", [["t", "Read"]]), ret("t", ["p"]), ret("p", ["t"]), fin()], "context_conflict"],
    ["non_task_parent: a Read call as a sub-agent parent", [init, call(null, [["p", "Read"]]), call("p", [["t", "Read"]]), ret("p", ["t"]), ret(null, ["p"]), fin()], "context_conflict"],
    ["cross_context_message_id: a tool block in p satisfying a tool-use stop in q", [init, call(null, [["p", "Task"], ["q", "Task"]]),
      call("p", [["t", "Read"]], { id: "same" }), L({ type: "assistant", message: { id: "same", role: "assistant", content: [], stop_reason: "tool_use" }, session_id: "s1", parent_tool_use_id: "q" }),
      ret("p", ["t"]), ret(null, ["p", "q"]), fin()], "context_conflict"],
    ["a message id reused across contexts in the other order (stop first)", [init, call(null, [["p", "Task"], ["q", "Task"]]),
      L({ type: "assistant", message: { id: "same", role: "assistant", content: [{ type: "text", text: "x" }], stop_reason: "tool_use" }, session_id: "s1", parent_tool_use_id: "q" }),
      call("p", [["t", "Read"]], { id: "same" }), ret("p", ["t"]), ret(null, ["p", "q"]), fin()], "context_conflict"],
    ["a sub-agent transcript with a line that omits its context", [init, call(null, [["p", "Task"]]), call("p", [["t", "Read"]]),
      JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "x" }] }, session_id: "s1" }), ret(null, ["p"]), fin()], "context_conflict"],
    ["a root line without a parent field next to sub-agent lines", [init, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "p", name: "Task", input: {} }] }, session_id: "s1" }),
      call("p", [["t", "Read"]]), ret("p", ["t"]), JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "p", content: "x" }] }, session_id: "s1" }), fin()], "context_not_established"],
    // Correction B: a missing parent field is unknown context, never root — even with no sub-agent anywhere.
    ["root calls with no parent field at all (formerly read as root)", [init, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "r", name: "Read", input: {} }] }, session_id: "s1" }),
      JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "r", content: "x" }] }, session_id: "s1" }), fin()], "context_not_established"],
    ["a Task and a Read with no parent fields at all", [init, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "p", name: "Task", input: {} }, { type: "tool_use", id: "t", name: "Read", input: {} }] }, session_id: "s1" }),
      JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "x" }, { type: "tool_result", tool_use_id: "p", content: "x" }] }, session_id: "s1" }), fin()], "context_not_established"],
    ["a text-only assistant line without a parent field in an otherwise explicit stream", [init, call(null, [["r", "Read"]]), JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "x" }] }, session_id: "s1" }),
      ret(null, ["r"]), fin()], "context_not_established"],
    ["a numeric parent_tool_use_id (wrong type)", [init, call(null, [["r", "Read"]]), JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "r", content: "x" }] }, session_id: "s1", parent_tool_use_id: 0 }), fin()], "unsupported_message_container"],
    ["an empty-string parent_tool_use_id", [init, call(null, [["r", "Read"]]), ret(null, ["r"]), JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "x" }] }, session_id: "s1", parent_tool_use_id: "" }), fin()], "unsupported_message_container"],
    // Correction A (ZA-02): a denied Agent/Task never establishes a sub-agent context.
    ["a denied Task whose child ran", [init, call(null, [["p", "Task"]]), ret(null, ["p"], true), call("p", [["t", "Read"]]), ret("p", ["t"]), fin({ permission_denials: [{ tool_name: "Task", tool_use_id: "p", tool_input: {} }] })], "denial_conflict"],
    ["a denied Agent whose child ran", [init, call(null, [["p", "Agent"]]), ret(null, ["p"], true), call("p", [["t", "Read"]]), ret("p", ["t"]), fin({ permission_denials: [{ tool_name: "Agent", tool_use_id: "p", tool_input: {} }] })], "denial_conflict"],
    ["a denied Task with no result whose child ran", [init, call(null, [["p", "Task"]]), call("p", [["t", "Read"]]), ret("p", ["t"]), fin({ permission_denials: [{ tool_name: "Task", tool_use_id: "p", tool_input: {} }] })], "denial_conflict"],
    ["a denied Task whose child appears before the denial's error result", [init, call(null, [["p", "Task"]]), call("p", [["t", "Read"]]), ret("p", ["t"]), ret(null, ["p"], true), fin({ permission_denials: [{ tool_name: "Task", tool_use_id: "p", tool_input: {} }] })], "denial_conflict"],
    ["a denied Task whose child errored", [init, call(null, [["p", "Task"]]), ret(null, ["p"], true), call("p", [["t", "Read"]]), ret("p", ["t"], true), fin({ permission_denials: [{ tool_name: "Task", tool_use_id: "p", tool_input: {} }] })], "denial_conflict"],
    ["a denied Task whose child has no result", [init, call(null, [["p", "Task"]]), ret(null, ["p"], true), call("p", [["t", "Read"]]), fin({ permission_denials: [{ tool_name: "Task", tool_use_id: "p", tool_input: {} }] })], "denial_conflict"],
    ["a denied Task with a text-only child line", [init, call(null, [["p", "Task"]]), ret(null, ["p"], true), say("p"), fin({ permission_denials: [{ tool_name: "Task", tool_use_id: "p", tool_input: {} }] })], "denial_conflict"],
    ["a denied ancestor with a nested Agent and grandchild", [init, call(null, [["p", "Task"]]), ret(null, ["p"], true), call("p", [["n", "Agent"]]), call("n", [["g", "Read"]]), ret("n", ["g"]), ret("p", ["n"]),
      fin({ permission_denials: [{ tool_name: "Task", tool_use_id: "p", tool_input: {} }] })], "denial_conflict"],
    ["denial_ok_result: a denied call reported as returned", [init, call(null, [["t", "Bash"]]), ret(null, ["t"]), fin({ permission_denials: [{ tool_name: "Bash", tool_use_id: "t", tool_input: {} }] })], "denial_conflict"],
  ];
  for (const [name, lines, reason] of negatives) {
    it(`${name} → unavailable (${reason}), output kept`, () => {
      const t = parse(lines);
      expect(t.activity).toMatchObject({ status: "unavailable", reason });
      expect(t.final?.["result"]).toBe("Done.");
    });
  }
  const positives: Array<[string, string[], string[]]> = [
    // Correction A positives: denial identity alone, never an error or ordering, withholds a context.
    ["a denied leaf tool at root", [init, call(null, [["t", "Bash"]]), ret(null, ["t"], true), fin({ permission_denials: [{ tool_name: "Bash", tool_use_id: "t", tool_input: {} }] })], ["error"]],
    ["a denied leaf tool inside a valid sub-agent", [init, call(null, [["p", "Task"]]), call("p", [["t", "Bash"]]), ret("p", ["t"], true), ret(null, ["p"]), fin({ permission_denials: [{ tool_name: "Bash", tool_use_id: "t", tool_input: {} }] })], ["ok", "error"]],
    ["a denied Task with no child", [init, call(null, [["p", "Task"]]), ret(null, ["p"], true), fin({ permission_denials: [{ tool_name: "Task", tool_use_id: "p", tool_input: {} }] })], ["error"]],
    ["an unrelated denied sibling next to a valid sub-agent", [init, call(null, [["p", "Task"], ["q", "Task"]]), ret(null, ["q"], true), call("p", [["t", "Read"]]), ret("p", ["t"]), ret(null, ["p"]),
      fin({ permission_denials: [{ tool_name: "Task", tool_use_id: "q", tool_input: {} }] })], ["ok", "error", "ok"]],
    ["a Task that errored without any denial, with child output", [init, call(null, [["p", "Task"]]), call("p", [["t", "Read"]]), ret("p", ["t"]), ret(null, ["p"], true), fin()], ["error", "ok"]],
    ["root calls with explicit null parents", [init, call(null, [["r", "Read"]]), ret(null, ["r"]), fin()], ["ok"]],
    ["proper sidechain: Task p, child call and result under p, p's result at root", [init, call(null, [["p", "Task"]]), call("p", [["t", "Read"]]), ret("p", ["t"]), ret(null, ["p"]), fin()], ["ok", "ok"]],
    ["the current Agent tool name", [init, call(null, [["p", "Agent"]]), call("p", [["t", "Read"]]), ret("p", ["t"]), ret(null, ["p"]), fin()], ["ok", "ok"]],
    ["nested sub-agents: Task in Task", [init, call(null, [["p", "Task"]]), call("p", [["n", "Task"]]), call("n", [["t", "Read"]]), ret("n", ["t"]), ret("p", ["n"]), ret(null, ["p"]), fin()], ["ok", "ok", "ok"]],
    ["parallel sibling sub-agents with interleaved lines", [init, call(null, [["p", "Task"], ["q", "Task"]]), call("p", [["a", "Read"]]), call("q", [["b", "Bash"]]),
      ret("q", ["b"], true), ret("p", ["a"]), ret(null, ["p", "q"]), fin()], ["ok", "ok", "ok", "error"]],
    ["asynchronous launch: the Task's result returns before its sub-agent's output", [init, call(null, [["p", "Task"]]), ret(null, ["p"]), call("p", [["t", "Read"]]), ret("p", ["t"]), fin()], ["ok", "ok"]],
    ["a sub-agent call with no result", [init, call(null, [["p", "Task"]]), call("p", [["t", "Read"]]), ret(null, ["p"]), fin()], ["ok", "no_result"]],
    ["a denied call with an error result", [init, call(null, [["t", "Bash"]]), ret(null, ["t"], true), fin({ permission_denials: [{ tool_name: "Bash", tool_use_id: "t", tool_input: {} }] })], ["error"]],
    ["a denied call with no result", [init, call(null, [["t", "Bash"]]), fin({ permission_denials: [{ tool_name: "Bash", tool_use_id: "t", tool_input: {} }] })], ["no_result"]],
    ["a split message: text and tool_use of one id in one context", [init, call(null, [["p", "Task"]]), say("p", { id: "m1", stop_reason: "tool_use" }), call("p", [["t", "Read"]], { id: "m1", stop_reason: "tool_use" }),
      ret("p", ["t"]), ret(null, ["p"]), fin()], ["ok", "ok"]],
    ["zero calls", [init, say(null), fin()], []],
  ];
  for (const [name, lines, results] of positives) {
    it(`positive: ${name} stays recorded`, () => {
      const t = parse(lines);
      expect(t.activity).toMatchObject({ status: "recorded", call_count: results.length });
      expect((t.activity as unknown as { calls: Array<{ result: string }> }).calls.map((c) => c.result).sort()).toEqual([...results].sort());
    });
  }
  it("context bookkeeping stays bounded: contexts are read call ids (≤ 256 chars) and message ids are capped", () => {
    const c = new StreamTranscriptCollector(1 << 20);
    c.push([init, call(null, [["p", "Task"]])].join("\n") + "\n");
    for (let i = 0; i < 3000; i++) c.push(say("p", { id: `m${i}`, stop_reason: "tool_use" }) + "\n");
    expect((c as unknown as { toolStopIds: Map<string, unknown> }).toolStopIds.size).toBeLessThanOrEqual(1000);
    c.push(fin() + "\n");
    expect(c.end().activity.status).toBe("unavailable");
  });
});
