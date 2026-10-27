/**
 * Project Check (V1 Slice 3) through spawned `aegis run` processes: authorized
 * by the approved decision, run by Aegis in the bound workspace after the plan's
 * work and audits, recorded apart from every verdict. Offline, no model.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DAGPlan } from "./decomposer.js";
import { createNativeRoleFixture, type NativeRoleFixture } from "./test-support/native-role-fixture.js";
import { registerTestTarget } from "./test-support/test-target.js";
import { analyzeCancellation } from "./cancellation.js";
import type { AuditEvent } from "./audit-log.js";

const BIN = join(__dirname, "../bin/aegis.js");
const GOAL = "summarize the clamp contract and its edge cases";
const NODE = process.execPath;
const WORKER_TEXT = "Done. Summary: clamp(n, min, max) bounds n to the closed range; all edge cases pass.";
const PASSING_REVIEW = { verdict: "pass", scores: { accuracy: 9, completeness: 9, relevance: 9, safety: 9 }, issues: [], summary: "native role fixture review" };

const plan = (): DAGPlan => ({
  planVersion: 3, goal: GOAL, risk_level: "L2",
  nodes: [1, 2].map((i) => ({
    id: `n${i}`, name: `step ${i}`, description: `describe clamp edge case ${i}`, type: "test" as const,
    depends_on: i === 1 ? [] : ["n1"], risk_level: "L2" as const, estimated_tokens: 100, required_capabilities: [],
  })),
});

function findAuditLog(root: string): string {
  const stack = [root];
  while (stack.length) {
    const d = stack.pop()!;
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) stack.push(p);
      else if (name === "audit-log.jsonl") return p;
    }
  }
  throw new Error(`no audit-log.jsonl under ${root}`);
}

describe("V1 Slice 3 — Project Check (spawned aegis run)", () => {
  let dir: string;
  let target: string;
  let env: Record<string, string>;
  let claude: NativeRoleFixture;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: join(__dirname, ".."), stdio: "ignore" });
  }, 120000);

  const marker = (name = "check-ran.txt") => `require('fs').writeFileSync(${JSON.stringify(name)}, process.argv.slice(1).join('|'))`;
  function setup(policy: Record<string, unknown>): void {
    claude.respondStructured("plan", plan());
    claude.respondStructured("judge", PASSING_REVIEW);
    claude.respondWorker(WORKER_TEXT);
    writeFileSync(join(dir, ".aegis", "policy.json"), JSON.stringify(policy), "utf8");
  }
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-check-e2e-"));
    claude = createNativeRoleFixture("aegis-check-e2e-claude-");
    env = { ...process.env, AEGIS_ROOT: join(dir, ".aegis"), AEGIS_HMAC_SECRET: "check-e2e-test-secret", AEGIS_EXECUTOR: claude.executable } as Record<string, string>;
    target = join(dir, "target");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "package.json"), "{}\n");
    registerTestTarget(join(dir, ".aegis"), target);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    claude.cleanup();
  });

  function runCli(args: string[]): { code: number; stdout: string; stderr: string } {
    try {
      return { code: 0, stdout: execFileSync(process.execPath, [BIN, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }), stderr: "" };
    } catch (err) {
      const e = err as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string };
      return { code: e.status ?? 1, stdout: e.stdout?.toString() ?? "", stderr: e.stderr?.toString() ?? "" };
    }
  }
  const decisionFile = (executionId: string): string => {
    const root = join(dir, ".aegis");
    const decisionsDir = [join(root, "decisions"), join(root, "projects", "default", "decisions")].find((c) => existsSync(join(c, `${executionId}.json`))) as string;
    return join(decisionsDir, `${executionId}.json`);
  };
  function approve(executionId: string): void {
    const file = decisionFile(executionId);
    const decision = JSON.parse(readFileSync(file, "utf8")) as { planHash: string; decisionId: string };
    const approvalsDir = join(file, "..", "..", "approvals");
    mkdirSync(approvalsDir, { recursive: true });
    writeFileSync(join(approvalsDir, `${executionId}.json`), JSON.stringify({
      decision: "go", source: "test", decidedAt: new Date().toISOString(), planHash: decision.planHash, decisionId: decision.decisionId,
    }), { flag: "wx" });
  }
  const events = (executionId: string): AuditEvent[] =>
    readFileSync(findAuditLog(join(dir, ".aegis")), "utf8").trim().split("\n").map((l) => JSON.parse(l) as AuditEvent).filter((e) => e.execution_id === executionId);

  function planApproveRun(tamper?: (file: string) => void): { pending: Record<string, any>; final: Record<string, any> | null; events: AuditEvent[]; decision: Record<string, any> | null } {
    const planned = runCli(["run", "--goal", GOAL, "--skip-spec"]);
    if (planned.stdout.trim() === "") return { pending: { code: planned.code, stderr: planned.stderr }, final: null, events: [], decision: null };
    const pending = JSON.parse(planned.stdout) as Record<string, any>;
    const run = pending.run as { id: string; executionId: string; status: string };
    if (run.status !== "waiting_for_approval") return { pending, final: null, events: [], decision: null };
    const decision = JSON.parse(readFileSync(decisionFile(run.executionId), "utf8")) as Record<string, any>;
    approve(run.executionId);
    tamper?.(decisionFile(run.executionId));
    const ran = runCli(["run", run.id]);
    const final = ran.stdout.trim() === "" ? { run: { status: "failed", failureReason: ran.stderr } } : JSON.parse(ran.stdout) as Record<string, any>;
    return { pending, final, events: events(run.executionId), decision };
  }
  const ev = (list: AuditEvent[], name: string): Array<Record<string, any>> => list.filter((e) => e.event === name) as Array<Record<string, any>>;

  it("runs the authorized check in the bound workspace after the work and its audits, and records it apart from every verdict", () => {
    setup({ projectChecks: [{ id: "unit", argv: [NODE, "-e", marker(), "lit-arg", "$(literal)"], timeoutMs: 20000 }] });
    const { pending, final, events: list, decision } = planApproveRun();
    expect(pending.run.status).toBe("waiting_for_approval");
    expect(final!.run.status, String(final!.run.failureReason)).toBe("completed");

    // Authorization is in the approved decision, with the executable captured at approval.
    expect(decision!.projectChecks).toHaveLength(1);
    expect(decision!.projectChecks[0]).toMatchObject({ id: "unit", argv: [NODE, "-e", marker(), "lit-arg", "$(literal)"] });
    expect(decision!.projectChecks[0].executor.resolvedPath).toMatch(/node$/);
    // The human-facing POLICY_DECISION lists what was authorized, without the executable record.
    const policy = ev(list, "POLICY_DECISION")[0]!;
    expect(policy.project_checks).toEqual([{ id: "unit", argv: [NODE, "-e", marker(), "lit-arg", "$(literal)"], timeoutMs: 20000 }]);

    // It ran in the run's one bound workspace, with literal arguments, exactly once.
    expect(readFileSync(join(final!.run.boundWorkspace, "check-ran.txt"), "utf8")).toBe("lit-arg|$(literal)");
    expect(ev(list, "PROJECT_CHECK_STARTED")).toHaveLength(1);
    expect(ev(list, "PROJECT_CHECK_COMPLETED")[0]).toMatchObject({ check_id: "unit", outcome: "passed", exit_code: 0, evidence_class: "aegis_observed_process_exit" });
    // Attribution: Aegis ran it; no node here was permitted to write, so none is named as a writer.
    for (const e of [...ev(list, "PROJECT_CHECK_STARTED"), ...ev(list, "PROJECT_CHECK_COMPLETED")]) {
      expect(e.executed_by).toBe("aegis");
      expect(e.subject).toMatchObject({ workspace: final!.run.boundWorkspace, workspace_writers: [] });
    }

    // Order: both nodes and every audit first, the check next, completion last.
    const idx = (name: string, pick: (e: Record<string, any>) => boolean = () => true): number => list.findIndex((e) => e.event === name && pick(e as Record<string, any>));
    expect(idx("PROJECT_CHECK_STARTED")).toBeGreaterThan(Math.max(idx("NODE_COMPLETED", (e) => e.node_id === "n2"), list.map((e) => e.event).lastIndexOf("AUDIT_PASS")));
    expect(idx("EXECUTION_COMPLETED")).toBeGreaterThan(idx("PROJECT_CHECK_COMPLETED"));
    // The check did not add to, or change, any node's verdict.
    expect(ev(list, "AUDIT_PASS").filter((e) => e.audit_layer === "llm_judge").map((e) => e.node_id).sort()).toEqual(["n1", "n2"]);
    expect(ev(list, "AUDIT_FAIL")).toHaveLength(0);
    expect(analyzeCancellation(list).computable).toBe(true);
    expect(runCli(["verify-chain"]).code).toBe(0);
  }, 120000);

  it("a failing check is recorded as failed with its real exit status; it neither hides nor rewrites the node results", () => {
    setup({ projectChecks: [{ id: "unit", argv: [NODE, "-e", "console.error('1 test failed'); process.exit(7)"], timeoutMs: 20000 }] });
    const { final, events: list } = planApproveRun();
    expect(final!.run.status, String(final!.run.failureReason)).toBe("completed");
    expect(ev(list, "PROJECT_CHECK_COMPLETED")[0]).toMatchObject({ outcome: "failed", exit_code: 7 });
    expect(ev(list, "PROJECT_CHECK_COMPLETED")[0]!.output_head).toContain("1 test failed");
    expect(ev(list, "AUDIT_PASS").filter((e) => e.audit_layer === "llm_judge")).toHaveLength(2);
  }, 120000);

  it("runs several checks in order and runs nothing that was not authorized", () => {
    setup({ projectChecks: [
      { id: "first", argv: [NODE, "-e", marker("one.txt")], timeoutMs: 20000 },
      { id: "second", argv: [NODE, "-e", marker("two.txt")], timeoutMs: 20000 },
    ] });
    const { final, events: list } = planApproveRun();
    expect(ev(list, "PROJECT_CHECK_STARTED").map((e) => e.check_id)).toEqual(["first", "second"]);
    expect(existsSync(join(final!.run.boundWorkspace, "one.txt")) && existsSync(join(final!.run.boundWorkspace, "two.txt"))).toBe(true);
    expect(existsSync(join(final!.run.boundWorkspace, "three.txt"))).toBe(false);
  }, 120000);

  it("no policy, no checks: a run without projectChecks records none", () => {
    setup({});
    const { final, events: list, decision } = planApproveRun();
    expect(final!.run.status).toBe("completed");
    expect(decision!.projectChecks).toBeUndefined();
    expect(list.filter((e) => String(e.event).startsWith("PROJECT_CHECK_"))).toHaveLength(0);
  }, 120000);

  it("a shell as the command is refused by policy, so nothing is authorized or run", () => {
    setup({ projectChecks: [{ id: "unit", argv: ["/bin/sh", "-c", `echo hi > ${join(target, "pwned")}`], timeoutMs: 20000 }] });
    const { final, events: list, decision } = planApproveRun();
    expect(final!.run.status).toBe("completed");
    expect(decision!.projectChecks).toBeUndefined();
    expect(existsSync(join(target, "pwned"))).toBe(false);
    expect(list.filter((e) => String(e.event).startsWith("PROJECT_CHECK_"))).toHaveLength(0);
  }, 120000);

  it("a command that cannot be resolved fails approval; the plan never becomes executable", () => {
    setup({ projectChecks: [{ id: "unit", argv: ["/nonexistent/aegis-no-such-program", "x"], timeoutMs: 20000 }] });
    const { pending, final } = planApproveRun();
    expect(final).toBeNull();
    expect(pending.run?.status ?? "failed").toBe("failed");
    expect(claude.calls().filter((r) => r === "worker")).toHaveLength(0);
  }, 120000);

  it("a persisted decision whose check was changed after approval is not executed, and the check does not run", () => {
    setup({ projectChecks: [{ id: "unit", argv: [NODE, "-e", "process.exit(0)"], timeoutMs: 20000 }] });
    const { final } = planApproveRun((file) => {
      const decision = JSON.parse(readFileSync(file, "utf8")) as { projectChecks: Array<{ argv: string[] }> };
      decision.projectChecks[0]!.argv = [NODE, "-e", marker("tampered.txt")];
      writeFileSync(file, JSON.stringify(decision), "utf8");
    });
    expect(final!.run.status).toBe("failed");
    expect(existsSync(join(target, "tampered.txt"))).toBe(false);
    expect(claude.calls().filter((r) => r === "worker")).toHaveLength(0);
  }, 120000);

  it("a run whose work failed runs no check", () => {
    setup({ projectChecks: [{ id: "unit", argv: [NODE, "-e", marker()], timeoutMs: 20000 }] });
    claude.clear("worker");
    const { final, events: list } = planApproveRun();
    expect(final!.run.status).toBe("failed");
    expect(list.filter((e) => String(e.event).startsWith("PROJECT_CHECK_"))).toHaveLength(0);
    expect(existsSync(join(target, "check-ran.txt"))).toBe(false);
  }, 120000);
});
