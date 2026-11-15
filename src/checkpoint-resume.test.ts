/**
 * Checkpoint & resume tests (design §14).
 *
 * Fresh-run checkpoint writing remains enabled. Checkpoint consumption is
 * unreachable in the Initial Demo build.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, rmSync } from "fs";
import { CapabilityDisabledError } from "./capability-profile.js";
import { SubAgentBridge, type AgentExecutor } from "./subagent-bridge.js";
import { CheckpointStore, type NodeCheckpoint } from "./checkpoint-store.js";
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

function validCheckpoint(): NodeCheckpoint {
  return {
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
  };
}

describe("executePlan — checkpoint on budget exhaustion", () => {
  it("CS09-T13: saves a checkpoint and logs CHECKPOINT_SAVED when sequential-pipeline runs out of budget", async () => {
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

  it("CS09-T13: checkpoint writing remains enabled for debate budget exhaustion", async () => {
    const checkpointStore = new CheckpointStore(CHECKPOINT_DIR);
    const bridge = new SubAgentBridge(EXEC_ID, { executor: repeatingExecutor(), checkpointStore });
    // A1: debate is no longer implied by an L3+ review; annotate it explicitly.
    const n = node({ type: "review", risk_level: "L4", estimated_tokens: 5, executionPlan: { strategy: "debate" } });
    const plan = buildNodeExecutionPlan(n);

    await bridge.executePlan(n, plan, EXEC_ID);

    expect(checkpointStore.loadCheckpoint(EXEC_ID, "n1")?.strategy).toBe("debate");
  });

  it("CS09-T13: fresh execution still merges and audits completed rounds", async () => {
    const checkpointStore = new CheckpointStore(CHECKPOINT_DIR);
    const bridge = new SubAgentBridge(EXEC_ID, { executor: repeatingExecutor(), checkpointStore });
    const n = node({ executionPlan: { strategy: "sequential-pipeline", rounds: 3 } });
    const result = await bridge.executePlan(n, buildNodeExecutionPlan(n), EXEC_ID);

    expect(result.auditPassed).toBe(true);
    expect(result.output.length).toBeGreaterThan(0);
  });
});

describe("resumeFromCheckpoint — CS-09 hard-disable", () => {
  it("CS09-T6/T7/T16: the capability gate is first and reads no hostile checkpoint fields", async () => {
    const executor: AgentExecutor = vi.fn(async () => "must not run");
    const append = vi.fn();
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor,
      auditLog: { append } as unknown as AuditLog,
    });
    const hostile = new Proxy({}, {
      get() {
        throw new Error("checkpoint content was consumed");
      },
    }) as NodeCheckpoint;

    await expect(bridge.resumeFromCheckpoint(hostile, 1000)).rejects.toMatchObject({
      code: "capability_disabled",
      capability: "checkpointResume",
      site: "SubAgentBridge.resumeFromCheckpoint",
    });
    expect(executor).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });

  it("CS09-T8/T9/T10/T11/T12/T15: a genuine checkpoint is still refused without side effects", async () => {
    const checkpointStore = new CheckpointStore(CHECKPOINT_DIR);
    checkpointStore.saveCheckpoint(validCheckpoint());
    const before = checkpointStore.loadCheckpoint(EXEC_ID, "n1");
    const executor: AgentExecutor = vi.fn(async () => "must not run");
    const append = vi.fn();
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor,
      auditLog: { append } as unknown as AuditLog,
      checkpointStore,
    });

    await expect(bridge.resumeFromCheckpoint(before!, 1000)).rejects.toBeInstanceOf(CapabilityDisabledError);
    expect(executor).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
    expect(checkpointStore.loadCheckpoint(EXEC_ID, "n1")).toEqual(before);
  });

  it("CS09-T6: no checkpoint-derived strategy or authority reaches resume", async () => {
    const bridge = new SubAgentBridge(EXEC_ID, { executor: repeatingExecutor() });
    const checkpoint = { ...validCheckpoint(), strategy: "moa" as const, tokensBudget: Number.MAX_SAFE_INTEGER };

    await expect(bridge.resumeFromCheckpoint(checkpoint, 1)).rejects.toMatchObject({
      code: "capability_disabled",
      capability: "checkpointResume",
    });
  });
});
