/**
 * P4-B — pure verification-state and status authority.
 *
 * This module interprets evidence. It deliberately does not read or write
 * audit logs, select reviewers, call providers, or mutate any consumer state.
 */

import { BADGE_THRESHOLDS } from "./quality-thresholds.js";
import type { QualityBadge } from "./quality-scorer.js";
import { ARTIFACT_REASON_CODES, isArtifactReasonCode, type ArtifactReasonCode } from "./artifact-scope.js";
import { artifactReceiptProblem, planArtifactEvidence, type PlanArtifactEvidence } from "./artifact-subject.js";

export const PERSISTED_VERIFICATION_STATES = [
  "VERIFIED",
  "UNVERIFIED",
  "SKIPPED",
] as const;

export const READ_SIDE_VERIFICATION_STATES = ["UNKNOWN_LEGACY"] as const;

export type PersistedVerificationState = (typeof PERSISTED_VERIFICATION_STATES)[number];
export type ReadSideVerificationState = (typeof READ_SIDE_VERIFICATION_STATES)[number];
export type VerificationState = PersistedVerificationState | ReadSideVerificationState;

export const VERIFICATION_REASON_CODES = [
  "verified_pass",
  "verified_fail",
  "reviewer_assignment_absent",
  "reviewer_assignment_malformed",
  "reviewer_credential_absent",
  "reviewer_unauthorized",
  "reviewer_forbidden",
  "reviewer_provider_unavailable",
  "reviewer_network_error",
  "reviewer_timeout",
  "reviewer_invalid_response",
  "reviewer_exception",
  "reviewer_identity_divergence",
  "policy_layer2_not_required",
  "precondition_failed_static",
  "legacy_no_evidence",
  // CVC-1: a task of the execution's authoritative plan never completed, or
  // the plan's task binding itself is contradictory — never a quality verdict.
  "planned_task_not_completed",
  "planned_task_binding_invalid",
  // PA-8: a known v3 implement node's captured artifact subject is missing,
  // unauthenticated, or unsupported — never a quality verdict.
  ...ARTIFACT_REASON_CODES,
  // I-01: the task completed in an earlier process and the run was re-entered;
  // the post-run audit never ran for it — never a quality verdict.
  "audit_not_run_after_recovery",
  // Read-side only: the Layer-2 report came from an injected test transport (a deterministic stub, no model invoked).
  // Never persisted by a real review; derived from explicit reviewer provenance.
  "reviewer_test_transport",
] as const;

export type VerificationReasonCode = (typeof VERIFICATION_REASON_CODES)[number];

export const VERIFICATION_LAYERS = ["static", "llm_judge", "consistency"] as const;
export type VerificationLayer = (typeof VERIFICATION_LAYERS)[number];

export const MAX_UNVERIFIED_SCORE = BADGE_THRESHOLDS.Platinum - 1;

/** A deliberately small structural view of an audit event. */
export interface VerificationEvidence {
  readonly event?: string;
  readonly audit_layer?: unknown;
  readonly node_id?: unknown;
  readonly seq?: unknown;
  readonly [key: string]: unknown;
}

export interface NodeVerificationInput {
  readonly nodeId?: string;
  readonly node_id?: string;
  readonly events?: readonly VerificationEvidence[];
  readonly auditEvents?: readonly VerificationEvidence[];
  readonly requiredLayers?: readonly VerificationLayer[];
  readonly layer2Required?: boolean;
  /** `true` identifies a scope governed by the post-P4 contract. */
  readonly postP4?: boolean;
}

export interface NodeVerificationResult {
  readonly state: VerificationState;
  readonly reasonCode: VerificationReasonCode;
  readonly requiredLayers: readonly VerificationLayer[];
  readonly layersRun: readonly VerificationLayer[];
  readonly nodeId?: string;
  readonly complete: boolean;
}

export interface ExecutionVerificationInput {
  readonly events?: readonly VerificationEvidence[];
  readonly auditEvents?: readonly VerificationEvidence[];
  readonly nodeResults?: readonly NodeVerificationResult[];
  readonly nodes?: readonly NodeVerificationResult[];
  readonly nodeInputs?: readonly NodeVerificationInput[];
  readonly requiredNodeIds?: readonly string[];
  readonly nodeIds?: readonly string[];
  readonly requiredLayers?: readonly VerificationLayer[];
  readonly layer2Required?: boolean;
  readonly postP4?: boolean;
}

export interface ExecutionVerificationResult {
  readonly state: VerificationState;
  readonly reasonCode: VerificationReasonCode;
  readonly requiredLayers: readonly VerificationLayer[];
  readonly layersRun: readonly VerificationLayer[];
  readonly nodeResults: readonly NodeVerificationResult[];
  readonly complete: boolean;
}

export interface BadgeEligibility {
  readonly maxBadge: QualityBadge;
  readonly allowVerifiedWording: boolean;
}

const REASON_CODE_SET = new Set<string>(VERIFICATION_REASON_CODES);
const LAYER_SET = new Set<string>(VERIFICATION_LAYERS);
const OPERATIONAL_UNVERIFIED_CODES = new Set<VerificationReasonCode>([
  "reviewer_assignment_absent",
  "reviewer_assignment_malformed",
  "reviewer_credential_absent",
  "reviewer_unauthorized",
  "reviewer_forbidden",
  "reviewer_provider_unavailable",
  "reviewer_network_error",
  "reviewer_timeout",
  "reviewer_invalid_response",
  "reviewer_exception",
  "reviewer_identity_divergence",
  "audit_not_run_after_recovery",
  "reviewer_test_transport",
  "planned_task_not_completed",
  "planned_task_binding_invalid",
  // A6: a failed static precondition is not a waiver; the node is unverified.
  "precondition_failed_static",
  ...ARTIFACT_REASON_CODES,
]);

/** `reviewer_model` / `reviewer_provenance.reviewer_transport` value recorded when a Judge report came from an injected test transport. */
export const INJECTED_REVIEWER_TRANSPORT = "injected_test_transport";

/** True only when the record EXPLICITLY names the injected test transport; legacy/absent provenance never matches. */
function isInjectedTestTransport(event: VerificationEvidence): boolean {
  const provenance = (event as Record<string, unknown>)["reviewer_provenance"];
  const transport = isRecord(provenance) ? provenance["reviewer_transport"] : undefined;
  return transport === INJECTED_REVIEWER_TRANSPORT || (event as Record<string, unknown>)["reviewer_model"] === INJECTED_REVIEWER_TRANSPORT;
}

/**
 * A model-review (llm_judge) AUDIT_PASS / AUDIT_FAIL whose own record names the injected test transport: a simulated
 * review, not a model verdict. Nothing is inferred: a record without that explicit marker (every legacy record) is not
 * simulated.
 */
export function isSimulatedReviewEvent(event: { readonly event?: unknown; readonly [key: string]: unknown }): boolean {
  return (event.event === "AUDIT_PASS" || event.event === "AUDIT_FAIL") &&
    event["audit_layer"] === "llm_judge" &&
    isInjectedTestTransport(event as VerificationEvidence);
}

export interface AuditEventCounts {
  /** Every AUDIT_PASS / AUDIT_FAIL, simulated or not (the historical raw event rate). */
  readonly rawPass: number;
  readonly rawFail: number;
  /** The same counts without simulated model reviews: the review-quality basis. */
  readonly reviewPass: number;
  readonly reviewFail: number;
  /** Simulated model-review events left out of the review-quality counts. */
  readonly simulated: number;
}

export function countAuditEvents(events: readonly { readonly event?: unknown; readonly [key: string]: unknown }[]): AuditEventCounts {
  let rawPass = 0; let rawFail = 0; let reviewPass = 0; let reviewFail = 0; let simulated = 0;
  for (const e of events) {
    if (e.event !== "AUDIT_PASS" && e.event !== "AUDIT_FAIL") continue;
    const pass = e.event === "AUDIT_PASS";
    if (pass) rawPass++; else rawFail++;
    if (isSimulatedReviewEvent(e)) { simulated++; continue; }
    if (pass) reviewPass++; else reviewFail++;
  }
  return { rawPass, rawFail, reviewPass, reviewFail, simulated };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isLayer(value: unknown): value is VerificationLayer {
  return typeof value === "string" && LAYER_SET.has(value);
}

function isState(value: unknown): value is VerificationState {
  return value === "VERIFIED" || value === "UNVERIFIED" || value === "SKIPPED" || value === "UNKNOWN_LEGACY";
}

function isReasonCode(value: unknown): value is VerificationReasonCode {
  return typeof value === "string" && REASON_CODE_SET.has(value);
}

function asEvents(input: NodeVerificationInput | ExecutionVerificationInput): readonly VerificationEvidence[] {
  return input.events ?? input.auditEvents ?? [];
}

function stableUnique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

function normalizeLayers(values: readonly unknown[]): VerificationLayer[] {
  return stableUnique(values.filter(isLayer));
}

function eventLayer(event: VerificationEvidence): VerificationLayer | undefined {
  return isLayer(event.audit_layer) ? event.audit_layer : undefined;
}

function eventNodeId(event: VerificationEvidence): string | undefined {
  return typeof event.node_id === "string" ? event.node_id : undefined;
}

function ordered(events: readonly VerificationEvidence[]): VerificationEvidence[] {
  return events
    .map((event, index) => ({ event, index }))
    .sort((a, b) => {
      const aSeq = typeof a.event.seq === "number" ? a.event.seq : undefined;
      const bSeq = typeof b.event.seq === "number" ? b.event.seq : undefined;
      if (aSeq !== undefined && bSeq !== undefined && aSeq !== bSeq) return aSeq - bSeq;
      if (aSeq !== undefined) return -1;
      if (bSeq !== undefined) return 1;
      return a.index - b.index;
    })
    .map(({ event }) => event);
}

function readField(event: VerificationEvidence, names: readonly string[]): unknown {
  for (const name of names) {
    if (name in event) return event[name];
  }
  return undefined;
}

function reasonFromEvent(event: VerificationEvidence): VerificationReasonCode | undefined {
  const value = readField(event, [
    "verification_reason_code",
    "verificationReasonCode",
    "reason_code",
    "reasonCode",
  ]);
  return isReasonCode(value) ? value : undefined;
}

function stateFromEvent(event: VerificationEvidence): VerificationState | undefined {
  const value = readField(event, ["verification_state", "verificationState"]);
  return isState(value) ? value : undefined;
}

function classifyFailure(event: VerificationEvidence): VerificationReasonCode | undefined {
  const explicit = reasonFromEvent(event);
  if (explicit !== undefined) return explicit;

  const status = readField(event, ["http_status", "httpStatus", "status"]);
  if (status === 401) return "reviewer_unauthorized";
  if (status === 403) return "reviewer_forbidden";
  if (typeof status === "number" && status >= 500 && status <= 599) {
    return "reviewer_provider_unavailable";
  }

  const text = [
    readField(event, ["error", "error_code", "errorCode"]),
    readField(event, ["message", "detail"]),
  ]
    .filter((value): value is string => typeof value === "string")
    .join(" ")
    .toLowerCase();
  if (text.includes("timeout") || text.includes("timed out")) return "reviewer_timeout";
  if (text.includes("network") || text.includes("connection") || text.includes("fetch")) {
    return "reviewer_network_error";
  }
  if (text.includes("invalid") && text.includes("response")) return "reviewer_invalid_response";
  if (text.includes("exception") || text.includes("threw")) return "reviewer_exception";
  if (text.includes("credential") || text.includes("api key") || text.includes("no key")) {
    return "reviewer_credential_absent";
  }
  if (text.includes("assignment") && text.includes("malformed")) return "reviewer_assignment_malformed";
  if (text.includes("assignment") && text.includes("absent")) return "reviewer_assignment_absent";
  return undefined;
}

function isIdentityDivergent(event: VerificationEvidence): boolean {
  const explicit = readField(event, ["identity_divergence", "identityDivergence", "identity_diverged"]);
  if (explicit === true) return true;

  const before = readField(event, ["reviewer_identity_before", "identity_before", "invocation_identity_before"]);
  const after = readField(event, ["reviewer_identity_after", "identity_after", "invocation_identity_after"]);
  if (before !== undefined && after !== undefined && JSON.stringify(before) !== JSON.stringify(after)) return true;

  const expected = readField(event, ["expected_reviewer_identity", "expectedReviewerIdentity"]);
  const actual = readField(event, ["reviewer_identity", "reviewerIdentity", "invocation_identity"]);
  return expected !== undefined && actual !== undefined && JSON.stringify(expected) !== JSON.stringify(actual);
}

function isTerminalLayer2Event(event: VerificationEvidence): boolean {
  return eventLayer(event) === "llm_judge" && (
    event.event === "AUDIT_PASS" ||
    event.event === "AUDIT_FAIL" ||
    event.event === "AUDIT_SKIPPED" ||
    stateFromEvent(event) !== undefined ||
    reasonFromEvent(event) !== undefined
  );
}

function resolveRequiredLayers(input: NodeVerificationInput, events: readonly VerificationEvidence[]): VerificationLayer[] {
  if (input.requiredLayers !== undefined) return normalizeLayers(input.requiredLayers);

  const fromEvents: unknown[] = [];
  for (const event of events) {
    for (const field of ["required_layers", "requiredLayers", "layers_required", "layersRequired"]) {
      const value = event[field];
      if (Array.isArray(value)) fromEvents.push(...value);
    }
    if (event.layer2_required === true || event.layer2Required === true) fromEvents.push("llm_judge");
  }
  const eventLayers = normalizeLayers(fromEvents);
  if (input.layer2Required === true && !eventLayers.includes("llm_judge")) eventLayers.push("llm_judge");
  if (input.layer2Required === false && eventLayers.includes("llm_judge")) {
    return eventLayers.filter((layer) => layer !== "llm_judge");
  }
  return eventLayers;
}

function filterNodeEvents(nodeId: string | undefined, events: readonly VerificationEvidence[]): VerificationEvidence[] {
  if (nodeId === undefined) return [...events];
  return events.filter((event) => {
    const eventId = eventNodeId(event);
    return eventId === nodeId || (eventLayer(event) === "consistency" && (eventId === undefined || eventId === "*"));
  });
}

function inferPostP4(input: NodeVerificationInput, events: readonly VerificationEvidence[]): boolean {
  if (input.postP4 !== undefined) return input.postP4;
  return events.some((event) =>
    stateFromEvent(event) !== undefined ||
    reasonFromEvent(event) !== undefined ||
    event.post_p4 === true ||
    event.postP4 === true ||
    event.layer2_required === true ||
    event.layer2Required === true
  );
}

function assignmentFailure(events: readonly VerificationEvidence[]): VerificationReasonCode | undefined {
  for (const event of events) {
    const reason = reasonFromEvent(event);
    if (reason === "reviewer_assignment_absent" || reason === "reviewer_assignment_malformed") return reason;
    if (event.assignment_malformed === true || event.assignmentMalformed === true) return "reviewer_assignment_malformed";
    if (event.assignment_engaged === false || event.assignmentEngaged === false) return "reviewer_assignment_absent";
  }
  return undefined;
}

function latest(events: readonly VerificationEvidence[]): VerificationEvidence | undefined {
  return ordered(events).at(-1);
}

function invalidTerminalReason(event: VerificationEvidence): VerificationReasonCode {
  return classifyFailure(event) ?? "reviewer_invalid_response";
}

function compatible(state: VerificationState, reason: VerificationReasonCode): boolean {
  if (state === "VERIFIED") return reason === "verified_pass";
  if (state === "SKIPPED") return reason === "policy_layer2_not_required";
  if (state === "UNVERIFIED") return OPERATIONAL_UNVERIFIED_CODES.has(reason);
  return reason === "legacy_no_evidence";
}

/**
 * PA-8 VERIFIED invariant for a known v3 implement node (event-only).
 *
 * VERIFIED survives only when the latest terminal Layer-2 event is an actual
 * artifact Judge PASS whose receipt equals the approved declared scope,
 * recomputes its manifest digest, equals the referenced NODE_COMPLETED
 * capture (including the response digest), and recomputes its invocation
 * call id from reviewer_input_digest. Static PASS alone, consistency PASS
 * alone, a response-only PASS, a policy skip, or a historical subjectless
 * receipt never satisfies it. A known v3 implement node without a subject is
 * INCOMPLETE/UNVERIFIED — never UNKNOWN_LEGACY. A static precondition
 * failure (LS-1) is UNVERIFIED (A6), which is not VERIFIED.
 */
function enforceArtifactSubject(
  result: NodeVerificationResult,
  nodeId: string,
  scope: readonly string[] | null,
  allEvents: readonly VerificationEvidence[],
  nodeEvents: readonly VerificationEvidence[],
): NodeVerificationResult {
  const unverified = (reasonCode: VerificationReasonCode): NodeVerificationResult => ({
    ...result,
    state: "UNVERIFIED",
    reasonCode,
    complete: false,
  });
  if (result.state === "VERIFIED") {
    const terminal = latest(nodeEvents.filter(isTerminalLayer2Event));
    if (terminal === undefined || terminal.event !== "AUDIT_PASS") return unverified("artifact_subject_absent");
    const problem = artifactReceiptProblem(nodeId, terminal, allEvents, scope);
    return problem === null ? result : unverified(problem);
  }
  if (result.state === "UNKNOWN_LEGACY" || result.state === "SKIPPED") {
    const recorded = ordered(nodeEvents)
      .map(reasonFromEvent)
      .filter((reason): reason is ArtifactReasonCode => isArtifactReasonCode(reason))
      .at(-1);
    return unverified(recorded ?? (scope === null ? "artifact_subject_invalid" : "artifact_subject_absent"));
  }
  return result;
}

/**
 * CVC-1 — the execution's planned task inventory, read from PLAN_CREATED.
 *
 * `absent`: no PLAN_CREATED carries a `nodes` list (legacy evidence; the
 * pre-existing compatibility contract applies). `invalid`: the PLAN_CREATED
 * records disagree (plan hash, node list, node count or execution id), or the
 * list is empty, malformed, duplicated, contains "*", or contradicts its own
 * node_count — no complete verification can rest on it. `trusted`: exactly
 * one consistent inventory; every listed task is owed verification.
 */
type PlannedTaskBinding =
  | { readonly kind: "absent" }
  | { readonly kind: "invalid" }
  | { readonly kind: "trusted"; readonly planned: readonly string[] };

function plannedTaskBinding(events: readonly VerificationEvidence[]): PlannedTaskBinding {
  const plans = events.filter((event) => event.event === "PLAN_CREATED");
  if (!plans.some((plan) => plan["nodes"] !== undefined)) return { kind: "absent" };
  const keys = new Set(plans.map((plan) => JSON.stringify([
    plan["execution_id"] ?? null, plan["plan_hash"] ?? null, plan["nodes"] ?? null, plan["node_count"] ?? null,
  ])));
  if (keys.size !== 1) return { kind: "invalid" };
  const plan = plans[0]!;
  const nodes = plan["nodes"];
  if (!Array.isArray(nodes) || nodes.length === 0 ||
      !nodes.every((id): id is string => typeof id === "string" && id.length > 0 && id !== "*") ||
      new Set(nodes).size !== nodes.length) return { kind: "invalid" };
  if (plan["node_count"] !== undefined && plan["node_count"] !== nodes.length) return { kind: "invalid" };
  return { kind: "trusted", planned: nodes };
}

const LIFECYCLE_EVENTS = new Set(["NODE_STARTED", "NODE_COMPLETED", "NODE_FAILED"]);

/**
 * A planned task completed only when its own latest lifecycle record (exact
 * node id; never "*" or another task) is NODE_COMPLETED. Conflicting records
 * at one seq establish nothing.
 */
function plannedTaskCompleted(nodeId: string, events: readonly VerificationEvidence[]): boolean {
  const own = events.filter((event) => eventNodeId(event) === nodeId && LIFECYCLE_EVENTS.has(String(event.event)));
  const bySeq = new Map<number, unknown>();
  for (const event of own) {
    if (typeof event.seq !== "number") continue;
    if (bySeq.has(event.seq) && bySeq.get(event.seq) !== event.event) return false;
    bySeq.set(event.seq, event.event);
  }
  return latest(own)?.event === "NODE_COMPLETED";
}

function deriveNodeVerificationFromInput(input: NodeVerificationInput): NodeVerificationResult {
  const allEvents = asEvents(input);
  const nodeId = input.nodeId ?? input.node_id;
  const base = deriveNodeVerificationFromPlanEvidence(input, allEvents);
  // CVC-1: a task of the trusted plan that never completed is owed and
  // unearned — never VERIFIED, SKIPPED or UNKNOWN_LEGACY. A substantive
  // negative verdict it did receive keeps its own reason.
  if (nodeId === undefined || base.reasonCode === "verified_fail") return base;
  const binding = plannedTaskBinding(allEvents);
  if (binding.kind !== "trusted" || !binding.planned.includes(nodeId) || plannedTaskCompleted(nodeId, allEvents)) {
    return base;
  }
  return { ...base, state: "UNVERIFIED", reasonCode: "planned_task_not_completed", complete: false };
}

function deriveNodeVerificationFromPlanEvidence(
  input: NodeVerificationInput,
  allEvents: readonly VerificationEvidence[],
): NodeVerificationResult {
  const nodeId = input.nodeId ?? input.node_id;
  const base = deriveNodeVerificationFromEvidence(input, allEvents);
  const plan = planArtifactEvidence(allEvents);
  if (plan.versionClass === "unknown") {
    // An unknown planner format fails closed for every scope.
    return { ...base, state: "UNVERIFIED", reasonCode: "artifact_subject_invalid", complete: false };
  }
  if (nodeId === undefined || plan.versionClass !== "v3" || !plan.scopes.has(nodeId)) return base;
  return enforceArtifactSubject(
    base,
    nodeId,
    plan.scopes.get(nodeId) ?? null,
    allEvents,
    filterNodeEvents(nodeId, allEvents),
  );
}

function deriveNodeVerificationFromEvidence(
  input: NodeVerificationInput,
  allEvents: readonly VerificationEvidence[],
): NodeVerificationResult {
  const nodeId = input.nodeId ?? input.node_id;
  const events = filterNodeEvents(nodeId, allEvents);
  const requiredLayers = resolveRequiredLayers(input, events);
  const layer2Required = requiredLayers.includes("llm_judge");
  const postP4 = inferPostP4(input, events) || layer2Required;
  const layersRun = normalizeLayers(events.map(eventLayer));
  const staticEvents = events.filter((event) => eventLayer(event) === "static");
  // A6: judge by the latest static record, so a later static pass is not
  // overridden by an earlier failure.
  const staticFailed = latest(staticEvents)?.event === "AUDIT_FAIL";
  const layer2Events = ordered(events.filter(isTerminalLayer2Event));

  // A6 (2026-11-15 remediation): a failed static layer means the node did not
  // earn verification. It was previously projected SKIPPED ("not owed"),
  // which made it learning-eligible and let the dashboard show it as waived.
  // It is UNVERIFIED whether or not Layer 2 was required, and records written
  // by earlier builds (verification_state SKIPPED) are corrected here on read.
  if (staticFailed) {
    return {
      state: "UNVERIFIED",
      reasonCode: "precondition_failed_static",
      requiredLayers,
      layersRun,
      ...(nodeId === undefined ? {} : { nodeId }),
      complete: true,
    };
  }

  if (!layer2Required) {
    const explicit = latest(layer2Events);
    if (explicit !== undefined) {
      const state = stateFromEvent(explicit);
      const reason = reasonFromEvent(explicit);
      if (state !== undefined && reason !== undefined && compatible(state, reason)) {
        return {
          state,
          reasonCode: reason,
          requiredLayers,
          layersRun,
          ...(nodeId === undefined ? {} : { nodeId }),
          complete: true,
        };
      }
    }
    if (input.layer2Required === false || events.some((event) => reasonFromEvent(event) === "policy_layer2_not_required")) {
      return {
        state: "SKIPPED",
        reasonCode: "policy_layer2_not_required",
        requiredLayers,
        layersRun,
        ...(nodeId === undefined ? {} : { nodeId }),
        complete: true,
      };
    }
    return {
      state: postP4 ? "SKIPPED" : "UNKNOWN_LEGACY",
      reasonCode: postP4 ? "policy_layer2_not_required" : "legacy_no_evidence",
      requiredLayers,
      layersRun,
      ...(nodeId === undefined ? {} : { nodeId }),
      complete: true,
    };
  }

  if (layer2Events.length === 0) {
    return {
      state: "UNVERIFIED",
      reasonCode: assignmentFailure(events) ?? "reviewer_assignment_absent",
      requiredLayers,
      layersRun,
      ...(nodeId === undefined ? {} : { nodeId }),
      complete: false,
    };
  }

  if (events.some(isIdentityDivergent)) {
    return {
      state: "UNVERIFIED",
      reasonCode: "reviewer_identity_divergence",
      requiredLayers,
      layersRun,
      ...(nodeId === undefined ? {} : { nodeId }),
      complete: false,
    };
  }

  const terminal = latest(layer2Events)!;
  const state = stateFromEvent(terminal);
  const reason = reasonFromEvent(terminal);
  // A deterministic stub is not a model review: the historical record is untouched, but the projection (and so every
  // dashboard, score and badge built on it) never reads it as a real-model verdict.
  if (isInjectedTestTransport(terminal) && (reason === "verified_pass" || reason === "verified_fail")) {
    return {
      state: "UNVERIFIED",
      reasonCode: "reviewer_test_transport",
      requiredLayers,
      layersRun,
      ...(nodeId === undefined ? {} : { nodeId }),
      complete: false,
    };
  }
  if (state !== undefined && reason !== undefined && compatible(state, reason)) {
    // A completed review can produce a substantive negative verdict. Keep the
    // reason code, but normalize the persisted success-shaped state before it
    // reaches state-based score, badge, dashboard, or learning consumers.
    const normalizedState: VerificationState = state === "VERIFIED" && reason === "verified_fail"
      ? "UNVERIFIED"
      : state;
    return {
      state: normalizedState,
      reasonCode: reason,
      requiredLayers,
      layersRun,
      ...(nodeId === undefined ? {} : { nodeId }),
      complete: true,
    };
  }

  return {
    state: "UNVERIFIED",
    reasonCode: invalidTerminalReason(terminal),
    requiredLayers,
    layersRun,
    ...(nodeId === undefined ? {} : { nodeId }),
    complete: false,
  };
}

export function deriveNodeVerification(input: NodeVerificationInput): NodeVerificationResult;
export function deriveNodeVerification(
  nodeId: string,
  events: readonly VerificationEvidence[],
  options?: Omit<NodeVerificationInput, "nodeId" | "node_id" | "events" | "auditEvents">,
): NodeVerificationResult;
export function deriveNodeVerification(
  inputOrNodeId: NodeVerificationInput | string,
  eventsArg?: readonly VerificationEvidence[],
  options: Omit<NodeVerificationInput, "nodeId" | "node_id" | "events" | "auditEvents"> = {},
): NodeVerificationResult {
  if (typeof inputOrNodeId === "string") {
    return deriveNodeVerificationFromInput({ ...options, nodeId: inputOrNodeId, events: eventsArg ?? [] });
  }
  return deriveNodeVerificationFromInput(inputOrNodeId);
}

function nodeIdsFromEvents(events: readonly VerificationEvidence[]): string[] {
  const observed = events.map(eventNodeId).filter((id): id is string => id !== undefined && id !== "*");
  // PA-8: every known v3 implement node is an owed scope even when it left no
  // node-scoped event, so an execution cannot look VERIFIED without it.
  const plan: PlanArtifactEvidence = planArtifactEvidence(events);
  const owed = plan.versionClass === "v3" ? [...plan.scopes.keys()] : [];
  return stableUnique([...observed, ...owed]);
}

/** CVC-1: the ids an execution owes — the caller's or observed ids plus every trusted planned task. */
function owedNodeIds(ids: readonly string[], binding: PlannedTaskBinding): string[] {
  return stableUnique([...ids, ...(binding.kind === "trusted" ? binding.planned : [])]);
}

function executionNodeResults(input: ExecutionVerificationInput): NodeVerificationResult[] {
  const supplied = input.nodeResults ?? input.nodes;
  if (supplied !== undefined) return [...supplied];
  if (input.nodeInputs !== undefined) return input.nodeInputs.map(deriveNodeVerificationFromInput);

  const events = asEvents(input);
  const ids = owedNodeIds(input.requiredNodeIds ?? input.nodeIds ?? nodeIdsFromEvents(events), plannedTaskBinding(events));
  if (ids.length > 0) {
    return ids.map((nodeId) => {
      const nodeInput = {
        nodeId,
        events,
        ...(input.requiredLayers === undefined ? {} : { requiredLayers: input.requiredLayers }),
        ...(input.layer2Required === undefined ? {} : { layer2Required: input.layer2Required }),
        ...(input.postP4 === undefined ? {} : { postP4: input.postP4 }),
      } satisfies NodeVerificationInput;
      return deriveNodeVerificationFromInput(nodeInput);
    });
  }
  const nodeInput = {
    events,
    ...(input.requiredLayers === undefined ? {} : { requiredLayers: input.requiredLayers }),
    ...(input.layer2Required === undefined ? {} : { layer2Required: input.layer2Required }),
    ...(input.postP4 === undefined ? {} : { postP4: input.postP4 }),
  } satisfies NodeVerificationInput;
  return [deriveNodeVerificationFromInput(nodeInput)];
}

function deriveExecutionFromInput(input: ExecutionVerificationInput): ExecutionVerificationResult {
  const nodeResults = executionNodeResults(input);
  const requiredLayers = normalizeLayers(nodeResults.flatMap((result) => result.requiredLayers));
  const layersRun = normalizeLayers(nodeResults.flatMap((result) => result.layersRun));

  // Negative evidence is terminal semantic evidence, not an operational
  // uncertainty. It must be checked before unresolved or skipped scopes so a
  // later positive event cannot turn a failed execution into verified-pass.
  // Consistency is whole-execution evidence and therefore must be inspected
  // from the original event stream rather than only from per-node results.
  const events = asEvents(input);
  const hasVerifiedFailure = nodeResults.some(
    (result) => result.reasonCode === "verified_fail",
  ) || events.some(
    (event) => eventLayer(event) === "llm_judge" &&
      reasonFromEvent(event) === "verified_fail",
  );
  const hasConsistencyFailure = events.some(
    (event) => eventLayer(event) === "consistency" && event.event === "AUDIT_FAIL",
  );
  if (hasVerifiedFailure || hasConsistencyFailure) {
    return {
      state: "UNVERIFIED",
      reasonCode: "verified_fail",
      requiredLayers,
      layersRun,
      nodeResults,
      complete: nodeResults.length > 0 && nodeResults.every((result) => result.complete),
    };
  }

  // CVC-1: contradictory plan task evidence, then an owed planned task that
  // never completed, outrank any per-task reason — an incomplete execution is
  // the execution-level fact, whatever its completed tasks earned.
  const supplied = input.nodeResults !== undefined || input.nodes !== undefined || input.nodeInputs !== undefined;
  if (!supplied && plannedTaskBinding(events).kind === "invalid") {
    return {
      state: "UNVERIFIED",
      reasonCode: "planned_task_binding_invalid",
      requiredLayers,
      layersRun,
      nodeResults,
      complete: false,
    };
  }
  const unverified = nodeResults.find((result) => result.reasonCode === "planned_task_not_completed") ??
    nodeResults.find((result) => result.state === "UNVERIFIED");
  if (unverified !== undefined) {
    return {
      state: "UNVERIFIED",
      reasonCode: unverified.reasonCode,
      requiredLayers,
      layersRun,
      nodeResults,
      complete: false,
    };
  }
  const legacy = nodeResults.find((result) => result.state === "UNKNOWN_LEGACY");
  if (legacy !== undefined) {
    return {
      state: "UNKNOWN_LEGACY",
      reasonCode: "legacy_no_evidence",
      requiredLayers,
      layersRun,
      nodeResults,
      complete: false,
    };
  }
  if (nodeResults.length === 0) {
    return {
      state: "UNKNOWN_LEGACY",
      reasonCode: "legacy_no_evidence",
      requiredLayers,
      layersRun,
      nodeResults,
      complete: false,
    };
  }
  // A skipped/uncertain scope has not earned an execution-level verified pass.
  // Preserve the existing SKIPPED vocabulary and reason so product surfaces
  // remain unchanged, but make it absorbing when mixed with verified scopes.
  const skipped = nodeResults.find((result) => result.state === "SKIPPED");
  return {
    state: skipped !== undefined ? "SKIPPED" : "VERIFIED",
    reasonCode: skipped?.reasonCode ?? "verified_pass",
    requiredLayers,
    layersRun,
    nodeResults,
    complete: nodeResults.every((result) => result.complete),
  };
}

export function deriveExecutionVerification(input: ExecutionVerificationInput): ExecutionVerificationResult;
export function deriveExecutionVerification(
  nodeResults: readonly NodeVerificationResult[],
): ExecutionVerificationResult;
export function deriveExecutionVerification(
  inputOrResults: ExecutionVerificationInput | readonly NodeVerificationResult[],
): ExecutionVerificationResult {
  return Array.isArray(inputOrResults)
    ? deriveExecutionFromInput({ nodeResults: inputOrResults })
    : deriveExecutionFromInput(inputOrResults as ExecutionVerificationInput);
}

/**
 * WP-1A (F9) — what a run's verification actually covered, task by task.
 *
 * `declared_artifacts`: every plan task was VERIFIED over its approved declared
 * files as captured (authenticated receipt). `response_only`: every plan task
 * was VERIFIED over its returned response alone. `mixed`: every plan task was
 * VERIFIED, some over declared files and some over the response only.
 * `not_established`: no plan evidence, an unknown planner format, or at least
 * one plan task without a VERIFIED verdict of its own — no whole-run scope can
 * be claimed. A response-only verdict reviews what the response says; any
 * action or check it reports is a claim, never execution evidence.
 *
 * WP-1A R1 (C4): the scope never contradicts the execution authority. A
 * positive kind requires `deriveExecutionVerification` to be VERIFIED too, and
 * a task with any recorded negative verdict (an AUDIT_FAIL or a verified_fail,
 * in any order relative to a later PASS) is never listed as verified. The id
 * lists are per-task facts; only `kind` is a run-level claim.
 */
export type VerificationScopeKind = "declared_artifacts" | "mixed" | "response_only" | "not_established";

export interface VerificationScope {
  readonly kind: VerificationScopeKind;
  readonly declaredArtifactNodeIds: readonly string[];
  readonly responseOnlyNodeIds: readonly string[];
  readonly unestablishedNodeIds: readonly string[];
}

/** Derive {@link VerificationScope} from the execution's own audit events (display only). */
export function deriveVerificationScope(events: readonly VerificationEvidence[]): VerificationScope {
  const plan = planArtifactEvidence(events);
  const planCreated = [...events].reverse().find((event) => event.event === "PLAN_CREATED");
  const listed = Array.isArray(planCreated?.["nodes"])
    ? (planCreated["nodes"] as unknown[]).filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  const nodeIds = stableUnique(listed.length > 0 ? listed : [...plan.nodeTypes.keys()]);
  const execution = deriveExecutionFromInput({ events });
  const declaredArtifactNodeIds: string[] = [];
  const responseOnlyNodeIds: string[] = [];
  const unestablishedNodeIds: string[] = [];
  for (const nodeId of nodeIds) {
    const result = deriveNodeVerificationFromInput({ nodeId, events });
    const contradicted = filterNodeEvents(nodeId, events).some(
      (event) => event.event === "AUDIT_FAIL" || reasonFromEvent(event) === "verified_fail",
    );
    if (result.state !== "VERIFIED" || result.reasonCode !== "verified_pass" || contradicted) {
      unestablishedNodeIds.push(nodeId);
    }
    else if (plan.versionClass === "v3" && plan.scopes.has(nodeId)) declaredArtifactNodeIds.push(nodeId);
    else responseOnlyNodeIds.push(nodeId);
  }
  const kind: VerificationScopeKind =
    plan.versionClass === "unknown" || nodeIds.length === 0 || unestablishedNodeIds.length > 0 ||
      execution.state !== "VERIFIED"
      ? "not_established"
      : responseOnlyNodeIds.length === 0
        ? "declared_artifacts"
        : declaredArtifactNodeIds.length === 0 ? "response_only" : "mixed";
  return { kind, declaredArtifactNodeIds, responseOnlyNodeIds, unestablishedNodeIds };
}

/**
 * WP-1A R2 — the execution-bound qualification that travels with a recorded
 * quality verdict (RunRecord.quality, `quality-score`).
 *
 * Four separate facts, never merged:
 *   - the numeric score / badge            → score of the recorded audit results
 *   - `verificationState` (beside this)     → the recorded reviewer verdict
 *   - `kind` + id lists                     → the scope of verified evidence
 *   - `allPlannedTasksCompleted`            → whether every PLANNED task finished
 * `everyPlannedTaskVerified` is the only whole-run claim: every task of the
 * bound plan completed AND carries its own VERIFIED verdict, at the scope in
 * `kind`. Only events of `executionId` are read; anything missing, malformed
 * or contradictory fails closed (`not_established` / false).
 */
export interface RunVerificationScope extends VerificationScope {
  readonly executionId: string | null;
  readonly plannedNodeIds: readonly string[];
  readonly completedPlannedNodeIds: readonly string[];
  readonly allPlannedTasksCompleted: boolean;
  readonly everyPlannedTaskVerified: boolean;
  readonly label: string;
  readonly limitation: string;
}

export const VERIFICATION_SCOPE_TEXT: Readonly<Record<VerificationScopeKind, { label: string; note: string }>> = {
  declared_artifacts: {
    label: "DECLARED-ARTIFACT VERIFICATION SCOPE",
    note: "Every planned task was verified over its approved declared files as captured when it completed. This does not cover the whole repository, undeclared changes, or the current working tree.",
  },
  mixed: {
    label: "MIXED VERIFICATION SCOPE",
    note: "Some tasks were verified over their declared files as captured; the others were verified on their returned response only, and anything those responses say was done or checked is a claim, not execution evidence. The score and badge do not mean the whole run was verified against files.",
  },
  response_only: {
    label: "RESPONSE-ONLY VERIFICATION SCOPE",
    note: "Every task was verified on its returned response only. No file was verified, and anything a response says was done or checked is a claim, not execution evidence.",
  },
  not_established: {
    label: "VERIFICATION SCOPE NOT ESTABLISHED",
    note: "The recorded evidence does not establish what was verified, so the score and badge support no file-level or whole-run verification claim.",
  },
};

/** Which planned tasks completed, matched by exact id; `null` when the plan binding cannot be trusted. */
function plannedCompletionFromEvents(events: readonly VerificationEvidence[]): { planned: string[]; completed: string[] } | null {
  const plans = new Map<string, VerificationEvidence>();
  for (const event of events) {
    if (event.event !== "PLAN_CREATED") continue;
    plans.set(JSON.stringify([event["plan_hash"] ?? null, event["nodes"] ?? null, event["node_count"] ?? null]), event);
  }
  if (plans.size !== 1) return null;
  const plan = [...plans.values()][0]!;
  const nodes = plan["nodes"];
  if (!Array.isArray(nodes) || nodes.length === 0 ||
      !nodes.every((id): id is string => typeof id === "string" && id.length > 0 && id !== "*") ||
      new Set(nodes).size !== nodes.length) return null;
  const planned = nodes as string[];
  if (plan["node_count"] !== undefined && plan["node_count"] !== planned.length) return null;
  const lifecycle = events.filter((event) =>
    event.event === "NODE_STARTED" || event.event === "NODE_COMPLETED" || event.event === "NODE_FAILED");
  // A terminal record for "*" or an unplanned task is never completion evidence — it voids the claim.
  if (lifecycle.some((event) => event.event !== "NODE_STARTED" && !planned.includes(String(event["node_id"])))) return null;
  const completed: string[] = [];
  for (const nodeId of planned) {
    const own = lifecycle.filter((event) => event["node_id"] === nodeId);
    if (own.length > 1 && own.some((event) => typeof event.seq !== "number" || !Number.isFinite(event.seq))) return null;
    const bySeq = new Map<unknown, string | undefined>();
    for (const event of own) {
      if (bySeq.has(event.seq) && bySeq.get(event.seq) !== event.event) return null;
      bySeq.set(event.seq, event.event);
    }
    const last = own.reduce<VerificationEvidence | undefined>(
      (acc, event) => acc === undefined || (event.seq as number) > (acc.seq as number) ? event : acc, undefined);
    if (last?.event === "NODE_COMPLETED") completed.push(nodeId);
  }
  return { planned, completed };
}

/** Derive {@link RunVerificationScope} for exactly one execution (display/report only). */
export function deriveRunVerificationScope(
  executionId: string | undefined | null,
  events: readonly VerificationEvidence[],
): RunVerificationScope {
  const id = typeof executionId === "string" && executionId.length > 0 ? executionId : null;
  const own = id === null ? [] : events.filter((event) => event["execution_id"] === id);
  const completion = own.length > 0 ? plannedCompletionFromEvents(own) : null;
  const scope = own.length > 0 ? deriveVerificationScope(own) : undefined;
  const allPlannedTasksCompleted = completion !== null && completion.completed.length === completion.planned.length;
  // A positive scope needs every planned task completed as well as verified.
  const kind: VerificationScopeKind = scope !== undefined && allPlannedTasksCompleted ? scope.kind : "not_established";
  const everyPlannedTaskVerified = kind !== "not_established";
  const unestablished = kind === "not_established" && scope !== undefined
    ? stableUnique([...scope.unestablishedNodeIds, ...(completion?.planned ?? []).filter((n) => !(completion?.completed ?? []).includes(n))])
    : [...(scope?.unestablishedNodeIds ?? [])];
  const text = VERIFICATION_SCOPE_TEXT[kind];
  const limitation = everyPlannedTaskVerified
    ? text.note
    : `${text.note} The recorded verdict (verificationState) covers only the audit results present; it does not certify the whole run.` +
      (completion === null
        ? " Which planned tasks completed is not established."
        : allPlannedTasksCompleted ? "" : ` Planned tasks not completed: ${completion.planned.filter((n) => !completion.completed.includes(n)).join(", ")}.`);
  return {
    executionId: id,
    kind,
    declaredArtifactNodeIds: [...(scope?.declaredArtifactNodeIds ?? [])],
    responseOnlyNodeIds: [...(scope?.responseOnlyNodeIds ?? [])],
    unestablishedNodeIds: unestablished,
    plannedNodeIds: [...(completion?.planned ?? [])],
    completedPlannedNodeIds: [...(completion?.completed ?? [])],
    allPlannedTasksCompleted,
    everyPlannedTaskVerified,
    label: text.label,
    limitation,
  };
}

export function applyVerificationCap(score: number, state: VerificationState): number {
  return state === "UNVERIFIED" ? Math.min(score, MAX_UNVERIFIED_SCORE) : score;
}

export function badgeEligibility(state: VerificationState): BadgeEligibility {
  return {
    maxBadge: state === "UNVERIFIED" ? "Gold" : "Platinum",
    allowVerifiedWording: state === "VERIFIED",
  };
}

export function isLearningEligible(state: VerificationState): boolean {
  return state === "VERIFIED" || state === "SKIPPED";
}
