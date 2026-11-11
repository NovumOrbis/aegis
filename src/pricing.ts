/**
 * Aegis Model Pricing — v4.2 (design: private token-tracking design document §3),
 * extended v4.7 (design: private multi-provider design document) to be provider-aware.
 *
 * One table turns measured token counts into a per-node USD cost. Cost is
 * always computed from the model that actually ran the node, so the
 * "cheap workers + expensive auditor" value proposition is provable in dollars.
 *
 * Values are USD per 1,000,000 tokens, verified against published Anthropic
 * pricing on 2026-06-24. Re-confirm when adding or migrating model ids.
 *
 * As of v4.7, a non-anthropic `providerId` routes pricing through
 * `provider-registry.ts`'s own `ModelSpec.{input,output}CostPer1M` (each
 * provider declares its own published rates) instead of the Anthropic table
 * below — `pricingFor`/`computeCost` stay the single entry point either way.
 *
 * MODEL_PRICING is a canonical projection from src/model-intelligence/catalog.ts
 * — the single authoritative source for Anthropic model pricing data.
 * Do not add independent literal copies of model pricing here.
 */

import { getProvider, type ModelTier } from "./provider-registry.js";
import { CANONICAL_MODEL_PRICING } from "./model-intelligence/index.js";

export interface ModelPricing {
  model: string;            // concrete model id (or tier alias)
  inputCostPer1M: number;   // USD per 1M input tokens
  outputCostPer1M: number;  // USD per 1M output tokens
  /** Backing provider id (v4.7) when priced from provider-registry.ts, e.g. "deepseek". */
  providerId?: string;
}

/**
 * Compatibility re-export. Derived from CANONICAL_MODEL_PRICING in
 * src/model-intelligence/catalog.ts — the single authoritative source.
 * Changing catalog costPer1M values necessarily changes this export.
 *
 * Pricing verified 2026-06-24 against published Anthropic pricing.
 */
export const MODEL_PRICING: ModelPricing[] = CANONICAL_MODEL_PRICING.map((p) => ({
  model: p.model,
  inputCostPer1M: p.inputCostPer1M,
  outputCostPer1M: p.outputCostPer1M,
}));

/** Tier aliases so a bare "opus"/"sonnet"/"haiku" prices identically to its id. */
const TIER_PRICING: Record<string, ModelPricing> = {
  opus:   { model: "opus",   inputCostPer1M: 15.0, outputCostPer1M: 75.0 },
  sonnet: { model: "sonnet", inputCostPer1M:  3.0, outputCostPer1M: 15.0 },
  haiku:  { model: "haiku",  inputCostPer1M:  0.8, outputCostPer1M:  4.0 },
};

const SONNET_DEFAULT = TIER_PRICING.sonnet!;

function tierOf(model: string): ModelTier | undefined {
  const lower = (model ?? "").toLowerCase();
  if (lower.includes("opus")) return "opus";
  if (lower.includes("haiku")) return "haiku";
  if (lower.includes("sonnet")) return "sonnet";
  return undefined;
}

/**
 * Resolve pricing for a model, optionally scoped to a backing `providerId`
 * (v4.7): a non-anthropic provider prices from its own `provider-registry.ts`
 * rates — (1) exact model-id match within that provider → (2) tier match
 * within that provider → falls through to the anthropic table below when the
 * provider/model can't be resolved. With no `providerId` (or "anthropic"),
 * pricing is unchanged from before: (1) exact id match → (2) substring tier
 * match (opus/sonnet/haiku) → (3) sonnet default. Never throws.
 */
export function pricingFor(model: string, providerId?: string): ModelPricing {
  if (providerId && providerId !== "anthropic") {
    const provider = getProvider(providerId);
    if (provider) {
      const exact = provider.models.find((m) => m.id === model);
      if (exact) {
        return { model: exact.id, inputCostPer1M: exact.inputCostPer1M, outputCostPer1M: exact.outputCostPer1M, providerId };
      }
      const tier = tierOf(model);
      const byTier = tier ? provider.models.find((m) => m.tier === tier) : undefined;
      if (byTier) {
        return { model: byTier.id, inputCostPer1M: byTier.inputCostPer1M, outputCostPer1M: byTier.outputCostPer1M, providerId };
      }
    }
  }
  const exact = MODEL_PRICING.find(p => p.model === model);
  if (exact) return exact;
  const tier = tierOf(model);
  if (tier) return TIER_PRICING[tier]!;
  return SONNET_DEFAULT;
}

/** cost = inputTokens/1M·inputPrice + outputTokens/1M·outputPrice. */
export function computeCost(inputTokens: number, outputTokens: number, model: string, providerId?: string): number {
  const p = pricingFor(model, providerId);
  const inp = Math.max(0, inputTokens) / 1_000_000;
  const out = Math.max(0, outputTokens) / 1_000_000;
  return inp * p.inputCostPer1M + out * p.outputCostPer1M;
}
