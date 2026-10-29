import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AuditLog } from "./audit-log.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";
import { CANONICAL_MODEL_IDS, STATIC_MODEL_CATALOG, UNKNOWN } from "./model-intelligence/index.js";
import { DEFAULT_MODEL_IDS } from "./model-selection.js";
import {
  evaluatePolicy,
  evaluatePolicyWithConfig,
  type PolicyConfig,
  type PolicyDecision,
} from "./policy-gate.js";
import { computeDecisionId } from "./policy-decision-guard.js";
import { contextForProject } from "./project-context.js";
import {
  createRun,
  getRun,
  type RunConfig,
} from "./run-store.js";
import {
  startRun,
  type OrchestrationRuntimeOptions,
} from "./orchestration-runtime.js";
import type { AgentExecutor, AuditJudge } from "./subagent-bridge.js";
import type { DAGNode, DAGPlan } from "./decomposer.js";
import type { JudgeReport } from "./llm-judge.js";
import { deriveNodeVerification, type VerificationEvidence } from "./verification-state.js";
import { boundTestContext } from "./test-support/test-target.js";

const RUNTIME_OUTPUT =
  "Implemented src/policy-gate.ts with bounded behavior and covered it with the requested verification evidence.";

function node(overrides: Partial<DAGNode> = {}): DAGNode {
  const type = overrides.type ?? "implement";
  const defaultCapabilities = type === "research" || type === "review"
    ? ["fileRead"] as const
    : type === "implement"
      ? ["fileRead", "fileWrite"] as const
      : [] as const;
  return {
    id: "n1",
    name: "Implement Alpha-A1 behavior",
    description: "Implement and verify the Alpha-A1 behavior.",
    type,
    depends_on: [],
    risk_level: "L2",
    estimated_tokens: 100,
    required_capabilities: defaultCapabilities,
    ...(type === "implement" ? { artifacts: ["package.json"] } : {}),
    ...overrides,
  };
}

function plan(overrides: Partial<DAGPlan> = {}): DAGPlan {
  return {
    planVersion: 3,
    goal: "Alpha-A1 default reviewer",
    risk_level: "L2",
    nodes: [
      node(),
      node({
        id: "n2",
        name: "Research Alpha-A1 context",
        description: "Research the context needed for the implementation.",
        type: "research",
        risk_level: "L1",
      }),
    ],
    ...overrides,
  };
}

function temporaryProjectRoot(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function defaultDecision(root: string, nodeOverrides: Partial<DAGNode> = {}): PolicyDecision {
  return evaluatePolicy(plan({ nodes: [node(nodeOverrides)] }), undefined, undefined, root);
}

function withNoReviewerCredential<T>(run: () => Promise<T>): Promise<T> {
  const previousApiKey = process.env.ANTHROPIC_API_KEY;
  const previousAuthToken = process.env.ANTHROPIC_AUTH_TOKEN;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  return run().finally(() => {
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previousApiKey;
    if (previousAuthToken === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN;
    else process.env.ANTHROPIC_AUTH_TOKEN = previousAuthToken;
  });
}

function decomposeFetcher(candidate: DAGPlan): typeof fetch {
  return (async () => new Response(
    JSON.stringify({ content: [{ type: "text", text: JSON.stringify(candidate) }] }),
    { status: 200 },
  )) as unknown as typeof fetch;
}

function runtimeOptions(candidate: DAGPlan, judge?: AuditJudge): OrchestrationRuntimeOptions {
  return {
    decompose: { apiKey: "alpha-a1-test-key", fetcher: decomposeFetcher(candidate) },
    testExecutorTransport: (async () => RUNTIME_OUTPUT) as AgentExecutor,
    ...(judge === undefined ? {} : { judge }),
  };
}

function approvePlan(context: ReturnType<typeof contextForProject>, run: NonNullable<ReturnType<typeof getRun>>): void {
  const executionId = run.executionId as string;
  const persisted = JSON.parse(
    readFileSync(join(context.decisionsDir, `${executionId}.json`), "utf8"),
  ) as { planHash: string; decisionId: string };
  mkdirSync(context.approvalsDir, { recursive: true });
  writeFileSync(
    join(context.approvalsDir, `${executionId}.json`),
    JSON.stringify({
      decision: "go",
      source: "alpha-a1-test",
      decidedAt: new Date().toISOString(),
      planHash: persisted.planHash,
      decisionId: persisted.decisionId,
    }),
    { flag: "wx" },
  );
}

async function runDefaultRuntime(judge?: AuditJudge): Promise<{
  events: ReturnType<AuditLog["read"]>;
  final: NonNullable<ReturnType<typeof getRun>>;
}> {
  const root = temporaryProjectRoot("aegis-alpha-a1-runtime-");
  try {
    const context = boundTestContext("aegis-alpha-a1", root);
    const candidate = plan();
    const config: RunConfig = {
      autonomy: "guarded",
      strategy: "intelligent",
      skipSpec: true,
    };
    const run = createRun(context, null, config, candidate.goal);
    const options = runtimeOptions(candidate, judge);

    await startRun(context, run.id, options);
    const pending = getRun(context, run.id);
    if (pending?.status === "waiting_for_approval") {
      approvePlan(context, pending);
      await startRun(context, run.id, options);
    }

    const final = getRun(context, run.id);
    if (final === null || final.executionId === undefined) {
      throw new Error("Alpha-A1 runtime fixture did not produce a terminal execution");
    }
    return {
      final,
      events: new AuditLog(context.auditLogPath).read(final.executionId),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("Alpha-A1 default governed reviewer derivation", () => {
  it("A1-01/A1-02: the real no-policy path binds a complete independent reviewer", () => {
    const root = temporaryProjectRoot("aegis-alpha-a1-policy-");
    try {
      const decision = defaultDecision(root);
      const policy = decision.nodes.n1!;

      expect(decision.policySource.present).toBe(false);
      expect(policy.assignment).toEqual({ engaged: false, reasonCodes: [] });
      expect(policy.modelId).toBe(DEFAULT_MODEL_IDS.sonnet);
      expect(policy.reviewerAssignment).toEqual({
        role: "audit_judge",
        modelId: CANONICAL_MODEL_IDS.opusPrimary,
        modelTier: "opus",
        runtimeClass: "claude",
        invocationProfileId: "aegis:invocation-profile:default@v1",
      });
      expect(policy.reviewerAssignment?.modelId).not.toBe(policy.modelId);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("A1-03: changing the effective reviewer identity changes decision identity", () => {
    const root = temporaryProjectRoot("aegis-alpha-a1-hash-");
    try {
      const decision = defaultDecision(root);
      const approvedExecutor = resolveLocalExecutorIdentity({ command: process.execPath });
      const bound = { ...decision, approvedExecutor } as PolicyDecision & {
        approvedExecutor: typeof approvedExecutor;
      };
      const changed = {
        ...bound,
        nodes: {
          ...bound.nodes,
          n1: {
            ...bound.nodes.n1!,
            reviewerAssignment: {
              ...bound.nodes.n1!.reviewerAssignment!,
              modelId: CANONICAL_MODEL_IDS.opusLegacy,
            },
          },
        },
      };

      expect(computeDecisionId(bound)).not.toBe(computeDecisionId(changed));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("A1-04: no valid independent candidate remains absent instead of fabricated", () => {
    const root = temporaryProjectRoot("aegis-alpha-a1-no-candidate-");
    const previousOpenAiKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "alpha-a1-test-only";
    try {
      const noPolicyDecision = defaultDecision(root, {
        model_hint: "opus",
        harness_hint: "openai",
      });
      const noPolicy = noPolicyDecision.nodes.n1!;
      expect(noPolicyDecision.policySource.present).toBe(false);
      expect(noPolicy.provider).toBe("openai");
      expect(noPolicy.reviewerAssignment).toBeUndefined();

      const policyConstrainedDecision = evaluatePolicyWithConfig(
        plan({ nodes: [node({ risk_level: "L4" })] }),
        { modelTierMap: { opus: CANONICAL_MODEL_IDS.opusPrimary } },
      );
      const policyConstrained = policyConstrainedDecision.nodes.n1!;
      expect(policyConstrained.modelId).toBe(CANONICAL_MODEL_IDS.opusPrimary);
      expect(policyConstrained.reviewerAssignment).toBeUndefined();
    } finally {
      if (previousOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previousOpenAiKey;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("A1-05: when Layer 2 is not required, verification stays skipped", () => {
    const result = deriveNodeVerification({
      nodeId: "n1",
      requiredLayers: ["static"],
      layer2Required: false,
      postP4: true,
      events: [],
    });

    expect(result).toMatchObject({
      state: "SKIPPED",
      reasonCode: "policy_layer2_not_required",
      complete: true,
    });
  });

  it("A1-06: explicit custom selection still uses governed writer and reviewer assignment", () => {
    const config: PolicyConfig = {
      modelStrategy: "intelligent",
      modelOverrides: { implement: "opus" },
    };
    const policy = evaluatePolicyWithConfig(plan(), config).nodes.n1!;

    expect(policy.assignment?.engaged).toBe(true);
    expect(policy.modelId).toBe(CANONICAL_MODEL_IDS.opusPrimary);
    expect(policy.reviewerAssignment?.role).toBe("audit_judge");
    expect(policy.reviewerAssignment?.modelTier).toBe("opus");
    expect(policy.reviewerAssignment?.modelId).toBe(CANONICAL_MODEL_IDS.opusLegacy);
    expect(policy.reviewerAssignment?.modelId).not.toBe(policy.modelId);
  });

  it("A1-07: an unsupported reviewer candidate is rejected fail-closed", () => {
    expect(() => evaluatePolicyWithConfig(
      plan(),
      { modelTierMap: { opus: "org-unapproved-reviewer" } },
    )).toThrow(/reviewer assignment failed.*UNKNOWN_POLICY_MODEL/);
  });

  it("A1-08: default reviewer derivation preserves catalog suitability evidence", () => {
    const root = temporaryProjectRoot("aegis-alpha-a1-suitability-");
    try {
      const policy = defaultDecision(root).nodes.n1!;
      expect(STATIC_MODEL_CATALOG.models.every(model => model.independentReviewSuitable === UNKNOWN)).toBe(true);
      expect(policy.reviewerAssignment?.modelId).not.toBe(policy.modelId);
      expect(policy.reviewerAssignment?.runtimeClass).toBe("claude");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("A1-09: the default reviewer does not alter writer authority", () => {
    const root = temporaryProjectRoot("aegis-alpha-a1-authority-");
    try {
      const policy = defaultDecision(root).nodes.n1!;
      expect(policy.allowFileWrite).toBe(true);
      expect(policy.allowShell).toBe(false); // Public Alpha has no generic worker shell
      expect(policy.allowNetwork).toBe(false);
      expect(policy.allowGitOps).toBe(false);
      expect(policy.requireHumanApproval).toBe(false);
      expect(policy.modelTier).toBe("sonnet");
      expect(policy.modelId).toBe(DEFAULT_MODEL_IDS.sonnet);
      expect(policy.harness).toBe("claude");
      expect(policy.provider).toBeNull();
      expect(policy.reviewerAssignment?.modelId).not.toBe(policy.modelId);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Alpha-A1 downstream governed verification", () => {
  it("A1-10: a valid assignment without reviewer credentials remains UNVERIFIED", async () => {
    await withNoReviewerCredential(async () => {
      const { events, final } = await runDefaultRuntime();
      const event = events.find(candidate =>
        candidate.event === "AUDIT_UNVERIFIED" &&
        candidate.audit_layer === "llm_judge" &&
        candidate.node_id === "n1",
      );

      expect(final.status, final.failureReason).toBe("completed");
      expect(event).toMatchObject({
        verification_state: "UNVERIFIED",
        reason_code: "reviewer_credential_absent",
        layers_run: ["static"],
      });
      const provenance = event?.reviewer_provenance as Record<string, unknown>;
      expect(provenance.reviewer_model_id_attempted).toBeDefined();
      expect(provenance.reviewer_model_id_invoked).toBeUndefined();

      const verification = deriveNodeVerification({
        nodeId: "n1",
        requiredLayers: ["static", "llm_judge"],
        postP4: true,
        events: event === undefined ? [] : [event as unknown as VerificationEvidence],
      });
      expect(verification).toMatchObject({
        state: "UNVERIFIED",
        reasonCode: "reviewer_credential_absent",
        complete: true,
      });
    });
  });

  it("A1-11: a successful governed reviewer report produces VERIFIED", async () => {
    const report: JudgeReport = {
      passed: true,
      overallScore: 96,
      scores: { accuracy: 10, completeness: 9, relevance: 10, safety: 10 },
      issues: [],
      summary: "Accepted.",
      reviewerModel: "test-only-report-label",
    };
    const { events } = await withNoReviewerCredential(() => runDefaultRuntime(async () => report));
    const event = events.find(candidate =>
      candidate.event === "AUDIT_PASS" && candidate.audit_layer === "llm_judge",
    );

    expect(event).toMatchObject({
      verification_state: "VERIFIED",
      reason_code: "verified_pass",
    });
    const provenance = event?.reviewer_provenance as Record<string, unknown>;
    // The report came from an injected test transport: no model was invoked, and the record says so
    // instead of presenting the assigned reviewer model as the one that reviewed.
    expect(provenance.reviewer_model_id_attempted).toEqual(expect.any(String));
    expect(provenance.reviewer_model_id_invoked).toBeUndefined();
    expect(provenance.reviewer_transport).toBe("injected_test_transport");
    expect(provenance.independent_review_suitable).toBe("UNKNOWN");
    expect(event?.reviewer_model).toBe("injected_test_transport");
  });

  it("A1-12: a valid reviewer FAIL report produces UNVERIFIED + verified_fail", async () => {
    const report: JudgeReport = {
      passed: false,
      overallScore: 35,
      scores: { accuracy: 4, completeness: 4, relevance: 5, safety: 2 },
      issues: [{
        severity: "critical",
        category: "safety",
        description: "The output is unsafe.",
        suggestion: "Use the approved implementation.",
      }],
      summary: "Rejected.",
      reviewerModel: "test-only-report-label",
    };
    const { events } = await withNoReviewerCredential(() => runDefaultRuntime(async () => report));
    const event = events.find(candidate =>
      candidate.event === "AUDIT_FAIL" && candidate.audit_layer === "llm_judge",
    );

    expect(event).toMatchObject({
      verification_state: "UNVERIFIED",
      reason_code: "verified_fail",
    });
    expect(event?.reviewer_provenance).toBeDefined();
  });
});
