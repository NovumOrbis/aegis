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
  | "task_executor"
  | "task_reviewer"
  | "audit_judge";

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
  /** Concrete catalog model id; later binds to NodePolicy.modelId. */
  readonly modelId: string;
  /** Resolved tier; later binds to NodePolicy.modelTier. */
  readonly modelTier: ModelTier;
  /** Distinct invocation-profile identity. */
  readonly invocationProfileId: string;

  // ── AUDIT / EXPLANATION METADATA ──────────────────────────────────────────
  /** Catalog identity against which the assignment was computed. */
  readonly catalogId: string;
  readonly catalogVersion: string;
  readonly catalogDigest: string;
  /** Existing tier-provenance vocabulary. */
  readonly modelSource: ModelSource;
  /** Ordered, closed-vocabulary reason codes. */
  readonly reasonCodes: readonly AssignmentReasonCode[];
  /** Mirrors the existing selectionEngaged transition boundary. */
  readonly assignmentEngaged: boolean;
  /** Constraints that shaped the outcome. */
  readonly appliedConstraints: {
    readonly riskFloorTier: ModelTier;
    readonly policyPinnedModelId?: string | undefined;
    readonly allowedModels?: readonly string[] | undefined;
    readonly l4Floor: boolean;
  };

  // ── DERIVED CONVENIENCE ────────────────────────────────────────────────────
  /** Candidate ids considered, in deterministic code-unit order. */
  readonly consideredModelIds: readonly string[];
}
