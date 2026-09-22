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
  readPlanApprovalRecord,
  type PlanApprovalBinding,
  type PlanApprovalRecord,
  type PlanApprovalStores,
} from "./plan-approval.js";
import {
  isAttributionV1,
  safeAttributionProjection,
  unknownAttribution,
  type SafeAttributionProjection,
} from "./operator-attribution.js";
import { getRunState } from "./orchestration-runtime.js";
import { getGraph, listRuns, type RunRecord, type RunStatus } from "./run-store.js";
import type { ProjectContext } from "./project-context.js";
import type { PlanGraph } from "./plan-graph.js";
import { isValidExecutionId } from "./execution-id.js";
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
}

export interface GovernancePlanContext {
  executionId: string;
  runId: string | null;
  project: string;
  planHash: string | null;
  decisionId: string | null;
  risk: string | null;
  nodeCount: number;
  nodes: GovernanceNode[];
  requiredCapabilities: string[];
  requiredCapabilitiesLabel: "requirements_ceiling_not_authority_grant";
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

export interface GovernanceView {
  executionId: string;
  runId: string | null;
  project: string;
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
  };
}

function safeGraphContext(
  graph: PlanGraph | null,
  executionId: string,
  runId: string | null,
  project: string,
  binding: PlanApprovalBinding | null,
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
    nodes,
    requiredCapabilities: [...required].sort(),
    requiredCapabilitiesLabel: "requirements_ceiling_not_authority_grant",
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
    approve: approvalControl("approval"),
    reject: approvalControl("rejection"),
    cancel: disabled(cancelReason, state === "running"),
  };
}

function unknownView(ctx: ProjectContext, executionId: string, code: string, reason: string): GovernanceView {
  const plan = safeGraphContext(null, executionId, null, ctx.name, null);
  const admission: GovernanceApprovalAdmissibility = { ok: false, code, reason, binding: null };
  return {
    executionId,
    runId: null,
    project: ctx.name,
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
    controls: controlsFor(code === "audit_integrity_failed" ? "audit_integrity_failed" : "unknown", admission, false, code === "audit_integrity_failed" ? "failed" : "verified"),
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
  const plan = safeGraphContext(graph, executionId, authoritativeRun?.id ?? null, ctx.name, binding);
  const controls = controlsFor(
    state,
    admission,
    cancellation.request !== undefined,
    "verified",
  );
  return {
    executionId,
    runId: authoritativeRun?.id ?? null,
    project: ctx.name,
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
    controls,
  };
}

function safeReviewTargets(events: readonly AuditEvent[], executionId: string) {
  try { return governanceReviewTargets(events, executionId); } catch { return []; }
}
