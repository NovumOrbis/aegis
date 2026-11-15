/**
 * Aegis Provider Registry — v4.7 (design: private multi-provider design document)
 *
 * Declares the built-in model providers (anthropic, openai, deepseek, ollama,
 * custom) and the deterministic lookups used to resolve a harness/tier into a
 * concrete provider + model. `anthropic` is always available since it runs
 * through the existing `claude` CLI; every other provider's availability is
 * detected from environment state (API key env vars, or a local Ollama probe
 * supplied by the caller) — never from an LLM decision (P2).
 */

import { CANONICAL_DEFAULT_MODEL_IDS, CANONICAL_MODEL_PRICING } from "./model-intelligence/catalog.js";

// ─── Types ────────────────────────────────────────────────────────────────────

export type ApiCompatibility = "anthropic" | "openai-compat";

export type ModelTier = "opus" | "sonnet" | "haiku";

export interface ModelSpec {
  /** Provider-specific model id, e.g. "gpt-4o". */
  id: string;
  /** Normalized tier used for model selection across providers. */
  tier: ModelTier;
  inputCostPer1M: number;
  outputCostPer1M: number;
  contextWindow: number;
}

export interface ModelProvider {
  /** "anthropic" | "openai" | "deepseek" | "ollama" | "custom". */
  id: string;
  name: string;
  apiCompatibility: ApiCompatibility;
  baseUrl: string;
  /** Env var name holding the API key. Absent for keyless providers (Ollama). */
  authEnvVar?: string;
  models: ModelSpec[];
  /** Static declared availability; real-time detection is detectAvailableProviders(). */
  available: boolean;
}

// ─── Built-in providers ───────────────────────────────────────────────────────

export const PROVIDER_REGISTRY: Record<string, ModelProvider> = {
  anthropic: {
    id: "anthropic",
    name: "Anthropic",
    apiCompatibility: "anthropic",
    baseUrl: "",
    models: (["opus", "sonnet", "haiku"] as const).map((tier): ModelSpec => {
      // One source: ids and prices come from the static catalog, not a literal table.
      const id = CANONICAL_DEFAULT_MODEL_IDS[tier];
      const price = CANONICAL_MODEL_PRICING.find((p) => p.model === id);
      if (!price) throw new Error(`provider-registry: catalog has no pricing for ${id}`);
      return { id, tier, inputCostPer1M: price.inputCostPer1M, outputCostPer1M: price.outputCostPer1M, contextWindow: 200_000 };
    }),
    available: true,
  },
  openai: {
    id: "openai",
    name: "OpenAI",
    apiCompatibility: "openai-compat",
    baseUrl: "https://api.openai.com",
    authEnvVar: "OPENAI_API_KEY",
    models: [
      { id: "gpt-4o", tier: "opus", inputCostPer1M: 5.0, outputCostPer1M: 15.0, contextWindow: 128_000 },
      { id: "gpt-4o-mini", tier: "haiku", inputCostPer1M: 0.15, outputCostPer1M: 0.6, contextWindow: 128_000 },
      { id: "o3", tier: "opus", inputCostPer1M: 10.0, outputCostPer1M: 40.0, contextWindow: 200_000 },
    ],
    available: false,
  },
  deepseek: {
    id: "deepseek",
    name: "DeepSeek",
    apiCompatibility: "openai-compat",
    baseUrl: "https://api.deepseek.com",
    authEnvVar: "DEEPSEEK_API_KEY",
    models: [
      { id: "deepseek-chat", tier: "sonnet", inputCostPer1M: 0.27, outputCostPer1M: 1.1, contextWindow: 64_000 },
      { id: "deepseek-coder", tier: "sonnet", inputCostPer1M: 0.27, outputCostPer1M: 1.1, contextWindow: 64_000 },
    ],
    available: false,
  },
  ollama: {
    id: "ollama",
    name: "Ollama",
    apiCompatibility: "openai-compat",
    baseUrl: "http://localhost:11434",
    models: [
      { id: "llama3", tier: "sonnet", inputCostPer1M: 0, outputCostPer1M: 0, contextWindow: 8_000 },
      { id: "codellama", tier: "sonnet", inputCostPer1M: 0, outputCostPer1M: 0, contextWindow: 16_000 },
    ],
    available: false,
  },
  custom: {
    id: "custom",
    name: "Custom",
    apiCompatibility: "openai-compat",
    baseUrl: "",
    models: [],
    available: false,
  },
};

// ─── Lookups ──────────────────────────────────────────────────────────────────

/** Return the provider for an id, or null when the id is unknown. */
export function getProvider(id: string): ModelProvider | null {
  return PROVIDER_REGISTRY[id] ?? null;
}

/**
 * Deterministically detect which providers are usable right now (P2 — no LLM
 * involved). `anthropic` is always available (it runs through the `claude`
 * CLI, checked elsewhere via isExecutorAvailable). Keyed HTTP providers
 * (openai, deepseek, custom) are available iff their auth env var is set and
 * non-empty — no network probe (design §4: a wrong key surfaces as a per-node
 * execution error, not a startup failure). Ollama is local/keyless, so
 * `ollamaProbe` (when supplied) is consulted instead; omitted it defaults to
 * unavailable (no network call is made implicitly).
 */
export function detectAvailableProviders(
  env: Record<string, string | undefined> = process.env,
  opts: { ollamaAvailable?: boolean } = {}
): string[] {
  const available: string[] = ["anthropic"];
  for (const provider of Object.values(PROVIDER_REGISTRY)) {
    if (provider.id === "anthropic") continue;
    if (provider.id === "ollama") {
      if (opts.ollamaAvailable === true) available.push(provider.id);
      continue;
    }
    if (provider.authEnvVar && env[provider.authEnvVar] && env[provider.authEnvVar]!.length > 0) {
      available.push(provider.id);
    }
  }
  return available;
}

/** Resolve a normalized tier to a concrete ModelSpec for a given provider, or null. */
export function resolveModelForProvider(tier: ModelTier, providerId: string): ModelSpec | null {
  const provider = getProvider(providerId);
  if (!provider) return null;
  return provider.models.find((m) => m.tier === tier) ?? null;
}

/**
 * Map a harness id to its backing provider. "claude" → anthropic; any other
 * harness id is treated as a provider id directly (the v4.7 harness namespace
 * is provider ids for non-Claude harnesses). Unknown harness → null.
 */
export function getProviderForHarness(harnessId: string): ModelProvider | null {
  if (harnessId === "claude") return getProvider("anthropic");
  return getProvider(harnessId);
}
