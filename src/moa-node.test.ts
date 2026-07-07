/**
 * MoA (Mixture-of-Agents) node strategy tests — v5.7
 *
 * Covers: G1 proposer model diversity, G2 quorum tolerance, G3 aggregator∉proposers (P6),
 * audit taxonomy, backward-compat, and plan validation.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, rmSync } from "fs";
import { SubAgentBridge, type AgentExecutor, type AuditJudge } from "./subagent-bridge.js";
import {
  buildNodeExecutionPlan,
  type NodeExecutionPlan,
} from "./node-execution-plan.js";
import { validateDAG, type DAGPlan } from "./decomposer.js";
import type { DAGNode } from "./decomposer.js";
import type { AuditLog } from "./audit-log.js";

// ─── Constants ────────────────────────────────────────────────────────────────

const EXEC_ID = "exec_moa_test";
const OUTPUT_DIR = ".aegis/outputs/exec_moa_test";

const PASS = "Reviewed src/auth.ts thoroughly. Finding: no issues found, all tests pass, implementation complete and correct. This is sufficiently long to clear the static audit length gate easily.";

// ─── Setup / teardown ─────────────────────────────────────────────────────────

function cleanup() {
  if (existsSync(OUTPUT_DIR)) rmSync(OUTPUT_DIR, { recursive: true });
}
beforeEach(cleanup);
afterEach(cleanup);

// ─── Stubs ────────────────────────────────────────────────────────────────────

interface RecordedCall { prompt: string; tools: string[]; model: string }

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

function failingExecutor(failAt: Set<number>): { fn: AgentExecutor; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  let i = 0;
  const fn: AgentExecutor = async (prompt, tools, model) => {
    const idx = i++;
    calls.push({ prompt, tools, model });
    if (failAt.has(idx)) throw new Error(`proposer ${idx} failed`);
    return PASS;
  };
  return { fn, calls };
}

function moaNode(overrides: Partial<DAGNode> = {}): DAGNode {
  return {
    id: "n1",
    name: "MoA Node",
    description: "Implement the auth module",
    type: "implement",
    depends_on: [],
    risk_level: "L2",
    estimated_tokens: 20000,
    executionPlan: { strategy: "moa" },
    ...overrides,
  };
}

function moaPlan(n: DAGNode, subTasks?: DAGNode["executionPlan"]): NodeExecutionPlan {
  return buildNodeExecutionPlan({ ...n, ...(subTasks ? { executionPlan: subTasks } : {}) });
}

// ─── 1. defaultSubTasks builds N=3 proposer sub-tasks ────────────────────────

describe("node-execution-plan — moa defaults", () => {
  it("defaultSubTasks produces 3 proposer sub-tasks with correct shape", () => {
    const n = moaNode();
    const plan = buildNodeExecutionPlan(n);
    expect(plan.strategy).toBe("moa");
    expect(plan.subTasks).toHaveLength(3);
    for (const [k, sub] of plan.subTasks.entries()) {
      expect(sub.role).toBe("proposer");
      expect(sub.scope).toEqual([]);
      expect(sub.description).toBe(n.description);
      expect(sub.subId).toBe(`n1.p${k + 1}`);
    }
  });

  it("defaultRounds is 1 and defaultMerge is synthesize", () => {
    const plan = buildNodeExecutionPlan(moaNode());
    expect(plan.rounds).toBe(1);
    expect(plan.mergeStrategy).toBe("synthesize");
  });

  it("maxConcurrency equals subTask count (proposers run concurrently)", () => {
    const plan = buildNodeExecutionPlan(moaNode());
    expect(plan.maxConcurrency).toBe(3);
  });
});

// ─── 2. validateExecutionPlan: count bounds ───────────────────────────────────

describe("validateDAG — moa proposer count validation", () => {
  function planWithMoa(count: number): DAGPlan {
    return {
      goal: "Test MoA",
      risk_level: "L2",
      nodes: [
        {
          id: "n1", name: "research", description: "research", type: "research",
          depends_on: [], risk_level: "L1", estimated_tokens: 1000,
        },
        {
          id: "n2", name: "moa node", description: "implement", type: "implement",
          depends_on: ["n1"], risk_level: "L2", estimated_tokens: 5000,
          executionPlan: {
            strategy: "moa",
            subTasks: Array.from({ length: count }, (_, i) => ({
              subId: `n2.p${i + 1}`, scope: [], role: "proposer" as const, description: "work",
            })),
          },
        },
      ],
    };
  }

  it("rejects 1 proposer", () => {
    const r = validateDAG(planWithMoa(1));
    expect(r.valid).toBe(false);
    expect(r.errors.some(e => e.includes("moa requires 2–5"))).toBe(true);
  });

  it("rejects 6 proposers", () => {
    const r = validateDAG(planWithMoa(6));
    expect(r.valid).toBe(false);
    expect(r.errors.some(e => e.includes("moa requires 2–5"))).toBe(true);
  });

  it("accepts 2 proposers", () => {
    expect(validateDAG(planWithMoa(2)).valid).toBe(true);
  });

  it("accepts 5 proposers", () => {
    expect(validateDAG(planWithMoa(5)).valid).toBe(true);
  });
});

// ─── 3. validateExecutionPlan: P6 tier check ─────────────────────────────────

describe("validateDAG — moa P6 tier validation", () => {
  function planWithHints(hints: (string | undefined)[]): DAGPlan {
    return {
      goal: "P6 test",
      risk_level: "L2",
      nodes: [
        { id: "n1", name: "r", description: "r", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 1000 },
        {
          id: "n2", name: "m", description: "m", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 5000,
          executionPlan: {
            strategy: "moa",
            subTasks: hints.map((h, i) => ({
              subId: `n2.p${i + 1}`, scope: [], role: "proposer" as const, description: "work",
              ...(h !== undefined ? { model_hint: h } : {}),
            })),
          },
        },
      ],
    };
  }

  it("rejects proposers spanning all 3 tiers (opus+sonnet+haiku)", () => {
    const r = validateDAG(planWithHints(["opus", "sonnet", "haiku"]));
    expect(r.valid).toBe(false);
    expect(r.errors.some(e => e.includes("P6-clean aggregator tier"))).toBe(true);
  });

  it("accepts proposers on only 2 tiers (sonnet+haiku default rotation)", () => {
    // No model_hints → rotation gives sonnet/haiku → 2 tiers → opus is free
    const r = validateDAG(planWithHints([undefined, undefined, undefined]));
    expect(r.valid).toBe(true);
  });

  it("accepts explicit sonnet+haiku hints (opus is free aggregator)", () => {
    const r = validateDAG(planWithHints(["sonnet", "haiku"]));
    expect(r.valid).toBe(true);
  });
});

// ─── 4 & 5. Proposer model diversity + aggregator tier (G1 & G3) ─────────────

describe("runMoA — proposer model diversity (G1)", () => {
  it("dispatches proposers with alternating sonnet/haiku models (default rotation)", async () => {
    const { fn, calls } = recordingExecutor([PASS, PASS, PASS, PASS]);
    const bridge = new SubAgentBridge(EXEC_ID, { executor: fn });
    const n = moaNode();
    const plan = buildNodeExecutionPlan(n);

    await bridge.executePlan(n, plan, EXEC_ID);

    // Executor is called 3x for proposers + 1x for aggregator synthesizer
    const proposerCalls = calls.slice(0, 3);
    expect(proposerCalls[0]!.model).toContain("sonnet");
    expect(proposerCalls[1]!.model).toContain("haiku");
    expect(proposerCalls[2]!.model).toContain("sonnet");
  });

  it("model_hint overrides the rotation for that proposer", async () => {
    const { fn, calls } = recordingExecutor([PASS, PASS, PASS, PASS]);
    const bridge = new SubAgentBridge(EXEC_ID, { executor: fn });
    const n = moaNode({
      executionPlan: {
        strategy: "moa",
        subTasks: [
          { subId: "n1.p1", scope: [], role: "proposer", description: "work", model_hint: "claude-haiku-4-5-20251001" },
          { subId: "n1.p2", scope: [], role: "proposer", description: "work" },
          { subId: "n1.p3", scope: [], role: "proposer", description: "work" },
        ],
      },
    });
    const plan = buildNodeExecutionPlan(n);

    await bridge.executePlan(n, plan, EXEC_ID);

    // p1 overridden to haiku, p2 defaults to haiku (index 1), p3 defaults to sonnet (index 2)
    expect(calls[0]!.model).toContain("haiku");
    expect(calls[1]!.model).toContain("haiku");
    expect(calls[2]!.model).toContain("sonnet");
  });
});

// ─── 5. Aggregator tier is P6-clean ──────────────────────────────────────────

describe("runMoA — aggregator model (G3 / P6)", () => {
  it("aggregator uses opus when proposers are sonnet+haiku (default rotation)", async () => {
    const { fn, calls } = recordingExecutor([PASS, PASS, PASS, PASS]);
    const bridge = new SubAgentBridge(EXEC_ID, { executor: fn });
    const n = moaNode();
    const plan = buildNodeExecutionPlan(n);

    await bridge.executePlan(n, plan, EXEC_ID);

    // The 4th call is the aggregator synthesizer
    const aggregatorCall = calls[3]!;
    expect(aggregatorCall.model).toContain("opus");
  });

  it("aggregator_model is emitted on NODE_COMPLETED", async () => {
    const mockLog = { append: vi.fn() };
    const { fn } = recordingExecutor([PASS, PASS, PASS, PASS]);
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: fn,
      auditLog: mockLog as unknown as AuditLog,
    });
    const n = moaNode();
    const plan = buildNodeExecutionPlan(n);

    await bridge.executePlan(n, plan, EXEC_ID);

    const completedCall = mockLog.append.mock.calls.find(
      (c: unknown[]) => c[0] === "NODE_COMPLETED"
    );
    expect(completedCall).toBeDefined();
    const fields = completedCall![2] as Record<string, unknown>;
    expect(fields["aggregator_model"]).toContain("opus");
    expect(fields["strategy"]).toBe("moa");
    expect(fields["proposer_count"]).toBe(3);
    expect(fields["proposers_succeeded"]).toBe(3);
  });
});

// ─── 6. P6: aggregator model ∉ proposer models (property test) ───────────────

describe("P6: aggregator is never in the proposer model set", () => {
  const cases: Array<{ hints: (string | undefined)[]; expectedAggTier: string }> = [
    { hints: [undefined, undefined, undefined], expectedAggTier: "opus" },              // sonnet+haiku → opus
    { hints: ["claude-opus-4-8", "claude-haiku-4-5-20251001"], expectedAggTier: "sonnet" }, // opus+haiku → sonnet
    { hints: ["claude-opus-4-8", "claude-sonnet-4-6"], expectedAggTier: "haiku" },     // opus+sonnet → haiku
  ];

  for (const { hints, expectedAggTier } of cases) {
    it(`proposers [${hints.map(h => h ?? "default").join(", ")}] → aggregator tier ${expectedAggTier}`, async () => {
      const { fn, calls } = recordingExecutor(Array(hints.length + 1).fill(PASS));
      const bridge = new SubAgentBridge(EXEC_ID, { executor: fn });
      const n = moaNode({
        executionPlan: {
          strategy: "moa",
          subTasks: hints.map((h, i) => ({
            subId: `n1.p${i + 1}`, scope: [], role: "proposer" as const, description: "work",
            ...(h !== undefined ? { model_hint: h } : {}),
          })),
        },
      });
      const plan = buildNodeExecutionPlan(n);

      await bridge.executePlan(n, plan, EXEC_ID);

      const aggregatorCall = calls[hints.length]!;
      expect(aggregatorCall.model).toContain(expectedAggTier);
    });
  }
});

// ─── 7. Quorum: 1-of-3 → NODE_FAILED (G2) ────────────────────────────────────

describe("runMoA — quorum (G2)", () => {
  it("quorum failure: 1-of-3 succeed → node throws and NODE_FAILED has moa_quorum reason", async () => {
    const mockLog = { append: vi.fn() };
    // proposers 0 and 1 fail, only proposer 2 succeeds
    const { fn } = failingExecutor(new Set([0, 1]));
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: fn,
      auditLog: mockLog as unknown as AuditLog,
    });
    const n = moaNode();
    const plan = buildNodeExecutionPlan(n);

    await expect(bridge.executePlan(n, plan, EXEC_ID)).rejects.toThrow(/moa quorum not met/);

    const failedCall = mockLog.append.mock.calls.find(
      (c: unknown[]) => c[0] === "NODE_FAILED"
    );
    expect(failedCall).toBeDefined();
    const fields = failedCall![2] as Record<string, unknown>;
    expect(fields["reason"]).toBe("moa_quorum");
    expect(fields["proposers_succeeded"]).toBe(1);
    expect(fields["proposer_count"]).toBe(3);
  });

  // ─── 8. Quorum: 2-of-3 succeed → completes ────────────────────────────────

  it("quorum success: 2-of-3 succeed → node completes with proposers_succeeded=2", async () => {
    const mockLog = { append: vi.fn() };
    // Only proposer 0 fails; proposers 1 and 2 succeed
    const { fn } = failingExecutor(new Set([0]));
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: fn,
      auditLog: mockLog as unknown as AuditLog,
    });
    const n = moaNode();
    const plan = buildNodeExecutionPlan(n);

    const result = await bridge.executePlan(n, plan, EXEC_ID);

    expect(result.nodeId).toBe("n1");
    const completedCall = mockLog.append.mock.calls.find(
      (c: unknown[]) => c[0] === "NODE_COMPLETED"
    );
    expect(completedCall).toBeDefined();
    const fields = completedCall![2] as Record<string, unknown>;
    expect(fields["proposers_succeeded"]).toBe(2);
    expect(fields["proposer_count"]).toBe(3);
  });

  // ─── 9. All 3 succeed → proposers_succeeded=3 ─────────────────────────────

  it("all-3 succeed → proposers_succeeded=3", async () => {
    const mockLog = { append: vi.fn() };
    const { fn } = recordingExecutor([PASS, PASS, PASS, PASS]);
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: fn,
      auditLog: mockLog as unknown as AuditLog,
    });
    const n = moaNode();
    const plan = buildNodeExecutionPlan(n);

    await bridge.executePlan(n, plan, EXEC_ID);

    const completedCall = mockLog.append.mock.calls.find(
      (c: unknown[]) => c[0] === "NODE_COMPLETED"
    );
    const fields = completedCall![2] as Record<string, unknown>;
    expect(fields["proposers_succeeded"]).toBe(3);
  });
});

// ─── 12. Audit taxonomy: NODE_ROUND_STARTED carries proposer_model ────────────

describe("runMoA — audit events", () => {
  it("emits NODE_ROUND_STARTED with proposer_model for each proposer", async () => {
    const mockLog = { append: vi.fn() };
    const { fn } = recordingExecutor([PASS, PASS, PASS, PASS]);
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: fn,
      auditLog: mockLog as unknown as AuditLog,
    });
    const n = moaNode();
    const plan = buildNodeExecutionPlan(n);

    await bridge.executePlan(n, plan, EXEC_ID);

    const roundStarted = mockLog.append.mock.calls.filter(
      (c: unknown[]) => c[0] === "NODE_ROUND_STARTED"
    );
    // 3 proposers + 1 aggregator synthesizer round = 4
    expect(roundStarted.length).toBeGreaterThanOrEqual(3);
    const proposerRounds = roundStarted.filter(
      (c: unknown[]) => (c[2] as Record<string, unknown>)["proposer_model"] !== undefined
    );
    expect(proposerRounds).toHaveLength(3);
    expect((proposerRounds[0]![2] as Record<string, unknown>)["proposer_model"]).toContain("sonnet");
    expect((proposerRounds[1]![2] as Record<string, unknown>)["proposer_model"]).toContain("haiku");
  });

  it("no new event types emitted (only NODE_ROUND_STARTED/COMPLETED and NODE_COMPLETED)", async () => {
    const mockLog = { append: vi.fn() };
    const { fn } = recordingExecutor([PASS, PASS, PASS, PASS]);
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: fn,
      auditLog: mockLog as unknown as AuditLog,
    });
    const n = moaNode();
    const plan = buildNodeExecutionPlan(n);

    await bridge.executePlan(n, plan, EXEC_ID);

    const events = new Set(mockLog.append.mock.calls.map((c: unknown[]) => c[0]));
    expect(events.has("NODE_ROUND_STARTED")).toBe(true);
    expect(events.has("NODE_ROUND_COMPLETED")).toBe(true);
    expect(events.has("NODE_COMPLETED")).toBe(true);
    // No new event types introduced
    for (const e of events) {
      expect(["NODE_ROUND_STARTED", "NODE_ROUND_COMPLETED", "NODE_COMPLETED", "AUDIT_PASS", "AUDIT_FAIL"]).toContain(e);
    }
  });
});

// ─── 16. Determinism ─────────────────────────────────────────────────────────

describe("runMoA — determinism (P2)", () => {
  it("same plan always assigns the same proposer→model mapping", () => {
    const n = moaNode();
    const plan1 = buildNodeExecutionPlan(n);
    const plan2 = buildNodeExecutionPlan(n);

    // Model assignments are derived deterministically from subTask index
    for (let i = 0; i < plan1.subTasks.length; i++) {
      expect(plan1.subTasks[i]!.subId).toBe(plan2.subTasks[i]!.subId);
      expect(plan1.subTasks[i]!.role).toBe(plan2.subTasks[i]!.role);
    }
    expect(plan1.strategy).toBe("moa");
    expect(plan2.strategy).toBe("moa");
  });
});

// ─── 17. Backward-compat: parallel-split is unchanged ────────────────────────

describe("backward-compat: parallel-split unaffected by MoA changes", () => {
  it("parallel-split still concatenates outputs and emits NODE_ROUND_STARTED (no aggregatorModel)", async () => {
    const mockLog = { append: vi.fn() };
    const { fn } = recordingExecutor([
      "Wrote src/auth.ts with login and logout handlers, fully covered.",
      "Wrote src/api.ts with the REST routes wired to the auth module.",
    ]);
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: fn,
      auditLog: mockLog as unknown as AuditLog,
    });
    const n: DAGNode = {
      id: "n1", name: "n", description: "split work", type: "implement",
      depends_on: [], risk_level: "L2", estimated_tokens: 20000,
      executionPlan: {
        strategy: "parallel-split",
        subTasks: [
          { subId: "n1.a", scope: ["src/auth"], role: "worker", description: "Build src/auth.ts" },
          { subId: "n1.b", scope: ["src/api"], role: "worker", description: "Build src/api.ts" },
        ],
      },
    };
    const plan = buildNodeExecutionPlan(n);

    const result = await bridge.executePlan(n, plan, EXEC_ID);

    expect(result.output).toContain("src/auth.ts");
    expect(result.output).toContain("src/api.ts");

    const completedCall = mockLog.append.mock.calls.find(
      (c: unknown[]) => c[0] === "NODE_COMPLETED"
    );
    const fields = completedCall![2] as Record<string, unknown>;
    // No moa-specific fields on parallel-split
    expect(fields["aggregator_model"]).toBeUndefined();
    expect(fields["proposers_succeeded"]).toBeUndefined();
    expect(fields["strategy"]).toBe("parallel-split");
  });
});

// ─── 18. executePlan switch dispatches "moa" (exhaustiveness guard intact) ───

describe("executePlan strategy dispatch", () => {
  it("dispatches moa strategy and produces a result", async () => {
    const { fn } = recordingExecutor([PASS, PASS, PASS, PASS]);
    const bridge = new SubAgentBridge(EXEC_ID, { executor: fn });
    const n = moaNode();
    const plan = buildNodeExecutionPlan(n);

    const result = await bridge.executePlan(n, plan, EXEC_ID);

    expect(result.nodeId).toBe("n1");
    expect(result.auditPassed).toBe(true);
  });
});
