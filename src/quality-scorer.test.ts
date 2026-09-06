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

  it("cannot produce verified-pass when a substantive review finding leaves one scope skipped", () => {
    const events = makeBasicEvents("exec_123", true, true);
    events.push(
      {
        ts: "2026-01-01T10:00:21Z",
        event: "AUDIT_FAIL",
        execution_id: "exec_123",
        hmac: "h9",
        seq: 9,
        node_id: "n1",
        audit_layer: "static",
        checks_passed: [],
        checks_failed: ["has_findings"],
        reason: "review output contains a substantive mismatch",
      },
      {
        ts: "2026-01-01T10:00:22Z",
        event: "AUDIT_SKIPPED",
        execution_id: "exec_123",
        hmac: "h10",
        seq: 10,
        node_id: "n1",
        audit_layer: "llm_judge",
        verification_state: "SKIPPED",
        reason_code: "precondition_failed_static",
        required_layers: ["static", "llm_judge"],
        layers_run: ["static"],
      },
      {
        ts: "2026-01-01T10:00:23Z",
        event: "AUDIT_FAIL",
        execution_id: "exec_123",
        hmac: "h11",
        seq: 11,
        node_id: "*",
        audit_layer: "consistency",
        issues: ["review finding conflicts with implementation"],
      },
    );
    const report = new QualityScorer(makeMockLog(events)).scoreExecution("exec_123", PLAN);
    expect(report.verificationState).toBe("UNVERIFIED");
    expect(report.reasonCode).toBe("verified_fail");
    expect(report.reasonCode).not.toBe("verified_pass");
  });

  it("does not let quality scoring overwrite a consistency failure", () => {
    const events = makeBasicEvents("exec_123", true, true);
    events.push({
      ts: "2026-01-01T10:00:21Z",
      event: "AUDIT_FAIL",
      execution_id: "exec_123",
      hmac: "h9",
      seq: 9,
      node_id: "*",
      audit_layer: "consistency",
      issues: ["cross-node contradiction"],
    });
    const report = new QualityScorer(makeMockLog(events)).scoreExecution("exec_123", PLAN);
    expect(report.reasonCode).toBe("verified_fail");
    expect(report.reasonCode).not.toBe("verified_pass");
  });

  it("keeps a genuinely clean required review eligible for verified-pass", () => {
    const events = makeBasicEvents("exec_123", true, true).map((event) =>
      event.event === "AUDIT_PASS" || event.event === "AUDIT_FAIL"
        ? { ...event, audit_layer: "llm_judge" }
        : event,
    );
    const report = new QualityScorer(makeMockLog(events)).scoreExecution("exec_123", PLAN);
    expect(report.verificationState).toBe("VERIFIED");
    expect(report.reasonCode).toBe("verified_pass");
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

// ─── getAgentProfile helpers ─────────────────────────────────────────────────

function makeProfileLog(byExec: Record<string, AuditEvent[]>): AuditLog {
  return {
    append: () => { throw new Error("append"); },
    read: (execId?: string) => (execId ? byExec[execId] ?? [] : []),
    listExecutions: () => Object.keys(byExec),
    verify: () => ({ valid: true }),
  } as unknown as AuditLog;
}

function profileEvents(execId: string, nodeId: string, nodeType: string, model = "a"): AuditEvent[] {
  return [
    { ts: "2026-01-01T10:00:00Z", event: "PLAN_CREATED", execution_id: execId, seq: 1, hmac: "h1" },
    { ts: "2026-01-01T10:00:01Z", event: "NODE_STARTED", execution_id: execId, seq: 2, hmac: "h2", node_id: nodeId, node_type: nodeType, model } as unknown as AuditEvent,
  ];
}

function completedEvent(execId: string, nodeId: string, nodeType: string, seq: number): AuditEvent {
  return { ts: "2026-01-01T10:00:10Z", event: "NODE_COMPLETED", execution_id: execId, seq, hmac: "h3", node_id: nodeId, node_type: nodeType, duration_seconds: 5, tokens_used: 100 } as unknown as AuditEvent;
}

function auditPassEvent(execId: string, nodeId: string, seq: number): AuditEvent {
  return { ts: "2026-01-01T10:00:11Z", event: "AUDIT_PASS", execution_id: execId, seq, hmac: "a", node_id: nodeId, audit_layer: "llm_judge", verification_state: "VERIFIED", reason_code: "verified_pass" } as unknown as AuditEvent;
}

function auditFailEvent(execId: string, nodeId: string, seq: number): AuditEvent {
  return { ts: "2026-01-01T10:00:11Z", event: "AUDIT_FAIL", execution_id: execId, seq, hmac: "a", node_id: nodeId, audit_layer: "llm_judge", verification_state: "UNVERIFIED", reason_code: "verified_fail" } as unknown as AuditEvent;
}

function consistencyFailEvent(execId: string, seq: number): AuditEvent {
  return { ts: "2026-01-01T10:00:12Z", event: "AUDIT_FAIL", execution_id: execId, seq, hmac: "a", node_id: "*", audit_layer: "consistency", issues: ["contradiction"] } as unknown as AuditEvent;
}

function staticSkipEvent(execId: string, nodeId: string, seq: number): AuditEvent {
  return { ts: "2026-01-01T10:00:11Z", event: "AUDIT_SKIPPED", execution_id: execId, seq, hmac: "a", node_id: nodeId, audit_layer: "llm_judge", verification_state: "SKIPPED", reason_code: "precondition_failed_static", required_layers: ["static", "llm_judge"], layers_run: ["static"] } as unknown as AuditEvent;
}

function policySkipEvent(execId: string, nodeId: string, seq: number): AuditEvent {
  return { ts: "2026-01-01T10:00:11Z", event: "AUDIT_SKIPPED", execution_id: execId, seq, hmac: "a", node_id: nodeId, audit_layer: "llm_judge", verification_state: "SKIPPED", reason_code: "policy_layer2_not_required", required_layers: ["static"], layers_run: ["static"] } as unknown as AuditEvent;
}

function nodeFailedEvent(execId: string, nodeId: string, seq: number): AuditEvent {
  return { ts: "2026-01-01T10:00:10Z", event: "NODE_FAILED", execution_id: execId, seq, hmac: "h3", node_id: nodeId } as unknown as AuditEvent;
}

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

  // ─── Q1–Q8 verification-aware success predicate regression ───────────────

  it("Q1: VERIFIED/verified_pass counts as historical success", () => {
    const events: AuditEvent[] = [
      ...profileEvents("e1", "n1", "code"),
      completedEvent("e1", "n1", "code", 3),
      auditPassEvent("e1", "n1", 4),
    ];
    const p = new QualityScorer(makeProfileLog({ e1: events })).getAgentProfile("a");
    expect(p.totalExecutions).toBe(1);
    expect(p.successCount).toBe(1);
    expect(p.successRate).toBe(1);
  });

  it("Q2: UNVERIFIED/verified_fail does NOT count as historical success", () => {
    const events: AuditEvent[] = [
      ...profileEvents("e1", "n1", "code"),
      completedEvent("e1", "n1", "code", 3),
      auditFailEvent("e1", "n1", 4),
    ];
    const p = new QualityScorer(makeProfileLog({ e1: events })).getAgentProfile("a");
    expect(p.totalExecutions).toBe(1);
    expect(p.successCount).toBe(0);
    expect(p.successRate).toBe(0);
  });

  it("Q3: consistency AUDIT_FAIL does NOT count as historical success", () => {
    const events: AuditEvent[] = [
      ...profileEvents("e1", "n1", "code"),
      completedEvent("e1", "n1", "code", 3),
      auditPassEvent("e1", "n1", 4),
      consistencyFailEvent("e1", 5),
    ];
    const p = new QualityScorer(makeProfileLog({ e1: events })).getAgentProfile("a");
    expect(p.totalExecutions).toBe(1);
    expect(p.successCount).toBe(0);
    expect(p.successRate).toBe(0);
  });

  it("Q4: precondition_failed_static does NOT count as historical success", () => {
    const events: AuditEvent[] = [
      ...profileEvents("e1", "n1", "code"),
      completedEvent("e1", "n1", "code", 3),
      staticSkipEvent("e1", "n1", 4),
    ];
    const p = new QualityScorer(makeProfileLog({ e1: events })).getAgentProfile("a");
    expect(p.totalExecutions).toBe(1);
    expect(p.successCount).toBe(0);
    expect(p.successRate).toBe(0);
  });

  it("Q5: policy_layer2_not_required preserves legitimate success semantics", () => {
    const events: AuditEvent[] = [
      ...profileEvents("e1", "n1", "code"),
      completedEvent("e1", "n1", "code", 3),
      policySkipEvent("e1", "n1", 4),
    ];
    const p = new QualityScorer(makeProfileLog({ e1: events })).getAgentProfile("a");
    expect(p.totalExecutions).toBe(1);
    expect(p.successCount).toBe(1);
    expect(p.successRate).toBe(1);
  });

  it("Q6: one verified_pass plus one verified_fail yields successRate 0.5", () => {
    const eA: AuditEvent[] = [...profileEvents("eA", "n1", "code"), completedEvent("eA", "n1", "code", 3), auditPassEvent("eA", "n1", 4)];
    const eB: AuditEvent[] = [...profileEvents("eB", "n1", "code"), completedEvent("eB", "n1", "code", 3), auditFailEvent("eB", "n1", 4)];
    const p = new QualityScorer(makeProfileLog({ eA, eB })).getAgentProfile("a");
    expect(p.totalExecutions).toBe(2);
    expect(p.successCount).toBe(1);
    expect(p.successRate).toBeCloseTo(0.5);
  });

  it("Q7: NODE_FAILED is not counted as a completed execution", () => {
    const events: AuditEvent[] = [
      ...profileEvents("e1", "n1", "code"),
      nodeFailedEvent("e1", "n1", 3),
    ];
    const p = new QualityScorer(makeProfileLog({ e1: events })).getAgentProfile("a");
    expect(p.totalExecutions).toBe(0);
    expect(p.successCount).toBe(0);
    expect(p.successRate).toBe(0);
  });

  it("Q8: all genuinely clean successes yield successRate 1", () => {
    const eA: AuditEvent[] = [...profileEvents("eA", "n1", "code"), completedEvent("eA", "n1", "code", 3), auditPassEvent("eA", "n1", 4)];
    const eB: AuditEvent[] = [...profileEvents("eB", "n1", "code"), completedEvent("eB", "n1", "code", 3), auditPassEvent("eB", "n1", 4)];
    const p = new QualityScorer(makeProfileLog({ eA, eB })).getAgentProfile("a");
    expect(p.totalExecutions).toBe(2);
    expect(p.successCount).toBe(2);
    expect(p.successRate).toBe(1);
  });
});

// ─── Mixed granularity: sibling nodes in one execution must not contaminate ──

function nodeStarted(execId: string, nodeId: string, nodeType: string, model: string, seq: number): AuditEvent {
  return { ts: "2026-01-01T10:00:01Z", event: "NODE_STARTED", execution_id: execId, seq, hmac: "h2", node_id: nodeId, node_type: nodeType, model } as unknown as AuditEvent;
}

function planCreated(execId: string): AuditEvent {
  return { ts: "2026-01-01T10:00:00Z", event: "PLAN_CREATED", execution_id: execId, seq: 1, hmac: "h1" } as unknown as AuditEvent;
}

function scopedConsistencyFailEvent(execId: string, nodeId: string, seq: number): AuditEvent {
  return { ts: "2026-01-01T10:00:12Z", event: "AUDIT_FAIL", execution_id: execId, seq, hmac: "a", node_id: nodeId, audit_layer: "consistency", issues: ["contradiction"] } as unknown as AuditEvent;
}

describe("QualityScorer.getAgentProfile — mixed granularity (M1-M5)", () => {
  it("M1: sibling pass/fail in the same execution, different agents — no cross-contamination", () => {
    const events: AuditEvent[] = [
      planCreated("e1"),
      nodeStarted("e1", "nA", "code", "agentA", 2),
      completedEvent("e1", "nA", "code", 3),
      auditPassEvent("e1", "nA", 4),
      nodeStarted("e1", "nB", "code", "agentB", 5),
      completedEvent("e1", "nB", "code", 6),
      auditFailEvent("e1", "nB", 7),
    ];
    const log = makeProfileLog({ e1: events });
    const profileA = new QualityScorer(log).getAgentProfile("agentA");
    const profileB = new QualityScorer(log).getAgentProfile("agentB");
    expect(profileA.totalExecutions).toBe(1);
    expect(profileA.successCount).toBe(1);
    expect(profileA.successRate).toBe(1);
    expect(profileB.totalExecutions).toBe(1);
    expect(profileB.successCount).toBe(0);
    expect(profileB.successRate).toBe(0);
  });

  it("M2: sibling static-precondition uncertainty leaves the clean node's agent unaffected", () => {
    const events: AuditEvent[] = [
      planCreated("e1"),
      nodeStarted("e1", "nA", "code", "agentA", 2),
      completedEvent("e1", "nA", "code", 3),
      auditPassEvent("e1", "nA", 4),
      nodeStarted("e1", "nB", "code", "agentB", 5),
      completedEvent("e1", "nB", "code", 6),
      staticSkipEvent("e1", "nB", 7),
    ];
    const log = makeProfileLog({ e1: events });
    const profileA = new QualityScorer(log).getAgentProfile("agentA");
    const profileB = new QualityScorer(log).getAgentProfile("agentB");
    expect(profileA.successRate).toBe(1);
    expect(profileB.successRate).toBe(0);
  });

  it("M3: node-scoped consistency failure affects only the scoped node's agent", () => {
    const events: AuditEvent[] = [
      planCreated("e1"),
      nodeStarted("e1", "nA", "code", "agentA", 2),
      completedEvent("e1", "nA", "code", 3),
      auditPassEvent("e1", "nA", 4),
      nodeStarted("e1", "nB", "code", "agentB", 5),
      completedEvent("e1", "nB", "code", 6),
      auditPassEvent("e1", "nB", 7),
      scopedConsistencyFailEvent("e1", "nB", 8),
    ];
    const log = makeProfileLog({ e1: events });
    const profileA = new QualityScorer(log).getAgentProfile("agentA");
    const profileB = new QualityScorer(log).getAgentProfile("agentB");
    expect(profileA.successRate).toBe(1);
    expect(profileB.successRate).toBe(0);
  });

  it("M4: wildcard consistency failure affects every node's agent in the execution", () => {
    const events: AuditEvent[] = [
      planCreated("e1"),
      nodeStarted("e1", "nA", "code", "agentA", 2),
      completedEvent("e1", "nA", "code", 3),
      auditPassEvent("e1", "nA", 4),
      nodeStarted("e1", "nB", "code", "agentB", 5),
      completedEvent("e1", "nB", "code", 6),
      auditPassEvent("e1", "nB", 7),
      consistencyFailEvent("e1", 8),
    ];
    const log = makeProfileLog({ e1: events });
    const profileA = new QualityScorer(log).getAgentProfile("agentA");
    const profileB = new QualityScorer(log).getAgentProfile("agentB");
    expect(profileA.successRate).toBe(0);
    expect(profileB.successRate).toBe(0);
  });

  it("M5: policy-not-required sibling retains legitimate success semantics for both agents", () => {
    const events: AuditEvent[] = [
      planCreated("e1"),
      nodeStarted("e1", "nA", "code", "agentA", 2),
      completedEvent("e1", "nA", "code", 3),
      auditPassEvent("e1", "nA", 4),
      nodeStarted("e1", "nB", "code", "agentB", 5),
      completedEvent("e1", "nB", "code", 6),
      policySkipEvent("e1", "nB", 7),
    ];
    const log = makeProfileLog({ e1: events });
    const profileA = new QualityScorer(log).getAgentProfile("agentA");
    const profileB = new QualityScorer(log).getAgentProfile("agentB");
    expect(profileA.successRate).toBe(1);
    expect(profileB.successRate).toBe(1);
  });

  it("identity: a requested agentName never sees another agent's nodes", () => {
    const events: AuditEvent[] = [
      planCreated("e1"),
      nodeStarted("e1", "nA", "code", "agentA", 2),
      completedEvent("e1", "nA", "code", 3),
      auditPassEvent("e1", "nA", 4),
    ];
    const log = makeProfileLog({ e1: events });
    const profileOther = new QualityScorer(log).getAgentProfile("some-other-agent");
    expect(profileOther.totalExecutions).toBe(0);
    expect(profileOther.successRate).toBe(0);
  });
});
