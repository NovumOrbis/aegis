/**
 * P3-A Assignment V0 contracts.
 *
 * This module is intentionally declarative. It defines the stable boundary
 * between a task profile and later assignment evaluation, but it does not
 * enumerate candidates, filter models, or select an assignment.
 */

import type { ModelSource } from "../model-tiering.js";
import type { ModelTier } from "../policy-gate.js";

export type { ModelSource, ModelTier };

/** Which governed role an assignment is for. Distinct from node type. */
export type AssignmentRole =
  | "spec_agent"
  | "plan_agent"
  | "task_executor"
  | "task_reviewer"
  | "audit_judge";

/** Scope represented by one Assignment V0 task profile. */
export type AssignmentScope = "node" | "pre_graph";

/** Exact independence constraint carried by an assignment profile. */
export type AssignmentIndependenceRequirement = "none" | "different_from_writer";

/** Approved runtime class. Alpha has exactly one. */
export type RuntimeClass = "claude";

/** The only runtime class approved by the frozen Alpha V0 contract. */
export const APPROVED_RUNTIME_CLASS: RuntimeClass = "claude";

/**
 * V0 preserves invocation-profile identity without introducing a registry or
 * runtime tuning surface. This is an identity, not a model alias.
 */
export const DEFAULT_INVOCATION_PROFILE_ID = "aegis:invocation-profile:default@v1" as const;

/**
 * Assignment input derived from task/node context.
 *
 * requiredCapabilities names MODEL capabilities only. It must never be
 * populated from NodePolicy execution permissions such as allowShell,
 * allowFileWrite, allowNetwork, or allowGitOps. Alpha supplies [] until an
 * actual model-capability requirement is evidenced by an authorized source.
 */
export interface TaskProfile {
  /** From DAGNode.id. */
  readonly nodeId: string;
  /** From DAGNode.type. */
  readonly nodeType: string;
  /** From DAGNode.risk_level. */
  readonly riskLevel: "L1" | "L2" | "L3" | "L4";
  /** The governed role for this profile. */
  readonly role: AssignmentRole;
  /** MODEL capability requirements; Alpha default is an empty list. */
  readonly requiredCapabilities: readonly string[];
  /** DAGNode.model_hint, when present. Advisory only. */
  readonly planHint?: string | undefined;

  // ── D1 additive identity/context fields ─────────────────────────────────
  // The original node-shaped fields above remain the compatibility surface for
  // workers and reviewers. These fields extend that same profile contract for
  // pre-graph Spec/Plan calls; they do not create a second selector input.
  readonly profileVersion?: string | undefined;
  readonly scope?: AssignmentScope | undefined;
  readonly runId?: string | undefined;
  readonly executionId?: string | undefined;
  readonly projectIdentity?: Readonly<Record<string, unknown>> | undefined;
  readonly goalDigest?: string | undefined;
  readonly inputContextDigest?: string | undefined;
  readonly goalCharacteristics?: Readonly<Record<string, unknown>> | undefined;
  readonly prePlanRisk?: "L1" | "L2" | "L3" | "L4" | undefined;
  readonly desiredCapabilities?: readonly string[] | undefined;
  readonly independenceRequirement?: AssignmentIndependenceRequirement | undefined;
  readonly operatorPolicyConstraints?: Readonly<Record<string, unknown>> | undefined;
  readonly catalogIdentity?: Readonly<Record<string, unknown>> | undefined;
  readonly harnessHint?: string | undefined;

  // Canonical serialized aliases. They are populated by the D1 pre-graph
  // builder and accepted by the engine so persisted evidence uses the design's
  // snake_case vocabulary while legacy callers keep the original fields.
  readonly profile_version?: string | undefined;
  readonly run_id?: string | undefined;
  readonly execution_id?: string | undefined;
  readonly project_identity?: Readonly<Record<string, unknown>> | undefined;
  readonly goal_digest?: string | undefined;
  readonly input_context_digest?: string | undefined;
  readonly goal_characteristics?: Readonly<Record<string, unknown>> | undefined;
  readonly pre_plan_risk?: "L1" | "L2" | "L3" | "L4" | undefined;
  readonly required_capabilities?: readonly string[] | undefined;
  readonly desired_capabilities?: readonly string[] | undefined;
  readonly independence_requirement?: AssignmentIndependenceRequirement | undefined;
  readonly operator_policy_constraints?: Readonly<Record<string, unknown>> | undefined;
  readonly catalog_identity?: Readonly<Record<string, unknown>> | undefined;
  readonly invocation_profile_id?: string | undefined;
  readonly plan_hint?: string | undefined;
  readonly harness_hint?: string | undefined;
}

/** Closed, deterministic explanation vocabulary for Assignment V0. */
export type AssignmentReasonCode =
  | "risk_floor_raised"
  | "l4_floor_applied"
  | "policy_pinned"
  | "policy_override"
  | "plan_hint_honored"
  | "node_type_default"
  | "allowlist_clamped"
  | "canonical_tier_default"
  | "deterministic_tiebreak"
  | "capability_filtered";

/** Closed failure vocabulary for later assignment evaluation packages. */
export type AssignmentFailureCode =
  | "NO_ELIGIBLE_MODEL"
  | "UNKNOWN_POLICY_MODEL"
  | "NO_APPROVED_RUNTIME"
  | "UNKNOWN_REQUIRED_CAPABILITY"
  | "POLICY_REJECTED";

/**
 * Assignment V0 output contract.
 *
 * The authoritative execution inputs are deliberately separate from audit /
 * explanation metadata and derived convenience data. P3-A defines this shape;
 * it does not produce a result from live candidate evaluation.
 */
export interface AssignmentResult {
  // ── identity ──────────────────────────────────────────────────────────────
  readonly nodeId: string;
  readonly role: AssignmentRole;

  // ── AUTHORITATIVE EXECUTION INPUTS ────────────────────────────────────────
  /** The approved runtime class. Alpha: always "claude". */
  readonly runtimeClass: RuntimeClass;
  /** Canonical serialized harness identity; Alpha is exactly "claude". */
  readonly harness_id?: RuntimeClass;
  /** Concrete catalog model id; later binds to NodePolicy.modelId. */
  readonly modelId: string;
  /** Canonical serialized exact model identity. */
  readonly model_id?: string;
  /** Resolved tier; later binds to NodePolicy.modelTier. */
  readonly modelTier: ModelTier;
  /** Canonical serialized resolved tier. */
  readonly model_tier?: ModelTier;
  /** Distinct invocation-profile identity. */
  readonly invocationProfileId: string;
  /** Canonical serialized invocation-profile identity. */
  readonly invocation_profile_id?: string;

  // ── AUDIT / EXPLANATION METADATA ──────────────────────────────────────────
  /** Catalog identity against which the assignment was computed. */
  readonly catalogId: string;
  readonly catalogVersion: string;
  readonly catalogDigest: string;
  /** Canonical serialized reason/evidence aliases are additive projections. */
  readonly catalog_id?: string;
  readonly catalog_version?: string;
  readonly catalog_digest?: string;
  /** Existing tier-provenance vocabulary. */
  readonly modelSource: ModelSource;
  /** Ordered, closed-vocabulary reason codes. */
  readonly reasonCodes: readonly AssignmentReasonCode[];
  readonly reason_codes?: readonly AssignmentReasonCode[];
  /** Mirrors the existing selectionEngaged transition boundary. */
  readonly assignmentEngaged: boolean;
  /** Constraints that shaped the outcome. */
  readonly appliedConstraints: {
    readonly riskFloorTier: ModelTier;
    readonly policyPinnedModelId?: string | undefined;
    readonly allowedModels?: readonly string[] | undefined;
    readonly l4Floor: boolean;
  };
  readonly applied_constraints?: Readonly<Record<string, unknown>>;

  // ── DERIVED CONVENIENCE ────────────────────────────────────────────────────
  /** Candidate ids considered, in deterministic code-unit order. */
  readonly consideredModelIds: readonly string[];
}
