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

import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { createHmac, randomBytes, randomUUID } from "crypto";
import { dirname, join } from "path";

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

// ─── AuditLog class ───────────────────────────────────────

export class AuditLog {
  private readonly path: string;
  private readonly secret: string;
  private seq = 0;
  private prevHash = "genesis";

  constructor(logPath = ".aegis/audit-log.jsonl", secret?: string) {
    this.path = logPath;
    this.ensureDir();
    this.secret = this.resolveSecret(secret);
    this.loadState();
  }

  // ── Public API ──────────────────────────────────────────

  append(event: EventType, executionId: string, fields: Record<string, unknown>): AuditEvent {
    this.seq += 1;
    const entry: AuditEvent = {
      ...fields,
      ts: new Date().toISOString(),
      event,
      execution_id: executionId,
      seq: this.seq,
      hmac: "",
    };
    entry.hmac = this.computeHmac(entry, this.prevHash);
    this.prevHash = entry.hmac;

    // mode 0600 applies only when appendFileSync creates the file (SEC-2).
    appendFileSync(this.path, JSON.stringify(entry) + "\n", { encoding: "utf8", mode: 0o600 });
    return entry;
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
    if (!existsSync(this.path)) return { events: [], warnings: [] };
    const lines = readFileSync(this.path, "utf8")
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
    if (!existsSync(this.path)) return { valid: true };
    const lines = readFileSync(this.path, "utf8").split("\n").filter(Boolean);
    if (lines.length === 0) return { valid: true };
    return this.verifyInternal(lines);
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
      const expected = this.computeHmac(entry, prev);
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
  repair(): number {
    if (!existsSync(this.path)) return 0;
    const lines = readFileSync(this.path, "utf8").split("\n").filter(Boolean);
    if (lines.length === 0) return 0;

    const repaired: string[] = [];
    let prev = "genesis";
    let count = 0;

    for (const raw of lines) {
      let entry: AuditEvent;
      try {
        entry = JSON.parse(raw) as AuditEvent;
      } catch {
        repaired.push(raw); // preserve malformed lines as-is
        continue;
      }
      entry.hmac = this.computeHmac(entry, prev);
      prev = entry.hmac;
      repaired.push(JSON.stringify(entry));
      count++;
    }

    writeFileSync(this.path, repaired.join("\n") + "\n", { encoding: "utf8", mode: 0o600 });

    // Re-seed state from the repaired log so the next append chains correctly.
    this._chainBroken = false;
    this.loadState();
    return count;
  }

  // ── Private helpers ─────────────────────────────────────

  private ensureDir() {
    const dir = dirname(this.path);
    if (!existsSync(dir)) {
      // 0700: the runtime dir holds the audit log and HMAC keyfile (SEC-2).
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }

  /**
   * Resolve the HMAC signing secret. Order: explicit arg → AEGIS_HMAC_SECRET
   * env var → per-directory random keyfile. Never falls back to a constant.
   */
  private resolveSecret(explicit?: string): string {
    return resolveHmacSecret(dirname(this.path), explicit);
  }

  /** Seed seq and prevHash from last line of existing log. */
  private loadState() {
    if (!existsSync(this.path)) return;
    const lines = readFileSync(this.path, "utf8").split("\n").filter(Boolean);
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
      this.seq = last.seq ?? 0;
      this.prevHash = "genesis"; // break the chain deliberately so repairs are explicit
      this._chainBroken = true;
      return;
    }

    this.seq = last.seq ?? 0;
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
   */
  private computeHmac(entry: AuditEvent, prev: string): string {
    const { hmac: _omit, ...rest } = entry;
    const payload = stableStringify({ ...rest, _prev: prev });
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
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keyPath = join(dir, "keyfile");
  try {
    if (existsSync(keyPath)) {
      const secret = readFileSync(keyPath, "utf8").trim();
      if (secret.length > 0) {
        warnKeyfileInUse(keyPath);
        return secret;
      }
    }
    const secret = randomBytes(32).toString("hex");
    writeFileSync(keyPath, secret, { encoding: "utf8", mode: 0o600 });
    chmodSync(keyPath, 0o600); // enforce perms even if the file pre-existed with a loose umask
    warnKeyfileInUse(keyPath);
    return secret;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Aegis: cannot load or create HMAC keyfile at ${keyPath}: ${reason}`);
  }
}

/** Hard cap on stableStringify recursion (fix L2 — truncate, don't throw). */
const STABLE_STRINGIFY_MAX_DEPTH = 15;

/**
 * Deterministic JSON: object keys sorted recursively so HMAC input is stable.
 *
 * Payloads like SPEC_CONFIRMED embed a full RefinedSpec, which can legitimately
 * nest deeper than a fixed-but-low depth limit. Throwing there would crash
 * audit append for a perfectly valid event, so beyond the cap we truncate the
 * value to a marker string instead of failing closed on depth alone (fix L2).
 * Cycles are still bounded — they just stringify as repeated "[truncated]".
 */
function stableStringify(value: unknown, depth = 0): string {
  if (depth > STABLE_STRINGIFY_MAX_DEPTH) return JSON.stringify("[truncated]");
  if (value === undefined) return "null";
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return "[" + value.map(v => stableStringify(v, depth + 1)).join(",") + "]";
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter(k => obj[k] !== undefined).sort();
  return "{" + keys.map(k => JSON.stringify(k) + ":" + stableStringify(obj[k], depth + 1)).join(",") + "}";
}

// ─── Convenience factory ──────────────────────────────────

export function newExecutionId(): string {
  return `exec_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

export function newAuditLog(path?: string): AuditLog {
  return new AuditLog(path);
}
