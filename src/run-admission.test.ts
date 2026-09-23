/**
 * Durable goal-only run admission (`admitGoalRun`): one submission id admits
 * at most one run per project, answered from the run records on disk — never
 * from process memory — including after a failure that follows the durable
 * write. The HTTP adapter (and a real dashboard restart) is covered by
 * bin-dashboard-run-create.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { AuditLog } from "./audit-log.js";
import { contextForProject } from "./project-context.js";
import { admitGoalRun, findAdmittedRun, RunAdmissionError } from "./run-admission.js";
import {
  createRun, defaultRunConfig, getRun, isValidRunAdmission, listRuns, runGoalDigest, type RunRecord,
} from "./run-store.js";
import { startRun } from "./orchestration-runtime.js";

const ROOT = ".aegis/test-run-admission";
const S1 = "1".repeat(32);
const S2 = "2".repeat(32);
const GOAL = "build a todo api";

function cleanup() {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
}
beforeEach(cleanup);
afterEach(cleanup);

const ctx = (project = "alpha") => contextForProject(project, ROOT);

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  throw new Error("expected a refusal");
}

function runFileBytes(c: ReturnType<typeof ctx>): Record<string, string> {
  if (!existsSync(c.runsDir)) return {};
  return Object.fromEntries(readdirSync(c.runsDir).filter((f) => f.endsWith(".json"))
    .map((f) => [f, readFileSync(join(c.runsDir, f), "utf8")]));
}

/** The durable state the rejected candidate could leave: a run without its execution id. */
function partialRun(c: ReturnType<typeof ctx>, submissionId = S1, goal = GOAL): RunRecord {
  return createRun(c, null, defaultRunConfig(), goal, {
    admission: { source: "dashboard_new_run", submissionId, goalDigest: runGoalDigest(goal) },
  });
}

describe("admitGoalRun — first admission", () => {
  it("creates one draft run with server ids, defaults and its receipt in a single write", async () => {
    const c = ctx();
    const { created, run } = await admitGoalRun(c, { goal: `  ${GOAL}\n`, submissionId: S1 });
    expect(created).toBe(true);
    const onDisk = getRun(c, run.id)!;
    expect(onDisk).toMatchObject({ status: "draft", goal: GOAL, config: defaultRunConfig(), project: "alpha" });
    expect(onDisk.id).toMatch(/^run_[0-9a-f-]{36}$/);
    expect(onDisk.executionId).toMatch(/^exec_[0-9a-f]{12}$/);
    expect(onDisk.admission).toEqual({ source: "dashboard_new_run", submissionId: S1, goalDigest: runGoalDigest(GOAL) });
    expect(Object.keys(runFileBytes(c))).toHaveLength(1);
    // The runtime keeps the pre-assigned execution id.
    await startRun(c, run.id, {});
    expect(getRun(c, run.id)?.executionId).toBe(onDisk.executionId);
  });
});

describe("admitGoalRun — retries are answered from durable state", () => {
  it("returns the same run for the same submission and normalized goal, without writing", async () => {
    const c = ctx();
    const first = await admitGoalRun(c, { goal: GOAL, submissionId: S1 });
    const before = runFileBytes(c);
    const again = await admitGoalRun(c, { goal: `\n${GOAL}  `, submissionId: S1 });
    expect(again).toMatchObject({ created: false });
    expect(again.run.id).toBe(first.run.id);
    expect(again.run.executionId).toBe(first.run.executionId);
    expect(runFileBytes(c)).toEqual(before);
  });

  it("refuses the same submission for a different goal, writing nothing", async () => {
    const c = ctx();
    await admitGoalRun(c, { goal: GOAL, submissionId: S1 });
    const before = runFileBytes(c);
    expect(await code(admitGoalRun(c, { goal: "build a different api", submissionId: S1 }))).toBe("RUN_SUBMISSION_CONFLICT");
    expect(runFileBytes(c)).toEqual(before);
  });

  it("keeps projects independent: the same submission id admits one run per project", async () => {
    const a = await admitGoalRun(ctx("alpha"), { goal: GOAL, submissionId: S1 });
    const b = await admitGoalRun(ctx("beta"), { goal: "another goal entirely", submissionId: S1 });
    expect(a.created && b.created).toBe(true);
    expect(a.run.id).not.toBe(b.run.id);
    expect((await admitGoalRun(ctx("alpha"), { goal: GOAL, submissionId: S1 })).run.id).toBe(a.run.id);
    expect((await admitGoalRun(ctx("beta"), { goal: "another goal entirely", submissionId: S1 })).run.id).toBe(b.run.id);
  });

  it("does not depend on how many other submissions were admitted since (no cache to evict or expire)", async () => {
    const c = ctx();
    const first = await admitGoalRun(c, { goal: GOAL, submissionId: S1 });
    for (let i = 0; i < 260; i++) {
      await admitGoalRun(c, { goal: `goal ${i}`, submissionId: `e${i.toString(16).padStart(31, "0")}` });
    }
    const again = await admitGoalRun(c, { goal: GOAL, submissionId: S1 });
    expect(again).toMatchObject({ created: false });
    expect(again.run.id).toBe(first.run.id);
    expect(listRuns(c)).toHaveLength(261);
  }, 60000);

  it("serializes concurrent first admissions of one submission into one run", async () => {
    const c = ctx();
    const results = await Promise.all(Array.from({ length: 5 }, () => admitGoalRun(c, { goal: GOAL, submissionId: S1 })));
    expect(new Set(results.map((r) => r.run.id)).size).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(listRuns(c)).toHaveLength(1);
  });
});

describe("admitGoalRun — failures after the durable write", () => {
  it("reports a run whose admission failed after the write as created, and a retry finds it", async () => {
    const c = ctx();
    const failed = await admitGoalRun(c, { goal: GOAL, submissionId: S1 }, {
      afterDurableCreate: () => { throw new Error("simulated failure after the durable write"); },
    });
    expect(failed.created).toBe(true);
    expect(failed.run.executionId).toMatch(/^exec_/);
    const retry = await admitGoalRun(c, { goal: GOAL, submissionId: S1 });
    expect(retry).toMatchObject({ created: false });
    expect(retry.run.id).toBe(failed.run.id);
    expect(retry.run.executionId).toBe(failed.run.executionId);
    expect(listRuns(c)).toHaveLength(1);
  });

  it("a retry racing the failing first admission still yields one run", async () => {
    const c = ctx();
    const results = await Promise.all([
      admitGoalRun(c, { goal: GOAL, submissionId: S1 }, { afterDurableCreate: () => { throw new Error("simulated"); } }),
      admitGoalRun(c, { goal: GOAL, submissionId: S1 }),
      admitGoalRun(c, { goal: GOAL, submissionId: S1 }),
    ]);
    expect(new Set(results.map((r) => r.run.id)).size).toBe(1);
    expect(listRuns(c)).toHaveLength(1);
  });

  it("completes a run left without its execution id exactly once, and never creates another", async () => {
    const c = ctx();
    const partial = partialRun(c);
    expect(getRun(c, partial.id)?.executionId).toBeUndefined();

    const [a, b] = await Promise.all([
      admitGoalRun(c, { goal: GOAL, submissionId: S1 }),
      admitGoalRun(c, { goal: GOAL, submissionId: S1 }),
    ]);
    expect(a.run.id).toBe(partial.id);
    expect(b.run.id).toBe(partial.id);
    expect(a.created || b.created).toBe(false);
    const assigned = getRun(c, partial.id)?.executionId;
    expect(assigned).toMatch(/^exec_[0-9a-f]{12}$/);
    expect(a.run.executionId).toBe(assigned);
    expect(b.run.executionId).toBe(assigned);
    // A later retry does not assign a second execution id.
    expect((await admitGoalRun(c, { goal: GOAL, submissionId: S1 })).run.executionId).toBe(assigned);
    expect(listRuns(c)).toHaveLength(1);
  });

  it("never assigns an execution id to an admitted run that is no longer a draft", async () => {
    const c = ctx();
    const partial = partialRun(c);
    writeFileSync(join(c.runsDir, `${partial.id}.json`), JSON.stringify({ ...getRun(c, partial.id), status: "failed" }));
    const retry = await admitGoalRun(c, { goal: GOAL, submissionId: S1 });
    expect(retry.run.id).toBe(partial.id);
    expect(getRun(c, partial.id)?.executionId).toBeUndefined();
  });
});

describe("admission receipts are strict and never manufactured", () => {
  it("leaves CLI-created and historical runs without a receipt, loadable and unmatched", async () => {
    const c = ctx();
    const legacy = createRun(c, null, defaultRunConfig(), GOAL);
    const legacyBytes = readFileSync(join(c.runsDir, `${legacy.id}.json`), "utf8");
    expect(getRun(c, legacy.id)?.admission).toBeUndefined();
    const admitted = await admitGoalRun(c, { goal: GOAL, submissionId: S1 });
    expect(admitted.run.id).not.toBe(legacy.id);
    expect(readFileSync(join(c.runsDir, `${legacy.id}.json`), "utf8")).toBe(legacyBytes);
    expect(findAdmittedRun(c, S2)).toBeNull();
  });

  it("fails closed on a malformed or duplicated receipt naming the submission", async () => {
    const c = ctx();
    const run = partialRun(c);
    const path = join(c.runsDir, `${run.id}.json`);
    writeFileSync(path, JSON.stringify({ ...getRun(c, run.id), admission: { source: "dashboard_new_run", submissionId: S1, goalDigest: "nope" } }));
    const before = runFileBytes(c);
    expect(await code(admitGoalRun(c, { goal: GOAL, submissionId: S1 }))).toBe("RUN_ADMISSION_INVALID");
    expect(runFileBytes(c)).toEqual(before);
    // A malformed receipt for some other submission does not block this one.
    const other = await admitGoalRun(c, { goal: GOAL, submissionId: S2 });
    expect(other.created).toBe(true);

    const d = ctx("delta");
    partialRun(d);
    partialRun(d);
    expect(await code(admitGoalRun(d, { goal: GOAL, submissionId: S1 }))).toBe("RUN_ADMISSION_INVALID");
  });

  it("validates the receipt shape exactly, and createRun refuses a bad receipt or execution id", () => {
    const good = { source: "dashboard_new_run" as const, submissionId: S1, goalDigest: runGoalDigest(GOAL) };
    expect(isValidRunAdmission(good)).toBe(true);
    for (const bad of [null, [], { ...good, extra: 1 }, { ...good, source: "cli" }, { ...good, submissionId: "A".repeat(32) },
      { ...good, goalDigest: "x" }, { source: good.source, submissionId: S1 }]) {
      expect(isValidRunAdmission(bad), JSON.stringify(bad)).toBe(false);
    }
    const c = ctx();
    expect(() => createRun(c, null, defaultRunConfig(), GOAL, { admission: { ...good, goalDigest: "x" } })).toThrow(/admission/);
    expect(() => createRun(c, null, defaultRunConfig(), GOAL, { executionId: "../../etc" })).toThrow(/execution id/);
    expect(listRuns(c)).toHaveLength(0);
  });

  it("refuses a malformed submission id or goal before touching anything", async () => {
    const c = ctx();
    for (const id of [undefined, 7, "", "abc", "A".repeat(32), `${"a".repeat(31)}/`]) {
      expect(await code(admitGoalRun(c, { goal: GOAL, submissionId: id })), String(id)).toBe("RUN_SUBMISSION_INVALID");
    }
    expect(await code(admitGoalRun(c, { goal: "  ", submissionId: S1 }))).toBe("RUN_GOAL_EMPTY");
    await admitGoalRun(c, { goal: GOAL, submissionId: "not hex" }).catch((e) => expect(e).toBeInstanceOf(RunAdmissionError));
    expect(existsSync(c.runsDir) ? readdirSync(c.runsDir) : []).toEqual([]);
  });
});

describe("audit integrity gates admission and retry alike", () => {
  it("refuses a fresh admission and a retry on a tampered chain, without any write or repair", async () => {
    const c = ctx();
    const partial = partialRun(c, S2);
    new AuditLog(c.auditLogPath).append("SPEC_SKIPPED", "exec_tamperseed01", { goal: "seed", reason: "seed" });
    const text = readFileSync(c.auditLogPath, "utf8");
    writeFileSync(c.auditLogPath, text.replace('"seed"', '"SEED"'));
    const before = runFileBytes(c);

    expect(await code(admitGoalRun(c, { goal: GOAL, submissionId: S1 }))).toBe("AUDIT_CHAIN_INVALID");
    expect(await code(admitGoalRun(c, { goal: GOAL, submissionId: S2 }))).toBe("AUDIT_CHAIN_INVALID");
    expect(runFileBytes(c)).toEqual(before);
    expect(getRun(c, partial.id)?.executionId).toBeUndefined();
  });
});
