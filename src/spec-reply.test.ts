/**
 * Spec-refinement reply — the canonical writer (`submitSpecReply`) and its read
 * projection (`projectSpecRefinement`). Both user-facing surfaces (CLI
 * `aegis spec-reply`, Dashboard `POST /api/execution/:id/spec-reply`) are thin
 * adapters over these two functions; their own tests live in
 * bin-spec-reply.test.ts and bin-dashboard-spec-reply.test.ts.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { contextForProject } from "./project-context.js";
import { AuditLog } from "./audit-log.js";
import { createRun, getRun, type RunConfig } from "./run-store.js";
import { resolveGate, startRun, submitSpecReply, type OrchestrationRuntimeOptions } from "./orchestration-runtime.js";
import { MAX_SPEC_ANSWER_LENGTH, projectSpecRefinement, SpecReplyError } from "./spec-reply.js";
import { loadSpecState, specPath, transcriptPath } from "./spec-state.js";
import { boundTestContext } from "./test-support/test-target.js";

const ROOT = ".aegis/test-spec-reply";

function cleanup() {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
}
beforeEach(cleanup);
afterEach(cleanup);

function ctx(project = "widget") {
  return boundTestContext(project, ROOT);
}

function config(overrides: Partial<RunConfig> = {}): RunConfig {
  return { autonomy: "guarded", strategy: "intelligent", ...overrides };
}

const ASKING = JSON.stringify({ phase: "asking", questions: ["Who is the target user?", "Which storage?"] });
const ASKING_AGAIN = JSON.stringify({ phase: "asking", questions: ["Should todos sync across devices?"] });
const CONVERGED = JSON.stringify({
  phase: "converged",
  spec: {
    refinedGoal: "Build a todo REST API with CRUD over SQLite",
    acceptanceCriteria: ["CRUD endpoints exist"],
    openQuestions: [],
  },
});

/** A spec runner that returns `outputs` in order and records every call. */
function scripted(...outputs: string[]) {
  const calls: unknown[] = [];
  const options: OrchestrationRuntimeOptions = {
    specRunner: async (input) => {
      calls.push(input);
      const next = outputs[Math.min(calls.length - 1, outputs.length - 1)];
      return next as string;
    },
  };
  return { calls, options };
}

async function refiningRun(c = ctx()) {
  const run = createRun(c, null, config(), "Build a REST API");
  await startRun(c, run.id, {});
  const paused = getRun(c, run.id);
  expect(paused?.status).toBe("spec_refining");
  return { c, run: paused!, executionId: paused!.executionId as string };
}

function auditLines(c: ReturnType<typeof ctx>): number {
  return readFileSync(c.auditLogPath, "utf8").split("\n").filter(Boolean).length;
}

function transcriptOf(c: ReturnType<typeof ctx>, executionId: string) {
  const path = transcriptPath(c, executionId);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { role: string; content: string });
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SpecReplyError) return error.code;
    if ((error as { code?: string })?.code) return (error as { code: string }).code;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("projectSpecRefinement", () => {
  it("reports a freshly engaged run as awaiting its first question with a 64-hex turn id", async () => {
    const { c, executionId, run } = await refiningRun();
    const view = projectSpecRefinement(c, executionId);
    expect(view.state).toBe("awaiting_first_question");
    expect(view.runId).toBe(run.id);
    expect(view.turnId).toMatch(/^[0-9a-f]{64}$/);
    expect(view.canRequestFirstQuestion).toBe(true);
    expect(view.canAnswer).toBe(false);
    expect(view.questions).toEqual([]);
  });

  it("is read-only: projecting never changes the audit log or spec state", async () => {
    const { c, executionId } = await refiningRun();
    const before = auditLines(c);
    const state = readFileSync(specPath(c, executionId), "utf8");
    projectSpecRefinement(c, executionId);
    projectSpecRefinement(c, executionId);
    expect(auditLines(c)).toBe(before);
    expect(readFileSync(specPath(c, executionId), "utf8")).toBe(state);
  });

  it("reports not_refining for a run whose spec was skipped", async () => {
    const c = ctx();
    const run = createRun(c, null, config({ skipSpec: true }), "fix the typo");
    await startRun(c, run.id, { decompose: { apiKey: "k", fetcher: (async () => { throw new Error("no planner"); }) as unknown as typeof fetch } });
    const executionId = getRun(c, run.id)?.executionId as string;
    expect(projectSpecRefinement(c, executionId).state).toBe("not_refining");
  });
});

describe("submitSpecReply — the canonical spec-answer writer", () => {
  it("requests the first question without recording any user answer", async () => {
    const { c, executionId } = await refiningRun();
    const { calls, options } = scripted(ASKING);
    const first = projectSpecRefinement(c, executionId);

    const outcome = await submitSpecReply(c, { executionId, turnId: first.turnId }, options);

    expect(calls).toHaveLength(1);
    expect(outcome.accepted).toEqual({ turnId: first.turnId, kind: "first_question_request", round: 0 });
    expect(outcome.view.state).toBe("question_pending");
    expect(outcome.view.questions).toEqual(["Who is the target user?", "Which storage?"]);
    expect(outcome.view.turnId).not.toBe(first.turnId);
    expect(transcriptOf(c, executionId).filter((e) => e.role === "user")).toEqual([]);
  });

  it("accepts one answer bound to the displayed turn and returns the next question", async () => {
    const { c, executionId } = await refiningRun();
    const { calls, options } = scripted(ASKING, ASKING_AGAIN);
    await submitSpecReply(c, { executionId, turnId: projectSpecRefinement(c, executionId).turnId }, options);
    const q1 = projectSpecRefinement(c, executionId);

    const outcome = await submitSpecReply(c, { executionId, turnId: q1.turnId, answer: "  Busy professionals; SQLite.\n" }, options);

    expect(calls).toHaveLength(2);
    expect(outcome.accepted).toEqual({ turnId: q1.turnId, kind: "answer", round: 0 });
    expect(outcome.view.state).toBe("question_pending");
    expect(outcome.view.questions).toEqual(["Should todos sync across devices?"]);
    expect(q1.questionNumber).toBe(1);
    expect(outcome.view.questionNumber).toBe(2);
    expect(outcome.view.turnId).not.toBe(q1.turnId);
    // The answer reached the Spec Agent round and the persisted transcript, trimmed.
    expect(transcriptOf(c, executionId).filter((e) => e.role === "user").map((e) => e.content))
      .toEqual(["Busy professionals; SQLite."]);
    const events = new AuditLog(c.auditLogPath).read(executionId).map((e) => e.event);
    expect(events.filter((e) => e === "SPEC_QUESTION")).toHaveLength(2);
  });

  it("converges to confirmation_ready and never confirms the spec itself", async () => {
    const { c, executionId, run } = await refiningRun();
    const { options } = scripted(ASKING, CONVERGED);
    await submitSpecReply(c, { executionId, turnId: projectSpecRefinement(c, executionId).turnId }, options);
    const q1 = projectSpecRefinement(c, executionId);

    const outcome = await submitSpecReply(c, { executionId, turnId: q1.turnId, answer: "CRUD only" }, options);

    expect(outcome.view.state).toBe("confirmation_ready");
    expect(outcome.view.turnId).toBeNull();
    expect(outcome.view.refinedSpec?.refinedGoal).toBe("Build a todo REST API with CRUD over SQLite");
    expect(getRun(c, run.id)?.status).toBe("spec_refining");
    expect(loadSpecState(c, executionId)?.spec?.confirmed).toBe(false);
    const events = new AuditLog(c.auditLogPath).read(executionId).map((e) => e.event);
    expect(events).toContain("SPEC_REFINED");
    expect(events).not.toContain("SPEC_CONFIRMED");

    // Nothing is answerable after convergence; the refusal appends nothing.
    const before = auditLines(c);
    expect(await refusal(submitSpecReply(c, { executionId, turnId: q1.turnId, answer: "more" }, options)))
      .toBe("SPEC_NO_QUESTION_PENDING");
    expect(auditLines(c)).toBe(before);
  });

  it("an explicit confirm after convergence still goes through the existing spec gate", async () => {
    const { c, executionId, run } = await refiningRun();
    const { options } = scripted(CONVERGED);
    await submitSpecReply(c, { executionId, turnId: projectSpecRefinement(c, executionId).turnId }, options);
    expect(projectSpecRefinement(c, executionId).state).toBe("confirmation_ready");

    await resolveGate(c, { gateId: "spec", runId: run.id, decision: "proceed", data: { confirm: true } });
    expect(getRun(c, run.id)?.status).toBe("spec_confirmed");
    expect(projectSpecRefinement(c, executionId).state).toBe("not_refining");
  });

  it("refuses an answer for a stale question without advancing any state", async () => {
    const { c, executionId } = await refiningRun();
    const { calls, options } = scripted(ASKING, ASKING_AGAIN, ASKING_AGAIN);
    await submitSpecReply(c, { executionId, turnId: projectSpecRefinement(c, executionId).turnId }, options);
    const q1 = projectSpecRefinement(c, executionId);
    await submitSpecReply(c, { executionId, turnId: q1.turnId, answer: "first answer" }, options);
    const q2 = projectSpecRefinement(c, executionId);
    expect(q2.turnId).not.toBe(q1.turnId);

    const auditBefore = readFileSync(c.auditLogPath, "utf8");
    const stateBefore = readFileSync(specPath(c, executionId), "utf8");
    const transcriptBefore = readFileSync(transcriptPath(c, executionId), "utf8");
    const callsBefore = calls.length;

    // The browser still shows Q1 and submits an answer intended for it.
    expect(await refusal(submitSpecReply(c, { executionId, turnId: q1.turnId, answer: "meant for Q1" }, options)))
      .toBe("SPEC_TURN_STALE");

    expect(calls.length).toBe(callsBefore);
    expect(readFileSync(c.auditLogPath, "utf8")).toBe(auditBefore);
    expect(readFileSync(specPath(c, executionId), "utf8")).toBe(stateBefore);
    expect(readFileSync(transcriptPath(c, executionId), "utf8")).toBe(transcriptBefore);
    expect(projectSpecRefinement(c, executionId).turnId).toBe(q2.turnId);
  });

  it("serializes two concurrent replies to the same turn: exactly one is applied", async () => {
    const { c, executionId } = await refiningRun();
    const first = scripted(ASKING);
    await submitSpecReply(c, { executionId, turnId: projectSpecRefinement(c, executionId).turnId }, first.options);
    const q1 = projectSpecRefinement(c, executionId);

    let rounds = 0;
    const slow: OrchestrationRuntimeOptions = {
      specRunner: async () => {
        rounds += 1;
        await new Promise((r) => setTimeout(r, 150));
        return ASKING_AGAIN;
      },
    };
    const results = await Promise.allSettled([
      submitSpecReply(c, { executionId, turnId: q1.turnId, answer: "from the CLI" }, slow),
      submitSpecReply(c, { executionId, turnId: q1.turnId, answer: "from the Dashboard" }, slow),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0]!.reason as SpecReplyError).code).toBe("SPEC_TURN_STALE");
    expect(rounds).toBe(1);
    expect(transcriptOf(c, executionId).filter((e) => e.role === "user")).toHaveLength(1);
  });

  it("validates the answer and turn id before appending anything", async () => {
    const { c, executionId } = await refiningRun();
    const { calls, options } = scripted(ASKING);
    const opening = projectSpecRefinement(c, executionId);

    // Answer supplied before any question exists.
    expect(await refusal(submitSpecReply(c, { executionId, turnId: opening.turnId, answer: "eager" }, options)))
      .toBe("SPEC_ANSWER_NOT_EXPECTED");
    await submitSpecReply(c, { executionId, turnId: opening.turnId }, options);
    const q1 = projectSpecRefinement(c, executionId);
    const before = readFileSync(c.auditLogPath, "utf8");
    const callsBefore = calls.length;

    const cases: Array<[Record<string, unknown>, string]> = [
      [{ turnId: q1.turnId }, "SPEC_ANSWER_REQUIRED"],
      [{ turnId: q1.turnId, answer: "" }, "SPEC_ANSWER_EMPTY"],
      [{ turnId: q1.turnId, answer: " \n\t " }, "SPEC_ANSWER_EMPTY"],
      [{ turnId: q1.turnId, answer: 42 }, "SPEC_ANSWER_INVALID"],
      [{ turnId: q1.turnId, answer: ["a"] }, "SPEC_ANSWER_INVALID"],
      [{ turnId: q1.turnId, answer: `a${String.fromCharCode(0)}b` }, "SPEC_ANSWER_INVALID"],
      [{ turnId: q1.turnId, answer: "x".repeat(MAX_SPEC_ANSWER_LENGTH + 1) }, "SPEC_ANSWER_TOO_LARGE"],
      [{ turnId: "not-a-turn", answer: "ok" }, "SPEC_TURN_INVALID"],
      [{ turnId: (q1.turnId as string).toUpperCase(), answer: "ok" }, "SPEC_TURN_INVALID"],
      [{ answer: "ok" }, "SPEC_TURN_INVALID"],
      [{ turnId: "0".repeat(64), answer: "ok" }, "SPEC_TURN_STALE"],
    ];
    for (const [fields, code] of cases) {
      expect(await refusal(submitSpecReply(c, { executionId, ...fields } as never, options)), JSON.stringify(fields).slice(0, 80))
        .toBe(code);
    }
    expect(readFileSync(c.auditLogPath, "utf8")).toBe(before);
    expect(calls.length).toBe(callsBefore);

    // The exact bound is accepted.
    const ok = await submitSpecReply(c, { executionId, turnId: q1.turnId, answer: "y".repeat(MAX_SPEC_ANSWER_LENGTH) }, options);
    expect(ok.accepted.kind).toBe("answer");
  });

  it("refuses invalid, unknown and cross-project execution selectors", async () => {
    const { c, executionId } = await refiningRun(ctx("alpha"));
    const other = ctx("beta");
    const turnId = projectSpecRefinement(c, executionId).turnId;
    const before = readFileSync(c.auditLogPath, "utf8");

    expect(await refusal(submitSpecReply(c, { executionId: "../evil", turnId }))).toBe("INVALID_EXECUTION_ID");
    expect(await refusal(submitSpecReply(c, { executionId: "", turnId }))).toBe("INVALID_EXECUTION_ID");
    expect(await refusal(submitSpecReply(c, { executionId: "exec_does_not_exist", turnId }))).toBe("EXECUTION_NOT_FOUND");
    // The same execution id addressed through a different project is not found there.
    expect(await refusal(submitSpecReply(other, { executionId, turnId }))).toBe("EXECUTION_NOT_FOUND");
    expect(() => projectSpecRefinement(other, executionId)).toThrow(SpecReplyError);

    expect(readFileSync(c.auditLogPath, "utf8")).toBe(before);
    expect(projectSpecRefinement(c, executionId).state).toBe("awaiting_first_question");
  });

  it("refuses a run that is no longer refining (cancelled)", async () => {
    const { c, executionId, run } = await refiningRun();
    const turnId = projectSpecRefinement(c, executionId).turnId;
    await resolveGate(c, { gateId: "spec", runId: run.id, decision: "abort" });
    expect(await refusal(submitSpecReply(c, { executionId, turnId }, scripted(ASKING).options))).toBe("SPEC_NOT_REFINING");
  });

  it("fails closed on malformed or inconsistent persisted spec state", async () => {
    const { c, executionId } = await refiningRun();
    const { options } = scripted(ASKING);
    const turnId = projectSpecRefinement(c, executionId).turnId;

    const original = readFileSync(specPath(c, executionId), "utf8");
    writeFileSync(specPath(c, executionId), "{ not json");
    expect(await refusal(submitSpecReply(c, { executionId, turnId }, options))).toBe("SPEC_STATE_INVALID");

    // A transcript that ends on an unanswered user turn is not a clean turn.
    const parsed = JSON.parse(original) as { transcript: unknown[] };
    parsed.transcript.push({ role: "user", content: "orphan" });
    writeFileSync(specPath(c, executionId), JSON.stringify(parsed));
    expect(await refusal(submitSpecReply(c, { executionId, turnId }, options))).toBe("SPEC_STATE_INVALID");
  });

  it("surfaces audit chain tampering instead of answering", async () => {
    const { c, executionId } = await refiningRun();
    const turnId = projectSpecRefinement(c, executionId).turnId;
    const lines = readFileSync(c.auditLogPath, "utf8").split("\n");
    const i = lines.findIndex((l) => l.includes("SPEC_STARTED"));
    lines[i] = lines[i]!.replace("Build a REST API", "Build a WRONG API");
    writeFileSync(c.auditLogPath, lines.join("\n"));
    expect(await refusal(submitSpecReply(c, { executionId, turnId }, scripted(ASKING).options))).toBe("AUDIT_CHAIN_INVALID");
  });

  it("grants no G1–G7 authority: only spec-dialogue evidence is written", async () => {
    const { c, executionId } = await refiningRun();
    const before = new AuditLog(c.auditLogPath).read(executionId).map((e) => e.event);
    const { options } = scripted(ASKING, CONVERGED);
    await submitSpecReply(c, { executionId, turnId: projectSpecRefinement(c, executionId).turnId }, options);
    await submitSpecReply(c, { executionId, turnId: projectSpecRefinement(c, executionId).turnId, answer: "CRUD only" }, options);

    const after = new AuditLog(c.auditLogPath).read(executionId).map((e) => e.event);
    const added = after.slice(before.length);
    // Each round is one governed Spec Agent invocation plus its dialogue event.
    expect(added).toEqual([
      "INVOCATION_ADMITTED", "INVOCATION_SETTLED", "SPEC_QUESTION",
      "INVOCATION_ADMITTED", "INVOCATION_SETTLED", "SPEC_REFINED",
    ]);
    for (const dir of [c.approvalsDir, c.decisionsDir]) {
      const entries = existsSync(dir) ? readdirSync(dir).filter((f) => f.includes(executionId)) : [];
      expect(entries, dir).toEqual([]);
    }
  });
});
