import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, rmSync } from "fs";
import { SubAgentBridge, type AgentExecutor, type AuditJudge } from "./subagent-bridge.js";
import {
  buildNodeExecutionPlan,
  singleStrategyPlan,
  type NodeExecutionPlan,
} from "./node-execution-plan.js";
import type { DAGNode } from "./decomposer.js";
import type { AuditLog } from "./audit-log.js";

const EXEC_ID = "exec_ma_test";
const OUTPUT_DIR = ".aegis/outputs/exec_ma_test";

function cleanup() {
  if (existsSync(OUTPUT_DIR)) rmSync(OUTPUT_DIR, { recursive: true });
}
beforeEach(cleanup);
afterEach(cleanup);

// ─── Stubs ────────────────────────────────────────────────────────────────────

interface RecordedCall { prompt: string; tools: string[]; model: string; }

/**
 * Executor that records every call and returns a per-call output. When `outputs`
 * runs out it falls back to a generic, static-audit-passing string.
 */
function recordingExecutor(outputs?: string[]): { fn: AgentExecutor; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  let i = 0;
  const fn: AgentExecutor = async (prompt, tools, model) => {
    calls.push({ prompt, tools, model });
    const fallback = `Reviewed src/mod${i}.ts. Finding: all good, tests pass, no issues found. This output is long enough to satisfy the static audit minimum length requirement.`;
    const out = outputs && i < outputs.length ? outputs[i]! : fallback;
    i++;
    return out;
  };
  return { fn, calls };
}

function node(overrides: Partial<DAGNode> = {}): DAGNode {
  return {
    id: "n1",
    name: "Node",
    description: "do the work",
    type: "implement",
    depends_on: [],
    risk_level: "L2",
    estimated_tokens: 20000,
    ...overrides,
  };
}

/** A node output that passes the static audit for any node type. */
const PASS = "Reviewed src/auth.ts thoroughly. Finding: no issues found, all tests pass. This is sufficiently long to clear the static audit length gate easily.";

// ─── single delegates to execute() ────────────────────────────────────────────

describe("executePlan — single strategy", () => {
  it("delegates to execute() and runs exactly one sub-agent", async () => {
    const { fn, calls } = recordingExecutor([PASS]);
    const bridge = new SubAgentBridge(EXEC_ID, { executor: fn });
    const plan = singleStrategyPlan(node({ type: "research" }));

    const result = await bridge.executePlan(node({ type: "research" }), plan, EXEC_ID);

    expect(calls).toHaveLength(1);
    expect(result.output).toBe(PASS);
    expect(result.nodeId).toBe("n1");
    expect(result.auditPassed).toBe(true);
  });
});

// ─── parallel-split ───────────────────────────────────────────────────────────

describe("executePlan — parallel-split", () => {
  function splitPlan(): { node: DAGNode; plan: NodeExecutionPlan } {
    const n = node({
      type: "implement",
      estimated_tokens: 20000,
      executionPlan: {
        strategy: "parallel-split",
        subTasks: [
          { subId: "n1.a", scope: ["src/auth"], role: "worker", description: "Build src/auth.ts" },
          { subId: "n1.b", scope: ["src/api"], role: "worker", description: "Build src/api.ts" },
        ],
      },
    });
    return { node: n, plan: buildNodeExecutionPlan(n) };
  }

  it("runs one sub-agent per disjoint slice and concatenates the outputs", async () => {
    const { fn, calls } = recordingExecutor([
      "Wrote src/auth.ts with login and logout handlers, fully covered.",
      "Wrote src/api.ts with the REST routes wired to the auth module.",
    ]);
    const bridge = new SubAgentBridge(EXEC_ID, { executor: fn });
    const { node: n, plan } = splitPlan();

    const result = await bridge.executePlan(n, plan, EXEC_ID);

    expect(calls).toHaveLength(2);
    expect(result.output).toContain("src/auth.ts");
    expect(result.output).toContain("src/api.ts");
    expect(result.output).toContain("\n---\n"); // concat separator
  });

  it("rejects overlapping write scopes before dispatch (P1) and logs NODE_FAILED", async () => {
    const { fn, calls } = recordingExecutor();
    const mockLog = { append: vi.fn() };
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: fn,
      auditLog: mockLog as unknown as AuditLog,
    });
    const n = node({
      type: "implement",
      executionPlan: {
        strategy: "parallel-split",
        subTasks: [
          { subId: "n1.a", scope: ["src/auth"], role: "worker", description: "a" },
          { subId: "n1.b", scope: ["src/auth/login.ts"], role: "worker", description: "b" },
        ],
      },
    });
    const plan = buildNodeExecutionPlan(n);

    await expect(bridge.executePlan(n, plan, EXEC_ID)).rejects.toThrow(/scopes overlap/);
    expect(calls).toHaveLength(0); // never dispatched
    const events = mockLog.append.mock.calls.map((c: unknown[]) => c[0]);
    expect(events).toContain("NODE_FAILED");
  });

  it("emits NODE_ROUND_STARTED / NODE_ROUND_COMPLETED for each slice", async () => {
    const mockLog = { append: vi.fn() };
    const { fn } = recordingExecutor([PASS, PASS]);
    const bridge = new SubAgentBridge(EXEC_ID, { executor: fn, auditLog: mockLog as unknown as AuditLog });
    const { node: n, plan } = splitPlan();

    await bridge.executePlan(n, plan, EXEC_ID);

    const events = mockLog.append.mock.calls.map((c: unknown[]) => c[0] as string);
    expect(events.filter((e) => e === "NODE_ROUND_STARTED")).toHaveLength(2);
    expect(events.filter((e) => e === "NODE_ROUND_COMPLETED")).toHaveLength(2);
  });

  it("respects maxConcurrency=1 (still produces all slice outputs)", async () => {
    const { fn, calls } = recordingExecutor([PASS, PASS, PASS]);
    const bridge = new SubAgentBridge(EXEC_ID, { executor: fn });
    const n = node({
      type: "implement",
      executionPlan: {
        strategy: "parallel-split",
        maxConcurrency: 1,
        subTasks: [
          { subId: "n1.a", scope: ["src/a"], role: "worker", description: "a" },
          { subId: "n1.b", scope: ["src/b"], role: "worker", description: "b" },
          { subId: "n1.c", scope: ["src/c"], role: "worker", description: "c" },
        ],
      },
    });
    const plan = buildNodeExecutionPlan(n);
    expect(plan.maxConcurrency).toBe(1);

    await bridge.executePlan(n, plan, EXEC_ID);
    expect(calls).toHaveLength(3);
  });
});

// ─── sequential-pipeline ──────────────────────────────────────────────────────

describe("executePlan — sequential-pipeline", () => {
  it("runs rounds in order, handing each output to the next round", async () => {
    const { fn, calls } = recordingExecutor([
      "DRAFT: initial answer about the topic, reasonably long for the audit gate.",
      "REVISED: improved answer incorporating the prior draft, long enough too.",
    ]);
    const bridge = new SubAgentBridge(EXEC_ID, { executor: fn });
    const n = node({ type: "research", estimated_tokens: 100000, executionPlan: { strategy: "sequential-pipeline", rounds: 2 } });
    const plan = buildNodeExecutionPlan(n);

    const result = await bridge.executePlan(n, plan, EXEC_ID);

    expect(calls).toHaveLength(2);
    // Round 2's prompt must carry round 1's output forward (handoff).
    expect(calls[1]!.prompt).toContain("DRAFT: initial answer");
    // concat pipeline → final round IS the node output.
    expect(result.output).toBe("REVISED: improved answer incorporating the prior draft, long enough too.");
  });

  it("stops early and logs BUDGET_EXCEEDED when the token budget is exhausted", async () => {
    const mockLog = { append: vi.fn() };
    // Each call's output is ~80 chars → ~20 tokens estimated. Budget 5 forces a
    // stop after the first round.
    const { fn, calls } = recordingExecutor([PASS, PASS, PASS]);
    const bridge = new SubAgentBridge(EXEC_ID, { executor: fn, auditLog: mockLog as unknown as AuditLog });
    const n = node({ type: "research", estimated_tokens: 5, executionPlan: { strategy: "sequential-pipeline", rounds: 3 } });
    const plan = buildNodeExecutionPlan(n);
    expect(plan.tokenBudget).toBe(5);

    await bridge.executePlan(n, plan, EXEC_ID);

    expect(calls).toHaveLength(1); // only round 1 ran
    const events = mockLog.append.mock.calls.map((c: unknown[]) => c[0]);
    expect(events).toContain("BUDGET_EXCEEDED");
  });

  it("always runs at least one round even with a tiny budget", async () => {
    const { fn, calls } = recordingExecutor([PASS, PASS]);
    const bridge = new SubAgentBridge(EXEC_ID, { executor: fn });
    const n = node({ type: "research", estimated_tokens: 1, executionPlan: { strategy: "sequential-pipeline", rounds: 3 } });
    const plan = buildNodeExecutionPlan(n);

    const result = await bridge.executePlan(n, plan, EXEC_ID);
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(result.auditPassed).toBe(true);
  });
});

// ─── debate ───────────────────────────────────────────────────────────────────

describe("executePlan — debate", () => {
  function debateNode(): { node: DAGNode; plan: NodeExecutionPlan } {
    // A1: debate must be annotated; an L3 review no longer implies it.
    const n = node({ type: "review", risk_level: "L3", estimated_tokens: 100000, executionPlan: { strategy: "debate" } });
    return { node: n, plan: buildNodeExecutionPlan(n) }; // debate, synthesize
  }

  it("runs deliberation rounds then a synthesizer merge", async () => {
    // 3 rounds + 1 synthesize call = 4 executor calls.
    const { fn, calls } = recordingExecutor([
      "PROPOSAL: ship it; reviewed src/x.ts, no issues found, tests pass, long enough.",
      "CRITIQUE: concern about edge cases in src/x.ts; otherwise no issues found.",
      "DEFENSE: addressed the edge cases; src/x.ts now safe, no issues found, tests pass.",
      "SYNTHESIS: final review of src/x.ts — no issues found, all tests pass. Sufficiently long.",
    ]);
    const { node: n, plan } = debateNode();
    expect(plan.strategy).toBe("debate");
    expect(plan.mergeStrategy).toBe("synthesize");

    const bridge = new SubAgentBridge(EXEC_ID, { executor: fn });
    const result = await bridge.executePlan(n, plan, EXEC_ID);

    expect(calls).toHaveLength(4); // 3 rounds + 1 synthesize
    expect(result.output).toContain("SYNTHESIS");
  });

  it("does not derive an ungoverned critic model after node resolution (P6)", async () => {
    const { fn, calls } = recordingExecutor([PASS, PASS, PASS, PASS]);
    const bridge = new SubAgentBridge(EXEC_ID, { executor: fn, model: "claude-sonnet-4-6" });
    const { node: n, plan } = debateNode();

    await bridge.executePlan(n, plan, EXEC_ID);

    // Round 1 = defender (drafter model), round 2 = critic. Both consume the
    // already-resolved node model; no post-hoc concrete model is manufactured.
    const drafterModel = calls[0]!.model;
    const criticModel = calls[1]!.model;
    expect(criticModel).toBe(drafterModel);
  });
});

// ─── vote merge ───────────────────────────────────────────────────────────────

describe("executePlan — vote merge", () => {
  it("fails closed when only an injected AuditJudge is available", async () => {
    const { fn } = recordingExecutor([
      "Candidate A — reviewed src/x.ts, no issues found, short-ish but valid output here.",
      "Candidate B — reviewed src/x.ts thoroughly, no issues found, the clearly better and longer answer.",
    ]);
    // An AuditJudge is a quality reviewer, not a CandidateScorer. P4-D must
    // not adapt it into task-selection authority.
    const judge: AuditJudge = async (_t, _d, output) => ({
      passed: true,
      overallScore: output.length,
      scores: { accuracy: 8, completeness: 8, relevance: 8, safety: 10 },
      issues: [],
      summary: "ok",
      reviewerModel: "stub",
    });
    const bridge = new SubAgentBridge(EXEC_ID, { executor: fn, judge });
    const n = node({
      type: "review",
      risk_level: "L3",
      estimated_tokens: 100000,
      executionPlan: {
        strategy: "parallel-split",
        mergeStrategy: "vote",
        subTasks: [
          { subId: "n1.a", scope: ["src/a"], role: "worker", description: "a" },
          { subId: "n1.b", scope: ["src/b"], role: "worker", description: "b" },
        ],
      },
    });
    const plan = buildNodeExecutionPlan(n);
    expect(plan.mergeStrategy).toBe("vote");

    await expect(bridge.executePlan(n, plan, EXEC_ID)).rejects.toThrow(/authorized CandidateScorer/);
  });
});

// ─── audit + accounting ───────────────────────────────────────────────────────

describe("executePlan — audit & accounting", () => {
  it("runs the three-layer audit exactly once, on the merged output", async () => {
    const mockLog = { append: vi.fn() };
    const { fn } = recordingExecutor([PASS, PASS]);
    const bridge = new SubAgentBridge(EXEC_ID, { executor: fn, auditLog: mockLog as unknown as AuditLog });
    const n = node({
      type: "implement",
      executionPlan: {
        strategy: "parallel-split",
        subTasks: [
          { subId: "n1.a", scope: ["src/a"], role: "worker", description: "a" },
          { subId: "n1.b", scope: ["src/b"], role: "worker", description: "b" },
        ],
      },
    });
    const plan = buildNodeExecutionPlan(n);

    await bridge.executePlan(n, plan, EXEC_ID);

    // Exactly one static-layer AUDIT_PASS (the merged output), not one per slice.
    const staticPasses = mockLog.append.mock.calls.filter(
      (c: unknown[]) => c[0] === "AUDIT_PASS" && (c[2] as { audit_layer?: string }).audit_layer === "static"
    );
    expect(staticPasses).toHaveLength(1);
  });

  it("logs NODE_COMPLETED with the strategy and sub_agent_count", async () => {
    const mockLog = { append: vi.fn() };
    const { fn } = recordingExecutor([PASS, PASS]);
    const bridge = new SubAgentBridge(EXEC_ID, { executor: fn, auditLog: mockLog as unknown as AuditLog });
    const n = node({
      type: "implement",
      executionPlan: {
        strategy: "parallel-split",
        subTasks: [
          { subId: "n1.a", scope: ["src/a"], role: "worker", description: "a" },
          { subId: "n1.b", scope: ["src/b"], role: "worker", description: "b" },
        ],
      },
    });
    const plan = buildNodeExecutionPlan(n);

    await bridge.executePlan(n, plan, EXEC_ID);

    const completed = mockLog.append.mock.calls.find((c: unknown[]) => c[0] === "NODE_COMPLETED");
    expect(completed).toBeDefined();
    const fields = completed![2] as Record<string, unknown>;
    expect(fields.strategy).toBe("parallel-split");
    expect(fields.sub_agent_count).toBe(2);
    expect(fields.tokens_used).toBeGreaterThan(0);
  });

  it("sums token usage across all sub-agents", async () => {
    const { fn } = recordingExecutor([PASS, PASS]);
    const bridge = new SubAgentBridge(EXEC_ID, { executor: fn });
    const n = node({
      type: "implement",
      executionPlan: {
        strategy: "parallel-split",
        subTasks: [
          { subId: "n1.a", scope: ["src/a"], role: "worker", description: "a" },
          { subId: "n1.b", scope: ["src/b"], role: "worker", description: "b" },
        ],
      },
    });
    const plan = buildNodeExecutionPlan(n);

    const result = await bridge.executePlan(n, plan, EXEC_ID);
    // Two slices, each estimated from PASS length → total is roughly 2× a slice.
    expect(result.tokensUsed).toBeGreaterThan(0);
    expect(result.tokensEstimated).toBe(true);
  });

  it("propagates an executor failure as NODE_FAILED + throw", async () => {
    const mockLog = { append: vi.fn() };
    const failing: AgentExecutor = async () => { throw new Error("agent crashed"); };
    const bridge = new SubAgentBridge(EXEC_ID, { executor: failing, auditLog: mockLog as unknown as AuditLog });
    const n = node({
      type: "implement",
      executionPlan: {
        strategy: "parallel-split",
        subTasks: [
          { subId: "n1.a", scope: ["src/a"], role: "worker", description: "a" },
          { subId: "n1.b", scope: ["src/b"], role: "worker", description: "b" },
        ],
      },
    });
    const plan = buildNodeExecutionPlan(n);

    await expect(bridge.executePlan(n, plan, EXEC_ID)).rejects.toThrow(/Node n1 failed/);
    const events = mockLog.append.mock.calls.map((c: unknown[]) => c[0]);
    expect(events).toContain("NODE_FAILED");
  });
});
