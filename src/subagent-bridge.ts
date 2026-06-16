/**
 * Aegis Sub-agent Bridge — P1
 *
 * Manages sub-agent execution: prepares output directories, spawns agents
 * via the `claude -p` CLI, collects output, and writes audit events.
 *
 * The executor function is injectable so tests can replace it without
 * spawning real Claude processes.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import { AuditLog } from "./audit-log.js";
import { runStaticAudit, type StaticAuditResult } from "./static-audit.js";
import { runAdversarialReview, type JudgeReport } from "./llm-judge.js";
import {
  checkConsistency,
  type ConsistencyResult,
  type NodeOutput,
} from "./consistency-checker.js";
import { remediate, type RemediationDecision } from "./remediation.js";
import { CostLedger } from "./cost-ledger.js";
import { scoreExecution, BADGE_THRESHOLDS, type QualityScore } from "./quality-scorer.js";
import { extractPattern } from "./pattern-extractor.js";
import { PatternStore, type SaveResult } from "./pattern-store.js";
import { adaptStrategy, applyAdaptedStrategy, type AdaptedStrategy } from "./strategy-adapter.js";
import type { NodeType, DAGPlan } from "./decomposer.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export interface SubAgentSpec {
  nodeId: string;
  nodeName: string;
  nodeType: NodeType;
  description: string;
  model?: string;
}

/**
 * Richer executor return value that carries token usage alongside text output.
 * Executors that cannot surface token counts may omit them; the bridge will
 * fall back to the character-count estimator (P3 — OBS-1).
 */
export interface ExecutorResult {
  output: string;
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
}

/** Estimate token count from character length: Math.ceil(chars / 4). */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

/** Which quality layer ran, in execution order (P5 — three-layer quality). */
export type AuditLayer = "static" | "llm_judge" | "consistency";

/** Full result of the post-node audit pipeline. */
export interface AuditPipelineResult {
  passed: boolean;
  /** The first layer that failed, if any. */
  failedLayer?: AuditLayer | undefined;
  /** Which layers actually executed (gated/short-circuited layers are absent). */
  layersRun: AuditLayer[];
  static: StaticAuditResult;
  judge?: JudgeReport | undefined;
  consistency?: ConsistencyResult | undefined;
  /** Remediation decision, present only when a layer failed. */
  remediation?: RemediationDecision | undefined;
}

export interface SubAgentResult {
  nodeId: string;
  output: string;
  durationMs: number;
  outputPath: string;
  auditPassed: boolean;
  auditFailures: string[];
  /** Prompt/input token count (0 when estimated). */
  inputTokens: number;
  /** Completion/output token count (equals tokensUsed when estimated). */
  outputTokens: number;
  /** Total tokens consumed (inputTokens + outputTokens). */
  tokensUsed: number;
  /** True when token counts came from the character-count estimator, not the executor. */
  tokensEstimated: boolean;
  /** Full three-layer audit breakdown for this node. */
  audit: AuditPipelineResult;
  /** Convenience alias for audit.remediation. */
  remediation?: RemediationDecision | undefined;
}

export type AgentExecutor = (
  prompt: string,
  allowedTools: string[],
  model: string
) => Promise<string | ExecutorResult>;

/**
 * The semantic quality layer (P5 layer 2). Injectable so tests can substitute a
 * deterministic stub for the real cross-model LLM Judge.
 */
export type AuditJudge = (
  nodeType: NodeType,
  taskDescription: string,
  output: string
) => Promise<JudgeReport>;

export interface BridgeOptions {
  outputDir?: string;
  model?: string;
  executor?: AgentExecutor;
  auditLog?: AuditLog;
  /**
   * Semantic quality reviewer. When omitted, a real cross-model LLM Judge is
   * used iff ANTHROPIC_API_KEY is set; otherwise the LLM Judge layer is skipped.
   */
  judge?: AuditJudge;
  /**
   * Plan used by the consistency layer (P5 layer 3). When omitted, the
   * consistency layer is skipped — there are no cross-node relationships to
   * check.
   */
  plan?: DAGPlan;
  /**
   * Cost ledger for recording per-node token usage. When omitted, token counts
   * are still tracked on SubAgentResult but not persisted to a ledger.
   */
  ledger?: CostLedger;
  /**
   * Pattern store for the P4 learning loop. When provided alongside a `plan`,
   * completeExecution() distils and saves a reusable pattern from Gold-or-better
   * runs. When omitted, no learning occurs.
   */
  patternStore?: PatternStore;
}

/** Result of finalising an execution and (optionally) learning from it. */
export interface CompleteExecutionResult {
  executionId: string;
  score: QualityScore;
  /** True when a pattern was extracted and saved (run was Gold-or-better). */
  learned: boolean;
  /** How the pattern store handled the save, when learning occurred. */
  action?: SaveResult["action"] | undefined;
  /** True when a sub-Gold run reset a matching pattern's adaptation streak (P4 guard). */
  adaptationReset?: boolean;
}

// Tool allowlist per node type — P2 principle (deterministic, no LLM decision)
const TOOL_ALLOWLIST: Record<NodeType, string[]> = {
  research: ["WebSearch", "Read"],
  implement: ["Read", "Write", "Edit", "Bash"],
  review: ["Read", "WebSearch"],
  test: ["Read", "Bash"],
  deliver: ["Read", "Write"],
};

const execFileAsync = promisify(execFile);

// ─── Default executor (real `claude -p`) ─────────────────────────────────────

async function claudeCliExecutor(
  prompt: string,
  allowedTools: string[],
  model: string
): Promise<ExecutorResult> {
  const toolArgs = allowedTools.flatMap(t => ["--allowedTools", t]);
  const { stdout } = await execFileAsync("claude", [
    "-p", prompt,
    "--model", model,
    ...toolArgs,
    "--output-format", "json",
  ], { timeout: 5 * 60 * 1000 });
  try {
    const data = JSON.parse(stdout.trim()) as {
      result?: string;
      content?: string;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    return {
      output: (data.result ?? data.content ?? stdout).trim(),
      inputTokens: data.usage?.input_tokens,
      outputTokens: data.usage?.output_tokens,
    };
  } catch {
    // JSON parse failed — treat stdout as plain text output, tokens estimated by caller.
    return { output: stdout.trim() };
  }
}

// ─── Token resolution ────────────────────────────────────────────────────────

interface ResolvedTokens {
  output: string;
  inputTokens: number;
  outputTokens: number;
  tokensUsed: number;
  tokensEstimated: boolean;
}

/**
 * Normalise what an executor returned into concrete token counts.
 * When the executor didn't supply usage data, fall back to the character-count
 * estimator and treat the whole estimate as output tokens (P3 — OBS-1).
 */
function resolveTokens(raw: string | ExecutorResult): ResolvedTokens {
  const result: ExecutorResult = typeof raw === "string" ? { output: raw } : raw;
  const { output, inputTokens: inp, outputTokens: out } = result;

  if (inp !== undefined && out !== undefined) {
    return { output, inputTokens: inp, outputTokens: out, tokensUsed: inp + out, tokensEstimated: false };
  }

  // Fallback: estimate from output character count.
  const estimated = estimateTokens(output.length);
  return { output, inputTokens: 0, outputTokens: estimated, tokensUsed: estimated, tokensEstimated: true };
}

// ─── Bridge ──────────────────────────────────────────────────────────────────

export class SubAgentBridge {
  private readonly outputDir: string;
  private readonly model: string;
  private readonly executor: AgentExecutor;
  private readonly auditLog: AuditLog | undefined;
  private readonly judge: AuditJudge | undefined;
  private readonly plan: DAGPlan | undefined;
  private readonly ledger: CostLedger | undefined;
  private readonly patternStore: PatternStore | undefined;
  /** Outputs of nodes that have already completed — fed to the consistency layer. */
  private readonly completedOutputs: NodeOutput[] = [];

  constructor(executionId: string, options: BridgeOptions = {}) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(executionId)) {
      throw new Error(`Invalid executionId: ${executionId}`);
    }
    this.outputDir = options.outputDir ?? join(".aegis", "outputs", executionId);
    this.model = options.model ?? "claude-sonnet-4-6";
    this.executor = options.executor ?? claudeCliExecutor;
    this.auditLog = options.auditLog;
    this.plan = options.plan;
    this.ledger = options.ledger;
    this.patternStore = options.patternStore;
    this.judge = options.judge ?? this.buildDefaultJudge();
    this.ensureOutputDir();
  }

  async execute(spec: SubAgentSpec, executionId: string): Promise<SubAgentResult> {
    const tools = TOOL_ALLOWLIST[spec.nodeType];
    const startMs = Date.now();

    this.auditLog?.append("NODE_STARTED", executionId, {
      node_id: spec.nodeId,
      node_name: spec.nodeName,
      node_type: spec.nodeType,
      model: this.model,
    });

    let raw: string | ExecutorResult;
    try {
      raw = await this.executor(spec.description, tools, this.model);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.auditLog?.append("NODE_FAILED", executionId, {
        node_id: spec.nodeId,
        node_name: spec.nodeName,
        error,
      });
      throw new Error(`Node ${spec.nodeId} failed: ${error}`);
    }

    const { output, inputTokens, outputTokens, tokensUsed, tokensEstimated } =
      resolveTokens(raw);

    const durationMs = Date.now() - startMs;
    const outputPath = this.saveOutput(spec.nodeId, output);

    this.auditLog?.append("NODE_COMPLETED", executionId, {
      node_id: spec.nodeId,
      node_name: spec.nodeName,
      tokens_used: tokensUsed,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      tokens_estimated: tokensEstimated,
      duration_seconds: Math.round(durationMs / 1000),
      output_preview: output.slice(0, 200),
    });

    this.ledger?.record({
      nodeId: spec.nodeId,
      nodeType: spec.nodeType,
      tokensUsed,
      durationMs,
      timestamp: new Date().toISOString(),
    });

    const audit = await this.runAuditPipeline(spec, output, executionId);

    // Record this node's output so later nodes can be checked against it.
    this.completedOutputs.push({ nodeId: spec.nodeId, output });

    return {
      nodeId: spec.nodeId,
      output,
      durationMs,
      outputPath,
      auditPassed: audit.passed,
      auditFailures: audit.static.checks_failed,
      inputTokens,
      outputTokens,
      tokensUsed,
      tokensEstimated,
      audit,
      remediation: audit.remediation,
    };
  }

  /**
   * Prepare an execution (P4 strategy adaptation). Before any node runs, look up
   * the best matching learned pattern; if it is trusted enough, apply its
   * adapted strategy to the plan in place (downgrade approval levels, set agent
   * hints) and log STRATEGY_ADAPTED. Returns the applied strategy, or null when
   * no adaptation applies (no plan/store, no match, or insufficient reuse).
   */
  async startExecution(executionId: string): Promise<AdaptedStrategy | null> {
    if (!this.plan || !this.patternStore) return null;

    const strategy = adaptStrategy(this.plan.goal, this.plan, this.patternStore);
    if (!strategy) return null;

    applyAdaptedStrategy(this.plan, strategy);

    this.auditLog?.append("STRATEGY_ADAPTED", executionId, {
      pattern_id: strategy.patternId,
      similarity: strategy.similarity,
      reuse_count: strategy.reuseCount,
      quality_score: strategy.qualityScore,
      approval_overrides: strategy.approvalOverrides,
      agent_preferences: strategy.agentPreferences,
      reason: strategy.reason,
    });

    return strategy;
  }

  /**
   * Finalise an execution: write EXECUTION_COMPLETED, then run the P4 learning
   * loop. If the run scores Gold or better (≥ BADGE_THRESHOLDS.Gold) and a plan
   * and pattern store are configured, distil a reusable pattern and save it
   * (dedup keeps a single entry per similar task). Below Gold, the store is
   * left untouched so low-quality runs don't pollute it.
   */
  async completeExecution(executionId: string): Promise<CompleteExecutionResult> {
    const log = this.auditLog;
    if (!log) {
      throw new Error("completeExecution requires an audit log");
    }

    // Aggregate totals from the per-node events for the EXECUTION_COMPLETED record.
    const events = log.read(executionId);
    let totalTokens = 0;
    let nodesCompleted = 0;
    let nodesFailed = 0;
    for (const event of events) {
      if (event.event === "NODE_COMPLETED") {
        nodesCompleted++;
        totalTokens += (event as typeof event & { tokens_used?: number }).tokens_used ?? 0;
      } else if (event.event === "NODE_FAILED") {
        nodesFailed++;
      }
    }
    const durationSeconds = events.length > 0
      ? Math.round((new Date(events[events.length - 1]!.ts).getTime() - new Date(events[0]!.ts).getTime()) / 1000)
      : 0;

    log.append("EXECUTION_COMPLETED", executionId, {
      total_tokens: totalTokens,
      duration_seconds: durationSeconds,
      nodes_completed: nodesCompleted,
      nodes_failed: nodesFailed,
    });

    const score = scoreExecution(executionId, log);

    // P4: learn from Gold-or-better runs only.
    if (score.score >= BADGE_THRESHOLDS.Gold && this.plan && this.patternStore) {
      const pattern = extractPattern(executionId, log, this.plan);
      const result = this.patternStore.save(pattern);
      return { executionId, score, learned: true, action: result.action };
    }

    // Convergence guard: a sub-Gold run on a matching task resets its adaptation
    // streak so any previously-applied approval downgrade reverts (P4).
    let adaptationReset = false;
    if (this.plan && this.patternStore) {
      adaptationReset = this.patternStore.resetAdaptation(this.plan.goal);
    }

    return { executionId, score, learned: false, adaptationReset };
  }

  /**
   * Three-layer post-node audit (P5): Static → LLM Judge → Consistency.
   * Each layer gates the next; the first failure writes AUDIT_FAIL and resolves
   * a remediation decision. Passing layers write AUDIT_PASS tagged by layer.
   */
  private async runAuditPipeline(
    spec: SubAgentSpec,
    output: string,
    executionId: string
  ): Promise<AuditPipelineResult> {
    const layersRun: AuditLayer[] = [];

    // ── Layer 1: Static (deterministic, free) ──────────────────────────────
    layersRun.push("static");
    const staticResult = runStaticAudit(output, spec.nodeType);
    if (!staticResult.passed) {
      const remediation = remediate(
        spec.nodeId, spec.nodeType, output, [], staticResult.checks_failed, [],
      );
      this.auditLog?.append("AUDIT_FAIL", executionId, {
        node_id: spec.nodeId,
        audit_layer: "static",
        checks_passed: staticResult.checks_passed,
        checks_failed: staticResult.checks_failed,
        reason: staticResult.reason,
        remediation_action: remediation.action,
        remediation_reason: remediation.reason,
      });
      return { passed: false, failedLayer: "static", layersRun, static: staticResult, remediation };
    }
    this.auditLog?.append("AUDIT_PASS", executionId, {
      node_id: spec.nodeId,
      audit_layer: "static",
      checks_passed: staticResult.checks_passed,
      checks_failed: [],
    });

    // ── Layer 2: LLM Judge (semantic, cross-model) ─────────────────────────
    let judge: JudgeReport | undefined;
    if (this.judge) {
      layersRun.push("llm_judge");
      judge = await this.invokeJudge(this.judge, spec, output);
      if (!judge.passed) {
        const remediation = remediate(
          spec.nodeId, spec.nodeType, output, judge.issues, [], [],
        );
        this.auditLog?.append("AUDIT_FAIL", executionId, {
          node_id: spec.nodeId,
          audit_layer: "llm_judge",
          overall_score: judge.overallScore,
          reviewer_model: judge.reviewerModel,
          issues: judge.issues,
          remediation_action: remediation.action,
          remediation_reason: remediation.reason,
        });
        return { passed: false, failedLayer: "llm_judge", layersRun, static: staticResult, judge, remediation };
      }
      this.auditLog?.append("AUDIT_PASS", executionId, {
        node_id: spec.nodeId,
        audit_layer: "llm_judge",
        overall_score: judge.overallScore,
        reviewer_model: judge.reviewerModel,
      });
    }

    // ── Layer 3: Consistency (cross-node, deterministic) ───────────────────
    let consistency: ConsistencyResult | undefined;
    if (this.plan) {
      layersRun.push("consistency");
      const allOutputs: NodeOutput[] = [...this.completedOutputs, { nodeId: spec.nodeId, output }];
      consistency = checkConsistency(allOutputs, this.plan);
      if (!consistency.passed) {
        const remediation = remediate(
          spec.nodeId, spec.nodeType, output, judge?.issues ?? [], [], consistency.issues,
        );
        this.auditLog?.append("AUDIT_FAIL", executionId, {
          node_id: spec.nodeId,
          audit_layer: "consistency",
          issues: consistency.issues,
          remediation_action: remediation.action,
          remediation_reason: remediation.reason,
        });
        return { passed: false, failedLayer: "consistency", layersRun, static: staticResult, judge, consistency, remediation };
      }
      this.auditLog?.append("AUDIT_PASS", executionId, {
        node_id: spec.nodeId,
        audit_layer: "consistency",
        issues: [],
      });
    }

    return { passed: true, layersRun, static: staticResult, judge, consistency };
  }

  /**
   * Invoke the judge, converting any transport/parse failure into a failing
   * report so a broken reviewer never silently passes a node (P1 — verify).
   */
  private async invokeJudge(
    judge: AuditJudge,
    spec: SubAgentSpec,
    output: string
  ): Promise<JudgeReport> {
    try {
      return await judge(spec.nodeType, spec.description, output);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        passed: false,
        overallScore: 0,
        scores: { accuracy: 0, completeness: 0, relevance: 0, safety: 0 },
        issues: [{
          severity: "critical",
          category: "other",
          description: `LLM Judge failed to run: ${msg}`,
          suggestion: "Retry the judge or review the output manually.",
        }],
        summary: `LLM Judge error: ${msg}`,
        reviewerModel: "unavailable",
      };
    }
  }

  /**
   * Real cross-model judge (P6) — used only when ANTHROPIC_API_KEY is present.
   * Without a key, the LLM Judge layer is skipped rather than throwing.
   */
  private buildDefaultJudge(): AuditJudge | undefined {
    if (!process.env["ANTHROPIC_API_KEY"]) return undefined;
    const writerModel = this.model;
    return (nodeType, taskDescription, output) =>
      runAdversarialReview(nodeType, taskDescription, output, writerModel);
  }

  /** Read saved output for a node. */
  readOutput(nodeId: string): string | null {
    const p = this.getOutputPath(nodeId);
    return existsSync(p) ? readFileSync(p, "utf8") : null;
  }

  getOutputPath(nodeId: string): string {
    const base = resolve(this.outputDir);
    const safe = resolve(base, `${nodeId}.txt`);
    if (!safe.startsWith(base + "/") && safe !== base) {
      throw new Error(`Invalid nodeId: ${nodeId}`);
    }
    return safe;
  }

  // ── Private ────────────────────────────────────────────────────────────────

  private ensureOutputDir(): void {
    if (!existsSync(this.outputDir)) mkdirSync(this.outputDir, { recursive: true });
  }

  private saveOutput(nodeId: string, output: string): string {
    const path = this.getOutputPath(nodeId);
    writeFileSync(path, output, "utf8");
    return path;
  }
}

// ─── Convenience factory ─────────────────────────────────────────────────────

export function createBridge(executionId: string, options?: BridgeOptions): SubAgentBridge {
  return new SubAgentBridge(executionId, options);
}
