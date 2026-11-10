/**
 * I-01 — re-entering an interrupted run must not silently drop the post-run
 * audit of tasks that completed in the earlier process.
 *
 * `aegis run <run_id>` restores completed tasks from the audit log. Those tasks
 * are not in the re-entering process's in-memory result map, so the post-run
 * audit never visits them. Before the fix the run still closed with
 * EXECUTION_COMPLETED and the log carried no statement at all about their
 * review. The invariant asserted here: after a re-entered run completes, every
 * completed task has exactly one state-bearing Layer-2 record, and a task whose
 * review did not run says so explicitly (UNVERIFIED /
 * audit_not_run_after_recovery) — never VERIFIED, never silence.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { AuditLog, type AuditEvent } from "./audit-log.js";
import { createRun, getRun, type RunConfig } from "./run-store.js";
import { startRun, type OrchestrationRuntimeOptions } from "./orchestration-runtime.js";
import { deriveNodeVerification, VERIFICATION_REASON_CODES } from "./verification-state.js";
import type { DAGPlan } from "./decomposer.js";
import { boundTestContext } from "./test-support/test-target.js";

const rootDirs: string[] = [];
const HMAC = "i01-reentry-audit-test-secret";
const PROJECT = "i01-reentry";
const RECOVERY_CODE = "audit_not_run_after_recovery";

beforeEach(() => {
  process.env.AEGIS_HMAC_SECRET = HMAC;
});

afterEach(() => {
  for (const root of rootDirs.splice(0)) rmSync(root, { recursive: true, force: true });
});

function context() {
  const root = mkdtempSync(join(tmpdir(), "aegis-i01-"));
  rootDirs.push(root);
  return boundTestContext(PROJECT, join(root, ".aegis"));
}
type Ctx = ReturnType<typeof context>;

function config(): RunConfig {
  return { autonomy: "guarded", strategy: "intelligent", skipSpec: true };
}

function plan(goal: string): DAGPlan {
  const node = (id: string, depends_on: string[]) => ({
    id,
    name: id,
    description: "read bounded context",
    type: "research" as const,
    depends_on,
    risk_level: "L1" as const,
    estimated_tokens: 100,
    required_capabilities: ["fileRead"] as const,
  });
  return { planVersion: 3, goal, risk_level: "L1", nodes: [node("i1n1", []), node("i1n2", ["i1n1"])] } as DAGPlan;
}

function options(goal: string): OrchestrationRuntimeOptions {
  const fetcher = (async () => new Response(
    JSON.stringify({ content: [{ type: "text", text: JSON.stringify(plan(goal)) }] }),
    { status: 200 },
  )) as unknown as typeof fetch;
  return {
    decompose: { apiKey: "i01-test-key", fetcher },
    testExecutorTransport: async () => "test output",
  };
}

function events(ctx: Ctx, executionId: string): AuditEvent[] {
  return new AuditLog(ctx.auditLogPath).read(executionId);
}

/** State-bearing Layer-2 records for one task (the records the read side derives a task's verification from). */
function layer2(ctx: Ctx, executionId: string, nodeId: string): AuditEvent[] {
  return events(ctx, executionId).filter(event =>
    event["node_id"] === nodeId && event["audit_layer"] === "llm_judge" &&
    ["AUDIT_PASS", "AUDIT_FAIL", "AUDIT_UNVERIFIED", "AUDIT_SKIPPED"].includes(event.event));
}

async function approvedRun(ctx: Ctx, goal: string) {
  const created = createRun(ctx, null, config(), goal);
  await startRun(ctx, created.id, options(goal));
  const run = getRun(ctx, created.id);
  if (!run?.executionId) throw new Error(`run did not reach the approval gate: ${run?.status}`);
  const executionId = run.executionId;
  const record = JSON.parse(readFileSync(join(ctx.decisionsDir, `${executionId}.json`), "utf8")) as Record<string, unknown>;
  const log = new AuditLog(ctx.auditLogPath);
  log.append("SCHEDULE_DECISION", executionId, {
    gate: "plan_approval", outcome: "approved", method: "human",
    plan_hash: record.planHash as string, decision_id: record.decisionId as string,
  });
  log.append("EXECUTION_STARTED", executionId, { goal: run.goal, graph_id: run.graphId });
  return { run, executionId, log };
}

/** The durable trace an earlier process leaves for a task it completed: start, output on disk, completion. */
function completeInEarlierProcess(ctx: Ctx, log: AuditLog, executionId: string, nodeId: string): void {
  log.append("NODE_STARTED", executionId, { node_id: nodeId });
  mkdirSync(join(ctx.outputsDir, executionId, nodeId), { recursive: true });
  writeFileSync(join(ctx.outputsDir, executionId, ".aegis-execution"), executionId, { mode: 0o600 });
  writeFileSync(join(ctx.outputsDir, executionId, nodeId, `${nodeId}.txt`), "done", "utf8");
  log.append("NODE_COMPLETED", executionId, { node_id: nodeId, output_preview: "done" });
}

describe("I-01 — re-entering an interrupted run records the audit it did not run", () => {
  it("the recovery reason code is a registered verification reason", () => {
    expect(VERIFICATION_REASON_CODES as readonly string[]).toContain(RECOVERY_CODE);
  });

  it("a task completed before the interruption gets an explicit UNVERIFIED record; the task run now is audited as usual", async () => {
    const ctx = context();
    const { run, executionId, log } = await approvedRun(ctx, "I-01 between-waves interruption");
    completeInEarlierProcess(ctx, log, executionId, "i1n1");

    await startRun(ctx, run.id, options(run.goal));

    expect(getRun(ctx, run.id)?.status).toBe("completed");
    const all = events(ctx, executionId);
    expect(all.filter(event => event.event === "NODE_STARTED").map(event => event["node_id"])).toEqual(["i1n1", "i1n2"]);
    expect(all.filter(event => event.event === "EXECUTION_COMPLETED")).toHaveLength(1);

    // The restored task: exactly one Layer-2 record, and it says the audit did not run.
    const restored = layer2(ctx, executionId, "i1n1");
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({
      event: "AUDIT_UNVERIFIED",
      verification_state: "UNVERIFIED",
      reason_code: RECOVERY_CODE,
      layers_run: [],
    });
    // The record precedes the terminal event: the run never closes with a silent gap.
    const seqOf = (event: AuditEvent | undefined) => all.indexOf(event as AuditEvent);
    expect(seqOf(restored[0])).toBeLessThan(seqOf(all.find(event => event.event === "EXECUTION_COMPLETED")));

    // The task executed by this process goes through the ordinary pipeline, not the recovery record.
    const fresh = layer2(ctx, executionId, "i1n2");
    expect(fresh).toHaveLength(1);
    expect(fresh[0]?.["reason_code"]).not.toBe(RECOVERY_CODE);
    // (the stub worker text may pass or fail the deterministic layer; either way that layer ran for it)
    expect(all.some(event => event["node_id"] === "i1n2" && event["audit_layer"] === "static" &&
      (event.event === "AUDIT_PASS" || event.event === "AUDIT_FAIL"))).toBe(true);
    expect(all.some(event => event["node_id"] === "i1n1" && event["audit_layer"] === "static")).toBe(false);

    // Read side: the restored task is UNVERIFIED for the recovery reason — not verified, not "no evidence".
    const projected = deriveNodeVerification("i1n1", all);
    expect(projected.state).toBe("UNVERIFIED");
    expect(projected.reasonCode).toBe(RECOVERY_CODE);
  }, 60000);

  it("interruption during the post-run audit: an existing Layer-2 record is kept and not duplicated", async () => {
    const ctx = context();
    const { run, executionId, log } = await approvedRun(ctx, "I-01 mid-audit interruption");
    completeInEarlierProcess(ctx, log, executionId, "i1n1");
    completeInEarlierProcess(ctx, log, executionId, "i1n2");
    // The earlier process finished reviewing i1n1 and stopped before reaching i1n2.
    log.append("AUDIT_PASS", executionId, { node_id: "i1n1", audit_layer: "static", checks_passed: [], checks_failed: [] });
    log.append("AUDIT_UNVERIFIED", executionId, {
      node_id: "i1n1", audit_layer: "llm_judge", verification_state: "UNVERIFIED",
      reason_code: "reviewer_timeout", reason: "earlier process", required_layers: ["static", "llm_judge", "consistency"], layers_run: ["static"],
    });

    await startRun(ctx, run.id, options(run.goal));

    expect(getRun(ctx, run.id)?.status).toBe("completed");
    const kept = layer2(ctx, executionId, "i1n1");
    expect(kept).toHaveLength(1);
    expect(kept[0]?.["reason_code"]).toBe("reviewer_timeout");
    const added = layer2(ctx, executionId, "i1n2");
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ event: "AUDIT_UNVERIFIED", verification_state: "UNVERIFIED", reason_code: RECOVERY_CODE });
    // No node executes again.
    expect(events(ctx, executionId).filter(event => event.event === "NODE_STARTED")).toHaveLength(2);
  }, 60000);

  it("a task whose earlier audit ended at the static layer (precondition skip) is not given a recovery record", async () => {
    const ctx = context();
    const { run, executionId, log } = await approvedRun(ctx, "I-01 static precondition already recorded");
    completeInEarlierProcess(ctx, log, executionId, "i1n1");
    // The earlier process audited i1n1: the deterministic layer failed, so Layer 2 was recorded as not owed.
    log.append("AUDIT_FAIL", executionId, { node_id: "i1n1", audit_layer: "static", checks_passed: [], checks_failed: ["x"], reason: "earlier process" });
    log.append("AUDIT_SKIPPED", executionId, {
      node_id: "i1n1", audit_layer: "llm_judge", verification_state: "SKIPPED", reason_code: "precondition_failed_static",
      reason: "earlier process", required_layers: ["static", "consistency"], layers_run: ["static"],
    });

    await startRun(ctx, run.id, options(run.goal));

    expect(getRun(ctx, run.id)?.status).toBe("completed");
    const records = layer2(ctx, executionId, "i1n1");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ event: "AUDIT_SKIPPED", reason_code: "precondition_failed_static" });
    expect(events(ctx, executionId).some(event => event["reason_code"] === RECOVERY_CODE && event["node_id"] === "i1n1")).toBe(false);
    const projected = deriveNodeVerification("i1n1", events(ctx, executionId));
    expect(projected.reasonCode).toBe("precondition_failed_static");
  }, 60000);

  it("the recovery record states that no completed review exists, without claiming none was started", async () => {
    const ctx = context();
    const { run, executionId, log } = await approvedRun(ctx, "I-01 wording");
    completeInEarlierProcess(ctx, log, executionId, "i1n1");
    await startRun(ctx, run.id, options(run.goal));
    const reason = String(layer2(ctx, executionId, "i1n1")[0]?.["reason"]);
    expect(reason).toMatch(/no completed post-run review exists/);
    expect(reason).not.toMatch(/was not executed|never (started|ran)/);
  }, 60000);

  it("a second re-entry after completion adds nothing", async () => {
    const ctx = context();
    const { run, executionId, log } = await approvedRun(ctx, "I-01 idempotent re-entry");
    completeInEarlierProcess(ctx, log, executionId, "i1n1");
    await startRun(ctx, run.id, options(run.goal));
    const before = events(ctx, executionId).length;
    await startRun(ctx, run.id, options(run.goal));
    expect(events(ctx, executionId).length).toBe(before);
    expect(layer2(ctx, executionId, "i1n1")).toHaveLength(1);
  }, 60000);
});
