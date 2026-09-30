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
  // PA-8: a known v3 implement node's captured artifact subject is missing,
  // unauthenticated, or unsupported — never a quality verdict.
  ...ARTIFACT_REASON_CODES,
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
  ...ARTIFACT_REASON_CODES,
]);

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
  if (state === "SKIPPED") return reason === "policy_layer2_not_required" || reason === "precondition_failed_static";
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
 * INCOMPLETE/UNVERIFIED — never UNKNOWN_LEGACY. A static precondition skip
 * (LS-1) stays SKIPPED, which is not VERIFIED.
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
  if (result.state === "UNKNOWN_LEGACY" ||
      (result.state === "SKIPPED" && result.reasonCode !== "precondition_failed_static")) {
    const recorded = ordered(nodeEvents)
      .map(reasonFromEvent)
      .filter((reason): reason is ArtifactReasonCode => isArtifactReasonCode(reason))
      .at(-1);
    return unverified(recorded ?? (scope === null ? "artifact_subject_invalid" : "artifact_subject_absent"));
  }
  return result;
}

function deriveNodeVerificationFromInput(input: NodeVerificationInput): NodeVerificationResult {
  const allEvents = asEvents(input);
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
  const staticFailed = staticEvents.some((event) => event.event === "AUDIT_FAIL");
  const layer2Events = ordered(events.filter(isTerminalLayer2Event));

  if (staticFailed && layer2Required) {
    return {
      state: "SKIPPED",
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

function executionNodeResults(input: ExecutionVerificationInput): NodeVerificationResult[] {
  const supplied = input.nodeResults ?? input.nodes;
  if (supplied !== undefined) return [...supplied];
  if (input.nodeInputs !== undefined) return input.nodeInputs.map(deriveNodeVerificationFromInput);

  const events = asEvents(input);
  const ids = input.requiredNodeIds ?? input.nodeIds ?? nodeIdsFromEvents(events);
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

  const unverified = nodeResults.find((result) => result.state === "UNVERIFIED");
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
