/**
 * P3-F — provider/runtime route-boundary locking.
 *
 * These tests lock the existing Alpha seams. They must not add a provider
 * route, alias reconciliation, or a second model authority.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import * as providerRegistry from "../provider-registry.js";
import { attachApprovedExecutor } from "../decision-store.js";
import {
  evaluatePolicyWithConfig,
  type NodePolicy,
  type PolicyDecision,
} from "../policy-gate.js";
import type { DAGNode, DAGPlan } from "../decomposer.js";
import {
  APPROVED_RUNTIME_CLASS,
  assign,
  isApprovedCatalogModelId,
  isAssignmentFailure,
  type TaskProfile,
} from "./index.js";
import {
  CANONICAL_MODEL_IDS,
  CANONICAL_MODEL_RANK,
  STATIC_CATALOG_SOURCE,
  STATIC_MODEL_CATALOG,
  type ModelRecord,
} from "../model-intelligence/index.js";
import { MODEL_RANK } from "../model-tiering.js";

function profile(overrides: Partial<TaskProfile> = {}): TaskProfile {
  return {
    nodeId: "boundary-node",
    nodeType: "implement",
    riskLevel: "L2",
    role: "task_executor",
    requiredCapabilities: [],
    ...overrides,
  };
}

function node(overrides: Partial<DAGNode> = {}): DAGNode {
  return {
    id: "boundary-node",
    name: "Boundary node",
    description: "Lock the P3-F route boundary",
    type: "implement",
    depends_on: [],
    risk_level: "L2",
    estimated_tokens: 100,
    ...overrides,
  };
}

function plan(nodes: DAGNode[]): DAGPlan {
  return { goal: "P3-F boundary", risk_level: "L2", nodes };
}

function nodePolicy(overrides: Partial<NodePolicy> = {}): NodePolicy {
  return {
    nodeId: "boundary-node",
    nodeType: "implement",
    effectiveRisk: "L2",
    allowFileWrite: false,
    allowShell: false,
    allowNetwork: false,
    allowGitOps: false,
    requireHumanApproval: false,
    modelTier: "sonnet",
    harness: "claude",
    provider: null,
    modelId: CANONICAL_MODEL_IDS.sonnet,
    provenance: {},
    ...overrides,
  };
}

function decisionForNode(overrides: Partial<NodePolicy>): PolicyDecision {
  // attachApprovedExecutor rejects on node identity before it reads any other
  // decision field; the remaining fields are intentionally irrelevant here.
  return {
    nodes: { "boundary-node": nodePolicy(overrides) },
  } as unknown as PolicyDecision;
}

function catalogWithRuntimeClasses(runtimeClasses: readonly string[]): {
  catalogId: string;
  catalogVersion: string;
  digest: string;
  verifiedOn: string;
  pricingExternalVerifiedOn: string;
  models: readonly ModelRecord[];
} {
  return {
    ...STATIC_CATALOG_SOURCE.identity(),
    models: STATIC_CATALOG_SOURCE.models().map((model) => ({
      ...model,
      runtimeClasses,
    })),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("P3-F — provider/runtime route boundary", () => {
  it("keeps the approved claude/null path out of provider model resolution", () => {
    const resolveSpy = vi
      .spyOn(providerRegistry, "resolveModelForProvider")
      .mockImplementation(() => {
        throw new Error("provider registry must not resolve approved claude model identity");
      });

    const decision = evaluatePolicyWithConfig(
      plan([node({ model_hint: "opus" })]),
      { modelStrategy: "intelligent" },
    );
    const policy = decision.nodes["boundary-node"]!;

    expect(policy.harness).toBe("claude");
    expect(policy.provider).toBeNull();
    expect(policy.modelId).toBe(CANONICAL_MODEL_IDS.opusPrimary);
    expect(resolveSpy).not.toHaveBeenCalled();
  });

  it("uses exact catalog identity and rejects provider aliases without fallback", () => {
    const providerSpelling = "claude-haiku-4-5";
    const catalogSpelling = CANONICAL_MODEL_IDS.haiku;

    expect(isApprovedCatalogModelId(catalogSpelling)).toBe(true);
    expect(isApprovedCatalogModelId(providerSpelling)).toBe(false);
    expect(isApprovedCatalogModelId("claude-haiku-4")).toBe(false);
    expect(isApprovedCatalogModelId("prefix-claude-haiku-4-5-20251001")).toBe(false);
    expect(isApprovedCatalogModelId("haiku")).toBe(false);

    const rejected = assign(
      profile({ nodeType: "implement", riskLevel: "L1" }),
      { modelTierMap: { sonnet: providerSpelling } },
    );
    expect(isAssignmentFailure(rejected)).toBe(true);
    if (!isAssignmentFailure(rejected)) return;
    expect(rejected.failureCode).toBe("UNKNOWN_POLICY_MODEL");
    expect(rejected).not.toHaveProperty("modelId");

    const exact = assign(
      profile({ nodeType: "implement", riskLevel: "L1" }),
      { modelTierMap: { sonnet: CANONICAL_MODEL_IDS.sonnet } },
    );
    expect(isAssignmentFailure(exact)).toBe(false);
    if (isAssignmentFailure(exact)) return;
    expect(exact.modelId).toBe(CANONICAL_MODEL_IDS.sonnet);
  });

  it("keeps the static catalog as the approved runtime boundary", () => {
    expect(STATIC_CATALOG_SOURCE.identity()).toEqual({
      catalogId: STATIC_MODEL_CATALOG.catalogId,
      catalogVersion: STATIC_MODEL_CATALOG.catalogVersion,
      digest: STATIC_MODEL_CATALOG.digest,
      verifiedOn: STATIC_MODEL_CATALOG.verifiedOn,
      pricingExternalVerifiedOn: STATIC_MODEL_CATALOG.pricingExternalVerifiedOn,
    });
    expect(STATIC_CATALOG_SOURCE.models()).toBe(STATIC_MODEL_CATALOG.models);
    expect(STATIC_MODEL_CATALOG.models.every((model) =>
      model.runtimeClasses.includes(APPROVED_RUNTIME_CLASS),
    )).toBe(true);

    const selected = assign(profile({ nodeType: "research", riskLevel: "L1" }));
    expect(isAssignmentFailure(selected)).toBe(false);
    if (isAssignmentFailure(selected)) return;
    const selectedRecord = STATIC_MODEL_CATALOG.models.find((model) =>
      model.modelId === selected.modelId,
    );
    expect(selected.runtimeClass).toBe(APPROVED_RUNTIME_CLASS);
    expect(selectedRecord?.runtimeClasses).toContain(APPROVED_RUNTIME_CLASS);

    const noApprovedRuntime = assign(
      profile(),
      {},
      catalogWithRuntimeClasses(["other-runtime"]),
    );
    expect(isAssignmentFailure(noApprovedRuntime)).toBe(true);
    if (!isAssignmentFailure(noApprovedRuntime)) return;
    expect(noApprovedRuntime.failureCode).toBe("NO_APPROVED_RUNTIME");
  });

  it("preserves the single canonical rank authority at the seam", () => {
    expect(CANONICAL_MODEL_RANK).toEqual({ haiku: 1, sonnet: 2, opus: 3 });
    expect(MODEL_RANK).toBe(CANONICAL_MODEL_RANK);

    const inverted = Object.fromEntries(
      Object.entries(CANONICAL_MODEL_RANK).map(([tier, rank]) => [rank, tier]),
    );
    for (const [tier, rank] of Object.entries(CANONICAL_MODEL_RANK)) {
      expect(inverted[rank]).toBe(tier);
    }
  });

  it("keeps attachApprovedExecutor fail-closed for non-local routes", () => {
    expect(() => attachApprovedExecutor(
      decisionForNode({ provider: "openai" }),
    )).toThrow(/remote executor identity is not representable/);

    // Codex Worker MVP: a local codex route needs its own captured Codex
    // identity; with no resolvable Codex executable approval still fails closed.
    const previous = process.env["AEGIS_CODEX_EXECUTOR"];
    process.env["AEGIS_CODEX_EXECUTOR"] = "/nonexistent/aegis-codex-executor";
    try {
      expect(() => attachApprovedExecutor(
        decisionForNode({ harness: "codex", provider: null }),
      )).toThrow(/COMMAND_UNRESOLVABLE|cannot be resolved|not found|ENOENT/i);
    } finally {
      if (previous === undefined) delete process.env["AEGIS_CODEX_EXECUTOR"];
      else process.env["AEGIS_CODEX_EXECUTOR"] = previous;
    }
    expect(() => attachApprovedExecutor(
      decisionForNode({ harness: "gemini", provider: null }),
    )).toThrow(/remote executor identity is not representable/);
  });
});
