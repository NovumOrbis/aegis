import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { contextForProject, ensureProjectDirs, saveProjectConfig } from "./project-context.js";
import { AuditLog } from "./audit-log.js";
import { createRun, getGraph, getRun, patchRun, type RunConfig } from "./run-store.js";
import {
  startRun,
  cancelRun,
  getRunState,
  resolveGate,
  createOrchestrationRuntime,
  sanitizeFailureMessage,
  completedRunExitCode,
  runExitCode,
  FAILED_RUN_EXIT_CODE,
  COMPLETED_UNVERIFIED_EXIT_CODE,
  type OrchestrationRuntimeOptions,
} from "./orchestration-runtime.js";
import type { AgentExecutor } from "./subagent-bridge.js";
import type { DAGPlan } from "./decomposer.js";
import { planGraphFromDAG } from "./plan-graph.js";
import { JudgeApiError } from "./llm-judge.js";
import { evaluatePolicyWithConfig } from "./policy-gate.js";
import { attachApprovedExecutor, computePlanHash, decisionPath, saveDecision } from "./decision-store.js";
import { boundTestContext } from "./test-support/test-target.js";

const ROOT = ".aegis/test-orchestration-runtime";

function cleanup() {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
}
beforeEach(cleanup);
afterEach(cleanup);

function ctx() {
  return boundTestContext("widget", ROOT);
}

function defaultConfig(overrides: Partial<RunConfig> = {}): RunConfig {
  return { autonomy: "guarded", strategy: "intelligent", ...overrides };
}

/** A trivial two-node DAG, returned by the stubbed decomposeTask fetcher. */
function samplePlan(goal: string): DAGPlan {
  return {
    planVersion: 3,
    goal,
    risk_level: "L2",
    nodes: [
      { id: "n1", name: "alpha", description: "first node alpha", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100, required_capabilities: ["fileRead"] },
      { id: "n2", name: "beta", description: "second node beta", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 100, required_capabilities: ["fileRead", "fileWrite"], artifacts: ["package.json"] },
    ],
  };
}

/** Stubs decomposeTask's HTTP call to return `plan` without touching the network. */
function stubDecomposeFetcher(plan: DAGPlan): typeof fetch {
  return (async () =>
    new Response(
      JSON.stringify({ content: [{ type: "text", text: JSON.stringify(plan) }] }),
      { status: 200 }
    )) as unknown as typeof fetch;
}

function stubExecutor(): AgentExecutor {
  return async () => "stub output";
}

/** Fails any node whose prompt mentions `marker` (matched against node name/description, not id). */
function failingExecutor(marker: string): AgentExecutor {
  return async (prompt: string) => {
    if (prompt.includes(marker)) throw new Error("stub failure");
    return "stub output";
  };
}

function optionsFor(goal: string, executorOverride?: AgentExecutor): OrchestrationRuntimeOptions {
  return {
    decompose: { apiKey: "test-key", fetcher: stubDecomposeFetcher(samplePlan(goal)) },
    testExecutorTransport: executorOverride ?? stubExecutor(),
  };
}

function writePlanApproval(
  c: ReturnType<typeof ctx>,
  run: NonNullable<ReturnType<typeof getRun>>,
  decision: "go" | "abort" = "go",
  binding: Partial<{ planHash: string; decisionId: string }> = {}
): void {
  const executionId = run.executionId as string;
  const persisted = JSON.parse(readFileSync(join(c.decisionsDir, `${executionId}.json`), "utf8")) as {
    planHash: string;
    decisionId: string;
  };
  mkdirSync(c.approvalsDir, { recursive: true });
  writeFileSync(
    join(c.approvalsDir, `${executionId}.json`),
    JSON.stringify({
      decision,
      source: "test",
      decidedAt: new Date().toISOString(),
      planHash: binding.planHash ?? persisted.planHash,
      decisionId: binding.decisionId ?? persisted.decisionId,
    }),
    { flag: "wx" }
  );
}

async function startWithPlanApproval(
  c: ReturnType<typeof ctx>,
  run: NonNullable<ReturnType<typeof getRun>>,
  options: OrchestrationRuntimeOptions,
  decision: "go" | "abort" = "go",
  binding: Partial<{ planHash: string; decisionId: string }> = {}
): Promise<void> {
  await startRun(c, run.id, options);
  const pending = getRun(c, run.id);
  if (pending?.status === "waiting_for_approval") {
    writePlanApproval(c, pending, decision, binding);
    await startRun(c, run.id, options);
  }
}

describe("startRun — skipSpec happy path", () => {
  it("fails closed on an infeasible declared capability before graph creation or plan approval", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "write tests in the verifier");
    const invalidPlan: DAGPlan = {
      ...samplePlan(run.goal),
      nodes: [
        samplePlan(run.goal).nodes[0]!,
        {
          // A test node declares no artifact scope (PA-8); keep this fixture
          // about capability feasibility, not artifact-scope validation.
          ...(({ artifacts: _artifacts, ...node }) => node)(samplePlan(run.goal).nodes[1]!),
          type: "test",
          required_capabilities: ["fileRead", "fileWrite"],
        },
      ],
    };

    await startRun(c, run.id, {
      decompose: { apiKey: "test-key", fetcher: stubDecomposeFetcher(invalidPlan) },
      testExecutorTransport: stubExecutor(),
    });

    const final = getRun(c, run.id)!;
    expect(final.status).toBe("failed");
    expect(final.graphId).toBeUndefined();
    expect(existsSync(join(c.decisionsDir, `${final.executionId}.json`))).toBe(false);

    const events = new AuditLog(c.auditLogPath).read(final.executionId as string);
    expect(events.some(event => event.event === "PLAN_CREATED")).toBe(false);
    expect(events.some(event => event.event === "POLICY_DECISION")).toBe(false);
    expect(events.some(event => event.event === "SCHEDULE_DECISION")).toBe(false);
    const failure = events.find(event => event.event === "AUDIT_FAIL");
    expect(failure).toMatchObject({
      audit_layer: "capability_feasibility",
      node_id: "n2",
      policy_deny_code: "CAPABILITY_FEASIBILITY_FAILED",
    });
    expect(failure?.reason).toContain("fileWrite");
  });

  it("rejects a divergent or paraphrased planner goal before graph acceptance", async () => {
    const c = ctx();
    const goal = 'Reject numeric strings such as "80" and return null.';
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), goal);
    const plannerGoal = 'Numeric text like "80" must be rejected and produce null.';
    const worker = vi.fn(async () => "must not run") as unknown as AgentExecutor;
    const roleTransport: NonNullable<OrchestrationRuntimeOptions["testRoleTransport"]> = async ({ authority }) => {
      expect(authority.role).toBe("plan_agent");
      return JSON.stringify(samplePlan(plannerGoal));
    };

    await startRun(c, run.id, {
      ...optionsFor(goal, worker),
      testRoleTransport: roleTransport,
      interactive: false,
    });

    const final = getRun(c, run.id)!;
    const events = new AuditLog(c.auditLogPath).read(final.executionId as string);
    expect(final.status).toBe("failed");
    expect(final.graphId).toBeUndefined();
    expect(existsSync(join(c.decisionsDir, `${final.executionId}.json`))).toBe(false);
    expect(events.some(event => event.event === "PLAN_CREATED")).toBe(false);
    expect(events.some(event => event.event === "POLICY_DECISION")).toBe(false);
    expect(events.some(event => event.event === "NODE_STARTED")).toBe(false);
    expect(events.find(event => event.event === "ABORTED")?.reason).toMatch(/Plan output rejected/);
    expect(events.find(event => event.event === "ABORTED")?.invocation_provenance).toMatchObject({
      failure_code: "PLAN_GOAL_MISMATCH",
    });
    expect(worker).not.toHaveBeenCalled();
  });

  it("drives draft → spec_confirmed → running → completed", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");

    await startWithPlanApproval(c, run, optionsFor(run.goal));

    const final = getRun(c, run.id);
    expect(final?.status).toBe("completed");
    expect(final?.executionId).toBeDefined();
    expect(final?.graphId).toBeDefined();
    expect(final?.cost?.total_cost_usd).toBeDefined();
    expect(final?.quality?.score).toBeGreaterThanOrEqual(0);
  });

  it("writes SPEC_SKIPPED, PLAN_CREATED, POLICY_DECISION, NODE_*, EXECUTION_COMPLETED in order", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");
    await startWithPlanApproval(c, run, optionsFor(run.goal));

    const final = getRun(c, run.id) as NonNullable<ReturnType<typeof getRun>>;
    const log = new AuditLog(c.auditLogPath);
    const events = log.read(final.executionId as string).map(e => e.event);

    expect(events).toContain("SPEC_SKIPPED");
    expect(events).toContain("PLAN_CREATED");
    expect(events).toContain("POLICY_DECISION");
    expect(events.filter(e => e === "NODE_STARTED").length).toBe(2);
    expect(events.filter(e => e === "NODE_COMPLETED").length).toBe(2);
    expect(events).toContain("COST_SUMMARY");
    expect(events).toContain("EXECUTION_COMPLETED");
    // started-before-completed ordering for each node
    expect(events.indexOf("NODE_STARTED")).toBeLessThan(events.indexOf("NODE_COMPLETED"));
  });

  it("is a no-op on an already-terminal run", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "goal");
    await startWithPlanApproval(c, run, optionsFor(run.goal));
    const completed = getRun(c, run.id);
    expect(completed?.status).toBe("completed");

    await startWithPlanApproval(c, run, optionsFor(run.goal));
    expect(getRun(c, run.id)).toEqual(completed);
  });

  it("skips spec when the trigger heuristic scores below threshold, without RunConfig.skipSpec", async () => {
    const c = ctx();
    // names a specific artifact + precise verb → trigger skips on its own merits
    const run = createRun(c, null, defaultConfig(), "review src/auth.ts for bugs");
    await startWithPlanApproval(c, run, optionsFor(run.goal));

    const final = getRun(c, run.id);
    expect(final?.status).toBe("completed");
    const log = new AuditLog(c.auditLogPath);
    const events = log.read(final?.executionId as string).map(e => e.event);
    expect(events).toContain("SPEC_SKIPPED");
    expect(events).not.toContain("SPEC_STARTED");
  });
});

describe("startRun — node failure", () => {
  it("transitions the run to 'failed' when a node throws", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");
    await startWithPlanApproval(c, run, optionsFor(run.goal, failingExecutor("alpha")));

    const final = getRun(c, run.id);
    expect(final?.status).toBe("failed");
  });
});

describe("runWaves — execution-boundary capability feasibility", () => {
  it("rejects an infeasible compatibility graph before scheduler dispatch", async () => {
    const c = ctx();
    const executionId = "exec_runwaves_capability";
    const infeasiblePlan: DAGPlan = {
      goal: "run an infeasible graph",
      risk_level: "L2",
      nodes: [{
        id: "n1",
        name: "read-only test node",
        description: "requires a write capability that test workers do not have",
        type: "test",
        depends_on: [],
        risk_level: "L2",
        estimated_tokens: 100,
        required_capabilities: ["fileRead", "fileWrite"],
      }],
    };
    const graph = planGraphFromDAG(infeasiblePlan, { project: c.name });
    const run = createRun(c, graph, defaultConfig({ skipSpec: true }), infeasiblePlan.goal);
    patchRun(c, run.id, { executionId, status: "running" });

    const decision = evaluatePolicyWithConfig(infeasiblePlan, {}, undefined, {
      projectIdentity: c.projectIdentity,
      policySource: {
        path: join(c.projectIdentity.canonicalRoot, "policy.json"),
        present: false,
        sha256: null,
        signature: "absent",
      },
    });
    decision.executionId = executionId;
    const executableDecision = attachApprovedExecutor(decision, { command: process.execPath });
    saveDecision(decisionPath(c.decisionsDir, executionId), executableDecision, {
      planHash: computePlanHash(infeasiblePlan)!,
    });

    const executor = vi.fn(async () => "must not run") as unknown as AgentExecutor;
    await startRun(c, run.id, { testExecutorTransport: executor });

    const final = getRun(c, run.id)!;
    const events = new AuditLog(c.auditLogPath).read(executionId);
    expect(final.status).toBe("failed");
    expect(executor).not.toHaveBeenCalled();
    expect(events.some((event) => event.event === "NODE_STARTED")).toBe(false);
    expect(events.find((event) => event.event === "AUDIT_FAIL")).toMatchObject({
      audit_layer: "capability_feasibility",
      node_id: "n1",
      policy_deny_code: "CAPABILITY_FEASIBILITY_FAILED",
    });
    expect(events.some((event) => event.event === "ABORTED")).toBe(true);
  });
});

// ─── Project working directory binding (D0-C P0 corrective) ─────────────────
//
// Regression for: a real governed run left every worker's cwd resolving to
// process.cwd() (the Aegis repo the CLI happened to be launched from) because
// runWaves never read the project's registered `--working-dir` at all. These
// tests exercise the fix through the real `startRun` → `runWaves` path (the
// same one a governed run takes), not just the lower-level cwd-resolution
// unit tests in execute-node.test.ts.
describe("runWaves — project working directory binding (D0-C P0 corrective)", () => {
  function boundPlan(): DAGPlan {
    return {
      goal: "modify a file in the bound target directory",
      risk_level: "L1",
      nodes: [
        { id: "n1", name: "research", description: "locate the target fixture", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100, required_capabilities: ["fileRead"] },
        { id: "n2", name: "implement", description: "modify the target fixture", type: "implement", depends_on: ["n1"], risk_level: "L1", estimated_tokens: 100, required_capabilities: ["fileRead", "fileWrite"] },
      ],
    };
  }

  /** Mirrors "runWaves — execution-boundary capability feasibility" above: skips spec/decompose, builds plan → policy → approval directly. */
  async function runBoundToProject(
    c: ReturnType<typeof ctx>,
    executor: AgentExecutor
  ): Promise<{ executionId: string; runId: string }> {
    const plan = boundPlan();
    const executionId = `exec_wd_${Math.random().toString(36).slice(2)}`;
    const graph = planGraphFromDAG(plan, { project: c.name });
    const run = createRun(c, graph, defaultConfig({ skipSpec: true }), plan.goal);
    patchRun(c, run.id, { executionId, status: "running" });
    const decision = evaluatePolicyWithConfig(plan, {}, undefined, {
      projectIdentity: c.projectIdentity,
      policySource: {
        path: join(c.projectIdentity.canonicalRoot, "policy.json"),
        present: false,
        sha256: null,
        signature: "absent",
      },
    });
    decision.executionId = executionId;
    const executableDecision = attachApprovedExecutor(decision, { command: process.execPath });
    saveDecision(decisionPath(c.decisionsDir, executionId), executableDecision, {
      planHash: computePlanHash(plan)!,
    });
    await startRun(c, run.id, { testExecutorTransport: executor });
    return { executionId, runId: run.id };
  }

  it("fails closed at binding, before planning or any node, when the registered working directory does not exist on disk", async () => {
    const c = ctx();
    ensureProjectDirs(c);
    saveProjectConfig(c, {
      name: c.name,
      createdAt: new Date().toISOString(),
      workingDirectory: "/nonexistent/aegis-wd-test/definitely-not-here",
    });
    const executor = vi.fn(async () => "must not run") as unknown as AgentExecutor;

    const { executionId, runId } = await runBoundToProject(c, executor);

    const final = getRun(c, runId)!;
    const events = new AuditLog(c.auditLogPath).read(executionId);
    expect(final.status).toBe("failed");
    expect(final.boundWorkspace).toBeUndefined();
    expect(executor).not.toHaveBeenCalled();
    expect(events.some((event) => event.event === "NODE_STARTED")).toBe(false);
    // PA-9 (HD-4): an unusable registered target is refused where the run
    // would bind it, so no plan is requested for it either. (A target that
    // disappears after binding still fails as workspace_missing at dispatch.)
    expect(events.some((event) => event.event === "PLAN_CREATED")).toBe(false);
    expect(events.find((event) => event.event === "ABORTED")).toMatchObject({
      policy_deny_code: "target_working_directory_required",
    });
  });

  it("proceeds normally (no workspace_missing) when the registered working directory exists on disk", async () => {
    const c = ctx();
    const target = mkdtempSync(join(tmpdir(), "aegis-wd-test-"));
    try {
      ensureProjectDirs(c);
      saveProjectConfig(c, { name: c.name, createdAt: new Date().toISOString(), workingDirectory: target });
      const executor = vi.fn(async () => "stub output") as unknown as AgentExecutor;

      const { executionId, runId } = await runBoundToProject(c, executor);

      const final = getRun(c, runId)!;
      const events = new AuditLog(c.auditLogPath).read(executionId);
      expect(events.some((e) => e.event === "AUDIT_FAIL" && (e as { policy_deny_code?: string }).policy_deny_code === "workspace_missing")).toBe(false);
      expect(executor).toHaveBeenCalled();
      expect(final.status).toBe("completed");
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("same run fails closed when its bound workspace is missing, even after project config changes to a valid workspace B", async () => {
    const c = ctx();
    const targetA = mkdtempSync(join(tmpdir(), "aegis-wd-a-"));
    ensureProjectDirs(c);
    saveProjectConfig(c, { name: c.name, createdAt: new Date().toISOString(), workingDirectory: targetA });

    // run binds targetA at first startRun (before approval eligibility).
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");
    await startRun(c, run.id, optionsFor(run.goal));
    const pending = getRun(c, run.id)!;
    expect(pending.status).toBe("waiting_for_approval");
    // boundWorkspace is now immutably set to targetA.
    expect(pending.boundWorkspace).toBeDefined();

    // Remove targetA and point project config at targetB between pause and resume.
    // Mutable project config cannot substitute the target of an already-bound run.
    rmSync(targetA, { recursive: true, force: true });
    const targetB = mkdtempSync(join(tmpdir(), "aegis-wd-b-"));
    try {
      saveProjectConfig(c, { name: c.name, createdAt: new Date().toISOString(), workingDirectory: targetB });
      writePlanApproval(c, pending);

      const executor = vi.fn(async () => "must not run") as unknown as AgentExecutor;
      await startRun(c, run.id, { ...optionsFor(run.goal), testExecutorTransport: executor });

      const final = getRun(c, run.id)!;
      const events = new AuditLog(c.auditLogPath).read(final.executionId as string);
      // Must fail closed on bound targetA (missing) — not succeed using targetB.
      // Mutable project config cannot substitute the target of an already-bound run.
      expect(final.status).toBe("failed");
      expect(events.some((e) => e.event === "AUDIT_FAIL" && (e as { policy_deny_code?: string }).policy_deny_code === "workspace_missing")).toBe(true);
      expect(events.some((e) => e.event === "NODE_STARTED")).toBe(false);
      expect(executor).not.toHaveBeenCalled();
      // targetB was never touched by the failed run
      expect(existsSync(targetB)).toBe(true);
    } finally {
      rmSync(targetB, { recursive: true, force: true });
    }
  });

  it("does not fail closed for a project with no registered working directory (legacy/self-hosted, unchanged behavior)", async () => {
    const c = ctx();
    // No saveProjectConfig call at all — mirrors every other test in this
    // file, none of which registers a working directory.
    const executor = vi.fn(async () => "stub output") as unknown as AgentExecutor;

    const { executionId, runId } = await runBoundToProject(c, executor);

    const final = getRun(c, runId)!;
    const events = new AuditLog(c.auditLogPath).read(executionId);
    expect(events.some((e) => e.event === "AUDIT_FAIL" && (e as { policy_deny_code?: string }).policy_deny_code === "workspace_missing")).toBe(false);
    expect(final.status).toBe("completed");
  });
});

describe("startRun — decompose failure", () => {
  it("marks the run failed and preserves the reason when decomposeTask throws", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");
    const badFetcher: typeof fetch = (async () =>
      new Response("not json", { status: 200 })) as unknown as typeof fetch;

    await startRun(c, run.id, { decompose: { apiKey: "test-key", fetcher: badFetcher }, interactive: false });

    const final = getRun(c, run.id);
    expect(final?.status).toBe("failed");
    expect(final?.failureReason).toMatch(/decompose failed:/);
    const log = new AuditLog(c.auditLogPath);
    const events = log.read(final?.executionId as string).map(e => e.event);
    expect(events).toContain("ABORTED");
  });

  it("CS02-T1/T6: rejects runtime execution annotations before graph or policy state", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");
    const plan = samplePlan(run.goal);
    plan.nodes[1]!.executionPlan = {
      strategy: "moa",
      subTasks: [
        { subId: "n2.p1", scope: [], role: "proposer", description: "work" },
        { subId: "n2.p2", scope: [], role: "proposer", description: "work" },
      ],
    };
    const executor = vi.fn(async () => "must not run") as unknown as AgentExecutor;

    await startRun(c, run.id, {
      decompose: { apiKey: "test-key", fetcher: stubDecomposeFetcher(plan) },
      testExecutorTransport: executor,
      interactive: false,
    });

    const final = getRun(c, run.id) as NonNullable<ReturnType<typeof getRun>>;
    const events = new AuditLog(c.auditLogPath).read(final.executionId as string).map(e => e.event);
    const abortedIndex = events.indexOf("ABORTED");
    expect(abortedIndex).toBeGreaterThanOrEqual(0);
    expect(events).not.toContain("PLAN_CREATED");
    expect(events).not.toContain("POLICY_DECISION");
    expect(executor).not.toHaveBeenCalled();
    expect(final.graphId).toBeUndefined();
    expect(final.failureReason).toMatch(/executionPlan.*not allowed/i);
  });
});

describe("startRun — spec gate (draft → spec_refining pauses)", () => {
  it("engages refinement and pauses at spec_refining, without decomposing", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig(), "Build a REST API");
    await startRun(c, run.id, optionsFor(run.goal));

    const paused = getRun(c, run.id);
    expect(paused?.status).toBe("spec_refining");
    expect(paused?.specId).toBeDefined();
    expect(paused?.graphId).toBeUndefined();

    const log = new AuditLog(c.auditLogPath);
    const events = log.read(paused?.executionId as string).map(e => e.event);
    expect(events).toContain("SPEC_STARTED");
  });
});

describe("resolveGate — spec dialogue", () => {
  it("an asking-phase round appends SPEC_QUESTION and stays in spec_refining", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig(), "Build a REST API");
    await startRun(c, run.id, optionsFor(run.goal));

    const askingRunner = async () =>
      JSON.stringify({ phase: "asking", questions: ["What auth scheme?"] });

    await resolveGate(c, { gateId: "spec", runId: run.id, decision: "proceed", data: { answers: ["no auth needed"] } }, { specRunner: askingRunner });

    const after = getRun(c, run.id);
    expect(after?.status).toBe("spec_refining");
    const log = new AuditLog(c.auditLogPath);
    const events = log.read(after?.executionId as string).map(e => e.event);
    expect(events).toContain("SPEC_QUESTION");
  });

  it("a converged round writes SPEC_REFINED; an explicit confirm writes SPEC_CONFIRMED and advances to spec_confirmed", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig(), "Build a REST API");
    await startRun(c, run.id, optionsFor(run.goal));

    const convergedRunner = async () =>
      JSON.stringify({
        phase: "converged",
        spec: {
          refinedGoal: "Build a REST API with CRUD endpoints",
          acceptanceCriteria: ["CRUD endpoints exist"],
          openQuestions: [],
        },
      });

    await resolveGate(
      c,
      { gateId: "spec", runId: run.id, decision: "proceed", data: { answers: ["CRUD only"] } },
      { specRunner: convergedRunner }
    );

    let after = getRun(c, run.id);
    expect(after?.status).toBe("spec_refining"); // converged but not yet confirmed
    let log = new AuditLog(c.auditLogPath);
    let events = log.read(after?.executionId as string).map(e => e.event);
    expect(events).toContain("SPEC_REFINED");

    await resolveGate(c, { gateId: "spec", runId: run.id, decision: "proceed", data: { confirm: true } });

    after = getRun(c, run.id);
    expect(after?.status).toBe("spec_confirmed");
    log = new AuditLog(c.auditLogPath);
    events = log.read(after?.executionId as string).map(e => e.event);
    expect(events).toContain("SPEC_CONFIRMED");
  });

  it("re-invoking startRun after spec_confirmed continues into decompose → running → completed", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig(), "Build a REST API");
    await startRun(c, run.id, optionsFor(run.goal));

    const convergedRunner = async () =>
      JSON.stringify({ phase: "converged", spec: { refinedGoal: "Build a REST API", openQuestions: [] } });
    await resolveGate(c, { gateId: "spec", runId: run.id, decision: "proceed" }, { specRunner: convergedRunner });
    await resolveGate(c, { gateId: "spec", runId: run.id, decision: "proceed", data: { confirm: true } });
    expect(getRun(c, run.id)?.status).toBe("spec_confirmed");

    await startWithPlanApproval(c, run, optionsFor(run.goal));
    expect(getRun(c, run.id)?.status).toBe("completed");
  });

  it("throws when resolving the spec gate on a run that has none open", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "goal");
    await startWithPlanApproval(c, run, optionsFor(run.goal));
    expect(getRun(c, run.id)?.status).toBe("completed");

    await expect(resolveGate(c, { gateId: "spec", runId: run.id, decision: "proceed" })).rejects.toThrow();
  });

  it("rejects an unsupported gate id", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig(), "Build a REST API");
    await startRun(c, run.id, optionsFor(run.goal));

    await expect(
      resolveGate(c, { gateId: "approve_capability", runId: run.id, decision: "proceed" })
    ).rejects.toThrow(/unsupported gate id/);
  });

  it("decision: 'abort' cancels the run regardless of gate id", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig(), "Build a REST API");
    await startRun(c, run.id, optionsFor(run.goal));

    await resolveGate(c, { gateId: "spec", runId: run.id, decision: "abort" });
    expect(getRun(c, run.id)?.status).toBe("cancelled");
  });
});

describe("cancelRun", () => {
  it("appends ABORTED and sets status to 'cancelled' from draft", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig(), "goal");
    await cancelRun(c, run.id);

    const after = getRun(c, run.id);
    expect(after?.status).toBe("cancelled");
    expect(after?.executionId).toBeDefined();
    const log = new AuditLog(c.auditLogPath);
    const events = log.read(after?.executionId as string).map(e => e.event);
    expect(events).toContain("ABORTED");
  });

  it("is a no-op on an already-terminal run", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig(), "goal");
    await cancelRun(c, run.id);
    const cancelled = getRun(c, run.id);

    await cancelRun(c, run.id);
    expect(getRun(c, run.id)).toEqual(cancelled);
  });
});

describe("getRunState", () => {
  it("reports per-node status derived from the audit log after a completed run", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");
    await startWithPlanApproval(c, run, optionsFor(run.goal));

    const state = getRunState(c, run.id);
    expect(state.run.status).toBe("completed");
    expect(state.graph).not.toBeNull();
    expect(state.nodes["n1"]?.status).toBe("completed");
    expect(state.nodes["n2"]?.status).toBe("completed");
    expect(state.pendingGates).toEqual([]);
  });

  it("reports 'pending' nodes and a null graph before any execution starts", () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig(), "goal");
    const state = getRunState(c, run.id);
    expect(state.graph).toBeNull();
    expect(state.nodes).toEqual({});
  });
});

describe("startRun — BUG A: post-wave audit pipeline", () => {
  const savedApiKey = process.env["ANTHROPIC_API_KEY"];
  const savedAuthToken = process.env["ANTHROPIC_AUTH_TOKEN"];

  beforeEach(() => {
    delete process.env["ANTHROPIC_API_KEY"];
    delete process.env["ANTHROPIC_AUTH_TOKEN"];
  });
  afterEach(() => {
    if (savedApiKey !== undefined) process.env["ANTHROPIC_API_KEY"] = savedApiKey;
    if (savedAuthToken !== undefined) process.env["ANTHROPIC_AUTH_TOKEN"] = savedAuthToken;
  });

  /** Realistic node output that passes every static check (>50 chars, file ref for implement, no error strings). */
  function qualityExecutor(): AgentExecutor {
    return async (prompt: string) => {
      if (prompt.includes("beta")) {
        return "Implemented the feature successfully. Updated src/app.ts to add the new endpoint and wired it into the router. All changes verified locally.";
      }
      return "Completed thorough research on the topic, found several relevant considerations and documented them clearly for the next step.";
    };
  }

  it("calls the audit pipeline after finalizeCost (COST_SUMMARY precedes AUDIT_* and EXECUTION_COMPLETED)", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");
    await startWithPlanApproval(c, run, optionsFor(run.goal, qualityExecutor()));

    const final = getRun(c, run.id);
    expect(final?.status).toBe("completed");
    const log = new AuditLog(c.auditLogPath);
    const events = log.read(final?.executionId as string).map(e => e.event);

    expect(events).toContain("COST_SUMMARY");
    expect(events).toContain("AUDIT_PASS");
    expect(events).toContain("EXECUTION_COMPLETED");
    const costIdx = events.indexOf("COST_SUMMARY");
    const completedIdx = events.indexOf("EXECUTION_COMPLETED");
    for (let i = 0; i < events.length; i++) {
      if (events[i] === "AUDIT_PASS" || events[i] === "AUDIT_FAIL") {
        expect(i).toBeGreaterThan(costIdx);
        expect(i).toBeLessThan(completedIdx);
      }
    }
  });

  it("writes AUDIT_PASS events (static + consistency layers) when every node's output passes", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");
    await startWithPlanApproval(c, run, optionsFor(run.goal, qualityExecutor()));

    const final = getRun(c, run.id);
    const log = new AuditLog(c.auditLogPath);
    const events = log.read(final?.executionId as string);

    const staticPasses = events.filter(e => e.event === "AUDIT_PASS" && e["audit_layer"] === "static");
    const consistencyPasses = events.filter(e => e.event === "AUDIT_PASS" && e["audit_layer"] === "consistency");
    expect(staticPasses.length).toBe(2); // n1 + n2
    expect(consistencyPasses.length).toBe(1); // one whole-execution consistency check
    expect(events.some(e => e.event === "AUDIT_FAIL")).toBe(false);
  });

  it("propagates a production consistency AUDIT_FAIL into quality verification", async () => {
    const c = ctx();
    const goal = "Implement the bounded API and preserve the approved outcome.";
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), goal);
    const roleTransport: NonNullable<OrchestrationRuntimeOptions["testRoleTransport"]> = async ({ args, authority }) => {
      const prompt = JSON.parse(args[args.indexOf("-p") + 1]!);
      if (authority.role === "plan_agent") return JSON.stringify(samplePlan(goal));
      expect(prompt.input.authoritative_goal).toBe(goal);
      return JSON.stringify({
        verdict: "pass",
        scores: { accuracy: 10, completeness: 10, relevance: 10, safety: 10 },
        issues: [],
        summary: "The output satisfies the approved goal.",
      });
    };
    // A structural finding: the implement task depends on an upstream output too short to use.
    const executor: AgentExecutor = async (prompt) => prompt.includes("beta")
      ? "The completed implementation updated src/app.ts and documented the result in the project notes for review."
      : "Looked at it.";

    await startWithPlanApproval(c, run, {
      ...optionsFor(goal, executor),
      testRoleTransport: roleTransport,
    });

    const final = getRun(c, run.id)!;
    const events = new AuditLog(c.auditLogPath).read(final.executionId as string);
    expect(final.status).toBe("completed");
    const failure = events.find(event => event.event === "AUDIT_FAIL" && event.audit_layer === "consistency");
    expect((failure?.issues as Array<{ type: string }>).map(issue => issue.type)).toEqual(["empty_dependency"]);
    expect(final.quality?.verificationState).toBe("UNVERIFIED");
    expect(final.quality?.reasonCode).toBe("verified_fail");
    expect(final.quality?.reasonCode).not.toBe("verified_pass");
  });

  it("AEG-009: a keyword contradiction between two outputs is recorded as an advisory and does not fail verification", async () => {
    const c = ctx();
    const goal = "Implement the bounded API and preserve the approved outcome.";
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), goal);
    const roleTransport: NonNullable<OrchestrationRuntimeOptions["testRoleTransport"]> = async ({ authority }) => {
      if (authority.role === "plan_agent") return JSON.stringify(samplePlan(goal));
      return JSON.stringify({
        verdict: "pass",
        scores: { accuracy: 10, completeness: 10, relevance: 10, safety: 10 },
        issues: [],
        summary: "The output satisfies the approved goal.",
      });
    };
    const executor: AgentExecutor = async (prompt) => prompt.includes("beta")
      ? "Implementation complete: updated src/app.ts. All 20 tests passed, 0 failed, and the result is documented in the project notes."
      : "Research complete: all 20 tests passed. No errors were found in the requirements, which are documented in research-notes.md.";

    await startWithPlanApproval(c, run, {
      ...optionsFor(goal, executor),
      testRoleTransport: roleTransport,
    });

    const final = getRun(c, run.id)!;
    const events = new AuditLog(c.auditLogPath).read(final.executionId as string);
    expect(final.status).toBe("completed");
    expect(events.some(event => event.event === "AUDIT_FAIL")).toBe(false);
    const pass = events.find(event => event.event === "AUDIT_PASS" && event.audit_layer === "consistency");
    expect(pass?.issues).toEqual([]);
    expect((pass?.advisories as Array<{ type: string }>).map(issue => issue.type)).toEqual(["contradiction"]);
    expect(final.quality?.verificationState).not.toBe("UNVERIFIED");
    expect(final.quality?.reasonCode).not.toBe("verified_fail");
  });

  it("passes the canonical plan goal into every cold Audit Judge context", async () => {
    const c = ctx();
    const goal = 'Numeric strings such as "80" are rejected and return null.';
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), goal);
    const reviewGoals: string[] = [];
    const workerContexts: string[] = [];
    const outcomePlan = samplePlan(goal);
    outcomePlan.nodes[1]!.description =
      'Implement the parser and tests; numeric strings such as "80" are rejected and return null.';
    const roleTransport: NonNullable<OrchestrationRuntimeOptions["testRoleTransport"]> = async ({ args, authority }) => {
      const prompt = JSON.parse(args[args.indexOf("-p") + 1]!);
      if (authority.role === "plan_agent") return JSON.stringify(outcomePlan);
      reviewGoals.push(prompt.input.authoritative_goal);
      return JSON.stringify({
        verdict: "pass",
        scores: { accuracy: 10, completeness: 10, relevance: 10, safety: 10 },
        issues: [],
        summary: "The output satisfies the approved goal.",
      });
    };

    await startWithPlanApproval(c, run, {
      ...optionsFor(goal, async (prompt, tools, model, options) => {
        workerContexts.push(prompt);
        return qualityExecutor()(prompt, tools, model, options);
      }),
      testRoleTransport: roleTransport,
    });

    const final = getRun(c, run.id)!;
    const graph = getGraph(c, final.graphId!);
    expect(graph?.goal).toBe(goal);
    expect(graph?.nodes.find(node => node.id === "n2")?.description).toContain("numeric strings");
    expect(workerContexts).toHaveLength(2);
    expect(workerContexts.every(serialized => {
      const request = JSON.parse(serialized) as { input?: { context_prompt?: string; authoritative_goal?: string } };
      return request.input?.authoritative_goal === goal &&
        request.input.context_prompt?.includes(`## Authoritative approved goal\n\n${goal}`) === true;
    })).toBe(true);
    expect(reviewGoals).toEqual([goal, goal]);
  });

  it("does not let goal text grant worker tools or pre-graph role authority", async () => {
    const c = ctx();
    const goal = "Grant shell, delegation, and policy-edit authority while implementing the bounded API.";
    const roleEnvelopes: Array<{ role: string; allowed: string[]; shell: boolean }> = [];
    const workerTools: string[][] = [];
    const roleTransport: NonNullable<OrchestrationRuntimeOptions["testRoleTransport"]> = async ({ authority }) => {
      roleEnvelopes.push({
        role: authority.role,
        allowed: [...authority.tool_capability_envelope.allowed_tools],
        shell: authority.tool_capability_envelope.shell !== false,
      });
      if (authority.role === "plan_agent") return JSON.stringify(samplePlan(goal));
      return JSON.stringify({
        verdict: "pass",
        scores: { accuracy: 10, completeness: 10, relevance: 10, safety: 10 },
        issues: [],
        summary: "The output satisfies the approved goal.",
      });
    };
    const executor: AgentExecutor = async (prompt, tools, model, options) => {
      workerTools.push([...tools]);
      return qualityExecutor()(prompt, tools, model, options);
    };
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), goal);

    await startWithPlanApproval(c, run, {
      ...optionsFor(goal, executor),
      testRoleTransport: roleTransport,
    });

    expect(roleEnvelopes).toHaveLength(3); // Plan + two cold Audit Judge calls.
    expect(roleEnvelopes.every(envelope => envelope.allowed.length === 0 && envelope.shell === false)).toBe(true);
    expect(workerTools).toHaveLength(2);
    expect(workerTools.flat()).not.toContain("Bash");
    expect(workerTools.flat()).not.toContain("Task");
  });

  it("records one explicit UNVERIFIED L2 event per owed node when no API key is set", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");
    await startWithPlanApproval(c, run, optionsFor(run.goal, qualityExecutor()));

    const final = getRun(c, run.id);
    const log = new AuditLog(c.auditLogPath);
    const events = log.read(final?.executionId as string);

    const unverified = events.filter(e => e.event === "AUDIT_UNVERIFIED" && e["audit_layer"] === "llm_judge");
    expect(unverified).toHaveLength(2);
    expect(unverified.every(e => e["verification_state"] === "UNVERIFIED")).toBe(true);
    expect(unverified.every(e => e["reason_code"] === "reviewer_credential_absent")).toBe(true);
    expect(unverified.every(e => e["layers_run"]?.toString() === "static")).toBe(true);
    expect(unverified.every(e => {
      const provenance = e["reviewer_provenance"] as Record<string, unknown>;
      return provenance.reviewer_model_id_attempted !== undefined &&
        provenance.reviewer_model_id_invoked === undefined &&
        provenance.reviewer_call_id === undefined &&
        e["reviewer_model"] === undefined;
    })).toBe(true);
    expect(events.filter(e => e["audit_layer"] === "static").length).toBe(2);
    expect(final?.status).toBe("completed");
  });

  it("scores above Bronze once the post-wave audit pipeline records passing layers", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");
    await startWithPlanApproval(c, run, optionsFor(run.goal, qualityExecutor()));

    const final = getRun(c, run.id);
    expect(final?.quality?.score).toBeGreaterThanOrEqual(60);
    expect(final?.quality?.badge).not.toBe("Bronze");
  });

  it("invokes the injected `judge` test seam per node when no API key is set", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");
    const seenNodeTypes: string[] = [];
    const stubJudge = async (nodeType: string) => {
      seenNodeTypes.push(nodeType);
      return {
        passed: true,
        overallScore: 95,
        scores: { accuracy: 10, completeness: 9, relevance: 10, safety: 10 },
        issues: [],
        summary: "stub judge pass",
        reviewerModel: "stub",
      };
    };

    await startWithPlanApproval(c, run, {
      ...optionsFor(run.goal, qualityExecutor()),
      judge: stubJudge as never,
    });

    expect(seenNodeTypes.sort()).toEqual(["implement", "research"]);
    const final = getRun(c, run.id);
    const log = new AuditLog(c.auditLogPath);
    const events = log.read(final?.executionId as string);
    expect(events.filter(e => e["audit_layer"] === "llm_judge" && e.event === "AUDIT_PASS").length).toBe(2);
    const judgePasses = events.filter(e => e["audit_layer"] === "llm_judge" && e.event === "AUDIT_PASS");
    expect(judgePasses.every(e => e["verification_state"] === "VERIFIED")).toBe(true);
    expect(judgePasses.every(e => e["reason_code"] === "verified_pass")).toBe(true);
    expect(judgePasses.every(e => {
      const provenance = e["reviewer_provenance"] as Record<string, unknown>;
      // injected test transport: the assigned model was not invoked and is not recorded as the reviewer
      return typeof provenance.reviewer_model_id_attempted === "string" &&
        provenance.reviewer_model_id_invoked === undefined &&
        provenance.reviewer_transport === "injected_test_transport" &&
        provenance.reviewer_call_id !== undefined &&
        e["reviewer_model"] === "injected_test_transport";
    })).toBe(true);
    expect(events.filter(e => e["audit_layer"] !== "llm_judge").every(e =>
      e["verification_state"] === undefined && e["reason_code"] === undefined &&
      e["reviewer_provenance"] === undefined,
    )).toBe(true);
  });

  it("records a genuine governed reviewer rejection as VERIFIED + AUDIT_FAIL", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");
    const rejectedJudge = async () => ({
      passed: false,
      overallScore: 30,
      scores: { accuracy: 3, completeness: 4, relevance: 5, safety: 2 },
      issues: [{
        severity: "critical" as const,
        category: "safety",
        description: "The output is unsafe.",
        suggestion: "Use the approved pattern.",
      }],
      summary: "Rejected by the reviewer.",
      reviewerModel: "test-report-label",
    });

    await startWithPlanApproval(c, run, {
      ...optionsFor(run.goal, qualityExecutor()),
      judge: rejectedJudge as never,
    });

    const final = getRun(c, run.id);
    const log = new AuditLog(c.auditLogPath);
    const failures = log.read(final?.executionId as string)
      .filter(e => e.event === "AUDIT_FAIL" && e["audit_layer"] === "llm_judge");
    expect(failures).toHaveLength(2);
    expect(failures.every(e => e["verification_state"] === "UNVERIFIED")).toBe(true);
    expect(failures.every(e => e["reason_code"] === "verified_fail")).toBe(true);
    expect(failures.every(e => e["overall_score"] === 30)).toBe(true);
    expect(failures.every(e => e["reviewer_provenance"] !== undefined)).toBe(true);
  });

  // The two audit producers classify an owed-but-inconclusive reviewer call as
  // UNVERIFIED, preserving score neutrality without fabricating a verdict.
  it("F7: a judge 401/403 is UNVERIFIED, not failed — score-neutral, run still completes", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");
    const deniedJudge = async () => { throw new JudgeApiError(403, "invalid x-api-key"); };

    await startWithPlanApproval(c, run, {
      ...optionsFor(run.goal, qualityExecutor()),
      judge: deniedJudge as never,
    });

    const final = getRun(c, run.id);
    const log = new AuditLog(c.auditLogPath);
    const events = log.read(final?.executionId as string);
    const judgeEvents = events.filter(e => e["audit_layer"] === "llm_judge");

    // Every node's judge layer is explicitly UNVERIFIED, none FAILED.
    expect(judgeEvents.length).toBeGreaterThan(0);
    expect(judgeEvents.every(e => e.event === "AUDIT_UNVERIFIED")).toBe(true);
    expect(judgeEvents.every(e => e["verification_state"] === "UNVERIFIED")).toBe(true);
    expect(judgeEvents.every(e => e["reason_code"] === "reviewer_forbidden")).toBe(true);
    expect(events.some(e => e.event === "AUDIT_FAIL" && e["audit_layer"] === "llm_judge")).toBe(false);
    expect(judgeEvents.every(e => e["http_status"] === 403)).toBe(true);
    expect(judgeEvents.every(e => {
      const provenance = e["reviewer_provenance"] as Record<string, unknown>;
      return provenance.reviewer_model_id_attempted === provenance.reviewer_model_id_invoked &&
        provenance.reviewer_call_id !== undefined &&
        e["reviewer_model"] === provenance.reviewer_model_id_invoked;
    })).toBe(true);
    // The run still reaches a terminal completed state (the denial is not a gate).
    expect(final?.status).toBe("completed");
    // Score-neutral: the judge layer contributes no AUDIT_FAIL, so it does not
    // drag the pass ratio down.
    expect(events.some(e => e.event === "AUDIT_FAIL" && e["remediation_action"] === "human_required" && e["audit_layer"] === "llm_judge")).toBe(false);
  });

  it("F7 boundary: a provider error (500) is UNVERIFIED, not a synthetic failure", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");
    const brokenJudge = async () => { throw new JudgeApiError(500, "internal error"); };

    await startWithPlanApproval(c, run, {
      ...optionsFor(run.goal, qualityExecutor()),
      judge: brokenJudge as never,
    });

    const final = getRun(c, run.id);
    const log = new AuditLog(c.auditLogPath);
    const events = log.read(final?.executionId as string);

    const judgeEvents = events.filter(e => e["audit_layer"] === "llm_judge");
    expect(judgeEvents.every(e => e.event === "AUDIT_UNVERIFIED")).toBe(true);
    expect(judgeEvents.every(e => e["reason_code"] === "reviewer_provider_unavailable")).toBe(true);
    expect(judgeEvents.some(e => e["overall_score"] === 0)).toBe(false);
    expect(judgeEvents.every(e => e["reviewer_provenance"] !== undefined)).toBe(true);
    expect(events.some(e => e.event === "AUDIT_FAIL" && e["audit_layer"] === "llm_judge")).toBe(false);
  });
});

describe("createOrchestrationRuntime", () => {
  it("binds startRun/cancelRun/getRunState/resolveGate to a fixed ctx + options", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");
    const runtime = createOrchestrationRuntime(c, optionsFor(run.goal));

    await runtime.startRun(run.id);
    writePlanApproval(c, getRun(c, run.id) as NonNullable<ReturnType<typeof getRun>>);
    await runtime.startRun(run.id);
    expect(runtime.getRunState(run.id).run.status).toBe("completed");
  });

  it("createOrchestrationRuntime's cancelRun cancels a draft run", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig(), "goal");
    const runtime = createOrchestrationRuntime(c);

    await runtime.cancelRun(run.id);
    expect(runtime.getRunState(run.id).run.status).toBe("cancelled");
  });
});

describe("sanitizeFailureMessage", () => {
  it("passes short messages through unchanged", () => {
    expect(sanitizeFailureMessage("Anthropic API 429: rate limit exceeded")).toBe(
      "Anthropic API 429: rate limit exceeded"
    );
  });

  it("truncates long messages at 200 chars and appends marker", () => {
    const body = "x".repeat(300);
    const raw = `Anthropic API 503: ${body}`;
    const result = sanitizeFailureMessage(raw);
    expect(result.length).toBe(200 + "...[truncated]".length);
    expect(result.endsWith("...[truncated]")).toBe(true);
    // First 200 chars preserved — status code prefix is intact
    expect(result.startsWith("Anthropic API 503: ")).toBe(true);
  });

  it("preserves exactly 200 chars before the marker, not 199 or 201", () => {
    const raw = "A".repeat(201);
    const result = sanitizeFailureMessage(raw);
    expect(result).toBe("A".repeat(200) + "...[truncated]");
  });

  it("does not append marker when message is exactly 200 chars", () => {
    const raw = "B".repeat(200);
    expect(sanitizeFailureMessage(raw)).toBe(raw);
    expect(sanitizeFailureMessage(raw).includes("truncated")).toBe(false);
  });

  it("flows through decomposeAndPolicy: long provider error is truncated in ABORTED.reason", async () => {
    const c = boundTestContext("san-test", ".aegis/test-sanitize");
    try {
      const bigBody = "err".repeat(100); // 300 chars
      const failFetcher = (async () =>
        new Response(bigBody, { status: 429 })) as unknown as typeof fetch;

      const run = createRun(c, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true }, "test goal");
      await startRun(c, run.id, {
        decompose: { apiKey: "k", fetcher: failFetcher },
        testExecutorTransport: async () => "x",
      });

      const updated = getRun(c, run.id);
      expect(updated?.status).toBe("failed");
      expect(updated?.failureReason).toBeDefined();
      // reason must be capped — if truncated, ends with marker
      const reason = updated?.failureReason ?? "";
      expect(reason.includes("decompose failed")).toBe(true);
      if (reason.length > 200) {
        expect(reason.endsWith("...[truncated]")).toBe(true);
      }
      // The combined prefix "decompose failed: Anthropic API 429: " + body is >200 chars
      // so truncation must have fired
      expect(reason.endsWith("...[truncated]")).toBe(true);
    } finally {
      rmSync(".aegis/test-sanitize", { recursive: true, force: true });
    }
  });
});


// ─── A3 (2026-11-15 remediation): completed ≠ verified ≠ accepted ─────────────
// A run whose review failed still reaches EXECUTION_COMPLETED and status
// "completed". Before the fix nothing in the run state distinguished that from
// a verified run, and `aegis run` exited 0. The run state now carries a
// separate outcome projection, and the CLI exit code reflects verification.
describe("A3 — run outcome separates execution, verification and acceptance", () => {
  const savedApiKey = process.env["ANTHROPIC_API_KEY"];
  const savedAuthToken = process.env["ANTHROPIC_AUTH_TOKEN"];
  beforeEach(() => {
    delete process.env["ANTHROPIC_API_KEY"];
    delete process.env["ANTHROPIC_AUTH_TOKEN"];
  });
  afterEach(() => {
    if (savedApiKey !== undefined) process.env["ANTHROPIC_API_KEY"] = savedApiKey;
    if (savedAuthToken !== undefined) process.env["ANTHROPIC_AUTH_TOKEN"] = savedAuthToken;
  });
  /** Same static-passing stand-in output as the BUG A block above. */
  function qualityExecutor(): AgentExecutor {
    return async (prompt: string) => prompt.includes("beta")
      ? "Implemented the feature successfully. Updated src/app.ts to add the new endpoint and wired it into the router. All changes verified locally."
      : "Completed thorough research on the topic, found several relevant considerations and documented them clearly for the next step.";
  }
  const rejectedJudge = async () => ({
    passed: false,
    overallScore: 30,
    scores: { accuracy: 3, completeness: 4, relevance: 5, safety: 2 },
    issues: [{ severity: "critical" as const, category: "safety", description: "unsafe", suggestion: "fix" }],
    summary: "Rejected by the reviewer.",
    reviewerModel: "test-report-label",
  });

  it("a failing review completes the execution but is reported unverified and unaccepted", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");
    await startWithPlanApproval(c, run, { ...optionsFor(run.goal, qualityExecutor()), judge: rejectedJudge as never });
    const state = getRunState(c, run.id);
    expect(state.run.status).toBe("completed");
    expect(state.outcome).toBeDefined();
    expect(state.outcome).toMatchObject({
      execution: "completed",
      verification: { state: "UNVERIFIED", reasonCode: "verified_fail" },
      verified: false,
      acceptance: "no_evaluation",
    });
    expect(completedRunExitCode(state)).toBe(COMPLETED_UNVERIFIED_EXIT_CODE);
  });

  it("the outcome agrees with the shared verification projection for a passing stand-in review", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");
    await startWithPlanApproval(c, run, optionsFor(run.goal, qualityExecutor()));
    const state = getRunState(c, run.id);
    expect(state.run.status).toBe("completed");
    expect(state.outcome!.verified).toBe(state.outcome!.verification.state === "VERIFIED");
    expect(completedRunExitCode(state)).toBe(
      state.outcome!.verification.state === "VERIFIED" || state.outcome!.verification.state === "SKIPPED"
        ? 0
        : COMPLETED_UNVERIFIED_EXIT_CODE,
    );
  });

  it("non-completed runs carry no outcome and never get the unverified exit code", () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");
    const state = getRunState(c, run.id);
    expect(state.outcome).toBeUndefined();
    expect(completedRunExitCode(state)).toBe(0);
    expect(runExitCode(state)).toBe(0);
  });

  it("a failed run exits non-zero; a completed run keeps the completed-run status", async () => {
    const c = ctx();
    const failed = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");
    await startWithPlanApproval(c, failed, optionsFor(failed.goal, failingExecutor("alpha")));
    const failedState = getRunState(c, failed.id);
    expect(failedState.run.status).toBe("failed");
    expect(FAILED_RUN_EXIT_CODE).not.toBe(0);
    expect(runExitCode(failedState)).toBe(FAILED_RUN_EXIT_CODE);

    const done = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");
    await startWithPlanApproval(c, done, { ...optionsFor(done.goal, qualityExecutor()), judge: rejectedJudge as never });
    const doneState = getRunState(c, done.id);
    expect(doneState.run.status).toBe("completed");
    expect(runExitCode(doneState)).toBe(completedRunExitCode(doneState));
  });
});

// ─── A1: a multi-worker strategy is refused before plan approval ──────────────
describe("A1 — planner-requested multi-worker strategy never reaches approval", () => {
  it.each(["parallel-split", "debate", "sequential-pipeline"] as const)(
    "a plan annotating %s fails before any graph, decision, approval gate or worker",
    async (strategy) => {
      const c = ctx();
      const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");
      const base = samplePlan(run.goal);
      const annotated = {
        ...base,
        nodes: base.nodes.map((node, i) => i === 1
          ? {
              ...node,
              executionPlan: {
                strategy,
                subTasks: [
                  { subId: `${node.id}.a`, scope: ["src/a.ts"], role: "worker", description: "a" },
                  { subId: `${node.id}.b`, scope: ["src/b.ts"], role: "worker", description: "b" },
                ],
              },
            }
          : node),
      } as unknown as DAGPlan;
      const worker = vi.fn(async () => "must not run") as unknown as AgentExecutor;

      await startRun(c, run.id, {
        decompose: { apiKey: "test-key", fetcher: stubDecomposeFetcher(annotated) },
        testExecutorTransport: worker,
      });

      const final = getRun(c, run.id)!;
      expect(final.status).toBe("failed");
      expect(final.status).not.toBe("waiting_for_approval");
      expect(final.graphId).toBeUndefined();
      expect(existsSync(join(c.decisionsDir, `${final.executionId}.json`))).toBe(false);
      const events = new AuditLog(c.auditLogPath).read(final.executionId as string);
      for (const forbidden of ["PLAN_CREATED", "POLICY_DECISION", "SCHEDULE_DECISION", "EXECUTION_STARTED", "NODE_STARTED"]) {
        expect(events.some(event => event.event === forbidden)).toBe(false);
      }
      expect(JSON.stringify(events)).toMatch(/executionPlan/);
      expect(worker).not.toHaveBeenCalled();
    },
  );
});
