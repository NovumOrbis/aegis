/**
 * ADR-007 G2 cooperative cancellation evidence.
 *
 * This module deliberately contains the evidence reducer and append guards,
 * not process-control code.  A cancellation is authoritative only when the
 * verified audit chain contains a request, a computable invocation coverage
 * set, and a truthful settlement for every admitted invocation.
 */

import { sha256Json } from "./agent-invocation.js";
import type { AuditEvent, AuditLog, EventType } from "./audit-log.js";

export const CANCELLATION_CONTRACT = "aegis.cancellation.v1" as const;
export const INVOCATION_COVERAGE_CONTRACT = "aegis.invocation-coverage.v1" as const;
export const TERMINATION_SCOPE = "direct_owned_children" as const;

export type CancellationSource = "terminal" | "dashboard";
export type CancellationOutcome = "confirmed" | "unconfirmed";
export type BusinessOutcome = "completed" | "failed" | "timed_out" | "skipped" | "not_started";
export type ResourceOutcome =
  | "no_process_spawned"
  | "spawn_failed"
  | "exited_and_closed"
  | "exited_pipes_open"
  | "orphaned"
  | "unknown";

export const CONFIRMABLE_RESOURCE_OUTCOMES: readonly ResourceOutcome[] = [
  "no_process_spawned",
  "spawn_failed",
  "exited_and_closed",
];

const BUSINESS_OUTCOMES = new Set<BusinessOutcome>([
  "completed",
  "failed",
  "timed_out",
  "skipped",
  "not_started",
]);
const RESOURCE_OUTCOMES = new Set<ResourceOutcome>([
  "no_process_spawned",
  "spawn_failed",
  "exited_and_closed",
  "exited_pipes_open",
  "orphaned",
  "unknown",
]);

export interface InvocationAdmission {
  invocation_call_id: string;
  role: string;
  run_id: string;
  execution_id: string;
  node_id?: string;
}

export interface InvocationSettlement {
  invocation_call_id: string;
  business_outcome: BusinessOutcome;
  resource_outcome: ResourceOutcome;
  observed_by: string;
  process_result: unknown;
  execution_id: string;
}

export interface InvocationCoverageAnalysis {
  computable: boolean;
  reason:
    | "ok"
    | "admission_set_incomputable"
    | "coverage_inconsistent"
    | "coverage_anchor_invalid"
    | "coverage_anchor_not_first"
    | "legacy_unscoped_invocation";
  anchorCount: number;
  anchorSeq?: number;
  admissions: InvocationAdmission[];
  settlements: InvocationSettlement[];
  domainOutcomes: ReadonlyMap<string, BusinessOutcome>;
  inconsistentCallIds: readonly string[];
  evidenceDigest: string;
}

export interface CancellationAnalysis extends InvocationCoverageAnalysis {
  request: AuditEvent | undefined;
  latestSettlement: AuditEvent | undefined;
  confirmable: boolean;
  openAdmissionIds: readonly string[];
}

export class CancellationAdmissionBlockedError extends Error {
  readonly code = "CANCELLATION_ADMISSION_BLOCKED" as const;

  constructor(readonly executionId: string, readonly invocationCallId?: string) {
    super(`invocation admission blocked by cancellation for ${executionId}`);
    this.name = "CancellationAdmissionBlockedError";
  }
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function executionEvents(events: readonly AuditEvent[], executionId?: string): AuditEvent[] {
  return events.filter(event => executionId === undefined || event.execution_id === executionId);
}

function nestedInvocationCallId(event: AuditEvent): string | undefined {
  const provenance = objectValue(event["invocation_provenance"]);
  return nonEmptyString(provenance?.["invocation_call_id"])
    ? provenance["invocation_call_id"]
    : undefined;
}

function eventCallId(event: AuditEvent): string | undefined {
  if (nonEmptyString(event["invocation_call_id"])) return event["invocation_call_id"];
  return nestedInvocationCallId(event);
}

function hasReviewerInvocationEvidence(event: AuditEvent): boolean {
  if (nestedInvocationCallId(event) !== undefined) return true;
  if (event["invoked"] === true) return true;
  const reviewer = objectValue(event["reviewer_provenance"]);
  return nonEmptyString(reviewer?.["reviewer_call_id"]);
}

function isValidAnchor(event: AuditEvent): boolean {
  return event.event === "INVOCATION_COVERAGE_ESTABLISHED" &&
    event["coverage_contract"] === INVOCATION_COVERAGE_CONTRACT;
}

/** Events that prove an invocation-capable action happened in the execution. */
function isInvocationCapableEvidence(event: AuditEvent): boolean {
  if (event.event === "INVOCATION_ADMITTED" || event.event === "INVOCATION_SETTLED") return true;
  if (event.event === "NODE_STARTED" || event.event === "NODE_COMPLETED" ||
      event.event === "NODE_FAILED" || event.event === "NODE_TIMEOUT" ||
      event.event === "NODE_ROUND_STARTED" || event.event === "NODE_ROUND_COMPLETED") return true;
  if (event.event === "PLAN_CREATED" || event.event === "SPEC_REFINED" ||
      event.event === "SPEC_QUESTION") return true;
  if (event.event === "AUDIT_PASS" || event.event === "AUDIT_FAIL" ||
      event.event === "AUDIT_UNVERIFIED") {
    if (event["audit_layer"] !== "llm_judge") return false;
    if (event.event === "AUDIT_UNVERIFIED") return hasReviewerInvocationEvidence(event);
    return true;
  }
  // ROLE_INVOCATION_DECISION records authorization and binding, not a call
  // crossing the invocation boundary.  It must not make a pre-call
  // cancellation unconfirmable by itself.
  return false;
}

function domainOutcome(event: AuditEvent): BusinessOutcome | undefined {
  switch (event.event) {
    case "NODE_COMPLETED": return "completed";
    case "NODE_FAILED": return "failed";
    case "NODE_TIMEOUT": return "timed_out";
    default: break;
  }
  const provenance = objectValue(event["invocation_provenance"]);
  const outcome = provenance?.["outcome"] ?? event["business_outcome"];
  return typeof outcome === "string" && BUSINESS_OUTCOMES.has(outcome as BusinessOutcome)
    ? outcome as BusinessOutcome
    : undefined;
}

function validProcessResult(value: unknown): boolean {
  if (nonEmptyString(value)) return true;
  const record = objectValue(value);
  return record !== undefined && Object.keys(record).length > 0;
}

function readAdmission(event: AuditEvent): InvocationAdmission | undefined {
  const callId = event.event === "INVOCATION_ADMITTED" ? event["invocation_call_id"] : undefined;
  const role = event.event === "INVOCATION_ADMITTED" ? event["role"] : undefined;
  const runId = event.event === "INVOCATION_ADMITTED" ? event["run_id"] : undefined;
  if (!nonEmptyString(callId) || !nonEmptyString(role) || !nonEmptyString(runId)) return undefined;
  return {
    invocation_call_id: callId,
    role,
    run_id: runId,
    execution_id: event.execution_id,
    ...(nonEmptyString(event["node_id"]) ? { node_id: event["node_id"] } : {}),
  };
}

function readSettlement(event: AuditEvent): InvocationSettlement | undefined {
  if (event.event !== "INVOCATION_SETTLED") return undefined;
  const callId = event["invocation_call_id"];
  const business = event["business_outcome"];
  const resource = event["resource_outcome"];
  const observedBy = event["observed_by"];
  if (!nonEmptyString(callId) || !nonEmptyString(observedBy) ||
      typeof business !== "string" || !BUSINESS_OUTCOMES.has(business as BusinessOutcome) ||
      typeof resource !== "string" || !RESOURCE_OUTCOMES.has(resource as ResourceOutcome) ||
      !validProcessResult(event["process_result"])) return undefined;
  return {
    invocation_call_id: callId,
    business_outcome: business as BusinessOutcome,
    resource_outcome: resource as ResourceOutcome,
    observed_by: observedBy,
    process_result: event["process_result"],
    execution_id: event.execution_id,
  };
}

function emptyCoverage(reason: InvocationCoverageAnalysis["reason"], events: readonly AuditEvent[]): InvocationCoverageAnalysis {
  return {
    computable: false,
    reason,
    anchorCount: 0,
    admissions: [],
    settlements: [],
    domainOutcomes: new Map(),
    inconsistentCallIds: [],
    evidenceDigest: sha256Json(events.map(event => ({ seq: event.seq, event: event.event }))),
  };
}

function coverageDigestEvents(events: readonly AuditEvent[]): AuditEvent[] {
  return events.filter(event =>
    event.event === "INVOCATION_COVERAGE_ESTABLISHED" ||
    event.event === "INVOCATION_ADMITTED" ||
    event.event === "INVOCATION_SETTLED" ||
    isInvocationCapableEvidence(event));
}

/**
 * Replays the coverage contract. This reducer is pure and intentionally does
 * not infer termination from status, absence, a dispatch lock, or a process
 * table. It only accepts explicit, per-call audit evidence.
 */
export function analyzeInvocationCoverage(
  inputEvents: readonly AuditEvent[],
  executionId?: string,
): InvocationCoverageAnalysis {
  const events = executionEvents(inputEvents, executionId);
  const anchors = events.filter(event => event.event === "INVOCATION_COVERAGE_ESTABLISHED");
  const evidenceDigest = sha256Json(coverageDigestEvents(events).map(event => ({
    seq: event.seq,
    event: event.event,
    invocation_call_id: eventCallId(event),
    business_outcome: event["business_outcome"],
    resource_outcome: event["resource_outcome"],
  })));
  if (anchors.length === 0) {
    return {
      ...emptyCoverage("admission_set_incomputable", events),
      anchorCount: anchors.length,
      evidenceDigest,
    };
  }
  if (anchors.length !== 1 || !isValidAnchor(anchors[0]!)) {
    return {
      ...emptyCoverage("coverage_anchor_invalid", events),
      anchorCount: anchors.length,
      evidenceDigest,
    };
  }
  const anchor = anchors[0]!;
  const admissions: InvocationAdmission[] = [];
  const settlements: InvocationSettlement[] = [];
  const domainOutcomes = new Map<string, BusinessOutcome>();
  const inconsistent = new Set<string>();
  let legacyUnscoped = false;

  for (const event of events) {
    if (isInvocationCapableEvidence(event) && event.seq < anchor.seq) {
      return {
        ...emptyCoverage("coverage_anchor_not_first", events),
        anchorCount: anchors.length,
        anchorSeq: anchor.seq,
        evidenceDigest,
      };
    }
    if (event.event === "NODE_STARTED" && !nonEmptyString(event["invocation_call_id"])) {
      legacyUnscoped = true;
    }
    if (isInvocationCapableEvidence(event) && event.event !== "INVOCATION_ADMITTED" &&
        event.event !== "INVOCATION_SETTLED" && eventCallId(event) === undefined) {
      legacyUnscoped = true;
    }
    const admission = readAdmission(event);
    if (event.event === "INVOCATION_ADMITTED" && admission === undefined) legacyUnscoped = true;
    if (admission !== undefined) admissions.push(admission);
    const settlement = readSettlement(event);
    if (event.event === "INVOCATION_SETTLED" && settlement === undefined) legacyUnscoped = true;
    if (settlement !== undefined) settlements.push(settlement);
    const callId = eventCallId(event);
    const outcome = domainOutcome(event);
    if (callId !== undefined && outcome !== undefined) {
      const previous = domainOutcomes.get(callId);
      if (previous !== undefined && previous !== outcome) inconsistent.add(callId);
      domainOutcomes.set(callId, outcome);
    }
  }
  const admittedIds = new Set<string>();
  for (const admission of admissions) {
    if (admittedIds.has(admission.invocation_call_id)) inconsistent.add(admission.invocation_call_id);
    admittedIds.add(admission.invocation_call_id);
  }
  // A call id on a domain invocation record is not a substitute for the
  // admission record. If the invocation crossed the domain boundary without
  // a matching admission, coverage must fail closed rather than treating the
  // execution as a zero-admission cancellation.
  for (const event of events) {
    if (!isInvocationCapableEvidence(event) ||
        event.event === "INVOCATION_ADMITTED" || event.event === "INVOCATION_SETTLED") continue;
    const callId = eventCallId(event);
    if (callId !== undefined && !admittedIds.has(callId)) inconsistent.add(callId);
  }
  const settledIds = new Set<string>();
  for (const settlement of settlements) {
    if (settledIds.has(settlement.invocation_call_id)) inconsistent.add(settlement.invocation_call_id);
    settledIds.add(settlement.invocation_call_id);
    if (!admittedIds.has(settlement.invocation_call_id)) inconsistent.add(settlement.invocation_call_id);
    const domain = domainOutcomes.get(settlement.invocation_call_id);
    if (domain !== undefined && domain !== settlement.business_outcome) inconsistent.add(settlement.invocation_call_id);
  }
  for (const callId of admittedIds) {
    const admission = admissions.find(item => item.invocation_call_id === callId)!;
    const matchingSettlements = settlements.filter(item => item.invocation_call_id === callId);
    for (const settlement of matchingSettlements) {
      if (settlement.execution_id !== admission.execution_id) inconsistent.add(callId);
      const event = events.find(candidate =>
        candidate.event === "INVOCATION_SETTLED" &&
        candidate["invocation_call_id"] === callId &&
        candidate.execution_id === settlement.execution_id);
      if (event !== undefined) {
        if (nonEmptyString(event["role"]) && event["role"] !== admission.role) inconsistent.add(callId);
        if (nonEmptyString(event["run_id"]) && event["run_id"] !== admission.run_id) inconsistent.add(callId);
        if (nonEmptyString(event["node_id"]) && admission.node_id !== undefined &&
            event["node_id"] !== admission.node_id) inconsistent.add(callId);
      }
    }
  }
  const reason: InvocationCoverageAnalysis["reason"] = legacyUnscoped
    ? "legacy_unscoped_invocation"
    : inconsistent.size > 0
      ? "coverage_inconsistent"
      : "ok";
  return {
    computable: reason === "ok",
    reason,
    anchorCount: anchors.length,
    anchorSeq: anchor.seq,
    admissions,
    settlements,
    domainOutcomes,
    inconsistentCallIds: [...inconsistent],
    evidenceDigest,
  };
}

export const coverageComputable = analyzeInvocationCoverage;

export function latestCancellationRequest(
  events: readonly AuditEvent[],
  executionId?: string,
): AuditEvent | undefined {
  const scoped = executionEvents(events, executionId);
  for (let i = scoped.length - 1; i >= 0; i--) {
    const event = scoped[i]!;
    if (event.event === "CANCELLATION_REQUESTED" &&
        event["cancellation_contract"] === CANCELLATION_CONTRACT &&
        (event["source"] === "terminal" || event["source"] === "dashboard") &&
        nonEmptyString(event["cancel_request_id"]) &&
        typeof event["settle_deadline_ms"] === "number" &&
        Number.isFinite(event["settle_deadline_ms"])) return event;
  }
  return undefined;
}

export function latestCancellationSettlement(
  events: readonly AuditEvent[],
  executionId?: string,
): AuditEvent | undefined {
  const scoped = executionEvents(events, executionId);
  for (let i = scoped.length - 1; i >= 0; i--) {
    const event = scoped[i]!;
    if (event.event === "CANCELLATION_SETTLED" &&
        event["cancellation_contract"] === CANCELLATION_CONTRACT &&
        event["termination_scope"] === TERMINATION_SCOPE &&
        nonEmptyString(event["cancel_request_id"]) &&
        (nonEmptyString(event["evidence_digest"]) || objectValue(event["evidence"]) !== undefined) &&
        (event["outcome"] === "confirmed" || event["outcome"] === "unconfirmed")) return event;
  }
  return undefined;
}

export function analyzeCancellation(
  inputEvents: readonly AuditEvent[],
  executionId?: string,
): CancellationAnalysis {
  const events = executionEvents(inputEvents, executionId);
  const coverage = analyzeInvocationCoverage(inputEvents, executionId);
  const request = latestCancellationRequest(inputEvents, executionId);
  const allSettlements = events.filter(event =>
    event.event === "CANCELLATION_SETTLED" &&
    event["cancellation_contract"] === CANCELLATION_CONTRACT &&
    event["termination_scope"] === TERMINATION_SCOPE &&
    nonEmptyString(event["cancel_request_id"]) &&
    (nonEmptyString(event["evidence_digest"]) || objectValue(event["evidence"]) !== undefined) &&
    (event["outcome"] === "confirmed" || event["outcome"] === "unconfirmed"),
  );
  const requestedId = request?.["cancel_request_id"];
  const requestSettlements = request === undefined
    ? allSettlements
    : allSettlements.filter(event => event["cancel_request_id"] === requestedId);
  // A confirmed settlement is final.  Keep it as the effective settlement even
  // if an append-only observer later records a stale/unconfirmed observation;
  // such an observation may add evidence detail but must not downgrade the
  // lifecycle projection.
  const latestSettlement = [...requestSettlements].reverse().find(event => event["outcome"] === "confirmed")
    ?? requestSettlements.at(-1);
  const settledById = new Map(coverage.settlements.map(item => [item.invocation_call_id, item]));
  const openAdmissionIds = coverage.admissions
    .filter(item => !settledById.has(item.invocation_call_id))
    .map(item => item.invocation_call_id);
  const confirmable = request !== undefined && coverage.computable &&
    coverage.inconsistentCallIds.length === 0 &&
    coverage.admissions.every(admission => {
      const settlement = settledById.get(admission.invocation_call_id);
      return settlement !== undefined && settlement.business_outcome !== "not_started" &&
        CONFIRMABLE_RESOURCE_OUTCOMES.includes(settlement.resource_outcome);
    });
  return { ...coverage, request, latestSettlement, confirmable, openAdmissionIds };
}

export function cancellationEvidenceDigest(analysis: CancellationAnalysis): string {
  return sha256Json({
    request: analysis.request === undefined ? undefined : {
      seq: analysis.request.seq,
      cancel_request_id: analysis.request["cancel_request_id"],
    },
    coverage: analysis.evidenceDigest,
    open: analysis.openAdmissionIds,
    reason: analysis.reason,
    confirmable: analysis.confirmable,
  });
}

export function isCancellationTerminal(event: AuditEvent): boolean {
  return event.event === "CANCELLATION_SETTLED" &&
    event["cancellation_contract"] === CANCELLATION_CONTRACT &&
    event["termination_scope"] === TERMINATION_SCOPE &&
    (nonEmptyString(event["evidence_digest"]) || objectValue(event["evidence"]) !== undefined) &&
    event["outcome"] === "confirmed";
}

export function hasCancellationRequest(events: readonly AuditEvent[], executionId: string): boolean {
  return latestCancellationRequest(events, executionId) !== undefined;
}

export function terminalPublicationAllowed(
  events: readonly AuditEvent[],
  executionId: string,
  event: EventType,
  fields: Record<string, unknown>,
): boolean {
  if (event !== "ABORTED" && event !== "EXECUTION_COMPLETED") return true;
  const request = latestCancellationRequest(events, executionId);
  if (request === undefined) return true;
  const requestId = request["cancel_request_id"];
  return event === "ABORTED" && fields["cause"] === "human_cancellation" &&
    fields["cancel_request_id"] === requestId &&
    !events.some(candidate => candidate.execution_id === executionId && candidate.event === "ABORTED") &&
    events.some(candidate => candidate.execution_id === executionId &&
      isCancellationTerminal(candidate) && candidate["cancel_request_id"] === requestId);
}

/** Shared guarded publisher for every run-level terminal producer. */
export function appendRunTerminal(
  log: AuditLog,
  event: "ABORTED" | "EXECUTION_COMPLETED",
  executionId: string,
  fields: Record<string, unknown>,
): AuditEvent | null {
  const candidate = log as unknown as { appendGuarded?: unknown; read?: unknown };
  // Keep append-only test/library spies compatible; real AuditLog instances
  // always take the verified, locked guarded path.
  if (typeof candidate.appendGuarded !== "function" || typeof candidate.read !== "function") {
    return log.append(event, executionId, fields);
  }
  return log.appendGuarded(event, executionId, fields, events =>
    terminalPublicationAllowed(events, executionId, event, fields));
}

export function admissionPublicationAllowed(
  events: readonly AuditEvent[],
  executionId: string,
  invocationCallId: string,
): boolean {
  if (!nonEmptyString(invocationCallId) || hasCancellationRequest(events, executionId)) return false;
  const scoped = events.filter(event => event.execution_id === executionId);
  const anchors = scoped.filter(event => event.event === "INVOCATION_COVERAGE_ESTABLISHED");
  if (anchors.length !== 1 || !isValidAnchor(anchors[0]!)) return false;
  return !scoped.some(event =>
    event.event === "INVOCATION_ADMITTED" && event["invocation_call_id"] === invocationCallId);
}

export function lifecyclePublicationAllowed(events: readonly AuditEvent[], executionId: string): boolean {
  return latestCancellationRequest(events, executionId) === undefined &&
    !events.some(event => event.execution_id === executionId &&
      (event.event === "EXECUTION_COMPLETED" || event.event === "ABORTED"));
}

export function settlementPublicationAllowed(
  events: readonly AuditEvent[],
  executionId: string,
  invocationCallId: string,
): boolean {
  if (!nonEmptyString(invocationCallId)) return false;
  const scoped = events.filter(event => event.execution_id === executionId);
  const anchors = scoped.filter(event => event.event === "INVOCATION_COVERAGE_ESTABLISHED");
  if (anchors.length !== 1 || !isValidAnchor(anchors[0]!)) return false;
  return scoped.some(event =>
    event.event === "INVOCATION_ADMITTED" && event["invocation_call_id"] === invocationCallId) &&
    !scoped.some(event =>
      event.event === "INVOCATION_SETTLED" && event["invocation_call_id"] === invocationCallId);
}

export function anchorPublicationAllowed(events: readonly AuditEvent[], executionId: string): boolean {
  const scoped = events.filter(event => event.execution_id === executionId);
  return !scoped.some(event => event.event === "INVOCATION_COVERAGE_ESTABLISHED") &&
    // An anchor is an execution-start fact, not a repair marker. Any prior
    // execution activity means the instrumentation boundary was already
    // crossed and legacy evidence must remain admission-incomputable.
    scoped.length === 0;
}

export function ensureCoverageAnchor(
  log: AuditLog,
  executionId: string,
  fields: Record<string, unknown> = {},
): AuditEvent | null {
  const existing = analyzeInvocationCoverage(log.read(), executionId);
  if (existing.anchorCount === 1 && existing.anchorSeq !== undefined) {
    return log.read(executionId).find(event => event.event === "INVOCATION_COVERAGE_ESTABLISHED") ?? null;
  }
  const appended = log.appendGuarded(
    "INVOCATION_COVERAGE_ESTABLISHED",
    executionId,
    {
      coverage_contract: INVOCATION_COVERAGE_CONTRACT,
      coverage_anchor: "execution_start",
      ...fields,
    },
    events => anchorPublicationAllowed(events, executionId),
  );
  if (appended !== null) return appended;
  return log.read(executionId).find(event => event.event === "INVOCATION_COVERAGE_ESTABLISHED") ?? null;
}

export function appendInvocationAdmission(
  log: AuditLog,
  identity: Pick<InvocationAdmission, "invocation_call_id" | "role" | "run_id"> & {
    execution_id?: string;
    node_id?: string;
  },
): AuditEvent | null {
  if (!nonEmptyString(identity.invocation_call_id) ||
      !nonEmptyString(identity.role) || !nonEmptyString(identity.run_id)) return null;
  const executionId = identity.execution_id ?? identity.run_id;
  const appended = log.appendGuarded(
    "INVOCATION_ADMITTED",
    executionId,
    {
      invocation_call_id: identity.invocation_call_id,
      role: identity.role,
      run_id: identity.run_id,
      ...(identity.node_id !== undefined ? { node_id: identity.node_id } : {}),
      admission_contract: INVOCATION_COVERAGE_CONTRACT,
    },
    events => admissionPublicationAllowed(events, executionId, identity.invocation_call_id),
  );
  return appended;
}

export function appendInvocationSettlement(
  log: AuditLog,
  identity: {
    execution_id: string;
    invocation_call_id: string;
    business_outcome: BusinessOutcome;
    resource_outcome: ResourceOutcome;
    observed_by: string;
    process_result: unknown;
    role?: string;
    run_id?: string;
    node_id?: string;
  },
): AuditEvent | null {
  if (!nonEmptyString(identity.invocation_call_id) ||
      !nonEmptyString(identity.observed_by) ||
      !BUSINESS_OUTCOMES.has(identity.business_outcome) ||
      !RESOURCE_OUTCOMES.has(identity.resource_outcome) ||
      !validProcessResult(identity.process_result)) return null;
  return log.appendGuarded(
    "INVOCATION_SETTLED",
    identity.execution_id,
    {
      invocation_call_id: identity.invocation_call_id,
      business_outcome: identity.business_outcome,
      resource_outcome: identity.resource_outcome,
      observed_by: identity.observed_by,
      process_result: identity.process_result,
      ...(identity.role !== undefined ? { role: identity.role } : {}),
      ...(identity.run_id !== undefined ? { run_id: identity.run_id } : {}),
      ...(identity.node_id !== undefined ? { node_id: identity.node_id } : {}),
      settlement_contract: INVOCATION_COVERAGE_CONTRACT,
    },
    events => settlementPublicationAllowed(events, identity.execution_id, identity.invocation_call_id),
  );
}
