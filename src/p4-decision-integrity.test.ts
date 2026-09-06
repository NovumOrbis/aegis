import { createHash } from "crypto";
import { describe, expect, it } from "vitest";
import type { DAGPlan } from "./decomposer.js";
import { canonicalExecutorIdentityMaterial, resolveLocalExecutorIdentity } from "./executor-identity.js";
import { runLlmJudge } from "./llm-judge.js";
import { computeDecisionId, validateDecision } from "./policy-decision-guard.js";
import {
  evaluatePolicyWithConfig,
  type ExecutableDecision,
  type NodePolicy,
} from "./policy-gate.js";
import { bindReviewerAssignment, validateReviewerAuthority } from "./reviewer-assignment.js";

const APPROVED_EXECUTOR = resolveLocalExecutorIdentity({ command: process.execPath });
const PLAN_HASH = "p4-a-plan";
const EXECUTION_ID = "exec_p4a_integrity";

const reviewerAssignment = bindReviewerAssignment("audit_judge", {
  modelId: "claude-sonnet-4-6",
  modelTier: "sonnet",
  runtimeClass: "claude",
  invocationProfileId: "aegis:invocation-profile:default@v1",
});

function node(withCarrier = true): NodePolicy {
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
    harness: "claude",
    provider: null,
    modelId: "claude-sonnet-4-6",
    provenance: {},
    assignment: { engaged: false, reasonCodes: [] },
    ...(withCarrier ? { reviewerAssignment: { ...reviewerAssignment } } : {}),
  };
}

function decision(withCarrier = true): ExecutableDecision & { planHash: string } {
  return {
    executionId: EXECUTION_ID,
    riskLevel: "L2",
    autoExecute: true,
    maxConcurrency: 3,
    nodes: { n1: node(withCarrier) },
    requireExecutionApproval: false,
    executor: "claude",
    approvedExecutor: APPROVED_EXECUTOR,
    rationale: "p4-a",
    decidedAt: "2026-08-16T00:00:00.000Z",
    projectIdentity: { name: "p4-a", canonicalRoot: "/tmp/p4-a" },
    policySource: { path: "/tmp/p4-a/policy.json", present: false, sha256: null, signature: "absent" },
    providerEndpoints: {},
    planHash: PLAN_HASH,
  };
}

function stamped(withCarrier = true): ExecutableDecision & { planHash: string; decisionId: string } {
  const value = decision(withCarrier);
  return { ...value, decisionId: computeDecisionId(value) };
}

function validateStamped(raw: unknown) {
  return validateDecision(raw, {
    executionId: EXECUTION_ID,
    planHash: PLAN_HASH,
    requireDecisionId: true,
    requiredNodeIds: ["n1"],
    canonicalRoot: "/tmp/p4-a",
    now: Date.parse("2026-08-16T00:00:01.000Z"),
  });
}

function preP4DecisionId(value: ExecutableDecision & { planHash: string }): string {
  const material = {
    approvedExecutor: canonicalExecutorIdentityMaterial(value.approvedExecutor),
    executionId: value.executionId,
    riskLevel: value.riskLevel,
    autoExecute: value.autoExecute,
    requireExecutionApproval: value.requireExecutionApproval,
    maxConcurrency: value.maxConcurrency,
    executor: value.executor,
    decidedAt: value.decidedAt,
    planHash: value.planHash,
    projectIdentity: value.projectIdentity,
    policySource: value.policySource,
    providerEndpoints: Object.fromEntries(
      Object.entries(value.providerEndpoints).sort(([a], [b]) => a.localeCompare(b)),
    ),
    nodes: Object.keys(value.nodes).sort().map(id => {
      const n = value.nodes[id]!;
      return [
        id, n.nodeId, n.nodeType, n.effectiveRisk,
        n.allowFileWrite, n.allowShell, n.allowNetwork, n.allowGitOps,
        n.requireHumanApproval, n.modelTier, n.model ?? null,
        n.harness, n.provider, n.modelId,
        Object.fromEntries(Object.entries(n.provenance).sort(([a], [b]) => a.localeCompare(b))),
        n.assignment ? [n.assignment.engaged, [...n.assignment.reasonCodes]] : null,
      ];
    }),
  };
  return createHash("sha256").update(JSON.stringify(material)).digest("hex");
}

describe("P4-A PolicyDecision reviewer integrity", () => {
  it("T-A-03/T-A-06 binds the PolicyGate result to an independent governed reviewer", () => {
    const plan: DAGPlan = {
      goal: "implement",
      risk_level: "L2",
      nodes: [{
        id: "n1", name: "Implement", description: "implement", type: "implement",
        depends_on: [], risk_level: "L2", estimated_tokens: 100,
      }],
    };
    const result = evaluatePolicyWithConfig(plan, { modelStrategy: "intelligent" });
    const policy = result.nodes.n1!;
    expect(policy.reviewerAssignment?.role).toBe("audit_judge");
    expect(policy.reviewerAssignment?.modelId).not.toBe(policy.modelId);
    expect(policy.reviewerAssignment?.modelTier).toBe("opus");
    expect(policy.reviewerAssignment?.runtimeClass).toBe("claude");
  });

  it("T-A-09 detects reviewer model substitution", () => {
    const raw = stamped();
    raw.nodes.n1!.reviewerAssignment = { ...reviewerAssignment, modelId: "claude-opus-4-6" };
    expect(validateStamped(raw)).toMatchObject({ ok: false, code: "decision_identity_mismatch" });
  });

  it("T-A-10 detects reviewer role substitution", () => {
    const raw = stamped();
    raw.nodes.n1!.reviewerAssignment = { ...reviewerAssignment, role: "task_reviewer" };
    expect(validateStamped(raw)).toMatchObject({ ok: false, code: "decision_identity_mismatch" });
  });

  it("T-A-11 detects runtimeClass substitution", () => {
    const raw = stamped() as unknown as { nodes: Record<string, { reviewerAssignment: Record<string, unknown> }> };
    raw.nodes.n1!.reviewerAssignment.runtimeClass = "other";
    expect(validateStamped(raw)).toMatchObject({ ok: false });
  });

  it("T-A-12 detects invocationProfileId substitution", () => {
    const raw = stamped();
    raw.nodes.n1!.reviewerAssignment = { ...reviewerAssignment, invocationProfileId: "profile:other" };
    expect(validateStamped(raw)).toMatchObject({ ok: false, code: "decision_identity_mismatch" });
  });

  it("T-A-13 detects carrier removal after stamping", () => {
    const raw = stamped();
    delete raw.nodes.n1!.reviewerAssignment;
    expect(validateStamped(raw)).toMatchObject({ ok: false, code: "decision_identity_mismatch" });
  });

  it("T-A-14 detects carrier insertion after stamping", () => {
    const raw = stamped(false);
    raw.nodes.n1!.reviewerAssignment = reviewerAssignment;
    expect(validateStamped(raw)).toMatchObject({ ok: false, code: "decision_identity_mismatch" });
  });

  it("T-A-15 refuses a wrong policy_decision_id before fetch", async () => {
    let fetchCalls = 0;
    const fetcher: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error("must not be called");
    };
    await expect(runLlmJudge("implement", "task", "output", {
      apiKey: "not-a-real-key",
      fetcher,
      governedAuthority: { policyDecisionId: "approved", reviewerAssignment },
      policyDecisionId: "substituted",
    })).rejects.toThrow("decision_identity_mismatch");
    expect(fetchCalls).toBe(0);
  });

  it("T-A-15 classifies malformed reviewer authority", () => {
    expect(validateReviewerAuthority(
      { policyDecisionId: "approved", reviewerAssignment: null },
      "approved",
    )).toMatchObject({ ok: false, code: "reviewer_assignment_malformed" });
  });

  it("T-A-16 accepts the exact carrier", () => {
    expect(validateStamped(stamped())).toMatchObject({ ok: true });
  });

  it("T-A-16 preserves byte-identical pre-P4 decision material when the carrier is absent", () => {
    const legacy = decision(false);
    expect(computeDecisionId(legacy)).toBe(preP4DecisionId(legacy));
  });

  it("T-A-07/T-A-08 invokes the exact model, honors base URL, and exposes genuine provider identity", async () => {
    const originalApiKey = process.env.ANTHROPIC_API_KEY;
    const originalAuthToken = process.env.ANTHROPIC_AUTH_TOKEN;
    const originalBaseUrl = process.env.AEGIS_ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_AUTH_TOKEN = "not-a-real-token";
    process.env.AEGIS_ANTHROPIC_BASE_URL = "https://proxy.example.test/";
    let requestedUrl = "";
    let requestedModel = "";
    const fetcher: typeof fetch = async (url, init) => {
      requestedUrl = String(url);
      requestedModel = (JSON.parse(String(init?.body)) as { model: string }).model;
      return {
        ok: true,
        json: async () => ({
          model: "provider-model-id",
          content: [{ type: "text", text: JSON.stringify({
            verdict: "pass",
            scores: { accuracy: 8, completeness: 8, relevance: 8, safety: 8 },
            issues: [], summary: "ok",
          }) }],
        }),
        text: async () => "",
      } as Response;
    };
    try {
      const report = await runLlmJudge("implement", "task", "output", {
        fetcher,
        governedAuthority: { policyDecisionId: "approved", reviewerAssignment },
        policyDecisionId: "approved",
      });
      expect(requestedUrl).toBe("https://proxy.example.test/v1/messages");
      expect(requestedModel).toBe(reviewerAssignment.modelId);
      expect(report.reviewer_model_id_attempted).toBe(reviewerAssignment.modelId);
      expect(report.reviewer_model_id_invoked).toBe(reviewerAssignment.modelId);
      expect(report.provider_reported_model_id).toBe("provider-model-id");
    } finally {
      if (originalApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = originalApiKey;
      if (originalAuthToken === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN;
      else process.env.ANTHROPIC_AUTH_TOKEN = originalAuthToken;
      if (originalBaseUrl === undefined) delete process.env.AEGIS_ANTHROPIC_BASE_URL;
      else process.env.AEGIS_ANTHROPIC_BASE_URL = originalBaseUrl;
    }
  });
});
