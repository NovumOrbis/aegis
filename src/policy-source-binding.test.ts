/**
 * Policy-source binding tests — CS-03 and CS-04 behavioral properties.
 *
 * CS-03: Project and policy authority binding.
 *   - resolveCanonicalRoot: existing path → realpath; non-existing → walk up + re-append
 *   - assertWithinProject: inside boundary → ok; outside → ProjectBoundaryError
 *   - loadPolicyForDecision: single entry point; containment → sha256 → sig → parse → sanitize
 *   - ProjectIdentity and policySource are present in PolicyDecision
 *
 * CS-04: Provider/model/harness/executor identity binding.
 *   - "auto" executor is NEVER stored; resolved to "claude" or "omnigent" at decision time
 *   - harness is MANDATORY on every NodePolicy; always resolves to DEFAULT_HARNESS
 *   - provider and modelId are MANDATORY on every NodePolicy
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import {
  resolveCanonicalRoot,
  assertWithinProject,
  ProjectBoundaryError,
} from "./project-context.js";
import {
  loadPolicyForDecision,
  evaluatePolicyWithConfig,
  signPolicyFile,
} from "./policy-gate.js";
import { DEFAULT_HARNESS } from "./harness-registry.js";
import type { DAGPlan } from "./decomposer.js";

// ─── Test helpers ─────────────────────────────────────────────────────────────

let tmpRoot: string;

beforeEach(() => {
  // Use realpathSync so containment checks work on macOS (/tmp → /private/tmp symlink).
  tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "aegis-binding-test-")));
});

afterEach(() => {
  if (existsSync(tmpRoot)) rmSync(tmpRoot, { recursive: true, force: true });
});

function minPlan(overrides: Partial<DAGPlan> = {}): DAGPlan {
  return {
    goal: "test goal",
    risk_level: "L2",
    nodes: [
      {
        id: "n1",
        name: "Research",
        description: "research the problem",
        type: "research",
        depends_on: [],
        risk_level: "L1",
        estimated_tokens: 500,
      },
    ],
    ...overrides,
  };
}

// ─── CS-03: resolveCanonicalRoot ──────────────────────────────────────────────

describe("CS-03 — resolveCanonicalRoot", () => {
  it("returns realpathSync of an existing directory", () => {
    const dir = tmpRoot;
    const result = resolveCanonicalRoot(dir);
    expect(result).toBe(realpathSync(dir));
  });

  it("walks up to the deepest existing ancestor and re-appends missing segments", () => {
    const missing = join(tmpRoot, "does-not-exist", "sub");
    const result = resolveCanonicalRoot(missing);
    // Should resolve to: realpathSync(tmpRoot) + "/does-not-exist/sub"
    const expectedBase = realpathSync(tmpRoot);
    expect(result).toBe(join(expectedBase, "does-not-exist", "sub"));
  });

  it("resolves symlinked ancestors correctly on macOS /private symlink", () => {
    // On macOS /var/folders is a symlink to /private/var/folders; verify the
    // function returns a realpath-resolved canonical form.
    const result = resolveCanonicalRoot(tmpRoot);
    // The result must be absolute and must not contain unresolved symlinks.
    expect(resolve(result)).toBe(result);
  });

  it("is idempotent: calling twice with the same path returns the same result", () => {
    const r1 = resolveCanonicalRoot(tmpRoot);
    const r2 = resolveCanonicalRoot(tmpRoot);
    expect(r1).toBe(r2);
  });
});

// ─── CS-03: assertWithinProject ───────────────────────────────────────────────

describe("CS-03 — assertWithinProject", () => {
  it("does not throw for a file directly inside the canonical root", () => {
    const policyPath = join(tmpRoot, "policy.json");
    writeFileSync(policyPath, "{}", "utf8");
    const canonicalRoot = resolveCanonicalRoot(tmpRoot);
    expect(() => assertWithinProject(policyPath, canonicalRoot)).not.toThrow();
  });

  it("does not throw for a file inside a subdirectory of the canonical root", () => {
    const sub = join(tmpRoot, "sub");
    mkdirSync(sub, { recursive: true });
    const policyPath = join(sub, "policy.json");
    writeFileSync(policyPath, "{}", "utf8");
    const canonicalRoot = resolveCanonicalRoot(tmpRoot);
    expect(() => assertWithinProject(policyPath, canonicalRoot)).not.toThrow();
  });

  it("throws ProjectBoundaryError for a path outside the canonical root", () => {
    const outside = join(tmpdir(), "outside-policy.json");
    const canonicalRoot = resolveCanonicalRoot(tmpRoot);
    expect(() => assertWithinProject(outside, canonicalRoot)).toThrow(ProjectBoundaryError);
  });

  it("thrown ProjectBoundaryError has code 'project_boundary_violation'", () => {
    const outside = join(tmpdir(), "outside-policy.json");
    const canonicalRoot = resolveCanonicalRoot(tmpRoot);
    try {
      assertWithinProject(outside, canonicalRoot);
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ProjectBoundaryError);
      expect((err as ProjectBoundaryError).code).toBe("project_boundary_violation");
    }
  });

  it("prevents path traversal: '../../etc/passwd' lies outside root", () => {
    const traversal = join(tmpRoot, "..", "..", "etc", "passwd");
    const canonicalRoot = resolveCanonicalRoot(tmpRoot);
    expect(() => assertWithinProject(traversal, canonicalRoot)).toThrow(ProjectBoundaryError);
  });

  it("handles a non-existent path inside the root without throwing", () => {
    const future = join(tmpRoot, "future-policy.json");
    const canonicalRoot = resolveCanonicalRoot(tmpRoot);
    // File doesn't exist yet — assertWithinProject should still pass containment
    expect(() => assertWithinProject(future, canonicalRoot)).not.toThrow();
  });
});

// ─── CS-03: loadPolicyForDecision ─────────────────────────────────────────────

describe("CS-03 — loadPolicyForDecision single entry point", () => {
  it("returns policy_outside_project when policyPath is outside canonicalRoot", () => {
    const outside = join(tmpdir(), "evil-policy.json");
    writeFileSync(outside, "{}", "utf8");
    const canonicalRoot = resolveCanonicalRoot(tmpRoot);
    try {
      const result = loadPolicyForDecision(outside, canonicalRoot);
      expect("error" in result ? result.code : "ok").toBe("policy_outside_project");
    } finally {
      rmSync(outside, { force: true });
    }
  });

  it("returns { present: false } when the policy file is absent inside the root", () => {
    const policyPath = join(tmpRoot, "missing.json");
    const canonicalRoot = resolveCanonicalRoot(tmpRoot);
    const result = loadPolicyForDecision(policyPath, canonicalRoot);
    expect("error" in result).toBe(false);
    if (!("error" in result)) {
      expect(result.policySource.present).toBe(false);
      expect(result.policySource.sha256).toBeNull();
      expect(result.config).toEqual({});
    }
  });

  it("returns the parsed config with signature 'absent' for an unsigned policy file", () => {
    const policyPath = join(tmpRoot, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: 2 }), "utf8");
    const canonicalRoot = resolveCanonicalRoot(tmpRoot);
    const result = loadPolicyForDecision(policyPath, canonicalRoot);
    expect("error" in result).toBe(false);
    if (!("error" in result)) {
      expect(result.policySource.present).toBe(true);
      expect(result.policySource.signature).toBe("absent");
      expect(result.config.maxConcurrency).toBe(2);
    }
  });

  it("returns the parsed config with signature 'verified' for a correctly signed file", () => {
    const policyPath = join(tmpRoot, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: 3 }), "utf8");
    signPolicyFile(policyPath, resolveCanonicalRoot(tmpRoot));
    const canonicalRoot = resolveCanonicalRoot(tmpRoot);
    const result = loadPolicyForDecision(policyPath, canonicalRoot);
    expect("error" in result).toBe(false);
    if (!("error" in result)) {
      expect(result.policySource.signature).toBe("verified");
      expect(result.config.maxConcurrency).toBe(3);
    }
  });

  it("returns policy_signature_invalid when a signed file is tampered with after signing", () => {
    const policyPath = join(tmpRoot, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: 1 }), "utf8");
    signPolicyFile(policyPath, resolveCanonicalRoot(tmpRoot));
    // Tamper
    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: 99 }), "utf8");
    const canonicalRoot = resolveCanonicalRoot(tmpRoot);
    const result = loadPolicyForDecision(policyPath, canonicalRoot);
    expect("error" in result).toBe(true);
    if ("error" in result) {
      expect(result.code).toBe("policy_signature_invalid");
    }
  });

  it("returns policy_malformed for a file containing invalid JSON", () => {
    const policyPath = join(tmpRoot, "policy.json");
    writeFileSync(policyPath, "{ not: json }", "utf8");
    const canonicalRoot = resolveCanonicalRoot(tmpRoot);
    const result = loadPolicyForDecision(policyPath, canonicalRoot);
    expect("error" in result).toBe(true);
    if ("error" in result) {
      expect(result.code).toBe("policy_malformed");
    }
  });

  it("policySource.sha256 is a 64-hex-char string when the file is present", () => {
    const policyPath = join(tmpRoot, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: 1 }), "utf8");
    const canonicalRoot = resolveCanonicalRoot(tmpRoot);
    const result = loadPolicyForDecision(policyPath, canonicalRoot);
    expect("error" in result).toBe(false);
    if (!("error" in result)) {
      expect(result.policySource.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});

// ─── CS-03: PolicyDecision contains projectIdentity + policySource ────────────

describe("CS-03 — PolicyDecision authority fields", () => {
  it("evaluatePolicyWithConfig populates projectIdentity in the returned decision", () => {
    const policyPath = join(tmpRoot, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: 2 }), "utf8");
    const canonicalRoot = resolveCanonicalRoot(tmpRoot);
    const policyResult = loadPolicyForDecision(policyPath, canonicalRoot);
    expect("error" in policyResult).toBe(false);
    if ("error" in policyResult) return;

    const projectIdentity = { name: "test-project", canonicalRoot };
    const decision = evaluatePolicyWithConfig(minPlan(), policyResult.config, undefined, {
      projectIdentity,
      policySource: policyResult.policySource,
    });

    expect(decision.projectIdentity).toEqual({ name: "test-project", canonicalRoot });
  });

  it("evaluatePolicyWithConfig populates policySource in the returned decision", () => {
    const policyPath = join(tmpRoot, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: 2 }), "utf8");
    const canonicalRoot = resolveCanonicalRoot(tmpRoot);
    const policyResult = loadPolicyForDecision(policyPath, canonicalRoot);
    expect("error" in policyResult).toBe(false);
    if ("error" in policyResult) return;

    const decision = evaluatePolicyWithConfig(minPlan(), policyResult.config, undefined, {
      projectIdentity: { name: "p", canonicalRoot },
      policySource: policyResult.policySource,
    });

    expect(decision.policySource.present).toBe(true);
    expect(decision.policySource.signature).toBe("absent");
    expect(decision.policySource.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

// ─── CS-04: executor "auto" is never stored ───────────────────────────────────

describe("CS-04 — executor 'auto' is never stored in PolicyDecision", () => {
  it("executor defaults to 'claude' when no override is given", () => {
    const decision = evaluatePolicyWithConfig(minPlan(), {}, undefined);
    expect(decision.executor).toBe("claude");
    expect(decision.executor).not.toBe("auto");
  });

  it("an invalid executor in the policy file is dropped by sanitizePolicyConfig → decision resolves to 'claude'", () => {
    // Policy-file route: sanitizePolicyConfig drops the invalid field;
    // loadPolicyForDecision → evaluatePolicyWithConfig sees config.executor === undefined,
    // so rawExecutor = "auto" → resolves to "claude".
    const policyPath = join(tmpRoot, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ executor: "gpt4" }), "utf8");
    const policyResult = loadPolicyForDecision(policyPath, tmpRoot);
    expect("error" in policyResult).toBe(false);
    if ("error" in policyResult) return;
    // Field must be dropped (sanitizePolicyConfig)
    expect(policyResult.config.executor).toBeUndefined();
    const decision = evaluatePolicyWithConfig(minPlan(), policyResult.config, undefined, {
      projectIdentity: { name: "t", canonicalRoot: tmpRoot },
      policySource: policyResult.policySource,
    });
    expect(decision.executor).toBe("claude");
    expect(decision.executor).not.toBe("auto");
  });

  it("a raw invalid executor bypassing sanitizePolicyConfig causes evaluatePolicyWithConfig to throw (F-10 guard)", () => {
    // Direct-call route: bypassing sanitizePolicyConfig and injecting an invalid
    // executor directly into evaluatePolicyWithConfig hits the explicit throw (F-10).
    expect(() =>
      evaluatePolicyWithConfig(minPlan(), { executor: "gpt4" as never }, undefined)
    ).toThrow("unrecognized executor value");
  });

  it("'omnigent' executor is preserved when a valid omnigent override is in config", () => {
    const decision = evaluatePolicyWithConfig(minPlan(), { executor: "omnigent" }, undefined);
    expect(decision.executor).toBe("omnigent");
  });
});

// ─── CS-04: NodePolicy.harness is MANDATORY on every node ────────────────────

describe("CS-04 — NodePolicy.harness is mandatory (always set to DEFAULT_HARNESS or explicit)", () => {
  it("every node in the decision has a non-empty harness field", () => {
    const plan = minPlan({
      nodes: [
        { id: "n1", name: "R", description: "x", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 300 },
        { id: "n2", name: "I", description: "x", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 500 },
      ],
    });
    const decision = evaluatePolicyWithConfig(plan, {}, undefined);
    for (const [id, np] of Object.entries(decision.nodes)) {
      expect(np.harness, `node ${id} must have harness`).toBeTruthy();
      expect(typeof np.harness, `node ${id} harness must be string`).toBe("string");
    }
  });

  it("L1 and L2 nodes get DEFAULT_HARNESS ('" + DEFAULT_HARNESS + "') when no harness override is configured", () => {
    const decision = evaluatePolicyWithConfig(minPlan(), {}, undefined);
    for (const np of Object.values(decision.nodes)) {
      expect(np.harness).toBe(DEFAULT_HARNESS);
    }
  });
});

// ─── CS-04: NodePolicy.provider and modelId are MANDATORY ────────────────────

describe("CS-04 — NodePolicy.provider and modelId are mandatory", () => {
  it("every node in the decision has a provider field (null for anthropic-native)", () => {
    const plan = minPlan({
      nodes: [
        { id: "n1", name: "R", description: "x", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 300 },
        { id: "n2", name: "I", description: "x", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 500 },
      ],
    });
    const decision = evaluatePolicyWithConfig(plan, {}, undefined);
    for (const [id, np] of Object.entries(decision.nodes)) {
      // provider is present (not undefined); null is valid for anthropic-native
      expect(Object.prototype.hasOwnProperty.call(np, "provider"), `node ${id} must have provider key`).toBe(true);
    }
  });

  it("claude-harness nodes have provider: null (anthropic-native)", () => {
    const decision = evaluatePolicyWithConfig(minPlan(), {}, undefined);
    for (const [id, np] of Object.entries(decision.nodes)) {
      expect(np.provider, `node ${id} claude harness → null provider`).toBeNull();
    }
  });

  it("every node in the decision has a non-empty modelId field", () => {
    const plan = minPlan({
      nodes: [
        { id: "n1", name: "R", description: "x", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 300 },
        { id: "n2", name: "I", description: "x", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 500 },
      ],
    });
    const decision = evaluatePolicyWithConfig(plan, {}, undefined);
    for (const [id, np] of Object.entries(decision.nodes)) {
      expect(np.modelId, `node ${id} must have modelId`).toBeTruthy();
      expect(typeof np.modelId, `node ${id} modelId must be string`).toBe("string");
    }
  });
});

// ─── CS-04: providerEndpoints captured at decision time ──────────────────────

describe("CS-04 — providerEndpoints captured in PolicyDecision", () => {
  it("providerEndpoints is always present in the decision (empty object when no providers)", () => {
    const decision = evaluatePolicyWithConfig(minPlan(), {}, undefined);
    expect(decision.providerEndpoints).toBeDefined();
    expect(typeof decision.providerEndpoints).toBe("object");
  });
});
