/**
 * Aegis NodeExecutionPlan vocabulary.
 *
 * A governed run executes exactly one worker process per approved task, so the
 * only executable strategy is "single". The multi-worker strategy names
 * (parallel-split, sequential-pipeline, debate, moa) survive here only as
 * vocabulary: historical plans, checkpoints and learned patterns carry them,
 * and a node that still names one is refused at execute-node
 * (`decision_incomplete`) before any worker is admitted. The planner contract
 * rejects an `executionPlan` annotation before approval. The multi-worker
 * implementations (split, pipeline, debate, mixture-of-agents, merge agent)
 * are preserved in Git history and docs/history/.
 */

import type { DAGNode } from "./decomposer.js";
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

// ─── Strategy resolver ─────────────────────────────────────────────────────────

/**
 * Resolve the intra-node strategy for a node — deterministic, no LLM (P2).
 *
 *   1. an explicit annotation (`node.executionPlan.strategy`) is reported as-is
 *   2. otherwise → single
 *
 * `moa` is hard-disabled and throws CapabilityDisabledError here. The result
 * is only ever used to REFUSE: execute-node fails closed on any value other
 * than "single" (A1, 2026-11-15 remediation). No implicit
 * heuristic selects a multi-worker strategy any more.
 */
export function resolveStrategy(node: DAGNode): IntraNodeStrategy {
  const annotated = node.executionPlan?.strategy;
  if (annotated === "moa") assertCapabilityEnabled("moa", "resolveStrategy");
  return annotated ?? "single";
}
