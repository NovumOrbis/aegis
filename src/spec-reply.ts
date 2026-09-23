/**
 * Spec-refinement reply — the read projection and admission rules shared by
 * every surface that answers a Spec Agent question (CLI `aegis spec-reply`,
 * Dashboard `POST /api/execution/:id/spec-reply`).
 *
 * This module never advances refinement itself. The only writer is
 * `submitSpecReply` in orchestration-runtime.ts, which runs the existing spec
 * gate round (`resolveGate`'s spec branch) under the run's lifecycle lock after
 * `admitSpecReply` below has re-derived the current turn from durable state.
 *
 * Turn identity. A "turn" is the exact refinement state a human saw: the
 * dialogue before its first question, one asked question batch, or a converged
 * spec that still carries open questions. Its id is derived from the HMAC-chained
 * audit event that opened it (SPEC_STARTED / SPEC_QUESTION / SPEC_REFINED), so it
 * needs no new durable state and cannot be minted by a client: a reply must
 * carry the id it was shown, and any later turn has a different id. A stale
 * reply is therefore refused deterministically before anything is appended.
 */

import { createHash } from "crypto";
import { newReadOnlyAuditLog, type AuditEvent } from "./audit-log.js";
import { isValidExecutionId } from "./execution-id.js";
import type { ProjectContext } from "./project-context.js";
import { listRuns, rebuildRunReadOnly, type RunRecord, type RunStatus } from "./run-store.js";
import { advanceSpec, loadSpecState, type SpecState } from "./spec-state.js";

/** Longest accepted answer, in UTF-16 code units, after trimming. */
export const MAX_SPEC_ANSWER_LENGTH = 4000;

export type SpecReplyErrorCode =
  | "INVALID_EXECUTION_ID"
  | "EXECUTION_NOT_FOUND"
  | "SPEC_NOT_REFINING"
  | "SPEC_NO_QUESTION_PENDING"
  | "SPEC_ANSWER_REQUIRED"
  | "SPEC_ANSWER_NOT_EXPECTED"
  | "SPEC_ANSWER_INVALID"
  | "SPEC_ANSWER_EMPTY"
  | "SPEC_ANSWER_TOO_LARGE"
  | "SPEC_TURN_INVALID"
  | "SPEC_TURN_STALE"
  | "SPEC_STATE_INVALID"
  | "SPEC_CONFIRM_NOT_READY"
  | "SPEC_BUDGET_EXHAUSTED"
  | "SPEC_BUSY";

export class SpecReplyError extends Error {
  constructor(readonly code: SpecReplyErrorCode, message: string) {
    super(message);
    this.name = "SpecReplyError";
  }
}

/**
 * Where the dialogue stands, from the answering surface's point of view.
 *   not_refining             — the run has no live spec gate
 *   awaiting_first_question  — engaged, but the Spec Agent has not asked yet
 *   question_pending         — a question batch is waiting for one answer
 *   confirmation_ready       — converged (or round cap reached); needs confirm
 */
export type SpecTurnState =
  | "not_refining"
  | "awaiting_first_question"
  | "question_pending"
  | "budget_exhausted"
  | "confirmation_ready";

export interface SpecRefinementView {
  readonly executionId: string;
  readonly runId: string;
  readonly runStatus: RunStatus;
  readonly state: SpecTurnState;
  /** Exact turn identity to echo back with a reply; null when nothing is answerable. */
  readonly turnId: string | null;
  /**
   * Exact identity of the converged spec on display, to echo back with a
   * confirmation (`confirmSpecForExecution`'s `expectedTurnId`); null unless
   * `confirmation_ready`. Derived from the SPEC_REFINED event like `turnId`.
   */
  readonly confirmTurnId: string | null;
  /** Converged spec rounds so far (`RefinedSpec.refinementRounds`). */
  readonly round: number;
  /** 1-based number of the pending question batch among those asked so far; 0 when none is pending. */
  readonly questionNumber: number;
  readonly maxRounds: number | null;
  /** Paid-call budget, including the first question and interrupted admissions. */
  readonly callsUsed: number;
  readonly maxCalls: number | null;
  readonly failure?: SpecFailure;
  /** The questions of the pending turn (empty unless question_pending). */
  readonly questions: readonly string[];
  /** The converged spec, when confirmation_ready. */
  readonly refinedSpec: {
    readonly refinedGoal: string;
    readonly acceptanceCriteria: readonly string[];
    readonly scope: { readonly included: readonly string[]; readonly excluded: readonly string[] };
    readonly constraints: readonly string[];
    readonly edgeCases: readonly string[];
    readonly assumptions: readonly string[];
    readonly openQuestions: readonly string[];
  } | null;
  /** True when the round cap, not convergence, ended the dialogue. */
  readonly forced: boolean;
  /** Accepts `answer` bound to `turnId`. */
  readonly canAnswer: boolean;
  /** Accepts an answer-less request (bound to `turnId`) for the first question. */
  readonly canRequestFirstQuestion: boolean;
}

/** The authoritative inputs a reply is admitted against. */
export interface SpecReplyTarget {
  readonly run: RunRecord;
  readonly state: SpecState | null;
  readonly view: SpecRefinementView;
}

const SPEC_TURN_EVENTS = new Set(["SPEC_STARTED", "SPEC_QUESTION", "SPEC_REFINED"]);

function turnIdFor(event: AuditEvent): string {
  return createHash("sha256")
    .update(`aegis.spec-turn@v1\0${event.execution_id}\0${event.event}\0${event.seq}\0${event.hmac}`)
    .digest("hex");
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function invalidState(message: string): SpecReplyError {
  return new SpecReplyError("SPEC_STATE_INVALID", message);
}

export interface SpecFailure { readonly code: "SPEC_OUTPUT_REJECTED" | "SPEC_INVOCATION_FAILED"; readonly summary: string }

/** Public categories, never model/provider text. Internal diagnostics remain in the audit log. */
export function projectSpecFailure(reason: unknown): SpecFailure | undefined {
  if (typeof reason !== "string") return undefined;
  if (reason.startsWith("Spec output rejected:")) return {
    code: "SPEC_OUTPUT_REJECTED", summary: "The Spec Agent returned invalid structured output. Cancel this run and start a replacement.",
  };
  if (/^(Spec invocation failed:|pre-graph Spec authority refused:)/.test(reason)) return {
    code: "SPEC_INVOCATION_FAILED", summary: "The Spec Agent could not complete its call. Inspect the local audit log for diagnostics.",
  };
  return undefined;
}

/** Redact existing Spec diagnostics at Dashboard read/SSE projection boundaries, including old runs. */
export function redactSpecDiagnostics<T>(value: T): T {
  if (Array.isArray(value)) return value.map(v => redactSpecDiagnostics(v)) as T;
  if (value === null || typeof value !== "object") return value;
  const obj = value as Record<string, unknown>;
  const copy: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(obj)) {
    const failure = ["reason", "failureReason", "failure_reason"].includes(key) ? projectSpecFailure(item) : undefined;
    if (failure) copy[key] = failure.summary;
    else if (key === "process_result" && obj["event"] === "INVOCATION_SETTLED" && obj["role"] === "spec_agent") {
      const result = item as Record<string, unknown> | null;
      copy[key] = result && typeof result === "object" && "message" in result
        ? { ...result, message: "Spec Agent invocation failed; inspect the local audit log." } : item;
    } else copy[key] = redactSpecDiagnostics(item);
  }
  return copy as T;
}

/** The policy's max_calls is a count of invocations, not answer cycles or converged specs. */
export function specCallBudget(events: readonly AuditEvent[], runId: string): { callsUsed: number; maxCalls: number } {
  const starts = events.filter(e => e.event === "SPEC_STARTED");
  const decisions = events.filter(e => e.event === "ROLE_INVOCATION_DECISION" && e["role"] === "spec_agent");
  const decision = decisions[0]?.["role_invocation_decision"] as { run_id?: string; call_cardinality?: { max_calls?: number } } | undefined;
  const configured = starts[0]?.["max_rounds"];
  const permitted = decision?.call_cardinality?.max_calls;
  if (starts.length !== 1 || decisions.length !== 1 || decision?.run_id !== runId ||
      !Number.isSafeInteger(configured) || Number(configured) < 1 ||
      !Number.isSafeInteger(permitted) || Number(permitted) < 1) {
    throw invalidState("spec call budget cannot be reconstructed from trusted history");
  }
  const admissions = events.filter(e => e.event === "INVOCATION_ADMITTED" && e["role"] === "spec_agent");
  const ids = new Set<string>();
  for (const event of admissions) {
    const id = event["invocation_call_id"];
    if (event["run_id"] !== runId || typeof id !== "string" || !id || ids.has(id)) {
      throw invalidState("spec invocation admission history is ambiguous");
    }
    ids.add(id);
  }
  const completed = new Set<string>();
  for (const event of events.filter(e => e.event === "SPEC_QUESTION" || e.event === "SPEC_REFINED")) {
    const provenance = event["invocation_provenance"] as { invocation_call_id?: string } | undefined;
    const id = provenance?.invocation_call_id;
    if (!id || !ids.has(id) || completed.has(id)) throw invalidState("spec dialogue has no unique invocation admission");
    completed.add(id);
  }
  return { callsUsed: admissions.length, maxCalls: Math.min(Number(configured), Number(permitted)) };
}

function validateState(state: SpecState): void {
  const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === "string");
  const spec = state.spec;
  if (!["asking", "refining"].includes(state.phase) || state.transcript.some(t =>
    !t || !["user", "spec_agent"].includes(t.role) || typeof t.content !== "string")) throw invalidState("malformed spec dialogue");
  if (spec !== undefined && (spec.executionId !== state.executionId || spec.confirmed !== false ||
      typeof spec.goal !== "string" || typeof spec.refinedGoal !== "string" ||
      !Number.isSafeInteger(spec.refinementRounds) || spec.refinementRounds < 1 ||
      !strings(spec.scope?.included) || !strings(spec.scope?.excluded) ||
      ![spec.acceptanceCriteria, spec.constraints, spec.edgeCases, spec.assumptions, spec.openQuestions].every(strings))) {
    throw invalidState("malformed refined spec");
  }
}

/**
 * Resolve the one run that owns `executionId` in this project. The execution
 * id is the user-facing selector for every spec command; a missing or
 * ambiguous owner is refused rather than guessed.
 */
export function resolveSpecRun(ctx: ProjectContext, executionId: string): RunRecord {
  if (!isValidExecutionId(executionId)) {
    throw new SpecReplyError("INVALID_EXECUTION_ID", "invalid execution id");
  }
  const owners = listRuns(ctx).filter((r) => r.executionId === executionId);
  if (owners.length === 0) {
    throw new SpecReplyError("EXECUTION_NOT_FOUND", `no run in project ${ctx.name} owns execution ${executionId}`);
  }
  if (owners.length > 1) throw invalidState(`execution ${executionId} is owned by more than one run`);
  const cached = owners[0] as RunRecord;
  return rebuildRunReadOnly(ctx, cached.id) ?? cached;
}

function notRefining(run: RunRecord, executionId: string): SpecRefinementView {
  const failure = projectSpecFailure(run.failureReason);
  return {
    executionId, runId: run.id, runStatus: run.status, state: "not_refining", turnId: null, confirmTurnId: null,
    round: 0, questionNumber: 0, maxRounds: null, questions: [], refinedSpec: null, forced: false,
    canAnswer: false, canRequestFirstQuestion: false,
    callsUsed: 0, maxCalls: null,
    ...(failure ? { failure } : {}),
  };
}

/**
 * Derive the current turn from the run, its spec state, and its audit chain.
 * Read-only. Throws `SpecReplyError` for selector/state problems and lets an
 * `AuditIntegrityError` from the audit read propagate unchanged.
 */
export function resolveSpecReplyTarget(ctx: ProjectContext, executionId: string): SpecReplyTarget {
  const run = resolveSpecRun(ctx, executionId);
  if (run.status !== "spec_refining") return { run, state: null, view: notRefining(run, executionId) };
  if (run.specId !== executionId) throw invalidState(`run ${run.id} is spec_refining without a matching spec id`);

  let state: SpecState | null;
  try {
    state = loadSpecState(ctx, executionId);
  } catch {
    throw invalidState(`spec state for ${executionId} is unreadable`);
  }
  if (state === null) throw invalidState(`run ${run.id} is spec_refining but has no spec state`);
  validateState(state);

  const events = newReadOnlyAuditLog(ctx.auditLogPath).read(executionId);
  const budget = specCallBudget(events, run.id);
  const turnEvents = events.filter((e) => SPEC_TURN_EVENTS.has(e.event));
  const latest = turnEvents[turnEvents.length - 1];
  if (latest === undefined) throw invalidState(`execution ${executionId} has no spec turn in its audit chain`);

  // A first-question or asked turn persists its transcript ending on the Spec
  // Agent's side. A trailing user entry means an earlier reply was recorded
  // without its round completing; answering on top of it would misattribute
  // the turn. (A converged round persists its state before its closing
  // transcript entry, so this check does not apply to SPEC_REFINED.)
  const last = state.transcript[state.transcript.length - 1];
  if (latest.event !== "SPEC_REFINED" && (last === undefined || last.role !== "spec_agent")) {
    throw invalidState(`spec transcript for ${executionId} does not end on a Spec Agent turn`);
  }

  const round = state.spec?.refinementRounds ?? 0;
  const asked = turnEvents.filter((e) => e.event !== "SPEC_STARTED").length;
  const base = {
    executionId, runId: run.id, runStatus: run.status, round, maxRounds: budget.maxCalls, ...budget,
  };
  const turnId = turnIdFor(latest);
  const exhausted = budget.callsUsed >= budget.maxCalls;
  const pendingView = (questions: string[]): SpecRefinementView => ({
    ...base, state: exhausted ? "budget_exhausted" : "question_pending",
    turnId: exhausted ? null : turnId, confirmTurnId: null, questionNumber: asked, questions, refinedSpec: null,
    forced: false, canAnswer: !exhausted, canRequestFirstQuestion: false,
  });

  if (latest.event === "SPEC_STARTED") {
    if (state.phase !== "asking" || state.spec !== undefined) {
      throw invalidState(`spec state for ${executionId} disagrees with its audit chain`);
    }
    if (exhausted) return { run, state, view: pendingView([]) };
    return {
      run, state,
      view: {
        ...base, state: "awaiting_first_question", turnId, confirmTurnId: null, questionNumber: 0, questions: [], refinedSpec: null,
        forced: false, canAnswer: false, canRequestFirstQuestion: true,
      },
    };
  }

  if (latest.event === "SPEC_QUESTION") {
    const questions = stringList(latest["questions"]);
    if (questions.length === 0 || state.phase !== "asking") {
      throw invalidState(`pending spec question for ${executionId} is malformed`);
    }
    return {
      run, state,
      view: pendingView(questions),
    };
  }

  // SPEC_REFINED: the deterministic verdict (P2) decides whether the dialogue
  // presents the spec for confirmation or keeps asking its open questions.
  const spec = state.spec;
  if (spec === undefined) throw invalidState(`refined spec for ${executionId} is missing`);
  const verdict = advanceSpec(state);
  if ((verdict.converged ? "refining" : "asking") !== state.phase) {
    throw invalidState(`spec phase for ${executionId} disagrees with the convergence verdict`);
  }
  if (!verdict.converged) {
    const questions = stringList(spec.openQuestions);
    if (questions.length === 0) throw invalidState(`open spec questions for ${executionId} are malformed`);
    return {
      run, state,
      view: pendingView(questions),
    };
  }
  return {
    run, state,
    view: {
      ...base, state: "confirmation_ready", turnId: null, confirmTurnId: turnId, questionNumber: 0, questions: [],
      refinedSpec: {
        refinedGoal: typeof spec.refinedGoal === "string" ? spec.refinedGoal : "",
        acceptanceCriteria: stringList(spec.acceptanceCriteria),
        scope: { included: stringList(spec.scope?.included), excluded: stringList(spec.scope?.excluded) },
        constraints: stringList(spec.constraints),
        edgeCases: stringList(spec.edgeCases),
        assumptions: stringList(spec.assumptions),
        openQuestions: stringList(spec.openQuestions),
      },
      forced: verdict.forced && !verdict.converged,
      canAnswer: false, canRequestFirstQuestion: false,
    },
  };
}

/** Read-only projection used by `aegis spec-reply --show` and the Dashboard. */
export function projectSpecRefinement(ctx: ProjectContext, executionId: string): SpecRefinementView {
  return resolveSpecReplyTarget(ctx, executionId).view;
}

/** What a surface submits: the turn it saw, plus the answer when one is due. */
export interface SpecReplyRequest {
  readonly executionId: string;
  readonly turnId: unknown;
  readonly answer?: unknown;
}

/**
 * Validate a reply against the freshly derived target. Returns the answers to
 * append (none for a first-question request). Never mutates anything.
 */
export function admitSpecReply(target: SpecReplyTarget, request: SpecReplyRequest): string[] {
  if (typeof request.turnId !== "string" || !/^[0-9a-f]{64}$/.test(request.turnId)) {
    throw new SpecReplyError("SPEC_TURN_INVALID", "turn id must be the 64-hex id shown with the question");
  }
  const { view } = target;
  if (view.state === "budget_exhausted") {
    throw new SpecReplyError("SPEC_BUDGET_EXHAUSTED", "Spec Agent call budget exhausted; cancel this run and start a replacement with a clearer goal");
  }
  if (view.state === "not_refining") {
    throw new SpecReplyError("SPEC_NOT_REFINING", `run ${view.runId} has no live spec gate (status: ${view.runStatus})`);
  }
  if (view.state === "confirmation_ready") {
    throw new SpecReplyError("SPEC_NO_QUESTION_PENDING", "the spec has converged; no question is waiting for an answer");
  }
  if (request.turnId !== view.turnId) {
    throw new SpecReplyError("SPEC_TURN_STALE", "the refinement moved on since this question was shown; reload it");
  }
  if (view.state === "awaiting_first_question") {
    if (request.answer !== undefined) {
      throw new SpecReplyError("SPEC_ANSWER_NOT_EXPECTED", "the Spec Agent has not asked a question yet");
    }
    return [];
  }
  if (request.answer === undefined) {
    throw new SpecReplyError("SPEC_ANSWER_REQUIRED", "an answer is required for the pending question");
  }
  return [normalizeSpecAnswer(request.answer)];
}

/** One answer: a non-empty string of bounded length with no NUL characters. */
export function normalizeSpecAnswer(answer: unknown): string {
  if (typeof answer !== "string" || answer.includes(String.fromCharCode(0))) {
    throw new SpecReplyError("SPEC_ANSWER_INVALID", "answer must be text");
  }
  const trimmed = answer.trim();
  if (trimmed.length === 0) throw new SpecReplyError("SPEC_ANSWER_EMPTY", "answer must not be empty");
  if (trimmed.length > MAX_SPEC_ANSWER_LENGTH) {
    throw new SpecReplyError("SPEC_ANSWER_TOO_LARGE", `answer exceeds ${MAX_SPEC_ANSWER_LENGTH} characters`);
  }
  return trimmed;
}
