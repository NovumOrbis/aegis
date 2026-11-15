/**
 * Checkpoint & resume tests (design §14).
 *
 * Checkpoint consumption is unreachable in the Initial Demo build. Fresh-run
 * checkpoint writing was tied to the removed multi-worker strategies.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, rmSync } from "fs";
import { CapabilityDisabledError } from "./capability-profile.js";
import { SubAgentBridge, type AgentExecutor } from "./subagent-bridge.js";
import { CheckpointStore, type NodeCheckpoint } from "./checkpoint-store.js";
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
