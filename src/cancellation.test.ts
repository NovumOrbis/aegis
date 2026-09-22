import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  AuditAppendGuardReentrancyError,
  AuditLog,
  newExecutionId,
  type AuditEvent,
} from "./audit-log.js";
import {
  CANCELLATION_CONTRACT,
  INVOCATION_COVERAGE_CONTRACT,
  TERMINATION_SCOPE,
  analyzeCancellation,
  analyzeInvocationCoverage,
  appendInvocationAdmission,
  appendInvocationSettlement,
  anchorPublicationAllowed,
  cancellationEvidenceDigest,
  ensureCoverageAnchor,
  terminalPublicationAllowed,
} from "./cancellation.js";
import { contextForProject } from "./project-context.js";
import { cancelRun } from "./orchestration-runtime.js";
import { dashboardAttribution, terminalAttribution, unknownAttribution } from "./operator-attribution.js";
import { createRun, patchRun } from "./run-store.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    if (existsSync(root)) rmSync(root, { recursive: true, force: true });
  }
});

function makeLog(): { root: string; log: AuditLog; executionId: string } {
  const root = mkdtempSync(join(tmpdir(), "aegis-g2-cancellation-"));
  roots.push(root);
  return {
    root,
    log: new AuditLog(join(root, "audit.jsonl"), "g2-test-secret"),
    executionId: newExecutionId(),
  };
}

function establish(log: AuditLog, executionId: string, runId = "run_g2test"): AuditEvent {
  return log.append("INVOCATION_COVERAGE_ESTABLISHED", executionId, {
    coverage_contract: INVOCATION_COVERAGE_CONTRACT,
    coverage_anchor: "execution_start",
    run_id: runId,
  });
}

function request(log: AuditLog, executionId: string, id = "cancel_g2test"): AuditEvent {
  return log.append("CANCELLATION_REQUESTED", executionId, {
    source: "terminal",
    cancel_request_id: id,
    cancellation_contract: CANCELLATION_CONTRACT,
    settle_deadline_ms: Date.now() + 30_000,
    termination_scope: TERMINATION_SCOPE,
  });
}

function admit(
  log: AuditLog,
  executionId: string,
  invocationCallId: string,
  role = "task_executor",
  runId = "run_g2test",
  nodeId = "node_a",
): AuditEvent {
  const event = appendInvocationAdmission(log, {
    execution_id: executionId,
    invocation_call_id: invocationCallId,
    role,
    run_id: runId,
    node_id: nodeId,
  });
  if (event === null) throw new Error(`admission unexpectedly denied for ${invocationCallId}`);
  return event;
}

function settle(
  log: AuditLog,
  executionId: string,
  invocationCallId: string,
  businessOutcome: "completed" | "failed" | "timed_out" | "skipped" | "not_started" = "completed",
  resourceOutcome: "no_process_spawned" | "spawn_failed" | "exited_and_closed" | "exited_pipes_open" | "orphaned" | "unknown" = "exited_and_closed",
  role = "task_executor",
  runId = "run_g2test",
  nodeId = "node_a",
): AuditEvent {
  const event = appendInvocationSettlement(log, {
    execution_id: executionId,
    invocation_call_id: invocationCallId,
    business_outcome: businessOutcome,
    resource_outcome: resourceOutcome,
    observed_by: "g2-test",
    process_result: { kind: "observed", call: invocationCallId },
    role,
    run_id: runId,
    node_id: nodeId,
  });
  if (event === null) throw new Error(`settlement unexpectedly denied for ${invocationCallId}`);
  return event;
}

describe("ADR-007 G2 coverage and cancellation reducer", () => {
  it("16: cancellation attribution is additive and does not change G2 reduction", async () => {
    const root = mkdtempSync(join(tmpdir(), "aegis-g4-cancel-"));
    roots.push(root);
    const ctx = contextForProject("alpha", root);
    const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent" }, "cancel attribution");
    const result = await cancelRun(ctx, run.id, "dashboard", dashboardAttribution("dashboard_shared_cookie"));
    expect(result.status).toBe("cancelled");
    const event = new AuditLog(ctx.auditLogPath).read(result.run.executionId)
      .find(candidate => candidate.event === "CANCELLATION_REQUESTED");
    expect(event?.source).toBe("dashboard");
    expect(event?.attribution).toEqual(dashboardAttribution("dashboard_shared_cookie"));
    expect(analyzeCancellation(new AuditLog(ctx.auditLogPath).read(), result.run.executionId).confirmable).toBe(true);
  });

  it("15: an unknown cancellation attribution remains valid", async () => {
    const root = mkdtempSync(join(tmpdir(), "aegis-g4-cancel-unknown-"));
    roots.push(root);
    const ctx = contextForProject("alpha", root);
    const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent" }, "unknown cancellation");
    const result = await cancelRun(ctx, run.id);
    const event = new AuditLog(ctx.auditLogPath).read(result.run.executionId)
      .find(candidate => candidate.event === "CANCELLATION_REQUESTED");
    expect(event?.attribution).toEqual(unknownAttribution());
    expect(result.status).toBe("cancelled");
  });

  it("16: retry cannot overwrite the original cancellation attribution", async () => {
    const root = mkdtempSync(join(tmpdir(), "aegis-g4-cancel-retry-"));
    roots.push(root);
    const ctx = contextForProject("alpha", root);
    const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent" }, "retry attribution");
    patchRun(ctx, run.id, { executionId: "exec_g4_cancel_retry", status: "running" });
    const log = new AuditLog(ctx.auditLogPath);
    establish(log, "exec_g4_cancel_retry", run.id);
    admit(log, "exec_g4_cancel_retry", "open_retry", "task_executor", run.id, "node_a");

    await cancelRun(ctx, run.id, "dashboard", dashboardAttribution("dashboard_shared_cookie"));
    await cancelRun(ctx, run.id, "terminal", terminalAttribution());
    const requests = new AuditLog(ctx.auditLogPath).read("exec_g4_cancel_retry")
      .filter(candidate => candidate.event === "CANCELLATION_REQUESTED");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.attribution).toEqual(dashboardAttribution("dashboard_shared_cookie"));
  });

  it("21: a fresh anchored execution with zero invocations is computable and confirmable", () => {
    const { log, executionId } = makeLog();
    const anchor = ensureCoverageAnchor(log, executionId, { run_id: "run_zero" });
    expect(anchor?.event).toBe("INVOCATION_COVERAGE_ESTABLISHED");
    request(log, executionId);

    const analysis = analyzeCancellation(log.read(), executionId);
    expect(analysis.computable, JSON.stringify({ reason: analysis.reason, inconsistent: analysis.inconsistentCallIds })).toBe(true);
    expect(analysis.confirmable).toBe(true);
    expect(analysis.admissions).toHaveLength(0);
  });

  it("22: legacy/pre-G2 execution without an anchor remains admission-incomputable", () => {
    const { log, executionId } = makeLog();
    log.append("NODE_STARTED", executionId, { node_id: "node_a" });

    const analysis = analyzeCancellation(log.read(), executionId);
    expect(analysis.computable).toBe(false);
    expect(analysis.reason).toBe("admission_set_incomputable");
    expect(analysis.confirmable).toBe(false);
    expect(ensureCoverageAnchor(log, executionId)).toBeNull();
    expect(log.read(executionId).some(event => event.event === "INVOCATION_COVERAGE_ESTABLISHED")).toBe(false);
  });

  it("23: historical activity refuses a retroactive coverage anchor", () => {
    const { log, executionId } = makeLog();
    log.append("SPEC_STARTED", executionId, { goal: "legacy" });

    expect(anchorPublicationAllowed(log.read(), executionId)).toBe(false);
    expect(ensureCoverageAnchor(log, executionId)).toBeNull();
    expect(analyzeInvocationCoverage(log.read(), executionId).reason).toBe("admission_set_incomputable");
  });

  it("24: one anchor precedes Spec, Plan, Worker, Judge, and direct invocation evidence", () => {
    const { log, executionId } = makeLog();
    const runId = "run_paths";
    const anchor = establish(log, executionId, runId);
    const paths = [
      ["inv_spec", "spec_agent", "spec"],
      ["inv_plan", "plan_agent", "plan"],
      ["inv_worker", "task_executor", "node_a"],
      ["inv_judge", "audit_judge", "node_a"],
      ["inv_direct", "task_executor", "node_b"],
    ] as const;
    for (const [callId, role, nodeId] of paths) {
      admit(log, executionId, callId, role, runId, nodeId);
      if (role === "spec_agent") {
        log.append("SPEC_REFINED", executionId, {
          invocation_provenance: { invocation_call_id: callId, outcome: "completed" },
        });
      } else if (role === "plan_agent") {
        log.append("PLAN_CREATED", executionId, {
          nodes: [nodeId],
          invocation_provenance: { invocation_call_id: callId, outcome: "completed" },
        });
      } else if (role === "audit_judge") {
        log.append("AUDIT_PASS", executionId, {
          audit_layer: "llm_judge",
          invocation_provenance: { invocation_call_id: callId, outcome: "completed" },
        });
      } else {
        log.append("NODE_STARTED", executionId, { node_id: nodeId, invocation_call_id: callId });
        log.append("NODE_COMPLETED", executionId, { node_id: nodeId, invocation_call_id: callId });
      }
      settle(log, executionId, callId, "completed", "exited_and_closed", role, runId, nodeId);
    }
    request(log, executionId, "cancel_paths");

    const events = log.read(executionId);
    const analysis = analyzeCancellation(events, executionId);
    expect(analysis.anchorCount).toBe(1);
    expect(analysis.computable, JSON.stringify({ reason: analysis.reason, inconsistent: analysis.inconsistentCallIds })).toBe(true);
    expect(analysis.confirmable).toBe(true);
    expect(anchor.seq).toBeLessThan(Math.min(...analysis.admissions.map(admission =>
      events.find(event => event.event === "INVOCATION_ADMITTED" && event.invocation_call_id === admission.invocation_call_id)!.seq)));
  });

  it("25: two calls for one role/node pair only match their own settlement evidence", () => {
    const { log, executionId } = makeLog();
    establish(log, executionId);
    admit(log, executionId, "call_a", "task_executor", "run_g2test", "same_node");
    admit(log, executionId, "call_b", "task_executor", "run_g2test", "same_node");
    settle(log, executionId, "call_a", "failed", "spawn_failed", "task_executor", "run_g2test", "same_node");
    settle(log, executionId, "call_b", "completed", "exited_and_closed", "task_executor", "run_g2test", "same_node");
    request(log, executionId);

    const analysis = analyzeCancellation(log.read(), executionId);
    expect(analysis.computable, JSON.stringify({ reason: analysis.reason, inconsistent: analysis.inconsistentCallIds })).toBe(true);
    expect(analysis.confirmable).toBe(true);
    expect(analysis.settlements.map(item => [item.invocation_call_id, item.business_outcome])).toEqual([
      ["call_a", "failed"],
      ["call_b", "completed"],
    ]);
  });

  it("26: contradictory domain business evidence makes cancellation inconsistent", () => {
    const { log, executionId } = makeLog();
    establish(log, executionId);
    admit(log, executionId, "call_contra");
    settle(log, executionId, "call_contra", "completed", "exited_and_closed");
    log.append("NODE_FAILED", executionId, {
      node_id: "node_a",
      invocation_call_id: "call_contra",
      error: "late contradictory failure",
    });
    request(log, executionId);

    const analysis = analyzeCancellation(log.read(), executionId);
    expect(analysis.reason).toBe("coverage_inconsistent");
    expect(analysis.inconsistentCallIds).toContain("call_contra");
    expect(analysis.confirmable).toBe(false);
  });

  it("27: repeated identical unconfirmed reconciliation records one observation", async () => {
    const root = mkdtempSync(join(tmpdir(), "aegis-g2-run-"));
    roots.push(root);
    const ctx = contextForProject("widget", root);
    const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent" }, "goal");
    const executionId = newExecutionId();
    patchRun(ctx, run.id, { executionId });
    const log = new AuditLog(ctx.auditLogPath);
    establish(log, executionId, run.id);
    admit(log, executionId, "open_call", "task_executor", run.id, "node_a");

    const first = await cancelRun(ctx, run.id);
    const second = await cancelRun(ctx, run.id);
    const observations = new AuditLog(ctx.auditLogPath).read(executionId)
      .filter(event => event.event === "CANCELLATION_SETTLED");
    expect(first.status).toBe("cancellation_unconfirmed");
    expect(second.status).toBe("cancellation_unconfirmed");
    expect(observations).toHaveLength(1);
    expect(cancellationEvidenceDigest(analyzeCancellation(log.read(), executionId))).toBe(
      observations[0]!["evidence_digest"],
    );
  });

  it("28: changed evidence appends an unconfirmed observation, then a confirmed one supersedes it", async () => {
    const root = mkdtempSync(join(tmpdir(), "aegis-g2-run-"));
    roots.push(root);
    const ctx = contextForProject("widget", root);
    const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent" }, "goal");
    const executionId = newExecutionId();
    patchRun(ctx, run.id, { executionId });
    const log = new AuditLog(ctx.auditLogPath);
    establish(log, executionId, run.id);
    admit(log, executionId, "open_call", "task_executor", run.id, "node_a");

    await cancelRun(ctx, run.id);
    settle(log, executionId, "open_call", "completed", "exited_and_closed", "task_executor", run.id, "node_a");
    const confirmed = await cancelRun(ctx, run.id);
    const observations = new AuditLog(ctx.auditLogPath).read(executionId)
      .filter(event => event.event === "CANCELLATION_SETTLED");
    expect(observations.map(event => event.outcome)).toEqual(["unconfirmed", "confirmed"]);
    expect(confirmed.status).toBe("cancelled");
    expect(new AuditLog(ctx.auditLogPath).read(executionId)
      .filter(event => event.event === "ABORTED")).toHaveLength(1);
  });

  it("29: a cancellation racing approval consumption leaves one coherent terminal truth", async () => {
    const root = mkdtempSync(join(tmpdir(), "aegis-g2-approval-"));
    roots.push(root);
    const ctx = contextForProject("widget", root);
    const run = createRun(ctx, null, {
      autonomy: "guarded",
      strategy: "intelligent",
      skipSpec: true,
    }, "goal");
    const executionId = newExecutionId();
    patchRun(ctx, run.id, { executionId });
    const log = new AuditLog(ctx.auditLogPath, "g2-approval-secret");
    establish(log, executionId, run.id);
    request(log, executionId, "cancel_approval_race");

    // The guarded lifecycle publisher is the same gate-consumption primitive
    // used by resolvePlanApproval: cancellation wins before approval can
    // publish EXECUTION_STARTED or an approved schedule transition.
    const approved = log.appendGuarded("EXECUTION_STARTED", executionId, {}, events =>
      events.every(event => event.event !== "CANCELLATION_REQUESTED"));
    const scheduled = log.appendGuarded("SCHEDULE_DECISION", executionId, {
      gate: "plan_approval", outcome: "approved",
    }, events => events.every(event => event.event !== "CANCELLATION_REQUESTED"));
    expect(approved).toBeNull();
    expect(scheduled).toBeNull();
    const events = log.read(executionId);
    expect(events.filter(event => event.event === "EXECUTION_STARTED")).toHaveLength(0);
    expect(events.filter(event => event.event === "SCHEDULE_DECISION" && event.outcome === "approved")).toHaveLength(0);
    expect(events.filter(event => event.event === "CANCELLATION_REQUESTED")).toHaveLength(1);
  });

  it("30: denied terminal publication does not mutate audit or projection state", () => {
    const root = mkdtempSync(join(tmpdir(), "aegis-g2-guard-"));
    roots.push(root);
    const ctx = contextForProject("widget", root);
    const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent" }, "goal");
    const executionId = newExecutionId();
    patchRun(ctx, run.id, { executionId });
    const log = new AuditLog(ctx.auditLogPath, "g2-guard-secret");
    establish(log, executionId, run.id);
    request(log, executionId, "cancel_guard");
    const beforeBytes = readFileSync(ctx.auditLogPath, "utf8");

    const denied = log.appendGuarded("EXECUTION_COMPLETED", executionId, {
      reason: "must not publish after cancellation",
    }, events => terminalPublicationAllowed(events, executionId, "EXECUTION_COMPLETED", {
      reason: "must not publish after cancellation",
    }));
    expect(denied).toBeNull();
    expect(readFileSync(ctx.auditLogPath, "utf8")).toBe(beforeBytes);
    expect(log.read(executionId).some(event => event.event === "EXECUTION_COMPLETED")).toBe(false);
    expect(run.status).toBe("draft");
  });

  it("guarded append denial advances neither sequence nor HMAC, and guards are non-reentrant", () => {
    const { root, log, executionId } = makeLog();
    log.append("PLAN_CREATED", executionId, { goal: "guard test" });
    const before = readFileSync(join(root, "audit.jsonl"), "utf8");
    expect(log.appendGuarded("NODE_STARTED", executionId, { node_id: "n1" }, () => false)).toBeNull();
    const afterDenied = log.read(executionId);
    expect(afterDenied).toHaveLength(1);
    const next = log.append("NODE_STARTED", executionId, { node_id: "n1" });
    expect(next.seq).toBe(2);
    expect(log.verify().valid).toBe(true);
    expect(readFileSync(join(root, "audit.jsonl"), "utf8")).not.toBe(before);

    expect(() => log.appendGuarded("NODE_COMPLETED", executionId, {}, () => {
      log.append("NODE_FAILED", executionId, {});
      return true;
    })).toThrow(AuditAppendGuardReentrancyError);
    expect(log.read(executionId).map(event => event.event)).toEqual(["PLAN_CREATED", "NODE_STARTED"]);
  });
});
