/**
 * Static Model Catalog — compile-time constant (P2).
 *
 * This module is the SINGLE AUTHORITATIVE SOURCE for the four P2-owned facts:
 *   DEFAULT_MODEL_IDS  — tier → default model id
 *   MODEL_RANK         — tier → ordinal rank (haiku < sonnet < opus)
 *   NODE_TYPE_TIER     — node type → fallback tier
 *   MODEL_PRICING      — model id → cost per 1M tokens
 *
 * The three legacy modules (model-selection.ts, model-tiering.ts, pricing.ts)
 * are thin compatibility shims that re-export canonical projections from here.
 * They must not define independent literal copies of these facts.
 *
 * Provenance:
 *   model ids / tiers / ranks sourced from: DEFAULT_MODEL_IDS (model-selection.ts:15),
 *     MODEL_RANK (model-tiering.ts:29), NODE_TYPE_TIER (model-tiering.ts:18) as of
 *     candidate B (2394448). No market-data refresh performed.
 *   pricing sourced from: MODEL_PRICING (pricing.ts:29), verified 2026-06-24
 *     against published Anthropic pricing.
 *   runtimeClasses: "claude" sourced from harness-registry.ts:54,84 —
 *     the only approved Alpha runtime class.
 *
 * Discipline: no runtime configuration path, no network fetch, no adoption logic.
 * Changing catalog data is a source change + review (P2 behavior-preserving rule).
 *
 * Market-data refresh (stale model ids / prices) is a SEPARATE data review
 * (pre-Alpha publication), not part of this structural commit.
 */

import { createHash } from "node:crypto";
import { UNKNOWN } from "./types.js";
import type { ModelRecord, StaticModelCatalog, ModelIntelligenceSource, CatalogIdentity } from "./types.js";
import type { ModelTier } from "./types.js";

// ─── Identity constants ────────────────────────────────────────────────────────

export const CATALOG_ID = "aegis-alpha-static-catalog" as const;
export const CATALOG_VERSION = "1.0.0" as const;

/**
 * Date this catalog snapshot was reconciled against Aegis source facts.
 * Exposed as the public V0 `verifiedOn` identity field.
 */
export const CATALOG_SOURCE_VERIFIED_ON = "2026-08-15" as const;

/**
 * Date the costPer1M values were verified against published Anthropic pricing.
 * Provenance: pricing.ts:9-10 "Verified 2026-06-24 against published Anthropic pricing."
 */
export const PRICING_EXTERNAL_VERIFIED_ON = "2026-06-24" as const;

// ─── Canonical P2 facts ────────────────────────────────────────────────────────
//
// These are the SINGLE authoritative definitions. The legacy compatibility
// shims in model-selection.ts, model-tiering.ts, and pricing.ts derive from
// these — they do not maintain independent copies.

/** Canonical owners for every concrete model identity in the static catalog. */
export const CANONICAL_MODEL_IDS = Object.freeze({
  haiku: "claude-haiku-4-5-20251001",
  sonnet: "claude-sonnet-4-6",
  opusPrimary: "claude-opus-4-8",
  opusLegacy: "claude-opus-4-6",
} as const);

/**
 * Canonical tier → default model id mapping.
 * Legacy consumers: DEFAULT_MODEL_IDS in model-selection.ts.
 * The primary opus identity is the tier default; the legacy opus identity is
 * a second catalog record but is NOT the tier default.
 */
export const CANONICAL_DEFAULT_MODEL_IDS: Readonly<Record<ModelTier, string>> = Object.freeze({
  haiku: CANONICAL_MODEL_IDS.haiku,
  sonnet: CANONICAL_MODEL_IDS.sonnet,
  opus: CANONICAL_MODEL_IDS.opusPrimary,
} as const);

/**
 * Canonical tier ordinal rank. haiku < sonnet < opus.
 * Legacy consumers: MODEL_RANK in model-tiering.ts.
 */
export const CANONICAL_MODEL_RANK: Readonly<Record<string, number>> = Object.freeze({
  haiku: 1,
  sonnet: 2,
  opus: 3,
} as const);

/**
 * Canonical node-type → fallback tier mapping (design §D.2).
 * Legacy consumers: NODE_TYPE_TIER in model-tiering.ts.
 * This is the FALLBACK (step 4 of §D.4); not a P3 assignment mechanism.
 */
export const CANONICAL_NODE_TYPE_TIER: Readonly<Record<string, string>> = Object.freeze({
  research: "opus",
  plan: "opus",
  implement: "sonnet",
  test: "sonnet",
  deliver: "sonnet",
  review: "opus",
  audit: "opus",
} as const);

/**
 * Canonical substring tier inference for a model id or hint (opus > sonnet >
 * haiku precedence, case-insensitive). Returns undefined when no tier word is
 * present. dashboard-state, canvas-state and decomposer derive their local
 * fallbacks from this one helper instead of keeping private copies.
 */
export function inferModelTier(model: string | undefined | null): ModelTier | undefined {
  const l = (model ?? "").toLowerCase();
  if (l.includes("opus")) return "opus";
  if (l.includes("sonnet")) return "sonnet";
  if (l.includes("haiku")) return "haiku";
  return undefined;
}

// ─── Model records ────────────────────────────────────────────────────────────
//
// costPer1M values are the authoritative source; pricing.ts derives MODEL_PRICING
// as a compatibility projection from this data.
// tier values determine DEFAULT_MODEL_IDS and MODEL_RANK projections.
// All capability fields are UNKNOWN — no authoritative per-model data exists
// in the Alpha source base. Do not invent precision.

const _models: readonly ModelRecord[] = Object.freeze([
  Object.freeze<ModelRecord>({
    modelId: CANONICAL_MODEL_IDS.haiku,
    providerId: "anthropic",
    runtimeClasses: Object.freeze(["claude"] as const),
    tier: "haiku",
    costPer1M: Object.freeze({ input: 0.8, output: 4.0 }),
    capabilities: Object.freeze({}),
    independentReviewSuitable: UNKNOWN,
    longContext: UNKNOWN,
    latencyClass: UNKNOWN,
    knownLimitations: Object.freeze([] as const),
  }),
  Object.freeze<ModelRecord>({
    modelId: CANONICAL_MODEL_IDS.sonnet,
    providerId: "anthropic",
    runtimeClasses: Object.freeze(["claude"] as const),
    tier: "sonnet",
    costPer1M: Object.freeze({ input: 3.0, output: 15.0 }),
    capabilities: Object.freeze({}),
    independentReviewSuitable: UNKNOWN,
    longContext: UNKNOWN,
    latencyClass: UNKNOWN,
    knownLimitations: Object.freeze([] as const),
  }),
  Object.freeze<ModelRecord>({
    modelId: CANONICAL_MODEL_IDS.opusPrimary,
    providerId: "anthropic",
    runtimeClasses: Object.freeze(["claude"] as const),
    tier: "opus",
    costPer1M: Object.freeze({ input: 15.0, output: 75.0 }),
    capabilities: Object.freeze({}),
    independentReviewSuitable: UNKNOWN,
    longContext: UNKNOWN,
    latencyClass: UNKNOWN,
    knownLimitations: Object.freeze([] as const),
  }),
  Object.freeze<ModelRecord>({
    modelId: CANONICAL_MODEL_IDS.opusLegacy,
    providerId: "anthropic",
    runtimeClasses: Object.freeze(["claude"] as const),
    tier: "opus",
    costPer1M: Object.freeze({ input: 15.0, output: 75.0 }),
    capabilities: Object.freeze({}),
    independentReviewSuitable: UNKNOWN,
    longContext: UNKNOWN,
    latencyClass: UNKNOWN,
    knownLimitations: Object.freeze([] as const),
  }),
] as const);

/** Historical compatibility order, expressed only with canonical identities. */
const HISTORICAL_MODEL_PRICING_ORDER = [
  CANONICAL_MODEL_IDS.opusPrimary,
  CANONICAL_MODEL_IDS.opusLegacy,
  CANONICAL_MODEL_IDS.sonnet,
  CANONICAL_MODEL_IDS.haiku,
] as const;

/**
 * Canonical MODEL_PRICING projection — derived from _models, not independently
 * authored. pricing.ts re-exports this as its MODEL_PRICING compatibility view.
 * Changing a model's costPer1M here necessarily changes what pricing.ts exports.
 */
export const CANONICAL_MODEL_PRICING: readonly Readonly<{
  model: string;
  inputCostPer1M: number;
  outputCostPer1M: number;
}>[] = Object.freeze(HISTORICAL_MODEL_PRICING_ORDER.map((modelId) => {
  const model = _models.find((candidate) => candidate.modelId === modelId);
  if (!model) throw new Error(`Missing canonical model record for ${modelId}`);
  return Object.freeze({
    model: model.modelId,
    inputCostPer1M: model.costPer1M.input,
    outputCostPer1M: model.costPer1M.output,
  });
}));

// ─── Canonical serialization & digest ─────────────────────────────────────────

/**
 * Deterministic code-unit string comparator — does NOT depend on locale or ICU
 * version. Used instead of localeCompare for canonical ordering.
 */
function codeUnitCompare(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Canonical JSON over catalog identity + models + P2 canonical projections.
 *
 * Deterministic: models sorted by modelId (code-unit), capability keys sorted
 * by code-unit, runtimeClasses sorted, knownLimitations sorted.
 *
 * The digest field is excluded from its own input.
 * The P2 canonical projections (defaultModelIds, modelRank, nodeTypeTier) are
 * included so a changed default mapping changes the digest.
 */
export function canonicalJson(
  catalogId: string,
  catalogVersion: string,
  verifiedOn: string,
  pricingExternalVerifiedOn: string,
  models: readonly ModelRecord[],
): string {
  const sortedModels = [...models].sort((a, b) => codeUnitCompare(a.modelId, b.modelId));
  const plain = sortedModels.map((m) => ({
    modelId: m.modelId,
    providerId: m.providerId,
    runtimeClasses: [...m.runtimeClasses].sort(codeUnitCompare),
    tier: m.tier,
    costPer1M: { input: m.costPer1M.input, output: m.costPer1M.output },
    capabilities: Object.fromEntries(
      Object.entries(m.capabilities).sort(([a], [b]) => codeUnitCompare(a, b)),
    ),
    independentReviewSuitable: m.independentReviewSuitable,
    longContext: m.longContext,
    latencyClass: m.latencyClass,
    knownLimitations: [...m.knownLimitations].sort(codeUnitCompare),
  }));

  // P2 canonical projections included in digest so changes to defaults/rank/
  // nodeTypeTier necessarily change the digest even without changing model records.
  const canonicalProjections = {
    defaultModelIds: Object.fromEntries(
      Object.entries(CANONICAL_DEFAULT_MODEL_IDS).sort(([a], [b]) => codeUnitCompare(a, b)),
    ),
    modelRank: Object.fromEntries(
      Object.entries(CANONICAL_MODEL_RANK).sort(([a], [b]) => codeUnitCompare(a, b)),
    ),
    nodeTypeTier: Object.fromEntries(
      Object.entries(CANONICAL_NODE_TYPE_TIER).sort(([a], [b]) => codeUnitCompare(a, b)),
    ),
  };

  return JSON.stringify({
    catalogId,
    catalogVersion,
    verifiedOn,
    pricingExternalVerifiedOn,
    models: plain,
    canonicalProjections,
  });
}

function computeDigest(models: readonly ModelRecord[]): string {
  const payload = canonicalJson(
    CATALOG_ID,
    CATALOG_VERSION,
    CATALOG_SOURCE_VERIFIED_ON,
    PRICING_EXTERNAL_VERIFIED_ON,
    models,
  );
  return createHash("sha256").update(payload).digest("hex");
}

// ─── Catalog (frozen at module load; no runtime configuration path) ───────────

const _digest = computeDigest(_models);

export const STATIC_MODEL_CATALOG: StaticModelCatalog = Object.freeze<StaticModelCatalog>({
  catalogId: CATALOG_ID,
  catalogVersion: CATALOG_VERSION,
  digest: _digest,
  verifiedOn: CATALOG_SOURCE_VERIFIED_ON,
  pricingExternalVerifiedOn: PRICING_EXTERNAL_VERIFIED_ON,
  models: _models,
});

// ─── ModelIntelligenceSource implementation ───────────────────────────────────

export const STATIC_CATALOG_SOURCE: ModelIntelligenceSource = Object.freeze<ModelIntelligenceSource>({
  identity(): CatalogIdentity {
    return {
      catalogId: STATIC_MODEL_CATALOG.catalogId,
      catalogVersion: STATIC_MODEL_CATALOG.catalogVersion,
      digest: STATIC_MODEL_CATALOG.digest,
      verifiedOn: STATIC_MODEL_CATALOG.verifiedOn,
      pricingExternalVerifiedOn: STATIC_MODEL_CATALOG.pricingExternalVerifiedOn,
    };
  },
  models(): readonly ModelRecord[] {
    return STATIC_MODEL_CATALOG.models;
  },
});
