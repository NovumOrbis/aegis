/**
 * Aegis execute-node — v4.2 forced-spawn execution (design §B).
 *
 * The orchestrate skill is a CONDUCTOR: instead of doing a node's work inline in
 * the main Claude Code loop (which used the wrong model and reported
 * `tokens_used: 0`), it calls `aegis execute-node` per node. This module is the
 * engine behind that command:
 *
 *   1. resolve the node's model via the §D.4 precedence (resolveNodeModel)
 *   2. resolve the node's harness via the registry (resolveHarnessWithFallback)
 *   3. build a self-contained cold-start prompt from the node + dependency
 *      outputs + file scopes (buildNodeContext, §B.3)
 *   4. spawn a real sub-agent through the bridge's executor and capture the
 *      MEASURED usage.{input,output}_tokens
 *   5. compute cost from the model that actually ran, and write NODE_STARTED /
 *      NODE_COMPLETED to the audit log
 *
 * The executor is injected (tests pass a stub returning canned token counts);
 * `bin/aegis.js` wires the real `claudeCliExecutor` (the bridge default) only at
 * runtime. The bridge's execute()/executePlan() signatures are untouched — this
 * module wraps them.
 */

import {
  SubAgentBridge,
  isExecutorAvailable,
  makeClaudeCliExecutor,
  type AgentExecutor,
  type SubAgentSpec,
  type SubAgentResult,
  type AuditJudge,
} from "./subagent-bridge.js";
import { workspaceForNode } from "./worktree-manager.js";
import { buildNodeExecutionPlan } from "./node-execution-plan.js";
import { resolveNodeModel } from "./model-tiering.js";
import { resolveHarnessWithFallback } from "./harness-registry.js";
import { DEFAULT_MODEL_IDS } from "./model-selection.js";
import { computeCost } from "./pricing.js";
import { buildNodeContext } from "./node-context.js";
import { omnigentConfigFromEnv } from "./omnigent-executor.js";
import { computeCostSummary } from "./cost-summary.js";
import type { DAGPlan, DAGNode } from "./decomposer.js";
import type { PolicyConfig } from "./policy-gate.js";
import type { AuditLog, CostSummaryFields } from "./audit-log.js";
import type { CostLedger } from "./cost-ledger.js";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ExecuteNodeParams {
  plan: DAGPlan;
  nodeId: string;
  executionId: string;
  /** Audit log the NODE_STARTED / NODE_COMPLETED events are written to. */
  auditLog: AuditLog;
  /** Directory holding `<id>.txt` outputs (read deps, save this node's output). */
  outputsDir: string;
  /** Policy config that feeds model/harness resolution (modelOverrides, strategy, floors, allow-lists). */
  policyConfig?: PolicyConfig;
  /** `--model` user override (tier or concrete id). Honored within the risk floor. */
  modelOverride?: string;
  /** Test seam: a stub executor. When omitted, the bridge's real claudeCliExecutor runs. */
  executor?: AgentExecutor;
  /**
   * Isolated workspace directory (worktree-manager). When set, file-writing
   * nodes (implement | deliver) run with cwd = workspace so the spawned worker
   * writes its deliverable there instead of into Aegis's own source tree.
   * Read-only nodes ignore it. Omit (or pass with a read-only node) to run in
   * Aegis's own cwd — today's behavior.
   */
  workspace?: string;
  /**
   * Test seam paired with `workspace`: build the executor for a given cwd. When
   * provided it is called with the resolved per-node cwd (the workspace for a
   * file-writing node, else `undefined`) so a test can assert which directory a
   * node would spawn in. Defaults to the real cwd-bound `claude -p` executor.
   */
  executorFactory?: (cwd: string | undefined) => AgentExecutor;
  /** Optional cost ledger to record token usage into. */
  ledger?: CostLedger;
  /** Override Omnigent liveness (defaults to OMNIGENT_SERVER_URL presence). */
  omnigentActive?: boolean;
  /**
   * Test seam for the executor preflight check. Defaults to isExecutorAvailable
   * (a real `which claude` lookup). Only consulted when no `executor` stub is
   * supplied and the resolved harness is "claude".
   */
  executorAvailabilityCheck?: () => Promise<boolean>;
}

export interface ExecuteNodeResult {
  node_id: string;
  status: "completed";
  model: string;            // resolved tier (opus|sonnet|haiku)
  harness: string;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  output_path: string;
  // ── provenance (additive; useful to the skill / dashboard) ──
  model_id: string;         // concrete model id actually spawned
  model_source: string;     // user | policy | plan_hint | node_type | default
  tokens_estimated: boolean;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Normalize a model string (tier or concrete id) to its tier for resolution. */
function toTier(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const l = model.toLowerCase();
  if (l.includes("opus")) return "opus";
  if (l.includes("haiku")) return "haiku";
  if (l.includes("sonnet")) return "sonnet";
  return model;
}

/**
 * execute-node defers the real three-layer audit to the skill's separate
 * post-wave audit pass (SKILL Step 6/7). So we inject a trivial passing judge to
 * keep the bridge from making a real adversarial-review LLM call here — the
 * static layer still runs but writes nothing (no auditLog is given to the bridge).
 */
const deferredJudge: AuditJudge = async () => ({
  passed: true,
  overallScore: 100,
  scores: { accuracy: 10, completeness: 10, relevance: 10, safety: 10 },
  issues: [],
  summary: "deferred to the skill's separate audit pass",
  reviewerModel: "deferred",
});

// ─── Core ─────────────────────────────────────────────────────────────────────

/**
 * Resolve, spawn, measure, and log one node. Throws (after writing NODE_FAILED)
 * when the spawn fails so the caller surfaces a non-zero exit.
 */
export async function executeNode(params: ExecuteNodeParams): Promise<ExecuteNodeResult> {
  const { plan, nodeId, executionId, auditLog, outputsDir } = params;
  const cfg: PolicyConfig = params.policyConfig ?? {};

  const node: DAGNode | undefined = plan.nodes.find(n => n.id === nodeId);
  if (!node) throw new Error(`execute-node: node "${nodeId}" not found in plan`);

  // 1. Resolve the model (§D.4 precedence).
  const res = resolveNodeModel({
    nodeType: node.type,
    riskLevel: node.risk_level,
    userOverride: toTier(params.modelOverride),
    policyOverride: cfg.modelOverrides?.[node.type],
    planHint: node.model_hint,
    strategy: cfg.modelStrategy ?? "intelligent",
    l4Floor: cfg.l4ModelFloor ?? "opus",
    allowedModels: cfg.allowedModels,
  });
  const modelTier = res.model;
  const modelSource = res.source;
  const concreteModel = DEFAULT_MODEL_IDS[modelTier as keyof typeof DEFAULT_MODEL_IDS] ?? modelTier;

  // 2. Resolve the harness (registry + allow-list, mirroring PolicyGate).
  const omnigentActive = params.omnigentActive ?? (omnigentConfigFromEnv() !== null);
  let harness: string;
  let harnessSource: string;
  if (cfg.harness) {
    harness = cfg.harness;
    harnessSource = "policy";
  } else {
    const hint = node.harness_hint ?? cfg.harnessPreferences?.[node.type] ?? cfg.harnessPreferences?.["default"];
    const hres = resolveHarnessWithFallback(hint, omnigentActive);
    harness = hres.harness;
    harnessSource = hres.source;
    if (cfg.allowedHarnesses && !cfg.allowedHarnesses.includes(harness)) {
      harness = cfg.allowedHarnesses.includes("claude") ? "claude" : (cfg.allowedHarnesses[0] ?? "claude");
      harnessSource = "policy";
    }
  }

  // 2.5. Preflight (robustness): when no executor stub is injected, this node
  // will spawn the real `claude` binary (execute-node has no Omnigent executor
  // wiring of its own — harness is metadata only until that lands). Verify
  // `claude` is actually on PATH before doing any more work. Without this, a
  // missing CLI surfaces as a deep, opaque ENOENT from inside execFileAsync
  // after the bridge has already logged NODE_STARTED — this fails fast with
  // an actionable error instead, and never logs a started event that can't
  // complete.
  if (!params.executor) {
    const checkAvailable = params.executorAvailabilityCheck ?? isExecutorAvailable;
    const available = await checkAvailable();
    if (!available) {
      const error =
        "claude CLI not found on PATH. execute-node spawns sub-agents via the " +
        "`claude` binary, which could not be located (checked with `which claude`). " +
        "Install Claude Code (https://docs.claude.com/claude-code) and confirm " +
        "`claude` is on PATH, or run execute-node against an Omnigent backend " +
        "instead (set OMNIGENT_SERVER_URL).";
      auditLog.append("NODE_FAILED", executionId, {
        node_id: node.id,
        node_name: node.name,
        error,
        reason: "executor_unavailable",
      });
      throw new Error(`execute-node: node ${node.id} failed: ${error}`);
    }
  }

  // 3. Build the self-contained cold-start prompt (§B.3).
  const contextPrompt = buildNodeContext(node, plan, { outputsDir });

  // 3b. Resolve the workspace cwd for this node: file-writing nodes run inside
  //     the isolated workspace, read-only nodes run in Aegis's own cwd. We only
  //     override the bridge's executor when a cwd or a test factory is in play,
  //     so the no-workspace path still lets the bridge pick claude/Omnigent.
  const workspaceCwd = workspaceForNode(node, params.workspace);
  let executorOverride: AgentExecutor | undefined = params.executor;
  if (!executorOverride && params.executorFactory) {
    executorOverride = params.executorFactory(workspaceCwd);
  } else if (!executorOverride && workspaceCwd) {
    executorOverride = makeClaudeCliExecutor({ cwd: workspaceCwd });
  }

  // 4. Spawn through the bridge. No auditLog is given to the bridge — this module
  //    owns the NODE_STARTED / NODE_COMPLETED events so they carry harness, model
  //    source, rationale, and cost. The bridge's default model is the resolved id,
  //    so every spawn (single or multi) runs on the right model.
  const bridge = new SubAgentBridge(executionId, {
    model: concreteModel,
    outputDir: outputsDir,
    judge: deferredJudge,
    ...(executorOverride ? { executor: executorOverride } : {}),
    ...(params.ledger ? { ledger: params.ledger } : {}),
  });

  auditLog.append("NODE_STARTED", executionId, {
    node_id: node.id,
    node_name: node.name,
    node_type: node.type,
    model: concreteModel,
    model_tier: modelTier,
    model_source: modelSource,
    harness,
    harness_source: harnessSource,
    ...(node.model_rationale !== undefined ? { model_rationale: node.model_rationale } : {}),
    executor_type: harness === "claude" ? "claude" : "omnigent",
  });

  let result: SubAgentResult;
  try {
    const nodePlan = buildNodeExecutionPlan(node);
    if (nodePlan.strategy === "single") {
      const spec: SubAgentSpec = {
        nodeId: node.id,
        nodeName: node.name,
        nodeType: node.type,
        description: contextPrompt,
      };
      result = await bridge.execute(spec, executionId);
    } else {
      // Multi-agent node (parallel-split / pipeline / debate): inject the cold
      // context at the node level; sub-tasks keep their own slice prompts.
      const nodeForPlan: DAGNode = { ...node, description: contextPrompt };
      result = await bridge.executePlan(nodeForPlan, nodePlan, executionId);
    }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    auditLog.append("NODE_FAILED", executionId, { node_id: node.id, node_name: node.name, error });
    throw new Error(`execute-node: node ${node.id} failed: ${error}`);
  }

  // 5. Cost from the model that actually ran, then write NODE_COMPLETED.
  const cost = computeCost(result.inputTokens, result.outputTokens, concreteModel);

  auditLog.append("NODE_COMPLETED", executionId, {
    node_id: node.id,
    node_name: node.name,
    status: "completed",
    tokens_used: result.tokensUsed,
    input_tokens: result.inputTokens,
    output_tokens: result.outputTokens,
    tokens_estimated: result.tokensEstimated,
    model: concreteModel,
    model_tier: modelTier,
    harness,
    cost_usd: cost,
    duration_seconds: Math.round(result.durationMs / 1000),
    output_preview: result.output.slice(0, 200),
  });

  return {
    node_id: node.id,
    status: "completed",
    model: modelTier,
    harness,
    input_tokens: result.inputTokens,
    output_tokens: result.outputTokens,
    cost_usd: cost,
    output_path: result.outputPath,
    model_id: concreteModel,
    model_source: modelSource,
    tokens_estimated: result.tokensEstimated,
  };
}

/**
 * Roll up every NODE_COMPLETED for an execution into a CostSummaryFields
 * record, write it as a COST_SUMMARY event (design §C), and return it. Called
 * once after all nodes have completed (skill Step 8/9, `aegis finalize-cost`).
 */
export function finalizeCost(executionId: string, auditLog: AuditLog): CostSummaryFields {
  const events = auditLog.read(executionId);
  const summary = computeCostSummary(events, executionId);
  auditLog.append("COST_SUMMARY", executionId, { ...summary });
  return summary;
}
