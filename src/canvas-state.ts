/**
 * Aegis Dashboard Canvas — project-level execution summary reducer (v4.1).
 *
 * buildCanvasState(events, projectName) — pure function, no side effects.
 * Groups a project's flat per-project audit log by execution_id and reduces
 * each group to an ExecutionSummary card, mirroring how dashboard-state.ts
 * reduces a single execution's events into a DashboardState.
 */

import type { AuditEvent, RiskLevel } from "./audit-log.js";
import {
  applyVerificationCap,
  badgeEligibility,
  deriveExecutionVerification,
  isLearningEligible,
  type VerificationEvidence,
  type VerificationReasonCode,
  type VerificationState,
} from "./verification-state.js";
import { verificationSubjectMode } from "./artifact-subject.js";

// ─── Types ────────────────────────────────────────────────────────────────────

export type ExecutionStatus = "running" | "completed" | "aborted" | "failed";

export interface ExecutionSummary {
  executionId: string;
  goal: string;
  riskLevel: string;
  nodeCount: number;
  totalTokens: number;
  estimatedCost: number;
  durationSeconds: number;
  qualityScore: number;
  badge: string;
  verificationState: VerificationState;
  reasonCode: VerificationReasonCode;
  /**
   * PA-8: what a verification verdict for this run was about. A v3 plan with
   * at least one implement node reviews those nodes over their declared files
   * as captured at node completion (a historical subject); a v3 plan with no
   * implement node, and every historical plan, is response-only.
   */
  verificationSubject: "declared_artifacts_snapshot" | "response_only";
  startedAt: string;
  completedAt?: string;
  status: ExecutionStatus;
  // ── v4.2 §D.6 measured cost + model mix ──
  costUsd: number;                      // sum of measured per-node cost_usd (0 on legacy logs)
  modelMix: Record<string, number>;     // tier → fraction of tokens (0–1), e.g. { opus: 0.72, sonnet: 0.28 }
}

export interface CanvasState {
  projectName: string;
  executions: ExecutionSummary[];
  totalTokens: number;
  totalCost: number;
  avgQuality: number;
  patternsLearned: number;
  activeExecutionId?: string;
}

// ─── Cost heuristic (display-only, never billed — matches dashboard-state.ts) ──

const DEFAULT_RATE_PER_1K = 0.003;

// ─── Quality scoring (mirrors quality-scorer.ts scoreExecution, but operates
// on an already-grouped events array instead of an AuditLog instance) ─────────

const GOLD_THRESHOLD = 75;

function badgeFromScore(score: number, state: VerificationState): string {
  const maxBadge = badgeEligibility(state).maxBadge;
  if (score >= 90 && maxBadge === "Platinum") return "Platinum";
  if (score >= 75 && (maxBadge === "Platinum" || maxBadge === "Gold")) return "Gold";
  if (score >= 60) return "Silver";
  return "Bronze";
}

function authorityForEvents(events: readonly AuditEvent[]) {
  return deriveExecutionVerification({
    events: events as readonly VerificationEvidence[],
  });
}

function computeQualityScore(events: AuditEvent[]): {
  score: number;
  badge: string;
  verificationState: VerificationState;
  reasonCode: VerificationReasonCode;
} {
  let auditPass = 0;
  let auditFail = 0;
  let remediationCount = 0;
  let humanInterventions = 0;
  let estimatedTokens = 0;
  let actualTokens = 0;

  for (const event of events) {
    const e = event as AuditEvent & Record<string, unknown>;
    if (e.event === "AUDIT_PASS") {
      auditPass++;
    } else if (e.event === "AUDIT_FAIL") {
      auditFail++;
      const action = e["remediation_action"];
      if (action !== undefined) {
        remediationCount++;
        if (action === "human_required") humanInterventions++;
      }
    } else if (e.event === "NODE_COMPLETED") {
      actualTokens += typeof e["tokens_used"] === "number" ? (e["tokens_used"] as number) : 0;
    } else if (e.event === "PLAN_CREATED") {
      const est = e["estimated_tokens"];
      if (typeof est === "number") estimatedTokens += est;
    }
  }

  const totalAuditEvents = auditPass + auditFail;
  const auditPassRate = totalAuditEvents > 0 ? auditPass / totalAuditEvents : 0;
  const costVariance = estimatedTokens > 0
    ? Math.abs(actualTokens - estimatedTokens) / estimatedTokens
    : 0;

  const raw =
    50 +
    auditPassRate * 50 -
    remediationCount * 5 -
    humanInterventions * 10 -
    costVariance * 20;
  const verification = authorityForEvents(events);
  const score = applyVerificationCap(
    Math.round(Math.max(0, Math.min(100, raw))),
    verification.state,
  );

  return {
    score,
    badge: badgeFromScore(score, verification.state),
    verificationState: verification.state,
    reasonCode: verification.reasonCode,
  };
}

// ─── Helpers to pull typed fields from AuditEvent ────────────────────────────

type Ev = AuditEvent & Record<string, unknown>;

function str(e: Ev, key: string): string {
  const v = e[key];
  return typeof v === "string" ? v : "";
}

function num(e: Ev, key: string): number {
  const v = e[key];
  return typeof v === "number" ? v : 0;
}

/** Infer a model tier from a concrete model id (e.g. "claude-opus-4-8" → "opus"). */
function tierOf(model: string): string {
  const l = (model ?? "").toLowerCase();
  if (l.includes("opus")) return "opus";
  if (l.includes("sonnet")) return "sonnet";
  if (l.includes("haiku")) return "haiku";
  return model || "unknown";
}

// ─── Grouping ─────────────────────────────────────────────────────────────────

function groupByExecution(events: AuditEvent[]): Map<string, AuditEvent[]> {
  const groups = new Map<string, AuditEvent[]>();
  for (const event of events) {
    const execId = event.execution_id;
    if (!execId) continue;
    const group = groups.get(execId);
    if (group) {
      group.push(event);
    } else {
      groups.set(execId, [event]);
    }
  }
  return groups;
}

// ─── Per-execution summary ────────────────────────────────────────────────────

function summarizeExecution(executionId: string, events: AuditEvent[]): ExecutionSummary {
  let goal = "";
  let riskLevel: RiskLevel | string = "L1";
  let nodeCount = 0;
  let startedAt = "";
  let completedAt: string | undefined;
  let totalTokens = 0;
  let hasCompleted = false;
  let hasAborted = false;
  let completedDurationSeconds: number | undefined;
  let measuredCost = 0;                          // sum of per-node cost_usd
  let summaryCost: number | undefined;           // total_cost_usd from COST_SUMMARY (authoritative)
  const tierTokens: Record<string, number> = {}; // tier → tokens, for modelMix

  // M2: per-node latest lifecycle position (by event order, robust to missing
  // seq) so we can tell a crashed/all-failed run apart from one still in flight.
  let order = 0;
  const lastStarted = new Map<string, number>();
  const lastCompleted = new Map<string, number>();
  const lastFailed = new Map<string, number>();

  for (const rawEvent of events) {
    const e = rawEvent as Ev;
    order += 1;

    switch (e.event) {
      case "PLAN_CREATED": {
        goal = str(e, "goal");
        riskLevel = str(e, "risk_level") || "L1";
        nodeCount = num(e, "node_count");
        if (!startedAt) startedAt = e.ts;
        break;
      }
      case "NODE_STARTED": {
        const id = str(e, "node_id");
        if (id) lastStarted.set(id, order);
        break;
      }
      case "NODE_COMPLETED": {
        const id = str(e, "node_id");
        if (id) lastCompleted.set(id, order);
        const tokens = num(e, "tokens_used");
        totalTokens += tokens;
        measuredCost += num(e, "cost_usd");
        const model = str(e, "model");
        if (model && tokens > 0) {
          const tier = tierOf(model);
          tierTokens[tier] = (tierTokens[tier] ?? 0) + tokens;
        }
        break;
      }
      case "NODE_FAILED": {
        const id = str(e, "node_id");
        if (id) lastFailed.set(id, order);
        break;
      }
      case "COST_SUMMARY": {
        summaryCost = num(e, "total_cost_usd");
        break;
      }
      case "EXECUTION_COMPLETED": {
        hasCompleted = true;
        completedAt = e.ts;
        const durationField = e["duration_seconds"];
        if (typeof durationField === "number") completedDurationSeconds = durationField;
        break;
      }
      case "ABORTED": {
        hasAborted = true;
        completedAt = e.ts;
        break;
      }
      default:
        break;
    }
  }

  if (!startedAt && events.length > 0) startedAt = events[0]!.ts;

  // M2: an execution with no EXECUTION_COMPLETED/ABORTED is "failed" (not stuck
  // forever on "running") when it has stopped making progress on a failure: a
  // node's latest lifecycle state is FAILED and nothing is still in flight (every
  // started node has since reached a terminal completed/failed event). A node
  // that failed then succeeded on retry (completed after failed) is NOT failed.
  let anyInFlight = false;
  let anyTerminallyFailed = false;
  for (const [id, startedOrder] of lastStarted) {
    const completedOrder = lastCompleted.get(id) ?? -1;
    const failedOrder = lastFailed.get(id) ?? -1;
    if (startedOrder > completedOrder && startedOrder > failedOrder) anyInFlight = true;
  }
  for (const [id, failedOrder] of lastFailed) {
    if (failedOrder > (lastCompleted.get(id) ?? -1)) anyTerminallyFailed = true;
  }
  const isFailed = anyTerminallyFailed && !anyInFlight;

  const status: ExecutionStatus = hasAborted
    ? "aborted"
    : hasCompleted
      ? "completed"
      : isFailed
        ? "failed"
        : "running";

  let durationSeconds: number;
  if (status === "completed" && completedDurationSeconds !== undefined) {
    durationSeconds = completedDurationSeconds;
  } else if (completedAt && startedAt) {
    durationSeconds = Math.max(
      0,
      Math.round((new Date(completedAt).getTime() - new Date(startedAt).getTime()) / 1000)
    );
  } else if (startedAt && events.length > 0) {
    const lastEvent = events[events.length - 1]!;
    durationSeconds = Math.max(
      0,
      Math.round((new Date(lastEvent.ts).getTime() - new Date(startedAt).getTime()) / 1000)
    );
  } else {
    durationSeconds = 0;
  }

  let qualityScore = 0;
  let badge = "";
  const authority = authorityForEvents(events);
  let verificationState: VerificationState = authority.state;
  let reasonCode: VerificationReasonCode = authority.reasonCode;
  if (status === "completed") {
    const computed = computeQualityScore(events);
    qualityScore = computed.score;
    badge = computed.badge;
    verificationState = computed.verificationState;
    reasonCode = computed.reasonCode;
  }

  // Prefer real measured dollars (COST_SUMMARY total, else summed per-node
  // cost_usd); fall back to the token heuristic only for legacy logs that
  // carry no measured cost at all.
  const costUsd = summaryCost ?? measuredCost;
  const estimatedCost = costUsd > 0 ? costUsd : (totalTokens / 1000) * DEFAULT_RATE_PER_1K;

  // modelMix: tier → fraction of tokens (0–1).
  const mixTotal = Object.values(tierTokens).reduce((a, b) => a + b, 0);
  const modelMix: Record<string, number> = {};
  if (mixTotal > 0) {
    for (const [tier, tokens] of Object.entries(tierTokens)) {
      modelMix[tier] = tokens / mixTotal;
    }
  }

  return {
    executionId,
    goal,
    riskLevel,
    nodeCount,
    totalTokens,
    estimatedCost,
    durationSeconds,
    qualityScore,
    badge,
    verificationState,
    reasonCode,
    verificationSubject: verificationSubjectMode(events),
    startedAt,
    ...(completedAt !== undefined ? { completedAt } : {}),
    status,
    costUsd,
    modelMix,
  };
}

// ─── buildCanvasState ──────────────────────────────────────────────────────────

export function buildCanvasState(events: AuditEvent[], projectName: string): CanvasState {
  const groups = groupByExecution(events);

  const executions = Array.from(groups.entries())
    .map(([executionId, groupEvents]) => summarizeExecution(executionId, groupEvents))
    .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());

  const totalTokens = executions.reduce((sum, e) => sum + e.totalTokens, 0);
  const totalCost = executions.reduce((sum, e) => sum + e.estimatedCost, 0);

  const completed = executions.filter((e) => e.status === "completed");
  const avgQuality = completed.length > 0
    ? Math.round(completed.reduce((sum, e) => sum + e.qualityScore, 0) / completed.length)
    : 0;

  // Derived from events alone (no PatternStore access here, by design — this
  // reducer stays pure/no-I/O): a completed run at Gold-or-better with
  // Authority-1 learning eligibility is the durable-learning condition.
  const patternsLearned = completed.filter(
    (e) => e.qualityScore >= GOLD_THRESHOLD && isLearningEligible(e.verificationState),
  ).length;

  const running = executions.filter((e) => e.status === "running");
  let activeExecutionId: string | undefined;
  if (running.length > 0) {
    activeExecutionId = running.reduce((latest, e) =>
      new Date(e.startedAt).getTime() > new Date(latest.startedAt).getTime() ? e : latest
    ).executionId;
  }

  return {
    projectName,
    executions,
    totalTokens,
    totalCost,
    avgQuality,
    patternsLearned,
    ...(activeExecutionId !== undefined ? { activeExecutionId } : {}),
  };
}
