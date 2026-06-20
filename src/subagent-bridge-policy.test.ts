import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, rmSync } from "fs";
import { AuditLog } from "./audit-log.js";
import { SubAgentBridge, type AgentExecutor } from "./subagent-bridge.js";
import type { PolicyDecision, NodePolicy } from "./policy-gate.js";

const EXEC_ID = "exec_policytest";
const OUTPUT_DIR = ".aegis/outputs/exec_policytest";
const LOG_PATH = ".aegis-test-bridge-policy/audit-log.jsonl";

function makeExecutor(output = "Implemented auth.ts with JWT."): AgentExecutor {
  return async () => output;
}

function nodePolicy(overrides: Partial<NodePolicy> = {}): NodePolicy {
  return {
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
    ...overrides,
  };
}

function decisionWith(nodePolicies: Record<string, NodePolicy>): PolicyDecision {
  return {
    executionId: EXEC_ID,
    riskLevel: "L2",
    autoExecute: true,
    maxConcurrency: 3,
    nodes: nodePolicies,
    requireExecutionApproval: false,
    executor: "auto",
    rationale: "test",
    decidedAt: new Date().toISOString(),
  };
}

function cleanup() {
  if (existsSync(OUTPUT_DIR)) rmSync(OUTPUT_DIR, { recursive: true, force: true });
  if (existsSync(".aegis-test-bridge-policy")) rmSync(".aegis-test-bridge-policy", { recursive: true, force: true });
}

beforeEach(cleanup);
afterEach(cleanup);

describe("SubAgentBridge — policy-driven model resolution", () => {
  it("logs model_source: policy when the PolicyDecision overrides the model", async () => {
    const log = new AuditLog(LOG_PATH);
    const decision = decisionWith({ n1: nodePolicy({ model: "opus" }) });
    const bridge = new SubAgentBridge(EXEC_ID, { executor: makeExecutor(), auditLog: log, decision });

    await bridge.execute({ nodeId: "n1", nodeName: "Impl", nodeType: "implement", description: "implement" }, EXEC_ID);

    const events = log.read(EXEC_ID);
    const started = events.find(e => e.event === "NODE_STARTED");
    expect(started?.model_source).toBe("policy");
    expect(started?.model).toBe("claude-opus-4-8");
  });

  it("logs model_source: hint when the node's preferredModel is used", async () => {
    const log = new AuditLog(LOG_PATH);
    const decision = decisionWith({ n1: nodePolicy({ model: undefined }) });
    const bridge = new SubAgentBridge(EXEC_ID, { executor: makeExecutor(), auditLog: log, decision });

    await bridge.execute(
      { nodeId: "n1", nodeName: "Impl", nodeType: "implement", description: "implement", model: "claude-haiku-4-5-20251001" },
      EXEC_ID,
    );

    const events = log.read(EXEC_ID);
    const started = events.find(e => e.event === "NODE_STARTED");
    expect(started?.model_source).toBe("hint");
    expect(started?.model).toBe("claude-haiku-4-5-20251001");
  });

  it("logs model_source: default when neither policy nor hint is present", async () => {
    const log = new AuditLog(LOG_PATH);
    const bridge = new SubAgentBridge(EXEC_ID, { executor: makeExecutor(), auditLog: log, model: "claude-sonnet-4-6" });

    await bridge.execute({ nodeId: "n1", nodeName: "Impl", nodeType: "implement", description: "implement" }, EXEC_ID);

    const events = log.read(EXEC_ID);
    const started = events.find(e => e.event === "NODE_STARTED");
    expect(started?.model_source).toBe("default");
    expect(started?.model).toBe("claude-sonnet-4-6");
  });

  it("filters out Bash when the policy denies allowShell", async () => {
    let usedTools: string[] = [];
    const executor: AgentExecutor = async (_prompt, tools) => { usedTools = tools; return "Implemented x"; };
    const decision = decisionWith({ n1: nodePolicy({ allowShell: false }) });
    const bridge = new SubAgentBridge(EXEC_ID, { executor, decision });

    await bridge.execute({ nodeId: "n1", nodeName: "Impl", nodeType: "implement", description: "implement" }, EXEC_ID);

    expect(usedTools).not.toContain("Bash");
    expect(usedTools).toContain("Read");
  });

  it("filters out Write/Edit when the policy denies allowFileWrite", async () => {
    let usedTools: string[] = [];
    const executor: AgentExecutor = async (_prompt, tools) => { usedTools = tools; return "Implemented x"; };
    const decision = decisionWith({ n1: nodePolicy({ allowFileWrite: false }) });
    const bridge = new SubAgentBridge(EXEC_ID, { executor, decision });

    await bridge.execute({ nodeId: "n1", nodeName: "Impl", nodeType: "implement", description: "implement" }, EXEC_ID);

    expect(usedTools).not.toContain("Write");
    expect(usedTools).not.toContain("Edit");
  });

  it("filters out WebSearch when the policy denies allowNetwork", async () => {
    let usedTools: string[] = [];
    const executor: AgentExecutor = async (_prompt, tools) => { usedTools = tools; return "Researched x"; };
    const decision = decisionWith({ n1: nodePolicy({ nodeType: "research", allowNetwork: false }) });
    const bridge = new SubAgentBridge(EXEC_ID, { executor, decision });

    await bridge.execute({ nodeId: "n1", nodeName: "Research", nodeType: "research", description: "research" }, EXEC_ID);

    expect(usedTools).not.toContain("WebSearch");
    expect(usedTools).toContain("Read");
  });

  it("uses the full allowlist and bridge default when no decision is supplied (golden path unchanged)", async () => {
    let usedTools: string[] = [];
    const executor: AgentExecutor = async (_prompt, tools) => { usedTools = tools; return "Implemented x"; };
    const bridge = new SubAgentBridge(EXEC_ID, { executor, model: "claude-sonnet-4-6" });

    await bridge.execute({ nodeId: "n1", nodeName: "Impl", nodeType: "implement", description: "implement" }, EXEC_ID);

    expect(usedTools).toEqual(["Read", "Write", "Edit", "Bash"]);
  });
});
