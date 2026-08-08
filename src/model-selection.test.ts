import { describe, it, expect } from "vitest";
import { resolveModel, DEFAULT_MODEL_IDS } from "./model-selection.js";
import type { NodePolicy } from "./policy-gate.js";

function nodePolicy(overrides: Partial<NodePolicy> = {}): NodePolicy {
  return {
    nodeId: "n1",
    nodeType: "implement",
    effectiveRisk: "L2",
    allowFileWrite: true,
    allowShell: true,
    allowNetwork: false,
    allowGitOps: false,
    requireHumanApproval: false,
    modelTier: "sonnet",
    provenance: {},
    harness: "claude",
    provider: null,
    modelId: "claude-sonnet-4-6",
    ...overrides,
  };
}

describe("resolveModel — precedence", () => {
  it("a hard policy override wins over a hint and the bridge default", () => {
    const node = { preferredModel: "claude-haiku-4-5-20251001" };
    const policy = nodePolicy({ model: "opus" });
    const result = resolveModel(node, policy, "claude-sonnet-4-6");
    expect(result.model).toBe(DEFAULT_MODEL_IDS.opus);
    expect(result.source).toBe("policy");
  });

  it("uses the plan hint when no policy override is present", () => {
    const node = { preferredModel: "claude-haiku-4-5-20251001" };
    const policy = nodePolicy({ model: undefined });
    const result = resolveModel(node, policy, "claude-sonnet-4-6");
    expect(result.model).toBe("claude-haiku-4-5-20251001");
    expect(result.source).toBe("hint");
  });

  it("falls back to the bridge default when neither override nor hint exist", () => {
    const node = {};
    const policy = nodePolicy({ model: undefined });
    const result = resolveModel(node, policy, "claude-sonnet-4-6");
    expect(result.model).toBe("claude-sonnet-4-6");
    expect(result.source).toBe("default");
  });

  it("falls back to the bridge default when nodePolicy is undefined", () => {
    const node = {};
    const result = resolveModel(node, undefined, "claude-sonnet-4-6");
    expect(result.model).toBe("claude-sonnet-4-6");
    expect(result.source).toBe("default");
  });

  it("a policy override always wins even when a hint is also present and conflicting", () => {
    const node = { preferredModel: "claude-opus-4-8" };
    const policy = nodePolicy({ model: "haiku" });
    const result = resolveModel(node, policy, "claude-sonnet-4-6");
    expect(result.model).toBe(DEFAULT_MODEL_IDS.haiku);
    expect(result.source).toBe("policy");
  });

  it("resolves a custom tier→id mapping from policy config when supplied", () => {
    const node = {};
    const policy = nodePolicy({ model: "opus" });
    const result = resolveModel(node, policy, "claude-sonnet-4-6", { opus: "claude-opus-custom" });
    expect(result.model).toBe("claude-opus-custom");
  });

  it("an empty-string hint is treated as absent and falls through to default", () => {
    const node = { preferredModel: "" };
    const policy = nodePolicy({ model: undefined });
    const result = resolveModel(node, policy, "claude-sonnet-4-6");
    expect(result.model).toBe("claude-sonnet-4-6");
    expect(result.source).toBe("default");
  });
});

describe("DEFAULT_MODEL_IDS", () => {
  it("maps every tier to a concrete model id", () => {
    expect(DEFAULT_MODEL_IDS.haiku).toBeTruthy();
    expect(DEFAULT_MODEL_IDS.sonnet).toBeTruthy();
    expect(DEFAULT_MODEL_IDS.opus).toBeTruthy();
  });
});
