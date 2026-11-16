import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { evaluatePolicy, loadPolicyConfig, loadPolicyForDecision, PolicyIntegrityError, POLICY_DEFAULTS, riskCap } from "./policy-gate.js";
import { PatternStore } from "./pattern-store.js";
import type { DAGPlan } from "./decomposer.js";

const TMP = ".aegis-test-policy-gate";

function plan(overrides: Partial<DAGPlan> = {}): DAGPlan {
  return {
    goal: "refactor the auth module",
    risk_level: "L2",
    nodes: [
      { id: "n1", name: "Research", description: "research auth", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 1000 },
      { id: "n2", name: "Implement", description: "implement auth", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 2000 },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  if (existsSync(TMP)) rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
});

afterEach(() => {
  if (existsSync(TMP)) rmSync(TMP, { recursive: true, force: true });
});

describe("POLICY_DEFAULTS", () => {
  it("has the documented defaults", () => {
    expect(POLICY_DEFAULTS.maxConcurrency).toBe(3);
    expect(POLICY_DEFAULTS.l4ModelFloor).toBe("opus");
    expect(POLICY_DEFAULTS.failureThreshold).toBe(2);
  });
});

describe("riskCap", () => {
  it("caps L4 at 1", () => {
    expect(riskCap("L4", 3)).toBe(1);
  });
  it("caps L3 at 2", () => {
    expect(riskCap("L3", 3)).toBe(2);
  });
  it("falls back to maxConcurrency for L1/L2", () => {
    expect(riskCap("L1", 5)).toBe(5);
    expect(riskCap("L2", 5)).toBe(5);
  });
  it("never raises the cap above maxConcurrency even at low risk", () => {
    expect(riskCap("L3", 1)).toBe(1);
  });
});

describe("evaluatePolicy — L1 permissive baseline", () => {
  it("grants permitted capabilities and auto-executes when no policy file exists", () => {
    const decision = evaluatePolicy(plan({ risk_level: "L1", nodes: [
      { id: "n1", name: "Implement", description: "x", type: "implement", depends_on: [], risk_level: "L1", estimated_tokens: 500 },
    ] }), undefined, join(TMP, "missing-policy.json"));

    expect(decision.autoExecute).toBe(true);
    expect(decision.requireExecutionApproval).toBe(false);
    expect(decision.maxConcurrency).toBe(POLICY_DEFAULTS.maxConcurrency);
    const n1 = decision.nodes["n1"]!;
    expect(n1.allowFileWrite).toBe(true);
    expect(n1.allowShell).toBe(false); // Public Alpha has no generic worker shell
    expect(n1.allowNetwork).toBe(false); // implement is not a network-relevant type
    expect(n1.requireHumanApproval).toBe(false);
    expect(n1.modelTier).toBe("sonnet");
    expect(n1.model).toBeUndefined();
  });

  it("never grants gitOps at L1 baseline", () => {
    const decision = evaluatePolicy(plan({
      risk_level: "L1",
      nodes: [{ id: "n1", name: "Deliver", description: "ship it", type: "deliver", depends_on: [], risk_level: "L1", estimated_tokens: 500 }],
    }), undefined, join(TMP, "missing.json"));
    expect(decision.nodes["n1"]!.allowGitOps).toBe(false);
  });
});

describe("evaluatePolicy — L4 lockdown", () => {
  const l4Plan = plan({
    risk_level: "L4",
    nodes: [
      { id: "n1", name: "Research", description: "x", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 500 },
      { id: "n2", name: "Deploy", description: "deploy to prod", type: "deliver", depends_on: ["n1"], risk_level: "L4", estimated_tokens: 1000 },
    ],
  });

  it("forces autoExecute false and requireHumanApproval true on L4 nodes", () => {
    const decision = evaluatePolicy(l4Plan, undefined, join(TMP, "missing.json"));
    const n2 = decision.nodes["n2"]!;
    expect(n2.requireHumanApproval).toBe(true);
    expect(decision.autoExecute).toBe(false);
    expect(decision.requireExecutionApproval).toBe(true);
  });

  it("pins the L4 node's model to l4ModelFloor (default opus)", () => {
    const decision = evaluatePolicy(l4Plan, undefined, join(TMP, "missing.json"));
    const n2 = decision.nodes["n2"]!;
    expect(n2.modelTier).toBe("opus");
    expect(n2.model).toBe("opus");
  });

  it("caps concurrency at 1 when an L4 node is present", () => {
    const decision = evaluatePolicy(l4Plan, undefined, join(TMP, "missing.json"));
    expect(decision.maxConcurrency).toBe(1);
  });

  it("does not lock down sibling L1 nodes' execution flag", () => {
    const decision = evaluatePolicy(l4Plan, undefined, join(TMP, "missing.json"));
    expect(decision.nodes["n1"]!.requireHumanApproval).toBe(false);
  });
});

describe("evaluatePolicy — l4ModelFloor override (D1)", () => {
  it("respects a relaxed l4ModelFloor of sonnet from the policy file", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ l4ModelFloor: "sonnet" }), "utf8");
    const decision = evaluatePolicy(plan({
      risk_level: "L4",
      nodes: [{ id: "n1", name: "Deploy", description: "x", type: "deliver", depends_on: [], risk_level: "L4", estimated_tokens: 500 }],
    }), undefined, policyPath);
    expect(decision.nodes["n1"]!.modelTier).toBe("sonnet");
    expect(decision.nodes["n1"]!.model).toBe("sonnet");
  });
});

describe("evaluatePolicy — policy file tightening", () => {
  it("removes a capability the baseline would otherwise grant", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ capabilities: { shell: false } }), "utf8");
    const decision = evaluatePolicy(plan(), undefined, policyPath);
    expect(decision.nodes["n2"]!.allowShell).toBe(false);
  });

  // AEG-006, tightened: a malformed security constraint rejects the whole policy
  // file with the field path. It is neither dropped (permissive default) nor read
  // as a denial.
  const rejected = (policy: unknown): string => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify(policy), "utf8");
    let message = "";
    try { loadPolicyConfig(policyPath, TMP); } catch (error) {
      expect(error).toBeInstanceOf(PolicyIntegrityError);
      expect((error as PolicyIntegrityError).code).toBe("policy_malformed");
      message = (error as Error).message;
    }
    // The enforcement path refuses too: no decision is produced from such a file.
    expect(() => evaluatePolicy(plan(), undefined, policyPath)).toThrow(PolicyIntegrityError);
    return message;
  };

  it.each([
    ["a non-boolean capability", { capabilities: { fileWrite: "false" } }, "capabilities.fileWrite"],
    ["a numeric capability", { capabilities: { shell: 1 } }, "capabilities.shell"],
    ["an unknown capability name", { capabilities: { shel: false } }, "capabilities.shel"],
    ["a string capabilities block", { capabilities: "none" }, "capabilities"],
    ["a null capabilities block", { capabilities: null }, "capabilities"],
    ["an array capabilities block", { capabilities: ["shell"] }, "capabilities"],
    ["a non-array allowedHarnesses", { allowedHarnesses: "claude" }, "allowedHarnesses"],
    ["a malformed harness id", { allowedHarnesses: ["claude", "co dex"] }, "allowedHarnesses[1]"],
    ["a non-array allowedModels", { allowedModels: "opus" }, "allowedModels"],
    ["an unknown model tier", { allowedModels: ["sonnet", "gpt"] }, "allowedModels[1]"],
    ["a non-array requireApprovalForTypes", { requireApprovalForTypes: "implement" }, "requireApprovalForTypes"],
    ["an unknown node type", { requireApprovalForTypes: ["implement", "implment"] }, "requireApprovalForTypes[1]"],
    ["a non-string node type", { requireApprovalForTypes: [7] }, "requireApprovalForTypes[0]"],
    ["an invalid prePlanRiskFloor", { prePlanRiskFloor: "L9" }, "prePlanRiskFloor"],
    ["an L1 prePlanRiskFloor", { prePlanRiskFloor: "L1" }, "prePlanRiskFloor"],
    ["an invalid pre_plan_risk_floor alias", { pre_plan_risk_floor: 3 }, "pre_plan_risk_floor"],
    ["two spellings of the risk floor that disagree", { prePlanRiskFloor: "L2", pre_plan_risk_floor: "L4" }, "pre_plan_risk_floor"],
  ])("rejects the policy file for %s and names the field", (_name, policy, field) => {
    const message = rejected(policy);
    expect(message).toContain(`invalid security field ${field} `);
    expect(message).toContain("the policy file is rejected");
  });

  it("an invalid security field is refused even beside valid ones: nothing from the file is applied", () => {
    expect(rejected({ maxConcurrency: 2, capabilities: { shell: false, network: "no" } })).toContain("capabilities.network");
  });

  it("valid and absent security fields keep their meaning", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({
      capabilities: { shell: false }, allowedHarnesses: ["claude"], allowedModels: ["sonnet", "opus"],
      requireApprovalForTypes: ["implement"], pre_plan_risk_floor: "L3",
    }), "utf8");
    expect(loadPolicyConfig(policyPath, TMP)).toEqual({
      capabilities: { shell: false }, allowedHarnesses: ["claude"], allowedModels: ["sonnet", "opus"],
      requireApprovalForTypes: ["implement"], prePlanRiskFloor: "L3",
    });
    writeFileSync(policyPath, JSON.stringify({ prePlanRiskFloor: "L2", pre_plan_risk_floor: "L2", capabilities: {}, allowedHarnesses: [] }), "utf8");
    expect(loadPolicyConfig(policyPath, TMP)).toEqual({ prePlanRiskFloor: "L2", allowedHarnesses: [] });
    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: 2 }), "utf8");
    expect(loadPolicyConfig(policyPath, TMP)).toEqual({ maxConcurrency: 2 });
  });

  it("an invalid ordinary field is still dropped with a warning, not a rejection", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: -5, modelStrategy: "bogus", capabilities: { shell: false } }), "utf8");
    expect(loadPolicyConfig(policyPath, TMP)).toEqual({ capabilities: { shell: false } });
  });

  it.each([["null", null], ["an array", ["shell"]], ["a string", "strict"], ["a number", 0], ["a boolean", false]])(
    "rejects a policy file whose root is %s in both loaders, and no decision is made from it",
    (_name, root) => {
      const dir = realpathSync(TMP);
      const policyPath = join(dir, "policy.json");
      writeFileSync(policyPath, JSON.stringify(root), "utf8");
      let thrown: unknown;
      try { loadPolicyConfig(policyPath, dir); } catch (error) { thrown = error; }
      expect(thrown).toBeInstanceOf(PolicyIntegrityError);
      expect((thrown as PolicyIntegrityError).code).toBe("policy_malformed");
      expect((thrown as Error).message).toContain("the policy document must be a JSON object");
      const forDecision = loadPolicyForDecision(policyPath, dir);
      expect(forDecision).toMatchObject({ code: "policy_malformed" });
      expect((forDecision as { error: string }).error).toContain("the policy document must be a JSON object");
      expect("config" in forDecision).toBe(false);
      expect(() => evaluatePolicy(plan(), undefined, policyPath)).toThrow(PolicyIntegrityError);
    },
  );

  it("an absent policy file and an empty object keep the default meaning in both loaders", () => {
    const dir = realpathSync(TMP);
    const absent = join(dir, "absent.json");
    expect(loadPolicyConfig(absent, dir)).toEqual({});
    expect(loadPolicyForDecision(absent, dir)).toMatchObject({ config: {}, policySource: { present: false } });
    const policyPath = join(dir, "policy.json");
    writeFileSync(policyPath, "{}", "utf8");
    expect(loadPolicyConfig(policyPath, dir)).toEqual({});
    expect(loadPolicyForDecision(policyPath, dir)).toMatchObject({ config: {}, policySource: { present: true } });
    expect(evaluatePolicy(plan(), undefined, policyPath).nodes["n2"]).toEqual(evaluatePolicy(plan(), undefined, absent).nodes["n2"]);
  });

  it("the decision-time loader returns policy_malformed with the field path", () => {
    const root = realpathSync(TMP);
    const policyPath = join(root, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ allowedHarnesses: "claude" }), "utf8");
    const result = loadPolicyForDecision(policyPath, root);
    expect(result).toMatchObject({ code: "policy_malformed" });
    expect((result as { error: string }).error).toContain("invalid security field allowedHarnesses ");
  });

  it("cannot loosen a capability the baseline withholds (gitOps stays false at L2)", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ capabilities: { gitOps: true } }), "utf8");
    const decision = evaluatePolicy(plan(), undefined, policyPath);
    expect(decision.nodes["n2"]!.allowGitOps).toBe(false);
  });

  it("forces approval for node types listed in requireApprovalForTypes", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ requireApprovalForTypes: ["implement"] }), "utf8");
    const decision = evaluatePolicy(plan(), undefined, policyPath);
    expect(decision.nodes["n2"]!.requireHumanApproval).toBe(true);
    expect(decision.nodes["n1"]!.requireHumanApproval).toBe(false);
  });

  it("tightens maxConcurrency from the policy file", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: 1 }), "utf8");
    const decision = evaluatePolicy(plan(), undefined, policyPath);
    expect(decision.maxConcurrency).toBe(1);
  });

  it("ignores a missing policy file and falls back to permissive defaults", () => {
    const decision = evaluatePolicy(plan(), undefined, join(TMP, "does-not-exist.json"));
    expect(decision.maxConcurrency).toBe(POLICY_DEFAULTS.maxConcurrency);
  });

  it("applies modelTierByRisk overrides for non-L4 risk levels (upgrade, at-or-above the floor)", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ modelTierByRisk: { L2: "opus" } }), "utf8");
    const decision = evaluatePolicy(plan(), undefined, policyPath);
    expect(decision.nodes["n2"]!.modelTier).toBe("opus");
    expect(decision.nodes["n2"]!.model).toBe("opus");
  });
});

describe("evaluatePolicy — failure history tightening (D2, threshold default 2)", () => {
  function storeWithFailures(occurrences: number): PatternStore {
    const storePath = join(TMP, "patterns.jsonl");
    const store = new PatternStore(storePath);
    for (let i = 0; i < occurrences; i++) {
      store.recordFailure(`exec_${i}`, "refactor the auth module", "L2", "timeout", "agent stalled", "increase timeout", ["implement"]);
    }
    return store;
  }

  it("does not tighten below the failure threshold", () => {
    const store = storeWithFailures(1);
    const decision = evaluatePolicy(plan(), store, join(TMP, "missing.json"));
    expect(decision.nodes["n2"]!.allowShell).toBe(false);
    expect(decision.nodes["n2"]!.requireHumanApproval).toBe(false);
  });

  it("drops allowShell and forces approval once occurrences meet the threshold", () => {
    const store = storeWithFailures(2);
    const decision = evaluatePolicy(plan(), store, join(TMP, "missing.json"));
    expect(decision.nodes["n2"]!.allowShell).toBe(false);
    expect(decision.nodes["n2"]!.requireHumanApproval).toBe(true);
  });

  it("does not drop a capability for static_audit/consistency failures, only forces approval", () => {
    const storePath = join(TMP, "patterns2.jsonl");
    const store = new PatternStore(storePath);
    store.recordFailure("exec_0", "refactor the auth module", "L2", "static_audit", "bad output", "review more carefully", ["implement"]);
    store.recordFailure("exec_1", "refactor the auth module", "L2", "static_audit", "bad output", "review more carefully", ["implement"]);
    const decision = evaluatePolicy(plan(), store, join(TMP, "missing.json"));
    expect(decision.nodes["n2"]!.allowShell).toBe(false);
    expect(decision.nodes["n2"]!.requireHumanApproval).toBe(true);
  });

  it("respects a configured failureThreshold of 1", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ failureThreshold: 1 }), "utf8");
    const store = storeWithFailures(1);
    const decision = evaluatePolicy(plan(), store, policyPath);
    expect(decision.nodes["n2"]!.allowShell).toBe(false);
  });

  it("only surfaces a warning (no tightening) when no patternStore is supplied", () => {
    const decision = evaluatePolicy(plan(), undefined, join(TMP, "missing.json"));
    expect(decision.nodes["n2"]!.allowShell).toBe(false);
    expect(decision.rationale).toBeTruthy();
  });
});

describe("evaluatePolicy — general shape", () => {
  it("stamps decidedAt as an ISO timestamp and assigns an executionId", () => {
    const decision = evaluatePolicy(plan(), undefined, join(TMP, "missing.json"));
    expect(() => new Date(decision.decidedAt).toISOString()).not.toThrow();
    expect(decision.executionId.length).toBeGreaterThan(0);
  });

  it("keys nodes by nodeId and includes nodeType + effectiveRisk", () => {
    const decision = evaluatePolicy(plan(), undefined, join(TMP, "missing.json"));
    expect(decision.nodes["n1"]!.nodeType).toBe("research");
    expect(decision.nodes["n1"]!.effectiveRisk).toBe("L1");
    expect(decision.nodes["n2"]!.effectiveRisk).toBe("L2");
  });

  it("masks allowGitOps to false for non-deliver node types regardless of config", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({}), "utf8");
    const decision = evaluatePolicy(plan(), undefined, policyPath);
    expect(decision.nodes["n2"]!.allowGitOps).toBe(false); // n2 is "implement", not "deliver"
  });
});

// ─── Omnigent integration (design §15.7) ─────────────────────────────────────

describe("evaluatePolicy — executor backend (§15.7)", () => {
  it("defaults the executor to \"claude\" when the policy file omits it (CS-04: auto never stored)", () => {
    const decision = evaluatePolicy(plan(), undefined, join(TMP, "missing.json"));
    expect(decision.executor).toBe("claude");
  });

  it("reads the executor field from the policy config", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ executor: "omnigent" }), "utf8");
    const decision = evaluatePolicy(plan(), undefined, policyPath);
    expect(decision.executor).toBe("omnigent");
  });

  it("accepts executor: \"claude\" from the policy config", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ executor: "claude" }), "utf8");
    const decision = evaluatePolicy(plan(), undefined, policyPath);
    expect(decision.executor).toBe("claude");
  });
});

describe("evaluatePolicy — harness selection (§15.7)", () => {
  const l4Plan = plan({
    risk_level: "L4",
    nodes: [{ id: "n1", name: "Deliver", description: "ship it", type: "deliver", depends_on: [], risk_level: "L4", estimated_tokens: 1000 }],
  });

  it("defaults an L4 node's harness to \"claude\" when no override is given", () => {
    const decision = evaluatePolicy(l4Plan, undefined, join(TMP, "missing.json"));
    expect(decision.nodes["n1"]!.harness).toBe("claude");
  });

  it("defaults non-L4 nodes to \"claude\" harness when no override is given (CS-04: harness mandatory)", () => {
    // CS-04: harness is now mandatory; non-L4 with no hint/override → DEFAULT_HARNESS.
    const decision = evaluatePolicy(plan(), undefined, join(TMP, "missing.json"));
    expect(decision.nodes["n1"]!.harness).toBe("claude");
    expect(decision.nodes["n2"]!.harness).toBe("claude");
  });

  it("an explicit provider-backed harness override wins, even for L4 nodes", () => {
    // CS-04: override must name a harness with a registered provider.
    // "openai" has an "opus"-tier model (gpt-4o) compatible with L4.
    // F-8: provider must have a model for the node's tier; deepseek has no opus tier.
    process.env.OPENAI_API_KEY = "sk-test";
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ harness: "openai" }), "utf8");
    const decision = evaluatePolicy(l4Plan, undefined, policyPath);
    expect(decision.nodes["n1"]!.harness).toBe("openai");
    expect(decision.nodes["n1"]!.provider).toBe("openai");
    delete process.env.OPENAI_API_KEY;
  });

  it("applies an explicit provider-backed harness override to lower-risk nodes too", () => {
    // CS-04: override must name a harness with a registered provider.
    process.env.DEEPSEEK_API_KEY = "ds-test";
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ harness: "deepseek" }), "utf8");
    const decision = evaluatePolicy(plan(), undefined, policyPath);
    expect(decision.nodes["n1"]!.harness).toBe("deepseek");
    expect(decision.nodes["n2"]!.harness).toBe("deepseek");
    delete process.env.DEEPSEEK_API_KEY;
  });

  it("rejects an unknown harness (no provider) with a typed error (CS-04 §3)", () => {
    // Harnesses with no registered provider cannot produce a complete executor identity.
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ harness: "nosuchprovider" }), "utf8");
    expect(() => evaluatePolicy(plan(), undefined, policyPath))
      .toThrow(/no registered provider/);
  });
});

// ─── v4.7 multi-provider config (design: private multi-provider design document §2/§5) ─

describe("evaluatePolicy — providers config validation", () => {
  it("ignores an unknown provider id in the providers block", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ providers: { notaprovider: { enabled: true } } }), "utf8");
    const decision = evaluatePolicy(plan(), undefined, policyPath);
    // Unknown provider entry is dropped; evaluation still succeeds with DEFAULT_HARNESS.
    expect(decision.nodes["n1"]!.harness).toBe("claude");
  });

  it("ignores a malformed entry within an otherwise-valid providers block", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ providers: { openai: { baseUrl: 123 } } }), "utf8");
    const decision = evaluatePolicy(plan(), undefined, policyPath);
    expect(decision.maxConcurrency).toBe(POLICY_DEFAULTS.maxConcurrency);
  });

  it("ignores an unrecognized providerStrategy value, falls back to DEFAULT_HARNESS", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ providerStrategy: "fastest" }), "utf8");
    const decision = evaluatePolicy(plan(), undefined, policyPath);
    // CS-04: harness is always set; unrecognized strategy → DEFAULT_HARNESS.
    expect(decision.nodes["n1"]!.harness).toBe("claude");
  });
});

// ─── M-1: baseUrl/apiKeyEnv SSRF + credential-redirect hardening ─────────────

describe("evaluatePolicy — providers config SSRF/exfiltration hardening (fix M-1)", () => {
  it("accepts a normal https baseUrl override", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ providers: { openai: { baseUrl: "https://my-proxy.example.com" } } }), "utf8");
    const config = loadPolicyConfig(policyPath, TMP);
    expect(config.providers?.openai?.baseUrl).toBe("https://my-proxy.example.com");
  });

  it("accepts http:// only for localhost/loopback (e.g. a local ollama-style gateway)", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ providers: { custom: { baseUrl: "http://localhost:8080" } } }), "utf8");
    const config = loadPolicyConfig(policyPath, TMP);
    expect(config.providers?.custom?.baseUrl).toBe("http://localhost:8080");
  });

  it("drops a baseUrl override pointing at a private IP (SSRF) even under https", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ providers: { openai: { baseUrl: "https://10.0.0.5" } } }), "utf8");
    const config = loadPolicyConfig(policyPath, TMP);
    expect(config.providers?.openai?.baseUrl).toBeUndefined();
  });

  it("drops a plain http:// baseUrl override to a non-loopback host", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ providers: { openai: { baseUrl: "http://attacker.example.com" } } }), "utf8");
    const config = loadPolicyConfig(policyPath, TMP);
    expect(config.providers?.openai?.baseUrl).toBeUndefined();
  });

  it("drops an unparseable baseUrl override", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ providers: { openai: { baseUrl: "not a url" } } }), "utf8");
    const config = loadPolicyConfig(policyPath, TMP);
    expect(config.providers?.openai?.baseUrl).toBeUndefined();
  });

  it("rejects an apiKeyEnv override that redirects a known provider's fixed auth env var", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ providers: { openai: { apiKeyEnv: "DEEPSEEK_API_KEY" } } }), "utf8");
    const config = loadPolicyConfig(policyPath, TMP);
    expect(config.providers?.openai?.apiKeyEnv).toBeUndefined();
  });

  it("accepts an apiKeyEnv override that merely restates a known provider's own auth env var", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ providers: { openai: { apiKeyEnv: "OPENAI_API_KEY" } } }), "utf8");
    const config = loadPolicyConfig(policyPath, TMP);
    expect(config.providers?.openai?.apiKeyEnv).toBe("OPENAI_API_KEY");
  });

  it("accepts a free-choice apiKeyEnv for the custom provider (no fixed registry auth env var)", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ providers: { custom: { apiKeyEnv: "MY_GATEWAY_KEY" } } }), "utf8");
    const config = loadPolicyConfig(policyPath, TMP);
    expect(config.providers?.custom?.apiKeyEnv).toBe("MY_GATEWAY_KEY");
  });
});

describe("evaluatePolicy — providerStrategy harness tie-break (§5)", () => {
  const PROVIDER_ENV_KEYS = ["OPENAI_API_KEY", "DEEPSEEK_API_KEY"] as const;
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = {};
    for (const k of PROVIDER_ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of PROVIDER_ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  const writePolicy = (cfg: unknown): string => {
    const p = join(TMP, "policy.json");
    writeFileSync(p, JSON.stringify(cfg), "utf8");
    return p;
  };

  it("cost-optimized picks deepseek for a non-L4 node once its key is set", () => {
    process.env.DEEPSEEK_API_KEY = "ds-test";
    const decision = evaluatePolicy(plan(), undefined, writePolicy({ providerStrategy: "cost-optimized" }));
    expect(decision.nodes["n1"]!.harness).toBe("deepseek");
  });

  it("quality-first never picks a non-anthropic provider, even with keys configured", () => {
    process.env.DEEPSEEK_API_KEY = "ds-test";
    process.env.OPENAI_API_KEY = "sk-test";
    const decision = evaluatePolicy(plan(), undefined, writePolicy({ providerStrategy: "quality-first" }));
    // CS-04: harness is mandatory; quality-first → no provider picked → DEFAULT_HARNESS.
    expect(decision.nodes["n1"]!.harness).toBe("claude");
  });

  it("does not engage providerStrategy when no provider key is configured, falls back to DEFAULT_HARNESS", () => {
    const decision = evaluatePolicy(plan(), undefined, writePolicy({ providerStrategy: "cost-optimized" }));
    // CS-04: harness is mandatory; no keys → no provider → DEFAULT_HARNESS.
    expect(decision.nodes["n1"]!.harness).toBe("claude");
  });

  it("never overrides the L4 node's claude floor, even under cost-optimized", () => {
    process.env.DEEPSEEK_API_KEY = "ds-test";
    const l4Plan = plan({
      risk_level: "L4",
      nodes: [{ id: "n1", name: "Deploy", description: "ship it", type: "deliver", depends_on: [], risk_level: "L4", estimated_tokens: 500 }],
    });
    const decision = evaluatePolicy(l4Plan, undefined, writePolicy({ providerStrategy: "cost-optimized" }));
    expect(decision.nodes["n1"]!.harness).toBe("claude");
  });

  it("an explicit provider-backed harness override still wins over providerStrategy", () => {
    // CS-04: harness override must name a provider-backed harness.
    // F-8: deepseek has a "sonnet"-tier model (deepseek-chat), required for the L2 plan nodes.
    // openai has no "sonnet"-tier model, so it cannot serve L2 nodes — use deepseek explicitly.
    // "quality-first" strategy with OPENAI_API_KEY set would prefer openai, but the explicit
    // deepseek override wins and selects deepseek-chat for the sonnet-tier L2 nodes.
    process.env.DEEPSEEK_API_KEY = "ds-test";
    process.env.OPENAI_API_KEY = "sk-test";
    const decision = evaluatePolicy(plan(), undefined, writePolicy({ harness: "deepseek", providerStrategy: "quality-first" }));
    expect(decision.nodes["n1"]!.harness).toBe("deepseek");
    expect(decision.nodes["n1"]!.provider).toBe("deepseek");
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.OPENAI_API_KEY;
  });
});

// ─── v4.4 autonomy integration (shouldPause wired into evaluateNode) ──────────

describe("evaluatePolicy — autonomy integration", () => {
  const l3Plan = plan({
    risk_level: "L3",
    nodes: [
      { id: "n1", name: "Refactor", description: "refactor the module", type: "implement", depends_on: [], risk_level: "L3", estimated_tokens: 1000 },
    ],
  });
  const l4Plan = plan({
    risk_level: "L4",
    nodes: [
      { id: "n1", name: "Ship", description: "finalize the change", type: "deliver", depends_on: [], risk_level: "L4", estimated_tokens: 1000 },
    ],
  });
  const writePolicy = (cfg: unknown): string => {
    const p = join(TMP, "policy.json");
    writeFileSync(p, JSON.stringify(cfg), "utf8");
    return p;
  };

  it("is opt-in: with no autonomy block an L3 node keeps today's baseline (no approval)", () => {
    const decision = evaluatePolicy(l3Plan, undefined, join(TMP, "missing.json"));
    expect(decision.nodes["n1"]!.requireHumanApproval).toBe(false);
  });

  it("guarded autonomy pauses an L3 node (reproduces 'L3 approve')", () => {
    const decision = evaluatePolicy(l3Plan, undefined, writePolicy({ autonomy: { level: "guarded" } }));
    expect(decision.nodes["n1"]!.requireHumanApproval).toBe(true);
    expect(decision.autoExecute).toBe(false);
  });

  it("full autonomy REMOVES the L3 risk-baseline pause", () => {
    const decision = evaluatePolicy(l3Plan, undefined, writePolicy({ autonomy: { level: "full" } }));
    expect(decision.nodes["n1"]!.requireHumanApproval).toBe(false);
    expect(decision.autoExecute).toBe(true);
  });

  it("L4 still pauses under full autonomy AND keeps the opus model floor (independent axes)", () => {
    const decision = evaluatePolicy(l4Plan, undefined, writePolicy({ autonomy: { level: "full" } }));
    expect(decision.nodes["n1"]!.requireHumanApproval).toBe(true);
    expect(decision.nodes["n1"]!.modelTier).toBe("opus");
    expect(decision.nodes["n1"]!.model).toBe("opus");
  });

  it("a hard-floor op (credential_access) always pauses under full, even with an empty alwaysConfirm", () => {
    const credPlan = plan({
      risk_level: "L2",
      nodes: [
        { id: "n1", name: "Read creds", description: "read the api key from .env", type: "implement", depends_on: [], risk_level: "L2", estimated_tokens: 800 },
      ],
    });
    const decision = evaluatePolicy(credPlan, undefined, writePolicy({ autonomy: { level: "full", alwaysConfirm: [] } }));
    expect(decision.nodes["n1"]!.requireHumanApproval).toBe(true);
  });

  it("a failure-history pause SURVIVES full autonomy (autonomy never loosens a raised tightening)", () => {
    const storePath = join(TMP, "patterns-autonomy.jsonl");
    const store = new PatternStore(storePath);
    for (let i = 0; i < 2; i++) {
      store.recordFailure(`exec_${i}`, "refactor the auth module", "L2", "timeout", "agent stalled", "increase timeout", ["implement"]);
    }
    // plan() goal is "refactor the auth module"; n2 is an L2 implement node that
    // full autonomy would otherwise auto-run.
    const decision = evaluatePolicy(plan(), store, writePolicy({ autonomy: { level: "full" } }));
    expect(decision.nodes["n2"]!.requireHumanApproval).toBe(true);
    expect(decision.nodes["n2"]!.provenance.approval).toBe("failure_history");
  });

  it("a requireApprovalForTypes tightening SURVIVES full autonomy", () => {
    const decision = evaluatePolicy(
      plan(),
      undefined,
      writePolicy({ autonomy: { level: "full" }, requireApprovalForTypes: ["implement"] })
    );
    expect(decision.nodes["n2"]!.requireHumanApproval).toBe(true);
  });

  it("does not touch capability grants or model tier (autonomy is layered after PolicyGate)", () => {
    const withAutonomy = evaluatePolicy(l3Plan, undefined, writePolicy({ autonomy: { level: "full" } }));
    const without = evaluatePolicy(l3Plan, undefined, join(TMP, "missing.json"));
    const a = withAutonomy.nodes["n1"]!;
    const b = without.nodes["n1"]!;
    expect(a.allowFileWrite).toBe(b.allowFileWrite);
    expect(a.allowShell).toBe(b.allowShell);
    expect(a.allowNetwork).toBe(b.allowNetwork);
    expect(a.allowGitOps).toBe(b.allowGitOps);
    expect(a.modelTier).toBe(b.modelTier);
  });
});

// ─── P3-E: floor comparison uses canonical rank authority ────────────────────

describe("P3-E: modelTierByRisk floor comparison uses CANONICAL_MODEL_RANK", () => {
  it("haiku override below sonnet floor (L2) is ignored", () => {
    const policyPath = writePolicy({ modelTierByRisk: { L2: "haiku" } });
    const p = plan({ nodes: [{ id: "n1", name: "Impl", description: "impl", type: "implement", depends_on: [], risk_level: "L2", estimated_tokens: 1000 }] });
    const result = evaluatePolicy(p, undefined, policyPath);
    expect(result.nodes["n1"]!.modelTier).not.toBe("haiku");
  });

  it("opus override above sonnet floor (L2) is accepted", () => {
    const policyPath = writePolicy({ modelTierByRisk: { L2: "opus" } });
    const p = plan({ nodes: [{ id: "n1", name: "Impl", description: "impl", type: "implement", depends_on: [], risk_level: "L2", estimated_tokens: 1000 }] });
    const result = evaluatePolicy(p, undefined, policyPath);
    expect(result.nodes["n1"]!.modelTier).toBe("opus");
  });

  it("sonnet override at sonnet floor (L3) is accepted (not a downgrade)", () => {
    const policyPath = writePolicy({ modelTierByRisk: { L3: "sonnet" } });
    const p = plan({ nodes: [{ id: "n1", name: "Impl", description: "impl", type: "implement", depends_on: [], risk_level: "L3", estimated_tokens: 1000 }] });
    const result = evaluatePolicy(p, undefined, policyPath);
    expect(result.nodes["n1"]!.modelTier).toBe("sonnet");
  });

  function writePolicy(content: Record<string, unknown>): string {
    const path = join(TMP, "policy.json");
    writeFileSync(path, JSON.stringify(content));
    return path;
  }
});
