import { describe, it, expect, vi } from "vitest";
import { Scheduler, type SchedulerOptions } from "./scheduler.js";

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
