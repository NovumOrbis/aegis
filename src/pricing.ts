/**
 * Aegis Model Pricing — v4.2 (design: docs/design/token-tracking.md §3)
 *
 * One table turns measured token counts into a per-node USD cost. Cost is
 * always computed from the model that actually ran the node, so the
 * "cheap workers + expensive auditor" value proposition is provable in dollars.
 *
 * ⚠ PLACEHOLDER VALUES — confirm against current published pricing before
 * release (design T5). Values are USD per 1,000,000 tokens.
 */

export interface ModelPricing {
  model: string;            // concrete model id (or tier alias)
  inputCostPer1M: number;   // USD per 1M input tokens
  outputCostPer1M: number;  // USD per 1M output tokens
}

export const MODEL_PRICING: ModelPricing[] = [
  { model: "claude-opus-4-8",            inputCostPer1M: 15.0, outputCostPer1M: 75.0 },
  { model: "claude-sonnet-4-6",          inputCostPer1M:  3.0, outputCostPer1M: 15.0 },
  { model: "claude-haiku-4-5-20251001",  inputCostPer1M:  1.0, outputCostPer1M:  5.0 },
];

/** Tier aliases so a bare "opus"/"sonnet"/"haiku" prices identically to its id. */
const TIER_PRICING: Record<string, ModelPricing> = {
  opus:   { model: "opus",   inputCostPer1M: 15.0, outputCostPer1M: 75.0 },
  sonnet: { model: "sonnet", inputCostPer1M:  3.0, outputCostPer1M: 15.0 },
  haiku:  { model: "haiku",  inputCostPer1M:  1.0, outputCostPer1M:  5.0 },
};

const SONNET_DEFAULT = TIER_PRICING.sonnet!;

/**
 * Resolve pricing for a model: (1) exact id match → (2) substring tier match
 * (opus/sonnet/haiku) → (3) sonnet default. Never throws.
 */
export function pricingFor(model: string): ModelPricing {
  const exact = MODEL_PRICING.find(p => p.model === model);
  if (exact) return exact;
  const lower = (model ?? "").toLowerCase();
  if (lower.includes("opus")) return TIER_PRICING.opus!;
  if (lower.includes("haiku")) return TIER_PRICING.haiku!;
  if (lower.includes("sonnet")) return TIER_PRICING.sonnet!;
  return SONNET_DEFAULT;
}

/** cost = inputTokens/1M·inputPrice + outputTokens/1M·outputPrice. */
export function computeCost(inputTokens: number, outputTokens: number, model: string): number {
  const p = pricingFor(model);
  const inp = Math.max(0, inputTokens) / 1_000_000;
  const out = Math.max(0, outputTokens) / 1_000_000;
  return inp * p.inputCostPer1M + out * p.outputCostPer1M;
}
