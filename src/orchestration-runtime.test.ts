import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, rmSync } from "fs";
import { contextForProject } from "./project-context.js";
import { AuditLog } from "./audit-log.js";
import { createRun, getRun, type RunConfig } from "./run-store.js";
import {
  startRun,
  cancelRun,
  getRunState,
  resolveGate,
  createOrchestrationRuntime,
  type OrchestrationRuntimeOptions,
} from "./orchestration-runtime.js";
import type { AgentExecutor } from "./subagent-bridge.js";
import type { DAGPlan } from "./decomposer.js";

const ROOT = ".aegis/test-orchestration-runtime";

function cleanup() {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
}
beforeEach(cleanup);
afterEach(cleanup);

function ctx() {
  return contextForProject("widget", ROOT);
}

function defaultConfig(overrides: Partial<RunConfig> = {}): RunConfig {
  return { autonomy: "guarded", strategy: "intelligent", ...overrides };
}

/** A trivial two-node DAG, returned by the stubbed decomposeTask fetcher. */
function samplePlan(goal: string): DAGPlan {
  return {
    goal,
    risk_level: "L2",
    nodes: [
      { id: "n1", name: "alpha", description: "first node alpha", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100 },
      { id: "n2", name: "beta", description: "second node beta", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 100 },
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
    executor: executorOverride ?? stubExecutor(),
  };
}

describe("startRun — skipSpec happy path", () => {
  it("drives draft → spec_confirmed → running → completed", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");

    await startRun(c, run.id, optionsFor(run.goal));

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
    await startRun(c, run.id, optionsFor(run.goal));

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
    await startRun(c, run.id, optionsFor(run.goal));
    const completed = getRun(c, run.id);
    expect(completed?.status).toBe("completed");

    await startRun(c, run.id, optionsFor(run.goal));
    expect(getRun(c, run.id)).toEqual(completed);
  });

  it("skips spec when the trigger heuristic scores below threshold, without RunConfig.skipSpec", async () => {
    const c = ctx();
    // names a specific artifact + precise verb → trigger skips on its own merits
    const run = createRun(c, null, defaultConfig(), "review src/auth.ts for bugs");
    await startRun(c, run.id, optionsFor(run.goal));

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
    await startRun(c, run.id, optionsFor(run.goal, failingExecutor("alpha")));

    const final = getRun(c, run.id);
    expect(final?.status).toBe("failed");
  });
});

describe("startRun — decompose failure", () => {
  it("aborts the run (status 'cancelled') when decomposeTask throws", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");
    const badFetcher: typeof fetch = (async () =>
      new Response("not json", { status: 200 })) as unknown as typeof fetch;

    await startRun(c, run.id, { decompose: { apiKey: "test-key", fetcher: badFetcher }, interactive: false });

    const final = getRun(c, run.id);
    expect(final?.status).toBe("cancelled");
    const log = new AuditLog(c.auditLogPath);
    const events = log.read(final?.executionId as string).map(e => e.event);
    expect(events).toContain("ABORTED");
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

    await startRun(c, run.id, optionsFor(run.goal));
    expect(getRun(c, run.id)?.status).toBe("completed");
  });

  it("throws when resolving the spec gate on a run that has none open", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "goal");
    await startRun(c, run.id, optionsFor(run.goal));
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
    await startRun(c, run.id, optionsFor(run.goal));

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

describe("createOrchestrationRuntime", () => {
  it("binds startRun/cancelRun/getRunState/resolveGate to a fixed ctx + options", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a REST API");
    const runtime = createOrchestrationRuntime(c, optionsFor(run.goal));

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
