import { describe, expect, it } from "vitest";
import {
  MAX_UNVERIFIED_SCORE,
  PERSISTED_VERIFICATION_STATES,
  READ_SIDE_VERIFICATION_STATES,
  VERIFICATION_REASON_CODES,
  applyVerificationCap,
  badgeEligibility,
  deriveExecutionVerification,
  deriveNodeVerification,
  isLearningEligible,
  type VerificationEvidence,
} from "./verification-state.js";

const layer2 = (fields: Record<string, unknown>): VerificationEvidence => ({
  event: "AUDIT_PASS",
  audit_layer: "llm_judge",
  node_id: "n1",
  ...fields,
});

const required = { requiredLayers: ["static", "llm_judge"] as const, postP4: true };

describe("P4-B verification-state authority", () => {
  it("freezes persisted/read-side states and all 26 reason codes (16 + 2 CVC-1 planned-task codes + 6 PA-8 artifact codes + the I-01 recovery code + the read-side reviewer_test_transport)", () => {
    expect(PERSISTED_VERIFICATION_STATES).toEqual(["VERIFIED", "UNVERIFIED", "SKIPPED"]);
    expect(READ_SIDE_VERIFICATION_STATES).toEqual(["UNKNOWN_LEGACY"]);
    expect(VERIFICATION_REASON_CODES).toHaveLength(26);
    expect(new Set(VERIFICATION_REASON_CODES).size).toBe(26);
    expect(VERIFICATION_REASON_CODES.slice(16, 18)).toEqual([
      "planned_task_not_completed",
      "planned_task_binding_invalid",
    ]);
    expect(VERIFICATION_REASON_CODES.slice(24)).toEqual(["audit_not_run_after_recovery", "reviewer_test_transport"]);
    expect(VERIFICATION_REASON_CODES.slice(18, 24)).toEqual([
      "artifact_subject_absent",
      "artifact_subject_unreadable",
      "artifact_subject_changed",
      "artifact_subject_too_large",
      "artifact_subject_invalid",
      "artifact_subject_unsupported_encoding",
    ]);
  });

  it("derives VERIFIED for pass and UNVERIFIED for a substantive fail", () => {
    const pass = deriveNodeVerification({ nodeId: "n1", ...required, events: [
      { event: "AUDIT_PASS", audit_layer: "static", node_id: "n1" },
      layer2({ verification_state: "VERIFIED", verification_reason_code: "verified_pass" }),
    ] });
    const fail = deriveNodeVerification({ nodeId: "n1", ...required, events: [
      { event: "AUDIT_PASS", audit_layer: "static", node_id: "n1" },
      { ...layer2({}), event: "AUDIT_FAIL", verification_state: "VERIFIED", verification_reason_code: "verified_fail" },
    ] });
    expect(pass.state).toBe("VERIFIED");
    expect(pass.reasonCode).toBe("verified_pass");
    expect(fail.state).toBe("UNVERIFIED");
    expect(fail.reasonCode).toBe("verified_fail");
  });

  it.each([
    ["reviewer_credential_absent", "credential absent"],
    ["reviewer_unauthorized", 401],
    ["reviewer_forbidden", 403],
    ["reviewer_provider_unavailable", 503],
    ["reviewer_network_error", "network error"],
    ["reviewer_timeout", "timeout"],
    ["reviewer_invalid_response", "invalid response"],
    ["reviewer_exception", "exception"],
  ] as const)("classifies %s as UNVERIFIED", (reason, marker) => {
    const fields = typeof marker === "number" ? { http_status: marker } : { reason_code: reason, message: marker };
    const result = deriveNodeVerification({ nodeId: "n1", ...required, events: [layer2({ ...fields, verification_state: "UNVERIFIED" })] });
    expect(result.state).toBe("UNVERIFIED");
    expect(result.reasonCode).toBe(reason);
  });

  it.each([
    "reviewer_assignment_absent",
    "reviewer_assignment_malformed",
    "reviewer_identity_divergence",
  ] as const)("covers %s", (reason) => {
    const event = reason === "reviewer_identity_divergence"
      ? layer2({ verification_state: "UNVERIFIED", verification_reason_code: reason, identity_divergence: true })
      : layer2({ verification_state: "UNVERIFIED", verification_reason_code: reason });
    const result = deriveNodeVerification({ nodeId: "n1", ...required, events: [event] });
    expect(result.state).toBe("UNVERIFIED");
    expect(result.reasonCode).toBe(reason);
  });

  // A6: a static-precondition failure is UNVERIFIED, not SKIPPED.
  it("derives SKIPPED for policy skips and UNVERIFIED for static-precondition failures", () => {
    const policy = deriveNodeVerification({ nodeId: "n1", layer2Required: false, postP4: true, events: [
      layer2({ event: "AUDIT_SKIPPED", verification_state: "SKIPPED", verification_reason_code: "policy_layer2_not_required" }),
    ] });
    const staticPrecondition = deriveNodeVerification({ nodeId: "n1", ...required, events: [
      { event: "AUDIT_FAIL", audit_layer: "static", node_id: "n1" },
    ] });
    expect(policy.state).toBe("SKIPPED");
    expect(policy.reasonCode).toBe("policy_layer2_not_required");
    expect(staticPrecondition.state).toBe("UNVERIFIED");
    expect(staticPrecondition.reasonCode).toBe("precondition_failed_static");
  });

  it("keeps operational failures distinct from SKIPPED", () => {
    const result = deriveNodeVerification({ nodeId: "n1", ...required, events: [
      layer2({ event: "AUDIT_SKIPPED", http_status: 401, verification_state: "UNVERIFIED", verification_reason_code: "reviewer_unauthorized" }),
    ] });
    expect(result.state).toBe("UNVERIFIED");
    expect(result.reasonCode).toBe("reviewer_unauthorized");
  });

  it("requires a Layer-2 terminal record for completeness", () => {
    const result = deriveNodeVerification({ nodeId: "n1", ...required, events: [
      { event: "AUDIT_PASS", audit_layer: "static", node_id: "n1" },
    ] });
    expect(result.state).toBe("UNVERIFIED");
    expect(result.complete).toBe(false);
    expect(result.requiredLayers).toEqual(["static", "llm_judge"]);
    expect(result.layersRun).toEqual(["static"]);
  });

  it("treats static and consistency events as evidence, not verification state", () => {
    const result = deriveNodeVerification({ nodeId: "n1", events: [
      { event: "AUDIT_PASS", audit_layer: "static", node_id: "n1" },
      { event: "AUDIT_PASS", audit_layer: "consistency", node_id: "*" },
    ] });
    expect(result.state).toBe("UNKNOWN_LEGACY");
    expect(result.reasonCode).toBe("legacy_no_evidence");
    expect(result.layersRun).toEqual(["static", "consistency"]);
  });

  it("does not retroactively promote historical llm_judge PASS evidence", () => {
    const result = deriveNodeVerification({ nodeId: "n1", events: [
      { event: "AUDIT_PASS", audit_layer: "llm_judge", node_id: "n1" },
    ] });
    expect(result.state).toBe("UNKNOWN_LEGACY");
    expect(result.reasonCode).toBe("legacy_no_evidence");
  });

  it("rolls up an unverified node as absorbing", () => {
    const verified = deriveNodeVerification({ nodeId: "n1", ...required, events: [layer2({ verification_state: "VERIFIED", verification_reason_code: "verified_pass" })] });
    const unverified = deriveNodeVerification({ nodeId: "n2", ...required, events: [] });
    const execution = deriveExecutionVerification([verified, unverified]);
    expect(execution.state).toBe("UNVERIFIED");
    expect(execution.reasonCode).toBe("reviewer_assignment_absent");
  });

  it("V1: preserves an explicit verified_fail at execution level", () => {
    const failed = deriveNodeVerification({
      nodeId: "n1",
      ...required,
      events: [layer2({ verification_state: "VERIFIED", verification_reason_code: "verified_fail" })],
    });
    const execution = deriveExecutionVerification([failed]);
    expect(execution.state).toBe("UNVERIFIED");
    expect(execution.reasonCode).toBe("verified_fail");
    expect(badgeEligibility(execution.state).maxBadge).toBe("Gold");
    expect(isLearningEligible(execution.state)).toBe(false);
    expect(execution.reasonCode).not.toBe("verified_pass");
  });

  it("V2: lets verified_fail dominate a mixed pass/fail rollup", () => {
    const pass = deriveNodeVerification({
      nodeId: "n1",
      ...required,
      events: [layer2({ verification_state: "VERIFIED", verification_reason_code: "verified_pass" })],
    });
    const failed = deriveNodeVerification({
      nodeId: "n2",
      ...required,
      events: [layer2({ node_id: "n2", verification_state: "VERIFIED", verification_reason_code: "verified_fail" })],
    });
    const execution = deriveExecutionVerification([pass, failed]);
    expect(execution.state).toBe("UNVERIFIED");
    expect(execution.reasonCode).toBe("verified_fail");
  });

  it("V3: consumes a consistency AUDIT_FAIL as negative execution evidence", () => {
    const execution = deriveExecutionVerification({
      events: [
        {
          event: "AUDIT_PASS",
          audit_layer: "llm_judge",
          node_id: "n1",
          verification_state: "VERIFIED",
          verification_reason_code: "verified_pass",
          required_layers: ["llm_judge"],
        },
        { event: "AUDIT_FAIL", audit_layer: "consistency", node_id: "*", issues: ["contradiction"] },
      ],
      requiredNodeIds: ["n1"],
      requiredLayers: ["llm_judge"],
      postP4: true,
    });
    expect(execution.state).toBe("UNVERIFIED");
    expect(execution.reasonCode).toBe("verified_fail");
  });

  it("V4: leaves clean consistency plus verified_pass reachable", () => {
    const execution = deriveExecutionVerification({
      events: [
        {
          event: "AUDIT_PASS",
          audit_layer: "llm_judge",
          node_id: "n1",
          verification_state: "VERIFIED",
          verification_reason_code: "verified_pass",
          required_layers: ["llm_judge"],
        },
        { event: "AUDIT_PASS", audit_layer: "consistency", node_id: "*", issues: [] },
      ],
      requiredNodeIds: ["n1"],
      requiredLayers: ["llm_judge"],
      postP4: true,
    });
    expect(execution.state).toBe("VERIFIED");
    expect(execution.reasonCode).toBe("verified_pass");
  });

  // A6: static-precondition failure now rolls up UNVERIFIED; policy skip unchanged.
  it("V5/V6: static-precondition failure is UNVERIFIED; policy-not-required stays SKIPPED", () => {
    const staticSkipped = deriveNodeVerification({ nodeId: "n1", ...required, events: [
      { event: "AUDIT_FAIL", audit_layer: "static", node_id: "n1" },
    ] });
    const policySkipped = deriveNodeVerification({ nodeId: "n2", layer2Required: false, postP4: true, events: [] });
    expect(deriveExecutionVerification([staticSkipped]).reasonCode).toBe("precondition_failed_static");
    expect(deriveExecutionVerification([staticSkipped]).state).toBe("UNVERIFIED");
    expect(deriveExecutionVerification([policySkipped]).reasonCode).toBe("policy_layer2_not_required");
    expect(deriveExecutionVerification([policySkipped]).state).toBe("SKIPPED");
  });

  it("V7: preserves an explicit Layer-2 negative verdict through rollup", () => {
    const failed = deriveNodeVerification({ nodeId: "n1", ...required, events: [
      layer2({ event: "AUDIT_FAIL", verification_state: "VERIFIED", verification_reason_code: "verified_fail" }),
    ] });
    const execution = deriveExecutionVerification({ nodeResults: [failed], events: [
      { event: "AUDIT_FAIL", audit_layer: "llm_judge", node_id: "n1", verification_state: "VERIFIED", reason_code: "verified_fail" },
    ] });
    expect(execution.state).toBe("UNVERIFIED");
    expect(execution.reasonCode).toBe("verified_fail");

    const eventFailure = deriveExecutionVerification({
      nodeResults: [deriveNodeVerification({ nodeId: "n1", ...required, events: [
        layer2({ verification_state: "VERIFIED", verification_reason_code: "verified_pass" }),
      ] })],
      events: [{
        event: "AUDIT_FAIL",
        audit_layer: "llm_judge",
        node_id: "n1",
        verification_state: "VERIFIED",
        reason_code: "verified_fail",
      }],
    });
    expect(eventFailure.reasonCode).toBe("verified_fail");
  });

  it("keeps mixed VERIFIED/SKIPPED scopes fail-closed", () => {
    const verified = deriveNodeVerification({ nodeId: "n1", ...required, events: [layer2({ verification_state: "VERIFIED", verification_reason_code: "verified_fail" })] });
    const skipped = deriveNodeVerification({ nodeId: "n2", layer2Required: false, postP4: true, events: [] });
    const execution = deriveExecutionVerification([verified, skipped]);
    expect(skipped.state).toBe("SKIPPED");
    expect(execution.state).toBe("UNVERIFIED");
    expect(execution.reasonCode).toBe("verified_fail");
    expect(execution.reasonCode).not.toBe("verified_pass");
  });

  it("keeps mixed legacy/post-P4 evidence from satisfying the new obligation", () => {
    const legacy = deriveNodeVerification({ nodeId: "n1", events: [
      { event: "AUDIT_PASS", audit_layer: "llm_judge", node_id: "n1" },
    ] });
    const owed = deriveNodeVerification({ nodeId: "n2", ...required, events: [] });
    const execution = deriveExecutionVerification([legacy, owed]);
    expect(execution.state).toBe("UNVERIFIED");
    expect(execution.nodeResults[0]!.state).toBe("UNKNOWN_LEGACY");
  });

  it("caps only UNVERIFIED and leaves SKIPPED/legacy unchanged", () => {
    expect(MAX_UNVERIFIED_SCORE).toBe(89);
    expect(applyVerificationCap(100, "UNVERIFIED")).toBeLessThanOrEqual(89);
    expect(applyVerificationCap(100, "VERIFIED")).toBe(100);
    expect(applyVerificationCap(100, "SKIPPED")).toBe(100);
    expect(applyVerificationCap(100, "UNKNOWN_LEGACY")).toBe(100);
  });

  it("returns semantic badge and learning eligibility", () => {
    expect(badgeEligibility("UNVERIFIED")).toEqual({ maxBadge: "Gold", allowVerifiedWording: false });
    expect(badgeEligibility("VERIFIED")).toEqual({ maxBadge: "Platinum", allowVerifiedWording: true });
    expect(badgeEligibility("SKIPPED")).toEqual({ maxBadge: "Platinum", allowVerifiedWording: false });
    expect(badgeEligibility("UNKNOWN_LEGACY")).toEqual({ maxBadge: "Platinum", allowVerifiedWording: false });
    expect(isLearningEligible("VERIFIED")).toBe(true);
    expect(isLearningEligible("SKIPPED")).toBe(true);
    expect(isLearningEligible("UNVERIFIED")).toBe(false);
    expect(isLearningEligible("UNKNOWN_LEGACY")).toBe(false);
  });
});

// ─── A6 (2026-11-15 remediation): a static failure is never "not owed" ─────────
// Before the fix a node whose static layer failed projected as SKIPPED with
// reason precondition_failed_static: learning-eligible, and shown by the
// dashboard as "waived" / "review not owed". It is a failed precondition, so
// the node did not earn verification: it must project UNVERIFIED.
describe("A6 — static failure projects UNVERIFIED", () => {
  // Exactly the pair the runtime writes (orchestration-runtime.ts, static fail).
  const runtimeStaticFailure = (verificationState: string, requiredLayers: string[]): VerificationEvidence[] => [
    { event: "AUDIT_FAIL", audit_layer: "static", node_id: "n1", seq: 1, reason: "too short" },
    {
      event: "AUDIT_SKIPPED", audit_layer: "llm_judge", node_id: "n1", seq: 2,
      verification_state: verificationState, reason_code: "precondition_failed_static",
      required_layers: requiredLayers, layers_run: ["static"],
    },
  ];

  it.each([
    ["current runtime records", "UNVERIFIED", ["static", "llm_judge", "consistency"]],
    ["pre-fix runtime records (read-side correction)", "SKIPPED", ["static", "consistency"]],
  ])("%s → UNVERIFIED, not learning-eligible", (_label, state, layers) => {
    const node = deriveNodeVerification({ nodeId: "n1", events: runtimeStaticFailure(state, layers) });
    expect(node.state).toBe("UNVERIFIED");
    expect(node.reasonCode).toBe("precondition_failed_static");
    expect(isLearningEligible(node.state)).toBe(false);
    const execution = deriveExecutionVerification({ events: runtimeStaticFailure(state, layers) });
    expect(execution.state).toBe("UNVERIFIED");
    expect(execution.reasonCode).toBe("precondition_failed_static");
    expect(isLearningEligible(execution.state)).toBe(false);
    expect(badgeEligibility(execution.state).allowVerifiedWording).toBe(false);
  });

  it("a static failure on a node whose Layer 2 was not required is still UNVERIFIED", () => {
    const node = deriveNodeVerification({ nodeId: "n1", layer2Required: false, postP4: true, events: [
      { event: "AUDIT_FAIL", audit_layer: "static", node_id: "n1" },
    ] });
    expect(node.state).toBe("UNVERIFIED");
    expect(node.reasonCode).toBe("precondition_failed_static");
  });

  it("a policy skip without any static failure stays SKIPPED", () => {
    const node = deriveNodeVerification({ nodeId: "n1", layer2Required: false, postP4: true, events: [
      { event: "AUDIT_PASS", audit_layer: "static", node_id: "n1" },
    ] });
    expect(node.state).toBe("SKIPPED");
    expect(node.reasonCode).toBe("policy_layer2_not_required");
  });

  it("judges the latest static record: a later static pass is not latched as a failure", () => {
    const node = deriveNodeVerification({ nodeId: "n1", layer2Required: false, postP4: true, events: [
      { event: "AUDIT_FAIL", audit_layer: "static", node_id: "n1", seq: 1 },
      { event: "AUDIT_PASS", audit_layer: "static", node_id: "n1", seq: 2 },
    ] });
    expect(node.state).toBe("SKIPPED");
    expect(node.reasonCode).toBe("policy_layer2_not_required");
  });
});
