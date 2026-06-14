import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, rmSync } from "fs";
import { CostLedger, compareEstimates, type TokenUsage, type TokenBudget } from "./cost-ledger.js";

const TEST_LEDGER = ".aegis/test-cost.jsonl";

function cleanup() {
  if (existsSync(TEST_LEDGER)) rmSync(TEST_LEDGER);
}

beforeEach(cleanup);
afterEach(cleanup);

describe("CostLedger", () => {
  it("records token usage", () => {
    const ledger = new CostLedger(TEST_LEDGER);
    const usage: TokenUsage = {
      nodeId: "n1",
      nodeType: "research",
      tokensUsed: 1500,
      durationMs: 5000,
      timestamp: new Date().toISOString(),
    };
    ledger.record(usage);
    expect(existsSync(TEST_LEDGER)).toBe(true);
    const history = ledger.getHistory();
    expect(history).toHaveLength(1);
    expect(history[0]!.tokensUsed).toBe(1500);
  });

  it("getTotalTokens sums all recorded usage", () => {
    const ledger = new CostLedger(TEST_LEDGER);
    ledger.record({ nodeId: "n1", nodeType: "research", tokensUsed: 1000, durationMs: 3000, timestamp: new Date().toISOString() });
    ledger.record({ nodeId: "n2", nodeType: "implement", tokensUsed: 2000, durationMs: 5000, timestamp: new Date().toISOString() });
    expect(ledger.getTotalTokens()).toBe(3000);
  });

  it("checkBudget passes when under budget and not anomalous", () => {
    const ledger = new CostLedger(TEST_LEDGER);
    const usage: TokenUsage = { nodeId: "n1", nodeType: "research", tokensUsed: 800, durationMs: 3000, timestamp: new Date().toISOString() };
    const budget: TokenBudget = { nodeId: "n1", nodeType: "research", estimatedTokens: 1000 };
    const result = ledger.checkBudget(usage, budget);
    expect(result.passed).toBe(true);
    expect(result.overBudget).toBe(false);
  });

  it("checkBudget fails when over budget", () => {
    const ledger = new CostLedger(TEST_LEDGER);
    const usage: TokenUsage = { nodeId: "n1", nodeType: "research", tokensUsed: 1500, durationMs: 5000, timestamp: new Date().toISOString() };
    const budget: TokenBudget = { nodeId: "n1", nodeType: "research", estimatedTokens: 1000 };
    const result = ledger.checkBudget(usage, budget);
    expect(result.overBudget).toBe(true);
    expect(result.percentageOfBudget).toBe(150);
  });

  it("detects anomalies > 2σ from mean", () => {
    const ledger = new CostLedger(TEST_LEDGER);
    // Build history: 1000, 1000, 1000 (mean = 1000, stddev ≈ 0)
    for (let i = 0; i < 3; i++) {
      ledger.record({ nodeId: "n1", nodeType: "research", tokensUsed: 1000, durationMs: 3000, timestamp: new Date().toISOString() });
    }
    // Now check 5000 (far outside 2σ)
    const usage: TokenUsage = { nodeId: "n1", nodeType: "research", tokensUsed: 5000, durationMs: 10000, timestamp: new Date().toISOString() };
    const budget: TokenBudget = { nodeId: "n1", nodeType: "research", estimatedTokens: 6000 };
    const result = ledger.checkBudget(usage, budget);
    expect(result.anomaly).toBe(true);
    expect(result.anomalyFactor).toBeGreaterThan(2);
  });

  it("getStats returns null for unknown nodes", () => {
    const ledger = new CostLedger(TEST_LEDGER);
    expect(ledger.getStats("unknown")).toBeNull();
  });

  it("getStats computes correct statistics", () => {
    const ledger = new CostLedger(TEST_LEDGER);
    for (const tokens of [100, 200, 300]) {
      ledger.record({ nodeId: "n1", nodeType: "research", tokensUsed: tokens, durationMs: 1000, timestamp: new Date().toISOString() });
    }
    const stats = ledger.getStats("n1");
    expect(stats).not.toBeNull();
    expect(stats!.avgTokens).toBe(200);
    expect(stats!.minTokens).toBe(100);
    expect(stats!.maxTokens).toBe(300);
    expect(stats!.executionCount).toBe(3);
  });
});

describe("compareEstimates", () => {
  it("computes variance for each node", () => {
    const actual: TokenUsage[] = [
      { nodeId: "n1", nodeType: "research", tokensUsed: 1200, durationMs: 3000, timestamp: "" },
      { nodeId: "n2", nodeType: "implement", tokensUsed: 2500, durationMs: 5000, timestamp: "" },
    ];
    const budgets: TokenBudget[] = [
      { nodeId: "n1", nodeType: "research", estimatedTokens: 1000 },
      { nodeId: "n2", nodeType: "implement", estimatedTokens: 2000 },
    ];
    const result = compareEstimates(actual, budgets);
    expect(result).toHaveLength(2);
    expect(result[0]!.variance).toBe(200);
    expect(result[0]!.variancePercent).toBe(20);
    expect(result[1]!.variance).toBe(500);
    expect(result[1]!.variancePercent).toBe(25);
  });

  it("handles zero actual usage", () => {
    const result = compareEstimates([], [{ nodeId: "n1", nodeType: "research", estimatedTokens: 1000 }]);
    expect(result[0]!.actual).toBe(0);
    expect(result[0]!.variance).toBe(-1000);
  });
});
