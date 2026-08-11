import { describe, expect, it } from "vitest";
import { validateDAG, type DAGPlan } from "./decomposer.js";
import {
  ABSOLUTE_MAX_DEPTH,
  DEFAULT_CHILD_COUNT_LIMIT,
  DEFAULT_MAX_DEPTH,
  INITIAL_ATTEMPT_INDEX,
  MAX_CHILDREN_PER_ORCHESTRATE_NODE,
  MAX_DESCENDANTS_PER_ROOT_RUN,
  MAX_DIRECT_CHILDREN_PER_RUN,
  ORCHESTRATE_NODE_TYPE,
  normalizeOrchestrateNodeContract,
  normalizeOrchestrateNodeMetadata,
  orchestrateChildKey,
  validateOrchestrateNodeContract,
  validateRecursiveRunMetadata,
  validateRecursiveRunRelationship,
  type RecursiveRelationshipContext,
  type ValidationResult,
} from "./recursive-orchestration.js";

function expectValid<T>(result: ValidationResult<T>): T {
  expect(result.valid).toBe(true);
  if (!result.valid) throw new Error("expected a valid result");
  return result.value;
}

function expectInvalid<T>(result: ValidationResult<T>): void {
  expect(result.valid).toBe(false);
  if (result.valid) throw new Error("expected an invalid result");
  expect(result.errors.length).toBeGreaterThan(0);
}

function metadata(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    child_goal: "child work",
    max_depth: DEFAULT_MAX_DEPTH,
    timeout_ms: 10_000,
    ...overrides,
  };
}

function rootMetadata(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    rootRunId: "run_root",
    rootExecutionId: "exec_root",
    depth: 0,
    ...overrides,
  };
}

function childMetadata(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    parentRunId: "run_root",
    parentExecutionId: "exec_root",
    parentNodeId: "n1",
    rootRunId: "run_root",
    rootExecutionId: "exec_root",
    depth: 1,
    orchestrateChildKey: orchestrateChildKey("exec_root", "n1", 0),
    attemptIndex: 0,
    ...overrides,
  };
}

function relationshipContext(
  overrides: Partial<RecursiveRelationshipContext> = {}
): RecursiveRelationshipContext {
  return {
    parentRunId: "run_root",
    parentExecutionId: "exec_root",
    parentNodeId: "n1",
    childRunId: "run_child",
    ...overrides,
  };
}

describe("S2-R2-P2 — U051 pure recursive contracts", () => {
  it("exports the exact orchestrate marker and schema constants", () => {
    expect(ORCHESTRATE_NODE_TYPE).toBe("orchestrate");
    expect(DEFAULT_MAX_DEPTH).toBe(2);
    expect(ABSOLUTE_MAX_DEPTH).toBe(4);
    expect(MAX_CHILDREN_PER_ORCHESTRATE_NODE).toBe(1);
    expect(MAX_DIRECT_CHILDREN_PER_RUN).toBe(4);
    expect(MAX_DESCENDANTS_PER_ROOT_RUN).toBe(16);
    expect(DEFAULT_CHILD_COUNT_LIMIT).toBe(1);
    expect(INITIAL_ATTEMPT_INDEX).toBe(0);
  });

  it("accepts fully spelled snake_case metadata and preserves child_goal exactly", () => {
    const value = expectValid(normalizeOrchestrateNodeMetadata(metadata({
      child_goal: "  preserve this whitespace  ",
      budget_cap: 12.5,
      child_count_limit: 1,
    })));
    expect(value).toEqual({
      child_goal: "  preserve this whitespace  ",
      max_depth: 2,
      timeout_ms: 10_000,
      budget_cap: 12.5,
      child_count_limit: 1,
      attempt_index: 0,
    });
  });

  it("defaults only child_count_limit and exposes attempt_index zero", () => {
    const value = expectValid(normalizeOrchestrateNodeMetadata(metadata()));
    expect(value.child_count_limit).toBe(DEFAULT_CHILD_COUNT_LIMIT);
    expect(value.attempt_index).toBe(INITIAL_ATTEMPT_INDEX);
    expect(Object.hasOwn(value, "timeout_ms")).toBe(true);
  });

  it("requires child_goal, max_depth, and timeout_ms", () => {
    expectInvalid(normalizeOrchestrateNodeMetadata({}));
    const missingTimeout = metadata();
    delete missingTimeout.timeout_ms;
    expectInvalid(normalizeOrchestrateNodeMetadata(missingTimeout));
  });

  it("rejects blank or non-string child goals without trimming accepted values", () => {
    expectInvalid(normalizeOrchestrateNodeMetadata(metadata({ child_goal: "   \t" })));
    expectInvalid(normalizeOrchestrateNodeMetadata(metadata({ child_goal: 42 })));
  });

  it("enforces requested, configured, and absolute depth limits", () => {
    expectValid(normalizeOrchestrateNodeMetadata(
      metadata({ max_depth: 2 }),
      { requestedChildDepth: 2, configuredMaxDepth: 2 }
    ));
    expectInvalid(normalizeOrchestrateNodeMetadata(
      metadata({ max_depth: 1 }),
      { requestedChildDepth: 2, configuredMaxDepth: 2 }
    ));
    expectInvalid(normalizeOrchestrateNodeMetadata(
      metadata({ max_depth: 3 }),
      { requestedChildDepth: 1, configuredMaxDepth: 2 }
    ));
    expectValid(normalizeOrchestrateNodeMetadata(
      metadata({ max_depth: ABSOLUTE_MAX_DEPTH }),
      { configuredMaxDepth: ABSOLUTE_MAX_DEPTH }
    ));
    expectInvalid(normalizeOrchestrateNodeMetadata(
      metadata({ max_depth: ABSOLUTE_MAX_DEPTH + 1 }),
      { configuredMaxDepth: ABSOLUTE_MAX_DEPTH + 1 }
    ));
  });

  it("rejects invalid depth options rather than coercing them", () => {
    expectInvalid(normalizeOrchestrateNodeMetadata(metadata(), { requestedChildDepth: 0 }));
    expectInvalid(normalizeOrchestrateNodeMetadata(metadata(), { configuredMaxDepth: 0 }));
    expectInvalid(normalizeOrchestrateNodeMetadata(metadata(), { requestedChildDepth: 1.5 }));
  });

  it("requires positive finite integer timeout_ms", () => {
    for (const timeout_ms of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "1000"]) {
      expectInvalid(normalizeOrchestrateNodeMetadata(metadata({ timeout_ms })));
    }
    expectValid(normalizeOrchestrateNodeMetadata(metadata({ timeout_ms: 1 })));
  });

  it("accepts only finite strictly positive budget_cap", () => {
    expectValid(normalizeOrchestrateNodeMetadata(metadata({ budget_cap: 0.01 })));
    for (const budget_cap of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "10"]) {
      expectInvalid(normalizeOrchestrateNodeMetadata(metadata({ budget_cap })));
    }
  });

  it("accepts omitted or exactly-one child_count_limit and rejects all other values", () => {
    expectValid(normalizeOrchestrateNodeMetadata(metadata()));
    expectValid(normalizeOrchestrateNodeMetadata(metadata({ child_count_limit: 1 })));
    for (const child_count_limit of [0, 2, -1, 1.5, "1", null]) {
      expectInvalid(normalizeOrchestrateNodeMetadata(metadata({ child_count_limit })));
    }
  });

  it("rejects plan-authored attempt_index, aliases, and unknown fields", () => {
    for (const unknown of [
      "attempt_index",
      "attemptIndex",
      "childGoal",
      "maxDepth",
      "timeoutMs",
      "budgetCap",
      "childCountLimit",
      "unsupported",
    ]) {
      expectInvalid(normalizeOrchestrateNodeMetadata(metadata({ [unknown]: 1 })));
    }
  });

  it("rejects child_policy_overrides at the P2 boundary", () => {
    expectInvalid(normalizeOrchestrateNodeMetadata(metadata({ child_policy_overrides: {} })));
    expectInvalid(normalizeOrchestrateNodeMetadata(metadata({ child_policy_overrides: undefined })));
  });

  it("accepts the exact standalone contract shape", () => {
    const value = expectValid(normalizeOrchestrateNodeContract({
      id: "n1",
      type: "orchestrate",
      orchestrate: metadata({ budget_cap: 25 }),
    }));
    expect(value).toEqual({
      id: "n1",
      type: "orchestrate",
      orchestrate: {
        child_goal: "child work",
        max_depth: 2,
        timeout_ms: 10_000,
        budget_cap: 25,
        child_count_limit: 1,
        attempt_index: 0,
      },
    });
  });

  it("rejects non-orchestrate types, missing metadata, recursive aliases, and unknown contract fields", () => {
    expectInvalid(normalizeOrchestrateNodeContract({ id: "n1", type: "research", orchestrate: metadata() }));
    expectInvalid(normalizeOrchestrateNodeContract({ id: "n1", type: "orchestrate" }));
    expectInvalid(normalizeOrchestrateNodeContract({ id: "n1", type: "orchestrate", recursive: metadata() }));
    expectInvalid(normalizeOrchestrateNodeContract({ id: "n1", type: "orchestrate", orchestrate: metadata(), extra: true }));
  });

  it("does not activate the live decomposer NodeType", () => {
    const livePlan = {
      goal: "test",
      risk_level: "L1",
      nodes: [
        { id: "n1", name: "A", description: "A", type: "orchestrate", depends_on: [], risk_level: "L1", estimated_tokens: 1 },
        { id: "n2", name: "B", description: "B", type: "deliver", depends_on: ["n1"], risk_level: "L1", estimated_tokens: 1 },
      ],
    } as unknown as DAGPlan;
    const result = validateDAG(livePlan);
    expect(result.valid).toBe(false);
    expect(result.errors.join(" ")).toMatch(/unknown type|type/);
  });
});

describe("S2-R2-P2 — U051 canonical child key", () => {
  it("is deterministic and uses the exact execution:node:attempt formula", () => {
    expect(orchestrateChildKey("exec_root", "n1", 0)).toBe("exec_root:n1:0");
    expect(orchestrateChildKey("exec_root", "n1", 0)).toBe(orchestrateChildKey("exec_root", "n1", 0));
    expect(orchestrateChildKey("exec_root", "node_2", 12)).toBe("exec_root:node_2:12");
  });

  it("rejects invalid identifiers and negative/non-integer attempts", () => {
    expect(() => orchestrateChildKey("", "n1", 0)).toThrow(TypeError);
    expect(() => orchestrateChildKey("exec/root", "n1", 0)).toThrow(TypeError);
    expect(() => orchestrateChildKey("exec_root", "", 0)).toThrow(TypeError);
    expect(() => orchestrateChildKey("exec_root", "n1", -1)).toThrow(RangeError);
    expect(() => orchestrateChildKey("exec_root", "n1", 1.5)).toThrow(RangeError);
  });
});

describe("S2-R2-P2 — U051/U057 recursive run metadata", () => {
  it("accepts a root with only root identity and depth zero", () => {
    expectValid(validateRecursiveRunMetadata(rootMetadata(), {
      runId: "run_root",
      executionId: "exec_root",
    }));
  });

  it("rejects root parent fields and nonzero root depth", () => {
    expectInvalid(validateRecursiveRunMetadata(rootMetadata({ parentRunId: "run_parent" })));
    expectInvalid(validateRecursiveRunMetadata(rootMetadata({ depth: 1 })));
  });

  it("accepts a child with complete ancestry and a canonical key", () => {
    const value = expectValid(validateRecursiveRunMetadata(childMetadata(), { runId: "run_child" }));
    expect(value).toEqual(childMetadata());
  });

  it("requires every child relationship field and rejects malformed keys", () => {
    for (const field of ["parentRunId", "parentExecutionId", "parentNodeId", "orchestrateChildKey", "attemptIndex"]) {
      const candidate = childMetadata();
      delete candidate[field];
      expectInvalid(validateRecursiveRunMetadata(candidate));
    }
    expectInvalid(validateRecursiveRunMetadata(childMetadata({ orchestrateChildKey: "wrong" })));
    expectInvalid(validateRecursiveRunMetadata(childMetadata({ attemptIndex: -1 })));
  });

  it("rejects run metadata casing aliases, unknown fields, bad ids, and invalid depths", () => {
    expectInvalid(validateRecursiveRunMetadata(rootMetadata({ root_run_id: "run_root" })));
    expectInvalid(validateRecursiveRunMetadata(rootMetadata({ rootRunId: "../escape" })));
    expectInvalid(validateRecursiveRunMetadata(rootMetadata({ rootExecutionId: "exec/root" })));
    expectInvalid(validateRecursiveRunMetadata(rootMetadata({ depth: 1.5 })));
    expectInvalid(validateRecursiveRunMetadata(rootMetadata({ selectedAttempt: 0 })));
  });

  it("requires childRunIds, when present, to be valid, sorted, unique, and non-self", () => {
    expectValid(validateRecursiveRunMetadata(rootMetadata({ childRunIds: ["run_a", "run_b"] })));
    expectInvalid(validateRecursiveRunMetadata(rootMetadata({ childRunIds: ["run_b", "run_a"] })));
    expectInvalid(validateRecursiveRunMetadata(rootMetadata({ childRunIds: ["run_a", "run_a"] })));
    expectInvalid(validateRecursiveRunMetadata(rootMetadata({ childRunIds: ["run_root"] }), { runId: "run_root" }));
    expectInvalid(validateRecursiveRunMetadata(rootMetadata({ childRunIds: "run_a" })));
  });

  it("rejects current-run self references in child ancestry", () => {
    expectInvalid(validateRecursiveRunMetadata(childMetadata({ parentRunId: "run_child" }), { runId: "run_child" }));
    expectInvalid(validateRecursiveRunMetadata(childMetadata({ rootRunId: "run_child" }), { runId: "run_child" }));
  });

  it("rejects malformed optional identity context instead of silently ignoring it", () => {
    const malformed = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5, -1, 0, 7, ""];
    for (const runId of malformed) {
      expectInvalid(validateRecursiveRunMetadata(rootMetadata(), { runId } as never));
    }
    for (const executionId of malformed) {
      expectInvalid(validateRecursiveRunMetadata(rootMetadata(), { executionId } as never));
    }
    expectInvalid(validateRecursiveRunMetadata(rootMetadata(), { run_id: "run_root" } as never));
  });
});

describe("S2-R2-P2 — IP04/IP05/IP06 relationship validation", () => {
  it("accepts a direct root-to-child relationship", () => {
    const result = validateRecursiveRunRelationship(
      rootMetadata(),
      childMetadata(),
      {
        parentRunId: "run_root",
        parentExecutionId: "exec_root",
        parentNodeId: "n1",
        childRunId: "run_child",
      }
    );
    const value = expectValid(result);
    expect(value.parent.depth).toBe(0);
    expect(value.child.depth).toBe(1);
  });

  it("rejects depth gaps and mismatched root identity", () => {
    expectInvalid(validateRecursiveRunRelationship(
      rootMetadata(),
      childMetadata({ depth: 2 }),
      relationshipContext()
    ));
    expectInvalid(validateRecursiveRunRelationship(
      rootMetadata(),
      childMetadata({ rootRunId: "run_other" }),
      relationshipContext()
    ));
    expectInvalid(validateRecursiveRunRelationship(
      rootMetadata(),
      childMetadata({ rootExecutionId: "exec_other" }),
      relationshipContext()
    ));
  });

  it("rejects parent identity mismatches and child self-reference", () => {
    expectInvalid(validateRecursiveRunRelationship(
      rootMetadata(),
      childMetadata({ parentRunId: "run_other" }),
      relationshipContext()
    ));
    expectInvalid(validateRecursiveRunRelationship(
      rootMetadata(),
      childMetadata({ parentExecutionId: "exec_other" }),
      relationshipContext()
    ));
    expectInvalid(validateRecursiveRunRelationship(
      rootMetadata(),
      childMetadata({ parentNodeId: "n2" }),
      relationshipContext()
    ));
    expectInvalid(validateRecursiveRunRelationship(
      rootMetadata(),
      childMetadata({ parentRunId: "run_child" }),
      relationshipContext()
    ));
  });

  it("rejects an unrelated parent claim against complete authoritative context", () => {
    expectInvalid(validateRecursiveRunRelationship(
      rootMetadata(),
      childMetadata({
        parentRunId: "run_unbound",
        parentExecutionId: "exec_unbound",
        parentNodeId: "n999",
        orchestrateChildKey: orchestrateChildKey("exec_unbound", "n999", 0),
      }),
      relationshipContext()
    ));
  });

  it("rejects omitted relationship context and every missing authoritative field", () => {
    expectInvalid(validateRecursiveRunRelationship(rootMetadata(), childMetadata(), undefined as never));
    expectInvalid(validateRecursiveRunRelationship(rootMetadata(), childMetadata(), {} as never));
    for (const field of ["parentRunId", "parentExecutionId", "parentNodeId", "childRunId"] as const) {
      const context = relationshipContext();
      delete context[field];
      expectInvalid(validateRecursiveRunRelationship(rootMetadata(), childMetadata(), context as never));
    }
  });

  it("rejects malformed authoritative run, execution, node, and child identity", () => {
    const malformed = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5, -1, 0, 7, ""];
    for (const field of ["parentRunId", "parentExecutionId", "childRunId"] as const) {
      for (const value of malformed) {
        expectInvalid(validateRecursiveRunRelationship(
          rootMetadata(),
          childMetadata(),
          { ...relationshipContext(), [field]: value } as never
        ));
      }
    }
    for (const value of [...malformed, "node/invalid"]) {
      expectInvalid(validateRecursiveRunRelationship(
        rootMetadata(),
        childMetadata(),
        { ...relationshipContext(), parentNodeId: value } as never
      ));
    }
  });

  it("rejects unknown or aliased relationship context fields", () => {
    expectInvalid(validateRecursiveRunRelationship(
      rootMetadata(),
      childMetadata(),
      { ...relationshipContext(), parent_run_id: "run_root" } as never
    ));
  });

  it("keeps optional childRunIds derived rather than authoritative", () => {
    expectValid(validateRecursiveRunRelationship(
      rootMetadata({ childRunIds: ["run_unrelated"] }),
      childMetadata(),
      relationshipContext()
    ));
  });
});
