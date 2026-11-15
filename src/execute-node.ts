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
 * runtime. The bridge's execute() signature is untouched — this module wraps it.
 */

import {
  SubAgentBridge,
  claudeCliToolEnvelope,
  type AgentExecutor,
  type SubAgentSpec,
  type SubAgentResult,
  type AuditJudge,
} from "./subagent-bridge.js";
import { ClaudeCodeAdapter, roleContextManifestDigest } from "./claude-code-adapter.js";
import { getAlphaHarnessAdapterRegistry, HarnessAdapterRegistry } from "./harness-adapter.js";
import { workspaceForNode } from "./worktree-manager.js";
import { resolveStrategy } from "./node-execution-plan.js";
import { resolveNodeModel } from "./model-tiering.js";
import { resolveHarnessWithFallback } from "./harness-registry.js";
import { getProviderForHarness, resolveModelForProvider, type ModelTier } from "./provider-registry.js";
import { DEFAULT_MODEL_IDS } from "./model-selection.js";
import { computeCost } from "./pricing.js";
import { buildNodeContext, readDependencyOutput } from "./node-context.js";
import { omnigentConfigFromEnv } from "./omnigent-executor.js";
import { computeCostSummary } from "./cost-summary.js";
import { type PolicyConfig, type PolicyDecision, type NodePolicy, type ExecutableDecision } from "./policy-gate.js";
import { APPROVED_RUNTIME_CLASS, DEFAULT_INVOCATION_PROFILE_ID } from "./assignment/index.js";
import { gatedTaskFor, gatedTasks } from "./execution-gates.js";
import { planApprovalConfirmsGatedTask } from "./plan-approval.js";
import {
  computePlanHash,
  decisionPath,
  loadBoundDecision,
  MAX_ENFORCEMENT_DECISION_AGE_MS,
  stampDecision,
} from "./decision-store.js";
import { resolveNodePolicy, validateDecision } from "./policy-decision-guard.js";
import { executionScopedOutputsDir, observeIdentity, type IdentitySnapshot } from "./output-paths.js";
import { captureDeclaredArtifacts, type ArtifactRootAuthority } from "./artifact-subject.js";
import { classifyPlanVersion, type ArtifactCaptureEvidence } from "./artifact-scope.js";
import { createHash, randomUUID } from "crypto";
import { realpathSync } from "fs";
import { resolve } from "path";
import { isPreApproved, ledgerPath, loadLedger } from "./approval-ledger.js";
import type { DAGPlan, DAGNode } from "./decomposer.js";
import type { AuditLog, CostSummaryFields } from "./audit-log.js";
import type { CostLedger } from "./cost-ledger.js";
import type { PatternStore } from "./pattern-store.js";
import type { ProjectContext, ProjectIdentity } from "./project-context.js";
import { verifyPolicySource } from "./policy-source-verify.js";
import { ExecutionDispatchOwnershipError } from "./execution-lock.js";
import { openDelegation } from "./delegation.js";
import { delegationTargetsFor, type DelegationGrant } from "./delegation-grant.js";
import {
  canonicalExecutorIdentityMaterial,
  validateExecutorIdentity,
  verifyLocalExecutorIdentity,
  type ExecutorIdentityVerification,
} from "./executor-identity.js";
import { capabilityEnvelopeForNode, validateExecutionCapabilityFeasibility } from "./planner-feasibility.js";
import { toolActivityRecord, unavailableReasonForFailure, type ToolActivityInvocation } from "./tool-activity.js";
import { loadAuthoritativeWorkerSource } from "./worker-authority-source.js";
import {
  AgentInvocationError,
  bindInvocationAuthorityFromSource,
  adapterIdForHarness,
  CLAUDE_SECURITY_TOOL_DENIALS,
  catalogIdentityBinding,
  computeAssignmentDigest,
  createBoundedContext,
  createToolCapabilityEnvelope,
  createWorkingDirectoryAuthority,
  invocationProvenanceFromResult,
  sha256Json,
  validateWorkerAuthorityAgainstPlan,
  type AgentInvocation,
  type InvocationAuthority,
  type PolicySourceIdentity,
  type ProjectIdentityBinding,
  type ToolCapabilityEnvelope,
  type WorkingDirectoryAuthority,
  type WorkerInvocationInput,
} from "./agent-invocation.js";
import {
  CancellationAdmissionBlockedError,
  appendInvocationAdmission,
  appendInvocationSettlement,
  ensureCoverageAnchor,
} from "./cancellation.js";

// ─── Types ────────────────────────────────────────────────────────────────────

/** Deterministic text check; never calls a model, a Judge or an agent. */
export type OutputContract = (input: { nodeId: string; nodeName: string; description: string; output: string }) =>
  { ok: true } | { ok: false; reason: string };

export interface ExecuteNodeParams {
  plan: DAGPlan;
  nodeId: string;
  executionId: string;
  /** Audit log the NODE_STARTED / NODE_COMPLETED events are written to. */
  auditLog: AuditLog;
  /**
   * Runtime-owned final check immediately before NODE_STARTED and every
   * concrete worker invocation. A lost dispatch owner must leave no invented
   * NODE_FAILED/ABORTED evidence behind.
   */
  beforeWorkerInvocation?: () => void;
  /** Directory holding `<id>.txt` outputs (read deps, save this node's output). */
  outputsDir: string;
  /** Policy config that feeds model/harness resolution (modelOverrides, strategy, floors, allow-lists). */
  policyConfig?: PolicyConfig;
  /** `--model` user override (tier or concrete id). Honored within the risk floor. */
  modelOverride?: string;
  /**
   * Legacy test seam, available only through `executeNodeForTest`.
   *
   * P0-B2 Issue 1: supplying this while `enforcePolicy === true` is a competing
   * executor authority and is REFUSED (`decision_conflict`) — it can no longer
   * replace the approved executor. Enforced tests use
   * `testExecutorTransport` instead, which sits BELOW the authority boundary.
   */
  executor?: AgentExecutor;
  /**
   * TEST-ONLY transport seam, consulted strictly BELOW the approved-executor
   * authority boundary (design §4, "internal dependency parameter used only
   * below an already-established approved executor boundary").
   *
   * Every authority check still runs first: the decision must carry a valid
   * approved executor identity, `assertExecutorIdentity` must pass, and the
   * approved class must be honored. Only then does this replace the concrete
   * transport, so an enforced test can avoid spawning a real subprocess without
   * being able to skip a single descriptor check.
   *
   * It is not reachable from any production entrypoint: neither `bin/aegis.js`
   * nor the orchestration runtime's own dispatch sets it (asserted by test
   * C3-T3). It exists so closing the production bypass does not require a
   * production bypass to keep tests running.
   */
  testExecutorTransport?: AgentExecutor;
  /**
   * Opt-in, deterministic per-node output contract (R3 verification only).
   * Checked synchronously on the node's actual returned text after the worker
   * settles and BEFORE NODE_COMPLETED is appended, so a mismatch (or a checker
   * that throws) records NODE_FAILED `output_contract_mismatch` and no
   * dependent is released. Absent by default: production plans never set it.
   */
  outputContract?: OutputContract;
  /**
   * Isolated workspace directory (worktree-manager). When set, file-writing
   * nodes (implement) run with cwd = workspace so the spawned worker
   * writes its deliverable there instead of into Aegis's own source tree.
   * Read-only nodes ignore it. Omit (or pass with a read-only node) to run in
   * Aegis's own cwd — today's behavior.
   */
  workspace?: string;
  /**
   * The project's registered target directory (`aegis project init
   * --working-dir <dir>`), read fresh from persisted project config by the
   * orchestration runtime for every wave. Unlike `workspace` (an isolated,
   * per-node worktree, opt-in and currently unused by the real run path),
   * this is the authoritative execution root for an execution bound to an
   * external project: it applies to EVERY node type, including read-only
   * ones, so research/review see the same directory implement/deliver write
   * to. Used only when `workspace` does not already resolve a cwd for this
   * node. Omitted entirely for projects with no registered working
   * directory (e.g. Aegis operating on its own tree), which keeps today's
   * in-place behavior.
   */
  projectWorkingDirectory?: string;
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
   * Test seam for the executor preflight check (executeNodeForTest only, when no
   * executor or factory is supplied). Refused under enforcement.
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
   * This flag is required by the public `executeNode` API. `false` is accepted
   * only as an explicit fail-closed request; it never selects an executor.
   * Legacy fixture callers use the explicitly named `executeNodeForTest` helper,
   * which requires an injected executor/factory and never falls back to a real
   * harness or provider.
   */
  enforcePolicy: boolean;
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
   * Persisted project stores used to resolve the authoritative RunRecord and
   * PlanGraph. This is required together with `authoritativeRunId` when
   * `enforcePolicy === true`; the caller's plan/decision/path cannot stand in
   * for the persisted graph identity.
   */
  projectCtx?: ProjectContext;
  /** Persisted RunRecord identity whose graph and execution decision authorize this node. */
  authoritativeRunId?: string;
  /** A delegating Claude parent's `--max-turns`; absent leaves the CLI default. */
  delegationParentMaxTurns?: number;
}

/**
 * Explicit test-only compatibility surface for the former low-level executor.
 * It is intentionally separate from `executeNode`: without an injected test
 * executor/factory it refuses before model, harness, or provider selection.
 * Production callers must use the governed public API instead.
 */
export type ExecuteNodeTestParams = Omit<ExecuteNodeParams, "enforcePolicy"> & {
  enforcePolicy?: boolean;
};

export interface ExecuteNodeResult {
  node_id: string;
  status: "completed";
  model: string;            // resolved tier (opus|sonnet|haiku)
  harness: string;
  /** Backing provider id (v4.7) for a non-claude harness, e.g. "deepseek". Undefined for claude. */
  provider?: string;
  input_tokens: number;
  output_tokens: number;
  /** Absent when the model has no Aegis price (the codex worker): unknown, not $0. */
  cost_usd?: number;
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
 * post-wave audit pass (SKILL Step 6/7). So we inject an inert judge to keep
 * the bridge from making a real adversarial-review LLM call here — the static
 * layer still runs but writes nothing (no auditLog is given to the bridge).
 * Its non-finite score is intentionally unusable as a candidate score.
 */
const deferredJudge: AuditJudge = async () => ({
  passed: true,
  overallScore: Number.NaN,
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

const WORKER_CONTEXT_MAX_BYTES = 512 * 1024;

function workerProjectIdentityBinding(projectIdentity: ProjectIdentity): ProjectIdentityBinding {
  return {
    name: projectIdentity.name,
    canonical_root: projectIdentity.canonicalRoot,
    identity_digest: sha256Json({
      name: projectIdentity.name,
      canonical_root: projectIdentity.canonicalRoot,
    }),
  };
}

function workerPolicySourceIdentity(source: PolicyDecision["policySource"]): PolicySourceIdentity {
  return {
    path: source.path,
    present: source.present,
    sha256: source.sha256,
    signature: source.signature,
  };
}

function workerAssignmentDigest(nodePolicy: NodePolicy): string {
  if (nodePolicy.harness !== "claude" && nodePolicy.harness !== "codex" && nodePolicy.harness !== "deepseek-acp") {
    throw new AgentInvocationError(
      "NO_APPROVED_RUNTIME",
      `worker assignment is bound to unsupported harness "${nodePolicy.harness}"`,
    );
  }
  const catalog = catalogIdentityBinding();
  return computeAssignmentDigest({
    role: "task_executor",
    harness_id: nodePolicy.harness,
    model_id: nodePolicy.modelId,
    model_tier: nodePolicy.modelTier,
    invocation_profile_id: DEFAULT_INVOCATION_PROFILE_ID,
    catalog,
    reason_codes: nodePolicy.assignment?.reasonCodes ?? [],
    applied_constraints: {
      node_id: nodePolicy.nodeId,
      node_type: nodePolicy.nodeType,
      effective_risk: nodePolicy.effectiveRisk,
      allow_file_write: nodePolicy.allowFileWrite,
      allow_shell: nodePolicy.allowShell,
      allow_network: nodePolicy.allowNetwork,
      allow_git_ops: nodePolicy.allowGitOps,
      require_human_approval: nodePolicy.requireHumanApproval,
    },
  });
}

function workerWorkingDirectory(
  workspaceCwd: string | undefined,
  projectIdentity: ProjectIdentity,
): WorkingDirectoryAuthority {
  // The worker receives an explicit, canonical cwd: the caller-resolved
  // `workspaceCwd` (isolated worktree, or the project's registered working
  // directory — see the call site) when one is bound, else this process's own
  // cwd for a project with no registered target. No role context is selected
  // here.
  const candidate = workspaceCwd ?? process.cwd();
  const absolute = resolve(candidate);
  let cwd = absolute;
  try {
    cwd = realpathSync(absolute);
  } catch {
    // The adapter will fail closed on an unavailable cwd. Keeping the bound
    // absolute path preserves the actual error at the final authority check.
  }
  return createWorkingDirectoryAuthority({
    kind: "worker_workspace",
    cwd,
    projectIdentityDigest: workerProjectIdentityBinding(projectIdentity).identity_digest,
    contextManifestDigest: roleContextManifestDigest(cwd),
    claudeMdPolicy: "explicit_worker_context",
  });
}

function workerErrorProvenance(
  authority: InvocationAuthority,
  nodeId: string,
  error: unknown,
): Record<string, unknown> {
  const invocationError = error instanceof AgentInvocationError ? error : undefined;
  const invoked = invocationError?.model_id_invoked ?? null;
  return {
    role: authority.role,
    invocation_authority_id: authority.invocation_authority_id,
    harness_id_bound: authority.harness_id_bound,
    harness_adapter_id: adapterIdForHarness(authority.harness_id_bound),
    executor_identity_digest: sha256Json(canonicalExecutorIdentityMaterial(authority.approved_executor)),
    model_id_bound: authority.model_id_bound,
    model_id_attempted: invocationError?.model_id_attempted || authority.model_id_bound,
    ...(invoked !== null ? { model_id_invoked: invoked } : {}),
    invocation_profile_id: authority.invocation_profile_id,
    invocation_call_id: authority.invocation_call_id,
    run_id: authority.run_id,
    execution_id: authority.execution_id,
    node_id: nodeId,
    outcome: "failed",
    failure_code: invocationError?.code ?? "HARNESS_INVOCATION_FAILED",
  };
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

  // P0-B2 Issue 1/2: a caller-supplied executor is REFUSED under enforcement, not
  // validated after the fact. An `AgentExecutor` is an opaque closure, so no token
  // the supplier attaches to it can bind what it spawns — the only sound rule is
  // that Aegis constructs the executor from the approved identity and never accepts
  // one. The same applies to a factory (its output is equally opaque) and to the
  // availability probe (it selects the executor class). These are competing
  // authority inputs exactly like `policyConfig` and `modelOverride` below.
  const competingExecutorInput =
    params.executor !== undefined
      ? "executor"
      : params.executorFactory !== undefined
        ? "executorFactory"
        : params.executorAvailabilityCheck !== undefined
          ? "executorAvailabilityCheck"
          : null;
  if (competingExecutorInput !== null) {
    auditLog.append("AUDIT_FAIL", params.executionId, {
      node_id: params.nodeId,
      audit_layer: "policy_decision",
      policy_deny_code: "decision_conflict",
      reason: `${competingExecutorInput} supplied while enforcePolicy === true — competing executor authority`,
      remediation_action: "human_required",
    });
    throw new Error(
      `execute-node: decision_conflict — ${competingExecutorInput} must not be supplied when enforcing; ` +
        "the executor is constructed from the approved decision identity"
    );
  }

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

  // C3: the decision's approved executor identity is authority. `validateDecision`
  // already refused a decision without one, so reaching here without a valid
  // identity is a contract violation, not a runtime condition — it still fails
  // closed rather than trusting the surrounding code.
  const approvedExecutor = validateExecutorIdentity(
    (decision as PolicyDecision & { approvedExecutor?: unknown }).approvedExecutor
  );
  if (!approvedExecutor.ok) {
    auditLog.append("AUDIT_FAIL", params.executionId, {
      node_id: params.nodeId,
      audit_layer: "policy_decision",
      policy_deny_code: "decision_incomplete",
      reason: `approved executor identity is absent or malformed: ${approvedExecutor.reason}`,
      remediation_action: "human_required",
    });
    throw new Error(
      `execute-node: decision_incomplete — approved executor identity is absent or malformed`
    );
  }

  // A-S6: the executor CLASS is fixed at approval. A node whose approved policy
  // is not Anthropic-native cannot run under a local-CLI identity, and a local
  // identity can never be silently substituted by an API/provider executor.
  // Codex Worker MVP: a codex node runs only under the decision's own approved
  // Codex identity (a second local CLI captured at approval).
  const codexIdentityOk = np.harness === "codex" &&
    validateExecutorIdentity((decision as PolicyDecision & { approvedCodexExecutor?: unknown }).approvedCodexExecutor).ok;
  // DeepSeek Harness: likewise, under the decision's own approved DeepSeek identity.
  const deepseekIdentityOk = np.harness === "deepseek-acp" &&
    validateExecutorIdentity((decision as PolicyDecision & { approvedDeepseekExecutor?: unknown }).approvedDeepseekExecutor).ok;
  if (executorKind !== "claude" || (np.harness !== "claude" && !codexIdentityOk && !deepseekIdentityOk)) {
    auditLog.append("AUDIT_FAIL", params.executionId, {
      node_id: params.nodeId,
      audit_layer: "policy_decision",
      policy_deny_code: "executor_mismatch",
      reason:
        `node approves harness "${np.harness}" / provider ${JSON.stringify(np.provider)}, ` +
        `which cannot be honored by the approved "${approvedExecutor.identity.kind}" executor identity`,
      remediation_action: "human_required",
    });
    auditLog.append("NODE_FAILED", params.executionId, {
      node_id: params.nodeId,
      error: `executor_mismatch: approved executor class cannot serve harness "${np.harness}"`,
      reason: "executor_mismatch",
    });
    throw new Error(
      `execute-node: executor_mismatch — approved executor identity "${approvedExecutor.identity.kind}" ` +
        `cannot serve harness "${np.harness}"`
    );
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
 * Enforce the pre-spawn gates. Throws (after writing NODE_FAILED, and WITHOUT
 * writing NODE_STARTED) when a gate blocks, mirroring the executor-preflight
 * pattern so the audit chain never carries a started event that can't complete.
 */
function enforceExecutionGates(
  plan: DAGPlan,
  node: DAGNode,
  decision: PolicyDecision,
  executionId: string,
  approvalsDir: string | undefined,
  auditLog: AuditLog
): void {
  // PA-2: one canonical gated-task derivation (src/execution-gates.ts) decides
  // WHETHER this node needs explicit authorization. The approval primitive,
  // governance projection and CLI show and confirm exactly this set.
  const gated = gatedTaskFor(node, decision);
  if (gated === null) return;

  // Explicit authorization is either (A) the verified run-level plan approval,
  // bound to this exact plan and decision, confirming this node (HD-1 Option
  // A), or (B) the unchanged legacy approval-ledger grant.
  const approved =
    nodeConfirmedByPlanApproval(plan, decision, executionId, approvalsDir, node.id) ||
    nodeHasApproval(approvalsDir, executionId, node);

  // C3: hard-floor ops (production_deploy / credential_access) and L4-destructive
  // deletes ALWAYS require an explicit approval record — independent of whether
  // an autonomy block is configured. The floor lives on the execution path, not
  // only in the (opt-in) autonomy layer.
  const hardFloor = gated.reasons.flatMap((reason) => reason.kind === "hard_floor" ? [reason.op] : []);
  const l4Destructive = gated.reasons.some((reason) => reason.kind === "l4_destructive");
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
  // requireHumanApproval is true (and which plan approval can never confirm).
  if (gated.reasons.some((reason) => reason.kind === "policy_requires_approval") && !approved) {
    const resolution = resolveNodePolicy(decision, node.id, node.type);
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

/**
 * PA-2: is this gated node confirmed by the verified plan approval bound to
 * the CURRENT plan and decision? The gated set is recomputed from the same
 * authoritative plan/decision this execution uses, so a changed plan, decision
 * or derivation can never inherit an older confirmation.
 */
function nodeConfirmedByPlanApproval(
  plan: DAGPlan,
  decision: PolicyDecision,
  executionId: string,
  approvalsDir: string | undefined,
  nodeId: string,
): boolean {
  if (!approvalsDir) return false;
  const planHash = computePlanHash(plan);
  const decisionId = (decision as PolicyDecision & { decisionId?: unknown }).decisionId;
  if (planHash === undefined || typeof decisionId !== "string" || decisionId.length === 0) return false;
  let set;
  try {
    set = gatedTasks(plan, decision);
  } catch {
    return false;
  }
  return planApprovalConfirmsGatedTask(approvalsDir, executionId, { planHash, decisionId, set }, nodeId);
}

/**
 * Revalidate graph requirements and the canonical effective worker envelope at
 * the last execution boundary. This is deliberately separate from admission:
 * direct execute-node callers and compatibility paths must not inherit trust
 * merely because a planner was expected to run earlier.
 */
function enforceExecutionCapabilityFeasibility(
  plan: DAGPlan,
  node: DAGNode,
  decision: PolicyDecision,
  executionId: string,
  auditLog: AuditLog,
): void {
  const validation = validateExecutionCapabilityFeasibility(plan, decision);
  if (validation.feasible) return;

  const relevant = validation.violations.filter((violation) => violation.nodeId === node.id);
  const reasons = (relevant.length > 0 ? relevant : validation.violations)
    .map((violation) => violation.reason)
    .join("; ");
  const reason = reasons || "execution capability feasibility validation failed";
  const authorityMismatch = relevant.some((violation) =>
    violation.reason.includes("plan_capability_ceiling") ||
    violation.reason.includes("non-canonical capability")
  );
  auditLog.append("AUDIT_FAIL", executionId, {
    node_id: node.id,
    audit_layer: "capability_feasibility",
    policy_deny_code: authorityMismatch
      ? "CAPABILITY_AUTHORITY_MISMATCH"
      : "CAPABILITY_FEASIBILITY_FAILED",
    ...(authorityMismatch ? { authority_mismatch: true } : {}),
    reason,
    remediation_action: "human_required",
  });
  auditLog.append("NODE_FAILED", executionId, {
    node_id: node.id,
    node_name: node.name,
    error: reason,
    reason: "capability_feasibility_failed",
    policy_deny_code: authorityMismatch
      ? "CAPABILITY_AUTHORITY_MISMATCH"
      : "CAPABILITY_FEASIBILITY_FAILED",
    ...(authorityMismatch ? { authority_mismatch: true } : {}),
  });
  throw new Error(`execute-node: capability_feasibility_failed — ${reason}`);
}

// ─── Core ─────────────────────────────────────────────────────────────────────

function rejectUnenforcedExecution(params: Pick<ExecuteNodeParams, "auditLog" | "executionId" | "nodeId">): never {
  params.auditLog.append("AUDIT_FAIL", params.executionId, {
    node_id: params.nodeId,
    audit_layer: "policy_decision",
    policy_deny_code: "decision_incomplete",
    reason: "authoritative policy-bound execution decision is required; enforcePolicy must be true",
    remediation_action: "human_required",
  });
  throw new Error(
    "execute-node: decision_incomplete — authoritative policy-bound execution is required; " +
      "use enforcePolicy: true with a valid decision",
  );
}

/**
 * Governed public execution boundary. Any omitted or false enforcement flag is
 * rejected before node hints, harnesses, providers, credentials, or executors
 * are inspected.
 */
export async function executeNode(params: ExecuteNodeParams): Promise<ExecuteNodeResult> {
  if (params.enforcePolicy !== true) rejectUnenforcedExecution(params);
  return executeNodeInternal(params);
}

/**
 * Test-only compatibility helper for unit fixtures that inject a transport.
 * It cannot reach the default CLI/API/provider selection because an explicit
 * executor or executor factory is mandatory on its ungoverned path.
 */
export async function executeNodeForTest(params: ExecuteNodeTestParams): Promise<ExecuteNodeResult> {
  if (params.enforcePolicy !== true && params.executor === undefined && params.executorFactory === undefined) {
    if (params.executorAvailabilityCheck !== undefined) {
      const available = await params.executorAvailabilityCheck();
      if (!available) {
        params.auditLog.append("NODE_FAILED", params.executionId, {
          node_id: params.nodeId,
          node_name: params.plan.nodes.find((node) => node.id === params.nodeId)?.name ?? params.nodeId,
          error: "claude CLI not found on PATH",
          reason: "executor_unavailable",
        });
        throw new Error("execute-node: node execution unavailable — claude CLI not found on PATH");
      }
    }
    throw new Error(
      "execute-node-test: injected executor or executorFactory is required; " +
        "real harness/provider resolution is disabled",
    );
  }
  return executeNodeInternal({ ...params, enforcePolicy: params.enforcePolicy === true });
}

/** Mutable per-node bookkeeping shared by the helpers below; nothing here is authority. */
interface NodeRunState {
  readonly capturesArtifacts: boolean;
  artifactRoot: ArtifactRootAuthority | undefined;
  executorType: string;
  /** C4 evidence: the verified identity behind an enforced execution. */
  executorVerification: Extract<ExecutorIdentityVerification, { ok: true }> | undefined;
  /** Additive evidence for every concrete worker child call in this node. */
  workerInvocationProvenance: Record<string, unknown>[];
  /** F8: per-invocation tool ledger entries (record-and-display only). */
  readonly workerToolActivity: ToolActivityInvocation[];
  /** F8 (L4-03): every admitted governed worker call with its adapter envelope. */
  readonly admittedWorkerEnvelopes: Map<string, ToolActivityInvocation["envelope"]>;
  readonly admittedInvocationIds: Set<string>;
  readonly settledInvocationIds: Set<string>;
  nodeInvocationCallId: string;
  nodeStarted: boolean;
  appendNodeStarted: () => void;
}

/** The policy decision, node policy, model, harness, provider and endpoint resolved for one node. */
interface NodeResolution {
  enforcementDecision: PolicyDecision | undefined;
  enforcedNp: NodePolicy | undefined;
  modelTier: string;
  modelSource: string;
  concreteModel: string;
  harness: string;
  harnessSource: string;
  provider: string | null | undefined;
  endpoint: { baseUrl: string; apiKeyEnv: string } | null;
}

/** Enforced-path preconditions: reload the persisted run/plan/decision authority and refuse any mismatch. */
function resolveAuthoritativeParams(params: ExecuteNodeParams): ExecuteNodeParams {
  if (params.enforcePolicy) {
    if (!params.projectCtx || !params.authoritativeRunId) {
      params.auditLog.append("AUDIT_FAIL", params.executionId, {
        node_id: params.nodeId,
        audit_layer: "capability_feasibility",
        policy_deny_code: "CAPABILITY_AUTHORITY_MISMATCH",
        authority_mismatch: true,
        reason: "enforced worker execution requires a persisted RunRecord/PlanGraph source",
        remediation_action: "human_required",
      });
      params.auditLog.append("NODE_FAILED", params.executionId, {
        node_id: params.nodeId,
        error: "enforced worker execution requires a persisted RunRecord/PlanGraph source",
        reason: "capability_feasibility_failed",
        policy_deny_code: "CAPABILITY_AUTHORITY_MISMATCH",
        authority_mismatch: true,
      });
      throw new Error(
        "execute-node: CAPABILITY_AUTHORITY_MISMATCH — persisted RunRecord/PlanGraph source is required when enforcePolicy === true",
      );
    }
    if (!params.projectIdentity) {
      params.auditLog.append("AUDIT_FAIL", params.executionId, {
        node_id: params.nodeId,
        audit_layer: "policy_decision",
        policy_deny_code: "decision_incomplete",
        reason: "projectIdentity not supplied for an enforced execution",
        remediation_action: "human_required",
      });
      throw new Error("execute-node: decision_incomplete — projectIdentity is required when enforcePolicy === true");
    }
    if (params.projectIdentity.canonicalRoot !== params.projectCtx.projectIdentity.canonicalRoot ||
        params.projectIdentity.name !== params.projectCtx.projectIdentity.name) {
      params.auditLog.append("AUDIT_FAIL", params.executionId, {
        node_id: params.nodeId,
        audit_layer: "capability_feasibility",
        policy_deny_code: "CAPABILITY_AUTHORITY_MISMATCH",
        authority_mismatch: true,
        reason: "execution project identity differs from the persisted project context",
        remediation_action: "human_required",
      });
      throw new Error("execute-node: CAPABILITY_AUTHORITY_MISMATCH — project identity differs from persisted project context");
    }
    const source = loadAuthoritativeWorkerSource(
      { projectContext: params.projectCtx, runId: params.authoritativeRunId },
      params.executionId,
      params.plan,
    );
    if (!source.ok) {
      const persistedDecisionFailure = source.causeCode !== undefined;
      const policyDenyCode = persistedDecisionFailure
        ? source.causeCode
        : "CAPABILITY_AUTHORITY_MISMATCH";
      params.auditLog.append("AUDIT_FAIL", params.executionId, {
        node_id: params.nodeId,
        audit_layer: persistedDecisionFailure ? "policy_decision" : "capability_feasibility",
        policy_deny_code: policyDenyCode,
        ...(persistedDecisionFailure ? {} : { authority_mismatch: true }),
        reason: source.reason,
        remediation_action: "human_required",
      });
      params.auditLog.append("NODE_FAILED", params.executionId, {
        node_id: params.nodeId,
        error: source.reason,
        reason: persistedDecisionFailure ? "policy_decision_refused" : "capability_feasibility_failed",
        policy_deny_code: policyDenyCode,
        ...(persistedDecisionFailure ? {} : { authority_mismatch: true }),
      });
      throw new Error(`execute-node: ${policyDenyCode} — ${source.reason}`);
    }
    // The persisted graph/decision pair is the sole authority. Keep caller
    // fields only as expected-value checks; never execute the caller's object.
    params = {
      ...params,
      plan: source.source.plan,
      decision: source.source.decision,
      decisionsDir: params.projectCtx.decisionsDir,
      projectIdentity: params.projectCtx.projectIdentity,
    };
  }
  return params;
}

/** Gate 0: resolve the enforcement decision (and, when enforcing, the granted NodePolicy) before any NODE_STARTED. */
function resolveEnforcementPolicy(
  params: ExecuteNodeParams,
  plan: DAGPlan,
  node: DAGNode,
): { enforcementDecision: PolicyDecision | undefined; enforcedNp: NodePolicy | undefined } {
  const { executionId, auditLog } = params;
  // 0. Policy enforcement (security fix C1/C3). Gates run BEFORE any NODE_STARTED
  //    is written. The decision (injected → persisted → re-evaluated) is also
  //    handed to the bridge so the node spawns with ONLY its approved tools.
  let enforcementDecision: PolicyDecision | undefined = params.decision;
  if (params.enforcePolicy) {
    enforcementDecision = resolveEnforcementDecision(params, plan);
    enforceExecutionCapabilityFeasibility(plan, node, enforcementDecision, executionId, auditLog);
    enforceExecutionGates(plan, node, enforcementDecision, executionId, params.approvalsDir, auditLog);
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
  return { enforcementDecision, enforcedNp };
}

/** Resolve the model tier, its source, and the concrete model id for a node. */
function resolveModelSelection(
  params: ExecuteNodeParams,
  node: DAGNode,
  cfg: PolicyConfig,
  enforcementDecision: PolicyDecision | undefined,
  enforcedNp: NodePolicy | undefined,
): { modelTier: string; modelSource: string; concreteModel: string } {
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
  return { modelTier, modelSource, concreteModel };
}

/** Resolve the harness, its source, and the provider (registry + allow-list, mirroring PolicyGate). */
function resolveHarnessSelection(
  params: ExecuteNodeParams,
  node: DAGNode,
  cfg: PolicyConfig,
  enforcedNp: NodePolicy | undefined,
): { harness: string; harnessSource: string; provider: string | null | undefined } {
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
      // Read only on this ungoverned test path; the enforced path takes the harness from the decision.
      const omnigentActive = params.omnigentActive ?? (omnigentConfigFromEnv() !== null);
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
  return { harness, harnessSource, provider };
}

/** Resolve the provider endpoint from the decision on the enforced path; refuses a missing endpoint. */
function resolveProviderEndpoint(
  params: ExecuteNodeParams,
  node: DAGNode,
  enforcedNp: NodePolicy | undefined,
  enforcementDecision: PolicyDecision | undefined,
): { baseUrl: string; apiKeyEnv: string } | null {
  const { executionId, auditLog } = params;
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
  return endpoint;
}

/** Verify every dependency has recorded output (NODE_FAILED otherwise) and build the cold-start prompt. */
function buildNodePrompt(
  params: ExecuteNodeParams,
  node: DAGNode,
  executionOutputsDir: string,
): string {
  const { plan, executionId, auditLog } = params;
  // A node whose dependency has no recorded, non-empty output is not started: a hand-off that carries nothing
  // must not run as if it had carried something (the context would only say "(no output recorded)").
  const missingDependencies = (node.depends_on ?? []).filter((depId) => {
    const text = readDependencyOutput(executionOutputsDir, depId);
    return text === null || text.trim().length === 0;
  });
  if (missingDependencies.length > 0) {
    const error = `node "${node.id}" depends on ${missingDependencies.map((d) => `"${d}"`).join(", ")}, which has no recorded output, so the node is not started`;
    auditLog.append("NODE_FAILED", executionId, { node_id: node.id, node_name: node.name, error, reason: "dependency_output_missing", missing_dependencies: missingDependencies });
    throw new Error(`execute-node: ${error}`);
  }
  const contextPrompt = buildNodeContext(node, plan, { outputsDir: executionOutputsDir });
  return contextPrompt;
}

/** Bind the artifact capture root once for this worker invocation (PA-8). */
function bindArtifactRoot(state: NodeRunState, root: string): void {
  if (!state.capturesArtifacts || state.artifactRoot !== undefined) return;
  let identity: IdentitySnapshot | null = null;
  try {
    identity = observeIdentity(root);
  } catch {
    identity = null;
  }
  state.artifactRoot = { root, identityBeforeInvocation: identity };
}

/** Tool-activity ledger for writing: recorded entries plus admitted-but-unsettled calls. */
function toolActivityForWrite(state: NodeRunState): ToolActivityInvocation[] {
  const seen = new Set(state.workerToolActivity.map((a) => a.invocation_call_id));
  const missing: ToolActivityInvocation[] = [...state.admittedWorkerEnvelopes]
    .filter(([id]) => !seen.has(id))
    // X1-04: an admitted call that execute-node itself settled (it stopped
    // the node while the call was in flight) has no transcript — it is
    // not_observed, not not_settled.
    .map(([id, envelope]) => ({ status: "unavailable", reason: state.settledInvocationIds.has(id) ? "not_observed" : "not_settled", invocation_call_id: id, envelope }));
  return [...state.workerToolActivity, ...missing];
}

/**
 * Enforced construction (P0-B2): build the worker executor from the approved
 * identity, preflight it (C4), and return the closure that invokes the harness
 * registry (with delegation endpoint and tool-activity ledger) per worker round.
 *
 * The executor is constructed from the approved identity only. It is never
 * supplied by the caller, never produced by a caller factory, and never chosen
 * from the environment or machine state: `AEGIS_EXECUTOR` is read only at
 * decision capture (decision-store.ts), and this path has no `which claude`
 * probe and no API fallback, so an approved local CLI cannot become an API
 * call (A-S6) and no factory output can move the approved path.
 */
function buildEnforcedWorkerExecutor(args: {
  params: ExecuteNodeParams;
  plan: DAGPlan;
  node: DAGNode;
  workspaceCwd: string | undefined;
  resolution: NodeResolution;
  workerHarness: "claude" | "codex" | "deepseek-acp";
  enforcedIdentity: unknown;
  state: NodeRunState;
}): AgentExecutor {
  const { params, plan, node, workspaceCwd, resolution, workerHarness, enforcedIdentity, state } = args;
  const { executionId, auditLog } = params;
  const { enforcementDecision, enforcedNp } = resolution;
  const { workerToolActivity, admittedWorkerEnvelopes, admittedInvocationIds, settledInvocationIds } = state;
  const identity = validateExecutorIdentity(enforcedIdentity);
  if (!identity.ok) {
    // Unreachable: validateDecision and assertExecutorIdentity both refuse a
    // decision without a valid identity. Fails closed regardless.
    auditLog.append("NODE_FAILED", executionId, {
      node_id: node.id,
      node_name: node.name,
      error: `approved executor identity is malformed: ${identity.reason}`,
      reason: "decision_incomplete",
    });
    throw new Error(`execute-node: decision_incomplete — approved executor identity is malformed`);
  }
  const boundDecision = enforcementDecision;
  if (!boundDecision) {
    throw new Error("execute-node: decision_incomplete — worker decision is absent");
  }
  // ── C4 authority-layer gate ────────────────────────────────────────────
  // Verify the approved executable BEFORE `NODE_STARTED` is written, so a
  // node whose executor already fails identity never produces a start record
  // and never reaches the spawn boundary at all. This is distinct from — and
  // does not replace — the immediate pre-spawn revalidation inside
  // `runClaudeCli`, which is the security-critical one and runs per spawn.
  const preflight = verifyLocalExecutorIdentity(identity.identity);
  if (!preflight.ok) {
    auditLog.append("AUDIT_FAIL", executionId, {
      node_id: node.id,
      audit_layer: "policy_decision",
      policy_deny_code: "executor_mismatch",
      reason: `approved executor failed revalidation (${preflight.code}): ${preflight.reason}`,
      remediation_action: "human_required",
    });
    auditLog.append("NODE_FAILED", executionId, {
      node_id: node.id,
      node_name: node.name,
      error: `executor identity revalidation failed (${preflight.code}): ${preflight.reason}`,
      reason: "executor_identity_mismatch",
    });
    // No fallback of any kind: not PATH, not a default binary, not the API.
    throw new Error(
      `execute-node: executor_identity_mismatch — ${preflight.code}: ${preflight.reason}`
    );
  }
  state.executorVerification = preflight;

  const workerDirectory = workerWorkingDirectory(workspaceCwd, params.projectIdentity!);
  bindArtifactRoot(state, workerDirectory.cwd);
  const workerRegistry = params.testExecutorTransport !== undefined
    ? new HarnessAdapterRegistry({
        claudeAdapter: new ClaudeCodeAdapter({ executor: params.testExecutorTransport }),
      })
    : getAlphaHarnessAdapterRegistry();
  const workerPlanHash = computePlanHash(plan);
  if (workerPlanHash === undefined) {
    throw new Error("execute-node: cannot establish worker plan identity");
  }
  const decisionId = (enforcementDecision as PolicyDecision & { decisionId?: string }).decisionId;
  if (!decisionId) {
    throw new Error("execute-node: decision_incomplete — worker decisionId is absent");
  }
  const workerExpiresAt = new Date(Date.parse(boundDecision.decidedAt) + 24 * 60 * 60 * 1000).toISOString();
  const canonicalWorkerEnvelope = capabilityEnvelopeForNode(node, boundDecision);
  let workerCallCount = 0;
  state.workerInvocationProvenance = [];
  const executor: AgentExecutor = async (prompt, tools, model): Promise<import("./subagent-bridge.js").ExecutorResult> => {
    if (model !== enforcedNp!.modelId) {
      throw new AgentInvocationError(
        "MODEL_ID_MISMATCH",
        `worker bridge supplied model "${model}" but NodePolicy binds "${enforcedNp!.modelId}"`,
        "",
        "task_executor",
        workerHarness,
        model,
        null,
        false,
      );
    }
    workerCallCount += 1;
    const input: WorkerInvocationInput = {
      kind: "worker_node_round",
      node_id: node.id,
      node_type: node.type,
      required_capabilities: node.required_capabilities ?? [],
      authoritative_goal: plan.goal,
      node_description: node.description,
      context_prompt: prompt,
      round_index: workerCallCount,
    };
    const context = createBoundedContext({
      node_id: node.id,
      node_type: node.type,
      execution_id: executionId,
      context_prompt: prompt,
    }, WORKER_CONTEXT_MAX_BYTES);
    const deniedTools = [...CLAUDE_SECURITY_TOOL_DENIALS]
      .filter((tool) => !tools.includes(tool));
    const toolEnvelope: ToolCapabilityEnvelope = createToolCapabilityEnvelope({
      envelopeId: `aegis:worker:${node.id}:${workerCallCount}`,
      allowedTools: tools,
      disallowedTools: deniedTools,
      // These fields describe the concrete filtered worker envelope, not the
      // raw PolicyGate flags. In particular U026 may remove Bash even when
      // allowShell is true, so metadata must not advertise an unavailable
      // shell capability.
      network: tools.some((tool) => tool === "WebSearch" || tool === "WebFetch") ? "node_policy" : false,
      fileWrite: tools.some((tool) => tool === "Write" || tool === "Edit" || tool === "NotebookEdit") ? "node_policy" : false,
      shell: tools.includes("Bash") ? "node_policy" : false,
      gitOps: canonicalWorkerEnvelope.capabilities.gitOps ? "node_policy" : false,
    });
    if (!params.projectCtx || !params.authoritativeRunId || !params.projectIdentity) {
      throw new AgentInvocationError(
        "AUTHORITY_MISMATCH",
        "worker dispatch has no persisted run/PlanGraph authority source",
        "",
        "task_executor",
        workerHarness,
        enforcedNp!.modelId,
      );
    }
    const authoritativeProjectContext = params.projectCtx;
    const authoritativeRunId = params.authoritativeRunId;
    const authority = bindInvocationAuthorityFromSource({
      run_id: authoritativeRunId,
      execution_id: executionId,
      role: "task_executor",
      project_identity: workerProjectIdentityBinding(params.projectIdentity!),
      policy_source_identity: workerPolicySourceIdentity(boundDecision.policySource),
      catalog_identity: catalogIdentityBinding(),
      assignment_digest: workerAssignmentDigest(enforcedNp!),
      harness_id_bound: workerHarness,
      model_id_bound: enforcedNp!.modelId,
      model_tier_bound: enforcedNp!.modelTier,
      invocation_profile_id: DEFAULT_INVOCATION_PROFILE_ID,
      approved_executor: identity.identity,
      source_binding: {
        kind: "node_policy",
        policy_decision_id: decisionId,
        node_id: node.id,
        node_type: node.type,
        required_capabilities: node.required_capabilities ?? [],
        policy_capabilities: {
          allowFileWrite: canonicalWorkerEnvelope.capabilities.fileWrite,
          allowShell: canonicalWorkerEnvelope.capabilities.shell,
          allowNetwork: canonicalWorkerEnvelope.capabilities.network,
          allowGitOps: canonicalWorkerEnvelope.capabilities.gitOps,
        },
        plan_hash: workerPlanHash,
        decision_id: decisionId,
        call_index: 1,
        max_calls: 1,
      },
      input,
      context,
      working_directory: workerDirectory,
      tool_capability_envelope: toolEnvelope,
      call_index: 1,
      max_calls: 1,
      expires_at: workerExpiresAt,
      authoritative_plan: plan,
      authoritative_decision: boundDecision,
    });
    const request: AgentInvocation = {
      authority,
      input,
      output_contract_id: "aegis.worker-output@existing",
      bounded_context: authority.bounded_context,
      tool_capability_envelope: authority.tool_capability_envelope,
      working_directory_authority: authority.working_directory_authority,
    };
    const workerAuthority = {
      projectContext: authoritativeProjectContext,
      runId: authoritativeRunId,
    } as const;
    // Preflight the exact source that the adapter will reload. This must run
    // before NODE_STARTED so a forged or stale direct-library authority
    // cannot leave execution evidence before the dispatch boundary rejects it.
    const loadedWorkerAuthority = loadAuthoritativeWorkerSource(
      workerAuthority,
      executionId,
      plan,
    );
    if (!loadedWorkerAuthority.ok) {
      throw new AgentInvocationError(
        "AUTHORITY_MISMATCH",
        `worker persisted authority refused (${loadedWorkerAuthority.code}): ${loadedWorkerAuthority.reason}`,
        authority.invocation_authority_id,
        authority.role,
        authority.harness_id_bound,
        authority.model_id_bound,
      );
    }
    const workerAuthorityValidation = validateWorkerAuthorityAgainstPlan(
      authority.source_binding,
      authority.tool_capability_envelope,
      plan,
      loadedWorkerAuthority.source.decision,
    );
    if (!workerAuthorityValidation.ok) {
      throw new AgentInvocationError(
        workerAuthorityValidation.code,
        workerAuthorityValidation.reason,
        authority.invocation_authority_id,
        authority.role,
        authority.harness_id_bound,
        authority.model_id_bound,
      );
    }
    try {
      params.beforeWorkerInvocation?.();
      const admitted = appendInvocationAdmission(auditLog, {
        execution_id: executionId,
        invocation_call_id: authority.invocation_call_id,
        role: authority.role,
        run_id: authority.run_id,
        node_id: node.id,
      });
      if (admitted === null) {
        throw new CancellationAdmissionBlockedError(executionId, authority.invocation_call_id);
      }
      admittedInvocationIds.add(authority.invocation_call_id);
      admittedWorkerEnvelopes.set(authority.invocation_call_id, claudeCliToolEnvelope(authority.tool_capability_envelope.allowed_tools));
      state.nodeInvocationCallId = authority.invocation_call_id;
      state.appendNodeStarted();
      // V1 Slice 2: when the approved decision lets this node delegate, the parent is
      // given the one Aegis delegation tool. The host that serves it is bound here, to
      // this invocation, and runs inside this process: it never starts another run.
      const delegating = delegationTargetsFor((boundDecision as { delegation?: DelegationGrant }).delegation, node.id).length > 0;
      const delegationEndpoint = delegating
        ? await openDelegation({
            runId: authority.run_id,
            executionId,
            projectIdentity: workerProjectIdentityBinding(params.projectIdentity!),
            policySourceIdentity: workerPolicySourceIdentity(boundDecision.policySource),
            workerAuthority,
            plan,
            decision: boundDecision as ExecutableDecision,
            decisionId,
            planHash: workerPlanHash,
            parent: { nodeId: node.id, nodeType: node.type, harness: workerHarness, invocationCallId: authority.invocation_call_id },
            auditLog,
            registry: workerRegistry,
          }, params.delegationParentMaxTurns !== undefined ? { parentMaxTurns: params.delegationParentMaxTurns } : {})
        : undefined;
      let invocationResult;
      try {
        invocationResult = await workerRegistry.invoke(
          request,
          workerAuthority,
          delegationEndpoint !== undefined ? { delegation: delegationEndpoint.surface } : undefined,
        );
      } finally {
        // Ends the endpoint and terminates any delegated child still running.
        await delegationEndpoint?.close();
      }
      appendInvocationSettlement(auditLog, {
        execution_id: executionId,
        invocation_call_id: authority.invocation_call_id,
        role: authority.role,
        run_id: authority.run_id,
        node_id: node.id,
        business_outcome: "completed",
        resource_outcome: "exited_and_closed",
        observed_by: "worker_harness_adapter",
        process_result: { kind: "adapter_returned", ok: true },
      });
      settledInvocationIds.add(authority.invocation_call_id);
      if (invocationResult.tool_activity !== undefined) workerToolActivity.push(invocationResult.tool_activity);
      state.workerInvocationProvenance.push({
        ...invocationProvenanceFromResult(authority, invocationResult, "completed"),
        ...{
          executor_identity_digest: sha256Json(canonicalExecutorIdentityMaterial(authority.approved_executor)),
          node_id: node.id,
        },
      });
      return {
        output: invocationResult.output,
        ...(invocationResult.token_data?.input_tokens !== undefined
          ? { inputTokens: invocationResult.token_data.input_tokens }
          : {}),
        ...(invocationResult.token_data?.output_tokens !== undefined
          ? { outputTokens: invocationResult.token_data.output_tokens }
          : {}),
        model: invocationResult.model_id_invoked ?? undefined,
      };
    } catch (error) {
      if (admittedInvocationIds.has(authority.invocation_call_id) &&
          !settledInvocationIds.has(authority.invocation_call_id) &&
          !(error instanceof CancellationAdmissionBlockedError)) {
        appendInvocationSettlement(auditLog, {
          execution_id: executionId,
          invocation_call_id: authority.invocation_call_id,
          role: authority.role,
          run_id: authority.run_id,
          node_id: node.id,
          business_outcome: "failed",
          resource_outcome: error instanceof AgentInvocationError && error.model_id_invoked !== null
            ? "unknown"
            : "spawn_failed",
          observed_by: "worker_harness_adapter",
          process_result: { kind: "adapter_error", message: error instanceof Error ? error.message : String(error) },
        });
        settledInvocationIds.add(authority.invocation_call_id);
      }
      if (!(error instanceof ExecutionDispatchOwnershipError)) {
        state.workerInvocationProvenance.push(workerErrorProvenance(authority, node.id, error));
      }
      // F8: an admitted invocation that failed left no readable transcript;
      // record that explicitly (never as zero calls). The envelope is the
      // exact argv the adapter builds for this authority.
      if (admittedInvocationIds.has(authority.invocation_call_id) &&
          !(error instanceof CancellationAdmissionBlockedError) &&
          !(error instanceof ExecutionDispatchOwnershipError)) {
        // L3-04: the adapter attaches the ledger when the transcript was read
        // before the call failed (e.g. an is_error envelope).
        const carried = (error as { toolActivity?: ToolActivityInvocation }).toolActivity;
        workerToolActivity.push(carried !== undefined && carried.invocation_call_id === authority.invocation_call_id
          ? carried
          : {
              status: "unavailable",
              reason: unavailableReasonForFailure(error instanceof Error ? error.message : String(error)),
              invocation_call_id: authority.invocation_call_id,
              envelope: claudeCliToolEnvelope(authority.tool_capability_envelope.allowed_tools),
            });
      }
      throw error;
    }
  };
  state.executorType = "cli";
  return executor;
}

/** Build the NODE_STARTED appender; it writes the event once with harness, model, and verified-executor evidence. */
function createNodeStartedAppender(args: {
  params: ExecuteNodeParams;
  node: DAGNode;
  resolution: NodeResolution;
  planHashForAudit: string | undefined;
  state: NodeRunState;
}): () => void {
  const { params, node, resolution, planHashForAudit, state } = args;
  const { executionId, auditLog } = params;
  const { enforcementDecision, enforcedNp, modelTier, modelSource, concreteModel, harness, harnessSource, provider, endpoint } = resolution;
  return () => {
    if (state.nodeStarted) return;
    state.nodeStarted = true;
    auditLog.append("NODE_STARTED", executionId, {
      node_id: node.id,
      invocation_call_id: state.nodeInvocationCallId,
      node_name: node.name,
      node_type: node.type,
      model: concreteModel,
      model_tier: modelTier,
      model_source: modelSource,
      harness,
      harness_source: harnessSource,
      ...(node.model_rationale !== undefined ? { model_rationale: node.model_rationale } : {}),
      executor_type: state.executorType,
      ...(provider !== undefined && provider !== null ? { provider } : {}),
      // C4 §15: VERIFIED executor evidence — projected from the verification
      // result, never from a caller-set label. Present only when an enforced
      // execution actually revalidated its approved executable. Carries no
      // secret, no credential and no file content.
      ...(state.executorVerification ? {
        executor_resolved_path: state.executorVerification.resolvedPath,
        executor_content_sha256: state.executorVerification.contentSha256,
        executor_platform: state.executorVerification.platform,
        executor_identity_verified_at: state.executorVerification.verifiedAt,
      } : {}),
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
      // ── P3-D additive ──
      invocation_profile_id: DEFAULT_INVOCATION_PROFILE_ID,
      runtime_class: APPROVED_RUNTIME_CLASS,
      // P3-D-R1: verbatim projection from authoritative NodePolicy carrier.
      // Three-state contract: engaged/not-engaged emit both fields; unavailable omits both.
      ...(params.enforcePolicy && enforcedNp?.assignment !== undefined
        ? {
            assignment_engaged: enforcedNp.assignment.engaged,
            assignment_reason_codes: enforcedNp.assignment.reasonCodes,
          }
        : {}),
    });
  };
}

/** Non-governed compatibility path: admit the single direct invocation and write NODE_STARTED. */
function admitDirectInvocation(params: ExecuteNodeParams, node: DAGNode, state: NodeRunState): void {
  const { executionId, auditLog } = params;
  params.beforeWorkerInvocation?.();
  const directRunId = params.authoritativeRunId ?? `legacy_${executionId}`;
  const admitted = appendInvocationAdmission(auditLog, {
    execution_id: executionId,
    invocation_call_id: state.nodeInvocationCallId,
    role: "task_executor",
    run_id: directRunId,
    node_id: node.id,
  });
  if (admitted === null) throw new CancellationAdmissionBlockedError(executionId, state.nodeInvocationCallId);
  state.admittedInvocationIds.add(state.nodeInvocationCallId);
  state.appendNodeStarted();
}

/** Non-enforced compatibility path: bind the capture root to the worker's resolved cwd, once, before it runs. */
function bindFallbackArtifactRoot(state: NodeRunState, workspaceCwd: string | undefined): void {
  const absolute = resolve(workspaceCwd ?? process.cwd());
  let physical = absolute;
  try {
    physical = realpathSync(absolute);
  } catch {
    // capture fails closed on an unavailable root
  }
  bindArtifactRoot(state, physical);
}

/**
 * A run executes exactly one worker process per approved task. A node that
 * carries a non-single strategy is refused before any worker is admitted or
 * spawned: NODE_FAILED is written (same fields as a dispatch failure) and the
 * node throws. There is no multi-worker execution path to fall back to.
 */
function refuseMultiWorkerStrategy(params: ExecuteNodeParams, node: DAGNode, state: NodeRunState): void {
  let error: string;
  try {
    const strategy = resolveStrategy(node);
    if (strategy === "single") return;
    error =
      `decision_incomplete: strategy "${strategy}" cannot execute under policy enforcement — ` +
      "the approved decision authorizes exactly one worker per node";
  } catch (err) {
    // moa is hard-disabled (capability_disabled): record that refusal as-is.
    error = err instanceof Error ? err.message : String(err);
  }
  params.auditLog.append("NODE_FAILED", params.executionId, {
    node_id: node.id,
    node_name: node.name,
    error,
    invocation_call_id: state.nodeInvocationCallId,
  });
  throw new Error(`execute-node: node ${node.id} failed: ${error}`);
}

/** Dispatch the node through the bridge (exactly one worker), writing NODE_FAILED/settlement on error. */
async function dispatchNode(args: {
  params: ExecuteNodeParams;
  node: DAGNode;
  bridge: SubAgentBridge;
  contextPrompt: string;
  state: NodeRunState;
}): Promise<SubAgentResult> {
  const { params, node, bridge, contextPrompt, state } = args;
  const { executionId, auditLog } = params;
  let result: SubAgentResult;
  try {
    const spec: SubAgentSpec = {
      nodeId: node.id,
      nodeName: node.name,
      nodeType: node.type,
      contextPrompt,
      description: contextPrompt,
    };
    result = await bridge.execute(spec, executionId);
  } catch (err) {
    if (err instanceof ExecutionDispatchOwnershipError || err instanceof CancellationAdmissionBlockedError) throw err;
    const error = err instanceof Error ? err.message : String(err);
    if (state.admittedInvocationIds.has(state.nodeInvocationCallId) && !state.settledInvocationIds.has(state.nodeInvocationCallId)) {
      appendInvocationSettlement(auditLog, {
        execution_id: executionId,
        invocation_call_id: state.nodeInvocationCallId,
        role: "task_executor",
        run_id: params.authoritativeRunId ?? `legacy_${executionId}`,
        node_id: node.id,
        business_outcome: "failed",
        resource_outcome: "spawn_failed",
        observed_by: "execute_node",
        process_result: { kind: "executor_error", message: error },
      });
      state.settledInvocationIds.add(state.nodeInvocationCallId);
    }
    auditLog.append("NODE_FAILED", executionId, {
      node_id: node.id,
      node_name: node.name,
      error,
      invocation_call_id: state.nodeInvocationCallId,
      ...(state.workerInvocationProvenance.length > 0
        ? {
            invocation_provenance: state.workerInvocationProvenance.length === 1
              ? state.workerInvocationProvenance[0]
              : state.workerInvocationProvenance,
          }
        : {}),
      ...(state.admittedWorkerEnvelopes.size > 0 ? { tool_activity: toolActivityRecord(toolActivityForWrite(state)) } : {}),
    });
    throw new Error(`execute-node: node ${node.id} failed: ${error}`);
  }

  if (state.admittedInvocationIds.has(state.nodeInvocationCallId) && !state.settledInvocationIds.has(state.nodeInvocationCallId)) {
    appendInvocationSettlement(auditLog, {
      execution_id: executionId,
      invocation_call_id: state.nodeInvocationCallId,
      role: "task_executor",
      run_id: params.authoritativeRunId ?? `legacy_${executionId}`,
      node_id: node.id,
      business_outcome: "completed",
      resource_outcome: "exited_and_closed",
      observed_by: "execute_node",
      process_result: { kind: "bridge_returned", ok: true },
    });
    state.settledInvocationIds.add(state.nodeInvocationCallId);
  }
  return result;
}

/** PA-8 capture: persist the declared artifacts' exact bytes before the sole NODE_COMPLETED append. */
function captureNodeArtifacts(
  params: ExecuteNodeParams,
  node: DAGNode,
  workspaceCwd: string | undefined,
  state: NodeRunState,
): ArtifactCaptureEvidence | undefined {
  const { outputsDir, executionId } = params;
  let artifactCapture: ArtifactCaptureEvidence | undefined;
  if (state.capturesArtifacts) {
    artifactCapture = captureDeclaredArtifacts({
      root: state.artifactRoot ?? { root: resolve(workspaceCwd ?? process.cwd()), identityBeforeInvocation: null },
      declared: node.artifacts ?? [],
      outputsDir,
      executionId,
      nodeId: node.id,
    });
  }
  return artifactCapture;
}

/** Opt-in output contract (R3): synchronous and fail-closed, before NODE_COMPLETED. */
function enforceOutputContract(
  params: ExecuteNodeParams,
  node: DAGNode,
  result: SubAgentResult,
  state: NodeRunState,
): void {
  const { executionId, auditLog } = params;
  if (params.outputContract !== undefined) {
    let mismatch: string | undefined;
    try {
      const verdict = params.outputContract({ nodeId: node.id, nodeName: node.name, description: node.description, output: result.output });
      if (verdict.ok !== true) mismatch = verdict.reason;
    } catch (err) {
      mismatch = `output contract checker threw: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (mismatch !== undefined) {
      const error = `output contract mismatch: ${mismatch}`;
      auditLog.append("NODE_FAILED", executionId, {
        node_id: node.id,
        node_name: node.name,
        error,
        reason: "output_contract_mismatch",
        invocation_call_id: state.nodeInvocationCallId,
        output_sha256: createHash("sha256").update(result.output, "utf8").digest("hex"),
        output_path: result.outputPath,
      });
      throw new Error(`execute-node: node ${node.id} failed: ${error}`);
    }
  }
}

/** Cost from the model that actually ran, then write NODE_COMPLETED and build the result. */
function recordNodeCompletion(args: {
  params: ExecuteNodeParams;
  node: DAGNode;
  result: SubAgentResult;
  resolution: NodeResolution;
  workerHarness: "claude" | "codex" | "deepseek-acp";
  artifactCapture: ArtifactCaptureEvidence | undefined;
  state: NodeRunState;
}): ExecuteNodeResult {
  const { params, node, result, resolution, workerHarness, artifactCapture, state } = args;
  const { executionId, auditLog } = params;
  const { enforcementDecision, enforcedNp, modelTier, modelSource, concreteModel, harness, provider, endpoint } = resolution;
  const providerForCost = (provider !== undefined && provider !== null) ? provider : undefined;
  // Codex Worker MVP: a Codex model has no Aegis price. Its cost is NOT
  // recorded (WP-2 reads the absence as cost_not_recorded, never as $0) and is
  // never priced at a Claude fallback rate.
  // The DeepSeek Harness is the enforced native worker only: the legacy
  // provider-backed "deepseek" path keeps its own pricing.
  const unpriced = harness === "codex" || workerHarness === "deepseek-acp";
  const cost = unpriced ? undefined : computeCost(result.inputTokens, result.outputTokens, concreteModel, providerForCost);

  auditLog.append("NODE_COMPLETED", executionId, {
    node_id: node.id,
    invocation_call_id: state.nodeInvocationCallId,
    node_name: node.name,
    status: "completed",
    tokens_used: result.tokensUsed,
    input_tokens: result.inputTokens,
    output_tokens: result.outputTokens,
    tokens_estimated: result.tokensEstimated,
    model: concreteModel,
    model_tier: modelTier,
    harness,
    ...(cost !== undefined ? { cost_usd: cost } : {}),
    duration_seconds: Math.round(result.durationMs / 1000),
    output_preview: result.output.slice(0, 200),
    // Artifact evidence (C16, C18). Without BOTH of these the event is
    // state-only and may never name an authoritative artifact — which is what
    // deliverable-authority and replay enforce on the read side.
    output_path: result.outputPath,
    output_sha256: createHash("sha256").update(result.output, "utf8").digest("hex"),
    output_bytes: Buffer.byteLength(result.output, "utf8"),
    // PA-8: NODE_COMPLETED means "worker execution and artifact-capture
    // attempt have finished" — a complete captured subject or explicit
    // capture-failure evidence. Digests and lengths only; no artifact bodies.
    ...(artifactCapture !== undefined ? { artifact_capture: artifactCapture } : {}),
    ...(providerForCost !== undefined ? { provider: providerForCost } : {}),
    // CS-04 §8: new evidence fields for NODE_COMPLETED
    ...(enforcementDecision ? {
      decision_id: (enforcementDecision as PolicyDecision & { decisionId?: string }).decisionId,
      model_id: concreteModel,
      approved_model_id: enforcedNp?.modelId ?? concreteModel,  // F-5
      provider_base_url: endpoint?.baseUrl ?? null,
    } : {}),
    ...(state.workerInvocationProvenance.length > 0
      ? {
          invocation_provenance: state.workerInvocationProvenance.length === 1
            ? state.workerInvocationProvenance[0]
            : state.workerInvocationProvenance,
        }
      : {}),
    // F8: the worker CLI's own transcript of its tool calls, per invocation
    // (governed worker path only). Record-and-display only.
    ...(state.admittedWorkerEnvelopes.size > 0 ? { tool_activity: toolActivityRecord(toolActivityForWrite(state)) } : {}),
  });

  return {
    node_id: node.id,
    status: "completed",
    model: modelTier,
    harness,
    ...(providerForCost !== undefined ? { provider: providerForCost } : {}),
    input_tokens: result.inputTokens,
    output_tokens: result.outputTokens,
    ...(cost !== undefined ? { cost_usd: cost } : {}),
    output_path: result.outputPath,
    model_id: concreteModel,
    model_source: modelSource,
    tokens_estimated: result.tokensEstimated,
  };
}

/**
 * Resolve, spawn, measure, and log one node. Throws (after writing NODE_FAILED)
 * when the spawn fails so the caller surfaces a non-zero exit.
 */
async function executeNodeInternal(params: ExecuteNodeParams): Promise<ExecuteNodeResult> {
  if (params.enforcePolicy) params = resolveAuthoritativeParams(params);

  const { plan, nodeId, executionId, auditLog, outputsDir } = params;
  const cfg: PolicyConfig = params.policyConfig ?? {};

  const node: DAGNode | undefined = plan.nodes.find(n => n.id === nodeId);
  if (!node) throw new Error(`execute-node: node "${nodeId}" not found in plan`);
  ensureCoverageAnchor(auditLog, executionId, {
    run_id: params.authoritativeRunId ?? `legacy_${executionId}`,
    role: "task_executor",
    node_id: node.id,
  });

  // 0. Policy enforcement, then 1/2/1b. model, harness, and provider endpoint resolution.
  const { enforcementDecision, enforcedNp } = resolveEnforcementPolicy(params, plan, node);
  const model = resolveModelSelection(params, node, cfg, enforcementDecision, enforcedNp);
  const harnessSel = resolveHarnessSelection(params, node, cfg, enforcedNp);
  const endpoint = resolveProviderEndpoint(params, node, enforcedNp, enforcementDecision);
  const resolution: NodeResolution = { enforcementDecision, enforcedNp, ...model, ...harnessSel, endpoint };

  // 3. Build the self-contained cold-start prompt (§B.3).
  // U044 / decision 3: every output path is scoped to THIS execution. Node
  // outputs live at <outputsDir>/<executionId>/<nodeId>/<nodeId>.txt, so two
  // executions sharing a node id can never name the same physical object.
  const executionOutputsDir = executionScopedOutputsDir(outputsDir, executionId);
  const contextPrompt = buildNodePrompt(params, node, executionOutputsDir);

  // 3b. Resolve the cwd for this node. `workspaceForNode` returns the isolated
  //     per-node worktree for file-writing nodes only (undefined for read-only
  //     nodes and whenever no isolated workspace is active — true today on the
  //     real run path, which never allocates one). When that resolves to
  //     nothing, fall back to the project's registered working directory,
  //     which applies uniformly to every node type: research/review must see
  //     the same directory implement/deliver operate on, not Aegis's own cwd.
  //     We only override the bridge's executor when a cwd or a test factory is
  //     in play, so the no-cwd path still lets the bridge pick claude/Omnigent.
  const workspaceCwd = workspaceForNode(node, params.workspace) ?? params.projectWorkingDirectory;

  // PA-8: a known v3 implement node's review is bound to its declared
  // artifacts. The capture root is the exact root resolved for THIS worker
  // invocation (set below, before the worker runs) — never rediscovered later
  // from process cwd, changed project config, or audit-time state.
  const state: NodeRunState = {
    capturesArtifacts: classifyPlanVersion(plan.planVersion) === "v3" && node.type === "implement",
    artifactRoot: undefined,
    executorType: "unknown",
    executorVerification: undefined,
    workerInvocationProvenance: [],
    workerToolActivity: [],
    admittedWorkerEnvelopes: new Map(),
    admittedInvocationIds: new Set(),
    settledInvocationIds: new Set(),
    nodeInvocationCallId: `inv_direct_${randomUUID().replace(/-/g, "")}`,
    // Governed workers mark NODE_STARTED only after their concrete authority has
    // been sealed and validated. The non-governed compatibility path keeps its
    // existing single pre-dispatch event.
    nodeStarted: false,
    appendNodeStarted: () => {},
  };

  // One worker per approved task: refuse a non-single strategy before any
  // executor is constructed, any invocation is admitted, or anything spawns.
  refuseMultiWorkerStrategy(params, node, state);

  // CS-04 §3: assertExecutorIdentity BEFORE any executor is constructed.
  if (params.enforcePolicy && enforcedNp && enforcementDecision) {
    assertExecutorIdentity(enforcedNp, enforcementDecision, params, auditLog);
  }

  let executorOverride: AgentExecutor | undefined;
  // Codex Worker MVP: a codex node is constructed from the approved Codex
  // identity; every other node from the approved Claude identity.
  const workerHarness: "claude" | "codex" | "deepseek-acp" =
    enforcedNp?.harness === "codex" ? "codex" : enforcedNp?.harness === "deepseek-acp" ? "deepseek-acp" : "claude";
  const enforcedIdentity =
    params.enforcePolicy && enforcementDecision
      ? workerHarness === "codex"
        ? (enforcementDecision as PolicyDecision & { approvedCodexExecutor?: unknown }).approvedCodexExecutor
        : workerHarness === "deepseek-acp"
          ? (enforcementDecision as PolicyDecision & { approvedDeepseekExecutor?: unknown }).approvedDeepseekExecutor
          : (enforcementDecision as PolicyDecision & { approvedExecutor?: unknown }).approvedExecutor
      : undefined;
  if (enforcedIdentity !== undefined) {
    executorOverride = buildEnforcedWorkerExecutor({
      params, plan, node, workspaceCwd, resolution, workerHarness, enforcedIdentity, state,
    });
  } else if (!executorOverride && params.executor) {
    executorOverride = params.executor;
  }
  if (!executorOverride && enforcedIdentity === undefined && params.executorFactory) {
    executorOverride = params.executorFactory(workspaceCwd);
    state.executorType = "cli"; // executorFactory is CLI-based
  }
  // Fail closed: the enforced path always constructs its executor from the
  // approved identity above, and the only ungoverned entry (executeNodeForTest)
  // requires an injected executor or factory. There is no environment/CLI/API
  // fallback, so reaching here without an executor is a refusal, never a spawn.
  if (!executorOverride) {
    auditLog.append("NODE_FAILED", executionId, {
      node_id: node.id,
      node_name: node.name,
      error: "no approved or injected executor is available",
      reason: "executor_unavailable",
    });
    throw new Error(`execute-node: node ${node.id} failed: no approved or injected executor is available`);
  }

  // 4. Spawn through the bridge. No auditLog is given to the bridge — this module
  //    owns the NODE_STARTED / NODE_COMPLETED events so they carry harness, model
  //    source, rationale, and cost. The bridge's default model is the resolved id,
  //    so the single spawn runs on the right model.
  const bridge = new SubAgentBridge(executionId, {
    model: resolution.concreteModel,
    outputDir: executionOutputsDir,
    judge: deferredJudge,
    plan,
    ...(params.projectCtx && params.authoritativeRunId ? {
      authoritativeProjectContext: params.projectCtx,
      authoritativeRunId: params.authoritativeRunId,
    } : {}),
    // A persisted decision is an execution authority only on the governed
    // path, where the graph/run source was reloaded and validated above. On
    // the explicitly ungoverned test/library path it may provide a model hint
    // to this function, but it must not become bridge authority without that
    // persisted source binding.
    ...(params.enforcePolicy && enforcementDecision
      ? { decision: decisionForBridge(enforcementDecision) }
      : {}),
    ...(executorOverride ? { executor: executorOverride } : {}),
    ...(params.ledger ? { ledger: params.ledger } : {}),
  });

  // Gather plan hash for audit evidence (CS-04 §8)
  const planHashForAudit = computePlanHash(plan);

  state.appendNodeStarted = createNodeStartedAppender({ params, node, resolution, planHashForAudit, state });
  if (enforcedIdentity === undefined) admitDirectInvocation(params, node, state);

  if (state.capturesArtifacts && state.artifactRoot === undefined) bindFallbackArtifactRoot(state, workspaceCwd);

  const result = await dispatchNode({ params, node, bridge, contextPrompt, state });

  // 4b. PA-8 capture, 4c. output contract (R3), 5. cost and NODE_COMPLETED.
  const artifactCapture = captureNodeArtifacts(params, node, workspaceCwd, state);
  enforceOutputContract(params, node, result, state);
  return recordNodeCompletion({ params, node, result, resolution, workerHarness, artifactCapture, state });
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
