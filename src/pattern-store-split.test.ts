/**
 * PatternStore — SplitPattern tests (design §13).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, rmSync } from "fs";
import { PatternStore, extractKeywords, type SplitPattern } from "./pattern-store.js";

const TEST_PATH = ".aegis/test-split-patterns.jsonl";

function cleanup() {
  if (existsSync(TEST_PATH)) rmSync(TEST_PATH);
}
beforeEach(cleanup);
afterEach(cleanup);

function makePattern(overrides: Partial<SplitPattern> = {}): SplitPattern {
  return {
    type: "split_pattern",
    id: "split_exec1_n1",
    taskType: "implement",
    goalFingerprint: extractKeywords("implement authentication login session middleware"),
    splitStrategy: [
      { subId: "n1.a", scope: ["auth/login.ts"], role: "worker", description: "build login" },
      { subId: "n1.b", scope: ["auth/session.ts"], role: "worker", description: "build session" },
    ],
    alignmentScore: 94,
    qualityScore: 88,
    tokenCost: 4200,
    reuseCount: 0,
    extractedAt: new Date().toISOString(),
    executionId: "exec1",
    ...overrides,
  };
}

describe("PatternStore — SplitPattern save/load", () => {
  it("saves and round-trips a split pattern", () => {
    const store = new PatternStore(TEST_PATH);
    store.saveSplitPattern(makePattern());
    expect(existsSync(TEST_PATH)).toBe(true);
    const all = store.listSplitPatterns();
    expect(all).toHaveLength(1);
    expect(all[0]!.id).toBe("split_exec1_n1");
    expect(all[0]!.splitStrategy).toHaveLength(2);
  });

  it("persists across instances", () => {
    const store1 = new PatternStore(TEST_PATH);
    store1.saveSplitPattern(makePattern());

    const store2 = new PatternStore(TEST_PATH);
    expect(store2.listSplitPatterns()).toHaveLength(1);
  });

  it("listSplitPatterns filters out other pattern types", () => {
    const store = new PatternStore(TEST_PATH);
    store.recordSuccess("exec_x", {
      goal: "deploy kubernetes cluster",
      risk_level: "L2",
      nodes: [{ id: "n1", name: "n", description: "d", type: "implement", depends_on: [], risk_level: "L2", estimated_tokens: 100 }],
    }, 90, 1000, 60);
    store.saveSplitPattern(makePattern());

    expect(store.listSplitPatterns()).toHaveLength(1);
    expect(store.getAll()).toHaveLength(2);
  });
});

describe("PatternStore — SplitPattern Jaccard dedup", () => {
  it("a near-identical goalFingerprint dedups instead of inserting a second entry", () => {
    const store = new PatternStore(TEST_PATH);
    store.saveSplitPattern(makePattern({ qualityScore: 80 }));
    store.saveSplitPattern(makePattern({ id: "split_exec2_n1", executionId: "exec2", qualityScore: 95 }));

    expect(store.listSplitPatterns()).toHaveLength(1);
  });

  it("keeps the higher qualityScore on dedup", () => {
    const store = new PatternStore(TEST_PATH);
    store.saveSplitPattern(makePattern({ qualityScore: 80 }));
    store.saveSplitPattern(makePattern({ id: "split_exec2_n1", executionId: "exec2", qualityScore: 95 }));

    const kept = store.listSplitPatterns()[0]!;
    expect(kept.qualityScore).toBe(95);
    expect(kept.executionId).toBe("exec2");
  });

  it("does not drop a higher-scoring existing entry for a lower-scoring new one", () => {
    const store = new PatternStore(TEST_PATH);
    store.saveSplitPattern(makePattern({ qualityScore: 95 }));
    store.saveSplitPattern(makePattern({ id: "split_exec2_n1", executionId: "exec2", qualityScore: 60 }));

    const kept = store.listSplitPatterns()[0]!;
    expect(kept.qualityScore).toBe(95);
  });

  it("bumps reuseCount on dedup", () => {
    const store = new PatternStore(TEST_PATH);
    store.saveSplitPattern(makePattern({ reuseCount: 0 }));
    store.saveSplitPattern(makePattern({ id: "split_exec2_n1", executionId: "exec2", reuseCount: 0 }));

    expect(store.listSplitPatterns()[0]!.reuseCount).toBe(1);
  });

  it("an unrelated goalFingerprint inserts a separate entry", () => {
    const store = new PatternStore(TEST_PATH);
    store.saveSplitPattern(makePattern());
    store.saveSplitPattern(makePattern({
      id: "split_exec2_n2",
      executionId: "exec2",
      goalFingerprint: extractKeywords("deploy kubernetes cluster networking"),
    }));

    expect(store.listSplitPatterns()).toHaveLength(2);
  });
});

describe("PatternStore.findSplitPattern", () => {
  it("matches on Jaccard similarity of the goalFingerprint", () => {
    const store = new PatternStore(TEST_PATH);
    store.saveSplitPattern(makePattern());

    const found = store.findSplitPattern(extractKeywords("implement authentication login session middleware"));
    expect(found).not.toBeNull();
    expect(found!.id).toBe("split_exec1_n1");
  });

  it("returns null when no split pattern is similar enough", () => {
    const store = new PatternStore(TEST_PATH);
    store.saveSplitPattern(makePattern());

    const found = store.findSplitPattern(extractKeywords("deploy kubernetes networking cluster"));
    expect(found).toBeNull();
  });

  it("returns null on an empty store", () => {
    const store = new PatternStore(TEST_PATH);
    expect(store.findSplitPattern(extractKeywords("anything at all"))).toBeNull();
  });
});
