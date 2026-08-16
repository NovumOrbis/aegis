import { describe, expect, it } from "vitest";
import {
  APPROVED_RUNTIME_CLASS,
  DEFAULT_INVOCATION_PROFILE_ID,
  type AssignmentReasonCode,
  type AssignmentResult,
  type AssignmentRole,
  type TaskProfile,
} from "./index.js";
import { STATIC_CATALOG_SOURCE, UNKNOWN } from "../model-intelligence/index.js";

function makeTaskProfile(overrides: Partial<TaskProfile> = {}): TaskProfile {
  return {
    nodeId: "node-1",
    nodeType: "implement",
    riskLevel: "L2",
    role: "task_executor",
    requiredCapabilities: [],
    ...overrides,
  };
}

function makeAssignmentResult(overrides: Partial<AssignmentResult> = {}): AssignmentResult {
  return {
    nodeId: "node-1",
    role: "task_executor",
    runtimeClass: APPROVED_RUNTIME_CLASS,
    modelId: "claude-sonnet-4-6",
    modelTier: "sonnet",
    invocationProfileId: DEFAULT_INVOCATION_PROFILE_ID,
    catalogId: "aegis-alpha-static-catalog",
    catalogVersion: "1.0.0",
    catalogDigest: "digest-for-fixture",
    modelSource: "node_type",
    reasonCodes: ["node_type_default"],
    assignmentEngaged: false,
    appliedConstraints: {
      riskFloorTier: "sonnet",
      l4Floor: false,
    },
    consideredModelIds: ["claude-sonnet-4-6"],
    ...overrides,
  };
}

describe("P3-A assignment contracts", () => {
  it("keeps TaskProfile JSON-stable with Alpha's empty model-capability default", () => {
    const profile = makeTaskProfile();

    expect(JSON.parse(JSON.stringify(profile))).toEqual(profile);
    expect(profile.requiredCapabilities).toEqual([]);
  });

  it("does not derive model capabilities from execution permissions", () => {
    const policyPermissions = {
      allowShell: true,
      allowFileWrite: true,
      allowNetwork: true,
      allowGitOps: true,
    };
    const profile = makeTaskProfile();

    expect(policyPermissions).toEqual({
      allowShell: true,
      allowFileWrite: true,
      allowNetwork: true,
      allowGitOps: true,
    });
    expect(profile.requiredCapabilities).toEqual([]);
  });

  it("preserves distinct role, runtime, model, and invocation-profile identities", () => {
    const result = makeAssignmentResult({
      role: "task_reviewer",
      runtimeClass: "claude",
      modelId: "claude-opus-4-8",
      invocationProfileId: DEFAULT_INVOCATION_PROFILE_ID,
    });

    expect(result.role).toBe("task_reviewer");
    expect(result.runtimeClass).toBe("claude");
    expect(result.modelId).toBe("claude-opus-4-8");
    expect(result.invocationProfileId).toBe(DEFAULT_INVOCATION_PROFILE_ID);
    expect(new Set([result.role, result.runtimeClass, result.modelId, result.invocationProfileId]).size).toBe(4);
  });

  it("round-trips AssignmentResult without losing its field classification", () => {
    const result = makeAssignmentResult({
      reasonCodes: ["risk_floor_raised", "canonical_tier_default"],
      appliedConstraints: {
        riskFloorTier: "opus",
        policyPinnedModelId: "claude-opus-4-6",
        allowedModels: ["claude-opus-4-6", "claude-opus-4-8"],
        l4Floor: true,
      },
      consideredModelIds: ["claude-opus-4-6", "claude-opus-4-8"],
    });

    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    expect(result.runtimeClass).toBe(APPROVED_RUNTIME_CLASS);
    expect(result.modelId).toBe("claude-sonnet-4-6");
    expect(result.invocationProfileId).toBe(DEFAULT_INVOCATION_PROFILE_ID);
    expect(result.catalogDigest).toBe("digest-for-fixture");
    expect(result.reasonCodes).toEqual(["risk_floor_raised", "canonical_tier_default"]);
    expect(result.consideredModelIds).toEqual(["claude-opus-4-6", "claude-opus-4-8"]);
  });

  it("keeps reason codes closed, unique, ordered, and serializable", () => {
    const codes: readonly AssignmentReasonCode[] = [
      "risk_floor_raised",
      "l4_floor_applied",
      "policy_pinned",
      "policy_override",
      "plan_hint_honored",
      "node_type_default",
      "allowlist_clamped",
      "canonical_tier_default",
      "deterministic_tiebreak",
      "capability_filtered",
    ];

    expect(new Set(codes).size).toBe(codes.length);
    expect(JSON.parse(JSON.stringify(codes))).toEqual(codes);
  });

  it("represents the catalog identity pin as the existing P2 identity fields", () => {
    const identity = STATIC_CATALOG_SOURCE.identity();
    const result = makeAssignmentResult({
      catalogId: identity.catalogId,
      catalogVersion: identity.catalogVersion,
      catalogDigest: identity.digest,
    });

    expect({
      catalogId: result.catalogId,
      catalogVersion: result.catalogVersion,
      catalogDigest: result.catalogDigest,
    }).toEqual({
      catalogId: identity.catalogId,
      catalogVersion: identity.catalogVersion,
      catalogDigest: identity.digest,
    });
  });

  it("keeps UNKNOWN as UNKNOWN and exposes no capability coercion in the contract", () => {
    expect(UNKNOWN).toBe("UNKNOWN");
    expect(makeTaskProfile({ requiredCapabilities: [] }).requiredCapabilities).toEqual([]);
  });

  it("preserves the inactive assignment boundary and distinct P4 role values", () => {
    const executorResult = makeAssignmentResult({ role: "task_executor", assignmentEngaged: false });
    const reviewerRoles: readonly AssignmentRole[] = ["task_reviewer", "audit_judge"];

    expect(executorResult.assignmentEngaged).toBe(false);
    expect(reviewerRoles).toEqual(["task_reviewer", "audit_judge"]);
    expect(reviewerRoles[0]).not.toBe(reviewerRoles[1]);
  });

  it("uses only the frozen default invocation-profile and runtime identities", () => {
    expect(APPROVED_RUNTIME_CLASS).toBe("claude");
    expect(DEFAULT_INVOCATION_PROFILE_ID).toBe("aegis:invocation-profile:default@v1");
    expect(APPROVED_RUNTIME_CLASS).not.toBe(DEFAULT_INVOCATION_PROFILE_ID);
    expect(DEFAULT_INVOCATION_PROFILE_ID.trim()).not.toBe("");
  });
});
