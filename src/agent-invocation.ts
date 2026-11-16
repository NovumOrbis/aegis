/**
 * Public Alpha-D1 governed agent invocation contracts.
 *
 * This module is deliberately a contract and validation boundary. It does not
 * select a role, model, harness, provider, or executable. PolicyGate seals the
 * role decision; the adapter registry consumes the call-specific authority.
 */

import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { DAGPlan } from "./decomposer.js";
import type { LocalExecutorIdentity } from "./executor-identity.js";
import { validateExecutorIdentity } from "./executor-identity.js";
import { STATIC_CATALOG_SOURCE } from "./model-intelligence/index.js";
import {
  AUDIT_JUDGE_ROLE_CONTRACT,
  type AuditJudgeRoleContract,
} from "./audit-judge-contract.js";
import {
  PLAN_AGENT_ROLE_CONTRACT,
  PLAN_AGENT_SYSTEM_PROMPT_ID,
  type PlanAgentRoleContract,
} from "./planner-contract.js";
import {
  CLAUDE_EXPLICIT_DENIAL_TOOLS,
  isPlannerCapability,
  validateWorkerToolCapabilityEnvelope,
  type PlannerCapability,
  type WorkerPolicyCapabilityBinding,
} from "./node-capability-authority.js";
import type { PolicyDecision } from "./policy-gate.js";
import { DELEGATION_MAX_DEPTH, delegationTargetsFor, type DelegationGrant } from "./delegation-grant.js";
import { admitHarnessGrant, grantForEnvelope } from "./execution-profile.js";
import type { ProjectContext } from "./project-context.js";

// ─── Stable identity vocabulary ─────────────────────────────────────────────

export type AlphaRole =
  | "spec_agent"
  | "plan_agent"
  | "task_executor"
  | "task_reviewer"
  | "audit_judge";

/**
 * `codex` and `deepseek` are each enabled for exactly one role, `task_executor`,
 * in a text-only (no-tool) mode: Planner, Spec and Audit Judge stay on Claude Code.
 */
export type AlphaHarnessId = "claude" | "codex" | "deepseek-acp";
export type ModelTier = "haiku" | "sonnet" | "opus";

export const INVOCATION_AUTHORITY_VERSION = "aegis.invocation-authority.v1" as const;
export const ROLE_INVOCATION_DECISION_VERSION = "aegis.role-invocation-decision.v1" as const;
export const CLAUDE_HARNESS_ID = "claude" as const;
export const CLAUDE_ADAPTER_ID = "claude-code-adapter@v1" as const;
export const CODEX_HARNESS_ID = "codex" as const;
export const CODEX_ADAPTER_ID = "codex-cli-adapter@v1" as const;
/** Distinct from the legacy API-provider route named "deepseek" (provider-registry): this is the native ACP harness. */
export const DEEPSEEK_HARNESS_ID = "deepseek-acp" as const;
export const DEEPSEEK_ADAPTER_ID = "deepseek-acp-adapter@v1" as const;
export type HarnessAdapterId = typeof CLAUDE_ADAPTER_ID | typeof CODEX_ADAPTER_ID | typeof DEEPSEEK_ADAPTER_ID;
/** A Codex worker model id: not a Claude catalog entry, so only its shape is checked (F5 id bounds). */
export const CODEX_MODEL_ID_RE = /^[A-Za-z0-9._:/@-]{1,128}$/;
export function isCodexModelId(value: unknown): value is string {
  return typeof value === "string" && CODEX_MODEL_ID_RE.test(value);
}
/** A DeepSeek worker model id: same shape bound as any non-Claude local-worker id. */
export const isDeepseekModelId = isCodexModelId;
/** Harnesses that run a text-only local worker: worker role, no-tool envelope, policy-named model. */
export function adapterIdForHarness(harness: AlphaHarnessId): HarnessAdapterId {
  switch (harness) {
    case CLAUDE_HARNESS_ID: return CLAUDE_ADAPTER_ID;
    case CODEX_HARNESS_ID: return CODEX_ADAPTER_ID;
    case DEEPSEEK_HARNESS_ID: return DEEPSEEK_ADAPTER_ID;
  }
}
export function isTextOnlyWorkerHarness(value: unknown): value is typeof CODEX_HARNESS_ID | typeof DEEPSEEK_HARNESS_ID {
  return value === CODEX_HARNESS_ID || value === DEEPSEEK_HARNESS_ID;
}
export const DEFAULT_INVOCATION_PROFILE_ID = "aegis:invocation-profile:default@v1" as const;

const SHA256_RE = /^[0-9a-f]{64}$/;
const MODEL_TIERS: readonly ModelTier[] = ["haiku", "sonnet", "opus"];
const ROLES: readonly AlphaRole[] = [
  "spec_agent",
  "plan_agent",
  "task_executor",
  "task_reviewer",
  "audit_judge",
];

export function isAlphaRole(value: unknown): value is AlphaRole {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

export function isModelTier(value: unknown): value is ModelTier {
  return typeof value === "string" && (MODEL_TIERS as readonly string[]).includes(value);
}

export function isActiveAlphaRole(value: unknown): value is Exclude<AlphaRole, "task_reviewer"> {
  return value === "spec_agent" || value === "plan_agent" ||
    value === "task_executor" || value === "audit_judge";
}

// ─── Canonical serialization ───────────────────────────────────────────────

/** Deterministic JSON with code-unit key ordering and preserved array order. */
export function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([key, entry]) => [key, canonicalize(entry)]),
    );
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  const serialized = JSON.stringify(canonicalize(value));
  if (serialized === undefined) throw new Error("cannot canonicalize undefined invocation value");
  return serialized;
}

export function sha256Bytes(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function sha256Json(value: unknown): string {
  return sha256Bytes(canonicalJson(value));
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_RE.test(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ─── Bound identity projections ─────────────────────────────────────────────

export interface ProjectIdentityBinding {
  readonly name: string;
  readonly canonical_root: string;
  readonly identity_digest: string;
}

export interface PolicySourceIdentity {
  readonly path: string;
  readonly present: boolean;
  readonly sha256: string | null;
  readonly signature: "verified" | "absent";
}

export interface CatalogIdentityBinding {
  readonly catalog_id: string;
  readonly catalog_version: string;
  readonly catalog_digest: string;
  readonly verified_on: string;
  readonly pricing_external_verified_on: string;
}

export interface AssignmentBinding {
  readonly role: AlphaRole;
  readonly harness_id: AlphaHarnessId;
  readonly model_id: string;
  readonly model_tier: ModelTier;
  readonly invocation_profile_id: string;
  readonly catalog: CatalogIdentityBinding;
  readonly reason_codes: readonly string[];
  readonly applied_constraints: Readonly<Record<string, unknown>>;
}

export interface CallCardinality {
  readonly mode: "single" | "bounded_sequence";
  readonly call_index: number;
  readonly max_calls: number;
  readonly retry_allowed: false;
  readonly resume_allowed: false;
}

export interface RoleCallCardinality {
  readonly mode: "single" | "bounded_sequence";
  readonly max_calls: number;
  readonly retry_allowed: false;
  readonly resume_allowed: false;
  readonly call_index: 0;
}

export interface RoleInvocationDecision {
  readonly authority_version: typeof ROLE_INVOCATION_DECISION_VERSION;
  readonly role_invocation_decision_id: string;
  readonly run_id: string;
  readonly execution_id: string;
  readonly role: "spec_agent" | "plan_agent";
  readonly project_identity: ProjectIdentityBinding;
  readonly input_digest: string;
  readonly goal_digest: string;
  readonly pre_plan_risk: "L1" | "L2" | "L3" | "L4";
  readonly policy_source_identity: PolicySourceIdentity;
  readonly catalog_identity: CatalogIdentityBinding;
  readonly assignment: AssignmentBinding;
  readonly assignment_digest: string;
  readonly harness_id_bound: AlphaHarnessId;
  readonly model_id_bound: string;
  readonly model_tier_bound: ModelTier;
  readonly invocation_profile_id: string;
  readonly approved_executor: LocalExecutorIdentity;
  readonly issued_at: string;
  readonly expires_at: string;
  readonly call_cardinality: RoleCallCardinality;
  readonly decision_digest: string;
}

export type InvocationSourceBinding =
  | {
      readonly kind: "pre_graph_role";
      readonly role_invocation_decision_id: string;
      readonly call_index: number;
      readonly max_calls: number;
    }
  | {
      readonly kind: "node_policy";
      readonly policy_decision_id: string;
      readonly node_id: string;
      readonly node_type: string;
      readonly required_capabilities: readonly PlannerCapability[];
      readonly policy_capabilities: WorkerPolicyCapabilityBinding;
      readonly plan_hash: string;
      readonly decision_id: string;
      readonly call_index: number;
      readonly max_calls: 1;
    }
  | {
      /**
       * V1 Slice 2: a child call a parent invocation delegated to another
       * harness. The parent is bound by the host, never by the model; the
       * decision's delegation grant is the only authority for the target.
       */
      readonly kind: "delegated_child";
      readonly policy_decision_id: string;
      readonly decision_id: string;
      readonly plan_hash: string;
      readonly parent_node_id: string;
      readonly parent_node_type: string;
      readonly parent_invocation_call_id: string;
      readonly delegation_index: number;
      readonly depth: number;
      readonly target_harness: AlphaHarnessId;
      readonly target_model_id: string;
      readonly call_index: 1;
      readonly max_calls: 1;
    }
  | {
      readonly kind: "reviewer_assignment";
      readonly policy_decision_id: string;
      readonly node_id: string;
      readonly reviewer_call_id: string;
      readonly call_index: 1;
      readonly max_calls: 1;
    };

export interface BoundedContext {
  readonly format: "structured-json-v1";
  readonly value: Readonly<Record<string, unknown>>;
  readonly serialized_sha256: string;
  readonly byte_length: number;
  readonly max_bytes: number;
  readonly truncation: "reject";
}

export interface BoundedContextAuthority extends BoundedContext {
  readonly authority_digest: string;
}

export interface ToolCapabilityEnvelope {
  readonly envelope_id: string;
  readonly allowed_tools: readonly string[];
  readonly disallowed_tools: readonly string[];
  readonly network: false | "node_policy";
  readonly file_write: false | "node_policy";
  readonly shell: false | "node_policy";
  readonly git_ops: false | "node_policy";
  readonly settings_json: "{}";
  readonly strict_mcp_config: true;
  readonly envelope_digest: string;
}

export interface WorkingDirectoryAuthority {
  readonly kind: "empty_role_context" | "worker_workspace";
  readonly cwd: string;
  readonly project_identity_digest: string;
  readonly context_manifest_digest: string;
  readonly claude_md_policy: "reject_on_ancestry" | "explicit_worker_context";
  readonly directory_freshness: string;
  readonly authority_digest: string;
}

export interface InvocationAuthority {
  readonly authority_version: typeof INVOCATION_AUTHORITY_VERSION;
  readonly invocation_authority_id: string;
  readonly run_id: string;
  readonly execution_id: string;
  readonly role: AlphaRole;
  readonly project_identity: ProjectIdentityBinding;
  readonly input_digest: string;
  readonly assignment_digest: string;
  readonly policy_source_identity: PolicySourceIdentity;
  readonly catalog_identity: CatalogIdentityBinding;
  readonly source_binding: InvocationSourceBinding;
  readonly harness_id_bound: AlphaHarnessId;
  readonly model_id_bound: string;
  readonly model_tier_bound: ModelTier;
  readonly invocation_profile_id: string;
  readonly approved_executor: LocalExecutorIdentity;
  readonly invocation_call_id: string;
  readonly issued_at: string;
  readonly expires_at: string;
  readonly call_cardinality: CallCardinality;
  readonly bounded_context: BoundedContextAuthority;
  readonly tool_capability_envelope: ToolCapabilityEnvelope;
  readonly working_directory_authority: WorkingDirectoryAuthority;
  readonly authority_digest: string;
}

export interface SpecAgentInvocationInput {
  readonly kind: "spec_round";
  readonly goal: string;
  readonly transcript: readonly Readonly<Record<string, unknown>>[];
  readonly round: number;
  readonly max_rounds: number;
  readonly system_prompt_id: "aegis.spec-agent-socratic@v1";
}

export interface PlanAgentInvocationInput {
  readonly kind: "plan_request";
  readonly goal: string;
  readonly confirmed_spec?: Readonly<Record<string, unknown>>;
  readonly system_prompt_id: typeof PLAN_AGENT_SYSTEM_PROMPT_ID;
  readonly role_contract: PlanAgentRoleContract;
}

export interface WorkerInvocationInput {
  readonly kind: "worker_node_round";
  readonly node_id: string;
  readonly node_type: string;
  readonly required_capabilities: readonly PlannerCapability[];
  /** Canonical approved plan goal; immutable task authority for this cold call. */
  readonly authoritative_goal: string;
  readonly node_description: string;
  readonly context_prompt: string;
  readonly round_index: number;
  readonly subtask_index?: number;
}

/**
 * PA-8 artifact-bound review subject: the exact captured bytes of every
 * declared file, decoded under the strict text policy, bound to the canonical
 * manifest digest. The worker response travels separately as a CLAIM.
 */
export interface AuditJudgeVerificationSubject {
  readonly kind: "declared_artifacts_snapshot";
  readonly version: 1;
  readonly manifest_sha256: string;
  readonly manifest_entries: readonly {
    readonly path: string;
    readonly status: "captured";
    readonly sha256: string;
    readonly bytes: number;
  }[];
  readonly artifacts: readonly { readonly path: string; readonly content: string }[];
}

export interface AuditJudgeWorkerReportClaim {
  readonly evidence_status: "CLAIM_NOT_EVIDENCE";
  readonly text: string;
}

/** Audit Judge input for a known v3 implement node (artifact-bound review). */
export interface ArtifactAuditJudgeInvocationInput {
  readonly kind: "audit_judge";
  readonly review_mode: "declared_artifacts_snapshot";
  readonly node_id: string;
  readonly node_type: string;
  /** Canonical approved plan goal; immutable task authority for this cold call. */
  readonly authoritative_goal: string;
  readonly task_description: string;
  readonly verification_subject: AuditJudgeVerificationSubject;
  readonly worker_report_claim: AuditJudgeWorkerReportClaim;
  readonly static_audit: {
    readonly passed: boolean;
    readonly checks_passed: readonly string[];
    readonly checks_failed: readonly string[];
    readonly reason?: string;
  };
  readonly role_contract: AuditJudgeRoleContract;
}

export interface AuditJudgeInvocationInput {
  readonly kind: "audit_judge";
  readonly node_id: string;
  readonly node_type: string;
  /** Canonical approved plan goal; immutable task authority for this cold call. */
  readonly authoritative_goal: string;
  readonly task_description: string;
  readonly output_for_review: string;
  readonly static_audit: {
    readonly passed: boolean;
    readonly checks_passed: readonly string[];
    readonly checks_failed: readonly string[];
    readonly reason?: string;
  };
  readonly role_contract: AuditJudgeRoleContract;
}

export type AgentInvocationInput =
  | SpecAgentInvocationInput
  | PlanAgentInvocationInput
  | WorkerInvocationInput
  | AuditJudgeInvocationInput
  | ArtifactAuditJudgeInvocationInput;

export type InvocationOutputContractId =
  | "aegis.spec-agent-json@v1"
  | typeof PLAN_AGENT_ROLE_CONTRACT.contract_id
  | "aegis.worker-output@existing"
  | "aegis.judge-report-json@v1";

export interface AgentInvocation {
  readonly authority: InvocationAuthority;
  readonly input: AgentInvocationInput;
  readonly output_contract_id: InvocationOutputContractId;
  readonly bounded_context: BoundedContext;
  readonly tool_capability_envelope: ToolCapabilityEnvelope;
  readonly working_directory_authority: WorkingDirectoryAuthority;
}

export interface AgentInvocationResult {
  readonly invocation_call_id: string;
  readonly role: AlphaRole;
  readonly invocation_profile_id: string;
  readonly harness_id_bound: AlphaHarnessId;
  readonly harness_adapter_id: HarnessAdapterId;
  readonly executor_identity_verified: boolean;
  readonly model_id_bound: string;
  readonly model_id_attempted: string;
  readonly model_id_invoked: string | null;
  readonly provider_reported_model_id?: string;
  readonly completion_status: "completed";
  readonly output: string;
  /**
   * Set to "unknown" by an adapter that returned an answer but did not see its
   * child process close. Absent means the adapter observed the close.
   */
  readonly process_exit?: "unknown";
  readonly token_data?: {
    readonly input_tokens?: number;
    readonly output_tokens?: number;
    readonly total_tokens?: number;
    readonly estimated: boolean;
  };
  /**
   * F8: workers only — the CLI-reported tool calls for this invocation and the
   * exact envelope it was given. Record-and-display only.
   */
  readonly tool_activity?: import("./tool-activity.js").ToolActivityInvocation;
}

export type AgentInvocationErrorCode =
  | "AUTHORITY_MALFORMED"
  | "AUTHORITY_MISMATCH"
  | "AUTHORITY_EXPIRED"
  | "AUTHORITY_CALL_CARDINALITY_EXCEEDED"
  | "AUTHORITY_ALREADY_USED"
  | "INPUT_DIGEST_MISMATCH"
  | "CONTEXT_UNBOUNDED"
  | "WORKING_DIRECTORY_MISMATCH"
  | "TOOL_ENVELOPE_MISMATCH"
  | "NO_APPROVED_RUNTIME"
  | "ADAPTER_DISABLED"
  | "HARNESS_ID_MISMATCH"
  | "MODEL_ID_MISMATCH"
  | "INVOCATION_PROFILE_MISMATCH"
  | "EXECUTOR_IDENTITY_MISMATCH"
  | "EXECUTOR_ENVIRONMENT_MISMATCH"
  | "OUTPUT_CONTRACT_INVALID"
  | "HARNESS_INVOCATION_FAILED"
  | "HARNESS_TIMEOUT"
  | "HARNESS_UNAUTHORIZED"
  | "HARNESS_NETWORK_ERROR"
  | "HARNESS_PROVIDER_ERROR";

export class AgentInvocationError extends Error {
  constructor(
    readonly code: AgentInvocationErrorCode,
    message: string,
    readonly invocation_call_id = "",
    readonly role: AlphaRole | "unknown" = "unknown",
    readonly harness_id_bound = "",
    readonly model_id_attempted = "",
    readonly model_id_invoked: string | null = null,
    readonly executor_identity_verified = false,
  ) {
    super(`agent-invocation: ${code}: ${message}`);
    this.name = "AgentInvocationError";
  }
}

// ─── Contract constructors ──────────────────────────────────────────────────

export function computeAssignmentDigest(assignment: AssignmentBinding): string {
  return sha256Json(assignment);
}

export function computeBoundedContextDigest(value: Readonly<Record<string, unknown>>): string {
  return sha256Json(value);
}

export function createBoundedContext(
  value: Readonly<Record<string, unknown>>,
  maxBytes: number,
): BoundedContext {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new AgentInvocationError("CONTEXT_UNBOUNDED", "context max_bytes must be a positive safe integer");
  }
  const serialized = canonicalJson(value);
  const byteLength = Buffer.byteLength(serialized, "utf8");
  if (byteLength > maxBytes) {
    throw new AgentInvocationError(
      "CONTEXT_UNBOUNDED",
      `bounded context is ${byteLength} bytes, above the ${maxBytes}-byte limit`,
    );
  }
  return {
    format: "structured-json-v1",
    value,
    serialized_sha256: sha256Bytes(serialized),
    byte_length: byteLength,
    max_bytes: maxBytes,
    truncation: "reject",
  };
}

export function createBoundedContextAuthority(context: BoundedContext): BoundedContextAuthority {
  const digestMaterial = {
    format: context.format,
    value: context.value,
    serialized_sha256: context.serialized_sha256,
    byte_length: context.byte_length,
    max_bytes: context.max_bytes,
    truncation: context.truncation,
  };
  return {
    ...context,
    authority_digest: sha256Json(digestMaterial),
  };
}

export function createToolCapabilityEnvelope(options: {
  envelopeId?: string;
  allowedTools?: readonly string[];
  disallowedTools?: readonly string[];
  network?: false | "node_policy";
  fileWrite?: false | "node_policy";
  shell?: false | "node_policy";
  gitOps?: false | "node_policy";
} = {}): ToolCapabilityEnvelope {
  // Preserve the caller's artifact exactly. Authority construction must not
  // turn a forbidden signed request into a narrower valid one; the canonical
  // worker validator rejects it at the task-executor boundary.
  const allowedTools = [...(options.allowedTools ?? [])];
  const disallowedTools = [...(options.disallowedTools ?? [])];
  const material = {
    envelope_id: options.envelopeId ?? `aegis:tool-envelope:${sha256Json({ allowedTools, disallowedTools }).slice(0, 16)}`,
    allowed_tools: allowedTools,
    disallowed_tools: disallowedTools,
    network: options.network ?? false,
    file_write: options.fileWrite ?? false,
    shell: options.shell ?? false,
    git_ops: options.gitOps ?? false,
    settings_json: "{}" as const,
    strict_mcp_config: true as const,
  };
  return { ...material, envelope_digest: sha256Json(material) };
}

export const CLAUDE_SECURITY_TOOL_DENIALS = CLAUDE_EXPLICIT_DENIAL_TOOLS;

export function createNoToolCapabilityEnvelope(envelopeId?: string): ToolCapabilityEnvelope {
  return createToolCapabilityEnvelope({
    ...(envelopeId !== undefined ? { envelopeId } : {}),
    allowedTools: [],
    disallowedTools: [...CLAUDE_SECURITY_TOOL_DENIALS],
    network: false,
    fileWrite: false,
    shell: false,
    gitOps: false,
  });
}

export function computeWorkingDirectoryAuthorityDigest(
  authority: Omit<WorkingDirectoryAuthority, "authority_digest">,
): string {
  return sha256Json(authority);
}

export function createWorkingDirectoryAuthority(input: {
  kind: WorkingDirectoryAuthority["kind"];
  cwd: string;
  projectIdentityDigest: string;
  contextManifestDigest: string;
  claudeMdPolicy: WorkingDirectoryAuthority["claude_md_policy"];
  directoryFreshness?: string;
}): WorkingDirectoryAuthority {
  if (!isAbsolute(input.cwd)) {
    throw new AgentInvocationError("WORKING_DIRECTORY_MISMATCH", "working directory must be absolute");
  }
  const material = {
    kind: input.kind,
    cwd: input.cwd,
    project_identity_digest: input.projectIdentityDigest,
    context_manifest_digest: input.contextManifestDigest,
    claude_md_policy: input.claudeMdPolicy,
    directory_freshness: input.directoryFreshness ?? new Date().toISOString(),
  } satisfies Omit<WorkingDirectoryAuthority, "authority_digest">;
  return { ...material, authority_digest: computeWorkingDirectoryAuthorityDigest(material) };
}

function decisionMaterial(decision: Omit<RoleInvocationDecision, "role_invocation_decision_id" | "decision_digest">): Record<string, unknown> {
  return {
    authority_version: decision.authority_version,
    run_id: decision.run_id,
    execution_id: decision.execution_id,
    role: decision.role,
    project_identity: decision.project_identity,
    input_digest: decision.input_digest,
    goal_digest: decision.goal_digest,
    pre_plan_risk: decision.pre_plan_risk,
    policy_source_identity: decision.policy_source_identity,
    catalog_identity: decision.catalog_identity,
    assignment: decision.assignment,
    assignment_digest: decision.assignment_digest,
    harness_id_bound: decision.harness_id_bound,
    model_id_bound: decision.model_id_bound,
    model_tier_bound: decision.model_tier_bound,
    invocation_profile_id: decision.invocation_profile_id,
    approved_executor: decision.approved_executor,
    issued_at: decision.issued_at,
    expires_at: decision.expires_at,
    call_cardinality: decision.call_cardinality,
  };
}

export function sealRoleInvocationDecision(
  input: Omit<RoleInvocationDecision, "authority_version" | "role_invocation_decision_id" | "assignment_digest" | "decision_digest"> & {
    assignment: AssignmentBinding;
  },
): RoleInvocationDecision {
  if (input.role !== "spec_agent" && input.role !== "plan_agent") {
    throw new AgentInvocationError("AUTHORITY_MALFORMED", "only Spec and Plan may have pre-graph role decisions");
  }
  const assignmentDigest = computeAssignmentDigest(input.assignment);
  const callCardinality: RoleCallCardinality = {
    ...input.call_cardinality,
    retry_allowed: false,
    resume_allowed: false,
    call_index: 0,
  };
  const base = {
    authority_version: ROLE_INVOCATION_DECISION_VERSION,
    ...input,
    assignment_digest: assignmentDigest,
    call_cardinality: callCardinality,
  } as Omit<RoleInvocationDecision, "role_invocation_decision_id" | "decision_digest">;
  const material = decisionMaterial(base);
  const decisionDigest = sha256Json(material);
  return {
    ...base,
    role_invocation_decision_id: `rid_${decisionDigest.slice(0, 32)}`,
    decision_digest: decisionDigest,
  };
}

export function computeInvocationInputDigest(
  input: AgentInvocationInput,
  context: BoundedContext,
): string {
  return sha256Json({ input, context: {
    format: context.format,
    value: context.value,
    serialized_sha256: context.serialized_sha256,
    byte_length: context.byte_length,
    max_bytes: context.max_bytes,
    truncation: context.truncation,
  } });
}

function callIdFor(
  sourceBinding: InvocationSourceBinding,
  callIndex: number,
  inputDigest: string,
): string {
  // Worker authorities are single-call authorities, including when a node's
  // existing bridge strategy produces multiple child calls. The exact input
  // digest is the already-bound child-call identity, so two legitimate
  // node/round/subtask calls cannot collide while a replay of the same call
  // still produces the same ID and is rejected by the used-call registry.
  return `inv_${sha256Json({ source_binding: sourceBinding, call_index: callIndex, input_digest: inputDigest }).slice(0, 32)}`;
}

/**
 * Recompute the invocation call id an Audit Judge authority carries from its
 * reviewer source binding and the bound input digest. Read-side receipt
 * validation uses this to prove a recorded `reviewer_input_digest` is the
 * digest the recorded invocation was actually sealed over.
 */
export function reviewerInvocationCallId(
  binding: { policy_decision_id: string; node_id: string; reviewer_call_id: string },
  inputDigest: string,
): string {
  return callIdFor({
    kind: "reviewer_assignment",
    policy_decision_id: binding.policy_decision_id,
    node_id: binding.node_id,
    reviewer_call_id: binding.reviewer_call_id,
    call_index: 1,
    max_calls: 1,
  }, 1, inputDigest);
}

function authorityMaterial(authority: Omit<InvocationAuthority, "invocation_authority_id" | "authority_digest">): Record<string, unknown> {
  return {
    authority_version: authority.authority_version,
    run_id: authority.run_id,
    execution_id: authority.execution_id,
    role: authority.role,
    project_identity: authority.project_identity,
    input_digest: authority.input_digest,
    assignment_digest: authority.assignment_digest,
    policy_source_identity: authority.policy_source_identity,
    catalog_identity: authority.catalog_identity,
    source_binding: authority.source_binding,
    harness_id_bound: authority.harness_id_bound,
    model_id_bound: authority.model_id_bound,
    model_tier_bound: authority.model_tier_bound,
    invocation_profile_id: authority.invocation_profile_id,
    approved_executor: authority.approved_executor,
    invocation_call_id: authority.invocation_call_id,
    issued_at: authority.issued_at,
    expires_at: authority.expires_at,
    call_cardinality: authority.call_cardinality,
    bounded_context: authority.bounded_context,
    tool_capability_envelope: authority.tool_capability_envelope,
    working_directory_authority: authority.working_directory_authority,
  };
}

/**
 * Inputs for the common call-specific authority sealer. Role decisions and
 * existing execution decisions are the two upstream authorities; this
 * projection deliberately accepts only their already-bound identity fields.
 * Selection remains in PolicyGate and the reviewer projection remains in
 * reviewer-assignment.ts.
 */
export interface InvocationAuthorityBindingInput {
  readonly run_id: string;
  readonly execution_id: string;
  readonly role: AlphaRole;
  readonly project_identity: ProjectIdentityBinding;
  readonly policy_source_identity: PolicySourceIdentity;
  readonly catalog_identity: CatalogIdentityBinding;
  readonly assignment_digest: string;
  readonly harness_id_bound: AlphaHarnessId;
  readonly model_id_bound: string;
  readonly model_tier_bound: ModelTier;
  readonly invocation_profile_id: string;
  readonly approved_executor: LocalExecutorIdentity;
  readonly source_binding: InvocationSourceBinding;
  readonly input: AgentInvocationInput;
  readonly context: BoundedContext;
  readonly working_directory: WorkingDirectoryAuthority;
  readonly tool_capability_envelope: ToolCapabilityEnvelope;
  readonly call_index: number;
  readonly max_calls: number;
  readonly expires_at: string;
  /** Exact graph and executable decision used to authorize a worker call. */
  readonly authoritative_plan?: DAGPlan;
  readonly authoritative_decision?: PolicyDecision;
  readonly now?: Date;
}

/** Authoritative graph/decision pair required for a task-executor dispatch. */
export interface WorkerDispatchAuthority {
  /** Persisted project stores from which the run and PlanGraph are resolved. */
  readonly projectContext: ProjectContext;
  /** Persisted RunRecord identity; the run must point to this execution and graph. */
  readonly runId: string;
}

/**
 * Seal one call-specific authority from an already-bound role/decision
 * projection. This is shared by pre-graph roles, workers, and Audit Judge so
 * the adapter boundary has exactly one authority format and digest algorithm.
 */
export function bindInvocationAuthorityFromSource(
  input: InvocationAuthorityBindingInput,
): InvocationAuthority {
  const now = input.now ?? new Date();
  if (!isNonEmptyString(input.run_id) || !isNonEmptyString(input.execution_id)) {
    throw new AgentInvocationError("AUTHORITY_MALFORMED", "invocation source identifiers are incomplete");
  }
  if (inputRole(input.input) !== input.role) {
    throw new AgentInvocationError("AUTHORITY_MISMATCH", "invocation source and input roles disagree");
  }
  const roleContractValidation = validateInputRoleContract(input.input);
  if (!roleContractValidation.ok) {
    throw new AgentInvocationError(roleContractValidation.code, roleContractValidation.reason);
  }
  const inputDigest = computeInvocationInputDigest(input.input, input.context);
  if (!isSha256(inputDigest)) throw new AgentInvocationError("INPUT_DIGEST_MISMATCH", "input digest could not be computed");
  if (!isValidWorkingDirectoryAuthority(input.working_directory)) {
    throw new AgentInvocationError("WORKING_DIRECTORY_MISMATCH", "working-directory authority is malformed");
  }
  if (!isValidToolCapabilityEnvelope(input.tool_capability_envelope)) {
    throw new AgentInvocationError("TOOL_ENVELOPE_MISMATCH", "tool-capability envelope is malformed");
  }
  if (!isSha256(input.assignment_digest)) {
    throw new AgentInvocationError("AUTHORITY_MALFORMED", "assignment digest is malformed");
  }
  if (!Number.isSafeInteger(input.max_calls) || input.max_calls < 1 ||
      !Number.isSafeInteger(input.call_index) || input.call_index < 1 || input.call_index > input.max_calls) {
    throw new AgentInvocationError(
      "AUTHORITY_CALL_CARDINALITY_EXCEEDED",
      `call index ${String(input.call_index)} is outside 1..${String(input.max_calls)}`,
    );
  }
  if (!isSourceBindingForRole(input.source_binding, input.role, input.call_index, input.max_calls)) {
    throw new AgentInvocationError("AUTHORITY_MISMATCH", "source binding does not match the role call");
  }
  const workerBindingValidation = validateWorkerAuthorityBinding(
    input.source_binding,
    input.input,
    input.tool_capability_envelope,
    input.authoritative_plan,
    input.authoritative_decision,
    true,
  );
  if (!workerBindingValidation.ok) {
    throw new AgentInvocationError(workerBindingValidation.code, workerBindingValidation.reason);
  }
  const sourceExpiry = Date.parse(input.expires_at);
  if (!Number.isFinite(sourceExpiry) || sourceExpiry < now.getTime()) {
    throw new AgentInvocationError("AUTHORITY_EXPIRED", "invocation source authority has expired");
  }
  const issuedAt = now.toISOString();
  const expiresAt = new Date(Math.min(sourceExpiry, now.getTime() + 24 * 60 * 60 * 1000)).toISOString();
  const base = {
    authority_version: INVOCATION_AUTHORITY_VERSION,
    run_id: input.run_id,
    execution_id: input.execution_id,
    role: input.role,
    project_identity: input.project_identity,
    input_digest: inputDigest,
    assignment_digest: input.assignment_digest,
    policy_source_identity: input.policy_source_identity,
    catalog_identity: input.catalog_identity,
    source_binding: input.source_binding,
    harness_id_bound: input.harness_id_bound,
    model_id_bound: input.model_id_bound,
    model_tier_bound: input.model_tier_bound,
    invocation_profile_id: input.invocation_profile_id,
    approved_executor: input.approved_executor,
    invocation_call_id: callIdFor(input.source_binding, input.call_index, inputDigest),
    issued_at: issuedAt,
    expires_at: expiresAt,
    call_cardinality: {
      mode: input.max_calls === 1 ? "single" : "bounded_sequence",
      call_index: input.call_index,
      max_calls: input.max_calls,
      retry_allowed: false as const,
      resume_allowed: false as const,
    },
    bounded_context: createBoundedContextAuthority(input.context),
    tool_capability_envelope: input.tool_capability_envelope,
    working_directory_authority: input.working_directory,
  } satisfies Omit<InvocationAuthority, "invocation_authority_id" | "authority_digest">;
  const digest = sha256Json(authorityMaterial(base));
  return {
    ...base,
    invocation_authority_id: `ia_${digest.slice(0, 32)}`,
    authority_digest: digest,
  };
}

export function bindInvocationAuthority(
  decision: RoleInvocationDecision,
  input: AgentInvocationInput,
  context: BoundedContext,
  workingDirectory: WorkingDirectoryAuthority,
  toolEnvelope: ToolCapabilityEnvelope,
  callIndex: number,
  now = new Date(),
): InvocationAuthority {
  const validated = validateRoleInvocationDecision(decision, now);
  if (!validated.ok) throw new AgentInvocationError(validated.code, validated.reason);
  return bindInvocationAuthorityFromSource({
    run_id: decision.run_id,
    execution_id: decision.execution_id,
    role: decision.role,
    project_identity: decision.project_identity,
    policy_source_identity: decision.policy_source_identity,
    catalog_identity: decision.catalog_identity,
    assignment_digest: decision.assignment_digest,
    harness_id_bound: decision.harness_id_bound,
    model_id_bound: decision.model_id_bound,
    model_tier_bound: decision.model_tier_bound,
    invocation_profile_id: decision.invocation_profile_id,
    approved_executor: decision.approved_executor,
    source_binding: {
      kind: "pre_graph_role",
      role_invocation_decision_id: decision.role_invocation_decision_id,
      call_index: callIndex,
      max_calls: decision.call_cardinality.max_calls,
    },
    input,
    context,
    working_directory: workingDirectory,
    tool_capability_envelope: toolEnvelope,
    call_index: callIndex,
    max_calls: decision.call_cardinality.max_calls,
    expires_at: decision.expires_at,
    now,
  });
}

// ─── Validation ──────────────────────────────────────────────────────────────

export type ContractValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: AgentInvocationErrorCode; readonly reason: string };

function invalid(code: AgentInvocationErrorCode, reason: string): ContractValidation {
  return { ok: false, code, reason };
}

function valid(): ContractValidation {
  return { ok: true };
}

function validateInputRoleContract(input: AgentInvocationInput): ContractValidation {
  if (input.kind === "plan_request") {
    if (canonicalJson(input.role_contract) !== canonicalJson(PLAN_AGENT_ROLE_CONTRACT)) {
      return invalid(
        "AUTHORITY_MISMATCH",
        "plan agent role contract is not the canonical Aegis planner contract",
      );
    }
    return valid();
  }
  if (input.kind === "audit_judge") {
    if (canonicalJson(input.role_contract) !== canonicalJson(AUDIT_JUDGE_ROLE_CONTRACT)) {
      return invalid(
        "AUTHORITY_MISMATCH",
        "audit judge role contract is not the canonical Aegis audit judge contract",
      );
    }
  }
  return valid();
}

function inputRole(input: AgentInvocationInput): AlphaRole {
  switch (input.kind) {
    case "spec_round": return "spec_agent";
    case "plan_request": return "plan_agent";
    case "worker_node_round": return "task_executor";
    case "audit_judge": return "audit_judge";
  }
}

function canonicalizePlanHash(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizePlanHash);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, canonicalizePlanHash(entry)]),
    );
  }
  return value;
}

function planHashForWorkerBinding(plan: DAGPlan): string {
  const normalized = {
    ...plan,
    nodes: [...plan.nodes].sort((a, b) => a.id.localeCompare(b.id)),
  };
  return createHash("sha256")
    .update(JSON.stringify(canonicalizePlanHash(normalized)))
    .digest("hex");
}

function expectedOutputContract(role: AlphaRole): InvocationOutputContractId | null {
  switch (role) {
    case "spec_agent": return "aegis.spec-agent-json@v1";
    case "plan_agent": return PLAN_AGENT_ROLE_CONTRACT.contract_id;
    case "task_executor": return "aegis.worker-output@existing";
    case "audit_judge": return AUDIT_JUDGE_ROLE_CONTRACT.contract_id;
    case "task_reviewer": return null;
  }
}

function isNoToolEnvelope(envelope: Partial<ToolCapabilityEnvelope> | undefined): boolean {
  return isObject(envelope) && Array.isArray(envelope.allowed_tools) && envelope.allowed_tools.length === 0 &&
    envelope.network === false && envelope.file_write === false && envelope.shell === false && envelope.git_ops === false;
}

/** A delegated child is a no-tool text call whose target and parent the decision's grant names. */
function validateDelegatedChildBinding(
  sourceBinding: Extract<InvocationSourceBinding, { kind: "delegated_child" }>,
  input: AgentInvocationInput | undefined,
  envelope: ToolCapabilityEnvelope,
  authoritativePlan: DAGPlan | undefined,
  authoritativeDecision: PolicyDecision | undefined,
  requireAuthoritativeBinding: boolean,
): ContractValidation {
  if (!isNoToolEnvelope(envelope)) {
    return invalid("TOOL_ENVELOPE_MISMATCH", "a delegated child runs only with a no-tool text envelope");
  }
  if (sourceBinding.depth > DELEGATION_MAX_DEPTH) {
    return invalid("AUTHORITY_MISMATCH", `delegation depth ${sourceBinding.depth} exceeds the limit ${DELEGATION_MAX_DEPTH}`);
  }
  if (requireAuthoritativeBinding && (authoritativePlan === undefined || authoritativeDecision === undefined)) {
    return invalid("AUTHORITY_MISMATCH", "delegated child has no authoritative plan and PolicyDecision binding");
  }
  if (authoritativePlan !== undefined && authoritativeDecision !== undefined) {
    const node = authoritativePlan.nodes.find(candidate => candidate.id === sourceBinding.parent_node_id);
    if (node === undefined) {
      return invalid("AUTHORITY_MISMATCH", `delegating node "${sourceBinding.parent_node_id}" is absent from the authoritative plan`);
    }
    if (node.type !== sourceBinding.parent_node_type) {
      return invalid("AUTHORITY_MISMATCH", "delegating node type differs from the authoritative graph");
    }
    if (planHashForWorkerBinding(authoritativePlan) !== sourceBinding.plan_hash) {
      return invalid("AUTHORITY_MISMATCH", "delegated child plan_hash differs from the authoritative graph");
    }
    const decisionRecord = authoritativeDecision as PolicyDecision & { decisionId?: unknown; planHash?: unknown; delegation?: DelegationGrant };
    if (decisionRecord.decisionId !== sourceBinding.policy_decision_id || decisionRecord.decisionId !== sourceBinding.decision_id) {
      return invalid("AUTHORITY_MISMATCH", "delegated child PolicyDecision identity differs from the source binding");
    }
    const grant = decisionRecord.delegation;
    if (!delegationTargetsFor(grant, sourceBinding.parent_node_id).includes(sourceBinding.target_harness)) {
      return invalid("AUTHORITY_MISMATCH", `the bound PolicyDecision does not let node "${sourceBinding.parent_node_id}" delegate to "${sourceBinding.target_harness}"`);
    }
    if (grant!.targets[sourceBinding.target_harness]?.modelId !== sourceBinding.target_model_id) {
      return invalid("MODEL_ID_MISMATCH", "delegated child model differs from the model the decision binds for that target");
    }
    if (sourceBinding.delegation_index < 1 || sourceBinding.delegation_index > grant!.maxPerInvocation) {
      return invalid("AUTHORITY_CALL_CARDINALITY_EXCEEDED", `delegation ${sourceBinding.delegation_index} is outside 1..${grant!.maxPerInvocation}`);
    }
    if (input !== undefined && input.kind === "worker_node_round" && input.authoritative_goal !== authoritativePlan.goal) {
      return invalid("AUTHORITY_MISMATCH", "delegated child authoritative goal differs from the approved graph goal");
    }
  }
  if (input !== undefined) {
    if (input.kind !== "worker_node_round") {
      return invalid("AUTHORITY_MISMATCH", "a delegated child requires worker-node input");
    }
    if (input.node_id !== sourceBinding.parent_node_id || input.node_type !== sourceBinding.parent_node_type ||
        input.required_capabilities.length !== 0) {
      return invalid("AUTHORITY_MISMATCH", "delegated child input must name the delegating node and require no capability");
    }
  }
  return valid();
}

function validateWorkerAuthorityBinding(
  sourceBinding: InvocationSourceBinding,
  input: AgentInvocationInput | undefined,
  envelope: ToolCapabilityEnvelope,
  authoritativePlan?: DAGPlan,
  authoritativeDecision?: PolicyDecision,
  requireAuthoritativeBinding = false,
): ContractValidation {
  if (sourceBinding.kind === "delegated_child") {
    return validateDelegatedChildBinding(sourceBinding, input, envelope, authoritativePlan, authoritativeDecision, requireAuthoritativeBinding);
  }
  if (sourceBinding.kind !== "node_policy") return valid();

  const envelopeValidation = validateWorkerToolCapabilityEnvelope(
    sourceBinding.node_type,
    sourceBinding.required_capabilities,
    envelope,
    sourceBinding.policy_capabilities,
  );
  if (!envelopeValidation.valid) {
    return invalid("TOOL_ENVELOPE_MISMATCH", `worker capability authority refused: ${envelopeValidation.reason}`);
  }

  if (requireAuthoritativeBinding && (authoritativePlan === undefined || authoritativeDecision === undefined)) {
    return invalid(
      "AUTHORITY_MISMATCH",
      "decision-bearing worker invocation has no authoritative plan and PolicyDecision binding",
    );
  }
  if (authoritativePlan === undefined || authoritativeDecision === undefined) return valid();
  const node = authoritativePlan.nodes.find(candidate => candidate.id === sourceBinding.node_id);
  if (node === undefined) {
    return invalid("AUTHORITY_MISMATCH", `worker node "${sourceBinding.node_id}" is absent from the authoritative plan`);
  }
  if (node.type !== sourceBinding.node_type) {
    return invalid(
      "AUTHORITY_MISMATCH",
      `worker node type "${sourceBinding.node_type}" differs from authoritative graph type "${node.type}"`,
    );
  }
  if (!Array.isArray(node.required_capabilities) ||
      canonicalJson(node.required_capabilities) !== canonicalJson(sourceBinding.required_capabilities)) {
    return invalid(
      "AUTHORITY_MISMATCH",
      `worker required_capabilities differ from the authoritative graph node "${node.id}"`,
    );
  }
  if (planHashForWorkerBinding(authoritativePlan) !== sourceBinding.plan_hash) {
    return invalid("AUTHORITY_MISMATCH", "worker plan_hash differs from the authoritative graph");
  }
  const decisionRecord = authoritativeDecision as PolicyDecision & {
    decisionId?: unknown;
    planHash?: unknown;
  };
  if (decisionRecord.planHash !== undefined && decisionRecord.planHash !== sourceBinding.plan_hash) {
    return invalid("AUTHORITY_MISMATCH", "worker PolicyDecision planHash differs from the source binding");
  }
  if (decisionRecord.decisionId !== sourceBinding.policy_decision_id ||
      decisionRecord.decisionId !== sourceBinding.decision_id) {
    return invalid("AUTHORITY_MISMATCH", "worker PolicyDecision identity differs from the source binding");
  }
  const policy = authoritativeDecision.nodes[node.id];
  if (policy === undefined) {
    return invalid("AUTHORITY_MISMATCH", `worker PolicyDecision has no policy for authoritative node "${node.id}"`);
  }
  const expectedPolicyCapabilities: WorkerPolicyCapabilityBinding = {
    allowFileWrite: policy.allowFileWrite,
    allowShell: policy.allowShell,
    allowNetwork: policy.allowNetwork,
    allowGitOps: policy.allowGitOps,
  };
  if (canonicalJson(expectedPolicyCapabilities) !== canonicalJson(sourceBinding.policy_capabilities)) {
    return invalid("AUTHORITY_MISMATCH", "worker policy capabilities differ from the authoritative PolicyDecision");
  }

  if (input === undefined) return valid();
  if (input.kind !== "worker_node_round") {
    return invalid("AUTHORITY_MISMATCH", "task-executor source binding requires worker-node input");
  }
  if (sourceBinding.node_id !== input.node_id || sourceBinding.node_type !== input.node_type) {
    return invalid("AUTHORITY_MISMATCH", "worker node id/type differs between source binding and input");
  }
  if (authoritativePlan !== undefined && input.authoritative_goal !== authoritativePlan.goal) {
    return invalid("AUTHORITY_MISMATCH", "worker authoritative goal differs from the approved graph goal");
  }
  if (canonicalJson(sourceBinding.required_capabilities) !== canonicalJson(input.required_capabilities)) {
    return invalid("AUTHORITY_MISMATCH", "worker required_capabilities differ between source binding and input");
  }
  return valid();
}

/** Validate a worker authority against the graph and decision at dispatch time. */
export function validateWorkerAuthorityAgainstPlan(
  sourceBinding: InvocationSourceBinding,
  envelope: ToolCapabilityEnvelope,
  authoritativePlan: DAGPlan | undefined,
  authoritativeDecision: PolicyDecision | undefined,
): ContractValidation {
  return validateWorkerAuthorityBinding(
    sourceBinding,
    undefined,
    envelope,
    authoritativePlan,
    authoritativeDecision,
    true,
  );
}

function catalogBindingFromSource(): CatalogIdentityBinding {
  const identity = STATIC_CATALOG_SOURCE.identity();
  return {
    catalog_id: identity.catalogId,
    catalog_version: identity.catalogVersion,
    catalog_digest: identity.digest,
    verified_on: identity.verifiedOn,
    pricing_external_verified_on: identity.pricingExternalVerifiedOn,
  };
}

export function validateRoleInvocationDecision(value: unknown, now = new Date()): ContractValidation {
  if (!isObject(value)) return invalid("AUTHORITY_MALFORMED", "role invocation decision is not an object");
  const d = value as Partial<RoleInvocationDecision>;
  if (d.authority_version !== ROLE_INVOCATION_DECISION_VERSION) return invalid("AUTHORITY_MALFORMED", "role decision version is unsupported");
  if (!isNonEmptyString(d.role_invocation_decision_id) || !isNonEmptyString(d.run_id) || !isNonEmptyString(d.execution_id)) {
    return invalid("AUTHORITY_MALFORMED", "role decision identifiers are incomplete");
  }
  if (d.role !== "spec_agent" && d.role !== "plan_agent") return invalid("AUTHORITY_MISMATCH", "role decision is not an active pre-graph role");
  if (!isObject(d.project_identity) || !isNonEmptyString(d.project_identity.name) || !isAbsolute(String(d.project_identity.canonical_root ?? "")) || !isSha256(d.project_identity.identity_digest)) {
    return invalid("AUTHORITY_MALFORMED", "project identity binding is malformed");
  }
  if (sha256Json({ name: d.project_identity.name, canonical_root: d.project_identity.canonical_root }) !== d.project_identity.identity_digest) return invalid("AUTHORITY_MISMATCH", "role project identity digest does not recompute");
  if (!isSha256(d.input_digest) || !isSha256(d.goal_digest)) return invalid("AUTHORITY_MALFORMED", "role decision digests are malformed");
  if (!(["L1", "L2", "L3", "L4"] as readonly string[]).includes(String(d.pre_plan_risk))) return invalid("AUTHORITY_MALFORMED", "pre-plan risk is invalid");
  if (!isPolicySourceIdentity(d.policy_source_identity)) return invalid("AUTHORITY_MALFORMED", "policy source identity is malformed");
  if (!isCatalogIdentityBinding(d.catalog_identity)) return invalid("AUTHORITY_MALFORMED", "catalog identity is malformed");
  if (canonicalJson(d.catalog_identity) !== canonicalJson(catalogBindingFromSource())) return invalid("AUTHORITY_MISMATCH", "role catalog identity changed since binding");
  if (!isAssignmentBinding(d.assignment) || d.assignment.role !== d.role) return invalid("AUTHORITY_MISMATCH", "assignment role does not match role decision");
  if (d.assignment_digest !== computeAssignmentDigest(d.assignment)) return invalid("AUTHORITY_MISMATCH", "assignment digest does not match the bound assignment");
  if (d.harness_id_bound !== CLAUDE_HARNESS_ID || d.assignment.harness_id !== d.harness_id_bound) return invalid("HARNESS_ID_MISMATCH", "Alpha role decision is not bound to the Claude harness");
  if (!isNonEmptyString(d.model_id_bound) || !isModelTier(d.model_tier_bound) || d.assignment.model_id !== d.model_id_bound || d.assignment.model_tier !== d.model_tier_bound) {
    return invalid("MODEL_ID_MISMATCH", "bound model identity is incomplete or disagrees with Assignment");
  }
  if (!isNonEmptyString(d.invocation_profile_id) || d.assignment.invocation_profile_id !== d.invocation_profile_id) return invalid("INVOCATION_PROFILE_MISMATCH", "invocation profile is not consistently bound");
  const executor = validateExecutorIdentity(d.approved_executor);
  if (!executor.ok) return invalid("EXECUTOR_IDENTITY_MISMATCH", executor.reason);
  if (!isValidIso(d.issued_at) || !isValidIso(d.expires_at) || Date.parse(d.expires_at) < Date.parse(d.issued_at)) return invalid("AUTHORITY_MALFORMED", "role decision freshness timestamps are invalid");
  if (Date.parse(d.expires_at) < now.getTime()) return invalid("AUTHORITY_EXPIRED", "role decision has expired");
  if (!isRoleCallCardinality(d.call_cardinality)) return invalid("AUTHORITY_CALL_CARDINALITY_EXCEEDED", "role decision call cardinality is malformed");
  if (d.call_cardinality.max_calls < 1) return invalid("AUTHORITY_CALL_CARDINALITY_EXCEEDED", "role decision has no permitted calls");
  if (!isSha256(d.decision_digest)) return invalid("AUTHORITY_MALFORMED", "role decision digest is malformed");
  const { role_invocation_decision_id: _id, decision_digest: _digest, ...withoutIds } = d as RoleInvocationDecision;
  const material = decisionMaterial(withoutIds);
  const computed = sha256Json(material);
  if (computed !== d.decision_digest || `rid_${computed.slice(0, 32)}` !== d.role_invocation_decision_id) return invalid("AUTHORITY_MISMATCH", "role decision digest or identity does not recompute");
  return valid();
}

function isValidIso(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isPolicySourceIdentity(value: unknown): value is PolicySourceIdentity {
  if (!isObject(value) || !isAbsolute(String(value.path ?? "")) || typeof value.present !== "boolean") return false;
  if (value.sha256 !== null && !isSha256(value.sha256)) return false;
  return value.signature === "verified" || value.signature === "absent";
}

function isCatalogIdentityBinding(value: unknown): value is CatalogIdentityBinding {
  return isObject(value) && isNonEmptyString(value.catalog_id) && isNonEmptyString(value.catalog_version) &&
    isSha256(value.catalog_digest) && isValidIso(value.verified_on) && isValidIso(value.pricing_external_verified_on);
}

function isAssignmentBinding(value: unknown): value is AssignmentBinding {
  return isObject(value) && isAlphaRole(value.role) &&
    (value.harness_id === CLAUDE_HARNESS_ID || (isTextOnlyWorkerHarness(value.harness_id) && value.role === "task_executor")) &&
    isNonEmptyString(value.model_id) && isModelTier(value.model_tier) &&
    isNonEmptyString(value.invocation_profile_id) && isCatalogIdentityBinding(value.catalog) &&
    Array.isArray(value.reason_codes) && value.reason_codes.every((code) => typeof code === "string") &&
    isObject(value.applied_constraints);
}

function isRoleCallCardinality(value: unknown): value is RoleCallCardinality {
  return isObject(value) && (value.mode === "single" || value.mode === "bounded_sequence") &&
    Number.isSafeInteger(value.max_calls) && Number(value.max_calls) >= 1 &&
    value.retry_allowed === false && value.resume_allowed === false && value.call_index === 0;
}

function isValidToolCapabilityEnvelope(value: unknown): value is ToolCapabilityEnvelope {
  if (!isObject(value) || !isNonEmptyString(value.envelope_id) || !Array.isArray(value.allowed_tools) || !Array.isArray(value.disallowed_tools)) return false;
  if (!value.allowed_tools.every((tool) => typeof tool === "string") || !value.disallowed_tools.every((tool) => typeof tool === "string")) return false;
  if (!(value.network === false || value.network === "node_policy") || !(value.file_write === false || value.file_write === "node_policy") || !(value.shell === false || value.shell === "node_policy") || !(value.git_ops === false || value.git_ops === "node_policy")) return false;
  if (value.settings_json !== "{}" || value.strict_mcp_config !== true || !isSha256(value.envelope_digest)) return false;
  const { envelope_digest: _digest, ...material } = value as unknown as ToolCapabilityEnvelope;
  return sha256Json(material) === value.envelope_digest;
}

function isWorkerPolicyCapabilityBinding(value: unknown): value is WorkerPolicyCapabilityBinding {
  return isObject(value) &&
    typeof value.allowFileWrite === "boolean" &&
    typeof value.allowShell === "boolean" &&
    typeof value.allowNetwork === "boolean" &&
    typeof value.allowGitOps === "boolean";
}

function isValidWorkingDirectoryAuthority(value: unknown): value is WorkingDirectoryAuthority {
  if (!isObject(value) || (value.kind !== "empty_role_context" && value.kind !== "worker_workspace") || !isAbsolute(String(value.cwd ?? ""))) return false;
  if (!isSha256(value.project_identity_digest) || !isSha256(value.context_manifest_digest) || !isNonEmptyString(value.directory_freshness) || !isSha256(value.authority_digest)) return false;
  if (value.claude_md_policy !== "reject_on_ancestry" && value.claude_md_policy !== "explicit_worker_context") return false;
  const { authority_digest: _digest, ...material } = value as unknown as WorkingDirectoryAuthority;
  return computeWorkingDirectoryAuthorityDigest(material) === value.authority_digest;
}

function isCallCardinality(value: unknown): value is CallCardinality {
  return isObject(value) && (value.mode === "single" || value.mode === "bounded_sequence") &&
    Number.isSafeInteger(value.call_index) && Number(value.call_index) >= 1 &&
    Number.isSafeInteger(value.max_calls) && Number(value.max_calls) >= Number(value.call_index) &&
    value.retry_allowed === false && value.resume_allowed === false;
}

function isSourceBinding(value: unknown, authority: InvocationAuthority): boolean {
  return isSourceBindingForRole(
    value,
    authority.role,
    authority.call_cardinality.call_index,
    authority.call_cardinality.max_calls,
  );
}

function isSourceBindingForRole(
  value: unknown,
  role: AlphaRole,
  callIndex: number,
  maxCalls: number,
): value is InvocationSourceBinding {
  if (!isObject(value) || typeof value.kind !== "string") return false;
  if (value.kind === "pre_graph_role") {
    return (role === "spec_agent" || role === "plan_agent") &&
      isNonEmptyString(value.role_invocation_decision_id) &&
      value.role === undefined && Number(value.call_index) === callIndex &&
      Number(value.max_calls) === maxCalls;
  }
  if (value.kind === "node_policy") {
    return role === "task_executor" &&
      isNonEmptyString(value.policy_decision_id) && isNonEmptyString(value.node_id) &&
      isNonEmptyString(value.node_type) && Array.isArray(value.required_capabilities) &&
      value.required_capabilities.every(isPlannerCapability) &&
      new Set(value.required_capabilities).size === value.required_capabilities.length &&
      isWorkerPolicyCapabilityBinding(value.policy_capabilities) &&
      isSha256(value.plan_hash) && isNonEmptyString(value.decision_id) && value.max_calls === 1 && value.call_index === 1 &&
      callIndex === 1 && maxCalls === 1;
  }
  if (value.kind === "delegated_child") {
    return role === "task_executor" &&
      isNonEmptyString(value.policy_decision_id) && isNonEmptyString(value.decision_id) && isSha256(value.plan_hash) &&
      isNonEmptyString(value.parent_node_id) && isNonEmptyString(value.parent_node_type) &&
      isNonEmptyString(value.parent_invocation_call_id) &&
      Number.isSafeInteger(value.delegation_index) && Number(value.delegation_index) >= 1 &&
      Number.isSafeInteger(value.depth) && Number(value.depth) >= 1 &&
      (value.target_harness === CLAUDE_HARNESS_ID || isTextOnlyWorkerHarness(value.target_harness)) &&
      isNonEmptyString(value.target_model_id) &&
      value.max_calls === 1 && value.call_index === 1 && callIndex === 1 && maxCalls === 1;
  }
  if (value.kind === "reviewer_assignment") {
    return role === "audit_judge" &&
      isNonEmptyString(value.policy_decision_id) && isNonEmptyString(value.node_id) &&
      isNonEmptyString(value.reviewer_call_id) && value.max_calls === 1 && value.call_index === 1 &&
      callIndex === 1 && maxCalls === 1;
  }
  return false;
}

export function validateInvocationAuthority(value: unknown, now = new Date()): ContractValidation {
  if (!isObject(value)) return invalid("AUTHORITY_MALFORMED", "invocation authority is not an object");
  const a = value as unknown as InvocationAuthority;
  if (a.authority_version !== INVOCATION_AUTHORITY_VERSION || !isNonEmptyString(a.invocation_authority_id) || !isNonEmptyString(a.run_id) || !isNonEmptyString(a.execution_id) || !isActiveAlphaRole(a.role)) return invalid("AUTHORITY_MALFORMED", "invocation authority identity is incomplete");
  if (!isObject(a.project_identity) || !isNonEmptyString(a.project_identity.name) || !isAbsolute(String(a.project_identity.canonical_root ?? "")) || !isSha256(a.project_identity.identity_digest)) return invalid("AUTHORITY_MALFORMED", "invocation project binding is malformed");
  if (sha256Json({ name: a.project_identity.name, canonical_root: a.project_identity.canonical_root }) !== a.project_identity.identity_digest) return invalid("AUTHORITY_MISMATCH", "invocation project identity digest does not recompute");
  if (!isSha256(a.input_digest) || !isSha256(a.assignment_digest)) return invalid("AUTHORITY_MALFORMED", "invocation digests are malformed");
  if (!isPolicySourceIdentity(a.policy_source_identity) || !isCatalogIdentityBinding(a.catalog_identity)) return invalid("AUTHORITY_MALFORMED", "invocation source identities are malformed");
  const currentCatalog = catalogBindingFromSource();
  if (canonicalJson(a.catalog_identity) !== canonicalJson(currentCatalog)) return invalid("AUTHORITY_MISMATCH", "invocation catalog identity changed since binding");
  if (!isSourceBinding(a.source_binding, a)) return invalid("AUTHORITY_MISMATCH", "source binding is incomplete or disagrees with call cardinality");
  if (isTextOnlyWorkerHarness(a.harness_id_bound)) {
    // Codex / DeepSeek: worker role only, text-only envelope, policy-named model id.
    const label = a.harness_id_bound === CODEX_HARNESS_ID ? "Codex" : "DeepSeek";
    if (a.role !== "task_executor") return invalid("HARNESS_ID_MISMATCH", `the ${label} harness is enabled for the worker role only`);
    if (!isCodexModelId(a.model_id_bound) || !isModelTier(a.model_tier_bound)) return invalid("MODEL_ID_MISMATCH", `bound ${label} model id is incomplete or malformed`);
    const env = a.tool_capability_envelope as Partial<ToolCapabilityEnvelope> | undefined;
    if (!isObject(env) || !Array.isArray(env.allowed_tools) || !env.allowed_tools.every((t) => typeof t === "string")) {
      return invalid("TOOL_ENVELOPE_MISMATCH", `the ${label} worker's tool envelope is malformed`);
    }
    // The envelope must ask for a Profile this harness is enabled to serve (execution-profile.ts).
    // While only text_consult is enabled this is exactly the no-tool envelope it always was.
    const served = admitHarnessGrant(a.harness_id_bound, a.role, grantForEnvelope(env as ToolCapabilityEnvelope));
    if (!served.ok) {
      return invalid("TOOL_ENVELOPE_MISMATCH", `the ${label} worker runs only with a no-tool envelope (${served.reason})`);
    }
  } else {
    if (a.harness_id_bound !== CLAUDE_HARNESS_ID) return invalid("HARNESS_ID_MISMATCH", "assigned harness is not enabled in Alpha");
    if (!isNonEmptyString(a.model_id_bound) || !isModelTier(a.model_tier_bound)) return invalid("MODEL_ID_MISMATCH", "bound model is incomplete");
    const catalog = STATIC_CATALOG_SOURCE.models().find((model) => model.modelId === a.model_id_bound);
    if (!catalog || !catalog.runtimeClasses.includes(CLAUDE_HARNESS_ID) || catalog.tier !== a.model_tier_bound) return invalid("MODEL_ID_MISMATCH", "bound model is not an exact approved Alpha catalog identity");
  }
  if (a.role === "audit_judge") {
    const reviewerProjection = {
      role: "audit_judge" as const,
      harness_id: a.harness_id_bound,
      model_id: a.model_id_bound,
      model_tier: a.model_tier_bound,
      invocation_profile_id: a.invocation_profile_id,
      catalog: a.catalog_identity,
    };
    if (sha256Json(reviewerProjection) !== a.assignment_digest) return invalid("AUTHORITY_MISMATCH", "Audit Judge assignment digest does not recompute");
  }
  if (a.source_binding.kind === "delegated_child" &&
      (a.source_binding.target_harness !== a.harness_id_bound || a.source_binding.target_model_id !== a.model_id_bound)) {
    return invalid("AUTHORITY_MISMATCH", "delegated child target differs from the harness and model the authority binds");
  }
  if (!isNonEmptyString(a.invocation_profile_id)) return invalid("INVOCATION_PROFILE_MISMATCH", "invocation profile is missing");
  const executor = validateExecutorIdentity(a.approved_executor);
  if (!executor.ok) return invalid("EXECUTOR_IDENTITY_MISMATCH", executor.reason);
  if (!isNonEmptyString(a.invocation_call_id) || !isValidIso(a.issued_at) || !isValidIso(a.expires_at)) return invalid("AUTHORITY_MALFORMED", "invocation freshness/call identity is malformed");
  if (Date.parse(a.expires_at) < now.getTime()) return invalid("AUTHORITY_EXPIRED", "invocation authority has expired");
  if (Date.parse(a.expires_at) < Date.parse(a.issued_at)) return invalid("AUTHORITY_MALFORMED", "invocation expires before it is issued");
  if (!isCallCardinality(a.call_cardinality)) return invalid("AUTHORITY_CALL_CARDINALITY_EXCEEDED", "invocation call cardinality is malformed");
  if (!isObject(a.bounded_context) || a.bounded_context.format !== "structured-json-v1" || a.bounded_context.truncation !== "reject" || !isSha256(a.bounded_context.serialized_sha256) || !Number.isSafeInteger(a.bounded_context.byte_length) || !Number.isSafeInteger(a.bounded_context.max_bytes) || a.bounded_context.byte_length > a.bounded_context.max_bytes || !isSha256(a.bounded_context.authority_digest)) return invalid("CONTEXT_UNBOUNDED", "bounded context authority is malformed");
  const serializedContext = canonicalJson(a.bounded_context.value);
  if (Buffer.byteLength(serializedContext, "utf8") !== a.bounded_context.byte_length || sha256Bytes(serializedContext) !== a.bounded_context.serialized_sha256) return invalid("AUTHORITY_MISMATCH", "bounded context digest does not match its value");
  const { authority_digest: contextAuthorityDigest, ...contextMaterial } = a.bounded_context;
  if (sha256Json(contextMaterial) !== contextAuthorityDigest) return invalid("AUTHORITY_MISMATCH", "bounded context authority digest does not recompute");
  if (!isValidToolCapabilityEnvelope(a.tool_capability_envelope)) return invalid("TOOL_ENVELOPE_MISMATCH", "tool capability envelope is malformed");
  const workerAuthorityValidation = a.role === "task_executor"
    ? validateWorkerAuthorityBinding(a.source_binding, undefined, a.tool_capability_envelope)
    : valid();
  if (!workerAuthorityValidation.ok) return workerAuthorityValidation;
  if (!isValidWorkingDirectoryAuthority(a.working_directory_authority)) return invalid("WORKING_DIRECTORY_MISMATCH", "working-directory authority is malformed");
  if (a.working_directory_authority.project_identity_digest !== a.project_identity.identity_digest) return invalid("WORKING_DIRECTORY_MISMATCH", "working directory is not bound to the invocation project");
  if (!isSha256(a.authority_digest)) return invalid("AUTHORITY_MALFORMED", "authority digest is malformed");
  const { invocation_authority_id: _id, authority_digest: _digest, ...withoutIds } = a as unknown as InvocationAuthority;
  const computed = sha256Json(authorityMaterial(withoutIds));
  if (computed !== a.authority_digest || `ia_${computed.slice(0, 32)}` !== a.invocation_authority_id) return invalid("AUTHORITY_MISMATCH", "authority digest or identity does not recompute");
  if (callIdFor(a.source_binding, a.call_cardinality.call_index, a.input_digest) !== a.invocation_call_id) return invalid("AUTHORITY_MISMATCH", "invocation call identity does not recompute");
  return valid();
}

export function validateAgentInvocation(request: unknown, now = new Date()): ContractValidation {
  if (!isObject(request)) return invalid("AUTHORITY_MALFORMED", "agent invocation request is not an object");
  const r = request as unknown as AgentInvocation;
  const authorityValidation = validateInvocationAuthority(r.authority, now);
  if (!authorityValidation.ok) return authorityValidation;
  if (!isObject(r.input) || !isNonEmptyString(r.input.kind)) return invalid("AUTHORITY_MALFORMED", "invocation input is malformed");
  if (inputRole(r.input) !== r.authority.role) return invalid("AUTHORITY_MISMATCH", "invocation input role does not match authority role");
  const workerInputValidation = r.authority.role === "task_executor"
    ? validateWorkerAuthorityBinding(r.authority.source_binding, r.input, r.authority.tool_capability_envelope)
    : valid();
  if (!workerInputValidation.ok) return workerInputValidation;
  if (expectedOutputContract(r.authority.role) !== r.output_contract_id) return invalid("OUTPUT_CONTRACT_INVALID", "output contract does not match authority role");
  if (!isObject(r.bounded_context) || r.bounded_context.format !== "structured-json-v1" || r.bounded_context.truncation !== "reject") return invalid("CONTEXT_UNBOUNDED", "request bounded context is malformed");
  if (canonicalJson(r.bounded_context) !== canonicalJson(r.authority.bounded_context)) return invalid("AUTHORITY_MISMATCH", "request context differs from authority context");
  if (canonicalJson(r.tool_capability_envelope) !== canonicalJson(r.authority.tool_capability_envelope)) return invalid("TOOL_ENVELOPE_MISMATCH", "request tool envelope differs from authority");
  if (canonicalJson(r.working_directory_authority) !== canonicalJson(r.authority.working_directory_authority)) return invalid("WORKING_DIRECTORY_MISMATCH", "request working directory differs from authority");
  if (computeInvocationInputDigest(r.input, r.bounded_context) !== r.authority.input_digest) return invalid("INPUT_DIGEST_MISMATCH", "request input/context digest differs from authority");
  const roleContractValidation = validateInputRoleContract(r.input);
  if (!roleContractValidation.ok) return roleContractValidation;
  return valid();
}

// ─── Call cardinality ────────────────────────────────────────────────────────

const usedInvocationCallIds = new Set<string>();

export function isInvocationCallUsed(callId: string): boolean {
  return usedInvocationCallIds.has(callId);
}

/** Reserve before transport so a failed call cannot be retried under the same authority. */
export function reserveInvocationCall(authority: InvocationAuthority): void {
  if (usedInvocationCallIds.has(authority.invocation_call_id)) {
    throw new AgentInvocationError(
      "AUTHORITY_ALREADY_USED",
      `invocation call ${authority.invocation_call_id} has already been attempted`,
      authority.invocation_call_id,
      authority.role,
      authority.harness_id_bound,
      authority.model_id_bound,
      null,
      false,
    );
  }
  usedInvocationCallIds.add(authority.invocation_call_id);
}

export function markInvocationCallUsed(callId: string): void {
  usedInvocationCallIds.add(callId);
}

/** Test-only reset; production code never clears used call IDs. */
export function clearInvocationCallRegistryForTests(): void {
  usedInvocationCallIds.clear();
}

export function invocationProvenanceFromResult(
  authority: InvocationAuthority,
  result: AgentInvocationResult,
  outcome: string,
  failureCode?: string,
): Record<string, unknown> {
  return {
    role: authority.role,
    invocation_authority_id: authority.invocation_authority_id,
    harness_id_bound: authority.harness_id_bound,
    harness_adapter_id: result.harness_adapter_id,
    model_id_bound: authority.model_id_bound,
    model_id_attempted: result.model_id_attempted,
    ...(result.model_id_invoked !== null ? { model_id_invoked: result.model_id_invoked } : {}),
    ...(result.provider_reported_model_id !== undefined ? { provider_reported_model_id: result.provider_reported_model_id } : {}),
    invocation_profile_id: authority.invocation_profile_id,
    invocation_call_id: authority.invocation_call_id,
    run_id: authority.run_id,
    execution_id: authority.execution_id,
    outcome,
    ...(failureCode !== undefined ? { failure_code: failureCode } : {}),
  };
}

export function catalogIdentityBinding(): CatalogIdentityBinding {
  return catalogBindingFromSource();
}
