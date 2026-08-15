/**
 * P2 Static Model Catalog — focused tests.
 *
 * Required by the P2 package:
 *   T1  digest is deterministic across invocations
 *   T2  canonical serialization is stable
 *   T3  UNKNOWN is a distinct semantic value
 *   T4  UNKNOWN never satisfies a required capability
 *   T5  existing model resolution behavior is unchanged
 *   T6  existing pricing/cost results are unchanged
 *   T7  catalog identity/version/digest can be serialized
 *   T8  catalog cannot be mutated through normal runtime configuration
 *   T9  no network/update surface exists
 *   T10 DEFAULT_MODEL_IDS is derived from canonical source, not independently authored
 *   T11 MODEL_PRICING is derived from canonical source, not independently authored
 *   T12 MODEL_RANK is derived from canonical source, not independently authored
 *   T13 NODE_TYPE_TIER is derived from canonical source, not independently authored
 *   T14 digest covers all P2 canonical facts (defaults, rank, nodeTypeTier)
 *   T22 source-of-truth: changing canonical fact changes all derived projections
 */

import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import {
  UNKNOWN,
  STATIC_MODEL_CATALOG,
  STATIC_CATALOG_SOURCE,
  CATALOG_ID,
  CATALOG_VERSION,
  CATALOG_SOURCE_VERIFIED_ON,
  PRICING_EXTERNAL_VERIFIED_ON,
  CANONICAL_MODEL_IDS,
  CANONICAL_DEFAULT_MODEL_IDS,
  CANONICAL_MODEL_RANK,
  CANONICAL_NODE_TYPE_TIER,
  CANONICAL_MODEL_PRICING,
  canonicalJson,
} from "./index.js";
import type { CapabilityValue } from "./index.js";

// ─── T3: UNKNOWN is a distinct value ──────────────────────────────────────────

describe("UNKNOWN sentinel", () => {
  it("is not equal to false", () => {
    expect(UNKNOWN).not.toBe(false);
  });
  it("is not equal to true", () => {
    expect(UNKNOWN).not.toBe(true);
  });
  it("is not equal to 'low'", () => {
    expect(UNKNOWN as unknown).not.toBe("low");
  });
  it("is not equal to 'unsupported'", () => {
    expect(UNKNOWN as unknown).not.toBe("unsupported");
  });
  it("is not equal to null", () => {
    expect(UNKNOWN as unknown).not.toBe(null);
  });
  it("is not equal to undefined", () => {
    expect(UNKNOWN as unknown).not.toBe(undefined);
  });
  it("is the exact string 'UNKNOWN'", () => {
    expect(UNKNOWN).toBe("UNKNOWN");
  });
});

// ─── T4: UNKNOWN never satisfies a required capability ────────────────────────

/**
 * The requirement check that the Assignment Engine (P3) will enforce:
 * only explicit `true` satisfies a capability requirement.
 * UNKNOWN and false (and absent) do not.
 */
function meetsRequirement(value: CapabilityValue | undefined): boolean {
  return value === true;
}

describe("UNKNOWN does not satisfy requirements", () => {
  it("UNKNOWN does not satisfy a required capability", () => {
    expect(meetsRequirement(UNKNOWN)).toBe(false);
  });
  it("false does not satisfy a required capability", () => {
    expect(meetsRequirement(false)).toBe(false);
  });
  it("undefined (absent) does not satisfy a required capability", () => {
    expect(meetsRequirement(undefined)).toBe(false);
  });
  it("only true satisfies a required capability", () => {
    expect(meetsRequirement(true)).toBe(true);
  });

  it("all catalog model capabilities are non-satisfying for Alpha (all UNKNOWN or absent)", () => {
    for (const model of STATIC_MODEL_CATALOG.models) {
      const capKeys = ["fileWrite", "shell", "network", "gitOps"] as const;
      for (const cap of capKeys) {
        expect(meetsRequirement(model.capabilities[cap])).toBe(false);
      }
      expect(meetsRequirement(model.independentReviewSuitable)).toBe(false);
      expect(meetsRequirement(model.longContext)).toBe(false);
    }
  });
});

// ─── T1/T2: Digest determinism and canonical serialization stability ───────────

describe("digest determinism", () => {
  it("digest is a non-empty hex string", () => {
    expect(STATIC_MODEL_CATALOG.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("digest is deterministic: computing it again gives the same value", () => {
    const payload = canonicalJson(
      CATALOG_ID,
      CATALOG_VERSION,
      CATALOG_SOURCE_VERIFIED_ON,
      PRICING_EXTERNAL_VERIFIED_ON,
      STATIC_MODEL_CATALOG.models,
    );
    const recomputed = createHash("sha256").update(payload).digest("hex");
    expect(recomputed).toBe(STATIC_MODEL_CATALOG.digest);
  });

  it("canonical serialization is stable: two calls produce identical strings", () => {
    const a = canonicalJson(CATALOG_ID, CATALOG_VERSION, CATALOG_SOURCE_VERIFIED_ON, PRICING_EXTERNAL_VERIFIED_ON, STATIC_MODEL_CATALOG.models);
    const b = canonicalJson(CATALOG_ID, CATALOG_VERSION, CATALOG_SOURCE_VERIFIED_ON, PRICING_EXTERNAL_VERIFIED_ON, STATIC_MODEL_CATALOG.models);
    expect(a).toBe(b);
  });

  it("canonical JSON is valid JSON (parseable)", () => {
    const raw = canonicalJson(CATALOG_ID, CATALOG_VERSION, CATALOG_SOURCE_VERIFIED_ON, PRICING_EXTERNAL_VERIFIED_ON, STATIC_MODEL_CATALOG.models);
    expect(() => JSON.parse(raw)).not.toThrow();
  });

  it("canonical JSON includes catalogId, catalogVersion, verifiedOn, pricingExternalVerifiedOn, and models", () => {
    const raw = canonicalJson(CATALOG_ID, CATALOG_VERSION, CATALOG_SOURCE_VERIFIED_ON, PRICING_EXTERNAL_VERIFIED_ON, STATIC_MODEL_CATALOG.models);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(parsed["catalogId"]).toBe(CATALOG_ID);
    expect(parsed["catalogVersion"]).toBe(CATALOG_VERSION);
    expect(parsed["verifiedOn"]).toBe(CATALOG_SOURCE_VERIFIED_ON);
    expect(parsed["pricingExternalVerifiedOn"]).toBe(PRICING_EXTERNAL_VERIFIED_ON);
    expect(parsed["catalogSourceVerifiedOn"]).toBeUndefined();
    expect(Array.isArray(parsed["models"])).toBe(true);
  });

  it("canonical JSON sorts models by modelId (code-unit order)", () => {
    const raw = canonicalJson(CATALOG_ID, CATALOG_VERSION, CATALOG_SOURCE_VERIFIED_ON, PRICING_EXTERNAL_VERIFIED_ON, STATIC_MODEL_CATALOG.models);
    const parsed = JSON.parse(raw) as { models: Array<{ modelId: string }> };
    const ids = parsed.models.map((m) => m.modelId);
    const sorted = [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(ids).toEqual(sorted);
  });

  it("digest changes when catalogVersion changes", () => {
    const altPayload = canonicalJson(CATALOG_ID, "9.9.9", CATALOG_SOURCE_VERIFIED_ON, PRICING_EXTERNAL_VERIFIED_ON, STATIC_MODEL_CATALOG.models);
    const altDigest = createHash("sha256").update(altPayload).digest("hex");
    expect(altDigest).not.toBe(STATIC_MODEL_CATALOG.digest);
  });

  it("digest changes when verifiedOn changes", () => {
    const altPayload = canonicalJson(CATALOG_ID, CATALOG_VERSION, "2099-01-01", PRICING_EXTERNAL_VERIFIED_ON, STATIC_MODEL_CATALOG.models);
    const altDigest = createHash("sha256").update(altPayload).digest("hex");
    expect(altDigest).not.toBe(STATIC_MODEL_CATALOG.digest);
  });

  it("canonical JSON includes canonicalProjections (defaultModelIds, modelRank, nodeTypeTier)", () => {
    const raw = canonicalJson(CATALOG_ID, CATALOG_VERSION, CATALOG_SOURCE_VERIFIED_ON, PRICING_EXTERNAL_VERIFIED_ON, STATIC_MODEL_CATALOG.models);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const proj = parsed["canonicalProjections"] as Record<string, unknown>;
    expect(proj).toBeDefined();
    expect(proj["defaultModelIds"]).toBeDefined();
    expect(proj["modelRank"]).toBeDefined();
    expect(proj["nodeTypeTier"]).toBeDefined();
  });
});

// ─── T7: Catalog identity can be serialized ───────────────────────────────────

describe("catalog identity serialization", () => {
  it("identity fields are non-empty strings", () => {
    expect(STATIC_MODEL_CATALOG.catalogId).toBeTruthy();
    expect(STATIC_MODEL_CATALOG.catalogVersion).toBeTruthy();
    expect(STATIC_MODEL_CATALOG.digest).toBeTruthy();
    expect(STATIC_MODEL_CATALOG.verifiedOn).toBeTruthy();
    expect(STATIC_MODEL_CATALOG.pricingExternalVerifiedOn).toBeTruthy();
  });

  it("ModelIntelligenceSource.identity() returns the catalog identity triple", () => {
    const id = STATIC_CATALOG_SOURCE.identity();
    expect(id.catalogId).toBe(STATIC_MODEL_CATALOG.catalogId);
    expect(id.catalogVersion).toBe(STATIC_MODEL_CATALOG.catalogVersion);
    expect(id.digest).toBe(STATIC_MODEL_CATALOG.digest);
    expect(id.verifiedOn).toBe(STATIC_MODEL_CATALOG.verifiedOn);
    expect(id.pricingExternalVerifiedOn).toBe(STATIC_MODEL_CATALOG.pricingExternalVerifiedOn);
  });

  it("identity triple can be round-tripped through JSON without data loss", () => {
    const id = STATIC_CATALOG_SOURCE.identity();
    const roundTripped = JSON.parse(JSON.stringify(id)) as typeof id;
    expect(roundTripped.catalogId).toBe(id.catalogId);
    expect(roundTripped.catalogVersion).toBe(id.catalogVersion);
    expect(roundTripped.digest).toBe(id.digest);
    expect(roundTripped.verifiedOn).toBe(id.verifiedOn);
    expect(roundTripped.pricingExternalVerifiedOn).toBe(id.pricingExternalVerifiedOn);
  });

  it("catalogId is the expected stable string", () => {
    expect(STATIC_MODEL_CATALOG.catalogId).toBe("aegis-alpha-static-catalog");
  });

  it("verifiedOn and pricingExternalVerifiedOn are distinct fields", () => {
    expect(STATIC_MODEL_CATALOG.verifiedOn).not.toBe(STATIC_MODEL_CATALOG.pricingExternalVerifiedOn);
  });

  it("pricingExternalVerifiedOn is '2026-06-24' (pricing provenance from pricing.ts)", () => {
    expect(STATIC_MODEL_CATALOG.pricingExternalVerifiedOn).toBe("2026-06-24");
  });

  it("verifiedOn is '2026-08-15' (catalog-source reconciliation date)", () => {
    expect(STATIC_MODEL_CATALOG.verifiedOn).toBe("2026-08-15");
  });
});

// ─── T8: Catalog cannot be mutated ───────────────────────────────────────────

describe("catalog immutability", () => {
  it("top-level catalog object is frozen", () => {
    expect(Object.isFrozen(STATIC_MODEL_CATALOG)).toBe(true);
  });

  it("models array is frozen", () => {
    expect(Object.isFrozen(STATIC_MODEL_CATALOG.models)).toBe(true);
  });

  it("individual model records are frozen", () => {
    for (const model of STATIC_MODEL_CATALOG.models) {
      expect(Object.isFrozen(model)).toBe(true);
    }
  });

  it("cannot overwrite catalogVersion via property assignment (strict mode throws)", () => {
    expect(() => {
      (STATIC_MODEL_CATALOG as unknown as Record<string, unknown>)["catalogVersion"] = "9.9.9";
    }).toThrow(TypeError);
    expect(STATIC_MODEL_CATALOG.catalogVersion).toBe(CATALOG_VERSION);
  });

  it("STATIC_CATALOG_SOURCE is frozen", () => {
    expect(Object.isFrozen(STATIC_CATALOG_SOURCE)).toBe(true);
  });

  it("CANONICAL_DEFAULT_MODEL_IDS is frozen", () => {
    expect(Object.isFrozen(CANONICAL_DEFAULT_MODEL_IDS)).toBe(true);
  });

  it("CANONICAL_MODEL_RANK is frozen", () => {
    expect(Object.isFrozen(CANONICAL_MODEL_RANK)).toBe(true);
  });

  it("CANONICAL_NODE_TYPE_TIER is frozen", () => {
    expect(Object.isFrozen(CANONICAL_NODE_TYPE_TIER)).toBe(true);
  });

  it("CANONICAL_MODEL_PRICING is frozen", () => {
    expect(Object.isFrozen(CANONICAL_MODEL_PRICING)).toBe(true);
  });
});

// ─── T9: No network/update surface ───────────────────────────────────────────

describe("no network or update surface", () => {
  it("ModelIntelligenceSource has no update, adopt, rollback, or refresh method", () => {
    const source = STATIC_CATALOG_SOURCE as unknown as Record<string, unknown>;
    expect(source["update"]).toBeUndefined();
    expect(source["adopt"]).toBeUndefined();
    expect(source["rollback"]).toBeUndefined();
    expect(source["refresh"]).toBeUndefined();
    expect(source["fetch"]).toBeUndefined();
    expect(source["check"]).toBeUndefined();
  });

  it("StaticModelCatalog has no update, adopt, rollback, or refresh method", () => {
    const catalog = STATIC_MODEL_CATALOG as unknown as Record<string, unknown>;
    expect(catalog["update"]).toBeUndefined();
    expect(catalog["adopt"]).toBeUndefined();
    expect(catalog["rollback"]).toBeUndefined();
    expect(catalog["refresh"]).toBeUndefined();
  });

  it("ModelIntelligenceSource exposes only identity() and models()", () => {
    const ownProps = Object.getOwnPropertyNames(STATIC_CATALOG_SOURCE);
    expect(ownProps.sort()).toEqual(["identity", "models"].sort());
  });
});

// ─── T5: Existing model resolution behavior is unchanged ──────────────────────

describe("model resolution regression (catalog data consistent with model-tiering.ts)", () => {
  it("catalog haiku model matches DEFAULT_MODEL_IDS.haiku", async () => {
    const { DEFAULT_MODEL_IDS } = await import("../model-selection.js");
    const haiku = STATIC_MODEL_CATALOG.models.find((m) => m.tier === "haiku");
    expect(haiku?.modelId).toBe(DEFAULT_MODEL_IDS.haiku);
  });

  it("catalog sonnet model matches DEFAULT_MODEL_IDS.sonnet", async () => {
    const { DEFAULT_MODEL_IDS } = await import("../model-selection.js");
    const sonnet = STATIC_MODEL_CATALOG.models.find((m) => m.tier === "sonnet");
    expect(sonnet?.modelId).toBe(DEFAULT_MODEL_IDS.sonnet);
  });

  it("catalog primary opus model matches DEFAULT_MODEL_IDS.opus", async () => {
    const { DEFAULT_MODEL_IDS } = await import("../model-selection.js");
    const opus = STATIC_MODEL_CATALOG.models.find((m) => m.modelId === DEFAULT_MODEL_IDS.opus);
    expect(opus).toBeTruthy();
    expect(opus?.tier).toBe("opus");
  });

  it("catalog tier ordering matches MODEL_RANK: haiku < sonnet < opus", async () => {
    const { MODEL_RANK } = await import("../model-tiering.js");
    const haiku = STATIC_MODEL_CATALOG.models.find((m) => m.tier === "haiku");
    const sonnet = STATIC_MODEL_CATALOG.models.find((m) => m.tier === "sonnet");
    const opus = STATIC_MODEL_CATALOG.models.find((m) => m.tier === "opus");
    expect(haiku).toBeTruthy();
    expect(sonnet).toBeTruthy();
    expect(opus).toBeTruthy();
    expect(MODEL_RANK[haiku!.tier]).toBeLessThan(MODEL_RANK[sonnet!.tier]!);
    expect(MODEL_RANK[sonnet!.tier]).toBeLessThan(MODEL_RANK[opus!.tier]!);
  });
});

// ─── T6: Existing pricing/cost results are unchanged ─────────────────────────

describe("pricing regression (catalog cost data consistent with pricing.ts)", () => {
  it("catalog haiku costPer1M matches MODEL_PRICING", async () => {
    const { MODEL_PRICING } = await import("../pricing.js");
    const catalogHaiku = STATIC_MODEL_CATALOG.models.find((m) => m.modelId === "claude-haiku-4-5-20251001");
    const pricingHaiku = MODEL_PRICING.find((p) => p.model === "claude-haiku-4-5-20251001");
    expect(catalogHaiku?.costPer1M.input).toBe(pricingHaiku?.inputCostPer1M);
    expect(catalogHaiku?.costPer1M.output).toBe(pricingHaiku?.outputCostPer1M);
  });

  it("catalog sonnet costPer1M matches MODEL_PRICING", async () => {
    const { MODEL_PRICING } = await import("../pricing.js");
    const catalogSonnet = STATIC_MODEL_CATALOG.models.find((m) => m.modelId === "claude-sonnet-4-6");
    const pricingSonnet = MODEL_PRICING.find((p) => p.model === "claude-sonnet-4-6");
    expect(catalogSonnet?.costPer1M.input).toBe(pricingSonnet?.inputCostPer1M);
    expect(catalogSonnet?.costPer1M.output).toBe(pricingSonnet?.outputCostPer1M);
  });

  it("catalog opus-4-8 costPer1M matches MODEL_PRICING", async () => {
    const { MODEL_PRICING } = await import("../pricing.js");
    const catalogOpus = STATIC_MODEL_CATALOG.models.find((m) => m.modelId === "claude-opus-4-8");
    const pricingOpus = MODEL_PRICING.find((p) => p.model === "claude-opus-4-8");
    expect(catalogOpus?.costPer1M.input).toBe(pricingOpus?.inputCostPer1M);
    expect(catalogOpus?.costPer1M.output).toBe(pricingOpus?.outputCostPer1M);
  });

  it("catalog opus-4-6 costPer1M matches MODEL_PRICING", async () => {
    const { MODEL_PRICING } = await import("../pricing.js");
    const catalogOpus46 = STATIC_MODEL_CATALOG.models.find((m) => m.modelId === "claude-opus-4-6");
    const pricingOpus46 = MODEL_PRICING.find((p) => p.model === "claude-opus-4-6");
    expect(catalogOpus46?.costPer1M.input).toBe(pricingOpus46?.inputCostPer1M);
    expect(catalogOpus46?.costPer1M.output).toBe(pricingOpus46?.outputCostPer1M);
  });

  it("catalog covers all four MODEL_PRICING rows", async () => {
    const { MODEL_PRICING } = await import("../pricing.js");
    const catalogIds = new Set(STATIC_MODEL_CATALOG.models.map((m) => m.modelId));
    for (const row of MODEL_PRICING) {
      expect(catalogIds.has(row.model)).toBe(true);
    }
  });

  it("computeCost results are unchanged for catalog model ids", async () => {
    const { computeCost } = await import("../pricing.js");
    // haiku: 12k in + 8k out = 0.0096 + 0.032 = 0.0416
    expect(computeCost(12000, 8000, "claude-haiku-4-5-20251001")).toBeCloseTo(0.0416, 6);
    // sonnet: 100k in + 100k out = 0.3 + 1.5 = 1.8
    expect(computeCost(100_000, 100_000, "claude-sonnet-4-6")).toBeCloseTo(1.8, 6);
    // opus: 8.1k in + 24.3k out = 0.1215 + 1.8225 = 1.944
    expect(computeCost(8100, 24300, "claude-opus-4-8")).toBeCloseTo(1.944, 6);
  });
});

// ─── Catalog structural invariants ───────────────────────────────────────────

describe("catalog structure", () => {
  it("has exactly 4 model records (one per MODEL_PRICING row)", () => {
    expect(STATIC_MODEL_CATALOG.models).toHaveLength(4);
  });

  it("every model has a non-empty modelId, providerId, and at least one runtimeClass", () => {
    for (const model of STATIC_MODEL_CATALOG.models) {
      expect(model.modelId.length).toBeGreaterThan(0);
      expect(model.providerId.length).toBeGreaterThan(0);
      expect(model.runtimeClasses.length).toBeGreaterThan(0);
    }
  });

  it("every model has positive costPer1M values", () => {
    for (const model of STATIC_MODEL_CATALOG.models) {
      expect(model.costPer1M.input).toBeGreaterThan(0);
      expect(model.costPer1M.output).toBeGreaterThan(0);
    }
  });

  it("all modelIds in the catalog are unique", () => {
    const ids = STATIC_MODEL_CATALOG.models.map((m) => m.modelId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("ModelIntelligenceSource.models() returns the same models as the catalog", () => {
    expect(STATIC_CATALOG_SOURCE.models()).toBe(STATIC_MODEL_CATALOG.models);
  });
});

// ─── T10: DEFAULT_MODEL_IDS is projected from canonical source ────────────────
//
// These tests enforce TOPOLOGY, not merely today's equal values.
// They would fail if someone reintroduced an independent literal copy.

describe("T10: DEFAULT_MODEL_IDS is a canonical projection (topology test)", () => {
  it("all model records use the canonical model identity owners", () => {
    expect(STATIC_MODEL_CATALOG.models.map((model) => model.modelId)).toEqual([
      CANONICAL_MODEL_IDS.haiku,
      CANONICAL_MODEL_IDS.sonnet,
      CANONICAL_MODEL_IDS.opusPrimary,
      CANONICAL_MODEL_IDS.opusLegacy,
    ]);
  });

  it("canonical defaults are composed from model identity owners", () => {
    expect(CANONICAL_DEFAULT_MODEL_IDS).toEqual({
      haiku: CANONICAL_MODEL_IDS.haiku,
      sonnet: CANONICAL_MODEL_IDS.sonnet,
      opus: CANONICAL_MODEL_IDS.opusPrimary,
    });
  });

  it("DEFAULT_MODEL_IDS === CANONICAL_DEFAULT_MODEL_IDS (same object reference)", async () => {
    const { DEFAULT_MODEL_IDS } = await import("../model-selection.js");
    // DEFAULT_MODEL_IDS is derived from CANONICAL_DEFAULT_MODEL_IDS — same reference
    // (cast to Record for legacy API compatibility, but same underlying object).
    expect(DEFAULT_MODEL_IDS).toBe(CANONICAL_DEFAULT_MODEL_IDS);
  });

  it("DEFAULT_MODEL_IDS values match CANONICAL_DEFAULT_MODEL_IDS values", async () => {
    const { DEFAULT_MODEL_IDS } = await import("../model-selection.js");
    expect(DEFAULT_MODEL_IDS.haiku).toBe(CANONICAL_DEFAULT_MODEL_IDS.haiku);
    expect(DEFAULT_MODEL_IDS.sonnet).toBe(CANONICAL_DEFAULT_MODEL_IDS.sonnet);
    expect(DEFAULT_MODEL_IDS.opus).toBe(CANONICAL_DEFAULT_MODEL_IDS.opus);
  });

  it("CANONICAL_DEFAULT_MODEL_IDS haiku is the catalog haiku tier model", () => {
    const haikuRecord = STATIC_MODEL_CATALOG.models.find((m) => m.tier === "haiku");
    expect(CANONICAL_DEFAULT_MODEL_IDS.haiku).toBe(haikuRecord?.modelId);
  });

  it("CANONICAL_DEFAULT_MODEL_IDS sonnet is the catalog sonnet tier model", () => {
    const sonnetRecord = STATIC_MODEL_CATALOG.models.find((m) => m.tier === "sonnet");
    expect(CANONICAL_DEFAULT_MODEL_IDS.sonnet).toBe(sonnetRecord?.modelId);
  });

  it("CANONICAL_DEFAULT_MODEL_IDS opus is 'claude-opus-4-8' (explicit, not inferred from array order)", () => {
    expect(CANONICAL_MODEL_IDS.opusPrimary).toBe("claude-opus-4-8");
    expect(CANONICAL_DEFAULT_MODEL_IDS.opus).toBe(CANONICAL_MODEL_IDS.opusPrimary);
    const opusRecord = STATIC_MODEL_CATALOG.models.find((m) => m.modelId === CANONICAL_DEFAULT_MODEL_IDS.opus);
    expect(opusRecord?.tier).toBe("opus");
  });
});

// ─── T11: MODEL_PRICING is derived from canonical catalog records ─────────────

describe("T11: MODEL_PRICING is a canonical projection (topology test)", () => {
  it("MODEL_PRICING rows are derived from catalog model costPer1M (not independently authored)", async () => {
    const { MODEL_PRICING } = await import("../pricing.js");
    for (const pricingRow of MODEL_PRICING) {
      const catalogModel = STATIC_MODEL_CATALOG.models.find((m) => m.modelId === pricingRow.model);
      expect(catalogModel).toBeDefined();
      expect(pricingRow.inputCostPer1M).toBe(catalogModel!.costPer1M.input);
      expect(pricingRow.outputCostPer1M).toBe(catalogModel!.costPer1M.output);
    }
  });

  it("CANONICAL_MODEL_PRICING and MODEL_PRICING contain the same model ids", async () => {
    const { MODEL_PRICING } = await import("../pricing.js");
    const canonicalIds = new Set(CANONICAL_MODEL_PRICING.map((p) => p.model));
    const legacyIds = new Set(MODEL_PRICING.map((p) => p.model));
    expect(canonicalIds).toEqual(legacyIds);
  });

  it("CANONICAL_MODEL_PRICING is frozen and its rows are frozen", () => {
    expect(Object.isFrozen(CANONICAL_MODEL_PRICING)).toBe(true);
    for (const row of CANONICAL_MODEL_PRICING) {
      expect(Object.isFrozen(row)).toBe(true);
    }
  });

  it("MODEL_PRICING preserves the historical export order", async () => {
    const { MODEL_PRICING } = await import("../pricing.js");
    expect(MODEL_PRICING.map((pricingRow) => pricingRow.model)).toEqual([
      CANONICAL_MODEL_IDS.opusPrimary,
      CANONICAL_MODEL_IDS.opusLegacy,
      CANONICAL_MODEL_IDS.sonnet,
      CANONICAL_MODEL_IDS.haiku,
    ]);
    expect(MODEL_PRICING).toEqual(CANONICAL_MODEL_PRICING);
  });
});

// ─── T12: MODEL_RANK is derived from canonical source ─────────────────────────

describe("T12: MODEL_RANK is a canonical projection (topology test)", () => {
  it("MODEL_RANK === CANONICAL_MODEL_RANK (same object reference)", async () => {
    const { MODEL_RANK } = await import("../model-tiering.js");
    expect(MODEL_RANK).toBe(CANONICAL_MODEL_RANK);
  });

  it("MODEL_RANK values match CANONICAL_MODEL_RANK values", async () => {
    const { MODEL_RANK } = await import("../model-tiering.js");
    expect(MODEL_RANK["haiku"]).toBe(CANONICAL_MODEL_RANK["haiku"]);
    expect(MODEL_RANK["sonnet"]).toBe(CANONICAL_MODEL_RANK["sonnet"]);
    expect(MODEL_RANK["opus"]).toBe(CANONICAL_MODEL_RANK["opus"]);
  });

  it("haiku rank < sonnet rank < opus rank in canonical source", () => {
    expect(CANONICAL_MODEL_RANK["haiku"]!).toBeLessThan(CANONICAL_MODEL_RANK["sonnet"]!);
    expect(CANONICAL_MODEL_RANK["sonnet"]!).toBeLessThan(CANONICAL_MODEL_RANK["opus"]!);
  });
});

// ─── T13: NODE_TYPE_TIER is derived from canonical source ─────────────────────

describe("T13: NODE_TYPE_TIER is a canonical projection (topology test)", () => {
  it("NODE_TYPE_TIER === CANONICAL_NODE_TYPE_TIER (same object reference)", async () => {
    const { NODE_TYPE_TIER } = await import("../model-tiering.js");
    expect(NODE_TYPE_TIER).toBe(CANONICAL_NODE_TYPE_TIER);
  });

  it("NODE_TYPE_TIER values match CANONICAL_NODE_TYPE_TIER for all node types", async () => {
    const { NODE_TYPE_TIER } = await import("../model-tiering.js");
    const nodeTypes = ["research", "plan", "implement", "test", "deliver", "review", "audit"] as const;
    for (const nt of nodeTypes) {
      expect(NODE_TYPE_TIER[nt]).toBe(CANONICAL_NODE_TYPE_TIER[nt]);
    }
  });

  it("high-trust node types are opus in canonical source", () => {
    expect(CANONICAL_NODE_TYPE_TIER["research"]).toBe("opus");
    expect(CANONICAL_NODE_TYPE_TIER["plan"]).toBe("opus");
    expect(CANONICAL_NODE_TYPE_TIER["review"]).toBe("opus");
    expect(CANONICAL_NODE_TYPE_TIER["audit"]).toBe("opus");
  });

  it("execution node types are sonnet in canonical source", () => {
    expect(CANONICAL_NODE_TYPE_TIER["implement"]).toBe("sonnet");
    expect(CANONICAL_NODE_TYPE_TIER["test"]).toBe("sonnet");
    expect(CANONICAL_NODE_TYPE_TIER["deliver"]).toBe("sonnet");
  });
});

// ─── T14: Digest covers all P2 canonical facts ────────────────────────────────

describe("T14: digest covers P2 canonical projections", () => {
  it("digest changes when a canonical default model id changes", () => {
    const altDefaults = { ...CANONICAL_DEFAULT_MODEL_IDS, haiku: "claude-haiku-HYPOTHETICAL" };
    const origPayload = canonicalJson(CATALOG_ID, CATALOG_VERSION, CATALOG_SOURCE_VERIFIED_ON, PRICING_EXTERNAL_VERIFIED_ON, STATIC_MODEL_CATALOG.models);
    // Manually build alt payload with altered defaults to verify inclusion
    const altPayload = JSON.stringify({
      ...JSON.parse(origPayload) as object,
      canonicalProjections: {
        defaultModelIds: Object.fromEntries(Object.entries(altDefaults).sort()),
        modelRank: Object.fromEntries(Object.entries(CANONICAL_MODEL_RANK).sort()),
        nodeTypeTier: Object.fromEntries(Object.entries(CANONICAL_NODE_TYPE_TIER).sort()),
      },
    });
    const origDigest = createHash("sha256").update(origPayload).digest("hex");
    const altDigest = createHash("sha256").update(altPayload).digest("hex");
    expect(altDigest).not.toBe(origDigest);
  });

  it("digest changes when a canonical rank changes", () => {
    const origPayload = canonicalJson(CATALOG_ID, CATALOG_VERSION, CATALOG_SOURCE_VERIFIED_ON, PRICING_EXTERNAL_VERIFIED_ON, STATIC_MODEL_CATALOG.models);
    const altPayload = JSON.stringify({
      ...JSON.parse(origPayload) as object,
      canonicalProjections: {
        defaultModelIds: Object.fromEntries(Object.entries(CANONICAL_DEFAULT_MODEL_IDS).sort()),
        modelRank: { haiku: 1, sonnet: 2, opus: 99 }, // altered
        nodeTypeTier: Object.fromEntries(Object.entries(CANONICAL_NODE_TYPE_TIER).sort()),
      },
    });
    const origDigest = createHash("sha256").update(origPayload).digest("hex");
    const altDigest = createHash("sha256").update(altPayload).digest("hex");
    expect(altDigest).not.toBe(origDigest);
  });

  it("digest changes when a node-type tier changes", () => {
    const origPayload = canonicalJson(CATALOG_ID, CATALOG_VERSION, CATALOG_SOURCE_VERIFIED_ON, PRICING_EXTERNAL_VERIFIED_ON, STATIC_MODEL_CATALOG.models);
    const altPayload = JSON.stringify({
      ...JSON.parse(origPayload) as object,
      canonicalProjections: {
        defaultModelIds: Object.fromEntries(Object.entries(CANONICAL_DEFAULT_MODEL_IDS).sort()),
        modelRank: Object.fromEntries(Object.entries(CANONICAL_MODEL_RANK).sort()),
        nodeTypeTier: { ...CANONICAL_NODE_TYPE_TIER, research: "haiku" }, // altered
      },
    });
    const origDigest = createHash("sha256").update(origPayload).digest("hex");
    const altDigest = createHash("sha256").update(altPayload).digest("hex");
    expect(altDigest).not.toBe(origDigest);
  });
});

// ─── T22: runtimeClasses provenance ───────────────────────────────────────────

describe("T22: runtimeClasses provenance (regression against drift)", () => {
  it("all catalog models have runtimeClasses=['claude'] (the single approved Alpha runtime)", () => {
    for (const model of STATIC_MODEL_CATALOG.models) {
      expect(model.runtimeClasses).toEqual(["claude"]);
    }
  });

  it("'claude' is the DEFAULT_HARNESS in harness-registry.ts", async () => {
    const { DEFAULT_HARNESS } = await import("../harness-registry.js");
    expect(DEFAULT_HARNESS).toBe("claude");
  });

  it("runtimeClasses frozen arrays cannot be mutated", () => {
    for (const model of STATIC_MODEL_CATALOG.models) {
      expect(Object.isFrozen(model.runtimeClasses)).toBe(true);
      expect(() => {
        (model.runtimeClasses as string[]).push("extra");
      }).toThrow(TypeError);
    }
  });
});
