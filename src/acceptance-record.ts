/**
 * ADR-007 G5 — immutable, evidence-bound evaluation records.
 *
 * Acceptance is evaluation evidence only.  It is not approval, ownership,
 * authentication, cancellation, verification, release, or run-state
 * authority.  The boundary is that the caller can identify the execution to
 * inspect, but cannot manufacture the artifact, verification, or lifecycle
 * snapshot stored in the record.
 */

import { createHash, randomUUID } from "crypto";
import { artifactEvidenceFor, type ArtifactEvidence } from "./deliverable-authority.js";
import type { AuditAppendGuard, AuditEvent, AuditLog } from "./audit-log.js";
import { isValidExecutionId, isValidNodeId } from "./execution-id.js";
import {
  deriveExecutionVerification,
  type VerificationState,
} from "./verification-state.js";
import {
  parseAttribution,
  unknownAttribution,
  type AttributionV1,
} from "./operator-attribution.js";

export const ACCEPTANCE_SCHEMA_VERSION = 1 as const;
export const ACCEPTANCE_RECORDED_EVENT = "ACCEPTANCE_RECORDED" as const;

export const ACCEPTANCE_EVALUATION_KINDS = [
  "outcome",
  "diagnostic",
  "pilot_feedback",
  "automated_assessment",
] as const;
export type AcceptanceEvaluationKind = (typeof ACCEPTANCE_EVALUATION_KINDS)[number];

export const ACCEPTANCE_EVALUATION_RESULTS = [
  "submitted",
  "accepted_by_evaluator",
  "rejected_by_evaluator",
  "acknowledged",
  "withdrawn",
  "superseded",
  "mixed",
] as const;
export type AcceptanceEvaluationResult = (typeof ACCEPTANCE_EVALUATION_RESULTS)[number];
export type AcceptanceRecordResult = Exclude<AcceptanceEvaluationResult, "mixed">;

/** Execution identity supplied by the caller; it is not a lifecycle claim. */
export interface AcceptanceTargetExecution {
  execution_id: string;
  run_id: string | null;
  plan_hash: string | null;
  decision_id: string | null;
}

export type AcceptanceArtifactBinding = "audit_evidence" | "unbound_import";

/**
 * Artifact identity stored in a record.  Bound records contain the node,
 * evidence sequence, path, and digest derived from NODE_COMPLETED evidence.
 * `unbound_import` is an explicit, non-authoritative escape hatch for an
 * imported historical evaluation that has not been incorporated against local
 * artifact evidence.
 */
export interface AcceptanceTargetArtifact {
  artifact_digest: string | null;
  artifact_id: string;
  artifact_kind: string;
  binding: AcceptanceArtifactBinding;
  node_id?: string;
  artifact_path?: string;
  evidence_seq?: number;
}

/** A historical point in the verified audit chain. */
export interface AcceptanceTargetSnapshot {
  audit_seq: number;
  prior_audit_hmac: string;
  execution_state: string;
  verification_state: VerificationState;
  cancellation_state: string;
  artifact_digest: string | null;
  snapshot_digest: string;
  observed_at?: string;
}

export interface AcceptanceImportProvenance {
  imported: true;
  /** Import origin never becomes trusted through caller metadata or incorporation. */
  untrusted: true;
  source: string;
  note?: string;
}

export interface AcceptanceRecord {
  acceptance_id: string;
  schema_version: typeof ACCEPTANCE_SCHEMA_VERSION;
  /** The exact execution_id whose evidence was evaluated. */
  target_execution: string;
  /** Flattened identity metadata retained for inspection, never authority. */
  target_run_id: string | null;
  target_plan_hash: string | null;
  target_decision_id: string | null;
  target_artifact: AcceptanceTargetArtifact;
  target_snapshot: AcceptanceTargetSnapshot;
  evaluation_kind: AcceptanceEvaluationKind;
  evaluation_result: AcceptanceRecordResult;
  /** G4 attribution means who recorded this evaluation, never who owns it. */
  attribution: AttributionV1;
  recorded_at: string;
  feedback?: string;
  supersedes_acceptance_id?: string;
  withdraws_acceptance_id?: string;
  import_provenance?: AcceptanceImportProvenance;
}

export type AcceptanceTargetExecutionInput =
  | string
  | Partial<AcceptanceTargetExecution> & { execution_id: string };

export interface AcceptanceRecordInput {
  acceptance_id?: string;
  schema_version?: number;
  target_execution?: AcceptanceTargetExecutionInput;
  /** Compatibility/convenience alias for the minimum identity key. */
  execution_id?: string;
  target_run_id?: string | null;
  target_plan_hash?: string | null;
  target_decision_id?: string | null;
  /** A selector only; authoritative artifact facts are derived from the log. */
  target_artifact?: unknown;
  /** A selector/legacy claim only; authoritative snapshot facts are derived. */
  target_snapshot?: unknown;
  /** Optional historical audit sequence selector. */
  target_audit_seq?: unknown;
  evaluation_kind: unknown;
  evaluation_result: unknown;
  attribution?: unknown;
  recorded_at?: string;
  feedback?: string;
  supersedes_acceptance_id?: string;
  withdraws_acceptance_id?: string;
  import_provenance?: unknown;
}

export interface AcceptanceValidationResult {
  valid: boolean;
  errors: readonly string[];
  record?: AcceptanceRecord;
}

export class AcceptanceRecordValidationError extends Error {
  readonly code = "INVALID_ACCEPTANCE_RECORD" as const;

  constructor(readonly errors: readonly string[]) {
    super(`invalid AcceptanceRecord: ${errors.join("; ")}`);
    this.name = "AcceptanceRecordValidationError";
  }
}

export class AcceptanceBindingError extends Error {
  readonly code = "ACCEPTANCE_TARGET_BINDING_FAILED" as const;

  constructor(message: string) {
    super(message);
    this.name = "AcceptanceBindingError";
  }
}

export class AcceptanceFinalityError extends Error {
  readonly code = "ACCEPTANCE_FINALITY_VIOLATION" as const;

  constructor() {
    super("acceptance target candidate already has a trusted terminal rejection");
    this.name = "AcceptanceFinalityError";
  }
}

export interface AcceptanceReviewTargetAssertion {
  target_execution: string;
  artifact_id: string;
  artifact_digest: string;
  snapshot_digest: string;
}

export interface AcceptanceWriteOptions {
  /** The exact target reviewed by the human; never persisted. */
  expectedReviewTarget?: AcceptanceReviewTargetAssertion;
  /** Existing deny-only admission logic; it is always composed with freshness. */
  appendGuard?: AuditAppendGuard;
}

export class AcceptanceTargetStaleError extends Error {
  readonly code = "ACCEPTANCE_TARGET_STALE" as const;

  constructor() {
    super("the reviewed acceptance target is no longer the current review target");
    this.name = "AcceptanceTargetStaleError";
  }
}

const KIND_SET = new Set<string>(ACCEPTANCE_EVALUATION_KINDS);
const RESULT_SET = new Set<string>(ACCEPTANCE_EVALUATION_RESULTS.filter(value => value !== "mixed"));
const ACCEPTANCE_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.:@-]{0,127}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9_.:@+-]{1,256}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown, max = 256): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function isSafeToken(value: unknown): value is string {
  return typeof value === "string" && TOKEN_PATTERN.test(value);
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && DIGEST_PATTERN.test(value);
}

function isAcceptanceReviewTarget(value: unknown): value is AcceptanceReviewTargetAssertion {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 4
    && keys.includes("target_execution")
    && keys.includes("artifact_id")
    && keys.includes("artifact_digest")
    && keys.includes("snapshot_digest")
    && isValidExecutionId(value.target_execution)
    && isSafeToken(value.artifact_id)
    && isDigest(value.artifact_digest)
    && isDigest(value.snapshot_digest);
}

function matchesAcceptanceReviewTarget(
  record: AcceptanceRecord,
  expected: unknown,
): expected is AcceptanceReviewTargetAssertion {
  return isAcceptanceReviewTarget(expected)
    && record.target_execution === expected.target_execution
    && record.target_artifact.artifact_id === expected.artifact_id
    && record.target_artifact.artifact_digest === expected.artifact_digest
    && record.target_snapshot.snapshot_digest === expected.snapshot_digest;
}

function isVerificationState(value: unknown): value is VerificationState {
  return value === "VERIFIED" || value === "UNVERIFIED" || value === "SKIPPED" || value === "UNKNOWN_LEGACY";
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[], name: string, errors: string[]): void {
  const accepted = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!accepted.has(key)) errors.push(`${name}.${key} is not permitted`);
  }
}

function addOptionalString(
  value: unknown,
  name: string,
  errors: string[],
  max = 256,
): string | undefined {
  if (value === undefined) return undefined;
  if (!isNonEmptyString(value, max)) errors.push(`${name} must be a non-empty string`);
  return typeof value === "string" ? value : undefined;
}

function normalizeTargetExecution(
  value: unknown,
  fallbackExecutionId: unknown,
  errors: string[],
): AcceptanceTargetExecution {
  const raw = value === undefined ? fallbackExecutionId : value;
  if (typeof raw === "string") {
    if (!isValidExecutionId(raw)) errors.push("target_execution must be a valid execution id");
    return { execution_id: raw, run_id: null, plan_hash: null, decision_id: null };
  }
  if (!isRecord(raw)) {
    errors.push("target_execution must be an execution id or object");
    return { execution_id: "", run_id: null, plan_hash: null, decision_id: null };
  }
  hasOnlyKeys(raw, ["execution_id", "run_id", "plan_hash", "decision_id"], "target_execution", errors);
  const executionId = raw.execution_id;
  if (!isValidExecutionId(executionId)) errors.push("target_execution.execution_id must be a valid execution id");
  const runId = raw.run_id === undefined || raw.run_id === null ? null : raw.run_id;
  const planHash = raw.plan_hash === undefined || raw.plan_hash === null ? null : raw.plan_hash;
  const decisionId = raw.decision_id === undefined || raw.decision_id === null ? null : raw.decision_id;
  if (runId !== null && !isSafeToken(runId)) errors.push("target_execution.run_id must be null or a safe token");
  if (planHash !== null && !isSafeToken(planHash)) errors.push("target_execution.plan_hash must be null or a safe token");
  if (decisionId !== null && !isSafeToken(decisionId)) errors.push("target_execution.decision_id must be null or a safe token");
  return {
    execution_id: typeof executionId === "string" ? executionId : "",
    run_id: typeof runId === "string" ? runId : null,
    plan_hash: typeof planHash === "string" ? planHash : null,
    decision_id: typeof decisionId === "string" ? decisionId : null,
  };
}

function canonicalJson(value: unknown, ancestors = new Set<object>()): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (ancestors.has(value)) throw new AcceptanceRecordValidationError(["target_snapshot must not contain a circular reference"]);
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item, ancestors)).join(",")}]`;
    const object = value as Record<string, unknown>;
    const keys = Object.keys(object).filter(key => object[key] !== undefined).sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(object[key], ancestors)}`).join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}

/** Compute the identity digest for a snapshot, excluding its digest field. */
export function computeTargetSnapshotDigest(
  snapshot: Omit<AcceptanceTargetSnapshot, "snapshot_digest">,
): string {
  return createHash("sha256").update(canonicalJson(snapshot)).digest("hex");
}

export const targetSnapshotDigest = computeTargetSnapshotDigest;

function normalizePersistedArtifact(value: unknown, errors: string[]): AcceptanceTargetArtifact {
  if (!isRecord(value)) {
    errors.push("target_artifact must be a non-null object");
    return { artifact_digest: null, artifact_id: "", artifact_kind: "", binding: "unbound_import" };
  }
  hasOnlyKeys(
    value,
    ["artifact_digest", "artifact_id", "artifact_kind", "binding", "node_id", "artifact_path", "evidence_seq"],
    "target_artifact",
    errors,
  );
  const binding = value.binding;
  if (binding !== "audit_evidence" && binding !== "unbound_import") {
    errors.push("target_artifact.binding must be audit_evidence or unbound_import");
  }
  const digest = value.artifact_digest;
  if (binding === "audit_evidence" && !isDigest(digest)) errors.push("target_artifact.artifact_digest must be a lowercase SHA-256 digest");
  if (binding === "unbound_import" && digest !== null) errors.push("unbound_import artifact_digest must be null");
  const artifactId = value.artifact_id;
  if (!isSafeToken(artifactId)) errors.push("target_artifact.artifact_id must be a safe token");
  const artifactKind = value.artifact_kind;
  if (!isNonEmptyString(artifactKind, 128)) errors.push("target_artifact.artifact_kind must be a non-empty string");
  const nodeId = value.node_id;
  if (binding === "audit_evidence" && !isValidNodeId(nodeId)) errors.push("bound target_artifact.node_id must be a valid node id");
  if (binding === "unbound_import" && nodeId !== undefined) errors.push("unbound_import may not assert a node_id");
  const artifactPath = value.artifact_path;
  if (binding === "audit_evidence" && !isNonEmptyString(artifactPath, 4_096)) errors.push("bound target_artifact.artifact_path must be a non-empty path");
  if (binding === "unbound_import" && artifactPath !== undefined) errors.push("unbound_import may not assert an artifact path");
  const evidenceSeq = value.evidence_seq;
  if (binding === "audit_evidence" && (!Number.isSafeInteger(evidenceSeq) || (evidenceSeq as number) < 1)) {
    errors.push("bound target_artifact.evidence_seq must be a positive integer");
  }
  if (binding === "unbound_import" && evidenceSeq !== undefined) errors.push("unbound_import may not assert an evidence sequence");
  return {
    artifact_digest: isDigest(digest) ? digest : null,
    artifact_id: typeof artifactId === "string" ? artifactId : "",
    artifact_kind: typeof artifactKind === "string" ? artifactKind : "",
    binding: binding === "audit_evidence" ? "audit_evidence" : "unbound_import",
    ...(typeof nodeId === "string" ? { node_id: nodeId } : {}),
    ...(typeof artifactPath === "string" ? { artifact_path: artifactPath } : {}),
    ...(typeof evidenceSeq === "number" ? { evidence_seq: evidenceSeq } : {}),
  };
}

function normalizePersistedSnapshot(
  value: unknown,
  artifact: AcceptanceTargetArtifact,
  errors: string[],
): AcceptanceTargetSnapshot {
  if (!isRecord(value)) {
    errors.push("target_snapshot must be a non-null object");
    return {
      audit_seq: 0,
      prior_audit_hmac: "",
      execution_state: "",
      verification_state: "UNKNOWN_LEGACY",
      cancellation_state: "",
      artifact_digest: artifact.artifact_digest,
      snapshot_digest: "",
    };
  }
  hasOnlyKeys(
    value,
    ["audit_seq", "prior_audit_hmac", "execution_state", "verification_state", "cancellation_state", "artifact_digest", "snapshot_digest", "observed_at"],
    "target_snapshot",
    errors,
  );
  const auditSeq = value.audit_seq;
  if (!Number.isSafeInteger(auditSeq) || (auditSeq as number) < (artifact.binding === "unbound_import" ? 0 : 1)) {
    errors.push(`target_snapshot.audit_seq must be a ${artifact.binding === "unbound_import" ? "non-negative" : "positive"} integer`);
  }
  const priorHmac = value.prior_audit_hmac;
  if (!isNonEmptyString(priorHmac, 512)) errors.push("target_snapshot.prior_audit_hmac must be a non-empty string");
  for (const field of ["execution_state", "verification_state", "cancellation_state"] as const) {
    if (!isNonEmptyString(value[field], 128)) errors.push(`target_snapshot.${field} must be a non-empty string`);
  }
  if (!isVerificationState(value.verification_state)) errors.push("target_snapshot.verification_state is not a recognized derived verification state");
  if (artifact.binding === "unbound_import" && (auditSeq !== 0 || priorHmac !== "genesis")) {
    errors.push("unbound_import snapshot must use audit_seq 0 and prior_audit_hmac genesis");
  }
  if (value.artifact_digest !== artifact.artifact_digest) {
    errors.push("target_snapshot.artifact_digest must match the derived target artifact digest");
  }
  const observedAt = addOptionalString(value.observed_at, "target_snapshot.observed_at", errors, 64);
  if (observedAt !== undefined && !ISO_DATE_PATTERN.test(observedAt)) {
    errors.push("target_snapshot.observed_at must be an ISO-8601 UTC timestamp");
  }
  const snapshotWithoutDigest = {
    audit_seq: typeof auditSeq === "number" ? auditSeq : 0,
    prior_audit_hmac: typeof priorHmac === "string" ? priorHmac : "",
    execution_state: typeof value.execution_state === "string" ? value.execution_state : "",
    verification_state: isVerificationState(value.verification_state) ? value.verification_state : "UNKNOWN_LEGACY",
    cancellation_state: typeof value.cancellation_state === "string" ? value.cancellation_state : "",
    artifact_digest: artifact.artifact_digest,
    ...(observedAt === undefined ? {} : { observed_at: observedAt }),
  } satisfies Omit<AcceptanceTargetSnapshot, "snapshot_digest">;
  const expectedDigest = computeTargetSnapshotDigest(snapshotWithoutDigest);
  if (!isNonEmptyString(value.snapshot_digest, 128) || value.snapshot_digest !== expectedDigest) {
    errors.push("target_snapshot.snapshot_digest does not match the snapshot contents");
  }
  return {
    ...snapshotWithoutDigest,
    snapshot_digest: typeof value.snapshot_digest === "string" ? value.snapshot_digest : expectedDigest,
  };
}

function normalizeImportProvenance(value: unknown, errors: string[]): AcceptanceImportProvenance | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    errors.push("import_provenance must be a non-null object");
    return undefined;
  }
  hasOnlyKeys(value, ["imported", "untrusted", "source", "note"], "import_provenance", errors);
  if (value.imported !== true) errors.push("import_provenance.imported must be true");
  if (value.untrusted !== undefined && typeof value.untrusted !== "boolean") errors.push("import_provenance.untrusted must be boolean");
  if (!isNonEmptyString(value.source, 256)) errors.push("import_provenance.source must be a non-empty string");
  const note = addOptionalString(value.note, "import_provenance.note", errors, 512);
  return {
    imported: true,
    // Import provenance describes origin only.  Even a locally incorporated
    // imported record remains explicitly untrusted; caller metadata can never
    // mint trust or accepted-deliverable authority.
    untrusted: true,
    source: typeof value.source === "string" ? value.source : "",
    ...(note === undefined ? {} : { note }),
  };
}

function normalizeRecord(
  value: unknown,
  options: { defaults: boolean; now?: () => Date } = { defaults: false },
): AcceptanceValidationResult {
  const errors: string[] = [];
  if (!isRecord(value)) return { valid: false, errors: ["acceptance record must be a non-null object"] };
  hasOnlyKeys(
    value,
    [
      "acceptance_id", "schema_version", "target_execution", "execution_id", "target_run_id", "target_plan_hash",
      "target_decision_id", "target_artifact", "target_snapshot", "evaluation_kind", "evaluation_result",
      "attribution", "recorded_at", "feedback", "supersedes_acceptance_id", "withdraws_acceptance_id", "import_provenance",
    ],
    "acceptance",
    errors,
  );

  const acceptanceId = value.acceptance_id === undefined && options.defaults ? `accept_${randomUUID()}` : value.acceptance_id;
  if (typeof acceptanceId !== "string" || !ACCEPTANCE_ID_PATTERN.test(acceptanceId)) errors.push("acceptance_id must be a safe non-empty identifier");
  const schemaVersion = value.schema_version === undefined && options.defaults ? ACCEPTANCE_SCHEMA_VERSION : value.schema_version;
  if (schemaVersion !== ACCEPTANCE_SCHEMA_VERSION) errors.push("schema_version must be 1");

  const targetExecution = normalizeTargetExecution(value.target_execution, value.execution_id, errors);
  if (!isValidExecutionId(targetExecution.execution_id)) errors.push("target_execution must be a valid execution id");
  const targetRunId = value.target_run_id !== undefined ? value.target_run_id : targetExecution.run_id;
  const targetPlanHash = value.target_plan_hash !== undefined ? value.target_plan_hash : targetExecution.plan_hash;
  const targetDecisionId = value.target_decision_id !== undefined ? value.target_decision_id : targetExecution.decision_id;
  if (targetRunId !== null && !isSafeToken(targetRunId)) errors.push("target_run_id must be null or a safe token");
  if (targetPlanHash !== null && !isSafeToken(targetPlanHash)) errors.push("target_plan_hash must be null or a safe token");
  if (targetDecisionId !== null && !isSafeToken(targetDecisionId)) errors.push("target_decision_id must be null or a safe token");

  const artifact = normalizePersistedArtifact(value.target_artifact, errors);
  const snapshot = normalizePersistedSnapshot(value.target_snapshot, artifact, errors);
  if (artifact.binding === "unbound_import" && value.import_provenance === undefined) {
    errors.push("unbound_import artifact evidence requires import_provenance");
  }
  const evaluationKind = value.evaluation_kind;
  if (typeof evaluationKind !== "string" || !KIND_SET.has(evaluationKind)) {
    errors.push(`evaluation_kind must be one of ${ACCEPTANCE_EVALUATION_KINDS.join(", ")}`);
  }
  const evaluationResult = value.evaluation_result;
  if (typeof evaluationResult !== "string" || !RESULT_SET.has(evaluationResult)) {
    errors.push("evaluation_result must be a record result; mixed is derived only from multiple records");
  }

  const importProvenance = normalizeImportProvenance(value.import_provenance, errors);
  if (artifact.binding === "unbound_import" && importProvenance?.untrusted !== true) {
    errors.push("unbound imported acceptance must remain untrusted");
  }
  if (evaluationKind === "outcome" && evaluationResult === "accepted_by_evaluator" && snapshot.verification_state !== "VERIFIED") {
    errors.push("accepted outcome evaluation requires an already VERIFIED derived target snapshot");
  }

  let attribution: AttributionV1 = unknownAttribution();
  if (value.attribution !== undefined) {
    try {
      attribution = parseAttribution(value.attribution);
    } catch (error) {
      errors.push(`attribution is invalid: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const recordedAt = value.recorded_at === undefined && options.defaults
    ? (options.now ?? (() => new Date()))().toISOString()
    : value.recorded_at;
  if (typeof recordedAt !== "string" || !ISO_DATE_PATTERN.test(recordedAt)) errors.push("recorded_at must be an ISO-8601 UTC timestamp");
  if (value.feedback !== undefined && !isNonEmptyString(value.feedback, 8_192)) errors.push("feedback must be a non-empty string when present");
  const supersedes = addOptionalString(value.supersedes_acceptance_id, "supersedes_acceptance_id", errors, 128);
  const withdraws = addOptionalString(value.withdraws_acceptance_id, "withdraws_acceptance_id", errors, 128);
  for (const [name, id] of [["supersedes_acceptance_id", supersedes], ["withdraws_acceptance_id", withdraws] as const]) {
    if (id !== undefined && !ACCEPTANCE_ID_PATTERN.test(id)) errors.push(`${name} must be a safe acceptance id`);
  }

  if (errors.length > 0) return { valid: false, errors };
  const record: AcceptanceRecord = {
    acceptance_id: acceptanceId as string,
    schema_version: ACCEPTANCE_SCHEMA_VERSION,
    target_execution: targetExecution.execution_id,
    target_run_id: targetRunId as string | null,
    target_plan_hash: targetPlanHash as string | null,
    target_decision_id: targetDecisionId as string | null,
    target_artifact: artifact,
    target_snapshot: snapshot,
    evaluation_kind: evaluationKind as AcceptanceEvaluationKind,
    evaluation_result: evaluationResult as AcceptanceRecordResult,
    attribution,
    recorded_at: recordedAt as string,
    ...(typeof value.feedback === "string" ? { feedback: value.feedback } : {}),
    ...(supersedes === undefined ? {} : { supersedes_acceptance_id: supersedes }),
    ...(withdraws === undefined ? {} : { withdraws_acceptance_id: withdraws }),
    ...(importProvenance === undefined ? {} : { import_provenance: importProvenance }),
  };
  return { valid: true, errors: [], record };
}

/** Validate and normalize a persisted evidence-bound record. */
export function validateAcceptanceRecord(value: unknown): AcceptanceValidationResult {
  return normalizeRecord(value);
}

export function isAcceptanceRecord(value: unknown): value is AcceptanceRecord {
  return validateAcceptanceRecord(value).valid;
}

export function parseAcceptanceRecord(value: unknown): AcceptanceRecord {
  const result = validateAcceptanceRecord(value);
  if (!result.valid || result.record === undefined) throw new AcceptanceRecordValidationError(result.errors);
  return result.record;
}

/** Structural constructor for already evidence-bound data. */
export function createAcceptanceRecord(
  input: AcceptanceRecordInput,
  now: () => Date = () => new Date(),
): AcceptanceRecord {
  const result = normalizeRecord(input, { defaults: true, now });
  if (!result.valid || result.record === undefined) throw new AcceptanceRecordValidationError(result.errors);
  return result.record;
}

/** Structural validation used by AuditLog before it acquires a lock or writes bytes. */
export function validateAcceptanceEventFields(
  event: unknown,
  fields: unknown,
  envelopeExecutionId?: unknown,
): AcceptanceValidationResult {
  if (event !== ACCEPTANCE_RECORDED_EVENT) return { valid: false, errors: ["event is not ACCEPTANCE_RECORDED"] };
  if (!isRecord(fields)) return { valid: false, errors: ["acceptance event fields must be a non-null object"] };
  const result = normalizeRecord({ ...fields, ...(fields.attribution === undefined ? { attribution: unknownAttribution() } : {}) });
  if (!result.valid || result.record === undefined) return result;
  if (envelopeExecutionId !== undefined && result.record.target_execution !== envelopeExecutionId) {
    return { valid: false, errors: ["target_execution must match the audit execution_id envelope"] };
  }
  return result;
}

/** Normalize an acceptance event payload before the guarded append writes it. */
export function normalizeAcceptanceEventFields(
  fields: Record<string, unknown>,
  envelopeExecutionId?: unknown,
): Record<string, unknown> {
  const result = validateAcceptanceEventFields(ACCEPTANCE_RECORDED_EVENT, fields, envelopeExecutionId);
  if (!result.valid || result.record === undefined) throw new AcceptanceRecordValidationError(result.errors);
  return { ...result.record };
}

function recordFromAuditEvent(event: AuditEvent, events: readonly AuditEvent[]): AcceptanceRecord {
  const record = parseAcceptanceRecord({
    acceptance_id: event.acceptance_id,
    schema_version: event.schema_version,
    target_execution: event.target_execution,
    target_run_id: event.target_run_id,
    target_plan_hash: event.target_plan_hash,
    target_decision_id: event.target_decision_id,
    target_artifact: event.target_artifact,
    target_snapshot: event.target_snapshot,
    evaluation_kind: event.evaluation_kind,
    evaluation_result: event.evaluation_result,
    attribution: event.attribution,
    recorded_at: event.recorded_at,
    ...(event.feedback === undefined ? {} : { feedback: event.feedback }),
    ...(event.supersedes_acceptance_id === undefined ? {} : { supersedes_acceptance_id: event.supersedes_acceptance_id }),
    ...(event.withdraws_acceptance_id === undefined ? {} : { withdraws_acceptance_id: event.withdraws_acceptance_id }),
    ...(event.import_provenance === undefined ? {} : { import_provenance: event.import_provenance }),
  });
  try {
    assertRecordEvidenceBound(record, events);
    return record;
  } catch (error) {
    // Imported records remain available as evidence, but a record that cannot
    // be incorporated against the local verified chain must stay explicitly
    // untrusted. Native acceptance events fail closed instead of becoming a
    // trusted projection from self-asserted snapshot fields.
    if (record.import_provenance === undefined) throw error;
    return {
      ...record,
      import_provenance: {
        ...record.import_provenance,
        untrusted: true,
      },
    };
  }
}

/** Parse only acceptance events from a verified audit read. */
export function readAcceptanceRecords(events: readonly AuditEvent[], targetExecution?: string): AcceptanceRecord[] {
  return events
    .filter(event => event.event === ACCEPTANCE_RECORDED_EVENT)
    .filter(event => targetExecution === undefined || event.execution_id === targetExecution)
    .map(event => recordFromAuditEvent(event, events));
}

export type AcceptanceDeliverableStatus = "unreviewed" | "evaluation_only" | "untrusted";

export const ACCEPTANCE_SEMANTIC_STATUSES = [
  "no_evaluation",
  "accepted_outcome_evaluation",
  "non_outcome_positive_evaluation",
  "rejected_evaluation",
  "mixed_evaluation",
  "untrusted_evaluation",
] as const;
export type AcceptanceSemanticStatus = (typeof ACCEPTANCE_SEMANTIC_STATUSES)[number];

export interface AcceptanceSemanticProjection {
  status: AcceptanceSemanticStatus;
  conflict: boolean;
}

export interface AcceptanceSummary {
  evaluation_result: "unreviewed" | AcceptanceEvaluationResult;
  semantic: AcceptanceSemanticProjection;
  records: AcceptanceRecord[];
  conflicts: boolean;
  /** Explicitly null: G5 never selects a winner. */
  winner: null;
  /** True only when every projected record has a trusted local binding. */
  trusted: boolean;
  untrusted: boolean;
  /** Deliberately has no accepted-deliverable state. */
  deliverable_status: AcceptanceDeliverableStatus;
}

function recordIsUntrusted(record: AcceptanceRecord): boolean {
  return record.target_artifact.binding === "unbound_import" || record.import_provenance?.untrusted === true;
}

function isTrustedTerminalRejection(record: AcceptanceRecord): boolean {
  return record.evaluation_kind === "outcome" &&
    record.evaluation_result === "rejected_by_evaluator" &&
    record.target_artifact.binding === "audit_evidence" &&
    !recordIsUntrusted(record);
}

/**
 * Finality identity is deliberately narrower than the review snapshot. The
 * verified audit history supplies the project context; the candidate itself is
 * the execution, binding mode, artifact id, and artifact digest. Lifecycle,
 * verification, cancellation, and snapshot changes therefore cannot reopen a
 * candidate that already has a trusted terminal rejection.
 */
function sameFinalityCandidate(previous: AcceptanceRecord, attempted: AcceptanceRecord): boolean {
  return previous.target_execution === attempted.target_execution &&
    previous.target_artifact.binding === attempted.target_artifact.binding &&
    previous.target_artifact.artifact_id === attempted.target_artifact.artifact_id &&
    previous.target_artifact.artifact_digest === attempted.target_artifact.artifact_digest;
}

/**
 * Reject every later record for a candidate with a trusted outcome rejection.
 * Reading the complete verified acceptance history is intentional: malformed
 * or unverifiable history must propagate as a failure rather than being
 * ignored. The caller invokes this both before and inside AuditLog's append
 * lock, so a race cannot bypass the durable ordering check.
 */
function assertAcceptanceFinality(record: AcceptanceRecord, events: readonly AuditEvent[]): void {
  const priorRecords = readAcceptanceRecords(events, record.target_execution);
  if (priorRecords.some((prior) => isTrustedTerminalRejection(prior) && sameFinalityCandidate(prior, record))) {
    throw new AcceptanceFinalityError();
  }
}

type AcceptanceSemanticClass = "none" | "accepted_outcome" | "non_outcome_positive" | "rejected" | "unknown";

function semanticClassFor(record: AcceptanceRecord): AcceptanceSemanticClass {
  if (!KIND_SET.has(record.evaluation_kind) || !RESULT_SET.has(record.evaluation_result)) return "unknown";
  if (record.evaluation_result === "accepted_by_evaluator") {
    return record.evaluation_kind === "outcome" ? "accepted_outcome" : "non_outcome_positive";
  }
  if (record.evaluation_result === "rejected_by_evaluator") return "rejected";
  return "none";
}

/** Derive kind-aware evaluation meaning without changing durable facts or authority. */
export function canonicalAcceptanceSemantics(
  records: readonly AcceptanceRecord[],
): AcceptanceSemanticProjection {
  if (records.length === 0) return { status: "no_evaluation", conflict: false };

  const rawResults = new Set(records.map(record => record.evaluation_result));
  const semanticClasses = new Set(records.map(semanticClassFor));
  const conflict = rawResults.size > 1 || semanticClasses.size > 1;
  if (records.some(recordIsUntrusted) || semanticClasses.has("unknown")) {
    return { status: "untrusted_evaluation", conflict };
  }
  if (conflict) return { status: "mixed_evaluation", conflict: true };

  switch ([...semanticClasses][0]) {
    case "accepted_outcome":
      return { status: "accepted_outcome_evaluation", conflict: false };
    case "non_outcome_positive":
      return { status: "non_outcome_positive_evaluation", conflict: false };
    case "rejected":
      return { status: "rejected_evaluation", conflict: false };
    default:
      return { status: "no_evaluation", conflict: false };
  }
}

/** Aggregate records without last-writer, quorum, or winner semantics. */
export function summarizeAcceptance(records: readonly AcceptanceRecord[]): AcceptanceSummary {
  const uniqueResults = new Set(records.map(record => record.evaluation_result));
  const conflicts = uniqueResults.size > 1;
  const untrusted = records.some(recordIsUntrusted);
  return {
    evaluation_result: records.length === 0 ? "unreviewed" : conflicts ? "mixed" : records[0]!.evaluation_result,
    semantic: canonicalAcceptanceSemantics(records),
    records: [...records],
    conflicts,
    winner: null,
    trusted: records.length > 0 && !untrusted,
    untrusted,
    deliverable_status: records.length === 0 ? "unreviewed" : untrusted ? "untrusted" : "evaluation_only",
  };
}

export interface AcceptanceStaleness {
  stale: boolean;
  warning: string | null;
}

/** Compare a record's stored snapshot with later non-acceptance audit facts. */
export function acceptanceStaleness(
  records: readonly AcceptanceRecord[],
  events: readonly AuditEvent[],
): AcceptanceStaleness {
  if (records.length === 0) return { stale: false, warning: null };
  const operationalEvents = events.filter(event => !isHumanGovernanceEvent(event.event));
  const stale = records.some(record => operationalEvents.some(event =>
    event.execution_id === record.target_execution && event.seq > record.target_snapshot.audit_seq,
  ));
  return {
    stale,
    warning: stale
      ? "The evaluated target snapshot predates later execution evidence; the acceptance record remains historical."
      : null,
  };
}

interface ArtifactSelector {
  digest?: string;
  artifactId?: string;
  artifactKind?: string;
  nodeId?: string;
  path?: string;
}

function normalizeArtifactSelector(value: unknown): ArtifactSelector {
  if (value === undefined) return {};
  if (typeof value === "string") {
    if (!isDigest(value)) throw new AcceptanceBindingError("target_artifact string must be a lowercase SHA-256 digest selector");
    return { digest: value };
  }
  if (!isRecord(value)) throw new AcceptanceBindingError("target_artifact must be an artifact selector object");
  const allowed = new Set(["artifact_digest", "artifact_id", "artifact_kind", "node_id", "path", "artifact_path"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new AcceptanceBindingError(`target_artifact.${key} is not a permitted selector field`);
  }
  const digest = value.artifact_digest;
  if (digest !== undefined && !isDigest(digest)) throw new AcceptanceBindingError("target_artifact.artifact_digest must be a lowercase SHA-256 digest selector");
  const artifactId = value.artifact_id;
  if (artifactId !== undefined && !isSafeToken(artifactId)) throw new AcceptanceBindingError("target_artifact.artifact_id must be a safe selector token");
  const artifactKind = value.artifact_kind;
  if (artifactKind !== undefined && !isNonEmptyString(artifactKind, 128)) throw new AcceptanceBindingError("target_artifact.artifact_kind must be a non-empty string");
  const nodeId = value.node_id;
  if (nodeId !== undefined && !isValidNodeId(nodeId)) throw new AcceptanceBindingError("target_artifact.node_id must be a valid node selector");
  const path = value.path ?? value.artifact_path;
  if (value.path !== undefined && value.artifact_path !== undefined && value.path !== value.artifact_path) {
    throw new AcceptanceBindingError("target_artifact path and artifact_path selectors disagree");
  }
  if (path !== undefined && !isNonEmptyString(path, 4_096)) throw new AcceptanceBindingError("target_artifact.path must be a non-empty path selector");
  if (path !== undefined && nodeId === undefined) throw new AcceptanceBindingError("path-only artifact identity is not permitted; provide node_id and audit evidence");
  return {
    ...(typeof digest === "string" ? { digest } : {}),
    ...(typeof artifactId === "string" ? { artifactId } : {}),
    ...(typeof artifactKind === "string" ? { artifactKind } : {}),
    ...(typeof nodeId === "string" ? { nodeId } : {}),
    ...(typeof path === "string" ? { path } : {}),
  };
}

function artifactIdentity(executionId: string, evidence: ArtifactEvidence): string {
  return `artifact:${executionId}:${evidence.nodeId}:${evidence.seq}`;
}

function selectArtifactEvidence(
  evidence: readonly ArtifactEvidence[],
  executionId: string,
  selector: ArtifactSelector,
): ArtifactEvidence {
  const hasIdentitySelector = selector.nodeId !== undefined || selector.digest !== undefined || selector.path !== undefined || selector.artifactId !== undefined;
  if (!hasIdentitySelector && evidence.length > 1) {
    throw new AcceptanceBindingError("multiple audit-backed artifacts exist; target_artifact must identify a node, digest, path with node, or derived artifact id");
  }
  let candidates = [...evidence];
  if (selector.nodeId !== undefined) candidates = candidates.filter(item => item.nodeId === selector.nodeId);
  if (selector.digest !== undefined) candidates = candidates.filter(item => item.sha256 === selector.digest);
  if (selector.path !== undefined) candidates = candidates.filter(item => item.path === selector.path);
  if (selector.artifactId !== undefined) candidates = candidates.filter(item => artifactIdentity(executionId, item) === selector.artifactId);
  if (candidates.length === 0) throw new AcceptanceBindingError("target artifact does not match verified audit-backed artifactEvidenceFor evidence");
  const selected = candidates.at(-1);
  if (selected === undefined) throw new AcceptanceBindingError("target artifact evidence selection was empty");
  return selected;
}

function latestEvent(events: readonly AuditEvent[], eventName: string): AuditEvent | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.event === eventName) return events[index];
  }
  return undefined;
}

function isHumanAborted(event: AuditEvent): boolean {
  if (event.event !== "ABORTED") return false;
  if (event["cancelled"] === true || event["user_cancelled"] === true || event["human_cancelled"] === true || event["cause"] === "human_cancellation") return true;
  const reason = typeof event["reason"] === "string" ? event["reason"].toLowerCase() : "";
  return reason.includes("human cancel") || reason.includes("user cancel") || reason.includes("cancelled by user") || reason.includes("canceled by user") || reason.includes("human cancellation") || reason.includes("explicit cancellation");
}

interface CancellationProjection {
  state: "none" | "requested" | "confirmed" | "unconfirmed";
  lifecycle: "cancelling" | "cancelled" | "cancellation_unconfirmed" | null;
}

function cancellationProjection(events: readonly AuditEvent[]): CancellationProjection {
  const requests = events.filter(event =>
    event.event === "CANCELLATION_REQUESTED" &&
    event["cancellation_contract"] === "aegis.cancellation.v1" &&
    (event["source"] === "terminal" || event["source"] === "dashboard") &&
    isNonEmptyString(event["cancel_request_id"]) &&
    typeof event["settle_deadline_ms"] === "number" &&
    Number.isFinite(event["settle_deadline_ms"]),
  );
  const request = requests.at(-1);
  if (request === undefined) return { state: "none", lifecycle: null };
  const requestId = request["cancel_request_id"];
  const settlements = events.filter(event =>
    event.event === "CANCELLATION_SETTLED" &&
    event["cancellation_contract"] === "aegis.cancellation.v1" &&
    event["termination_scope"] === "direct_owned_children" &&
    event["cancel_request_id"] === requestId &&
    (isNonEmptyString(event["evidence_digest"]) || isRecord(event["evidence"])) &&
    (event["outcome"] === "confirmed" || event["outcome"] === "unconfirmed"),
  );
  const latest = [...settlements].reverse().find(event => event["outcome"] === "confirmed") ?? settlements.at(-1);
  if (latest?.["outcome"] === "confirmed") return { state: "confirmed", lifecycle: "cancelled" };
  if (latest?.["outcome"] === "unconfirmed") return { state: "unconfirmed", lifecycle: "cancellation_unconfirmed" };
  return { state: "requested", lifecycle: "cancelling" };
}

/** The existing log-derived lifecycle ordering, without a mutable run cache. */
function deriveLifecycleState(events: readonly AuditEvent[]): string {
  const operational = events.filter(event => !isHumanGovernanceEvent(event.event));
  const cancellation = cancellationProjection(operational);
  if (cancellation.lifecycle !== null) return cancellation.lifecycle;
  const aborted = latestEvent(operational, "ABORTED");
  if (aborted !== undefined) return isHumanAborted(aborted) ? "cancelled" : "failed";
  if (latestEvent(operational, "EXECUTION_COMPLETED") !== undefined) return "completed";
  const byNode = new Map<string, { started: number; completed: number; failed: number }>();
  let nodeOrder = 0;
  for (const event of operational) {
    if (event.event !== "NODE_STARTED" && event.event !== "NODE_COMPLETED" && event.event !== "NODE_FAILED") continue;
    nodeOrder += 1;
    const nodeId = typeof event["node_id"] === "string" ? event["node_id"] : "";
    const current = byNode.get(nodeId) ?? { started: -1, completed: -1, failed: -1 };
    if (event.event === "NODE_STARTED") current.started = nodeOrder;
    else if (event.event === "NODE_COMPLETED") current.completed = nodeOrder;
    else current.failed = nodeOrder;
    byNode.set(nodeId, current);
  }
  let anyInFlight = false;
  let anyTerminallyFailed = false;
  for (const node of byNode.values()) {
    if (node.started > node.completed && node.started > node.failed) anyInFlight = true;
    if (node.failed > node.completed) anyTerminallyFailed = true;
  }
  if (anyTerminallyFailed && !anyInFlight) return "failed";
  if (operational.some(event => event.event === "NODE_STARTED" || event.event === "EXECUTION_STARTED")) return "running";
  const planGate = operational.filter(event => event.event === "SCHEDULE_DECISION" && event["gate"] === "plan_approval").at(-1);
  const closed = operational.some(event =>
    ["CANCELLATION_REQUESTED", "EXECUTION_STARTED", "EXECUTION_COMPLETED", "ABORTED", "NODE_STARTED", "NODE_COMPLETED", "NODE_FAILED", "NODE_BLOCKED", "NODE_TIMEOUT"].includes(event.event) ||
    (event.event === "SCHEDULE_DECISION" && event["gate"] === "plan_approval" && (event["outcome"] === "approved" || event["outcome"] === "rejected")),
  );
  if (planGate?.["outcome"] === "pending" && !closed) return "waiting_for_approval";
  if (latestEvent(operational, "EXECUTION_STARTED") !== undefined) return "running";
  if (latestEvent(operational, "SPEC_CONFIRMED") !== undefined || latestEvent(operational, "SPEC_SKIPPED") !== undefined) return "spec_confirmed";
  if (operational.some(event => ["SPEC_STARTED", "SPEC_QUESTION", "SPEC_REFINED"].includes(event.event))) return "spec_refining";
  if (latestEvent(operational, "PLAN_CREATED") !== undefined) return "reserved";
  return "draft";
}

function deriveVerificationState(events: readonly AuditEvent[], artifactEvidence: readonly ArtifactEvidence[]): VerificationState {
  const plan = [...events].reverse().find(event => event.event === "PLAN_CREATED");
  const planNodes = isRecord(plan) && Array.isArray(plan["nodes"])
    ? plan["nodes"].filter((value): value is string => isValidNodeId(value))
    : [];
  const evidenceNodes = artifactEvidence.map(item => item.nodeId);
  const requiredNodeIds = [...new Set(planNodes.length > 0 ? planNodes : evidenceNodes)];
  return deriveExecutionVerification({
    events,
    ...(requiredNodeIds.length > 0 ? { requiredNodeIds } : {}),
  }).state;
}

interface DerivedTarget {
  artifact: AcceptanceTargetArtifact;
  snapshot: AcceptanceTargetSnapshot;
}

function targetEventAt(events: readonly AuditEvent[], executionId: string, auditSeq: number): AuditEvent | undefined {
  return events.find(event => event.execution_id === executionId && event.seq === auditSeq);
}

function latestTargetEvent(events: readonly AuditEvent[], executionId: string): AuditEvent | undefined {
  return events.filter(event => event.execution_id === executionId && !isHumanGovernanceEvent(event.event)).at(-1);
}

function requestedAuditSequence(input: AcceptanceRecordInput): number | undefined {
  if (input.target_audit_seq !== undefined) {
    if (!Number.isSafeInteger(input.target_audit_seq) || (input.target_audit_seq as number) < 0) {
      throw new AcceptanceBindingError("target_audit_seq must be a non-negative integer");
    }
    return input.target_audit_seq as number;
  }
  if (isRecord(input.target_snapshot) && input.target_snapshot.audit_seq !== undefined) {
    if (!Number.isSafeInteger(input.target_snapshot.audit_seq) || (input.target_snapshot.audit_seq as number) < 0) {
      throw new AcceptanceBindingError("target_snapshot.audit_seq must be a non-negative integer selector");
    }
    return input.target_snapshot.audit_seq as number;
  }
  return undefined;
}

function derivedArtifact(executionId: string, evidence: ArtifactEvidence, selector: ArtifactSelector): AcceptanceTargetArtifact {
  return {
    artifact_digest: evidence.sha256,
    artifact_id: artifactIdentity(executionId, evidence),
    artifact_kind: selector.artifactKind ?? "audit_evidence",
    binding: "audit_evidence",
    node_id: evidence.nodeId,
    artifact_path: evidence.path,
    evidence_seq: evidence.seq,
  };
}

function derivedSnapshot(
  targetEvent: AuditEvent,
  eventsAtTarget: readonly AuditEvent[],
  artifact: AcceptanceTargetArtifact,
  artifactEvidence: readonly ArtifactEvidence[],
): AcceptanceTargetSnapshot {
  const cancellation = cancellationProjection(eventsAtTarget);
  const withoutDigest = {
    audit_seq: targetEvent.seq,
    prior_audit_hmac: targetEvent.hmac,
    execution_state: deriveLifecycleState(eventsAtTarget),
    verification_state: deriveVerificationState(eventsAtTarget, artifactEvidence),
    cancellation_state: cancellation.state,
    artifact_digest: artifact.artifact_digest,
    ...(ISO_DATE_PATTERN.test(targetEvent.ts) ? { observed_at: targetEvent.ts } : {}),
  } satisfies Omit<AcceptanceTargetSnapshot, "snapshot_digest">;
  return { ...withoutDigest, snapshot_digest: computeTargetSnapshotDigest(withoutDigest) };
}

function assertSnapshotClaimsMatch(value: unknown, derived: AcceptanceTargetSnapshot): void {
  if (value === undefined) return;
  if (!isRecord(value)) throw new AcceptanceBindingError("target_snapshot must be an object selector");
  const allowed = new Set(["audit_seq", "prior_audit_hmac", "execution_state", "verification_state", "cancellation_state", "artifact_digest", "snapshot_digest", "observed_at"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new AcceptanceBindingError(`target_snapshot.${key} is not permitted`);
    if (value[key] !== derived[key as keyof AcceptanceTargetSnapshot]) {
      throw new AcceptanceBindingError(`caller target_snapshot.${key} does not match the derived audit snapshot`);
    }
  }
}

function assertUnboundSnapshotAbsent(value: unknown): void {
  if (value === undefined) return;
  if (!isRecord(value)) throw new AcceptanceBindingError("unbound imported acceptance cannot assert a snapshot");
  const authoritative = ["prior_audit_hmac", "execution_state", "verification_state", "cancellation_state", "artifact_digest", "snapshot_digest", "observed_at"];
  if (authoritative.some(key => value[key] !== undefined)) {
    throw new AcceptanceBindingError("unbound imported acceptance cannot supply authoritative snapshot claims");
  }
}

function buildUnboundTarget(): DerivedTarget {
  const artifact: AcceptanceTargetArtifact = {
    artifact_digest: null,
    artifact_id: "unbound_import",
    artifact_kind: "untrusted_import",
    binding: "unbound_import",
  };
  const withoutDigest = {
    audit_seq: 0,
    prior_audit_hmac: "genesis",
    execution_state: "unknown",
    verification_state: "UNKNOWN_LEGACY" as const,
    cancellation_state: "unknown",
    artifact_digest: null,
  } satisfies Omit<AcceptanceTargetSnapshot, "snapshot_digest">;
  return {
    artifact,
    snapshot: { ...withoutDigest, snapshot_digest: computeTargetSnapshotDigest(withoutDigest) },
  };
}

function deriveTarget(
  events: readonly AuditEvent[],
  executionId: string,
  input: AcceptanceRecordInput,
  imported: boolean,
): DerivedTarget {
  const selector = normalizeArtifactSelector(input.target_artifact);
  const requestedSeq = requestedAuditSequence(input);
  const latest = latestTargetEvent(events, executionId);
  const targetEvent = requestedSeq === undefined ? latest : targetEventAt(events, executionId, requestedSeq);
  if (requestedSeq !== undefined && targetEvent === undefined) {
    if (imported && requestedSeq === 0) return buildUnboundTarget();
    throw new AcceptanceBindingError("target_audit_seq does not identify an event in the verified target execution");
  }

  const cutoff = targetEvent === undefined ? [] : events.filter(event => event.execution_id === executionId && event.seq <= targetEvent.seq);
  const evidence = artifactEvidenceFor(cutoff, executionId);
  if (evidence.length === 0) {
    if (!imported) throw new AcceptanceBindingError("target execution has no verified audit-backed artifactEvidenceFor evidence");
    if (Object.keys(selector).some(key => key !== "artifactKind")) {
      throw new AcceptanceBindingError("unbound imported acceptance cannot bind a caller artifact claim without audit evidence");
    }
    assertUnboundSnapshotAbsent(input.target_snapshot);
    return buildUnboundTarget();
  }
  if (targetEvent === undefined) throw new AcceptanceBindingError("target execution has artifact evidence but no target audit event");
  const selected = selectArtifactEvidence(evidence, executionId, selector);
  const artifact = derivedArtifact(executionId, selected, selector);
  const snapshot = derivedSnapshot(targetEvent, cutoff, artifact, evidence);
  assertSnapshotClaimsMatch(input.target_snapshot, snapshot);
  return { artifact, snapshot };
}

function matchesCurrentReviewTarget(
  events: readonly AuditEvent[],
  record: AcceptanceRecord,
  expected: unknown,
): boolean {
  if (!matchesAcceptanceReviewTarget(record, expected)) {
    return false;
  }
  try {
    const current = deriveTarget(events, expected.target_execution, {
      target_execution: expected.target_execution,
      target_artifact: {
        artifact_id: expected.artifact_id,
        artifact_digest: expected.artifact_digest,
      },
      evaluation_kind: "outcome",
      evaluation_result: "accepted_by_evaluator",
    }, false);
    return current.artifact.artifact_id === expected.artifact_id
      && current.artifact.artifact_digest === expected.artifact_digest
      && current.snapshot.snapshot_digest === expected.snapshot_digest;
  } catch (error) {
    if (error instanceof AcceptanceBindingError) return false;
    throw error;
  }
}

function composeAppendGuards(
  ...guards: Array<AuditAppendGuard | undefined>
): AuditAppendGuard | undefined {
  const applicable = guards.filter((guard): guard is AuditAppendGuard => guard !== undefined);
  if (applicable.length === 0) return undefined;
  return (events) => {
    let allowed = true;
    for (const guard of applicable) {
      if (!guard(events)) allowed = false;
    }
    return allowed;
  };
}

function normalizedImportForRequest(value: unknown): AcceptanceImportProvenance | undefined {
  const errors: string[] = [];
  const normalized = normalizeImportProvenance(value, errors);
  if (errors.length > 0) throw new AcceptanceRecordValidationError(errors);
  return normalized;
}

function buildBoundRecord(
  input: AcceptanceRecordInput,
  events: readonly AuditEvent[],
  now: () => Date,
): AcceptanceRecord {
  const identityErrors: string[] = [];
  const targetExecution = normalizeTargetExecution(input.target_execution, input.execution_id, identityErrors);
  if (identityErrors.length > 0) throw new AcceptanceRecordValidationError(identityErrors);
  const imported = input.import_provenance !== undefined;
  const importProvenance = normalizedImportForRequest(input.import_provenance);
  const target = deriveTarget(events, targetExecution.execution_id, input, imported);
  const candidate: Record<string, unknown> = {
    acceptance_id: input.acceptance_id ?? `accept_${randomUUID()}`,
    schema_version: input.schema_version ?? ACCEPTANCE_SCHEMA_VERSION,
    target_execution: targetExecution,
    target_run_id: input.target_run_id !== undefined ? input.target_run_id : targetExecution.run_id,
    target_plan_hash: input.target_plan_hash !== undefined ? input.target_plan_hash : targetExecution.plan_hash,
    target_decision_id: input.target_decision_id !== undefined ? input.target_decision_id : targetExecution.decision_id,
    target_artifact: target.artifact,
    target_snapshot: target.snapshot,
    evaluation_kind: input.evaluation_kind,
    evaluation_result: input.evaluation_result,
    attribution: input.attribution ?? unknownAttribution(),
    recorded_at: input.recorded_at ?? now().toISOString(),
    ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
    ...(input.supersedes_acceptance_id === undefined ? {} : { supersedes_acceptance_id: input.supersedes_acceptance_id }),
    ...(input.withdraws_acceptance_id === undefined ? {} : { withdraws_acceptance_id: input.withdraws_acceptance_id }),
  };
  if (importProvenance !== undefined) {
    candidate.import_provenance = {
      ...importProvenance,
      // Local binding proves only that the imported evidence can be related to
      // this audit chain.  It does not erase the imported/untrusted origin.
      untrusted: true,
    } satisfies AcceptanceImportProvenance;
  }
  const result = normalizeRecord(candidate);
  if (!result.valid || result.record === undefined) throw new AcceptanceRecordValidationError(result.errors);
  return result.record;
}

function sameJson(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function assertCanonicalUnboundTarget(record: AcceptanceRecord): void {
  const canonical = buildUnboundTarget();
  if (!sameJson(record.target_artifact, canonical.artifact)) {
    throw new AcceptanceBindingError("unbound imported artifact identity does not match the canonical unbound target");
  }
  if (!sameJson(record.target_snapshot, canonical.snapshot)) {
    throw new AcceptanceBindingError("unbound imported snapshot does not match the canonical unbound target");
  }
  if (record.target_run_id !== null || record.target_plan_hash !== null || record.target_decision_id !== null) {
    throw new AcceptanceBindingError("unbound imported target identity may not assert local run, plan, or decision bindings");
  }
}

/** Re-derive and verify the stored binding inside the append critical section. */
function assertRecordEvidenceBound(record: AcceptanceRecord, events: readonly AuditEvent[]): void {
  if (record.target_artifact.binding === "unbound_import") {
    if (record.import_provenance?.untrusted !== true) throw new AcceptanceBindingError("unbound imported acceptance is not marked untrusted");
    assertCanonicalUnboundTarget(record);
    return;
  }
  const targetEvent = targetEventAt(events, record.target_execution, record.target_snapshot.audit_seq);
  if (targetEvent === undefined) throw new AcceptanceBindingError("target snapshot event disappeared before acceptance append");
  const targetEvents = events.filter(event => event.execution_id === record.target_execution && event.seq <= targetEvent.seq);
  const evidence = artifactEvidenceFor(targetEvents, record.target_execution);
  const storedSelector: ArtifactSelector = {
    artifactId: record.target_artifact.artifact_id,
    ...(record.target_artifact.artifact_digest === null ? {} : { digest: record.target_artifact.artifact_digest }),
    ...(record.target_artifact.node_id === undefined ? {} : { nodeId: record.target_artifact.node_id }),
    ...(record.target_artifact.artifact_path === undefined ? {} : { path: record.target_artifact.artifact_path }),
  };
  const selected = selectArtifactEvidence(evidence, record.target_execution, storedSelector);
  const derivedArtifact = derivedArtifactForStored(record.target_execution, selected, record.target_artifact.artifact_kind);
  const derived = derivedSnapshot(targetEvent, targetEvents, derivedArtifact, evidence);
  if (!sameJson(derivedArtifact, record.target_artifact)) throw new AcceptanceBindingError("stored artifact identity does not match artifactEvidenceFor");
  if (!sameJson(derived, record.target_snapshot)) throw new AcceptanceBindingError("stored acceptance snapshot does not match trusted audit replay");
}

function derivedArtifactForStored(executionId: string, evidence: ArtifactEvidence, artifactKind: string): AcceptanceTargetArtifact {
  return {
    artifact_digest: evidence.sha256,
    artifact_id: artifactIdentity(executionId, evidence),
    artifact_kind: artifactKind,
    binding: "audit_evidence",
    node_id: evidence.nodeId,
    artifact_path: evidence.path,
    evidence_seq: evidence.seq,
  };
}

/**
 * Production acceptance-append admission.  This is intentionally independent
 * of the caller's optional guard: the durable writer calls it before admission
 * and again inside the append critical section.  A caller can therefore only
 * make a valid append more restrictive, never make an invalid one acceptable.
 */
export function assertAcceptanceAppendBinding(
  fields: Record<string, unknown>,
  events: readonly AuditEvent[],
  envelopeExecutionId: string,
): AcceptanceRecord {
  const validation = validateAcceptanceEventFields(
    ACCEPTANCE_RECORDED_EVENT,
    fields,
    envelopeExecutionId,
  );
  if (!validation.valid || validation.record === undefined) {
    throw new AcceptanceRecordValidationError(validation.errors);
  }
  const record = validation.record;
  if (events.some(event => event.event === ACCEPTANCE_RECORDED_EVENT && event.acceptance_id === record.acceptance_id)) {
    throw new AcceptanceBindingError(`acceptance_id ${record.acceptance_id} already exists`);
  }
  assertRecordEvidenceBound(record, events);
  assertAcceptanceFinality(record, events);
  return record;
}

export interface AcceptanceWriteResult {
  record: AcceptanceRecord;
  event: AuditEvent;
}

/**
 * Append an immutable evaluation record through the only acceptance writer.
 * The record and its binding are revalidated against the verified event list
 * while AuditLog's append lock is held.
 */
export function recordAcceptance(
  log: AuditLog,
  input: AcceptanceRecordInput,
  now: () => Date = () => new Date(),
  options: AcceptanceWriteOptions = {},
): AcceptanceWriteResult {
  let record: AcceptanceRecord;
  try {
    record = buildBoundRecord(input, log.read(), now);
  } catch (error) {
    // A supplied expected target may fail the unlocked construction check
    // after the current history has already moved. This is only a fast,
    // non-authoritative stale rejection; the append-lock guard remains the
    // required authority for the race where history moves afterward.
    if (options.expectedReviewTarget !== undefined && error instanceof AcceptanceBindingError) {
      throw new AcceptanceTargetStaleError();
    }
    throw error;
  }
  // Advisory fast rejection only. The same assertion is authoritatively
  // checked again by the composed guard against the verified snapshot held
  // under AuditLog's append lock.
  if (options.expectedReviewTarget !== undefined
    && !matchesAcceptanceReviewTarget(record, options.expectedReviewTarget)) {
    throw new AcceptanceTargetStaleError();
  }
  let freshnessDenied = false;
  const freshnessGuard = options.expectedReviewTarget === undefined
    ? undefined
    : (events: readonly AuditEvent[]): boolean => {
        const allowed = matchesCurrentReviewTarget(events, record, options.expectedReviewTarget);
        if (!allowed) freshnessDenied = true;
        return allowed;
      };
  const appendGuard = composeAppendGuards(options.appendGuard, freshnessGuard);
  const event = log.appendAcceptance(record.target_execution, { ...record }, appendGuard);
  if (event === null) {
    if (freshnessDenied) throw new AcceptanceTargetStaleError();
    throw new AcceptanceBindingError("acceptance append was denied by the audit boundary");
  }
  return { record, event };
}

export const appendAcceptanceRecord = recordAcceptance;

/** Convenience form for callers that need only the immutable record value. */
export function recordAcceptanceRecord(
  log: AuditLog,
  input: AcceptanceRecordInput,
): AcceptanceRecord {
  return recordAcceptance(log, input).record;
}

/** Evidence-only events do not change the operational review target. */
function isHumanGovernanceEvent(event: string): boolean {
  return event === ACCEPTANCE_RECORDED_EVENT || event === "OPERATOR_FEEDBACK_RECORDED" || event === "OWNER_SIGNOFF_RECORDED";
}

/** Read-only reuse of the G5/G7-A canonical derivation; no evaluation is written. */
export function deriveGovernanceReviewTarget(events: readonly AuditEvent[], executionId: string, artifactId?: string) {
  return deriveTarget(events, executionId, {
    target_execution: executionId,
    ...(artifactId === undefined ? {} : { target_artifact: { artifact_id: artifactId } }),
    evaluation_kind: "diagnostic", evaluation_result: "acknowledged",
  }, false);
}
export function governanceReviewTargets(events: readonly AuditEvent[], executionId: string) {
  return artifactEvidenceFor(events, executionId).map(evidence =>
    deriveGovernanceReviewTarget(events, executionId, artifactIdentity(executionId, evidence)));
}
