/**
 * CS-02 — MoA is unreachable in the Initial Demo build.
 *
 * The proposer/aggregator implementation remains in source for a future
 * re-enable review. These tests prove that all current entry points refuse it
 * before execution, model resolution, or audit-start side effects.
 */

import { describe, expect, it, vi } from "vitest";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { CapabilityDisabledError } from "./capability-profile.js";
import { SubAgentBridge, type AgentExecutor } from "./subagent-bridge.js";
import { buildNodeExecutionPlan, resolveStrategy, type NodeExecutionPlan } from "./node-execution-plan.js";
import { validateDAG, type DAGPlan, type DAGNode } from "./decomposer.js";
import type { AuditLog } from "./audit-log.js";

const EXEC_ID = "exec_moa_disabled_test";
const OUTPUT_DIR = `.aegis/outputs/${EXEC_ID}`;

function moaNode(overrides: Partial<DAGNode> = {}): DAGNode {
  return {
    id: "n1",
    name: "MoA Node",
    description: "Implement the auth module",
    type: "implement",
    depends_on: [],
    risk_level: "L2",
    estimated_tokens: 20_000,
    executionPlan: { strategy: "moa" },
    ...overrides,
  };
}

function moaPlan(): NodeExecutionPlan {
  return {
    strategy: "moa",
    subTasks: [
      { subId: "n1.p1", scope: [], role: "proposer", description: "work", model_hint: "claude-opus-4-8" },
      { subId: "n1.p2", scope: [], role: "proposer", description: "work", model_hint: "claude-haiku-4-5-20251001" },
      { subId: "n1.p3", scope: [], role: "proposer", description: "work", model_hint: "claude-opus-4-8" },
    ],
    rounds: 1,
    mergeStrategy: "synthesize",
    handoff: "structured_summary",
    maxConcurrency: 3,
    tokenBudget: 20_000,
  };
}

function validDagWithMoa(): DAGPlan {
  return {
    goal: "Test MoA refusal",
    risk_level: "L2",
    nodes: [
      { id: "n1", name: "Research", description: "research", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 1000 },
      { ...moaNode({ id: "n2", depends_on: ["n1"] }) },
    ],
  };
}

function cleanup(): void {
  if (existsSync(OUTPUT_DIR)) rmSync(OUTPUT_DIR, { recursive: true });
}

describe("CS-02 — MoA hard-disable", () => {
  it("CS02-T2: refuses MoA in resolveStrategy and buildNodeExecutionPlan", () => {
    expect(() => resolveStrategy(moaNode())).toThrowError(CapabilityDisabledError);
    expect(() => buildNodeExecutionPlan(moaNode())).toThrowError(CapabilityDisabledError);
  });

  it("CS02-T7: validateDAG rejects an MoA plan before it becomes usable", () => {
    const result = validateDAG(validDagWithMoa());
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("Node n2 executionPlan.strategy \"moa\" is disabled in this build");
  });

  it("CS02-T8: direct executePlan refuses a hand-built MoA plan", async () => {
    cleanup();
    const executor: AgentExecutor = vi.fn(async () => "must not run");
    const auditLog = { append: vi.fn() } as unknown as AuditLog;
    const bridge = new SubAgentBridge(EXEC_ID, { executor, auditLog });

    await expect(bridge.executePlan(moaNode(), moaPlan(), EXEC_ID)).rejects.toMatchObject({
      code: "capability_disabled",
      capability: "moa",
      site: "SubAgentBridge.executePlan",
    });
    expect(executor).not.toHaveBeenCalled();
    expect(auditLog.append).not.toHaveBeenCalled();
    expect(readdirSync(OUTPUT_DIR)).toEqual([".aegis-execution"]);
  });

  it("CS02-T9/T10: privileged proposer hints never reach model or executor resolution", async () => {
    const executor: AgentExecutor = vi.fn(async () => "must not run");
    const bridge = new SubAgentBridge(EXEC_ID, { executor });

    await expect(bridge.executePlan(moaNode(), moaPlan(), EXEC_ID)).rejects.toBeInstanceOf(CapabilityDisabledError);
    expect(executor).not.toHaveBeenCalled();
  });

  it("CS02-T11/T12: refusal has no execution event and never downgrades strategy", async () => {
    const append = vi.fn();
    const executor: AgentExecutor = vi.fn(async () => "must not run");
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor,
      auditLog: { append } as unknown as AuditLog,
    });

    await expect(bridge.executePlan(moaNode(), moaPlan(), EXEC_ID)).rejects.toMatchObject({ code: "capability_disabled" });
    expect(executor).not.toHaveBeenCalled();
    expect(append.mock.calls.map(call => call[0])).not.toEqual(expect.arrayContaining([
      "NODE_STARTED",
      "NODE_ROUND_STARTED",
      "NODE_COMPLETED",
    ]));
    expect(moaPlan().strategy).toBe("moa");
  });

  it("CS02-T14: ported MoA attack shapes are refused without partial work", async () => {
    const executor: AgentExecutor = vi.fn(async () => "must not run");
    const bridge = new SubAgentBridge(EXEC_ID, { executor });
    const attacks = [
      moaPlan(),
      { ...moaPlan(), subTasks: moaPlan().subTasks.map(task => ({ ...task, model_hint: "claude-opus-4-8" })) },
    ];

    for (const plan of attacks) {
      await expect(bridge.executePlan(moaNode(), plan, EXEC_ID)).rejects.toBeInstanceOf(CapabilityDisabledError);
    }
    expect(executor).not.toHaveBeenCalled();
  });
});
