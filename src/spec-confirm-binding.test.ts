/**
 * Spec confirmation bound to the exact converged spec a surface displayed.
 *
 * `confirmSpecForExecution` stays the only confirmation writer (CLI
 * `aegis spec-confirm`, Dashboard `POST /api/execution/:id/spec-confirm`).
 * The Dashboard passes the `confirmTurnId` it rendered as `expectedTurnId`;
 * the writer re-derives it under the run's lifecycle lock and refuses any
 * other spec before anything is written. The HTTP adapter is covered by
 * bin-dashboard-spec-confirm.test.ts.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { contextForProject } from "./project-context.js";
import { AuditLog } from "./audit-log.js";
import { createRun, getRun, type RunConfig } from "./run-store.js";
import {
  confirmSpecForExecution, resolveGate, startRun, submitSpecReply, type OrchestrationRuntimeOptions,
} from "./orchestration-runtime.js";
import { projectSpecRefinement, SpecReplyError } from "./spec-reply.js";
import { loadSpecState, specPath } from "./spec-state.js";
import { boundTestContext } from "./test-support/test-target.js";

const ROOT = ".aegis/test-spec-confirm-binding";

function cleanup() {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
}
beforeEach(cleanup);
afterEach(cleanup);

const ctx = (project = "widget") => boundTestContext(project, ROOT);
const config = (): RunConfig => ({ autonomy: "guarded", strategy: "intelligent" });

const ASKING = JSON.stringify({ phase: "asking", questions: ["Who is the target user?"] });
const converged = (goal: string) => JSON.stringify({
  phase: "converged",
  spec: { refinedGoal: goal, acceptanceCriteria: ["CRUD endpoints exist"], openQuestions: [] },
});
const CONVERGED = converged("Build a todo REST API with CRUD over SQLite");

function runner(...outputs: string[]): OrchestrationRuntimeOptions {
  let calls = 0;
  return { specRunner: async () => outputs[Math.min(calls++, outputs.length - 1)] as string };
}

async function refiningRun(c = ctx()) {
  const run = createRun(c, null, config(), "Build a REST API");
  await startRun(c, run.id, {});
  const paused = getRun(c, run.id);
  expect(paused?.status).toBe("spec_refining");
  return { c, run: paused!, executionId: paused!.executionId as string };
}

async function convergedRun(c = ctx()) {
  const r = await refiningRun(c);
  await submitSpecReply(r.c, { executionId: r.executionId, turnId: projectSpecRefinement(r.c, r.executionId).turnId }, runner(CONVERGED));
  const view = projectSpecRefinement(r.c, r.executionId);
  expect(view.state).toBe("confirmation_ready");
  return { ...r, view };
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

function snapshot(c: ReturnType<typeof ctx>, executionId: string) {
  return {
    audit: readFileSync(c.auditLogPath, "utf8"),
    spec: readFileSync(specPath(c, executionId), "utf8"),
  };
}

describe("confirmTurnId projection", () => {
  it("is a 64-hex id only while a converged spec awaits confirmation", async () => {
    const { c, executionId } = await refiningRun();
    const opening = projectSpecRefinement(c, executionId);
    expect(opening.state).toBe("awaiting_first_question");
    expect(opening.confirmTurnId).toBeNull();

    await submitSpecReply(c, { executionId, turnId: opening.turnId }, runner(ASKING));
    const asked = projectSpecRefinement(c, executionId);
    expect(asked.state).toBe("question_pending");
    expect(asked.confirmTurnId).toBeNull();

    await submitSpecReply(c, { executionId, turnId: asked.turnId, answer: "Busy people" }, runner(CONVERGED));
    const ready = projectSpecRefinement(c, executionId);
    expect(ready.state).toBe("confirmation_ready");
    expect(ready.turnId).toBeNull();
    expect(ready.confirmTurnId).toMatch(/^[0-9a-f]{64}$/);
    expect([opening.turnId, asked.turnId]).not.toContain(ready.confirmTurnId);
    // Read-only and stable across reads.
    expect(projectSpecRefinement(c, executionId).confirmTurnId).toBe(ready.confirmTurnId);

    await confirmSpecForExecution(c, executionId, ready.runId, { expectedTurnId: ready.confirmTurnId });
    expect(projectSpecRefinement(c, executionId)).toMatchObject({ state: "not_refining", confirmTurnId: null });
  });
});

describe("confirmSpecForExecution with expectedTurnId", () => {
  it("confirms the displayed spec exactly once and writes only SPEC_CONFIRMED", async () => {
    const { c, run, executionId, view } = await convergedRun();
    const before = new AuditLog(c.auditLogPath).read(executionId).length;

    const spec = await confirmSpecForExecution(c, executionId, run.id, { expectedTurnId: view.confirmTurnId });

    expect(spec.confirmed).toBe(true);
    expect(spec.specHash).toMatch(/^[0-9a-f]{64}$/);
    expect(getRun(c, run.id)?.status).toBe("spec_confirmed");
    const added = new AuditLog(c.auditLogPath).read(executionId).slice(before);
    expect(added.map((e) => e.event)).toEqual(["SPEC_CONFIRMED"]);
    expect(added[0]!["spec_hash"]).toBe(spec.specHash);
    // No G1–G7 record: no approval broker, no plan decision, no plan.
    for (const dir of [c.approvalsDir, c.decisionsDir]) {
      const entries = existsSync(dir) ? readdirSync(dir).filter((f) => f.includes(executionId)) : [];
      expect(entries, dir).toEqual([]);
    }
    expect(getRun(c, run.id)?.graphId).toBeUndefined();
  });

  it("refuses a spec that re-converged after it was displayed, writing nothing", async () => {
    const { c, run, executionId, view } = await convergedRun();
    // The dialogue moves on elsewhere (the legacy gate path) while the
    // browser still shows the first converged spec.
    await resolveGate(c, { gateId: "spec", runId: run.id, decision: "proceed", data: { answers: ["also sync"] } },
      runner(converged("Build a todo REST API with sync")));
    const current = projectSpecRefinement(c, executionId);
    expect(current.state).toBe("confirmation_ready");
    expect(current.confirmTurnId).not.toBe(view.confirmTurnId);
    const before = snapshot(c, executionId);

    expect(await refusal(confirmSpecForExecution(c, executionId, run.id, { expectedTurnId: view.confirmTurnId })))
      .toBe("SPEC_TURN_STALE");

    expect(snapshot(c, executionId)).toEqual(before);
    expect(getRun(c, run.id)?.status).toBe("spec_refining");
    expect(loadSpecState(c, executionId)?.spec?.confirmed).toBe(false);
    // The currently displayed spec is still confirmable.
    await confirmSpecForExecution(c, executionId, run.id, { expectedTurnId: current.confirmTurnId });
    expect(loadSpecState(c, executionId)?.spec?.refinedGoal).toBe("Build a todo REST API with sync");
  });

  it("refuses a malformed turn id before reading or writing anything", async () => {
    const { c, run, executionId } = await convergedRun();
    const before = snapshot(c, executionId);
    for (const bad of [undefined, null, 7, "", "Q1", "A".repeat(64), "a".repeat(63), { id: "a".repeat(64) }]) {
      expect(await refusal(confirmSpecForExecution(c, executionId, run.id, { expectedTurnId: bad })), String(bad))
        .toBe("SPEC_TURN_INVALID");
    }
    expect(snapshot(c, executionId)).toEqual(before);
  });

  it("refuses a question turn: not ready, not confirmable by any id", async () => {
    const { c, run, executionId } = await refiningRun();
    await submitSpecReply(c, { executionId, turnId: projectSpecRefinement(c, executionId).turnId }, runner(ASKING));
    const asked = projectSpecRefinement(c, executionId);
    const before = snapshot(c, executionId);
    expect(await refusal(confirmSpecForExecution(c, executionId, run.id, { expectedTurnId: asked.turnId })))
      .toBe("SPEC_CONFIRM_NOT_READY");
    expect(snapshot(c, executionId)).toEqual(before);
  });

  it("serializes concurrent confirmations: exactly one SPEC_CONFIRMED", async () => {
    const { c, run, executionId, view } = await convergedRun();
    const results = await Promise.allSettled([
      confirmSpecForExecution(c, executionId, run.id, { expectedTurnId: view.confirmTurnId }),
      confirmSpecForExecution(c, executionId, run.id, { expectedTurnId: view.confirmTurnId }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect(["SPEC_NOT_REFINING", "SPEC_BUSY"]).toContain((rejected[0]!.reason as SpecReplyError).code);
    expect(new AuditLog(c.auditLogPath).read(executionId).filter((e) => e.event === "SPEC_CONFIRMED")).toHaveLength(1);
  });

  it("refuses a second confirmation and a cross-run binding", async () => {
    const { c, run, executionId, view } = await convergedRun();
    const other = await convergedRun();
    expect(await refusal(confirmSpecForExecution(c, executionId, other.run.id, { expectedTurnId: view.confirmTurnId })))
      .toBe("SPEC_STATE_INVALID");
    // A turn id from another execution never matches this one.
    expect(await refusal(confirmSpecForExecution(c, executionId, run.id, { expectedTurnId: other.view.confirmTurnId })))
      .toBe("SPEC_TURN_STALE");
    await confirmSpecForExecution(c, executionId, run.id, { expectedTurnId: view.confirmTurnId });
    const before = snapshot(c, executionId);
    expect(await refusal(confirmSpecForExecution(c, executionId, run.id, { expectedTurnId: view.confirmTurnId })))
      .toBe("SPEC_NOT_REFINING");
    expect(snapshot(c, executionId)).toEqual(before);
  });

  it("refuses when the audit chain was tampered with", async () => {
    const { c, run, executionId, view } = await convergedRun();
    const lines = readFileSync(c.auditLogPath, "utf8").split("\n");
    const i = lines.findIndex((l) => l.includes("SPEC_STARTED"));
    lines[i] = lines[i]!.replace("Build a REST API", "Build a WRONG API");
    writeFileSync(c.auditLogPath, lines.join("\n"));
    expect(await refusal(confirmSpecForExecution(c, executionId, run.id, { expectedTurnId: view.confirmTurnId })))
      .toBe("AUDIT_CHAIN_INVALID");
    expect(readFileSync(c.auditLogPath, "utf8")).not.toContain("SPEC_CONFIRMED");
  });

  it("without a binding keeps the CLI's existing behaviour", async () => {
    const { c, run, executionId } = await convergedRun();
    await confirmSpecForExecution(c, executionId);
    expect(getRun(c, run.id)?.status).toBe("spec_confirmed");
  });
});
