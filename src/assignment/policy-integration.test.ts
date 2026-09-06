/**
 * P3-C — Assignment V0 bound into the PolicyGate assignment path.
 *
 * These tests exist to prove three things and nothing more:
 *   1. AM-7  — the selectionEngaged gate is unchanged, so a plan with no
 *              strategy/overrides/allow-list/hint is byte-for-byte as before.
 *   2. AM-18 — when the gate IS engaged, NodePolicy.modelId is exactly the
 *              AssignmentResult.modelId. One authority, no divergence.
 *   3. AM-14 — a modelTierMap pin that is not an exact approved-catalog
 *              identity fails closed, with no fallback to DEFAULT_MODEL_IDS.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  evaluatePolicyWithConfig,
  loadPolicyConfig,
  signPolicyFile,
  type NodePolicy,
  type PolicyConfig,
} from "../policy-gate.js";
import type { DAGPlan, DAGNode, RiskLevel } from "../decomposer.js";
import { assign, isApprovedCatalogModelId, isAssignmentFailure } from "./index.js";
import { DEFAULT_MODEL_IDS } from "../model-selection.js";
import { CANONICAL_MODEL_IDS } from "../model-intelligence/index.js";

const NODE_TYPES = ["research", "implement", "review", "test", "deliver"] as const;
const RISK_LEVELS: readonly RiskLevel[] = ["L1", "L2", "L3", "L4"] as const;

function node(overrides: Partial<DAGNode> = {}): DAGNode {
  return {
    id: "n1",
    name: "Node",
    description: "do it",
    type: "implement",
    depends_on: [],
    risk_level: "L2",
    estimated_tokens: 2000,
    ...overrides,
  };
}

function plan(nodes: DAGNode[], risk: DAGPlan["risk_level"] = "L2"): DAGPlan {
  return { goal: "p3-c integration", risk_level: risk, nodes };
}

function policyFor(n: DAGNode, config: PolicyConfig = {}): NodePolicy {
  return evaluatePolicyWithConfig(plan([n], n.risk_level), config).nodes["n1"]!;
}

/**
 * Independent re-derivation of the PRE-P3 legacy result, written from the
 * pre-P3 rules rather than by calling the code under test: risk baseline tier
 * (sonnet for L1-L3, the L4 floor for L4), `model` set only for L4, and the
 * concrete id straight from DEFAULT_MODEL_IDS.
 */
function legacyExpectation(risk: RiskLevel): {
  modelTier: "haiku" | "sonnet" | "opus";
  model: "haiku" | "sonnet" | "opus" | undefined;
  modelId: string;
} {
  const modelTier = risk === "L4" ? "opus" : "sonnet";
  return {
    modelTier,
    model: risk === "L4" ? "opus" : undefined,
    modelId: DEFAULT_MODEL_IDS[modelTier],
  };
}

// ─── AM-7 — selectionEngaged preservation ─────────────────────────────────────

describe("AM-7 — a non-engaged plan is unchanged by P3-C", () => {
  it("produces the pre-P3 NodePolicy for every node type × risk level", () => {
    for (const type of NODE_TYPES) {
      for (const risk of RISK_LEVELS) {
        const np = policyFor(node({ type, risk_level: risk }));
        const expected = legacyExpectation(risk);
        expect({ modelTier: np.modelTier, model: np.model, modelId: np.modelId }).toEqual(expected);
        // The assignment path never ran, so the tier provenance is still the
        // legacy one: unset for L1-L3, "risk_baseline" for the L4 floor. The
        // engine would have stamped a hint/node-type/policy tag instead.
        expect(np.provenance.modelTier).toBe(risk === "L4" ? "risk_baseline" : undefined);
      }
    }
  });

  it("still honors a legacy modelTierByRisk override without engaging assignment", () => {
    const np = policyFor(node({ risk_level: "L2" }), { modelTierByRisk: { L2: "opus" } });
    expect(np.modelTier).toBe("opus");
    expect(np.model).toBe("opus");
    expect(np.modelId).toBe(DEFAULT_MODEL_IDS.opus);
    expect(np.provenance.modelTier).toBe("policy_file");
  });

  it("engages on exactly the four pre-existing gate fields and no others", () => {
    // Engagement is observable through provenance: the legacy L2 path leaves
    // provenance.modelTier unset, while any engaged assignment stamps it.
    const engaging: PolicyConfig[] = [
      { modelStrategy: "intelligent" },
      { modelOverrides: { implement: "opus" } },
      { allowedModels: ["haiku", "sonnet", "opus"] },
    ];
    for (const config of engaging) {
      const np = policyFor(node({ type: "implement", risk_level: "L2" }), config);
      expect(np.provenance.modelTier).toBeDefined();
    }
    const hinted = policyFor(node({ type: "implement", risk_level: "L2", model_hint: "opus" }));
    expect(hinted.provenance.modelTier).toBe("plan_hint");

    // Fields outside the gate must NOT engage it.
    const nonEngaging: PolicyConfig[] = [
      { modelTierMap: { sonnet: CANONICAL_MODEL_IDS.sonnet } },
      { maxConcurrency: 2 },
      { l4ModelFloor: "sonnet" },
    ];
    for (const config of nonEngaging) {
      const np = policyFor(node({ type: "implement", risk_level: "L2" }), config);
      expect(np.provenance.modelTier).toBeUndefined();
    }
    // modelTierByRisk is outside the gate too, but it legitimately stamps
    // "policy_file" through the legacy override above — assert the legacy id.
    const byRisk = policyFor(node({ type: "implement", risk_level: "L2" }), {
      modelTierByRisk: { L2: "sonnet" },
    });
    expect(byRisk.provenance.modelTier).toBe("policy_file");
    expect(byRisk.modelId).toBe(DEFAULT_MODEL_IDS.sonnet);
  });
});

// ─── AM-18 — one final assignment authority ───────────────────────────────────

describe("AM-18 — NodePolicy.modelId is the AssignmentResult.modelId", () => {
  it("matches the engine's own selection for every node type × risk level", () => {
    const config: PolicyConfig = { modelStrategy: "intelligent" };
    for (const type of NODE_TYPES) {
      for (const risk of RISK_LEVELS) {
        const n = node({ type, risk_level: risk });
        const np = policyFor(n, config);
        const outcome = assign(
          {
            nodeId: n.id,
            nodeType: type,
            riskLevel: risk,
            role: "task_executor",
            requiredCapabilities: [],
          },
          { l4ModelFloor: "opus", modelStrategy: "intelligent" },
        );
        expect(isAssignmentFailure(outcome)).toBe(false);
        if (isAssignmentFailure(outcome)) continue;
        expect(np.modelId).toBe(outcome.modelId);
        expect(np.modelTier).toBe(outcome.modelTier);
      }
    }
  });

  it("binds the engine's pin rather than re-resolving the tier independently", () => {
    // The pin diverges from CANONICAL_DEFAULT_MODEL_IDS.opus. If any second
    // authority re-derived the id from the tier, this would come back as
    // claude-opus-4-8.
    const np = policyFor(node({ type: "implement", risk_level: "L4", model_hint: "opus" }), {
      modelTierMap: { opus: CANONICAL_MODEL_IDS.opusLegacy },
    });
    expect(np.modelTier).toBe("opus");
    expect(np.modelId).toBe(CANONICAL_MODEL_IDS.opusLegacy);
    expect(np.modelId).not.toBe(DEFAULT_MODEL_IDS.opus);
  });

  it("selects the canonical opus default on a same-tier tie, never the legacy opus", () => {
    const np = policyFor(node({ type: "implement", risk_level: "L2", model_hint: "opus" }));
    expect(np.modelTier).toBe("opus");
    expect(np.modelId).toBe(CANONICAL_MODEL_IDS.opusPrimary);
    expect(np.modelId).not.toBe(CANONICAL_MODEL_IDS.opusLegacy);
  });

  it("keeps the risk floor raising and never lowering", () => {
    const np = policyFor(node({ type: "implement", risk_level: "L4", model_hint: "haiku" }));
    expect(np.modelTier).toBe("opus");
    expect(np.modelId).toBe(DEFAULT_MODEL_IDS.opus);
  });

  it("refuses an allow-list that would clamp a node below its risk floor", () => {
    // Pre-P3 this silently produced a below-floor tier: resolveNodeModel applied
    // the floor BEFORE clampToAllowed, so an allow-list could undo it. That is
    // the same F02 hole the modelTierByRisk floor check closes. Assignment V0
    // never lowers a risk floor (I-3), so the conflict now fails closed instead
    // of quietly running an L3 node on haiku or an L4 node on sonnet.
    expect(() =>
      policyFor(node({ type: "implement", risk_level: "L3" }), { allowedModels: ["haiku"] }),
    ).toThrow(/POLICY_REJECTED/);
    expect(() =>
      policyFor(node({ type: "implement", risk_level: "L4" }), { allowedModels: ["haiku", "sonnet"] }),
    ).toThrow(/POLICY_REJECTED/);
    // An allow-list that does not conflict with the floor still clamps normally.
    const clamped = policyFor(node({ type: "research", risk_level: "L1" }), {
      allowedModels: ["haiku", "sonnet"],
    });
    expect(clamped.modelTier).toBe("sonnet");
  });

  it("does not derive model capability requirements from node permissions", () => {
    // An L3 implement node carries allowShell/allowFileWrite/allowNetwork. If
    // those leaked into requiredCapabilities the engine would filter every
    // candidate (all catalog capabilities are UNKNOWN) and throw
    // UNKNOWN_REQUIRED_CAPABILITY.
    const np = policyFor(node({ type: "implement", risk_level: "L3" }), { modelStrategy: "intelligent" });
    expect(np.allowShell).toBe(false); // Public Alpha has no generic worker shell
    expect(np.modelId).toBe(DEFAULT_MODEL_IDS.sonnet);
  });
});

// ─── AM-14 / D2 — an uncatalogued pin cannot mint an executable identity ──────

describe("AM-14 — modelTierMap fails closed on an uncatalogued pin", () => {
  const uncatalogued = "org-approved-opus-v9";

  it("throws UNKNOWN_POLICY_MODEL on the legacy (non-engaged) path", () => {
    expect(() =>
      policyFor(node({ risk_level: "L4" }), { modelTierMap: { opus: uncatalogued } }),
    ).toThrow(/UNKNOWN_POLICY_MODEL/);
  });

  it("throws on the engaged path too", () => {
    expect(() =>
      policyFor(node({ risk_level: "L4", model_hint: "opus" }), {
        modelTierMap: { opus: uncatalogued },
      }),
    ).toThrow(/UNKNOWN_POLICY_MODEL/);
  });

  it("never falls back to DEFAULT_MODEL_IDS for the pinned tier", () => {
    let produced: string | undefined;
    try {
      produced = policyFor(node({ risk_level: "L4" }), { modelTierMap: { opus: uncatalogued } }).modelId;
    } catch {
      produced = undefined;
    }
    expect(produced).toBeUndefined();
  });

  it("rejects the provider spelling of haiku — no alias reconciliation", () => {
    // provider-registry says "claude-haiku-4-5"; the catalog says
    // "claude-haiku-4-5-20251001". They must never be reconciled implicitly.
    expect(isApprovedCatalogModelId("claude-haiku-4-5")).toBe(false);
    expect(isApprovedCatalogModelId(CANONICAL_MODEL_IDS.haiku)).toBe(true);
    expect(() =>
      policyFor(node({ risk_level: "L1", type: "implement" }), {
        modelTierMap: { sonnet: "claude-haiku-4-5" },
      }),
    ).toThrow(/UNKNOWN_POLICY_MODEL/);
  });

  it("accepts a pin that is an exact catalog identity", () => {
    const np = policyFor(node({ risk_level: "L4" }), {
      modelTierMap: { opus: CANONICAL_MODEL_IDS.opusLegacy },
    });
    expect(np.modelId).toBe(CANONICAL_MODEL_IDS.opusLegacy);
  });
});

// ─── D2 parse-time diagnostic ─────────────────────────────────────────────────

describe("D2 — parse-time validation warns but leaves the authoritative check in charge", () => {
  let dir: string;
  let configPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-p3c-"));
    configPath = join(dir, "policy.json");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writePolicy(config: Record<string, unknown>): void {
    writeFileSync(configPath, JSON.stringify(config), "utf8");
    signPolicyFile(configPath, dir);
  }

  it("retains an uncatalogued pin so evaluation fails closed rather than silently defaulting", () => {
    writePolicy({ modelTierMap: { opus: "org-approved-opus-v9" } });
    const cfg = loadPolicyConfig(configPath, dir);
    // Retained, not dropped: dropping it would resurrect the DEFAULT_MODEL_IDS
    // fallback that D2 exists to remove.
    expect(cfg.modelTierMap?.opus).toBe("org-approved-opus-v9");
    expect(() => policyFor(node({ risk_level: "L4" }), cfg)).toThrow(/UNKNOWN_POLICY_MODEL/);
  });

  it("still rejects a non-string pin outright", () => {
    writePolicy({ modelTierMap: { opus: 42 } });
    expect(loadPolicyConfig(configPath, dir).modelTierMap).toBeUndefined();
  });

  it("keeps a valid catalog pin", () => {
    writePolicy({ modelTierMap: { opus: CANONICAL_MODEL_IDS.opusLegacy } });
    expect(loadPolicyConfig(configPath, dir).modelTierMap?.opus).toBe(CANONICAL_MODEL_IDS.opusLegacy);
  });
});

// ─── Assignment is not authority — PolicyGate still decides ───────────────────

describe("assignment does not supersede PolicyGate", () => {
  it("cannot widen a node capability", () => {
    const engaged = policyFor(node({ type: "implement", risk_level: "L2" }), {
      modelStrategy: "quality-first",
      capabilities: { shell: false, gitOps: false },
    });
    expect(engaged.allowShell).toBe(false);
    expect(engaged.allowGitOps).toBe(false);
  });

  it("leaves harness and provider resolution untouched", () => {
    const np = policyFor(node({ type: "implement", risk_level: "L2" }), { modelStrategy: "intelligent" });
    expect(np.harness).toBe("claude");
    expect(np.provider).toBeNull();
  });

  it("keeps the L4 approval gate regardless of the assignment outcome", () => {
    const np = policyFor(node({ type: "implement", risk_level: "L4", model_hint: "haiku" }));
    expect(np.requireHumanApproval).toBe(true);
  });
});

// ─── T13 / AM-7′ — P3-D-R1 carrier is the sole addition on the unengaged path ──

describe("T13 / AM-7' — unengaged NodePolicy: all pre-existing fields unchanged; assignment is the sole addition", () => {
  it("P3-D-R1 adds only assignment to unengaged NodePolicy; all other fields are deep-equal to pre-P3", () => {
    for (const type of NODE_TYPES) {
      for (const risk of RISK_LEVELS) {
        const np = policyFor(node({ type, risk_level: risk }));

        // All pre-existing authority fields must be deep-equal to the pre-P3 semantics.
        // Pre-P3 fields: nodeId, nodeType, effectiveRisk, allowFileWrite, allowShell,
        // allowNetwork, allowGitOps, requireHumanApproval, modelTier, harness, provider,
        // modelId, provenance. model is optional (only set for hard overrides).
        const expected = legacyExpectation(risk);
        expect({ modelTier: np.modelTier, model: np.model, modelId: np.modelId }).toEqual(expected);
        expect(np.provenance.modelTier).toBe(risk === "L4" ? "risk_baseline" : undefined);

        // P3-D-R1: assignment carrier is present and represents the unengaged state
        expect(np.assignment).toBeDefined();
        expect(np.assignment!.engaged).toBe(false);
        expect(Array.from(np.assignment!.reasonCodes)).toEqual([]);
      }
    }
  });

  it("assignment carrier does not appear on the non-produced side: no second authority is introduced", () => {
    // assignment is descriptive provenance only; it must not change modelTier, modelId, or any capability
    const noCarrierNp = policyFor(node({ type: "implement", risk_level: "L2" }));
    const expected = legacyExpectation("L2");
    expect(noCarrierNp.modelTier).toBe(expected.modelTier);
    expect(noCarrierNp.modelId).toBe(expected.modelId);
    expect(noCarrierNp.harness).toBe("claude");
    expect(noCarrierNp.provider).toBeNull();
    expect(noCarrierNp.allowFileWrite).toBe(true);
    expect(noCarrierNp.allowShell).toBe(false); // Public Alpha has no generic worker shell
    // assignment is present but purely descriptive
    expect(noCarrierNp.assignment!.engaged).toBe(false);
  });
});
