import { describe, it, expect, vi } from "vitest";
import { checkApprovalGate, isApproved } from "./approval-gate.js";
import type { AuditLog } from "./audit-log.js";

function makePrompter(answer: string): (msg: string) => Promise<string> {
  return async () => answer;
}

function hangingPrompter(ms: number): (msg: string) => Promise<string> {
  return async () => new Promise(resolve => setTimeout(() => resolve("approve"), ms));
}

function mockLog() {
  const events: string[] = [];
  return {
    log: { append: (e: string) => { events.push(e); return {}; } } as unknown as AuditLog,
    events,
  };
}

// ─── L1 ──────────────────────────────────────────────────────────────────────

describe("L1 — auto-approve", () => {
  it("always approves", async () => {
    const outcome = await checkApprovalGate("L1", "ctx", makePrompter("never called"));
    expect(outcome).toBe("approved");
  });

  it("never calls the prompter", async () => {
    const spy = vi.fn(async () => "");
    await checkApprovalGate("L1", "ctx", spy);
    expect(spy).not.toHaveBeenCalled();
  });
});

// ─── L2 ──────────────────────────────────────────────────────────────────────

describe("L2 — auto-approve with logging", () => {
  it("always approves", async () => {
    const outcome = await checkApprovalGate("L2", "ctx", makePrompter("never called"));
    expect(outcome).toBe("approved");
  });

  it("writes to audit log", async () => {
    const { log, events } = mockLog();
    await checkApprovalGate("L2", "ctx", makePrompter(""), { auditLog: log, executionId: "e1" });
    expect(events).toContain("SCHEDULE_DECISION");
  });
});

// ─── L3 ──────────────────────────────────────────────────────────────────────

describe("L3 — human confirmation", () => {
  it("approves when user types 'approve'", async () => {
    const outcome = await checkApprovalGate("L3", "ctx", makePrompter("approve"));
    expect(outcome).toBe("approved");
  });

  it("rejects when user types 'reject'", async () => {
    const outcome = await checkApprovalGate("L3", "ctx", makePrompter("reject"));
    expect(outcome).toBe("rejected");
  });

  it("rejects when user types anything else", async () => {
    const outcome = await checkApprovalGate("L3", "ctx", makePrompter("yes please"));
    expect(outcome).toBe("rejected");
  });

  it("timeout → timeout_degraded when onL3Timeout=downgrade (default)", async () => {
    const outcome = await checkApprovalGate("L3", "ctx", hangingPrompter(200), {
      timeoutMs: 10,
    });
    expect(outcome).toBe("timeout_degraded");
  }, 1000);

  it("timeout → timeout_paused when onL3Timeout=pause", async () => {
    const outcome = await checkApprovalGate("L3", "ctx", hangingPrompter(200), {
      timeoutMs: 10,
      onL3Timeout: "pause",
    });
    expect(outcome).toBe("timeout_paused");
  }, 1000);

  it("writes SCHEDULE_DECISION event on approval", async () => {
    const { log, events } = mockLog();
    await checkApprovalGate("L3", "ctx", makePrompter("approve"), {
      auditLog: log, executionId: "e1",
    });
    expect(events).toContain("SCHEDULE_DECISION");
  });
});

// ─── L4 ──────────────────────────────────────────────────────────────────────

describe("L4 — mandatory human approval", () => {
  it("approves only on exact 'CONFIRM L4'", async () => {
    const outcome = await checkApprovalGate("L4", "ctx", makePrompter("CONFIRM L4"));
    expect(outcome).toBe("approved");
  });

  it("rejects on 'confirm l4' (case-sensitive)", async () => {
    const outcome = await checkApprovalGate("L4", "ctx", makePrompter("confirm l4"));
    expect(outcome).toBe("rejected");
  });

  it("rejects on 'approve'", async () => {
    const outcome = await checkApprovalGate("L4", "ctx", makePrompter("approve"));
    expect(outcome).toBe("rejected");
  });

  it("timeout → timeout_paused (never auto-approves)", async () => {
    const outcome = await checkApprovalGate("L4", "ctx", hangingPrompter(200), {
      timeoutMs: 10,
    });
    expect(outcome).toBe("timeout_paused");
  }, 1000);

  it("writes SCHEDULE_DECISION on confirmation", async () => {
    const { log, events } = mockLog();
    await checkApprovalGate("L4", "ctx", makePrompter("CONFIRM L4"), {
      auditLog: log, executionId: "e1",
    });
    expect(events).toContain("SCHEDULE_DECISION");
  });
});

// ─── isApproved ───────────────────────────────────────────────────────────────

describe("isApproved", () => {
  it("returns true for approved", () => expect(isApproved("approved")).toBe(true));
  it("returns true for timeout_degraded (L3 downgrade)", () => expect(isApproved("timeout_degraded")).toBe(true));
  it("returns false for rejected", () => expect(isApproved("rejected")).toBe(false));
  it("returns false for timeout_paused", () => expect(isApproved("timeout_paused")).toBe(false));
});
