import { describe, it, expect } from "vitest";
import { buildCanvasState } from "./canvas-state.js";
import type { AuditEvent } from "./audit-log.js";

// ── Test helpers ─────────────────────────────────────────────────────────────

let seqCounter = 0;

function ev(
  executionId: string,
  event: string,
  ts: string,
  fields: Record<string, unknown> = {}
): AuditEvent {
  return {
    ts,
    event: event as AuditEvent["event"],
    execution_id: executionId,
    hmac: "x",
    seq: ++seqCounter,
    ...fields,
  };
}

function planCreated(execId: string, ts: string, fields: Record<string, unknown> = {}): AuditEvent {
  return ev(execId, "PLAN_CREATED", ts, {
    goal: "Default goal",
    risk_level: "L1",
    node_count: 2,
    nodes: ["n1", "n2"],
    approved_by: "human",
    ...fields,
  });
}

function nodeCompleted(execId: string, ts: string, tokens: number): AuditEvent {
  return ev(execId, "NODE_COMPLETED", ts, {
    node_id: "n1",
    node_name: "Step",
    tokens_used: tokens,
    duration_seconds: 10,
    output_preview: "...",
  });
}

/** CVC-1: a planned task's own lifecycle evidence (started, then completed). */
function nodeLifecycle(execId: string, ts: string, nodeId: string): AuditEvent[] {
  return [
    ev(execId, "NODE_STARTED", ts, { node_id: nodeId }),
    ev(execId, "NODE_COMPLETED", ts, { node_id: nodeId, tokens_used: 0 }),
  ];
}

function executionCompleted(execId: string, ts: string, fields: Record<string, unknown> = {}): AuditEvent {
  return ev(execId, "EXECUTION_COMPLETED", ts, {
    total_tokens: 0,
    duration_seconds: 60,
    nodes_completed: 2,
    nodes_failed: 0,
    ...fields,
  });
}

function aborted(execId: string, ts: string): AuditEvent {
  return ev(execId, "ABORTED", ts, { reason: "user cancelled" });
}

function auditPass(execId: string, ts: string): AuditEvent {
  return ev(execId, "AUDIT_PASS", ts, {
    node_id: "n1",
    audit_layer: "static",
    verification_state: "VERIFIED",
    reason_code: "verified_pass",
  });
}

function auditFail(execId: string, ts: string, fields: Record<string, unknown> = {}): AuditEvent {
  return ev(execId, "AUDIT_FAIL", ts, { node_id: "n1", audit_layer: "static", ...fields });
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("buildCanvasState", () => {
  it("1. groups events by execution_id into separate cards", () => {
    const events = [
      planCreated("exec_a", "2026-06-20T09:00:00Z"),
      planCreated("exec_b", "2026-06-19T09:00:00Z"),
    ];
    const state = buildCanvasState(events, "my-project");
    expect(state.executions).toHaveLength(2);
    const ids = state.executions.map((e) => e.executionId).sort();
    expect(ids).toEqual(["exec_a", "exec_b"]);
  });

  it("2. computes goal, riskLevel, nodeCount from PLAN_CREATED", () => {
    const events = [
      planCreated("exec_a", "2026-06-20T09:00:00Z", {
        goal: "Security review of auth.ts",
        risk_level: "L2",
        node_count: 3,
      }),
    ];
    const state = buildCanvasState(events, "my-project");
    const card = state.executions[0]!;
    expect(card.goal).toBe("Security review of auth.ts");
    expect(card.riskLevel).toBe("L2");
    expect(card.nodeCount).toBe(3);
  });

  it("3. sums totalTokens from NODE_COMPLETED events only", () => {
    const events = [
      planCreated("exec_a", "2026-06-20T09:00:00Z"),
      nodeCompleted("exec_a", "2026-06-20T09:01:00Z", 1000),
      nodeCompleted("exec_a", "2026-06-20T09:02:00Z", 500),
    ];
    const state = buildCanvasState(events, "my-project");
    expect(state.executions[0]!.totalTokens).toBe(1500);
  });

  it("4. computes estimatedCost as a function of totalTokens", () => {
    const events = [
      planCreated("exec_a", "2026-06-20T09:00:00Z"),
      nodeCompleted("exec_a", "2026-06-20T09:01:00Z", 2000),
    ];
    const state = buildCanvasState(events, "my-project");
    expect(state.executions[0]!.estimatedCost).toBeGreaterThan(0);
  });

  // WP-3 (F3): a plan with no execution evidence is not running. Before WP-3
  // this asserted "running" for a lone PLAN_CREATED.
  it("5. status is 'not_started' when a plan exists but nothing has executed", () => {
    const events = [planCreated("exec_a", "2026-06-20T09:00:00Z")];
    const state = buildCanvasState(events, "my-project");
    expect(state.executions[0]!.status).toBe("not_started");
    expect(state.executions[0]!.lifecycle).toBe("planning");
    expect(state.activeExecutionId).toBe("exec_a");
  });

  it("6. status is 'completed' when EXECUTION_COMPLETED has landed", () => {
    const events = [
      planCreated("exec_a", "2026-06-20T09:00:00Z"),
      executionCompleted("exec_a", "2026-06-20T09:10:00Z"),
    ];
    const state = buildCanvasState(events, "my-project");
    expect(state.executions[0]!.status).toBe("completed");
  });

  it("7. status is 'aborted' when an ABORTED event has landed", () => {
    const events = [
      planCreated("exec_a", "2026-06-20T09:00:00Z"),
      aborted("exec_a", "2026-06-20T09:05:00Z"),
    ];
    const state = buildCanvasState(events, "my-project");
    expect(state.executions[0]!.status).toBe("aborted");
    expect(state.executions[0]!.completedAt).toBe("2026-06-20T09:05:00Z");
  });

  it("8. identifies the running execution as activeExecutionId", () => {
    const events = [
      planCreated("exec_a", "2026-06-19T09:00:00Z"),
      executionCompleted("exec_a", "2026-06-19T09:10:00Z"),
      planCreated("exec_b", "2026-06-20T09:00:00Z"),
    ];
    const state = buildCanvasState(events, "my-project");
    expect(state.activeExecutionId).toBe("exec_b");
  });

  it("9. activeExecutionId is undefined when nothing is running", () => {
    const events = [
      planCreated("exec_a", "2026-06-20T09:00:00Z"),
      executionCompleted("exec_a", "2026-06-20T09:10:00Z"),
    ];
    const state = buildCanvasState(events, "my-project");
    expect(state.activeExecutionId).toBeUndefined();
  });

  it("10. aggregates totalTokens and totalCost across all executions", () => {
    const events = [
      planCreated("exec_a", "2026-06-20T09:00:00Z"),
      nodeCompleted("exec_a", "2026-06-20T09:01:00Z", 1000),
      planCreated("exec_b", "2026-06-19T09:00:00Z"),
      nodeCompleted("exec_b", "2026-06-19T09:01:00Z", 2000),
    ];
    const state = buildCanvasState(events, "my-project");
    expect(state.totalTokens).toBe(3000);
    expect(state.totalCost).toBeCloseTo(state.executions[0]!.estimatedCost + state.executions[1]!.estimatedCost, 6);
  });

  it("11. handles an empty project (no events) → empty canvas", () => {
    const state = buildCanvasState([], "empty-project");
    expect(state.executions).toEqual([]);
    expect(state.totalTokens).toBe(0);
    expect(state.totalCost).toBe(0);
    expect(state.avgQuality).toBe(0);
    expect(state.patternsLearned).toBe(0);
    expect(state.activeExecutionId).toBeUndefined();
    expect(state.projectName).toBe("empty-project");
  });

  it("12. computes avgQuality as the mean score over completed executions only", () => {
    const events = [
      // exec_a: both planned tasks completed, all audits pass → high score
      planCreated("exec_a", "2026-06-20T09:00:00Z"),
      ...nodeLifecycle("exec_a", "2026-06-20T09:00:30Z", "n1"),
      ...nodeLifecycle("exec_a", "2026-06-20T09:00:40Z", "n2"),
      auditPass("exec_a", "2026-06-20T09:01:00Z"),
      auditPass("exec_a", "2026-06-20T09:02:00Z"),
      executionCompleted("exec_a", "2026-06-20T09:10:00Z"),
      // exec_b: still running — must not drag the average down
      planCreated("exec_b", "2026-06-19T09:00:00Z"),
    ];
    const state = buildCanvasState(events, "my-project");
    expect(state.executions.find((e) => e.executionId === "exec_a")!.qualityScore).toBe(100);
    expect(state.avgQuality).toBe(100);
  });

  it("13. running and aborted executions have qualityScore 0 and badge ''", () => {
    const events = [
      planCreated("exec_a", "2026-06-20T09:00:00Z"),
      planCreated("exec_b", "2026-06-19T09:00:00Z"),
      aborted("exec_b", "2026-06-19T09:05:00Z"),
    ];
    const state = buildCanvasState(events, "my-project");
    for (const card of state.executions) {
      expect(card.qualityScore).toBe(0);
      expect(card.badge).toBe("");
    }
  });

  it("14. a Gold-or-better completed execution contributes to patternsLearned", () => {
    // CVC-1: the fixture carries every planned task's lifecycle and audit
    // evidence; the previous fixture left n2 without any and so described an
    // incomplete plan, which is never learnable.
    const events = [
      planCreated("exec_a", "2026-06-20T09:00:00Z"),
      ...nodeLifecycle("exec_a", "2026-06-20T09:00:30Z", "n1"),
      ...nodeLifecycle("exec_a", "2026-06-20T09:00:40Z", "n2"),
      auditPass("exec_a", "2026-06-20T09:01:00Z"),
      { ...auditPass("exec_a", "2026-06-20T09:01:30Z"), node_id: "n2" },
      executionCompleted("exec_a", "2026-06-20T09:10:00Z"),
    ];
    const state = buildCanvasState(events, "my-project");
    expect(state.executions[0]!.qualityScore).toBeGreaterThanOrEqual(75);
    expect(state.patternsLearned).toBe(1);
  });

  it("14b. CVC-1: a completed execution with a planned task that never ran contributes nothing to patternsLearned", () => {
    const events = [
      planCreated("exec_a", "2026-06-20T09:00:00Z"),
      ...nodeLifecycle("exec_a", "2026-06-20T09:00:30Z", "n1"),
      auditPass("exec_a", "2026-06-20T09:01:00Z"),
      executionCompleted("exec_a", "2026-06-20T09:10:00Z"),
    ];
    const state = buildCanvasState(events, "my-project");
    const card = state.executions[0]!;
    expect(card.verificationState).toBe("UNVERIFIED");
    expect(card.reasonCode).toBe("planned_task_not_completed");
    expect(card.badge).not.toBe("Platinum");
    expect(state.patternsLearned).toBe(0);
  });

  it("15. a sub-Gold completed execution does not contribute to patternsLearned", () => {
    const events = [
      planCreated("exec_a", "2026-06-20T09:00:00Z"),
      auditFail("exec_a", "2026-06-20T09:01:00Z", { remediation_action: "human_required" }),
      auditFail("exec_a", "2026-06-20T09:02:00Z", { remediation_action: "human_required" }),
      executionCompleted("exec_a", "2026-06-20T09:10:00Z"),
    ];
    const state = buildCanvasState(events, "my-project");
    expect(state.executions[0]!.qualityScore).toBeLessThan(75);
    expect(state.patternsLearned).toBe(0);
  });

  it("16. executions are sorted newest-first by startedAt", () => {
    const events = [
      planCreated("exec_old", "2026-06-18T09:00:00Z"),
      planCreated("exec_new", "2026-06-21T09:00:00Z"),
      planCreated("exec_mid", "2026-06-19T09:00:00Z"),
    ];
    const state = buildCanvasState(events, "my-project");
    expect(state.executions.map((e) => e.executionId)).toEqual(["exec_new", "exec_mid", "exec_old"]);
  });

  it("17. durationSeconds for a completed execution comes from EXECUTION_COMPLETED.duration_seconds", () => {
    const events = [
      planCreated("exec_a", "2026-06-20T09:00:00Z"),
      executionCompleted("exec_a", "2026-06-20T09:10:00Z", { duration_seconds: 600 }),
    ];
    const state = buildCanvasState(events, "my-project");
    expect(state.executions[0]!.durationSeconds).toBe(600);
  });

  it("18. durationSeconds for a running execution is elapsed time so far", () => {
    const events = [
      planCreated("exec_a", "2026-06-20T09:00:00Z"),
      nodeCompleted("exec_a", "2026-06-20T09:05:00Z", 100),
    ];
    const state = buildCanvasState(events, "my-project");
    expect(state.executions[0]!.durationSeconds).toBe(300);
  });

  it("19. preserves the projectName passed in", () => {
    const state = buildCanvasState([planCreated("exec_a", "2026-06-20T09:00:00Z")], "alpha-service");
    expect(state.projectName).toBe("alpha-service");
  });

  it("20. ignores events with no execution_id without throwing", () => {
    const malformed = { ts: "2026-06-20T09:00:00Z", event: "PLAN_CREATED", execution_id: "", hmac: "x", seq: 1 } as AuditEvent;
    const state = buildCanvasState([malformed], "my-project");
    expect(state.executions).toEqual([]);
  });

  // ── v4.2 PR4 — measured cost + model mix (§D.6) ──

  it("21. costUsd sums measured per-node cost_usd from NODE_COMPLETED", () => {
    const events = [
      planCreated("e1", "2026-06-20T09:00:00Z"),
      ev("e1", "NODE_COMPLETED", "2026-06-20T09:01:00Z", { node_id: "n1", tokens_used: 2000, model: "claude-opus-4-8", cost_usd: 0.13 }),
      ev("e1", "NODE_COMPLETED", "2026-06-20T09:02:00Z", { node_id: "n2", tokens_used: 1000, model: "claude-sonnet-4-6", cost_usd: 0.08 }),
    ];
    const state = buildCanvasState(events, "p");
    expect(state.executions[0]!.costUsd).toBeCloseTo(0.21, 6);
    expect(state.executions[0]!.estimatedCost).toBeCloseTo(0.21, 6);
  });

  it("22. costUsd prefers COST_SUMMARY total_cost_usd when present", () => {
    const events = [
      planCreated("e1", "2026-06-20T09:00:00Z"),
      ev("e1", "NODE_COMPLETED", "2026-06-20T09:01:00Z", { node_id: "n1", tokens_used: 2000, model: "claude-opus-4-8", cost_usd: 0.13 }),
      ev("e1", "COST_SUMMARY", "2026-06-20T09:03:00Z", { total_cost_usd: 0.4055, by_model: {}, by_harness: {} }),
    ];
    expect(buildCanvasState(events, "p").executions[0]!.costUsd).toBeCloseTo(0.4055, 6);
  });

  it("23. modelMix is the per-tier fraction of tokens", () => {
    const events = [
      planCreated("e1", "2026-06-20T09:00:00Z"),
      ev("e1", "NODE_COMPLETED", "2026-06-20T09:01:00Z", { node_id: "n1", tokens_used: 7200, model: "claude-opus-4-8", cost_usd: 0.3 }),
      ev("e1", "NODE_COMPLETED", "2026-06-20T09:02:00Z", { node_id: "n2", tokens_used: 2800, model: "claude-sonnet-4-6", cost_usd: 0.05 }),
    ];
    const mix = buildCanvasState(events, "p").executions[0]!.modelMix;
    expect(mix["opus"]).toBeCloseTo(0.72, 6);
    expect(mix["sonnet"]).toBeCloseTo(0.28, 6);
  });

  it("24b. modelMix folds multiple concrete ids of the same tier together", () => {
    const events = [
      planCreated("e1", "2026-06-20T09:00:00Z"),
      ev("e1", "NODE_COMPLETED", "2026-06-20T09:01:00Z", { node_id: "n1", tokens_used: 5000, model: "claude-opus-4-8", cost_usd: 0.2 }),
      ev("e1", "NODE_COMPLETED", "2026-06-20T09:02:00Z", { node_id: "n2", tokens_used: 5000, model: "claude-opus-4-8", cost_usd: 0.2 }),
    ];
    const mix = buildCanvasState(events, "p").executions[0]!.modelMix;
    expect(mix["opus"]).toBeCloseTo(1, 6);
    expect(Object.keys(mix)).toEqual(["opus"]);
  });

  it("24. modelMix is empty and costUsd is 0 for a legacy log with no cost_usd/model", () => {
    const events = [
      planCreated("e1", "2026-06-20T09:00:00Z"),
      nodeCompleted("e1", "2026-06-20T09:01:00Z", 1000),
    ];
    const summary = buildCanvasState(events, "p").executions[0]!;
    expect(summary.costUsd).toBe(0);
    expect(summary.modelMix).toEqual({});
    // Falls back to the token heuristic so the card still shows a non-zero cost.
    expect(summary.estimatedCost).toBeGreaterThan(0);
  });

  // ── M2: failed status (no more "running forever" on a crashed run) ──────────
  it("25. status is 'failed' when a node failed and nothing is still in flight", () => {
    const events = [
      planCreated("e1", "2026-06-20T09:00:00Z"),
      ev("e1", "NODE_STARTED", "2026-06-20T09:01:00Z", { node_id: "n1" }),
      ev("e1", "NODE_FAILED", "2026-06-20T09:02:00Z", { node_id: "n1", error: "boom" }),
    ];
    const summary = buildCanvasState(events, "p").executions[0]!;
    expect(summary.status).toBe("failed");
  });

  it("26. status stays 'running' when a node is still in flight despite an earlier failure", () => {
    const events = [
      planCreated("e1", "2026-06-20T09:00:00Z"),
      ev("e1", "NODE_STARTED", "2026-06-20T09:01:00Z", { node_id: "n1" }),
      ev("e1", "NODE_FAILED", "2026-06-20T09:02:00Z", { node_id: "n1", error: "boom" }),
      ev("e1", "NODE_STARTED", "2026-06-20T09:03:00Z", { node_id: "n2" }), // still running
    ];
    const summary = buildCanvasState(events, "p").executions[0]!;
    expect(summary.status).toBe("running");
  });

  it("27. a node that failed then succeeded on retry is NOT failed", () => {
    const events = [
      planCreated("e1", "2026-06-20T09:00:00Z"),
      ev("e1", "NODE_STARTED", "2026-06-20T09:01:00Z", { node_id: "n1" }),
      ev("e1", "NODE_FAILED", "2026-06-20T09:02:00Z", { node_id: "n1", error: "boom" }),
      ev("e1", "NODE_STARTED", "2026-06-20T09:03:00Z", { node_id: "n1" }),
      nodeCompletedFor("e1", "n1", "2026-06-20T09:04:00Z"),
    ];
    const summary = buildCanvasState(events, "p").executions[0]!;
    expect(summary.status).toBe("running"); // not failed; no terminal failure remains
  });

  it("28. EXECUTION_COMPLETED wins over a stray failure (status completed)", () => {
    const events = [
      planCreated("e1", "2026-06-20T09:00:00Z"),
      ev("e1", "NODE_STARTED", "2026-06-20T09:01:00Z", { node_id: "n1" }),
      ev("e1", "NODE_FAILED", "2026-06-20T09:02:00Z", { node_id: "n1", error: "boom" }),
      executionCompleted("e1", "2026-06-20T09:10:00Z"),
    ];
    const summary = buildCanvasState(events, "p").executions[0]!;
    expect(summary.status).toBe("completed");
  });

  it("29. a failed execution is not reported as activeExecutionId", () => {
    const events = [
      planCreated("e1", "2026-06-20T09:00:00Z"),
      ev("e1", "NODE_STARTED", "2026-06-20T09:01:00Z", { node_id: "n1" }),
      ev("e1", "NODE_FAILED", "2026-06-20T09:02:00Z", { node_id: "n1", error: "boom" }),
    ];
    const state = buildCanvasState(events, "p");
    expect(state.executions[0]!.status).toBe("failed");
    expect(state.activeExecutionId).toBeUndefined();
  });
});

/** NODE_COMPLETED for a specific node id (the shared helper hardcodes n1's name). */
function nodeCompletedFor(execId: string, nodeId: string, ts: string): AuditEvent {
  return ev(execId, "NODE_COMPLETED", ts, {
    node_id: nodeId, node_name: "Step", tokens_used: 1000, duration_seconds: 5, output_preview: "...",
  });
}
