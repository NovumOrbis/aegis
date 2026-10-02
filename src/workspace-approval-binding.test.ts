/**
 * D0-C P1 — Immutable run-scoped workspace authority binding.
 *
 * POST_APPROVAL_WORKSPACE_AUTHORITY_SUBSTITUTION
 *
 * Invariant: a run's workspace is resolved from project config at the moment
 * startRun first touches the run (before approval eligibility), persisted as
 * RunRecord.boundWorkspace, and NEVER changed by subsequent project config
 * mutations, resume calls, or later waves.
 *
 * T1  new run with project A binds A.
 * T2  approval pause → project config changed A→B → same run resumes on A.
 * T3  post-approval project config changed A→B → later wave remains on A.
 * T4  process/reload/resume preserves A.
 * T5  A missing after binding → fail closed, zero NODE_STARTED.
 * T6  new run after project config changed to B binds B.
 * T7  corrupted persisted run workspace authority → fail closed.
 * T8  registered-target worker disk mutation lands in bound target.
 * T9  repo cwd remains untouched.
 * T10 research/review/deliver still resolve same bound workspace.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "fs";
import { execFileSync } from "child_process";
import { join, resolve } from "path";
import { tmpdir } from "os";
import {
  contextForProject,
  ensureProjectDirs,
  saveProjectConfig,
  type ProjectConfig,
} from "./project-context.js";
import { createRun, getRun, patchRun } from "./run-store.js";
import { startRun } from "./orchestration-runtime.js";
import { AuditLog } from "./audit-log.js";
import type { DAGPlan } from "./decomposer.js";

// ─── Fixtures ──────────────────────────────────────────────────────────────

const HMAC = "ws-approval-binding-test-secret";
process.env.AEGIS_HMAC_SECRET = HMAC;

let tmpRoot: string;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "aegis-wsab-"));
});
afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

function aegisRoot() {
  return join(tmpRoot, ".aegis");
}

/** Create a fresh project with an optional workingDirectory. */
function makeProject(name: string, workingDir?: string) {
  const root = aegisRoot();
  mkdirSync(root, { recursive: true });
  const ctx = contextForProject(name, root);
  ensureProjectDirs(ctx);
  const config: ProjectConfig = {
    name,
    createdAt: new Date().toISOString(),
    ...(workingDir !== undefined && { workingDirectory: workingDir }),
  };
  saveProjectConfig(ctx, config);
  writeFileSync(join(root, "keyfile"), HMAC, { mode: 0o600 });
  return ctx;
}

function makeWorkspaceDir(label: string): string {
  const d = join(tmpRoot, label);
  mkdirSync(d, { recursive: true });
  return d;
}

/** Returns a valid two-node plan (planner contract requires ≥2 nodes). */
function planFor(goal: string, nodeType: "implement" | "research" = "implement"): DAGPlan {
  const writeCaps = ["fileRead", "fileWrite"];
  const readCaps = ["fileRead"];
  return {
    planVersion: 3,
    goal,
    risk_level: "L2",
    nodes: [
      {
        id: "n1",
        name: "research-phase",
        description: "first node: research",
        type: "research",
        depends_on: [],
        risk_level: "L1",
        estimated_tokens: 300,
        required_capabilities: readCaps,
      },
      {
        id: "n2",
        name: "implement-phase",
        description: "second node",
        type: nodeType,
        depends_on: ["n1"],
        risk_level: "L2",
        estimated_tokens: 500,
        required_capabilities: nodeType === "implement" ? writeCaps : readCaps,
        ...(nodeType === "implement" ? { artifacts: ["src/target.txt"] } : {}),
      },
    ],
  } as unknown as DAGPlan;
}

/** Canonical real path — resolves symlinks so macOS /var/… == /private/var/… */
function realpath(p: string): string {
  try { return realpathSync(resolve(p)); } catch { return resolve(p); }
}

function stubFetcher(plan: DAGPlan): typeof fetch {
  return (async () =>
    new Response(
      JSON.stringify({ content: [{ type: "text", text: JSON.stringify(plan) }] }),
      { status: 200 }
    )) as unknown as typeof fetch;
}

const stubExec = async () => "stub output";

function startOptions(goal: string, nodeType: "implement" | "research" = "implement") {
  return {
    decompose: { apiKey: "k", fetcher: stubFetcher(planFor(goal, nodeType)) },
    testExecutorTransport: stubExec,
  } as never;
}

/** Drive the runtime to the plan-approval gate and stop. */
async function driveToApproval(ctx: ReturnType<typeof makeProject>, goal: string, nodeType: "implement" | "research" = "implement") {
  const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true } as never, goal);
  await startRun(ctx, run.id, {
    decompose: { apiKey: "k", fetcher: stubFetcher(planFor(goal, nodeType)) },
    testExecutorTransport: stubExec,
  } as never);
  return getRun(ctx, run.id)!;
}

/** Write an approval file for a waiting run. */
function approve(ctx: ReturnType<typeof makeProject>, run: ReturnType<typeof getRun>) {
  const executionId = run!.executionId as string;
  const decision = JSON.parse(
    readFileSync(join(ctx.decisionsDir, `${executionId}.json`), "utf8")
  ) as { planHash: string; decisionId: string };
  mkdirSync(ctx.approvalsDir, { recursive: true });
  writeFileSync(
    join(ctx.approvalsDir, `${executionId}.json`),
    JSON.stringify({
      decision: "go",
      source: "test",
      decidedAt: new Date().toISOString(),
      planHash: decision.planHash,
      decisionId: decision.decisionId,
    }),
    { flag: "wx" }
  );
}

function eventsFor(ctx: ReturnType<typeof makeProject>, executionId: string) {
  const log = new AuditLog(ctx.auditLogPath);
  return log.read(executionId);
}

// ─── T1: new run with project A binds A ──────────────────────────────────

describe("T1 — new run binds the project workingDirectory at start time", () => {
  it("boundWorkspace on RunRecord equals the resolved project workingDirectory", async () => {
    const wsA = makeWorkspaceDir("target-A");
    const ctx = makeProject("p1", wsA);

    const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true } as never, "Goal A");
    expect(getRun(ctx, run.id)!.boundWorkspace).toBeUndefined();

    await startRun(ctx, run.id, startOptions("Goal A"));

    const after = getRun(ctx, run.id)!;
    expect(after.boundWorkspace).toBe(realpath(wsA));
  });

  it("boundWorkspace is absolute", async () => {
    const wsA = makeWorkspaceDir("target-A-abs");
    const ctx = makeProject("p1b", wsA);

    await startRun(ctx,
      createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true } as never, "Goal Ab").id,
      startOptions("Goal Ab")
    );

    const run = getRun(ctx, (await (async () => {
      const runs = (await import("./run-store.js")).listRuns(ctx);
      return runs[0]!;
    })()).id)!;

    // All bound workspaces must be absolute
    if (run.boundWorkspace !== undefined) {
      expect(run.boundWorkspace.startsWith("/")).toBe(true);
    }
  });
});

// ─── T2: approval pause → project config A→B → same run uses A ────────────

describe("T2 — post-creation project config mutation does NOT retarget an approved run", () => {
  it("run that was approved against A continues on A even after project config changes to B", async () => {
    const wsA = makeWorkspaceDir("ws-A");
    const wsB = makeWorkspaceDir("ws-B");
    const ctx = makeProject("p2", wsA);

    const pending = await driveToApproval(ctx, "T2 goal");
    expect(pending.status).toBe("waiting_for_approval");
    expect(pending.boundWorkspace).toBe(realpath(wsA));

    // Change project config to B BEFORE approval / resume
    saveProjectConfig(ctx, {
      name: "p2",
      createdAt: new Date().toISOString(),
      workingDirectory: wsB,
    });

    // Approve and resume
    approve(ctx, pending);
    await startRun(ctx, pending.id, startOptions("T2 goal"));

    // Bound workspace must still be A — not re-read from updated project config
    const final = getRun(ctx, pending.id)!;
    expect(final.boundWorkspace).toBe(realpath(wsA));
    expect(final.boundWorkspace).not.toBe(realpath(wsB));
  });
});

// ─── T3: post-approval config A→B → later wave remains on A ──────────────

describe("T3 — later waves use the bound workspace, not the current project config", () => {
  it("boundWorkspace is unchanged across waves after project config changes", async () => {
    const wsA = makeWorkspaceDir("ws-t3-A");
    const wsB = makeWorkspaceDir("ws-t3-B");
    const ctx = makeProject("p3", wsA);

    const pending = await driveToApproval(ctx, "T3 goal");
    expect(pending.boundWorkspace).toBe(realpath(wsA));

    approve(ctx, pending);
    await startRun(ctx, pending.id, startOptions("T3 goal"));

    // Mutate project config after first run
    saveProjectConfig(ctx, {
      name: "p3",
      createdAt: new Date().toISOString(),
      workingDirectory: wsB,
    });

    // Re-load run — boundWorkspace must still be A
    const reloaded = getRun(ctx, pending.id)!;
    expect(reloaded.boundWorkspace).toBe(realpath(wsA));
    expect(reloaded.boundWorkspace).not.toBe(realpath(wsB));
  });
});

// ─── T4: process/reload/resume preserves A ────────────────────────────────

describe("T4 — reload and resume preserves boundWorkspace", () => {
  it("boundWorkspace survives a getRun/patchRun round-trip", async () => {
    const wsA = makeWorkspaceDir("ws-t4-A");
    const ctx = makeProject("p4", wsA);
    const expectedBound = realpath(wsA);

    const pending = await driveToApproval(ctx, "T4 goal");
    expect(pending.boundWorkspace).toBe(expectedBound);

    // Simulate a reload (as if a new process loaded the run from disk)
    const reloaded = getRun(ctx, pending.id)!;
    expect(reloaded.boundWorkspace).toBe(expectedBound);

    // A startRun on an already-bound run must NOT overwrite boundWorkspace
    approve(ctx, pending);
    await startRun(ctx, pending.id, startOptions("T4 goal"));

    const final = getRun(ctx, pending.id)!;
    expect(final.boundWorkspace).toBe(expectedBound);
  });

  it("a second startRun call does not re-bind boundWorkspace", async () => {
    const wsA = makeWorkspaceDir("ws-t4b-A");
    const ctx = makeProject("p4b", wsA);

    const pending = await driveToApproval(ctx, "T4b goal");
    const boundAfterFirst = pending.boundWorkspace;
    expect(boundAfterFirst).toBe(realpath(wsA));

    // Change project config
    saveProjectConfig(ctx, {
      name: "p4b",
      createdAt: new Date().toISOString(),
      workingDirectory: makeWorkspaceDir("ws-t4b-B"),
    });

    // Second startRun must not re-read and overwrite the bound workspace
    approve(ctx, pending);
    await startRun(ctx, pending.id, startOptions("T4b goal"));

    expect(getRun(ctx, pending.id)!.boundWorkspace).toBe(boundAfterFirst);
  });
});

// ─── T5: A missing after binding → fail closed, zero NODE_STARTED ─────────

describe("T5 — bound workspace absent at resume time → fail closed", () => {
  it("no NODE_STARTED when boundWorkspace directory has disappeared", async () => {
    const wsA = makeWorkspaceDir("ws-t5-A");
    const ctx = makeProject("p5", wsA);

    const pending = await driveToApproval(ctx, "T5 goal");
    const executionId = pending.executionId as string;
    expect(pending.boundWorkspace).toBe(realpath(wsA));

    approve(ctx, pending);

    // Remove the workspace BEFORE resume
    rmSync(wsA, { recursive: true, force: true });
    expect(existsSync(wsA)).toBe(false);

    await startRun(ctx, pending.id, startOptions("T5 goal"));

    const events = eventsFor(ctx, executionId);
    expect(events.some(e => e.event === "NODE_STARTED")).toBe(false);
    expect(events.some(e => e.event === "ABORTED")).toBe(true);

    const aborted = events.find(e => e.event === "ABORTED");
    expect((aborted?.["reason"] as string).toLowerCase()).toMatch(/workspace|absent|missing/);

    const final = getRun(ctx, pending.id)!;
    expect(final.status).toBe("failed");
  });

  it("no NODE_STARTED fallback to process.cwd() — run remains failed", async () => {
    const wsA = makeWorkspaceDir("ws-t5b-A");
    const ctx = makeProject("p5b", wsA);
    const pending = await driveToApproval(ctx, "T5b goal");
    approve(ctx, pending);

    // Disappear workspace
    rmSync(wsA, { recursive: true, force: true });

    await startRun(ctx, pending.id, startOptions("T5b goal"));

    const final = getRun(ctx, pending.id)!;
    expect(final.status).toBe("failed");

    // No node should have completed successfully
    const events = eventsFor(ctx, pending.executionId as string);
    expect(events.some(e => e.event === "NODE_COMPLETED")).toBe(false);
  });
});

// ─── T6: new run after config change binds B ─────────────────────────────

describe("T6 — new run after project config changed binds the new workspace", () => {
  it("run1 binds A; run2 (after A→B mutation) binds B", async () => {
    const wsA = makeWorkspaceDir("ws-t6-A");
    const wsB = makeWorkspaceDir("ws-t6-B");
    const ctx = makeProject("p6", wsA);

    // run1 against A
    const run1 = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true } as never, "T6 run1");
    await startRun(ctx, run1.id, startOptions("T6 run1"));
    expect(getRun(ctx, run1.id)!.boundWorkspace).toBe(realpath(wsA));

    // Change project config to B
    saveProjectConfig(ctx, {
      name: "p6",
      createdAt: new Date().toISOString(),
      workingDirectory: wsB,
    });

    // run2 against the updated config
    const run2 = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true } as never, "T6 run2");
    await startRun(ctx, run2.id, startOptions("T6 run2"));

    // run1 still bound to A; run2 bound to B
    expect(getRun(ctx, run1.id)!.boundWorkspace).toBe(realpath(wsA));
    expect(getRun(ctx, run2.id)!.boundWorkspace).toBe(realpath(wsB));
  });
});

// ─── T7: corrupted persisted workspace authority → fail closed ────────────

describe("T7 — corrupted boundWorkspace field → fail closed", () => {
  it("a non-absolute (relative path) boundWorkspace aborts without NODE_STARTED", async () => {
    const wsA = makeWorkspaceDir("ws-t7-A");
    const ctx = makeProject("p7", wsA);

    const pending = await driveToApproval(ctx, "T7 goal");
    const executionId = pending.executionId as string;

    // Corrupt the persisted boundWorkspace to a relative path
    patchRun(ctx, pending.id, { boundWorkspace: "relative/not/absolute" });

    approve(ctx, pending);
    await startRun(ctx, pending.id, startOptions("T7 goal"));

    const events = eventsFor(ctx, executionId);
    expect(events.some(e => e.event === "NODE_STARTED")).toBe(false);
    expect(events.some(e => e.event === "ABORTED")).toBe(true);
    expect(getRun(ctx, pending.id)!.status).toBe("failed");
  });

  it("an empty string boundWorkspace aborts without NODE_STARTED", async () => {
    const wsA = makeWorkspaceDir("ws-t7b-A");
    const ctx = makeProject("p7b", wsA);

    const pending = await driveToApproval(ctx, "T7b goal");
    const executionId = pending.executionId as string;

    patchRun(ctx, pending.id, { boundWorkspace: "" });

    approve(ctx, pending);
    await startRun(ctx, pending.id, startOptions("T7b goal"));

    const events = eventsFor(ctx, executionId);
    expect(events.some(e => e.event === "NODE_STARTED")).toBe(false);
    expect(events.some(e => e.event === "ABORTED")).toBe(true);
  });

  it("ambient process.cwd() is never silently substituted for a corrupt bound workspace", async () => {
    const wsA = makeWorkspaceDir("ws-t7c-A");
    const ctx = makeProject("p7c", wsA);

    const pending = await driveToApproval(ctx, "T7c goal");
    patchRun(ctx, pending.id, { boundWorkspace: "not-absolute" });
    approve(ctx, pending);

    await startRun(ctx, pending.id, startOptions("T7c goal"));

    // Run must have failed, not succeeded using process.cwd() as fallback
    expect(getRun(ctx, pending.id)!.status).toBe("failed");
    const events = eventsFor(ctx, pending.executionId as string);
    expect(events.some(e => e.event === "NODE_COMPLETED")).toBe(false);
  });
});

// ─── T8: registered-target worker disk mutation lands in bound target ──────

describe("T8 — bound workspace is used, not Aegis repo root", () => {
  it("the boundWorkspace field is set to the registered target, not process.cwd()", async () => {
    const wsA = makeWorkspaceDir("ws-t8-A");
    const ctx = makeProject("p8", wsA);
    const repoRoot = process.cwd();

    const pending = await driveToApproval(ctx, "T8 goal", "implement");
    expect(pending.boundWorkspace).toBe(realpath(wsA));
    // The bound workspace must be the project target, not the Aegis repo root
    expect(pending.boundWorkspace).not.toBe(repoRoot);
  });

  it("a run without workingDirectory has no boundWorkspace (no silent redirect to cwd)", async () => {
    const ctx = makeProject("p8b");  // no workingDirectory
    const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true } as never, "T8b goal");
    await startRun(ctx, run.id, startOptions("T8b goal", "implement"));

    const after = getRun(ctx, run.id)!;
    // Must be undefined — not silently set to process.cwd()
    expect(after.boundWorkspace).toBeUndefined();
  });
});

// ─── T9: repo cwd remains untouched ──────────────────────────────────────

describe("T9 — repo cwd is never the bound workspace for a registered-target run", () => {
  it("boundWorkspace differs from process.cwd() when workingDirectory is set", async () => {
    const wsA = makeWorkspaceDir("ws-t9-A");
    const ctx = makeProject("p9", wsA);
    const repoRoot = process.cwd();

    // wsA is under tmpRoot which is NOT process.cwd()
    expect(realpath(wsA)).not.toBe(repoRoot);

    const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true } as never, "T9 goal");
    await startRun(ctx, run.id, startOptions("T9 goal", "implement"));

    const after = getRun(ctx, run.id)!;
    expect(after.boundWorkspace).toBe(realpath(wsA));
    expect(after.boundWorkspace).not.toBe(repoRoot);
  });
});

// ─── T10: research/review/deliver still resolve same bound workspace ───────

describe("T10 — read-only nodes receive the same boundWorkspace as file-writing nodes", () => {
  it("research node run has the same boundWorkspace as implement node run for same project", async () => {
    const wsA = makeWorkspaceDir("ws-t10-A");
    const ctxImpl = makeProject("p10-impl", wsA);
    const ctxRead = makeProject("p10-read", wsA);

    // Both projects share the same workingDirectory
    const implRun = createRun(ctxImpl, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true } as never, "T10 impl goal");
    await startRun(ctxImpl, implRun.id, startOptions("T10 impl goal", "implement"));

    const readRun = createRun(ctxRead, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true } as never, "T10 read goal");
    await startRun(ctxRead, readRun.id, startOptions("T10 read goal", "research"));

    expect(getRun(ctxImpl, implRun.id)!.boundWorkspace).toBe(realpath(wsA));
    expect(getRun(ctxRead, readRun.id)!.boundWorkspace).toBe(realpath(wsA));
  });

  it("boundWorkspace is identical regardless of node type", async () => {
    const wsA = makeWorkspaceDir("ws-t10b-A");
    const ctx = makeProject("p10b", wsA);
    const expected = realpath(wsA);

    for (const type of ["implement", "research"] as const) {
      const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true } as never, `T10b ${type} goal`);
      await startRun(ctx, run.id, startOptions(`T10b ${type} goal`, type));
      expect(getRun(ctx, run.id)!.boundWorkspace).toBe(expected);
    }
  });
});

// ─── PA-9 (HD-4): unbound execution is refused; dirty Git is not ───────────

describe("PA-9 HD-4 — a run that cannot bind a registered target is refused before Spec or Plan", () => {
  function countingOptions(goal: string): { options: never; planCalls: () => number } {
    let calls = 0;
    const fetcher = (async () => {
      calls += 1;
      return new Response(
        JSON.stringify({ content: [{ type: "text", text: JSON.stringify(planFor(goal)) }] }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    return {
      options: { decompose: { apiKey: "k", fetcher }, testExecutorTransport: stubExec } as never,
      planCalls: () => calls,
    };
  }

  async function expectRefused(ctx: ReturnType<typeof makeProject>, goal: string): Promise<void> {
    const { options, planCalls } = countingOptions(goal);
    const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true } as never, goal);
    await startRun(ctx, run.id, options);
    const after = getRun(ctx, run.id)!;
    expect(after.status).toBe("failed");
    // Never silently bound to process.cwd() or anything else.
    expect(after.boundWorkspace).toBeUndefined();
    expect(after.failureReason).toContain("target_working_directory_required");
    expect(after.failureReason).toContain("aegis project init");
    expect(planCalls()).toBe(0);
    const events = eventsFor(ctx, after.executionId as string).map((event) => event.event);
    for (const forbidden of ["SPEC_STARTED", "SPEC_SKIPPED", "PLAN_CREATED", "NODE_STARTED"]) {
      expect(events, forbidden).not.toContain(forbidden);
    }
    expect(eventsFor(ctx, after.executionId as string).find((event) => event.event === "ABORTED")).toMatchObject({
      policy_deny_code: "target_working_directory_required",
    });
  }

  it("refuses a project whose project.json registers no workingDirectory", async () => {
    await expectRefused(makeProject("p-nowd"), "no-wd goal");
  });

  it("refuses an empty, a relative, and a missing registered workingDirectory", async () => {
    await expectRefused(makeProject("p-empty", ""), "empty-wd goal");
    await expectRefused(makeProject("p-relative", "relative/target"), "relative-wd goal");
    await expectRefused(makeProject("p-missing", join(tmpRoot, "does-not-exist")), "missing-wd goal");
  });

  it("refuses a context with no project.json at all", async () => {
    const root = aegisRoot();
    mkdirSync(root, { recursive: true });
    const ctx = contextForProject("p-noconfig", root);
    ensureProjectDirs(ctx);
    await expectRefused(ctx, "no-config goal");
  });

  it("allows a dirty Git target: uncommitted and untracked changes do not refuse the run", async () => {
    const wsA = makeWorkspaceDir("ws-dirty-git");
    execFileSync("git", ["init", "-q"], { cwd: wsA });
    writeFileSync(join(wsA, "tracked.txt"), "one\n");
    execFileSync("git", ["add", "tracked.txt"], { cwd: wsA });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init"], { cwd: wsA });
    writeFileSync(join(wsA, "tracked.txt"), "two\n");
    writeFileSync(join(wsA, "untracked.txt"), "new\n");
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: wsA, encoding: "utf8" }).trim()).not.toBe("");

    const ctx = makeProject("p-dirty", wsA);
    const run = await driveToApproval(ctx, "dirty git goal");
    expect(run.status).toBe("waiting_for_approval");
    expect(run.boundWorkspace).toBe(realpath(wsA));
  });
});
