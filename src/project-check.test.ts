/**
 * Project Check (V1 Slice 3): policy grammar, the no-shell execution contract,
 * and what is recorded. Real processes (node itself), offline, no model.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog, type AuditEvent } from "./audit-log.js";
import { CANCELLATION_CONTRACT, TERMINATION_SCOPE, analyzeCancellation, ensureCoverageAnchor } from "./cancellation.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";
import {
  isProjectCheckList,
  parseProjectChecks,
  projectCheckArgvProblem,
  projectCheckMaterial,
  runProjectChecks,
  workspaceProducers,
  type ProjectCheckGrant,
} from "./project-check.js";
import { createNativeCodexFixture } from "./test-support/native-codex-fixture.js";

const NODE = process.execPath;
const RUN = "run_check_unit";
const EXEC = "exec_check_unit";

describe("project check policy grammar", () => {
  const ok = { id: "unit", argv: [NODE, "--test"], timeoutMs: 5000 };
  it("accepts exact argv checks, defaulting the timeout", () => {
    expect(parseProjectChecks([{ id: "unit", argv: ["go", "test", "./..."] }])).toEqual([{ id: "unit", argv: ["go", "test", "./..."], timeoutMs: 120000 }]);
    expect(isProjectCheckList(parseProjectChecks([ok]), false)).toBe(true);
  });
  it.each([
    ["no checks", []],
    ["more than 8 checks", Array.from({ length: 9 }, (_, i) => ({ id: `c${i}`, argv: ["go", "vet"] }))],
    ["a duplicate id", [ok, ok]],
    ["an upper-case id", [{ ...ok, id: "Unit" }]],
    ["an id with a path", [{ ...ok, id: "../x" }]],
    ["an empty argv", [{ ...ok, argv: [] }]],
    ["an empty argument", [{ ...ok, argv: [NODE, ""] }]],
    ["a non-string argument", [{ ...ok, argv: [NODE, 3] }]],
    ["a NUL in an argument", [{ ...ok, argv: [NODE, "a\0b"] }]],
    ["an over-long argument", [{ ...ok, argv: [NODE, "x".repeat(513)] }]],
    ["too many arguments", [{ ...ok, argv: [NODE, ...Array.from({ length: 16 }, () => "x")] }]],
    ["a command line string instead of argv", [{ id: "unit", argv: "npm test" }]],
    ["a timeout under 1 s", [{ ...ok, timeoutMs: 10 }]],
    ["a timeout over 10 min", [{ ...ok, timeoutMs: 700000 }]],
    ["not an array", { unit: ok }],
  ])("rejects %s", (_name, value) => {
    expect(parseProjectChecks(value)).toBeNull();
  });
  it.each(["sh", "bash", "/bin/zsh", "/usr/bin/env", "sudo", "pwsh", "cmd.exe", "xargs"])("refuses the generic shell or wrapper %s", (command) => {
    expect(projectCheckArgvProblem([command, "-c", "true"])).toMatch(/generic shell or privilege wrapper/);
    expect(parseProjectChecks([{ id: "x", argv: [command, "-c", "true"] }])).toBeNull();
  });
  it("requires the approval-time identity on an executable list", () => {
    const grants: ProjectCheckGrant[] = [{ id: "unit", argv: [NODE, "--test"], timeoutMs: 5000 }];
    expect(isProjectCheckList(grants, true)).toBe(false);
    expect(isProjectCheckList([{ ...grants[0]!, executor: resolveLocalExecutorIdentity({ command: NODE }) }], true)).toBe(true);
    expect(projectCheckMaterial(grants)).not.toEqual(projectCheckMaterial([{ ...grants[0]!, argv: [NODE, "--other"] }]));
  });
});

describe("running project checks", () => {
  let dir: string;
  let workspace: string;
  let log: AuditLog;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-check-unit-"));
    workspace = mkdtempSync(join(tmpdir(), "aegis-check-ws-"));
    log = new AuditLog(join(dir, "audit-log.jsonl"), "project-check-unit-secret");
    ensureCoverageAnchor(log, EXEC, { run_id: RUN });
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });

  const grant = (id: string, script: string, extra: string[] = [], timeoutMs = 20000): ProjectCheckGrant =>
    ({ id, argv: [NODE, "-e", script, ...extra], timeoutMs, executor: resolveLocalExecutorIdentity({ command: NODE }) });
  const events = (): Array<Record<string, any>> => log.read(EXEC) as AuditEvent[] as Array<Record<string, any>>;
  const named = (name: string) => events().filter((e) => e.event === name);
  const run = (checks: ProjectCheckGrant[]) => runProjectChecks({ runId: RUN, executionId: EXEC, auditLog: log, checks, workspace });

  it("records a passing and a failing check separately, with the actual exit status", async () => {
    const records = await run([grant("ok", "process.exit(0)"), grant("bad", "process.stderr.write('assertion failed\\n'); process.exit(3)")]);
    expect(records.map((r) => [r.check_id, r.outcome, r.exit_code])).toEqual([["ok", "passed", 0], ["bad", "failed", 3]]);
    const completed = named("PROJECT_CHECK_COMPLETED");
    expect(completed[0]).toMatchObject({ check_id: "ok", outcome: "passed", exit_code: 0, evidence_class: "aegis_observed_process_exit", termination: "not_applicable" });
    expect(completed[1]).toMatchObject({ check_id: "bad", outcome: "failed", exit_code: 3 });
    expect(completed[1]!.output_head).toContain("assertion failed");
    expect(completed[1]!.output_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(named("PROJECT_CHECK_STARTED").map((e) => e.check_id)).toEqual(["ok", "bad"]);
    expect(named("PROJECT_CHECK_STARTED")[0]).toMatchObject({ cwd: workspace, argv: [NODE, "-e", "process.exit(0)"] });
  });

  it("runs in the bound workspace, with literal arguments: nothing is expanded by a shell", async () => {
    const script = "require('fs').writeFileSync('args.json', JSON.stringify(process.argv.slice(1)))";
    await run([grant("lit", script, [";touch pwned", "$(id)", "*", "a b", "`x`", "&& echo hi"])]);
    expect(JSON.parse(readFileSync(join(workspace, "args.json"), "utf8"))).toEqual([";touch pwned", "$(id)", "*", "a b", "`x`", "&& echo hi"]);
    expect(existsSync(join(workspace, "pwned"))).toBe(false);
  });

  it("keeps only bounded output but counts and digests what it kept", async () => {
    await run([grant("big", "process.stdout.write('x'.repeat(300*1024)); process.stdout.write('END')")]);
    const done = named("PROJECT_CHECK_COMPLETED")[0]!;
    expect(done.output_bytes).toBe(300 * 1024 + 3);
    expect(done.output_truncated).toBe(true);
    expect(done.output_head.length).toBeLessThanOrEqual(1024);
    expect(done).not.toHaveProperty("output_tail", expect.stringContaining("END"));
  });

  it("a check past its timeout is stopped and the exit is confirmed because the process closed", async () => {
    const [record] = await run([grant("slow", "setInterval(()=>{},1000)", [], 1000)]);
    expect(record).toMatchObject({ outcome: "timed_out", termination: "confirmed" });
    expect(named("INVOCATION_SETTLED")[0]).toMatchObject({ role: "project_check", business_outcome: "timed_out", resource_outcome: "exited_and_closed" });
  });

  it("is an admitted and settled invocation, so cancellation analysis counts it", async () => {
    await run([grant("ok", "process.exit(0)")]);
    expect(named("INVOCATION_ADMITTED")[0]).toMatchObject({ role: "project_check" });
    expect(named("INVOCATION_SETTLED")[0]).toMatchObject({ business_outcome: "completed", resource_outcome: "exited_and_closed", observed_by: "project_check_runner" });
    expect(analyzeCancellation(events() as AuditEvent[]).computable).toBe(true);
  });

  const requestCancellation = (): void => {
    log.append("CANCELLATION_REQUESTED", EXEC, {
      source: "terminal", cancel_request_id: "cancel_check", cancellation_contract: CANCELLATION_CONTRACT,
      settle_deadline_ms: Date.now() + 30_000, termination_scope: TERMINATION_SCOPE,
    });
  };

  it("a cancellation request stops a running check and skips the rest", async () => {
    const pending = run([grant("hang", "setInterval(()=>{},1000)"), grant("after", "process.exit(0)")]);
    await new Promise((resolve) => setTimeout(resolve, 600));
    requestCancellation();
    const records = await pending;
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ check_id: "hang", outcome: "cancelled", termination: "confirmed" });
    expect(named("PROJECT_CHECK_SKIPPED")[0]).toMatchObject({ check_id: "after", reason: "cancellation_requested" });
    expect(analyzeCancellation(events() as AuditEvent[]).confirmable).toBe(true);
  });

  it("nothing starts once a cancellation is already requested", async () => {
    requestCancellation();
    expect(await run([grant("ok", "process.exit(0)")])).toEqual([]);
    expect(named("PROJECT_CHECK_STARTED")).toHaveLength(0);
    expect(named("PROJECT_CHECK_SKIPPED")).toHaveLength(1);
  });

  it("an executable whose bytes changed after approval is not run", async () => {
    const fx = createNativeCodexFixture();
    try {
      const identity = resolveLocalExecutorIdentity({ command: fx.executable });
      appendFileSync(fx.executable, "tamper");
      const [record] = await run([{ id: "tampered", argv: [fx.executable], timeoutMs: 5000, executor: identity }]);
      expect(record).toMatchObject({ outcome: "identity_mismatch" });
      expect(fx.callCount()).toBe(0);
      expect(named("PROJECT_CHECK_COMPLETED")[0]).toMatchObject({ outcome: "identity_mismatch" });
    } finally {
      fx.cleanup();
    }
  });

  it("a grant without an approved identity is not run", async () => {
    const [record] = await run([{ id: "noid", argv: [NODE, "-e", "process.exit(0)"], timeoutMs: 5000 }]);
    expect(record).toMatchObject({ outcome: "identity_mismatch" });
  });
});


describe("attribution: Aegis ran it, and these harnesses could have written what it checked", () => {
  const events = (list: Array<Record<string, unknown>>): AuditEvent[] => list.map((e, i) => ({ ts: "t", seq: i, hmac: "h", ...e })) as unknown as AuditEvent[];
  const policy = (nodes: Record<string, boolean>, execution_id = EXEC) => ({ event: "POLICY_DECISION", execution_id,
    nodes: Object.fromEntries(Object.entries(nodes).map(([id, w]) => [id, { allowFileWrite: w }])) });
  const done = (node_id: string, harness: string, model: string, execution_id = EXEC, node_type = "implement") =>
    ({ event: "NODE_COMPLETED", execution_id, node_id, harness, model, node_type });

  it("lists only completed nodes whose approved policy allowed file writes, with the recorded harness and model", () => {
    const list = events([
      policy({ n1: true, n2: false, n3: true }),
      done("n1", "codex", "gpt-5-codex"), done("n2", "claude", "claude-sonnet-4-6", EXEC, "test"),
      { event: "NODE_FAILED", execution_id: EXEC, node_id: "n3" },
      done("n1", "codex", "gpt-5-codex"),
    ]);
    expect(workspaceProducers(list, EXEC)).toEqual([{ node_id: "n1", node_type: "implement", harness: "codex", model: "gpt-5-codex" }]);
  });
  it("ignores another execution, a node with no recorded harness is shown as unknown, and no write permission means none listed", () => {
    expect(workspaceProducers(events([policy({ n1: true }, "other"), done("n1", "claude", "m", "other")]), EXEC)).toEqual([]);
    expect(workspaceProducers(events([policy({ n1: true }), { event: "NODE_COMPLETED", execution_id: EXEC, node_id: "n1" }]), EXEC))
      .toEqual([{ node_id: "n1", node_type: null, harness: null, model: null }]);
    expect(workspaceProducers(events([policy({ n1: false }), done("n1", "claude", "m")]), EXEC)).toEqual([]);
    expect(workspaceProducers(events([policy({ n1: true }), policy({ n1: false }), done("n1", "claude", "m")]), EXEC)).toEqual([]);
  });
});

describe("check records carry their attribution", () => {
  it("marks every check event as executed by Aegis and names the workspace and its possible writers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aegis-check-attr-"));
    const workspace = mkdtempSync(join(tmpdir(), "aegis-check-attr-ws-"));
    try {
      const log = new AuditLog(join(dir, "audit-log.jsonl"), "project-check-attr-secret");
      ensureCoverageAnchor(log, EXEC, { run_id: RUN });
      log.append("POLICY_DECISION", EXEC, { nodes: { n1: { allowFileWrite: true } } });
      log.append("NODE_COMPLETED", EXEC, { node_id: "n1", node_type: "implement", harness: "codex", model: "gpt-5-codex" });
      await runProjectChecks({
        runId: RUN, executionId: EXEC, auditLog: log, workspace,
        checks: [{ id: "unit", argv: [NODE, "-e", "process.exit(0)"], timeoutMs: 20000, executor: resolveLocalExecutorIdentity({ command: NODE }) }],
      });
      for (const e of log.read(EXEC).filter((x) => String(x.event).startsWith("PROJECT_CHECK_")) as Array<Record<string, any>>) {
        expect(e.executed_by).toBe("aegis");
        expect(e.subject).toEqual({
          workspace,
          workspace_writers: [{ node_id: "n1", node_type: "implement", harness: "codex", model: "gpt-5-codex" }],
          basis: "nodes that completed and whose approved policy allowed file writes",
        });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
