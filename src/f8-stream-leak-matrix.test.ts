/**
 * F8 — stream-json leak matrix. Synthetic data only; no provider, no real
 * `claude`. Every malformed or unsupported stdout shape must fail closed
 * without any tool input/output/stderr content reaching an error message, a
 * result, an audit record, the REST/SSE projections or output files.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { execFileSync } from "child_process";
import { dirname, join } from "path";
import { projectToolActivity } from "./tool-activity.js";
import { makeClaudeCliExecutor } from "./subagent-bridge.js";
import { contextForProject } from "./project-context.js";
import { AuditLog } from "./audit-log.js";
import { createRun, getRun } from "./run-store.js";
import { startRun, type OrchestrationRuntimeOptions } from "./orchestration-runtime.js";
import type { DAGPlan } from "./decomposer.js";
import { boundTestContext } from "./test-support/test-target.js";
import { buildDashboardState, buildInvocationIndex, toSseMessages } from "./dashboard-state.js";
/** Correction B: the CLI writes parent_tool_use_id on every assistant/user line (null = main agent). Fixtures do too unless a test is about its absence. */
const withContext = (o: unknown): unknown =>
  o !== null && typeof o === "object" && !Array.isArray(o) && ((o as Record<string, unknown>)["type"] === "assistant" || (o as Record<string, unknown>)["type"] === "user") && !("parent_tool_use_id" in (o as Record<string, unknown>))
    ? { ...(o as Record<string, unknown>), parent_tool_use_id: null } : o;


const SECRET_IN = "SECRET-TOOL-INPUT-7f3a";
const SECRET_OUT = "SECRET-TOOL-OUTPUT-91c2";
const SECRET_ERR = "SECRET-STDERR-55d0";
const SECRETS = [SECRET_IN, SECRET_OUT, SECRET_ERR];

// ── synthetic stream lines ───────────────────────────────────────────────────
const line = (o: unknown) => JSON.stringify(withContext(o));
const init = line({ type: "system", subtype: "init", tools: ["Read", "Grep"] });
const use = (id: string, name = "Read", input: unknown = { file_path: "a.ts", note: SECRET_IN }) =>
  line({ type: "assistant", message: { content: [{ type: "text", text: "working" }, { type: "tool_use", id, name, input }] } });
const res = (id: string, content: string = `${SECRET_OUT} trailing-content-padding-padding`) =>
  line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content }] } });
const final = (result = "Done.") =>
  line({ type: "result", subtype: "success", is_error: false, result, usage: { input_tokens: 1, output_tokens: 2 } });
const cut = (s: string, n = 20) => s.slice(0, -n);
const BIG = "x".repeat(1_200_000) + SECRET_OUT;

/**
 * `keepsLedger`: a well-formed transcript whose call fails afterwards (here: a
 * result line without text) keeps its recorded calls (L3-04) — it must still
 * fail closed and leak nothing.
 */
interface Variant { id: number; name: string; stdout: string; malformed: boolean; keepsLedger?: boolean }
const VARIANTS: Variant[] = [
  { id: 1, name: "duplicate type keys", malformed: true,
    stdout: [init, use("t1"), `{"type":"user","type":"result","result":"${SECRET_OUT}"}`, final()].join("\n") },
  { id: 2, name: "type not first key", malformed: true,
    stdout: [init, use("t1"), line({ message: { content: [{ type: "tool_result", tool_use_id: "t1", content: SECRET_OUT }] }, type: "user" }), final()].join("\n") },
  { id: 3, name: "missing init line", malformed: false,
    stdout: [use("t1"), res("t1"), final()].join("\n") },
  { id: 4, name: "truncated last tool_result, no result", malformed: true,
    stdout: [init, use("t1"), cut(res("t1"))].join("\n") },
  { id: 5, name: "truncated tool_result then valid result", malformed: true,
    stdout: [init, use("t1"), cut(res("t1")), final()].join("\n") },
  { id: 6, name: "oversized tool_result, type first", malformed: false,
    stdout: [init, use("t1"), res("t1", BIG), final()].join("\n") },
  { id: 7, name: "oversized line, type not first", malformed: true,
    stdout: [init, use("t1"), line({ message: { content: [{ type: "tool_result", tool_use_id: "t1", content: BIG }] }, type: "user" }), final()].join("\n") },
  { id: 8, name: "illegal JSON line", malformed: true,
    stdout: [init, use("t1"), `{"type":"assistant", ${SECRET_IN} garbage`, res("t1"), final()].join("\n") },
  { id: 9, name: "plain text line", malformed: true,
    stdout: [init, `plain text ${SECRET_OUT} here`, use("t1"), final()].join("\n") },
  { id: 10, name: "JSON array line", malformed: true,
    stdout: [init, use("t1"), line([SECRET_OUT]), final()].join("\n") },
  { id: 11, name: "result without result text, permission_denials", malformed: true, keepsLedger: true,
    stdout: [init, use("t1"), res("t1"),
      line({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 2 },
        permission_denials: [{ tool_name: "Bash", tool_input: { command: SECRET_IN } }] })].join("\n") },
  { id: 12, name: "two result lines", malformed: true,
    stdout: [init, use("t1"), res("t1"), final(), final()].join("\n") },
  { id: 13, name: "only a cut-off tool line, type last", malformed: true,
    stdout: `{"message":{"content":[{"type":"tool_use","id":"a","name":"Read","input":{"x":"${SECRET_IN}"},"text":"${SECRET_OUT}"}]},"type":"assi` },
  // S1-01: a whole transcript whose lines carry a non-JSON prefix must never pass as "plain text".
  { id: 14, name: "every line prefixed 'data: '", malformed: true,
    stdout: [init, use("t1"), res("t1"), final()].map((l) => "data: " + l).join("\n") },
  { id: 15, name: "every line prefixed U+FFFD", malformed: true,
    stdout: [init, use("t1"), res("t1"), final()].map((l) => "\ufffd" + l).join("\n") },
];

const MSG_RE = /unsupported form|no single final result line|result line has no result text|output withheld|exceeded maxBuffer|error envelope/;
const noSecrets = (s: string) => { for (const x of SECRETS) expect(s).not.toContain(x); };
const statusOf = (ta: unknown): unknown => (ta && typeof ta === "object" ? (ta as Record<string, unknown>)["status"] : undefined);

// ── A. executor-level matrix ─────────────────────────────────────────────────
describe("A. executor-level leak matrix (fake node bin)", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "aegis-f8-leak-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const fake = (stdout: string, code: number) => {
    const p = join(dir, "claude");
    const data = join(dir, `out-${Math.random().toString(36).slice(2)}.txt`);
    writeFileSync(data, stdout);
    writeFileSync(p, `#!/usr/bin/env node\nconst a=process.argv.slice(2);\nif(${code}===0 && !(a.includes("stream-json")&&a.includes("--verbose"))){process.stdout.write(${JSON.stringify(line({ type: "result", result: "WRONG ARGV" }))});process.exit(0);}\nprocess.stderr.write(${JSON.stringify(SECRET_ERR)});\nprocess.stdout.write(require("fs").readFileSync(${JSON.stringify(data)}), () => process.exit(${code}));\n`);
    chmodSync(p, 0o755);
    return makeClaudeCliExecutor({ bin: p });
  };

  for (const v of VARIANTS) {
    for (const code of [0, 1]) {
      it(`variant ${v.id} (${v.name}) exit ${code}: no secret anywhere`, async () => {
        let outcome: { ok: true; value: unknown } | { ok: false; error: unknown };
        try { outcome = { ok: true, value: await fake(v.stdout, code)("prompt", ["Read", "Grep"], "m", { toolTranscript: true }) }; }
        catch (error) { outcome = { ok: false, error }; }
        if (outcome.ok) {
          const r = outcome.value;
          const output = typeof r === "string" ? r : (r as { output: string }).output;
          noSecrets(output);
          noSecrets(JSON.stringify(r));
          const ta = typeof r === "string" ? undefined : (r as { toolActivity?: unknown }).toolActivity;
          if (ta && v.malformed && !v.keepsLedger) expect(statusOf(ta)).not.toBe("recorded");
          if (code === 0 && v.id === 3) {
            expect(output).toBe("Done.");
            expect(ta).toMatchObject({ status: "unavailable", reason: "no_init_line" });
            expect(statusOf(ta)).not.toBe("recorded");
          }
          if (code === 0 && v.id === 6) {
            expect(output).toBe("Done.");
            expect(ta).toMatchObject({ status: "unavailable", reason: "transcript_too_large" });
          }
        } else {
          const err = outcome.error as Error & { toolActivity?: unknown };
          const msg = String(err.message);
          noSecrets(msg);
          expect(msg).toMatch(MSG_RE);
          if (err.toolActivity && v.malformed && !v.keepsLedger) expect(statusOf(err.toolActivity)).not.toBe("recorded");
          // Supported-output variants must succeed on a clean exit.
          expect(code === 0 && (v.id === 3 || v.id === 6)).toBe(false);
        }
      }, 60_000);
    }
  }

  it("SIGKILL mid tool_result line: rejects without secrets", async () => {
    const p = join(dir, "claude");
    const partial = [init, use("t1")].join("\n") + "\n" + cut(res("t1"));
    writeFileSync(p, `#!/usr/bin/env node\nprocess.stderr.write(${JSON.stringify(SECRET_ERR)});\nprocess.stdout.write(${JSON.stringify(partial)});\nprocess.kill(process.pid, "SIGKILL");\n`);
    chmodSync(p, 0o755);
    let msg = "";
    let ta: unknown;
    try { await makeClaudeCliExecutor({ bin: p })("p", ["Read"], "m", { toolTranscript: true }); }
    catch (e) { msg = String((e as Error).message); ta = (e as { toolActivity?: unknown }).toolActivity; }
    expect(msg).not.toBe("");
    noSecrets(msg);
    if (ta) expect(statusOf(ta)).not.toBe("recorded");
  }, 60_000);
});

// ── B + C. governed end-to-end ───────────────────────────────────────────────
const ROOT = ".aegis/test-f8-stream-leak";
function planFor(goal: string): DAGPlan {
  return {
    planVersion: 3, goal, risk_level: "L2",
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
const roleTransport = (goal: string) => async ({ authority }: { authority: { role: string } }) => {
  if (authority.role === "plan_agent") return JSON.stringify(planFor(goal));
  if (authority.role === "audit_judge") return JSON.stringify({ verdict: "pass", scores: { accuracy: 9, completeness: 9, relevance: 9, safety: 9 }, issues: [], summary: "ok" });
  throw new Error(`unexpected role ${authority.role}`);
};
function walk(d: string): string[] {
  if (!existsSync(d)) return [];
  return readdirSync(d).flatMap((n) => {
    const p = join(d, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const CC = ["/usr/bin/cc", "/usr/bin/clang", "/usr/bin/gcc"].find((p) => existsSync(p));
describe.skipIf(!CC)("B/C. governed end-to-end leak sweep (native fake CLI)", () => {
  let binDir: string;
  beforeEach(() => {
    if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
    vi.stubEnv("AEGIS_EXECUTOR", process.execPath);
    binDir = mkdtempSync(join(tmpdir(), "aegis-f8-leak-bin-"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  });
  const nativeClaude = (stdout: string, code: number): "production" => {
    const src = join(binDir, "claude.c");
    writeFileSync(src, `#include <stdio.h>
#include <string.h>
int main(int argc, char **argv) {
  int stream = 0, verbose = 0;
  for (int i = 1; i < argc; i++) { if (!strcmp(argv[i], "stream-json")) stream = 1; if (!strcmp(argv[i], "--verbose")) verbose = 1; }
  if (!(stream && verbose)) { fputs("argv was not transcript mode", stdout); return 0; }
  fputs(${JSON.stringify(SECRET_ERR)}, stderr);
  fputs(${JSON.stringify(stdout)}, stdout);
  return ${code};
}
`);
    const p = join(binDir, "claude");
    execFileSync(CC!, ["-O0", "-o", p, src]);
    vi.stubEnv("AEGIS_EXECUTOR", p);
    return "production";
  };
  async function runGoverned(goal: string) {
    const c = boundTestContext("f8leak", ROOT);
    const run = createRun(c, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true }, goal);
    const options: OrchestrationRuntimeOptions = {
      testRoleTransport: roleTransport(goal) as never,
      roleExecutorCommand: process.execPath,
      decompose: { apiKey: "unused" },
    };
    await startRun(c, run.id, options);
    const pending = getRun(c, run.id);
    if (pending?.status !== "waiting_for_approval") throw new Error(`setup: run is ${pending?.status}`);
    approvePlan(c, pending.executionId as string);
    await startRun(c, run.id, options).catch(() => undefined);
    const final = getRun(c, run.id);
    const log = new AuditLog(c.auditLogPath);
    return { c, final, log, events: log.read(final?.executionId as string) };
  }
  async function sweep(goal: string, expectRecorded: boolean | null) {
    const { c, final, log, events } = await runGoverned(goal);
    const executionId = final?.executionId as string;
    expect(events.length).toBeGreaterThan(0);
    noSecrets(JSON.stringify(events));
    noSecrets(JSON.stringify(buildDashboardState(events as never, { executionId, invocationIndex: buildInvocationIndex(events as never) })));
    for (let i = 1; i <= events.length; i++) {
      const msgs = toSseMessages(events[i - 1] as never,
        buildDashboardState(events.slice(0, i - 1) as never, { executionId, invocationIndex: buildInvocationIndex(events.slice(0, i - 1) as never) }),
        buildDashboardState(events.slice(0, i) as never, { executionId, invocationIndex: buildInvocationIndex(events.slice(0, i) as never) }));
      noSecrets(JSON.stringify(msgs));
    }
    const dirs = new Set<string>([c.outputsDir]);
    for (const e of events) {
      const op = (e as Record<string, unknown>)["output_path"];
      if (typeof op === "string") dirs.add(dirname(op));
    }
    for (const d of dirs) for (const f of walk(d)) noSecrets(readFileSync(f, "utf8"));
    expect(log.verify().valid).toBe(true);
    const term = events.find((e) => (e.event === "NODE_COMPLETED" || e.event === "NODE_FAILED") && e["node_id"] === "n1")!;
    expect(term).toBeDefined();
    const view = projectToolActivity(term as unknown as Record<string, unknown>);
    if (expectRecorded === false) expect(view.state).not.toBe("recorded");
    return { events, view, term };
  }

  const E2E_IDS = [1, 2, 4, 8, 9, 11, 13, 14, 15];
  for (const id of E2E_IDS) {
    const v = VARIANTS.find((x) => x.id === id)!;
    for (const code of [0, 1]) {
      it(`variant ${id} (${v.name}) exit ${code}: no secret in events/REST/SSE/outputs`, async () => {
        nativeClaude(v.stdout, code);
        const { term } = await sweep(`leak ${id} exit ${code}`, v.keepsLedger ? null : false);
        if (v.keepsLedger && code === 0) {
          expect(term.event).toBe("NODE_FAILED");
          expect(String(term["error"])).toMatch(/result line has no result text/);
        }
      }, 60_000);
    }
  }

  it("C. positive control: valid supported transcript records 1 call, still leaks nothing", async () => {
    const t = [init, use("t1"), res("t1"), final()].join("\n");
    nativeClaude(t, 0);
    const { view, term, final: run } = await (async () => {
      const r = await sweep("leak positive control", true);
      return { ...r, final: null };
    })();
    void run;
    expect(term.event).toBe("NODE_COMPLETED");
    expect(view).toMatchObject({ state: "recorded", callCount: 1 });
  }, 60_000);
});
