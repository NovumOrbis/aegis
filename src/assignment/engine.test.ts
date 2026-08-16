import { describe, expect, it } from "vitest";
import {
  APPROVED_RUNTIME_CLASS,
  DEFAULT_INVOCATION_PROFILE_ID,
  assign,
  enumerateCandidates,
  isAssignmentFailure,
  type AssignmentCatalog,
  type AssignmentFailure,
  type AssignmentPolicyConfig,
  type TaskProfile,
} from "./index.js";
import {
  CANONICAL_DEFAULT_MODEL_IDS,
  STATIC_CATALOG_SOURCE,
  UNKNOWN,
  type ModelRecord,
} from "../model-intelligence/index.js";

function profile(overrides: Partial<TaskProfile> = {}): TaskProfile {
  return {
    nodeId: "node-1",
    nodeType: "implement",
    riskLevel: "L2",
    role: "task_executor",
    requiredCapabilities: [],
    ...overrides,
  };
}

function catalogWithModels(models: readonly ModelRecord[]): AssignmentCatalog {
  const identity = STATIC_CATALOG_SOURCE.identity();
  return {
    ...identity,
    models,
  };
}

function modelsWith(
  change: (model: ModelRecord) => ModelRecord,
): readonly ModelRecord[] {
  return STATIC_CATALOG_SOURCE.models().map(change);
}

function failureOf(outcome: ReturnType<typeof assign>): AssignmentFailure {
  expect(isAssignmentFailure(outcome)).toBe(true);
  if (!isAssignmentFailure(outcome)) throw new Error("expected assignment failure");
  return outcome;
}

describe("P3-B deterministic assignment engine", () => {
  it("enumerates the accepted static catalog in code-unit model-id order", () => {
    const candidates = enumerateCandidates();

    expect(candidates.map((candidate) => candidate.modelId)).toEqual([
      "claude-haiku-4-5-20251001",
      "claude-opus-4-6",
      "claude-opus-4-8",
      "claude-sonnet-4-6",
    ]);
    expect(candidates.every((candidate) => candidate.runtimeClasses.includes(APPROVED_RUNTIME_CLASS))).toBe(true);
  });

  it("selects the canonical tier default before a lexical tie-break", () => {
    const result = assign(profile({ nodeType: "research", riskLevel: "L1" }));

    expect(isAssignmentFailure(result)).toBe(false);
    if (isAssignmentFailure(result)) return;
    expect(result.modelTier).toBe("opus");
    expect(result.modelId).toBe(CANONICAL_DEFAULT_MODEL_IDS.opus);
    expect(result.modelId).not.toBe("claude-opus-4-6");
    expect(result.reasonCodes).toContain("canonical_tier_default");
    expect(result.consideredModelIds).toContain(result.modelId);
  });

  it("raises a risk floor and never lowers an explicit stronger choice", () => {
    const raised = assign(profile({ riskLevel: "L4", planHint: "haiku" }));
    const honored = assign(profile({ riskLevel: "L1", planHint: "opus" }));

    expect(isAssignmentFailure(raised)).toBe(false);
    expect(isAssignmentFailure(honored)).toBe(false);
    if (isAssignmentFailure(raised) || isAssignmentFailure(honored)) return;
    expect(raised.modelTier).toBe("opus");
    expect(raised.reasonCodes).toEqual(expect.arrayContaining(["risk_floor_raised", "l4_floor_applied"]));
    expect(honored.modelTier).toBe("opus");
  });

  it("fails closed for an uncatalogued policy pin with no default fallback", () => {
    const result = assign(
      profile({ nodeType: "research", riskLevel: "L1" }),
      { modelTierMap: { opus: "org-approved-opus-v9" } },
    );
    const failure = failureOf(result);

    expect(failure.failureCode).toBe("UNKNOWN_POLICY_MODEL");
    expect(failure.failureReason).toContain("org-approved-opus-v9");
    expect(failure).not.toHaveProperty("modelId");
  });

  it("keeps a known policy pin exact, including its catalog tier", () => {
    const result = assign(
      profile({ nodeType: "research", riskLevel: "L1" }),
      { modelTierMap: { opus: "claude-opus-4-6" } },
    );

    expect(isAssignmentFailure(result)).toBe(false);
    if (isAssignmentFailure(result)) return;
    expect(result.modelId).toBe("claude-opus-4-6");
    expect(result.modelTier).toBe("opus");
    expect(result.appliedConstraints.policyPinnedModelId).toBe(result.modelId);
    expect(result.consideredModelIds).toEqual([result.modelId]);
    expect(result.reasonCodes).toContain("policy_pinned");
  });

  it("distinguishes a policy allow-list rejection from a missing catalog tier", () => {
    const rejected = assign(
      profile({ nodeType: "implement", riskLevel: "L2" }),
      { allowedModels: ["haiku"] },
    );
    const missingTier = assign(
      profile({ nodeType: "research", riskLevel: "L1" }),
      {},
      catalogWithModels(STATIC_CATALOG_SOURCE.models().filter((model) => model.tier !== "opus")),
    );

    expect(failureOf(rejected).failureCode).toBe("POLICY_REJECTED");
    expect(failureOf(missingTier).failureCode).toBe("NO_ELIGIBLE_MODEL");
  });

  it("returns NO_APPROVED_RUNTIME when catalog models have no approved runtime", () => {
    const result = assign(
      profile(),
      {},
      catalogWithModels(modelsWith((model) => ({ ...model, runtimeClasses: ["other-runtime"] }))),
    );

    expect(failureOf(result).failureCode).toBe("NO_APPROVED_RUNTIME");
  });

  it("supports a known model capability with strict true semantics", () => {
    const result = assign(
      profile({ requiredCapabilities: ["fileWrite"] }),
      {},
      catalogWithModels(modelsWith((model) =>
        model.tier === "sonnet"
          ? { ...model, capabilities: { fileWrite: true } }
          : model,
      )),
    );

    expect(isAssignmentFailure(result)).toBe(false);
    if (isAssignmentFailure(result)) return;
    expect(result.modelId).toBe("claude-sonnet-4-6");
    expect(result.reasonCodes).toContain("capability_filtered");
  });

  it("does not let UNKNOWN satisfy a hard capability requirement", () => {
    const result = assign(profile({ requiredCapabilities: ["fileWrite"] }));
    const failure = failureOf(result);

    expect(failure.failureCode).toBe("UNKNOWN_REQUIRED_CAPABILITY");
    expect(failure.failureCode).not.toBe("NO_ELIGIBLE_MODEL");
  });

  it("does not derive model capabilities from policy execution permissions", () => {
    const baseline = assign(profile());
    const withPermissions = assign(profile(), {
      capabilities: {
        shell: true,
        fileWrite: true,
        network: true,
        gitOps: true,
      },
    });

    expect(isAssignmentFailure(baseline)).toBe(false);
    expect(isAssignmentFailure(withPermissions)).toBe(false);
    expect(withPermissions).toEqual(baseline);
  });

  it("keeps empty model capability requirements as a no-op", () => {
    const result = assign(profile({ requiredCapabilities: [] }));

    expect(isAssignmentFailure(result)).toBe(false);
    if (isAssignmentFailure(result)) return;
    expect(result.modelId).toBe("claude-sonnet-4-6");
  });

  it("preserves distinct role inputs without implementing reviewer selection", () => {
    const reviewer = assign(profile({ role: "task_reviewer" }));
    const judge = assign(profile({ role: "audit_judge" }));

    expect(isAssignmentFailure(reviewer)).toBe(false);
    expect(isAssignmentFailure(judge)).toBe(false);
    if (isAssignmentFailure(reviewer) || isAssignmentFailure(judge)) return;
    expect(reviewer.role).toBe("task_reviewer");
    expect(judge.role).toBe("audit_judge");
    expect(reviewer.modelId).toBe(judge.modelId);
  });

  it("emits coherent, serializable results with the frozen invocation profile", () => {
    const result = assign(profile({ nodeType: "research", riskLevel: "L1" }));

    expect(isAssignmentFailure(result)).toBe(false);
    if (isAssignmentFailure(result)) return;
    const selected = STATIC_CATALOG_SOURCE.models().find((model) => model.modelId === result.modelId);
    expect(selected?.tier).toBe(result.modelTier);
    expect(result.invocationProfileId).toBe(DEFAULT_INVOCATION_PROFILE_ID);
    expect(result.assignmentEngaged).toBe(true);
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    expect(result).not.toHaveProperty("score");
    expect(result).not.toHaveProperty("confidence");
    expect(result).not.toHaveProperty("weight");
  });

  it("is field-for-field deterministic across repeated calls", () => {
    const task = profile({ nodeId: "stable", nodeType: "research", riskLevel: "L1" });
    const config: AssignmentPolicyConfig = { modelStrategy: "intelligent" };
    const first = assign(task, config);

    expect(assign(task, config)).toEqual(first);
    expect(assign(task, config)).toEqual(first);
  });

  it("keeps UNKNOWN as a first-class catalog value", () => {
    const model = STATIC_CATALOG_SOURCE.models()[0]!;
    expect(model.longContext).toBe(UNKNOWN);
    expect(model.capabilities.fileWrite).toBeUndefined();
  });
});

describe("R1-1 — capability failure taxonomy (R1 corrective)", () => {
  // CASE A: single required capability, all candidates UNKNOWN
  it("CASE A — single cap, all UNKNOWN → UNKNOWN_REQUIRED_CAPABILITY", () => {
    // Default catalog has no capability evidence; fileWrite is undefined everywhere.
    const result = assign(profile({ requiredCapabilities: ["fileWrite"] }));
    expect(failureOf(result).failureCode).toBe("UNKNOWN_REQUIRED_CAPABILITY");
  });

  // CASE B: single required capability, all candidates known false
  it("CASE B — single cap, all known false → NO_ELIGIBLE_MODEL", () => {
    const catalog = catalogWithModels(
      modelsWith((m) => ({ ...m, capabilities: { fileWrite: false } })),
    );
    const result = assign(profile({ requiredCapabilities: ["fileWrite"] }), {}, catalog);
    expect(failureOf(result).failureCode).toBe("NO_ELIGIBLE_MODEL");
  });

  // CASE C: single required capability, mixed false + UNKNOWN
  it("CASE C — single cap, mixed false + UNKNOWN → NO_ELIGIBLE_MODEL", () => {
    // haiku has fileWrite: false; all other models leave it undefined (UNKNOWN)
    const catalog = catalogWithModels(
      modelsWith((m) =>
        m.tier === "haiku" ? { ...m, capabilities: { fileWrite: false } } : m,
      ),
    );
    const result = assign(profile({ requiredCapabilities: ["fileWrite"] }), {}, catalog);
    expect(failureOf(result).failureCode).toBe("NO_ELIGIBLE_MODEL");
  });

  // CASE D: multiple required capabilities, all blockers exclusively UNKNOWN
  it("CASE D — multi-cap, all blockers UNKNOWN-only → UNKNOWN_REQUIRED_CAPABILITY", () => {
    // Default catalog has no capability evidence for fileWrite or shell.
    const result = assign(profile({ requiredCapabilities: ["fileWrite", "shell"] }));
    expect(failureOf(result).failureCode).toBe("UNKNOWN_REQUIRED_CAPABILITY");
  });

  // CASE E: multiple required capabilities, at least one known-false cause
  it("CASE E — multi-cap, at least one known-false cause → NO_ELIGIBLE_MODEL", () => {
    // haiku has fileWrite: false; all models have shell undefined (UNKNOWN)
    const catalog = catalogWithModels(
      modelsWith((m) =>
        m.tier === "haiku" ? { ...m, capabilities: { fileWrite: false } } : m,
      ),
    );
    const result = assign(profile({ requiredCapabilities: ["fileWrite", "shell"] }), {}, catalog);
    expect(failureOf(result).failureCode).toBe("NO_ELIGIBLE_MODEL");
  });

  // CASE F: candidate A false on cap1, candidate B UNKNOWN on cap2 — aggregate is NO_ELIGIBLE_MODEL
  it("CASE F — candidate A false on cap1, candidate B UNKNOWN on cap2 → NO_ELIGIBLE_MODEL", () => {
    // haiku: fileWrite=false (hard elimination), shell=undefined (UNKNOWN)
    // sonnet/opus models: fileWrite=undefined (UNKNOWN), shell=undefined (UNKNOWN)
    // The known-false fileWrite on haiku means UNKNOWN is not the sole blocker.
    const catalog = catalogWithModels(
      modelsWith((m) =>
        m.tier === "haiku" ? { ...m, capabilities: { fileWrite: false } } : m,
      ),
    );
    const result = assign(profile({ requiredCapabilities: ["fileWrite", "shell"] }), {}, catalog);
    const f = failureOf(result);
    expect(f.failureCode).toBe("NO_ELIGIBLE_MODEL");
    expect(f.failureCode).not.toBe("UNKNOWN_REQUIRED_CAPABILITY");
  });

  // Repeated failure calls must return identical outcomes
  it("repeated capability failure calls return identical outcomes", () => {
    const p = profile({ requiredCapabilities: ["fileWrite", "shell"] });
    const first = failureOf(assign(p));
    expect(failureOf(assign(p))).toEqual(first);
    expect(failureOf(assign(p))).toEqual(first);
  });
});

describe("R1-2 — reason code truthfulness (R1 corrective)", () => {
  // Test 7: genuine risk-floor raise emits risk_floor_raised
  it("true risk-floor raise emits risk_floor_raised", () => {
    // L4 with a haiku hint: floor is opus, hint is haiku → floor raises tier
    const result = assign(profile({ riskLevel: "L4", planHint: "haiku" }));
    expect(isAssignmentFailure(result)).toBe(false);
    if (isAssignmentFailure(result)) return;
    expect(result.reasonCodes).toContain("risk_floor_raised");
    expect(result.modelTier).toBe("opus");
  });

  // Test 8: allow-list-only raise does NOT emit risk_floor_raised
  it("allow-list-only tier raise does NOT emit risk_floor_raised", () => {
    // L1 "implement" → unconstrained tier is sonnet; floor is haiku (no raise)
    // allow-list ["opus"] clamps sonnet up to opus — but the RISK FLOOR did not raise.
    const result = assign(
      profile({ nodeType: "implement", riskLevel: "L1" }),
      { allowedModels: ["opus"] },
    );
    expect(isAssignmentFailure(result)).toBe(false);
    if (isAssignmentFailure(result)) return;
    expect(result.modelTier).toBe("opus");
    expect(result.reasonCodes).not.toContain("risk_floor_raised");
    expect(result.reasonCodes).toContain("allowlist_clamped");
  });

  // Test 9: bridge/default resolver fallback does NOT emit node_type_default
  it("bridge/unknown-node fallback does NOT emit node_type_default", () => {
    // Unknown node type uses the bridge default (source="default"), not a canonical mapping.
    const result = assign(profile({ nodeType: "unknown-future-type", riskLevel: "L2" }));
    expect(isAssignmentFailure(result)).toBe(false);
    if (isAssignmentFailure(result)) return;
    expect(result.reasonCodes).not.toContain("node_type_default");
  });

  // Test 10: canonical node-type-default path DOES emit node_type_default
  it("canonical node-type-default path emits node_type_default", () => {
    // "implement" is a known node type — resolveNodeModel source is "node_type"
    const result = assign(profile({ nodeType: "implement", riskLevel: "L2" }));
    expect(isAssignmentFailure(result)).toBe(false);
    if (isAssignmentFailure(result)) return;
    expect(result.reasonCodes).toContain("node_type_default");
  });

  // Test 11: exact stable reason ordering for representative paths
  describe("exact reason ordering", () => {
    it("plain node-type default selection: [node_type_default]", () => {
      // L2 "implement" → sonnet, single candidate, no extras
      const result = assign(profile({ nodeType: "implement", riskLevel: "L2" }));
      expect(isAssignmentFailure(result)).toBe(false);
      if (isAssignmentFailure(result)) return;
      expect(result.reasonCodes).toEqual(["node_type_default"]);
    });

    it("genuine risk-floor raise: [risk_floor_raised, l4_floor_applied, canonical_tier_default]", () => {
      // L4 with haiku hint: floor raises to opus; 2 opus candidates → canonical_tier_default
      const result = assign(profile({ nodeType: "implement", riskLevel: "L4", planHint: "haiku" }));
      expect(isAssignmentFailure(result)).toBe(false);
      if (isAssignmentFailure(result)) return;
      expect(result.reasonCodes).toEqual(["risk_floor_raised", "l4_floor_applied", "canonical_tier_default"]);
    });

    it("allow-list-driven raise: [node_type_default, allowlist_clamped, canonical_tier_default]", () => {
      // L1 "implement" → sonnet; allow-list ["opus"] clamps up; 2 opus candidates
      const result = assign(
        profile({ nodeType: "implement", riskLevel: "L1" }),
        { allowedModels: ["opus"] },
      );
      expect(isAssignmentFailure(result)).toBe(false);
      if (isAssignmentFailure(result)) return;
      expect(result.reasonCodes).toEqual(["node_type_default", "allowlist_clamped", "canonical_tier_default"]);
    });

    it("valid explicit policy pin: [node_type_default, policy_pinned]", () => {
      // L1 "research" → opus by node type; pin selects a specific opus model
      const result = assign(
        profile({ nodeType: "research", riskLevel: "L1" }),
        { modelTierMap: { opus: "claude-opus-4-6" } },
      );
      expect(isAssignmentFailure(result)).toBe(false);
      if (isAssignmentFailure(result)) return;
      expect(result.reasonCodes).toEqual(["node_type_default", "policy_pinned"]);
    });

    it("canonical tier-default selection: [node_type_default, canonical_tier_default]", () => {
      // L1 "research" → opus; 2 opus candidates, canonical default chosen
      const result = assign(profile({ nodeType: "research", riskLevel: "L1" }));
      expect(isAssignmentFailure(result)).toBe(false);
      if (isAssignmentFailure(result)) return;
      expect(result.reasonCodes).toEqual(["node_type_default", "canonical_tier_default"]);
    });

    it("unknown/bridge fallback path: []", () => {
      // Unknown node type → bridge default; no canonical mapping, no raise
      const result = assign(profile({ nodeType: "unknown-future-type", riskLevel: "L2" }));
      expect(isAssignmentFailure(result)).toBe(false);
      if (isAssignmentFailure(result)) return;
      expect(result.reasonCodes).toEqual([]);
    });
  });

  // Test 12: repeated calls preserve exact failure/reason outcome
  it("repeated identical calls preserve exact reason arrays", () => {
    const p = profile({ nodeType: "research", riskLevel: "L1" });
    const first = assign(p);
    expect(assign(p)).toEqual(first);
    expect(assign(p)).toEqual(first);
    expect(isAssignmentFailure(first)).toBe(false);
  });
});
