import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { CheckpointStore, type NodeCheckpoint } from "./checkpoint-store.js";

const BASE_DIR = ".aegis/checkpoints-test";
const EXEC_ID = "exec_cp_test";

function cleanup() {
  if (existsSync(BASE_DIR)) rmSync(BASE_DIR, { recursive: true });
}
beforeEach(cleanup);
afterEach(cleanup);

function checkpoint(overrides: Partial<NodeCheckpoint> = {}): NodeCheckpoint {
  return {
    version: 1,
    nodeId: "n1",
    executionId: EXEC_ID,
    strategy: "sequential-pipeline",
    completedRounds: [
      { round: 1, role: "drafter", output: "draft output", tokensUsed: 500, completedAt: "2026-06-01T00:00:00.000Z" },
    ],
    completedSubAgents: [],
    nextRound: 2,
    pendingSubAgents: [{ subId: "n1.r2", scope: [], role: "reviser", description: "revise it" }],
    tokensBudget: 1000,
    tokensUsed: 500,
    savedAt: new Date().toISOString(),
    reason: "budget_exhausted",
    ...overrides,
  };
}

describe("CheckpointStore", () => {
  it("saves and loads a checkpoint round-trip", () => {
    const store = new CheckpointStore(BASE_DIR);
    const cp = checkpoint();
    store.saveCheckpoint(cp);
    const loaded = store.loadCheckpoint(EXEC_ID, "n1");
    expect(loaded).toEqual(cp);
  });

  it("loadCheckpoint returns null when no checkpoint exists", () => {
    const store = new CheckpointStore(BASE_DIR);
    expect(store.loadCheckpoint(EXEC_ID, "ghost")).toBeNull();
  });

  it("listCheckpoints returns all checkpoints for an execution", () => {
    const store = new CheckpointStore(BASE_DIR);
    store.saveCheckpoint(checkpoint({ nodeId: "n1" }));
    store.saveCheckpoint(checkpoint({ nodeId: "n2" }));
    const all = store.listCheckpoints(EXEC_ID);
    expect(all).toHaveLength(2);
    expect(all.map((c) => c.nodeId).sort()).toEqual(["n1", "n2"]);
  });

  it("listCheckpoints returns an empty array when the execution has no directory", () => {
    const store = new CheckpointStore(BASE_DIR);
    expect(store.listCheckpoints("no-such-exec")).toEqual([]);
  });

  it("deleteCheckpoint removes the file", () => {
    const store = new CheckpointStore(BASE_DIR);
    store.saveCheckpoint(checkpoint());
    store.deleteCheckpoint(EXEC_ID, "n1");
    expect(store.loadCheckpoint(EXEC_ID, "n1")).toBeNull();
  });

  it("deleteCheckpoint on a nonexistent checkpoint does not throw", () => {
    const store = new CheckpointStore(BASE_DIR);
    expect(() => store.deleteCheckpoint(EXEC_ID, "ghost")).not.toThrow();
  });

  it("saveCheckpoint creates nested directories as needed", () => {
    const store = new CheckpointStore(BASE_DIR);
    expect(existsSync(join(BASE_DIR, EXEC_ID))).toBe(false);
    store.saveCheckpoint(checkpoint());
    expect(existsSync(join(BASE_DIR, EXEC_ID, "n1.json"))).toBe(true);
  });

  it("scopes checkpoints by executionId — no collision across executions", () => {
    const store = new CheckpointStore(BASE_DIR);
    store.saveCheckpoint(checkpoint({ executionId: "exec_a", nodeId: "n1", tokensUsed: 111 }));
    store.saveCheckpoint(checkpoint({ executionId: "exec_b", nodeId: "n1", tokensUsed: 222 }));
    expect(store.loadCheckpoint("exec_a", "n1")?.tokensUsed).toBe(111);
    expect(store.loadCheckpoint("exec_b", "n1")?.tokensUsed).toBe(222);
  });

  it("isStale is false for a checkpoint saved moments ago", () => {
    const store = new CheckpointStore(BASE_DIR);
    expect(store.isStale(checkpoint({ savedAt: new Date().toISOString() }))).toBe(false);
  });

  it("isStale is true for a checkpoint older than the default 7 days", () => {
    const store = new CheckpointStore(BASE_DIR);
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    expect(store.isStale(checkpoint({ savedAt: eightDaysAgo }))).toBe(true);
  });

  it("isStale honors a custom staleDays threshold", () => {
    const store = new CheckpointStore(BASE_DIR);
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    expect(store.isStale(checkpoint({ savedAt: twoDaysAgo }), 1)).toBe(true);
    expect(store.isStale(checkpoint({ savedAt: twoDaysAgo }), 3)).toBe(false);
  });

  it("loadCheckpoint throws on an unsupported checkpoint version", () => {
    const store = new CheckpointStore(BASE_DIR);
    const dir = join(BASE_DIR, EXEC_ID);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "n1.json"), JSON.stringify({ ...checkpoint(), version: 2 }));
    expect(() => store.loadCheckpoint(EXEC_ID, "n1")).toThrow(/unsupported version/);
  });

  it("pathFor returns the expected namespaced path", () => {
    const store = new CheckpointStore(BASE_DIR);
    expect(store.pathFor(EXEC_ID, "n1")).toBe(join(BASE_DIR, EXEC_ID, "n1.json"));
  });
});
