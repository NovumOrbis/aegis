import { projectHumanEvidence } from "./human-governance.js";
import { governanceProjectBinding } from "./operator-principal.js";
import { governanceReviewTargets } from "./acceptance-record.js";
/**
 * ADR-007 G3 — read-only Dashboard governance projection.
 *
 * This module is the only place where the Dashboard decides which governance
 * controls may be presented.  The browser receives this projection and may
 * render it, but it must not reconstruct authority from `phase`, node counts,
 * or HTTP response status.
 */

import { AuditIntegrityError, newReadOnlyAuditLog, type AuditEvent } from "./audit-log.js";
import { analyzeCancellation } from "./cancellation.js";
import {
  checkPlanApprovalAdmission,
  derivePlanApprovalGatedTasks,
  readPlanApprovalRecord,
  type PlanApprovalBinding,
  type PlanApprovalRecord,
  type PlanApprovalStores,
} from "./plan-approval.js";
import { describeGatedTaskReason, type GatedTaskReason } from "./execution-gates.js";
import {
  isAttributionV1,
  safeAttributionProjection,
  unknownAttribution,
  type SafeAttributionProjection,
} from "./operator-attribution.js";
import { getRunState } from "./orchestration-runtime.js";
import { getGraph, listRuns, type RunRecord, type RunStatus } from "./run-store.js";
import { deriveExecutionLifecycle, type ExecutionLifecycle } from "./lifecycle-projection.js";
import {
  describeTargetDirectory,
  tryLoadProjectConfig,
  type ProjectContext,
  type TargetDirectoryStatus,
} from "./project-context.js";
import type { PlanGraph } from "./plan-graph.js";
import { isValidExecutionId } from "./execution-id.js";
import {
  ARTIFACT_SUBJECT_KIND,
  CHANGE_SET_GUIDANCE,
  HISTORICAL_SUBJECT_LIMITATION,
  historicalSubjectSummary,
  isRecord as isPlainRecord,
} from "./artifact-scope.js";
import { planArtifactEvidence, responseOnlyNodeIds, verificationSubjectMode } from "./artifact-subject.js";
import {
  deriveNodeVerification,
  type VerificationEvidence,
  type VerificationReasonCode,
  type VerificationState,
} from "./verification-state.js";
import {
  acceptanceStaleness,
  readAcceptanceRecords,
  summarizeAcceptance,
  type AcceptanceDeliverableStatus,
  type AcceptanceEvaluationResult,
  type AcceptanceSemanticProjection,
  type AcceptanceTargetSnapshot,
} from "./acceptance-record.js";

export type GovernanceState =
  | "draft"
  | "spec_refining"
  | "reserved"
  | "waiting_for_approval"
  | "running"
  | "cancelling"
  | "cancellation_unconfirmed"
  | "cancelled"
  | "completed"
  | "failed"
  | "audit_integrity_failed"
  | "unknown";

export interface GovernanceControl {
  visible: boolean;
  enabled: boolean;
  reason: string;
}

export interface GovernanceControls {
  approve: GovernanceControl;
  reject: GovernanceControl;
  cancel: GovernanceControl;
}

export interface GovernanceNode {
  id: string;
  name: string;
  description: string;
  type: string;
  risk: string;
  dependsOn: string[];
  estimatedTokens: number | null;
  /** Requirements / ceiling only. Never a grant or authority decision. */
  requiredCapabilities: string[];
  /**
   * PA-8: files a v3 implement node declares — shown before approval because
   * the node's independent review is bound to exactly these files' bytes as
   * captured at node completion (and is inside the approved plan hash).
   */
  declaredArtifacts: string[];
}

/** One declared file of a captured subject (digests only; never contents). */
export interface GovernanceSubjectFile {
  path: string;
  status: string;
  sha256: string | null;
  /** First 12 hex digits, for display. */
  shortSha256: string | null;
  bytes: number | null;
}

/** PA-8 per-node historical captured subject, as a projection of audit evidence. */
export interface GovernanceNodeSubject {
  nodeId: string;
  kind: typeof ARTIFACT_SUBJECT_KIND;
  declaredPaths: string[];
  captureStatus: "captured" | "failed" | "not_recorded";
  manifestSha256: string | null;
  files: GovernanceSubjectFile[];
  verificationState: VerificationState;
  reasonCode: VerificationReasonCode;
  /** "Reviewed N declared files captured at node completion." — only once a verdict was reached over the subject. */
  summary: string | null;
  limitation: string;
}

export interface GovernanceVerificationSubject {
  /**
   * `declared_artifacts_snapshot`: v3 plan with at least one implement node —
   * those nodes are reviewed over their declared, captured files (all other
   * nodes stay response-only; see `responseOnlyNodeIds`). `response_only`: a
   * v3 plan with no implement node, or a historical plan — the reviewer saw
   * only the worker's returned text. `unknown`: no plan evidence.
   */
  mode: typeof ARTIFACT_SUBJECT_KIND | "response_only" | "unknown";
  nodes: GovernanceNodeSubject[];
  /**
   * Plan nodes whose review is response-only (no declared-artifact subject):
   * every node of a response-only plan, and the non-implement nodes of a v3
   * plan. Lets surfaces avoid implying those nodes had files reviewed.
   */
  responseOnlyNodeIds: string[];
  /** Adjacent limitation that always accompanies artifact-bound verification. */
  limitation: string | null;
  /** How to inspect the complete change set (tracked, staged, untracked). */
  changeSetGuidance: string;
}

/** One structural gating reason plus its plain-language explanation (display only). */
export type GovernanceGatedTaskReason = GatedTaskReason & { explanation: string };

/**
 * PA-2: a task plan approval must explicitly confirm. Derived by the core
 * (`src/execution-gates.ts`) from the authoritative plan and decision — the
 * same derivation execution enforces. Presentation only; never authority.
 */
export interface GovernanceGatedTask {
  nodeId: string;
  name: string | null;
  reasons: GovernanceGatedTaskReason[];
}

/**
 * Whether the gated set above is authoritative:
 *   - `derived`: recomputed from the run's persisted plan and decision;
 *   - `not_applicable`: no run plan binding (e.g. before planning, or a legacy
 *     audit-only execution); approval there confirms no gated task;
 *   - `unavailable`: a run plan exists but its gated tasks could not be
 *     derived, so the core refuses Go until they can.
 */
export interface GovernanceGatedTaskSetStatus {
  status: "derived" | "not_applicable" | "unavailable";
  digest: string | null;
  code: string | null;
  reason: string | null;
}

export interface GovernancePlanContext {
  executionId: string;
  runId: string | null;
  project: string;
  planHash: string | null;
  decisionId: string | null;
  risk: string | null;
  nodeCount: number;
  /** Planner-format discriminator (3 = artifact-bound); null for historical plans. */
  planVersion: number | null;
  nodes: GovernanceNode[];
  requiredCapabilities: string[];
  requiredCapabilitiesLabel: "requirements_ceiling_not_authority_grant";
  gatedTasks: GovernanceGatedTask[];
  gatedTaskSet: GovernanceGatedTaskSetStatus;
}

export interface GovernanceApprovalAdmissibility {
  ok: boolean;
  code: string;
  reason: string;
  binding: PlanApprovalBinding | null;
}

export interface GovernanceApprovalRecord {
  decision: PlanApprovalRecord["decision"];
  source: string;
  decidedAt: string | null;
  planHash: string;
  decisionId: string;
  attribution: {
    requestedBy: SafeAttributionProjection;
    decidedBy: SafeAttributionProjection;
  };
  /** Gated task ids this decision explicitly confirmed (PA-2); empty when none. */
  confirmedGatedTaskIds: string[];
}

export interface GovernanceAcceptanceRecord {
  acceptanceId: string;
  evaluationKind: string;
  evaluationResult: Exclude<AcceptanceEvaluationResult, "mixed">;
  attribution: SafeAttributionProjection;
  feedback: string | null;
  targetExecution: string;
  targetSnapshot: AcceptanceTargetSnapshot;
  imported: boolean;
  untrusted: boolean;
}

export interface GovernanceAcceptanceProjection {
  /** `unreviewed` is the compatibility state for runs with no G5 records. */
  evaluationResult: "unreviewed" | AcceptanceEvaluationResult;
  semantic: AcceptanceSemanticProjection;
  records: GovernanceAcceptanceRecord[];
  conflicts: boolean;
  /** Explicitly null: G5 never selects a reviewer or result as the winner. */
  winner: null;
  /** True only when every projected record has a trusted local binding. */
  trusted: boolean;
  untrusted: boolean;
  /** G5 deliberately exposes no accepted-deliverable state. */
  deliverableStatus: AcceptanceDeliverableStatus;
  stale: boolean;
  staleWarning: string | null;
}

/**
 * PA-4 — which directory this run's workers edit, resolved on the server from
 * the run record and project configuration only (never from client input).
 * Display evidence; it grants and changes nothing.
 *
 *   - `run_binding`: the run's own `boundWorkspace`, written once when the run
 *     started. Authoritative for this run.
 *   - `project_config`: the run is not bound yet and has not finished; the
 *     project's configured directory is bound when the run next starts.
 *   - `unbound`: no directory applies (none configured, a finished run that
 *     was never bound, or no run record). Workers run in the current directory
 *     of the process that executes the run (`aegis run`, or the dashboard that
 *     started it); `path` is null because Aegis did not record one.
 *   - `unavailable`: the execution could not be projected.
 */
export interface GovernanceTargetDirectory {
  source: "run_binding" | "project_config" | "unbound" | "unavailable";
  path: string | null;
  status: TargetDirectoryStatus;
  /** Workers edit the directory directly; Aegis makes no copy or isolated workspace. */
  editsInPlace: true;
}

export interface GovernanceView {
  executionId: string;
  runId: string | null;
  project: string;
  targetDirectory: GovernanceTargetDirectory;
  state: GovernanceState;
  status: RunStatus | null;
  auditIntegrity: "verified" | "failed";
  auditIntegrityCode: "ok" | "audit_integrity_failed";
  approvalAdmissibility: GovernanceApprovalAdmissibility;
  approval: GovernanceApprovalRecord | null;
  /** Read-only G5 evidence; it does not affect `state`, `status`, or controls. */
  acceptance: GovernanceAcceptanceProjection;
  humanEvidence: ReturnType<typeof projectHumanEvidence>;
  reviewTargets: ReturnType<typeof governanceReviewTargets>;
  cancellation: {
    requested: boolean;
    outcome: "confirmed" | "unconfirmed" | null;
    cancelRequestId: string | null;
    attribution: SafeAttributionProjection | null;
  };
  plan: GovernancePlanContext;
  /** PA-8 verification subject truth (read-only; grants nothing). */
  verificationSubject: GovernanceVerificationSubject;
  /**
   * WP-3 (R1-07): display-only, event-derived lifecycle (lifecycle-projection.ts).
   * `state` keeps its control semantics — e.g. a rejected plan's ABORTED is
   * `state:"failed"` — while this says "rejected". Never consulted for controls.
   */
  lifecycle: ExecutionLifecycle;
  controls: GovernanceControls;
}

interface ProjectionInput {
  ctx: ProjectContext;
  executionId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const CLOSED_PLAN_EVENTS = new Set([
  "CANCELLATION_REQUESTED",
  "EXECUTION_STARTED",
  "EXECUTION_COMPLETED",
  "ABORTED",
  "NODE_STARTED",
  "NODE_COMPLETED",
  "NODE_FAILED",
  "NODE_BLOCKED",
  "NODE_TIMEOUT",
]);

function storesFor(ctx: ProjectContext): PlanApprovalStores {
  return {
    approvalsDir: ctx.approvalsDir,
    decisionsDir: ctx.decisionsDir,
    auditLogPath: ctx.auditLogPath,
    canonicalRoot: ctx.projectIdentity.canonicalRoot,
    projectContext: ctx,
  };
}

function latestEvent(events: readonly AuditEvent[], name: string): AuditEvent | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.event === name) return events[index];
  }
  return undefined;
}

function pendingPlanGate(events: readonly AuditEvent[]): AuditEvent | undefined {
  const gates = events.filter(event => event.event === "SCHEDULE_DECISION" && event["gate"] === "plan_approval");
  const latest = gates.at(-1);
  return latest?.["outcome"] === "pending" ? latest : undefined;
}

function gateClosed(events: readonly AuditEvent[]): boolean {
  return events.some(event => CLOSED_PLAN_EVENTS.has(event.event) || (
    event.event === "SCHEDULE_DECISION" &&
    event["gate"] === "plan_approval" &&
    (event["outcome"] === "approved" || event["outcome"] === "rejected")
  ));
}

function safeApprovalAttribution(value: unknown): GovernanceApprovalRecord["attribution"] | null {
  if (!isRecord(value)) return null;
  const requestedBy = value["requested_by"];
  const decidedBy = value["decided_by"];
  if (!isAttributionV1(requestedBy) || !isAttributionV1(decidedBy)) return null;
  return {
    requestedBy: safeAttributionProjection(requestedBy),
    decidedBy: safeAttributionProjection(decidedBy),
  };
}

function unknownApprovalAttribution(): GovernanceApprovalRecord["attribution"] {
  return {
    requestedBy: safeAttributionProjection(unknownAttribution()),
    decidedBy: safeAttributionProjection(unknownAttribution()),
  };
}

function unreviewedAcceptanceProjection(warning: string | null = null): GovernanceAcceptanceProjection {
  return {
    evaluationResult: "unreviewed",
    semantic: { status: "no_evaluation", conflict: false },
    records: [],
    conflicts: false,
    winner: null,
    trusted: false,
    untrusted: false,
    deliverableStatus: "unreviewed",
    stale: false,
    staleWarning: warning,
  };
}

function safeAcceptanceProjection(
  events: readonly AuditEvent[],
  executionId: string,
): GovernanceAcceptanceProjection {
  try {
    const records = readAcceptanceRecords(events, executionId);
    const summary = summarizeAcceptance(records);
    const staleness = acceptanceStaleness(records, events);
    return {
      evaluationResult: summary.evaluation_result,
      semantic: summary.semantic,
      records: records.map(record => ({
        acceptanceId: record.acceptance_id,
        evaluationKind: record.evaluation_kind,
        evaluationResult: record.evaluation_result,
        attribution: safeAttributionProjection(record.attribution),
        feedback: record.feedback ?? null,
        targetExecution: record.target_execution,
        targetSnapshot: record.target_snapshot,
        imported: record.import_provenance !== undefined,
        untrusted: record.import_provenance?.untrusted === true,
      })),
      conflicts: summary.conflicts,
      winner: null,
      trusted: summary.trusted,
      untrusted: summary.untrusted,
      deliverableStatus: summary.deliverable_status,
      stale: staleness.stale,
      staleWarning: staleness.warning,
    };
  } catch (error) {
    // The HMAC chain can be valid while a future/foreign acceptance schema is
    // not understood by this build. Do not infer a result from it.
    return unreviewedAcceptanceProjection(
      `Acceptance evidence was not understood and was not projected: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function safeApproval(
  record: PlanApprovalRecord | null,
  eventAttribution?: unknown,
): GovernanceApprovalRecord | null {
  if (record === null) return null;
  // Deliberately copy only display-safe fields. In particular, never expose
  // operator_fingerprint or any challenge/session material to the browser.
  // The verified audit event is authoritative for provenance. The approval
  // file is only a fallback when it contains valid additive attribution; a
  // modified or malformed file must never replace an event already protected
  // by the audit chain.
  const attribution =
    safeApprovalAttribution(eventAttribution) ??
    safeApprovalAttribution(record.attribution) ??
    unknownApprovalAttribution();
  return {
    decision: record.decision,
    source: record.source,
    decidedAt: record.decidedAt ?? null,
    planHash: record.planHash,
    decisionId: record.decisionId,
    attribution,
    confirmedGatedTaskIds: record.confirmedGatedTasks?.tasks.map(task => task.nodeId) ?? [],
  };
}

function gatedProjection(
  ctx: ProjectContext,
  executionId: string,
  binding: PlanApprovalBinding | null,
  graph: PlanGraph | null,
): { tasks: GovernanceGatedTask[]; status: GovernanceGatedTaskSetStatus } {
  if (binding === null) {
    return {
      tasks: [],
      status: { status: "not_applicable", digest: null, code: null, reason: "No plan approval binding exists yet." },
    };
  }
  try {
    const derived = derivePlanApprovalGatedTasks(storesFor(ctx), executionId, binding);
    if (!derived.ok) {
      return { tasks: [], status: { status: "unavailable", digest: null, code: derived.code, reason: derived.reason } };
    }
    if (derived.derivation.kind === "unavailable") {
      return {
        tasks: [],
        status: { status: "not_applicable", digest: null, code: null, reason: derived.derivation.reason },
      };
    }
    const names = new Map((graph?.nodes ?? []).map(node => [node.id, node.name] as const));
    return {
      tasks: derived.derivation.set.tasks.map(task => ({
        nodeId: task.nodeId,
        name: names.get(task.nodeId) ?? null,
        reasons: task.reasons.map(reason => ({ ...reason, explanation: describeGatedTaskReason(reason) })),
      })),
      status: { status: "derived", digest: derived.derivation.set.digest, code: null, reason: null },
    };
  } catch (error) {
    return {
      tasks: [],
      status: {
        status: "unavailable",
        digest: null,
        code: "gated_tasks_unverifiable",
        reason: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

function safeGraphContext(
  graph: PlanGraph | null,
  executionId: string,
  runId: string | null,
  project: string,
  binding: PlanApprovalBinding | null,
  gated: { tasks: GovernanceGatedTask[]; status: GovernanceGatedTaskSetStatus } = {
    tasks: [],
    status: { status: "not_applicable", digest: null, code: null, reason: "No plan approval binding exists yet." },
  },
): GovernancePlanContext {
  const nodes: GovernanceNode[] = [];
  const required = new Set<string>();
  const depends = new Map<string, string[]>();
  for (const edge of graph?.edges ?? []) {
    if (edge.kind !== "depends_on") continue;
    const current = depends.get(edge.to) ?? [];
    current.push(edge.from);
    depends.set(edge.to, current);
  }
  for (const node of graph?.nodes ?? []) {
    const caps = Array.isArray(node.config.requiredCapabilities)
      ? node.config.requiredCapabilities.filter((value): value is string => typeof value === "string")
      : [];
    for (const capability of caps) required.add(capability);
    nodes.push({
      id: node.id,
      name: node.name,
      description: node.description,
      type: node.type,
      risk: node.config.riskLevel,
      dependsOn: [...(depends.get(node.id) ?? [])],
      estimatedTokens: typeof node.config.estimatedTokens === "number" ? node.config.estimatedTokens : null,
      requiredCapabilities: caps,
      declaredArtifacts: Array.isArray(node.config.artifacts)
        ? node.config.artifacts.filter((value): value is string => typeof value === "string")
        : [],
    });
  }
  return {
    executionId,
    runId,
    project,
    planHash: binding?.planHash ?? null,
    decisionId: binding?.decisionId ?? null,
    risk: graph?.riskLevel ?? null,
    nodeCount: nodes.length,
    planVersion: typeof graph?.planVersion === "number" ? graph.planVersion : null,
    nodes,
    requiredCapabilities: [...required].sort(),
    requiredCapabilitiesLabel: "requirements_ceiling_not_authority_grant",
    gatedTasks: gated.tasks,
    gatedTaskSet: gated.status,
  };
}

function stateFromEvidence(
  events: readonly AuditEvent[],
  run: RunRecord | null,
  cancellation: ReturnType<typeof analyzeCancellation>,
): GovernanceState {
  if (cancellation.request !== undefined) {
    if (cancellation.latestSettlement?.["outcome"] === "confirmed") return "cancelled";
    if (cancellation.latestSettlement?.["outcome"] === "unconfirmed") return "cancellation_unconfirmed";
    return "cancelling";
  }
  const aborted = latestEvent(events, "ABORTED");
  if (aborted !== undefined) {
    const human = aborted["human_cancelled"] === true || aborted["cause"] === "human_cancellation";
    return human ? "cancelled" : "failed";
  }
  if (latestEvent(events, "EXECUTION_COMPLETED") !== undefined) return "completed";
  if (pendingPlanGate(events) !== undefined && !gateClosed(events)) return "waiting_for_approval";
  if (latestEvent(events, "EXECUTION_STARTED") !== undefined) return "running";
  if (run?.status === "spec_refining") return "spec_refining";
  if (run?.status === "draft" || run?.status === "spec_confirmed") return "reserved";
  if (run?.status !== undefined) return run.status as GovernanceState;
  if (latestEvent(events, "PLAN_CREATED") !== undefined) return "reserved";
  return "draft";
}

function disabled(reason: string, visible = true): GovernanceControl {
  return { visible, enabled: false, reason };
}

function controlsFor(
  state: GovernanceState,
  admission: GovernanceApprovalAdmissibility,
  cancellationRequested: boolean,
  auditIntegrity: GovernanceView["auditIntegrity"],
  gatedStatus?: GovernanceGatedTaskSetStatus,
): GovernanceControls {
  if (auditIntegrity === "failed") {
    const reason = "Governance controls are disabled because the audit chain could not be verified.";
    return { approve: disabled(reason), reject: disabled(reason), cancel: disabled(reason, false) };
  }
  const approvalVisible = state === "waiting_for_approval";
  const approvalReason = state !== "waiting_for_approval"
    ? "Approval is available only while the run is genuinely waiting for plan approval."
    : admission.ok
      ? ""
      : admission.reason;
  const approvalEnabled = approvalVisible && admission.ok && !cancellationRequested;
  const approvalControl = (action: string): GovernanceControl => ({
    visible: approvalVisible,
    enabled: approvalEnabled,
    reason: approvalEnabled ? `Dashboard ${action} is admissible.` : approvalReason,
  });
  // PA-2: Go must confirm the plan's gated tasks; when a run plan exists but
  // its gated tasks cannot be derived, the core refuses Go, so the control
  // says so. Reject needs no confirmation and stays available.
  const gatedBlocksApprove = approvalEnabled && gatedStatus?.status === "unavailable";
  const approveControl: GovernanceControl = gatedBlocksApprove
    ? {
        visible: approvalVisible,
        enabled: false,
        reason: `Approval is unavailable because this plan's gated tasks could not be derived: ${gatedStatus?.reason ?? "unknown reason"}`,
      }
    : approvalControl("approval");
  if (state === "running" && !cancellationRequested) {
    return {
      approve: disabled("Approval is closed because execution is running."),
      reject: disabled("Rejection is closed because execution is running."),
      cancel: { visible: true, enabled: true, reason: "Cancellation is admissible for this running execution." },
    };
  }
  const cancelReason = state === "cancelling"
    ? "Cancellation is already being processed."
    : state === "cancellation_unconfirmed"
      ? "Cancellation is not confirmed; no further mutation is available from the Dashboard."
      : state === "cancelled" || state === "completed" || state === "failed"
        ? "The execution is terminal."
        : "Dashboard cancellation is shown only for a genuinely running execution.";
  return {
    approve: approveControl,
    reject: approvalControl("rejection"),
    cancel: disabled(cancelReason, state === "running"),
  };
}

const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set(["completed", "failed", "cancelled"]);

/** Server-side target-directory projection; see `GovernanceTargetDirectory`. */
function projectTargetDirectory(ctx: ProjectContext, run: RunRecord | null): GovernanceTargetDirectory {
  if (run !== null && typeof run.boundWorkspace === "string") {
    return { source: "run_binding", ...describeTargetDirectory(run.boundWorkspace), editsInPlace: true };
  }
  if (run !== null && !TERMINAL_RUN_STATUSES.has(run.status)) {
    let configured: unknown;
    try {
      configured = tryLoadProjectConfig(ctx)?.workingDirectory;
    } catch {
      configured = undefined;
    }
    const described = describeTargetDirectory(configured);
    if (described.path !== null) return { source: "project_config", ...described, editsInPlace: true };
  }
  return { source: "unbound", path: null, status: "not_configured", editsInPlace: true };
}

function unknownView(ctx: ProjectContext, executionId: string, code: string, reason: string): GovernanceView {
  const plan = safeGraphContext(null, executionId, null, ctx.name, null);
  const admission: GovernanceApprovalAdmissibility = { ok: false, code, reason, binding: null };
  return {
    executionId,
    runId: null,
    project: ctx.name,
    targetDirectory: { source: "unavailable", path: null, status: "not_configured", editsInPlace: true },
    state: code === "audit_integrity_failed" ? "audit_integrity_failed" : "unknown",
    status: null,
    auditIntegrity: code === "audit_integrity_failed" ? "failed" : "verified",
    auditIntegrityCode: code === "audit_integrity_failed" ? "audit_integrity_failed" : "ok",
    approvalAdmissibility: admission,
    approval: null,
    acceptance: unreviewedAcceptanceProjection(),
    humanEvidence: { feedback: [], ownerAcknowledgements: [], integrity: "invalid", authorityEffect: "none" },
    reviewTargets: [],
    cancellation: { requested: false, outcome: null, cancelRequestId: null, attribution: null },
    plan,
    verificationSubject: projectVerificationSubject([]),
    lifecycle: "unknown",
    controls: controlsFor(code === "audit_integrity_failed" ? "audit_integrity_failed" : "unknown", admission, false, code === "audit_integrity_failed" ? "failed" : "verified"),
  };
}

/**
 * PA-8 — project each v3 implement node's historical captured subject from
 * the verified audit chain alone (PLAN_CREATED scope, NODE_COMPLETED capture,
 * and the shared verification-state authority). Display only.
 */
export function projectVerificationSubject(events: readonly AuditEvent[]): GovernanceVerificationSubject {
  const evidence = events as readonly VerificationEvidence[];
  const plan = planArtifactEvidence(evidence);
  const hasPlan = events.some(event => event.event === "PLAN_CREATED");
  // Never inferred from planVersion alone: a v3 plan with zero implement
  // nodes has no declared-artifact subject and is response-only.
  if (verificationSubjectMode(evidence) !== ARTIFACT_SUBJECT_KIND) {
    return {
      mode: hasPlan && plan.versionClass !== "unknown" ? "response_only" : "unknown",
      nodes: [],
      responseOnlyNodeIds: hasPlan ? responseOnlyNodeIds(evidence) : [],
      limitation: null,
      changeSetGuidance: CHANGE_SET_GUIDANCE,
    };
  }
  const nodes: GovernanceNodeSubject[] = [];
  for (const [nodeId, scope] of plan.scopes) {
    const completed = events.filter(event => event.event === "NODE_COMPLETED" && event["node_id"] === nodeId).at(-1);
    const capture = completed?.["artifact_capture"];
    const captureRecord = isPlainRecord(capture) ? capture : undefined;
    const rawFiles = Array.isArray(captureRecord?.["files"]) ? captureRecord["files"] as unknown[] : [];
    const files: GovernanceSubjectFile[] = rawFiles.filter(isPlainRecord).map(file => {
      const sha = typeof file["sha256"] === "string" ? file["sha256"] : null;
      return {
        path: typeof file["path"] === "string" ? file["path"] : "",
        status: typeof file["status"] === "string" ? file["status"] : "unknown",
        sha256: sha,
        shortSha256: sha !== null ? sha.slice(0, 12) : null,
        bytes: typeof file["bytes"] === "number" ? file["bytes"] : null,
      };
    });
    const verification = deriveNodeVerification({ nodeId, events: evidence });
    const verdictReached = verification.reasonCode === "verified_pass" || verification.reasonCode === "verified_fail";
    const declaredPaths = scope ?? [];
    nodes.push({
      nodeId,
      kind: ARTIFACT_SUBJECT_KIND,
      declaredPaths: [...declaredPaths],
      captureStatus: captureRecord?.["status"] === "captured"
        ? "captured"
        : captureRecord?.["status"] === "failed" ? "failed" : "not_recorded",
      manifestSha256: typeof captureRecord?.["manifest_sha256"] === "string" ? captureRecord["manifest_sha256"] : null,
      files,
      verificationState: verification.state,
      reasonCode: verification.reasonCode,
      summary: verdictReached ? historicalSubjectSummary(declaredPaths.length) : null,
      limitation: HISTORICAL_SUBJECT_LIMITATION,
    });
  }
  return {
    mode: ARTIFACT_SUBJECT_KIND,
    nodes,
    responseOnlyNodeIds: responseOnlyNodeIds(evidence),
    limitation: HISTORICAL_SUBJECT_LIMITATION,
    changeSetGuidance: CHANGE_SET_GUIDANCE,
  };
}

/**
 * Build the authoritative, read-only governance view for one execution.
 * Supports both `projectGovernanceView(ctx, executionId)` and the object form
 * used by callers that prefer named arguments.
 */
export function projectGovernanceView(ctx: ProjectContext, executionId: string): GovernanceView;
export function projectGovernanceView(input: ProjectionInput): GovernanceView;
export function projectGovernanceView(
  ctxOrInput: ProjectContext | ProjectionInput,
  executionIdArg?: string,
): GovernanceView {
  const ctx = "ctx" in ctxOrInput ? ctxOrInput.ctx : ctxOrInput;
  const executionId = "ctx" in ctxOrInput ? ctxOrInput.executionId : executionIdArg;
  if (!isValidExecutionId(executionId)) {
    return unknownView(ctx, String(executionId ?? ""), "invalid_execution_id", "The execution id is invalid.");
  }

  let events: AuditEvent[];
  try {
    events = newReadOnlyAuditLog(ctx.auditLogPath).read(executionId);
  } catch (error) {
    if (error instanceof AuditIntegrityError) {
      return unknownView(ctx, executionId, "audit_integrity_failed", "The audit chain could not be verified.");
    }
    return unknownView(ctx, executionId, "audit_integrity_failed", "The audit record could not be read.");
  }

  const run = listRuns(ctx).find(candidate => candidate.executionId === executionId) ?? null;
  let authoritativeRun: RunRecord | null = run;
  let status: RunStatus | null = run?.status ?? null;
  if (run !== null) {
    try {
      const runtime = getRunState(ctx, run.id);
      authoritativeRun = runtime.run;
      status = runtime.run.status;
    } catch (error) {
      if (error instanceof AuditIntegrityError) {
        return unknownView(ctx, executionId, "audit_integrity_failed", "The audit chain could not be verified.");
      }
    }
  }

  const cancellation = analyzeCancellation(events, executionId);
  const existingRead = readPlanApprovalRecord(ctx.approvalsDir, executionId);
  const existing = existingRead.kind === "valid" ? existingRead.record : null;
  const pending = pendingPlanGate(events);
  const resolvedApprovalEvent = [...events].reverse().find(event =>
    event.event === "SCHEDULE_DECISION" &&
    event["gate"] === "plan_approval" &&
    (event["outcome"] === "approved" || event["outcome"] === "rejected")
  );
  const eventAttribution = resolvedApprovalEvent?.["attribution"];
  const gateBinding = pending && typeof pending["plan_hash"] === "string" && typeof pending["decision_id"] === "string"
    ? { planHash: pending["plan_hash"], decisionId: pending["decision_id"] }
    : null;
  const recordBinding = existing ? { planHash: existing.planHash, decisionId: existing.decisionId } : null;
  const fallbackBinding = gateBinding ?? recordBinding;
  let admission: GovernanceApprovalAdmissibility = {
    ok: false,
    code: "not_waiting_for_approval",
    reason: "The execution is not waiting for plan approval.",
    binding: fallbackBinding,
  };
  try {
    const checked = checkPlanApprovalAdmission(storesFor(ctx), executionId);
    admission = checked.ok
      ? { ok: true, code: "ok", reason: "The shared approval core admits a Dashboard decision.", binding: checked.binding }
      : { ok: false, code: checked.code, reason: checked.reason, binding: fallbackBinding };
  } catch {
    admission = {
      ok: false,
      code: "audit_integrity_failed",
      reason: "The shared approval core could not verify the audit record.",
      binding: fallbackBinding,
    };
  }

  const state = stateFromEvidence(events, authoritativeRun, cancellation);
  const acceptance = safeAcceptanceProjection(events, executionId);
  const graph = authoritativeRun?.graphId ? getGraph(ctx, authoritativeRun.graphId) : null;
  const binding = existing ? recordBinding : admission.binding;
  const gated = gatedProjection(ctx, executionId, binding, graph);
  const plan = safeGraphContext(graph, executionId, authoritativeRun?.id ?? null, ctx.name, binding, gated);
  const controls = controlsFor(
    state,
    admission,
    cancellation.request !== undefined,
    "verified",
    gated.status,
  );
  return {
    executionId,
    runId: authoritativeRun?.id ?? null,
    project: ctx.name,
    targetDirectory: projectTargetDirectory(ctx, authoritativeRun),
    state,
    status,
    auditIntegrity: "verified",
    auditIntegrityCode: "ok",
    approvalAdmissibility: admission,
    approval: safeApproval(existing, eventAttribution),
    acceptance,
    humanEvidence: projectHumanEvidence(events, executionId, governanceProjectBinding(ctx)),
    reviewTargets: safeReviewTargets(events, executionId),
    cancellation: {
      requested: cancellation.request !== undefined,
      outcome: cancellation.latestSettlement?.["outcome"] === "confirmed"
        ? "confirmed"
        : cancellation.latestSettlement?.["outcome"] === "unconfirmed"
          ? "unconfirmed"
          : null,
      cancelRequestId: typeof cancellation.request?.["cancel_request_id"] === "string"
        ? cancellation.request["cancel_request_id"] as string
        : null,
      attribution: cancellation.request === undefined
        ? null
        : safeAttributionProjection(cancellation.request["attribution"] ?? unknownAttribution()),
    },
    plan,
    verificationSubject: projectVerificationSubject(events),
    lifecycle: deriveExecutionLifecycle(events, executionId),
    controls,
  };
}

function safeReviewTargets(events: readonly AuditEvent[], executionId: string) {
  try { return governanceReviewTargets(events, executionId); } catch { return []; }
}
