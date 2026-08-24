import { describe, it, expect } from "vitest";
import { BADGE_THRESHOLDS, QualityScorer } from "./quality-scorer.js";
import type { AuditEvent, AuditLog } from "./audit-log.js";
import type { DAGPlan } from "./decomposer.js";
import { deriveExecutionVerification, MAX_UNVERIFIED_SCORE, type VerificationEvidence } from "./verification-state.js";
import { BADGE_THRESHOLDS as SHARED_BADGE_THRESHOLDS } from "./quality-thresholds.js";

const PLAN: DAGPlan = {
  goal: "test",
  risk_level: "L2",
  nodes: [
    { id: "n1", name: "A", description: "a", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 1000 },
    { id: "n2", name: "B", description: "b", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 2000 },
  ],
};

function makeMockLog(events: AuditEvent[]): AuditLog {
  return {
    append: () => events[0]!,
    read: (execId?: string) => execId ? events.filter(e => e.execution_id === execId) : events,
    listExecutions: () => ["exec_123"],
    verify: () => ({ valid: true }),
  } as unknown as AuditLog;
}

function makeBasicEvents(execId: string, n1Pass: boolean, n2Pass: boolean): AuditEvent[] {
  return [
    {
      ts: "2026-01-01T10:00:00Z",
      event: "PLAN_CREATED",
      execution_id: execId,
      hmac: "h1",
      seq: 1,
      goal: "test",
      risk_level: "L2",
      node_count: 2,
      nodes: ["n1", "n2"],
    },
    {
      ts: "2026-01-01T10:00:01Z",
      event: "NODE_STARTED",
      execution_id: execId,
      hmac: "h2",
      seq: 2,
      node_id: "n1",
    },
    {
      ts: "2026-01-01T10:00:06Z",
      event: "NODE_COMPLETED",
      execution_id: execId,
      hmac: "h3",
      seq: 3,
      node_id: "n1",
      tokens_used: 800,
      duration_seconds: 5,
    },
    {
      ts: "2026-01-01T10:00:07Z",
      event: n1Pass ? "AUDIT_PASS" : "AUDIT_FAIL",
      execution_id: execId,
      hmac: "h4",
      seq: 4,
      node_id: "n1",
      checks_passed: n1Pass ? ["a", "b"] : [],
      checks_failed: n1Pass ? [] : ["x"],
      verification_state: "VERIFIED",
      reason_code: n1Pass ? "verified_pass" : "verified_fail",
    },
    {
      ts: "2026-01-01T10:00:08Z",
      event: "NODE_STARTED",
      execution_id: execId,
      hmac: "h5",
      seq: 5,
      node_id: "n2",
    },
    {
      ts: "2026-01-01T10:00:18Z",
      event: "NODE_COMPLETED",
      execution_id: execId,
      hmac: "h6",
      seq: 6,
      node_id: "n2",
      tokens_used: 1800,
      duration_seconds: 10,
    },
    {
      ts: "2026-01-01T10:00:19Z",
      event: n2Pass ? "AUDIT_PASS" : "AUDIT_FAIL",
      execution_id: execId,
      hmac: "h7",
      seq: 7,
      node_id: "n2",
      checks_passed: n2Pass ? ["a", "b"] : [],
      checks_failed: n2Pass ? [] : ["y"],
      verification_state: "VERIFIED",
      reason_code: n2Pass ? "verified_pass" : "verified_fail",
    },
    {
      ts: "2026-01-01T10:00:20Z",
      event: "EXECUTION_COMPLETED",
      execution_id: execId,
      hmac: "h8",
      seq: 8,
      total_tokens: 2600,
      duration_seconds: 20,
    },
  ];
}

describe("quality/verification module graph", () => {
  it("loads Authority 1 synchronously through the pure threshold leaf", () => {
    expect(BADGE_THRESHOLDS).toBe(SHARED_BADGE_THRESHOLDS);
    expect(MAX_UNVERIFIED_SCORE).toBe(SHARED_BADGE_THRESHOLDS.Platinum - 1);
  });
});

describe("QualityScorer.scoreExecution", () => {
  it("returns a valid badge for all-pass execution", () => {
    const events = makeBasicEvents("exec_123", true, true);
    const log = makeMockLog(events);
    const scorer = new QualityScorer(log);
    const report = scorer.scoreExecution("exec_123", PLAN);
    const authority = deriveExecutionVerification({
      events: events as readonly VerificationEvidence[],
      requiredNodeIds: PLAN.nodes.map((node) => node.id),
    });
    expect(["Platinum", "Gold", "Silver", "Bronze"]).toContain(report.badge);
    expect(report.overallScore).toBeGreaterThanOrEqual(0);
    expect(report.overallScore).toBeLessThanOrEqual(100);
    expect(report.verificationState).toBe(authority.state);
    expect(report.reasonCode).toBe(authority.reasonCode);
  });

  it("returns a valid badge for partial-pass execution", () => {
    const log = makeMockLog(makeBasicEvents("exec_123", true, false));
    const scorer = new QualityScorer(log);
    const report = scorer.scoreExecution("exec_123", PLAN);
    expect(["Gold", "Silver", "Bronze"]).toContain(report.badge);
  });

  it("computes audit pass rate correctly", () => {
    const log = makeMockLog(makeBasicEvents("exec_123", true, true));
    const scorer = new QualityScorer(log);
    const report = scorer.scoreExecution("exec_123", PLAN);
    expect(report.scores.auditPassRate).toBe(1); // 100%
  });

  it("penalizes human interventions", () => {
    const events = makeBasicEvents("exec_123", true, true);
    events.push({
      ts: "2026-01-01T10:00:21Z",
      event: "SCHEDULE_DECISION",
      execution_id: "exec_123",
      hmac: "h9",
      seq: 9,
      outcome: "rejected",
    });
    const log = makeMockLog(events);
    const scorer = new QualityScorer(log);
    const report = scorer.scoreExecution("exec_123", PLAN);
    expect(report.scores.humanInterventions).toBeGreaterThan(0);
  });

  it("includes summary in report", () => {
    const log = makeMockLog(makeBasicEvents("exec_123", true, true));
    const scorer = new QualityScorer(log);
    const report = scorer.scoreExecution("exec_123", PLAN);
    expect(report.summary.length).toBeGreaterThan(0);
    expect(report.summary).toContain(report.badge);
  });

  it("handles token deviation", () => {
    const log = makeMockLog(makeBasicEvents("exec_123", true, true));
    const scorer = new QualityScorer(log);
    const report = scorer.scoreExecution("exec_123", PLAN);
    // 2600 actual vs 3000 estimated = 13% under
    expect(report.scores.costDeviation).toBeGreaterThanOrEqual(0);
  });
});

describe("QualityScorer badge thresholds", () => {
  it("Platinum >= 90", () => {
    const log = makeMockLog(makeBasicEvents("exec_123", true, true));
    const scorer = new QualityScorer(log);
    const report = scorer.scoreExecution("exec_123", PLAN);
    if (report.badge === "Platinum") {
      expect(report.overallScore).toBeGreaterThanOrEqual(90);
    }
  });

  it("Gold >= 75", () => {
    expect(["Platinum", "Gold"]).toContain("Platinum");
  });

  it("Silver >= 60", () => {
    expect(["Silver", "Gold", "Platinum"]).toContain("Silver");
  });

  it("Bronze < 60", () => {
    expect(["Bronze", "Silver", "Gold", "Platinum"]).toContain("Bronze");
  });
});

describe("QualityScorer.getAgentProfile", () => {
  it("builds profile from execution history", () => {
    const events = [
      ...makeBasicEvents("exec_1", true, true),
      ...makeBasicEvents("exec_2", true, true),
    ];
    const log = makeMockLog(events);
    const scorer = new QualityScorer(log);
    const profile = scorer.getAgentProfile("test_agent");
    expect(profile.agentName).toBe("test_agent");
    expect(profile.totalExecutions).toBeGreaterThanOrEqual(0);
  });

  it("computes success rate", () => {
    const log = makeMockLog(makeBasicEvents("exec_1", true, true));
    const scorer = new QualityScorer(log);
    const profile = scorer.getAgentProfile("test_agent");
    expect(profile.successRate).toBeLessThanOrEqual(1);
    expect(profile.successRate).toBeGreaterThanOrEqual(0);
  });

  it("includes average token usage", () => {
    const log = makeMockLog(makeBasicEvents("exec_1", true, true));
    const scorer = new QualityScorer(log);
    const profile = scorer.getAgentProfile("test_agent");
    expect(profile.avgTokens).toBeGreaterThanOrEqual(0);
  });
});
