/**
 * Tests for the P4 execution pattern extractor.
 *
 * Covers: fingerprintTask keyword extraction, jaccardSimilarity, extractPattern
 * field population, and PatternStore.save() deduplication (Jaccard ≥ threshold
 * updates in place, keeping the higher quality score).
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, rmSync } from "fs";
import {
  fingerprintTask,
  jaccardSimilarity,
  extractPattern,
  SIMILARITY_THRESHOLD,
  type Pattern,
} from "./pattern-extractor.js";
import { PatternStore } from "./pattern-store.js";
import type { AuditEvent, AuditLog } from "./audit-log.js";
import type { DAGPlan } from "./decomposer.js";

const TEST_PATH = ".aegis/test-extractor-patterns.jsonl";
function cleanup() {
  if (existsSync(TEST_PATH)) rmSync(TEST_PATH);
}
beforeEach(cleanup);
afterEach(cleanup);

// ─── fingerprintTask ──────────────────────────────────────────────────────────

describe("fingerprintTask", () => {
  it("extracts lowercase keywords and strips stopwords", () => {
    const fp = fingerprintTask("Refactor the auth module to use JWT");
    expect(fp).toContain("refactor");
    expect(fp).toContain("auth");
    expect(fp).toContain("module");
    expect(fp).toContain("jwt");
    // stopwords removed
    expect(fp).not.toContain("the");
    expect(fp).not.toContain("to");
    expect(fp).not.toContain("use");
  });

  it("is order-insensitive for content but returns deduped keywords", () => {
    const fp = fingerprintTask("deploy deploy the cluster cluster");
    expect(fp.filter(k => k === "deploy")).toHaveLength(1);
    expect(fp.filter(k => k === "cluster")).toHaveLength(1);
  });

  it("stems plurals and common verb suffixes to a shared root", () => {
    expect(fingerprintTask("tokens")).toEqual(fingerprintTask("token"));
    expect(fingerprintTask("modules")).toEqual(fingerprintTask("module"));
    expect(fingerprintTask("refactoring")).toEqual(fingerprintTask("refactor"));
  });

  it("normalizes punctuation and case so rephrasings collide", () => {
    const a = fingerprintTask("Refactor the auth-module!");
    const b = fingerprintTask("refactor auth module");
    expect(jaccardSimilarity(a, b)).toBe(1);
  });

  it("drops tokens shorter than 3 characters", () => {
    const fp = fingerprintTask("go to db");
    expect(fp).not.toContain("go");
    expect(fp).not.toContain("db");
  });
});

// ─── jaccardSimilarity ──────────────────────────────────────────────────────────

describe("jaccardSimilarity", () => {
  it("returns 1 for identical sets", () => {
    expect(jaccardSimilarity(["a", "b", "c"], ["c", "b", "a"])).toBe(1);
  });

  it("returns 0 for disjoint sets", () => {
    expect(jaccardSimilarity(["a", "b"], ["c", "d"])).toBe(0);
  });

  it("computes intersection / union for partial overlap", () => {
    // {a,b,c} ∩ {a,b,d} = 2 ; ∪ = 4 → 0.5
    expect(jaccardSimilarity(["a", "b", "c"], ["a", "b", "d"])).toBe(0.5);
  });

  it("one extra keyword on a 3-word goal stays above the 0.6 threshold", () => {
    const sim = jaccardSimilarity(
      ["refactor", "auth", "module"],
      ["refactor", "auth", "module", "jwt"],
    );
    expect(sim).toBeCloseTo(0.75, 5);
    expect(sim).toBeGreaterThanOrEqual(SIMILARITY_THRESHOLD);
  });

  it("returns 0 when both sets are empty (no information to merge on)", () => {
    expect(jaccardSimilarity([], [])).toBe(0);
  });
});

// ─── extractPattern ─────────────────────────────────────────────────────────────

const DAG: DAGPlan = {
  goal: "refactor auth module to use JWT",
  risk_level: "L2",
  nodes: [
    { id: "n1", name: "Research", description: "research jwt", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 1000 },
    { id: "n2", name: "Implement", description: "implement jwt", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 2000 },
  ],
};

function ev(seq: number, event: string, extra: Record<string, unknown> = {}): AuditEvent {
  return {
    ts: `2026-01-01T10:00:${String(seq).padStart(2, "0")}Z`,
    event: event as AuditEvent["event"],
    execution_id: "exec_e",
    hmac: `h${seq}`,
    seq,
    ...extra,
  };
}

function mockReadLog(events: AuditEvent[]): AuditLog {
  return {
    read: (id?: string) => (id ? events.filter(e => e.execution_id === id) : events),
    append: () => events[0]!,
    listExecutions: () => ["exec_e"],
    verify: () => ({ valid: true }),
  } as unknown as AuditLog;
}

describe("extractPattern", () => {
  function richEvents(): AuditEvent[] {
    return [
      ev(1, "PLAN_CREATED", { goal: DAG.goal, risk_level: "L2", node_count: 2, nodes: ["n1", "n2"] }),
      ev(2, "NODE_STARTED", { node_id: "n1", node_type: "research", model: "claude-sonnet-4-6" }),
      ev(3, "NODE_COMPLETED", { node_id: "n1", tokens_used: 600, duration_seconds: 3 }),
      ev(4, "AUDIT_PASS", { node_id: "n1", audit_layer: "static" }),
      ev(5, "NODE_STARTED", { node_id: "n2", node_type: "implement", model: "claude-opus-4-8" }),
      ev(6, "NODE_COMPLETED", { node_id: "n2", tokens_used: 1400, duration_seconds: 7 }),
      ev(7, "AUDIT_FAIL", { node_id: "n2", audit_layer: "llm_judge", remediation_action: "human_required" }),
      ev(20, "EXECUTION_COMPLETED", { total_tokens: 2000 }),
    ];
  }

  it("populates the documented schema fields", () => {
    const log = mockReadLog(richEvents());
    const pattern = extractPattern("exec_e", log, DAG);

    expect(pattern.type).toBe("learned_pattern");
    expect(pattern.goal).toBe(DAG.goal);
    expect(pattern.fingerprint).toEqual(fingerprintTask(DAG.goal));
    expect(pattern.dag).toEqual(DAG);
    expect(pattern.tokenCost).toBe(2000); // 600 + 1400
    expect(pattern.executionId).toBe("exec_e");
    expect(pattern.extractedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("captures agent assignments per node from NODE_STARTED", () => {
    const log = mockReadLog(richEvents());
    const pattern = extractPattern("exec_e", log, DAG);
    expect(pattern.agentAssignments["n1"]).toEqual({ type: "research", model: "claude-sonnet-4-6" });
    expect(pattern.agentAssignments["n2"]).toEqual({ type: "implement", model: "claude-opus-4-8" });
  });

  it("records which nodes needed human intervention in approvalStrategy", () => {
    const log = mockReadLog(richEvents());
    const pattern = extractPattern("exec_e", log, DAG);
    expect(pattern.approvalStrategy.humanRequiredNodes).toContain("n2");
    expect(pattern.approvalStrategy.remediatedNodes).toEqual([
      { nodeId: "n2", action: "human_required" },
    ]);
  });

  it("sets qualityScore equal to the scoreExecution result", () => {
    const log = mockReadLog(richEvents());
    const pattern = extractPattern("exec_e", log, DAG);
    // 1 pass, 1 fail → auditPassRate 0.5; 1 remediation (human) → 50+25-5-10 = 60
    expect(pattern.qualityScore).toBe(60);
  });
});

// ─── PatternStore.save deduplication ───────────────────────────────────────────

function makePattern(goal: string, qualityScore: number, id = `pat_${goal}`): Pattern {
  return {
    id,
    type: "learned_pattern",
    goal,
    fingerprint: fingerprintTask(goal),
    dag: { ...DAG, goal },
    agentAssignments: {},
    approvalStrategy: { humanRequiredNodes: [], remediatedNodes: [] },
    qualityScore,
    tokenCost: 1000,
    durationSeconds: 10,
    riskLevel: "L2",
    executionId: id,
    extractedAt: new Date().toISOString(),
    reuseCount: 0,
  };
}

describe("PatternStore.save deduplication", () => {
  it("inserts a new learned pattern", () => {
    const store = new PatternStore(TEST_PATH);
    const res = store.save(makePattern("refactor auth module", 80));
    expect(res.action).toBe("inserted");
    expect(store.getLearnedPatterns()).toHaveLength(1);
  });

  it("updates in place (not duplicate) when a similar higher-quality pattern arrives", () => {
    const store = new PatternStore(TEST_PATH);
    store.save(makePattern("refactor auth module", 80));
    const res = store.save(makePattern("refactor the auth module now", 92));

    expect(res.action).toBe("updated");
    const learned = store.getLearnedPatterns();
    expect(learned).toHaveLength(1);
    expect(learned[0]!.qualityScore).toBe(92); // higher score kept
    expect(learned[0]!.reuseCount).toBe(1);
  });

  it("reinforces (keeps existing) when a similar lower-quality pattern arrives", () => {
    const store = new PatternStore(TEST_PATH);
    store.save(makePattern("refactor auth module", 90));
    const res = store.save(makePattern("refactor auth module again", 70));

    expect(res.action).toBe("reinforced");
    const learned = store.getLearnedPatterns();
    expect(learned).toHaveLength(1);
    expect(learned[0]!.qualityScore).toBe(90); // existing higher score kept
    expect(learned[0]!.reuseCount).toBe(1);
  });

  it("inserts separately when fingerprints are dissimilar (< threshold)", () => {
    const store = new PatternStore(TEST_PATH);
    store.save(makePattern("refactor auth module", 80));
    store.save(makePattern("deploy kubernetes cluster", 85));
    expect(store.getLearnedPatterns()).toHaveLength(2);
  });

  it("persists learned patterns across instances", () => {
    const store1 = new PatternStore(TEST_PATH);
    store1.save(makePattern("refactor auth module", 80));
    const store2 = new PatternStore(TEST_PATH);
    expect(store2.getLearnedPatterns()).toHaveLength(1);
  });

  it("does not pollute the existing success-pattern API", () => {
    const store = new PatternStore(TEST_PATH);
    store.save(makePattern("refactor auth module", 80));
    expect(store.getSuccessPatterns()).toHaveLength(0); // learned ≠ success_pattern
  });

  it("findLearnedPattern returns the best Jaccard match above threshold", () => {
    const store = new PatternStore(TEST_PATH);
    store.save(makePattern("refactor auth module", 88));
    const match = store.findLearnedPattern("refactor the auth module");
    expect(match).not.toBeNull();
    expect(match!.similarity).toBeGreaterThanOrEqual(SIMILARITY_THRESHOLD);
    expect(match!.pattern.qualityScore).toBe(88);
  });

  it("findLearnedPattern returns null when nothing is similar enough", () => {
    const store = new PatternStore(TEST_PATH);
    store.save(makePattern("refactor auth module", 88));
    expect(store.findLearnedPattern("deploy kubernetes cluster")).toBeNull();
  });
});
