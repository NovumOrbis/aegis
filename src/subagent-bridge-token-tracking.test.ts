/**
 * Token-tracking tests for the SubAgentBridge (OBS-1 resolution).
 *
 * Covers:
 *  - Executor returning real token counts → SubAgentResult carries them, not estimated
 *  - Executor returning output-only (no counts) → estimator fires, tokensEstimated=true
 *  - Executor returning a plain string → estimator fires, tokensEstimated=true
 *  - NODE_COMPLETED event has non-zero tokens_used
 *  - CostLedger.record() receives the correct tokensUsed value
 *  - estimateTokens() formula: Math.ceil(chars / 4)
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, rmSync } from "fs";
import {
  SubAgentBridge,
  estimateTokens,
  type AgentExecutor,
  type ExecutorResult,
} from "./subagent-bridge.js";
import { CostLedger, type TokenUsage } from "./cost-ledger.js";

const EXEC_ID = "exec_tokens";
const OUTPUT_DIR = ".aegis/outputs/exec_tokens";
const TEST_LEDGER = ".aegis/test-token-ledger.jsonl";

function cleanup() {
  if (existsSync(OUTPUT_DIR)) rmSync(OUTPUT_DIR, { recursive: true });
  if (existsSync(TEST_LEDGER)) rmSync(TEST_LEDGER);
}
beforeEach(cleanup);
afterEach(cleanup);

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const GOOD_OUTPUT =
  "After thorough research, JWT is the recommended approach: stateless, " +
  "scalable, and widely adopted by the ecosystem.";

function richExecutor(inputTokens: number, outputTokens: number): AgentExecutor {
  return async (): Promise<ExecutorResult> => ({
    output: GOOD_OUTPUT,
    inputTokens,
    outputTokens,
  });
}

function outputOnlyExecutor(): AgentExecutor {
  return async (): Promise<ExecutorResult> => ({ output: GOOD_OUTPUT });
}

function stringExecutor(): AgentExecutor {
  return async (): Promise<string> => GOOD_OUTPUT;
}

interface LoggedEvent { event: string; [k: string]: unknown }
function captureLog() {
  const events: LoggedEvent[] = [];
  const log = {
    append: (event: string, _id: string, fields: Record<string, unknown>) => {
      events.push({ event, ...fields });
      return {};
    },
  };
  return { events, log: log as unknown as import("./audit-log.js").AuditLog };
}

function makeSpec() {
  return { nodeId: "n1", nodeName: "Research", nodeType: "research" as const, description: "research JWT" };
}

// ─── estimateTokens utility ───────────────────────────────────────────────────

describe("estimateTokens", () => {
  it("returns Math.ceil(chars / 4)", () => {
    expect(estimateTokens(0)).toBe(0);
    expect(estimateTokens(4)).toBe(1);
    expect(estimateTokens(5)).toBe(2);  // ceil(5/4) = 2
    expect(estimateTokens(100)).toBe(25);
    expect(estimateTokens(101)).toBe(26);
  });
});

// ─── Real token counts from executor ─────────────────────────────────────────

describe("token tracking — real counts", () => {
  it("SubAgentResult carries inputTokens, outputTokens from executor", async () => {
    const bridge = new SubAgentBridge(EXEC_ID, { executor: richExecutor(512, 128) });
    const r = await bridge.execute(makeSpec(), EXEC_ID);
    expect(r.inputTokens).toBe(512);
    expect(r.outputTokens).toBe(128);
    expect(r.tokensUsed).toBe(640);
    expect(r.tokensEstimated).toBe(false);
  });

  it("NODE_COMPLETED event has non-zero tokens_used when real counts provided", async () => {
    const { events, log } = captureLog();
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: richExecutor(300, 200),
      auditLog: log,
    });
    await bridge.execute(makeSpec(), EXEC_ID);
    const completed = events.find(e => e.event === "NODE_COMPLETED");
    expect(completed).toBeDefined();
    expect(completed!["tokens_used"]).toBe(500);
    expect(completed!["input_tokens"]).toBe(300);
    expect(completed!["output_tokens"]).toBe(200);
    expect(completed!["tokens_estimated"]).toBe(false);
  });
});

// ─── Fallback estimator ───────────────────────────────────────────────────────

describe("token tracking — estimator fallback", () => {
  it("fires the estimator when executor returns ExecutorResult with no token counts", async () => {
    const bridge = new SubAgentBridge(EXEC_ID, { executor: outputOnlyExecutor() });
    const r = await bridge.execute(makeSpec(), EXEC_ID);
    expect(r.tokensEstimated).toBe(true);
    expect(r.tokensUsed).toBe(estimateTokens(GOOD_OUTPUT.length));
    expect(r.inputTokens).toBe(0);
    expect(r.outputTokens).toBe(r.tokensUsed);
  });

  it("fires the estimator when executor returns a plain string", async () => {
    const bridge = new SubAgentBridge(EXEC_ID, { executor: stringExecutor() });
    const r = await bridge.execute(makeSpec(), EXEC_ID);
    expect(r.tokensEstimated).toBe(true);
    expect(r.tokensUsed).toBe(estimateTokens(GOOD_OUTPUT.length));
  });

  it("NODE_COMPLETED event marks tokens_estimated=true on the fallback path", async () => {
    const { events, log } = captureLog();
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: stringExecutor(),
      auditLog: log,
    });
    await bridge.execute(makeSpec(), EXEC_ID);
    const completed = events.find(e => e.event === "NODE_COMPLETED");
    expect(completed!["tokens_used"]).toBeGreaterThan(0);
    expect(completed!["tokens_estimated"]).toBe(true);
  });
});

// ─── CostLedger integration ───────────────────────────────────────────────────

describe("token tracking — CostLedger integration", () => {
  it("records real token counts in the ledger when executor provides them", async () => {
    const ledger = new CostLedger(TEST_LEDGER);
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: richExecutor(400, 100),
      ledger,
    });
    await bridge.execute(makeSpec(), EXEC_ID);
    const history = ledger.getHistory();
    expect(history).toHaveLength(1);
    const entry = history[0]!;
    expect(entry.nodeId).toBe("n1");
    expect(entry.nodeType).toBe("research");
    expect(entry.tokensUsed).toBe(500);
  });

  it("records estimated token counts in the ledger when executor returns a string", async () => {
    const ledger = new CostLedger(TEST_LEDGER);
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: stringExecutor(),
      ledger,
    });
    await bridge.execute(makeSpec(), EXEC_ID);
    const history = ledger.getHistory();
    expect(history[0]!.tokensUsed).toBe(estimateTokens(GOOD_OUTPUT.length));
    expect(history[0]!.tokensUsed).toBeGreaterThan(0);
  });

  it("does not throw when no ledger is provided", async () => {
    const bridge = new SubAgentBridge(EXEC_ID, { executor: richExecutor(10, 5) });
    await expect(bridge.execute(makeSpec(), EXEC_ID)).resolves.not.toThrow();
  });

  it("ledger getStats reflects the recorded tokensUsed", async () => {
    const ledger = new CostLedger(TEST_LEDGER);
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: richExecutor(200, 50),
      ledger,
    });
    await bridge.execute(makeSpec(), EXEC_ID);
    const stats = ledger.getStats("n1");
    expect(stats).not.toBeNull();
    expect(stats!.avgTokens).toBe(250);
  });
});

// ─── Backward-compat guard ────────────────────────────────────────────────────

describe("backward compatibility", () => {
  it("existing string-returning executors still work (auditPassed, output present)", async () => {
    const bridge = new SubAgentBridge(EXEC_ID, { executor: stringExecutor() });
    const r = await bridge.execute(makeSpec(), EXEC_ID);
    expect(r.output).toBe(GOOD_OUTPUT);
    expect(r.auditPassed).toBe(true);
    expect(r.nodeId).toBe("n1");
  });
});
