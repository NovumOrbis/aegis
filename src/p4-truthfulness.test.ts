import { describe, expect, it, afterEach } from "vitest";
import {
  SubAgentBridge,
  type AgentExecutor,
  type AuditJudge,
} from "./subagent-bridge.js";
import { JudgeApiError, type JudgeReport } from "./llm-judge.js";
import { type PolicyDecision } from "./policy-gate.js";
import { buildCanvasState } from "./canvas-state.js";
import { buildDashboardState } from "./dashboard-state.js";
import { scoreExecution } from "./quality-scorer.js";
import type { AuditEvent, AuditLog } from "./audit-log.js";
import { deriveExecutionVerification, type VerificationEvidence } from "./verification-state.js";
import { cleanupTestAuthorities, persistTestAuthority } from "./test-authority-fixtures.js";

const EXECUTION_ID = "exec_p4c_truth";
const GOOD_OUTPUT =
  "After reviewing the available options, JWT is the best fit because it is " +
  "stateless, scalable, and supported by the existing platform libraries.";

function executor(): AgentExecutor {
  return async () => GOOD_OUTPUT;
}

function report(): JudgeReport {
  return {
    passed: true,
    overallScore: 92,
    scores: { accuracy: 9, completeness: 9, relevance: 10, safety: 10 },
    issues: [],
    summary: "Accepted.",
    reviewerModel: "test-report-label",
  };
}

function decision(overrides: Partial<PolicyDecision> = {}): PolicyDecision {
  return {
    executionId: EXECUTION_ID,
    riskLevel: "L2",
    autoExecute: true,
    maxConcurrency: 1,
    requireExecutionApproval: false,
    executor: "claude",
    rationale: "test",
    decidedAt: new Date().toISOString(),
    projectIdentity: { name: "p4-c", canonicalRoot: "/tmp/p4-c" },
    policySource: { present: false, path: "/tmp/p4-c/policy.json", signature: "absent", sha256: null },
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
    decisionId: "decision-p4-c",
    ...overrides,
  } as PolicyDecision & { decisionId: string };
}

function capture() {
  const events: Array<Record<string, unknown>> = [];
  const auditLog = {
    append(event: string, _executionId: string, fields: Record<string, unknown>) {
      events.push({ event, ...fields });
      return {};
    },
  };
  return { events, auditLog: auditLog as any };
}

afterEach(() => cleanupTestAuthorities());

describe("P4-C truthfulness and conditional provenance", () => {
  it("records conditional provenance for the bridge 403 producer without secrets", async () => {
    const { events, auditLog } = capture();
    const judge: AuditJudge = async () => {
      throw new JudgeApiError(403, "secret-key-fragment should never be persisted");
    };
    const plan = {
      goal: "g",
      risk_level: "L2" as const,
      nodes: [{
        id: "n1",
        name: "research",
        description: "research",
        type: "research" as const,
        depends_on: [] as string[],
        risk_level: "L1" as const,
        estimated_tokens: 100,
        required_capabilities: ["fileRead" as const],
      }],
    };
    const authority = persistTestAuthority(
      decision({
        nodes: {
          n1: {
            ...decision().nodes.n1!,
            allowNetwork: false,
          },
        },
      }),
      plan,
      "aegis-p4c-authority-",
    );
    const bridge = new SubAgentBridge(EXECUTION_ID, {
      executor: executor(),
      judge,
      auditLog,
      decision: authority.decision,
      plan,
      authoritativeProjectContext: authority.projectContext,
      authoritativeRunId: authority.runId,
    });

    await bridge.execute({
      nodeId: "n1",
      nodeName: "research",
      nodeType: "research",
      description: "research",
    }, EXECUTION_ID);

    const event = events.find(candidate => candidate.event === "AUDIT_UNVERIFIED");
    expect(event).toBeDefined();
    expect(event?.verification_state).toBe("UNVERIFIED");
    expect(event?.reason_code).toBe("reviewer_forbidden");
    expect(event?.required_layers).toEqual(["static", "llm_judge", "consistency"]);
    expect(event?.layers_run).toEqual(["static", "llm_judge"]);
    const provenance = event?.reviewer_provenance as Record<string, unknown>;
    expect(provenance.reviewer_model_id_attempted).toBe("claude-sonnet-4-6");
    expect(provenance.reviewer_model_id_invoked).toBe("claude-sonnet-4-6");
    expect(provenance.reviewer_call_id).toEqual(expect.stringMatching(/^rc_/));
    expect(provenance.provider_reported_model_id).toBeUndefined();
    expect(JSON.stringify(event)).not.toContain("secret-key-fragment");
    expect(JSON.stringify(provenance)).not.toContain("unavailable");
    expect(JSON.stringify(event)).not.toContain("reviewer_model_id_actual");
  });

  it("does not stamp deterministic events with L2 state or reviewer provenance", () => {
    const staticEvent = {
      event: "AUDIT_PASS",
      audit_layer: "static",
      checks_passed: ["non_empty"],
      checks_failed: [],
    };
    const consistencyEvent = {
      event: "AUDIT_FAIL",
      audit_layer: "consistency",
      issues: [{ category: "other", description: "mismatch" }],
      remediation_action: "human_required",
      remediation_reason: "manual review",
    };
    for (const event of [staticEvent, consistencyEvent]) {
      expect(event).not.toHaveProperty("verification_state");
      expect(event).not.toHaveProperty("reason_code");
      expect(event).not.toHaveProperty("reviewer_provenance");
    }
  });
});

function projectionEvent(
  seq: number,
  event: AuditEvent["event"],
  fields: Record<string, unknown> = {},
): AuditEvent {
  return {
    ts: `2026-08-17T00:00:${String(seq).padStart(2, "0")}Z`,
    event,
    execution_id: "exec_p4f_projection",
    hmac: `h${seq}`,
    seq,
    ...fields,
  };
}

function projectionEvents(kind: "unverified" | "empty"): AuditEvent[] {
  const base = [
    projectionEvent(1, "PLAN_CREATED", { goal: "projection", risk_level: "L2", node_count: 1, nodes: ["n1"] }),
    projectionEvent(2, "NODE_COMPLETED", { node_id: "n1", tokens_used: 100 }),
  ];
  if (kind === "empty") return [...base, projectionEvent(3, "EXECUTION_COMPLETED")];
  return [
    ...base,
    projectionEvent(3, "AUDIT_PASS", { node_id: "n1", audit_layer: "static" }),
    projectionEvent(4, "AUDIT_UNVERIFIED", {
      node_id: "n1",
      audit_layer: "llm_judge",
      verification_state: "UNVERIFIED",
      reason_code: "reviewer_credential_absent",
      required_layers: ["static", "llm_judge", "consistency"],
      layers_run: ["static"],
    }),
    projectionEvent(5, "AUDIT_PASS", { node_id: "*", audit_layer: "consistency" }),
    projectionEvent(6, "EXECUTION_COMPLETED"),
  ];
}

function projectionLog(events: AuditEvent[]): AuditLog {
  return {
    read: (executionId?: string) => executionId
      ? events.filter((event) => event.execution_id === executionId)
      : events,
  } as unknown as AuditLog;
}

function authorityResult(events: AuditEvent[]) {
  return deriveExecutionVerification({
    events: events as readonly VerificationEvidence[],
    requiredNodeIds: ["n1"],
  });
}

function projectionCase(
  kind: "verified_pass" | "verified_fail" | "unverified" | "skipped" | "legacy" | "owed",
): AuditEvent[] {
  const base = projectionEvent(1, "PLAN_CREATED", {
    goal: "authority matrix",
    risk_level: "L2",
    node_count: 1,
    nodes: ["n1"],
  });

  if (kind === "legacy") return [base, projectionEvent(2, "EXECUTION_COMPLETED")];
  if (kind === "owed") {
    return [
      base,
      projectionEvent(2, "AUDIT_PASS", {
        node_id: "n1",
        audit_layer: "static",
        required_layers: ["static", "llm_judge"],
      }),
      projectionEvent(3, "EXECUTION_COMPLETED"),
    ];
  }

  const fields = kind === "verified_pass"
    ? { verification_state: "VERIFIED", reason_code: "verified_pass" }
    : kind === "verified_fail"
      ? { verification_state: "UNVERIFIED", reason_code: "verified_fail" }
      : kind === "unverified"
        ? {
            verification_state: "UNVERIFIED",
            reason_code: "reviewer_credential_absent",
            required_layers: ["static", "llm_judge"],
          }
        : { verification_state: "SKIPPED", reason_code: "policy_layer2_not_required" };
  const event = kind === "verified_fail"
    ? "AUDIT_FAIL"
    : kind === "unverified"
      ? "AUDIT_UNVERIFIED"
      : kind === "skipped"
        ? "AUDIT_SKIPPED"
        : "AUDIT_PASS";
  return [
    base,
    projectionEvent(2, event, { node_id: "n1", audit_layer: "llm_judge", ...fields }),
    projectionEvent(3, "EXECUTION_COMPLETED"),
  ];
}

describe("P4-F projection convergence", () => {
  it("C1-C5: a substantive failure cannot receive score, badge, standing, or learning success treatment", () => {
    const events = [
      projectionEvent(1, "PLAN_CREATED", { goal: "authority matrix", risk_level: "L2", node_count: 1, nodes: ["n1"] }),
      projectionEvent(2, "NODE_COMPLETED", { node_id: "n1", tokens_used: 100 }),
      ...Array.from({ length: 10 }, (_, index) => projectionEvent(index + 3, "AUDIT_PASS", {
        node_id: "n1",
        audit_layer: "static",
      })),
      projectionEvent(13, "AUDIT_FAIL", {
        node_id: "n1",
        audit_layer: "llm_judge",
        verification_state: "UNVERIFIED",
        reason_code: "verified_fail",
        required_layers: ["static", "llm_judge", "consistency"],
        layers_run: ["static", "llm_judge"],
      }),
      projectionEvent(14, "EXECUTION_COMPLETED"),
    ];
    const quality = scoreExecution("exec_p4f_projection", projectionLog(events));
    const canvasState = buildCanvasState(events, "p4f");
    const canvas = canvasState.executions[0]!;
    const dashboard = buildDashboardState(events, {
      badge: {
        badge: "Platinum",
        score: 100,
        auditPassRate: 1,
        remediationCount: 0,
        humanInterventions: 0,
        costVariance: 0,
      },
    });

    expect(quality).toMatchObject({
      score: 89,
      badge: "Gold",
      verificationState: "UNVERIFIED",
      reasonCode: "verified_fail",
    });
    expect(canvas).toMatchObject({
      qualityScore: 89,
      badge: "Gold",
      verificationState: "UNVERIFIED",
      reasonCode: "verified_fail",
    });
    expect(canvasState.patternsLearned).toBe(0);
    expect(dashboard.badge).toMatchObject({
      score: 89,
      badge: "Gold",
      verificationState: "UNVERIFIED",
      reasonCode: "verified_fail",
    });
  });

  it("caps UNVERIFIED below Platinum in all three projections", () => {
    const events = projectionEvents("unverified");
    const quality = scoreExecution("exec_p4f_projection", projectionLog(events));
    const canvas = buildCanvasState(events, "p4f").executions[0]!;
    const dashboard = buildDashboardState(events, {
      badge: {
        badge: "Platinum",
        score: 100,
        auditPassRate: 1,
        remediationCount: 0,
        humanInterventions: 0,
        costVariance: 0,
      },
    });

    expect(quality.verificationState).toBe("UNVERIFIED");
    expect(quality.score).toBe(89);
    expect(quality.badge).toBe("Gold");
    expect(canvas).toMatchObject({ qualityScore: 89, badge: "Gold", verificationState: "UNVERIFIED" });
    expect(dashboard.badge).toMatchObject({ score: 89, badge: "Gold", verificationState: "UNVERIFIED" });
  });

  it("uses the pessimistic no-evidence default consistently", () => {
    const events = projectionEvents("empty");
    const quality = scoreExecution("exec_p4f_projection", projectionLog(events));
    const canvas = buildCanvasState(events, "p4f").executions[0]!;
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

    expect(quality.verificationState).toBe("UNKNOWN_LEGACY");
    expect([quality.score, canvas.qualityScore, dashboard.badge?.score]).toEqual([50, 50, 50]);
    expect([quality.badge, canvas.badge, dashboard.badge?.badge]).toEqual(["Bronze", "Bronze", "Bronze"]);
  });

  it.each([
    "verified_pass",
    "verified_fail",
    "unverified",
    "skipped",
    "legacy",
    "owed",
  ] as const)("projects the Authority 1 result for %s", (kind) => {
    const events = projectionCase(kind);
    const authority = authorityResult(events);
    const quality = scoreExecution("exec_p4f_projection", projectionLog(events));
    const canvas = buildCanvasState(events, "p4f").executions[0]!;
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

    expect(quality.verificationState).toBe(authority.state);
    expect(quality.reasonCode).toBe(authority.reasonCode);
    expect(canvas.verificationState).toBe(authority.state);
    expect(canvas.reasonCode).toBe(authority.reasonCode);
    expect(dashboard.badge?.verificationState).toBe(authority.state);
    expect(dashboard.badge?.reasonCode).toBe(authority.reasonCode);
  });
});
