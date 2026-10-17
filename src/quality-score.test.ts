/**
 * Tests for the scoreExecution() function — 4 badge-tier scenarios plus unit
 * tests for formula components (BADGE_THRESHOLDS, computations).
 */

import { describe, it, expect } from "vitest";
import {
  scoreExecution,
  BADGE_THRESHOLDS,
  type QualityScore,
} from "./quality-scorer.js";
import type { AuditEvent, AuditLog } from "./audit-log.js";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

function makeMockLog(events: AuditEvent[]): AuditLog {
  return {
    append: () => events[0]!,
    read: (execId?: string) =>
      execId ? events.filter(e => e.execution_id === execId) : events,
    listExecutions: () => ["exec_q"],
    verify: () => ({ valid: true }),
  } as unknown as AuditLog;
}

function ev(
  seq: number,
  event: string,
  extra: Record<string, unknown> = {}
): AuditEvent {
  return {
    ts: `2026-01-01T10:00:${String(seq).padStart(2, "0")}Z`,
    event: event as AuditEvent["event"],
    execution_id: "exec_q",
    hmac: `h${seq}`,
    seq,
    ...extra,
  };
}

/** Convenience: emit AUDIT_PASS events without a remediation field. */
function passes(...nodeIds: string[]): AuditEvent[] {
  return nodeIds.flatMap((id, i) => [
    ev(10 + i * 2, "AUDIT_PASS", { node_id: id, audit_layer: "static" }),
  ]);
}

/** Convenience: emit AUDIT_FAIL events with a given remediation action. */
function fails(
  nodeId: string,
  seq: number,
  action: "auto_fix" | "re_execute" | "human_required"
): AuditEvent {
  return ev(seq, "AUDIT_FAIL", {
    node_id: nodeId,
    audit_layer: "static",
    remediation_action: action,
  });
}

// ─── Badge tier scenarios ──────────────────────────────────────────────────────

describe("scoreExecution — badge tiers", () => {
  it("Platinum (≥90): all audit layers pass, no remediation", () => {
    const events = [
      ev(1, "PLAN_CREATED", { goal: "g", risk_level: "L1", node_count: 2, nodes: ["n1", "n2"] }),
      // CVC-1: both planned tasks completed — Platinum is never earned by an
      // execution whose planned tasks left no completion evidence.
      ev(2, "NODE_COMPLETED", { node_id: "n1" }),
      ev(3, "NODE_COMPLETED", { node_id: "n2" }),
      ...passes("n1", "n2"),
      ev(19, "AUDIT_PASS", {
        node_id: "n1",
        audit_layer: "llm_judge",
        verification_state: "VERIFIED",
        reason_code: "verified_pass",
      }),
      ev(20, "EXECUTION_COMPLETED"),
    ];
    const result = scoreExecution("exec_q", makeMockLog(events));
    expect(result.badge).toBe("Platinum");
    expect(result.score).toBeGreaterThanOrEqual(BADGE_THRESHOLDS.Platinum);
    expect(result.auditPassRate).toBe(1);
    expect(result.remediationCount).toBe(0);
    expect(result.humanInterventions).toBe(0);
  });

  it("Gold (≥75, <90): mostly passing with one auto-fix remediation", () => {
    // 2 AUDIT_PASS + 1 AUDIT_FAIL(auto_fix) → auditPassRate ≈ 0.667
    // score = 50 + 0.667*50 - 5*1 ≈ 78
    const events = [
      ev(1, "PLAN_CREATED", { goal: "g", risk_level: "L2", node_count: 3, nodes: ["n1", "n2", "n3"] }),
      ...passes("n1", "n2"),
      fails("n3", 14, "auto_fix"),
      ev(20, "EXECUTION_COMPLETED"),
    ];
    const result = scoreExecution("exec_q", makeMockLog(events));
    expect(result.badge).toBe("Gold");
    expect(result.score).toBeGreaterThanOrEqual(BADGE_THRESHOLDS.Gold);
    expect(result.score).toBeLessThan(BADGE_THRESHOLDS.Platinum);
    expect(result.remediationCount).toBe(1);
    expect(result.humanInterventions).toBe(0);
  });

  it("Silver (≥60, <75): half passing with two remediations (no human)", () => {
    // 2 AUDIT_PASS + 2 AUDIT_FAIL(auto_fix, re_execute) → auditPassRate = 0.5
    // score = 50 + 0.5*50 - 5*2 = 65
    const events = [
      ev(1, "PLAN_CREATED", { goal: "g", risk_level: "L2", node_count: 4, nodes: ["n1", "n2", "n3", "n4"] }),
      ...passes("n1", "n2"),
      fails("n3", 14, "auto_fix"),
      fails("n4", 15, "re_execute"),
      ev(20, "EXECUTION_COMPLETED"),
    ];
    const result = scoreExecution("exec_q", makeMockLog(events));
    expect(result.badge).toBe("Silver");
    expect(result.score).toBeGreaterThanOrEqual(BADGE_THRESHOLDS.Silver);
    expect(result.score).toBeLessThan(BADGE_THRESHOLDS.Gold);
    expect(result.remediationCount).toBe(2);
    expect(result.humanInterventions).toBe(0);
  });

  it("Bronze (<60): poor pass rate with human-required interventions", () => {
    // 1 AUDIT_PASS + 3 AUDIT_FAIL (1 auto_fix, 2 human_required) → auditPassRate = 0.25
    // score = 50 + 0.25*50 - 5*3 - 10*2 = 50+12.5-15-20 = 27.5 → 27
    const events = [
      ev(1, "PLAN_CREATED", { goal: "g", risk_level: "L3", node_count: 4, nodes: ["n1", "n2", "n3", "n4"] }),
      ...passes("n1"),
      fails("n2", 12, "auto_fix"),
      fails("n3", 13, "human_required"),
      fails("n4", 14, "human_required"),
      ev(20, "EXECUTION_COMPLETED"),
    ];
    const result = scoreExecution("exec_q", makeMockLog(events));
    expect(result.badge).toBe("Bronze");
    expect(result.score).toBeLessThan(BADGE_THRESHOLDS.Silver);
    expect(result.humanInterventions).toBe(2);
    expect(result.remediationCount).toBe(3);
  });
});

// ─── Formula components ────────────────────────────────────────────────────────

describe("scoreExecution — formula components", () => {
  it("auditPassRate is AUDIT_PASS / (AUDIT_PASS + AUDIT_FAIL)", () => {
    const events = [
      ev(1, "PLAN_CREATED", { goal: "g", risk_level: "L1", node_count: 2, nodes: ["n1", "n2"] }),
      ev(10, "AUDIT_PASS", { node_id: "n1", audit_layer: "static" }),
      ev(11, "AUDIT_PASS", { node_id: "n1", audit_layer: "llm_judge" }),
      ev(12, "AUDIT_FAIL", { node_id: "n2", audit_layer: "static", remediation_action: "re_execute" }),
    ];
    const result = scoreExecution("exec_q", makeMockLog(events));
    // 2 pass, 1 fail → 2/3
    expect(result.auditPassRate).toBeCloseTo(2 / 3, 5);
  });

  it("remediationCount counts AUDIT_FAIL events that carry a remediation_action", () => {
    const events = [
      ev(1, "PLAN_CREATED", { goal: "g", risk_level: "L1", node_count: 2, nodes: ["n1", "n2"] }),
      ev(10, "AUDIT_FAIL", { node_id: "n1", remediation_action: "auto_fix" }),
      ev(11, "AUDIT_FAIL", { node_id: "n2", remediation_action: "human_required" }),
      ev(12, "AUDIT_FAIL", { node_id: "n2" }), // no remediation_action — not counted
    ];
    const result = scoreExecution("exec_q", makeMockLog(events));
    expect(result.remediationCount).toBe(2);
  });

  it("humanInterventions counts only AUDIT_FAIL with remediation_action=human_required", () => {
    const events = [
      ev(1, "PLAN_CREATED", { goal: "g", risk_level: "L1", node_count: 1, nodes: ["n1"] }),
      ev(10, "AUDIT_FAIL", { node_id: "n1", remediation_action: "auto_fix" }),
      ev(11, "AUDIT_FAIL", { node_id: "n1", remediation_action: "human_required" }),
    ];
    const result = scoreExecution("exec_q", makeMockLog(events));
    expect(result.humanInterventions).toBe(1);
  });

  it("costVariance is 0 when log carries no estimated tokens", () => {
    const events = [
      ev(1, "PLAN_CREATED", { goal: "g", risk_level: "L1", node_count: 1, nodes: ["n1"] }),
      ev(10, "AUDIT_PASS", { node_id: "n1" }),
    ];
    const result = scoreExecution("exec_q", makeMockLog(events));
    expect(result.costVariance).toBe(0);
  });

  it("score is clamped to [0, 100]", () => {
    // Many failures to try to push score below 0
    const events = [
      ev(1, "PLAN_CREATED", { goal: "g", risk_level: "L3", node_count: 1, nodes: ["n1"] }),
      ...Array.from({ length: 10 }, (_, i) =>
        ev(10 + i, "AUDIT_FAIL", { node_id: "n1", remediation_action: "human_required" })
      ),
    ];
    const result = scoreExecution("exec_q", makeMockLog(events));
    expect(result.score).toBeGreaterThanOrEqual(0);
    expect(result.score).toBeLessThanOrEqual(100);
  });

  it("executionId is preserved on the result", () => {
    const events = [ev(1, "PLAN_CREATED", { goal: "g", risk_level: "L1", node_count: 0, nodes: [] })];
    const result = scoreExecution("exec_q", makeMockLog(events));
    expect(result.executionId).toBe("exec_q");
  });
});

// ─── BUG 5: failed/incomplete runs must not score Platinum ────────────────────

describe("scoreExecution — BUG 5: failed/incomplete runs", () => {
  it("a run with 0 nodes completed and 1 NODE_FAILED does not score Platinum (no audit evidence at all)", () => {
    const events = [
      ev(1, "PLAN_CREATED", { goal: "g", risk_level: "L1", node_count: 6, nodes: ["n1", "n2", "n3", "n4", "n5", "n6"] }),
      ev(2, "NODE_STARTED", { node_id: "n1" }),
      ev(3, "NODE_FAILED", { node_id: "n1", error: "synthetic failure" }),
    ];
    const result = scoreExecution("exec_q", makeMockLog(events));
    expect(result.badge).not.toBe("Platinum");
    expect(result.score).toBeLessThan(BADGE_THRESHOLDS.Silver);
    expect(result.auditPassRate).toBe(0);
  });

  it("an execution with no audit events and no node activity defaults to a pessimistic (not perfect) pass rate", () => {
    const events = [ev(1, "PLAN_CREATED", { goal: "g", risk_level: "L1", node_count: 1, nodes: ["n1"] })];
    const result = scoreExecution("exec_q", makeMockLog(events));
    expect(result.auditPassRate).toBe(0);
    expect(result.badge).not.toBe("Platinum");
  });

  it("a normally-completed run with all audits passing still scores Platinum (no regression)", () => {
    const events = [
      ev(1, "PLAN_CREATED", { goal: "g", risk_level: "L1", node_count: 2, nodes: ["n1", "n2"] }),
      ev(2, "NODE_COMPLETED", { node_id: "n1" }),
      ev(3, "NODE_COMPLETED", { node_id: "n2" }),
      ...passes("n1", "n2"),
      ev(20, "EXECUTION_COMPLETED"),
    ];
    const result = scoreExecution("exec_q", makeMockLog(events));
    expect(result.badge).toBe("Platinum");
    expect(result.score).toBeGreaterThanOrEqual(BADGE_THRESHOLDS.Platinum);
  });

  it("a partial failure (some nodes pass audit, one node terminally fails) is capped below Silver", () => {
    const events = [
      ev(1, "PLAN_CREATED", { goal: "g", risk_level: "L1", node_count: 3, nodes: ["n1", "n2", "n3"] }),
      ev(2, "NODE_COMPLETED", { node_id: "n1" }),
      ev(3, "NODE_COMPLETED", { node_id: "n2" }),
      ...passes("n1", "n2"),
      ev(13, "NODE_FAILED", { node_id: "n3", error: "synthetic failure" }),
    ];
    const result = scoreExecution("exec_q", makeMockLog(events));
    // Audit pass rate alone would read 1.0 (both audited nodes passed), but
    // the unresolved node failure must still cap the badge below Silver.
    expect(result.auditPassRate).toBe(1);
    expect(result.score).toBeLessThan(BADGE_THRESHOLDS.Silver);
    expect(result.badge).toBe("Bronze");
  });

  it("a node that failed and was later retried-and-completed is not penalized (no unresolved failure)", () => {
    const events = [
      ev(1, "PLAN_CREATED", { goal: "g", risk_level: "L1", node_count: 1, nodes: ["n1"] }),
      ev(2, "NODE_FAILED", { node_id: "n1", error: "transient" }),
      ev(3, "NODE_COMPLETED", { node_id: "n1" }),
      ...passes("n1"),
      ev(20, "EXECUTION_COMPLETED"),
    ];
    const result = scoreExecution("exec_q", makeMockLog(events));
    expect(result.badge).toBe("Platinum");
  });
});

// ─── BADGE_THRESHOLDS constant ────────────────────────────────────────────────

describe("BADGE_THRESHOLDS", () => {
  it("exports correct tier cutoffs", () => {
    expect(BADGE_THRESHOLDS.Platinum).toBe(90);
    expect(BADGE_THRESHOLDS.Gold).toBe(75);
    expect(BADGE_THRESHOLDS.Silver).toBe(60);
  });
});
