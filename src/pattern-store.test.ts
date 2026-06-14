import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, rmSync } from "fs";
import { PatternStore, computeFingerprint } from "./pattern-store.js";
import type { DAGPlan } from "./decomposer.js";

const TEST_PATH = ".aegis/test-patterns.jsonl";

function cleanup() {
  if (existsSync(TEST_PATH)) rmSync(TEST_PATH);
}

beforeEach(cleanup);
afterEach(cleanup);

const PLAN: DAGPlan = {
  goal: "refactor auth module to use JWT tokens",
  risk_level: "L2",
  nodes: [
    { id: "n1", name: "Research", description: "r", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 1000 },
    { id: "n2", name: "Implement", description: "i", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 3000 },
    { id: "n3", name: "Test", description: "t", type: "test", depends_on: ["n2"], risk_level: "L1", estimated_tokens: 800 },
  ],
};

// ─── computeFingerprint ────────────────────────────────────────────────────────

describe("computeFingerprint", () => {
  it("produces a 16-char hex string", () => {
    const fp = computeFingerprint("refactor auth", "L2", ["research", "implement"]);
    expect(fp).toHaveLength(16);
    expect(fp).toMatch(/^[0-9a-f]+$/);
  });

  it("is deterministic", () => {
    const a = computeFingerprint("refactor auth", "L2", ["research", "implement"]);
    const b = computeFingerprint("refactor auth", "L2", ["research", "implement"]);
    expect(a).toBe(b);
  });

  it("differs by goal", () => {
    const a = computeFingerprint("refactor auth", "L2", ["research"]);
    const b = computeFingerprint("migrate database", "L2", ["research"]);
    expect(a).not.toBe(b);
  });

  it("differs by risk level", () => {
    const a = computeFingerprint("refactor auth", "L1", ["research"]);
    const b = computeFingerprint("refactor auth", "L4", ["research"]);
    expect(a).not.toBe(b);
  });

  it("order-independent for node types", () => {
    const a = computeFingerprint("task", "L1", ["research", "implement"]);
    const b = computeFingerprint("task", "L1", ["implement", "research"]);
    expect(a).toBe(b);
  });
});

// ─── recordSuccess ─────────────────────────────────────────────────────────────

describe("PatternStore.recordSuccess", () => {
  it("stores pattern to JSONL", () => {
    const store = new PatternStore(TEST_PATH);
    store.recordSuccess("exec_1", PLAN, 85, 4800, 120);
    expect(existsSync(TEST_PATH)).toBe(true);
    expect(store.getSuccessPatterns()).toHaveLength(1);
  });

  it("records correct fields", () => {
    const store = new PatternStore(TEST_PATH);
    const pattern = store.recordSuccess("exec_1", PLAN, 85, 4800, 120);
    expect(pattern.type).toBe("success_pattern");
    expect(pattern.qualityScore).toBe(85);
    expect(pattern.dag.nodeCount).toBe(3);
    expect(pattern.dag.parallelRoots).toBe(1);
    expect(pattern.riskLevel).toBe("L2");
  });

  it("persists across instances", () => {
    const store1 = new PatternStore(TEST_PATH);
    store1.recordSuccess("exec_1", PLAN, 85, 4800, 120);

    const store2 = new PatternStore(TEST_PATH);
    expect(store2.getSuccessPatterns()).toHaveLength(1);
  });
});

// ─── recordFailure ─────────────────────────────────────────────────────────────

describe("PatternStore.recordFailure", () => {
  it("stores failure pattern", () => {
    const store = new PatternStore(TEST_PATH);
    store.recordFailure("exec_1", "refactor auth", "L2", "llm_judge", "Quality too low", "Add more detail", ["implement"]);
    expect(store.getFailurePatterns()).toHaveLength(1);
  });

  it("merges duplicate failures (same fingerprint)", () => {
    const store = new PatternStore(TEST_PATH);
    store.recordFailure("exec_1", "refactor auth", "L2", "llm_judge", "desc", "fix", ["implement"]);
    store.recordFailure("exec_2", "refactor auth", "L2", "llm_judge", "desc", "fix", ["implement"]);
    expect(store.getFailurePatterns()).toHaveLength(1);
    expect(store.getFailurePatterns()[0]!.occurrences).toBe(2);
  });

  it("stores different fingerprints separately", () => {
    const store = new PatternStore(TEST_PATH);
    store.recordFailure("exec_1", "refactor auth", "L2", "llm_judge", "desc", "fix", ["implement"]);
    store.recordFailure("exec_2", "migrate database", "L3", "timeout", "desc2", "fix2", ["research"]);
    expect(store.getFailurePatterns()).toHaveLength(2);
  });
});

// ─── findSimilar ──────────────────────────────────────────────────────────────

describe("PatternStore.findSimilar", () => {
  it("returns empty for empty store", () => {
    const store = new PatternStore(TEST_PATH);
    expect(store.findSimilar("refactor auth", "L2")).toHaveLength(0);
  });

  it("finds similar patterns by keyword overlap", () => {
    const store = new PatternStore(TEST_PATH);
    store.recordSuccess("exec_1", PLAN, 90, 4800, 120);

    const matches = store.findSimilar("refactor authentication module", "L2");
    expect(matches.length).toBeGreaterThan(0);
    expect(matches[0]!.similarity).toBeGreaterThan(0);
  });

  it("returns patterns sorted by similarity descending", () => {
    const store = new PatternStore(TEST_PATH);
    store.recordSuccess("exec_1", PLAN, 90, 4800, 120);

    const plan2: DAGPlan = { ...PLAN, goal: "deploy kubernetes cluster", risk_level: "L3" };
    store.recordSuccess("exec_2", plan2, 75, 6000, 200);

    const matches = store.findSimilar("refactor auth tokens", "L2");
    if (matches.length >= 2) {
      expect(matches[0]!.similarity).toBeGreaterThanOrEqual(matches[1]!.similarity);
    }
  });

  it("respects topK limit", () => {
    const store = new PatternStore(TEST_PATH);
    for (let i = 0; i < 5; i++) {
      store.recordSuccess(`exec_${i}`, PLAN, 80, 4800, 120);
    }
    const matches = store.findSimilar("refactor auth", "L2", 2);
    expect(matches.length).toBeLessThanOrEqual(2);
  });
});

// ─── findRelevantFailures ─────────────────────────────────────────────────────

describe("PatternStore.findRelevantFailures", () => {
  it("returns relevant failures for similar goals", () => {
    const store = new PatternStore(TEST_PATH);
    store.recordFailure("exec_1", "refactor auth module", "L2", "timeout", "Agent stalled", "Set shorter timeout", ["implement"]);

    const failures = store.findRelevantFailures("refactor authentication module");
    expect(failures.length).toBeGreaterThan(0);
  });

  it("returns empty when no failures recorded", () => {
    const store = new PatternStore(TEST_PATH);
    expect(store.findRelevantFailures("some task")).toHaveLength(0);
  });
});
