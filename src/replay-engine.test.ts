import { describe, it, expect } from "vitest";
import { ReplayEngine, dryRun, type ExecutionSnapshot } from "./replay-engine.js";
import type { AuditLog, AuditEvent } from "./audit-log.js";

function makeMockLog(events: AuditEvent[]): AuditLog {
  return {
    append: () => events[0]!,
    read: (execId?: string) => execId ? events.filter(e => e.execution_id === execId) : events,
    readFileSync: () => [],
    listExecutions: () => ["exec_123"],
    verify: () => ({ valid: true }),
  } as unknown as AuditLog;
}

describe("ReplayEngine.replay", () => {
  it("reconstructs execution from audit log", () => {
    const events: AuditEvent[] = [
      {
        ts: "2026-01-01T10:00:00Z",
        event: "PLAN_CREATED",
        execution_id: "exec_123",
        hmac: "h1",
        seq: 1,
        goal: "test task",
        risk_level: "L1",
        node_count: 2,
        nodes: ["n1", "n2"],
      },
      {
        ts: "2026-01-01T10:00:05Z",
        event: "NODE_STARTED",
        execution_id: "exec_123",
        hmac: "h2",
        seq: 2,
        node_id: "n1",
      },
      {
        ts: "2026-01-01T10:00:10Z",
        event: "NODE_COMPLETED",
        execution_id: "exec_123",
        hmac: "h3",
        seq: 3,
        node_id: "n1",
        tokens_used: 500,
        duration_seconds: 5,
      },
      {
        ts: "2026-01-01T10:01:00Z",
        event: "EXECUTION_COMPLETED",
        execution_id: "exec_123",
        hmac: "h4",
        seq: 4,
        total_tokens: 500,
      },
    ];

    const log = makeMockLog(events);
    const engine = new ReplayEngine(log);
    const snapshot = engine.replay("exec_123");

    expect(snapshot.executionId).toBe("exec_123");
    expect(snapshot.plan.goal).toBe("test task");
    expect(snapshot.plan.node_count).toBe(2);
    expect(snapshot.totalTokens).toBe(500);
    expect(snapshot.nodeStates.has("n1")).toBe(true);
    expect(snapshot.nodeStates.get("n1")?.state).toBe("COMPLETED");
  });

  it("handles NODE_FAILED events", () => {
    const events: AuditEvent[] = [
      {
        ts: "2026-01-01T10:00:00Z",
        event: "PLAN_CREATED",
        execution_id: "exec_123",
        hmac: "h1",
        seq: 1,
        goal: "test",
        risk_level: "L1",
        node_count: 1,
        nodes: ["n1"],
      },
      {
        ts: "2026-01-01T10:00:05Z",
        event: "NODE_STARTED",
        execution_id: "exec_123",
        hmac: "h2",
        seq: 2,
        node_id: "n1",
      },
      {
        ts: "2026-01-01T10:00:10Z",
        event: "NODE_FAILED",
        execution_id: "exec_123",
        hmac: "h3",
        seq: 3,
        node_id: "n1",
        error: "Agent crashed",
      },
    ];
    const log = makeMockLog(events);
    const engine = new ReplayEngine(log);
    const snapshot = engine.replay("exec_123");
    expect(snapshot.nodeStates.get("n1")?.state).toBe("FAILED");
    expect(snapshot.nodeStates.get("n1")?.error).toBe("Agent crashed");
  });

  it("handles NODE_BLOCKED and NODE_TIMEOUT", () => {
    const events: AuditEvent[] = [
      {
        ts: "2026-01-01T10:00:00Z",
        event: "PLAN_CREATED",
        execution_id: "exec_123",
        hmac: "h1",
        seq: 1,
        goal: "test",
        risk_level: "L1",
        node_count: 2,
        nodes: ["n1", "n2"],
      },
      {
        ts: "2026-01-01T10:00:05Z",
        event: "NODE_BLOCKED",
        execution_id: "exec_123",
        hmac: "h2",
        seq: 2,
        node_id: "n2",
      },
      {
        ts: "2026-01-01T10:00:10Z",
        event: "NODE_TIMEOUT",
        execution_id: "exec_123",
        hmac: "h3",
        seq: 3,
        node_id: "n1",
      },
    ];
    const log = makeMockLog(events);
    const engine = new ReplayEngine(log);
    const snapshot = engine.replay("exec_123");
    expect(snapshot.nodeStates.get("n1")?.state).toBe("TIMED_OUT");
    expect(snapshot.nodeStates.get("n2")?.state).toBe("BLOCKED");
  });

  it("computes duration between first and last event", () => {
    const events: AuditEvent[] = [
      { ts: "2026-01-01T10:00:00Z", event: "PLAN_CREATED", execution_id: "exec_123", hmac: "h1", seq: 1, goal: "", risk_level: "L1", node_count: 0, nodes: [] },
      { ts: "2026-01-01T10:05:00Z", event: "EXECUTION_COMPLETED", execution_id: "exec_123", hmac: "h2", seq: 2 },
    ];
    const log = makeMockLog(events);
    const engine = new ReplayEngine(log);
    const snapshot = engine.replay("exec_123");
    expect(snapshot.durationSeconds).toBe(300);
  });
});

describe("ReplayEngine.diff", () => {
  function makeEvents(execId: string, n1State: string, n2State: string, tokens: number): AuditEvent[] {
    const events: AuditEvent[] = [
      {
        ts: "2026-01-01T10:00:00Z",
        event: "PLAN_CREATED",
        execution_id: execId,
        hmac: "h1",
        seq: 1,
        goal: "test",
        risk_level: "L1",
        node_count: 2,
        nodes: ["n1", "n2"],
      },
    ];
    if (n1State === "COMPLETED") {
      events.push({
        ts: "2026-01-01T10:00:05Z",
        event: "NODE_COMPLETED",
        execution_id: execId,
        hmac: "h2",
        seq: 2,
        node_id: "n1",
        tokens_used: tokens,
      });
    } else if (n1State === "FAILED") {
      events.push({
        ts: "2026-01-01T10:00:05Z",
        event: "NODE_FAILED",
        execution_id: execId,
        hmac: "h2",
        seq: 2,
        node_id: "n1",
        error: "failed",
      });
    }
    if (n2State === "COMPLETED") {
      events.push({
        ts: "2026-01-01T10:00:10Z",
        event: "NODE_COMPLETED",
        execution_id: execId,
        hmac: "h3",
        seq: 3,
        node_id: "n2",
        tokens_used: tokens,
      });
    }
    return events;
  }

  it("identifies common nodes", () => {
    const logA = makeMockLog(makeEvents("execA", "COMPLETED", "COMPLETED", 500));
    const logB = makeMockLog(makeEvents("execB", "COMPLETED", "COMPLETED", 500));

    const mockCombined = {
      read: (execId?: string) => {
        if (execId === "execA") return makeEvents("execA", "COMPLETED", "COMPLETED", 500);
        if (execId === "execB") return makeEvents("execB", "COMPLETED", "COMPLETED", 500);
        return [];
      },
    } as unknown as AuditLog;

    const engine = new ReplayEngine(mockCombined);
    const diff = engine.diff("execA", "execB");
    expect(diff.commonNodes).toContain("n1");
    expect(diff.commonNodes).toContain("n2");
  });

  it("detects state changes", () => {
    const mockCombined = {
      read: (execId?: string) => {
        if (execId === "execA") return makeEvents("execA", "COMPLETED", "COMPLETED", 500);
        if (execId === "execB") return makeEvents("execB", "FAILED", "COMPLETED", 600);
        return [];
      },
    } as unknown as AuditLog;

    const engine = new ReplayEngine(mockCombined);
    const diff = engine.diff("execA", "execB");
    expect(diff.stateChanges.some(sc => sc.nodeId === "n1" && sc.stateA === "COMPLETED" && sc.stateB === "FAILED")).toBe(true);
  });

  it("computes token difference", () => {
    const mockCombined = {
      read: (execId?: string) => {
        if (execId === "execA") return makeEvents("execA", "COMPLETED", "COMPLETED", 500);
        if (execId === "execB") return makeEvents("execB", "COMPLETED", "COMPLETED", 600);
        return [];
      },
    } as unknown as AuditLog;

    const engine = new ReplayEngine(mockCombined);
    const diff = engine.diff("execA", "execB");
    expect(diff.tokenDifference).toBe(200); // execB 1200 - execA 1000
  });
});

describe("dryRun", () => {
  it("computes topological order", () => {
    const deps = new Map([["n1", []], ["n2", ["n1"]], ["n3", ["n1"]]]);
    const tokens = new Map([["n1", 1000], ["n2", 2000], ["n3", 1500]]);
    const result = dryRun(["n1", "n2", "n3"], deps, tokens);
    expect(result.topologicalOrder[0]).toBe("n1");
    expect(result.topologicalOrder.slice(1)).toContain("n2");
    expect(result.topologicalOrder.slice(1)).toContain("n3");
  });

  it("detects cycles", () => {
    const deps = new Map([["n1", ["n2"]], ["n2", ["n1"]]]);
    const tokens = new Map([["n1", 1000], ["n2", 1000]]);
    const result = dryRun(["n1", "n2"], deps, tokens);
    expect(result.planValid).toBe(false);
    expect(result.potentialIssues.some(i => i.includes("Cycle"))).toBe(true);
  });

  it("estimates total tokens", () => {
    const deps = new Map([["n1", []], ["n2", ["n1"]]]);
    const tokens = new Map([["n1", 1000], ["n2", 2000]]);
    const result = dryRun(["n1", "n2"], deps, tokens);
    expect(result.estimatedTokens).toBe(3000);
  });

  it("estimates duration", () => {
    const deps = new Map([["n1", []]]);
    const tokens = new Map([["n1", 5000]]);
    const result = dryRun(["n1"], deps, tokens);
    // 5000 / 500 = 10, so ~10 seconds
    expect(result.estimatedDurationSeconds).toBeGreaterThanOrEqual(10);
  });
});
