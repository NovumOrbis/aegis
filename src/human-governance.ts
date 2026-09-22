/** G7 evidence only: never an input to execution, verification or release authority. */
import { createHash, randomUUID } from "crypto";
import { AuditLog, type AuditEvent } from "./audit-log.js";
import { deriveGovernanceReviewTarget, type AcceptanceReviewTargetAssertion } from "./acceptance-record.js";
import { isValidExecutionId } from "./execution-id.js";
import { listRuns } from "./run-store.js";
import type { ProjectContext } from "./project-context.js";
import { governanceProjectBinding, withAuthenticatedPrincipal, type OperatorPrincipal, type OwnerEligibility } from "./operator-principal.js";

export const FEEDBACK_EVENT = "OPERATOR_FEEDBACK_RECORDED" as const;
export const SIGNOFF_EVENT = "OWNER_SIGNOFF_RECORDED" as const;
export function isHumanEvidenceEvent(event: string): boolean { return event === FEEDBACK_EVENT || event === SIGNOFF_EVENT; }
export class HumanEvidenceError extends Error {
  constructor(readonly code: string) { super(code); this.name = "HumanEvidenceError"; }
}
interface EvidenceBase {
  version: 1;
  project: string;
  execution_id: string;
  run_id: string | null;
  principal: OperatorPrincipal;
  recorded_at: string;
  comment: string;
  evidence_digest: string;
}
export interface OperatorFeedbackRecord extends EvidenceBase {
  feedback_id: string;
  kind: "operator" | "pilot";
}
export interface OwnerSignoffRecord extends EvidenceBase {
  signoff_id: string;
  kind: "owner_acknowledgement";
  review_target: AcceptanceReviewTargetAssertion;
  target_audit_seq: number;
  eligibility: OwnerEligibility;
  registry_revision: number;
}
type HumanRecord = OperatorFeedbackRecord | OwnerSignoffRecord;
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
}
function digest(value: object): string { return createHash("sha256").update(canonical(value)).digest("hex"); }
function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join() === keys.sort().join();
}
function fail(code = "HUMAN_EVIDENCE_INVALID"): never { throw new HumanEvidenceError(code); }
const uuid = (v: unknown) => typeof v === "string" && /^[0-9a-f-]{36}$/.test(v);
export function parseReviewAssertion(value: unknown, executionId: string): AcceptanceReviewTargetAssertion {
  if (!exact(value, ["target_execution", "artifact_id", "artifact_digest", "snapshot_digest"]) || value.target_execution !== executionId || typeof value.artifact_id !== "string" || !/^[A-Za-z0-9_.:@+-]{1,256}$/.test(value.artifact_id) || ![value.artifact_digest, value.snapshot_digest].every(x => typeof x === "string" && /^[0-9a-f]{64}$/.test(x))) fail("INVALID_REVIEW_TARGET");
  return value as unknown as AcceptanceReviewTargetAssertion;
}
export function currentAssertion(events: readonly AuditEvent[], executionId: string, artifactId?: string): AcceptanceReviewTargetAssertion {
  const target = deriveGovernanceReviewTarget(events, executionId, artifactId);
  return { target_execution: executionId, artifact_id: target.artifact.artifact_id, artifact_digest: target.artifact.artifact_digest!, snapshot_digest: target.snapshot.snapshot_digest };
}
// The admission map is private. Passing arbitrary fields/callbacks to AuditLog cannot mint evidence.
const admissions = new WeakMap<object, { log: AuditLog; event: string; execution: string; build: (events: readonly AuditEvent[]) => HumanRecord }>();
export function admitHumanEvidence(ticket: object, log: AuditLog, event: string, execution: string, events: readonly AuditEvent[]): Record<string, unknown> {
  const admission = admissions.get(ticket); admissions.delete(ticket);
  if (!admission || admission.log !== log || admission.event !== event || admission.execution !== execution) fail("HUMAN_EVIDENCE_APPEND_BOUNDARY");
  const record = admission.build(events);
  validateHumanRecord(record, event, execution, record.project, events);
  return { human_evidence: record };
}
/** Client input contains intent only; all identity/context/provenance is server-owned. */
export function recordHumanEvidence(ctx: ProjectContext, executionId: string, credential: unknown, input: unknown, registryPath?: string): HumanRecord {
  if (!isValidExecutionId(executionId) || !input || typeof input !== "object") fail("INVALID_HUMAN_REQUEST");
  const obj = input as Record<string, unknown>;
  const owner = obj.kind === "owner_acknowledgement";
  if (!exact(obj, owner ? ["kind", "comment", "review_target"] : ["kind", "comment"]) || !["operator", "pilot", "owner_acknowledgement"].includes(obj.kind as string) || typeof obj.comment !== "string" || !obj.comment.trim() || obj.comment.length > 4000) fail("INVALID_HUMAN_REQUEST");
  const kind = obj.kind as HumanRecord["kind"], comment = obj.comment;
  const assertion = owner ? parseReviewAssertion(obj.review_target, executionId) : null;
  const project = governanceProjectBinding(ctx);
  return withAuthenticatedPrincipal(credential, project, owner, (principal, eligibility, revision) => {
    const log = new AuditLog(ctx.auditLogPath);
    const ticket = {};
    const event = owner ? SIGNOFF_EVENT : FEEDBACK_EVENT;
    admissions.set(ticket, { log, event, execution: executionId, build: events => {
      if (!events.some(e => e.execution_id === executionId && !isHumanEvidenceEvent(e.event))) fail("EXECUTION_NOT_FOUND");
      if (projectHumanEvidence(events, executionId, project).integrity !== "valid") fail();
      const run = listRuns(ctx).find(r => r.executionId === executionId);
      const base = { version: 1 as const, project, execution_id: executionId, run_id: run?.id ?? null, principal, comment, recorded_at: new Date().toISOString() };
      let raw: Omit<OperatorFeedbackRecord, "evidence_digest"> | Omit<OwnerSignoffRecord, "evidence_digest">;
      if (owner) {
        let current: AcceptanceReviewTargetAssertion;
        try { current = currentAssertion(events, executionId, assertion!.artifact_id); } catch { return fail("OWNER_TARGET_STALE"); }
        if (canonical(current) !== canonical(assertion)) fail("OWNER_TARGET_STALE");
        const target = deriveGovernanceReviewTarget(events, executionId, assertion!.artifact_id);
        raw = { ...base, kind: "owner_acknowledgement", signoff_id: randomUUID(), review_target: current, target_audit_seq: target.snapshot.audit_seq, eligibility: eligibility!, registry_revision: revision };
      } else raw = { ...base, kind: kind as "operator" | "pilot", feedback_id: randomUUID() };
      return { ...raw, evidence_digest: digest(raw) } as HumanRecord;
    } });
    try {
      const appended = log.appendHumanEvidence(event, executionId, ticket);
      return appended.human_evidence as HumanRecord;
    } finally { admissions.delete(ticket); }
  }, registryPath);
}
function validateHumanRecord(value: unknown, event: string, execution: string, project: string, prior: readonly AuditEvent[]): HumanRecord {
  const owner = event === SIGNOFF_EVENT;
  const common = ["version", "project", "execution_id", "run_id", "principal", "recorded_at", "comment", "evidence_digest", "kind"];
  if (!exact(value, [...common, ...(owner ? ["signoff_id", "review_target", "target_audit_seq", "eligibility", "registry_revision"] : ["feedback_id"])])) fail();
  const v = value;
  if (v.version !== 1 || v.project !== project || v.execution_id !== execution || !isValidExecutionId(execution) || (v.run_id !== null && (typeof v.run_id !== "string" || !v.run_id || v.run_id.length > 256)) || typeof v.comment !== "string" || !v.comment.trim() || v.comment.length > 4000 || typeof v.recorded_at !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v.recorded_at) || !Number.isFinite(Date.parse(v.recorded_at))) fail();
  if (!exact(v.principal, ["principal_id", "display_name"]) || !uuid(v.principal.principal_id) || typeof v.principal.display_name !== "string" || !v.principal.display_name.trim() || v.principal.display_name.length > 160) fail();
  const { evidence_digest, ...raw } = v;
  if (evidence_digest !== digest(raw)) fail();
  if (!prior.some(e => e.execution_id === execution && !isHumanEvidenceEvent(e.event))) fail();
  const recordId = owner ? v.signoff_id : v.feedback_id;
  if (!uuid(recordId) || prior.some(e => isHumanEvidenceEvent(e.event) && ((e.human_evidence as HumanRecord | undefined)?.[owner ? "signoff_id" as keyof HumanRecord : "feedback_id" as keyof HumanRecord] === recordId))) fail();
  if (owner) {
    if (v.kind !== "owner_acknowledgement" || !Number.isSafeInteger(v.registry_revision) || (v.registry_revision as number) < 1 || !Number.isSafeInteger(v.target_audit_seq)) fail();
    const assertion = parseReviewAssertion(v.review_target, execution);
    const eligibility = v.eligibility;
    if (!exact(eligibility, ["project", "principal_id", "grant_id", "granted_at", "active"]) || eligibility.project !== project || eligibility.principal_id !== v.principal.principal_id || eligibility.active !== true || !uuid(eligibility.grant_id) || typeof eligibility.granted_at !== "string" || !Number.isFinite(Date.parse(eligibility.granted_at)) || eligibility.granted_at > v.recorded_at) fail();
    // Historical replay checks the original chain and captured grant, never today's registry.
    const target = deriveGovernanceReviewTarget(prior, execution, assertion.artifact_id);
    if (target.snapshot.audit_seq !== v.target_audit_seq || canonical(currentAssertion(prior, execution, assertion.artifact_id)) !== canonical(assertion)) fail();
  } else if (!["operator", "pilot"].includes(v.kind as string)) fail();
  return value as unknown as HumanRecord;
}
export function projectHumanEvidence(events: readonly AuditEvent[], executionId: string, project: string) {
  const feedback: OperatorFeedbackRecord[] = [], ownerAcknowledgements: OwnerSignoffRecord[] = [];
  try {
    for (let i = 0; i < events.length; i++) {
      const event = events[i]!;
      if (event.execution_id !== executionId || !isHumanEvidenceEvent(event.event)) continue;
      const record = validateHumanRecord(event.human_evidence, event.event, executionId, project, events.slice(0, i));
      if (record.kind === "owner_acknowledgement") ownerAcknowledgements.push(record); else feedback.push(record);
    }
    return { feedback, ownerAcknowledgements, integrity: "valid" as const, authorityEffect: "none" as const };
  } catch { return { feedback: [], ownerAcknowledgements: [], integrity: "invalid" as const, authorityEffect: "none" as const }; }
}
