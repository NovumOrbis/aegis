/**
 * Aegis NodeExecutionPlan — v3.2 multi-agent intra-node execution (P2)
 *
 * Describes HOW a single DAG node runs internally: as one agent (today's
 * behavior), as N parallel slice-owners, as a refinement pipeline, or as an
 * adversarial debate. Strategy selection is **deterministic and layered**
 * (most-specific-wins), so it is fully auditable and a user annotation always
 * overrides the model's guess — no LLM call is made to pick a strategy (P2).
 */

import type { DAGNode, RiskLevel } from "./decomposer.js";
import { assertCapabilityEnabled } from "./capability-profile.js";

// ─── Strategy / role / merge vocab ────────────────────────────────────────────

/** How a single DAG node runs internally. */
export type IntraNodeStrategy =
  | "single"               // today's behavior: 1 sub-agent, 1 output
  | "parallel-split"       // N sub-agents own disjoint slices, run concurrently
  | "sequential-pipeline"  // N rounds, each refines the previous (drafter→reviser)
  | "debate"               // adversarial rounds (propose→critique→defend→synthesize)
  | "moa";                 // Mixture-of-Agents: N proposers on different models → aggregator (P6)

/** How multiple sub-agent outputs become the node's single output. */
export type MergeStrategy =
  | "concat"               // deterministic join of disjoint slices (no LLM)
  | "synthesize"           // a dedicated merge agent produces one coherent artifact
  | "vote";                // select the best of several candidates (judge picks)

/** Role a sub-agent plays inside a multi-round / debate / split plan. */
export type SubAgentRole =
  | "worker"               // parallel-split slice owner (or the lone single agent)
  | "drafter"              // produces the initial artifact
  | "critic"               // adversarially reviews the draft (P6: ≠ drafter model)
  | "reviser"              // incorporates critique (sequential-pipeline)
  | "synthesizer"          // merges all rounds/slices into the final output
  | "defender"             // debate: proposes and defends against the critic
  | "proposer";            // moa: one of N proposers attempting the task on a distinct model

/** How state passes from one round to the next in pipeline / debate. */
export type RoundHandoff =
  | "full_output"          // hand the full prior output forward (fits the budget)
  | "structured_summary"   // a compact summary + notes (safe default)
  | "diff_only";           // code-shaped artifacts: pass only the diff (opt-in)

/** One unit of intra-node work: a slice (parallel) or a round-role (sequential/debate). */
export interface SubTaskSpec {
  /** Stable id, e.g. "n3.a" (slice) or "n3.r2" (round). */
  subId: string;
  /** parallel-split: the disjoint file/path scope this sub-agent owns. `[]` = unrestricted. */
  scope: string[];
  role: SubAgentRole;
  /** The slice prompt or the round instruction. */
  description: string;
  /**
   * v4.2 intelligent selection (design §D.1): per-sub-task overrides of the
   * node's model/harness suggestion. Optional/additive — absent sub-tasks
   * inherit the node-level hint.
   */
  model_hint?: string;
  harness_hint?: string;
}

/** The complete plan for how one DAG node executes internally. */
export interface NodeExecutionPlan {
  strategy: IntraNodeStrategy;
  subTasks: SubTaskSpec[];
  /** 1 for single / parallel-split; ≥2 for sequential-pipeline / debate. */
  rounds: number;
  mergeStrategy: MergeStrategy;
  handoff: RoundHandoff;
  /** Concurrency WITHIN this node — capped by PolicyGate at execution time. */
  maxConcurrency: number;
  /** Total token budget across all sub-agents and rounds (from node.estimated_tokens). */
  tokenBudget: number;
}

// ─── Trigger thresholds (deterministic, P2) ───────────────────────────────────

/** A write-heavy implement node larger than this many tokens splits in parallel. */
export const SPLIT_TOKEN_THRESHOLD = 8000;

const RISK_ORDER: Record<RiskLevel, number> = { L1: 1, L2: 2, L3: 3, L4: 4 };

/** True when `level` is at least `min` on the L1<L2<L3<L4 scale. */
export function riskAtLeast(level: RiskLevel, min: RiskLevel): boolean {
  return (RISK_ORDER[level] ?? 0) >= (RISK_ORDER[min] ?? 0);
}

// ─── Strategy resolver ─────────────────────────────────────────────────────────

/**
 * Resolve the intra-node strategy for a node — deterministic, no LLM (P2).
 *
 * Layered, most-specific-wins:
 *   1. explicit annotation (`node.executionPlan.strategy`) — always wins
 *   2. implement node with estimated_tokens > SPLIT_TOKEN_THRESHOLD → parallel-split
 *   3. review node at risk_level ≥ L3 → debate
 *   4. otherwise → single
 */
export function resolveStrategy(node: DAGNode): IntraNodeStrategy {
  // 1. Explicit user/decomposer annotation always wins.
  const annotated = node.executionPlan?.strategy;
  if (annotated) {
    if (annotated === "moa") {
      assertCapabilityEnabled("moa", "resolveStrategy");
    }
    return annotated;
  }

  // 2. Big write-heavy implement → split the work across disjoint slices.
  if (node.type === "implement" && node.estimated_tokens > SPLIT_TOKEN_THRESHOLD) {
    return "parallel-split";
  }

  // 3. High-risk review → adversarial debate (P6 cross-model review).
  if (node.type === "review" && riskAtLeast(node.risk_level, "L3")) {
    return "debate";
  }

  // 4. Default: a single agent, exactly as v3.1 behaved.
  return "single";
}

// ─── Plan builder ──────────────────────────────────────────────────────────────

/** Default round counts per strategy when no explicit annotation is given. */
function defaultRounds(strategy: IntraNodeStrategy): number {
  switch (strategy) {
    case "sequential-pipeline": return 2;  // drafter → reviser
    case "debate":              return 3;  // propose → critique → defend
    case "single":
    case "parallel-split":
    case "moa":                 return 1;
  }
}

/** Default merge strategy per intra-node strategy. */
function defaultMerge(strategy: IntraNodeStrategy): MergeStrategy {
  switch (strategy) {
    case "parallel-split":      return "concat";      // disjoint slices join cleanly
    case "debate":              return "synthesize";  // one artifact absorbs critique
    case "sequential-pipeline": return "concat";      // the final round IS the output
    case "single":              return "concat";
    case "moa":                 return "synthesize";  // aggregator fuses proposer outputs
  }
}

/**
 * Build a complete, deterministic NodeExecutionPlan from a DAG node (P2).
 *
 * Honors an explicit `node.executionPlan` annotation (strategy / rounds /
 * mergeStrategy / subTasks) and fills any gaps with rule-based defaults. The
 * LLM only *proposes* the annotation at decompose time; this builder is pure.
 */
export function buildNodeExecutionPlan(node: DAGNode): NodeExecutionPlan {
  const annotation = node.executionPlan;
  const strategy = resolveStrategy(node);
  if (strategy === "moa") {
    assertCapabilityEnabled("moa", "buildNodeExecutionPlan");
  }
  const rounds = annotation?.rounds && annotation.rounds >= 1
    ? annotation.rounds
    : defaultRounds(strategy);
  const mergeStrategy = annotation?.mergeStrategy ?? defaultMerge(strategy);
  const tokenBudget = node.estimated_tokens;

  // Sub-tasks: prefer an explicit split annotation; otherwise derive a sensible
  // default for the resolved strategy.
  const subTasks: SubTaskSpec[] =
    annotation?.subTasks && annotation.subTasks.length > 0
      ? annotation.subTasks
      : defaultSubTasks(node, strategy, rounds);

  const maxConcurrency =
    annotation?.maxConcurrency && annotation.maxConcurrency >= 1
      ? annotation.maxConcurrency
      : (strategy === "parallel-split" || strategy === "moa")
        ? Math.max(1, subTasks.length)
        : 1;

  return {
    strategy,
    subTasks,
    rounds,
    mergeStrategy,
    handoff: annotation?.handoff ?? "structured_summary",
    maxConcurrency,
    tokenBudget,
  };
}

/** Derive default sub-tasks when the node carries no explicit split annotation. */
function defaultSubTasks(
  node: DAGNode,
  strategy: IntraNodeStrategy,
  rounds: number
): SubTaskSpec[] {
  switch (strategy) {
    case "single":
      return [{ subId: `${node.id}.a`, scope: [], role: "worker", description: node.description }];

    case "parallel-split":
      // No semantic split was proposed — fall back to an even two-way split with
      // unrestricted scope; the bridge's scope validator still enforces disjointness
      // when real scopes are present.
      return [
        { subId: `${node.id}.a`, scope: [], role: "worker", description: `${node.description} (part 1)` },
        { subId: `${node.id}.b`, scope: [], role: "worker", description: `${node.description} (part 2)` },
      ];

    case "sequential-pipeline": {
      const roles: SubAgentRole[] = ["drafter", "reviser", "reviser", "reviser"];
      return Array.from({ length: rounds }, (_, i) => ({
        subId: `${node.id}.r${i + 1}`,
        scope: [],
        role: roles[i] ?? "reviser",
        description: i === 0
          ? `Draft: ${node.description}`
          : `Revise round ${i + 1}: ${node.description}`,
      }));
    }

    case "debate": {
      const roles: SubAgentRole[] = ["defender", "critic", "defender"];
      return Array.from({ length: rounds }, (_, i) => ({
        subId: `${node.id}.r${i + 1}`,
        scope: [],
        role: roles[i] ?? (i % 2 === 1 ? "critic" : "defender"),
        description: i === 0
          ? `Propose: ${node.description}`
          : roles[i] === "critic" || i % 2 === 1
            ? `Critique the round-${i} proposal for: ${node.description}`
            : `Defend and revise for: ${node.description}`,
      }));
    }

    case "moa":
      // Default N=3 proposers; identical task, empty scope, distinct models assigned at runtime.
      return Array.from({ length: 3 }, (_, k) => ({
        subId: `${node.id}.p${k + 1}`,
        scope: [],
        role: "proposer" as SubAgentRole,
        description: node.description,
      }));
  }
}

/** Convenience: a trivial single-strategy plan (the v3.1 execute() path). */
export function singleStrategyPlan(node: DAGNode): NodeExecutionPlan {
  return {
    strategy: "single",
    subTasks: [{ subId: `${node.id}.a`, scope: [], role: "worker", description: node.description }],
    rounds: 1,
    mergeStrategy: "concat",
    handoff: "structured_summary",
    maxConcurrency: 1,
    tokenBudget: node.estimated_tokens,
  };
}
