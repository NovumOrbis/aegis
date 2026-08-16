/**
 * Aegis Orchestration Runtime (v0.4.1, design: docs/design/orchestration-runtime.md §8)
 *
 * The library object that drives a RunRecord end-to-end: spec gate → decompose
 * → PolicyGate → wave-scheduled execution → cost finalize. It is constructed
 * and `await`ed in-process by `aegis run <run_id>` (the actual process
 * boundary); the Dashboard achieves isolation by spawning that CLI command as
 * a child, never importing this module directly (§8.1).
 *
 * The Scheduler used here is constructed STATE-ONLY (no `auditLog`/
 * `executionId` passed in `SchedulerOptions`), so its own `markStarted` /
 * `markCompleted` / `markFailed` audit-log writes are no-ops (they're gated by
 * `this.auditLog?.append(...)` in scheduler.ts) — `executeNode` is the sole
 * writer of every NODE_STARTED / NODE_COMPLETED / NODE_FAILED event. Within a
 * wave, all ready nodes are marked RUNNING in the scheduler before the wave is
 * awaited, the wave runs via `Promise.allSettled`, and each node is marked
 * completed/failed individually from its own outcome — never the
 * mark-started-then-immediately-mark-completed pattern `aegis schedule` uses
 * for its own dry-run preview.
 *
 * The audit log is the source of truth (R3): every status transition this
 * module makes is computed by `rebuildRun` from an audit event that was
 * already written, never invented out of thin air — the one deliberate
 * exception is `cancelRun`, which patches `status: "cancelled"` directly right
 * after appending ABORTED so cancellation is reflected immediately even while
 * a wave is still in flight (the in-flight wave's own between-wave check picks
 * up the same ABORTED event and stops dispatching further waves).
 */

import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync } from "fs";
import { randomUUID } from "crypto";
import { join } from "path";
import { verifyPolicySource } from "./policy-source-verify.js";
import { AuditLog, newExecutionId, type AuditEvent } from "./audit-log.js";
import { CostLedger } from "./cost-ledger.js";
import {
  computePlanHash,
  decisionPath,
  attachApprovedExecutor,
  loadBoundDecision,
  MAX_ENFORCEMENT_DECISION_AGE_MS,
  saveDecision,
} from "./decision-store.js";
import { dagFromPlanGraph, planGraphFromDAG, blankNodeExecutionState, type HumanGate, type NodeExecutionState, type PlanGraph } from "./plan-graph.js";
import { decomposeTask, type DAGPlan, type DecomposerOptions } from "./decomposer.js";
import { evaluatePolicyWithConfig, loadPolicyForDecision, type PolicyDecision } from "./policy-gate.js";
import { executeNode, finalizeCost, type ExecuteNodeResult } from "./execute-node.js";
import type { AgentExecutor, AuditJudge } from "./subagent-bridge.js";
import type { ProjectContext } from "./project-context.js";
import { Scheduler } from "./scheduler.js";
import { resolveAnthropicKey } from "./env-config.js";
import { runStaticAudit } from "./static-audit.js";
import { runAdversarialReview, JudgeApiError } from "./llm-judge.js";
import { checkConsistency, type NodeOutput } from "./consistency-checker.js";
import { remediate } from "./remediation.js";
import {
  getGraph,
  getRun,
  patchRun,
  rebuildRun,
  rebuildRunReadOnly,
  saveGraph,
  type RunRecord,
  type RunStatus,
} from "./run-store.js";
import {
  advanceSpec,
  appendTranscript,
  confirmSpec,
  DEFAULT_MAX_ROUNDS,
  loadSpecState,
  newSpecState,
  saveSpecState,
} from "./spec-state.js";
import { evaluateSpecTrigger } from "./spec-trigger.js";
import { refineSpec, type SpecAgentOptions } from "./spec-agent.js";
import { isCapabilityEnabled } from "./capability-profile.js";
import { isValidExecutionId } from "./execution-id.js";
import { STATIC_CATALOG_SOURCE } from "./model-intelligence/index.js";
import { isReviewerAssignment } from "./reviewer-assignment.js";

// ─── Types ──────────────────────────────────────────────────────────────────

/** §7.1 — the resolution payload for any paused gate. */
export interface GateResolution {
  gateId: string;
  runId: string;
  decision: "proceed" | "abort" | "retry" | "edit" | "select";
  data?: unknown;
}

export interface RunState {
  run: RunRecord;
  graph: PlanGraph | null;
  nodes: Record<string, NodeExecutionState>;
  /** Live run-level gates currently exposed by the runtime (§7.3). */
  pendingGates: HumanGate[];
}

export interface OrchestrationRuntimeOptions {
  /** Test seam, forwarded to `decomposeTask` (fetcher/baseUrl/apiKey/model). */
  decompose?: DecomposerOptions;
  /** Test seam, forwarded to `refineSpec` as `SpecAgentOptions.runner`. */
  specRunner?: SpecAgentOptions["runner"];
  /**
   * TEST-ONLY transport seam, forwarded to every `executeNode` call as
   * `ExecuteNodeParams.testExecutorTransport`.
   *
   * P0-B2 Issue 1: `runWaves` always enforces (`enforcePolicy: true`), so the
   * previous `executor` forwarding was a production-reachable injection into an
   * enforced execution. It now maps to the below-authority transport seam, which
   * cannot skip a single approved-identity check — see `ExecuteNodeParams`.
   */
  testExecutorTransport?: AgentExecutor;
  /** `false` in CI / no-TTY (mirrors `AEGIS_NO_INTERACTION` in bin/aegis.js). Default true. */
  interactive?: boolean;
  /** Override `.aegis/policy.json` resolution (test seam). */
  policyConfigPath?: string;
  /**
   * Trusted internal product-surface scope: when omitted, the run-level plan
   * approval gate is required. Only an explicitly authorized internal caller
   * may set this false; it grants no policy, capability, node, or identity
   * authority.
   */
  requirePlanApproval?: boolean;
  /**
   * Test seam for the post-wave LLM Judge layer (BUG A). When omitted, a real
   * cross-model judge runs iff `resolveAnthropicKey()` returns a key;
   * otherwise the LLM Judge layer is skipped gracefully (Static + Consistency
   * still run).
   */
  judge?: AuditJudge;
}

export interface OrchestrationRuntime {
  startRun(runId: string): Promise<void>;
  cancelRun(runId: string): Promise<void>;
  getRunState(runId: string): RunState;
  resolveGate(resolution: GateResolution): Promise<void>;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

const TERMINAL_STATUSES: ReadonlySet<RunStatus> = new Set(["completed", "failed", "cancelled"]);

function isTerminal(status: RunStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

function requireRun(ctx: ProjectContext, runId: string): RunRecord {
  const run = getRun(ctx, runId);
  if (run === null) throw new Error(`no such run: ${runId}`);
  return run;
}

function specGateData(data: unknown): { answers?: string[]; confirm?: boolean } {
  if (data && typeof data === "object") return data as { answers?: string[]; confirm?: boolean };
  return {};
}

const PLAN_APPROVAL_GATE_ID = "plan_approval" as const;

interface PlanApprovalRecord {
  decision: "go" | "abort";
  planHash: string;
  decisionId: string;
  source?: string;
}

type PlanApprovalRead =
  | { kind: "missing" }
  | { kind: "invalid"; reason: string }
  | { kind: "valid"; record: PlanApprovalRecord };

function planApprovalPath(ctx: ProjectContext, executionId: string): string {
  if (!isValidExecutionId(executionId)) throw new Error(`invalid execution_id ${JSON.stringify(executionId)}`);
  return join(ctx.approvalsDir, `${executionId}.json`);
}

/** Read the existing run-level approval broker without following a leaf symlink. */
function readPlanApproval(ctx: ProjectContext, executionId: string): PlanApprovalRead {
  const path = planApprovalPath(ctx, executionId);
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    if (!fstatSync(fd).isFile()) return { kind: "invalid", reason: "approval record is not a regular file" };
    const parsed: unknown = JSON.parse(readFileSync(fd, "utf8"));
    if (parsed === null || typeof parsed !== "object") {
      return { kind: "invalid", reason: "approval record is not an object" };
    }
    const record = parsed as Record<string, unknown>;
    if (record.decision !== "go" && record.decision !== "abort") {
      return { kind: "invalid", reason: "approval record has no valid go/abort decision" };
    }
    if (typeof record.planHash !== "string" || record.planHash.length === 0) {
      return { kind: "invalid", reason: "approval record has no planHash binding" };
    }
    if (typeof record.decisionId !== "string" || record.decisionId.length === 0) {
      return { kind: "invalid", reason: "approval record has no decisionId binding" };
    }
    return {
      kind: "valid",
      record: {
        decision: record.decision,
        planHash: record.planHash,
        decisionId: record.decisionId,
        ...(typeof record.source === "string" ? { source: record.source } : {}),
      },
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return {
      kind: "invalid",
      reason: `approval record is unreadable: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
  }
}

interface PlanApprovalBinding {
  graph: PlanGraph;
  planHash: string;
  decisionId: string;
  riskLevel: PlanGraph["riskLevel"];
}

function currentPlanApprovalBinding(ctx: ProjectContext, run: RunRecord):
  | { ok: true; binding: PlanApprovalBinding }
  | { ok: false; reason: string } {
  const executionId = run.executionId;
  if (executionId === undefined) return { ok: false, reason: "run has no execution id" };
  if (run.graphId === undefined) return { ok: false, reason: "run has no PlanGraph" };
  const graph = getGraph(ctx, run.graphId);
  if (graph === null) return { ok: false, reason: "run has no resolvable PlanGraph" };
  const dag = dagFromPlanGraph(graph);
  const planHash = computePlanHash(dag);
  if (planHash === undefined) return { ok: false, reason: "cannot establish plan identity" };
  const loaded = loadBoundDecision(decisionPath(ctx.decisionsDir, executionId), {
    executionId,
    planHash,
    maxAgeMs: MAX_ENFORCEMENT_DECISION_AGE_MS,
    requiredNodeIds: dag.nodes.map(node => node.id),
    canonicalRoot: ctx.projectIdentity.canonicalRoot,
  });
  if (!loaded.ok) return { ok: false, reason: loaded.reason };
  return {
    ok: true,
    binding: { graph, planHash, decisionId: loaded.decisionId, riskLevel: graph.riskLevel },
  };
}

function abortForPlanApprovalFailure(
  ctx: ProjectContext,
  run: RunRecord,
  log: AuditLog,
  reason: string,
  fields: Record<string, unknown> = {}
): RunRecord {
  const executionId = run.executionId as string;
  log.append("AUDIT_FAIL", executionId, {
    node_id: "*",
    audit_layer: "plan_approval",
    reason,
    remediation_action: "human_required",
    ...fields,
  });
  log.append("ABORTED", executionId, {
    reason: `plan approval refused: ${reason}`,
    ...fields,
  });
  rebuildRun(ctx, run.id);
  return requireRun(ctx, run.id);
}

/** Resolve the shared run-level approval record; missing approval remains pending. */
function resolvePlanApproval(ctx: ProjectContext, run: RunRecord, log: AuditLog): RunRecord {
  const executionId = run.executionId as string;
  const current = currentPlanApprovalBinding(ctx, run);
  if (!current.ok) return abortForPlanApprovalFailure(ctx, run, log, current.reason);

  const approval = readPlanApproval(ctx, executionId);
  if (approval.kind === "missing") return requireRun(ctx, run.id);
  if (approval.kind === "invalid") return abortForPlanApprovalFailure(ctx, run, log, approval.reason);

  const { binding } = current;
  const approvalFields = {
    plan_hash: binding.planHash,
    decision_id: binding.decisionId,
    source: approval.record.source ?? "unknown",
    risk_level: binding.riskLevel,
  };
  if (approval.record.planHash !== binding.planHash) {
    return abortForPlanApprovalFailure(ctx, run, log, "approval record planHash does not match the current plan", {
      ...approvalFields,
      observed_plan_hash: approval.record.planHash,
    });
  }
  if (approval.record.decisionId !== binding.decisionId) {
    return abortForPlanApprovalFailure(ctx, run, log, "approval record decisionId does not match the bound policy decision", {
      ...approvalFields,
      observed_decision_id: approval.record.decisionId,
    });
  }

  if (approval.record.decision === "abort") {
    log.append("SCHEDULE_DECISION", executionId, {
      gate: PLAN_APPROVAL_GATE_ID,
      outcome: "rejected",
      method: "human",
      ...approvalFields,
    });
    log.append("ABORTED", executionId, { reason: "plan approval rejected", ...approvalFields });
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }

  log.append("SCHEDULE_DECISION", executionId, {
    gate: PLAN_APPROVAL_GATE_ID,
    outcome: "approved",
    method: "human",
    ...approvalFields,
  });
  log.append("EXECUTION_STARTED", executionId, {
    goal: run.goal,
    graph_id: binding.graph.id,
    ...approvalFields,
  });
  patchRun(ctx, run.id, { status: "running", graphId: binding.graph.id });
  return requireRun(ctx, run.id);
}

// ─── Spec stage (draft → spec_refining|spec_confirmed) ────────────────────

async function engageSpecOrSkip(
  ctx: ProjectContext,
  run: RunRecord,
  log: AuditLog,
  options: OrchestrationRuntimeOptions
): Promise<RunRecord> {
  const executionId = run.executionId as string;

  if (run.config.skipSpec) {
    log.append("SPEC_SKIPPED", executionId, { goal: run.goal, reason: "RunConfig.skipSpec" });
    patchRun(ctx, run.id, { status: "spec_confirmed" });
    return requireRun(ctx, run.id);
  }

  const verdict = evaluateSpecTrigger({
    goal: run.goal,
    ...(options.interactive !== undefined ? { interactive: options.interactive } : {}),
  });
  if (!verdict.engage) {
    log.append("SPEC_SKIPPED", executionId, { goal: run.goal, reason: verdict.reason });
    patchRun(ctx, run.id, { status: "spec_confirmed" });
    return requireRun(ctx, run.id);
  }

  const maxRounds = run.config.specMaxRounds ?? DEFAULT_MAX_ROUNDS;
  const state = newSpecState(executionId, run.goal, maxRounds);
  saveSpecState(ctx, state);
  log.append("SPEC_STARTED", executionId, {
    goal: run.goal,
    trigger_score: verdict.score,
    trigger_reason: verdict.reason,
    max_rounds: state.maxRounds,
  });
  patchRun(ctx, run.id, { status: "spec_refining", specId: executionId });
  return requireRun(ctx, run.id);
}

// ─── Failure-reason sanitizer ────────────────────────────────────────────────

/**
 * Truncates a provider/decompose error message before it lands in ABORTED.reason
 * → failureReason → SSE → the failure modal. Raw provider response bodies can
 * contain sensitive diagnostic text that an operator might inadvertently share
 * in a screenshot; cap at 200 characters and append a marker when cut.
 */
export function sanitizeFailureMessage(raw: string, maxLen = 200): string {
  if (raw.length <= maxLen) return raw;
  return raw.slice(0, maxLen) + "...[truncated]";
}

// ─── Decompose + PolicyGate (spec_confirmed → running) ─────────────────────

async function decomposeAndPolicy(
  ctx: ProjectContext,
  run: RunRecord,
  log: AuditLog,
  options: OrchestrationRuntimeOptions
): Promise<RunRecord> {
  const executionId = run.executionId as string;

  let dag: DAGPlan;
  try {
    dag = await decomposeTask(run.goal, options.decompose ?? {});
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    log.append("ABORTED", executionId, { reason: `decompose failed: ${sanitizeFailureMessage(rawMsg)}` });
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }

  if (!isCapabilityEnabled("moa") && dag.nodes.some(node => node.executionPlan?.strategy === "moa")) {
    log.append("ABORTED", executionId, {
      reason: "capability_disabled: capability \"moa\" is disabled in this build",
    });
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }

  const graph = planGraphFromDAG(dag, {
    project: ctx.name,
    ...(run.specId !== undefined ? { specId: run.specId } : {}),
  });
  saveGraph(ctx, graph);
  log.append("PLAN_CREATED", executionId, {
    goal: run.goal,
    risk_level: graph.riskLevel,
    node_count: graph.nodes.length,
    nodes: graph.nodes.map(n => n.id),
    approved_by: "auto",
  });

  // CS-03 §8: default lives here in decomposeAndPolicy, not at every caller.
  const policyPath = options.policyConfigPath ?? ctx.policyPath;
  const policyResult = loadPolicyForDecision(policyPath, ctx.projectIdentity.canonicalRoot);
  if ("error" in policyResult) {
    log.append("AUDIT_FAIL", executionId, {
      node_id: "*",
      audit_layer: "policy_decision",
      reason: policyResult.error,
      policy_deny_code: policyResult.code,
      remediation_action: "human_required",
    });
    log.append("ABORTED", executionId, {
      reason: `policy decision refused (${policyResult.code}): ${policyResult.error}`,
    });
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }
  const decision = evaluatePolicyWithConfig(dag, policyResult.config, undefined, {
    projectIdentity: ctx.projectIdentity,
    policySource: policyResult.policySource,
  });
  decision.executionId = executionId;
  const planHash = computePlanHash(dag);
  if (planHash === undefined) throw new Error("orchestration runtime could not establish plan identity");
  // P0-B2 / C3: capture the approved executor identity at APPROVAL time. A run
  // whose executor cannot be resolved and inspected here never becomes an
  // executable decision — the failure surfaces at approval, not mid-execution.
  const executableDecision = attachApprovedExecutor(decision);
  saveDecision(decisionPath(ctx.decisionsDir, executionId), executableDecision, { planHash });
  const boundDecision = loadBoundDecision(decisionPath(ctx.decisionsDir, executionId), {
    executionId,
    planHash,
    maxAgeMs: MAX_ENFORCEMENT_DECISION_AGE_MS,
    requiredNodeIds: dag.nodes.map(node => node.id),
    canonicalRoot: ctx.projectIdentity.canonicalRoot,
  });
  if (!boundDecision.ok) {
    log.append("AUDIT_FAIL", executionId, {
      node_id: "*",
      audit_layer: "policy_decision",
      reason: boundDecision.reason,
      policy_deny_code: boundDecision.code,
      remediation_action: "human_required",
    });
    log.append("ABORTED", executionId, {
      reason: `policy decision refused (${boundDecision.code}): ${boundDecision.reason}`,
    });
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }
  const _catalogIdentity = STATIC_CATALOG_SOURCE.identity();
  log.append("POLICY_DECISION", executionId, {
    risk_level: decision.riskLevel,
    auto_execute: decision.autoExecute,
    max_concurrency: decision.maxConcurrency,
    require_execution_approval: decision.requireExecutionApproval,
    rationale: decision.rationale,
    nodes: decision.nodes,
    // ── P3-D additive ──
    catalog_id: _catalogIdentity.catalogId,
    catalog_version: _catalogIdentity.catalogVersion,
    catalog_digest: _catalogIdentity.digest,
    catalog_verified_on: _catalogIdentity.verifiedOn,
  });

  if (options.requirePlanApproval === false) {
    // The existing non-gated product surface remains on the same policy,
    // executor-identity, and per-node enforcement path. This option only
    // scopes the run-level plan-approval product moment.
    log.append("EXECUTION_STARTED", executionId, {
      goal: run.goal,
      graph_id: graph.id,
    });
    patchRun(ctx, run.id, { status: "running", graphId: graph.id });
    return requireRun(ctx, run.id);
  }

  log.append("SCHEDULE_DECISION", executionId, {
    gate: PLAN_APPROVAL_GATE_ID,
    outcome: "pending",
    method: "human",
    risk_level: graph.riskLevel,
    plan_hash: planHash,
    decision_id: boundDecision.decisionId,
    reason: "human_plan_approval_required",
  });
  patchRun(ctx, run.id, { status: "waiting_for_approval", graphId: graph.id });
  return requireRun(ctx, run.id);
}

// ─── Post-wave audit pipeline (BUG A: P5 three-layer quality) ──────────────

/**
 * F6/F7: loud, once-per-process operator warning when the LLM Judge is skipped
 * for a 401/403. Each run is its own process (CLI invocation, or the
 * dashboard's spawned `aegis run` child — invariant 3), so once-per-process is
 * once-per-run in practice, mirroring the bridge's once-per-instance latch.
 */
let judgeUnavailableWarned = false;
function warnJudgeUnavailableOnce(status: number): void {
  if (judgeUnavailableWarned) return;
  judgeUnavailableWarned = true;
  process.stderr.write(
    `[aegis] LLM Judge skipped: the configured key returned HTTP ${status} for the ` +
    `reviewer model (no access). Audit continues without the cross-model layer; ` +
    `set a key with reviewer-model access to re-enable it.\n`
  );
}

/**
 * Runs the three-layer audit (Static → LLM Judge → Consistency) once all
 * waves finish, before EXECUTION_COMPLETED is written. `execute-node.ts`
 * defers this on purpose (`deferredJudge`) — it was historically the skill's
 * own separate post-wave pass (SKILL Step 6/7); the autonomous runtime has no
 * such step, so without this call AUDIT_PASS/AUDIT_FAIL never fire and
 * `scoreExecution` always reads a 0% pass rate. Mirrors the field shapes
 * `SubAgentBridge.runAuditPipeline` writes, so `quality-scorer.ts`'s counting
 * logic (remediationCount/humanInterventions) works unchanged.
 */
async function runPostWaveAudit(
  executionId: string,
  log: AuditLog,
  dag: DAGPlan,
  nodeResults: Map<string, { outputPath: string; modelId: string }>,
  decision: PolicyDecision,
  policyDecisionId: string,
  options: OrchestrationRuntimeOptions
): Promise<void> {
  const apiKey = resolveAnthropicKey();
  const nodeMap = new Map(dag.nodes.map(n => [n.id, n]));
  const outputs: NodeOutput[] = [];
  const requiredLayers = ["static", "llm_judge", "consistency"] as const;

  for (const [nodeId, { outputPath }] of nodeResults) {
    const node = nodeMap.get(nodeId);
    if (!node) continue;

    let output: string;
    try {
      output = readFileSync(outputPath, "utf8");
    } catch {
      continue; // output file missing — nothing to audit for this node
    }
    outputs.push({ nodeId, output });

    // ── Layer 1: Static (deterministic, free) ────────────────────────────
    const staticResult = runStaticAudit(output, node.type);
    if (!staticResult.passed) {
      const remediation = remediate(nodeId, node.type, output, [], staticResult.checks_failed, []);
      log.append("AUDIT_FAIL", executionId, {
        node_id: nodeId,
        audit_layer: "static",
        checks_passed: staticResult.checks_passed,
        checks_failed: staticResult.checks_failed,
        reason: staticResult.reason,
        remediation_action: remediation.action,
        remediation_reason: remediation.reason,
      });
      log.append("AUDIT_SKIPPED", executionId, {
        node_id: nodeId,
        audit_layer: "llm_judge",
        verification_state: "SKIPPED",
        reason_code: "precondition_failed_static",
        reason: "static audit precondition failed; Layer-2 verification was not owed",
        required_layers: ["static", "consistency"],
        layers_run: ["static"],
      });
      continue; // short-circuit, matching the per-node bridge pipeline
    }
    log.append("AUDIT_PASS", executionId, {
      node_id: nodeId,
      audit_layer: "static",
      checks_passed: staticResult.checks_passed,
      checks_failed: [],
    });

    // ── Layer 2: LLM Judge — every owed scope gets one state-bearing event ─
    const approvedReviewer = decision.nodes[nodeId]?.reviewerAssignment;
    const reviewerAssignment = isReviewerAssignment(approvedReviewer) ? approvedReviewer : undefined;
    const reviewerFailure = approvedReviewer === undefined
      ? "reviewer_assignment_absent"
      : "reviewer_assignment_malformed";

    const appendUnverified = (
      reasonCode:
        | "reviewer_assignment_absent"
        | "reviewer_assignment_malformed"
        | "reviewer_credential_absent"
        | "reviewer_unauthorized"
        | "reviewer_forbidden"
        | "reviewer_provider_unavailable"
        | "reviewer_network_error"
        | "reviewer_timeout"
        | "reviewer_invalid_response"
        | "reviewer_exception"
        | "reviewer_identity_divergence",
      reason: string,
      optionsForEvent: {
        http_status?: number;
        invoked?: boolean;
        providerReportedModelId?: string;
        reviewerCallId?: string;
      } = {},
    ): void => {
      const invoked = optionsForEvent.invoked === true;
      const provenance = reviewerAssignment !== undefined
        ? {
            reviewer_role: reviewerAssignment.role,
            ...(reviewerAssignment.modelId.length > 0 ? { reviewer_model_id_attempted: reviewerAssignment.modelId } : {}),
            ...(invoked ? { reviewer_model_id_invoked: reviewerAssignment.modelId } : {}),
            ...(optionsForEvent.providerReportedModelId !== undefined
              ? { provider_reported_model_id: optionsForEvent.providerReportedModelId }
              : {}),
            ...(invoked
              ? { reviewer_call_id: optionsForEvent.reviewerCallId ?? `rc_${randomUUID()}` }
              : {}),
            reviewer_runtime_class: reviewerAssignment.runtimeClass,
            reviewer_invocation_profile_id: reviewerAssignment.invocationProfileId,
            policy_decision_id: policyDecisionId,
            independent_review_suitable: "UNKNOWN",
          }
        : undefined;
      log.append("AUDIT_UNVERIFIED", executionId, {
        node_id: nodeId,
        audit_layer: "llm_judge",
        verification_state: "UNVERIFIED",
        reason_code: reasonCode,
        reason,
        required_layers: [...requiredLayers],
        layers_run: invoked ? ["static", "llm_judge"] : ["static"],
        ...(optionsForEvent.http_status !== undefined ? { http_status: optionsForEvent.http_status } : {}),
        ...(provenance !== undefined ? { reviewer_provenance: provenance } : {}),
        ...(invoked && reviewerAssignment !== undefined ? { reviewer_model: reviewerAssignment.modelId } : {}),
      });
    };

    if (reviewerAssignment === undefined) {
      appendUnverified(
        reviewerFailure,
        reviewerFailure === "reviewer_assignment_absent"
          ? "governed reviewer assignment is absent"
          : "governed reviewer assignment is malformed",
      );
      continue;
    }

    const judgeFn: AuditJudge | undefined = options.judge ??
      (apiKey
        ? (nodeType, taskDescription, out) =>
            runAdversarialReview(
              nodeType,
              taskDescription,
              out,
              { policyDecisionId, reviewerAssignment },
              policyDecisionId,
              { apiKey },
            )
        : undefined);

    if (!judgeFn) {
      appendUnverified(
        "reviewer_credential_absent",
        "no reviewer credential configured",
      );
      continue;
    }

    const reviewerCallId = `rc_${randomUUID()}`;
    let judge;
    try {
      judge = await judgeFn(node.type, node.description, output);
    } catch (err) {
      const status = err instanceof JudgeApiError ? err.status : undefined;
      let reasonCode:
        | "reviewer_unauthorized"
        | "reviewer_forbidden"
        | "reviewer_provider_unavailable"
        | "reviewer_network_error"
        | "reviewer_timeout"
        | "reviewer_invalid_response"
        | "reviewer_exception" = "reviewer_exception";
      if (status === 401) reasonCode = "reviewer_unauthorized";
      else if (status === 403) reasonCode = "reviewer_forbidden";
      else if (status !== undefined && status >= 500 && status <= 599) reasonCode = "reviewer_provider_unavailable";
      else {
        const message = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
        if (message.includes("timeout") || message.includes("timed out") || message.includes("abort")) {
          reasonCode = "reviewer_timeout";
        } else if (message.includes("network") || message.includes("fetch failed") || message.includes("connection") || message.includes("dns") || message.includes("tls")) {
          reasonCode = "reviewer_network_error";
        } else if (message.includes("invalid") || message.includes("json") || message.includes("response") || status !== undefined) {
          reasonCode = "reviewer_invalid_response";
        }
      }
      const reason = status === 401 || status === 403
        ? `LLM Judge unavailable: HTTP ${status} (key lacks access to the reviewer model)`
        : reasonCode === "reviewer_provider_unavailable"
          ? "LLM Judge provider unavailable"
          : reasonCode === "reviewer_network_error"
            ? "LLM Judge network error"
            : reasonCode === "reviewer_timeout"
              ? "LLM Judge timed out"
              : reasonCode === "reviewer_invalid_response"
                ? "LLM Judge returned an invalid response"
                : "LLM Judge raised an unexpected exception";
      appendUnverified(reasonCode, reason, {
        ...(status === undefined ? {} : { http_status: status }),
        invoked: true,
        reviewerCallId,
      });
      if (status === 401 || status === 403) warnJudgeUnavailableOnce(status);
      continue;
    }

    const invokedModel = reviewerAssignment.modelId;
    const providerReportedModelId = typeof judge.provider_reported_model_id === "string" && judge.provider_reported_model_id.length > 0
      ? judge.provider_reported_model_id
      : undefined;
    const reviewerProvenance = {
      reviewer_role: reviewerAssignment.role,
      reviewer_model_id_attempted: reviewerAssignment.modelId,
      reviewer_model_id_invoked: invokedModel,
      ...(providerReportedModelId !== undefined ? { provider_reported_model_id: providerReportedModelId } : {}),
      reviewer_call_id: reviewerCallId,
      reviewer_runtime_class: reviewerAssignment.runtimeClass,
      reviewer_invocation_profile_id: reviewerAssignment.invocationProfileId,
      policy_decision_id: policyDecisionId,
      independent_review_suitable: "UNKNOWN",
    };
      if (!judge.passed) {
        const remediation = remediate(nodeId, node.type, output, judge.issues, [], []);
        log.append("AUDIT_FAIL", executionId, {
          node_id: nodeId,
          audit_layer: "llm_judge",
          overall_score: judge.overallScore,
          reviewer_model: invokedModel,
          issues: judge.issues,
          remediation_action: remediation.action,
          remediation_reason: remediation.reason,
          verification_state: "VERIFIED",
          reason_code: "verified_fail",
          required_layers: [...requiredLayers],
          layers_run: ["static", "llm_judge"],
          reviewer_provenance: reviewerProvenance,
        });
        continue;
      }
      log.append("AUDIT_PASS", executionId, {
        node_id: nodeId,
        audit_layer: "llm_judge",
        overall_score: judge.overallScore,
        reviewer_model: invokedModel,
        verification_state: "VERIFIED",
        reason_code: "verified_pass",
        required_layers: [...requiredLayers],
        layers_run: ["static", "llm_judge"],
        reviewer_provenance: reviewerProvenance,
      });
  }

  // ── Layer 3: Consistency — whole-execution, cross-node (deterministic) ───
  if (outputs.length > 0) {
    const consistency = checkConsistency(outputs, dag);
    if (!consistency.passed) {
      const remediation = remediate("*", "review", "", [], [], consistency.issues);
      log.append("AUDIT_FAIL", executionId, {
        node_id: "*",
        audit_layer: "consistency",
        issues: consistency.issues,
        remediation_action: remediation.action,
        remediation_reason: remediation.reason,
      });
    } else {
      log.append("AUDIT_PASS", executionId, {
        node_id: "*",
        audit_layer: "consistency",
        issues: [],
      });
    }
  }
}

// ─── Wave-scheduled execution (running → completed|failed|cancelled) ──────

async function runWaves(
  ctx: ProjectContext,
  run: RunRecord,
  log: AuditLog,
  options: OrchestrationRuntimeOptions
): Promise<void> {
  const executionId = run.executionId as string;
  const graph = run.graphId !== undefined ? getGraph(ctx, run.graphId) : null;
  if (graph === null) {
    log.append("ABORTED", executionId, { reason: "running with no resolvable PlanGraph" });
    rebuildRun(ctx, run.id);
    return;
  }

  const dag = dagFromPlanGraph(graph);
  const planHash = computePlanHash(dag);
  if (planHash === undefined) {
    log.append("AUDIT_FAIL", executionId, {
      node_id: "*",
      audit_layer: "policy_decision",
      reason: "cannot establish plan identity",
      remediation_action: "human_required",
    });
    log.append("ABORTED", executionId, { reason: "policy decision refused: cannot establish plan identity" });
    rebuildRun(ctx, run.id);
    return;
  }
  const loadedDecision = loadBoundDecision(decisionPath(ctx.decisionsDir, executionId), {
    executionId,
    planHash,
    maxAgeMs: MAX_ENFORCEMENT_DECISION_AGE_MS,
    requiredNodeIds: dag.nodes.map(node => node.id),
    canonicalRoot: ctx.projectIdentity.canonicalRoot,  // F-4
  });
  if (!loadedDecision.ok) {
    log.append("AUDIT_FAIL", executionId, {
      node_id: "*",
      audit_layer: "policy_decision",
      reason: loadedDecision.reason,
      policy_deny_code: loadedDecision.code,
      remediation_action: "human_required",
    });
    log.append("ABORTED", executionId, {
      reason: `policy decision refused (${loadedDecision.code}): ${loadedDecision.reason}`,
    });
    rebuildRun(ctx, run.id);
    return;
  }
  const decision = loadedDecision.decision;

  // F-3: shared policy-source verification (CS-03 §6 pre-wave fail-fast).
  const policyVerify = verifyPolicySource(decision.policySource, ctx.projectIdentity.canonicalRoot);
  if (!policyVerify.ok) {
    log.append("AUDIT_FAIL", executionId, {
      node_id: "*",
      audit_layer: "policy_decision",
      policy_deny_code: policyVerify.code,
      expected_policy_sha256: policyVerify.expectedSha256,
      observed_policy_sha256: policyVerify.observedSha256,
      policy_path: policyVerify.path,
      remediation_action: "human_required",
    });
    log.append("ABORTED", executionId, {
      reason: `policy decision refused (${policyVerify.code}): ${policyVerify.reason}`,
    });
    rebuildRun(ctx, run.id);
    return;
  }

  const schedNodes = dag.nodes.map(n => ({ id: n.id, depends_on: n.depends_on }));
  const sched = new Scheduler(schedNodes, { maxConcurrency: decision.maxConcurrency });
  const ledger = new CostLedger(ctx.costLedgerPath);
  const startedAtMs = Date.now();
  // Per-node provenance captured as nodes complete, so the post-wave audit
  // pipeline (BUG A) can read full output text — NODE_COMPLETED only carries
  // a 200-char preview, not the full text.
  const nodeResults = new Map<string, { outputPath: string; modelId: string }>();

  while (!sched.isComplete()) {
    if (log.read(executionId).some(e => e.event === "ABORTED")) {
      rebuildRun(ctx, run.id);
      return;
    }

    const ready = sched.getReadyNodes();
    if (ready.length === 0) break;

    // Mark every ready node RUNNING in the (state-only) scheduler BEFORE the
    // wave is awaited, so getReadyNodes() during the wave never re-offers a
    // node that's already dispatched.
    for (const id of ready) sched.markStarted(id);

    const outcomes = await Promise.allSettled(
      ready.map(id =>
        executeNode({
          plan: dag,
          nodeId: id,
          executionId,
          auditLog: log,
          outputsDir: ctx.outputsDir,
          ledger,
          enforcePolicy: true,
          decisionsDir: ctx.decisionsDir,
          approvalsDir: ctx.approvalsDir,
          projectIdentity: ctx.projectIdentity,  // F-3, F-4
          // CS-04: projectCtx no longer needed — endpoints come from PolicyDecision
          ...(options.testExecutorTransport !== undefined
            ? { testExecutorTransport: options.testExecutorTransport }
            : {}),
        })
      )
    );

    let waveFailed = false;
    for (let i = 0; i < ready.length; i++) {
      const id = ready[i] as string;
      const outcome = outcomes[i] as PromiseSettledResult<ExecuteNodeResult>;
      if (outcome.status === "fulfilled") {
        sched.markCompleted(id);
        nodeResults.set(id, { outputPath: outcome.value.output_path, modelId: outcome.value.model_id });
      } else {
        sched.markFailed(id, outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason));
        waveFailed = true;
      }
    }

    if (waveFailed) {
      rebuildRun(ctx, run.id);
      return;
    }
  }

  finalizeCost(executionId, log);
  await runPostWaveAudit(
    executionId,
    log,
    dag,
    nodeResults,
    decision,
    loadedDecision.decisionId,
    options,
  );
  const status = sched.getStatus();
  log.append("EXECUTION_COMPLETED", executionId, {
    total_tokens: 0,
    duration_seconds: (Date.now() - startedAtMs) / 1000,
    nodes_completed: status.completed.length,
    nodes_failed: status.failed.length,
  });
  rebuildRun(ctx, run.id);
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Drives `runId` forward from its current status: draft → (spec_refining,
 * PAUSE) | spec_confirmed → waiting_for_approval → running → completed|failed.
 * Resuming an already-`running` run is safe — it re-derives scheduler state
 * from the graph + audit log rather than assuming nothing has executed yet.
 * No-op on a terminal run.
 */
export async function startRun(
  ctx: ProjectContext,
  runId: string,
  options: OrchestrationRuntimeOptions = {}
): Promise<void> {
  let run = requireRun(ctx, runId);
  if (isTerminal(run.status)) return;

  const log = new AuditLog(ctx.auditLogPath);

  if (run.executionId === undefined) {
    patchRun(ctx, runId, { executionId: newExecutionId() });
    run = requireRun(ctx, runId);
  }

  if (run.status === "draft") {
    run = await engageSpecOrSkip(ctx, run, log, options);
  }

  // spec_refining is a live gate (§7.3) — only resolveGate() can move it
  // forward; startRun() pauses here until that happens.
  if (run.status === "spec_refining") return;

  if (run.status === "spec_confirmed") {
    run = await decomposeAndPolicy(ctx, run, log, options);
  }

  if (run.status === "waiting_for_approval") {
    run = resolvePlanApproval(ctx, run, log);
  }

  if (run.status !== "running") return;

  await runWaves(ctx, run, log, options);
}

/**
 * Requests cancellation. Appends ABORTED (the authoritative signal — §5.3: a
 * RunRecord may never record anything not also reflected by an audit event)
 * and then optimistically patches `status: "cancelled"` so the cache reflects
 * it immediately; an in-flight `startRun` wave loop independently observes
 * the same ABORTED event between waves and stops dispatching further ones.
 */
export async function cancelRun(ctx: ProjectContext, runId: string): Promise<void> {
  const run = requireRun(ctx, runId);
  if (isTerminal(run.status)) return;

  const log = new AuditLog(ctx.auditLogPath);
  let executionId = run.executionId;
  if (executionId === undefined) {
    executionId = newExecutionId();
    patchRun(ctx, runId, { executionId });
  }
  log.append("ABORTED", executionId, { reason: "human cancel" });
  patchRun(ctx, runId, { status: "cancelled" });
}

/**
 * Simplified per-node state reducer over the audit log (deliberately not
 * `dashboard-state.ts`'s larger machinery — this just needs pending/running/
 * completed/failed for the New Run UI, not replay/quality/checkpoint data).
 */
export function getRunState(ctx: ProjectContext, runId: string): RunState {
  const cached = requireRun(ctx, runId);
  // H3-2: use read-only rebuild so the SSE poller (5×/sec) doesn't cause disk writes.
  const auditEvents: AuditEvent[] =
    cached.executionId !== undefined ? new AuditLog(ctx.auditLogPath).read(cached.executionId) : [];
  const hasPendingPlanApproval =
    cached.status === "waiting_for_approval" &&
    auditEvents.some(e => e.event === "SCHEDULE_DECISION" && e["gate"] === PLAN_APPROVAL_GATE_ID && e["outcome"] === "pending") &&
    !auditEvents.some(e => e.event === "EXECUTION_STARTED" || e.event === "ABORTED");
  const rebuilt = rebuildRunReadOnly(ctx, runId) ?? cached;
  // The existing reducer predates the run-level plan gate and falls back to
  // SPEC_CONFIRMED when it sees PLAN_CREATED without EXECUTION_STARTED. Keep
  // the materialized waiting state visible without changing that shared store.
  const run = hasPendingPlanApproval ? { ...rebuilt, status: "waiting_for_approval" as const } : rebuilt;
  const graph = run.graphId !== undefined ? getGraph(ctx, run.graphId) : null;

  const nodes: Record<string, NodeExecutionState> = {};
  if (graph !== null) {
    for (const n of graph.nodes) nodes[n.id] = blankNodeExecutionState();
    if (run.executionId !== undefined) {
      for (const e of auditEvents) {
        const nodeId = typeof e["node_id"] === "string" ? e["node_id"] : undefined;
        if (nodeId === undefined || !(nodeId in nodes)) continue;
        if (e.event === "NODE_STARTED") {
          nodes[nodeId] = { ...blankNodeExecutionState(), status: "running", startedAt: e.ts };
        } else if (e.event === "NODE_COMPLETED") {
          nodes[nodeId] = {
            ...(nodes[nodeId] as NodeExecutionState),
            status: "completed",
            completedAt: e.ts,
            tokensUsed: typeof e["tokens_used"] === "number" ? e["tokens_used"] : 0,
            costUsd: typeof e["cost_usd"] === "number" ? e["cost_usd"] : null,
            modelId: typeof e["model"] === "string" ? e["model"] : null,
          };
        } else if (e.event === "NODE_FAILED") {
          nodes[nodeId] = {
            ...(nodes[nodeId] as NodeExecutionState),
            status: "failed",
            completedAt: e.ts,
            error: typeof e["error"] === "string" ? e["error"] : null,
          };
        }
      }
    }
  }

  const pendingGates: HumanGate[] =
    run.status === "waiting_for_approval" && run.executionId !== undefined
      ? [{
          kind: PLAN_APPROVAL_GATE_ID,
          id: PLAN_APPROVAL_GATE_ID,
          prompt:
            `Plan approval is required before execution for run ${run.id}. ` +
            `Approve execution ${run.executionId} through the dashboard or ` +
            `run \`aegis await-approval ${run.executionId}\`, then resume the run.`,
        }]
      : [];

  return { run, graph, nodes, pendingGates };
}

/**
 * Resolves a paused gate. The live gates are the spec dialogue and the shared
 * run-level plan approval record. `decision: "abort"` always cancels the run
 * outright, regardless of which gate is open. Resolving plan approval reads the
 * same O_EXCL broker used by the CLI and dashboard; the caller then resumes the
 * run through `startRun()`.
 */
export async function resolveGate(
  ctx: ProjectContext,
  resolution: GateResolution,
  options: OrchestrationRuntimeOptions = {}
): Promise<void> {
  if (resolution.decision === "abort" && resolution.gateId === PLAN_APPROVAL_GATE_ID) {
    const run = requireRun(ctx, resolution.runId);
    if (run.status !== "waiting_for_approval") {
      throw new Error(`run ${run.id} has no live plan approval gate (status: ${run.status})`);
    }
    const log = new AuditLog(ctx.auditLogPath);
    const current = currentPlanApprovalBinding(ctx, run);
    if (!current.ok) {
      abortForPlanApprovalFailure(ctx, run, log, current.reason);
      return;
    }
    const { binding } = current;
    log.append("SCHEDULE_DECISION", run.executionId as string, {
      gate: PLAN_APPROVAL_GATE_ID,
      outcome: "rejected",
      method: "human",
      source: "runtime",
      risk_level: binding.riskLevel,
      plan_hash: binding.planHash,
      decision_id: binding.decisionId,
    });
    log.append("ABORTED", run.executionId as string, {
      reason: "plan approval rejected",
      risk_level: binding.riskLevel,
      plan_hash: binding.planHash,
      decision_id: binding.decisionId,
    });
    rebuildRun(ctx, run.id);
    return;
  }
  if (resolution.decision === "abort") {
    await cancelRun(ctx, resolution.runId);
    return;
  }
  if (resolution.gateId === PLAN_APPROVAL_GATE_ID) {
    const run = requireRun(ctx, resolution.runId);
    if (run.status !== "waiting_for_approval") {
      throw new Error(`run ${run.id} has no live plan approval gate (status: ${run.status})`);
    }
    resolvePlanApproval(ctx, run, new AuditLog(ctx.auditLogPath));
    return;
  }
  if (resolution.gateId !== "spec") {
    throw new Error(`unsupported gate id: ${resolution.gateId}`);
  }

  const run = requireRun(ctx, resolution.runId);
  if (run.status !== "spec_refining") {
    throw new Error(`run ${run.id} has no live spec gate (status: ${run.status})`);
  }
  if (run.specId === undefined) {
    throw new Error(`run ${run.id} is spec_refining but has no specId`);
  }

  const state = loadSpecState(ctx, run.specId);
  if (state === null) {
    throw new Error(`no spec state found for ${run.specId}`);
  }

  const log = new AuditLog(ctx.auditLogPath);
  const data = specGateData(resolution.data);

  if (data.confirm === true) {
    if (!state.spec) throw new Error(`spec for ${run.specId} has no refined content to confirm yet`);
    const confirmed = confirmSpec(state);
    saveSpecState(ctx, state);
    log.append("SPEC_CONFIRMED", run.specId, {
      spec: confirmed as unknown as Record<string, unknown>,
      rounds: confirmed.refinementRounds,
      spec_hash: confirmed.specHash as string,
    });
    patchRun(ctx, run.id, { status: "spec_confirmed" });
    return;
  }

  for (const answer of data.answers ?? []) {
    appendTranscript(ctx, state, { role: "user", content: answer });
  }

  const result = await refineSpec(
    run.goal,
    state.transcript,
    state,
    options.specRunner !== undefined ? { runner: options.specRunner } : {}
  );

  if (result.phase === "converged" && result.updatedSpec !== undefined) {
    state.spec = result.updatedSpec;
    const verdict = advanceSpec(state);
    state.phase = verdict.phase;
    saveSpecState(ctx, state);
    appendTranscript(ctx, state, {
      role: "spec_agent",
      content: JSON.stringify({ phase: "converged", spec: result.updatedSpec }),
    });
    log.append("SPEC_REFINED", run.specId, {
      round: result.updatedSpec.refinementRounds,
      spec_summary: result.updatedSpec.refinedGoal,
      open_questions: result.updatedSpec.openQuestions.length,
    });
  } else {
    appendTranscript(ctx, state, {
      role: "spec_agent",
      content: JSON.stringify({ phase: "asking", questions: result.questions }),
    });
    saveSpecState(ctx, state);
    log.append("SPEC_QUESTION", run.specId, {
      round: (state.spec?.refinementRounds ?? 0) + 1,
      questions: result.questions,
    });
  }
}

/**
 * Binds the plain `startRun`/`cancelRun`/`getRunState`/`resolveGate`
 * functions above to one `ctx` + `options`, producing the constructed
 * `OrchestrationRuntime` object the design doc (§8.1) describes — what `aegis
 * run <run_id>` builds and awaits `startRun` on in-process.
 */
export function createOrchestrationRuntime(
  ctx: ProjectContext,
  options: OrchestrationRuntimeOptions = {}
): OrchestrationRuntime {
  return {
    startRun: (runId: string) => startRun(ctx, runId, options),
    cancelRun: (runId: string) => cancelRun(ctx, runId),
    getRunState: (runId: string) => getRunState(ctx, runId),
    resolveGate: (resolution: GateResolution) => resolveGate(ctx, resolution, options),
  };
}
