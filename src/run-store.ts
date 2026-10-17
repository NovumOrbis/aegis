/**
 * Aegis Orchestration Runtime — ExecutionStateStore (v0.4.1, design:
 * docs/design/orchestration-runtime.md §5)
 *
 * Plain exported functions over `ProjectContext.runsDir` / `graphsDir`,
 * mirroring decision-store.ts's "JSON blob per id under a directory"
 * pattern. A `RunRecord` is materialized state (R3): the store persists it
 * as a fast-read cache, but the audit log is the source of truth. `rebuildRun`
 * recomputes a run's derived fields purely from the log + graph, ignoring
 * (and overwriting) whatever was cached.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { createHash, randomUUID } from "crypto";
import { join } from "path";
import { AuditLog, newReadOnlyAuditLog, type AuditEvent } from "./audit-log.js";
import { isValidExecutionId } from "./execution-id.js";
import { analyzeCancellation } from "./cancellation.js";
import { scoreExecution } from "./quality-scorer.js";
import { computeCostCoverage, withCoverage } from "./cost-summary.js";
import type { CostSummaryFields } from "./audit-log.js";
import type { PlanGraph } from "./plan-graph.js";
import type { ProjectContext } from "./project-context.js";
import {
  deriveRunVerificationScope,
  type RunVerificationScope,
  type VerificationReasonCode,
  type VerificationState,
} from "./verification-state.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export type RunStatus =
  // ── v0.4.1: implemented, transitions driven by the runtime ──
  | "draft"
  | "spec_refining"
  | "spec_confirmed"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "cancelling"
  | "cancellation_unconfirmed"
  // ── reserved: defined now, no transitions implemented in v0.4.1 ──
  | "waiting_for_approval"
  | "waiting_for_human_edit"
  | "paused_on_failure"
  | "branching"
  | "rerunning_node";

/** The execution-wide knobs for a run — distinct from per-node NodeConfig. */
export interface RunConfig {
  autonomy: "full" | "guarded" | "manual";
  strategy: "intelligent" | "cost-optimized" | "quality-first" | "fixed";
  providerStrategy?: "cost-optimized" | "quality-first" | "local-first";
  skipSpec?: boolean;
  specMaxRounds?: number;
}

/**
 * The first-class handle for one orchestration run (R1). MATERIALIZED STATE
 * (R3): every field is derivable from the audit log plus the PlanGraph; the
 * store persists it as a cache, a rebuild from the log is always
 * authoritative (§5.3).
 */
export interface RunRecord {
  id: string;
  /** → PlanGraph.id. Absent until decompose runs (run starts with no graph). */
  graphId?: string;
  project: string;
  /** Original user goal (verbatim). */
  goal: string;
  status: RunStatus;
  config: RunConfig;
  /** The confirmed RefinedSpec's execution id, if spec refinement ran. */
  specId?: string;
  /** The audit-log execution_id this run's events are tagged with. */
  executionId?: string;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  /** Terminal failure reason derived from audit events, when status === "failed". */
  failureReason?: string;
  /** Final rollup, mirrored from the COST_SUMMARY event once finalize-cost runs. */
  cost?: CostSummaryFields;
  /**
   * Final quality score + verification state, mirrored from the audit log.
   * `score`/`badge` score the recorded audit results and `verificationState`
   * is the recorded reviewer verdict; neither certifies the whole run. WP-1A
   * R2: `verificationScope` (additive; absent on records written before it)
   * states what that verdict covered and whether every planned task completed
   * — `everyPlannedTaskVerified` is the only whole-run claim.
   */
  quality?: {
    score: number;
    badge: "Platinum" | "Gold" | "Silver" | "Bronze";
    verificationState: VerificationState;
    reasonCode: VerificationReasonCode;
    verificationScope?: RunVerificationScope;
  };
  processInfo?: {
    pid?: number;
    executorType: "in_process" | "spawned";
  };
  /**
   * Immutable run-scoped workspace authority, resolved from project config at
   * run-start time (before the plan becomes approval-eligible). Once set, no
   * mutable project-level field may retarget this run's execution root.
   *
   * Semantics:
   *   - undefined : no workspace registered; workers run in process.cwd()
   *   - string    : absolute, canonical path; MUST exist at resume time or the
   *                 run fails closed (workspace_missing) with no NODE_STARTED
   *
   * This field is written exactly once (the first call to startRun) and is
   * never overwritten by subsequent calls, project config edits, or resume.
   */
  boundWorkspace?: string;
  /**
   * Creation receipt of a run admitted by the dashboard's New run: which
   * one-time submission created it, and for which (normalized) goal. Written
   * once, in the same atomic write that creates the run, and used only to
   * answer a retried submission with this run instead of creating another.
   * It grants no authority, identifies no one, and selects nothing. Absent on
   * every other run (CLI-created and historical runs).
   */
  admission?: RunAdmission;
}

/** See `RunRecord.admission`. */
export interface RunAdmission {
  readonly source: "dashboard_new_run";
  /** Browser-generated one-time submission id (32 lowercase hex). */
  readonly submissionId: string;
  /** SHA-256 hex of the normalized goal the submission was admitted with. */
  readonly goalDigest: string;
}

export const RUN_SUBMISSION_ID_RE = /^[0-9a-f]{32}$/;

export function runGoalDigest(goal: string): string {
  return createHash("sha256").update(goal, "utf8").digest("hex");
}

/** Exact shape only: no missing, extra or malformed fields. */
export function isValidRunAdmission(value: unknown): value is RunAdmission {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v).sort();
  return keys.length === 3 && keys[0] === "goalDigest" && keys[1] === "source" && keys[2] === "submissionId" &&
    v["source"] === "dashboard_new_run" &&
    typeof v["submissionId"] === "string" && RUN_SUBMISSION_ID_RE.test(v["submissionId"]) &&
    typeof v["goalDigest"] === "string" && /^[0-9a-f]{64}$/.test(v["goalDigest"]);
}

export const RUN_GRAPH_GOAL_MISMATCH = "RUN_GRAPH_GOAL_MISMATCH" as const;

export type RunGraphGoalBinding =
  | { ok: true }
  | { ok: false; code: typeof RUN_GRAPH_GOAL_MISMATCH; reason: string };

/**
 * The persisted RunRecord owns task identity. A PlanGraph may be used as
 * execution authority only when it carries that exact same goal.
 *
 * This deliberately performs no normalization or semantic comparison: a
 * persisted mismatch is an integrity failure, never a repair opportunity.
 */
export function assertRunGraphGoalBinding(
  run: Pick<RunRecord, "id" | "goal">,
  graph: Pick<PlanGraph, "id" | "goal">,
): RunGraphGoalBinding {
  if (graph.goal === run.goal) return { ok: true };
  return {
    ok: false,
    code: RUN_GRAPH_GOAL_MISMATCH,
    reason:
      `Run "${run.id}" goal does not exactly match PlanGraph "${graph.id}" goal; ` +
      "the persisted graph cannot be used as execution authority",
  };
}

// ─── Validation ─────────────────────────────────────────────────────────────

const RUN_ID_RE = /^run_[A-Za-z0-9_-]+$/;
const GRAPH_ID_RE = /^graph_[A-Za-z0-9_-]+$/;

/**
 * Returns true when `id` is a safe runId (H3-1: prevents path traversal).
 * Only the canonical format produced by `createRun` is valid.
 */
export function isValidRunId(id: unknown): id is string {
  return typeof id === "string" && RUN_ID_RE.test(id);
}

/**
 * Returns true when `id` is a safe graphId (path-traversal prevention).
 * Only the canonical format produced by `planGraphFromDAG` is valid.
 */
export function isValidGraphId(id: unknown): id is string {
  return typeof id === "string" && GRAPH_ID_RE.test(id);
}

// ─── Paths ──────────────────────────────────────────────────────────────────

function runPath(runsDir: string, runId: string): string {
  if (!isValidRunId(runId)) throw new Error(`invalid runId: ${runId}`);
  return join(runsDir, `${runId}.json`);
}

function graphPath(graphsDir: string, graphId: string): string {
  if (!isValidGraphId(graphId)) throw new Error(`invalid graphId: ${graphId}`);
  return join(graphsDir, `${graphId}.json`);
}

function ensureDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/**
 * Atomic write via temp-file + rename (H3-3). Two concurrent processes writing
 * the same run file can't produce a half-written read because `renameSync` is
 * atomic on POSIX (same-filesystem rename). The tmp suffix includes `pid` so
 * concurrent writes from different processes don't clobber each other's tmp.
 */
function writeJsonAtomic(filePath: string, value: unknown): void {
  const tmp = `${filePath}.tmp.${process.pid}`;
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, filePath);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* best-effort cleanup */ }
    throw err;
  }
}

// ─── Goal admission ─────────────────────────────────────────────────────────

/** Longest accepted run goal, in UTF-16 code units, after trimming. */
export const MAX_RUN_GOAL_LENGTH = 4000;

export type RunGoalErrorCode = "RUN_GOAL_INVALID" | "RUN_GOAL_EMPTY" | "RUN_GOAL_TOO_LARGE";

export class RunGoalError extends Error {
  constructor(readonly code: RunGoalErrorCode, message: string) {
    super(message);
    this.name = "RunGoalError";
  }
}

/**
 * The one goal admission rule for a human-started run (`aegis run --goal`,
 * the dashboard's New run): a non-empty string of bounded length with no NUL
 * characters, trimmed. Multiline text and any other Unicode are kept verbatim.
 */
export function normalizeRunGoal(goal: unknown): string {
  if (typeof goal !== "string" || goal.includes(String.fromCharCode(0))) {
    throw new RunGoalError("RUN_GOAL_INVALID", "goal must be text");
  }
  const trimmed = goal.trim();
  if (trimmed.length === 0) throw new RunGoalError("RUN_GOAL_EMPTY", "goal must not be empty");
  if (trimmed.length > MAX_RUN_GOAL_LENGTH) {
    throw new RunGoalError("RUN_GOAL_TOO_LARGE", `goal exceeds ${MAX_RUN_GOAL_LENGTH} characters`);
  }
  return trimmed;
}

/**
 * Server-owned configuration for a run started from a goal alone: what
 * `aegis run --goal` records without flags, and all the dashboard's New run
 * ever records. Advanced overrides stay CLI flags.
 */
export function defaultRunConfig(): RunConfig {
  return { autonomy: "guarded", strategy: "intelligent" };
}

// ─── Runs ───────────────────────────────────────────────────────────────────

/**
 * Creates and persists a new RunRecord in "draft" status. `options` lets a
 * caller that must be able to rediscover the run (the dashboard's New run)
 * include a server-generated execution id and its creation receipt in the
 * same single atomic write.
 */
export function createRun(
  ctx: ProjectContext,
  graph: PlanGraph | null,
  config: RunConfig,
  goal: string,
  options: { readonly executionId?: string; readonly admission?: RunAdmission } = {},
): RunRecord {
  if (options.executionId !== undefined && !isValidExecutionId(options.executionId)) {
    throw new Error("createRun: invalid execution id");
  }
  if (options.admission !== undefined && !isValidRunAdmission(options.admission)) {
    throw new Error("createRun: invalid admission receipt");
  }
  const runId = `run_${randomUUID()}`;
  if (graph !== null) {
    const binding = assertRunGraphGoalBinding({ id: runId, goal }, graph);
    if (!binding.ok) throw new Error(`${binding.code}: ${binding.reason}`);
  }
  const run: RunRecord = {
    id: runId,
    project: ctx.name,
    goal,
    status: "draft",
    config,
    createdAt: new Date().toISOString(),
    ...(options.executionId !== undefined ? { executionId: options.executionId } : {}),
    ...(options.admission !== undefined
      ? { admission: { source: options.admission.source, submissionId: options.admission.submissionId, goalDigest: options.admission.goalDigest } }
      : {}),
  };
  if (graph !== null) {
    run.graphId = graph.id;
    saveGraph(ctx, graph);
  }
  ensureDir(ctx.runsDir);
  writeJsonAtomic(runPath(ctx.runsDir, run.id), run);
  return run;
}

/** Loads a RunRecord from the cache; null if absent or malformed. */
export function getRun(ctx: ProjectContext, runId: string): RunRecord | null {
  const path = runPath(ctx.runsDir, runId);
  if (!existsSync(path)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object" && typeof (parsed as RunRecord).id === "string") {
      return parsed as RunRecord;
    }
  } catch {
    // fall through to null
  }
  return null;
}

/** Lists every cached RunRecord for this project, most-recently-created first. */
export function listRuns(ctx: ProjectContext): RunRecord[] {
  if (!existsSync(ctx.runsDir)) return [];
  const runs: RunRecord[] = [];
  for (const entry of readdirSync(ctx.runsDir)) {
    if (!entry.endsWith(".json")) continue;
    const run = getRun(ctx, entry.slice(0, -".json".length));
    if (run !== null) runs.push(run);
  }
  return runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Updates only `status` on an existing RunRecord. No-op if the run is absent. */
export function updateRunStatus(ctx: ProjectContext, runId: string, status: RunStatus): void {
  patchRun(ctx, runId, { status });
}

/** Merges `patch` onto the cached RunRecord and persists it. No-op if absent. */
export function patchRun(ctx: ProjectContext, runId: string, patch: Partial<RunRecord>): void {
  const run = getRun(ctx, runId);
  if (run === null) return;
  const updated: RunRecord = { ...run, ...patch };
  ensureDir(ctx.runsDir);
  writeJsonAtomic(runPath(ctx.runsDir, runId), updated);
}

// ─── Graphs ─────────────────────────────────────────────────────────────────

/** Loads a PlanGraph from the cache; null if absent or malformed. */
export function getGraph(ctx: ProjectContext, graphId: string): PlanGraph | null {
  const path = graphPath(ctx.graphsDir, graphId);
  if (!existsSync(path)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object" && typeof (parsed as PlanGraph).id === "string") {
      return parsed as PlanGraph;
    }
  } catch {
    // fall through to null
  }
  return null;
}

/** Persists a PlanGraph, bumping `metadata.version` when overwriting an existing one. */
export function saveGraph(ctx: ProjectContext, graph: PlanGraph): void {
  const existing = getGraph(ctx, graph.id);
  const toSave: PlanGraph = existing
    ? { ...graph, metadata: { ...graph.metadata, version: existing.metadata.version + 1 } }
    : graph;
  ensureDir(ctx.graphsDir);
  writeJsonAtomic(graphPath(ctx.graphsDir, graph.id), toSave);
}

// ─── Rebuild (R3) ───────────────────────────────────────────────────────────

interface NodeEventOrder {
  lastStarted: number;
  lastCompleted: number;
  lastFailed: number;
}

/**
 * Derives RunStatus purely from a run's audit events, mirroring the
 * hasAborted/hasCompleted/anyInFlight/anyTerminallyFailed pattern in
 * canvas-state.ts. `fallback` is returned when the events carry no signal
 * (e.g. a run that exists but hasn't started yet).
 */
export function isHumanCancellation(e: AuditEvent): boolean {
  if (e.event !== "ABORTED") return false;
  if (e["cancelled"] === true || e["user_cancelled"] === true || e["human_cancelled"] === true ||
      e["cause"] === "human_cancellation") return true;
  const reason = typeof e["reason"] === "string" ? e["reason"].toLowerCase() : "";
  return (
    reason.includes("human cancel") ||
    reason.includes("user cancel") ||
    reason.includes("cancelled by user") ||
    reason.includes("canceled by user") ||
    reason.includes("human cancellation") ||
    reason.includes("explicit cancellation")
  );
}

function lastEvent(events: AuditEvent[], eventName: AuditEvent["event"]): AuditEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.event === eventName) return events[i];
  }
  return undefined;
}

function deriveStatus(events: AuditEvent[], fallback: RunStatus): RunStatus {
  const cancellation = analyzeCancellation(events);
  if (cancellation.request !== undefined) {
    if (cancellation.latestSettlement?.["outcome"] === "confirmed") return "cancelled";
    if (cancellation.latestSettlement?.["outcome"] === "unconfirmed") return "cancellation_unconfirmed";
    return "cancelling";
  }
  const aborted = lastEvent(events, "ABORTED");
  if (aborted !== undefined) return isHumanCancellation(aborted) ? "cancelled" : "failed";
  if (events.some(e => e.event === "EXECUTION_COMPLETED")) return "completed";

  const byNode = new Map<string, NodeEventOrder>();
  let order = 0;
  for (const e of events) {
    if (e.event !== "NODE_STARTED" && e.event !== "NODE_COMPLETED" && e.event !== "NODE_FAILED") continue;
    order += 1;
    const nodeId = typeof e["node_id"] === "string" ? e["node_id"] : "";
    const rec = byNode.get(nodeId) ?? { lastStarted: -1, lastCompleted: -1, lastFailed: -1 };
    if (e.event === "NODE_STARTED") rec.lastStarted = order;
    else if (e.event === "NODE_COMPLETED") rec.lastCompleted = order;
    else rec.lastFailed = order;
    byNode.set(nodeId, rec);
  }
  let anyInFlight = false;
  let anyTerminallyFailed = false;
  for (const rec of byNode.values()) {
    if (rec.lastStarted > rec.lastCompleted && rec.lastStarted > rec.lastFailed) anyInFlight = true;
    if (rec.lastFailed > rec.lastCompleted) anyTerminallyFailed = true;
  }
  if (anyTerminallyFailed && !anyInFlight) return "failed";
  if (events.some(e => e.event === "NODE_STARTED")) return "running";
  // H3-4: EXECUTION_STARTED is emitted right after POLICY_DECISION and before the
  // first NODE_STARTED, giving deriveStatus a log-derivable "running" signal during
  // the first-wave model-resolve+spawn latency.
  if (events.some(e => e.event === "EXECUTION_STARTED")) return "running";
  if (events.some(e => e.event === "SPEC_CONFIRMED" || e.event === "SPEC_SKIPPED")) return "spec_confirmed";
  if (events.some(e => e.event === "SPEC_STARTED" || e.event === "SPEC_QUESTION" || e.event === "SPEC_REFINED")) {
    return "spec_refining";
  }
  return fallback;
}

function deriveFailureReason(events: AuditEvent[], status: RunStatus): string | undefined {
  if (status !== "failed") return undefined;
  const aborted = lastEvent(events, "ABORTED");
  if (aborted !== undefined && !isHumanCancellation(aborted)) {
    return typeof aborted["reason"] === "string" && aborted["reason"] ? aborted["reason"] : "Runtime aborted unexpectedly.";
  }
  const failedNode = lastEvent(events, "NODE_FAILED");
  if (failedNode !== undefined) {
    return typeof failedNode["error"] === "string" && failedNode["error"] ? failedNode["error"] : "Node failed.";
  }
  return undefined;
}

function extractCost(event: AuditEvent): CostSummaryFields {
  return {
    execution_id: event.execution_id,
    total_input_tokens: event["total_input_tokens"] as number,
    total_output_tokens: event["total_output_tokens"] as number,
    total_cost_usd: event["total_cost_usd"] as number,
    by_model: event["by_model"] as CostSummaryFields["by_model"],
    by_harness: event["by_harness"] as CostSummaryFields["by_harness"],
    by_provider: event["by_provider"] as CostSummaryFields["by_provider"],
    estimated_fraction: event["estimated_fraction"] as number,
  };
}

/**
 * Read-only rebuild: derives RunRecord from the audit log WITHOUT writing the
 * result to disk (H3-2). Used by SSE pollers and GET handlers so that reading
 * run state never causes disk writes. Callers that need to persist the result
 * (post-wave completion, explicit status refresh) should call `rebuildRun`.
 */
export function rebuildRunReadOnly(ctx: ProjectContext, runId: string): RunRecord | null {
  const cached = getRun(ctx, runId);
  if (cached === null) return null;
  if (cached.executionId === undefined) return cached;

  const log = newReadOnlyAuditLog(ctx.auditLogPath);
  const events = log.read(cached.executionId);

  const rebuilt: RunRecord = { ...cached, status: deriveStatus(events, cached.status) };

  const firstSignal = events.find(e =>
    e.event === "SPEC_STARTED" || e.event === "NODE_STARTED"
  );
  if (firstSignal !== undefined) rebuilt.startedAt = firstSignal.ts;

  const terminal = events.find(e =>
    e.event === "EXECUTION_COMPLETED" || e.event === "ABORTED" ||
    (e.event === "CANCELLATION_SETTLED" && e["outcome"] === "confirmed")
  );
  if (terminal !== undefined) rebuilt.completedAt = terminal.ts;

  const costEvents = events.filter(e => e.event === "COST_SUMMARY");
  const lastCost = costEvents[costEvents.length - 1];
  // WP-2: COST_SUMMARY is a snapshot written before post-wave Audit Judge
  // calls and before the terminal event, so its explicit cost contract
  // (absent on historical events) is recomputed from the full log.
  if (lastCost !== undefined) {
    rebuilt.cost = withCoverage(extractCost(lastCost), computeCostCoverage(events, cached.executionId));
  }

  if (rebuilt.status === "completed") {
    const score = scoreExecution(cached.executionId, log);
    rebuilt.quality = {
      score: score.score,
      badge: score.badge,
      verificationState: score.verificationState,
      reasonCode: score.reasonCode,
      verificationScope: deriveRunVerificationScope(cached.executionId, events),
    };
  }
  const failureReason = deriveFailureReason(events, rebuilt.status);
  if (failureReason !== undefined) rebuilt.failureReason = failureReason;
  else delete rebuilt.failureReason;

  return rebuilt;
}

/**
 * Rebuilds a RunRecord's materialized fields purely from the audit log,
 * ignoring the cached runs/<id>.json. The authoritative path (R3); the
 * cache is only an optimization over this. Identity fields that have no
 * audit-log representation (id, project, goal, config, graphId, createdAt)
 * are carried over from the existing cache entry, so a run must already
 * have been created via `createRun` before it can be rebuilt.
 */
export function rebuildRun(ctx: ProjectContext, runId: string): RunRecord | null {
  const cached = getRun(ctx, runId);
  if (cached === null) return null;
  if (cached.executionId === undefined) return cached;

  const log = new AuditLog(ctx.auditLogPath);
  const events = log.read(cached.executionId);

  const rebuilt: RunRecord = { ...cached, status: deriveStatus(events, cached.status) };

  const firstSignal = events.find(e =>
    e.event === "SPEC_STARTED" || e.event === "NODE_STARTED"
  );
  if (firstSignal !== undefined) rebuilt.startedAt = firstSignal.ts;

  const terminal = events.find(e =>
    e.event === "EXECUTION_COMPLETED" || e.event === "ABORTED" ||
    (e.event === "CANCELLATION_SETTLED" && e["outcome"] === "confirmed")
  );
  if (terminal !== undefined) rebuilt.completedAt = terminal.ts;

  const costEvents = events.filter(e => e.event === "COST_SUMMARY");
  const lastCost = costEvents[costEvents.length - 1];
  // WP-2: COST_SUMMARY is a snapshot written before post-wave Audit Judge
  // calls and before the terminal event, so its explicit cost contract
  // (absent on historical events) is recomputed from the full log.
  if (lastCost !== undefined) {
    rebuilt.cost = withCoverage(extractCost(lastCost), computeCostCoverage(events, cached.executionId));
  }

  if (rebuilt.status === "completed") {
    const score = scoreExecution(cached.executionId, log);
    rebuilt.quality = {
      score: score.score,
      badge: score.badge,
      verificationState: score.verificationState,
      reasonCode: score.reasonCode,
      verificationScope: deriveRunVerificationScope(cached.executionId, events),
    };
  }
  const failureReason = deriveFailureReason(events, rebuilt.status);
  if (failureReason !== undefined) rebuilt.failureReason = failureReason;
  else delete rebuilt.failureReason;

  ensureDir(ctx.runsDir);
  writeJsonAtomic(runPath(ctx.runsDir, runId), rebuilt);
  return rebuilt;
}
