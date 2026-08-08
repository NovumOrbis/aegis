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
import { makeClaudeApiExecutor } from "./claude-api-executor.js";
import { workspaceForNode } from "./worktree-manager.js";
import { buildNodeExecutionPlan } from "./node-execution-plan.js";
import { resolveNodeModel } from "./model-tiering.js";
import { resolveHarnessWithFallback, getExecutorForHarness } from "./harness-registry.js";
import { getProviderForHarness, resolveModelForProvider, type ModelTier } from "./provider-registry.js";
import { DEFAULT_MODEL_IDS } from "./model-selection.js";
import { resolveAnthropicKey, resolveAnthropicBaseUrl } from "./env-config.js";
import { computeCost } from "./pricing.js";
import { buildNodeContext } from "./node-context.js";
import { omnigentConfigFromEnv } from "./omnigent-executor.js";
import { computeCostSummary } from "./cost-summary.js";
import { type PolicyConfig, type PolicyDecision, type NodePolicy } from "./policy-gate.js";
import { deriveOperations, HARD_FLOOR_OPS } from "./autonomy.js";
import {
  computePlanHash,
  decisionPath,
  loadBoundDecision,
  MAX_ENFORCEMENT_DECISION_AGE_MS,
  stampDecision,
} from "./decision-store.js";
import { effectiveNodePolicy, resolveNodePolicy, validateDecision } from "./policy-decision-guard.js";
import { executionScopedOutputsDir } from "./output-paths.js";
import { createHash } from "crypto";
import { isPreApproved, ledgerPath, loadLedger } from "./approval-ledger.js";
import type { DAGPlan, DAGNode } from "./decomposer.js";
import type { AuditLog, CostSummaryFields } from "./audit-log.js";
import type { CostLedger } from "./cost-ledger.js";
import type { PatternStore } from "./pattern-store.js";
import type { ProjectContext, ProjectIdentity } from "./project-context.js";
import { verifyPolicySource } from "./policy-source-verify.js";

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
  // ── Policy enforcement (security fix C1/C3) ──
  /**
   * Enforce the governing PolicyDecision before/while running this node:
   *   · pass per-node capability grants to the bridge (tool filtering),
   *   · hard-fail a node whose `requireHumanApproval` is set unless an approval
   *     record exists (C1),
   *   · hard-fail a hard-floor op (production_deploy / credential_access /
   *     L4-destructive) unless an approval record exists, regardless of whether
   *     an autonomy block is configured (C3).
   * Defaults to FALSE so library/test callers keep today's behavior; the CLI
   * (`aegis execute-node`) ALWAYS sets this true, so the production path is
   * enforced. See bin/aegis.js cmdExecuteNode.
   */
  enforcePolicy?: boolean;
  /** Pre-resolved PolicyDecision (test seam / direct injection). */
  decision?: PolicyDecision;
  /** Dir holding persisted PolicyDecisions (`<exec>.json`); loaded when enforcing. */
  decisionsDir?: string;
  /** Approvals dir holding the scoped-approval ledger consulted by the gates. */
  approvalsDir?: string;
  /** Optional pattern store, only used to add failure history to a re-evaluated decision. */
  patternStore?: PatternStore;
  /**
   * Resolved canonical project identity (CS-03 §2). Required when enforcePolicy === true.
   * Provides the canonical root for policy source verification (F-3/F-4).
   */
  projectIdentity?: ProjectIdentity;
  /**
   * @deprecated CS-04: projectCtx is no longer used for endpoint resolution.
   * Provider endpoints are captured in PolicyDecision.providerEndpoints at
   * decision time. This field is retained for backward compatibility only
   * and is ignored on the enforcePolicy === true path.
   */
  projectCtx?: ProjectContext;
}

export interface ExecuteNodeResult {
  node_id: string;
  status: "completed";
  model: string;            // resolved tier (opus|sonnet|haiku)
  harness: string;
  /** Backing provider id (v4.7) for a non-claude harness, e.g. "deepseek". Undefined for claude. */
  provider?: string;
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

// ─── Policy enforcement (security fix C1/C3) ───────────────────────────────────

/**
 * Resolve the PolicyDecision that governs this node. Enforcement accepts only
 * an identity-bound record: execution id, complete plan hash, decision id and
 * freshness are validated before any execution-side mutation. Missing,
 * malformed and mismatched records are distinct diagnostic outcomes but all
 * fail closed; none can fall back to machine policy re-derivation.
 */
function resolveEnforcementDecision(
  params: ExecuteNodeParams,
  plan: DAGPlan
): PolicyDecision {
  // R-2/F-4: params.projectIdentity is required on every enforced path, including direct-library
  // executeNode({decision}). The decision's own projectIdentity MUST NOT substitute as the
  // authority anchor — that would be self-anchoring authority (the decision validating itself).
  const effectiveProjectIdentity = params.projectIdentity;
  if (!effectiveProjectIdentity) {
    params.auditLog.append("AUDIT_FAIL", params.executionId, {
      node_id: params.nodeId,
      audit_layer: "policy_decision",
      policy_deny_code: "decision_incomplete",
      reason: "projectIdentity not supplied for an enforced execution",
      remediation_action: "human_required",
    });
    throw new Error("execute-node: decision_incomplete — projectIdentity is required when enforcePolicy === true");
  }
  const planHash = computePlanHash(plan);
  if (planHash === undefined) {
    throw new Error("execute-node: cannot establish plan identity");
  }
  const binding = {
    executionId: params.executionId,
    planHash,
    maxAgeMs: MAX_ENFORCEMENT_DECISION_AGE_MS,
    requireDecisionId: true,
    requiredNodeIds: plan.nodes.map(node => node.id),
    canonicalRoot: effectiveProjectIdentity.canonicalRoot,  // F-4
  };
  let loaded;
  if (params.decision) {
    // Validate the complete in-memory shape before stamping. Stamping hashes
    // nested authoritative fields and must never itself dereference a partial
    // record before the fail-closed validator can classify it.
    const structural = validateDecision(
      { ...params.decision, planHash },
      { ...binding, requireDecisionId: false }
    );
    loaded = structural.ok
      ? validateDecision(stampDecision(structural.decision, planHash), binding)
      : structural;
  } else {
    loaded = params.decisionsDir
      ? loadBoundDecision(decisionPath(params.decisionsDir, params.executionId), binding)
      : { ok: false as const, code: "decision_absent" as const, reason: "no decision source configured" };
  }

  if (!loaded.ok) {
    params.auditLog.append("AUDIT_FAIL", params.executionId, {
      node_id: params.nodeId,
      audit_layer: "policy_decision",
      reason: loaded.reason,
      policy_deny_code: loaded.code,
      remediation_action: "human_required",
    });
    throw new Error(`execute-node: policy decision refused (${loaded.code}): ${loaded.reason}`);
  }

  // F-3: shared policy-source verification (CS-03 §6)
  const policyVerify = verifyPolicySource(loaded.decision.policySource, effectiveProjectIdentity.canonicalRoot);
  if (!policyVerify.ok) {
    params.auditLog.append("AUDIT_FAIL", params.executionId, {
      node_id: params.nodeId,
      audit_layer: "policy_decision",
      policy_deny_code: policyVerify.code,
      expected_policy_sha256: policyVerify.expectedSha256,
      observed_policy_sha256: policyVerify.observedSha256,
      policy_path: policyVerify.path,
      remediation_action: "human_required",
    });
    params.auditLog.append("NODE_FAILED", params.executionId, {
      node_id: params.nodeId,
      error: policyVerify.reason,
      reason: policyVerify.code,
    });
    throw new Error(`execute-node: ${policyVerify.code}: ${policyVerify.reason}`);
  }

  return loaded.decision;
}

/** Does a scoped-approval record cover this node in this execution? */
function nodeHasApproval(approvalsDir: string | undefined, executionId: string, node: DAGNode): boolean {
  if (!approvalsDir) return false;
  const ledger = loadLedger(ledgerPath(approvalsDir, executionId));
  return isPreApproved(ledger, { id: node.id, type: node.type }, executionId);
}

/**
 * Pass the decision to the bridge unchanged.
 * F-5: do NOT write `model` — consume np.modelId in the bridge directly via resolveNodeModel.
 * Every capability grant, modelTier, harness, provider, modelId and requireHumanApproval
 * are carried through unchanged.
 */
function decisionForBridge(decision: PolicyDecision): PolicyDecision {
  // F-5: pass the decision unchanged; the bridge reads modelId via resolveNodeModel.
  return decision;
}

/**
 * Assert executor identity BEFORE any executor is constructed (CS-04 §3).
 * Fires before `NODE_STARTED` and before any credential env var is read.
 */
function assertExecutorIdentity(
  np: NodePolicy,
  decision: PolicyDecision,
  params: ExecuteNodeParams,
  auditLog: AuditLog
): void {
  const executorKind: "claude" | "omnigent" = np.provider === null ? "claude" : "omnigent";

  // Check for competing authority inputs while enforcing
  if (params.policyConfig !== undefined) {
    auditLog.append("AUDIT_FAIL", params.executionId, {
      node_id: params.nodeId,
      audit_layer: "policy_decision",
      policy_deny_code: "decision_conflict",
      reason: "policyConfig supplied while enforcePolicy === true — competing authority",
      remediation_action: "human_required",
    });
    throw new Error(`execute-node: decision_conflict — policyConfig must not be supplied when enforcing`);
  }
  if (params.modelOverride !== undefined) {
    auditLog.append("AUDIT_FAIL", params.executionId, {
      node_id: params.nodeId,
      audit_layer: "policy_decision",
      policy_deny_code: "decision_conflict",
      reason: "modelOverride supplied while enforcePolicy === true — competing authority",
      remediation_action: "human_required",
    });
    throw new Error(`execute-node: decision_conflict — modelOverride must not be supplied when enforcing`);
  }

  // Check mandatory fields
  if (!np.harness || !("provider" in np) || !np.modelId) {
    auditLog.append("AUDIT_FAIL", params.executionId, {
      node_id: params.nodeId,
      audit_layer: "policy_decision",
      policy_deny_code: "decision_incomplete",
      reason: "NodePolicy is missing mandatory executor-identity fields (harness/provider/modelId)",
      remediation_action: "human_required",
    });
    throw new Error(`execute-node: decision_incomplete — mandatory executor-identity fields absent in NodePolicy for node "${params.nodeId}"`);
  }

  // executor kind must match decision.executor
  if (executorKind !== decision.executor) {
    auditLog.append("AUDIT_FAIL", params.executionId, {
      node_id: params.nodeId,
      audit_layer: "policy_decision",
      policy_deny_code: "executor_mismatch",
      reason: `derived executor kind "${executorKind}" does not match approved decision.executor "${decision.executor}"`,
      remediation_action: "human_required",
    });
    auditLog.append("NODE_FAILED", params.executionId, {
      node_id: params.nodeId,
      error: `executor_mismatch: derived "${executorKind}" vs approved "${decision.executor}"`,
      reason: "executor_mismatch",
    });
    throw new Error(`execute-node: executor_mismatch — derived executor "${executorKind}" does not match approved "${decision.executor}"`);
  }
}

/**
 * Smart executor selection (v5.0): try multiple strategies in order.
 * 1. If AEGIS_EXECUTOR env var is set, use claudeCliExecutor with that path.
 * 2. If claude CLI is available on PATH, use claudeCliExecutor.
 * 3. If ANTHROPIC_API_KEY is set, use claudeApiExecutor (direct API).
 * 4. Otherwise throw with actionable error message.
 */
async function resolveExecutor(
  concreteModel: string,
  availabilityCheck: () => Promise<boolean> = isExecutorAvailable
): Promise<{ executor: AgentExecutor; executorType: string }> {
  // Check for explicit AEGIS_EXECUTOR env var override
  if (process.env.AEGIS_EXECUTOR) {
    return {
      executor: makeClaudeCliExecutor(),
      executorType: "cli",
    };
  }

  // Try claude CLI
  const cliAvailable = await availabilityCheck();
  if (cliAvailable) {
    return {
      executor: makeClaudeCliExecutor(),
      executorType: "cli",
    };
  }

  // Fall back to Claude API if ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN) is set
  const anthropicKey = resolveAnthropicKey();
  if (anthropicKey) {
    const apiExecutor = await makeClaudeApiExecutor({
      model: concreteModel,
      apiKey: anthropicKey,
      baseUrl: resolveAnthropicBaseUrl(),
    });
    return {
      executor: apiExecutor,
      executorType: "api",
    };
  }

  // No executor available
  throw new Error(
    "claude CLI not found on PATH, and no fallback is configured. Either:\n" +
    "  1. Install Claude Code CLI (`npm install -g @anthropic-ai/claude-code`)\n" +
    "  2. Set ANTHROPIC_API_KEY environment variable to use the Claude API directly\n" +
    "  3. Set AEGIS_EXECUTOR to the path of the claude binary"
  );
}

/**
 * Enforce the pre-spawn gates. Throws (after writing NODE_FAILED, and WITHOUT
 * writing NODE_STARTED) when a gate blocks, mirroring the executor-preflight
 * pattern so the audit chain never carries a started event that can't complete.
 */
function enforceExecutionGates(
  node: DAGNode,
  decision: PolicyDecision,
  executionId: string,
  approvalsDir: string | undefined,
  auditLog: AuditLog
): void {
  const approved = nodeHasApproval(approvalsDir, executionId, node);

  // C3: hard-floor ops (production_deploy / credential_access) and L4-destructive
  // deletes ALWAYS require an explicit approval record — independent of whether
  // an autonomy block is configured. The floor lives on the execution path, not
  // only in the (opt-in) autonomy layer.
  const ops = deriveOperations(node);
  const hardFloor = ops.filter((op) => HARD_FLOOR_OPS.includes(op));
  const l4Destructive = node.risk_level === "L4" && ops.includes("file_delete");
  if ((hardFloor.length > 0 || l4Destructive) && !approved) {
    const detail = [...hardFloor, ...(l4Destructive ? ["L4_destructive"] : [])].join(", ");
    const error = `Node ${node.id} requires explicit approval: hard-floor operations detected: ${detail}`;
    auditLog.append("NODE_FAILED", executionId, {
      node_id: node.id,
      node_name: node.name,
      error,
      reason: "hard_floor_unapproved",
    });
    throw new Error(`execute-node: node ${node.id} failed: ${error}`);
  }

  // C1: a node PolicyGate marked requireHumanApproval cannot run unattended.
  //
  // Resolution fails closed: the previous `decision.nodes[node.id]?.
  // requireHumanApproval && !approved` evaluated to `undefined && ...` — i.e.
  // false — for a node the decision did not cover, so omission skipped the
  // approval gate entirely. A node absent from, or malformed in, an otherwise
  // valid decision now resolves to the DENY_ALL floor, whose
  // requireHumanApproval is true.
  const resolution = resolveNodePolicy(decision, node.id, node.type);
  const np = effectiveNodePolicy(resolution);
  if (np?.requireHumanApproval && !approved) {
    const error =
      resolution.status === "denied"
        ? `Node ${node.id} is not covered by the approved decision ` +
          `(${resolution.code}) and requires human approval before execution.`
        : `Node ${node.id} requires human approval before execution.`;
    auditLog.append("NODE_FAILED", executionId, {
      node_id: node.id,
      node_name: node.name,
      error,
      reason: "approval_required",
      ...(resolution.status === "denied" ? { policy_deny_code: resolution.code } : {}),
    });
    throw new Error(`execute-node: node ${node.id} failed: ${error}`);
  }
}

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

  // 0. Policy enforcement (security fix C1/C3). Gates run BEFORE any NODE_STARTED
  //    is written. The decision (injected → persisted → re-evaluated) is also
  //    handed to the bridge so the node spawns with ONLY its approved tools.
  let enforcementDecision: PolicyDecision | undefined = params.decision;
  if (params.enforcePolicy) {
    enforcementDecision = resolveEnforcementDecision(params, plan);
    enforceExecutionGates(node, enforcementDecision, executionId, params.approvalsDir, auditLog);
  } else if (!enforcementDecision && params.decisionsDir) {
    // A non-enforcing library caller may use a valid bound decision as a model
    // hint, but malformed or foreign state is never interpreted.
    const planHash = computePlanHash(plan);
    if (planHash !== undefined) {
      const loaded = loadBoundDecision(decisionPath(params.decisionsDir, executionId), {
        executionId,
        planHash,
        maxAgeMs: MAX_ENFORCEMENT_DECISION_AGE_MS,
        requiredNodeIds: plan.nodes.map(node => node.id),
      });
      if (loaded.ok) enforcementDecision = loaded.decision;
    }
  }

  // When enforcing, get the resolved node policy from the decision.
  // We need this BEFORE model/harness resolution so the enforcement path
  // reads from the decision, not from cfg or node hints.
  let enforcedNp: NodePolicy | undefined;
  if (params.enforcePolicy && enforcementDecision) {
    const npResolution = resolveNodePolicy(enforcementDecision, node.id, node.type);
    if (npResolution.status === "granted") {
      enforcedNp = npResolution.policy;
    }
    // denied/unenforced cases are handled by enforceExecutionGates which already ran
  }

  // 1. Resolve the model.
  // CS-04 enforcement path: use decision's modelTier + modelId directly.
  // Non-enforcement path: A persisted/injected PolicyDecision's hard `model`
  // override is the PRIMARY source (fix M1). Re-derivation via resolveNodeModel
  // (§D.4) is only a fallback for when no decision is available at all.
  let modelTier: string;
  let modelSource: string;
  let concreteModel: string;

  if (params.enforcePolicy && enforcedNp) {
    // CS-04 §3: harness/model read ONLY from decision, never from cfg/hints/env
    modelTier = enforcedNp.modelTier;
    concreteModel = enforcedNp.modelId;
    modelSource = "decision";
  } else {
    const decisionModel = enforcementDecision?.nodes[node.id]?.model;
    if (decisionModel) {
      modelTier = decisionModel;
      modelSource = "decision";
    } else {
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
      modelTier = res.model;
      modelSource = res.source;
    }
    // Non-enforcement concrete model resolution (v4.7)
    // On the non-enforced path, check cfg.harness first, then harness_hint,
    // so provider-backed harnesses resolve to the provider's model id rather
    // than the claude model id for the same tier.
    const providerForModel = (() => {
      if (params.enforcePolicy && enforcedNp) return enforcedNp.provider;
      const h = cfg.harness ?? node.harness_hint;
      if (h && h !== "claude") return getProviderForHarness(h)?.id ?? undefined;
      return undefined;
    })();
    const providerModelSpec = providerForModel ? resolveModelForProvider(modelTier as ModelTier, providerForModel) : null;
    concreteModel = providerModelSpec?.id ?? DEFAULT_MODEL_IDS[modelTier as keyof typeof DEFAULT_MODEL_IDS] ?? modelTier;
  }

  // 2. Resolve the harness (registry + allow-list, mirroring PolicyGate).
  const omnigentActive = params.omnigentActive ?? (omnigentConfigFromEnv() !== null);
  let harness: string;
  let harnessSource: string;
  let provider: string | null | undefined; // null for native claude, undefined for unenforced path

  if (params.enforcePolicy && enforcedNp) {
    // CS-04 §3: harness read ONLY from decision
    harness = enforcedNp.harness;
    harnessSource = "decision";
    provider = enforcedNp.provider; // null for anthropic-native
  } else {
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
    provider = harness === "claude" ? undefined : getProviderForHarness(harness)?.id;
  }

  // 1b. Provider endpoint — CS-04 §3: from decision.providerEndpoints on enforcement path.
  let endpoint: { baseUrl: string; apiKeyEnv: string } | null = null;
  if (params.enforcePolicy && enforcedNp && enforcedNp.provider !== null && enforcementDecision) {
    const ep = enforcementDecision.providerEndpoints?.[enforcedNp.provider];
    if (!ep) {
      // Provider endpoint missing from decision → reject (CS-04 §3)
      auditLog.append("AUDIT_FAIL", executionId, {
        node_id: node.id,
        audit_layer: "policy_decision",
        policy_deny_code: "decision_incomplete",
        reason: `provider "${enforcedNp.provider}" endpoint not found in decision.providerEndpoints`,
        remediation_action: "human_required",
      });
      auditLog.append("NODE_FAILED", executionId, {
        node_id: node.id, node_name: node.name,
        error: `decision_incomplete: provider "${enforcedNp.provider}" has no endpoint in decision`,
        reason: "decision_incomplete",
      });
      throw new Error(`execute-node: decision_incomplete — no endpoint for provider "${enforcedNp.provider}"`);
    }
    endpoint = ep;
  }

  // 3. Build the self-contained cold-start prompt (§B.3).
  // U044 / decision 3: every output path is scoped to THIS execution. Node
  // outputs live at <outputsDir>/<executionId>/<nodeId>/<nodeId>.txt, so two
  // executions sharing a node id can never name the same physical object.
  const executionOutputsDir = executionScopedOutputsDir(outputsDir, executionId);
  const contextPrompt = buildNodeContext(node, plan, { outputsDir: executionOutputsDir });

  // 3b. Resolve the workspace cwd for this node: file-writing nodes run inside
  //     the isolated workspace, read-only nodes run in Aegis's own cwd. We only
  //     override the bridge's executor when a cwd or a test factory is in play,
  //     so the no-workspace path still lets the bridge pick claude/Omnigent.
  const workspaceCwd = workspaceForNode(node, params.workspace);

  // CS-04 §3: assertExecutorIdentity BEFORE any executor is constructed.
  if (params.enforcePolicy && enforcedNp && enforcementDecision) {
    assertExecutorIdentity(enforcedNp, enforcementDecision, params, auditLog);
  }

  // Track which executor (CLI or API) we end up using for logging.
  let executorType = "unknown";

  let executorOverride: AgentExecutor | undefined = params.executor;
  if (!executorOverride && params.executorFactory) {
    executorOverride = params.executorFactory(workspaceCwd);
    executorType = "cli"; // executorFactory is CLI-based
  } else if (!executorOverride && harness !== "claude") {
    // CS-04 §4: provider-backed harness — use endpoint from decision (enforcement path)
    // or fall back to null (unenforced path uses registry defaults).
    const harnessEndpoint = endpoint ?? null;
    executorOverride = await getExecutorForHarness(harness, concreteModel, harnessEndpoint);
    executorType = `${harness || "openai-compat"}`;
  } else if (!executorOverride && harness === "claude") {
    // Smart selection: try CLI first, fall back to API.
    try {
      let resolvedExecutor: AgentExecutor | undefined;
      if (workspaceCwd) {
        // When a workspace cwd is set, always use a cwd-bound CLI executor.
        resolvedExecutor = makeClaudeCliExecutor({ cwd: workspaceCwd });
        executorType = "cli";
      } else {
        // Otherwise, use the smart resolver (CLI → API fallback).
        const resolved = await resolveExecutor(concreteModel, params.executorAvailabilityCheck);
        resolvedExecutor = resolved.executor;
        executorType = resolved.executorType;
      }
      executorOverride = resolvedExecutor;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      auditLog.append("NODE_FAILED", executionId, {
        node_id: node.id,
        node_name: node.name,
        error,
        reason: "executor_unavailable",
      });
      throw new Error(`execute-node: node ${node.id} failed: ${error}`);
    }
  }

  // 4. Spawn through the bridge. No auditLog is given to the bridge — this module
  //    owns the NODE_STARTED / NODE_COMPLETED events so they carry harness, model
  //    source, rationale, and cost. The bridge's default model is the resolved id,
  //    so every spawn (single or multi) runs on the right model.
  const bridge = new SubAgentBridge(executionId, {
    model: concreteModel,
    outputDir: executionOutputsDir,
    judge: deferredJudge,
    ...(enforcementDecision ? { decision: decisionForBridge(enforcementDecision) } : {}),
    ...(executorOverride ? { executor: executorOverride } : {}),
    ...(params.ledger ? { ledger: params.ledger } : {}),
  });

  // Gather plan hash for audit evidence (CS-04 §8)
  const planHashForAudit = computePlanHash(plan);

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
    executor_type: executorType,
    ...(provider !== undefined && provider !== null ? { provider } : {}),
    // CS-04 §8: new evidence fields
    ...(enforcementDecision ? {
      decision_id: (enforcementDecision as PolicyDecision & { decisionId?: string }).decisionId,
      policy_sha256: enforcementDecision.policySource?.sha256 ?? null,
      project: enforcementDecision.projectIdentity?.name,
      approved_harness: enforcedNp?.harness ?? harness,
      approved_provider: enforcedNp?.provider ?? null,
      approved_model_id: enforcedNp?.modelId ?? concreteModel,
      approved_executor: enforcementDecision.executor,
      provider_base_url: endpoint?.baseUrl ?? null,
      plan_hash: planHashForAudit,
    } : {}),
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
  const providerForCost = (provider !== undefined && provider !== null) ? provider : undefined;
  const cost = computeCost(result.inputTokens, result.outputTokens, concreteModel, providerForCost);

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
    // Artifact evidence (C16, C18). Without BOTH of these the event is
    // state-only and may never name an authoritative artifact — which is what
    // deliverable-authority and replay enforce on the read side.
    output_path: result.outputPath,
    output_sha256: createHash("sha256").update(result.output, "utf8").digest("hex"),
    output_bytes: Buffer.byteLength(result.output, "utf8"),
    ...(providerForCost !== undefined ? { provider: providerForCost } : {}),
    // CS-04 §8: new evidence fields for NODE_COMPLETED
    ...(enforcementDecision ? {
      decision_id: (enforcementDecision as PolicyDecision & { decisionId?: string }).decisionId,
      model_id: concreteModel,
      approved_model_id: enforcedNp?.modelId ?? concreteModel,  // F-5
      provider_base_url: endpoint?.baseUrl ?? null,
    } : {}),
  });

  return {
    node_id: node.id,
    status: "completed",
    model: modelTier,
    harness,
    ...(providerForCost !== undefined ? { provider: providerForCost } : {}),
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
