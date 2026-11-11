/**
 * Aegis Harness Registry — v4.2 (design §D.3), extended v4.7 (design:
 * private multi-provider design document)
 *
 * Declares each agent harness's strengths, the models it can drive, and its
 * relative cost weight, plus the rules for resolving a node's `harness_hint`
 * into a usable harness. `claude` is always available; the legacy Omnigent
 * harnesses (codex/opencode/gemini) are usable only when an Omnigent backend
 * is active (design §D.3, §15). As of v4.7, a harness id that names a
 * multi-provider backend (openai/deepseek/ollama/custom) is also recognized —
 * resolved through `provider-registry.ts` and gated on `detectAvailableProviders`
 * rather than Omnigent. An unavailable hint never hard-fails — it logs a
 * warning and falls back to `claude`, so a single-harness install behaves
 * exactly as before.
 */

import {
  getProviderForHarness,
  detectAvailableProviders,
} from "./provider-registry.js";
import {
  makeClaudeCliExecutor,
  type AgentExecutor,
} from "./subagent-bridge.js";
import { makeOpenAICompatExecutor } from "./openai-executor.js";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface HarnessProfile {
  id: string;
  /** Task domains this harness is good at, e.g. ["frontend", "rapid-prototyping"]. */
  strengths: string[];
  /** Models this harness can drive (empty until the backend is wired up). */
  availableModels: string[];
  /** Relative cost weight applied on top of ModelPricing. */
  costMultiplier: number;
  /** Static availability: true for the always-present `claude` path, false for
   * backends that require Omnigent to be activated. */
  available: boolean;
}

/** Where a resolved harness came from. */
export type HarnessSource = "hint" | "fallback" | "default";

export interface HarnessResolution {
  harness: string;
  source: HarnessSource;
}

// ─── Registry ─────────────────────────────────────────────────────────────────

export const HARNESS_REGISTRY: Record<string, HarnessProfile> = {
  claude: {
    id: "claude",
    strengths: ["reasoning", "code", "audit"],
    availableModels: ["opus", "sonnet", "haiku"],
    costMultiplier: 1.0,
    available: true,
  },
  codex: {
    id: "codex",
    strengths: ["rapid-prototyping"],
    availableModels: [],
    costMultiplier: 1.0,
    available: false,
  },
  opencode: {
    id: "opencode",
    strengths: [],
    availableModels: [],
    costMultiplier: 1.0,
    available: false,
  },
  gemini: {
    id: "gemini",
    strengths: ["frontend"],
    availableModels: [],
    costMultiplier: 1.0,
    available: false,
  },
};

/** The backward-compatible default harness used when no hint is given. */
export const DEFAULT_HARNESS = "claude";

// ─── Lookups ──────────────────────────────────────────────────────────────────

/**
 * Return the profile for a harness id. A `HARNESS_REGISTRY` entry wins;
 * otherwise (v4.7) an id that maps to a non-anthropic provider via
 * `getProviderForHarness` is synthesized into a profile on the fly — its
 * `availableModels` are the provider's normalized tiers and its `available`
 * flag comes from `detectAvailableProviders` (env-based, deterministic, P2).
 * Unknown ids return null.
 */
export function getHarnessProfile(id: string): HarnessProfile | null {
  const known = HARNESS_REGISTRY[id];
  if (known) return known;
  const provider = getProviderForHarness(id);
  if (!provider || provider.id === "anthropic") return null;
  return {
    id: provider.id,
    strengths: [],
    availableModels: Array.from(new Set(provider.models.map((m) => m.tier))) as string[],
    costMultiplier: 1.0,
    available: detectAvailableProviders().includes(provider.id),
  };
}

/**
 * Is a harness usable right now? `claude` is always available; a known
 * legacy non-`claude` harness (codex/opencode/gemini) is usable only when
 * Omnigent is active; a multi-provider harness (openai/deepseek/ollama/custom)
 * is usable when its provider is detected available. An unknown id is never
 * available.
 */
export function isHarnessAvailable(id: string, omnigentActive: boolean): boolean {
  const profile = getHarnessProfile(id);
  if (!profile) return false;
  if (HARNESS_REGISTRY[id]) {
    // `available` marks the always-on path (claude); everything else needs Omnigent.
    return profile.available || omnigentActive;
  }
  // Provider-backed harness: availability is provider detection, not Omnigent.
  return profile.available;
}

function warn(reason: string): void {
  process.stderr.write(`[aegis] harness: ${reason}\n`);
}

/**
 * Resolve a `harness_hint` into a concrete harness, falling back to `claude`
 * with a warning when the hint is unavailable (design §D.3, extended §multi-provider).
 *   - no hint                       → { claude, "default" }
 *   - hint available                → { hint, "hint" }
 *   - hint unknown                  → { claude, "fallback" } + "unknown harness" warning
 *   - legacy harness, no Omnigent   → { claude, "fallback" } + "Omnigent" warning
 *   - provider harness, unavailable → { claude, "fallback" } + "provider" warning
 */
export function resolveHarnessWithFallback(
  hint: string | undefined,
  omnigentActive: boolean
): HarnessResolution {
  if (hint === undefined || hint.length === 0) {
    return { harness: DEFAULT_HARNESS, source: "default" };
  }
  if (isHarnessAvailable(hint, omnigentActive)) {
    return { harness: hint, source: "hint" };
  }
  const profile = getHarnessProfile(hint);
  if (!profile) {
    warn(`unknown harness "${hint}" — falling back to ${DEFAULT_HARNESS}`);
  } else if (HARNESS_REGISTRY[hint]) {
    warn(`harness "${hint}" requires an active Omnigent backend — falling back to ${DEFAULT_HARNESS}`);
  } else {
    warn(`harness "${hint}" requires its provider to be configured (missing API key or unreachable) — falling back to ${DEFAULT_HARNESS}`);
  }
  return { harness: DEFAULT_HARNESS, source: "fallback" };
}

/**
 * Build the `AgentExecutor` that actually drives a node for the given harness (CS-04 §4).
 *
 * `claude` → the existing `claude -p` CLI executor.
 * Any other harness → OpenAI-compatible HTTP executor using the endpoint
 * captured in the `PolicyDecision` at decision time.
 *
 * The `endpoint` parameter carries `{ baseUrl, apiKeyEnv }` from
 * `decision.providerEndpoints[provider]`. The API key is still read from
 * `process.env[endpoint.apiKeyEnv]` at invocation — the *secret* lives in
 * the environment; the *name of the variable* and the *destination host* are
 * now captured at decision time (CS-04 §4), not re-read from policy at execution time.
 */
export async function getExecutorForHarness(
  harnessId: string,
  model: string,
  endpoint: { baseUrl: string; apiKeyEnv: string } | null
): Promise<AgentExecutor> {
  if (harnessId === "claude") {
    return makeClaudeCliExecutor();
  }
  const provider = getProviderForHarness(harnessId);
  if (!provider) {
    throw new Error(`harness-registry: no provider found for harness "${harnessId}"`);
  }
  // CS-04 §4: endpoint is always from the decision, never re-read from policy
  const baseUrl = endpoint?.baseUrl ?? provider.baseUrl;
  const apiKeyEnv = endpoint?.apiKeyEnv ?? provider.authEnvVar ?? "";
  const apiKey = apiKeyEnv ? process.env[apiKeyEnv] ?? "" : "";
  return makeOpenAICompatExecutor({ baseUrl, apiKey, model });
}
