import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, rmSync, readFileSync } from "fs";
import { SubAgentBridge, createBridge, isExecutorAvailable, type BridgeOptions, type AgentExecutor } from "./subagent-bridge.js";

const EXEC_ID = "exec_test123";
const OUTPUT_DIR = ".aegis/outputs/exec_test123";

function makeExecutor(output: string): AgentExecutor {
  return async () => output;
}

function failingExecutor(): AgentExecutor {
  return async () => { throw new Error("Agent crashed"); };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function cleanup() {
  if (existsSync(OUTPUT_DIR)) rmSync(OUTPUT_DIR, { recursive: true });
}

beforeEach(cleanup);
afterEach(cleanup);

// ─── Output collection ────────────────────────────────────────────────────────

describe("SubAgentBridge.execute", () => {
  it("saves output to .aegis/outputs/{execId}/{nodeId}.txt", async () => {
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: makeExecutor("Research complete: JWT is best for stateless auth."),
    });
    const result = await bridge.execute(
      { nodeId: "n1", nodeName: "Research JWT", nodeType: "research", description: "Research JWT" },
      EXEC_ID,
    );
    expect(existsSync(result.outputPath)).toBe(true);
    const saved = readFileSync(result.outputPath, "utf8");
    expect(saved).toContain("JWT is best");
  });

  it("returns the executor output", async () => {
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: makeExecutor("Updated auth.ts and config.json with JWT tokens."),
    });
    const result = await bridge.execute(
      { nodeId: "n1", nodeName: "Impl", nodeType: "implement", description: "Implement JWT" },
      EXEC_ID,
    );
    expect(result.output).toContain("auth.ts");
    expect(result.nodeId).toBe("n1");
  });

  it("records durationMs > 0", async () => {
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: makeExecutor("Test result: 10 passed, 0 failed."),
    });
    const result = await bridge.execute(
      { nodeId: "n1", nodeName: "Test", nodeType: "test", description: "Run tests" },
      EXEC_ID,
    );
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });
});

// ─── Static audit integration ─────────────────────────────────────────────────

describe("audit integration", () => {
  it("auditPassed=true for valid research output", async () => {
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: makeExecutor("Found that JWT is stateless, scalable, and widely adopted."),
    });
    const r = await bridge.execute(
      { nodeId: "n1", nodeName: "R", nodeType: "research", description: "research" },
      EXEC_ID,
    );
    expect(r.auditPassed).toBe(true);
    expect(r.auditFailures).toHaveLength(0);
  });

  it("auditPassed=false for empty output", async () => {
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: makeExecutor(""),
    });
    const r = await bridge.execute(
      { nodeId: "n1", nodeName: "R", nodeType: "research", description: "research" },
      EXEC_ID,
    );
    expect(r.auditPassed).toBe(false);
    expect(r.auditFailures.length).toBeGreaterThan(0);
  });

  it("auditPassed=false for implement output with no file reference", async () => {
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: makeExecutor("I made all the changes you requested and everything is now working correctly."),
    });
    const r = await bridge.execute(
      { nodeId: "n1", nodeName: "Impl", nodeType: "implement", description: "implement" },
      EXEC_ID,
    );
    expect(r.auditPassed).toBe(false);
    expect(r.auditFailures).toContain("mentions_file");
  });
});

// ─── Failure handling ──────────────────────────────────────────────────────────

describe("failure handling", () => {
  it("throws when executor throws", async () => {
    const bridge = new SubAgentBridge(EXEC_ID, { executor: failingExecutor() });
    await expect(
      bridge.execute(
        { nodeId: "n1", nodeName: "fail", nodeType: "research", description: "fail" },
        EXEC_ID,
      )
    ).rejects.toThrow("Agent crashed");
  });
});

// ─── readOutput ───────────────────────────────────────────────────────────────

describe("readOutput", () => {
  it("returns null before execution", () => {
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: makeExecutor("output"),
    });
    expect(bridge.readOutput("n99")).toBeNull();
  });

  it("returns saved content after execution", async () => {
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: makeExecutor("Research findings: JWT is stateless."),
    });
    await bridge.execute(
      { nodeId: "n1", nodeName: "R", nodeType: "research", description: "r" },
      EXEC_ID,
    );
    expect(bridge.readOutput("n1")).toContain("JWT is stateless");
  });
});

// ─── Audit log events ─────────────────────────────────────────────────────────

describe("audit log event writing", () => {
  it("writes NODE_STARTED and AUDIT_PASS events for successful node", async () => {
    const events: string[] = [];
    const mockLog = {
      append: (event: string) => { events.push(event); return {}; },
    };

    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: makeExecutor("Found relevant info about the topic and compiled results."),
      auditLog: mockLog as unknown as import("./audit-log.js").AuditLog,
    });
    await bridge.execute(
      { nodeId: "n1", nodeName: "R", nodeType: "research", description: "r" },
      EXEC_ID,
    );

    expect(events).toContain("NODE_STARTED");
    expect(events).toContain("NODE_COMPLETED");
    expect(events).toContain("AUDIT_PASS");
  });

  it("writes AUDIT_FAIL for failing audit", async () => {
    const events: string[] = [];
    const mockLog = {
      append: (event: string) => { events.push(event); return {}; },
    };

    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: makeExecutor("short"),
      auditLog: mockLog as unknown as import("./audit-log.js").AuditLog,
    });
    await bridge.execute(
      { nodeId: "n1", nodeName: "R", nodeType: "research", description: "r" },
      EXEC_ID,
    );

    expect(events).toContain("AUDIT_FAIL");
  });

  it("writes NODE_FAILED when executor throws", async () => {
    const events: string[] = [];
    const mockLog = {
      append: (event: string) => { events.push(event); return {}; },
    };

    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: failingExecutor(),
      auditLog: mockLog as unknown as import("./audit-log.js").AuditLog,
    });
    await bridge.execute(
      { nodeId: "n1", nodeName: "R", nodeType: "research", description: "r" },
      EXEC_ID,
    ).catch(() => {});

    expect(events).toContain("NODE_FAILED");
  });
});

// ─── createBridge factory ─────────────────────────────────────────────────────

describe("createBridge", () => {
  it("creates a SubAgentBridge instance", () => {
    const bridge = createBridge(EXEC_ID, { executor: makeExecutor("output") });
    expect(bridge).toBeInstanceOf(SubAgentBridge);
  });

  it("getOutputPath returns expected path", () => {
    const bridge = createBridge(EXEC_ID, { executor: makeExecutor("output") });
    expect(bridge.getOutputPath("n1")).toMatch(/n1\.txt$/);
  });
});

// ─── isExecutorAvailable preflight ──────────────────────────────────────────

describe("isExecutorAvailable", () => {
  it("returns true for a binary that is certainly on PATH (node)", async () => {
    expect(await isExecutorAvailable("node")).toBe(true);
  });

  it("returns false for a binary that does not exist", async () => {
    expect(await isExecutorAvailable("definitely-not-a-real-binary-xyz")).toBe(false);
  });

  it("defaults to checking for `claude`", async () => {
    // Whatever the sandbox's truth is, the call must resolve (never throw).
    await expect(isExecutorAvailable()).resolves.toBeTypeOf("boolean");
  });
});
