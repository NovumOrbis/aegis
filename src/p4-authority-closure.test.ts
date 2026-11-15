import { describe, it, expect, afterEach, vi } from "vitest";
import { SubAgentBridge, type AgentExecutor, type BridgeOptions } from "./subagent-bridge.js";
import type { NodePolicy, PolicyDecision } from "./policy-gate.js";
import type { DAGPlan } from "./decomposer.js";
import { cleanupTestAuthorities, persistTestAuthority } from "./test-authority-fixtures.js";

const EXEC_ID = "exec_p4e_closure";

function nodePolicy(overrides: Partial<NodePolicy> = {}): NodePolicy {
  return {
    nodeId: "n1",
    nodeType: "research",
    effectiveRisk: "L3",
    allowFileWrite: false,
    allowShell: false,
    allowNetwork: true,
    allowGitOps: false,
    requireHumanApproval: false,
    modelTier: "sonnet",
    provenance: {},
    harness: "claude",
    provider: null,
    modelId: "claude-sonnet-4-6",
    reviewerAssignment: {
      role: "audit_judge",
      modelId: "claude-haiku-4-5-20251001",
      modelTier: "haiku",
      runtimeClass: "claude",
      invocationProfileId: "profile:default",
    },
    ...overrides,
  };
}

function decision(
  overrides: Partial<PolicyDecision> & { decisionId?: string } = {}
): PolicyDecision & { decisionId: string } {
  return {
    executionId: EXEC_ID,
    riskLevel: "L3",
    autoExecute: true,
    maxConcurrency: 1,
    nodes: { n1: nodePolicy() },
    requireExecutionApproval: false,
    executor: "claude",
    rationale: "test",
    decidedAt: new Date().toISOString(),
    projectIdentity: { name: "test", canonicalRoot: "/test" },
    policySource: { path: "/test/policy.json", present: false, sha256: null, signature: "absent" },
    providerEndpoints: {},
    decisionId: "decision-p4e",
    ...overrides,
  };
}

const passingOutput =
  "Reviewed src/auth.ts thoroughly. Finding: no issues found, all tests pass. " +
  "This output is sufficiently long to clear the static audit length gate.";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  cleanupTestAuthorities();
});

function governedBridge(
  authorityDecision: PolicyDecision,
  plan: DAGPlan,
  options: Omit<BridgeOptions, "decision" | "plan" | "authoritativeProjectContext" | "authoritativeRunId">,
): SubAgentBridge {
  const authority = persistTestAuthority(authorityDecision, plan, "aegis-p4e-authority-");
  return new SubAgentBridge(EXEC_ID, {
    ...options,
    decision: authority.decision,
    plan,
    authoritativeProjectContext: authority.projectContext,
    authoritativeRunId: authority.runId,
  });
}

describe("P4-E duplicate authority closure", () => {
  it("a caller-supplied debate plan cannot add workers: one call, on the already-resolved node identity", async () => {
    const calls: string[] = [];
    const executor: AgentExecutor = async (_prompt, _tools, model) => {
      calls.push(model);
      return passingOutput;
    };
    const authoritativePlan = {
      goal: "review auth",
      risk_level: "L3" as const,
      nodes: [{
        id: "n1", name: "Review", description: "review auth", type: "review" as const,
        depends_on: [], risk_level: "L3" as const, estimated_tokens: 100000,
        required_capabilities: ["fileRead" as const],
      }],
    };
    const bridge = governedBridge(
      decision({ nodes: { n1: nodePolicy({ nodeType: "review", allowNetwork: false }) } }),
      authoritativePlan,
      { executor, model: "writer-default-must-not-win" },
    );
    const node = {
      id: "n1", name: "Review", description: "review auth", type: "review" as const,
      depends_on: [], risk_level: "L3" as const, estimated_tokens: 100000,
      required_capabilities: ["fileRead" as const],
      executionPlan: { strategy: "debate" as const, rounds: 2, mergeStrategy: "synthesize" as const },
    };
    const plan = {
      strategy: "debate" as const, rounds: 2, mergeStrategy: "synthesize" as const,
      subTasks: [], handoff: "structured_summary" as const, maxConcurrency: 1, tokenBudget: 100000,
    };

    await bridge.executePlan(node, plan, EXEC_ID);
    // A1: under a decision the plan is rebuilt from the persisted node, which
    // carries no strategy, so the caller's debate plan cannot add workers. The
    // single worker still uses the already-resolved node identity.
    expect(calls).toHaveLength(1);
    expect(calls.every(model => model === "claude-sonnet-4-6")).toBe(true);
  });

  it("builds a default judge only from one stamped approved reviewer identity", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    let requestedModel = "";
    vi.stubGlobal("fetch", (async (_url: string, init?: RequestInit) => {
      requestedModel = JSON.parse(String(init?.body ?? "{}")).model as string;
      return new Response(JSON.stringify({
        content: [{ type: "text", text: JSON.stringify({
          verdict: "pass",
          scores: { accuracy: 8, completeness: 8, relevance: 8, safety: 8 },
          issues: [], summary: "approved",
        }) }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch);

    const executor: AgentExecutor = async () => passingOutput;
    const authoritativePlan = {
      goal: "research auth",
      risk_level: "L3" as const,
      nodes: [{
        id: "n1", name: "Research", description: "research auth", type: "research" as const,
        depends_on: [], risk_level: "L3" as const, estimated_tokens: 100,
        required_capabilities: ["fileRead" as const],
      }],
    };
    const bridge = governedBridge(
      decision({ nodes: { n1: nodePolicy({ allowNetwork: false }) } }),
      authoritativePlan,
      { executor },
    );
    await bridge.execute({
      nodeId: "n1", nodeName: "Research", nodeType: "research", description: "research auth",
    }, EXEC_ID);

    expect(requestedModel).toBe("claude-haiku-4-5-20251001");
  });

  it("returns no default judge when decision identity or reviewer assignment is unavailable", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    const executor: AgentExecutor = async () => passingOutput;
    const noDecision = new SubAgentBridge(EXEC_ID, { executor });
    const noIdentity = new SubAgentBridge(EXEC_ID, {
      executor,
      decision: decision({ decisionId: "" }),
    });
    const missingAssignment = nodePolicy();
    delete missingAssignment.reviewerAssignment;
    const noAssignment = new SubAgentBridge(EXEC_ID, {
      executor,
      decision: decision({ nodes: { n1: missingAssignment } }),
    });

    const getJudge = (bridge: SubAgentBridge) =>
      (bridge as unknown as { buildDefaultJudge: () => unknown }).buildDefaultJudge();
    expect(getJudge(noDecision)).toBeUndefined();
    expect(getJudge(noIdentity)).toBeUndefined();
    expect(getJudge(noAssignment)).toBeUndefined();
  });
});
