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
    harness: "claude",
    provider: null,
    modelId: "claude-sonnet-4-6",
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
    executor: "claude",
    rationale: "test",
    decidedAt: new Date().toISOString(),
    projectIdentity: { name: "test", canonicalRoot: "/test" },
    policySource: { path: "/test/policy.json", present: false, sha256: null, signature: "absent" },
    providerEndpoints: {},
  };
}

function cleanup() {
  if (existsSync(OUTPUT_DIR)) rmSync(OUTPUT_DIR, { recursive: true, force: true });
  if (existsSync(".aegis-test-bridge-policy")) rmSync(".aegis-test-bridge-policy", { recursive: true, force: true });
}

beforeEach(cleanup);
afterEach(cleanup);

describe("SubAgentBridge — policy-driven model resolution", () => {
  it("R-1: np.modelId wins over np.model tier on the enforced decision path (model_source: decision)", async () => {
    // Before R-1: np.model="opus" caused tier re-resolution → "claude-opus-4-8" (wrong).
    // After R-1: np.modelId is terminal; np.model is ignored on the enforced path.
    const log = new AuditLog(LOG_PATH);
    const decision = decisionWith({ n1: nodePolicy({ model: "opus" }) }); // np.modelId="claude-sonnet-4-6"
    const bridge = new SubAgentBridge(EXEC_ID, { executor: makeExecutor(), auditLog: log, decision });

    await bridge.execute({ nodeId: "n1", nodeName: "Impl", nodeType: "implement", description: "implement" }, EXEC_ID);

    const events = log.read(EXEC_ID);
    const started = events.find(e => e.event === "NODE_STARTED");
    expect(started?.model_source).toBe("decision");
    expect(started?.model).toBe("claude-sonnet-4-6"); // np.modelId, not tier-resolved claude-opus-4-8
  });

  it("R-1: np.modelId wins over preferredModel hint on the enforced decision path (model_source: decision)", async () => {
    // Before R-1: when np.model was absent, the spec.model hint won (wrong).
    // After R-1: np.modelId is terminal; hint is unreachable on the enforced path.
    const log = new AuditLog(LOG_PATH);
    const decision = decisionWith({ n1: nodePolicy({ model: undefined }) }); // np.modelId="claude-sonnet-4-6"
    const bridge = new SubAgentBridge(EXEC_ID, { executor: makeExecutor(), auditLog: log, decision });

    await bridge.execute(
      { nodeId: "n1", nodeName: "Impl", nodeType: "implement", description: "implement", model: "claude-haiku-4-5-20251001" },
      EXEC_ID,
    );

    const events = log.read(EXEC_ID);
    const started = events.find(e => e.event === "NODE_STARTED");
    expect(started?.model_source).toBe("decision");
    expect(started?.model).toBe("claude-sonnet-4-6"); // np.modelId, not the hint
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

// ─── Security work B: fail-closed enforcement at the bridge boundary ────────
//
// These assert the END-TO-END property at the real seam the executor sees:
// the tool list handed to the agent. A node the decision does not cover must
// not receive Write, Edit or Bash — previously it received the full allowlist
// because `filterTools` passed the allowlist through whenever the node policy
// was absent.

describe("SubAgentBridge — fail-closed on incomplete decisions (Security work B)", () => {
  /** Capture the exact tool list the bridge hands to the executor. */
  function capturingExecutor(): { executor: AgentExecutor; tools: string[][] } {
    const tools: string[][] = [];
    const executor: AgentExecutor = async (_prompt, allowedTools) => {
      tools.push([...allowedTools]);
      return "done";
    };
    return { executor, tools };
  }

  const spec = {
    nodeId: "n_uncovered",
    nodeName: "Uncovered",
    nodeType: "implement" as const,
    description: "do work",
  };

  it("denies Write/Edit/Bash to a node absent from an otherwise valid decision", async () => {
    const log = new AuditLog(LOG_PATH);
    const { executor, tools } = capturingExecutor();
    // The decision is valid and complete for n1 — but says nothing about n_uncovered.
    const decision = decisionWith({ n1: nodePolicy() });
    const bridge = new SubAgentBridge(EXEC_ID, { executor, auditLog: log, decision });

    await bridge.execute(spec, EXEC_ID);

    expect(tools).toHaveLength(1);
    expect(tools[0]).not.toContain("Write");
    expect(tools[0]).not.toContain("Edit");
    expect(tools[0]).not.toContain("Bash");
    expect(tools[0]).not.toContain("WebSearch");
  });

  it("grants the covered node its approved tools in the same run", async () => {
    const log = new AuditLog(LOG_PATH);
    const { executor, tools } = capturingExecutor();
    const decision = decisionWith({ n1: nodePolicy({ allowFileWrite: true, allowShell: true }) });
    const bridge = new SubAgentBridge(EXEC_ID, { executor, auditLog: log, decision });

    await bridge.execute(
      { nodeId: "n1", nodeName: "Covered", nodeType: "implement", description: "x" },
      EXEC_ID
    );

    expect(tools[0]).toContain("Write");
  });

  it("an incomplete decision is never more permissive than a complete one", async () => {
    const log = new AuditLog(LOG_PATH);

    const complete = capturingExecutor();
    await new SubAgentBridge(EXEC_ID, {
      executor: complete.executor,
      auditLog: log,
      decision: decisionWith({ [spec.nodeId]: nodePolicy({ nodeId: spec.nodeId }) }),
    }).execute(spec, EXEC_ID);

    const incomplete = capturingExecutor();
    await new SubAgentBridge(EXEC_ID, {
      executor: incomplete.executor,
      auditLog: log,
      decision: decisionWith({}),
    }).execute(spec, EXEC_ID);

    const grantedTools = complete.tools[0]!;
    const deniedTools = incomplete.tools[0]!;
    expect(deniedTools.length).toBeLessThanOrEqual(grantedTools.length);
    for (const t of deniedTools) expect(grantedTools).toContain(t);
  });

  it("a malformed node entry is denied, not obeyed", async () => {
    const log = new AuditLog(LOG_PATH);
    const { executor, tools } = capturingExecutor();
    const decision = decisionWith({
      [spec.nodeId]: { nodeId: spec.nodeId, allowFileWrite: true } as unknown as NodePolicy,
    });
    const bridge = new SubAgentBridge(EXEC_ID, { executor, auditLog: log, decision });

    await bridge.execute(spec, EXEC_ID);

    expect(tools[0]).not.toContain("Write");
    expect(tools[0]).not.toContain("Bash");
  });

  it("with no decision configured at all, the documented library path still applies", async () => {
    const log = new AuditLog(LOG_PATH);
    const { executor, tools } = capturingExecutor();
    const bridge = new SubAgentBridge(EXEC_ID, { executor, auditLog: log });

    await bridge.execute(spec, EXEC_ID);

    // Unenforced is a distinct outcome from denied: no decision means no gate
    // was configured, which the bridge reports rather than infers.
    expect(tools[0]!.length).toBeGreaterThan(0);
  });
});
