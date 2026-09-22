/**
 * Human plan approval — the single governance-core primitive (ADR-007 G1).
 *
 * The run-level approval record `approvals/<execution_id>.json` is the human
 * Go/Abort decision on a plan. Before G1 it was serialized independently by
 * `bin/aegis.js await-approval` and by the dashboard's `/approve`, and the two
 * writers had already diverged. This module is now the only validator, writer,
 * and reader of that record (ADR-007 R1/R2). Both surfaces call it; they differ
 * only in `source` and optional attribution (R5).
 *
 * What this module decides:
 *   - the gate is live: the verified audit log holds a PLAN_CREATED for the
 *     execution, no execution/terminal event, and no resolved plan gate;
 *   - no decision is recorded yet (finality: first writer wins, forever);
 *   - a persisted PolicyDecision exists and carries a planHash/decisionId
 *     binding, and that binding equals what the human reviewed when the caller
 *     supplies it.
 *
 * What it deliberately does not decide: whether the bound decision still
 * matches the run's current PlanGraph. The orchestration runtime re-validates
 * that when it consumes the record (`resolvePlanApproval`) and emits the
 * authoritative SCHEDULE_DECISION / EXECUTION_STARTED / ABORTED audit events.
 * Both surfaces hand the recorded decision to that same path through
 * `resolvePlanApprovalForExecution`.
 */

import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { AuditIntegrityError, AuditLog, newReadOnlyAuditLog, type AuditEvent } from "./audit-log.js";
import { decisionPath, loadBoundDecision, loadDecision } from "./decision-store.js";
import { assertValidExecutionId, isValidExecutionId } from "./execution-id.js";
import {
  parseAttribution,
  unknownAttribution,
  type AttributionV1,
} from "./operator-attribution.js";

export const PLAN_APPROVAL_DECISIONS = ["go", "abort"] as const;
export type PlanApprovalDecision = (typeof PLAN_APPROVAL_DECISIONS)[number];

/** The human surfaces that may record a plan approval. Machine resolution never writes this record. */
export const PLAN_APPROVAL_SOURCES = ["terminal", "dashboard"] as const;
export type PlanApprovalSource = (typeof PLAN_APPROVAL_SOURCES)[number];

export interface PlanApprovalStores {
  approvalsDir: string;
  decisionsDir: string;
  auditLogPath: string;
  /** Project identity supplied by a canonical run surface; absent only for legacy unit fixtures. */
  canonicalRoot?: string;
}

/** The persisted PolicyDecision identity a human approval is bound to. */
export interface PlanApprovalBinding {
  planHash: string;
  decisionId: string;
}

/** Additive provenance for the request and the decision; never an authority input. */
export interface PlanApprovalAttribution {
  version: 1;
  requested_by: AttributionV1;
  decided_by: AttributionV1;
}

export interface PlanApprovalRecord extends PlanApprovalBinding {
  decision: PlanApprovalDecision;
  source: string;
  decidedAt?: string;
  /** Dashboard session attribution. Not a principal identity (ADR-007 F-5). */
  operator_fingerprint?: string;
  attribution?: PlanApprovalAttribution;
}

export type PlanApprovalRead =
  | { kind: "missing" }
  | { kind: "invalid"; reason: string }
  | { kind: "valid"; record: PlanApprovalRecord };

export type PlanApprovalDenyCode =
  | "invalid_execution_id"
  | "invalid_decision"
  | "invalid_source"
  | "audit_integrity_failed"
  | "no_execution_evidence"
  | "not_waiting_for_approval"
  | "already_decided"
  | "decision_record_not_found"
  | "decision_record_invalid"
  | "decision_record_unbound"
  | "binding_stale"
  | "pending_gate_missing"
  | "pending_gate_invalid"
  | "invalid_attribution";

export interface PlanApprovalDenial {
  ok: false;
  code: PlanApprovalDenyCode;
  reason: string;
  /** Present for `already_decided`: what is on disk now. */
  existing?: PlanApprovalRead;
}

export type PlanApprovalGate = { ok: true } | PlanApprovalDenial;
export type PlanApprovalBindingResult = { ok: true; binding: PlanApprovalBinding } | PlanApprovalDenial;

export type PlanApprovalWriteResult =
  | { kind: "recorded"; record: PlanApprovalRecord }
  | { kind: "denied"; denial: PlanApprovalDenial };

export interface PlanApprovalRequest {
  executionId: unknown;
  decision: unknown;
  source: unknown;
  /** The binding the human reviewed (e.g. captured in a dashboard challenge). */
  expectedBinding?: PlanApprovalBinding;
  /** Complete additive attribution metadata, when the caller has it. */
  attribution?: PlanApprovalAttribution;
  /** Convenience form for surface callers; the requester is read from the pending event. */
  decidedBy?: AttributionV1;
  requestedBy?: AttributionV1;
  /** Legacy credential-context evidence. It is never interpreted as identity. */
  operatorFingerprint?: string;
  now?: () => Date;
}

function deny(code: PlanApprovalDenyCode, reason: string, existing?: PlanApprovalRead): PlanApprovalDenial {
  return { ok: false, code, reason, ...(existing !== undefined ? { existing } : {}) };
}

export function isPlanApprovalDecision(value: unknown): value is PlanApprovalDecision {
  return typeof value === "string" && (PLAN_APPROVAL_DECISIONS as readonly string[]).includes(value);
}

export function isPlanApprovalSource(value: unknown): value is PlanApprovalSource {
  return typeof value === "string" && (PLAN_APPROVAL_SOURCES as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parsePlanApprovalAttribution(value: unknown): PlanApprovalAttribution {
  if (!isRecord(value)) throw new Error("approval attribution must be an object");
  const allowed = new Set(["version", "requested_by", "decided_by"]);
  if (Object.keys(value).some(key => !allowed.has(key))) {
    throw new Error("approval attribution contains an unknown field");
  }
  if (value.version !== 1) throw new Error("approval attribution version must be 1");
  return {
    version: 1,
    requested_by: parseAttribution(value.requested_by),
    decided_by: parseAttribution(value.decided_by),
  };
}

export function isPlanApprovalAttribution(value: unknown): value is PlanApprovalAttribution {
  try {
    parsePlanApprovalAttribution(value);
    return true;
  } catch {
    return false;
  }
}

function pendingRequesterAttribution(
  stores: PlanApprovalStores,
  executionId: string,
): { requestedBy?: AttributionV1; error?: string } {
  const events = new AuditLog(stores.auditLogPath).read(executionId);
  const pending = pendingGateEvent(events);
  const raw = pending?.["requested_by"];
  if (raw === undefined) return {};
  try {
    return { requestedBy: parseAttribution(raw) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function sameAttribution(a: AttributionV1, b: AttributionV1): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function resolveRequestAttribution(
  stores: PlanApprovalStores,
  executionId: string,
  request: PlanApprovalRequest,
): { attribution?: PlanApprovalAttribution; error?: string } {
  const pending = pendingRequesterAttribution(stores, executionId);
  if (pending.error !== undefined) return { error: pending.error };

  if (request.attribution !== undefined) {
    let supplied: PlanApprovalAttribution;
    try {
      supplied = parsePlanApprovalAttribution(request.attribution);
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
    if (pending.requestedBy !== undefined && !sameAttribution(pending.requestedBy, supplied.requested_by)) {
      return { error: "approval attribution requested_by does not match the event-time request attribution" };
    }
    return { attribution: supplied };
  }

  if (request.decidedBy === undefined && request.requestedBy === undefined) return {};
  let decidedBy: AttributionV1 = unknownAttribution();
  let requestedBy: AttributionV1 = pending.requestedBy ?? unknownAttribution();
  try {
    if (request.decidedBy !== undefined) decidedBy = parseAttribution(request.decidedBy);
    if (request.requestedBy !== undefined) requestedBy = parseAttribution(request.requestedBy);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  if (pending.requestedBy !== undefined && !sameAttribution(pending.requestedBy, requestedBy)) {
    return { error: "approval attribution requested_by does not match the event-time request attribution" };
  }
  return { attribution: { version: 1, requested_by: requestedBy, decided_by: decidedBy } };
}

/** Path of an execution's run-level approval record. Validates before any path use. */
export function planApprovalPath(approvalsDir: string, executionId: string): string {
  assertValidExecutionId(executionId, "plan approval path");
  return join(approvalsDir, `${executionId}.json`);
}

/** Read the approval record without following a leaf symlink. The only interpreter of its shape. */
export function readPlanApprovalRecord(approvalsDir: string, executionId: string): PlanApprovalRead {
  const path = planApprovalPath(approvalsDir, executionId);
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    if (!fstatSync(fd).isFile()) return { kind: "invalid", reason: "approval record is not a regular file" };
    const parsed: unknown = JSON.parse(readFileSync(fd, "utf8"));
    if (parsed === null || typeof parsed !== "object") {
      return { kind: "invalid", reason: "approval record is not an object" };
    }
    const record = parsed as Record<string, unknown>;
    if (!isPlanApprovalDecision(record.decision)) {
      return { kind: "invalid", reason: "approval record has no valid go/abort decision" };
    }
    if (typeof record.planHash !== "string" || record.planHash.length === 0) {
      return { kind: "invalid", reason: "approval record has no planHash binding" };
    }
    if (typeof record.decisionId !== "string" || record.decisionId.length === 0) {
      return { kind: "invalid", reason: "approval record has no decisionId binding" };
    }
    let attribution: PlanApprovalAttribution | undefined;
    if (record.attribution !== undefined) {
      try {
        attribution = parsePlanApprovalAttribution(record.attribution);
      } catch (error) {
        return {
          kind: "invalid",
          reason: `approval record has invalid attribution: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
    return {
      kind: "valid",
      record: {
        decision: record.decision,
        planHash: record.planHash,
        decisionId: record.decisionId,
        source: typeof record.source === "string" ? record.source : "unknown",
        ...(typeof record.decidedAt === "string" ? { decidedAt: record.decidedAt } : {}),
        ...(typeof record.operator_fingerprint === "string"
          ? { operator_fingerprint: record.operator_fingerprint }
          : {}),
        ...(attribution !== undefined ? { attribution } : {}),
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

/** Events proving the plan gate is behind this execution: it was passed, refused, or work began. */
const GATE_CLOSING_EVENTS: ReadonlySet<string> = new Set([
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

function closesPlanGate(event: AuditEvent): boolean {
  if (GATE_CLOSING_EVENTS.has(event.event)) return true;
  return (
    event.event === "SCHEDULE_DECISION" &&
    event["gate"] === "plan_approval" &&
    (event["outcome"] === "approved" || event["outcome"] === "rejected")
  );
}

function pendingGateEvent(events: readonly AuditEvent[]): AuditEvent | undefined {
  const gateEvents = events.filter((event) =>
    event.event === "SCHEDULE_DECISION" && event["gate"] === "plan_approval"
  );
  const latest = gateEvents.at(-1);
  if (latest?.["outcome"] !== "pending") return undefined;
  return latest;
}

function pendingGateBinding(event: AuditEvent | undefined): PlanApprovalBindingResult {
  if (event === undefined) {
    return deny("pending_gate_missing", "no verified pending plan_approval gate exists");
  }
  if (typeof event["plan_hash"] !== "string" || event["plan_hash"].length === 0 ||
      typeof event["decision_id"] !== "string" || event["decision_id"].length === 0) {
    return deny(
      "pending_gate_invalid",
      "the verified pending plan_approval gate is missing its plan_hash or decision_id binding",
    );
  }
  return {
    ok: true,
    binding: { planHash: event["plan_hash"], decisionId: event["decision_id"] },
  };
}

/**
 * Is the plan approval gate open for a human decision? Reads the HMAC-verified
 * audit log (fails closed on integrity) and the approval record (finality).
 */
export function assessPlanApprovalGate(stores: PlanApprovalStores, executionId: unknown): PlanApprovalGate {
  if (!isValidExecutionId(executionId)) {
    return deny("invalid_execution_id", `invalid execution_id ${JSON.stringify(String(executionId))}`);
  }
  let events: AuditEvent[];
  try {
    events = newReadOnlyAuditLog(stores.auditLogPath).read(executionId);
  } catch (err) {
    if (err instanceof AuditIntegrityError) {
      return deny("audit_integrity_failed", `audit log failed verification: ${err.reason}`);
    }
    return deny("audit_integrity_failed", `audit log unreadable: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!events.some((e) => e.event === "PLAN_CREATED")) {
    return deny("no_execution_evidence", `no PLAN_CREATED evidence for execution ${executionId}`);
  }
  if (events.some(closesPlanGate)) {
    return deny("not_waiting_for_approval", `execution ${executionId} is past its plan approval gate`);
  }
  const gateBinding = pendingGateBinding(pendingGateEvent(events));
  if (!gateBinding.ok) return gateBinding;
  const existing = readPlanApprovalRecord(stores.approvalsDir, executionId);
  if (existing.kind !== "missing") {
    return deny("already_decided", `a plan approval is already recorded for execution ${executionId}`, existing);
  }
  return { ok: true };
}

/**
 * Resolve the persisted PolicyDecision binding a human approval must carry.
 * When `expected` is supplied, the persisted binding must equal it, so a
 * decision made against a plan the human did not review is refused.
 */
export function resolvePlanApprovalBinding(
  decisionsDir: string,
  executionId: unknown,
  expected?: PlanApprovalBinding
): PlanApprovalBindingResult {
  if (!isValidExecutionId(executionId)) {
    return deny("invalid_execution_id", `invalid execution_id ${JSON.stringify(String(executionId))}`);
  }
  let decision: Record<string, unknown> | null;
  try {
    decision = loadDecision(decisionPath(decisionsDir, executionId)) as unknown as Record<string, unknown> | null;
  } catch (err) {
    return deny("decision_record_invalid", err instanceof Error ? err.message : String(err));
  }
  if (decision === null) {
    return deny("decision_record_not_found", `no bound policy decision for execution ${executionId}`);
  }
  const { planHash, decisionId } = decision;
  if (typeof planHash !== "string" || planHash.length === 0 || typeof decisionId !== "string" || decisionId.length === 0) {
    return deny("decision_record_unbound", `policy decision for execution ${executionId} has no planHash/decisionId binding`);
  }
  if (expected !== undefined && (expected.planHash !== planHash || expected.decisionId !== decisionId)) {
    return deny("binding_stale", `the persisted policy decision for execution ${executionId} changed since it was reviewed`);
  }
  return { ok: true, binding: { planHash, decisionId } };
}

/** Gate + binding together: everything `recordPlanApproval` requires, without writing. */
export function checkPlanApprovalAdmission(
  stores: PlanApprovalStores,
  executionId: unknown,
  expected?: PlanApprovalBinding
): PlanApprovalBindingResult {
  const gate = assessPlanApprovalGate(stores, executionId);
  if (!gate.ok) return gate;
  const events = newReadOnlyAuditLog(stores.auditLogPath).read(String(executionId));
  const gateBinding = pendingGateBinding(pendingGateEvent(events));
  if (!gateBinding.ok) return gateBinding;
  if (expected !== undefined &&
      (expected.planHash !== gateBinding.binding.planHash || expected.decisionId !== gateBinding.binding.decisionId)) {
    return deny("binding_stale", "the verified pending gate binding changed since it was reviewed");
  }

  // Canonical run surfaces provide the project root and exact node inventory.
  // This is the strict admission path used before challenge/approval creation.
  // Legacy audit-only callers retain the small compatibility primitive above;
  // they have no RunRecord from which a project identity can be established.
  if (stores.canonicalRoot !== undefined) {
    const planCreated = events.find((event) => event.event === "PLAN_CREATED");
    const nodeIds = planCreated?.["nodes"];
    const requiredNodeIds = Array.isArray(nodeIds) && nodeIds.every((node) => typeof node === "string")
      ? nodeIds as string[]
      : undefined;
    // Keep the live-gate decision id in the binding value as well.  The
    // loader's public type predates this caller-level comparison, so retain
    // the extra field in a variable and enforce it immediately below.
    const boundDecisionInput = {
      executionId: String(executionId),
      planHash: gateBinding.binding.planHash,
      decisionId: gateBinding.binding.decisionId,
      requireDecisionId: true,
      ...(requiredNodeIds !== undefined ? { requiredNodeIds } : {}),
      canonicalRoot: stores.canonicalRoot,
    };
    const loaded = loadBoundDecision(decisionPath(stores.decisionsDir, String(executionId)), boundDecisionInput);
    if (!loaded.ok) {
      if (loaded.code === "decision_absent") {
        return deny("decision_record_not_found", `no bound policy decision for execution ${executionId}`);
      }
      // A decision that was replaced after challenge issuance is a stale
      // review binding, not an opaque malformed-record failure.
      if (expected !== undefined && loaded.code === "plan_mismatch") {
        return deny("binding_stale", "the persisted policy decision changed since it was reviewed");
      }
      return deny(
        "decision_record_invalid",
        `policy decision admission failed (${loaded.code}): ${loaded.reason}`,
      );
    }
    if (loaded.decisionId !== gateBinding.binding.decisionId) {
      return deny("binding_stale", "the loaded PolicyDecision id does not match the verified pending gate");
    }
    return { ok: true, binding: { planHash: gateBinding.binding.planHash, decisionId: loaded.decisionId } };
  }
  const loose = resolvePlanApprovalBinding(stores.decisionsDir, executionId, expected);
  if (!loose.ok) return loose;
  if (loose.binding.planHash !== gateBinding.binding.planHash || loose.binding.decisionId !== gateBinding.binding.decisionId) {
    return deny("binding_stale", "the persisted PolicyDecision does not match the verified pending gate");
  }
  return loose;
}

/**
 * Record a human Go/Abort decision. Re-validates every precondition, then
 * writes the record O_EXCL: exactly one decision per execution, ever.
 */
export function recordPlanApproval(stores: PlanApprovalStores, request: PlanApprovalRequest): PlanApprovalWriteResult {
  const { executionId, decision, source } = request;
  if (!isValidExecutionId(executionId)) {
    return { kind: "denied", denial: deny("invalid_execution_id", `invalid execution_id ${JSON.stringify(String(executionId))}`) };
  }
  if (!isPlanApprovalDecision(decision)) {
    return { kind: "denied", denial: deny("invalid_decision", `decision must be one of ${PLAN_APPROVAL_DECISIONS.join("|")}`) };
  }
  if (!isPlanApprovalSource(source)) {
    return { kind: "denied", denial: deny("invalid_source", `source must be one of ${PLAN_APPROVAL_SOURCES.join("|")}`) };
  }
  const admission = checkPlanApprovalAdmission(stores, executionId, request.expectedBinding);
  if (!admission.ok) return { kind: "denied", denial: admission };

  const requestedAttribution = resolveRequestAttribution(stores, executionId, request);
  if (requestedAttribution.error !== undefined) {
    return {
      kind: "denied",
      denial: deny("invalid_attribution", `approval attribution is invalid: ${requestedAttribution.error}`),
    };
  }

  const record: PlanApprovalRecord = {
    decision,
    source,
    decidedAt: (request.now ?? (() => new Date()))().toISOString(),
    planHash: admission.binding.planHash,
    decisionId: admission.binding.decisionId,
    ...(request.operatorFingerprint !== undefined ? { operator_fingerprint: request.operatorFingerprint } : {}),
    ...(requestedAttribution.attribution !== undefined ? { attribution: requestedAttribution.attribution } : {}),
  };
  const path = planApprovalPath(stores.approvalsDir, executionId);
  mkdirSync(stores.approvalsDir, { recursive: true });
  try {
    // O_CREAT|O_EXCL: fails on any existing leaf, including a planted symlink.
    writeFileSync(path, JSON.stringify(record), { flag: "wx", mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      const existing = readPlanApprovalRecord(stores.approvalsDir, executionId);
      return {
        kind: "denied",
        denial: deny("already_decided", `a plan approval is already recorded for execution ${executionId}`, existing),
      };
    }
    throw err;
  }
  return { kind: "recorded", record };
}
