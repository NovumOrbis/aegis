/**
 * Aegis Harness Registry — v4.2 (design §D.3)
 *
 * Declares each agent harness's strengths, the models it can drive, and its
 * relative cost weight, plus the rules for resolving a node's `harness_hint`
 * into a usable harness. `claude` is always available; every other harness is
 * usable only when an Omnigent backend is active (design §D.3, §15). An
 * unavailable hint never hard-fails — it logs a warning and falls back to
 * `claude`, so a single-harness install behaves exactly as before.
 */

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

/** Return the profile for a harness id, or null when the id is unknown. */
export function getHarnessProfile(id: string): HarnessProfile | null {
  return HARNESS_REGISTRY[id] ?? null;
}

/**
 * Is a harness usable right now? `claude` is always available; a known
 * non-`claude` harness is usable only when Omnigent is active. An unknown id is
 * never available.
 */
export function isHarnessAvailable(id: string, omnigentActive: boolean): boolean {
  const profile = getHarnessProfile(id);
  if (!profile) return false;
  // `available` marks the always-on path (claude); everything else needs Omnigent.
  return profile.available || omnigentActive;
}

function warn(reason: string): void {
  process.stderr.write(`[aegis] harness: ${reason}\n`);
}

/**
 * Resolve a `harness_hint` into a concrete harness, falling back to `claude`
 * with a warning when the hint is unavailable (design §D.3).
 *   - no hint                       → { claude, "default" }
 *   - hint available                → { hint, "hint" }
 *   - hint unknown / unavailable    → { claude, "fallback" } + warning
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
  if (!getHarnessProfile(hint)) {
    warn(`unknown harness "${hint}" — falling back to ${DEFAULT_HARNESS}`);
  } else {
    warn(`harness "${hint}" requires an active Omnigent backend — falling back to ${DEFAULT_HARNESS}`);
  }
  return { harness: DEFAULT_HARNESS, source: "fallback" };
}
