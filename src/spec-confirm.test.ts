import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { contextForProject } from "./project-context.js";
import { createRun, getRun, rebuildRunReadOnly } from "./run-store.js";
import { startRun, submitSpecReply, confirmSpecForExecution, resolveGate } from "./orchestration-runtime.js";
import { projectSpecRefinement, specCallBudget, redactSpecDiagnostics } from "./spec-reply.js";
import { loadSpecState, specPath, transcriptPath } from "./spec-state.js";
import { AuditLog } from "./audit-log.js";
import { withExecutionLock, lifecycleLockPath } from "./execution-lock.js";
import { boundTestContext } from "./test-support/test-target.js";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const asking = JSON.stringify({ phase: "asking", questions: ["Storage?"] });
const done = JSON.stringify({ phase: "converged", spec: { refinedGoal: "Todo API", openQuestions: [] } });
const open = JSON.stringify({ phase: "converged", spec: { refinedGoal: "Todo API", openQuestions: ["Authentication?"] } });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
async function fixture(max = 5) {
  const root = mkdtempSync(join(tmpdir(), "aegis-spec-corrective-")); roots.push(root);
  const ctx = boundTestContext("test", root);
  const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent", specMaxRounds: max }, "Build a REST API");
  await startRun(ctx, run.id);
  const id = getRun(ctx, run.id)!.executionId!;
  const view = () => projectSpecRefinement(ctx, id);
  const reply = (output: string, answer?: string) => submitSpecReply(ctx, {
    executionId: id, turnId: view().turnId, ...(answer === undefined ? {} : { answer }),
  }, { specRunner: async () => output });
  const bytes = () => [ctx.auditLogPath, specPath(ctx, id)].map(p => readFileSync(p, "utf8"));
  return { ctx, run, id, view, reply, bytes };
}

describe("canonical spec confirmation", () => {
  it("denies first-question and pending-question confirmation without changing state/audit", async () => {
    const f = await fixture();
    for (const output of [undefined, asking, open]) {
      if (output) await f.reply(output, f.view().canAnswer ? "SQLite" : undefined);
      const before = f.bytes();
      await expect(confirmSpecForExecution(f.ctx, f.id)).rejects.toMatchObject({ code: "SPEC_CONFIRM_NOT_READY" });
      expect(f.bytes()).toEqual(before);
    }
  });
  it("confirms a ready spec once; concurrent confirm requests cannot append twice", async () => {
    const f = await fixture(); await f.reply(done);
    const results = await Promise.allSettled([confirmSpecForExecution(f.ctx, f.id), confirmSpecForExecution(f.ctx, f.id)]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(r => r.status === "rejected")).toHaveLength(1);
    expect(new AuditLog(f.ctx.auditLogPath).read(f.id).filter(e => e.event === "SPEC_CONFIRMED")).toHaveLength(1);
    expect(loadSpecState(f.ctx, f.id)?.spec?.confirmed).toBe(true);
    const before = f.bytes();
    await expect(f.reply(asking, "late")).rejects.toMatchObject({ code: "SPEC_TURN_INVALID" });
    expect(f.bytes()).toEqual(before);
  });
  it("fails closed on malformed spec content, execution binding, and JSON", async () => {
    const f = await fixture(); await f.reply(done);
    const path = specPath(f.ctx, f.id), original = readFileSync(path, "utf8");
    for (const contents of ["{bad", JSON.stringify({ ...JSON.parse(original), spec: { openQuestions: [] } }),
      JSON.stringify({ ...JSON.parse(original), executionId: "foreign" })]) {
      writeFileSync(path, contents); const before = f.bytes();
      await expect(confirmSpecForExecution(f.ctx, f.id)).rejects.toMatchObject({ code: "SPEC_STATE_INVALID" });
      expect(f.bytes()).toEqual(before);
    }
  });
  it("rechecks readiness after a reply completes inside the same lock", async () => {
    const f = await fixture(); await f.reply(asking);
    const entered = deferred(), release = deferred();
    const reply = submitSpecReply(f.ctx, { executionId: f.id, turnId: f.view().turnId, answer: "SQLite" }, {
      specRunner: async () => { entered.resolve(); await release.promise; return done; },
    });
    await entered.promise;
    const confirm = confirmSpecForExecution(f.ctx, f.id);
    // Attach immediately so an outside-lock precheck mutation is observed as an assertion, not unhandled rejection.
    const observed = Promise.allSettled([reply, confirm]);
    release.resolve();
    expect((await observed).map(r => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(rebuildRunReadOnly(f.ctx, f.run.id)?.status).toBe("spec_confirmed");
    expect(loadSpecState(f.ctx, f.id)?.spec?.confirmed).toBe(true);
    expect(loadSpecState(f.ctx, f.id)?.phase).toBe("confirmed");
    const events = new AuditLog(f.ctx.auditLogPath).read(f.id).map(e => e.event);
    expect(events.at(-1)).toBe("SPEC_CONFIRMED");
  });
  it("the internal gate uses the same ready check and cannot confirm an open spec", async () => {
    const f = await fixture(); await f.reply(open);
    const before = f.bytes();
    await expect(resolveGate(f.ctx, { gateId: "spec", runId: f.run.id, decision: "proceed", data: { confirm: true } }))
      .rejects.toMatchObject({ code: "SPEC_CONFIRM_NOT_READY" });
    expect(f.bytes()).toEqual(before);
  });
  it("maps a busy lifecycle lease without writing", async () => {
    const f = await fixture(); await f.reply(done);
    const before = f.bytes(), prior = process.env.AEGIS_EXECUTION_LOCK_TIMEOUT_MS;
    process.env.AEGIS_EXECUTION_LOCK_TIMEOUT_MS = "30";
    try {
      await withExecutionLock(lifecycleLockPath(f.ctx.runsDir, f.run.id), async () => {
        await expect(confirmSpecForExecution(f.ctx, f.id)).rejects.toMatchObject({ code: "SPEC_BUSY" });
      });
    } finally { if (prior === undefined) delete process.env.AEGIS_EXECUTION_LOCK_TIMEOUT_MS; else process.env.AEGIS_EXECUTION_LOCK_TIMEOUT_MS = prior; }
    expect(f.bytes()).toEqual(before);
  });
});

describe("authoritative Spec Agent invocation budget", () => {
  it("counts the first question and every asking call, then refuses without any write or admission", async () => {
    const f = await fixture(); const rounds: number[] = [];
    let turn = f.view().turnId;
    for (let i = 1; i <= 5; i++) {
      const result = await submitSpecReply(f.ctx, { executionId: f.id, turnId: turn, ...(i > 1 ? { answer: "SQLite" } : {}) }, {
        specRunner: async input => { rounds.push(input.round); return asking; },
      });
      expect(result.view.callsUsed).toBe(i);
      if (i < 5) expect(result.view.state).toBe("question_pending");
      turn = result.view.turnId ?? turn;
    }
    expect(rounds).toEqual([1, 2, 3, 4, 5]);
    expect(f.view()).toMatchObject({ state: "budget_exhausted", callsUsed: 5, maxCalls: 5, canAnswer: false });
    const before = [...f.bytes(), readFileSync(transcriptPath(f.ctx, f.id), "utf8")];
    await expect(submitSpecReply(f.ctx, { executionId: f.id, turnId: turn, answer: "more" }, {
      specRunner: async () => { rounds.push(6); return done; },
    })).rejects.toMatchObject({ code: "SPEC_BUDGET_EXHAUSTED" });
    await expect(resolveGate(f.ctx, { gateId: "spec", runId: f.run.id, decision: "proceed" }, { specRunner: async () => done }))
      .rejects.toMatchObject({ code: "SPEC_BUDGET_EXHAUSTED" });
    expect([...f.bytes(), readFileSync(transcriptPath(f.ctx, f.id), "utf8")]).toEqual(before);
    expect(rounds).toHaveLength(5);
    expect(new AuditLog(f.ctx.auditLogPath).read(f.id).map(e => e.event)).not.toContain("SPEC_CONFIRMED");
  });
  it("permits only one of two concurrent requests for the last slot", async () => {
    const f = await fixture(2); await f.reply(asking);
    const turnId = f.view().turnId; let calls = 0;
    // Contend on a real lifecycle lease before racing for the final slot. Without
    // this assertion, synchronous admission can accidentally serialize a broken
    // unlocked implementation in a single-process test.
    const prior = process.env.AEGIS_EXECUTION_LOCK_TIMEOUT_MS;
    process.env.AEGIS_EXECUTION_LOCK_TIMEOUT_MS = "30";
    const before = f.bytes();
    try {
      await withExecutionLock(lifecycleLockPath(f.ctx.runsDir, f.run.id), async () => {
        const blocked = await Promise.allSettled(["one", "two"].map(answer => submitSpecReply(f.ctx, { executionId: f.id, turnId, answer }, {
          specRunner: async () => { calls++; return asking; },
        })));
        expect(blocked.map(r => r.status === "rejected" ? r.reason.code : "fulfilled")).toEqual(["SPEC_BUSY", "SPEC_BUSY"]);
        expect(calls).toBe(0); expect(f.bytes()).toEqual(before);
      });
    } finally { if (prior === undefined) delete process.env.AEGIS_EXECUTION_LOCK_TIMEOUT_MS; else process.env.AEGIS_EXECUTION_LOCK_TIMEOUT_MS = prior; }
    const results = await Promise.allSettled(["one", "two"].map(answer => submitSpecReply(f.ctx, { executionId: f.id, turnId, answer }, {
      specRunner: async () => { calls++; return asking; },
    })));
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(calls).toBe(1);
    expect(f.view().callsUsed).toBe(2);
  });
  it("does not make open questions confirmation-ready at the final slot", async () => {
    const f = await fixture(1); await f.reply(open);
    expect(f.view().state).toBe("budget_exhausted");
    await expect(confirmSpecForExecution(f.ctx, f.id)).rejects.toMatchObject({ code: "SPEC_CONFIRM_NOT_READY" });
  });
});


describe("historical budget and diagnostic projections", () => {
  it("counts old round-1 histories by admissions and rejects missing or duplicate evidence", async () => {
    const f = await fixture(); await f.reply(asking); await f.reply(asking, "SQLite");
    const events = new AuditLog(f.ctx.auditLogPath).read(f.id);
    const legacy = events.map(e => e.event === "SPEC_QUESTION" ? { ...e, round: 1 } : e);
    expect(specCallBudget(legacy, f.run.id)).toEqual({ callsUsed: 2, maxCalls: 5 });
    expect(() => specCallBudget(legacy.filter(e => e.event !== "INVOCATION_ADMITTED"), f.run.id))
      .toThrow(/admission/);
    const admission = legacy.find(e => e.event === "INVOCATION_ADMITTED")!;
    expect(() => specCallBudget([...legacy, admission], f.run.id)).toThrow(/ambiguous/);
    expect(() => specCallBudget(legacy.filter(e => e.event !== "ROLE_INVOCATION_DECISION"), f.run.id))
      .toThrow(/reconstructed/);
  });
  it("redacts historical run and SSE diagnostics without changing local audit values", () => {
    const secret = "/Users/private/secret C:\\Users\\private\\secret sk-test-secret Bearer abc123 ANTHROPIC_API_KEY=sentinel\n at private.run (private.ts:1)";
    const raw = { run: { failureReason: "Spec output rejected: " + secret }, events: [
      { event: "ABORTED", reason: "Spec invocation failed: " + secret },
      { event: "INVOCATION_SETTLED", role: "spec_agent", process_result: { kind: "failed", message: secret } },
    ] };
    expect(JSON.stringify(redactSpecDiagnostics(raw))).not.toContain("secret");
    expect(JSON.stringify(redactSpecDiagnostics(raw))).not.toContain("sentinel");
    expect(raw.run.failureReason).toContain(secret);
  });
});
