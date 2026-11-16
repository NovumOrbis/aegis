/**
 * Aegis AuditLog — append-only JSONL log with HMAC-SHA256 chain.
 *
 * Each entry's HMAC covers the ENTIRE entry (every field except `hmac`) plus
 * the previous entry's hash, serialized through a canonical key-sorted
 * stringifier, so any insertion, deletion, or edit to any field breaks the
 * chain and is caught by verify(). The chain is only meaningful if the secret
 * is itself secret: the secret is taken from an explicit argument, then the
 * AEGIS_HMAC_SECRET env var, then a per-directory random keyfile
 * (.aegis/keyfile, mode 0600). There is NO hardcoded fallback — if a secret
 * cannot be loaded or created, the constructor throws.
 */

import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  utimesSync,
  writeSync,
} from "fs";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "crypto";
import {
  CANON_VERSION_CURRENT,
  CANON_VERSION_FIELD,
  canonicalizeForVersion,
  normalizeAuditFields,
  resolveCanonVersion,
} from "./audit-canon.js";
import {
  inspectAndVerifyProvenance,
  inspectRepairQuarantine,
  verifyProvenance,
  type RepairOptions,
  type RepairProvenanceRecord,
  type RepairResult,
} from "./audit-repair.js";
import { assertValidExecutionId, isValidExecutionId, isValidNodeId } from "./execution-id.js";
import {
  assertAuditLeaf,
  assertDescriptorIdentity,
  AuditAuthorityError,
  captureAuditDomain,
  identityFromFd,
  openNoFollow,
  physicalAuditLeaf,
  revalidateAuditDomain,
  secureAuditAppend,
  secureAuditSnapshot,
  secureAuditTruncate,
  type AuditDomainSnapshot,
} from "./audit-authority.js";
import { dirname, join } from "path";
import { requireFilesystemCapabilities } from "./platform-capability-enforcement.js";
import { ensureProtectedParent, exclusiveCreateFile } from "./atomic-file.js";
import { inspectPersistedLeaf, securePersistedSnapshot } from "./persisted-append.js";
import { observeIdentity, type IdentitySnapshot } from "./output-paths.js";
import {
  ACCEPTANCE_RECORDED_EVENT,
  assertAcceptanceAppendBinding,
  normalizeAcceptanceEventFields,
} from "./acceptance-record.js";

import { admitHumanEvidence, isHumanEvidenceEvent } from "./human-governance.js";

// ─── Types ────────────────────────────────────────────────

export type RiskLevel = "L1" | "L2" | "L3" | "L4";

export type EventType =
  | "PLAN_CREATED"
  | "NODE_STARTED"
  | "NODE_COMPLETED"
  | "NODE_FAILED"
  | "NODE_TIMEOUT"
  | "NODE_BLOCKED"
  | "SCHEDULE_DECISION"
  | "AUDIT_PASS"
  | "AUDIT_FAIL"
  | "AUDIT_UNVERIFIED"      // a required Layer-2 review did not conclude; not a quality verdict.
  | "AUDIT_SKIPPED"         // a layer did not run: not owed by policy, or (A6) not attempted after a static failure — the latter is UNVERIFIED. NOT a quality verdict.
  | "STRATEGY_ADAPTED"
  | "EXECUTION_COMPLETED"
  | "ABORTED"
  | "POLICY_DECISION"
  // ── v4.2 measured cost accounting (design §C) ──
  | "COST_SUMMARY"          // execution-level token/cost rollup, written by finalize-cost
  // ── v3.2 multi-agent intra-node execution ──
  | "NODE_ROUND_STARTED"      // a round began (reserved checkpoint-resume path; historical pipeline/debate logs)
  | "NODE_ROUND_COMPLETED"    // a deliberate round finished
  | "NODE_RETRY"              // failure-driven re-execution of a whole node
  | "BUDGET_EXCEEDED"         // historical (no producer): node passed its tokenBudget mid-run → stop + merge
  // ── v3.2.x checkpoint & resume (design §14) ──
  | "CHECKPOINT_SAVED"        // a node's partial state was persisted for later resume
  | "CHECKPOINT_RESUMED"      // a saved checkpoint was loaded and execution continued
  // ── v3.2.x SplitPattern learning (design §13) ──
  | "SPLIT_PATTERN_SAVED"     // historical (no producer): a well-aligned parallel-split was learned
  // ── v4.3 git-worktree isolation (external-project execution) ──
  | "WORKSPACE_CREATED"       // an isolated worktree/dir was created for this execution
  | "WORKSPACE_CLEANED"       // that workspace was removed
  // ── v4.4 autonomy policy (design §9) ──
  | "AUTONOMY_DECISION"       // a shouldPause() outcome (pause or proceed), or a level change
  | "BATCH_APPROVAL"          // resolution of a batch/scoped approval prompt
  // ── v4.5 dashboard pause/resume — HISTORICAL ONLY (ADR-007 G0) ──
  // No longer written. Kept so existing HMAC chains still parse and verify.
  // The runtime never honoured these requests; they are not evidence that a
  // node was paused.
  | "NODE_PAUSED"             // historical: unenforced dashboard pause request
  | "NODE_RESUMED"            // historical: unenforced dashboard resume request
  // ── v4.3 spec refinement (design: private spec-refinement design document §7) ──
  | "SPEC_STARTED"            // refinement engaged: goal + deterministic trigger score
  | "SPEC_QUESTION"           // the Spec Agent asked a round of clarifying questions
  | "SPEC_REFINED"            // a round's answers were ingested → refined spec
  | "SPEC_CONFIRMED"          // user locked the spec (ground truth for the audit)
  | "SPEC_SKIPPED"            // refinement was not engaged (observability)
  | "ROLE_INVOCATION_DECISION" // HMAC-covered PolicyGate role authority materialization
  // ── v4.6 execution-level checkpoint & resume (dashboard) ──
  | "EXECUTION_RESUMED"       // a whole DAG execution was resumed from a checkpoint
  // ── v0.4.1 orchestration runtime ──
  | "EXECUTION_STARTED"       // emitted after POLICY_DECISION; maps to "running" in deriveStatus (H3-4)
  | "EXECUTION_DISPATCH_CLAIMED" // HMAC-covered durable dispatch-owner claim
  // ── ADR-007 G2 cooperative cancellation evidence ──
  | "CANCELLATION_REQUESTED"
  | "INVOCATION_COVERAGE_ESTABLISHED"
  | "INVOCATION_ADMITTED"
  | "INVOCATION_SETTLED"
  | "CANCELLATION_SETTLED"
  // ── ADR-007 G5 evaluation-only evidence ──
  | "OPERATOR_FEEDBACK_RECORDED"
  | "OWNER_SIGNOFF_RECORDED"
  | "ACCEPTANCE_RECORDED"      // immutable evaluation evidence; never authority
  // ── V1 Slice 2 harness-initiated delegation (parent invocation → child harness) ──
  | "DELEGATION_REFUSED"
  | "DELEGATION_ADMITTED"
  | "DELEGATION_SETTLED"
  // ── V1 Slice 3 project checks (explicitly authorized commands Aegis ran) ──
  | "PROJECT_CHECK_STARTED"
  | "PROJECT_CHECK_COMPLETED"
  | "PROJECT_CHECK_SKIPPED"
  // ── S2 recursive child-link audit contract (schema-only; no producers) ──
  | "CHILD_RUN_CREATE_REQUESTED"
  | "CHILD_RUN_CREATED"
  | "CHILD_RUN_STARTED"
  | "CHILD_RUN_TERMINAL"
  | "CHILD_RUN_CANCEL_REQUESTED"
  // ── chain maintenance ──
  | "AUDIT_TAIL_RECOVERED"   // A2: an unterminated, invalid final fragment was preserved as evidence and truncated
  | "CHAIN_REPAIRED";        // the HMAC chain was re-signed via verify-chain --repair --confirm-repair

export interface AuditEvent {
  ts: string;               // ISO-8601 UTC
  event: EventType;
  execution_id: string;
  hmac: string;             // HMAC-SHA256 over the full entry (canonical key-sorted) + prev_hmac
  seq: number;              // monotonic sequence number
  [key: string]: unknown;   // event-specific fields
}

/** A complete audit chain is required before events can be used as authority. */
export class AuditIntegrityError extends Error {
  readonly code = "AUDIT_CHAIN_INVALID" as const;

  constructor(readonly reason: string, readonly brokenAt?: number) {
    super(
      `audit chain integrity failure${brokenAt === undefined ? "" : ` at line ${brokenAt}`}: ${reason}`
    );
    this.name = "AuditIntegrityError";
  }
}

/**
 * A2: execution id that carries audit-log maintenance events. It never names
 * a run, so run/status projections that filter by execution id ignore it.
 */
export const AUDIT_MAINTENANCE_EXECUTION_ID = "audit_maintenance";

/** A2: the operator command that performs torn-tail recovery. */
export const TORN_TAIL_RECOVERY_COMMAND = "aegis verify-chain --recover-torn-tail";

/** A2: torn-tail recovery refused; the log was not changed. */
export class AuditTailRecoveryRefusedError extends Error {
  readonly code = "AUDIT_TAIL_RECOVERY_REFUSED" as const;

  constructor(readonly reason: string) {
    super(`audit torn-tail recovery refused: ${reason}`);
    this.name = "AuditTailRecoveryRefusedError";
  }
}

/** A2: what a completed torn-tail recovery did. */
export interface TornTailRecoveryResult {
  /** Byte offset the log was truncated to (start of the fragment). */
  truncatedAtOffset: number;
  fragmentBytes: number;
  fragmentSha256: string;
  /** File holding the fragment bytes (base64) and recovery metadata. */
  evidencePath: string;
  /** seq of the chained AUDIT_TAIL_RECOVERED event. */
  recoverySeq: number;
  /**
   * True when this call found no torn tail but chained the event for an
   * earlier recovery whose evidence was written and whose truncation happened,
   * but whose event append failed (`recorded_late: true` in the event).
   */
  completedEarlierRecovery: boolean;
}

/** A2: torn-tail evidence files and whether the verified chain records them. */
export interface TornTailEvidenceInspection {
  recorded: string[];
  /** Valid evidence the chain does not record: an incomplete recovery. */
  unrecorded: string[];
  /** Files that are not well-formed evidence (bad digest, kind or shape). */
  invalid: string[];
}

interface TornTailEvidence {
  path: string;
  truncated_at_offset: number;
  fragment_bytes: number;
  fragment_sha256: string;
  prior_seq: number;
  prior_hmac: string | null;
  fragment_verification: string;
}

/**
 * A2: authenticate evidence facts with the audit key, domain-separated from
 * chain entries. Without it, anyone able to write `<log>.torn-tail/` but not
 * holding the key could forge a self-consistent file and have a later
 * completion chain a false recovery event.
 */
function tornTailEvidenceHmac(secret: string, facts: {
  log_path: string;
  truncated_at_offset: number;
  fragment_bytes: number;
  fragment_sha256: string;
  prior_seq: number;
  prior_hmac: string | null;
  fragment_verification: string;
}): string {
  const canonical = JSON.stringify([
    "aegis.audit.torn_tail_evidence.v1",
    facts.log_path,
    facts.truncated_at_offset,
    facts.fragment_bytes,
    facts.fragment_sha256,
    facts.prior_seq,
    facts.prior_hmac,
    facts.fragment_verification,
  ]);
  return createHmac("sha256", secret).update(canonical).digest("hex");
}

/** Parse, self-check and authenticate one evidence file; null when it is not valid evidence. */
function readTornTailEvidence(path: string, secret: string, logPath: string): TornTailEvidence | null {
  try {
    if (!lstatSync(path).isFile()) return null;
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (raw["kind"] !== "aegis.audit.torn_tail_evidence" || raw["version"] !== 1) return null;
    const fragment = Buffer.from(String(raw["fragment_base64"] ?? ""), "base64");
    const sha = createHash("sha256").update(fragment).digest("hex");
    if (sha !== raw["fragment_sha256"] || fragment.length !== raw["fragment_bytes"] || fragment.length === 0) return null;
    const offset = raw["truncated_at_offset"];
    const priorSeq = raw["prior_seq"];
    const priorHmac = raw["prior_hmac"];
    if (!Number.isInteger(offset) || !Number.isInteger(priorSeq) || (priorHmac !== null && typeof priorHmac !== "string")) {
      return null;
    }
    if (raw["log_path"] !== logPath || typeof raw["fragment_verification"] !== "string") return null;
    const expected = tornTailEvidenceHmac(secret, {
      log_path: logPath,
      truncated_at_offset: offset as number,
      fragment_bytes: fragment.length,
      fragment_sha256: sha,
      prior_seq: priorSeq as number,
      prior_hmac: priorHmac as string | null,
      fragment_verification: raw["fragment_verification"] as string,
    });
    const stored = raw["evidence_hmac"];
    if (typeof stored !== "string" || stored.length !== expected.length ||
        !timingSafeEqual(Buffer.from(stored, "utf8"), Buffer.from(expected, "utf8"))) {
      return null;
    }
    return {
      path,
      truncated_at_offset: offset as number,
      fragment_bytes: fragment.length,
      fragment_sha256: sha,
      prior_seq: priorSeq as number,
      prior_hmac: priorHmac as string | null,
      fragment_verification: raw["fragment_verification"],
    };
  } catch {
    return null;
  }
}

/** Repair is unavailable in the Initial Demo build. */
export class AuditRepairUnavailableError extends Error {
  readonly code = "AUDIT_REPAIR_UNAVAILABLE" as const;

  constructor() {
    super("audit repair is unavailable in the Initial Demo build");
    this.name = "AuditRepairUnavailableError";
  }
}

/** Diagnostic inspection is deliberately not an authority-bearing result. */
export interface UntrustedAuditDiagnostic {
  readonly trusted: false;
  events: AuditEvent[];
  warnings: string[];
}

type VerifiedAuditRead =
  | { valid: true; events: AuditEvent[] }
  | { valid: false; brokenAt?: number; reason: string };

export interface AuditLogHooks {
  /** Test-only interposition point; every callback is followed by authority revalidation. */
  beforeLockMutation?: (
    phase: "create" | "break-stale" | "heartbeat" | "release",
    path: string
  ) => void;
}

/**
 * A synchronous, side-effect-free admission predicate evaluated while the
 * verified audit snapshot and append lock are held. Returning false denies the
 * append without advancing the sequence, HMAC chain, or any projection.
 */
export type AuditAppendGuard = (events: readonly AuditEvent[]) => boolean;

export class AuditAppendGuardReentrancyError extends Error {
  readonly code = "AUDIT_APPEND_GUARD_REENTRANT" as const;

  constructor() {
    super("audit-log: appendGuarded guard re-entered appendGuarded on the same log");
    this.name = "AuditAppendGuardReentrancyError";
  }
}

/** General append APIs may not mint acceptance evidence. */
export class AcceptanceAppendBoundaryError extends Error {
  readonly code = "ACCEPTANCE_APPEND_BOUNDARY" as const;

  constructor() {
    super("ACCEPTANCE_RECORDED must be written through the evidence-bound acceptance writer");
    this.name = "AcceptanceAppendBoundaryError";
  }
}

export interface PlanCreatedFields {
  goal: string;
  risk_level: RiskLevel;
  node_count: number;
  nodes: string[];
  /**
   * WP-3 (F1): legacy plan-creation marker. The runtime always writes "auto"
   * (the plan was generated, not authorised), before any plan gate exists.
   * It is NOT approval evidence: approval is the plan_approval
   * SCHEDULE_DECISION (see lifecycle-projection.ts), and no first-party
   * projection reads this field. Kept unchanged for historical compatibility.
   */
  approved_by: "human" | "auto";
}

export interface NodeStartedFields {
  node_id: string;
  node_name: string;
  node_type: string;
  model: string;
  /** Why this model was chosen (v3.0.0 PolicyGate / model-selection). */
  model_source?: "policy" | "learned" | "hint" | "default";
  /** Which executor backend ran this node (§15 Omnigent integration). */
  executor_type?: "claude" | "omnigent";
  // ── P3-D additive ──
  /** V0 invocation-profile identity (always DEFAULT_INVOCATION_PROFILE_ID in Alpha). */
  invocation_profile_id?: string;
  /** True when Assignment V0 engaged; false when not engaged; omitted when unavailable. */
  assignment_engaged?: boolean;
  /**
   * Ordered reason codes from the Assignment V0 engine.
   * Exact authoritative codes when engaged (may be non-empty).
   * Exact `[]` when authoritatively not engaged.
   * Field omitted when assignment evidence is unavailable (unenforced path or
   * pre-P3-D-R1 carrier-less decision). Never use `[]` to mean unavailable.
   */
  assignment_reason_codes?: readonly string[];
  /** Approved runtime class; always "claude" in Alpha. */
  runtime_class?: string;
}

export interface NodeCompletedFields {
  node_id: string;
  node_name: string;
  status: string;
  tokens_used: number;
  // NEW (v4.2 §C — already emitted at runtime by execute-node, now formalized)
  input_tokens: number;
  output_tokens: number;
  tokens_estimated: boolean;  // false on every healthy node; true only on the rare fallback
  model: string;              // concrete id of the model that ran this node
  cost_usd: number;            // computeCost(input, output, model)
  duration_seconds?: number;
  output_preview?: string;    // first 200 chars of output
  // MoA (v5.7) — additive fields, only present when strategy === "moa"
  strategy?: string;
  proposer_count?: number;
  proposers_succeeded?: number;
  aggregator_model?: string;
}

// ── WP-2 cost/token coverage (F2/F7) ──
// The audit log records worker usage on NODE_COMPLETED only. Plan, Spec and
// Audit Judge invocations are admitted and settled without any usage record,
// so a sum of recorded usage is a SUBTOTAL, never the execution's total.

export const COST_COVERAGE_CONTRACT = "aegis.cost-coverage.v1" as const;

/**
 * Coverage of the invocations KNOWN at `evaluated_through_seq`:
 * - complete:       every known model invocation has measured (adapter-reported) usage and cost
 * - partial:        some invocations have measured usage, some do not (missing or estimated)
 * - none:           model invocations occurred but none has measured usage
 * - no_invocations: the invocation set is computable and no model was invoked
 * - incomputable:   the invocation set cannot be enumerated from the log (legacy /
 *                   inconsistent), or the recorded usage cannot be represented
 * Only with `scope === "terminal"` can a status describe the whole execution.
 */
export type CostCoverageStatus = "complete" | "partial" | "none" | "no_invocations" | "incomputable";

/**
 * - provisional: no trustworthy terminal boundary yet; more invocations may follow,
 *                so coverage is "so far" and no execution-wide total is claimed
 * - terminal:    EXECUTION_COMPLETED, ABORTED or a confirmed CANCELLATION_SETTLED is recorded
 */
export type CostCoverageScope = "provisional" | "terminal";

/** Per-invocation usage evidence. `missing` is unknown usage, never zero. */
export type InvocationUsageStatus = "measured" | "estimated" | "missing" | "no_model_call";

export interface CostCoverageInvocation {
  invocation_call_id: string;
  role: string;
  node_id?: string;
  usage: InvocationUsageStatus;
  /** Why usage is not measured (absent when `usage === "measured"`). */
  reason?:
    | "usage_not_recorded_for_role"
    | "usage_record_role_mismatch"
    | "node_identity_mismatch"
    | "invocation_unsettled"
    | "failed_usage_unknown"
    | "settlement_not_executed"
    | "usage_fields_incomplete"
    | "usage_invalid"
    | "cost_not_recorded"
    | "duplicate_usage_records"
    | "tokens_estimated"
    | "no_process_spawned";
}

export interface CostCoverage {
  coverage_contract: typeof COST_COVERAGE_CONTRACT;
  status: CostCoverageStatus;
  scope: CostCoverageScope;
  /** The lifecycle event that established `scope: "terminal"`. */
  terminal_event?: "EXECUTION_COMPLETED" | "ABORTED" | "CANCELLATION_SETTLED";
  /** "ok", the invocation-coverage reason when incomputable, or "recorded_usage_unrepresentable". */
  invocation_set: string;
  /** Model invocations that may have consumed usage; null when incomputable. */
  invocations_known: number | null;
  invocations_measured: number;
  invocations_estimated: number;
  /** Invocations whose usage is unknown; null when incomputable. */
  invocations_missing: number | null;
  invocations_without_model_call: number;
  /** role → count of invocations without measured usage (missing or estimated). */
  unmeasured_by_role: Record<string, number>;
  invocations: CostCoverageInvocation[];
  /** NODE_COMPLETED usage records whose token/cost values are not valid measurements. */
  invalid_usage_records: number;
  /**
   * Sum of the valid usage recorded in the log (NODE_COMPLETED): a SUBTOTAL.
   * Tokens are safe integers, cost finite and nonnegative; null when the sum
   * cannot be represented (then status is incomputable).
   */
  recorded_input_tokens: number | null;
  recorded_output_tokens: number | null;
  recorded_tokens: number | null;
  /** Aegis price-table cost of the recorded tokens; not a provider bill. */
  recorded_cost_usd: number | null;
  /**
   * Execution-wide totals: null (unknown) unless scope is terminal AND status
   * is complete or no_invocations.
   */
  execution_total_tokens: number | null;
  execution_total_cost_usd: number | null;
  /** Cache-token usage is never recorded by the log; nothing is inferred for it. */
  cache_usage: "not_recorded";
  cost_basis: "aegis_price_table";
  /**
   * Highest audit seq this projection considered. A COST_SUMMARY is a
   * snapshot (written before post-wave Audit Judge calls), so readers
   * recompute from the full log.
   */
  evaluated_through_seq: number;
}

/** WP-2 D5: what the legacy-named `total_*` fields of a cost summary mean. */
export type CostTotalSemantics = "recorded_subtotal";

export interface CostSummaryFields {
  execution_id: string;
  /**
   * DEPRECATED SEMANTICS (WP-2): legacy-named fields holding the raw sum of
   * usage on NODE_COMPLETED events — a recorded subtotal, never the
   * execution-wide total (see `total_semantics`). Kept for wire
   * compatibility; read `execution_total_*` for the total.
   */
  total_input_tokens: number;
  total_output_tokens: number;
  total_cost_usd: number;
  by_model: Record<string, { tokens: number; cost: number; node_count: number }>;
  by_harness: Record<string, { tokens: number; cost: number; node_count: number }>;
  /** Backing provider breakdown (v4.7 — design: private multi-provider design document §3). Nodes on "claude" are excluded. */
  by_provider: Record<string, { tokens: number; cost: number; node_count: number }>;
  estimated_fraction: number;  // 0–1; expected 0.00 under forced spawn
  // ── WP-2 explicit contract. Absent on COST_SUMMARY events written before
  // WP-2; first-party readers (run-store) fill them from the full log. ──
  /** Field-level marker for `total_input_tokens`/`total_output_tokens`/`total_cost_usd`. */
  total_semantics?: CostTotalSemantics;
  recorded_tokens?: number | null;
  recorded_cost_usd?: number | null;
  /** Execution-wide totals; null = unknown. */
  execution_total_tokens?: number | null;
  execution_total_cost_usd?: number | null;
  cost_scope?: CostCoverageScope;
  coverage_status?: CostCoverageStatus;
  cost_coverage?: CostCoverage;
}

export interface NodeFailedFields {
  node_id: string;
  node_name: string;
  error: string;
  error_stack?: string;       // v4.5: full stack trace for the dashboard error panel
}

// ── v4.5 real-time execution control field shapes ──
// A pause/resume is a human action that happened during the run, so it joins
// the tamper-evident chain (P1) exactly like an approval does.

export interface NodePausedFields {
  node_id: string;
  source: string;             // "dashboard" | "terminal"
}

export interface NodeResumedFields {
  node_id: string;
  source: string;
}

export interface AuditResultFields {
  node_id: string;
  checks_passed: string[];
  checks_failed: string[];
  reason?: string;
}

export interface ExecutionCompletedFields {
  /**
   * Execution-wide token total. WP-2: null when usage coverage is incomplete
   * (unknown, never 0). Events written before WP-2 by the governed runtime
   * carry a literal 0 that is NOT a measurement.
   */
  total_tokens: number | null;
  /** WP-2 additive: tokens recorded in the log (a subtotal unless coverage is complete). */
  recorded_tokens?: number;
  /** WP-2 additive: `CostCoverageStatus` at the terminal event (scope is terminal). */
  token_coverage?: CostCoverageStatus;
  duration_seconds: number;
  nodes_completed: number;
  nodes_failed: number;
}

// ── v3.2 multi-agent intra-node execution field shapes ──
// Audit payloads are snake_case by convention (design §4); the in-memory
// NodeExecutionPlan / SubTaskSpec camelCase shapes serialize to these.

export interface NodeRoundStartedFields {
  node_id: string;
  round: number;
  total_rounds: number;
  role: string;             // SubAgentRole
  /** Which executor backend ran this round (§15 Omnigent integration). */
  executor_type?: "claude" | "omnigent";
  /** MoA (v5.7): the concrete model id assigned to this proposer round. */
  proposer_model?: string;
}

export interface NodeRoundCompletedFields {
  node_id: string;
  round: number;
  output_size: number;      // characters in this round's output
  tokens_used: number;
}

export interface NodeRetryFields {
  node_id: string;
  attempt: number;          // 1-based attempt number being entered
  max_attempts: number;     // retry ceiling (Scheduler maxRetries)
  reason: string;
  previous_score?: number;  // the audit score that triggered the retry, if any
}

export interface BudgetExceededFields {
  node_id: string;
  budget_tokens: number;
  used_tokens: number;
  completed_rounds: number;
  planned_rounds: number;
  action: "merge_and_continue";
}

// ── v3.2.x checkpoint & resume field shapes (design §14) ──

export interface CheckpointSavedFields {
  node_id: string;
  execution_id: string;
  reason: "budget_exhausted" | "user_pause" | "signal";
  completed_rounds: number;
  pending_rounds: number;
  checkpoint_path: string;
}

export interface CheckpointResumedFields {
  node_id: string;
  execution_id: string;
  resumed_from_round: number;
  previous_tokens_used: number;
  additional_budget: number;
}

// ── v3.2.x SplitPattern learning field shapes (design §13) ──

export interface SplitPatternSavedFields {
  pattern_id: string;
  alignment_score: number;
  quality_score: number;
  task_type: string;
  sub_agent_count: number;
  execution_id: string;
}

// ── v4.3 git-worktree isolation field shapes ──

export interface WorkspaceCreatedFields {
  execution_id: string;
  path: string;
  is_git_worktree: boolean;
  base_branch?: string;
}

export interface WorkspaceCleanedFields {
  execution_id: string;
  path: string;
}

// ── v4.4 autonomy policy field shape (design §9) ──

export interface AutonomyDecisionFields {
  node_id: string;            // "" for an execution-wide level change
  level: string;              // AutonomyLevel — kept a plain string to keep this base module decoupled
  paused: boolean;            // every pause AND every proceed is logged (P1)
  reason: string;             // PauseDecision.reason, e.g. "hard_floor: production_deploy"
}

export interface BatchApprovalFields {
  node_ids: string[];                 // the nodes the batch prompt covered
  decision: string;                   // "approve_all" | "approve_selective" | "abort"
  approved_ids?: string[];            // when selective
  scope_grant?: { node_type: string; scope: string } | null; // category-wide grant, if any
}

// ── v4.3 spec refinement field shapes (design §7) ──
// Payloads are snake_case by convention; the camelCase RefinedSpec serializes
// into `spec` on SPEC_CONFIRMED verbatim.

export interface SpecStartedFields {
  goal: string;
  trigger_score: number;      // deterministic shouldRefineSpec score (0–100)
  trigger_reason: string;
  max_rounds: number;
}

export interface SpecQuestionFields {
  round: number;
  questions: string[];
}

export interface SpecRefinedFields {
  round: number;
  spec_summary: string;       // one-line refinedGoal snapshot
  open_questions: number;     // remaining unresolved count
}

export interface SpecConfirmedFields {
  spec: Record<string, unknown>;  // the full RefinedSpec, verbatim
  rounds: number;
  spec_hash: string;          // sha256 of the canonical spec (tamper-evidence)
}

export interface SpecSkippedFields {
  goal: string;
  reason: string;
}

// ── v4.6 execution-level checkpoint & resume field shapes ──

export interface ExecutionResumedFields {
  checkpoint_id: string;
  nodes_completed: number;
  source: "dashboard" | "terminal";
}

export interface ChainRepairedFields {
  entries_resigned: number;
  /** Operator who authorized the destructive re-sign (AEGIS_OPERATOR / OS user). */
  operator: string;
  /** True when the chain was already broken before repair (informational). */
  was_broken: boolean;
}

// ── S2 recursive child-link audit contracts (U003; schema-only) ────────────

/** The only child-link events authorized by the S2 audit contract. */
export const CHILD_RUN_EVENT_TYPES = [
  "CHILD_RUN_CREATE_REQUESTED",
  "CHILD_RUN_CREATED",
  "CHILD_RUN_STARTED",
  "CHILD_RUN_TERMINAL",
  "CHILD_RUN_CANCEL_REQUESTED",
] as const satisfies readonly EventType[];

export type ChildRunEventType = (typeof CHILD_RUN_EVENT_TYPES)[number];

export type ChildRunTerminalStatus = "completed" | "failed" | "cancelled" | "timeout";

/** Correlation and idempotency fields shared by every child-link event. */
export interface ChildRunLinkFields {
  parent_run_id: string;
  parent_execution_id: string;
  parent_node_id: string;
  root_run_id: string;
  root_execution_id: string;
  depth: number;
  orchestrateChildKey: string;
  attemptIndex: number;
}

/** Parent-owned request before a child identity exists. */
export type ChildRunCreateRequestedFields = ChildRunLinkFields;

/** Parent-owned link after the child RunRecord/execution identity exists. */
export interface ChildRunCreatedFields extends ChildRunLinkFields {
  child_run_id: string;
  child_execution_id: string;
}

/** Child-owned acknowledgement that normal child lifecycle start occurred. */
export type ChildRunStartedFields = ChildRunCreatedFields;

/** Parent-owned summary of an independently evidenced child terminal state. */
export interface ChildRunTerminalFields extends ChildRunCreatedFields {
  terminalStatus: ChildRunTerminalStatus;
  reason?: string;
}

/** Parent-owned cancellation propagation request after child identity exists. */
export interface ChildRunCancelRequestedFields extends ChildRunCreatedFields {
  reason: string;
}

export type ChildRunEventFields =
  | ChildRunCreateRequestedFields
  | ChildRunCreatedFields
  | ChildRunStartedFields
  | ChildRunTerminalFields
  | ChildRunCancelRequestedFields;

export interface ChildRunValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
}

const CHILD_RUN_EVENT_SET: ReadonlySet<string> = new Set(CHILD_RUN_EVENT_TYPES);
const CHILD_RUN_TERMINAL_STATUS_SET: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "timeout",
]);
const RUN_LINK_ID_PATTERN = /^run_[A-Za-z0-9_-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isValidRunLinkId(value: unknown): value is string {
  return typeof value === "string" && RUN_LINK_ID_PATTERN.test(value);
}

function addError(errors: string[], message: string): void {
  errors.push(message);
}

function requireString(
  fields: Record<string, unknown>,
  name: string,
  predicate: (value: unknown) => value is string,
  errors: string[],
): void {
  if (!predicate(fields[name])) addError(errors, `${name} must be a valid non-empty identifier`);
}

function requireNonNegativeInteger(
  fields: Record<string, unknown>,
  name: string,
  errors: string[],
): void {
  const value = fields[name];
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    addError(errors, `${name} must be a non-negative integer`);
  }
}

function requirePositiveInteger(
  fields: Record<string, unknown>,
  name: string,
  errors: string[],
): void {
  const value = fields[name];
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    addError(errors, `${name} must be a positive integer`);
  }
}

function validateChildRunFieldShape(
  event: ChildRunEventType,
  fields: Record<string, unknown>,
  errors: string[],
): void {
  const baseKeys = [
    "parent_run_id",
    "parent_execution_id",
    "parent_node_id",
    "root_run_id",
    "root_execution_id",
    "depth",
    "orchestrateChildKey",
    "attemptIndex",
  ];
  const childKeys = ["child_run_id", "child_execution_id"];
  const eventKeys =
    event === "CHILD_RUN_CREATE_REQUESTED"
      ? baseKeys
      : event === "CHILD_RUN_TERMINAL"
        ? [...baseKeys, ...childKeys, "terminalStatus", "reason"]
        : event === "CHILD_RUN_CANCEL_REQUESTED"
          ? [...baseKeys, ...childKeys, "reason"]
          : [...baseKeys, ...childKeys];
  const allowed = new Set(eventKeys);
  for (const key of Object.keys(fields)) {
    if (!allowed.has(key)) addError(errors, `field ${key} is not authorized for ${event}`);
  }

  requireString(fields, "parent_run_id", isValidRunLinkId, errors);
  requireString(fields, "parent_execution_id", isValidExecutionId, errors);
  requireString(fields, "parent_node_id", isValidNodeId, errors);
  requireString(fields, "root_run_id", isValidRunLinkId, errors);
  requireString(fields, "root_execution_id", isValidExecutionId, errors);
  requirePositiveInteger(fields, "depth", errors);
  requireNonNegativeInteger(fields, "attemptIndex", errors);

  const parentExecutionId = fields.parent_execution_id;
  const parentNodeId = fields.parent_node_id;
  const attemptIndex = fields.attemptIndex;
  if (
    isValidExecutionId(parentExecutionId) &&
    isValidNodeId(parentNodeId) &&
    Number.isSafeInteger(attemptIndex) &&
    (attemptIndex as number) >= 0
  ) {
    const expectedKey = `${parentExecutionId}:${parentNodeId}:${attemptIndex}`;
    if (fields.orchestrateChildKey !== expectedKey) {
      addError(errors, "orchestrateChildKey must match parent_execution_id:parent_node_id:attemptIndex");
    }
  } else if (!isNonEmptyString(fields.orchestrateChildKey)) {
    addError(errors, "orchestrateChildKey must be a non-empty string");
  }

  if (event !== "CHILD_RUN_CREATE_REQUESTED") {
    requireString(fields, "child_run_id", isValidRunLinkId, errors);
    requireString(fields, "child_execution_id", isValidExecutionId, errors);
  }

  if (event === "CHILD_RUN_TERMINAL") {
    if (typeof fields.terminalStatus !== "string" || !CHILD_RUN_TERMINAL_STATUS_SET.has(fields.terminalStatus)) {
      addError(errors, "terminalStatus must be completed, failed, cancelled, or timeout");
    }
    if (Object.prototype.hasOwnProperty.call(fields, "reason") && !isNonEmptyString(fields.reason)) {
      addError(errors, "reason must be a non-empty string when present");
    }
  }

  if (event === "CHILD_RUN_CANCEL_REQUESTED" && !isNonEmptyString(fields.reason)) {
    addError(errors, "reason is required and must be a non-empty string");
  }
}

function envelopeOwner(event: ChildRunEventType, fields: Record<string, unknown>): unknown {
  return event === "CHILD_RUN_STARTED" ? fields.child_execution_id : fields.parent_execution_id;
}

/**
 * Pure structural validation for a child-link payload. No I/O, audit append,
 * replay, runtime, or recovery behavior is reachable from this function.
 */
export function validateChildRunEventFields(
  event: unknown,
  fields: unknown,
  envelopeExecutionId?: unknown,
): ChildRunValidationResult {
  const errors: string[] = [];
  if (typeof event !== "string" || !CHILD_RUN_EVENT_SET.has(event)) {
    addError(errors, "event is not an authorized CHILD_RUN event");
    return { valid: false, errors };
  }
  if (!isRecord(fields)) {
    addError(errors, "fields must be a non-null object");
    return { valid: false, errors };
  }

  validateChildRunFieldShape(event as ChildRunEventType, fields, errors);
  if (envelopeExecutionId !== undefined) {
    if (!isValidExecutionId(envelopeExecutionId)) {
      addError(errors, "envelope execution_id must be a valid execution identifier");
    } else if (envelopeExecutionId !== envelopeOwner(event as ChildRunEventType, fields)) {
      addError(errors, "envelope execution_id does not own this child-link event");
    }
  }
  return { valid: errors.length === 0, errors };
}

/** Validate the existing AuditEvent envelope together with its child-link fields. */
export function validateChildRunEvent(
  event: unknown,
  executionId: unknown,
  fields: unknown,
): ChildRunValidationResult {
  return validateChildRunEventFields(event, fields, executionId);
}

export function isChildRunEventType(value: unknown): value is ChildRunEventType {
  return typeof value === "string" && CHILD_RUN_EVENT_SET.has(value);
}

export function isValidChildRunEventFields(
  event: unknown,
  fields: unknown,
  envelopeExecutionId?: unknown,
): fields is ChildRunEventFields {
  return validateChildRunEventFields(event, fields, envelopeExecutionId).valid;
}

export function isChildRunCreateRequestedFields(
  fields: unknown,
  envelopeExecutionId?: unknown,
): fields is ChildRunCreateRequestedFields {
  return isValidChildRunEventFields("CHILD_RUN_CREATE_REQUESTED", fields, envelopeExecutionId);
}

export function isChildRunCreatedFields(
  fields: unknown,
  envelopeExecutionId?: unknown,
): fields is ChildRunCreatedFields {
  return isValidChildRunEventFields("CHILD_RUN_CREATED", fields, envelopeExecutionId);
}

export function isChildRunStartedFields(
  fields: unknown,
  envelopeExecutionId?: unknown,
): fields is ChildRunStartedFields {
  return isValidChildRunEventFields("CHILD_RUN_STARTED", fields, envelopeExecutionId);
}

export function isChildRunTerminalFields(
  fields: unknown,
  envelopeExecutionId?: unknown,
): fields is ChildRunTerminalFields {
  return isValidChildRunEventFields("CHILD_RUN_TERMINAL", fields, envelopeExecutionId);
}

export function isChildRunCancelRequestedFields(
  fields: unknown,
  envelopeExecutionId?: unknown,
): fields is ChildRunCancelRequestedFields {
  return isValidChildRunEventFields("CHILD_RUN_CANCEL_REQUESTED", fields, envelopeExecutionId);
}

// ─── F5 append-lock configuration ─────────────────────────

/** A held lock older than this is considered abandoned (crashed holder). */
const LOCK_STALE_MS = 10_000;
/**
 * How long acquireAppendLock spins before giving up with an error.
 * Deliberately LONGER than LOCK_STALE_MS: a lock abandoned in a state that
 * only the age check can clear (unreadable content, pid reuse by an
 * unrelated live process) must be recoverable within a single append() call
 * — with a timeout shorter than staleness, the staleness escape hatch could
 * never fire and the first appends after such a crash would fail spuriously.
 */
const LOCK_ACQUIRE_TIMEOUT_MS = 12_000;
/** Sleep between lock-acquisition retries. */
const LOCK_RETRY_MS = 5;
/** Test-only overrides so staleness/timeout behavior is testable in ms, not seconds. */
function lockStaleMs(): number {
  const v = Number(process.env.AEGIS_LOCK_STALE_MS);
  return Number.isFinite(v) && v > 0 ? v : LOCK_STALE_MS;
}
function lockAcquireTimeoutMs(): number {
  const v = Number(process.env.AEGIS_LOCK_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : LOCK_ACQUIRE_TIMEOUT_MS;
}
/** Synchronous sleep (append() must stay synchronous — see acquireAppendLock). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Clamp a tail entry's seq to a usable number. A tampered tail like
 * `{"seq":1e999}` parses to Infinity; seeding from it would make every later
 * seq Infinity (serialized as null by JSON.stringify), compounding the
 * corruption instead of just leaving the chain invalid.
 */
function safeSeq(seq: unknown): number {
  return typeof seq === "number" && Number.isFinite(seq) ? seq : 0;
}

/** Is `pid` a live process? EPERM means "alive but not ours" — still live. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

// ─── AuditLog class ───────────────────────────────────────

export class AuditLog {
  private readonly path: string;
  private readonly secret: string;
  private readonly readOnly: boolean;
  private seq = 0;
  private prevHash = "genesis";
  private readonly hooks: AuditLogHooks;
  private guardRunning = false;

  constructor(
    logPath = ".aegis/audit-log.jsonl",
    secret?: string,
    hooks: AuditLogHooks = {},
    options: { readOnly?: boolean } = {},
  ) {
    this.path = logPath;
    this.hooks = hooks;
    this.readOnly = options.readOnly === true;
    if (!this.readOnly) this.ensureDir();
    this.secret = this.readOnly
      ? resolveHmacSecretReadOnly(dirname(this.path), secret)
      : this.resolveSecret(secret);
    if (!this.readOnly) this.loadState();
  }

  // ── Public API ──────────────────────────────────────────

  /**
   * Append one event, atomically with respect to every other AuditLog
   * instance — in this process or any other — writing to the same file.
   *
   * F5 fix: seq/prevHash are re-seeded from the log's actual tail *inside*
   * the append critical section, not just at construction. A long-lived
   * instance (the orchestrator holds one across an entire run) therefore
   * self-heals after any out-of-band append (cancelRun's ABORTED, the
   * dashboard's EXECUTION_RESUMED) instead of writing a
   * duplicate seq HMAC-chained to the wrong predecessor. The critical
   * section (tail-read → compose → write) is serialized by an advisory
   * lock file:
   *   - cross-process: the exclusive-create lock is the mutual exclusion;
   *   - in-process: append() is fully synchronous (no awaits), so two
   *     appends can never interleave on the event loop — the lock is
   *     redundant there but harmless.
   */
  append(event: EventType, executionId: string, fields: Record<string, unknown>): AuditEvent {
    if (isHumanEvidenceEvent(event)) throw new Error("HUMAN_EVIDENCE_APPEND_BOUNDARY");
    if (event === ACCEPTANCE_RECORDED_EVENT) throw new AcceptanceAppendBoundaryError();
    return this.appendInternal(event, executionId, fields)!;
  }

  /**
   * Append only when `guard` authorizes the append against the verified event
   * list materialized inside the current append critical section. The guard is
   * deliberately synchronous and receives no mutable store or I/O capability.
   * A denied append returns null and mutates neither durable audit state nor
   * the caller's RunRecord projection.
   */
  appendGuarded(
    event: EventType,
    executionId: string,
    fields: Record<string, unknown>,
    guard: AuditAppendGuard,
  ): AuditEvent | null {
    if (isHumanEvidenceEvent(event)) throw new Error("HUMAN_EVIDENCE_APPEND_BOUNDARY");
    if (event === ACCEPTANCE_RECORDED_EVENT) throw new AcceptanceAppendBoundaryError();
    return this.appendInternal(event, executionId, fields, guard);
  }

  /**
   * The sole acceptance append boundary.  Acceptance evidence is independently
   * re-derived from a verified audit snapshot before any append-side mutation
   * and again while the normal append lock is held.  The optional guard is
   * evaluated only after that validation, so it can deny but never relax it.
   */
  appendAcceptance(
    executionId: string,
    fields: Record<string, unknown>,
    guard?: AuditAppendGuard,
  ): AuditEvent | null {
    // Perform an admission check before capture/preflight/lock acquisition so
    // forged acceptance fields cannot reach the durable append boundary.  The
    // same check is repeated inside appendInternal for TOCTOU protection.
    assertValidExecutionId(executionId, "acceptance append");
    const normalizedFields = normalizeAuditFields(fields);
    const persistedFields = normalizeAcceptanceEventFields(normalizedFields, executionId);
    const verified = this.verifiedRead();
    if (!verified.valid) throw new AuditIntegrityError(verified.reason, verified.brokenAt);
    assertAcceptanceAppendBinding(persistedFields, verified.events, executionId);
    return this.appendInternal(ACCEPTANCE_RECORDED_EVENT, executionId, fields, guard, true);
  }

  /** Opaque, single-use admission issued only by the authenticated domain writer. */
  appendHumanEvidence(event: "OPERATOR_FEEDBACK_RECORDED" | "OWNER_SIGNOFF_RECORDED", executionId: string, admission: object): AuditEvent {
    return this.appendInternal(event, executionId, {}, undefined, false, admission)!;
  }

  private appendInternal(
    event: EventType,
    executionId: string,
    fields: Record<string, unknown>,
    guard?: AuditAppendGuard,
    allowAcceptance = false,
    humanAdmission?: object,
  ): AuditEvent | null {
    if (this.readOnly) throw new Error("audit-log: read-only instance cannot append");
    if (isHumanEvidenceEvent(event) && humanAdmission === undefined) throw new Error("HUMAN_EVIDENCE_APPEND_BOUNDARY");
    if (event === ACCEPTANCE_RECORDED_EVENT && !allowAcceptance) throw new AcceptanceAppendBoundaryError();
    if (this.guardRunning) throw new AuditAppendGuardReentrancyError();
    // U005: reject an unsafe execution id at the append boundary, BEFORE the
    // lock, the sequence increment, or any byte reaches disk. An invalid id
    // therefore writes zero bytes and acquires no lock.
    assertValidExecutionId(executionId, "audit append");
    // Normalize caller data BEFORE acquiring the append lock, so the HMAC
    // covers exactly what JSON persistence will retain and an unpersistable
    // payload is rejected before any lock, sequence increment, or file
    // mutation happens (pre-I/O enforcement).
    const normalizedFields = normalizeAuditFields(fields);
    // G5 acceptance payloads are structurally validated before any audit
    // domain capture, capability probe, lock acquisition, sequence increment,
    // or byte write.  The validator also materializes missing G4 attribution
    // as explicit unknown attribution, so every persisted acceptance event
    // has the required provenance field without changing G1/G2 semantics.
    let persistedFields = event === ACCEPTANCE_RECORDED_EVENT
      ? normalizeAcceptanceEventFields(normalizedFields, executionId)
      : normalizedFields;
    // The immutable audit-domain snapshot is established BEFORE the capability
    // preflight. The preflight probe writes real objects inside the root it is
    // handed, so probing a lexical `dirname(this.path)` would mutate whatever a
    // substituted audit directory points at before any authority existed to
    // refuse it. Capturing first means the probe only ever runs against the
    // physical root this transaction is already bound to.
    const domain = captureAuditDomain(this.path);
    // Preflight precedes the append lock: acquiring that O_EXCL lock is itself
    // a protected filesystem mutation and may not happen under silent
    // capability degradation.
    requireFilesystemCapabilities(domain.physicalRoot, "audit-append", [
      "lstat_dev_ino",
      "o_nofollow",
      "o_excl",
      "symlink_detection",
      "cooperative_lockfile",
      "ownership_permission",
    ]);
    revalidateAuditDomain(domain);
    this.acquireAppendLock(domain);
    try {
      const snapshot = this.readVerifiedSnapshot(domain);
      if (!snapshot.result.valid) {
        throw new AuditIntegrityError(
          snapshot.needsSeparator
            ? `${snapshot.result.reason} (the final line is unterminated; if it is a torn write from a crashed process, ` +
              `\`${TORN_TAIL_RECOVERY_COMMAND}\` preserves it as evidence and truncates it)`
            : snapshot.result.reason,
          snapshot.result.brokenAt,
        );
      }
      if (isHumanEvidenceEvent(event)) {
        persistedFields = normalizeAuditFields(admitHumanEvidence(humanAdmission!, this, event, executionId, snapshot.result.events));
      }
      if (event === ACCEPTANCE_RECORDED_EVENT) {
        // This is the durable boundary's authoritative admission check.  It
        // does not trust the caller's guard or the preflight result; it derives
        // the target artifact and all snapshot state from this verified chain.
        assertAcceptanceAppendBinding(persistedFields, snapshot.result.events, executionId);
      }
      if (guard !== undefined) {
        if (this.guardRunning) throw new AuditAppendGuardReentrancyError();
        this.guardRunning = true;
        let allowed = false;
        try {
          allowed = guard(snapshot.result.events);
        } finally {
          this.guardRunning = false;
        }
        if (!allowed) return null;
      }
      return this.writeChainedEntry(
        domain,
        snapshot.result.events.at(-1),
        snapshot.needsSeparator,
        event,
        executionId,
        persistedFields,
      );
    } finally {
      this.releaseAppendLock();
    }
  }

  /**
   * Compose, sign and durably append one entry after `tail`. The caller holds
   * the append lock and has verified the snapshot `tail` came from.
   */
  private writeChainedEntry(
    domain: AuditDomainSnapshot,
    tail: AuditEvent | undefined,
    needsSeparator: boolean,
    event: EventType,
    executionId: string,
    persistedFields: Record<string, unknown>,
  ): AuditEvent {
    if (tail !== undefined) {
      this.seq = safeSeq(tail.seq);
      this.prevHash = tail.hmac;
    }
    this.seq += 1;
    const entry: AuditEvent = {
      ...persistedFields,
      ts: new Date().toISOString(),
      event,
      execution_id: executionId,
      seq: this.seq,
      // Written inside the entry so the version selector is itself covered
      // by this entry's HMAC and cannot be downgraded without detection.
      [CANON_VERSION_FIELD]: CANON_VERSION_CURRENT,
      hmac: "",
    };
    entry.hmac = this.computeHmac(entry, this.prevHash, CANON_VERSION_CURRENT);
    // The tail above is only authoritative while this exact lock is still
    // ours. A waiter may break a lock older than the staleness window; if
    // that happened during this critical section, refuse (throws) instead
    // of forking the chain. Refreshing the mtime here also keeps the lock
    // from looking stale for the short remaining write.
    this.touchAppendLock();
    this.prevHash = entry.hmac;

    secureAuditAppend(
      this.path,
      `${needsSeparator ? "\n" : ""}${JSON.stringify(entry)}\n`,
      domain
    );
    this._chainBroken = false;
    return entry;
  }

  /**
   * A2 (2026-11-15 remediation): recover from a torn final line left by a
   * crashed writer. Explicit operator action (`aegis verify-chain
   * --recover-torn-tail`); `append()` never does this on its own.
   *
   * Under the append lock it accepts ONLY this shape: every newline-terminated
   * line verifies as one complete chain, and the bytes after the last newline
   * are non-empty and are not a valid next entry. Anything else is refused
   * with the log unchanged. On acceptance it
   *   1. writes the fragment (base64), its SHA-256, offset and the prior chain
   *      head to a new evidence file `<log>.torn-tail/…` (exclusive create,
   *      fsync) BEFORE any mutation;
   *   2. truncates exactly the fragment bytes through an identity-checked
   *      descriptor that re-proves the bytes are the ones verified;
   *   3. appends a normally chained AUDIT_TAIL_RECOVERED event carrying the
   *      same facts.
   * No existing entry or HMAC is rewritten, so nothing is re-signed. A crash
   * between 1 and 3 leaves an evidence file without a chain event, which is
   * visible and harmless; a repeated recovery writes a distinct file.
   */
  /**
   * A2: list `<log>.torn-tail/` evidence and classify each file against the
   * verified chain. An `unrecorded` entry means a recovery preserved and
   * truncated a fragment but never chained its event; `aegis verify-chain`
   * reports it and `--recover-torn-tail` can complete it.
   */
  inspectTornTailEvidence(): TornTailEvidenceInspection {
    const { recorded, unrecorded, invalid } = this.classifyTornTailEvidence(this.read());
    return { recorded, unrecorded, invalid };
  }

  private classifyTornTailEvidence(events: readonly AuditEvent[]): TornTailEvidenceInspection & {
    pending: TornTailEvidence[];
  } {
    const dir = `${this.path}.torn-tail`;
    const result = { recorded: [] as string[], unrecorded: [] as string[], invalid: [] as string[], pending: [] as TornTailEvidence[] };
    let dirStat;
    try {
      dirStat = lstatSync(dir);
    } catch {
      return result; // no evidence directory: nothing was ever recovered
    }
    // Never follow a substituted evidence location: a symlink or non-directory
    // is reported invalid and nothing in it is read.
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      result.invalid.push(dir);
      return result;
    }
    let names: string[];
    try {
      names = readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
    } catch {
      result.invalid.push(dir);
      return result;
    }
    const recoveries = events.filter((event) => event.event === "AUDIT_TAIL_RECOVERED");
    for (const name of names) {
      const path = join(dir, name);
      const evidence = readTornTailEvidence(path, this.secret, this.path);
      if (evidence === null) {
        result.invalid.push(path);
        continue;
      }
      const chained = recoveries.some((event) =>
        event["evidence_file"] === path ||
        (event["fragment_sha256"] === evidence.fragment_sha256 &&
          event["truncated_at_offset"] === evidence.truncated_at_offset &&
          event["prior_seq"] === evidence.prior_seq));
      if (chained) {
        result.recorded.push(path);
      } else {
        result.unrecorded.push(path);
        result.pending.push(evidence);
      }
    }
    return result;
  }

  recoverTornTail(): TornTailRecoveryResult {
    if (this.readOnly) throw new Error("audit-log: read-only instance cannot recover");
    const domain = captureAuditDomain(this.path);
    requireFilesystemCapabilities(domain.physicalRoot, "audit-append", [
      "lstat_dev_ino",
      "o_nofollow",
      "o_excl",
      "symlink_detection",
      "cooperative_lockfile",
      "ownership_permission",
    ]);
    revalidateAuditDomain(domain);
    this.acquireAppendLock(domain);
    try {
      const bytes = secureAuditSnapshot(this.path, domain);
      const offset = bytes.lastIndexOf(0x0a) + 1;
      const fragment = bytes.subarray(offset);
      if (fragment.length === 0) {
        return this.completeEarlierRecovery(domain, bytes);
      }
      const prefixLines = bytes.subarray(0, offset).toString("utf8").split("\n").filter(Boolean);
      const prefix = this.verifyInternal(prefixLines);
      if (!prefix.valid) {
        throw new AuditTailRecoveryRefusedError(
          `corruption is not confined to the final fragment (line ${String(prefix.brokenAt)}: ${prefix.reason ?? "invalid"})`
        );
      }
      const withFragment = this.verifyInternal([...prefixLines, fragment.toString("utf8")]);
      if (withFragment.valid) {
        throw new AuditTailRecoveryRefusedError(
          "the final line is a complete, valid entry that only lacks its newline; append handles this without recovery"
        );
      }
      // A torn write is a prefix of one `JSON.stringify(entry)` and cannot
      // itself parse. A final line that parses but fails verification is a
      // complete record with a wrong HMAC/seq (edit, forgery, foreign key) —
      // not a tear. Refuse it so recovery can never remove a tampered record.
      let fragmentParses = false;
      try {
        JSON.parse(fragment.toString("utf8"));
        fragmentParses = true;
      } catch {
        // expected for a torn write
      }
      if (fragmentParses) {
        throw new AuditTailRecoveryRefusedError(
          `the final line is complete JSON that fails chain verification (${withFragment.reason ?? "invalid"}); ` +
            "that is not a torn write and is not recovered"
        );
      }
      const events = prefixLines.map((line) => JSON.parse(line) as AuditEvent);
      const tail = events.at(-1);
      const fragmentSha256 = createHash("sha256").update(fragment).digest("hex");
      const priorSeq = tail?.seq ?? 0;
      const facts = {
        truncated_at_offset: offset,
        fragment_bytes: fragment.length,
        fragment_sha256: fragmentSha256,
        prior_seq: priorSeq,
        prior_hmac: tail?.hmac ?? null,
        fragment_verification: withFragment.reason ?? "invalid",
      };
      const evidenceDir = `${this.path}.torn-tail`;
      const evidencePath = join(
        evidenceDir,
        `after-seq-${priorSeq}-${fragmentSha256.slice(0, 16)}-${randomBytes(4).toString("hex")}.json`,
      );
      exclusiveCreateFile(
        evidencePath,
        JSON.stringify({
          kind: "aegis.audit.torn_tail_evidence",
          version: 1,
          log_path: this.path,
          detected_at: new Date().toISOString(),
          ...facts,
          fragment_base64: fragment.toString("base64"),
          evidence_hmac: tornTailEvidenceHmac(this.secret, { log_path: this.path, ...facts }),
        }, null, 2) + "\n",
      );
      // The evidence's directory entry must be durable before any byte of the
      // log is removed: otherwise a power loss could keep the truncation and
      // lose the only copy of the fragment. A failure here aborts before
      // truncation; the log keeps its torn tail and the evidence file stays.
      this.syncEvidenceDirectory(evidenceDir);
      // ...and the evidence directory's own entry in the log's directory
      // (it may have just been created).
      this.syncEvidenceDirectory(dirname(evidenceDir));
      // Truncate only while this exact append lock is still ours.
      this.touchAppendLock();
      secureAuditTruncate(this.path, bytes, offset, domain);
      if (tail === undefined) {
        // Whole-file fragment: the recovery event is the genesis entry. Do not
        // inherit sequence state from an earlier use of this instance.
        this.seq = 0;
        this.prevHash = "genesis";
      }
      let entry: AuditEvent;
      try {
        entry = this.writeChainedEntry(
          domain,
          tail,
          false,
          "AUDIT_TAIL_RECOVERED",
          AUDIT_MAINTENANCE_EXECUTION_ID,
          normalizeAuditFields({ ...facts, evidence_file: evidencePath }),
        );
      } catch (err) {
        // The fragment is already preserved and truncated; the chain is valid
        // but does not yet record the recovery. Say so explicitly.
        throw new Error(
          `audit torn-tail recovery incomplete: the fragment was preserved in ${evidencePath} and truncated ` +
            `at offset ${offset}, but the AUDIT_TAIL_RECOVERED event could not be appended ` +
            `(${err instanceof Error ? err.message : String(err)}). The evidence file is the only record of this recovery until \`${TORN_TAIL_RECOVERY_COMMAND}\` is run again to chain it.`
        );
      }
      return {
        truncatedAtOffset: offset,
        fragmentBytes: fragment.length,
        fragmentSha256,
        evidencePath,
        recoverySeq: entry.seq,
        completedEarlierRecovery: false,
      };
    } finally {
      this.releaseAppendLock();
    }
  }

  /**
   * A2: chain the AUDIT_TAIL_RECOVERED event for an earlier recovery whose
   * event append failed. Caller holds the append lock over `bytes`. Accepted
   * only for exactly one self-consistent evidence file whose recorded chain
   * head (`prior_seq`, `prior_hmac`) and truncation offset match this log.
   */
  /** fsync a directory so a newly created entry in it survives a crash. */
  private syncEvidenceDirectory(dir: string): void {
    const fd = openSync(dir, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0));
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  private completeEarlierRecovery(domain: AuditDomainSnapshot, bytes: Buffer): TornTailRecoveryResult {
    const lines = bytes.toString("utf8").split("\n").filter(Boolean);
    const verdict = this.verifyInternal(lines);
    if (!verdict.valid) {
      throw new AuditIntegrityError(verdict.reason ?? "audit chain invalid", verdict.brokenAt);
    }
    const events = lines.map((line) => JSON.parse(line) as AuditEvent);
    const { pending: allPending } = this.classifyTornTailEvidence(events);
    // Several files can describe the SAME truncation (e.g. a run that failed
    // before truncating, then a rerun that truncated but could not chain its
    // event). Identical facts are one recovery; once it is chained, every copy
    // matches it and reads as recorded. Differing facts still need a human.
    const factsKey = (e: TornTailEvidence) => JSON.stringify([
      e.fragment_sha256, e.fragment_bytes, e.truncated_at_offset, e.prior_seq, e.prior_hmac,
    ]);
    const pending = allPending.filter((e, i) => allPending.findIndex((o) => factsKey(o) === factsKey(e)) === i);
    if (pending.length === 0) {
      throw new AuditTailRecoveryRefusedError(
        "the log ends with a complete line; there is no torn tail and no unrecorded recovery evidence"
      );
    }
    if (pending.length > 1) {
      throw new AuditTailRecoveryRefusedError(
        `${pending.length} unrecorded recovery evidence files exist; resolve them by hand: ${pending.map((e) => e.path).join(", ")}`
      );
    }
    const evidence = pending[0]!;
    const anchor = evidence.prior_seq === 0 ? undefined : events[evidence.prior_seq - 1];
    const anchorHmac = anchor?.hmac ?? null;
    const anchorOffset = lines
      .slice(0, evidence.prior_seq)
      .reduce((sum, line) => sum + Buffer.byteLength(line, "utf8") + 1, 0);
    if ((evidence.prior_seq > 0 && anchor === undefined) || anchorHmac !== evidence.prior_hmac ||
        anchorOffset !== evidence.truncated_at_offset) {
      throw new AuditTailRecoveryRefusedError(
        `unrecorded evidence ${evidence.path} does not match this log's chain at seq ${evidence.prior_seq}; not recorded`
      );
    }
    const entry = this.writeChainedEntry(
      domain,
      events.at(-1),
      false,
      "AUDIT_TAIL_RECOVERED",
      AUDIT_MAINTENANCE_EXECUTION_ID,
      normalizeAuditFields({
        truncated_at_offset: evidence.truncated_at_offset,
        fragment_bytes: evidence.fragment_bytes,
        fragment_sha256: evidence.fragment_sha256,
        prior_seq: evidence.prior_seq,
        prior_hmac: evidence.prior_hmac,
        fragment_verification: evidence.fragment_verification,
        evidence_file: evidence.path,
        recorded_late: true,
      }),
    );
    return {
      truncatedAtOffset: evidence.truncated_at_offset,
      fragmentBytes: evidence.fragment_bytes,
      fragmentSha256: evidence.fragment_sha256,
      evidencePath: evidence.path,
      recoverySeq: entry.seq,
      completedEarlierRecovery: true,
    };
  }

  /** Read all entries, optionally filtered by execution_id */
  read(executionId?: string): AuditEvent[] {
    const snapshot = this.verifiedRead();
    if (!snapshot.valid) {
      throw new AuditIntegrityError(snapshot.reason, snapshot.brokenAt);
    }
    return executionId
      ? snapshot.events.filter((event) => event.execution_id === executionId)
      : snapshot.events;
  }

  /**
   * Raw diagnostic inspection. It returns parsed lines and a `warnings` list
   * for malformed lines, but is explicitly marked untrusted and cannot mint
   * authority. Authority callers must use read()/verifiedRead().
   */
  readWithWarnings(executionId?: string): UntrustedAuditDiagnostic {
    const snapshot = this.readSnapshot();
    if (snapshot.length === 0) return { trusted: false, events: [], warnings: [] };
    const lines = snapshot.toString("utf8")
      .split("\n")
      .filter(Boolean);
    const events: AuditEvent[] = [];
    const warnings: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      try {
        events.push(JSON.parse(lines[i]!) as AuditEvent);
      } catch {
        const line = lines[i]!;
        const preview = line.length > 80 ? `${line.slice(0, 80)}...` : line;
        const warning = `[aegis] audit-log: skipping malformed line ${i + 1}: ${preview}`;
        process.stderr.write(warning + "\n");
        warnings.push(warning);
      }
    }
    return {
      trusted: false,
      events: executionId ? events.filter((e) => e.execution_id === executionId) : events,
      warnings,
    };
  }

  /** List distinct execution IDs */
  listExecutions(): string[] {
    const ids = new Set(this.read().map((e) => e.execution_id));
    return [...ids];
  }

  /**
   * Verify HMAC chain integrity — walks every entry and recomputes each HMAC
   * with the current secret. The inner loop is shared with loadState() so the
   * on-load check and the explicit CLI check use the exact same logic.
   */
  verify(): { valid: boolean; brokenAt?: number; reason?: string } {
    const snapshot = this.verifiedRead();
    if (!snapshot.valid) return snapshot;
    return { valid: true };
  }

  /**
   * Verify and parse the exact same no-follow byte snapshot. This closes the
   * verify-then-re-read race for consumers such as deliverable authority.
   */
  verifiedRead():
    | { valid: true; events: AuditEvent[] }
    | { valid: false; brokenAt?: number; reason: string } {
    return this.readVerifiedSnapshot().result;
  }

  private readVerifiedSnapshot(domain?: AuditDomainSnapshot): {
    result: VerifiedAuditRead;
    needsSeparator: boolean;
  } {
    const bytes = domain === undefined ? this.readSnapshot() : secureAuditSnapshot(this.path, domain);
    const lines = bytes.toString("utf8").split("\n").filter(Boolean);
    const needsSeparator = bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a;
    if (lines.length === 0) return { result: { valid: true, events: [] }, needsSeparator };
    const verdict = this.verifyInternal(lines);
    if (!verdict.valid) {
      return {
        result: {
          valid: false,
          ...(verdict.brokenAt !== undefined ? { brokenAt: verdict.brokenAt } : {}),
          reason: verdict.reason ?? "audit chain invalid",
        },
        needsSeparator,
      };
    }
    return {
      result: { valid: true, events: lines.map((line) => JSON.parse(line) as AuditEvent) },
      needsSeparator,
    };
  }

  /** Read without allowing a missing audit parent or leaf to be initialized. */
  private readSnapshot(): Buffer {
    if (this.readOnly) {
      const leaf = inspectPersistedLeaf(this.path);
      if (leaf.kind === "absent") return Buffer.alloc(0);
      if (leaf.kind === "contradiction") {
        throw new AuditAuthorityError(leaf.reason, this.path);
      }
    }
    return secureAuditSnapshot(this.path);
  }

  /**
   * Shared chain-walk that both loadState (stderr warning) and verify (CLI
   * output) use. Takes pre-parsed lines so we don't re-read the file.
   */
  private verifyInternal(
    lines: string[]
  ): { valid: boolean; brokenAt?: number; reason?: string } {
    let prev = "genesis";
    for (let i = 0; i < lines.length; i++) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(lines[i]!);
      } catch {
        return { valid: false, brokenAt: i + 1, reason: "malformed JSON" };
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { valid: false, brokenAt: i + 1, reason: "audit entry is not a JSON object" };
      }
      const entry = parsed as AuditEvent;
      if (typeof entry.hmac !== "string" || entry.hmac.length === 0) {
        return { valid: false, brokenAt: i + 1, reason: "missing or malformed hmac" };
      }
      if (typeof entry.seq !== "number" || !Number.isInteger(entry.seq) || entry.seq !== i + 1) {
        return {
          valid: false,
          brokenAt: i + 1,
          reason: `audit sequence invalid: expected ${i + 1}, got ${String(entry.seq)}`,
        };
      }
      const storedHmac = entry.hmac;
      let expected: string;
      try {
        // Version resolution and canonicalization fail closed (C14): an
        // unknown or malformed `canon_v`, or a value the canonicalizer
        // refuses, is a verification failure — never a silent fallback to a
        // different canonicalization.
        expected = this.computeHmac(entry, prev);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        return {
          valid: false,
          brokenAt: i + 1,
          reason: `canonicalization failed at seq ${String(entry.seq)}: ${reason}`,
        };
      }
      if (storedHmac !== expected) {
        return { valid: false, brokenAt: i + 1, reason: `HMAC mismatch at seq ${entry.seq}` };
      }
      prev = storedHmac;
    }
    return { valid: true };
  }

  /** Repair is completely unavailable in the Initial Demo build. */
  repair(_options: RepairOptions): RepairResult | null {
    throw new AuditRepairUnavailableError();
  }

  /** Every repair transaction recorded for this log, with its signature checked. */
  repairProvenance(): { record: RepairProvenanceRecord; signatureValid: boolean }[] {
    return verifyProvenance(this.path, this.secret);
  }

  /**
   * Chain verification that also reports repair provenance.
   *
   * A repaired chain verifies cleanly by construction — that is what repair
   * does. Reporting only `valid: true` would therefore hide the fact that some
   * entries were re-signed without ever having verified. This surfaces that
   * history so a caller cannot mistake a laundered chain for an untouched one.
   */
  verifyWithProvenance(): {
    valid: boolean;
    brokenAt?: number;
    reason?: string;
    repaired: boolean;
    resignedUnverified: number;
    provenanceSignaturesValid: boolean;
    quarantinedOriginals: string[];
    provenanceContradiction?: string;
  } {
    const base = this.verify();
    const inspection = inspectAndVerifyProvenance(this.path, this.secret);
    const quarantine = inspectRepairQuarantine(this.path);
    const prov = inspection.checked;
    const contradiction = !inspection.present && quarantine.present
      ? "retained audit quarantine proves a repair occurred but its provenance sidecar is absent"
      : inspection.present &&
          (inspection.nonEmptyLines === 0 || inspection.malformedLines > 0 || prov.length === 0)
        ? "repair provenance sidecar exists but contains no complete trustworthy record"
        : undefined;
    return {
      ...base,
      repaired: inspection.present || quarantine.present,
      resignedUnverified: prov.reduce((n, p) => n + (p.record.resigned_unverified || 0), 0),
      provenanceSignaturesValid: !contradiction && prov.every(p => p.signatureValid),
      quarantinedOriginals: prov.length > 0
        ? prov.map(p => p.record.quarantine_path)
        : quarantine.originals,
      ...(contradiction ? { provenanceContradiction: contradiction } : {}),
    };
  }

  // ── Private helpers ─────────────────────────────────────

  private ensureDir() {
    // Component-wise protected creation rejects a linked ancestor before any
    // audit directory is created through it.
    ensureProtectedParent(this.path, "audit-domain-parent-create");
  }

  /**
   * Resolve the HMAC signing secret. Order: explicit arg → AEGIS_HMAC_SECRET
   * env var → per-directory random keyfile. Never falls back to a constant.
   */
  private resolveSecret(explicit?: string): string {
    return resolveHmacSecret(dirname(this.path), explicit);
  }

  // ── F5: append serialization + tail re-seed ─────────────

  private lockPath(): string {
    return this.path + ".lock";
  }

  /** Immutable authority and identity for the currently held append lock. */
  private lockContext: {
    domain: AuditDomainSnapshot;
    path: string;
    identity: IdentitySnapshot;
    token: string;
  } | null = null;

  /**
   * Advisory cross-process lock. Hardened after the adversarial audit found
   * the original scheme (openSync "wx" then a separate writeSync of the pid,
   * with "empty/unreadable ⇒ dead ⇒ unlink immediately") lost mutual
   * exclusion under real contention: a waiter reading the lock in the window
   * between the holder's create and pid-write saw an empty file, judged the
   * holder dead, and broke a live lock — 10 concurrent writer processes
   * corrupted the chain on every trial.
   *
   * Scheme now:
   *   - capture the complete audit-domain anchor chain once, before lock
   *     creation, and carry that immutable generation through the append;
   *   - create with O_EXCL|O_NOFOLLOW, bind the descriptor and leaf identity,
   *     then write the holder token (pid:random) through that descriptor;
   *   - Empty or unreadable lock content is NOT evidence of a dead holder;
   *     such locks are only broken by age (> LOCK_STALE_MS).
   *   - A lock is broken only when the recorded pid is provably dead, or the
   *     lock has exceeded the staleness age. The exact lock identity, content,
   *     mtime, and captured parent generation are revalidated immediately
   *     before unlink.
   *   - Release only unlinks the lock if it still carries OUR token, so a
   *     holder whose lock was stolen (staleness) cannot unlink the thief's.
   *   - The deadline is checked on EVERY iteration — an unremovable lock
   *     path (e.g. a directory) fails loudly at the timeout instead of
   *     spinning forever.
   *
   * Long critical sections may keep their lock fresh via mtime heartbeats,
   * so the staleness escape only fires for genuinely abandoned locks.
   *
   * Synchronous by design: append() must stay synchronous (every call site
   * relies on it), and a synchronous critical section is also what makes
   * same-process appends atomic on the event loop. The cost: a contended
   * acquire blocks this process's event loop (worst case the full timeout);
   * with exclusion actually held, real contention windows are sub-ms.
   */
  private acquireAppendLock(domain: AuditDomainSnapshot): void {
    revalidateAuditDomain(domain);
    const lock = physicalAuditLeaf(domain, this.lockPath());
    const token = `${process.pid}:${randomBytes(8).toString("hex")}`;
    const timeoutMs = lockAcquireTimeoutMs();
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const identity = this.tryCreateLock(domain, lock, token);
      if (identity !== null) {
        this.lockContext = { domain, path: lock, identity, token };
        return;
      }
      if (Date.now() > deadline) {
        throw new Error(
          `audit-log: could not acquire append lock ${lock} within ` +
          `${timeoutMs}ms — another writer is holding it. ` +
          `If no aegis process is running, delete the lock file.`
        );
      }
      this.maybeBreakStaleLock(domain, lock);
      sleepSync(LOCK_RETRY_MS);
    }
  }

  /**
   * Attempt to create the lock with exclusive, no-follow descriptor semantics.
   * Returns its bound identity on success or null when a regular lock exists.
   */
  private tryCreateLock(
    domain: AuditDomainSnapshot,
    lock: string,
    token: string
  ): IdentitySnapshot | null {
    revalidateAuditDomain(domain);
    const observed = observeIdentity(lock);
    if (observed !== null) {
      if (observed.type !== "file") {
        throw new Error(`audit-log: append lock is not a regular file: ${lock}`);
      }
      return null;
    }
    this.hooks.beforeLockMutation?.("create", lock);
    revalidateAuditDomain(domain);
    const beforeCreate = observeIdentity(lock);
    if (beforeCreate !== null) {
      if (beforeCreate.type === "file") return null; // a peer won the create race
      throw new Error(`audit-log: append lock is not a regular file: ${lock}`);
    }
    let fd: number;
    try {
      fd = openNoFollow(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return null;
      throw err;
    }
    try {
      const identity = identityFromFd(fd);
      if (identity.type !== "file") {
        throw new Error(`audit-log: append lock descriptor is not a regular file: ${lock}`);
      }
      assertAuditLeaf(domain, lock, identity, "audit append lock");
      assertDescriptorIdentity(fd, lock, identity);
      writeSync(fd, token);
      assertAuditLeaf(domain, lock, identity, "audit append lock");
      assertDescriptorIdentity(fd, lock, identity);
      return identity;
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Break the lock at `lock` if it is provably abandoned: recorded holder pid
   * is dead, or the lock's mtime exceeds the staleness threshold. Two bound
   * reads surround the decision and the same identity is checked immediately
   * before deletion, so replacement fails closed.
   */
  private maybeBreakStaleLock(domain: AuditDomainSnapshot, lock: string): void {
    revalidateAuditDomain(domain);
    const identity = observeIdentity(lock);
    if (identity === null) return;
    if (identity.type !== "file") {
      throw new Error(`audit-log: refusing non-file append lock: ${lock}`);
    }
    let first: { content: string; mtimeMs: number };
    try {
      first = this.readBoundLock(domain, lock, identity);
    } catch (err) {
      if (this.peerChangedRegularLock(domain, lock, err)) return;
      throw err;
    }
    const ageMs = Date.now() - first.mtimeMs;
    const content = first.content;
    const pid = Number(content.split(":")[0]);
    const holderKnownDead =
      content.length > 0 && Number.isInteger(pid) && pid > 0 && !processAlive(pid);
    if (!holderKnownDead && ageMs <= lockStaleMs()) return;

    // Re-open and revalidate the same lock and immutable parent authority
    // immediately before deletion. Never recapture after replacement.
    this.hooks.beforeLockMutation?.("break-stale", lock);
    let final: { content: string; mtimeMs: number };
    try {
      final = this.readBoundLock(domain, lock, identity);
    } catch (err) {
      if (this.peerChangedRegularLock(domain, lock, err)) return;
      throw err;
    }
    if (final.content !== content || final.mtimeMs !== first.mtimeMs) return;
    try {
      assertAuditLeaf(domain, lock, identity, "stale audit append lock");
      unlinkSync(lock);
    } catch (err) {
      if (this.peerChangedRegularLock(domain, lock, err)) return;
      throw err;
    }
  }

  /** Refresh the held lock's mtime so waiters don't judge it stale. */
  private touchAppendLock(): void {
    const context = this.lockContext;
    if (context === null) return;
    this.hooks.beforeLockMutation?.("heartbeat", context.path);
    this.readBoundLock(context.domain, context.path, context.identity, context.token);
    const now = new Date();
    assertAuditLeaf(context.domain, context.path, context.identity, "held audit append lock");
    utimesSync(context.path, now, now);
    assertAuditLeaf(context.domain, context.path, context.identity, "held audit append lock");
  }

  private releaseAppendLock(): void {
    const context = this.lockContext;
    this.lockContext = null;
    if (context === null) return;
    this.hooks.beforeLockMutation?.("release", context.path);
    this.readBoundLock(
      context.domain, context.path, context.identity, context.token
    );
    assertAuditLeaf(context.domain, context.path, context.identity, "held audit append lock");
    unlinkSync(context.path);
  }

  private readBoundLock(
    domain: AuditDomainSnapshot,
    lock: string,
    identity: IdentitySnapshot,
    expectedToken?: string
  ): { content: string; mtimeMs: number } {
    assertAuditLeaf(domain, lock, identity, "audit append lock");
    const fd = openNoFollow(lock, constants.O_RDONLY);
    try {
      assertDescriptorIdentity(fd, lock, identity);
      const stat = fstatSync(fd);
      const content = readFileSync(fd, "utf8");
      assertAuditLeaf(domain, lock, identity, "audit append lock");
      assertDescriptorIdentity(fd, lock, identity);
      if (expectedToken !== undefined && content !== expectedToken) {
        throw new Error("audit-log: held append lock token changed; refusing mutation");
      }
      return { content, mtimeMs: stat.mtimeMs };
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Cooperative peers legitimately remove and recreate the regular lock while
   * a waiter observes it. Treat only that leaf transition as contention;
   * parent changes, links, and non-files remain hard authority failures.
   *
   * This is called only for a lock this process does NOT hold, after a bound
   * read of it failed with an identity contradiction or ENOENT. Every bound
   * read compares the leaf against an identity observed moments earlier, so
   * such a failure already proves the leaf changed in between. What is at the
   * path now cannot be told apart from the earlier lock by device and inode:
   * a filesystem may give the next peer's lock the number the released one
   * had (observed on overlayfs), and requiring a different identity turned
   * that ordinary handover into a refused append. A regular file at the path
   * therefore counts as a peer's lock and the waiter retries. The retry is
   * bounded by the acquisition deadline, acquires nothing by itself (only an
   * exclusive create does) and re-observes the leaf from scratch. Permission
   * and I/O errors are not transitions and are rethrown by the caller.
   */
  private peerChangedRegularLock(
    domain: AuditDomainSnapshot,
    lock: string,
    error: unknown
  ): boolean {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (!(error instanceof AuditAuthorityError) && code !== "ENOENT") return false;
    // This throws (and therefore refuses) if any captured parent changed.
    revalidateAuditDomain(domain);
    const current = observeIdentity(lock);
    return current === null || current.type === "file";
  }

  /**
   * Verify the exact descriptor-bound bytes inside the append critical
   * section, then seed from the verified snapshot's real tail. A malformed or
   * invalid existing chain throws before sequence/HMAC composition or append.
   */
  private reseedFromTail(domain?: AuditDomainSnapshot): boolean {
    const snapshot = this.readVerifiedSnapshot(domain);
    if (!snapshot.result.valid) {
      throw new AuditIntegrityError(snapshot.result.reason, snapshot.result.brokenAt);
    }
    const tail = snapshot.result.events.at(-1);
    if (!tail) return snapshot.needsSeparator; // missing/empty log: keep constructor state
    this.seq = tail.seq;
    this.prevHash = tail.hmac;
    return snapshot.needsSeparator;
  }

  /** Seed seq and prevHash from last line of existing log. */
  private loadState() {
    const snapshot = this.readVerifiedSnapshot().result;
    if (!snapshot.valid) {
      process.stderr.write(
        `[aegis] audit-log: refusing invalid existing chain` +
        `${snapshot.brokenAt === undefined ? "" : ` at line ${snapshot.brokenAt}`}` +
        ` (${snapshot.reason}). Existing bytes remain unchanged; no new ` +
        `genesis generation will be started.\n`
      );
      this._chainBroken = true;
      return;
    }
    const last = snapshot.events.at(-1);
    if (!last) return;
    this.seq = safeSeq(last.seq);
    this.prevHash = last.hmac;
  }

  private _chainBroken = false;

  /** Whether the chain was broken on load (detected by loadState). */
  get chainBroken(): boolean {
    return this._chainBroken;
  }

  /**
   * HMAC covers the ENTIRE entry (every field except `hmac` itself) plus the
   * previous entry's hash. Editing any field — goal, output_preview, tokens,
   * error, etc. — breaks the chain and is caught by verify(). Keys are sorted
   * recursively so the serialization is independent of insertion order.
   *
   * The canonicalization is versioned (see `audit-canon.ts`). Verification
   * uses the version the entry declares in `canon_v`; entries with no such
   * field are V1 entries from before the contract existed and are verified
   * with the frozen V1 canonicalizer, so base-written history keeps
   * verifying. New writes always use `CANON_VERSION_CURRENT`.
   */
  private computeHmac(entry: AuditEvent, prev: string, version?: number): string {
    const { hmac: _omit, ...rest } = entry;
    const v = version ?? resolveCanonVersion(rest);
    const payload = canonicalizeForVersion(rest, prev, v);
    return createHmac("sha256", this.secret).update(payload).digest("hex");
  }
}

/**
 * Resolve the HMAC signing secret shared by the audit log and any other
 * Aegis component that needs to sign/verify against the same keyfile (e.g.
 * PolicyGate's policy.json.sig, design §F06). Order: explicit arg →
 * AEGIS_HMAC_SECRET env var → per-directory random keyfile. Never falls back
 * to a constant.
 */
export function resolveHmacSecret(dir = ".aegis", explicit?: string): string {
  if (explicit && explicit.length > 0) return explicit;
  const fromEnv = process.env.AEGIS_HMAC_SECRET;
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  return loadOrCreateKeyfile(dir);
}

/** Resolve an existing HMAC secret without creating a parent or keyfile. */
function resolveHmacSecretReadOnly(dir: string, explicit?: string): string {
  if (explicit && explicit.length > 0) return explicit;
  const fromEnv = process.env.AEGIS_HMAC_SECRET;
  if (fromEnv && fromEnv.length > 0) return fromEnv;

  const keyPath = join(dir, "keyfile");
  const leaf = inspectPersistedLeaf(keyPath);
  if (leaf.kind === "absent") return "";
  if (leaf.kind === "contradiction") {
    throw new Error(`Aegis: cannot read HMAC keyfile at ${keyPath}: ${leaf.reason}`);
  }
  const snapshot = securePersistedSnapshot(keyPath, "audit-keyfile-read-only");
  if (snapshot === null) return "";
  const secret = snapshot.toString("utf8").trim();
  if (secret.length === 0) {
    throw new Error("existing keyfile is empty; refusing to interpret an unowned leaf");
  }
  warnKeyfileInUse(keyPath);
  return secret;
}

/**
 * Whether the once-per-process keyfile security warning has already been
 * emitted. The keyfile is the LAST-RESORT key source — using it means the HMAC
 * secret lives next to the data it protects, so the chain is not tamper-evident
 * against an attacker with read access to the runtime dir (design: see README
 * "Audit-log tamper-evidence threat model"). We warn once so a real operator
 * notices without flooding stderr on every AuditLog construction.
 */
let keyfileWarningEmitted = false;

/** Test-only: reset the once-per-process keyfile-warning latch. */
export function __resetKeyfileWarningForTests(): void {
  keyfileWarningEmitted = false;
}

function warnKeyfileInUse(keyPath: string): void {
  if (keyfileWarningEmitted) return;
  if (process.env.AEGIS_SUPPRESS_KEYFILE_WARNING === "1") return;
  keyfileWarningEmitted = true;
  process.stderr.write(
    `⚠ AEGIS SECURITY WARNING: audit log key is stored in ${keyPath} (same ` +
    `directory as the log). This provides no tamper-evidence against local ` +
    `attackers — anyone who can edit the log can read this key and forge the ` +
    `chain. Set the AEGIS_HMAC_SECRET env var (from a secret manager, NOT on ` +
    `disk beside the log) for real tamper-evidence.\n`
  );
}

/** Read `${dir}/keyfile` if present; otherwise create it with a random secret (mode 0600). */
function loadOrCreateKeyfile(dir: string): string {
  const keyPath = join(dir, "keyfile");
  try {
    ensureProtectedParent(keyPath, "audit-keyfile-parent-create");
    const snapshot = securePersistedSnapshot(keyPath, "audit-keyfile-read");
    if (snapshot !== null) {
      const secret = snapshot.toString("utf8").trim();
      if (secret.length === 0) {
        throw new Error("existing keyfile is empty; refusing to overwrite an unowned leaf");
      }
      warnKeyfileInUse(keyPath);
      return secret;
    }
    const secret = randomBytes(32).toString("hex");
    exclusiveCreateFile(keyPath, secret, 0o600);
    warnKeyfileInUse(keyPath);
    return secret;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Aegis: cannot load or create HMAC keyfile at ${keyPath}: ${reason}`);
  }
}

// Canonicalization lives in `audit-canon.ts`, where each version's bytes are
// frozen. It is deliberately not defined here: an in-place edit to the
// canonicalizer is exactly the change that turns valid history into false
// tamper alarms.

// ─── Convenience factory ──────────────────────────────────

export function newExecutionId(): string {
  return `exec_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

export function newAuditLog(path?: string): AuditLog {
  return new AuditLog(path);
}

/** Open an audit log for verified reads without initializing persistent storage. */
export function newReadOnlyAuditLog(path?: string, secret?: string): AuditLog {
  return new AuditLog(path, secret, {}, { readOnly: true });
}
