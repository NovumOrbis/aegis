import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, rmSync } from "fs";
import { AuditLog } from "./audit-log.js";
import { SubAgentBridge, type AgentExecutor, type BridgeOptions } from "./subagent-bridge.js";
import type { PolicyDecision, NodePolicy } from "./policy-gate.js";
import type { DAGPlan } from "./decomposer.js";
import type { PlannerCapability } from "./node-capability-authority.js";
import { buildNodeExecutionPlan } from "./node-execution-plan.js";
import { cleanupTestAuthorities, persistTestAuthority } from "./test-authority-fixtures.js";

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
    allowShell: false,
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

function planForNode(
  nodeId = "n1",
  nodeType: "research" | "implement" | "review" | "test" | "deliver" = "implement",
  required_capabilities: PlannerCapability[] = ["fileRead", "fileWrite"],
): DAGPlan {
  return {
    goal: "bridge authority test",
    risk_level: "L2",
    nodes: [{
      id: nodeId,
      name: nodeId,
      description: "bounded worker task",
      type: nodeType,
      depends_on: [],
      risk_level: "L2",
      estimated_tokens: 100,
      required_capabilities,
    }],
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
  cleanupTestAuthorities();
}

beforeEach(cleanup);
afterEach(cleanup);

function governedBridge(
  decision: PolicyDecision,
  plan: DAGPlan,
  options: Omit<BridgeOptions, "decision" | "plan" | "authoritativeProjectContext" | "authoritativeRunId">,
): SubAgentBridge {
  const authority = persistTestAuthority(decision, plan, "aegis-bridge-policy-authority-");
  return new SubAgentBridge(EXEC_ID, {
    ...options,
    decision: authority.decision,
    plan,
    authoritativeProjectContext: authority.projectContext,
    authoritativeRunId: authority.runId,
  });
}

describe("SubAgentBridge — policy-driven model resolution", () => {
  it("R-1: np.modelId wins over np.model tier on the enforced decision path (model_source: decision)", async () => {
    // Before R-1: np.model="opus" caused tier re-resolution → "claude-opus-4-8" (wrong).
    // After R-1: np.modelId is terminal; np.model is ignored on the enforced path.
    const log = new AuditLog(LOG_PATH);
    const decision = decisionWith({ n1: nodePolicy({ model: "opus" }) }); // np.modelId="claude-sonnet-4-6"
    const plan = planForNode();
    const bridge = governedBridge(decision, plan, { executor: makeExecutor(), auditLog: log });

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
    const plan = planForNode();
    const bridge = governedBridge(decision, plan, { executor: makeExecutor(), auditLog: log });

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
    const plan = planForNode();
    const bridge = governedBridge(decision, plan, { executor });

    await bridge.execute({ nodeId: "n1", nodeName: "Impl", nodeType: "implement", description: "implement" }, EXEC_ID);

    expect(usedTools).not.toContain("Bash");
    expect(usedTools).toContain("Read");
  });

  it("filters out Write/Edit when the policy denies allowFileWrite", async () => {
    let usedTools: string[] = [];
    const executor: AgentExecutor = async (_prompt, tools) => { usedTools = tools; return "Implemented x"; };
    const decision = decisionWith({ n1: nodePolicy({ allowFileWrite: false }) });
    const plan = planForNode("n1", "implement", ["fileRead"]);
    const bridge = governedBridge(decision, plan, { executor });

    await bridge.execute({ nodeId: "n1", nodeName: "Impl", nodeType: "implement", description: "implement" }, EXEC_ID);

    expect(usedTools).not.toContain("Write");
    expect(usedTools).not.toContain("Edit");
  });

  it("filters out WebSearch when the policy denies allowNetwork", async () => {
    let usedTools: string[] = [];
    const executor: AgentExecutor = async (_prompt, tools) => { usedTools = tools; return "Researched x"; };
    const decision = decisionWith({ n1: nodePolicy({ nodeType: "research", allowFileWrite: false, allowNetwork: false }) });
    const plan = planForNode("n1", "research", ["fileRead"]);
    const bridge = governedBridge(decision, plan, { executor });

    await bridge.execute({ nodeId: "n1", nodeName: "Research", nodeType: "research", description: "research" }, EXEC_ID);

    expect(usedTools).not.toContain("WebSearch");
    expect(usedTools).toContain("Read");
  });

  it("gives every delegated sub-agent the same filtered parent tool envelope", async () => {
    const delegatedTools: string[][] = [];
    const executor: AgentExecutor = async (_prompt, tools) => {
      delegatedTools.push([...tools]);
      return "Implemented src/a.ts and src/b.ts; all changes are complete and reviewed.";
    };
    const decision = decisionWith({
      n1: nodePolicy({ allowFileWrite: true, allowShell: false, allowNetwork: false, allowGitOps: false }),
    });
    const node = {
      id: "n1",
      name: "parallel implementation",
      description: "implement disjoint files",
      type: "implement" as const,
      depends_on: [],
      risk_level: "L2" as const,
      estimated_tokens: 1000,
      required_capabilities: ["fileRead", "fileWrite"] as const,
      executionPlan: {
        strategy: "parallel-split" as const,
        subTasks: [
          { subId: "n1.a", scope: ["src/a.ts"], role: "worker" as const, description: "implement src/a.ts" },
          { subId: "n1.b", scope: ["src/b.ts"], role: "worker" as const, description: "implement src/b.ts" },
        ],
      },
    };
    const plan: DAGPlan = {
      goal: "bridge authority test",
      risk_level: "L2",
      nodes: [node],
    };
    const bridge = governedBridge(decision, plan, { executor });

    await bridge.executePlan(node, buildNodeExecutionPlan(node), EXEC_ID);

    expect(delegatedTools).toHaveLength(2);
    expect(delegatedTools[0]).toEqual(["Read", "Write", "Edit"]);
    expect(delegatedTools[1]).toEqual(delegatedTools[0]);
    expect(delegatedTools.flat()).not.toContain("Bash");
    expect(delegatedTools.flat()).not.toContain("Task");
    expect(delegatedTools.flat()).not.toContain("Agent");
    expect(delegatedTools.flat()).not.toContain("ToolSearch");
  });

  it("fails closed to an output-only tool envelope when no decision is supplied", async () => {
    let usedTools: string[] = [];
    const executor: AgentExecutor = async (_prompt, tools) => { usedTools = tools; return "Implemented x"; };
    const bridge = new SubAgentBridge(EXEC_ID, { executor, model: "claude-sonnet-4-6" });

    await bridge.execute({ nodeId: "n1", nodeName: "Impl", nodeType: "implement", description: "implement" }, EXEC_ID);

    expect(usedTools).toEqual([]);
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
    const plan = planForNode();
    const bridge = governedBridge(decision, plan, { executor, auditLog: log });

    await expect(bridge.execute(spec, EXEC_ID)).rejects.toThrow(/absent from the authoritative plan graph/);

    expect(tools).toHaveLength(0);
  });

  it("grants the covered node its approved tools in the same run", async () => {
    const log = new AuditLog(LOG_PATH);
    const { executor, tools } = capturingExecutor();
    const decision = decisionWith({ n1: nodePolicy({ allowFileWrite: true, allowShell: false }) });
    const plan = planForNode();
    const bridge = governedBridge(decision, plan, { executor, auditLog: log });

    await bridge.execute(
      { nodeId: "n1", nodeName: "Covered", nodeType: "implement", description: "x" },
      EXEC_ID
    );

    expect(tools[0]).toContain("Write");
  });

  it("an incomplete decision is never more permissive than a complete one", async () => {
    const log = new AuditLog(LOG_PATH);

    const complete = capturingExecutor();
    const completePlan = planForNode(spec.nodeId);
    const completeAuthority = persistTestAuthority(
      decisionWith({ [spec.nodeId]: nodePolicy({ nodeId: spec.nodeId }) }),
      completePlan,
      "aegis-bridge-policy-authority-",
    );
    await new SubAgentBridge(EXEC_ID, {
      executor: complete.executor,
      auditLog: log,
      decision: completeAuthority.decision,
      plan: completePlan,
      authoritativeProjectContext: completeAuthority.projectContext,
      authoritativeRunId: completeAuthority.runId,
    }).execute(spec, EXEC_ID);

    const incomplete = capturingExecutor();
    const incompletePlan = planForNode(spec.nodeId);
    const incompleteAuthority = persistTestAuthority(decisionWith({}), incompletePlan, "aegis-bridge-policy-authority-");
    await expect(new SubAgentBridge(EXEC_ID, {
      executor: incomplete.executor,
      auditLog: log,
      decision: incompleteAuthority.decision,
      plan: incompletePlan,
      authoritativeProjectContext: incompleteAuthority.projectContext,
      authoritativeRunId: incompleteAuthority.runId,
    }).execute(spec, EXEC_ID)).rejects.toThrow(/unavailable|no execution capability|absent|decision node inventory/);

    const grantedTools = complete.tools[0]!;
    expect(grantedTools).toEqual(["Read", "Write", "Edit"]);
    expect(incomplete.tools).toHaveLength(0);
  });

  it("a malformed node entry is denied, not obeyed", async () => {
    const log = new AuditLog(LOG_PATH);
    const { executor, tools } = capturingExecutor();
    const decision = decisionWith({ [spec.nodeId]: nodePolicy({ nodeId: spec.nodeId, nodeType: "research" }) });
    const plan = planForNode(spec.nodeId, "implement", ["fileRead"]);
    const bridge = governedBridge(decision, plan, {
      executor,
      auditLog: log,
    });

    await expect(bridge.execute(spec, EXEC_ID)).rejects.toThrow(/node_type|unavailable|does not match/);

    expect(tools).toHaveLength(0);
  });

  it("with no decision configured at all, the library path receives no action tools", async () => {
    const log = new AuditLog(LOG_PATH);
    const { executor, tools } = capturingExecutor();
    const bridge = new SubAgentBridge(EXEC_ID, { executor, auditLog: log });

    await bridge.execute(spec, EXEC_ID);

    expect(tools[0]).toEqual([]);
  });
});
