/**
 * Aegis Merge Agent — multi-agent intra-node output merge.
 *
 * Folds several sub-agent outputs into ONE node output via three strategies:
 *   - concat:     deterministic join of disjoint slices (no LLM).
 *   - synthesize: a dedicated merge agent produces one coherent artifact.
 *   - vote:       select the best of several candidates (a scorer picks).
 *
 * `concat` is pure and free; `synthesize` and `vote` require an injected
 * executor / scorer respectively, so the merge step is testable without a
 * network and the cost stays explicit (P2 — deterministic where possible).
 */

import type { MergeStrategy, SubAgentRole } from "./node-execution-plan.js";
import type { AgentExecutor, ExecutorResult } from "./subagent-bridge.js";
import type { NodeType } from "./decomposer.js";

export interface SubAgentOutput {
  subId: string;
  output: string;
  role?: SubAgentRole | undefined;
  tokensUsed?: number | undefined;
}

/**
 * Scores a merge candidate for the `vote` strategy (higher = better).
 *
 * This is deliberately a candidate-selection contract. It is not compatible
 * with the AuditJudge contract, which evaluates a finished artifact and
 * returns a JudgeReport. The bridge must receive a CandidateScorer directly;
 * an AuditJudge is never adapted here.
 */
export interface CandidateScorer {
  (candidate: SubAgentOutput): Promise<number> | number;
}

export interface MergeOptions {
  /** Required for `synthesize`: the agent that produces the unified artifact. */
  executor?: AgentExecutor | undefined;
  /** Required for `vote`: scores each candidate. */
  scorer?: CandidateScorer | undefined;
  /** Context for the synthesize prompt. */
  nodeType?: NodeType | undefined;
  taskDescription?: string | undefined;
  /** Model + tools handed to the synthesize executor (inherited node grants). */
  model?: string | undefined;
  tools?: string[] | undefined;
}

/** Separator used by the deterministic `concat` strategy. */
export const MERGE_SEPARATOR = "\n---\n";

/** Default model for the synthesize executor when none is supplied. */
const DEFAULT_MERGE_MODEL = "claude-sonnet-4-6";

/**
 * Merge several sub-agent outputs into a single node output.
 *
 *   - concat:     join outputs in order with MERGE_SEPARATOR (empty → "").
 *   - synthesize: prompt `options.executor` to fuse all outputs into one
 *                 artifact; requires an executor (throws otherwise).
 *   - vote:       score each candidate via `options.scorer` and return the
 *                 highest-scoring output; ties go to the earliest; requires a
 *                 scorer (throws otherwise); empty → "".
 *
 * An unknown strategy throws.
 */
export async function mergeOutputs(
  outputs: SubAgentOutput[],
  strategy: MergeStrategy,
  options?: MergeOptions,
): Promise<string> {
  switch (strategy) {
    case "concat":
      return outputs.map(o => o.output).join(MERGE_SEPARATOR);

    case "synthesize":
      return synthesize(outputs, options);

    case "vote":
      return vote(outputs, options);

    default: {
      // Exhaustiveness guard: a new MergeStrategy must update this switch.
      const exhaustive: never = strategy;
      throw new Error(`Unknown merge strategy: ${String(exhaustive)}`);
    }
  }
}

/** synthesize: one merge agent absorbs every contribution into one artifact. */
async function synthesize(outputs: SubAgentOutput[], options?: MergeOptions): Promise<string> {
  const executor = options?.executor;
  if (!executor) {
    throw new Error('mergeOutputs: the "synthesize" strategy requires options.executor');
  }

  const prompt = buildSynthesizePrompt(outputs, options);
  const raw = await executor(prompt, options?.tools ?? [], options?.model ?? DEFAULT_MERGE_MODEL);
  const text = typeof raw === "string" ? raw : (raw as ExecutorResult).output;
  return text.trim();
}

/** Build the merge prompt: N labeled outputs → one coherent artifact. */
function buildSynthesizePrompt(outputs: SubAgentOutput[], options?: MergeOptions): string {
  const task = options?.taskDescription ?? "";
  const blocks = outputs.map(o => {
    const label = o.role ? `${o.subId} (${o.role})` : o.subId;
    return `### Sub-agent output: ${label}\n${o.output}`;
  });

  return [
    `You are merging ${outputs.length} sub-agent outputs for the task: ${task}`,
    "",
    "Each output below is labeled by its sub-agent id (and role, if present).",
    "Produce ONE coherent artifact that:",
    "- preserves every distinct contribution from the outputs,",
    "- resolves any overlaps or contradictions between them,",
    "- invents no new work beyond what the sub-agents produced.",
    "",
    blocks.join("\n\n"),
    "",
    "Output only the merged artifact.",
  ].join("\n");
}

/** vote: pick the highest-scoring candidate; earliest wins ties. */
async function vote(outputs: SubAgentOutput[], options?: MergeOptions): Promise<string> {
  const scorer = options?.scorer;
  if (typeof scorer !== "function") {
    throw new Error('mergeOutputs: the "vote" strategy requires an authorized CandidateScorer');
  }
  if (outputs.length === 0) return "";

  let bestOutput = outputs[0]!.output;
  let bestScore = -Infinity;

  for (const candidate of outputs) {
    const score: unknown = await scorer(candidate);
    if (typeof score !== "number" || !Number.isFinite(score)) {
      throw new Error(
        'mergeOutputs: the "vote" strategy received an invalid score from its CandidateScorer'
      );
    }
    // Strict `>` keeps the earliest candidate on a tie.
    if (score > bestScore) {
      bestScore = score;
      bestOutput = candidate.output;
    }
  }

  return bestOutput;
}
