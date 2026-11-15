import { describe, it, expect } from "vitest";
import {
  resolveStrategy,
  buildNodeExecutionPlan,
  singleStrategyPlan,
  riskAtLeast,
  type IntraNodeStrategy,
} from "./node-execution-plan.js";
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

// ─── riskAtLeast ──────────────────────────────────────────────────────────────

describe("riskAtLeast", () => {
  it("L4 is at least L3", () => expect(riskAtLeast("L4", "L3")).toBe(true));
  it("L3 is at least L3", () => expect(riskAtLeast("L3", "L3")).toBe(true));
  it("L2 is NOT at least L3", () => expect(riskAtLeast("L2", "L3")).toBe(false));
  it("L1 is NOT at least L3", () => expect(riskAtLeast("L1", "L3")).toBe(false));
});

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

  it.each<IntraNodeStrategy>(["single", "parallel-split", "sequential-pipeline", "debate"])(
    "honors explicit %s",
    (strategy) => {
      expect(resolveStrategy(node({ executionPlan: { strategy } }))).toBe(strategy);
    }
  );
});

// ─── buildNodeExecutionPlan ───────────────────────────────────────────────────

describe("buildNodeExecutionPlan", () => {
  it("builds a single-strategy plan for a default node", () => {
    const plan = buildNodeExecutionPlan(node({ type: "implement", estimated_tokens: 1000 }));
    expect(plan.strategy).toBe("single");
    expect(plan.rounds).toBe(1);
    expect(plan.mergeStrategy).toBe("concat");
    expect(plan.maxConcurrency).toBe(1);
    expect(plan.subTasks).toHaveLength(1);
    expect(plan.subTasks[0]!.role).toBe("worker");
    expect(plan.tokenBudget).toBe(1000);
  });

  it("builds a debate plan with 3 rounds and synthesize merge for an annotated review", () => {
    const plan = buildNodeExecutionPlan(node({ type: "review", risk_level: "L3", estimated_tokens: 4000, executionPlan: { strategy: "debate" } }));
    expect(plan.strategy).toBe("debate");
    expect(plan.rounds).toBe(3);
    expect(plan.mergeStrategy).toBe("synthesize");
    expect(plan.subTasks.length).toBe(3);
  });

  it("builds a parallel-split plan and carries through annotated subTasks", () => {
    const n = node({
      type: "implement",
      estimated_tokens: 20000,
      executionPlan: {
        strategy: "parallel-split",
        subTasks: [
          { subId: "n1.a", scope: ["src/auth"], role: "worker", description: "auth" },
          { subId: "n1.b", scope: ["src/api"], role: "worker", description: "api" },
        ],
      },
    });
    const plan = buildNodeExecutionPlan(n);
    expect(plan.strategy).toBe("parallel-split");
    expect(plan.subTasks).toHaveLength(2);
    expect(plan.mergeStrategy).toBe("concat");
    expect(plan.maxConcurrency).toBe(2); // == subTasks.length
    expect(plan.tokenBudget).toBe(20000);
  });

  it("honors an explicit rounds annotation for a pipeline", () => {
    const n = node({ type: "research", executionPlan: { strategy: "sequential-pipeline", rounds: 4 } });
    const plan = buildNodeExecutionPlan(n);
    expect(plan.strategy).toBe("sequential-pipeline");
    expect(plan.rounds).toBe(4);
    expect(plan.subTasks).toHaveLength(4);
    expect(plan.subTasks[0]!.role).toBe("drafter");
  });

  it("honors an explicit mergeStrategy and maxConcurrency annotation", () => {
    const n = node({
      type: "implement",
      estimated_tokens: 20000,
      executionPlan: {
        strategy: "parallel-split",
        mergeStrategy: "synthesize",
        maxConcurrency: 5,
        subTasks: [{ subId: "n1.a", scope: [], role: "worker", description: "x" }],
      },
    });
    const plan = buildNodeExecutionPlan(n);
    expect(plan.mergeStrategy).toBe("synthesize");
    expect(plan.maxConcurrency).toBe(5);
  });
});

describe("singleStrategyPlan", () => {
  it("produces a trivial single-worker plan preserving the token budget", () => {
    const plan = singleStrategyPlan(node({ id: "nX", estimated_tokens: 3333 }));
    expect(plan.strategy).toBe("single");
    expect(plan.rounds).toBe(1);
    expect(plan.subTasks).toEqual([
      { subId: "nX.a", scope: [], role: "worker", description: "do the thing" },
    ]);
    expect(plan.tokenBudget).toBe(3333);
  });
});
