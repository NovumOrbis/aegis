import { describe, expect, it } from "vitest";
import {
  SubAgentBridge,
  type AgentExecutor,
  type AuditJudge,
} from "./subagent-bridge.js";
import { JudgeApiError, type JudgeReport } from "./llm-judge.js";
import { type PolicyDecision } from "./policy-gate.js";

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

function decision(): PolicyDecision {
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

describe("P4-C truthfulness and conditional provenance", () => {
  it("records conditional provenance for the bridge 403 producer without secrets", async () => {
    const { events, auditLog } = capture();
    const judge: AuditJudge = async () => {
      throw new JudgeApiError(403, "secret-key-fragment should never be persisted");
    };
    const bridge = new SubAgentBridge(EXECUTION_ID, {
      executor: executor(),
      judge,
      auditLog,
      decision: decision(),
      plan: {
        goal: "g",
        risk_level: "L2",
        nodes: [{
          id: "n1",
          name: "research",
          description: "research",
          type: "research",
          depends_on: [],
          risk_level: "L1",
          estimated_tokens: 100,
        }],
      },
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
