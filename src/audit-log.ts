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
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeSync,
} from "fs";
import { createHmac, randomBytes, randomUUID } from "crypto";
import {
  CANON_VERSION_CURRENT,
  CANON_VERSION_FIELD,
  canonicalizeForVersion,
  normalizeAuditFields,
  resolveCanonVersion,
} from "./audit-canon.js";
import {
  performRepair,
  inspectAndVerifyProvenance,
  inspectRepairQuarantine,
  verifyProvenance,
  type RepairOptions,
  type RepairProvenanceRecord,
  type RepairResult,
} from "./audit-repair.js";
import { assertValidExecutionId } from "./execution-id.js";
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
  type AuditDomainSnapshot,
} from "./audit-authority.js";
import { dirname, join } from "path";
import { requireFilesystemCapabilities } from "./platform-capability-enforcement.js";
import { ensureProtectedParent, exclusiveCreateFile } from "./atomic-file.js";
import { securePersistedSnapshot } from "./persisted-append.js";
import { observeIdentity, sameObject, type IdentitySnapshot } from "./output-paths.js";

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
  | "AUDIT_SKIPPED"         // a layer could not run (observability, F6): e.g. judge model access denied (401/403). NOT a quality verdict — scorers must not count it as pass or fail.
  | "STRATEGY_ADAPTED"
  | "EXECUTION_COMPLETED"
  | "ABORTED"
  | "POLICY_DECISION"
  // ── v4.2 measured cost accounting (design §C) ──
  | "COST_SUMMARY"          // execution-level token/cost rollup, written by finalize-cost
  // ── v3.2 multi-agent intra-node execution ──
  | "NODE_ROUND_STARTED"      // a deliberate round (pipeline/debate) began
  | "NODE_ROUND_COMPLETED"    // a deliberate round finished
  | "NODE_RETRY"              // failure-driven re-execution of a whole node
  | "BUDGET_EXCEEDED"         // node passed its tokenBudget mid-run → stop + merge
  // ── v3.2.x checkpoint & resume (design §14) ──
  | "CHECKPOINT_SAVED"        // a node's partial state was persisted for later resume
  | "CHECKPOINT_RESUMED"      // a saved checkpoint was loaded and execution continued
  // ── v3.2.x SplitPattern learning (design §13) ──
  | "SPLIT_PATTERN_SAVED"     // a high-quality, well-aligned parallel-split was learned
  // ── v4.3 git-worktree isolation (external-project execution) ──
  | "WORKSPACE_CREATED"       // an isolated worktree/dir was created for this execution
  | "WORKSPACE_CLEANED"       // that workspace was removed
  // ── v4.4 autonomy policy (design §9) ──
  | "AUTONOMY_DECISION"       // a shouldPause() outcome (pause or proceed), or a level change
  | "BATCH_APPROVAL"          // resolution of a batch/scoped approval prompt
  // ── v4.5 real-time execution control (dashboard pause/resume) ──
  | "NODE_PAUSED"             // a human paused a running node from the dashboard
  | "NODE_RESUMED"            // a paused node was resumed from the dashboard
  // ── v4.3 spec refinement (design docs/design/spec-refinement.md §7) ──
  | "SPEC_STARTED"            // refinement engaged: goal + deterministic trigger score
  | "SPEC_QUESTION"           // the Spec Agent asked a round of clarifying questions
  | "SPEC_REFINED"            // a round's answers were ingested → refined spec
  | "SPEC_CONFIRMED"          // user locked the spec (ground truth for the audit)
  | "SPEC_SKIPPED"            // refinement was not engaged (observability)
  // ── v4.6 execution-level checkpoint & resume (dashboard) ──
  | "EXECUTION_RESUMED"       // a whole DAG execution was resumed from a checkpoint
  // ── v0.4.1 orchestration runtime ──
  | "EXECUTION_STARTED"       // emitted after POLICY_DECISION; maps to "running" in deriveStatus (H3-4)
  // ── chain maintenance ──
  | "CHAIN_REPAIRED";        // the HMAC chain was re-signed via verify-chain --repair --confirm-repair

export interface AuditEvent {
  ts: string;               // ISO-8601 UTC
  event: EventType;
  execution_id: string;
  hmac: string;             // HMAC-SHA256 over the full entry (canonical key-sorted) + prev_hmac
  seq: number;              // monotonic sequence number
  [key: string]: unknown;   // event-specific fields
}

export interface AuditLogHooks {
  /** Test-only interposition point; every callback is followed by authority revalidation. */
  beforeLockMutation?: (
    phase: "create" | "break-stale" | "heartbeat" | "release",
    path: string
  ) => void;
}

export interface PlanCreatedFields {
  goal: string;
  risk_level: RiskLevel;
  node_count: number;
  nodes: string[];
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

export interface CostSummaryFields {
  execution_id: string;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cost_usd: number;
  by_model: Record<string, { tokens: number; cost: number; node_count: number }>;
  by_harness: Record<string, { tokens: number; cost: number; node_count: number }>;
  /** Backing provider breakdown (v4.7 — design: docs/design/multi-provider.md §3). Nodes on "claude" are excluded. */
  by_provider: Record<string, { tokens: number; cost: number; node_count: number }>;
  estimated_fraction: number;  // 0–1; expected 0.00 under forced spawn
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
  total_tokens: number;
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
/** How often repair()'s re-sign loop refreshes the lock mtime (heartbeat). */
const LOCK_HEARTBEAT_EVERY_ENTRIES = 1_000;

/** Test-only overrides so staleness/timeout behavior is testable in ms, not seconds. */
function lockStaleMs(): number {
  const v = Number(process.env.AEGIS_LOCK_STALE_MS);
  return Number.isFinite(v) && v > 0 ? v : LOCK_STALE_MS;
}
function lockAcquireTimeoutMs(): number {
  const v = Number(process.env.AEGIS_LOCK_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : LOCK_ACQUIRE_TIMEOUT_MS;
}
/** Bounded tail window for per-append re-seed (see readTailEntry). */
const TAIL_READ_BYTES = 64 * 1024;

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
  private seq = 0;
  private prevHash = "genesis";
  private readonly hooks: AuditLogHooks;

  constructor(logPath = ".aegis/audit-log.jsonl", secret?: string, hooks: AuditLogHooks = {}) {
    this.path = logPath;
    this.hooks = hooks;
    this.ensureDir();
    this.secret = this.resolveSecret(secret);
    this.loadState();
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
   * dashboard's NODE_PAUSED / EXECUTION_RESUMED) instead of writing a
   * duplicate seq HMAC-chained to the wrong predecessor. The critical
   * section (tail-read → compose → write) is serialized by an advisory
   * lock file:
   *   - cross-process: the exclusive-create lock is the mutual exclusion;
   *   - in-process: append() is fully synchronous (no awaits), so two
   *     appends can never interleave on the event loop — the lock is
   *     redundant there but harmless.
   */
  append(event: EventType, executionId: string, fields: Record<string, unknown>): AuditEvent {
    // U005: reject an unsafe execution id at the append boundary, BEFORE the
    // lock, the sequence increment, or any byte reaches disk. An invalid id
    // therefore writes zero bytes and acquires no lock.
    assertValidExecutionId(executionId, "audit append");
    // Normalize caller data BEFORE acquiring the append lock, so the HMAC
    // covers exactly what JSON persistence will retain and an unpersistable
    // payload is rejected before any lock, sequence increment, or file
    // mutation happens (pre-I/O enforcement).
    const persistedFields = normalizeAuditFields(fields);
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
      this.reseedFromTail(domain);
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
      this.prevHash = entry.hmac;

      secureAuditAppend(this.path, JSON.stringify(entry) + "\n", domain);
      // If the chain was broken at load, this entry deliberately anchored a
      // fresh chain at "genesis" (see loadState); subsequent appends follow
      // the tail normally so the fresh chain stays self-consistent.
      this._chainBroken = false;
      return entry;
    } finally {
      this.releaseAppendLock();
    }
  }

  /** Read all entries, optionally filtered by execution_id */
  read(executionId?: string): AuditEvent[] {
    return this.readWithWarnings(executionId).events;
  }

  /**
   * Like read(), but also returns a `warnings` list — one entry per skipped
   * malformed line, with the 1-based line number and a content preview. This
   * surfaces what read() and verify() otherwise diverge on silently: read()
   * skips a bad line and moves on, while verify() treats the same line as a
   * broken chain — callers that want to know data was lost can check here
   * instead of only seeing the stderr log (fix L3).
   */
  readWithWarnings(executionId?: string): { events: AuditEvent[]; warnings: string[] } {
    const snapshot = secureAuditSnapshot(this.path);
    if (snapshot.length === 0) return { events: [], warnings: [] };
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
    const lines = secureAuditSnapshot(this.path).toString("utf8").split("\n").filter(Boolean);
    if (lines.length === 0) return { valid: true, events: [] };
    const verdict = this.verifyInternal(lines);
    if (!verdict.valid) {
      return { valid: false, ...(verdict.brokenAt ? { brokenAt: verdict.brokenAt } : {}), reason: verdict.reason ?? "audit chain invalid" };
    }
    return { valid: true, events: lines.map((line) => JSON.parse(line) as AuditEvent) };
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
      let entry: AuditEvent;
      try {
        entry = JSON.parse(lines[i]!) as AuditEvent;
      } catch {
        return { valid: false, brokenAt: i + 1, reason: "malformed JSON" };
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

  /**
   * Re-sign every entry in the log with the current key, restoring chain
   * integrity after a keyfile rotation. The data payload of each entry is
   * untouched; only `hmac` values are recomputed. Safe to run on a healthy
   * chain (idempotent). Returns the number of entries re-signed.
   *
   * This is valid because HMACs are integrity checks (tamper-evidence), not
   * signatures (non-repudiation). Re-signing with a new key preserves the
   * guarantee that the data has not been modified since it was *last* signed
   * with the current key — it deliberately trades historical non-repudiation
   * for chain durability across keyfile rotations, which are routine (e.g.
   * `.aegis/` cleaned, CI ephemeral volumes, keyfile regeneration on
   * permission loss).
   *
   * SECURITY: because repair() launders a tampered chain into a valid one, the
   * CLI gates it behind an explicit `--confirm-repair` flag and records a
   * `CHAIN_REPAIRED` audit event with the authorizing operator (see
   * bin/aegis.js cmdVerifyChain). Do not call this from automated paths.
   */
  repair(options: RepairOptions): RepairResult | null {
    // Same lock as append(): a repair racing a concurrent append would
    // otherwise lose that append (read-lines → rewrite is not atomic).
    const domain = captureAuditDomain(this.path);
    this.acquireAppendLock(domain);
    try {
      this.touchAppendLock(); // fresh mtime for the transaction
      // Heartbeat the lock while walking a large log: a repair that outlives
      // LOCK_STALE_MS would otherwise have its lock stale-broken by a
      // concurrent appender, which would then lose its own append when the
      // repair published.
      // The domain captured above (and already proven by the lock acquisition)
      // is retained across the call. performRepair must not recapture: a
      // substitution landing at its entry check would otherwise become the
      // authority the transaction mutates.
      const result = performRepair(this.path, this.secret, {
        ...options,
        onProgress: options.onProgress ?? (() => this.touchAppendLock()),
      }, domain);
      if (result === null) return null;

      // Re-seed state from the repaired log so the next append chains correctly.
      this._chainBroken = false;
      this.loadState();
      return result;
    } finally {
      this.releaseAppendLock();
    }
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
   * Long critical sections keep their lock fresh via mtime heartbeats
   * (repair() touches the lock every LOCK_HEARTBEAT_EVERY_ENTRIES entries),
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
      if (this.peerChangedRegularLock(domain, lock, identity, err)) return;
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
      if (this.peerChangedRegularLock(domain, lock, identity, err)) return;
      throw err;
    }
    if (final.content !== content || final.mtimeMs !== first.mtimeMs) return;
    try {
      assertAuditLeaf(domain, lock, identity, "stale audit append lock");
      unlinkSync(lock);
    } catch (err) {
      if (this.peerChangedRegularLock(domain, lock, identity, err)) return;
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
   * a waiter observes it. Treat only that exact leaf transition as contention;
   * parent changes, links, and non-files remain hard authority failures.
   */
  private peerChangedRegularLock(
    domain: AuditDomainSnapshot,
    lock: string,
    expected: IdentitySnapshot,
    error: unknown
  ): boolean {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (!(error instanceof AuditAuthorityError) && code !== "ENOENT") return false;
    // This throws (and therefore refuses) if any captured parent changed.
    revalidateAuditDomain(domain);
    const current = observeIdentity(lock);
    if (current === null) return true;
    if (current.type === "file" && !sameObject(current, expected)) return true;
    return false;
  }

  /**
   * Re-seed seq/prevHash from the log's actual last entry. Called inside the
   * append critical section so the composed entry always chains onto the
   * true tip, even when another AuditLog instance (this process or another)
   * appended since this instance last looked. Reads a bounded tail window,
   * not the whole file — append() must stay O(1)-ish on long logs.
   *
   * When the chain was detected broken at load (_chainBroken), prevHash is
   * left at "genesis" for the next append — preserving loadState()'s
   * documented fresh-chain-until-repair behavior — but seq still adopts the
   * tail so even a broken log never gets duplicate seq numbers.
   */
  private reseedFromTail(domain?: AuditDomainSnapshot): void {
    const tail = this.readTailEntry(domain);
    if (tail === null) return; // missing/empty log: keep constructor state
    if (typeof tail.seq === "number" && Number.isFinite(tail.seq)) {
      this.seq = tail.seq;
    }
    if (!this._chainBroken) {
      this.prevHash =
        typeof tail.hmac === "string" && tail.hmac.length > 0 ? tail.hmac : "genesis";
    }
  }

  /** Parse the last complete JSONL entry using a bounded read from the end. */
  private readTailEntry(domain?: AuditDomainSnapshot): AuditEvent | null {
    const bytes = secureAuditSnapshot(this.path, domain);
    const lines = bytes.toString("utf8").split("\n").filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(lines[i] as string) as AuditEvent;
        if (typeof parsed.seq === "number") return parsed;
      } catch { /* torn/malformed line — walk backward */ }
    }
    return null;
  }

  /** Seed seq and prevHash from last line of existing log. */
  private loadState() {
    const snapshot = secureAuditSnapshot(this.path);
    const lines = snapshot.toString("utf8").split("\n").filter(Boolean);
    if (lines.length === 0) return;
    const lastLine = lines[lines.length - 1];
    if (!lastLine) return;
    let last: AuditEvent;
    try {
      last = JSON.parse(lastLine) as AuditEvent;
    } catch {
      return;
    }

    // v4.6.1: validate the chain on load so a rotated keyfile doesn't silently
    // produce a half-verifiable log. When the chain is broken, warn and start
    // fresh — the old entries are preserved but the new append starts from
    // genesis so future entries form a self-consistent chain with the current
    // key. The caller can run `verify-chain --repair` to re-sign the whole log
    // with the current key and restore full verifiability.
    const chainStatus = this.verifyInternal(lines);
    if (!chainStatus.valid) {
      process.stderr.write(
        `[aegis] audit-log: HMAC chain broken at seq ${chainStatus.brokenAt} ` +
        `(${chainStatus.reason}). Keyfile may have been rotated or the log was ` +
        `tampered with. Starting a fresh chain from seq ${(last.seq ?? 0) + 1} — ` +
        `existing entries will remain unverifiable until you run ` +
        `\`aegis verify-chain --repair --confirm-repair\`.\n`
      );
      this.seq = safeSeq(last.seq);
      this.prevHash = "genesis"; // break the chain deliberately so repairs are explicit
      this._chainBroken = true;
      return;
    }

    this.seq = safeSeq(last.seq);
    this.prevHash = typeof last.hmac === "string" && last.hmac.length > 0 ? last.hmac : "genesis";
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
