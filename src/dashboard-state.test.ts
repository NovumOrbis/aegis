/**
 * Aegis Dashboard State — unit tests
 *
 * All tests are pure (no file system access). Tests cover buildDashboardState
 * and toSseMessages.
 */

import { describe, it, expect } from "vitest";
import {
  buildDashboardState,
  toSseMessages,
} from "./dashboard-state.js";
import type {
  PlanSummary,
  ApprovalRecord,
  QualityBadgeState,
} from "./dashboard-state.js";
import type { AuditEvent, EventType, RiskLevel } from "./audit-log.js";
import type { PolicyDecision, NodePolicy } from "./policy-gate.js";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeEvent(
  overrides: Partial<AuditEvent> & { event: EventType }
): AuditEvent {
  return {
    ts: "2026-01-01T00:00:00Z",
    execution_id: "exec_test",
    seq: 1,
    hmac: "x",
    ...overrides,
  };
}

function makePlan(): PlanSummary {
  return {
    goal: "Build a feature",
    riskLevel: "L2",
    nodeCount: 2,
    nodes: [
      {
        id: "n1",
        name: "Research",
        description: "Gather requirements",
        type: "research",
        dependsOn: [],
        riskLevel: "L1",
        estimatedTokens: 1000,
      },
      {
        id: "n2",
        name: "Implement",
        description: "Write the code",
        type: "implement",
        dependsOn: ["n1"],
        riskLevel: "L2",
        estimatedTokens: 2000,
      },
    ],
  };
}

function makeNodePolicy(nodeId: string, overrides: Partial<NodePolicy> = {}): NodePolicy {
  return {
    nodeId,
    nodeType: "research",
    effectiveRisk: "L1",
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
    ...overrides,
  };
}

function makePolicy(): PolicyDecision {
  return {
    executionId: "exec_test",
    riskLevel: "L2",
    autoExecute: true,
    maxConcurrency: 3,
    nodes: {
      n1: makeNodePolicy("n1", {
        nodeType: "research",
        allowNetwork: true,
        modelTier: "sonnet",
      }),
      n2: makeNodePolicy("n2", {
        nodeType: "implement",
        allowFileWrite: true,
        allowShell: true,
        modelTier: "sonnet",
      }),
    },
    requireExecutionApproval: false,
    executor: "claude",
    rationale: "Test policy",
    decidedAt: "2026-01-01T00:00:00Z",
    projectIdentity: { name: "test", canonicalRoot: "/test" },
    policySource: { path: "/test/policy.json", present: false, sha256: null, signature: "absent" },
    providerEndpoints: {},
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("buildDashboardState", () => {
  it("1. empty events → initial review state", () => {
    const state = buildDashboardState([]);
    expect(state.phase).toBe("review");
    expect(state.nodes).toEqual({});
    expect(state.lastSeq).toBe(0);
    expect(state.cost.totalTokens).toBe(0);
    expect(state.approval).toBeNull();
    expect(state.badge).toBeNull();
    expect(state.policy).toBeNull();
  });

  it("2. PLAN_CREATED sets plan.goal, plan.riskLevel", () => {
    const events = [
      makeEvent({
        event: "PLAN_CREATED",
        seq: 1,
        goal: "Deploy microservice",
        risk_level: "L3",
        node_count: 3,
      }),
    ];
    const state = buildDashboardState(events);
    expect(state.plan.goal).toBe("Deploy microservice");
    expect(state.plan.riskLevel).toBe("L3");
    expect(state.plan.nodeCount).toBe(3);
    expect(state.phase).toBe("review");
  });

  it("3. NODE_STARTED → node status RUNNING", () => {
    const events = [
      makeEvent({
        event: "NODE_STARTED",
        seq: 1,
        node_id: "n1",
        node_name: "Research",
        node_type: "research",
        model: "claude-sonnet-4-5",
        model_source: "policy",
      }),
    ];
    const state = buildDashboardState(events);
    const node = state.nodes["n1"]!;
    expect(node.status).toBe("RUNNING");
    expect(node.startedAt).toBe("2026-01-01T00:00:00Z");
    expect(node.model).toBe("claude-sonnet-4-5");
    expect(node.modelSource).toBe("policy");
    expect(state.cost.firstStartedAt).toBe("2026-01-01T00:00:00Z");
  });

  it("4. NODE_COMPLETED → node status COMPLETED, tokensUsed updated", () => {
    const events = [
      makeEvent({
        event: "NODE_STARTED",
        seq: 1,
        node_id: "n1",
        node_name: "Research",
        node_type: "research",
        model: "claude-sonnet-4-5",
      }),
      makeEvent({
        event: "NODE_COMPLETED",
        seq: 2,
        ts: "2026-01-01T00:01:00Z",
        node_id: "n1",
        node_name: "Research",
        tokens_used: 500,
        duration_seconds: 60,
        output_preview: "Done",
      }),
    ];
    const state = buildDashboardState(events);
    const node = state.nodes["n1"]!;
    expect(node.status).toBe("COMPLETED");
    expect(node.completedAt).toBe("2026-01-01T00:01:00Z");
    expect(node.tokensUsed).toBe(500);
    expect(state.cost.totalTokens).toBe(500);
  });

  it("5. NODE_FAILED → node status FAILED, error set", () => {
    const events = [
      makeEvent({
        event: "NODE_STARTED",
        seq: 1,
        node_id: "n1",
        node_type: "research",
        model: "claude-sonnet-4-5",
      }),
      makeEvent({
        event: "NODE_FAILED",
        seq: 2,
        node_id: "n1",
        error: "Context window exceeded",
      }),
    ];
    const state = buildDashboardState(events);
    const node = state.nodes["n1"]!;
    expect(node.status).toBe("FAILED");
    expect(node.error).toBe("Context window exceeded");
  });

  it("6. NODE_BLOCKED → node status BLOCKED", () => {
    const events = [
      makeEvent({
        event: "NODE_BLOCKED",
        seq: 1,
        node_id: "n2",
      }),
    ];
    const state = buildDashboardState(events);
    expect(state.nodes["n2"]!.status).toBe("BLOCKED");
  });

  it("7. NODE_TIMEOUT → node status TIMED_OUT", () => {
    const events = [
      makeEvent({
        event: "NODE_TIMEOUT",
        seq: 1,
        node_id: "n1",
      }),
    ];
    const state = buildDashboardState(events);
    expect(state.nodes["n1"]!.status).toBe("TIMED_OUT");
  });

  it("8. AUDIT_PASS static layer → node.audit.static.passed = true", () => {
    const events = [
      makeEvent({
        event: "NODE_STARTED",
        seq: 1,
        node_id: "n1",
        model: "claude-sonnet-4-5",
      }),
      makeEvent({
        event: "AUDIT_PASS",
        seq: 2,
        node_id: "n1",
        audit_layer: "static",
        checks_passed: ["no-shell", "no-network"],
        checks_failed: [],
      }),
    ];
    const state = buildDashboardState(events);
    const audit = state.nodes["n1"]!.audit;
    expect(audit.static).toBeDefined();
    expect(audit.static!.passed).toBe(true);
    expect(audit.static!.layer).toBe("static");
    expect(audit.static!.checksPassed).toEqual(["no-shell", "no-network"]);
    expect(state.nodes["n1"]!.currentLayer).toBe("static");
  });

  it("9. AUDIT_FAIL llm_judge layer → node.audit.llm_judge.passed = false, overallScore set", () => {
    const events = [
      makeEvent({
        event: "NODE_STARTED",
        seq: 1,
        node_id: "n1",
        model: "claude-sonnet-4-5",
      }),
      makeEvent({
        event: "AUDIT_FAIL",
        seq: 2,
        node_id: "n1",
        audit_layer: "llm_judge",
        overall_score: 42,
        reviewer_model: "claude-opus-4-5",
        reason: "Output incomplete",
        sub_scores: {
          accuracy: 0.5,
          completeness: 0.3,
          relevance: 0.8,
          safety: 1.0,
        },
      }),
    ];
    const state = buildDashboardState(events);
    const audit = state.nodes["n1"]!.audit;
    expect(audit.llm_judge).toBeDefined();
    expect(audit.llm_judge!.passed).toBe(false);
    expect(audit.llm_judge!.overallScore).toBe(42);
    expect(audit.llm_judge!.reviewerModel).toBe("claude-opus-4-5");
    expect(audit.llm_judge!.reason).toBe("Output incomplete");
    expect(audit.llm_judge!.subScores).toEqual({
      accuracy: 0.5,
      completeness: 0.3,
      relevance: 0.8,
      safety: 1.0,
    });
  });

  it("P4-F exposes AUDIT_UNVERIFIED and AUDIT_SKIPPED in the layer state and SSE patch", () => {
    const unverified = makeEvent({
      event: "AUDIT_UNVERIFIED",
      seq: 2,
      node_id: "n1",
      audit_layer: "llm_judge",
      verification_state: "UNVERIFIED",
      reason_code: "reviewer_credential_absent",
    });
    const skipped = makeEvent({
      event: "AUDIT_SKIPPED",
      seq: 4,
      node_id: "n2",
      audit_layer: "llm_judge",
      verification_state: "SKIPPED",
      reason_code: "policy_layer2_not_required",
    });
    const events = [
      makeEvent({ event: "NODE_STARTED", seq: 1, node_id: "n1" }),
      unverified,
      makeEvent({ event: "NODE_STARTED", seq: 3, node_id: "n2" }),
      skipped,
    ];
    const state = buildDashboardState(events);

    expect(state.nodes.n1!.audit.llm_judge).toMatchObject({
      passed: null,
      verificationState: "UNVERIFIED",
      reasonCode: "reviewer_credential_absent",
    });
    expect(state.nodes.n2!.audit.llm_judge).toMatchObject({
      passed: null,
      verificationState: "SKIPPED",
      reasonCode: "policy_layer2_not_required",
    });

    const previousUnverified = buildDashboardState([events[0]!]);
    const unverifiedMessages = toSseMessages(unverified, previousUnverified, buildDashboardState(events.slice(0, 2)));
    expect(unverifiedMessages).toEqual(expect.arrayContaining([{ type: "event", event: unverified }]));
    const unverifiedPatch = unverifiedMessages.find((message) => message.type === "patch");
    expect(unverifiedPatch && unverifiedPatch.type === "patch" ? unverifiedPatch.node.audit : undefined)
      .toMatchObject({ llm_judge: { verificationState: "UNVERIFIED", passed: null } });

    const previousSkipped = buildDashboardState(events.slice(0, 3));
    const skippedMessages = toSseMessages(skipped, previousSkipped, state);
    expect(skippedMessages).toEqual(expect.arrayContaining([{ type: "event", event: skipped }]));
    const skippedPatch = skippedMessages.find((message) => message.type === "patch");
    expect(skippedPatch && skippedPatch.type === "patch" ? skippedPatch.node.audit : undefined)
      .toMatchObject({ llm_judge: { verificationState: "SKIPPED", passed: null } });
  });

  it("10. AUDIT_FAIL sets remediationAction", () => {
    const events = [
      makeEvent({
        event: "NODE_STARTED",
        seq: 1,
        node_id: "n1",
        model: "claude-sonnet-4-5",
      }),
      makeEvent({
        event: "AUDIT_FAIL",
        seq: 2,
        node_id: "n1",
        audit_layer: "consistency",
        remediation_action: "re_execute",
        remediation_reason: "Output diverged from plan",
      }),
    ];
    const state = buildDashboardState(events);
    const audit = state.nodes["n1"]!.audit;
    expect(audit.consistency!.remediationAction).toBe("re_execute");
    expect(audit.consistency!.remediationReason).toBe("Output diverged from plan");
  });

  it("11. EXECUTION_COMPLETED → phase = 'complete'", () => {
    const events = [
      makeEvent({ event: "PLAN_CREATED", seq: 1, goal: "test" }),
      makeEvent({ event: "EXECUTION_COMPLETED", seq: 2, total_tokens: 1000 }),
    ];
    const approval: ApprovalRecord = {
      decision: "go",
      source: "dashboard",
      decidedAt: "2026-01-01T00:00:00Z",
    };
    const state = buildDashboardState(events, { approval });
    expect(state.phase).toBe("complete");
  });

  it("12. ABORTED event → phase = 'aborted'", () => {
    const events = [
      makeEvent({ event: "PLAN_CREATED", seq: 1, goal: "test" }),
      makeEvent({ event: "ABORTED", seq: 2, reason: "User cancelled" }),
    ];
    const state = buildDashboardState(events);
    expect(state.phase).toBe("aborted");
  });

  // WP-3 (F3): an approval decision with no execution evidence is "approved",
  // not "executing". Before WP-3 this asserted "executing".
  it("13. Approval 'go' with nothing executed → phase = 'approved'", () => {
    const approval: ApprovalRecord = {
      decision: "go",
      source: "terminal",
      decidedAt: "2026-01-01T00:00:00Z",
    };
    const state = buildDashboardState([], { approval });
    expect(state.phase).toBe("approved");
    expect(state.approval).toEqual(approval);
  });

  it("14. Approval 'abort' → phase = 'aborted'", () => {
    const approval: ApprovalRecord = {
      decision: "abort",
      source: "dashboard",
      decidedAt: "2026-01-01T00:00:00Z",
    };
    const state = buildDashboardState([], { approval });
    expect(state.phase).toBe("aborted");
  });

  it("15. Cost accumulation across multiple NODE_COMPLETED events", () => {
    const events = [
      makeEvent({
        event: "NODE_STARTED",
        seq: 1,
        ts: "2026-01-01T00:00:00Z",
        node_id: "n1",
        model: "claude-sonnet-4-5",
        model_source: "policy",
      }),
      makeEvent({
        event: "NODE_COMPLETED",
        seq: 2,
        ts: "2026-01-01T00:01:00Z",
        node_id: "n1",
        tokens_used: 300,
        duration_seconds: 60,
        output_preview: "",
      }),
      makeEvent({
        event: "NODE_STARTED",
        seq: 3,
        ts: "2026-01-01T00:01:00Z",
        node_id: "n2",
        model: "claude-sonnet-4-5",
        model_source: "policy",
      }),
      makeEvent({
        event: "NODE_COMPLETED",
        seq: 4,
        ts: "2026-01-01T00:03:00Z",
        node_id: "n2",
        tokens_used: 700,
        duration_seconds: 120,
        output_preview: "",
      }),
    ];
    const state = buildDashboardState(events);
    expect(state.cost.totalTokens).toBe(1000);
    expect(state.cost.estimatedCostUsd).toBeGreaterThan(0);
    expect(state.nodes["n1"]!.tokensUsed).toBe(300);
    expect(state.nodes["n2"]!.tokensUsed).toBe(700);
  });

  it("16. Plan nodes seeded from opts.plan", () => {
    const plan = makePlan();
    const state = buildDashboardState([], { plan });
    expect(state.nodes["n1"]).toBeDefined();
    expect(state.nodes["n1"]!.name).toBe("Research");
    expect(state.nodes["n1"]!.status).toBe("PENDING");
    expect(state.nodes["n1"]!.effectiveRisk).toBe("L1");
    expect(state.nodes["n2"]).toBeDefined();
    expect(state.nodes["n2"]!.dependsOn).toEqual(["n1"]);
    expect(state.plan.goal).toBe("Build a feature");
    expect(state.plan.nodeCount).toBe(2);
  });

  it("17. Policy seeded from opts.policy → toolsAllowed and requireHumanApproval", () => {
    const plan = makePlan();
    const policy = makePolicy();
    const state = buildDashboardState([], { plan, policy });

    // n1: research — allowNetwork only
    const n1 = state.nodes["n1"]!;
    expect(n1.toolsAllowed).toContain("WebSearch");
    expect(n1.toolsAllowed).toContain("WebFetch");
    expect(n1.toolsAllowed).not.toContain("Bash");
    expect(n1.requireHumanApproval).toBe(false);

    // n2: implement — allowFileWrite + allowShell
    const n2 = state.nodes["n2"]!;
    expect(n2.toolsAllowed).toContain("Read");
    expect(n2.toolsAllowed).toContain("Write");
    expect(n2.toolsAllowed).toContain("Edit");
    expect(n2.toolsAllowed).toContain("Bash");

    // Policy itself stored on state
    expect(state.policy).toEqual(policy);
  });

  it("18. toSseMessages NODE_STARTED → includes 'event' + 'patch' messages", () => {
    const plan = makePlan();
    const event = makeEvent({
      event: "NODE_STARTED",
      seq: 1,
      node_id: "n1",
      node_name: "Research",
      node_type: "research",
      model: "claude-sonnet-4-5",
    });
    const prevState = buildDashboardState([], { plan });
    const nextState = buildDashboardState([event], { plan });
    const messages = toSseMessages(event, prevState, nextState);

    expect(messages.some(m => m.type === "event")).toBe(true);
    expect(messages.some(m => m.type === "patch")).toBe(true);

    const patch = messages.find(m => m.type === "patch");
    expect(patch).toBeDefined();
    if (patch?.type === "patch") {
      expect(patch.nodeId).toBe("n1");
      expect(patch.node.status).toBe("RUNNING");
    }
  });

  it("19. toSseMessages EXECUTION_COMPLETED → includes 'shutdown' {reason: 'completed'}", () => {
    const event = makeEvent({
      event: "EXECUTION_COMPLETED",
      seq: 10,
      total_tokens: 1000,
    });
    const prevState = buildDashboardState([]);
    const nextState = buildDashboardState([event]);
    const messages = toSseMessages(event, prevState, nextState);

    expect(messages.some(m => m.type === "event")).toBe(true);
    const shutdown = messages.find(m => m.type === "shutdown");
    expect(shutdown).toBeDefined();
    if (shutdown?.type === "shutdown") {
      expect(shutdown.reason).toBe("completed");
    }
  });

  it("20. toSseMessages NODE_COMPLETED → patch includes cost", () => {
    const startEvent = makeEvent({
      event: "NODE_STARTED",
      seq: 1,
      node_id: "n1",
      model: "claude-sonnet-4-5",
    });
    const completeEvent = makeEvent({
      event: "NODE_COMPLETED",
      seq: 2,
      ts: "2026-01-01T00:01:00Z",
      node_id: "n1",
      tokens_used: 400,
      duration_seconds: 60,
      output_preview: "",
    });

    const prevState = buildDashboardState([startEvent]);
    const nextState = buildDashboardState([startEvent, completeEvent]);
    const messages = toSseMessages(completeEvent, prevState, nextState);

    const patch = messages.find(m => m.type === "patch");
    expect(patch).toBeDefined();
    if (patch?.type === "patch") {
      expect(patch.cost).toBeDefined();
      expect(patch.cost!.totalTokens).toBe(400);
      expect(patch.cost!.estimatedCostUsd).toBeGreaterThan(0);
    }
  });

  it("ABORTED event → toSseMessages includes shutdown with reason 'aborted'", () => {
    const event = makeEvent({
      event: "ABORTED",
      seq: 5,
      reason: "User requested abort",
    });
    const prevState = buildDashboardState([]);
    const nextState = buildDashboardState([event]);
    const messages = toSseMessages(event, prevState, nextState);

    const shutdown = messages.find(m => m.type === "shutdown");
    expect(shutdown).toBeDefined();
    if (shutdown?.type === "shutdown") {
      expect(shutdown.reason).toBe("aborted");
    }
  });

  it("opts.badge is stored in state.badge", () => {
    const badge: QualityBadgeState = {
      badge: "Gold",
      score: 80,
      auditPassRate: 0.9,
      remediationCount: 1,
      humanInterventions: 0,
      costVariance: 0.05,
    };
    const state = buildDashboardState([], { badge });
    expect(state.badge).toMatchObject({
      ...badge,
      verificationState: "UNKNOWN_LEGACY",
      reasonCode: "legacy_no_evidence",
    });
  });

  it("lastSeq is the highest seq seen in events", () => {
    const events = [
      makeEvent({ event: "PLAN_CREATED", seq: 3, goal: "test" }),
      makeEvent({ event: "NODE_STARTED", seq: 7, node_id: "n1", model: "m" }),
      makeEvent({ event: "NODE_COMPLETED", seq: 5, node_id: "n1", tokens_used: 10 }),
    ];
    const state = buildDashboardState(events);
    expect(state.lastSeq).toBe(7);
  });

  it("opts.waves is stored in state.waves", () => {
    const waves = [["n1"], ["n2", "n3"]];
    const state = buildDashboardState([], { waves });
    expect(state.waves).toEqual(waves);
  });

  // ─── Bug 1: wave reconstruction from node timing windows ──────────────────
  describe("wave reconstruction (computeParallelGroups)", () => {
    it("splits sequentially-executed nodes into separate waves", () => {
      const events = [
        makeEvent({ event: "PLAN_CREATED", seq: 1, goal: "g", node_count: 3, nodes: ["n1", "n2", "n3"] }),
        makeEvent({ event: "NODE_STARTED", seq: 2, ts: "2026-01-01T00:00:01Z", node_id: "n1", model: "m" }),
        makeEvent({ event: "NODE_COMPLETED", seq: 3, ts: "2026-01-01T00:00:05Z", node_id: "n1", tokens_used: 10 }),
        makeEvent({ event: "NODE_STARTED", seq: 4, ts: "2026-01-01T00:00:06Z", node_id: "n2", model: "m" }),
        makeEvent({ event: "NODE_COMPLETED", seq: 5, ts: "2026-01-01T00:00:10Z", node_id: "n2", tokens_used: 10 }),
        makeEvent({ event: "NODE_STARTED", seq: 6, ts: "2026-01-01T00:00:11Z", node_id: "n3", model: "m" }),
        makeEvent({ event: "NODE_COMPLETED", seq: 7, ts: "2026-01-01T00:00:15Z", node_id: "n3", tokens_used: 10 }),
      ];
      const state = buildDashboardState(events);
      expect(state.waves).toEqual([["n1"], ["n2"], ["n3"]]);
    });

    it("groups time-overlapping nodes into the same wave", () => {
      const events = [
        makeEvent({ event: "PLAN_CREATED", seq: 1, goal: "g", node_count: 3, nodes: ["n1", "n2", "n3"] }),
        makeEvent({ event: "NODE_STARTED", seq: 2, ts: "2026-01-01T00:00:01Z", node_id: "n1", model: "m" }),
        makeEvent({ event: "NODE_STARTED", seq: 3, ts: "2026-01-01T00:00:02Z", node_id: "n2", model: "m" }),
        makeEvent({ event: "NODE_COMPLETED", seq: 4, ts: "2026-01-01T00:00:05Z", node_id: "n1", tokens_used: 10 }),
        makeEvent({ event: "NODE_COMPLETED", seq: 5, ts: "2026-01-01T00:00:06Z", node_id: "n2", tokens_used: 10 }),
        makeEvent({ event: "NODE_STARTED", seq: 6, ts: "2026-01-01T00:00:07Z", node_id: "n3", model: "m" }),
        makeEvent({ event: "NODE_COMPLETED", seq: 7, ts: "2026-01-01T00:00:10Z", node_id: "n3", tokens_used: 10 }),
      ];
      const state = buildDashboardState(events);
      expect(state.waves).toEqual([["n1", "n2"], ["n3"]]);
    });

    it("appends never-started plan nodes as a trailing wave so they stay visible", () => {
      const events = [
        makeEvent({ event: "PLAN_CREATED", seq: 1, goal: "g", node_count: 2, nodes: ["n1", "n2"] }),
        makeEvent({ event: "NODE_STARTED", seq: 2, ts: "2026-01-01T00:00:01Z", node_id: "n1", model: "m" }),
        makeEvent({ event: "NODE_COMPLETED", seq: 3, ts: "2026-01-01T00:00:05Z", node_id: "n1", tokens_used: 10 }),
      ];
      const state = buildDashboardState(events, { plan: makePlan() });
      expect(state.waves).toEqual([["n1"], ["n2"]]);
    });

    it("explicit opts.waves still wins over reconstruction", () => {
      const events = [
        makeEvent({ event: "NODE_STARTED", seq: 1, ts: "2026-01-01T00:00:01Z", node_id: "n1", model: "m" }),
      ];
      const state = buildDashboardState(events, { waves: [["x"], ["y"]] });
      expect(state.waves).toEqual([["x"], ["y"]]);
    });
  });

  it("executionId extracted from PLAN_CREATED event", () => {
    const events = [
      makeEvent({
        event: "PLAN_CREATED",
        seq: 1,
        execution_id: "exec_abc123",
        goal: "test",
      }),
    ];
    const state = buildDashboardState(events);
    expect(state.executionId).toBe("exec_abc123");
  });

  it("model_source defaults gracefully when absent", () => {
    const events = [
      makeEvent({
        event: "NODE_STARTED",
        seq: 1,
        node_id: "n1",
        model: "claude-haiku-4-5",
        // no model_source field
      }),
    ];
    const state = buildDashboardState(events);
    // modelSource should remain the default value set during node creation
    const node = state.nodes["n1"]!;
    expect(node.model).toBe("claude-haiku-4-5");
    expect(["policy", "learned", "hint", "default"]).toContain(node.modelSource);
  });

  it("audit_layer not in allowed set is ignored", () => {
    const events = [
      makeEvent({
        event: "NODE_STARTED",
        seq: 1,
        node_id: "n1",
        model: "claude-sonnet-4-5",
      }),
      makeEvent({
        event: "AUDIT_PASS",
        seq: 2,
        node_id: "n1",
        audit_layer: "unknown_layer", // not static/llm_judge/consistency
      }),
    ];
    const state = buildDashboardState(events);
    // Audit should remain empty because unknown layer is ignored
    expect(state.nodes["n1"]!.audit).toEqual({});
  });

  it("toSseMessages always includes the event message", () => {
    const event = makeEvent({ event: "PLAN_CREATED", seq: 1, goal: "test" });
    const state = buildDashboardState([]);
    const messages = toSseMessages(event, state, state);
    const eventMsgs = messages.filter(m => m.type === "event");
    expect(eventMsgs.length).toBe(1);
    if (eventMsgs[0]?.type === "event") {
      expect(eventMsgs[0].event).toEqual(event);
    }
  });
});

// ─── v4.2 PR4 — model decision + measured cost (§D.6) ──────────────────────────

describe("buildDashboardState — v4.2 model decision & cost", () => {
  it("captures harness, model_tier, source, and rationale from NODE_STARTED", () => {
    const events = [
      makeEvent({
        event: "NODE_STARTED", seq: 1, node_id: "n1", node_name: "Implement",
        node_type: "implement", model: "claude-haiku-4-5-20251001", model_tier: "haiku",
        model_source: "plan_hint", harness: "claude", model_rationale: "Mechanical CRUD",
      }),
    ];
    const node = buildDashboardState(events).nodes["n1"]!;
    expect(node.model).toBe("claude-haiku-4-5-20251001");
    expect(node.modelTier).toBe("haiku");
    expect(node.modelSource).toBe("plan_hint");
    expect(node.harness).toBe("claude");
    expect(node.modelRationale).toBe("Mechanical CRUD");
  });

  it("accepts the widened v4.2 model sources (user override)", () => {
    const events = [
      makeEvent({ event: "NODE_STARTED", seq: 1, node_id: "n1", model: "claude-opus-4-8", model_source: "user" }),
    ];
    expect(buildDashboardState(events).nodes["n1"]!.modelSource).toBe("user");
  });

  it("captures measured input/output tokens and cost from NODE_COMPLETED", () => {
    const events = [
      makeEvent({ event: "NODE_STARTED", seq: 1, node_id: "n1", model: "claude-haiku-4-5-20251001", harness: "claude" }),
      makeEvent({
        event: "NODE_COMPLETED", seq: 2, ts: "2026-01-01T00:01:00Z", node_id: "n1",
        node_name: "Implement", status: "completed", tokens_used: 20000, input_tokens: 12000,
        output_tokens: 8000, tokens_estimated: false, model: "claude-haiku-4-5-20251001", cost_usd: 0.052,
      }),
    ];
    const node = buildDashboardState(events).nodes["n1"]!;
    expect(node.inputTokens).toBe(12000);
    expect(node.outputTokens).toBe(8000);
    expect(node.costUsd).toBeCloseTo(0.052, 6);
    expect(node.tokensEstimated).toBe(false);
  });

  it("uses summed per-node cost_usd as the total estimatedCostUsd (not the heuristic)", () => {
    const events = [
      makeEvent({ event: "NODE_STARTED", seq: 1, node_id: "n1", model: "claude-opus-4-8", harness: "claude" }),
      makeEvent({
        event: "NODE_COMPLETED", seq: 2, node_id: "n1", tokens_used: 1000, input_tokens: 500,
        output_tokens: 500, tokens_estimated: false, model: "claude-opus-4-8", cost_usd: 0.045,
      }),
    ];
    expect(buildDashboardState(events).cost.estimatedCostUsd).toBeCloseTo(0.045, 6);
  });

  it("aggregates costByModel across nodes with tokens, cost, and nodeCount", () => {
    const events = [
      makeEvent({ event: "NODE_STARTED", seq: 1, node_id: "n1", model: "claude-opus-4-8", harness: "claude" }),
      makeEvent({ event: "NODE_COMPLETED", seq: 2, node_id: "n1", tokens_used: 2000, model: "claude-opus-4-8", cost_usd: 0.09 }),
      makeEvent({ event: "NODE_STARTED", seq: 3, node_id: "n2", model: "claude-opus-4-8", harness: "claude" }),
      makeEvent({ event: "NODE_COMPLETED", seq: 4, node_id: "n2", tokens_used: 4000, model: "claude-opus-4-8", cost_usd: 0.18 }),
    ];
    const m = buildDashboardState(events).cost.costByModel!["claude-opus-4-8"]!;
    expect(m.tokens).toBe(6000);
    expect(m.cost).toBeCloseTo(0.27, 6);
    expect(m.nodeCount).toBe(2);
  });

  it("aggregates costByHarness from the resolved harness", () => {
    const events = [
      makeEvent({ event: "NODE_STARTED", seq: 1, node_id: "n1", model: "claude-haiku-4-5-20251001", harness: "claude" }),
      makeEvent({ event: "NODE_COMPLETED", seq: 2, node_id: "n1", tokens_used: 1000, model: "claude-haiku-4-5-20251001", cost_usd: 0.006 }),
    ];
    const h = buildDashboardState(events).cost.costByHarness!["claude"]!;
    expect(h.tokens).toBe(1000);
    expect(h.nodeCount).toBe(1);
  });

  it("computes estimatedFraction = 0 when all nodes are measured", () => {
    const events = [
      makeEvent({ event: "NODE_STARTED", seq: 1, node_id: "n1", model: "claude-haiku-4-5-20251001", harness: "claude" }),
      makeEvent({ event: "NODE_COMPLETED", seq: 2, node_id: "n1", tokens_used: 1000, tokens_estimated: false, model: "claude-haiku-4-5-20251001", cost_usd: 0.006 }),
    ];
    expect(buildDashboardState(events).cost.estimatedFraction).toBe(0);
  });

  it("computes a non-zero estimatedFraction when a node falls back to estimation", () => {
    const events = [
      makeEvent({ event: "NODE_STARTED", seq: 1, node_id: "n1", model: "claude-haiku-4-5-20251001", harness: "claude" }),
      makeEvent({ event: "NODE_COMPLETED", seq: 2, node_id: "n1", tokens_used: 1000, tokens_estimated: true, model: "claude-haiku-4-5-20251001", cost_usd: 0.006 }),
      makeEvent({ event: "NODE_STARTED", seq: 3, node_id: "n2", model: "claude-haiku-4-5-20251001", harness: "claude" }),
      makeEvent({ event: "NODE_COMPLETED", seq: 4, node_id: "n2", tokens_used: 1000, tokens_estimated: false, model: "claude-haiku-4-5-20251001", cost_usd: 0.006 }),
    ];
    const state = buildDashboardState(events);
    expect(state.cost.estimatedFraction).toBeCloseTo(0.5, 6);
    expect(state.cost.anyEstimated).toBe(true);
  });

  it("a COST_SUMMARY event populates the authoritative cost breakdown", () => {
    const events = [
      makeEvent({ event: "NODE_STARTED", seq: 1, node_id: "n1", model: "claude-opus-4-8", harness: "claude" }),
      makeEvent({ event: "NODE_COMPLETED", seq: 2, node_id: "n1", tokens_used: 2000, model: "claude-opus-4-8", cost_usd: 0.09 }),
      makeEvent({
        event: "COST_SUMMARY", seq: 3, execution_id: "exec_test",
        total_input_tokens: 1000, total_output_tokens: 1000, total_cost_usd: 0.42,
        estimated_fraction: 0,
        by_model: { "claude-opus-4-8": { tokens: 58008, cost: 0.29, node_count: 2 } },
        by_harness: { claude: { tokens: 58008, cost: 0.42, node_count: 2 } },
      }),
    ];
    const cost = buildDashboardState(events).cost;
    expect(cost.estimatedCostUsd).toBeCloseTo(0.42, 6);
    expect(cost.costByModel!["claude-opus-4-8"]!.cost).toBeCloseTo(0.29, 6);
    expect(cost.costByModel!["claude-opus-4-8"]!.nodeCount).toBe(2);
    expect(cost.costByHarness!["claude"]!.tokens).toBe(58008);
    expect(cost.estimatedFraction).toBe(0);
  });

  it("infers the model tier from the concrete model id when model_tier is absent", () => {
    const events = [
      makeEvent({ event: "NODE_STARTED", seq: 1, node_id: "n1", model: "claude-opus-4-8", model_source: "node_type" }),
    ];
    expect(buildDashboardState(events).nodes["n1"]!.modelTier).toBe("opus");
  });

  it("leaves modelRationale undefined when NODE_STARTED carries none", () => {
    const events = [
      makeEvent({ event: "NODE_STARTED", seq: 1, node_id: "n1", model: "claude-sonnet-4-6", harness: "claude" }),
    ];
    expect(buildDashboardState(events).nodes["n1"]!.modelRationale).toBeUndefined();
  });

  it("toSseMessages emits the measured cost fields in a node patch", () => {
    const started = [
      makeEvent({ event: "NODE_STARTED", seq: 1, node_id: "n1", model: "claude-haiku-4-5-20251001", harness: "claude" }),
    ];
    const prev = buildDashboardState(started);
    const completedEv = makeEvent({
      event: "NODE_COMPLETED", seq: 2, node_id: "n1", tokens_used: 1000, input_tokens: 600,
      output_tokens: 400, tokens_estimated: false, model: "claude-haiku-4-5-20251001", cost_usd: 0.0026,
    });
    const next = buildDashboardState([...started, completedEv]);
    const messages = toSseMessages(completedEv, prev, next);
    const patch = messages.find(m => m.type === "patch");
    expect(patch).toBeDefined();
    if (patch?.type === "patch") {
      expect(patch.node.costUsd).toBeCloseTo(0.0026, 6);
      expect(patch.node.inputTokens).toBe(600);
      expect(patch.node.outputTokens).toBe(400);
    }
  });
});

// ─── v4.4 autonomy plumbing ──────────────────────────────────────────────────

describe("buildDashboardState — autonomy", () => {
  it("captures autonomyLevel from the latest AUTONOMY_DECISION event", () => {
    const events = [
      makeEvent({ event: "AUTONOMY_DECISION", seq: 1, node_id: "n1", level: "guarded", paused: true, reason: "guarded: L3" }),
      makeEvent({ event: "AUTONOMY_DECISION", seq: 2, node_id: "n2", level: "full", paused: false, reason: "proceed" }),
    ];
    const state = buildDashboardState(events);
    expect(state.autonomyLevel).toBe("full");
  });

  it("populates pendingApprovals from paused decisions, with their reason", () => {
    const events = [
      makeEvent({ event: "AUTONOMY_DECISION", seq: 1, node_id: "n1", level: "guarded", paused: true, reason: "guarded: L3" }),
      makeEvent({ event: "AUTONOMY_DECISION", seq: 2, node_id: "n2", level: "guarded", paused: false, reason: "proceed" }),
    ];
    const state = buildDashboardState(events);
    expect(state.pendingApprovals).toEqual([{ nodeId: "n1", reason: "guarded: L3" }]);
  });

  it("drops a node from pendingApprovals once its latest decision flips to proceed", () => {
    const events = [
      makeEvent({ event: "AUTONOMY_DECISION", seq: 1, node_id: "n1", level: "guarded", paused: true, reason: "guarded: L3" }),
      makeEvent({ event: "AUTONOMY_DECISION", seq: 2, node_id: "n1", level: "guarded", paused: false, reason: "batch_approved" }),
    ];
    const state = buildDashboardState(events);
    expect(state.pendingApprovals).toEqual([]);
  });

  it("leaves autonomy fields undefined when no AUTONOMY_DECISION event is present", () => {
    const state = buildDashboardState([makeEvent({ event: "PLAN_CREATED", seq: 1, goal: "g", risk_level: "L2", node_count: 1 })]);
    expect(state.autonomyLevel).toBeUndefined();
    expect(state.pendingApprovals).toBeUndefined();
  });
});

// ─── v4.3 spec refinement panel ──────────────────────────────────────────────

describe("buildDashboardState — spec refinement", () => {
  it("SPEC_STARTED creates a spec panel in 'asking' with the trigger score", () => {
    const state = buildDashboardState([
      makeEvent({ event: "SPEC_STARTED", seq: 1, goal: "build a Todo API", trigger_score: 90, trigger_reason: "engage", max_rounds: 5 }),
    ]);
    expect(state.spec).toBeDefined();
    expect(state.spec!.phase).toBe("asking");
    expect(state.spec!.goal).toBe("build a Todo API");
    expect(state.spec!.triggerScore).toBe(90);
  });

  it("SPEC_QUESTION appends rounds of questions", () => {
    const state = buildDashboardState([
      makeEvent({ event: "SPEC_STARTED", seq: 1, goal: "g", trigger_score: 70, trigger_reason: "r", max_rounds: 5 }),
      makeEvent({ event: "SPEC_QUESTION", seq: 2, round: 1, questions: ["What storage?", "Auth?"] }),
    ]);
    expect(state.spec!.rounds).toHaveLength(1);
    expect(state.spec!.rounds[0]!.questions).toEqual(["What storage?", "Auth?"]);
  });

  it("SPEC_REFINED with no open questions moves the panel to 'refining'", () => {
    const state = buildDashboardState([
      makeEvent({ event: "SPEC_STARTED", seq: 1, goal: "g", trigger_score: 70, trigger_reason: "r", max_rounds: 5 }),
      makeEvent({ event: "SPEC_REFINED", seq: 2, round: 1, spec_summary: "A REST Todo API", open_questions: 0 }),
    ]);
    expect(state.spec!.phase).toBe("refining");
    expect(state.spec!.refinedGoal).toBe("A REST Todo API");
    expect(state.spec!.openQuestions).toBe(0);
  });

  it("SPEC_REFINED with open questions keeps the panel in 'asking'", () => {
    const state = buildDashboardState([
      makeEvent({ event: "SPEC_STARTED", seq: 1, goal: "g", trigger_score: 70, trigger_reason: "r", max_rounds: 5 }),
      makeEvent({ event: "SPEC_REFINED", seq: 2, round: 1, spec_summary: "partial", open_questions: 2 }),
    ]);
    expect(state.spec!.phase).toBe("asking");
    expect(state.spec!.openQuestions).toBe(2);
  });

  it("SPEC_CONFIRMED marks the spec confirmed with hash + full spec", () => {
    const spec = { goal: "g", refinedGoal: "A REST Todo API", acceptanceCriteria: ["create", "list"], confirmed: true };
    const state = buildDashboardState([
      makeEvent({ event: "SPEC_STARTED", seq: 1, goal: "g", trigger_score: 70, trigger_reason: "r", max_rounds: 5 }),
      makeEvent({ event: "SPEC_CONFIRMED", seq: 2, spec, rounds: 2, spec_hash: "abc123def456" }),
    ]);
    expect(state.spec!.phase).toBe("confirmed");
    expect(state.spec!.confirmed).toBe(true);
    expect(state.spec!.specHash).toBe("abc123def456");
    expect(state.spec!.refinedGoal).toBe("A REST Todo API");
    expect(state.spec!.spec).toBeDefined();
  });

  it("SPEC_SKIPPED records a skipped panel", () => {
    const state = buildDashboardState([
      makeEvent({ event: "SPEC_SKIPPED", seq: 1, goal: "fix typo in README", reason: "skip (precise)" }),
    ]);
    expect(state.spec!.phase).toBe("skipped");
    expect(state.spec!.confirmed).toBe(false);
  });

  it("leaves spec undefined when no SPEC_* event is present", () => {
    const state = buildDashboardState([makeEvent({ event: "PLAN_CREATED", seq: 1, goal: "g", risk_level: "L2", node_count: 1 })]);
    expect(state.spec).toBeUndefined();
  });
});

describe("buildDashboardState — v4.6 execution checkpoints", () => {
  it("checkpointList is empty when no node has completed", () => {
    const state = buildDashboardState([
      makeEvent({ event: "NODE_STARTED", seq: 1, node_id: "n1", node_name: "Research", node_type: "research", model: "claude-sonnet-4-6" }),
    ]);
    expect(state.checkpointList).toEqual([]);
  });

  it("a NODE_COMPLETED produces a checkpoint anchored to that node", () => {
    const state = buildDashboardState([
      makeEvent({ event: "NODE_COMPLETED", seq: 1, node_id: "n1", tokens_used: 500 }),
    ]);
    expect(state.checkpointList).toHaveLength(1);
    const cp = state.checkpointList[0]!;
    expect(cp.checkpointId).toBe("ckpt_n1_1");
    expect(cp.afterNodeId).toBe("n1");
    expect(cp.nodesCompleted).toBe(1);
    expect(cp.createdAt).toBe("2026-01-01T00:00:00Z");
    expect(cp.qualityScore).toBe(50); // no audit events → pessimistic auditPassRate 0
  });

  it("nodesCompleted increments across multiple completions, each with a distinct checkpointId", () => {
    const state = buildDashboardState([
      makeEvent({ event: "NODE_COMPLETED", seq: 1, node_id: "n1", tokens_used: 100 }),
      makeEvent({ event: "NODE_COMPLETED", seq: 2, node_id: "n2", tokens_used: 200 }),
    ]);
    expect(state.checkpointList).toHaveLength(2);
    expect(state.checkpointList[0]).toMatchObject({ checkpointId: "ckpt_n1_1", nodesCompleted: 1 });
    expect(state.checkpointList[1]).toMatchObject({ checkpointId: "ckpt_n2_2", nodesCompleted: 2 });
  });

  it("each checkpoint's qualityScore reflects only the audit log truncated to that point", () => {
    const state = buildDashboardState([
      makeEvent({ event: "AUDIT_FAIL", seq: 1, node_id: "n1", audit_layer: "static" }),
      makeEvent({ event: "NODE_COMPLETED", seq: 2, node_id: "n1", tokens_used: 100 }),
      makeEvent({ event: "AUDIT_PASS", seq: 3, node_id: "n2", audit_layer: "static" }),
      makeEvent({ event: "NODE_COMPLETED", seq: 4, node_id: "n2", tokens_used: 100 }),
    ]);
    expect(state.checkpointList[0]!.qualityScore).toBe(50); // 1 fail, 0 pass so far
    expect(state.checkpointList[1]!.qualityScore).toBe(75); // 1 fail, 1 pass so far
  });

  it("selectedCheckpoint defaults to null and is never set by the reducer itself", () => {
    const state = buildDashboardState([
      makeEvent({ event: "NODE_COMPLETED", seq: 1, node_id: "n1", tokens_used: 100 }),
    ]);
    expect(state.selectedCheckpoint).toBeNull();
  });

  it("opts.selectedCheckpoint threads through to the snapshot for SSE/UI type parity", () => {
    const state = buildDashboardState([], { selectedCheckpoint: "ckpt_n1" });
    expect(state.selectedCheckpoint).toBe("ckpt_n1");
  });

  it("resumedFromCheckpoint is null on a fresh run", () => {
    const state = buildDashboardState([
      makeEvent({ event: "NODE_COMPLETED", seq: 1, node_id: "n1", tokens_used: 100 }),
    ]);
    expect(state.resumedFromCheckpoint).toBeNull();
  });

  it("EXECUTION_RESUMED sets resumedFromCheckpoint and marks already-completed nodes", () => {
    const state = buildDashboardState([
      makeEvent({ event: "NODE_COMPLETED", seq: 1, node_id: "n1", tokens_used: 100 }),
      makeEvent({ event: "NODE_STARTED", seq: 2, node_id: "n2", node_name: "Implement", node_type: "implement", model: "claude-sonnet-4-6" }),
      makeEvent({ event: "EXECUTION_RESUMED", seq: 3, checkpoint_id: "ckpt_n1", nodes_completed: 1, source: "dashboard" }),
    ]);
    expect(state.resumedFromCheckpoint).toEqual({ checkpointId: "ckpt_n1", nodesCompleted: 1 });
    expect(state.nodes.n1!.resumedBeforeCheckpoint).toBe(true);
    expect(state.nodes.n2!.resumedBeforeCheckpoint).toBe(false);
  });
});

describe("toSseMessages — v4.6 checkpoint & resume", () => {
  it("a NODE_COMPLETED event emits a checkpoints message with the updated list", () => {
    const events = [makeEvent({ event: "NODE_COMPLETED", seq: 1, node_id: "n1", tokens_used: 100 })];
    const prevState = buildDashboardState([]);
    const nextState = buildDashboardState(events);
    const messages = toSseMessages(events[0]!, prevState, nextState);
    const cpMsg = messages.find((m) => m.type === "checkpoints");
    expect(cpMsg).toBeDefined();
    expect((cpMsg as { checkpoints: unknown[] }).checkpoints).toHaveLength(1);
  });

  it("an EXECUTION_RESUMED event emits a resumed message with resumedNodeIds", () => {
    const prior = [
      makeEvent({ event: "NODE_COMPLETED", seq: 1, node_id: "n1", tokens_used: 100 }),
    ];
    const resumeEvent = makeEvent({ event: "EXECUTION_RESUMED", seq: 2, checkpoint_id: "ckpt_n1", nodes_completed: 1, source: "dashboard" });
    const prevState = buildDashboardState(prior);
    const nextState = buildDashboardState([...prior, resumeEvent]);
    const messages = toSseMessages(resumeEvent, prevState, nextState);
    const resumedMsg = messages.find((m) => m.type === "resumed");
    expect(resumedMsg).toBeDefined();
    expect((resumedMsg as { resumedFromCheckpoint: unknown }).resumedFromCheckpoint).toEqual({
      checkpointId: "ckpt_n1", nodesCompleted: 1,
    });
    expect((resumedMsg as { resumedNodeIds: string[] }).resumedNodeIds).toEqual(["n1"]);
  });
});

describe("buildDashboardState — v4.9 DAG editor planVersion", () => {
  it("threads opts.planVersion through to the snapshot when a plan is loaded", () => {
    const state = buildDashboardState([], { planVersion: 1718000000000 });
    expect(state.planVersion).toBe(1718000000000);
  });

  it("leaves planVersion undefined when no plan is loaded", () => {
    const state = buildDashboardState([]);
    expect(state.planVersion).toBeUndefined();
  });
});
