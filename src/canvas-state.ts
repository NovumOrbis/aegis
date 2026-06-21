/**
 * Aegis Dashboard Canvas — project-level execution summary reducer (v4.1).
 *
 * buildCanvasState(events, projectName) — pure function, no side effects.
 * Groups a project's flat per-project audit log by execution_id and reduces
 * each group to an ExecutionSummary card, mirroring how dashboard-state.ts
 * reduces a single execution's events into a DashboardState.
 */

import type { AuditEvent, RiskLevel } from "./audit-log.js";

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
  startedAt: string;
  completedAt?: string;
  status: ExecutionStatus;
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

function badgeFromScore(score: number): string {
  if (score >= 90) return "Platinum";
  if (score >= 75) return "Gold";
  if (score >= 60) return "Silver";
  return "Bronze";
}

function computeQualityScore(events: AuditEvent[]): { score: number; badge: string } {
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
  const auditPassRate = totalAuditEvents > 0 ? auditPass / totalAuditEvents : 1;
  const costVariance = estimatedTokens > 0
    ? Math.abs(actualTokens - estimatedTokens) / estimatedTokens
    : 0;

  const raw =
    50 +
    auditPassRate * 50 -
    remediationCount * 5 -
    humanInterventions * 10 -
    costVariance * 20;
  const score = Math.round(Math.max(0, Math.min(100, raw)));

  return { score, badge: badgeFromScore(score) };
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
        totalTokens += num(e, "tokens_used");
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

  const status: ExecutionStatus = hasAborted ? "aborted" : hasCompleted ? "completed" : "running";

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
  if (status === "completed") {
    const computed = computeQualityScore(events);
    qualityScore = computed.score;
    badge = computed.badge;
  }

  const estimatedCost = (totalTokens / 1000) * DEFAULT_RATE_PER_1K;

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
    startedAt,
    ...(completedAt !== undefined ? { completedAt } : {}),
    status,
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
  // reducer stays pure/no-I/O): a completed run at Gold-or-better is exactly
  // the condition subagent-bridge.ts uses to persist a learned pattern.
  const patternsLearned = completed.filter((e) => e.qualityScore >= GOLD_THRESHOLD).length;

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
