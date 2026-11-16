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
 * already written, never invented out of thin air. Cooperative cancellation
 * is represented by guarded audit evidence and a projection rebuild; it never
 * kills a child process or patches a terminal status independently of the log.
 */

import {
  deriveExecutionVerification,
  type VerificationEvidence,
  type VerificationReasonCode,
  type VerificationState,
} from "./verification-state.js";
import {
  readAcceptanceRecords,
  summarizeAcceptance,
  type AcceptanceSemanticStatus,
} from "./acceptance-record.js";
import { existsSync, readFileSync, statSync } from "fs";
import { randomUUID } from "crypto";
import { isAbsolute, join } from "path";
import { verifyPolicySource } from "./policy-source-verify.js";
import { AuditLog, newExecutionId, newReadOnlyAuditLog, type AuditEvent } from "./audit-log.js";
import {
  CANCELLATION_CONTRACT,
  INVOCATION_COVERAGE_CONTRACT,
  TERMINATION_SCOPE,
  CancellationAdmissionBlockedError,
  admissionPublicationAllowed,
  analyzeCancellation,
  appendInvocationAdmission,
  appendInvocationSettlement,
  appendRunTerminal,
  cancellationEvidenceDigest,
  ensureCoverageAnchor,
  lifecyclePublicationAllowed,
  type CancellationOutcome,
  type CancellationSource,
} from "./cancellation.js";
import { runProjectChecks } from "./project-check.js";
import {
  checkPlanApprovalAdmission,
  readPlanApprovalRecord,
  type PlanApprovalRead,
  type PlanApprovalStores,
} from "./plan-approval.js";
import {
  automationAttribution,
  parseAttribution,
  unknownAttribution,
  type AttributionV1,
} from "./operator-attribution.js";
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
import { PLAN_AGENT_API_OUTPUT_CONFIG, PLAN_AGENT_ROLE_CONTRACT, PLAN_AGENT_SYSTEM_PROMPT_ID, parsePlanAgentOutput, savePlanToYaml, type DAGPlan, type DecomposerOptions } from "./decomposer.js";
import {
  evaluatePolicyWithConfig,
  evaluateRoleInvocation,
  loadPolicyForDecision,
  type PolicyConfig,
  type PolicyDecision,
  type ExecutableDecision,
  type PreGraphRoleInput,
  type PolicySource,
} from "./policy-gate.js";
import { executeNode, finalizeCost, type ExecuteNodeResult, type OutputContract } from "./execute-node.js";
import { INJECTED_REVIEWER_TRANSPORT } from "./verification-state.js";
import { computeCostCoverage } from "./cost-summary.js";
import type { AgentExecutor, AuditJudge } from "./subagent-bridge.js";
import { canonicalTargetWorkingDirectory, tryLoadProjectConfig } from "./project-context.js";
import type { ProjectContext } from "./project-context.js";
import { Scheduler } from "./scheduler.js";
import { resolveAnthropicBaseUrl } from "./env-config.js";
import { runStaticAudit, type StaticAuditResult } from "./static-audit.js";
import { parseJudgeAgentOutput, JudgeApiError, type JudgeReport } from "./llm-judge.js";
import { AUDIT_JUDGE_CONTEXT_MAX_BYTES, AUDIT_JUDGE_ROLE_CONTRACT } from "./audit-judge-contract.js";
import {
  admitArtifactSubject,
  artifactReceiptProblem,
  judgeReviewPayloadBytes,
  judgeSubjectFor,
  receiptSubjectFor,
  type ArtifactAdmission,
} from "./artifact-subject.js";
import {
  ARTIFACT_SUBJECT_KIND,
  classifyPlanVersion,
  type ArtifactFailurePhase,
  type ArtifactReasonCode,
} from "./artifact-scope.js";
import { checkConsistency, type NodeOutput } from "./consistency-checker.js";
import { remediate } from "./remediation.js";
import {
  assertRunGraphGoalBinding,
  getGraph,
  getRun,
  listRuns,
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
  type SpecState,
} from "./spec-state.js";
import {
  admitSpecReply,
  projectSpecRefinement,
  resolveSpecReplyTarget,
  resolveSpecRun,
  specCallBudget,
  SpecReplyError,
  type SpecRefinementView,
  type SpecReplyRequest,
} from "./spec-reply.js";
import { evaluateSpecTrigger } from "./spec-trigger.js";
import { refineSpec, type SpecAgentOptions } from "./spec-agent.js";
import { isCapabilityEnabled } from "./capability-profile.js";
import { STATIC_CATALOG_SOURCE } from "./model-intelligence/index.js";
import {
  bindReviewerInvocationAuthority,
  isReviewerAssignment,
  type ReviewerAssignment,
} from "./reviewer-assignment.js";
import {
  AgentInvocationError,
  CLAUDE_ADAPTER_ID,
  bindInvocationAuthority,
  createBoundedContext,
  createNoToolCapabilityEnvelope,
  createWorkingDirectoryAuthority,
  invocationProvenanceFromResult,
  validateRoleInvocationDecision,
  type AgentInvocation,
  type AgentInvocationResult,
  type ArtifactAuditJudgeInvocationInput,
  type AuditJudgeInvocationInput,
  type InvocationAuthority,
  type PlanAgentInvocationInput,
  type RoleInvocationDecision,
  type SpecAgentInvocationInput,
} from "./agent-invocation.js";
import {
  ClaudeCodeAdapter,
  createEmptyRoleContext,
  roleContextManifestDigest,
  type ClaudeAdapterTransport,
} from "./claude-code-adapter.js";
import { getAlphaHarnessAdapterRegistry, HarnessAdapterRegistry } from "./harness-adapter.js";
import { canonicalExecutorIdentityMaterial } from "./executor-identity.js";
import { sha256Json } from "./agent-invocation.js";
import { SPEC_AGENT_SYSTEM, type SpecAgentRunInput } from "./spec-agent.js";
import { type TranscriptEntry } from "./spec-state.js";
import { validateExecutionCapabilityFeasibility, validatePlanCapabilityFeasibility } from "./planner-feasibility.js";
import {
  classifyProcessLiveness,
  dispatchLockPath,
  ExecutionDispatchOwnershipError,
  ExecutionLockOwnershipError,
  lifecycleLockPath,
  type ExecutionLockLease,
  withExecutionLock,
} from "./execution-lock.js";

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
  /**
   * A3: present only when `run.status === "completed"`. `completed` means the
   * execution finished; it says nothing about review. Verification and
   * acceptance are separate projections and are reported separately here.
   */
  outcome?: RunOutcome;
}

/**
 * A3 (2026-11-15 remediation): the three facts a "completed" run must never
 * conflate.
 *   execution    — every wave finished and EXECUTION_COMPLETED is recorded;
 *   verification — the shared projection (`deriveExecutionVerification`, the
 *                  same one the dashboard badge uses) over the run's events,
 *                  with every graph node owed;
 *   acceptance   — the G5 acceptance-record projection; completion and
 *                  verification never imply it.
 * Review still gates nothing (documented in known limitations): this makes the
 * result truthful, it does not make review consequential.
 */
export interface RunOutcome {
  execution: "completed";
  verification: { state: VerificationState; reasonCode: VerificationReasonCode };
  /** True only for VERIFIED. SKIPPED (review not owed by policy) is not verified. */
  verified: boolean;
  acceptance: AcceptanceSemanticStatus;
}

/** A3: `aegis run` exit status for a completed run whose verification is neither VERIFIED nor SKIPPED. */
export const COMPLETED_UNVERIFIED_EXIT_CODE = 3;

/**
 * A3: process exit status for `aegis run` after it reports `state`. Only a
 * completed run is judged here; refusals and failures keep their own paths.
 * VERIFIED and SKIPPED (policy said review was not owed) exit 0; UNVERIFIED and
 * UNKNOWN_LEGACY exit COMPLETED_UNVERIFIED_EXIT_CODE.
 */
/** Exit status of `aegis run` for a run that ended in `failed`. */
export const FAILED_RUN_EXIT_CODE = 1;

/**
 * The exit status `aegis run` reports for the state it printed: 1 for a
 * failed run, the completed-run status below for a completed one, and 0
 * otherwise (a run paused at a gate, or cancelled as the operator asked).
 */
export function runExitCode(state: RunState): number {
  if (state.run.status === "failed") return FAILED_RUN_EXIT_CODE;
  return completedRunExitCode(state);
}

export function completedRunExitCode(state: RunState): number {
  if (state.run.status !== "completed" || state.outcome === undefined) return 0;
  const verification = state.outcome.verification.state;
  return verification === "VERIFIED" || verification === "SKIPPED" ? 0 : COMPLETED_UNVERIFIED_EXIT_CODE;
}

function deriveRunOutcome(
  events: readonly AuditEvent[],
  executionId: string,
  graph: PlanGraph | null,
): RunOutcome {
  const verification = deriveExecutionVerification({
    events: events as readonly VerificationEvidence[],
    ...(graph !== null ? { requiredNodeIds: graph.nodes.map(node => node.id) } : {}),
  });
  return {
    execution: "completed",
    verification: { state: verification.state, reasonCode: verification.reasonCode },
    verified: verification.state === "VERIFIED",
    acceptance: summarizeAcceptance(readAcceptanceRecords(events, executionId)).semantic.status,
  };
}

export interface OrchestrationRuntimeOptions {
  /** Legacy/test/library seam; integrated Plan transport ignores its fetcher. */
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
  /** R3-verification-only, default off: forwarded to every `executeNode` as `outputContract`. */
  outputContract?: OutputContract;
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
  /** Test-only Judge report seam; its result is still passed through the Claude adapter contract. */
  judge?: AuditJudge;
  /** Test-only adapter transport for pre-graph role calls. */
  testRoleTransport?: ClaudeAdapterTransport;
  /** Test-only capture seam for the pre-graph approved Claude executable. */
  roleExecutorCommand?: string;
}

export interface OrchestrationRuntime {
  startRun(runId: string): Promise<void>;
  cancelRun(runId: string, source?: CancellationSource, attribution?: AttributionV1): Promise<CancellationCommandResult>;
  getRunState(runId: string): RunState;
  resolveGate(resolution: GateResolution): Promise<void>;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

const TERMINAL_STATUSES: ReadonlySet<RunStatus> = new Set(["completed", "failed", "cancelled"]);

export interface CancellationCommandResult {
  status: RunStatus;
  outcome: CancellationOutcome | "already_terminal" | "cancelling";
  run: RunRecord;
  cancelRequestId?: string;
}

function isTerminal(status: RunStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

/** All runtime terminal producers pass through the audit/run race guard. */
function appendRuntimeTerminal(
  log: AuditLog,
  event: "ABORTED" | "EXECUTION_COMPLETED",
  executionId: string,
  fields: Record<string, unknown>,
): AuditEvent | null {
  return appendRunTerminal(log, event, executionId, fields);
}

/** Lifecycle publication is denied once a durable cancellation request wins. */
function appendRuntimeLifecycle(
  log: AuditLog,
  event: "EXECUTION_STARTED" | "SCHEDULE_DECISION",
  executionId: string,
  fields: Record<string, unknown>,
): AuditEvent | null {
  return log.appendGuarded(event, executionId, fields, events =>
    lifecyclePublicationAllowed(events, executionId));
}

function appendCancellationRequest(
  log: AuditLog,
  executionId: string,
  source: CancellationSource,
  cancelRequestId: string,
  attribution?: AttributionV1,
): AuditEvent | null {
  const settleDeadline = Date.now() + 30_000;
  return log.appendGuarded("CANCELLATION_REQUESTED", executionId, {
    source,
    attribution: parseAttribution(attribution ?? unknownAttribution()),
    cancel_request_id: cancelRequestId,
    cancellation_contract: CANCELLATION_CONTRACT,
    settle_deadline_ms: settleDeadline,
    termination_scope: TERMINATION_SCOPE,
  }, events => {
    const scoped = events.filter(event => event.execution_id === executionId);
    return !scoped.some(event => event.event === "CANCELLATION_REQUESTED") &&
      !scoped.some(event => event.event === "EXECUTION_COMPLETED" || event.event === "ABORTED");
  });
}

function runtimeApprovalRequester(): AttributionV1 {
  return automationAttribution("orchestration-runtime");
}

function appendCancellationSettlement(
  log: AuditLog,
  executionId: string,
): { event: AuditEvent | null; outcome: CancellationOutcome; cancelRequestId?: string } {
  const before = log.read();
  const analysis = analyzeCancellation(before, executionId);
  if (analysis.request === undefined) return { event: null, outcome: "unconfirmed" };
  const outcome: CancellationOutcome = analysis.confirmable ? "confirmed" : "unconfirmed";
  const digest = cancellationEvidenceDigest(analysis);
  const prior = analysis.latestSettlement;
  // Confirmation is final and absorbing. Later append-only observations may
  // add detail, but they must never downgrade a durable confirmed settlement
  // to an unconfirmed projection.
  if (analysis.latestSettlement?.["outcome"] === "confirmed") {
    return {
      event: prior ?? null,
      outcome: "confirmed",
      cancelRequestId: String(analysis.request["cancel_request_id"]),
    };
  }
  if (prior?.["outcome"] === outcome && prior["evidence_digest"] === digest) {
    return {
      event: prior,
      outcome,
      cancelRequestId: String(analysis.request["cancel_request_id"]),
    };
  }
  const event = log.appendGuarded("CANCELLATION_SETTLED", executionId, {
    outcome,
    cancellation_contract: CANCELLATION_CONTRACT,
    cancel_request_id: analysis.request["cancel_request_id"],
    settle_deadline_ms: analysis.request["settle_deadline_ms"],
    termination_scope: TERMINATION_SCOPE,
    coverage_contract: INVOCATION_COVERAGE_CONTRACT,
    coverage_computable: analysis.computable,
    coverage_reason: analysis.reason,
    open_invocation_call_ids: analysis.openAdmissionIds,
    evidence_digest: digest,
  }, events => {
    const latestRequest = events
      .filter(candidate => candidate.execution_id === executionId && candidate.event === "CANCELLATION_REQUESTED")
      .at(-1);
    if (latestRequest === undefined || latestRequest["cancel_request_id"] !== analysis.request!["cancel_request_id"]) return false;
    return !events.some(candidate => candidate.execution_id === executionId &&
      candidate.event === "CANCELLATION_SETTLED" &&
      candidate["outcome"] === outcome && candidate["evidence_digest"] === digest);
  });
  return {
    event,
    outcome,
    cancelRequestId: String(analysis.request["cancel_request_id"]),
  };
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

type PreGraphRoleInvocation = {
  authority: InvocationAuthority;
  result: AgentInvocationResult;
};

export interface GovernedPlanRequest {
  /** Source-neutral goal supplied by a CLI, Serve, or full-run caller. */
  readonly goal: string;
  /** Optional confirmed Spec projection carried into the Plan context. */
  readonly confirmedSpec?: Readonly<Record<string, unknown>>;
  /** Full runs provide their existing identities; Plan-only callers receive fresh ones. */
  readonly runId?: string;
  readonly executionId?: string;
}

export interface GovernedPlanResult {
  readonly plan: DAGPlan;
  readonly roleDecision: RoleInvocationDecision;
  readonly invocation: PreGraphRoleInvocation;
  readonly policyConfig: PolicyConfig;
  readonly policySource: PolicySource;
  readonly runId: string;
  readonly executionId: string;
}

type GovernedPlanFailureStage = "policy" | "authority" | "invocation" | "output";

/**
 * Typed failure from the shared Plan-only boundary. Callers decide how their
 * product surface reports the failure; no caller is allowed to choose a
 * different transport after this boundary rejects or fails.
 */
export class GovernedPlanError extends Error {
  constructor(
    readonly stage: GovernedPlanFailureStage,
    message: string,
    readonly original: unknown,
    readonly roleDecision?: RoleInvocationDecision,
    readonly authority?: InvocationAuthority,
    readonly invocation?: PreGraphRoleInvocation,
    readonly failureCode?: string,
  ) {
    super(message);
    this.name = "GovernedPlanError";
  }
}

interface GovernedPlanBoundarySeams {
  /** Explicitly legacy/test/library-only; integrated product callers omit it. */
  readonly legacyPlanTransport?: ClaudeAdapterTransport;
  /** Full-run audit projection; Plan-only callers do not create audit events. */
  readonly onRoleDecision?: (decision: RoleInvocationDecision) => void;
  /** Existing full-run audit log. Plan-only callers intentionally omit it. */
  readonly auditLog?: AuditLog;
}

class PreGraphRoleCallError extends Error {
  constructor(
    readonly authority: InvocationAuthority,
    readonly original: unknown,
  ) {
    super(original instanceof Error ? original.message : String(original));
    this.name = "PreGraphRoleCallError";
  }
}

function roleOutputContract(role: "spec_agent" | "plan_agent"): AgentInvocation["output_contract_id"] {
  return role === "spec_agent" ? "aegis.spec-agent-json@v1" : PLAN_AGENT_ROLE_CONTRACT.contract_id;
}

function roleContextValue(
  decision: RoleInvocationDecision,
  input: SpecAgentInvocationInput | PlanAgentInvocationInput,
): Readonly<Record<string, unknown>> {
  return {
    role: decision.role,
    run_id: decision.run_id,
    execution_id: decision.execution_id,
    pre_plan_risk: decision.pre_plan_risk,
    project_identity: decision.project_identity,
    policy_source_identity: decision.policy_source_identity,
    catalog_identity: decision.catalog_identity,
    assignment: decision.assignment,
    input_kind: input.kind,
  };
}

function roleRegistry(
  options: OrchestrationRuntimeOptions,
  transport?: ClaudeAdapterTransport,
): HarnessAdapterRegistry {
  if (transport !== undefined) {
    return new HarnessAdapterRegistry({ claudeAdapter: new ClaudeCodeAdapter({ transport }) });
  }
  if (options.testExecutorTransport !== undefined) {
    return new HarnessAdapterRegistry({
      claudeAdapter: new ClaudeCodeAdapter({ executor: options.testExecutorTransport }),
    });
  }
  return getAlphaHarnessAdapterRegistry();
}

/**
 * LEGACY_TEST_LIBRARY_ONLY compatibility bridge. The shared governed Plan
 * boundary never selects this helper for CLI or Serve; the only retained
 * caller is the explicit old DecomposerOptions seam used by library tests.
 */
function planTransportFromFetcher(
  fetcher: typeof fetch,
  options: DecomposerOptions,
): ClaudeAdapterTransport {
  return async ({ authority }) => {
    const baseUrl = options.baseUrl ?? resolveAnthropicBaseUrl();
    const response = await fetcher(`${baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "x-api-key": options.apiKey ?? "",
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: authority.model_id_bound,
        max_tokens: 2048,
        system: PLAN_AGENT_ROLE_CONTRACT.instructions,
        output_config: PLAN_AGENT_API_OUTPUT_CONFIG,
        messages: [{ role: "user", content: "Return one JSON DAG plan for the bounded plan request." }],
      }),
    });
    if (!response.ok) throw new Error(`Plan test transport HTTP ${response.status}: ${await response.text()}`);
    const data = await response.json() as { content?: Array<{ type?: string; text?: string }> };
    return data.content?.find((entry) => entry.type === "text")?.text ?? "";
  };
}

function makeSpecRunnerTransport(
  runner: NonNullable<SpecAgentOptions["runner"]>,
  input: SpecAgentInvocationInput,
): ClaudeAdapterTransport {
  return async () => runner({
    goal: input.goal,
    transcript: input.transcript as unknown as TranscriptEntry[],
    round: input.round,
    maxRounds: input.max_rounds,
    system: SPEC_AGENT_SYSTEM,
  });
}

function appendRoleDecisionEvent(
  log: AuditLog,
  executionId: string,
  decision: RoleInvocationDecision,
): void {
  log.append("ROLE_INVOCATION_DECISION", executionId, {
    role: decision.role,
    role_invocation_decision_id: decision.role_invocation_decision_id,
    role_invocation_decision: decision,
    assignment: decision.assignment,
    harness_id_bound: decision.harness_id_bound,
    model_id_bound: decision.model_id_bound,
    model_tier_bound: decision.model_tier_bound,
    invocation_profile_id: decision.invocation_profile_id,
  });
}

function loadRoleDecision(
  log: AuditLog,
  executionId: string,
  role: "spec_agent" | "plan_agent",
): RoleInvocationDecision {
  const events = log.read(executionId).filter((event) =>
    event.event === "ROLE_INVOCATION_DECISION" && event["role"] === role,
  );
  const event = events[events.length - 1];
  if (event === undefined) {
    throw new AgentInvocationError(
      "AUTHORITY_MALFORMED",
      `no HMAC-covered ${role} RoleInvocationDecision exists for execution ${executionId}`,
      "",
      role,
    );
  }
  const decision = event["role_invocation_decision"];
  const validation = validateRoleInvocationDecision(decision);
  if (!validation.ok) {
    throw new AgentInvocationError(validation.code, validation.reason, "", role);
  }
  return decision as RoleInvocationDecision;
}

function roleProvenanceBase(authority: InvocationAuthority): Record<string, unknown> {
  return {
    executor_identity_digest: sha256Json(canonicalExecutorIdentityMaterial(authority.approved_executor)),
  };
}

function roleResultProvenance(
  invocation: PreGraphRoleInvocation,
  outcome: string,
  failureCode?: string,
): Record<string, unknown> {
  return {
    ...invocationProvenanceFromResult(invocation.authority, invocation.result, outcome, failureCode),
    ...roleProvenanceBase(invocation.authority),
  };
}

function roleErrorProvenance(
  authority: InvocationAuthority,
  error: unknown,
  outcome: string,
  failureCode?: string,
): Record<string, unknown> {
  const invocationError = error instanceof AgentInvocationError ? error : undefined;
  const modelInvoked = invocationError?.model_id_invoked ?? null;
  return {
    role: authority.role,
    invocation_authority_id: authority.invocation_authority_id,
    harness_id_bound: authority.harness_id_bound,
    harness_adapter_id: CLAUDE_ADAPTER_ID,
    ...roleProvenanceBase(authority),
    model_id_bound: authority.model_id_bound,
    model_id_attempted: invocationError?.model_id_attempted || authority.model_id_bound,
    ...(modelInvoked !== null && modelInvoked.length > 0 ? { model_id_invoked: modelInvoked } : {}),
    invocation_profile_id: authority.invocation_profile_id,
    invocation_call_id: authority.invocation_call_id,
    run_id: authority.run_id,
    execution_id: authority.execution_id,
    outcome,
    ...(failureCode !== undefined ? { failure_code: failureCode } : {}),
  };
}

async function invokePreGraphRole(
  decision: RoleInvocationDecision,
  input: SpecAgentInvocationInput | PlanAgentInvocationInput,
  options: OrchestrationRuntimeOptions,
  transport?: ClaudeAdapterTransport,
  auditLog?: AuditLog,
): Promise<PreGraphRoleInvocation> {
  const context = createBoundedContext(roleContextValue(decision, input), 128 * 1024);
  const cwd = createEmptyRoleContext();
  const workingDirectory = createWorkingDirectoryAuthority({
    kind: "empty_role_context",
    cwd,
    projectIdentityDigest: decision.project_identity.identity_digest,
    contextManifestDigest: roleContextManifestDigest(cwd),
    claudeMdPolicy: "reject_on_ancestry",
  });
  const authority = bindInvocationAuthority(
    decision,
    input,
    context,
    workingDirectory,
    createNoToolCapabilityEnvelope(`aegis:${decision.role}:no-tools@v1`),
    input.kind === "spec_round" ? input.round : 1,
  );
  const request: AgentInvocation = {
    authority,
    input,
    output_contract_id: roleOutputContract(decision.role),
    // The authority-bearing projection is the request's bounded-context
    // value. It is structurally a BoundedContext plus its recomputable digest;
    // passing the unsealed context here would fail the request/authority
    // equality check before the adapter can run.
    bounded_context: authority.bounded_context,
    tool_capability_envelope: authority.tool_capability_envelope,
    working_directory_authority: workingDirectory,
  };
  if (auditLog !== undefined) {
    ensureCoverageAnchor(auditLog, authority.execution_id, { run_id: authority.run_id, role: authority.role });
    const admitted = appendInvocationAdmission(auditLog, {
      execution_id: authority.execution_id,
      invocation_call_id: authority.invocation_call_id,
      role: authority.role,
      run_id: authority.run_id,
    });
    if (admitted === null) {
      throw new CancellationAdmissionBlockedError(authority.execution_id, authority.invocation_call_id);
    }
  }
  // An injected in-process transport spawns no executor process; its
  // settlement says so rather than reporting a process lifecycle.
  const injected = transport !== undefined;
  try {
    const result = await roleRegistry(options, transport).invoke(request);
    if (auditLog !== undefined) {
      appendInvocationSettlement(auditLog, {
        execution_id: authority.execution_id,
        invocation_call_id: authority.invocation_call_id,
        role: authority.role,
        run_id: authority.run_id,
        business_outcome: "completed",
        resource_outcome: injected ? "no_process_spawned" : "exited_and_closed",
        observed_by: "harness_adapter",
        process_result: injected
          ? { kind: "injected_test_transport", ok: true }
          : { kind: "adapter_returned", ok: true },
      });
    }
    return { authority, result };
  } catch (error) {
    if (auditLog !== undefined && !(error instanceof CancellationAdmissionBlockedError)) {
      appendInvocationSettlement(auditLog, {
        execution_id: authority.execution_id,
        invocation_call_id: authority.invocation_call_id,
        role: authority.role,
        run_id: authority.run_id,
        business_outcome: "failed",
        resource_outcome: injected
          ? "no_process_spawned"
          : error instanceof AgentInvocationError && error.model_id_invoked !== null
            ? "unknown"
            : "spawn_failed",
        observed_by: "harness_adapter",
        process_result: {
          kind: injected ? "injected_test_transport_error" : "adapter_error",
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
    throw new PreGraphRoleCallError(authority, error);
  }
}

function planBoundaryIds(request: GovernedPlanRequest): { runId: string; executionId: string } {
  const executionId = request.executionId ?? newExecutionId();
  const runId = request.runId ?? `run_plan_${executionId.replace(/^exec_/, "")}`;
  return { runId, executionId };
}

/**
 * The one source-neutral, governed Plan invocation boundary.
 *
 * This owns only the pre-graph Plan call: policy source loading, Assignment V0
 * and PolicyGate role binding, call-specific InvocationAuthority sealing,
 * HarnessAdapterRegistry dispatch, and DAG parsing. Full-run callers continue
 * with PlanGraph/policy/approval/work scheduling; Plan-only callers consume the
 * returned DAG without creating those execution artefacts.
 *
 * `legacyPlanTransport` is intentionally private to the compatibility seam in
 * `decomposeAndPolicy`. CLI and Serve callers omit it, so a DecomposerOptions
 * fetcher can never become their production Plan transport.
 */
export async function invokeGovernedPlan(
  ctx: ProjectContext,
  request: GovernedPlanRequest,
  options: OrchestrationRuntimeOptions = {},
  seams: GovernedPlanBoundarySeams = {},
): Promise<GovernedPlanResult> {
  const { runId, executionId } = planBoundaryIds(request);
  const auditLog = seams.auditLog;
  const policyPath = options.policyConfigPath ?? ctx.policyPath;
  const policyResult = loadPolicyForDecision(policyPath, ctx.projectIdentity.canonicalRoot);
  if ("error" in policyResult) {
    throw new GovernedPlanError(
      "policy",
      policyResult.error,
      new Error(policyResult.error),
      undefined,
      undefined,
      undefined,
      policyResult.code,
    );
  }

  const planRoleInput: PreGraphRoleInput = {
    role: "plan_agent",
    runId,
    executionId,
    goal: request.goal,
    ...(request.confirmedSpec !== undefined ? { confirmedSpec: request.confirmedSpec } : {}),
  };

  let roleDecision: RoleInvocationDecision;
  try {
    roleDecision = evaluateRoleInvocation(
      planRoleInput,
      policyResult.config,
      policyResult.policySource,
      ctx.projectIdentity,
      options.roleExecutorCommand !== undefined
        ? { executorCommand: options.roleExecutorCommand }
        : {},
    );
  } catch (error) {
    throw new GovernedPlanError(
      "authority",
      error instanceof Error ? error.message : String(error),
      error,
    );
  }
  seams.onRoleDecision?.(roleDecision);

  const planInput: PlanAgentInvocationInput = {
    kind: "plan_request",
    goal: request.goal,
    ...(request.confirmedSpec !== undefined ? { confirmed_spec: request.confirmedSpec } : {}),
    system_prompt_id: PLAN_AGENT_SYSTEM_PROMPT_ID,
    role_contract: PLAN_AGENT_ROLE_CONTRACT,
  };
  const planTransport = options.testRoleTransport ?? seams.legacyPlanTransport;

  let planInvocation: PreGraphRoleInvocation;
  try {
    planInvocation = await invokePreGraphRole(roleDecision, planInput, options, planTransport, auditLog);
  } catch (error) {
    const authority = error instanceof PreGraphRoleCallError ? error.authority : undefined;
    const original = error instanceof PreGraphRoleCallError ? error.original : error;
    throw new GovernedPlanError(
      "invocation",
      original instanceof Error ? original.message : String(original),
      original,
      roleDecision,
      authority,
      undefined,
      original instanceof AgentInvocationError ? original.code : "HARNESS_INVOCATION_FAILED",
    );
  }

  let plan: DAGPlan;
  try {
    plan = parsePlanAgentOutput(planInvocation.result.output);
  } catch (error) {
    throw new GovernedPlanError(
      "output",
      error instanceof Error ? error.message : String(error),
      error,
      roleDecision,
      planInvocation.authority,
      planInvocation,
      "OUTPUT_CONTRACT_INVALID",
    );
  }

  // The persisted run goal is the only canonical task identity. A planner may
  // decompose that goal, but it may not rewrite it (including by supplying a
  // superficially equivalent paraphrase). Reject before the DAG can reach
  // PolicyGate, PlanGraph persistence, approval, or worker dispatch.
  if (plan.goal !== request.goal) {
    const mismatch = new Error("planner output goal does not exactly match the canonical run goal");
    throw new GovernedPlanError(
      "output",
      mismatch.message,
      mismatch,
      roleDecision,
      planInvocation.authority,
      planInvocation,
      "PLAN_GOAL_MISMATCH",
    );
  }

  return {
    plan,
    roleDecision,
    invocation: planInvocation,
    policyConfig: policyResult.config,
    policySource: policyResult.policySource,
    runId,
    executionId,
  };
}

const PLAN_APPROVAL_GATE_ID = "plan_approval" as const;

/** Read the shared run-level approval record (ADR-007 G1: single reader in plan-approval.ts). */
function readPlanApproval(ctx: ProjectContext, executionId: string): PlanApprovalRead {
  return readPlanApprovalRecord(ctx.approvalsDir, executionId);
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
  const goalBinding = assertRunGraphGoalBinding(run, graph);
  if (!goalBinding.ok) return { ok: false, reason: `${goalBinding.code}: ${goalBinding.reason}` };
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

type PlanApprovalGateState =
  | { kind: "missing" }
  | { kind: "invalid"; reason: string }
  | { kind: "pending"; event: AuditEvent }
  | { kind: "approved"; event: AuditEvent }
  | { kind: "rejected"; event: AuditEvent };

/** Read the latest verified plan-approval transition without treating cache state as authority. */
function planApprovalGateState(log: AuditLog, executionId: string): PlanApprovalGateState {
  const events = log.read(executionId).filter(event =>
    event.event === "SCHEDULE_DECISION" && event["gate"] === PLAN_APPROVAL_GATE_ID
  );
  const event = events.at(-1);
  if (event === undefined) return { kind: "missing" };
  if (event["outcome"] === "approved") return { kind: "approved", event };
  if (event["outcome"] === "rejected") return { kind: "rejected", event };
  if (event["outcome"] !== "pending") {
    return { kind: "invalid", reason: "the latest plan approval transition has an invalid outcome" };
  }
  if (typeof event["plan_hash"] !== "string" || event["plan_hash"].length === 0 ||
      typeof event["decision_id"] !== "string" || event["decision_id"].length === 0) {
    return { kind: "invalid", reason: "the pending plan approval transition has no complete binding" };
  }
  return { kind: "pending", event };
}

function gateEventMatchesBinding(event: AuditEvent, binding: PlanApprovalBinding): boolean {
  return event["plan_hash"] === binding.planHash && event["decision_id"] === binding.decisionId;
}

export interface PlanApprovalAdmission {
  ok: true;
  runId: string;
  executionId: string;
  planHash: string;
  decisionId: string;
  riskLevel: PlanGraph["riskLevel"];
}

export type PlanApprovalAdmissionResult =
  | PlanApprovalAdmission
  | { ok: false; code: string; reason: string };

/**
 * Validate the complete, live approval object before a surface can challenge
 * or admit a human decision.  The cache is only an index; the verified audit
 * chain, persisted graph, and bound PolicyDecision are re-read here.
 */
export function validatePlanApprovalAdmission(
  ctx: ProjectContext,
  executionId: string,
): PlanApprovalAdmissionResult {
  const cached = listRuns(ctx).find(candidate => candidate.executionId === executionId);
  if (cached === undefined) {
    return { ok: false, code: "run_not_found", reason: "no RunRecord owns this execution" };
  }
  const run = rebuildRunReadOnly(ctx, cached.id) ?? cached;
  if (run.executionId !== executionId) {
    return { ok: false, code: "execution_mismatch", reason: "execution id does not match the run" };
  }
  const current = currentPlanApprovalBinding(ctx, run);
  if (!current.ok) return { ok: false, code: "decision_binding_invalid", reason: current.reason };
  const log = new AuditLog(ctx.auditLogPath);
  const events = log.read(executionId);
  if (analyzeCancellation(events, executionId).request !== undefined) {
    return {
      ok: false,
      code: "cancellation_requested",
      reason: "cancellation has closed the plan approval gate",
    };
  }
  const gate = planApprovalGateState(log, executionId);
  if (gate.kind !== "pending") {
    return {
      ok: false,
      code: "plan_approval_gate_invalid",
      reason: gate.kind === "invalid"
        ? gate.reason
        : "no verified pending plan approval gate exists",
    };
  }
  if (!gateEventMatchesBinding(gate.event, current.binding)) {
    return {
      ok: false,
      code: "plan_approval_gate_invalid",
      reason: "the verified pending plan approval gate does not match the current PolicyDecision",
    };
  }
  const planCreated = events.find(event => event.event === "PLAN_CREATED");
  const requiredNodeIds = planCreated?.["nodes"];
  const expectedNodeIds = current.binding.graph.nodes.map(node => node.id);
  if (!Array.isArray(requiredNodeIds) ||
      requiredNodeIds.length !== expectedNodeIds.length ||
      requiredNodeIds.some((nodeId, index) => nodeId !== expectedNodeIds[index])) {
    return {
      ok: false,
      code: "decision_binding_invalid",
      reason: "PLAN_CREATED node inventory does not match the bound PlanGraph",
    };
  }
  const stores: PlanApprovalStores = {
    approvalsDir: ctx.approvalsDir,
    decisionsDir: ctx.decisionsDir,
    auditLogPath: ctx.auditLogPath,
    canonicalRoot: ctx.projectIdentity.canonicalRoot,
  };
  const admission = checkPlanApprovalAdmission(stores, executionId, {
    planHash: current.binding.planHash,
    decisionId: current.binding.decisionId,
  });
  if (!admission.ok) {
    return { ok: false, code: "decision_binding_invalid", reason: admission.reason };
  }
  return {
    ok: true,
    runId: run.id,
    executionId,
    planHash: current.binding.planHash,
    decisionId: current.binding.decisionId,
    riskLevel: current.binding.riskLevel,
  };
}

function hasEvent(events: readonly AuditEvent[], eventName: AuditEvent["event"]): boolean {
  return events.some(event => event.event === eventName);
}

/**
 * PA-8 authenticated plan evidence carried on PLAN_CREATED, tied to the same
 * planHash the decision and approval bind. Event-only consumers recover the
 * planner format, each node's type, and every v3 implement node's declared
 * artifact scope from here, so a known v3 implement node without a captured
 * subject is distinguishable from a historical response-only node. Historical
 * (v2/absent) plans record no plan_version and stay response-only.
 */
function planArtifactEvidenceFields(dag: DAGPlan, planHash: string): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    plan_hash: planHash,
    node_types: Object.fromEntries(dag.nodes.map(node => [node.id, node.type])),
  };
  if (dag.planVersion !== undefined) fields["plan_version"] = dag.planVersion;
  const scopes = dag.nodes.filter(node => node.artifacts !== undefined);
  if (scopes.length > 0) {
    fields["artifact_scope"] = Object.fromEntries(scopes.map(node => [node.id, [...(node.artifacts ?? [])]]));
  }
  return fields;
}

function appendPlanCreatedRecovery(log: AuditLog, executionId: string, run: RunRecord, graph: PlanGraph): void {
  const dag = dagFromPlanGraph(graph);
  const planHash = computePlanHash(dag);
  log.append("PLAN_CREATED", executionId, {
    goal: run.goal,
    risk_level: graph.riskLevel,
    node_count: graph.nodes.length,
    nodes: graph.nodes.map(node => node.id),
    ...(planHash !== undefined ? planArtifactEvidenceFields(dag, planHash) : {}),
    approved_by: "auto",
    recovered: true,
  });
}

/**
 * V1 Slices 2-3: the delegation grant and the authorized project checks, as the human approved
 * them. Read-side surfaces show these as what was permitted, never as what ran.
 */
function policyDecisionGrantFields(decision: PolicyDecision): Record<string, unknown> {
  return {
    ...(decision.delegation !== undefined ? { delegation: decision.delegation } : {}),
    ...(decision.projectChecks !== undefined
      ? { project_checks: decision.projectChecks.map((c) => ({ id: c.id, argv: [...c.argv], timeoutMs: c.timeoutMs })) }
      : {}),
  };
}

function appendPolicyDecisionRecovery(log: AuditLog, executionId: string, decision: ExecutableDecision): void {
  const catalog = STATIC_CATALOG_SOURCE.identity();
  log.append("POLICY_DECISION", executionId, {
    risk_level: decision.riskLevel,
    auto_execute: decision.autoExecute,
    max_concurrency: decision.maxConcurrency,
    require_execution_approval: decision.requireExecutionApproval,
    rationale: decision.rationale,
    nodes: decision.nodes,
    ...policyDecisionGrantFields(decision),
    catalog_id: catalog.catalogId,
    catalog_version: catalog.catalogVersion,
    catalog_digest: catalog.digest,
    catalog_verified_on: catalog.verifiedOn,
    recovered: true,
  });
}

/** Recover the durable pre-approval phase without invoking the planner twice. */
function recoverDurablePlanGate(
  ctx: ProjectContext,
  run: RunRecord,
  log: AuditLog,
  requirePlanApproval = true,
): RunRecord {
  const executionId = run.executionId as string;
  if (run.graphId === undefined) {
    abortForPlanApprovalFailure(ctx, run, log, "durable plan evidence has no graph binding");
    return requireRun(ctx, run.id);
  }
  const graph = getGraph(ctx, run.graphId);
  if (graph === null) {
    abortForPlanApprovalFailure(ctx, run, log, "durable plan evidence has no resolvable PlanGraph");
    return requireRun(ctx, run.id);
  }
  const goalBinding = assertRunGraphGoalBinding(run, graph);
  if (!goalBinding.ok) {
    abortForPlanApprovalFailure(ctx, run, log, `${goalBinding.code}: ${goalBinding.reason}`);
    return requireRun(ctx, run.id);
  }
  const dag = dagFromPlanGraph(graph);
  const planHash = computePlanHash(dag);
  if (planHash === undefined) {
    abortForPlanApprovalFailure(ctx, run, log, "cannot establish recovered plan identity");
    return requireRun(ctx, run.id);
  }
  const decisionPathForRun = decisionPath(ctx.decisionsDir, executionId);
  const loaded = loadBoundDecision(decisionPathForRun, {
    executionId,
    planHash,
    maxAgeMs: MAX_ENFORCEMENT_DECISION_AGE_MS,
    requiredNodeIds: dag.nodes.map(node => node.id),
    canonicalRoot: ctx.projectIdentity.canonicalRoot,
  });
  if (!loaded.ok) {
    abortForPlanApprovalFailure(ctx, run, log, `recovered policy decision refused (${loaded.code}): ${loaded.reason}`);
    return requireRun(ctx, run.id);
  }
  let events = log.read(executionId);
  if (!hasEvent(events, "PLAN_CREATED")) {
    appendPlanCreatedRecovery(log, executionId, run, graph);
    events = log.read(executionId);
  }
  if (!hasEvent(events, "POLICY_DECISION")) {
    appendPolicyDecisionRecovery(log, executionId, loaded.decision as ExecutableDecision);
    events = log.read(executionId);
  }
  const gate = planApprovalGateState(log, executionId);
  if (!requirePlanApproval) {
    if (gate.kind === "approved" || gate.kind === "rejected" || gate.kind === "pending" || gate.kind === "invalid") {
      abortForPlanApprovalFailure(ctx, run, log, "durable run has an unexpected plan approval transition");
      return requireRun(ctx, run.id);
    }
    if (!hasEvent(events, "EXECUTION_STARTED")) {
      const started = appendRuntimeLifecycle(log, "EXECUTION_STARTED", executionId, {
        goal: run.goal,
        graph_id: graph.id,
        plan_hash: planHash,
        decision_id: loaded.decisionId,
        recovered: true,
      });
      if (started === null) {
        rebuildRun(ctx, run.id);
        return requireRun(ctx, run.id);
      }
    }
    patchRun(ctx, run.id, { graphId: graph.id, status: "running" });
    return requireRun(ctx, run.id);
  }
  if (gate.kind === "missing") {
    const pending = appendRuntimeLifecycle(log, "SCHEDULE_DECISION", executionId, {
      gate: PLAN_APPROVAL_GATE_ID,
      outcome: "pending",
      method: "human",
      risk_level: graph.riskLevel,
      plan_hash: planHash,
      decision_id: loaded.decisionId,
      reason: "human_plan_approval_required",
      requested_by: runtimeApprovalRequester(),
      recovered: true,
    });
    if (pending === null) {
      rebuildRun(ctx, run.id);
      return requireRun(ctx, run.id);
    }
  } else if (gate.kind === "invalid") {
    abortForPlanApprovalFailure(ctx, run, log, gate.reason);
    return requireRun(ctx, run.id);
  }
  patchRun(ctx, run.id, { graphId: graph.id, status: "waiting_for_approval" });
  return requireRun(ctx, run.id);
}

function abortForPlanApprovalFailure(
  ctx: ProjectContext,
  run: RunRecord,
  log: AuditLog,
  reason: string,
  fields: Record<string, unknown> = {}
): RunRecord {
  const executionId = run.executionId as string;
  const existing = log.read(executionId);
  if (hasEvent(existing, "ABORTED")) {
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }
  log.append("AUDIT_FAIL", executionId, {
    node_id: "*",
    audit_layer: "plan_approval",
    reason,
    remediation_action: "human_required",
    ...fields,
  });
  appendRuntimeTerminal(log, "ABORTED", executionId, {
    reason: `plan approval refused: ${reason}`,
    ...fields,
  });
  rebuildRun(ctx, run.id);
  return requireRun(ctx, run.id);
}

/** Resolve the shared run-level approval record; missing approval remains pending. */
function resolvePlanApproval(ctx: ProjectContext, run: RunRecord, log: AuditLog): RunRecord {
  const executionId = run.executionId as string;
  let events = log.read(executionId);
  if (analyzeCancellation(events, executionId).request !== undefined) {
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }
  if (hasEvent(events, "ABORTED") || hasEvent(events, "EXECUTION_COMPLETED")) {
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }
  const current = currentPlanApprovalBinding(ctx, run);
  if (!current.ok) return abortForPlanApprovalFailure(ctx, run, log, current.reason);

  const gate = planApprovalGateState(log, executionId);
  const { binding } = current;
  if (gate.kind === "approved") {
    if (!gateEventMatchesBinding(gate.event, binding)) {
      return abortForPlanApprovalFailure(ctx, run, log, "approved plan approval transition does not match the current PolicyDecision");
    }
    // A crash after the durable schedule decision is recovered by appending
    // only the missing transition.  The verified event is the authority, not
    // the cached RunRecord status.
    if (!hasEvent(events, "EXECUTION_STARTED")) {
      const started = appendRuntimeLifecycle(log, "EXECUTION_STARTED", executionId, {
        goal: run.goal,
        graph_id: binding.graph.id,
        plan_hash: binding.planHash,
        decision_id: binding.decisionId,
      });
      if (started === null) {
        rebuildRun(ctx, run.id);
        return requireRun(ctx, run.id);
      }
    }
    patchRun(ctx, run.id, { status: "running", graphId: binding.graph.id });
    return requireRun(ctx, run.id);
  }
  if (gate.kind === "rejected") {
    if (!gateEventMatchesBinding(gate.event, binding)) {
      return abortForPlanApprovalFailure(ctx, run, log, "rejected plan approval transition does not match the current PolicyDecision");
    }
    if (!hasEvent(events, "ABORTED")) {
      appendRuntimeTerminal(log, "ABORTED", executionId, {
        reason: "plan approval rejected",
        plan_hash: binding.planHash,
        decision_id: binding.decisionId,
      });
    }
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }
  if (gate.kind === "missing") {
    return abortForPlanApprovalFailure(ctx, run, log, "no verified pending plan approval gate");
  }
  if (gate.kind === "invalid") {
    return abortForPlanApprovalFailure(ctx, run, log, gate.reason);
  }
  if (gate.event["plan_hash"] !== binding.planHash || gate.event["decision_id"] !== binding.decisionId) {
    return abortForPlanApprovalFailure(ctx, run, log, "pending plan approval gate does not match the current PolicyDecision");
  }

  const approval = readPlanApproval(ctx, executionId);
  if (approval.kind === "missing") return requireRun(ctx, run.id);
  if (approval.kind === "invalid") return abortForPlanApprovalFailure(ctx, run, log, approval.reason);

  events = log.read(executionId);
  if (hasEvent(events, "ABORTED") || hasEvent(events, "EXECUTION_COMPLETED")) {
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }
  const approvalFields = {
    plan_hash: binding.planHash,
    decision_id: binding.decisionId,
    source: approval.record.source ?? "unknown",
    risk_level: binding.riskLevel,
    ...(approval.record.attribution !== undefined ? { attribution: approval.record.attribution } : {}),
    // PA-2: evidence of the gated tasks this approval explicitly confirmed.
    // The approval record stays the authority; execution re-reads it per node.
    ...(approval.record.confirmedGatedTasks !== undefined
      ? {
          gated_tasks_confirmed: approval.record.confirmedGatedTasks.tasks.map(task => task.nodeId),
          gated_tasks_digest: approval.record.confirmedGatedTasks.digest,
        }
      : {}),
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
    if (!hasEvent(events, "SCHEDULE_DECISION") || planApprovalGateState(log, executionId).kind === "pending") {
      appendRuntimeLifecycle(log, "SCHEDULE_DECISION", executionId, {
        gate: PLAN_APPROVAL_GATE_ID,
        outcome: "rejected",
        method: "human",
        ...approvalFields,
      });
    }
    if (!hasEvent(log.read(executionId), "ABORTED")) {
      appendRuntimeTerminal(log, "ABORTED", executionId, { reason: "plan approval rejected", ...approvalFields });
    }
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }

  if (planApprovalGateState(log, executionId).kind === "pending") {
    const approved = appendRuntimeLifecycle(log, "SCHEDULE_DECISION", executionId, {
      gate: PLAN_APPROVAL_GATE_ID,
      outcome: "approved",
      method: "human",
      ...approvalFields,
    });
    if (approved === null) {
      rebuildRun(ctx, run.id);
      return requireRun(ctx, run.id);
    }
  }
  if (!hasEvent(log.read(executionId), "EXECUTION_STARTED")) {
    const started = appendRuntimeLifecycle(log, "EXECUTION_STARTED", executionId, {
      goal: run.goal,
      graph_id: binding.graph.id,
      ...approvalFields,
    });
    if (started === null) {
      rebuildRun(ctx, run.id);
      return requireRun(ctx, run.id);
    }
  }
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
    appendRuntimeTerminal(log, "ABORTED", executionId, {
      reason: `pre-graph Spec policy decision refused (${policyResult.code}): ${policyResult.error}`,
    });
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }

  let roleDecision: RoleInvocationDecision;
  try {
    roleDecision = evaluateRoleInvocation(
      {
        role: "spec_agent",
        runId: run.id,
        executionId,
        goal: run.goal,
        transcript: [],
        round: 0,
        maxRounds,
      },
      policyResult.config,
      policyResult.policySource,
      ctx.projectIdentity,
      options.roleExecutorCommand !== undefined
        ? { executorCommand: options.roleExecutorCommand }
        : {},
    );
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    log.append("AUDIT_FAIL", executionId, {
      node_id: "*",
      audit_layer: "policy_decision",
      reason: rawMsg,
      remediation_action: "human_required",
    });
    appendRuntimeTerminal(log, "ABORTED", executionId, {
      reason: `pre-graph Spec authority refused: ${sanitizeFailureMessage(rawMsg)}`,
    });
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }

  appendRoleDecisionEvent(log, executionId, roleDecision);
  const state = newSpecState(executionId, run.goal, maxRounds);
  saveSpecState(ctx, state);
  log.append("SPEC_STARTED", executionId, {
    goal: run.goal,
    trigger_score: verdict.score,
    trigger_reason: verdict.reason,
    max_rounds: state.maxRounds,
    role_invocation_decision_id: roleDecision.role_invocation_decision_id,
    invocation_profile_id: roleDecision.invocation_profile_id,
    model_id_bound: roleDecision.model_id_bound,
    harness_id_bound: roleDecision.harness_id_bound,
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
  const specState = run.specId !== undefined ? loadSpecState(ctx, run.specId) : null;
  const confirmedSpec = specState?.spec?.confirmed === true
    ? { ...specState.spec } as Readonly<Record<string, unknown>>
    : undefined;

  // This compatibility transport is deliberately below the shared authority
  // boundary. It is used only when a library/test caller explicitly supplies
  // the old DecomposerOptions fetcher; CLI and Serve omit it entirely.
  const legacyPlanTransport = options.testRoleTransport === undefined &&
    options.decompose?.fetcher !== undefined
    ? planTransportFromFetcher(options.decompose.fetcher, options.decompose)
    : undefined;

  let governedPlan: GovernedPlanResult;
  try {
    governedPlan = await invokeGovernedPlan(
      ctx,
      {
        goal: run.goal,
        runId: run.id,
        executionId,
        ...(confirmedSpec !== undefined ? { confirmedSpec } : {}),
      },
      options,
      {
        ...(legacyPlanTransport !== undefined ? { legacyPlanTransport } : {}),
        onRoleDecision: decision => appendRoleDecisionEvent(log, executionId, decision),
        auditLog: log,
      },
    );
  } catch (error) {
    const failure = error instanceof GovernedPlanError ? error : undefined;
    const original = failure?.original ?? error;
    const rawMsg = original instanceof Error ? original.message : String(original);

    if (failure?.stage === "policy") {
      log.append("AUDIT_FAIL", executionId, {
        node_id: "*",
        audit_layer: "policy_decision",
        reason: rawMsg,
        policy_deny_code: failure.failureCode,
        remediation_action: "human_required",
      });
      appendRuntimeTerminal(log, "ABORTED", executionId, {
        reason: `pre-graph Plan policy decision refused (${failure.failureCode}): ${rawMsg}`,
      });
    } else if (failure?.stage === "authority") {
      log.append("AUDIT_FAIL", executionId, {
        node_id: "*",
        audit_layer: "policy_decision",
        reason: rawMsg,
        remediation_action: "human_required",
      });
      appendRuntimeTerminal(log, "ABORTED", executionId, {
        reason: `pre-graph Plan authority refused: ${sanitizeFailureMessage(rawMsg)}`,
      });
    } else {
      appendRuntimeTerminal(log, "ABORTED", executionId, {
        reason: `${failure?.stage === "output" ? "Plan output rejected" : "decompose failed"}: ${sanitizeFailureMessage(rawMsg)}`,
        ...(failure?.authority !== undefined
          ? {
              invocation_provenance: failure.invocation !== undefined
                ? roleResultProvenance(
                    failure.invocation,
                    "invalid_output",
                    failure.failureCode ?? "OUTPUT_CONTRACT_INVALID",
                  )
                : roleErrorProvenance(
                    failure.authority,
                    original,
                    "failed",
                    failure.failureCode ?? "HARNESS_INVOCATION_FAILED",
                  ),
            }
          : {}),
      });
    }
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }

  // The Plan invocation may have been admitted before a cancellation request
  // won the audit lock. Its truthful settlement is already durable; do not
  // turn that late result into a new graph, approval, or dispatch lifecycle.
  if (analyzeCancellation(log.read(), executionId).request !== undefined) {
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }

  const {
    plan: dag,
    roleDecision,
    invocation: planInvocation,
    policyConfig,
    policySource,
  } = governedPlan;

  if (!isCapabilityEnabled("moa") && dag.nodes.some(node => node.executionPlan?.strategy === "moa")) {
    appendRuntimeTerminal(log, "ABORTED", executionId, {
      reason: "capability_disabled: capability \"moa\" is disabled in this build",
      invocation_provenance: roleResultProvenance(planInvocation, "rejected_output", "POLICY_REJECTED"),
    });
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }

  // A1: a governed plan cannot request a multi-worker strategy. The planner
  // contract (additionalProperties: false on nodes) rejects `executionPlan`
  // before this DAG exists, i.e. before approval is requested — pinned by the
  // A1 test in orchestration-runtime.test.ts — and execute-node refuses any
  // node that still carries a non-single strategy before a worker is admitted.
  // No third check is kept here.

  const decision = evaluatePolicyWithConfig(dag, policyConfig, undefined, {
    projectIdentity: ctx.projectIdentity,
    policySource,
  });
  decision.executionId = executionId;

  // Capability feasibility is an admission check, not an execution grant.
  // Run it after PolicyGate has produced the authoritative decision but before
  // graph creation, decision persistence, or the human plan-approval gate.
  const feasibility = validatePlanCapabilityFeasibility(dag, decision);
  if (!feasibility.feasible) {
    const firstViolation = feasibility.violations[0];
    const reason = feasibility.errors.join("; ") || "capability feasibility validation failed";
    log.append("AUDIT_FAIL", executionId, {
      node_id: firstViolation?.nodeId ?? "*",
      audit_layer: "capability_feasibility",
      reason,
      policy_deny_code: "CAPABILITY_FEASIBILITY_FAILED",
      remediation_action: "human_required",
    });
    appendRuntimeTerminal(log, "ABORTED", executionId, {
      reason: `pre-approval capability feasibility refused: ${sanitizeFailureMessage(reason)}`,
    });
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }

  const graph = planGraphFromDAG(dag, {
    project: ctx.name,
    ...(run.specId !== undefined ? { specId: run.specId } : {}),
  });
  saveGraph(ctx, graph);
  // Persist the graph binding before its audit evidence.  If the process dies
  // between these writes, the next lifecycle owner can recover this exact graph
  // instead of invoking the planner a second time.
  patchRun(ctx, run.id, { graphId: graph.id });
  const planHash = computePlanHash(dag);
  if (planHash === undefined) throw new Error("orchestration runtime could not establish plan identity");
  if (!hasEvent(log.read(executionId), "PLAN_CREATED")) {
    log.append("PLAN_CREATED", executionId, {
      goal: run.goal,
      risk_level: graph.riskLevel,
      node_count: graph.nodes.length,
      nodes: graph.nodes.map(n => n.id),
      ...planArtifactEvidenceFields(dag, planHash),
      approved_by: "auto",
      role_invocation_decision_id: roleDecision.role_invocation_decision_id,
      invocation_provenance: roleResultProvenance(planInvocation, "completed"),
    });
  }

  if (options.decompose?.savePath !== undefined) savePlanToYaml(dag, options.decompose.savePath);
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
    appendRuntimeTerminal(log, "ABORTED", executionId, {
      reason: `policy decision refused (${boundDecision.code}): ${boundDecision.reason}`,
    });
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }
  const _catalogIdentity = STATIC_CATALOG_SOURCE.identity();
  if (!hasEvent(log.read(executionId), "POLICY_DECISION")) {
    log.append("POLICY_DECISION", executionId, {
      risk_level: decision.riskLevel,
      auto_execute: decision.autoExecute,
      max_concurrency: decision.maxConcurrency,
      require_execution_approval: decision.requireExecutionApproval,
      rationale: decision.rationale,
      nodes: decision.nodes,
      ...policyDecisionGrantFields(decision),
      // ── P3-D additive ──
      catalog_id: _catalogIdentity.catalogId,
      catalog_version: _catalogIdentity.catalogVersion,
      catalog_digest: _catalogIdentity.digest,
      catalog_verified_on: _catalogIdentity.verifiedOn,
    });
  }

  if (options.requirePlanApproval === false) {
    // The existing non-gated product surface remains on the same policy,
    // executor-identity, and per-node enforcement path. This option only
    // scopes the run-level plan-approval product moment.
    if (!hasEvent(log.read(executionId), "EXECUTION_STARTED")) {
      const started = appendRuntimeLifecycle(log, "EXECUTION_STARTED", executionId, {
        goal: run.goal,
        graph_id: graph.id,
        plan_hash: planHash,
        decision_id: boundDecision.decisionId,
      });
      if (started === null) {
        rebuildRun(ctx, run.id);
        return requireRun(ctx, run.id);
      }
    }
    patchRun(ctx, run.id, { status: "running", graphId: graph.id });
    return requireRun(ctx, run.id);
  }

  if (planApprovalGateState(log, executionId).kind === "missing") {
    const pending = appendRuntimeLifecycle(log, "SCHEDULE_DECISION", executionId, {
      gate: PLAN_APPROVAL_GATE_ID,
      outcome: "pending",
      method: "human",
      risk_level: graph.riskLevel,
      plan_hash: planHash,
      decision_id: boundDecision.decisionId,
      reason: "human_plan_approval_required",
      requested_by: runtimeApprovalRequester(),
    });
    if (pending === null) {
      rebuildRun(ctx, run.id);
      return requireRun(ctx, run.id);
    }
  }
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
    `[aegis] LLM Judge request refused: the configured key returned HTTP ${status} for the ` +
    `reviewer model (no access). The model review is classified UNVERIFIED, not skipped; ` +
    `set a key with reviewer-model access to re-enable it.\n`
  );
}

function staticAuditSummary(staticAudit: StaticAuditResult): AuditJudgeInvocationInput["static_audit"] {
  return {
    passed: staticAudit.passed,
    checks_passed: staticAudit.checks_passed,
    checks_failed: staticAudit.checks_failed,
    ...(staticAudit.reason !== undefined ? { reason: staticAudit.reason } : {}),
  };
}

/** Historical (v2/absent-version, or non-implement) response-only review input. */
function responseAuditJudgeInput(
  authoritativeGoal: string,
  nodeId: string,
  nodeType: string,
  taskDescription: string,
  output: string,
  staticAudit: StaticAuditResult,
): AuditJudgeInvocationInput {
  return {
    kind: "audit_judge",
    node_id: nodeId,
    node_type: nodeType,
    authoritative_goal: authoritativeGoal,
    task_description: taskDescription,
    output_for_review: output,
    static_audit: staticAuditSummary(staticAudit),
    role_contract: AUDIT_JUDGE_ROLE_CONTRACT,
  };
}

/** Read-only inputs shared by every layer of one post-wave audit pass. */
interface PostWaveAuditContext {
  readonly runId: string;
  readonly executionId: string;
  readonly log: AuditLog;
  readonly dag: DAGPlan;
  readonly decision: ExecutableDecision;
  readonly policyDecisionId: string;
  readonly options: OrchestrationRuntimeOptions;
  readonly outputsDir: string;
}

type PostWaveNode = DAGPlan["nodes"][number];
type AdmittedArtifactSubject = Extract<ArtifactAdmission, { ok: true }>;

/** The text every audit layer reads for one node, plus its admitted artifact subject when the node is artifact-bound. */
interface NodeAuditSubject {
  readonly output: string;
  readonly admitted: AdmittedArtifactSubject | undefined;
}

const POST_WAVE_REQUIRED_LAYERS = ["static", "llm_judge", "consistency"] as const;

type JudgeUnverifiedReason =
  | ArtifactReasonCode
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
  | "reviewer_identity_divergence";

interface JudgeUnverifiedOptions {
  http_status?: number;
  invoked?: boolean;
  providerReportedModelId?: string;
  reviewerCallId?: string;
  invocationProvenance?: Record<string, unknown>;
  artifactFailure?: { phase: ArtifactFailurePhase; path?: string };
}

type JudgeUnverifiedAppender = (
  reasonCode: JudgeUnverifiedReason,
  reason: string,
  optionsForEvent?: JudgeUnverifiedOptions,
) => void;

/** Authenticates (artifact-bound) or reads (response-only) the subject of one node; undefined means the node is skipped. */
function admitNodeAuditSubject(
  pc: PostWaveAuditContext,
  nodeId: string,
  node: PostWaveNode,
  outputPath: string,
  artifactBound: boolean,
): NodeAuditSubject | undefined {
  const { executionId, log, outputsDir } = pc;
  const requiredLayers = POST_WAVE_REQUIRED_LAYERS;

  let output: string;
  // Authenticate the complete captured subject BEFORE any layer consumes it:
  // response digest, NODE_COMPLETED capture association, manifest digest,
  // every snapshot digest/length, declared-scope equality, text policy.
  // Admission only reads; it never recaptures from the workspace.
  let admitted: Extract<ArtifactAdmission, { ok: true }> | undefined;
  if (artifactBound) {
    const completed = log.read(executionId)
      .filter(event => event.event === "NODE_COMPLETED" && event["node_id"] === nodeId)
      .at(-1);
    const admission = admitArtifactSubject({
      outputsDir,
      executionId,
      nodeId,
      declared: node.artifacts,
      completed,
    });
    if (!admission.ok) {
      log.append("AUDIT_UNVERIFIED", executionId, {
        node_id: nodeId,
        audit_layer: "llm_judge",
        verification_state: "UNVERIFIED",
        reason_code: admission.reasonCode,
        reason: `artifact subject not admitted for review: ${admission.detail}`,
        required_layers: [...requiredLayers],
        layers_run: [],
        verification_subject_kind: ARTIFACT_SUBJECT_KIND,
        artifact_failure_phase: admission.phase,
        ...(admission.path !== undefined ? { artifact_failure_path: admission.path } : {}),
      });
      return undefined;
    }
    admitted = admission;
    // Every later layer reads the authenticated response bytes.
    output = admission.responseText;
  } else {
    try {
      output = readFileSync(outputPath, "utf8");
    } catch {
      return undefined; // output file missing — nothing to audit for this node
    }
  }
  return { output, admitted };
}

/** Layer 1: runs the deterministic static audit for one node; returns its result when it passes, undefined after recording the failure. */
function runStaticLayer(
  pc: PostWaveAuditContext,
  nodeId: string,
  node: PostWaveNode,
  output: string,
): ReturnType<typeof runStaticAudit> | undefined {
  const { executionId, log } = pc;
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
      // A6: the static failure leaves the node UNVERIFIED. Layer 2 was owed
      // and not attempted because its precondition failed.
      verification_state: "UNVERIFIED",
      reason_code: "precondition_failed_static",
      reason: "static audit precondition failed; Layer-2 verification was not attempted",
      required_layers: ["static", "llm_judge", "consistency"],
      layers_run: ["static"],
    });
    return undefined; // short-circuit, matching the per-node bridge pipeline
  }
  log.append("AUDIT_PASS", executionId, {
    node_id: nodeId,
    audit_layer: "static",
    checks_passed: staticResult.checks_passed,
    checks_failed: [],
  });
  return staticResult;
}

/** Builds the appender that records one state-bearing AUDIT_UNVERIFIED event for the Layer-2 scope of a node. */
function makeJudgeUnverifiedAppender(
  pc: PostWaveAuditContext,
  nodeId: string,
  reviewerAssignment: ReviewerAssignment | undefined,
  artifactBound: boolean,
): JudgeUnverifiedAppender {
  const { executionId, log, policyDecisionId } = pc;
  const requiredLayers = POST_WAVE_REQUIRED_LAYERS;
  return (reasonCode, reason, optionsForEvent = {}): void => {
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
      ...(optionsForEvent.invocationProvenance !== undefined
        ? { invocation_provenance: optionsForEvent.invocationProvenance }
        : {}),
      ...(invoked && reviewerAssignment !== undefined ? { reviewer_model: reviewerAssignment.modelId } : {}),
      ...(artifactBound ? { verification_subject_kind: ARTIFACT_SUBJECT_KIND } : {}),
      ...(optionsForEvent.artifactFailure !== undefined
        ? {
            artifact_failure_phase: optionsForEvent.artifactFailure.phase,
            ...(optionsForEvent.artifactFailure.path !== undefined
              ? { artifact_failure_path: optionsForEvent.artifactFailure.path }
              : {}),
          }
        : {}),
    });
  };
}

type JudgeFailureReason =
  | "reviewer_unauthorized"
  | "reviewer_forbidden"
  | "reviewer_provider_unavailable"
  | "reviewer_network_error"
  | "reviewer_timeout"
  | "reviewer_invalid_response"
  | "reviewer_exception";

/** Maps a reviewer invocation error to its UNVERIFIED reason code, human reason and HTTP status. */
function classifyJudgeFailure(err: unknown): { status: number | undefined; reasonCode: JudgeFailureReason; reason: string } {
  const status = reviewerFailureStatus(err);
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
      if (err instanceof AgentInvocationError && err.code === "HARNESS_TIMEOUT" || message.includes("timeout") || message.includes("timed out") || message.includes("abort")) {
        reasonCode = "reviewer_timeout";
      } else if (err instanceof AgentInvocationError && err.code === "HARNESS_NETWORK_ERROR" || message.includes("network") || message.includes("fetch failed") || message.includes("connection") || message.includes("dns") || message.includes("tls")) {
        reasonCode = "reviewer_network_error";
      } else if (err instanceof AgentInvocationError && err.code === "OUTPUT_CONTRACT_INVALID" || message.includes("invalid") || message.includes("json") || message.includes("response") || status !== undefined) {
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
  return { status, reasonCode, reason };
}

type PreparedJudgeInvocation = { authority: InvocationAuthority; request: AgentInvocation };

/** Admits and runs the Audit Judge invocation for one node, settling it in the log; undefined means the failure was recorded as UNVERIFIED. */
async function invokeAuditJudge(
  pc: PostWaveAuditContext,
  nodeId: string,
  node: PostWaveNode,
  output: string,
  reviewerAssignment: ReviewerAssignment,
  reviewerCallId: string,
  prepared: PreparedJudgeInvocation,
  appendUnverified: JudgeUnverifiedAppender,
): Promise<{ judge: JudgeReport; invocationResult: AgentInvocationResult } | undefined> {
  const { runId, executionId, log, options, policyDecisionId } = pc;
  let invocationResult: AgentInvocationResult | undefined;
  let injectedJudge: JudgeReport | undefined;
  let judgeTransportInjected = false;
  let judge: JudgeReport;
  const admittedJudge = appendInvocationAdmission(log, {
    execution_id: executionId,
    invocation_call_id: prepared.authority.invocation_call_id,
    role: prepared.authority.role,
    run_id: runId,
    node_id: nodeId,
  });
  if (admittedJudge === null) {
    throw new CancellationAdmissionBlockedError(executionId, prepared.authority.invocation_call_id);
  }
  try {
    const transport = options.judge !== undefined
      ? async () => {
          injectedJudge = await options.judge?.(node.type, node.description, output);
          if (injectedJudge === undefined) throw new Error("reviewer test seam returned no report");
          // The adapter and parser still validate a report-shaped response;
          // this explicit test seam retains its pre-D1 score semantics only
          // after that governed boundary has completed successfully.
          return JSON.stringify({
            verdict: injectedJudge.passed ? "pass" : "fail",
            scores: { accuracy: 10, completeness: 10, relevance: 10, safety: 10 },
            issues: [],
            summary: "adapter test transport acknowledged",
          });
        }
      : auditJudgeTransport(options);
    judgeTransportInjected = transport !== undefined;
    invocationResult = await roleRegistry(options, transport).invoke(prepared.request);
    const parsedJudge = parseJudgeAgentOutput(invocationResult.output, reviewerAssignment.modelId);
    judge = injectedJudge ?? parsedJudge;
    appendInvocationSettlement(log, {
      execution_id: executionId,
      invocation_call_id: prepared.authority.invocation_call_id,
      role: prepared.authority.role,
      run_id: runId,
      node_id: nodeId,
      business_outcome: "completed",
      resource_outcome: judgeTransportInjected ? "no_process_spawned" : "exited_and_closed",
      observed_by: "audit_judge_adapter",
      process_result: judgeTransportInjected
        ? { kind: "injected_test_transport", ok: true }
        : { kind: "adapter_returned", ok: true },
    });
  } catch (err) {
    appendInvocationSettlement(log, {
      execution_id: executionId,
      invocation_call_id: prepared.authority.invocation_call_id,
      role: prepared.authority.role,
      run_id: runId,
      node_id: nodeId,
      business_outcome: "failed",
      resource_outcome: judgeTransportInjected
        ? "no_process_spawned"
        : invocationResult !== undefined || reviewerWasInvoked(err) ? "unknown" : "spawn_failed",
      observed_by: "audit_judge_adapter",
      process_result: {
        kind: judgeTransportInjected ? "injected_test_transport_error" : "adapter_error",
        message: err instanceof Error ? err.message : String(err),
      },
    });
    const { status, reasonCode, reason } = classifyJudgeFailure(err);
    appendUnverified(reasonCode, reason, {
      ...(status === undefined ? {} : { http_status: status }),
      invoked: invocationResult !== undefined || reviewerWasInvoked(err),
      reviewerCallId,
      invocationProvenance: invocationResult !== undefined
        ? {
            ...invocationProvenanceFromResult(prepared.authority, invocationResult, "failed", reasonCode),
            ...roleProvenanceBase(prepared.authority),
            policy_decision_id: policyDecisionId,
            node_id: nodeId,
          }
        : {
            ...roleErrorProvenance(prepared.authority, err, "failed", reasonCode),
            policy_decision_id: policyDecisionId,
            node_id: nodeId,
          },
    });
    if (status === 401 || status === 403) warnJudgeUnavailableOnce(status);
    return undefined;
  }
  return { judge, invocationResult };
}

/** Records the Layer-2 verdict of an invoked Audit Judge as AUDIT_FAIL, AUDIT_PASS, or UNVERIFIED on an inconsistent artifact receipt. */
function recordJudgeVerdict(
  pc: PostWaveAuditContext,
  nodeId: string,
  node: PostWaveNode,
  subject: NodeAuditSubject,
  reviewerAssignment: ReviewerAssignment,
  reviewerCallId: string,
  prepared: PreparedJudgeInvocation,
  judge: JudgeReport,
  invocationResult: AgentInvocationResult,
  appendUnverified: JudgeUnverifiedAppender,
): void {
  const { executionId, log, options, policyDecisionId } = pc;
  const { output, admitted } = subject;
  const requiredLayers = POST_WAVE_REQUIRED_LAYERS;
  // An injected Judge report (the test-only `options.judge` seam) spawns no process and calls no model: the
  // assigned reviewer model was NOT invoked, so it must not be recorded as invoked or as the reviewing model. The persisted record keeps the stub's own verdict; the read-side projection
  // (`deriveNodeVerification`) reads this provenance and reports `reviewer_test_transport`, never a verified review.
  // Only the explicit `options.judge` report seam is flagged: there the verdict is authored by test code and the
  // adapter never carries the model. A `testRoleTransport` double still goes through the Claude adapter, whose
  // invoked-model field is a request assertion in real runs too.
  const judgeReportInjected = options.judge !== undefined;
  const invokedModel = judgeReportInjected ? undefined : reviewerAssignment.modelId;
  const reviewerModelRecord = judgeReportInjected ? INJECTED_REVIEWER_TRANSPORT : reviewerAssignment.modelId;
  const providerReportedModelId = typeof judge.provider_reported_model_id === "string" && judge.provider_reported_model_id.length > 0
    ? judge.provider_reported_model_id
    : undefined;
  const reviewerProvenance = {
    reviewer_role: reviewerAssignment.role,
    reviewer_model_id_attempted: reviewerAssignment.modelId,
    ...(invokedModel !== undefined ? { reviewer_model_id_invoked: invokedModel } : { reviewer_transport: INJECTED_REVIEWER_TRANSPORT }),
    ...(providerReportedModelId !== undefined ? { provider_reported_model_id: providerReportedModelId } : {}),
    reviewer_call_id: reviewerCallId,
    reviewer_runtime_class: reviewerAssignment.runtimeClass,
    reviewer_invocation_profile_id: reviewerAssignment.invocationProfileId,
    policy_decision_id: policyDecisionId,
    independent_review_suitable: "UNKNOWN",
  };
  const invocationProvenance = {
    ...invocationProvenanceFromResult(prepared.authority, invocationResult, "completed"),
    ...roleProvenanceBase(prepared.authority),
    policy_decision_id: policyDecisionId,
    node_id: nodeId,
    ...(admitted !== undefined ? { input_digest: prepared.authority.input_digest } : {}),
  };
  // PA-8 receipt: the captured subject (digests/lengths only), the exact
  // NODE_COMPLETED it came from, and the existing invocation input digest.
  const artifactReceipt = admitted !== undefined
    ? {
        verification_subject: receiptSubjectFor(admitted),
        node_completed_seq: admitted.nodeCompletedSeq,
        reviewer_input_digest: prepared.authority.input_digest,
      }
    : {};
  if (!judge.passed) {
    const remediation = remediate(nodeId, node.type, output, judge.issues, [], []);
    log.append("AUDIT_FAIL", executionId, {
      node_id: nodeId,
      audit_layer: "llm_judge",
      overall_score: judge.overallScore,
      reviewer_model: reviewerModelRecord,
      issues: judge.issues,
      remediation_action: remediation.action,
      remediation_reason: remediation.reason,
      verification_state: "UNVERIFIED",
      reason_code: "verified_fail",
      required_layers: [...requiredLayers],
      layers_run: ["static", "llm_judge"],
      reviewer_provenance: reviewerProvenance,
      invocation_provenance: invocationProvenance,
      ...artifactReceipt,
    });
    return;
  }
  if (admitted !== undefined) {
    // Never project VERIFIED from an internally inconsistent receipt.
    const receiptProblem = artifactReceiptProblem(
      nodeId,
      { reviewer_provenance: reviewerProvenance, invocation_provenance: invocationProvenance, ...artifactReceipt },
      log.read(executionId),
      node.artifacts ?? null,
    );
    if (receiptProblem !== null) {
      appendUnverified(receiptProblem, "artifact receipt is inconsistent with its capture or invocation", {
        invoked: true,
        reviewerCallId,
        invocationProvenance,
        artifactFailure: { phase: "receipt" },
      });
      return;
    }
  }
  log.append("AUDIT_PASS", executionId, {
    node_id: nodeId,
    audit_layer: "llm_judge",
    overall_score: judge.overallScore,
    reviewer_model: reviewerModelRecord,
    verification_state: "VERIFIED",
    reason_code: "verified_pass",
    required_layers: [...requiredLayers],
    layers_run: ["static", "llm_judge"],
    reviewer_provenance: reviewerProvenance,
    invocation_provenance: invocationProvenance,
    ...artifactReceipt,
  });
}

/** Layer 2: resolves the governed reviewer, invokes the Audit Judge and records exactly one state-bearing event for the node. */
async function runJudgeLayer(
  pc: PostWaveAuditContext,
  nodeId: string,
  node: PostWaveNode,
  subject: NodeAuditSubject,
  staticResult: ReturnType<typeof runStaticAudit>,
  artifactBound: boolean,
): Promise<void> {
  const { runId, executionId, dag, decision, policyDecisionId, options } = pc;
  const { output, admitted } = subject;
  // ── Layer 2: LLM Judge — every owed scope gets one state-bearing event ─
  const approvedReviewer = decision.nodes[nodeId]?.reviewerAssignment;
  const reviewerAssignment = isReviewerAssignment(approvedReviewer) ? approvedReviewer : undefined;
  const reviewerFailure = approvedReviewer === undefined
    ? "reviewer_assignment_absent"
    : "reviewer_assignment_malformed";
  const appendUnverified = makeJudgeUnverifiedAppender(pc, nodeId, reviewerAssignment, artifactBound);

  if (reviewerAssignment === undefined) {
    appendUnverified(
      reviewerFailure,
      reviewerFailure === "reviewer_assignment_absent"
        ? "governed reviewer assignment is absent"
        : "governed reviewer assignment is malformed",
    );
    return;
  }

  // Existing runtime tests inject the worker transport while intentionally
  // exercising the historical no-judge branch. Production never supplies
  // this worker-only seam; the canonical default below always uses the
  // Claude adapter even when ANTHROPIC_API_KEY is absent.
  if (options.judge === undefined && options.testRoleTransport === undefined && options.testExecutorTransport !== undefined) {
    appendUnverified(
      "reviewer_credential_absent",
      "reviewer test path did not provide an Audit Judge transport",
    );
    return;
  }

  const reviewerCallId = `rc_${randomUUID()}`;
  let prepared: { authority: InvocationAuthority; request: AgentInvocation };
  try {
    prepared = buildAuditJudgeInvocation(
      runId,
      executionId,
      decision,
      policyDecisionId,
      dag.goal,
      nodeId,
      reviewerAssignment,
      admitted !== undefined
        ? artifactAuditJudgeInput(dag.goal, nodeId, node.type, node.description, admitted, staticResult)
        : responseAuditJudgeInput(dag.goal, nodeId, node.type, node.description, output, staticResult),
      reviewerCallId,
    );
  } catch (err) {
    const status = reviewerFailureStatus(err);
    appendUnverified("reviewer_identity_divergence", "Audit Judge authority binding failed", {
      ...(status === undefined ? {} : { http_status: status }),
      reviewerCallId,
    });
    return;
  }

  // The complete serialized review payload (subject, escaping, paths,
  // manifest metadata, claim, goal, task, role contract, bounded context)
  // must fit the Audit Judge ceiling. Refused, never truncated.
  if (admitted !== undefined &&
      judgeReviewPayloadBytes(prepared.request.input, prepared.request.bounded_context.value) > AUDIT_JUDGE_CONTEXT_MAX_BYTES) {
    appendUnverified("artifact_subject_too_large", "artifact review payload exceeds the Audit Judge context bound", {
      reviewerCallId,
      artifactFailure: { phase: "payload" },
    });
    return;
  }

  const invoked = await invokeAuditJudge(pc, nodeId, node, output, reviewerAssignment, reviewerCallId, prepared, appendUnverified);
  if (invoked === undefined) return;
  recordJudgeVerdict(
    pc,
    nodeId,
    node,
    subject,
    reviewerAssignment,
    reviewerCallId,
    prepared,
    invoked.judge,
    invoked.invocationResult,
    appendUnverified,
  );
}

/** Layer 3: runs the whole-execution cross-node consistency check over every audited output. */
function runConsistencyLayer(pc: PostWaveAuditContext, outputs: NodeOutput[]): void {
  const { executionId, log, dag } = pc;
  if (outputs.length > 0) {
    const consistency = checkConsistency(outputs, dag);
    if (!consistency.passed) {
      const remediation = remediate("*", "review", "", [], [], consistency.issues);
      log.append("AUDIT_FAIL", executionId, {
        node_id: "*",
        audit_layer: "consistency",
        issues: consistency.issues,
        ...(consistency.advisories !== undefined ? { advisories: consistency.advisories } : {}),
        remediation_action: remediation.action,
        remediation_reason: remediation.reason,
      });
    } else {
      // Advisories are recorded for a reader and are not a finding: the layer passed.
      log.append("AUDIT_PASS", executionId, {
        node_id: "*",
        audit_layer: "consistency",
        issues: [],
        ...(consistency.advisories !== undefined ? { advisories: consistency.advisories } : {}),
      });
    }
  }
}

/**
 * PA-8 artifact-bound review input: the authenticated captured subject (every
 * declared file's decoded bytes, keyed by path, bound to the manifest digest)
 * plus the worker response explicitly labelled a CLAIM, not evidence.
 */
function artifactAuditJudgeInput(
  authoritativeGoal: string,
  nodeId: string,
  nodeType: string,
  taskDescription: string,
  admitted: Extract<ArtifactAdmission, { ok: true }>,
  staticAudit: StaticAuditResult,
): ArtifactAuditJudgeInvocationInput {
  const subject = judgeSubjectFor(admitted);
  return {
    kind: "audit_judge",
    review_mode: ARTIFACT_SUBJECT_KIND,
    node_id: nodeId,
    node_type: nodeType,
    authoritative_goal: authoritativeGoal,
    task_description: taskDescription,
    verification_subject: subject.verification_subject,
    worker_report_claim: subject.worker_report_claim,
    static_audit: staticAuditSummary(staticAudit),
    role_contract: AUDIT_JUDGE_ROLE_CONTRACT,
  };
}

function buildAuditJudgeInvocation(
  runId: string,
  executionId: string,
  decision: ExecutableDecision,
  policyDecisionId: string,
  authoritativeGoal: string,
  nodeId: string,
  assignment: ReviewerAssignment,
  input: AuditJudgeInvocationInput | ArtifactAuditJudgeInvocationInput,
  reviewerCallId: string,
): { authority: InvocationAuthority; request: AgentInvocation } {
  const context = createBoundedContext({
    role: "audit_judge",
    run_id: runId,
    execution_id: executionId,
    node_id: nodeId,
    authoritative_goal: authoritativeGoal,
    policy_decision_id: policyDecisionId,
    reviewer_call_id: reviewerCallId,
    model_id_bound: assignment.modelId,
    invocation_profile_id: assignment.invocationProfileId,
  }, AUDIT_JUDGE_CONTEXT_MAX_BYTES);
  const cwd = createEmptyRoleContext("aegis-audit-context-");
  const workingDirectory = createWorkingDirectoryAuthority({
    kind: "empty_role_context",
    cwd,
    projectIdentityDigest: sha256Json({
      name: decision.projectIdentity.name,
      canonical_root: decision.projectIdentity.canonicalRoot,
    }),
    contextManifestDigest: roleContextManifestDigest(cwd),
    claudeMdPolicy: "reject_on_ancestry",
  });
  const authority = bindReviewerInvocationAuthority({
    decision: {
      runId,
      executionId,
      projectIdentity: decision.projectIdentity,
      policySource: decision.policySource,
      approvedExecutor: decision.approvedExecutor,
    },
    policyDecisionId,
    nodeId,
    reviewerCallId,
    assignment,
    input,
    context,
    workingDirectory,
    toolCapabilityEnvelope: createNoToolCapabilityEnvelope("aegis:audit_judge:no-tools@v1"),
  });
  return {
    authority,
    request: {
      authority,
      input,
      output_contract_id: input.role_contract.contract_id,
      bounded_context: authority.bounded_context,
      tool_capability_envelope: authority.tool_capability_envelope,
      working_directory_authority: authority.working_directory_authority,
    },
  };
}

function auditJudgeTransport(
  options: OrchestrationRuntimeOptions,
): ClaudeAdapterTransport | undefined {
  // `judge` is an explicit test-only compatibility seam. The real integrated
  // path has no function-valued judge and therefore cannot use this branch.
  if (options.judge !== undefined) return undefined;
  return options.testRoleTransport;
}

function reviewerFailureStatus(error: unknown): number | undefined {
  if (error instanceof JudgeApiError) return error.status;
  const message = error instanceof Error ? error.message : String(error);
  const match = message.match(/\b(401|403|5\d\d)\b/);
  return match === null ? undefined : Number(match[1]);
}

function reviewerWasInvoked(error: unknown): boolean {
  return error instanceof AgentInvocationError && error.model_id_invoked !== null;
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
  runId: string,
  executionId: string,
  log: AuditLog,
  dag: DAGPlan,
  nodeResults: Map<string, { outputPath: string; modelId: string }>,
  decision: ExecutableDecision,
  policyDecisionId: string,
  options: OrchestrationRuntimeOptions,
  outputsDir: string,
): Promise<void> {
  const pc: PostWaveAuditContext = { runId, executionId, log, dag, decision, policyDecisionId, options, outputsDir };
  const artifactPlan = classifyPlanVersion(dag.planVersion) === "v3";
  const nodeMap = new Map(dag.nodes.map(n => [n.id, n]));
  const outputs: NodeOutput[] = [];

  for (const [nodeId, { outputPath }] of nodeResults) {
    const node = nodeMap.get(nodeId);
    if (!node) continue;

    // PA-8: a known v3 implement node is reviewed ONLY over its authenticated
    // captured artifact subject; it never falls back to response-only review.
    const artifactBound = artifactPlan && node.type === "implement";

    const subject = admitNodeAuditSubject(pc, nodeId, node, outputPath, artifactBound);
    if (subject === undefined) continue;
    outputs.push({ nodeId, output: subject.output });

    const staticResult = runStaticLayer(pc, nodeId, node, subject.output);
    if (staticResult === undefined) continue;

    await runJudgeLayer(pc, nodeId, node, subject, staticResult, artifactBound);
  }

  runConsistencyLayer(pc, outputs);
}

// ─── Wave-scheduled execution (running → completed|failed|cancelled) ──────

type DurableNodeState = "started" | "completed" | "failed";

function durableNodeStates(events: readonly AuditEvent[]): Map<string, DurableNodeState> {
  const states = new Map<string, DurableNodeState>();
  for (const event of events) {
    const nodeId = typeof event["node_id"] === "string" ? event["node_id"] : undefined;
    if (nodeId === undefined || nodeId === "*") continue;
    if (event.event === "NODE_STARTED") states.set(nodeId, "started");
    else if (event.event === "NODE_COMPLETED") states.set(nodeId, "completed");
    else if (event.event === "NODE_FAILED" || event.event === "NODE_TIMEOUT") states.set(nodeId, "failed");
  }
  return states;
}

/** I-01: reason code for a task whose post-run audit did not run because the run was re-entered after it completed. */
export const AUDIT_NOT_RUN_AFTER_RECOVERY = "audit_not_run_after_recovery";

const STATE_BEARING_AUDIT_EVENTS: ReadonlySet<string> = new Set([
  "AUDIT_PASS", "AUDIT_FAIL", "AUDIT_UNVERIFIED", "AUDIT_SKIPPED",
]);

/**
 * I-01: the post-run audit only visits tasks this process executed (it needs
 * the in-memory result of each). A task restored as completed from the audit
 * log is therefore never audited when an interrupted run is re-entered. Rather
 * than let the run close with no statement about its review, record one
 * explicit UNVERIFIED Layer-2 event per such task. Idempotent: a task that
 * already carries a state-bearing Layer-2 record (the earlier process got that
 * far, or a previous re-entry already recorded the gap) is left alone. No
 * model is invoked and no verdict is produced. The record says that no
 * COMPLETED review exists; it does not claim that no reviewer call was ever
 * started (the earlier process may have been interrupted mid-review).
 */
function recordAuditGapForRestoredNodes(
  log: AuditLog,
  executionId: string,
  restoredCompleted: readonly string[],
): void {
  if (restoredCompleted.length === 0) return;
  const events = log.read(executionId);
  for (const nodeId of restoredCompleted) {
    const nodeAudit = events.filter(event =>
      event["node_id"] === nodeId && STATE_BEARING_AUDIT_EVENTS.has(event.event));
    if (nodeAudit.some(event => event["audit_layer"] === "llm_judge")) continue;
    const staticRan = nodeAudit.some(event => event["audit_layer"] === "static");
    log.append("AUDIT_UNVERIFIED", executionId, {
      node_id: nodeId,
      audit_layer: "llm_judge",
      verification_state: "UNVERIFIED",
      reason_code: AUDIT_NOT_RUN_AFTER_RECOVERY,
      reason: "no completed post-run review exists for this task: it was restored as completed after an interrupted run and is not reviewed by the continuing process",
      required_layers: ["static", "llm_judge", "consistency"],
      layers_run: staticRan ? ["static"] : [],
    });
  }
}

function restoreSchedulerFromAudit(sched: Scheduler, events: readonly AuditEvent[]): string[] {
  const states = durableNodeStates(events);
  const incomplete = [...states.entries()]
    .filter(([, state]) => state === "started")
    .map(([nodeId]) => nodeId);
  for (const [nodeId, state] of states) {
    if (state === "completed") sched.restoreCompleted(nodeId);
    else if (state === "failed") {
      const failure = [...events].reverse().find(event =>
        event["node_id"] === nodeId && event.event === "NODE_FAILED"
      );
      sched.restoreFailed(
        nodeId,
        typeof failure?.["error"] === "string" ? failure["error"] : "durable node failure",
      );
    }
  }
  return incomplete;
}

interface DispatchClaim {
  event: AuditEvent;
  runId: string;
  ownerPid: number;
  ownerToken: string;
  planHash: string;
  decisionId: string;
}

type DispatchClaimRead =
  | { kind: "missing" }
  | { kind: "invalid"; reason: string; event: AuditEvent }
  | { kind: "present"; claim: DispatchClaim };

function latestDispatchClaim(events: readonly AuditEvent[]): DispatchClaimRead {
  const event = [...events].reverse().find(candidate => candidate.event === "EXECUTION_DISPATCH_CLAIMED");
  if (event === undefined) return { kind: "missing" };
  const ownerPid = event["owner_pid"];
  const ownerToken = event["owner_token"];
  const runId = event["run_id"];
  const planHash = event["plan_hash"];
  const decisionId = event["decision_id"];
  if (
    typeof runId !== "string" || runId.length === 0 ||
    typeof ownerPid !== "number" || !Number.isSafeInteger(ownerPid) || ownerPid <= 0 ||
    typeof ownerToken !== "string" || ownerToken.length === 0 ||
    typeof planHash !== "string" || planHash.length === 0 ||
    typeof decisionId !== "string" || decisionId.length === 0
  ) {
    return { kind: "invalid", reason: "latest dispatch claim has incomplete ownership binding", event };
  }
  return {
    kind: "present",
    claim: { event, runId, ownerPid, ownerToken, planHash, decisionId },
  };
}

function claimMatches(
  claim: DispatchClaim,
  runId: string,
  planHash: string,
  decisionId: string,
  lease: ExecutionLockLease,
): boolean {
  return claim.runId === runId &&
    claim.planHash === planHash &&
    claim.decisionId === decisionId &&
    claim.ownerPid === process.pid &&
    claim.ownerToken === lease.token;
}

function dispatchOwnershipError(reason: string): ExecutionDispatchOwnershipError {
  return new ExecutionDispatchOwnershipError(`dispatch ownership unavailable: ${reason}`);
}

/**
 * Re-read the verified claim immediately before a node start or worker call.
 * The claim is consumed as coordination state only; policy, approval, and
 * executor authority remain independently validated by the existing gates.
 */
function assertCurrentDispatchOwnership(
  log: AuditLog,
  executionId: string,
  runId: string,
  planHash: string,
  decisionId: string,
  lease: ExecutionLockLease,
): void {
  try {
    lease.assertOwned();
  } catch (error) {
    if (error instanceof ExecutionLockOwnershipError) {
      throw dispatchOwnershipError("dispatch lock lease is no longer held");
    }
    throw error;
  }
  const events = log.read(executionId);
  if (hasEvent(events, "ABORTED") || hasEvent(events, "EXECUTION_COMPLETED")) {
    throw dispatchOwnershipError("a terminal execution event appeared");
  }
  const observed = latestDispatchClaim(events);
  if (observed.kind === "missing") throw dispatchOwnershipError("no durable dispatch claim is present");
  if (observed.kind === "invalid") throw dispatchOwnershipError(observed.reason);
  if (!claimMatches(observed.claim, runId, planHash, decisionId, lease)) {
    const liveness = classifyProcessLiveness(observed.claim.ownerPid);
    throw dispatchOwnershipError(`latest claim belongs to another ${liveness} owner`);
  }
  if (classifyProcessLiveness(observed.claim.ownerPid) !== "ALIVE") {
    throw dispatchOwnershipError("current claim owner is not provably alive");
  }
}

/** Record a durable dispatch owner claim; the lock token is its coordination identity. */
function appendDispatchClaim(
  log: AuditLog,
  executionId: string,
  runId: string,
  planHash: string,
  decisionId: string,
  lease: ExecutionLockLease,
  claimKind: "initial" | "recovery",
  superseded?: DispatchClaim,
): AuditEvent {
  return log.append("EXECUTION_DISPATCH_CLAIMED", executionId, {
    claim_version: "aegis.dispatch-claim.v1",
    run_id: runId,
    owner_pid: process.pid,
    owner_token: lease.token,
    claimed_at: new Date().toISOString(),
    claim_kind: claimKind,
    recovery: claimKind === "recovery",
    plan_hash: planHash,
    decision_id: decisionId,
    ...(superseded !== undefined
      ? {
          supersedes_claim_seq: superseded.event.seq,
          superseded_owner_pid: superseded.ownerPid,
          superseded_owner_token: superseded.ownerToken,
          superseded_owner_liveness: "DEAD",
        }
      : {}),
  });
}

/**
 * Establish or recover the durable claim while holding the dispatch lock.
 * Only a claim whose prior owner is provably DEAD may be superseded; ALIVE,
 * UNKNOWN, malformed, or foreign bindings fail closed without ABORTED.
 */
function ensureDispatchClaim(
  log: AuditLog,
  executionId: string,
  runId: string,
  planHash: string,
  decisionId: string,
  lease: ExecutionLockLease,
): boolean {
  try {
    lease.assertOwned();
  } catch (error) {
    if (error instanceof ExecutionLockOwnershipError) {
      throw dispatchOwnershipError("dispatch lock lease is no longer held");
    }
    throw error;
  }
  const events = log.read(executionId);
  if (hasEvent(events, "ABORTED") || hasEvent(events, "EXECUTION_COMPLETED")) return false;
  const observed = latestDispatchClaim(events);
  let previous: DispatchClaim | undefined;
  if (observed.kind === "invalid") throw dispatchOwnershipError(observed.reason);
  if (observed.kind === "present") {
    previous = observed.claim;
    if (
      observed.claim.runId !== runId ||
      observed.claim.planHash !== planHash ||
      observed.claim.decisionId !== decisionId
    ) {
      throw dispatchOwnershipError("latest dispatch claim does not match the bound run/plan/decision");
    }
    if (claimMatches(observed.claim, runId, planHash, decisionId, lease)) {
      if (classifyProcessLiveness(observed.claim.ownerPid) !== "ALIVE") {
        throw dispatchOwnershipError("current dispatch claim owner is not provably alive");
      }
    } else {
      const liveness = classifyProcessLiveness(observed.claim.ownerPid);
      if (liveness !== "DEAD") {
        throw dispatchOwnershipError(`latest claim belongs to another ${liveness} owner`);
      }
    }
  }

  if (previous === undefined || !claimMatches(previous, runId, planHash, decisionId, lease)) {
    appendDispatchClaim(
      log,
      executionId,
      runId,
      planHash,
      decisionId,
      lease,
      previous === undefined ? "initial" : "recovery",
      previous,
    );
  }
  const verified = latestDispatchClaim(log.read(executionId));
  if (
    verified.kind !== "present" ||
    !claimMatches(verified.claim, runId, planHash, decisionId, lease)
  ) {
    throw dispatchOwnershipError("durable dispatch claim was superseded before consumption");
  }
  return true;
}

/** Verified, immutable facts about one run that every wave-loop stage needs once admission has passed. */
interface WaveRunContext {
  readonly ctx: ProjectContext;
  readonly run: RunRecord;
  readonly log: AuditLog;
  readonly options: OrchestrationRuntimeOptions;
  readonly lease: ExecutionLockLease;
  readonly executionId: string;
  readonly planHash: string;
  readonly decisionId: string;
  readonly dag: DAGPlan;
  readonly decision: ExecutableDecision;
}

/** Settles a pending cancellation request as the dispatch owner; true means the run was settled and the caller must stop. */
async function reconcileCancellationIfRequested(
  ctx: ProjectContext,
  run: RunRecord,
  log: AuditLog,
  executionId: string,
): Promise<boolean> {
  if (analyzeCancellation(log.read(), executionId).request === undefined) return false;
  // The dispatch owner is the natural owner of the post-admission settlement
  // observation. It does not acquire the lifecycle/dispatch lock again; the
  // audit append lock remains the sole cancellation serialization point.
  await reconcileCancellation(ctx, run.id, "terminal");
  rebuildRun(ctx, run.id);
  return true;
}

/** Wave-stage form of cancellation reconciliation, bound to the verified run context. */
function reconcileWave(wc: WaveRunContext): Promise<boolean> {
  return reconcileCancellationIfRequested(wc.ctx, wc.run, wc.log, wc.executionId);
}

/** Resolves the run's PlanGraph, goal binding, plan identity and bound policy decision; undefined means the run was refused and rebuilt. */
function loadWaveGraphAndDecision(
  ctx: ProjectContext,
  run: RunRecord,
  log: AuditLog,
  executionId: string,
): { dag: DAGPlan; planHash: string; decisionId: string; decision: ExecutableDecision } | undefined {
  const graph = run.graphId !== undefined ? getGraph(ctx, run.graphId) : null;
  if (graph === null) {
    appendRuntimeTerminal(log, "ABORTED", executionId, { reason: "running with no resolvable PlanGraph" });
    rebuildRun(ctx, run.id);
    return undefined;
  }
  const goalBinding = assertRunGraphGoalBinding(run, graph);
  if (!goalBinding.ok) {
    log.append("AUDIT_FAIL", executionId, {
      node_id: "*",
      audit_layer: "plan_approval",
      policy_deny_code: goalBinding.code,
      reason: goalBinding.reason,
      remediation_action: "human_required",
    });
    appendRuntimeTerminal(log, "ABORTED", executionId, {
      reason: `execution refused: ${goalBinding.reason}`,
      policy_deny_code: goalBinding.code,
    });
    rebuildRun(ctx, run.id);
    return undefined;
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
    appendRuntimeTerminal(log, "ABORTED", executionId, { reason: "policy decision refused: cannot establish plan identity" });
    rebuildRun(ctx, run.id);
    return undefined;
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
    appendRuntimeTerminal(log, "ABORTED", executionId, {
      reason: `policy decision refused (${loadedDecision.code}): ${loadedDecision.reason}`,
    });
    rebuildRun(ctx, run.id);
    return undefined;
  }
  const decision = loadedDecision.decision as ExecutableDecision;
  return { dag, planHash, decisionId: loadedDecision.decisionId, decision };
}

/** Pre-wave fail-fast: verifies the policy source and revalidates the whole graph's capability feasibility; false means the run was refused and rebuilt. */
function verifyPolicyAndRevalidateGraph(
  ctx: ProjectContext,
  run: RunRecord,
  log: AuditLog,
  executionId: string,
  dag: DAGPlan,
  decision: ExecutableDecision,
): boolean {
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
    appendRuntimeTerminal(log, "ABORTED", executionId, {
      reason: `policy decision refused (${policyVerify.code}): ${policyVerify.reason}`,
    });
    rebuildRun(ctx, run.id);
    return false;
  }

  // Defense in depth: a graph may reach this compatibility/direct execution
  // path without passing the normal admission gate. Revalidate the complete
  // graph before constructing the scheduler or marking any node started.
  const capabilityValidation = validateExecutionCapabilityFeasibility(dag, decision);
  if (!capabilityValidation.feasible) {
    const reason = capabilityValidation.errors.join("; ") ||
      "execution capability feasibility validation failed";
    const authorityMismatch = capabilityValidation.violations.some((violation) =>
      violation.reason.includes("plan_capability_ceiling") ||
      violation.reason.includes("non-canonical capability")
    );
    log.append("AUDIT_FAIL", executionId, {
      node_id: capabilityValidation.violations[0]?.nodeId ?? "*",
      audit_layer: "capability_feasibility",
      policy_deny_code: authorityMismatch
        ? "CAPABILITY_AUTHORITY_MISMATCH"
        : "CAPABILITY_FEASIBILITY_FAILED",
      ...(authorityMismatch ? { authority_mismatch: true } : {}),
      reason,
      remediation_action: "human_required",
    });
    const failedNodeIds = [...new Set(capabilityValidation.violations.map((violation) => violation.nodeId))];
    for (const nodeId of failedNodeIds) {
      const node = dag.nodes.find((candidate) => candidate.id === nodeId);
      log.append("NODE_FAILED", executionId, {
        node_id: nodeId,
        ...(node ? { node_name: node.name } : {}),
        error: reason,
        reason: "capability_feasibility_failed",
        policy_deny_code: authorityMismatch
          ? "CAPABILITY_AUTHORITY_MISMATCH"
          : "CAPABILITY_FEASIBILITY_FAILED",
        ...(authorityMismatch ? { authority_mismatch: true } : {}),
      });
    }
    appendRuntimeTerminal(log, "ABORTED", executionId, {
      reason: `execution capability feasibility refused: ${reason}`,
    });
    rebuildRun(ctx, run.id);
    return false;
  }
  return true;
}

/** Checks the run's immutably bound workspace authority and returns it; undefined means the run was refused and rebuilt. */
function resolveBoundWorkspace(
  ctx: ProjectContext,
  run: RunRecord,
  log: AuditLog,
  executionId: string,
): string | undefined {
  // D0-C P0+P1: Use the immutably-bound run workspace authority (persisted once
  // at startRun before approval eligibility). This is the authoritative execution
  // workspace for every node type: research/review see the same root as
  // implement/deliver (P0 invariant). Project config changes after binding apply
  // only to NEW runs, never to this run (P1 invariant).
  //
  // PA-9 (HD-4): startRun refuses a run that cannot bind a registered target,
  // so an approved run always carries a boundWorkspace. A bound workspace that
  // has gone missing or is no longer a directory fails closed here; the
  // caller's cwd is never substituted for it.
  const projectWorkingDirectory = run.boundWorkspace;
  if (projectWorkingDirectory === undefined) {
    appendRuntimeTerminal(log, "ABORTED", executionId, {
      reason: `execution refused: ${TARGET_WORKING_DIRECTORY_REQUIRED} — the run has no bound target working directory`,
      policy_deny_code: TARGET_WORKING_DIRECTORY_REQUIRED,
    });
    rebuildRun(ctx, run.id);
    return undefined;
  }
  if (projectWorkingDirectory !== undefined) {
    // P1: refuse corrupt workspace authority before any wave starts
    if (typeof projectWorkingDirectory !== "string" || !projectWorkingDirectory.startsWith("/")) {
      log.append("AUDIT_FAIL", executionId, {
        node_id: "*",
        audit_layer: "workspace_authority",
        reason: "bound workspace authority is corrupt (not an absolute path)",
        policy_deny_code: "WORKSPACE_AUTHORITY_CORRUPT",
        remediation_action: "human_required",
      });
      appendRuntimeTerminal(log, "ABORTED", executionId, {
        reason: "execution refused: bound workspace authority is corrupt",
        policy_deny_code: "WORKSPACE_AUTHORITY_CORRUPT",
      });
      rebuildRun(ctx, run.id);
      return undefined;
    }
    // P0+P1: refuse a bound workspace that has gone missing or is no longer a directory
    const stat = existsSync(projectWorkingDirectory) ? statSync(projectWorkingDirectory) : undefined;
    if (stat === undefined || !stat.isDirectory()) {
      log.append("AUDIT_FAIL", executionId, {
        node_id: "*",
        audit_layer: "workspace_binding",
        policy_deny_code: "workspace_missing",
        reason: `bound workspace "${projectWorkingDirectory}" is registered but absent on disk`,
        remediation_action: "human_required",
      });
      appendRuntimeTerminal(log, "ABORTED", executionId, {
        reason: `execution refused: workspace_missing — bound workspace "${projectWorkingDirectory}" is absent`,
        policy_deny_code: "workspace_missing",
      });
      rebuildRun(ctx, run.id);
      return undefined;
    }
  }
  return projectWorkingDirectory;
}

/** I-01: rebuilds scheduler state from the audit chain and fail-closes on in-flight or already failed nodes; undefined means the run was stopped. */
function restoreSchedulerOrStop(
  ctx: ProjectContext,
  run: RunRecord,
  log: AuditLog,
  executionId: string,
  dag: DAGPlan,
  decision: ExecutableDecision,
  initialEvents: readonly AuditEvent[],
): { sched: Scheduler; restoredCompleted: string[] } | undefined {
  const schedNodes = dag.nodes.map(n => ({ id: n.id, depends_on: n.depends_on }));
  const sched = new Scheduler(schedNodes, { maxConcurrency: decision.maxConcurrency });
  const incompleteNodes = restoreSchedulerFromAudit(sched, initialEvents);
  if (incompleteNodes.length > 0) {
    // A NODE_STARTED without a terminal node event means the prior process may
    // have crossed the external worker boundary before it crashed.  Replaying
    // that worker would be unsafe; close the run fail-closed rather than risk a
    // second side effect.  Runs that crashed before dispatch have no such node
    // and resume from the first incomplete durable phase below.
    abortForPlanApprovalFailure(
      ctx,
      run,
      log,
      `crash recovery found an in-flight node without a terminal event: ${incompleteNodes.join(", ")}`,
      { node_ids: incompleteNodes, recovery: "fail_closed_unknown_worker_state" },
    );
    return undefined;
  }
  const restoredStatus = sched.getStatus();
  // I-01: tasks completed by an earlier process; this process holds no result for them.
  const restoredCompleted = [...restoredStatus.completed];
  if (restoredStatus.failed.length > 0 || restoredStatus.blocked.length > 0 || restoredStatus.timedOut.length > 0) {
    // The durable failure already exists in the verified chain.  Rebuilding the
    // materialized run is sufficient; emitting EXECUTION_COMPLETED here would
    // incorrectly turn a recovered failure into success.
    rebuildRun(ctx, run.id);
    return undefined;
  }
  return { sched, restoredCompleted };
}

/** Claims (or re-verifies) durable dispatch ownership for this process; false means another owner holds it and the run was rebuilt. */
function claimDispatchOrStop(wc: WaveRunContext): boolean {
  const { ctx, run, log, lease, executionId, planHash, decisionId } = wc;
  try {
    if (!ensureDispatchClaim(log, executionId, run.id, planHash, decisionId, lease)) {
      rebuildRun(ctx, run.id);
      return false;
    }
  } catch (error) {
    if (error instanceof ExecutionDispatchOwnershipError) {
      // A competing live owner is a truthful non-owner outcome, not a run
      // failure. In particular, never append ABORTED merely for losing a
      // dispatch race.
      rebuildRun(ctx, run.id);
      return false;
    }
    throw error;
  }
  return true;
}

/** True while this process still owns dispatch; a lost ownership rebuilds the run and returns false, other errors propagate. */
function holdsDispatchOwnership(wc: WaveRunContext): boolean {
  const { ctx, run, log, lease, executionId, planHash, decisionId } = wc;
  try {
    assertCurrentDispatchOwnership(
      log,
      executionId,
      run.id,
      planHash,
      decisionId,
      lease,
    );
  } catch (error) {
    if (error instanceof ExecutionDispatchOwnershipError) {
      rebuildRun(ctx, run.id);
      return false;
    }
    throw error;
  }
  return true;
}

/** Runs the scheduler wave loop (executeNode with enforcePolicy: true); false means the run stopped before every wave completed. */
async function runSchedulerWaves(
  wc: WaveRunContext,
  sched: Scheduler,
  ledger: CostLedger,
  nodeResults: Map<string, { outputPath: string; modelId: string }>,
  projectWorkingDirectory: string,
): Promise<boolean> {
  const { ctx, run, log, options, lease, executionId, planHash, decisionId, dag } = wc;
  while (!sched.isComplete()) {
    const waveEvents = log.read(executionId);
    if (hasEvent(waveEvents, "ABORTED") || hasEvent(waveEvents, "EXECUTION_COMPLETED")) {
      rebuildRun(ctx, run.id);
      return false;
    }
    if (await reconcileWave(wc)) return false;
    if (!holdsDispatchOwnership(wc)) return false;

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
          projectCtx: ctx,
          authoritativeRunId: run.id,
          beforeWorkerInvocation: () => assertCurrentDispatchOwnership(
            log,
            executionId,
            run.id,
            planHash,
            decisionId,
            lease,
          ),
          projectWorkingDirectory,
          // CS-04: projectCtx no longer needed — endpoints come from PolicyDecision
          ...(options.testExecutorTransport !== undefined
            ? { testExecutorTransport: options.testExecutorTransport }
            : {}),
          ...(options.outputContract !== undefined ? { outputContract: options.outputContract } : {}),
        })
      )
    );

    if (outcomes.some(outcome =>
      outcome.status === "rejected" && outcome.reason instanceof ExecutionDispatchOwnershipError
    )) {
      rebuildRun(ctx, run.id);
      return false;
    }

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
      if (analyzeCancellation(log.read(), executionId).request !== undefined) {
        await reconcileWave(wc);
      }
      rebuildRun(ctx, run.id);
      return false;
    }
    if (await reconcileWave(wc)) return false;
  }
  return true;
}

/** Runs the post-wave audit pipeline (cost finalization, audit-gap record, three-layer audit) under the terminal and ownership guards; false means the run stopped. */
async function auditCompletedWaves(
  wc: WaveRunContext,
  nodeResults: Map<string, { outputPath: string; modelId: string }>,
  restoredCompleted: readonly string[],
): Promise<boolean> {
  const { ctx, run, log, options, executionId, decisionId, dag, decision } = wc;
  const beforeFinalize = log.read(executionId);
  if (hasEvent(beforeFinalize, "ABORTED") || hasEvent(beforeFinalize, "EXECUTION_COMPLETED")) {
    rebuildRun(ctx, run.id);
    return false;
  }
  if (await reconcileWave(wc)) return false;
  if (!holdsDispatchOwnership(wc)) return false;
  if (!hasEvent(beforeFinalize, "COST_SUMMARY")) finalizeCost(executionId, log);
  recordAuditGapForRestoredNodes(log, executionId, restoredCompleted);
  try {
    await runPostWaveAudit(
      run.id,
      executionId,
      log,
      dag,
      nodeResults,
      decision,
      decisionId,
      options,
      ctx.outputsDir,
    );
  } catch (error) {
    if (error instanceof CancellationAdmissionBlockedError ||
        analyzeCancellation(log.read(), executionId).request !== undefined) {
      await reconcileWave(wc);
      rebuildRun(ctx, run.id);
      return false;
    }
    throw error;
  }
  if (await reconcileWave(wc)) return false;
  if (!holdsDispatchOwnership(wc)) return false;
  return true;
}

/** V1 Slice 3: runs the authorized project checks once and only for a fully completed run; false means the run stopped. */
async function runProjectChecksStage(
  wc: WaveRunContext,
  sched: Scheduler,
  projectWorkingDirectory: string,
): Promise<boolean> {
  const { run, log, executionId, decision } = wc;
  // V1 Slice 3: the authorized project checks run once the plan's work and its audits are done,
  // in the run's bound workspace, and are recorded apart from every verdict. They run only for a
  // run whose nodes all completed; they never change a node's audit result.
  const cleanStatus = sched.getStatus();
  if (decision.projectChecks !== undefined && decision.projectChecks.length > 0 &&
      cleanStatus.failed.length === 0 && cleanStatus.blocked.length === 0 && cleanStatus.timedOut.length === 0 &&
      !hasEvent(log.read(executionId), "PROJECT_CHECK_STARTED")) {
    await runProjectChecks({
      runId: run.id,
      executionId,
      auditLog: log,
      checks: decision.projectChecks,
      workspace: projectWorkingDirectory,
    });
    if (await reconcileWave(wc)) return false;
  }
  return true;
}

/** Appends EXECUTION_COMPLETED with the cost coverage and node counts unless already written, then rebuilds the run. */
function completeExecution(wc: WaveRunContext, sched: Scheduler, startedAtMs: number): void {
  const { ctx, run, log, executionId } = wc;
  const status = sched.getStatus();
  const terminalEvents = log.read(executionId);
  if (!hasEvent(terminalEvents, "EXECUTION_COMPLETED")) {
    // WP-2 (F7): never write 0 for an unknown total. The execution-wide total
    // is known only when every model invocation's usage is measured; otherwise
    // it is null and the recorded subtotal is stated separately.
    const coverage = computeCostCoverage(terminalEvents, executionId, { closingWith: "EXECUTION_COMPLETED" });
    appendRuntimeTerminal(log, "EXECUTION_COMPLETED", executionId, {
      total_tokens: coverage.execution_total_tokens,
      recorded_tokens: coverage.recorded_tokens,
      token_coverage: coverage.status,
      duration_seconds: (Date.now() - startedAtMs) / 1000,
      nodes_completed: status.completed.length,
      nodes_failed: status.failed.length,
    });
  }
  rebuildRun(ctx, run.id);
}

async function runWaves(
  ctx: ProjectContext,
  run: RunRecord,
  log: AuditLog,
  options: OrchestrationRuntimeOptions,
  lease: ExecutionLockLease,
): Promise<void> {
  const executionId = run.executionId as string;
  const initialEvents = log.read(executionId);
  if (hasEvent(initialEvents, "ABORTED") || hasEvent(initialEvents, "EXECUTION_COMPLETED")) {
    rebuildRun(ctx, run.id);
    return;
  }
  if (await reconcileCancellationIfRequested(ctx, run, log, executionId)) return;
  const loaded = loadWaveGraphAndDecision(ctx, run, log, executionId);
  if (loaded === undefined) return;
  const { dag, planHash, decisionId, decision } = loaded;
  if (!verifyPolicyAndRevalidateGraph(ctx, run, log, executionId, dag, decision)) return;
  const projectWorkingDirectory = resolveBoundWorkspace(ctx, run, log, executionId);
  if (projectWorkingDirectory === undefined) return;
  const restored = restoreSchedulerOrStop(ctx, run, log, executionId, dag, decision, initialEvents);
  if (restored === undefined) return;
  const { sched, restoredCompleted } = restored;
  const wc: WaveRunContext = { ctx, run, log, options, lease, executionId, planHash, decisionId, dag, decision };
  if (!claimDispatchOrStop(wc)) return;
  const ledger = new CostLedger(ctx.costLedgerPath);
  const startedAtMs = Date.now();
  // Per-node provenance captured as nodes complete, so the post-wave audit
  // pipeline (BUG A) can read full output text — NODE_COMPLETED only carries
  // a 200-char preview, not the full text.
  const nodeResults = new Map<string, { outputPath: string; modelId: string }>();

  if (!(await runSchedulerWaves(wc, sched, ledger, nodeResults, projectWorkingDirectory))) return;
  if (!(await auditCompletedWaves(wc, nodeResults, restoredCompleted))) return;
  if (!(await runProjectChecksStage(wc, sched, projectWorkingDirectory))) return;
  completeExecution(wc, sched, startedAtMs);
}

/** PA-9 (HD-4): refusal code for a run whose project registers no usable target. */
export const TARGET_WORKING_DIRECTORY_REQUIRED = "target_working_directory_required";

/**
 * Resolve the target a new run binds from its project's registered
 * `workingDirectory`, validated by the same facility `aegis project init`
 * uses. Read-only: the caller persists the result as the run's one
 * `boundWorkspace`. A missing, empty, relative, unreadable, or invalid value
 * is refused; nothing here falls back to `process.cwd()`. Git cleanliness is
 * deliberately not consulted (HD-4: dirty Git is allowed).
 */
function resolveRunTargetBinding(
  ctx: ProjectContext,
): { ok: true; path: string } | { ok: false; detail: string } {
  let configured: unknown;
  try {
    configured = tryLoadProjectConfig(ctx)?.workingDirectory;
  } catch {
    return { ok: false, detail: `the configuration of project "${ctx.name}" could not be read` };
  }
  if (typeof configured !== "string" || configured.trim().length === 0) {
    return { ok: false, detail: `project "${ctx.name}" has no registered target working directory` };
  }
  if (!isAbsolute(configured)) {
    return {
      ok: false,
      detail: `the registered target working directory "${configured}" is not an absolute path`,
    };
  }
  try {
    return { ok: true, path: canonicalTargetWorkingDirectory(configured) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, detail: message.replace(/^Aegis: /, "") };
  }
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
  let dispatch = false;
  await withExecutionLock(lifecycleLockPath(ctx.runsDir, runId), async () => {
    let run = rebuildRunReadOnly(ctx, runId) ?? requireRun(ctx, runId);
    if (isTerminal(run.status)) return;

    const log = new AuditLog(ctx.auditLogPath);
    if (run.executionId === undefined) {
      patchRun(ctx, runId, { executionId: newExecutionId() });
      run = requireRun(ctx, runId);
    }
    ensureCoverageAnchor(log, run.executionId as string, { run_id: run.id, source: "terminal" });
    if (analyzeCancellation(log.read(), run.executionId as string).request !== undefined) {
      rebuildRun(ctx, run.id);
      return;
    }

    // D0-C P1: bind the authoritative workspace before the run becomes
    // approval-eligible. Written once; never overwritten on resume or restart.
    // PA-9 (HD-4): a run with no persisted binding must bind its project's
    // registered target working directory here or be refused. Nothing after
    // this point (Spec, Plan, approval, workers) runs unbound, and the
    // process's current directory is never substituted for a target.
    if (run.boundWorkspace === undefined) {
      const target = resolveRunTargetBinding(ctx);
      if (!target.ok) {
        appendRuntimeTerminal(log, "ABORTED", run.executionId as string, {
          reason: `execution refused: ${TARGET_WORKING_DIRECTORY_REQUIRED} — ${target.detail}. ` +
            "Register the target repository with: aegis project init <name> --working-dir <existing-target-directory>",
          policy_deny_code: TARGET_WORKING_DIRECTORY_REQUIRED,
        });
        rebuildRun(ctx, run.id);
        return;
      }
      patchRun(ctx, runId, { boundWorkspace: target.path });
      run = requireRun(ctx, runId);
    }

    if (run.status === "draft") {
      run = await engageSpecOrSkip(ctx, run, log, options);
      if (analyzeCancellation(log.read(), run.executionId as string).request !== undefined) {
        rebuildRun(ctx, run.id);
        return;
      }
    }
    if (run.status === "spec_refining") return;

    if (run.status === "spec_confirmed") {
      // A graph binding or pre-approval event proves a prior owner reached a
      // durable phase. Recover that exact material rather than invoking the
      // planner a second time.
      const durableEvents = log.read(run.executionId as string);
      if (run.graphId !== undefined || durableEvents.some(event =>
        event.event === "PLAN_CREATED" || event.event === "POLICY_DECISION" ||
        event.event === "SCHEDULE_DECISION"
      )) {
        run = recoverDurablePlanGate(ctx, run, log, options.requirePlanApproval !== false);
      } else {
        run = await decomposeAndPolicy(ctx, run, log, options);
        if (analyzeCancellation(log.read(), run.executionId as string).request !== undefined) {
          rebuildRun(ctx, run.id);
          return;
        }
      }
    }

    if (run.status === "waiting_for_approval") {
      run = resolvePlanApproval(ctx, run, log);
    }
    if (run.status === "running") dispatch = true;
  });

  if (!dispatch) return;
  // Hold this coordination lease for the complete worker phase. Its heartbeat
  // excludes concurrent OS processes; a crashed owner leaves only a stale
  // serialization file, after which a later owner resumes from audit evidence.
  await withExecutionLock(dispatchLockPath(ctx.runsDir, runId), async (lease) => {
    const run = rebuildRunReadOnly(ctx, runId) ?? requireRun(ctx, runId);
    if (isTerminal(run.status) || run.executionId === undefined) return;
    const log = new AuditLog(ctx.auditLogPath);
    const events = log.read(run.executionId);
    if (hasEvent(events, "ABORTED") || hasEvent(events, "EXECUTION_COMPLETED") ||
        analyzeCancellation(events, run.executionId).request !== undefined) {
      rebuildRun(ctx, run.id);
      return;
    }
    await runWaves(ctx, run, log, options, lease);
  });
}

/**
 * Reconcile one cooperative cancellation observation. The request itself does
 * not acquire either lifecycle or dispatch ownership: the audit append lock is
 * the only serialization point, so a terminal writer and a canceller have one
 * durable winner. Existing admitted work is allowed to settle; no signal or
 * process kill is attempted here.
 */
export async function reconcileCancellation(
  ctx: ProjectContext,
  runId: string,
  source: CancellationSource = "terminal",
  attribution?: AttributionV1,
): Promise<CancellationCommandResult> {
  let run = rebuildRunReadOnly(ctx, runId) ?? requireRun(ctx, runId);
  const log = new AuditLog(ctx.auditLogPath);
  let executionId = run.executionId;
  if (executionId === undefined) {
    // Mint the id only under the lifecycle lock, re-checked there, exactly as
    // startRun does; otherwise a concurrent startRun can overwrite it (or be
    // overwritten) and the request lands under an id the run no longer names.
    try {
      await withExecutionLock(lifecycleLockPath(ctx.runsDir, runId), async () => {
        if (requireRun(ctx, runId).executionId === undefined) {
          patchRun(ctx, runId, { executionId: newExecutionId() });
        }
      });
    } catch (error) {
      // A lifecycle owner holding the lock assigned the id when it took it.
      if (requireRun(ctx, runId).executionId === undefined) throw error;
    }
    run = requireRun(ctx, runId);
    executionId = run.executionId as string;
  }

  let events = log.read(executionId);
  const independentTerminal = events.some(event =>
    event.event === "EXECUTION_COMPLETED" || event.event === "ABORTED"
  );
  if (independentTerminal && analyzeCancellation(events, executionId).request === undefined) {
    const rebuilt = rebuildRunReadOnly(ctx, runId) ?? run;
    return { status: rebuilt.status, outcome: "already_terminal", run: rebuilt };
  }

  // A fresh G2-native execution may be cancelled before any invocation. A
  // legacy execution with prior invocation evidence cannot receive a
  // retroactive anchor and therefore remains admission-incomputable.
  ensureCoverageAnchor(log, executionId, { run_id: runId, source });
  events = log.read(executionId);
  let analysis = analyzeCancellation(events, executionId);
  let request = analysis.request;
  let cancelRequestId: string | undefined = typeof request?.["cancel_request_id"] === "string"
    ? request["cancel_request_id"] as string
    : undefined;
  if (request === undefined) {
    cancelRequestId = `cancel_${randomUUID().replace(/-/g, "")}`;
    const requested = appendCancellationRequest(log, executionId, source, cancelRequestId, attribution);
    if (requested !== null) {
      request = requested;
    } else {
      events = log.read(executionId);
      analysis = analyzeCancellation(events, executionId);
      request = analysis.request;
      cancelRequestId = typeof request?.["cancel_request_id"] === "string"
        ? request["cancel_request_id"] as string
        : undefined;
      if (request === undefined) {
        const winner = rebuildRunReadOnly(ctx, runId) ?? run;
        return { status: winner.status, outcome: "already_terminal", run: winner };
      }
    }
  }

  const settled = appendCancellationSettlement(log, executionId);
  if (settled.outcome === "confirmed") {
    const cancellationFields = {
      reason: "human cancellation confirmed",
      cause: "human_cancellation",
      cancelled: true,
      human_cancelled: true,
      cancellation_contract: CANCELLATION_CONTRACT,
      cancel_request_id: settled.cancelRequestId ?? cancelRequestId,
      cancellation_outcome: "confirmed",
      termination_scope: TERMINATION_SCOPE,
    };
    appendRuntimeTerminal(log, "ABORTED", executionId, cancellationFields);
  }

  // This command mutates the authoritative audit chain, so persist the derived
  // RunRecord projection only after the guarded request/settlement sequence has
  // completed. Read-only rebuilds remain reserved for GET/polling paths.
  const rebuilt = rebuildRun(ctx, runId) ?? requireRun(ctx, runId);
  const outcome: CancellationCommandResult["outcome"] =
    rebuilt.status === "cancelled"
      ? "confirmed"
      : rebuilt.status === "cancelling"
        ? "cancelling"
        : "unconfirmed";
  return {
    status: rebuilt.status,
    outcome,
    run: rebuilt,
    ...(cancelRequestId !== undefined ? { cancelRequestId: String(cancelRequestId) } : {}),
  };
}

export async function cancelRun(
  ctx: ProjectContext,
  runId: string,
  source: CancellationSource = "terminal",
  attribution?: AttributionV1,
): Promise<CancellationCommandResult> {
  return reconcileCancellation(ctx, runId, source, attribution);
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
    cached.executionId !== undefined ? newReadOnlyAuditLog(ctx.auditLogPath).read(cached.executionId) : [];
  const hasPendingPlanApproval =
    cached.status === "waiting_for_approval" &&
    auditEvents.some(e => e.event === "SCHEDULE_DECISION" && e["gate"] === PLAN_APPROVAL_GATE_ID && e["outcome"] === "pending") &&
    !auditEvents.some(e => e.event === "EXECUTION_STARTED" || e.event === "ABORTED" ||
      e.event === "CANCELLATION_REQUESTED");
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

  return {
    run,
    graph,
    nodes,
    pendingGates,
    ...(run.status === "completed" && run.executionId !== undefined
      ? {
          outcome: deriveRunOutcome(
            run.executionId === cached.executionId
              ? auditEvents
              : newReadOnlyAuditLog(ctx.auditLogPath).read(run.executionId),
            run.executionId,
            graph,
          ),
        }
      : {}),
  };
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
    await withExecutionLock(lifecycleLockPath(ctx.runsDir, resolution.runId), async () => {
      const run = rebuildRunReadOnly(ctx, resolution.runId) ?? requireRun(ctx, resolution.runId);
      const log = new AuditLog(ctx.auditLogPath);
      const executionId = run.executionId;
      if (executionId === undefined) throw new Error(`run ${run.id} has no execution id`);
      const events = log.read(executionId);
      if (hasEvent(events, "ABORTED") || hasEvent(events, "EXECUTION_COMPLETED") ||
          analyzeCancellation(events, executionId).request !== undefined) return;
      const gate = planApprovalGateState(log, executionId);
      if (gate.kind === "approved" || gate.kind === "rejected") {
        // First terminal gate transition wins.  A duplicate abort request is a
        // read-only no-op and cannot append a contradictory transition.
        rebuildRun(ctx, run.id);
        return;
      }
      if (gate.kind === "invalid" || gate.kind === "missing") {
        abortForPlanApprovalFailure(ctx, run, log, gate.kind === "invalid" ? gate.reason : "no verified pending plan approval gate");
        return;
      }
      const current = currentPlanApprovalBinding(ctx, run);
      if (!current.ok) {
        abortForPlanApprovalFailure(ctx, run, log, current.reason);
        return;
      }
      const { binding } = current;
      const rejected = appendRuntimeLifecycle(log, "SCHEDULE_DECISION", executionId, {
        gate: PLAN_APPROVAL_GATE_ID,
        outcome: "rejected",
        method: "human",
        source: "runtime",
        risk_level: binding.riskLevel,
        plan_hash: binding.planHash,
        decision_id: binding.decisionId,
      });
      if (rejected === null) {
        rebuildRun(ctx, run.id);
        return;
      }
      if (!hasEvent(log.read(executionId), "ABORTED")) {
        appendRuntimeTerminal(log, "ABORTED", executionId, {
          reason: "plan approval rejected",
          risk_level: binding.riskLevel,
          plan_hash: binding.planHash,
          decision_id: binding.decisionId,
        });
      }
      rebuildRun(ctx, run.id);
    });
    return;
  }
  if (resolution.decision === "abort") {
    await cancelRun(ctx, resolution.runId);
    return;
  }
  if (resolution.gateId === PLAN_APPROVAL_GATE_ID) {
    await withExecutionLock(lifecycleLockPath(ctx.runsDir, resolution.runId), async () => {
      const run = rebuildRunReadOnly(ctx, resolution.runId) ?? requireRun(ctx, resolution.runId);
      if (run.executionId === undefined) throw new Error(`run ${run.id} has no execution id`);
      const log = new AuditLog(ctx.auditLogPath);
      const gate = planApprovalGateState(log, run.executionId);
      if (gate.kind === "missing" || gate.kind === "invalid") {
        throw new Error(gate.kind === "invalid" ? gate.reason : "no verified pending plan approval gate");
      }
      resolvePlanApproval(ctx, run, log);
    });
    return;
  }
  if (resolution.gateId !== "spec") {
    throw new Error(`unsupported gate id: ${resolution.gateId}`);
  }

  const data = specGateData(resolution.data);
  const selected = requireRun(ctx, resolution.runId);
  if (selected.executionId === undefined) throw new SpecReplyError("INVALID_EXECUTION_ID", "run has no execution id");
  if (data.confirm === true) {
    await confirmSpecForExecution(ctx, selected.executionId, resolution.runId);
    return;
  }
  await withExecutionLock(lifecycleLockPath(ctx.runsDir, resolution.runId), async () => {
    const target = resolveSpecReplyTarget(ctx, selected.executionId as string);
    if (target.run.id !== resolution.runId || target.view.state === "not_refining") {
      throw new SpecReplyError("SPEC_NOT_REFINING", "run has no live spec gate");
    }
    await runSpecGateStep(ctx, target.run, target.state as SpecState, data, options);
  });
}

/**
 * The only supported confirmation writer. Selection is not admission: all checks repeat under the lifecycle lock.
 *
 * `expectedTurnId`, when given, binds the confirmation to the exact converged
 * spec a surface displayed (`SpecRefinementView.confirmTurnId`); any other
 * turn is refused as stale before anything is written.
 */
export async function confirmSpecForExecution(
  ctx: ProjectContext, executionId: string, expectedRunId?: string,
  options: { readonly expectedTurnId?: unknown } = {},
): Promise<NonNullable<SpecState["spec"]>> {
  const bindsTurn = Object.prototype.hasOwnProperty.call(options, "expectedTurnId");
  if (bindsTurn && (typeof options.expectedTurnId !== "string" || !/^[0-9a-f]{64}$/.test(options.expectedTurnId))) {
    throw new SpecReplyError("SPEC_TURN_INVALID", "turn id must be the 64-hex id shown with the converged spec");
  }
  const selected = resolveSpecRun(ctx, executionId);
  if (expectedRunId !== undefined && selected.id !== expectedRunId) {
    throw new SpecReplyError("SPEC_STATE_INVALID", "spec confirmation run/execution binding disagrees");
  }
  try {
    return await withExecutionLock(lifecycleLockPath(ctx.runsDir, selected.id), async () => {
      const target = resolveSpecReplyTarget(ctx, executionId);
      if (target.run.id !== selected.id || target.run.specId !== executionId) {
        throw new SpecReplyError("SPEC_STATE_INVALID", "spec confirmation run/execution binding changed");
      }
      if (target.view.state === "not_refining") throw new SpecReplyError("SPEC_NOT_REFINING", "run has no live spec gate");
      if (target.view.state !== "confirmation_ready" || !target.state?.spec) {
        throw new SpecReplyError("SPEC_CONFIRM_NOT_READY", "spec has unresolved questions or has not converged");
      }
      if (bindsTurn && options.expectedTurnId !== target.view.confirmTurnId) {
        throw new SpecReplyError("SPEC_TURN_STALE", "the spec changed since it was shown; review it again");
      }
      const state = target.state;
      const confirmed = confirmSpec(state);
      saveSpecState(ctx, state);
      new AuditLog(ctx.auditLogPath).append("SPEC_CONFIRMED", executionId, {
        spec: confirmed as unknown as Record<string, unknown>,
        rounds: confirmed.refinementRounds, spec_hash: confirmed.specHash as string,
      });
      patchRun(ctx, target.run.id, { status: "spec_confirmed" });
      return confirmed;
    });
  } catch (error) {
    if (error instanceof Error && /could not acquire execution lock/.test(error.message)) {
      throw new SpecReplyError("SPEC_BUSY", "another spec or lifecycle step is in progress; retry shortly");
    }
    throw error;
  }
}

/**
 * Human reply to the spec refinement dialogue (CLI `aegis spec-reply`,
 * Dashboard `POST /api/execution/:id/spec-reply`). Both surfaces call exactly
 * this function; neither owns any spec semantics of its own.
 *
 * Under the run's lifecycle lock it re-derives the current turn from durable
 * state (`resolveSpecReplyTarget`), admits the reply only if it names that
 * exact turn (`admitSpecReply`), and then runs the one existing spec round
 * (`runSpecGateStep`, the same step `resolveGate` uses). A stale or invalid
 * reply is refused before anything is appended. A reply never confirms the
 * spec and never touches plan approval, cancellation, verification,
 * acceptance or owner evidence.
 */
export async function submitSpecReply(
  ctx: ProjectContext,
  request: SpecReplyRequest,
  options: OrchestrationRuntimeOptions = {}
): Promise<SpecReplyOutcome> {
  // Selector problems are reported before any lock path is derived from them.
  const preview = resolveSpecReplyTarget(ctx, request.executionId);
  let accepted: SpecReplyOutcome["accepted"] | undefined;
  try {
    await withExecutionLock(lifecycleLockPath(ctx.runsDir, preview.run.id), async () => {
      const target = resolveSpecReplyTarget(ctx, request.executionId);
      const answers = admitSpecReply(target, request);
      accepted = {
        turnId: target.view.turnId as string,
        kind: answers.length === 0 ? "first_question_request" : "answer",
        round: target.view.round,
      };
      await runSpecGateStep(ctx, target.run, target.state as SpecState, { answers }, options);
    });
  } catch (error) {
    if (error instanceof Error && /could not acquire execution lock/.test(error.message)) {
      throw new SpecReplyError("SPEC_BUSY", "another spec or lifecycle step for this run is in progress; retry shortly");
    }
    throw error;
  }
  const view = projectSpecRefinement(ctx, request.executionId);
  const run = rebuildRunReadOnly(ctx, preview.run.id) ?? requireRun(ctx, preview.run.id);
  return {
    accepted: accepted as SpecReplyOutcome["accepted"],
    view,
    ...(run.failureReason !== undefined ? { failureReason: run.failureReason } : {}),
  };
}

export interface SpecReplyOutcome {
  /** The turn the reply was bound to and what kind of reply it was. */
  readonly accepted: {
    readonly turnId: string;
    readonly kind: "answer" | "first_question_request";
    readonly round: number;
  };
  /** The authoritative state after the round (next question, convergence, or a closed gate). */
  readonly view: SpecRefinementView;
  readonly failureReason?: string;
}

/**
 * One Spec Agent round fed
 * with `data.answers`. The single implementation behind both `resolveGate`
 * and `submitSpecReply`.
 */
async function runSpecGateStep(
  ctx: ProjectContext,
  run: RunRecord,
  state: SpecState,
  data: { answers?: string[]; confirm?: boolean },
  options: OrchestrationRuntimeOptions
): Promise<void> {
  if (run.specId === undefined) {
    throw new Error(`run ${run.id} is spec_refining but has no specId`);
  }
  const log = new AuditLog(ctx.auditLogPath);

  if (analyzeCancellation(log.read(), run.executionId as string).request !== undefined) {
    rebuildRun(ctx, run.id);
    return;
  }

  const budget = specCallBudget(log.read(run.executionId as string), run.id);
  if (budget.callsUsed >= budget.maxCalls) {
    throw new SpecReplyError("SPEC_BUDGET_EXHAUSTED", "Spec Agent call budget exhausted; cancel this run and start a replacement with a clearer goal");
  }

  for (const answer of data.answers ?? []) {
    appendTranscript(ctx, state, { role: "user", content: answer });
  }

  const round = budget.callsUsed + 1;
  const roleDecision = loadRoleDecision(log, run.executionId as string, "spec_agent");
  const specInput: SpecAgentInvocationInput = {
    kind: "spec_round",
    goal: run.goal,
    transcript: state.transcript as unknown as readonly Readonly<Record<string, unknown>>[],
    round,
    max_rounds: budget.maxCalls,
    system_prompt_id: "aegis.spec-agent-socratic@v1",
  };
  let specInvocation: PreGraphRoleInvocation;
  try {
    const roleTransport = options.testRoleTransport ??
      (options.specRunner !== undefined
        ? makeSpecRunnerTransport(options.specRunner, specInput)
        : undefined);
    specInvocation = await invokePreGraphRole(roleDecision, specInput, options, roleTransport, log);
  } catch (error) {
    if (analyzeCancellation(log.read(), run.executionId as string).request !== undefined) {
      rebuildRun(ctx, run.id);
      return;
    }
    const authority = error instanceof PreGraphRoleCallError ? error.authority : undefined;
    const original = error instanceof PreGraphRoleCallError ? error.original : error;
    const rawMsg = original instanceof Error ? original.message : String(original);
    appendRuntimeTerminal(log, "ABORTED", run.executionId as string, {
      reason: `Spec invocation failed: ${sanitizeFailureMessage(rawMsg)}`,
      ...(authority !== undefined
        ? {
            invocation_provenance: roleErrorProvenance(
              authority,
              original,
              "failed",
              original instanceof AgentInvocationError ? original.code : "HARNESS_INVOCATION_FAILED",
            ),
          }
        : {}),
    });
    rebuildRun(ctx, run.id);
    return;
  }

  if (analyzeCancellation(log.read(), run.executionId as string).request !== undefined) {
    rebuildRun(ctx, run.id);
    return;
  }

  let result;
  try {
    // Keep the existing stateless Spec parser/state machine authoritative for
    // Socratic questions and explicit confirmation; only its text runner is
    // replaced by the governed adapter call above.
    result = await refineSpec(
      run.goal,
      state.transcript,
      state,
      { runner: async () => specInvocation.result.output, round, maxRounds: budget.maxCalls },
    );
  } catch (error) {
    if (analyzeCancellation(log.read(), run.executionId as string).request !== undefined) {
      rebuildRun(ctx, run.id);
      return;
    }
    const rawMsg = error instanceof Error ? error.message : String(error);
    appendRuntimeTerminal(log, "ABORTED", run.executionId as string, {
      reason: `Spec output rejected: ${sanitizeFailureMessage(rawMsg)}`,
      invocation_provenance: roleResultProvenance(
        specInvocation,
        "invalid_output",
        "OUTPUT_CONTRACT_INVALID",
      ),
    });
    rebuildRun(ctx, run.id);
    return;
  }

  if (analyzeCancellation(log.read(), run.executionId as string).request !== undefined) {
    rebuildRun(ctx, run.id);
    return;
  }

  if (result.phase === "converged" && result.updatedSpec !== undefined) {
    state.spec = result.updatedSpec;
    const verdict = advanceSpec(state);
    state.phase = verdict.converged ? "refining" : "asking";
    saveSpecState(ctx, state);
    appendTranscript(ctx, state, {
      role: "spec_agent",
      content: JSON.stringify({ phase: "converged", spec: result.updatedSpec }),
    });
    log.append("SPEC_REFINED", run.specId, {
      round: result.updatedSpec.refinementRounds,
      spec_summary: result.updatedSpec.refinedGoal,
      open_questions: result.updatedSpec.openQuestions.length,
      invocation_provenance: roleResultProvenance(specInvocation, "completed"),
    });
  } else {
    appendTranscript(ctx, state, {
      role: "spec_agent",
      content: JSON.stringify({ phase: "asking", questions: result.questions }),
    });
    saveSpecState(ctx, state);
    log.append("SPEC_QUESTION", run.specId, {
      round,
      questions: result.questions,
      invocation_provenance: roleResultProvenance(specInvocation, "completed"),
    });
  }
}

export type PlanApprovalHandBack =
  | { resumed: true; runId: string; status: RunStatus }
  | {
      resumed: false;
      reason: "no_run_for_execution" | "gate_not_live" | "gate_resolution_failed" | "runtime_did_not_consume_approval";
      runId?: string;
      status?: RunStatus;
      message?: string;
    };

/**
 * Hand a recorded human plan approval back to the runtime (ADR-007 G1). Both
 * the CLI and the dashboard call this immediately after `recordPlanApproval`,
 * so the authoritative SCHEDULE_DECISION / EXECUTION_STARTED / ABORTED events
 * come from one path whichever surface recorded the decision.
 *
 * An execution with no RunRecord (fixture or legacy stepwise driving) has no
 * runtime gate to resolve; that is reported, never claimed as a resume.
 * Starting the worker process is the caller's concern, not an authority one.
 */
export async function resolvePlanApprovalForExecution(
  ctx: ProjectContext,
  executionId: string
): Promise<PlanApprovalHandBack> {
  const cached = listRuns(ctx).find((r) => r.executionId === executionId);
  if (!cached) return { resumed: false, reason: "no_run_for_execution" };
  const run = rebuildRunReadOnly(ctx, cached.id) ?? cached;
  const gate = planApprovalGateState(new AuditLog(ctx.auditLogPath), executionId);
  if (gate.kind === "missing" || gate.kind === "invalid") {
    return { resumed: false, reason: "gate_not_live", runId: run.id, status: run.status };
  }
  if (gate.kind === "rejected") {
    return { resumed: false, reason: "gate_not_live", runId: run.id, status: run.status };
  }
  try {
    await resolveGate(ctx, { gateId: PLAN_APPROVAL_GATE_ID, runId: run.id, decision: "proceed" });
  } catch (err) {
    return {
      resumed: false, reason: "gate_resolution_failed", runId: run.id,
      message: err instanceof Error ? err.message : String(err),
    };
  }
  const status = getRun(ctx, run.id)?.status;
  // The runtime re-read the record and did not consume it, e.g. it was written
  // to a directory this context does not resolve to. Say so.
  if (status === undefined || status === "waiting_for_approval") {
    return { resumed: false, reason: "runtime_did_not_consume_approval", runId: run.id, ...(status ? { status } : {}) };
  }
  return { resumed: true, runId: run.id, status };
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
    cancelRun: (runId: string, source: CancellationSource = "terminal", attribution?: AttributionV1) => cancelRun(ctx, runId, source, attribution),
    getRunState: (runId: string) => getRunState(ctx, runId),
    resolveGate: (resolution: GateResolution) => resolveGate(ctx, resolution, options),
  };
}
