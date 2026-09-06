import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, rmSync } from "fs";
import { StrategyAdapter } from "./strategy-adapter.js";
import { PatternStore } from "./pattern-store.js";
import type { DAGPlan } from "./decomposer.js";
import { QualityScorer, type AgentProfile } from "./quality-scorer.js";
import type { AuditEvent, AuditLog } from "./audit-log.js";

const STORE_PATH = ".aegis/test-strategy-patterns.jsonl";

function cleanup() {
  if (existsSync(STORE_PATH)) rmSync(STORE_PATH);
}

beforeEach(cleanup);
afterEach(cleanup);

const PLAN: DAGPlan = {
  goal: "refactor auth module to use JWT",
  risk_level: "L2",
  nodes: [
    { id: "n1", name: "Research", description: "r", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 1000 },
    { id: "n2", name: "Implement", description: "i", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 3000 },
  ],
};

// ─── adaptDecomposition ───────────────────────────────────────────────────────

describe("StrategyAdapter.adaptDecomposition", () => {
  it("returns no suggestions for empty store", () => {
    const store = new PatternStore(STORE_PATH);
    const adapter = new StrategyAdapter(store);
    const { suggestions, bestMatch } = adapter.adaptDecomposition("refactor auth", "L2");
    expect(suggestions).toHaveLength(0);
    expect(bestMatch).toBeNull();
  });

  it("returns no suggestions even when similar patterns exist", () => {
    const store = new PatternStore(STORE_PATH);
    store.recordSuccess("exec_1", PLAN, 90, 4800, 120);

    const adapter = new StrategyAdapter(store);
    const { suggestions, bestMatch } = adapter.adaptDecomposition("refactor authentication tokens", "L2");
    expect(suggestions).toEqual([]);
    expect(bestMatch).toBeNull();
  });

  it("does not expose a bestMatch when similarity >= 0.7", () => {
    const store = new PatternStore(STORE_PATH);
    // Record with exact same goal keywords
    store.recordSuccess("exec_1", PLAN, 92, 4800, 120);

    const adapter = new StrategyAdapter(store);
    const { bestMatch } = adapter.adaptDecomposition("refactor auth module to use JWT", "L2");
    expect(bestMatch).toBeNull();
  });

  it("does not expose risk warnings from failure patterns", () => {
    const store = new PatternStore(STORE_PATH);
    store.recordFailure("exec_fail", "refactor auth module", "L2", "timeout", "Agent stalled", "Increase timeout", ["implement"]);

    const adapter = new StrategyAdapter(store);
    const { suggestions } = adapter.adaptDecomposition("refactor auth module", "L2");
    expect(suggestions).toEqual([]);
  });
});

// ─── adaptScheduling ──────────────────────────────────────────────────────────

describe("StrategyAdapter.adaptScheduling", () => {
  it("returns empty when no profiles provided", () => {
    const store = new PatternStore(STORE_PATH);
    const adapter = new StrategyAdapter(store);
    expect(adapter.adaptScheduling(PLAN, [])).toHaveLength(0);
  });

  it("suggests best agent for each node type", () => {
    const store = new PatternStore(STORE_PATH);
    const adapter = new StrategyAdapter(store);

    const profiles: AgentProfile[] = [
      { agentName: "agent_A", totalExecutions: 10, successCount: 9, successRate: 0.9, avgDurationSeconds: 30, avgTokens: 800, preferredTaskTypes: ["research"] },
      { agentName: "agent_B", totalExecutions: 5, successCount: 4, successRate: 0.8, avgDurationSeconds: 60, avgTokens: 3000, preferredTaskTypes: ["implement"] },
    ];

    const suggestions = adapter.adaptScheduling(PLAN, profiles);
    expect(suggestions).toHaveLength(2);
    const researchSug = suggestions.find(s => s.field === "node_n1_agent");
    const implSug = suggestions.find(s => s.field === "node_n2_agent");
    expect(researchSug?.suggested).toBe("agent_A");
    expect(implSug?.suggested).toBe("agent_B");
  });

  it("sets confidence from success rate", () => {
    const store = new PatternStore(STORE_PATH);
    const adapter = new StrategyAdapter(store);

    const profiles: AgentProfile[] = [
      { agentName: "agent_A", totalExecutions: 10, successCount: 8, successRate: 0.8, avgDurationSeconds: 30, avgTokens: 800, preferredTaskTypes: ["research"] },
    ];

    const suggestions = adapter.adaptScheduling(PLAN, profiles);
    const researchSug = suggestions.find(s => s.field === "node_n1_agent");
    expect(researchSug?.confidence).toBe(0.8);
  });
});

// ─── adaptScheduling — real QualityScorer.getAgentProfile consumer ────────────

function profileLog(events: AuditEvent[]): AuditLog {
  return {
    append: () => { throw new Error("append"); },
    read: (execId?: string) => (execId ? events.filter(e => e.execution_id === execId) : events),
    listExecutions: () => ["e1"],
    verify: () => ({ valid: true }),
  } as unknown as AuditLog;
}

describe("StrategyAdapter.adaptScheduling — real getAgentProfile consumer", () => {
  it("does not penalize a successful agent because a sibling node's agent failed, and does not report the failing agent as 100% success", () => {
    const events: AuditEvent[] = [
      { ts: "t", event: "PLAN_CREATED", execution_id: "e1", seq: 1, hmac: "h" } as unknown as AuditEvent,
      { ts: "t", event: "NODE_STARTED", execution_id: "e1", seq: 2, hmac: "h", node_id: "n1", node_type: "research", model: "agentA" } as unknown as AuditEvent,
      { ts: "t", event: "NODE_COMPLETED", execution_id: "e1", seq: 3, hmac: "h", node_id: "n1", node_type: "research", tokens_used: 100, duration_seconds: 5 } as unknown as AuditEvent,
      { ts: "t", event: "AUDIT_PASS", execution_id: "e1", seq: 4, hmac: "h", node_id: "n1", audit_layer: "llm_judge", verification_state: "VERIFIED", reason_code: "verified_pass" } as unknown as AuditEvent,
      { ts: "t", event: "NODE_STARTED", execution_id: "e1", seq: 5, hmac: "h", node_id: "n2", node_type: "research", model: "agentB" } as unknown as AuditEvent,
      { ts: "t", event: "NODE_COMPLETED", execution_id: "e1", seq: 6, hmac: "h", node_id: "n2", node_type: "research", tokens_used: 100, duration_seconds: 5 } as unknown as AuditEvent,
      { ts: "t", event: "AUDIT_FAIL", execution_id: "e1", seq: 7, hmac: "h", node_id: "n2", audit_layer: "llm_judge", verification_state: "UNVERIFIED", reason_code: "verified_fail" } as unknown as AuditEvent,
    ];
    const scorer = new QualityScorer(profileLog(events));
    const profileA = scorer.getAgentProfile("agentA");
    const profileB = scorer.getAgentProfile("agentB");

    // The two agents ran sibling nodes in the SAME execution — a whole-
    // execution success predicate would contaminate both to the same value.
    expect(profileA.successRate).toBe(1);
    expect(profileB.successRate).toBe(0);

    const store = new PatternStore(STORE_PATH);
    const adapter = new StrategyAdapter(store);
    const suggestions = adapter.adaptScheduling(PLAN, [profileA, profileB]);
    const researchSug = suggestions.find(s => s.field === "node_n1_agent");
    expect(researchSug?.suggested).toBe("agentA");
    expect(researchSug?.confidence).toBe(1);
  });
});

// ─── updateApprovalThreshold ──────────────────────────────────────────────────

describe("StrategyAdapter.updateApprovalThreshold", () => {
  it("starts at original level", () => {
    const store = new PatternStore(STORE_PATH);
    const adapter = new StrategyAdapter(store);
    const policy = adapter.updateApprovalThreshold("fp_1", "L3", true, 5);
    expect(policy!.adaptedLevel).toBe("L3"); // not enough passes yet
  });

  it("downgrades L3 → L2 after N consecutive passes", () => {
    const store = new PatternStore(STORE_PATH);
    const adapter = new StrategyAdapter(store);

    for (let i = 0; i < 5; i++) {
      adapter.updateApprovalThreshold("fp_1", "L3", true, 5);
    }
    const policy = adapter.updateApprovalThreshold("fp_1", "L3", true, 5);
    expect(policy!.adaptedLevel).toBe("L2");
  });

  it("resets on failure", () => {
    const store = new PatternStore(STORE_PATH);
    const adapter = new StrategyAdapter(store);

    for (let i = 0; i < 4; i++) {
      adapter.updateApprovalThreshold("fp_1", "L3", true, 5);
    }
    adapter.updateApprovalThreshold("fp_1", "L3", false, 5); // failure resets
    const policy = adapter.updateApprovalThreshold("fp_1", "L3", true, 5);
    expect(policy!.consecutivePasses).toBe(1);
    expect(policy!.adaptedLevel).toBe("L3");
  });

  it("getAdaptedRiskLevel returns base when no policy", () => {
    const store = new PatternStore(STORE_PATH);
    const adapter = new StrategyAdapter(store);
    expect(adapter.getAdaptedRiskLevel("unknown_fp", "L3")).toBe("L3");
  });

  it("getAdaptedRiskLevel returns downgraded level after threshold met", () => {
    const store = new PatternStore(STORE_PATH);
    const adapter = new StrategyAdapter(store);
    for (let i = 0; i < 6; i++) {
      adapter.updateApprovalThreshold("fp_1", "L3", true, 5);
    }
    expect(adapter.getAdaptedRiskLevel("fp_1", "L3")).toBe("L2");
  });
});

// ─── calibrateCost ────────────────────────────────────────────────────────────

describe("StrategyAdapter.calibrateCost", () => {
  it("creates calibration on first call", () => {
    const store = new PatternStore(STORE_PATH);
    const adapter = new StrategyAdapter(store);
    const cal = adapter.calibrateCost("implement", 1000, 1200);
    expect(cal.nodeType).toBe("implement");
    expect(cal.sampleCount).toBe(1);
    expect(cal.historicalAvg).toBe(1200);
  });

  it("updates rolling average", () => {
    const store = new PatternStore(STORE_PATH);
    const adapter = new StrategyAdapter(store);
    adapter.calibrateCost("implement", 1000, 1000);
    adapter.calibrateCost("implement", 1000, 2000);
    const cal = adapter.getCalibrations().find(c => c.nodeType === "implement")!;
    expect(cal.historicalAvg).toBe(1500); // avg of 1000 and 2000
    expect(cal.sampleCount).toBe(2);
  });

  it("applyCalibration scales estimates", () => {
    const store = new PatternStore(STORE_PATH);
    const adapter = new StrategyAdapter(store);
    // Actual consistently 2× estimate
    for (let i = 0; i < 5; i++) {
      adapter.calibrateCost("implement", 1000, 2000);
    }
    const adjusted = adapter.applyCalibration("implement", 1000);
    // Should be larger than original estimate
    expect(adjusted).toBeGreaterThan(1000);
  });

  it("applyCalibration returns original for unknown node type", () => {
    const store = new PatternStore(STORE_PATH);
    const adapter = new StrategyAdapter(store);
    expect(adapter.applyCalibration("unknown_type", 1500)).toBe(1500);
  });
});
