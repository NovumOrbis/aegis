import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, rmSync } from "fs";
import { join } from "path";
import { contextForProject } from "./project-context.js";
import { AuditLog, type AuditEvent, type AuditLog as AuditLogType } from "./audit-log.js";
import {
  createRun,
  getRun,
  patchRun,
  saveGraph,
  type RunConfig,
} from "./run-store.js";
import { startRun, resolveGate } from "./orchestration-runtime.js";
import { planGraphFromDAG, type PlanGraph } from "./plan-graph.js";
import type { AgentExecutor } from "./subagent-bridge.js";
import { SubAgentBridge } from "./subagent-bridge.js";
import { loadAuthoritativeWorkerSource } from "./worker-authority-source.js";
import type { DAGPlan } from "./decomposer.js";
import {
  attachApprovedExecutor,
  computePlanHash,
  decisionPath,
  loadDecision,
  saveDecision,
} from "./decision-store.js";
import { evaluatePolicyWithConfig, type PolicyDecision } from "./policy-gate.js";
import { scoreExecution } from "./quality-scorer.js";
import { buildCanvasState } from "./canvas-state.js";
import { buildDashboardState } from "./dashboard-state.js";
import {
  deriveExecutionVerification,
  isLearningEligible,
  type VerificationEvidence,
} from "./verification-state.js";
import { persistTestAuthority, cleanupTestAuthorities } from "./test-authority-fixtures.js";
import type { NodeCheckpoint } from "./checkpoint-store.js";
import { boundTestContext } from "./test-support/test-target.js";

// The production Alpha capability is hard-disabled. This test-only module
// substitution reaches the resume implementation to prove its authority guard;
// it does not change the production capability profile.
vi.mock("./capability-profile.js", async () => {
  const actual = await vi.importActual<typeof import("./capability-profile.js")>("./capability-profile.js");
  return {
    ...actual,
    assertCapabilityEnabled: (name: Parameters<typeof actual.assertCapabilityEnabled>[0], site: string) => {
      if (name === "checkpointResume") return;
      actual.assertCapabilityEnabled(name, site);
    },
  };
});

const ROOT = ".aegis/test-semantic-integrity-round2";
const EXECUTION_ID = "exec_round2_goal";

function cleanup(): void {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
  cleanupTestAuthorities();
}

beforeEach(cleanup);
afterEach(cleanup);

function ctx() {
  return boundTestContext("round2", ROOT);
}

function config(overrides: Partial<RunConfig> = {}): RunConfig {
  return { autonomy: "guarded", strategy: "intelligent", skipSpec: true, ...overrides };
}

function plan(goal: string): DAGPlan {
  return {
    goal,
    risk_level: "L2",
    nodes: [
      {
        id: "n1",
        name: "research",
        description: "research the approved task",
        type: "research",
        depends_on: [],
        risk_level: "L1",
        estimated_tokens: 100,
        required_capabilities: ["fileRead"],
      },
      {
        id: "n2",
        name: "implement",
        description: "implement the approved task",
        type: "implement",
        depends_on: ["n1"],
        risk_level: "L2",
        estimated_tokens: 100,
        required_capabilities: ["fileRead", "fileWrite"],
      },
    ],
  };
}

function saveExecutableDecision(
  projectContext: ReturnType<typeof ctx>,
  executionId: string,
  executionPlan: DAGPlan,
): void {
  const decision = evaluatePolicyWithConfig(executionPlan, {}, undefined, {
    projectIdentity: projectContext.projectIdentity,
    policySource: {
      path: join(projectContext.projectIdentity.canonicalRoot, "policy.json"),
      present: false,
      sha256: null,
      signature: "absent",
    },
  });
  decision.executionId = executionId;
  const executable = attachApprovedExecutor(decision, { command: process.execPath });
  saveDecision(decisionPath(projectContext.decisionsDir, executionId), executable, {
    planHash: computePlanHash(executionPlan)!,
  });
}

function divergentRun(status: "running" | "waiting_for_approval" = "running") {
  const projectContext = ctx();
  const run = createRun(projectContext, null, config(), "canonical goal A");
  const graph = planGraphFromDAG(plan("divergent graph goal B"), { project: projectContext.name });
  saveGraph(projectContext, graph);
  patchRun(projectContext, run.id, { graphId: graph.id, executionId: EXECUTION_ID, status });
  return { projectContext, run: getRun(projectContext, run.id)!, graph };
}

describe("D0 semantic integrity Round 2 — global run/graph binding", () => {
  it("G3: rejects a divergent existing graph before worker execution", async () => {
    const { projectContext, run } = divergentRun("running");
    const executor = vi.fn(async () => "must not run") as unknown as AgentExecutor;

    await startRun(projectContext, run.id, { testExecutorTransport: executor });

    const final = getRun(projectContext, run.id)!;
    const events = new AuditLog(projectContext.auditLogPath).read(EXECUTION_ID);
    expect(final.status).toBe("failed");
    expect(executor).not.toHaveBeenCalled();
    expect(events.some(event => event.event === "NODE_STARTED")).toBe(false);
    expect(events.find(event => event.event === "AUDIT_FAIL")).toMatchObject({
      policy_deny_code: "RUN_GRAPH_GOAL_MISMATCH",
    });
  });

  it("G4: refuses terminal plan approval for a divergent graph", async () => {
    const { projectContext, run } = divergentRun("waiting_for_approval");
    const divergentPlan = plan("divergent graph goal B");
    saveExecutableDecision(projectContext, EXECUTION_ID, divergentPlan);
    const persisted = loadDecision(decisionPath(projectContext.decisionsDir, EXECUTION_ID)) as unknown as {
      planHash: string;
      decisionId: string;
    };
    const log = new AuditLog(projectContext.auditLogPath);
    log.append("PLAN_CREATED", EXECUTION_ID, {
      goal: run.goal,
      risk_level: "L2",
      node_count: 2,
      nodes: ["n1", "n2"],
    });
    log.append("SCHEDULE_DECISION", EXECUTION_ID, {
      gate: "plan_approval",
      outcome: "pending",
      plan_hash: persisted.planHash,
      decision_id: persisted.decisionId,
    });

    await resolveGate(projectContext, {
      gateId: "plan_approval",
      runId: run.id,
      decision: "proceed",
    });

    const final = getRun(projectContext, run.id)!;
    const events = new AuditLog(projectContext.auditLogPath).read(EXECUTION_ID);
    expect(final.status).toBe("failed");
    expect(events.some(event => event.event === "SCHEDULE_DECISION" && event["outcome"] === "approved")).toBe(false);
    expect(events.find(event => event.event === "AUDIT_FAIL")?.reason).toMatch(/RUN_GRAPH_GOAL_MISMATCH/);
  });

  it("G5: refuses authoritative worker-source construction for a divergent graph", () => {
    const { projectContext, run } = divergentRun("running");

    const source = loadAuthoritativeWorkerSource(
      { projectContext, runId: run.id },
      EXECUTION_ID,
    );

    expect(source).toMatchObject({ ok: false, code: "run_graph_goal_mismatch" });
  });

  it("G7: matching existing graph execution remains reachable", async () => {
    const projectContext = ctx();
    const goal = "matching existing graph goal";
    const executionPlan = plan(goal);
    const graph = planGraphFromDAG(executionPlan, { project: projectContext.name });
    const run = createRun(projectContext, graph, config(), goal);
    patchRun(projectContext, run.id, { graphId: graph.id, executionId: EXECUTION_ID, status: "running" });
    saveExecutableDecision(projectContext, EXECUTION_ID, executionPlan);
    const executor = vi.fn(async () => "a sufficiently complete output for the governed worker") as unknown as AgentExecutor;

    await startRun(projectContext, run.id, { testExecutorTransport: executor });

    expect(getRun(projectContext, run.id)?.status).toBe("completed");
    expect(executor).toHaveBeenCalledTimes(2);
  });
});

function resumeCheckpoint(executionId: string): NodeCheckpoint {
  return {
    version: 1,
    nodeId: "n1",
    executionId,
    strategy: "sequential-pipeline",
    completedRounds: [
      { round: 1, role: "drafter", output: "draft", tokensUsed: 1, completedAt: new Date().toISOString() },
    ],
    completedSubAgents: [],
    nextRound: 2,
    pendingSubAgents: [{ subId: "n1.r2", scope: [], role: "reviser", description: "revise the draft" }],
    tokensBudget: 10,
    tokensUsed: 1,
    savedAt: new Date().toISOString(),
    reason: "budget_exhausted",
  };
}

function authorityDecision(executionId: string): PolicyDecision {
  return {
    executionId,
    riskLevel: "L2",
    autoExecute: true,
    maxConcurrency: 1,
    requireExecutionApproval: false,
    executor: "claude",
    rationale: "round2 test",
    decidedAt: new Date().toISOString(),
    projectIdentity: { name: "round2-authority", canonicalRoot: "/tmp/round2-authority" },
    policySource: { present: false, path: "/tmp/round2-authority/policy.json", signature: "absent", sha256: null },
    providerEndpoints: {},
    nodes: {
      n1: {
        nodeId: "n1",
        nodeType: "research",
        effectiveRisk: "L1",
        allowFileWrite: false,
        allowShell: false,
        allowNetwork: true,
        allowGitOps: false,
        requireHumanApproval: false,
        modelTier: "sonnet",
        model: "sonnet",
        harness: "claude",
        provider: null,
        modelId: "claude-sonnet-4-6",
        provenance: {},
        reviewerAssignment: {
          role: "audit_judge",
          modelId: "claude-sonnet-4-6",
          modelTier: "sonnet",
          runtimeClass: "claude",
          invocationProfileId: "aegis:invocation-profile:default@v1",
        },
      },
    },
    decisionId: "decision-round2",
  } as PolicyDecision;
}

describe("D0 semantic integrity Round 2 — checkpoint authority", () => {
  it("G6: rejects resume before worker execution when the persisted graph diverges", async () => {
    const { projectContext, run } = divergentRun("running");
    const executor = vi.fn(async () => "must not run") as unknown as AgentExecutor;
    const append = vi.fn();
    const bridge = new SubAgentBridge(EXECUTION_ID, {
      executor,
      auditLog: { append } as unknown as AuditLogType,
      outputDir: join(ROOT, "outputs"),
      authoritativeProjectContext: projectContext,
      authoritativeRunId: run.id,
    });

    await expect(bridge.resumeFromCheckpoint(resumeCheckpoint(EXECUTION_ID), 100)).rejects.toThrow(
      /run_graph_goal_mismatch/,
    );
    expect(executor).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });

  it("G8: matching persisted graph resume remains reachable", async () => {
    const executionPlan: DAGPlan = {
      goal: "matching resume goal",
      risk_level: "L2",
      nodes: [{
        id: "n1",
        name: "research",
        description: "resume the approved task",
        type: "research",
        depends_on: [],
        risk_level: "L1",
        estimated_tokens: 10,
        required_capabilities: ["fileRead"],
      }],
    };
    const authority = persistTestAuthority(
      authorityDecision("exec_round2_resume"),
      executionPlan,
      "aegis-round2-resume-",
    );
    const executor = vi.fn(async () => "resumed output") as unknown as AgentExecutor;
    const bridge = new SubAgentBridge("exec_round2_resume", {
      executor,
      outputDir: join(authority.root, "outputs"),
      authoritativeProjectContext: authority.projectContext,
      authoritativeRunId: authority.runId,
    });

    const result = await bridge.resumeFromCheckpoint(resumeCheckpoint("exec_round2_resume"), 100);

    expect(result.completed).toBe(true);
    expect(result.output).toBe("resumed output");
    expect(executor).toHaveBeenCalled();
  });
});

function event(
  seq: number,
  eventName: AuditEvent["event"],
  fields: Record<string, unknown> = {},
): AuditEvent {
  return {
    ts: `2026-09-02T00:00:${String(seq).padStart(2, "0")}Z`,
    event: eventName,
    execution_id: "exec_round2_projection",
    hmac: `h${seq}`,
    seq,
    ...fields,
  };
}

function failedProjectionEvents(consistencyFailure = false): AuditEvent[] {
  return [
    event(1, "PLAN_CREATED", { goal: "projection", risk_level: "L2", node_count: 1, nodes: ["n1"] }),
    ...Array.from({ length: 10 }, (_, index) => event(index + 2, "AUDIT_PASS", {
      node_id: "n1",
      audit_layer: "static",
    })),
    event(12, "AUDIT_PASS", { node_id: "n1", audit_layer: "llm_judge", verification_state: "VERIFIED", reason_code: "verified_pass", required_layers: ["static", "llm_judge", "consistency"] }),
    event(13, consistencyFailure ? "AUDIT_FAIL" : "AUDIT_PASS", { node_id: "*", audit_layer: "consistency" }),
    ...(consistencyFailure ? [] : [event(14, "AUDIT_FAIL", { node_id: "n1", audit_layer: "llm_judge", verification_state: "VERIFIED", reason_code: "verified_fail", required_layers: ["static", "llm_judge", "consistency"] })]),
    event(consistencyFailure ? 14 : 15, "EXECUTION_COMPLETED"),
  ];
}

function logFor(events: AuditEvent[]): AuditLogType {
  return {
    read: (executionId?: string) => executionId === undefined
      ? events
      : events.filter(candidate => candidate.execution_id === executionId),
  } as unknown as AuditLogType;
}

describe("D0 semantic integrity Round 2 — negative consumer semantics", () => {
  it("C1/C2/C4/C5: verified_fail cannot receive score, badge, or learning success treatment", () => {
    const events = failedProjectionEvents();
    const quality = scoreExecution("exec_round2_projection", logFor(events));
    const canvas = buildCanvasState(events, "round2");
    const dashboard = buildDashboardState(events, {
      badge: {
        badge: quality.badge,
        score: quality.score,
        auditPassRate: quality.auditPassRate,
        remediationCount: quality.remediationCount,
        humanInterventions: quality.humanInterventions,
        costVariance: quality.costVariance,
      },
    });

    expect(quality).toMatchObject({ verificationState: "UNVERIFIED", reasonCode: "verified_fail" });
    expect(quality.score).toBeLessThan(90);
    expect(quality.badge).not.toBe("Platinum");
    expect(isLearningEligible(quality.verificationState)).toBe(false);
    expect(canvas.executions[0]).toMatchObject({ verificationState: "UNVERIFIED", reasonCode: "verified_fail" });
    expect(canvas.patternsLearned).toBe(0);
    expect(dashboard.badge).toMatchObject({ verificationState: "UNVERIFIED", reasonCode: "verified_fail" });
    expect(dashboard.badge?.badge).not.toBe("Platinum");
  });

  it("C3: consistency AUDIT_FAIL produces the same non-success projection", () => {
    const events = failedProjectionEvents(true);
    const verification = deriveExecutionVerification({
      events: events as readonly VerificationEvidence[],
      requiredNodeIds: ["n1"],
      requiredLayers: ["llm_judge"],
      postP4: true,
    });
    const quality = scoreExecution("exec_round2_projection", logFor(events));

    expect(verification).toMatchObject({ state: "UNVERIFIED", reasonCode: "verified_fail" });
    expect(quality).toMatchObject({ verificationState: "UNVERIFIED", reasonCode: "verified_fail" });
    expect(quality.badge).not.toBe("Platinum");
    expect(isLearningEligible(quality.verificationState)).toBe(false);
  });
});
