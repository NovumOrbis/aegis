import type { AssignmentRole, RuntimeClass } from "./assignment/types.js";
import { APPROVED_RUNTIME_CLASS } from "./assignment/types.js";
import type { ModelTier } from "./policy-gate.js";
import {
  bindInvocationAuthorityFromSource,
  catalogIdentityBinding,
  sha256Json,
  type ArtifactAuditJudgeInvocationInput,
  type AuditJudgeInvocationInput,
  type BoundedContext,
  type InvocationAuthority,
  type PolicySourceIdentity,
  type ProjectIdentityBinding,
  type ToolCapabilityEnvelope,
  type WorkingDirectoryAuthority,
} from "./agent-invocation.js";
import type { LocalExecutorIdentity } from "./executor-identity.js";

export type ReviewerRole = Extract<AssignmentRole, "task_reviewer" | "audit_judge">;

/** PolicyGate-bound authority for a reviewer or audit-judge invocation. */
export interface ReviewerAssignment {
  readonly role: ReviewerRole;
  readonly modelId: string;
  readonly modelTier: ModelTier;
  readonly runtimeClass: RuntimeClass;
  readonly invocationProfileId: string;
}

export interface GovernedReviewerAuthority {
  readonly policyDecisionId: string;
  readonly reviewerAssignment: ReviewerAssignment;
}

export type ReviewerAuthorityValidation =
  | { readonly ok: true; readonly authority: GovernedReviewerAuthority }
  | {
      readonly ok: false;
      readonly code: "reviewer_assignment_malformed" | "decision_identity_mismatch";
      readonly reason: string;
    };

const MODEL_TIERS: ReadonlySet<string> = new Set(["haiku", "sonnet", "opus"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isReviewerAssignment(value: unknown): value is ReviewerAssignment {
  if (!isRecord(value)) return false;
  return (
    (value.role === "task_reviewer" || value.role === "audit_judge") &&
    typeof value.modelId === "string" && value.modelId.length > 0 &&
    typeof value.modelTier === "string" && MODEL_TIERS.has(value.modelTier) &&
    value.runtimeClass === APPROVED_RUNTIME_CLASS &&
    typeof value.invocationProfileId === "string" && value.invocationProfileId.length > 0
  );
}

/** Validate both the bound carrier and the decision identity at call time. */
export function validateReviewerAuthority(
  authority: unknown,
  policyDecisionIdAtCall: string,
): ReviewerAuthorityValidation {
  if (!isRecord(authority) || !isReviewerAssignment(authority.reviewerAssignment)) {
    return {
      ok: false,
      code: "reviewer_assignment_malformed",
      reason: "governed reviewer assignment is absent or malformed",
    };
  }
  if (typeof authority.policyDecisionId !== "string" || authority.policyDecisionId.length === 0 ||
      authority.policyDecisionId !== policyDecisionIdAtCall) {
    return {
      ok: false,
      code: "decision_identity_mismatch",
      reason: "reviewer call policy_decision_id does not match approved authority",
    };
  }
  return { ok: true, authority: authority as unknown as GovernedReviewerAuthority };
}

/**
 * Bind an already-resolved PolicyGate identity to a governed reviewer role.
 * This function performs no selection and consults no catalog or registry.
 */
export function bindReviewerAssignment(
  role: ReviewerRole,
  identity: Omit<ReviewerAssignment, "role">,
): ReviewerAssignment {
  return { role, ...identity };
}

/**
 * The exact, non-selecting projection used when a ReviewerAssignment becomes
 * one call-specific InvocationAuthority. Assignment V0 and PolicyGate remain
 * the only sources of reviewer identity; this digest merely binds the carrier
 * fields that the adapter is about to consume.
 */
export function computeReviewerAssignmentDigest(
  assignment: ReviewerAssignment,
): string {
  return sha256Json({
    role: assignment.role,
    harness_id: assignment.runtimeClass,
    model_id: assignment.modelId,
    model_tier: assignment.modelTier,
    invocation_profile_id: assignment.invocationProfileId,
    catalog: catalogIdentityBinding(),
  });
}

export interface ReviewerPolicyBinding {
  readonly runId: string;
  readonly executionId: string;
  readonly projectIdentity: {
    readonly name: string;
    readonly canonicalRoot: string;
  };
  readonly policySource: PolicySourceIdentity;
  readonly approvedExecutor: LocalExecutorIdentity;
}

export interface ReviewerInvocationAuthorityInput {
  readonly decision: ReviewerPolicyBinding;
  readonly policyDecisionId: string;
  readonly nodeId: string;
  readonly reviewerCallId: string;
  readonly assignment: ReviewerAssignment;
  readonly input: AuditJudgeInvocationInput | ArtifactAuditJudgeInvocationInput;
  readonly context: BoundedContext;
  readonly workingDirectory: WorkingDirectoryAuthority;
  readonly toolCapabilityEnvelope: ToolCapabilityEnvelope;
  readonly now?: Date;
}

/**
 * Bind the exact PolicyGate reviewer carrier to one Audit Judge call. This
 * function performs no model/harness selection and has no fallback path.
 */
export function bindReviewerInvocationAuthority(
  options: ReviewerInvocationAuthorityInput,
): InvocationAuthority {
  if (!isReviewerAssignment(options.assignment) || options.assignment.role !== "audit_judge") {
    throw new Error("reviewer_assignment_malformed: Audit Judge assignment is absent or malformed");
  }
  if (options.policyDecisionId.length === 0 || options.nodeId.length === 0 || options.reviewerCallId.length === 0) {
    throw new Error("decision_identity_mismatch: reviewer policy/call binding is incomplete");
  }
  const projectBinding: ProjectIdentityBinding = {
    name: options.decision.projectIdentity.name,
    canonical_root: options.decision.projectIdentity.canonicalRoot,
    identity_digest: sha256Json({
      name: options.decision.projectIdentity.name,
      canonical_root: options.decision.projectIdentity.canonicalRoot,
    }),
  };
  const catalog = catalogIdentityBinding();
  return bindInvocationAuthorityFromSource({
    run_id: options.decision.runId,
    execution_id: options.decision.executionId,
    role: "audit_judge",
    project_identity: projectBinding,
    policy_source_identity: options.decision.policySource,
    catalog_identity: catalog,
    assignment_digest: computeReviewerAssignmentDigest(options.assignment),
    harness_id_bound: "claude",
    model_id_bound: options.assignment.modelId,
    model_tier_bound: options.assignment.modelTier,
    invocation_profile_id: options.assignment.invocationProfileId,
    approved_executor: options.decision.approvedExecutor,
    source_binding: {
      kind: "reviewer_assignment",
      policy_decision_id: options.policyDecisionId,
      node_id: options.nodeId,
      reviewer_call_id: options.reviewerCallId,
      call_index: 1,
      max_calls: 1,
    },
    input: options.input,
    context: options.context,
    working_directory: options.workingDirectory,
    tool_capability_envelope: options.toolCapabilityEnvelope,
    call_index: 1,
    max_calls: 1,
    expires_at: new Date((options.now ?? new Date()).getTime() + 24 * 60 * 60 * 1000).toISOString(),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
}
