/**
 * CS-02 — MoA is unreachable in the Initial Demo build.
 *
 * The proposer/aggregator implementation has been removed (Git history,
 * docs/history/). These tests prove the remaining entry points still refuse the
 * strategy: the resolver and the plan validator here, and execute-node (see the
 * strategy-refusal cases in execute-node-enforcement.test.ts).
 */

import { describe, expect, it } from "vitest";
import { CapabilityDisabledError } from "./capability-profile.js";
import { resolveStrategy } from "./node-execution-plan.js";
import { validateDAG, type DAGPlan, type DAGNode } from "./decomposer.js";

function moaNode(overrides: Partial<DAGNode> = {}): DAGNode {
  return {
    id: "n1",
    name: "MoA Node",
    description: "Implement the auth module",
    type: "implement",
    depends_on: [],
    risk_level: "L2",
    estimated_tokens: 20_000,
    executionPlan: { strategy: "moa" },
    ...overrides,
  };
}

function validDagWithMoa(): DAGPlan {
  return {
    goal: "Test MoA refusal",
    risk_level: "L2",
    nodes: [
      { id: "n1", name: "Research", description: "research", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 1000 },
      { ...moaNode({ id: "n2", depends_on: ["n1"] }) },
    ],
  };
}

describe("CS-02 — MoA hard-disable", () => {
  it("CS02-T2: refuses MoA in resolveStrategy", () => {
    expect(() => resolveStrategy(moaNode())).toThrowError(CapabilityDisabledError);
  });

  it("CS02-T7: validateDAG rejects an MoA plan before it becomes usable", () => {
    const result = validateDAG(validDagWithMoa());
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("Node n2 executionPlan.strategy \"moa\" is disabled in this build");
  });
});
