import type { AssignmentRole, RuntimeClass } from "./assignment/types.js";
import { APPROVED_RUNTIME_CLASS } from "./assignment/types.js";
import type { ModelTier } from "./policy-gate.js";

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
