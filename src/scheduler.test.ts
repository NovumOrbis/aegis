import { describe, it, expect, vi } from "vitest";
import { Scheduler, type SchedulerOptions } from "./scheduler.js";
import type { PolicyDecision, NodePolicy } from "./policy-gate.js";

// 5-node DAG:  n1, n2 (parallel roots) → n3 → n4; n5 depends on n3
//
//  n1 ─┐
//       ├─ n3 ─── n4
//  n2 ─┘    └─── n5

const NODES = [
  { id: "n1", depends_on: [] },
  { id: "n2", depends_on: [] },
  { id: "n3", depends_on: ["n1", "n2"] },
  { id: "n4", depends_on: ["n3"] },
  { id: "n5", depends_on: ["n3"] },
];

function makeScheduler(opts?: SchedulerOptions) {
  return new Scheduler(NODES, opts);
}

// ─── constructor guards (RES-1) ──────────────────────────────────────────────

describe("Scheduler constructor — maxConcurrency guard", () => {
  it("throws on maxConcurrency = 0 (would deadlock)", () => {
    expect(() => makeScheduler({ maxConcurrency: 0 })).toThrow(/maxConcurrency must be an integer >= 1/);
  });

  it("throws on negative maxConcurrency", () => {
    expect(() => makeScheduler({ maxConcurrency: -1 })).toThrow(/maxConcurrency/);
  });

  it("throws on non-integer maxConcurrency", () => {
    expect(() => makeScheduler({ maxConcurrency: 2.5 })).toThrow(/maxConcurrency/);
  });

  it("accepts maxConcurrency = 1 (serial execution)", () => {
    expect(() => makeScheduler({ maxConcurrency: 1 })).not.toThrow();
  });

  it("defaults to 3 when unset", () => {
    const s = makeScheduler();
    // Two parallel roots ready under default concurrency of 3.
    expect(s.getReadyNodes().length).toBe(2);
  });
});

// ─── topologicalOrder ────────────────────────────────────────────────────────

describe("topologicalOrder", () => {
  it("roots come before their dependents", () => {
    const order = makeScheduler().topologicalOrder();
    expect(order.indexOf("n1")).toBeLessThan(order.indexOf("n3"));
    expect(order.indexOf("n2")).toBeLessThan(order.indexOf("n3"));
    expect(order.indexOf("n3")).toBeLessThan(order.indexOf("n4"));
    expect(order.indexOf("n3")).toBeLessThan(order.indexOf("n5"));
  });

  it("returns all 5 nodes", () => {
    expect(makeScheduler().topologicalOrder()).toHaveLength(5);
  });

  it("throws on cycle", () => {
    const cyclic = new Scheduler([
      { id: "a", depends_on: ["b"] },
      { id: "b", depends_on: ["a"] },
    ]);
    expect(() => cyclic.topologicalOrder()).toThrow("Cycle");
  });

  it("is deterministic across calls", () => {
    const s = makeScheduler();
    expect(s.topologicalOrder()).toEqual(s.topologicalOrder());
  });
});

// ─── getReadyNodes ────────────────────────────────────────────────────────────

describe("getReadyNodes", () => {
  it("initially returns the two root nodes", () => {
    const ready = makeScheduler().getReadyNodes();
    expect(ready).toHaveLength(2);
    expect(ready).toContain("n1");
    expect(ready).toContain("n2");
  });

  it("respects maxConcurrency", () => {
    const s = makeScheduler({ maxConcurrency: 1 });
    const ready = s.getReadyNodes();
    expect(ready).toHaveLength(1);
  });

  it("returns empty when slot limit reached", () => {
    const s = makeScheduler({ maxConcurrency: 2 });
    s.markStarted("n1");
    s.markStarted("n2");
    expect(s.getReadyNodes()).toHaveLength(0);
  });

  it("unlocks n3 after n1 and n2 complete", () => {
    const s = makeScheduler();
    s.markStarted("n1"); s.markCompleted("n1");
    s.markStarted("n2"); s.markCompleted("n2");
    const ready = s.getReadyNodes();
    expect(ready).toContain("n3");
  });

  it("does not unlock n3 after only n1 completes", () => {
    const s = makeScheduler();
    s.markStarted("n1"); s.markCompleted("n1");
    expect(s.getReadyNodes().includes("n3")).toBe(false);
  });
});

// ─── State transitions ────────────────────────────────────────────────────────

describe("markStarted / markCompleted / markFailed", () => {
  it("markStarted sets state to RUNNING", () => {
    const s = makeScheduler();
    s.markStarted("n1");
    expect(s.getNodeState("n1")).toBe("RUNNING");
  });

  it("markCompleted sets state to COMPLETED", () => {
    const s = makeScheduler();
    s.markStarted("n1");
    s.markCompleted("n1");
    expect(s.getNodeState("n1")).toBe("COMPLETED");
  });

  it("markFailed sets state to FAILED", () => {
    const s = makeScheduler();
    s.markStarted("n1");
    s.markFailed("n1", "boom");
    expect(s.getNodeState("n1")).toBe("FAILED");
  });

  it("throws on unknown node ID", () => {
    const s = makeScheduler();
    expect(() => s.markStarted("ghost")).toThrow("Unknown node");
  });
});

// ─── BLOCKED propagation ──────────────────────────────────────────────────────

describe("BLOCKED propagation", () => {
  it("marks n3 BLOCKED when n1 fails (n2 still pending)", () => {
    const s = makeScheduler();
    s.markStarted("n1");
    s.markFailed("n1", "error");
    expect(s.getNodeState("n3")).toBe("BLOCKED");
  });

  it("cascades: n4 and n5 become BLOCKED when n3 is BLOCKED", () => {
    const s = makeScheduler();
    s.markStarted("n1"); s.markFailed("n1", "error");
    expect(s.getNodeState("n3")).toBe("BLOCKED");
    expect(s.getNodeState("n4")).toBe("BLOCKED");
    expect(s.getNodeState("n5")).toBe("BLOCKED");
  });

  it("n2 stays PENDING (not blocked) when n1 fails", () => {
    const s = makeScheduler();
    s.markStarted("n1"); s.markFailed("n1", "error");
    expect(s.getNodeState("n2")).toBe("PENDING");
  });
});

// ─── Timeout handling ─────────────────────────────────────────────────────────

describe("getStalledNodes / handleStalled", () => {
  it("getStalledNodes returns empty when no nodes started", () => {
    const s = makeScheduler({ timeoutMs: 1 });
    expect(s.getStalledNodes()).toHaveLength(0);
  });

  it("detects stalled node after timeout elapses", async () => {
    const s = makeScheduler({ timeoutMs: 10 });
    s.markStarted("n1");
    await new Promise(r => setTimeout(r, 20));
    expect(s.getStalledNodes()).toContain("n1");
  });

  it("handleStalled with abort → TIMED_OUT", () => {
    const s = makeScheduler({ onTimeout: "abort" });
    s.markStarted("n1");
    const newState = s.handleStalled("n1");
    expect(newState).toBe("TIMED_OUT");
    expect(s.getNodeState("n1")).toBe("TIMED_OUT");
  });

  it("handleStalled with skip → TIMED_OUT", () => {
    const s = makeScheduler({ onTimeout: "skip" });
    s.markStarted("n1");
    expect(s.handleStalled("n1")).toBe("TIMED_OUT");
  });

  it("handleStalled with retry → back to PENDING", () => {
    const s = makeScheduler({ onTimeout: "retry" });
    s.markStarted("n1");
    const newState = s.handleStalled("n1");
    expect(newState).toBe("PENDING");
    expect(s.getNodeState("n1")).toBe("PENDING");
  });

  it("TIMED_OUT node causes downstream BLOCKED", () => {
    const s = makeScheduler({ onTimeout: "abort" });
    s.markStarted("n1"); s.markCompleted("n1");
    s.markStarted("n2"); s.handleStalled("n2");
    // n2 is TIMED_OUT, so n3 should be BLOCKED
    expect(s.getNodeState("n2")).toBe("TIMED_OUT");
    expect(s.getNodeState("n3")).toBe("BLOCKED");
  });
});

// ─── isComplete / getStatus ───────────────────────────────────────────────────

describe("isComplete / getStatus", () => {
  it("not complete initially", () => {
    expect(makeScheduler().isComplete()).toBe(false);
  });

  it("complete when all nodes are in terminal states", () => {
    const s = makeScheduler();
    s.markStarted("n1"); s.markCompleted("n1");
    s.markStarted("n2"); s.markCompleted("n2");
    s.markStarted("n3"); s.markCompleted("n3");
    s.markStarted("n4"); s.markCompleted("n4");
    s.markStarted("n5"); s.markCompleted("n5");
    expect(s.isComplete()).toBe(true);
  });

  it("complete when some nodes are BLOCKED (terminal state)", () => {
    const s = makeScheduler();
    s.markStarted("n1"); s.markFailed("n1", "err");
    s.markStarted("n2"); s.markCompleted("n2");
    // n3, n4, n5 are now BLOCKED
    expect(s.isComplete()).toBe(true);
  });

  it("getStatus correctly categorises nodes", () => {
    const s = makeScheduler();
    s.markStarted("n1"); s.markCompleted("n1");
    s.markStarted("n2");
    const status = s.getStatus();
    expect(status.completed).toContain("n1");
    expect(status.running).toContain("n2");
    expect(status.pending).toContain("n3");
  });
});

// ─── Audit log integration ────────────────────────────────────────────────────

describe("audit log integration", () => {
  it("calls auditLog.append for NODE_STARTED and NODE_COMPLETED", () => {
    const mockLog = { append: vi.fn() };
    const s = new Scheduler([{ id: "n1", depends_on: [] }, { id: "n2", depends_on: [] }], {
      auditLog: mockLog as unknown as import("./audit-log.js").AuditLog,
      executionId: "exec_test",
    });
    s.markStarted("n1");
    s.markCompleted("n1");
    const calls = mockLog.append.mock.calls.map((c: unknown[]) => c[0]);
    expect(calls).toContain("NODE_STARTED");
    expect(calls).toContain("NODE_COMPLETED");
  });

  it("calls auditLog.append for NODE_TIMEOUT", () => {
    const mockLog = { append: vi.fn() };
    const s = new Scheduler([{ id: "n1", depends_on: [] }, { id: "n2", depends_on: [] }], {
      auditLog: mockLog as unknown as import("./audit-log.js").AuditLog,
      executionId: "exec_test",
    });
    s.markStarted("n1");
    s.handleStalled("n1");
    const calls = mockLog.append.mock.calls.map((c: unknown[]) => c[0]);
    expect(calls).toContain("NODE_TIMEOUT");
  });
});

// ─── PolicyGate integration: applyPolicy ─────────────────────────────────────

function makeDecision(maxConcurrency: number): PolicyDecision {
  const nodePolicy: NodePolicy = {
    nodeId: "n1",
    nodeType: "implement",
    effectiveRisk: "L2",
    allowFileWrite: true,
    allowShell: true,
    allowNetwork: false,
    allowGitOps: false,
    requireHumanApproval: false,
    modelTier: "sonnet",
    provenance: {},
    harness: "claude",
    provider: null,
    modelId: "claude-sonnet-4-6",
  };
  return {
    executionId: "exec_test",
    riskLevel: "L2",
    autoExecute: true,
    maxConcurrency,
    nodes: { n1: nodePolicy },
    requireExecutionApproval: false,
    executor: "claude",
    rationale: "test",
    decidedAt: new Date().toISOString(),
    projectIdentity: { name: "test", canonicalRoot: "/test" },
    policySource: { path: "/test/policy.json", present: false, sha256: null, signature: "absent" },
    providerEndpoints: {},
  };
}

describe("Scheduler.applyPolicy", () => {
  it("overrides the constructor's maxConcurrency with the decision's value", () => {
    const s = makeScheduler({ maxConcurrency: 5 });
    s.applyPolicy(makeDecision(1));
    s.markStarted("n1");
    s.markStarted("n2");
    // Only 1 concurrent slot now — no further nodes can start until n1/n2 free up.
    expect(s.getReadyNodes()).toHaveLength(0);
  });

  it("a PolicyDecision with a higher maxConcurrency than the constructor widens the ceiling", () => {
    const s = makeScheduler({ maxConcurrency: 1 });
    s.applyPolicy(makeDecision(5));
    expect(s.getReadyNodes()).toEqual(["n1", "n2"]);
  });

  it("rejects an invalid maxConcurrency from the decision the same way the constructor does", () => {
    const s = makeScheduler({ maxConcurrency: 3 });
    expect(() => s.applyPolicy(makeDecision(0))).toThrow(/maxConcurrency must be an integer >= 1/);
  });
});

// ─── Retry: resetNode (v3.2 multi-agent) ─────────────────────────────────────

describe("Scheduler.resetNode", () => {
  it("resets a completed node back to PENDING so it can be released again", () => {
    const s = makeScheduler();
    s.markStarted("n1");
    s.markCompleted("n1");
    expect(s.getNodeState("n1")).toBe("COMPLETED");

    s.resetNode("n1");
    expect(s.getNodeState("n1")).toBe("PENDING");
    // A PENDING root node with no deps is immediately ready again.
    expect(s.getReadyNodes()).toContain("n1");
  });

  it("clears startedAt/completedAt/error on reset", () => {
    const s = makeScheduler();
    s.markStarted("n1");
    s.markFailed("n1", "boom");
    expect(s.getNodeState("n1")).toBe("FAILED");

    s.resetNode("n1");
    expect(s.getNodeState("n1")).toBe("PENDING");
    // No longer stalled/failed — a fresh attempt.
    expect(s.getStalledNodes()).not.toContain("n1");
  });

  it("increments the per-node attempts counter on each reset", () => {
    const s = makeScheduler({ maxRetries: 5 });
    expect(s.getAttempts("n1")).toBe(0);
    s.resetNode("n1");
    expect(s.getAttempts("n1")).toBe(1);
    s.resetNode("n1");
    expect(s.getAttempts("n1")).toBe(2);
  });

  it("throws once the node exceeds maxRetries", () => {
    const s = makeScheduler({ maxRetries: 2 });
    s.resetNode("n1"); // attempt 1
    s.resetNode("n1"); // attempt 2
    expect(() => s.resetNode("n1")).toThrow(/exceeded maxRetries \(2\)/);
    // The failed reset did not change the recorded attempt count beyond the cap.
    expect(s.getAttempts("n1")).toBe(2);
  });

  it("tracks attempts independently per node", () => {
    const s = makeScheduler({ maxRetries: 3 });
    s.resetNode("n1");
    s.resetNode("n1");
    s.resetNode("n2");
    expect(s.getAttempts("n1")).toBe(2);
    expect(s.getAttempts("n2")).toBe(1);
  });

  it("throws on an unknown node id", () => {
    const s = makeScheduler();
    expect(() => s.resetNode("ghost")).toThrow(/Unknown node/);
  });

  it("with maxRetries=0, the first reset throws (no retries allowed)", () => {
    const s = makeScheduler({ maxRetries: 0 });
    expect(() => s.resetNode("n1")).toThrow(/exceeded maxRetries \(0\)/);
  });

  it("writes a NODE_RETRY audit event with attempt, max_attempts, reason, and previous_score", () => {
    const mockLog = { append: vi.fn() };
    const s = new Scheduler(NODES, {
      auditLog: mockLog as unknown as import("./audit-log.js").AuditLog,
      executionId: "exec_test",
      maxRetries: 2,
    });
    s.resetNode("n3", { reason: "llm_judge failed", previousScore: 42 });

    const retryCall = mockLog.append.mock.calls.find((c: unknown[]) => c[0] === "NODE_RETRY");
    expect(retryCall).toBeDefined();
    const fields = retryCall![2] as Record<string, unknown>;
    expect(fields.node_id).toBe("n3");
    expect(fields.attempt).toBe(1);
    expect(fields.max_attempts).toBe(2);
    expect(fields.reason).toBe("llm_judge failed");
    expect(fields.previous_score).toBe(42);
  });

  it("omits previous_score from the event when not supplied", () => {
    const mockLog = { append: vi.fn() };
    const s = new Scheduler(NODES, {
      auditLog: mockLog as unknown as import("./audit-log.js").AuditLog,
      executionId: "exec_test",
    });
    s.resetNode("n1");
    const retryCall = mockLog.append.mock.calls.find((c: unknown[]) => c[0] === "NODE_RETRY");
    const fields = retryCall![2] as Record<string, unknown>;
    expect(fields.previous_score).toBeUndefined();
    expect(fields.reason).toBe("audit failure"); // default reason
  });
});
