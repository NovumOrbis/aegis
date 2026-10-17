/**
 * WP-3 (F1/F3/F6) — read-side lifecycle and plan-approval projection.
 *
 * Pure, no I/O, never written back. It projects what an execution's own audit
 * events establish, keeping distinct facts distinct:
 *
 *   - a plan was generated (PLAN_CREATED) — never approval. PLAN_CREATED's
 *     `approved_by` is a legacy plan-creation marker (the runtime always writes
 *     "auto"); it is not read here and is never evidence of any approval;
 *   - policy said it would auto-execute (POLICY_DECISION.auto_execute) — never
 *     approval either; a plan gate may still be required;
 *   - an approval request exists (SCHEDULE_DECISION plan_approval pending);
 *   - an approval decision was recorded (approved/rejected, bound to the
 *     request by plan_hash/decision_id);
 *   - who decided — the recorded attribution, which in this schema can never
 *     establish a verified human identity;
 *   - execution actually began (EXECUTION_STARTED or node activity).
 *
 * Contradictory evidence (execution or completion while the gate is pending or
 * rejected, conflicting or unbound decisions) projects "unknown" — never an
 * affirmative running or success claim. A terminal ABORTED/cancellation is
 * never overridden by a later non-terminal event.
 */

import type { AuditEvent } from "./audit-log.js";
import { analyzeCancellation } from "./cancellation.js";
import { isAttributionV1 } from "./operator-attribution.js";
import { isHumanCancellation } from "./run-store.js";

export type PlanApprovalGateState =
  | "not_observed"   // no plan_approval gate event in this execution's log
  | "pending"        // a request exists and no bound decision follows it
  | "approved"       // a bound approval decision was recorded
  | "rejected"       // a bound rejection decision was recorded
  | "conflicting"    // more than one distinct decision row, or decisions across rounds (EXT-02)
  | "unbound";       // a decision not positively bound to this plan/request (EXT-01)

/**
 * What the recorded attribution says about who decided. There is deliberately
 * no "verified" value: AttributionV1 carries no identity evidence that could
 * establish one (a dashboard credential is shared; an assertion is self-made).
 */
export type ApproverIdentity =
  | "not_established"            // actor_kind unknown (e.g. dashboard shared credential)
  | "self_asserted_unverified"   // actor_kind human_asserted
  | "automation"                 // a runtime component
  | "not_recorded";              // no (valid) attribution on the decision

export interface PlanApprovalGateProjection {
  state: PlanApprovalGateState;
  /** True only for a bound approved/rejected decision (state approved|rejected). */
  decisionRecorded: boolean;
  /** The decision event's own `source` (e.g. "dashboard", "terminal"), when recorded. */
  decisionSource: string | null;
  /**
   * The audit `seq` of the decision this projection describes, so a display
   * attaches `approverIdentity` only to that event (C2-04), never to an
   * earlier round's or a duplicate decision.
   */
  decisionSeq: number | null;
  approverIdentity: ApproverIdentity | null;
}

export type ExecutionLifecycle =
  | "planning"                 // no approval request/decision and no execution evidence yet
  | "waiting_for_approval"
  | "approved_not_started"     // approval decision recorded, execution has not begun
  | "running"
  | "completed"
  | "failed"
  | "rejected"
  | "cancelling"
  | "cancellation_unconfirmed"
  | "cancelled"
  | "unknown";

// C2-02: a blocked or timed-out task is also evidence that execution began.
const EXECUTION_EVIDENCE = new Set([
  "EXECUTION_STARTED", "NODE_STARTED", "NODE_COMPLETED", "NODE_FAILED", "NODE_BLOCKED", "NODE_TIMEOUT",
]);
// R4C-02: rows only execution writes — the dispatch claim, deliberate rounds
// and retries, and invocations/audits scoped to a task. Plan-agent calls and
// whole-run ("*") or plan-approval audits are not task execution.
const TASK_SCOPED_EVIDENCE = new Set([
  "INVOCATION_ADMITTED", "INVOCATION_SETTLED", "AUDIT_PASS", "AUDIT_FAIL", "AUDIT_UNVERIFIED", "AUDIT_SKIPPED",
]);
const EXECUTION_ONLY = new Set(["EXECUTION_DISPATCH_CLAIMED", "NODE_ROUND_STARTED", "NODE_ROUND_COMPLETED", "NODE_RETRY"]);

// FR-01: only the post-completion review layers prove a task ran. Admission
// audits (capability feasibility, policy decision, plan approval, workspace)
// can name a task id yet are written before — or instead of — execution.
const REVIEW_LAYERS = new Set(["static", "llm_judge", "consistency"]);

function isExecutionEvidence(e: AuditEvent): boolean {
  if (EXECUTION_EVIDENCE.has(e.event) || EXECUTION_ONLY.has(e.event)) return true;
  if (!TASK_SCOPED_EVIDENCE.has(e.event)) return false;
  const node = e["node_id"];
  if (typeof node !== "string" || node.length === 0 || node === "*" || node === "plan_approval") return false;
  // R4-E02: only a real string naming a review layer counts; arrays, objects,
  // numbers, null or a missing field never establish execution.
  if (!e.event.startsWith("AUDIT_")) return true;
  const layer = e["audit_layer"];
  return typeof layer === "string" && REVIEW_LAYERS.has(layer);
}

function str(e: AuditEvent, key: string): string | undefined {
  const v = e[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function scoped(events: readonly AuditEvent[], executionId?: string): readonly AuditEvent[] {
  return executionId === undefined ? events : events.filter(e => e.execution_id === executionId);
}

const POLICY_REASONS = new Set(["autoExecute", "auto_execute", "autoexecute"]);

function approverIdentityOf(e: AuditEvent): ApproverIdentity {
  // Recorded attribution wins; the reason is consulted only without it.
  const attribution = e["attribution"];
  const decidedBy = attribution !== null && typeof attribution === "object"
    ? (attribution as Record<string, unknown>)["decided_by"]
    : undefined;
  if (isAttributionV1(decidedBy)) {
    if (decidedBy.actor_kind === "automation") return "automation";
    if (decidedBy.actor_kind === "human_asserted") return "self_asserted_unverified";
    return "not_established";
  }
  // A legacy gate opened by policy (no person was asked) names its reason.
  const reason = e["reason"];
  if (typeof reason === "string" && POLICY_REASONS.has(reason)) return "automation";
  return "not_recorded";
}

/**
 * EXT-01: an identifier binds only when both sides carry the same non-blank
 * string. Absence (or whitespace) is never equality.
 */
function id(e: AuditEvent, key: string): string | undefined {
  const v = e[key];
  return typeof v === "string" && v.trim().length > 0 ? v : undefined;
}
function same(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && a === b;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>).sort()
      .map(k => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

/**
 * EXT-02 / R4A-03: only a byte-for-byte identical row delivered twice
 * (transport replay) collapses to one. Separately recorded rows — or two rows
 * that share a seq/hmac but differ in content — stay distinct.
 */
function distinctRows(rows: readonly AuditEvent[]): AuditEvent[] {
  const seen = new Set<string>();
  const out: AuditEvent[] = [];
  for (const row of rows) {
    const key = canonical(row);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

/**
 * R4A-01: the legacy policy-opened gate, explicitly discriminated — an
 * approval written by policy (method "auto"), naming a policy reason, carrying
 * no human attribution or human-facing source, and answering no request. A
 * plan hash it carries must be this plan's.
 */
function isLegacyPolicyApproval(d: AuditEvent, planHash: string | undefined): boolean {
  const reason = d["reason"];
  const source = d["source"];
  if (d["outcome"] !== "approved" || d["method"] !== "auto") return false;
  if (typeof reason !== "string" || !POLICY_REASONS.has(reason)) return false;
  if (d["attribution"] !== undefined) return false;
  if (source !== undefined && source !== "policy") return false;
  // R4B-03: when the plan names a hash, the row must carry that same hash.
  if (planHash !== undefined ? !same(id(d, "plan_hash"), planHash) : d["plan_hash"] !== undefined) return false;
  return true;
}

interface GateEvaluation {
  projection: PlanApprovalGateProjection;
  /** The single bound decision row, when there is one. */
  decision?: AuditEvent;
}

function evaluateGate(events: readonly AuditEvent[]): GateEvaluation {
  const none = (state: PlanApprovalGateState): GateEvaluation =>
    ({ projection: { state, decisionRecorded: false, decisionSource: null, decisionSeq: null, approverIdentity: null } });
  const bound = (decision: AuditEvent): GateEvaluation => ({
    decision,
    projection: {
      state: decision["outcome"] === "approved" ? "approved" : "rejected",
      decisionRecorded: true,
      decisionSource: str(decision, "source") ?? null,
      decisionSeq: typeof decision.seq === "number" ? decision.seq : null,
      approverIdentity: approverIdentityOf(decision),
    },
  });

  const gates = distinctRows(events.filter(e => e.event === "SCHEDULE_DECISION" && e["gate"] === "plan_approval"));
  if (gates.length === 0) return none("not_observed");

  // Every gate row must belong to one execution (callers that omit the id).
  if (new Set(gates.map(g => g.execution_id)).size > 1) return none("unbound");

  // R4A-06: the plan identity itself must be single and must precede the gate.
  const plans = distinctRows(events.filter(e => e.event === "PLAN_CREATED"));
  // R4C-03: the runtime writes PLAN_CREATED once; two distinct plan rows bind nothing.
  if (plans.length > 1) return none("unbound");
  const planHash = plans.length > 0 ? id(plans[0]!, "plan_hash") : undefined;
  const firstPlanIndex = plans.length > 0 ? events.indexOf(plans[0]!) : -1;

  const pendings = gates.filter(g => g["outcome"] === "pending");
  const decisions = gates.filter(g => g["outcome"] !== "pending");
  const lastPendingIndex = pendings.length > 0 ? gates.lastIndexOf(pendings[pendings.length - 1]!) : -1;
  if (decisions.some(d => events.indexOf(d) < firstPlanIndex)) return none("unbound");
  if (pendings.some(p => events.indexOf(p) < firstPlanIndex)) return none("unbound");

  if (pendings.length > 0) {
    const request = pendings[pendings.length - 1]!;
    const ph = id(request, "plan_hash");
    const did = id(request, "decision_id");
    // A request row alone claims nothing beyond "approval was requested"; a
    // decision can bind only to a request that carries its full identity.
    if (ph === undefined || did === undefined) return decisions.length === 0 ? none("pending") : none("unbound");
    if (pendings.some(p => !same(id(p, "plan_hash"), ph) || !same(id(p, "decision_id"), did))) return none("unbound");
    // R4B-02: a request binds only to exactly one plan that names the same hash.
    // A request contradicting the plan's hash is unbound outright; one with no
    // hashed plan to bind to is merely a request.
    if (planHash !== undefined && planHash !== ph) return none("unbound");
    if (plans.length === 0 || planHash === undefined) return decisions.length === 0 ? none("pending") : none("unbound");
    // A decision before the latest request means a reopened gate: unsupported.
    if (decisions.some(d => gates.indexOf(d) < lastPendingIndex)) return none("conflicting");
    if (decisions.length === 0) return none("pending");
    if (decisions.length > 1) return none("conflicting");
    const d = decisions[0]!;
    if (d["outcome"] !== "approved" && d["outcome"] !== "rejected") return none("unbound");
    if (!same(id(d, "plan_hash"), ph) || !same(id(d, "decision_id"), did)) return none("unbound");
    return bound(d);
  }

  // No request at all.
  if (decisions.length > 1) return none("conflicting");
  const d = decisions[0]!;
  if (isLegacyPolicyApproval(d, planHash)) return bound(d);
  // The runtime can record a fully identified rejection without a request
  // (an approval record that aborted before the request was written). An
  // approval is only ever written in answer to a request.
  if (d["outcome"] === "rejected" && same(id(d, "plan_hash"), planHash) && id(d, "decision_id") !== undefined) {
    return bound(d);
  }
  return none("unbound");
}

export function derivePlanApprovalGate(
  inputEvents: readonly AuditEvent[],
  executionId?: string,
): PlanApprovalGateProjection {
  return evaluateGate(scoped(inputEvents, executionId)).projection;
}

export function deriveExecutionLifecycle(
  inputEvents: readonly AuditEvent[],
  executionId?: string,
): ExecutionLifecycle {
  const events = scoped(inputEvents, executionId);
  // R4A-09: an unscoped call over more than one execution establishes nothing.
  if (new Set(events.map(e => e.execution_id)).size > 1) return "unknown";

  // EXT-03: every terminal row is inspected. A run has at most one terminal
  // (ABORTED or EXECUTION_COMPLETED); more than one is contradictory, whatever
  // order or kind, and projects "unknown".
  const terminals = distinctRows(events.filter(e => e.event === "ABORTED" || e.event === "EXECUTION_COMPLETED"));
  if (terminals.length > 1) return "unknown";
  const terminal = terminals[0];
  const terminalIndex = terminal === undefined ? -1 : events.indexOf(terminal);

  // R4B-01: the gate and execution order are judged before any terminal can
  // turn a contradictory history into a definite outcome.
  const { projection: gate, decision } = evaluateGate(events);
  const executed = events.some(isExecutionEvidence);
  if (executed && gate.state !== "approved" && gate.state !== "not_observed") return "unknown";
  if (decision !== undefined) {
    const decisionIndex = events.indexOf(decision);
    if (events.some((e, i) => i < decisionIndex && (isExecutionEvidence(e) || e.event === "EXECUTION_COMPLETED"))) {
      return "unknown";
    }
  }

  // C2-01 / C3-02 / EXT-03 / R4A-05 / R4A-07: the cancellation contract allows
  // exactly one terminal after a request — a human ABORTED naming that request,
  // after a confirmed settlement of that request. Every settlement row must
  // belong to the latest request and follow it; anything else is contradictory.
  const cancellation = analyzeCancellation(events);
  const request = cancellation.request;
  const requestId = request === undefined ? undefined : id(request, "cancel_request_id");
  const requestIndex = request === undefined ? -1 : events.findIndex(e => canonical(e) === canonical(request));
  const settlements = distinctRows(events.filter(e => e.event === "CANCELLATION_SETTLED"));
  if (settlements.some(st => request === undefined || events.indexOf(st) < requestIndex ||
      !same(id(st, "cancel_request_id"), requestId))) {
    return "unknown";
  }
  if (terminal !== undefined && request === undefined && terminal["cancel_request_id"] !== undefined) return "unknown";
  if (request !== undefined) {
    if (terminal !== undefined && terminalIndex < requestIndex) return "unknown";
    const settlement = cancellation.latestSettlement;
    const outcome = settlement?.["outcome"];
    if (outcome === "confirmed") {
      if (terminal === undefined) return "cancelled";
      const settlementIndex = events.findIndex(e => canonical(e) === canonical(settlement!));
      const ok = terminal.event === "ABORTED" && isHumanCancellation(terminal) &&
        same(id(terminal, "cancel_request_id"), requestId) && terminalIndex > settlementIndex;
      return ok ? "cancelled" : "unknown";
    }
    if (terminal !== undefined) return "unknown";
    return outcome === "unconfirmed" ? "cancellation_unconfirmed" : "cancelling";
  }

  // A single ABORTED is genuine evidence the run stopped; "rejected" is named
  // only for a bound rejection. Anything that would claim approval, execution
  // or success on an unbound/conflicting gate is "unknown".
  if (terminal?.event === "ABORTED") {
    if (isHumanCancellation(terminal)) return "cancelled";
    return gate.state === "rejected" ? "rejected" : "failed";
  }
  if (gate.state === "conflicting" || gate.state === "unbound") return "unknown";

  const completed = terminal?.event === "EXECUTION_COMPLETED";

  if (gate.state === "rejected") return executed || completed ? "unknown" : "rejected";
  if (gate.state === "pending") return executed || completed ? "unknown" : "waiting_for_approval";

  // Completion after a recorded approval must rest on execution evidence.
  if (completed) return gate.state === "approved" && !executed ? "unknown" : "completed";

  // Same node-ordering rule as canvas-state/run-store: failed only when a node's
  // latest state is FAILED and nothing is still in flight.
  const started = new Map<string, number>();
  const done = new Map<string, number>();
  const failed = new Map<string, number>();
  events.forEach((e, i) => {
    const node = str(e, "node_id");
    if (node === undefined) return;
    if (e.event === "NODE_STARTED") started.set(node, i);
    else if (e.event === "NODE_COMPLETED") done.set(node, i);
    else if (e.event === "NODE_FAILED" || e.event === "NODE_TIMEOUT") failed.set(node, i); // C3-01
  });
  let inFlight = false;
  let terminallyFailed = false;
  for (const [node, st] of started) if (st > (done.get(node) ?? -1) && st > (failed.get(node) ?? -1)) inFlight = true;
  for (const [node, f] of failed) if (f > (done.get(node) ?? -1)) terminallyFailed = true;
  if (terminallyFailed && !inFlight) return "failed";

  if (executed) return "running";
  return gate.state === "approved" ? "approved_not_started" : "planning";
}
