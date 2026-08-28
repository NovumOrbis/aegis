/**
 * Aegis Model Tiering — v4.2 (design §D.2 / §D.4)
 *
 * The fixed node-type → tier table is the FALLBACK (step 4 of the §D.4
 * precedence) used when the Plan Agent gives no intelligent `model_hint`. The
 * primary mechanism is the per-task hint; this module owns the deterministic
 * resolution that layers user override → policy floor → plan hint → node-type
 * default → bridge default, and the rule that the risk floor only ever RAISES a
 * model, never lowers it (an L4 haiku hint becomes opus; an opus choice on an L1
 * node is honored).
 *
 * NODE_TYPE_TIER and MODEL_RANK are canonical projections from
 * src/model-intelligence/catalog.ts — the single authoritative source.
 * Do not add independent literal copies of these facts here.
 */

import {
  CANONICAL_NODE_TYPE_TIER,
  CANONICAL_MODEL_RANK,
} from "./model-intelligence/index.js";

// ─── Vocabulary ───────────────────────────────────────────────────────────────

export type ModelStrategy = "intelligent" | "cost-optimized" | "quality-first" | "fixed";

/**
 * Fallback tier by node type (design §D.2 — guidance, overridable per task).
 * Compatibility re-export derived from CANONICAL_NODE_TYPE_TIER in
 * src/model-intelligence/catalog.ts.
 */
export const NODE_TYPE_TIER: Record<string, string> = CANONICAL_NODE_TYPE_TIER as Record<string, string>;

/**
 * Ordinal rank used by enforceFloor / clamping (haiku < sonnet < opus).
 * Compatibility re-export derived from CANONICAL_MODEL_RANK in
 * src/model-intelligence/catalog.ts.
 */
export const MODEL_RANK: Record<string, number> = CANONICAL_MODEL_RANK as Record<string, number>;

const TIER_BY_RANK: Record<number, string> = Object.fromEntries(
  Object.entries(CANONICAL_MODEL_RANK).map(([tier, rank]) => [rank, tier]),
);

const CANONICAL_RANK_MIN = Math.min(...Object.values(CANONICAL_MODEL_RANK));
const CANONICAL_RANK_MAX = Math.max(...Object.values(CANONICAL_MODEL_RANK));

export const BRIDGE_DEFAULT_TIER = "sonnet";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function rankOf(model: string): number {
  return MODEL_RANK[model] ?? 0;
}

/** Fallback tier for a node type; unknown types default to sonnet. */
export function nodeTypeTier(nodeType: string): string {
  return NODE_TYPE_TIER[nodeType] ?? BRIDGE_DEFAULT_TIER;
}

/**
 * Risk floor: the minimum tier a node of this risk may run on. L1 has no
 * floor (haiku permitted); L2/L3 floor at sonnet; L4 floors at `l4Floor`
 * (default opus). Mirrors PolicyGate's risk tier floor (F02).
 */
export function riskFloorTier(riskLevel: string, l4Floor = "opus"): string {
  switch (riskLevel) {
    case "L4": return l4Floor;
    case "L3":
    case "L2": return "sonnet";
    case "L1": return "haiku";
    default:   return l4Floor; // fail closed — unknown risk floors high
  }
}

/**
 * Return whichever of `suggested` / `floor` is the stronger tier (the floor
 * RAISES, never lowers). An unknown `suggested` (rank 0) is always raised to a
 * known floor; an unknown `floor` leaves `suggested` untouched.
 */
export function enforceFloor(suggested: string, floor: string): string {
  return rankOf(suggested) >= rankOf(floor) ? suggested : floor;
}

/**
 * Clamp a model to the nearest entry in `allowed` (by rank, preferring the
 * stronger model on a tie). Returns the model unchanged when it is already
 * allowed or when `allowed` is empty.
 */
export function clampToAllowed(model: string, allowed?: string[]): string {
  if (!allowed || allowed.length === 0 || allowed.includes(model)) return model;
  const target = rankOf(model);
  let best = allowed[0]!;
  let bestDist = Infinity;
  for (const candidate of allowed) {
    const dist = Math.abs(rankOf(candidate) - target);
    // Closer wins; on a tie prefer the stronger (higher-rank) model.
    if (dist < bestDist || (dist === bestDist && rankOf(candidate) > rankOf(best))) {
      best = candidate;
      bestDist = dist;
    }
  }
  return best;
}

/** Apply a strategy bias to the node-type fallback tier (only the fallback step). */
function biasNodeTypeTier(tier: string, strategy: ModelStrategy): string {
  const r = rankOf(tier);
  if (r === 0) return tier;
  if (strategy === "cost-optimized") return TIER_BY_RANK[Math.max(CANONICAL_RANK_MIN, r - 1)]!;
  if (strategy === "quality-first") return TIER_BY_RANK[Math.min(CANONICAL_RANK_MAX, r + 1)]!;
  return tier; // intelligent / fixed — no bias
}

// ─── Resolution (design §D.4) ──────────────────────────────────────────────────

export type ModelSource = "user" | "policy" | "plan_hint" | "node_type" | "default";

export interface ResolveNodeModelOpts {
  nodeType: string;
  riskLevel: string;
  /** Explicit user override (CLI `--model`, or a user-set hint). Wins, but is still floored. */
  userOverride?: string | undefined;
  /** Policy `modelOverrides[nodeType]` pin. */
  policyOverride?: string | undefined;
  /** The Plan Agent's intelligent `model_hint`. Ignored under `fixed` strategy. */
  planHint?: string | undefined;
  strategy?: ModelStrategy;
  /** Concrete L4 floor tier; default "opus". */
  l4Floor?: string;
  /** Hard allow-list; a resolved model outside it is clamped to the nearest allowed. */
  allowedModels?: string[] | undefined;
  /**
   * Assignment V0 role default. It occupies the same fallback position as a
   * node-type default; it is not a second selector or a post-assignment
   * override. Used only by the pre-graph Spec/Plan profiles.
   */
  defaultTier?: string | undefined;
}

/**
 * Resolve a node's model through the full §D.4 precedence:
 *   1. user override  →  2. policy floor (raises, never lowers)
 *   →  3. plan hint    →  4. node-type default  →  5. bridge default ("sonnet")
 *
 * The floor and the allow-list are applied AFTER the precedence pick, so a
 * floor-raised or clamped result reports `source: "policy"`.
 */
export function resolveNodeModel(opts: ResolveNodeModelOpts): { model: string; source: ModelSource } {
  const strategy: ModelStrategy = opts.strategy ?? "intelligent";

  // Step 1–5: pick the suggested model by precedence (pre-floor).
  let suggested: string;
  let source: ModelSource;
  if (opts.userOverride) {
    suggested = opts.userOverride;
    source = "user";
  } else if (opts.policyOverride) {
    suggested = opts.policyOverride;
    source = "policy";
  } else if (strategy !== "fixed" && opts.planHint) {
    suggested = opts.planHint;
    source = "plan_hint";
  } else {
    const hasRoleDefault = opts.defaultTier !== undefined;
    const fallback = biasNodeTypeTier(
      opts.defaultTier ?? nodeTypeTier(opts.nodeType),
      strategy,
    );
    if (hasRoleDefault || NODE_TYPE_TIER[opts.nodeType] !== undefined) {
      suggested = fallback;
      source = "node_type";
    } else {
      suggested = BRIDGE_DEFAULT_TIER;
      source = "default";
    }
  }

  // Step 2 (applied last): the risk floor RAISES, never lowers.
  const floor = riskFloorTier(opts.riskLevel, opts.l4Floor ?? "opus");
  const floored = enforceFloor(suggested, floor);
  if (floored !== suggested) source = "policy";

  // Hard allow-list: clamp to the nearest permitted model.
  const clamped = clampToAllowed(floored, opts.allowedModels);
  if (clamped !== floored) source = "policy";

  return { model: clamped, source };
}
