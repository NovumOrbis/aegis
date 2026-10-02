import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync, rmSync } from "fs";
import { join } from "path";
import { AuditLog } from "./audit-log.js";
import { contextForProject } from "./project-context.js";
import { loadAuthoritativeWorkerSource } from "./worker-authority-source.js";
import {
  assertRunGraphGoalBinding,
  createRun,
  getGraph,
  getRun,
  patchRun,
  saveGraph,
  type RunConfig,
} from "./run-store.js";
import { startRun } from "./orchestration-runtime.js";
import { planGraphFromDAG } from "./plan-graph.js";
import type { DAGPlan } from "./decomposer.js";
import type { AgentExecutor } from "./subagent-bridge.js";
import { boundTestContext } from "./test-support/test-target.js";

const ROOT = ".aegis/test-run-graph-goal-binding";

beforeEach(() => {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
});

afterEach(() => {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
});

function ctx() {
  return boundTestContext("goal-binding", ROOT);
}

function config(overrides: Partial<RunConfig> = {}): RunConfig {
  return { autonomy: "guarded", strategy: "intelligent", ...overrides };
}

function plan(goal: string): DAGPlan {
  return {
    planVersion: 3,
    goal,
    risk_level: "L2",
    nodes: [
      {
        id: "n1",
        name: "Research",
        description: "research the task",
        type: "research",
        depends_on: [],
        risk_level: "L1",
        estimated_tokens: 100,
        required_capabilities: ["fileRead"],
      },
      {
        id: "n2",
        name: "Implement",
        description: "implement the task",
        type: "implement",
        depends_on: ["n1"],
        risk_level: "L2",
        estimated_tokens: 100,
        required_capabilities: ["fileRead", "fileWrite"],
        artifacts: ["package.json"],
      },
    ],
  };
}

function decomposeFetcher(candidate: DAGPlan): typeof fetch {
  return (async () => new Response(
    JSON.stringify({ content: [{ type: "text", text: JSON.stringify(candidate) }] }),
    { status: 200 },
  )) as unknown as typeof fetch;
}

function authorityOptions(goal: string, executor: AgentExecutor) {
  return {
    decompose: { apiKey: "test-key", fetcher: decomposeFetcher(plan(goal)) },
    testExecutorTransport: executor,
  };
}

function persistRunningGraph(c: ReturnType<typeof ctx>, runGoal: string, graphGoal: string) {
  const graph = planGraphFromDAG(plan(graphGoal), { project: c.name });
  saveGraph(c, graph);
  const run = createRun(c, null, config({ skipSpec: true }), runGoal);
  patchRun(c, run.id, {
    executionId: "exec_goal_binding",
    status: "running",
    graphId: graph.id,
  });
  return { graph, run: getRun(c, run.id)! };
}

describe("global RunRecord/PlanGraph goal binding", () => {
  it("accepts exact identity and rejects any textual divergence", () => {
    const run = { id: "run_test", goal: "A" };
    expect(assertRunGraphGoalBinding(run, { id: "graph_test", goal: "A" })).toEqual({ ok: true });
    expect(assertRunGraphGoalBinding(run, { id: "graph_test", goal: "A paraphrase" })).toMatchObject({
      ok: false,
      code: "RUN_GRAPH_GOAL_MISMATCH",
    });
  });

  it("G3/G7: rejects a divergent existing graph before worker execution", async () => {
    const c = ctx();
    const worker = vi.fn(async () => "must not run") as unknown as AgentExecutor;
    const { run } = persistRunningGraph(c, "canonical goal", "divergent graph goal");

    await startRun(c, run.id, { testExecutorTransport: worker });

    const final = getRun(c, run.id)!;
    const events = new AuditLog(c.auditLogPath).read(final.executionId!);
    expect(final.status).toBe("failed");
    expect(worker).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({
      event: "AUDIT_FAIL",
      policy_deny_code: "RUN_GRAPH_GOAL_MISMATCH",
    }));
  });

  it("G4: refuses terminal approval when the persisted graph goal diverges", async () => {
    const c = ctx();
    const worker = vi.fn(async () => "must not run") as unknown as AgentExecutor;
    const run = createRun(c, null, config({ skipSpec: true }), "canonical goal");
    const options = authorityOptions(run.goal, worker);

    await startRun(c, run.id, options);
    const pending = getRun(c, run.id)!;
    expect(pending.status).toBe("waiting_for_approval");
    const graph = getGraph(c, pending.graphId!);
    expect(graph).not.toBeNull();
    saveGraph(c, { ...graph!, goal: "divergent graph goal" });

    await startRun(c, run.id, options);

    const final = getRun(c, run.id)!;
    const events = new AuditLog(c.auditLogPath).read(final.executionId!);
    expect(final.status).toBe("failed");
    expect(worker).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({
      event: "AUDIT_FAIL",
      audit_layer: "plan_approval",
      reason: expect.stringContaining("RUN_GRAPH_GOAL_MISMATCH"),
    }));
    expect(existsSync(join(c.approvalsDir, `${final.executionId}.json`))).toBe(false);
  });

  it("G5/G6: the worker and checkpoint authority source reject a divergent graph", () => {
    const c = ctx();
    const { run } = persistRunningGraph(c, "canonical goal", "divergent graph goal");

    const source = loadAuthoritativeWorkerSource(
      { projectContext: c, runId: run.id },
      run.executionId!,
    );

    expect(source).toMatchObject({ ok: false, code: "run_graph_goal_mismatch" });
    expect((source as { ok: false; reason: string }).reason).toContain("RUN_GRAPH_GOAL_MISMATCH");
    expect(readFileSync(join(c.runsDir, `${run.id}.json`), "utf8")).toContain("canonical goal");
  });
});
