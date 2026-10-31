/**
 * Aegis Dashboard Canvas — project-level execution summary reducer (v4.1).
 *
 * buildCanvasState(events, projectName) — pure function, no side effects.
 * Groups a project's flat per-project audit log by execution_id and reduces
 * each group to an ExecutionSummary card, mirroring how dashboard-state.ts
 * reduces a single execution's events into a DashboardState.
 */

import type { AuditEvent, CostCoverage, RiskLevel } from "./audit-log.js";
import { computeCostCoverage } from "./cost-summary.js";
import {
  applyVerificationCap,
  badgeEligibility,
  deriveExecutionVerification,
  deriveVerificationScope,
  isLearningEligible,
  countAuditEvents,
  type VerificationEvidence,
  type VerificationReasonCode,
  type VerificationScope,
  type VerificationState,
} from "./verification-state.js";
import { verificationSubjectMode } from "./artifact-subject.js";
import {
  deriveExecutionLifecycle,
  derivePlanApprovalGate,
  type ExecutionLifecycle,
  type PlanApprovalGateProjection,
} from "./lifecycle-projection.js";

// ─── Types ────────────────────────────────────────────────────────────────────

/**
 * Coarse card status. WP-3 (F3): "running" is claimed only on execution
 * evidence with no open, rejected or contradictory plan gate. A run held at
 * its plan gate is "waiting_for_approval"; a planned or approved run that has
 * not begun executing is "not_started"; contradictory evidence is "unknown".
 * `lifecycle` carries the finer distinction.
 */
export type ExecutionStatus =
  | "running"
  | "completed"
  | "aborted"
  | "failed"
  | "waiting_for_approval"
  | "not_started"
  | "unknown";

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
  /**
   * WP-1A (F9): per-task coverage behind `verificationState`, from each task's
   * own verification authority. A run-level VERIFIED (and its score/badge) is
   * never broader than this; `not_established` claims no whole-run scope.
   */
  verificationScope: VerificationScope;
  startedAt: string;
  completedAt?: string;
  status: ExecutionStatus;
  /** WP-3 (F3): event-derived lifecycle (see lifecycle-projection.ts). */
  lifecycle: ExecutionLifecycle;
  /**
   * WP-3 (R1-08): tasks whose latest node event is NODE_FAILED. A "completed"
   * run (EXECUTION_COMPLETED: the run finished) can still carry failed tasks.
   */
  failedNodeCount: number;
  /** WP-3 (F1/F6): plan-approval gate facts; never derived from PLAN_CREATED.approved_by. */
  approvalGate: PlanApprovalGateProjection;
  // ── v4.2 §D.6 measured cost + model mix ──
  costUsd: number;                      // sum of measured per-node cost_usd (0 on legacy logs)
  modelMix: Record<string, number>;     // tier → fraction of tokens (0–1), e.g. { opus: 0.72, sonnet: 0.28 }
  // ── WP-2 (F2): `totalTokens`/`costUsd`/`estimatedCost` are recorded
  // subtotals (or a heuristic); the execution-wide totals below are null
  // (unknown) unless every model invocation's usage was measured.
  costCoverage: CostCoverage;
  totalCostUsd: number | null;
  executionTotalTokens: number | null;
  /** WP-2 D5: field-level meaning of the legacy cost/token fields above. */
  costSemantics: typeof EXECUTION_COST_SEMANTICS;
}

/**
 * WP-2 D5: what each legacy figure is. `estimatedCost` is a display heuristic
 * (tokens × a flat rate when nothing was recorded) — never measured spend.
 */
export const EXECUTION_COST_SEMANTICS = {
  totalTokens: "recorded_subtotal",
  costUsd: "recorded_subtotal",
  estimatedCost: "heuristic_estimate",
  totalCostUsd: "execution_total_or_null",
  executionTotalTokens: "execution_total_or_null",
} as const;

export const PROJECT_COST_SEMANTICS = {
  totalTokens: "recorded_subtotal",
  totalCost: "heuristic_estimate",
  recordedCost: "recorded_subtotal_or_null",
  recordedTokens: "recorded_subtotal_or_null",
  knownTotalCost: "execution_total_or_null",
} as const;

export interface CanvasState {
  projectName: string;
  executions: ExecutionSummary[];
  totalTokens: number;
  totalCost: number;
  /** WP-2: sum of recorded cost across executions (a subtotal); null if not representable. */
  recordedCost: number | null;
  /** WP-2: sum of recorded tokens across executions (a subtotal); null if not representable. */
  recordedTokens: number | null;
  /** WP-2: project-wide spend; null unless every execution's total is known (terminal and complete). */
  knownTotalCost: number | null;
  /** WP-2 D5: field-level meaning of the project figures. */
  costSemantics: typeof PROJECT_COST_SEMANTICS;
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
  // Review-quality basis: simulated model-review events (injected test transport) count for nothing.
  const counts = countAuditEvents(events as unknown as Record<string, unknown>[]);
  const auditPass = counts.reviewPass;
  const auditFail = counts.reviewFail;
  let remediationCount = 0;
  let humanInterventions = 0;
  let estimatedTokens = 0;
  let actualTokens = 0;

  for (const event of events) {
    const e = event as AuditEvent & Record<string, unknown>;
    if (e.event === "AUDIT_PASS") {
      // counted above
    } else if (e.event === "AUDIT_FAIL") {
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

  // M2's crashed/all-failed vs in-flight rule (node-event order) now lives in
  // lifecycle-projection.ts, which also reads the plan gate (WP-3 F3).

  for (const rawEvent of events) {
    const e = rawEvent as Ev;

    switch (e.event) {
      case "PLAN_CREATED": {
        goal = str(e, "goal");
        riskLevel = str(e, "risk_level") || "L1";
        nodeCount = num(e, "node_count");
        if (!startedAt) startedAt = e.ts;
        break;
      }
      case "NODE_COMPLETED": {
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

  // WP-3 (F3): lifecycle comes from the shared projection, which reads the plan
  // gate. ABORTED keeps its historical card status; otherwise "running" and
  // "completed" are claimed only when the lifecycle establishes them.
  const lifecycle = deriveExecutionLifecycle(events, executionId);
  const approvalGate = derivePlanApprovalGate(events, executionId);
  // EXT-03: contradictory evidence stays "unknown" even when an ABORTED row exists.
  const status: ExecutionStatus = lifecycle === "unknown" ? "unknown"
    : hasAborted ? "aborted" : cardStatus(lifecycle, hasCompleted);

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

  const costCoverage = computeCostCoverage(events, executionId);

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
    verificationScope: deriveVerificationScope(events as readonly VerificationEvidence[]),
    startedAt,
    ...(completedAt !== undefined ? { completedAt } : {}),
    status,
    lifecycle,
    approvalGate,
    failedNodeCount: countFailedNodes(events),
    costUsd,
    modelMix,
    costCoverage,
    totalCostUsd: costCoverage.execution_total_cost_usd,
    executionTotalTokens: costCoverage.execution_total_tokens,
    costSemantics: EXECUTION_COST_SEMANTICS,
  };
}

function countFailedNodes(events: readonly AuditEvent[]): number {
  const latest = new Map<string, string>();
  for (const e of events) {
    const id = e["node_id"];
    if (typeof id !== "string") continue;
    if (e.event === "NODE_FAILED" || e.event === "NODE_TIMEOUT" || e.event === "NODE_COMPLETED") latest.set(id, e.event);
  }
  return [...latest.values()].filter(v => v !== "NODE_COMPLETED").length;
}

function cardStatus(lifecycle: ExecutionLifecycle, hasCompleted: boolean): ExecutionStatus {
  switch (lifecycle) {
    case "completed": return "completed";
    case "failed": return "failed";
    case "running": return "running";
    case "waiting_for_approval": return "waiting_for_approval";
    case "unknown": return "unknown";
    case "rejected":
    case "cancelled": return "aborted";
    case "cancelling":
    case "cancellation_unconfirmed": return hasCompleted ? "completed" : "unknown";
    case "planning":
    case "approved_not_started": return "not_started";
  }
}

/** Sum of known amounts; null if any is unknown or the sum is not finite. */
function finiteSum(values: Array<number | null>): number | null {
  let sum = 0;
  for (const v of values) {
    if (v === null) return null;
    sum += v;
  }
  return Number.isFinite(sum) ? sum : null;
}

/** Sum of known token counts; null if any is unknown or the sum is not a safe integer. */
function safeIntegerSum(values: Array<number | null>): number | null {
  const sum = finiteSum(values);
  return sum !== null && Number.isSafeInteger(sum) ? sum : null;
}

// ─── buildCanvasState ──────────────────────────────────────────────────────────

export function buildCanvasState(events: AuditEvent[], projectName: string): CanvasState {
  const groups = groupByExecution(events);

  const executions = Array.from(groups.entries())
    .map(([executionId, groupEvents]) => summarizeExecution(executionId, groupEvents))
    .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());

  const totalTokens = executions.reduce((sum, e) => sum + e.totalTokens, 0);
  const totalCost = executions.reduce((sum, e) => sum + e.estimatedCost, 0);
  const recordedCost = finiteSum(executions.map((e) => e.costCoverage.recorded_cost_usd));
  const recordedTokens = safeIntegerSum(executions.map((e) => e.costCoverage.recorded_tokens));
  const knownTotalCost = finiteSum(executions.map((e) => e.totalCostUsd));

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

  // "Active" means not yet settled — a run held at its plan gate is active
  // (it needs attention) without being claimed as running.
  const active = executions.filter((e) => e.status !== "completed" && e.status !== "aborted" && e.status !== "failed");
  let activeExecutionId: string | undefined;
  if (active.length > 0) {
    activeExecutionId = active.reduce((latest, e) =>
      new Date(e.startedAt).getTime() > new Date(latest.startedAt).getTime() ? e : latest
    ).executionId;
  }

  return {
    projectName,
    executions,
    totalTokens,
    totalCost,
    recordedCost,
    recordedTokens,
    knownTotalCost,
    costSemantics: PROJECT_COST_SEMANTICS,
    avgQuality,
    patternsLearned,
    ...(activeExecutionId !== undefined ? { activeExecutionId } : {}),
  };
}
