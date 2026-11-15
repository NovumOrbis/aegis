import { describe, it, expect } from "vitest";
import { resolveStrategy, type IntraNodeStrategy } from "./node-execution-plan.js";
import type { DAGNode, NodeType, RiskLevel } from "./decomposer.js";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function node(overrides: Partial<DAGNode> = {}): DAGNode {
  return {
    id: "n1",
    name: "Test node",
    description: "do the thing",
    type: "implement" as NodeType,
    depends_on: [],
    risk_level: "L2" as RiskLevel,
    estimated_tokens: 1000,
    ...overrides,
  };
}

// ─── resolveStrategy — trigger table (§1.1) ───────────────────────────────────

describe("resolveStrategy — default", () => {
  it("defaults to single for a small implement node", () => {
    expect(resolveStrategy(node({ type: "implement", estimated_tokens: 2000 }))).toBe("single");
  });

  it("defaults to single for a research node", () => {
    expect(resolveStrategy(node({ type: "research", estimated_tokens: 20000 }))).toBe("single");
  });

  it("defaults to single for a low-risk review node", () => {
    expect(resolveStrategy(node({ type: "review", risk_level: "L2" }))).toBe("single");
  });

  it("defaults to single for a test node regardless of size", () => {
    expect(resolveStrategy(node({ type: "test", estimated_tokens: 50000 }))).toBe("single");
  });
});

// A1 (2026-11-15): the implicit token-size split and the L3+ review debate
// were removed. These cases pin that no node becomes multi-agent unless its
// strategy is explicitly annotated.
describe("resolveStrategy — no implicit multi-agent strategy (A1)", () => {
  it("a large implement node stays single", () => {
    expect(resolveStrategy(node({ type: "implement", estimated_tokens: 9000 }))).toBe("single");
    expect(resolveStrategy(node({ type: "implement", estimated_tokens: 500000, risk_level: "L4" }))).toBe("single");
  });

  it.each<RiskLevel>(["L3", "L4"])("a review node at %s stays single", (risk) => {
    expect(resolveStrategy(node({ type: "review", risk_level: risk }))).toBe("single");
  });
});

describe("resolveStrategy — explicit annotation always wins", () => {
  it("annotation overrides the parallel-split trigger", () => {
    const n = node({ type: "implement", estimated_tokens: 50000, executionPlan: { strategy: "single" } });
    expect(resolveStrategy(n)).toBe("single");
  });

  it("annotation overrides the debate trigger", () => {
    const n = node({ type: "review", risk_level: "L4", executionPlan: { strategy: "sequential-pipeline" } });
    expect(resolveStrategy(n)).toBe("sequential-pipeline");
  });

  it("annotation forces a strategy on an otherwise-default node", () => {
    const n = node({ type: "research", estimated_tokens: 500, executionPlan: { strategy: "debate" } });
    expect(resolveStrategy(n)).toBe("debate");
  });

  // The resolver only reports the annotation so execute-node can refuse it;
  // it never makes a multi-worker strategy executable.
  it.each<IntraNodeStrategy>(["single", "parallel-split", "sequential-pipeline", "debate"])(
    "reports explicit %s",
    (strategy) => {
      expect(resolveStrategy(node({ executionPlan: { strategy } }))).toBe(strategy);
    }
  );
});
