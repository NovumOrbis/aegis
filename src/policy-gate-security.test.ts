/**
 * PolicyGate security regression tests — fixes for findings F01-F06 from the
 * security audit of src/policy-gate.ts.
 *
 *   F01 — no schema validation on the policy config (loadPolicyConfig trusted
 *         JSON.parse blindly)
 *   F02 — modelTierByRisk could downgrade a node's model below its risk floor
 *   F03 — failureThreshold bypass via an out-of-range value
 *   F04 — harness accepted arbitrary strings
 *   F05 — severityOf returned undefined for unknown risk levels (fail open)
 *   F06 — no integrity check on the policy file (tamper-without-detection)
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "fs";
import { join } from "path";
import {
  evaluatePolicy,
  evaluatePolicyWithConfig,
  loadPolicyConfig,
  POLICY_DEFAULTS,
  signPolicyFile,
  policySignaturePath,
  riskCap,
} from "./policy-gate.js";
import type { DAGPlan, RiskLevel } from "./decomposer.js";

const TMP = ".aegis-test-policy-gate-security";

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
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
  if (existsSync(TMP)) rmSync(TMP, { recursive: true, force: true });
  vi.restoreAllMocks();
});

// ─── F01 — schema validation ──────────────────────────────────────────────────

describe("F01 — policy config schema validation", () => {
  it("rejects a non-numeric maxConcurrency and falls back to the default", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: "many" }), "utf8");
    const config = loadPolicyConfig(policyPath, TMP);
    expect(config.maxConcurrency).toBeUndefined();
    const decision = evaluatePolicy(plan(), undefined, policyPath);
    expect(decision.maxConcurrency).toBe(POLICY_DEFAULTS.maxConcurrency);
  });

  it("rejects a maxConcurrency above the 10-node ceiling and falls back to the default", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: 999 }), "utf8");
    const decision = evaluatePolicy(plan(), undefined, policyPath);
    expect(decision.maxConcurrency).toBe(POLICY_DEFAULTS.maxConcurrency);
  });

  it("rejects an invalid l4ModelFloor and falls back to opus", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ l4ModelFloor: "haiku" }), "utf8");
    const decision = evaluatePolicy(
      plan({ risk_level: "L4", nodes: [{ id: "n1", name: "Deploy", description: "x", type: "deliver", depends_on: [], risk_level: "L4", estimated_tokens: 500 }] }),
      undefined,
      policyPath,
    );
    expect(decision.nodes["n1"]!.modelTier).toBe("opus");
  });

  it("rejects an invalid executor value and falls back to claude (CS-04: auto never stored)", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ executor: "gpt4" }), "utf8");
    const decision = evaluatePolicy(plan(), undefined, policyPath);
    // CS-04: "auto" is never stored; default resolved executor is "claude".
    expect(decision.executor).toBe("claude");
  });

  it("ignores unknown top-level keys without throwing, keeping valid sibling fields", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ totallyUnknownField: { nested: true }, maxConcurrency: 2 }), "utf8");
    expect(() => loadPolicyConfig(policyPath, TMP)).not.toThrow();
    const decision = evaluatePolicy(plan(), undefined, policyPath);
    expect(decision.maxConcurrency).toBe(2);
  });

  it("throws PolicyIntegrityError on malformed JSON (F-13: fail-closed, not warn-and-return-{})", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, "{ not valid json", "utf8");
    // F-13: malformed JSON is a hard throw, not a warn-and-return-defaults.
    expect(() => loadPolicyConfig(policyPath, TMP)).toThrow("policy_malformed");
  });

  it("rejects a non-object policy file (e.g. a bare JSON array) instead of falling back to defaults", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify(["not", "an", "object"]), "utf8");
    expect(() => loadPolicyConfig(policyPath, TMP)).toThrow(/policy_malformed: the policy document must be a JSON object/);
  });

  it("logs a warning to stderr when a field is rejected", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: -5 }), "utf8");
    loadPolicyConfig(policyPath, TMP);
    const calls = (process.stderr.write as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const warned = calls.some((c) => String(c[0]).includes("[aegis] policy: ignoring invalid config"));
    expect(warned).toBe(true);
  });
});

// ─── F02 — model tier floor enforcement ──────────────────────────────────────

describe("F02 — modelTierByRisk cannot downgrade below the risk floor", () => {
  it("ignores an L2 override that downgrades to haiku, keeping the sonnet baseline", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ modelTierByRisk: { L2: "haiku" } }), "utf8");
    const decision = evaluatePolicy(plan(), undefined, policyPath);
    expect(decision.nodes["n2"]!.modelTier).toBe("sonnet");
    expect(decision.nodes["n2"]!.model).toBeUndefined();
  });

  it("ignores an L3 override that downgrades to haiku, keeping the sonnet baseline", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ modelTierByRisk: { L3: "haiku" } }), "utf8");
    const decision = evaluatePolicy(
      plan({ risk_level: "L3", nodes: [{ id: "n1", name: "Test", description: "x", type: "test", depends_on: [], risk_level: "L3", estimated_tokens: 500 }] }),
      undefined,
      policyPath,
    );
    expect(decision.nodes["n1"]!.modelTier).toBe("sonnet");
  });

  it("allows an L2 override that upgrades to opus (at or above the floor)", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ modelTierByRisk: { L2: "opus" } }), "utf8");
    const decision = evaluatePolicy(plan(), undefined, policyPath);
    expect(decision.nodes["n2"]!.modelTier).toBe("opus");
    expect(decision.nodes["n2"]!.model).toBe("opus");
  });

  it("allows an L1 override to downgrade to haiku — L1 has no floor", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ modelTierByRisk: { L1: "haiku" } }), "utf8");
    const decision = evaluatePolicy(plan(), undefined, policyPath);
    expect(decision.nodes["n1"]!.modelTier).toBe("haiku");
    expect(decision.nodes["n1"]!.model).toBe("haiku");
  });

  it("never lets a modelTierByRisk override touch the hard-locked L4 floor", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ modelTierByRisk: { L1: "haiku", L2: "haiku", L3: "haiku" } }), "utf8");
    const decision = evaluatePolicy(
      plan({ risk_level: "L4", nodes: [{ id: "n1", name: "Deploy", description: "x", type: "deliver", depends_on: [], risk_level: "L4", estimated_tokens: 500 }] }),
      undefined,
      policyPath,
    );
    expect(decision.nodes["n1"]!.modelTier).toBe("opus");
  });
});

// ─── F03 — failureThreshold bypass ────────────────────────────────────────────

describe("F03 — failureThreshold cannot be set out of range", () => {
  it("rejects failureThreshold: 999 at the schema layer and falls back to the default (2)", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ failureThreshold: 999 }), "utf8");
    const config = loadPolicyConfig(policyPath, TMP);
    expect(config.failureThreshold).toBeUndefined();
  });

  it("still tightens at the default threshold (2) even when the file tries to set 999", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ failureThreshold: 999 }), "utf8");

    // Build a minimal PatternStore stub with 2 occurrences of a tightening failure.
    const failures = [{ failureType: "timeout", occurrences: 2 } as never];
    const patternStore = { findRelevantFailures: () => failures } as never;

    const decision = evaluatePolicy(plan(), patternStore, policyPath);
    expect(decision.nodes["n2"]!.allowShell).toBe(false);
    expect(decision.nodes["n2"]!.requireHumanApproval).toBe(true);
  });
});

// ─── F04 — harness validation ─────────────────────────────────────────────────

describe("F04 — harness must match the safe identifier regex", () => {
  it("rejects a harness with shell metacharacters and falls back to DEFAULT_HARNESS (CS-04: harness mandatory)", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ harness: "claude; rm -rf /" }), "utf8");
    const decision = evaluatePolicy(plan(), undefined, policyPath);
    // CS-04: harness is always set to DEFAULT_HARNESS when config.harness is invalid.
    expect(decision.nodes["n1"]!.harness).toBe("claude");
    expect(decision.nodes["n2"]!.harness).toBe("claude");
  });

  it("rejects an overlong harness string", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ harness: "x".repeat(64) }), "utf8");
    const config = loadPolicyConfig(policyPath, TMP);
    expect(config.harness).toBeUndefined();
  });

  it("accepts a harness matching the safe identifier regex (claude is always valid)", () => {
    // CS-04: harness must also have a registered provider. "claude" is the built-in valid harness.
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ harness: "claude" }), "utf8");
    const decision = evaluatePolicy(plan(), undefined, policyPath);
    expect(decision.nodes["n1"]!.harness).toBe("claude");
    expect(decision.nodes["n1"]!.provider).toBeNull();
  });

  it("rejects a valid-format but no-provider harness with a typed error (CS-04 §3)", () => {
    // Format passes regex but "codex-v2" has no registered provider → rejection.
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ harness: "codex-v2" }), "utf8");
    expect(() => evaluatePolicy(plan(), undefined, policyPath))
      .toThrow(/no registered provider/);
  });
});

// ─── F05 — fail-closed severity ───────────────────────────────────────────────

describe("F05 — unknown risk levels fail closed (treated as most severe)", () => {
  it("caps maxConcurrency at the L4 ceiling when an unrecognized risk level is present", () => {
    const tampered = plan({
      risk_level: "L2",
      nodes: [
        { id: "n1", name: "Mystery", description: "x", type: "research", depends_on: [], risk_level: "L9" as RiskLevel, estimated_tokens: 500 },
      ],
    });
    const decision = evaluatePolicy(tampered, undefined, join(TMP, "missing.json"));
    expect(decision.maxConcurrency).toBe(riskCap("L4", POLICY_DEFAULTS.maxConcurrency));
  });
});

// ─── F06 — policy file integrity (HMAC signature) ────────────────────────────

describe("F06 — policy file integrity via detached HMAC signature", () => {
  it("accepts an unsigned policy file for backward compatibility", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: 1 }), "utf8");
    expect(existsSync(policySignaturePath(policyPath))).toBe(false);
    const config = loadPolicyConfig(policyPath, TMP);
    expect(config.maxConcurrency).toBe(1);
  });

  it("accepts a policy file whose signature matches its content", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: 1 }), "utf8");
    const sigPath = signPolicyFile(policyPath, TMP);
    expect(existsSync(sigPath)).toBe(true);
    const config = loadPolicyConfig(policyPath, TMP);
    expect(config.maxConcurrency).toBe(1);
  });

  it("rejects a signed policy file whose content was tampered with after signing", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: 1 }), "utf8");
    signPolicyFile(policyPath, TMP);

    // Tamper with the content without re-signing.
    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: 10 }), "utf8");

    // F-13: signature failure is now a hard throw, not warn-and-return-defaults.
    expect(() => loadPolicyConfig(policyPath, TMP)).toThrow("policy_signature_invalid");
  });

  it("rejects a policy file whose .sig file contains garbage", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: 1 }), "utf8");
    writeFileSync(policySignaturePath(policyPath), "not-a-real-signature", "utf8");

    // F-13: signature failure is now a hard throw, not warn-and-return-defaults.
    expect(() => loadPolicyConfig(policyPath, TMP)).toThrow("policy_signature_invalid");
  });

  it("re-signing after a legitimate edit makes the new content trusted again", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: 1 }), "utf8");
    signPolicyFile(policyPath, TMP);

    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: 5 }), "utf8");
    signPolicyFile(policyPath, TMP);

    const config = loadPolicyConfig(policyPath, TMP);
    expect(config.maxConcurrency).toBe(5);
  });

  it("signPolicyFile writes a signature derived from the actual file content", () => {
    const policyPath = join(TMP, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: 2 }), "utf8");
    const sigPath = signPolicyFile(policyPath, TMP);
    const sig = readFileSync(sigPath, "utf8").trim();
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("N-POL-1 — a node id that is an Object.prototype key cannot leave the decision", () => {
  it("never yields an auto-executing decision that omits an L4 node named __proto__", () => {
    const hostile = plan({
      risk_level: "L1",
      nodes: [
        { id: "a", name: "Research", description: "r", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 1000 },
        { id: "__proto__", name: "Implement", description: "i", type: "implement", depends_on: ["a"], risk_level: "L4", estimated_tokens: 1000 },
      ],
    });
    let decision: ReturnType<typeof evaluatePolicyWithConfig> | undefined;
    try {
      decision = evaluatePolicyWithConfig(hostile, {});
    } catch {
      decision = undefined; // refusing the plan is a correct, fail-closed outcome
    }
    if (decision !== undefined) {
      expect(Object.keys(decision.nodes).sort()).toEqual(["__proto__", "a"]);
      expect(decision.requireExecutionApproval).toBe(true);
      expect(decision.autoExecute).toBe(false);
    }
  });
});
