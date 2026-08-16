/**
 * Tests for v4.2 model tiering & the §D.4 resolution precedence.
 */

import { describe, it, expect } from "vitest";
import {
  NODE_TYPE_TIER,
  MODEL_RANK,
  nodeTypeTier,
  enforceFloor,
  clampToAllowed,
  riskFloorTier,
  resolveNodeModel,
} from "./model-tiering.js";

// ─── nodeTypeTier ─────────────────────────────────────────────────────────────

describe("nodeTypeTier", () => {
  it("maps research/review to opus and implement/test/deliver to sonnet", () => {
    expect(nodeTypeTier("research")).toBe("opus");
    expect(nodeTypeTier("review")).toBe("opus");
    expect(nodeTypeTier("implement")).toBe("sonnet");
    expect(nodeTypeTier("test")).toBe("sonnet");
    expect(nodeTypeTier("deliver")).toBe("sonnet");
  });

  it("defaults an unknown node type to sonnet", () => {
    expect(nodeTypeTier("frobnicate")).toBe("sonnet");
  });

  it("MODEL_RANK orders haiku < sonnet < opus", () => {
    expect(MODEL_RANK.haiku).toBeLessThan(MODEL_RANK.sonnet!);
    expect(MODEL_RANK.sonnet).toBeLessThan(MODEL_RANK.opus!);
  });
});

// ─── P3-E: AM-20 rank authority consolidation ──────────────────────────────────

describe("P3-E: TIER_BY_RANK is derived from CANONICAL_MODEL_RANK", () => {
  it("biasNodeTypeTier cost-optimized: every tier biases down (bounded)", () => {
    expect(resolveNodeModel({ nodeType: "implement", riskLevel: "L1", strategy: "cost-optimized" }).model).toBe("haiku");
    expect(resolveNodeModel({ nodeType: "research", riskLevel: "L1", strategy: "cost-optimized" }).model).toBe("sonnet");
  });

  it("biasNodeTypeTier quality-first: every tier biases up (bounded)", () => {
    expect(resolveNodeModel({ nodeType: "implement", riskLevel: "L1", strategy: "quality-first" }).model).toBe("opus");
    expect(resolveNodeModel({ nodeType: "research", riskLevel: "L1", strategy: "quality-first" }).model).toBe("opus");
  });

  it("biasNodeTypeTier is unchanged for all 12 (tier × strategy) pairs", () => {
    const tiers = ["haiku", "sonnet", "opus"] as const;
    const strategies = ["intelligent", "cost-optimized", "quality-first", "fixed"] as const;
    const expected: Record<string, string> = {
      "haiku:intelligent": "haiku",
      "haiku:cost-optimized": "haiku",
      "haiku:quality-first": "sonnet",
      "haiku:fixed": "haiku",
      "sonnet:intelligent": "sonnet",
      "sonnet:cost-optimized": "haiku",
      "sonnet:quality-first": "opus",
      "sonnet:fixed": "sonnet",
      "opus:intelligent": "opus",
      "opus:cost-optimized": "sonnet",
      "opus:quality-first": "opus",
      "opus:fixed": "opus",
    };
    for (const tier of tiers) {
      for (const strategy of strategies) {
        const nodeType = tier === "opus" ? "research" : tier === "sonnet" ? "implement" : "deliver";
        const actual = resolveNodeModel({
          nodeType,
          riskLevel: "L1",
          strategy,
        });
        const key = `${nodeTypeTier(nodeType)}:${strategy}`;
        expect(actual.model).toBe(expected[key]);
      }
    }
  });
});

// ─── enforceFloor ─────────────────────────────────────────────────────────────

describe("enforceFloor", () => {
  it("raises a weaker suggestion to the floor", () => {
    expect(enforceFloor("haiku", "opus")).toBe("opus");
    expect(enforceFloor("haiku", "sonnet")).toBe("sonnet");
  });

  it("keeps a suggestion at or above the floor (honors stronger choices)", () => {
    expect(enforceFloor("opus", "sonnet")).toBe("opus");
    expect(enforceFloor("sonnet", "sonnet")).toBe("sonnet");
  });

  it("raises an unknown suggestion up to a known floor", () => {
    expect(enforceFloor("mystery", "sonnet")).toBe("sonnet");
  });

  it("leaves a known suggestion alone when the floor is unknown", () => {
    expect(enforceFloor("opus", "mystery")).toBe("opus");
  });
});

// ─── riskFloorTier ────────────────────────────────────────────────────────────

describe("riskFloorTier", () => {
  it("floors L4 at opus by default and L2/L3 at sonnet, L1 unbounded", () => {
    expect(riskFloorTier("L4")).toBe("opus");
    expect(riskFloorTier("L3")).toBe("sonnet");
    expect(riskFloorTier("L2")).toBe("sonnet");
    expect(riskFloorTier("L1")).toBe("haiku");
  });

  it("respects a relaxed L4 floor", () => {
    expect(riskFloorTier("L4", "sonnet")).toBe("sonnet");
  });

  it("fails closed for an unknown risk level", () => {
    expect(riskFloorTier("L9")).toBe("opus");
  });
});

// ─── clampToAllowed ───────────────────────────────────────────────────────────

describe("clampToAllowed", () => {
  it("returns the model unchanged when allowed or list empty", () => {
    expect(clampToAllowed("opus", ["opus", "sonnet"])).toBe("opus");
    expect(clampToAllowed("opus", [])).toBe("opus");
    expect(clampToAllowed("opus", undefined)).toBe("opus");
  });

  it("clamps to the nearest allowed model by rank", () => {
    expect(clampToAllowed("opus", ["haiku", "sonnet"])).toBe("sonnet");
    expect(clampToAllowed("haiku", ["sonnet", "opus"])).toBe("sonnet");
  });
});

// ─── resolveNodeModel — §D.4 precedence ───────────────────────────────────────

describe("resolveNodeModel — precedence", () => {
  it("user override wins (within the floor)", () => {
    const r = resolveNodeModel({ nodeType: "implement", riskLevel: "L2", userOverride: "opus", planHint: "haiku" });
    expect(r).toEqual({ model: "opus", source: "user" });
  });

  it("L4 floor forces opus over a haiku plan hint", () => {
    const r = resolveNodeModel({ nodeType: "implement", riskLevel: "L4", planHint: "haiku" });
    expect(r.model).toBe("opus");
    expect(r.source).toBe("policy"); // floor raised it
  });

  it("L4 floor forces opus even over a user haiku override", () => {
    const r = resolveNodeModel({ nodeType: "implement", riskLevel: "L4", userOverride: "haiku" });
    expect(r.model).toBe("opus");
    expect(r.source).toBe("policy");
  });

  it("uses the plan hint within bounds", () => {
    const r = resolveNodeModel({ nodeType: "implement", riskLevel: "L2", planHint: "sonnet" });
    expect(r).toEqual({ model: "sonnet", source: "plan_hint" });
  });

  it("honors an opus choice on an L1 node (floor never lowers)", () => {
    const r = resolveNodeModel({ nodeType: "implement", riskLevel: "L1", planHint: "opus" });
    expect(r).toEqual({ model: "opus", source: "plan_hint" });
  });

  it("falls back to the node-type default when no hint is present", () => {
    const r = resolveNodeModel({ nodeType: "implement", riskLevel: "L2" });
    expect(r).toEqual({ model: "sonnet", source: "node_type" });
  });

  it("node-type research defaults to opus", () => {
    const r = resolveNodeModel({ nodeType: "research", riskLevel: "L1" });
    expect(r).toEqual({ model: "opus", source: "node_type" });
  });

  it("falls to bridge default 'sonnet' for an unknown node type with no hint", () => {
    const r = resolveNodeModel({ nodeType: "frobnicate", riskLevel: "L1" });
    expect(r).toEqual({ model: "sonnet", source: "default" });
  });

  it("policy override beats the plan hint", () => {
    const r = resolveNodeModel({ nodeType: "implement", riskLevel: "L2", policyOverride: "opus", planHint: "haiku" });
    expect(r).toEqual({ model: "opus", source: "policy" });
  });

  it("fixed strategy ignores the plan hint and uses the node-type default", () => {
    const r = resolveNodeModel({ nodeType: "implement", riskLevel: "L2", planHint: "haiku", strategy: "fixed" });
    expect(r).toEqual({ model: "sonnet", source: "node_type" });
  });

  it("cost-optimized biases the node-type fallback cheaper (floored by risk)", () => {
    // implement node-type fallback is sonnet; cost-optimized → haiku, then L1 floor (haiku) keeps it.
    const r = resolveNodeModel({ nodeType: "implement", riskLevel: "L1", strategy: "cost-optimized" });
    expect(r.model).toBe("haiku");
  });

  it("quality-first biases the node-type fallback stronger", () => {
    const r = resolveNodeModel({ nodeType: "implement", riskLevel: "L1", strategy: "quality-first" });
    expect(r.model).toBe("opus");
  });

  it("allowedModels clamps a resolved model and marks the source policy", () => {
    const r = resolveNodeModel({ nodeType: "research", riskLevel: "L1", allowedModels: ["haiku", "sonnet"] });
    expect(r.model).toBe("sonnet"); // opus node-type default clamped down to nearest allowed
    expect(r.source).toBe("policy");
  });
});
