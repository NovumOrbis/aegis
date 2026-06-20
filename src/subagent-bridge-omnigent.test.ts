/**
 * SubAgentBridge executor-resolution tests (design §15.6/§15.9).
 *
 * Verifies which AgentExecutor backs a sub-agent call given the
 * omnigentExecutor + executorMode options, and that the chosen backend is
 * recorded as `executor_type` on the NODE_STARTED audit event. The Omnigent
 * backend is a plain stub executor here — the real HTTP path is covered in
 * omnigent-executor.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, rmSync } from "fs";
import { AuditLog } from "./audit-log.js";
import { SubAgentBridge, type AgentExecutor, type SubAgentSpec } from "./subagent-bridge.js";

const EXEC_ID = "exec_omnigent";
const OUTPUT_DIR = ".aegis/outputs/exec_omnigent";
const LOG_PATH = ".aegis-test-omnigent/audit-log.jsonl";

const PASS = "Implemented src/auth.ts with the login handler. No issues found; long enough to clear the static audit length gate easily.";

function cleanup() {
  if (existsSync(OUTPUT_DIR)) rmSync(OUTPUT_DIR, { recursive: true, force: true });
  if (existsSync(".aegis-test-omnigent")) rmSync(".aegis-test-omnigent", { recursive: true, force: true });
}
beforeEach(cleanup);
afterEach(cleanup);

function spec(): SubAgentSpec {
  return { nodeId: "n1", nodeName: "Impl", nodeType: "implement", description: "implement the thing" };
}

/** A tagged executor so we can tell which backend actually ran. */
function tagged(tag: string): { fn: AgentExecutor; ran: () => boolean } {
  let didRun = false;
  const fn: AgentExecutor = async () => { didRun = true; return `${PASS} [${tag}]`; };
  return { fn, ran: () => didRun };
}

describe("SubAgentBridge.resolveExecutor", () => {
  it("uses the Omnigent backend in auto mode when one is configured", async () => {
    const claude = tagged("claude");
    const omni = tagged("omnigent");
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: claude.fn,
      omnigentExecutor: omni.fn,
      executorMode: "auto",
    });

    const result = await bridge.execute(spec(), EXEC_ID);
    expect(result.output).toContain("[omnigent]");
    expect(omni.ran()).toBe(true);
    expect(claude.ran()).toBe(false);
  });

  it("uses the claude backend when no Omnigent executor is configured", async () => {
    const claude = tagged("claude");
    const bridge = new SubAgentBridge(EXEC_ID, { executor: claude.fn, executorMode: "auto" });

    const result = await bridge.execute(spec(), EXEC_ID);
    expect(result.output).toContain("[claude]");
    expect(claude.ran()).toBe(true);
  });

  it("uses the Omnigent backend in explicit omnigent mode", async () => {
    const claude = tagged("claude");
    const omni = tagged("omnigent");
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: claude.fn,
      omnigentExecutor: omni.fn,
      executorMode: "omnigent",
    });

    const result = await bridge.execute(spec(), EXEC_ID);
    expect(result.output).toContain("[omnigent]");
  });

  it("ignores the Omnigent backend in explicit claude mode", async () => {
    const claude = tagged("claude");
    const omni = tagged("omnigent");
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: claude.fn,
      omnigentExecutor: omni.fn,
      executorMode: "claude",
    });

    const result = await bridge.execute(spec(), EXEC_ID);
    expect(result.output).toContain("[claude]");
    expect(omni.ran()).toBe(false);
  });

  it("defaults to auto mode (Omnigent preferred) when executorMode is omitted", async () => {
    const claude = tagged("claude");
    const omni = tagged("omnigent");
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: claude.fn,
      omnigentExecutor: omni.fn,
    });

    const result = await bridge.execute(spec(), EXEC_ID);
    expect(result.output).toContain("[omnigent]");
  });
});

describe("SubAgentBridge — executor_type audit logging", () => {
  it("logs executor_type: omnigent on NODE_STARTED when Omnigent ran", async () => {
    const log = new AuditLog(LOG_PATH);
    const omni = tagged("omnigent");
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: tagged("claude").fn,
      omnigentExecutor: omni.fn,
      auditLog: log,
    });

    await bridge.execute(spec(), EXEC_ID);

    const started = log.read(EXEC_ID).find(e => e.event === "NODE_STARTED");
    expect(started!.executor_type).toBe("omnigent");
  });

  it("logs executor_type: claude on NODE_STARTED for the default path", async () => {
    const log = new AuditLog(LOG_PATH);
    const bridge = new SubAgentBridge(EXEC_ID, { executor: tagged("claude").fn, auditLog: log });

    await bridge.execute(spec(), EXEC_ID);

    const started = log.read(EXEC_ID).find(e => e.event === "NODE_STARTED");
    expect(started!.executor_type).toBe("claude");
  });
});
