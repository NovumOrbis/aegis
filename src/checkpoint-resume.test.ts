/**
 * Checkpoint & resume tests (design §14) — budget exhaustion checkpointing in
 * SubAgentBridge.executePlan and continuation via resumeFromCheckpoint.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, rmSync } from "fs";
import { SubAgentBridge, type AgentExecutor } from "./subagent-bridge.js";
import { CheckpointStore } from "./checkpoint-store.js";
import { buildNodeExecutionPlan } from "./node-execution-plan.js";
import type { DAGNode } from "./decomposer.js";
import type { AuditLog } from "./audit-log.js";

const EXEC_ID = "exec_cp_resume";
const OUTPUT_DIR = ".aegis/outputs/exec_cp_resume";
const CHECKPOINT_DIR = ".aegis/checkpoints-resume-test";

function cleanup() {
  if (existsSync(OUTPUT_DIR)) rmSync(OUTPUT_DIR, { recursive: true });
  if (existsSync(CHECKPOINT_DIR)) rmSync(CHECKPOINT_DIR, { recursive: true });
}
beforeEach(cleanup);
afterEach(cleanup);

const PASS = "Reviewed src/auth.ts thoroughly. Finding: no issues found, all tests pass. This is sufficiently long to clear the static audit length gate easily.";

function repeatingExecutor(output = PASS): AgentExecutor {
  return async () => output;
}

function node(overrides: Partial<DAGNode> = {}): DAGNode {
  return {
    id: "n1",
    name: "Node",
    description: "do the work",
    type: "research",
    depends_on: [],
    risk_level: "L2",
    estimated_tokens: 5,
    ...overrides,
  };
}

describe("executePlan — checkpoint on budget exhaustion", () => {
  it("saves a checkpoint and logs CHECKPOINT_SAVED when sequential-pipeline runs out of budget", async () => {
    const mockLog = { append: vi.fn() };
    const checkpointStore = new CheckpointStore(CHECKPOINT_DIR);
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: repeatingExecutor(),
      auditLog: mockLog as unknown as AuditLog,
      checkpointStore,
    });
    const n = node({ executionPlan: { strategy: "sequential-pipeline", rounds: 3 } });
    const plan = buildNodeExecutionPlan(n);

    await bridge.executePlan(n, plan, EXEC_ID);

    const events = mockLog.append.mock.calls.map((c: unknown[]) => c[0] as string);
    expect(events).toContain("CHECKPOINT_SAVED");

    const cp = checkpointStore.loadCheckpoint(EXEC_ID, "n1");
    expect(cp).not.toBeNull();
    expect(cp!.reason).toBe("budget_exhausted");
    expect(cp!.completedRounds.length).toBeGreaterThanOrEqual(1);
    expect(cp!.pendingSubAgents.length).toBeGreaterThanOrEqual(1);
  });

  it("saves a checkpoint when debate runs out of budget", async () => {
    const checkpointStore = new CheckpointStore(CHECKPOINT_DIR);
    const bridge = new SubAgentBridge(EXEC_ID, { executor: repeatingExecutor(), checkpointStore });
    const n = node({ type: "review", risk_level: "L4", estimated_tokens: 5 });
    const plan = buildNodeExecutionPlan(n); // resolves to debate

    await bridge.executePlan(n, plan, EXEC_ID);

    const cp = checkpointStore.loadCheckpoint(EXEC_ID, "n1");
    expect(cp).not.toBeNull();
    expect(cp!.strategy).toBe("debate");
  });

  it("still merges and audits the completed rounds (§12 behavior unchanged)", async () => {
    const checkpointStore = new CheckpointStore(CHECKPOINT_DIR);
    const bridge = new SubAgentBridge(EXEC_ID, { executor: repeatingExecutor(), checkpointStore });
    const n = node({ executionPlan: { strategy: "sequential-pipeline", rounds: 3 } });
    const plan = buildNodeExecutionPlan(n);

    const result = await bridge.executePlan(n, plan, EXEC_ID);

    expect(result.auditPassed).toBe(true);
    expect(result.output.length).toBeGreaterThan(0);
  });
});

describe("resumeFromCheckpoint", () => {
  it("continues from the checkpoint's nextRound and deletes the checkpoint on completion", async () => {
    const checkpointStore = new CheckpointStore(CHECKPOINT_DIR);
    const mockLog = { append: vi.fn() };
    const promptsSeen: string[] = [];
    const fn: AgentExecutor = async (prompt) => {
      promptsSeen.push(prompt);
      return PASS;
    };
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: fn,
      auditLog: mockLog as unknown as AuditLog,
      checkpointStore,
    });

    checkpointStore.saveCheckpoint({
      version: 1,
      nodeId: "n1",
      executionId: EXEC_ID,
      strategy: "sequential-pipeline",
      completedRounds: [
        { round: 1, role: "drafter", output: "draft text", tokensUsed: 5, completedAt: new Date().toISOString() },
      ],
      completedSubAgents: [],
      nextRound: 2,
      pendingSubAgents: [
        { subId: "n1.r2", scope: [], role: "reviser", description: "revise it" },
      ],
      tokensBudget: 5,
      tokensUsed: 5,
      savedAt: new Date().toISOString(),
      reason: "budget_exhausted",
    });

    const cp = checkpointStore.loadCheckpoint(EXEC_ID, "n1")!;
    const result = await bridge.resumeFromCheckpoint(cp, 1000);

    expect(result.completed).toBe(true);
    expect(result.output).toBe(PASS);
    expect(promptsSeen.some((p) => p.includes("draft text"))).toBe(true);
    expect(checkpointStore.loadCheckpoint(EXEC_ID, "n1")).toBeNull();

    const events = mockLog.append.mock.calls.map((c: unknown[]) => c[0] as string);
    expect(events).toContain("CHECKPOINT_RESUMED");
  });

  it("saves a new checkpoint when the additional budget still isn't enough", async () => {
    const checkpointStore = new CheckpointStore(CHECKPOINT_DIR);
    const bridge = new SubAgentBridge(EXEC_ID, { executor: repeatingExecutor(), checkpointStore });

    checkpointStore.saveCheckpoint({
      version: 1,
      nodeId: "n1",
      executionId: EXEC_ID,
      strategy: "sequential-pipeline",
      completedRounds: [
        { round: 1, role: "drafter", output: "draft text", tokensUsed: 100, completedAt: new Date().toISOString() },
      ],
      completedSubAgents: [],
      nextRound: 2,
      pendingSubAgents: [
        { subId: "n1.r2", scope: [], role: "reviser", description: "revise it" },
        { subId: "n1.r3", scope: [], role: "reviser", description: "revise it again" },
      ],
      tokensBudget: 100,
      tokensUsed: 100,
      savedAt: new Date().toISOString(),
      reason: "budget_exhausted",
    });

    const cp = checkpointStore.loadCheckpoint(EXEC_ID, "n1")!;
    // Tiny additional budget — enough for one more round, not both.
    const result = await bridge.resumeFromCheckpoint(cp, 1);

    expect(result.completed).toBe(false);
    expect(result.checkpointPath).toBeDefined();

    const reCheckpoint = checkpointStore.loadCheckpoint(EXEC_ID, "n1");
    expect(reCheckpoint).not.toBeNull();
    expect(reCheckpoint!.pendingSubAgents.length).toBeGreaterThanOrEqual(1);
  });

  it("hands the prior round's output forward as context for the next round", async () => {
    const checkpointStore = new CheckpointStore(CHECKPOINT_DIR);
    const seenPrompts: string[] = [];
    const fn: AgentExecutor = async (prompt) => {
      seenPrompts.push(prompt);
      return PASS;
    };
    const bridge = new SubAgentBridge(EXEC_ID, { executor: fn, checkpointStore });

    checkpointStore.saveCheckpoint({
      version: 1,
      nodeId: "n1",
      executionId: EXEC_ID,
      strategy: "debate",
      completedRounds: [
        { round: 1, role: "defender", output: "the initial proposal", tokensUsed: 5, completedAt: new Date().toISOString() },
      ],
      completedSubAgents: [],
      nextRound: 2,
      pendingSubAgents: [
        { subId: "n1.r2", scope: [], role: "critic", description: "critique the proposal" },
      ],
      tokensBudget: 5,
      tokensUsed: 5,
      savedAt: new Date().toISOString(),
      reason: "budget_exhausted",
    });

    const cp = checkpointStore.loadCheckpoint(EXEC_ID, "n1")!;
    await bridge.resumeFromCheckpoint(cp, 1000);

    expect(seenPrompts[0]).toContain("the initial proposal");
    expect(seenPrompts[0]).toContain("critic");
  });
});
