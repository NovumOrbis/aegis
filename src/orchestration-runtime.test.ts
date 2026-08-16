import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { contextForProject } from "./project-context.js";
import { AuditLog } from "./audit-log.js";
import { createRun, getRun, type RunConfig } from "./run-store.js";
import {
  startRun,
  cancelRun,
  getRunState,
  resolveGate,
  createOrchestrationRuntime,
  sanitizeFailureMessage,
  type OrchestrationRuntimeOptions,
} from "./orchestration-runtime.js";
import type { AgentExecutor } from "./subagent-bridge.js";
import type { DAGPlan } from "./decomposer.js";
import { JudgeApiError } from "./llm-judge.js";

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

  it("CS02-T1/T6: aborts an MoA decomposition before graph or policy state", async () => {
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
    expect(final.failureReason).toMatch(/moa.*disabled.*build/i);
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
      return provenance.reviewer_model_id_attempted === provenance.reviewer_model_id_invoked &&
        provenance.reviewer_call_id !== undefined &&
        e["reviewer_model"] === provenance.reviewer_model_id_invoked;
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
    expect(failures.every(e => e["verification_state"] === "VERIFIED")).toBe(true);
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
    const c = contextForProject("san-test", ".aegis/test-sanitize");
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
