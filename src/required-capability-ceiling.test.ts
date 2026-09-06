import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AuditLog } from "./audit-log.js";
import { attachApprovedExecutor, computePlanHash, decisionPath, saveDecision } from "./decision-store.js";
import { executeNode } from "./execute-node.js";
import { dagFromPlanGraph, planGraphFromDAG } from "./plan-graph.js";
import { contextForProject, ensureProjectDirs, type ProjectContext } from "./project-context.js";
import { createRun, patchRun } from "./run-store.js";
import { evaluatePolicyWithConfig, type PolicyConfig } from "./policy-gate.js";
import type { DAGNode, DAGPlan } from "./decomposer.js";
import {
  capabilityEnvelopeForNode,
  validateExecutionCapabilityFeasibility,
  validatePlanCapabilityFeasibility,
} from "./planner-feasibility.js";
import {
  validateWorkerToolCapabilityEnvelope,
  type PlannerCapability,
} from "./node-capability-authority.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";

const EXECUTION_ID = "exec_capceiling";
const APPROVED_EXECUTOR = resolveLocalExecutorIdentity({ command: process.execPath });

let root: string;
let decisionsDir: string;
let outputsDir: string;
let auditLog: AuditLog;
let projectContext: ProjectContext;
let authoritativeRunId: string | undefined;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "aegis-cap-ceiling-")));
  decisionsDir = join(root, "decisions");
  outputsDir = join(root, "outputs");
  mkdirSync(outputsDir, { recursive: true });
  auditLog = new AuditLog(join(root, "audit.jsonl"), "capability-ceiling-test-secret");
  const baseContext = contextForProject("capability-ceiling", root);
  projectContext = {
    ...baseContext,
    root,
    auditLogPath: join(root, "audit.jsonl"),
    outputsDir,
    approvalsDir: join(root, "approvals"),
    decisionsDir,
    runsDir: join(root, "runs"),
    graphsDir: join(root, "graphs"),
    projectIdentity: projectInfo().projectIdentity,
  };
  ensureProjectDirs(projectContext);
  authoritativeRunId = undefined;
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function node(
  type: DAGNode["type"],
  required_capabilities: PlannerCapability[],
  overrides: Partial<DAGNode> = {},
): DAGNode {
  return {
    id: "n1",
    name: type,
    description: `bounded ${type} work`,
    type,
    depends_on: [],
    risk_level: type === "deliver" ? "L4" : "L2",
    estimated_tokens: 100,
    required_capabilities,
    ...overrides,
  };
}

function planFor(
  type: DAGNode["type"],
  required_capabilities: PlannerCapability[],
  overrides: Partial<DAGNode> = {},
): DAGPlan {
  return {
    goal: "required capability ceiling regression",
    risk_level: type === "deliver" ? "L4" : "L2",
    nodes: [node(type, required_capabilities, overrides)],
  };
}

function projectInfo() {
  return {
    projectIdentity: { name: "capability-ceiling", canonicalRoot: root },
    policySource: {
      path: join(root, "policy.json"),
      present: false,
      sha256: null,
      signature: "absent" as const,
    },
  };
}

function decisionFor(plan: DAGPlan, config: PolicyConfig = {}) {
  return evaluatePolicyWithConfig(plan, config, undefined, projectInfo());
}

function persistDecision(plan: DAGPlan, mutate: (decision: ReturnType<typeof decisionFor>) => void): void {
  const graph = planGraphFromDAG(plan, { project: projectContext.name });
  const persistedPlan = dagFromPlanGraph(graph);
  const run = createRun(projectContext, graph, { autonomy: "full", strategy: "fixed" }, persistedPlan.goal);
  patchRun(projectContext, run.id, { executionId: EXECUTION_ID, status: "running", graphId: graph.id });
  authoritativeRunId = run.id;
  const decision = decisionFor(plan);
  decision.executionId = EXECUTION_ID;
  mutate(decision);
  const executable = attachApprovedExecutor(decision, { command: process.execPath });
  saveDecision(decisionPath(projectContext.decisionsDir, EXECUTION_ID), executable, {
    planHash: computePlanHash(persistedPlan)!,
  });
}

describe("PUBLIC_ALPHA_REQUIRED_CAPABILITIES_ARE_BINDING_CEILING", () => {
  it("generates a truthful read-only deliver decision from a permissive write baseline", () => {
    const plan = planFor("deliver", ["fileRead"]);
    const policy = decisionFor(plan).nodes.n1!;

    expect(policy.allowFileWrite).toBe(false);
    expect(policy.provenance.fileWrite).toBe("plan_capability_ceiling");
    expect(capabilityEnvelopeForNode(plan.nodes[0]!, decisionFor(plan)).allowedTools).toEqual(["Read"]);
  });

  it("removes implicit network from research when only fileRead is approved", () => {
    const plan = planFor("research", ["fileRead"]);
    const policy = decisionFor(plan).nodes.n1!;

    expect(policy.allowNetwork).toBe(false);
    expect(policy.provenance.network).toBe("plan_capability_ceiling");
    expect(capabilityEnvelopeForNode(plan.nodes[0]!, decisionFor(plan)).allowedTools).toEqual(["Read"]);
  });

  it("removes implicit network from review when only fileRead is approved", () => {
    const plan = planFor("review", ["fileRead"]);
    const policy = decisionFor(plan).nodes.n1!;

    expect(policy.allowNetwork).toBe(false);
    expect(policy.provenance.network).toBe("plan_capability_ceiling");
    expect(capabilityEnvelopeForNode(plan.nodes[0]!, decisionFor(plan)).allowedTools).toEqual(["Read"]);
  });

  it("retains implement write authority only when required and policy-permitted", () => {
    const plan = planFor("implement", ["fileRead", "fileWrite"]);
    const decision = decisionFor(plan);

    expect(decision.nodes.n1?.allowFileWrite).toBe(true);
    expect(capabilityEnvelopeForNode(plan.nodes[0]!, decision).allowedTools).toEqual(["Read", "Write", "Edit"]);
    expect(validatePlanCapabilityFeasibility(plan, decision).feasible).toBe(true);
  });

  it("rejects implement write requirements when the policy independently denies writing", () => {
    const plan = planFor("implement", ["fileRead", "fileWrite"]);
    const decision = decisionFor(plan, { capabilities: { fileWrite: false } });
    const feasibility = validatePlanCapabilityFeasibility(plan, decision);

    expect(decision.nodes.n1?.allowFileWrite).toBe(false);
    expect(feasibility.feasible).toBe(false);
    expect(feasibility.errors.join(" ")).toContain('capability "fileWrite"');
  });

  it("keeps an H1-shaped five-node allocation within exact worker authority", () => {
    const plan: DAGPlan = {
      goal: "harden source and verify it",
      risk_level: "L2",
      nodes: [
        node("research", ["fileRead"], { id: "n1", depends_on: [] }),
        node("implement", ["fileRead", "fileWrite"], { id: "n2", depends_on: ["n1"] }),
        node("implement", ["fileRead", "fileWrite"], { id: "n3", depends_on: ["n2"] }),
        node("review", ["fileRead"], { id: "n4", depends_on: ["n3"] }),
        node("deliver", ["fileRead"], { id: "n5", depends_on: ["n4"], risk_level: "L2" }),
      ],
    };
    const decision = decisionFor(plan);
    const toolsByNode = plan.nodes.map((candidate) => [
      candidate.id,
      capabilityEnvelopeForNode(candidate, decision).allowedTools,
    ] as const);

    expect(toolsByNode).toEqual([
      ["n1", ["Read"]],
      ["n2", ["Read", "Write", "Edit"]],
      ["n3", ["Read", "Write", "Edit"]],
      ["n4", ["Read"]],
      ["n5", ["Read"]],
    ]);
    expect(plan.nodes.some((candidate) => candidate.type === "test")).toBe(false);
    expect(toolsByNode.flatMap(([, tools]) => tools)).not.toContain("Bash");
    expect(toolsByNode.flatMap(([, tools]) => tools)).not.toContain("WebSearch");
    expect(validateExecutionCapabilityFeasibility(plan, decision).feasible).toBe(true);
  });
});

describe("execution-boundary stale authority rejection", () => {
  async function expectRefused(plan: DAGPlan, mutate: (decision: ReturnType<typeof decisionFor>) => void) {
    persistDecision(plan, mutate);
    const executorCalls = vi.fn(async () => "must not execute");
    const executorFactoryCalls = vi.fn(() => async () => "must not execute");

    await expect(executeNode({
      plan,
      nodeId: "n1",
      executionId: EXECUTION_ID,
      auditLog,
      outputsDir,
      decisionsDir,
      projectIdentity: projectInfo().projectIdentity,
      projectCtx: projectContext,
      authoritativeRunId: authoritativeRunId!,
      enforcePolicy: true,
      testExecutorTransport: executorCalls,
      executorFactory: executorFactoryCalls,
      omnigentActive: false,
    })).rejects.toThrow(/capability_feasibility_failed/);

    const events = auditLog.read(EXECUTION_ID);
    expect(executorCalls).not.toHaveBeenCalled();
    expect(executorFactoryCalls).not.toHaveBeenCalled();
    expect(events.filter((event) => event.event === "NODE_STARTED")).toHaveLength(0);
    expect(events.find((event) => event.event === "AUDIT_FAIL")).toMatchObject({
      audit_layer: "capability_feasibility",
      policy_deny_code: "CAPABILITY_AUTHORITY_MISMATCH",
      authority_mismatch: true,
    });
    expect(events.find((event) => event.event === "NODE_FAILED")).toMatchObject({
      reason: "capability_feasibility_failed",
      policy_deny_code: "CAPABILITY_AUTHORITY_MISMATCH",
    });
  }

  it("rejects a recomputed-ID deliver decision that grants omitted fileWrite", async () => {
    await expectRefused(
      planFor("deliver", ["fileRead"]),
      (decision) => { decision.nodes.n1!.allowFileWrite = true; },
    );
  });

  it("rejects a recomputed-ID research decision that grants omitted network", async () => {
    await expectRefused(
      planFor("research", ["fileRead"]),
      (decision) => { decision.nodes.n1!.allowNetwork = true; },
    );
  });
});

describe("required-capability tool-envelope binding", () => {
  it("rejects a deliver Write/Edit artifact when only fileRead is approved", () => {
    expect(validateWorkerToolCapabilityEnvelope("deliver", ["fileRead"], {
      allowed_tools: ["Read", "Write", "Edit"],
      network: false,
      file_write: "node_policy",
      shell: false,
      git_ops: false,
    }, {
      allowFileWrite: true,
      allowShell: false,
      allowNetwork: false,
      allowGitOps: false,
    })).toMatchObject({ valid: false });
  });

  it("rejects a research WebSearch artifact when only fileRead is approved", () => {
    expect(validateWorkerToolCapabilityEnvelope("research", ["fileRead"], {
      allowed_tools: ["Read", "WebSearch"],
      network: "node_policy",
      file_write: false,
      shell: false,
      git_ops: false,
    }, {
      allowFileWrite: false,
      allowShell: false,
      allowNetwork: true,
      allowGitOps: false,
    })).toMatchObject({ valid: false });
  });

  it("accepts the exact implement read/write envelope", () => {
    expect(validateWorkerToolCapabilityEnvelope("implement", ["fileRead", "fileWrite"], {
      allowed_tools: ["Read", "Write", "Edit"],
      network: false,
      file_write: "node_policy",
      shell: false,
      git_ops: false,
    }, {
      allowFileWrite: true,
      allowShell: false,
      allowNetwork: false,
      allowGitOps: false,
    })).toEqual({ valid: true });
  });
});
