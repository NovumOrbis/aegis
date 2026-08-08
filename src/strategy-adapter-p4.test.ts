/** P4 learned-pattern hard-disable tests. */

import { describe, it, expect, vi } from "vitest";
import { adaptStrategy, applyAdaptedStrategy, StrategyAdapter } from "./strategy-adapter.js";
import { PatternStore } from "./pattern-store.js";
import type { DAGPlan } from "./decomposer.js";

const DAG: DAGPlan = {
  goal: "refactor auth module",
  risk_level: "L2",
  nodes: [{ id: "n1", name: "Research", description: "d", type: "research", depends_on: [], risk_level: "L2", estimated_tokens: 1000 }],
};

describe("learned-pattern reuse is unreachable in the demo build", () => {
  it("adaptStrategy returns null without querying the pattern store", () => {
    const store = { findLearnedPattern: vi.fn() } as unknown as PatternStore;
    expect(adaptStrategy(DAG.goal, DAG, store)).toBeNull();
    expect(store.findLearnedPattern).not.toHaveBeenCalled();
  });

  it("applyAdaptedStrategy refuses before mutating the DAG", () => {
    const plan = structuredClone(DAG);
    expect(() => applyAdaptedStrategy(plan, {
      goal: DAG.goal,
      patternId: "p",
      similarity: 1,
      reuseCount: 3,
      qualityScore: 90,
      approvalOverrides: { L2: "L1" },
      agentPreferences: { research: "model" },
      reason: "test",
    })).toThrowError(expect.objectContaining({ code: "capability_disabled" }));
    expect(plan).toEqual(DAG);
  });

  it("adaptDecomposition returns an empty result without store queries", () => {
    const store = {
      findSimilar: vi.fn(),
      findRelevantFailures: vi.fn(),
    } as unknown as PatternStore;
    const adapter = new StrategyAdapter(store);
    expect(adapter.adaptDecomposition(DAG.goal, "L2")).toEqual({ suggestions: [], bestMatch: null });
    expect(store.findSimilar).not.toHaveBeenCalled();
    expect(store.findRelevantFailures).not.toHaveBeenCalled();
  });
});
