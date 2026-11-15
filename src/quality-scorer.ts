/**
 * Aegis Quality Scorer — P3
 *
 * Comprehensive quality scoring across 5 dimensions.
 * Quality Badges: Platinum (≥90), Gold (≥75), Silver (≥60), Bronze (<60).
 * Agent capability profiles: success rate and avg duration by task type.
 */

import type { AuditEvent, AuditLog } from "./audit-log.js";
import type { DAGPlan } from "./decomposer.js";
import type {
  VerificationEvidence,
  VerificationReasonCode,
  VerificationState,
} from "./verification-state.js";
import {
  applyVerificationCap,
  badgeEligibility,
  deriveExecutionVerification,
  deriveNodeVerification,
  countAuditEvents,
  isSimulatedReviewEvent,
} from "./verification-state.js";
import { BADGE_THRESHOLDS } from "./quality-thresholds.js";
export { BADGE_THRESHOLDS } from "./quality-thresholds.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export type QualityBadge = "Platinum" | "Gold" | "Silver" | "Bronze";

/**
 * Flat quality score computed by the standalone scoreExecution() function.
 * Distinct from QualityReport (produced by the QualityScorer class).
 */
export interface QualityScore {
  executionId: string;
  /**
   * Review-quality pass rate: AUDIT_PASS / (AUDIT_PASS + AUDIT_FAIL) across the audit events, EXCLUDING simulated
   * model-review events (injected test transport) from numerator and denominator (0–1). Feeds `score`.
   */
  auditPassRate: number;
  /** The same ratio over every raw audit event, simulated ones included (compatibility; never feeds `score`). */
  rawAuditPassRate: number;
  /** Simulated model-review events excluded from `auditPassRate`. */
  simulatedAuditEvents: number;
  /** Number of AUDIT_FAIL events that carried a remediation_action. */
  remediationCount: number;
  /** Number of AUDIT_FAIL events with remediation_action === "human_required". */
  humanInterventions: number;
  /** |actual − estimated| / estimated (0 when no estimates are in the log). */
  costVariance: number;
  /** Composite score 0–100. */
  score: number;
  badge: QualityBadge;
  /** Read-side interpretation of the audit evidence for this execution. */
  verificationState: VerificationState;
  reasonCode: VerificationReasonCode;
}

function authorityForEvents(
  events: readonly AuditEvent[],
  requiredNodeIds?: readonly string[],
) {
  return deriveExecutionVerification({
    events: events as readonly VerificationEvidence[],
    ...(requiredNodeIds === undefined ? {} : { requiredNodeIds }),
  });
}

/**
 * Events "in scope" for a single node: the node's own events, plus any
 * consistency-layer evidence with no node_id or the wildcard node_id "*".
 * Mirrors verification-state.ts's own (unexported) per-node scoping rule so
 * this stays a node-scoped view of the same evidence, not a divergent one.
 */
function nodeScopedEvents(nodeId: string, events: readonly AuditEvent[]): AuditEvent[] {
  return events.filter((event) => {
    const eventNodeId = (event as typeof event & { node_id?: unknown }).node_id;
    const layer = (event as typeof event & { audit_layer?: unknown }).audit_layer;
    return eventNodeId === nodeId || (layer === "consistency" && (eventNodeId === undefined || eventNodeId === "*"));
  });
}

/**
 * Authoritative per-node success predicate for profile/history consumers.
 *
 * `deriveNodeVerification` alone is not sufficient here: it never inspects
 * the consistency layer at all (that veto lives only in
 * `deriveExecutionVerification`'s whole-stream scan), and its own
 * `compatible()` gate does not recognize a directly-persisted
 * UNVERIFIED/verified_fail pair without explicit required-layers metadata —
 * it falls through to a SKIPPED/policy_layer2_not_required default instead.
 * `deriveExecutionVerification` recognizes both correctly, but only as a
 * whole-execution veto that would contaminate every sibling node.
 *
 * This reproduces the SAME two negative-evidence checks
 * `deriveExecutionVerification` applies (a substantive verified_fail verdict,
 * or a consistency AUDIT_FAIL), at the SAME precedence, but scoped to this
 * node's own evidence via nodeScopedEvents — so node-local negative evidence
 * affects only that node, and "*" consistency evidence still reaches every
 * node, without treating every consistency failure as execution-wide.
 */
function nodeVerifiedSuccess(nodeId: string, events: readonly AuditEvent[]): boolean {
  const scoped = nodeScopedEvents(nodeId, events);

  const hasVerifiedFailure = scoped.some((event) => {
    const layer = (event as typeof event & { audit_layer?: unknown }).audit_layer;
    const reason = (event as typeof event & { reason_code?: unknown }).reason_code;
    return layer === "llm_judge" && reason === "verified_fail";
  });
  const hasConsistencyFailure = scoped.some((event) =>
    (event as typeof event & { audit_layer?: unknown }).audit_layer === "consistency" &&
    event.event === "AUDIT_FAIL"
  );
  if (hasVerifiedFailure || hasConsistencyFailure) return false;

  const nodeVerification = deriveNodeVerification({ nodeId, events: events as readonly VerificationEvidence[] });
  return (
    (nodeVerification.state === "VERIFIED" && nodeVerification.reasonCode === "verified_pass") ||
    (nodeVerification.state === "SKIPPED" && nodeVerification.reasonCode === "policy_layer2_not_required")
  );
}

// ─── Standalone scorer ────────────────────────────────────────────────────────

/**
 * Compute a QualityScore from the audit log for a single execution.
 *
 * Formula (all terms clamped to ≥0 individually, total clamped to [0, 100]):
 *   base          = 50 + auditPassRate × 50        (0–100)
 *   rem penalty   = 5  × remediationCount
 *   human penalty = 10 × humanInterventions
 *   var penalty   = 20 × costVariance
 *   score         = clamp(base − penalties, 0, 100)
 */
export function scoreExecution(executionId: string, log: AuditLog): QualityScore {
  const events = log.read(executionId);
  const verification = authorityForEvents(events);

  const counts = countAuditEvents(events);
  const auditPass = counts.reviewPass;
  const auditFail = counts.reviewFail;
  let remediationCount = 0;
  let humanInterventions = 0;
  let estimatedTokens = 0;
  let actualTokens = 0;
  // Last known outcome per node_id, tracked in log order — a node whose most
  // recent event is NODE_FAILED (no later NODE_COMPLETED) never finished.
  const nodeLastOutcome = new Map<string, "completed" | "failed">();

  for (const event of events) {
    if (event.event === "AUDIT_PASS") {
      // counted above (simulated model reviews excluded)
    } else if (event.event === "AUDIT_FAIL") {
      const action = (event as typeof event & { remediation_action?: string }).remediation_action;
      if (action !== undefined) {
        remediationCount++;
        if (action === "human_required") humanInterventions++;
      }
    } else if (event.event === "NODE_COMPLETED") {
      const tokens = (event as typeof event & { tokens_used?: number }).tokens_used ?? 0;
      actualTokens += tokens;
      const nodeId = (event as typeof event & { node_id?: string }).node_id;
      if (nodeId) nodeLastOutcome.set(nodeId, "completed");
    } else if (event.event === "NODE_FAILED") {
      const nodeId = (event as typeof event & { node_id?: string }).node_id;
      if (nodeId) nodeLastOutcome.set(nodeId, "failed");
    } else if (event.event === "PLAN_CREATED") {
      const est = (event as typeof event & { estimated_tokens?: number }).estimated_tokens;
      if (est !== undefined) estimatedTokens += est;
    }
  }

  const totalAuditEvents = auditPass + auditFail;
  const rawTotal = counts.rawPass + counts.rawFail;
  const rawAuditPassRate = rawTotal > 0 ? counts.rawPass / rawTotal : 0;
  // No audit evidence at all is not the same as a perfect pass rate (P1:
  // trust nothing, verify everything) — an unaudited node hasn't earned a
  // perfect score, so default pessimistic rather than optimistic.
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
  let score = Math.round(Math.max(0, Math.min(100, raw)));

  // A node that failed and was never subsequently completed means the
  // execution did not actually succeed end-to-end, regardless of how well
  // the nodes that *did* run were audited — never let that read as
  // Platinum/Gold/Silver.
  const hasUnresolvedNodeFailure = [...nodeLastOutcome.values()].some((o) => o === "failed");
  if (hasUnresolvedNodeFailure) {
    score = Math.min(score, BADGE_THRESHOLDS.Silver - 1);
  }
  score = applyVerificationCap(score, verification.state);

  return {
    executionId,
    auditPassRate,
    rawAuditPassRate,
    simulatedAuditEvents: counts.simulated,
    remediationCount,
    humanInterventions,
    costVariance,
    score,
    badge: badgeFromScore(score, verification.state),
    verificationState: verification.state,
    reasonCode: verification.reasonCode,
  };
}

export interface QualityScores {
  auditPassRate: number;      // % of nodes that passed audit
  remediationEfficiency: number; // lower = better (fewer fixes needed)
  humanInterventions: number;  // count
  timeDeviation: number;       // |actual - estimated| / estimated, in %
  costDeviation: number;       // |actual - estimated| / estimated, in %
}

export interface QualityReport {
  executionId: string;
  overallScore: number;        // 0-100
  badge: QualityBadge;
  verificationState: VerificationState;
  reasonCode: VerificationReasonCode;
  scores: QualityScores;
  summary: string;
}

export interface AgentProfile {
  agentName: string;
  totalExecutions: number;
  successCount: number;
  successRate: number;
  avgDurationSeconds: number;
  avgTokens: number;
  preferredTaskTypes: string[];
}

// ─── Scoring logic ───────────────────────────────────────────────────────────

export class QualityScorer {
  private readonly auditLog: AuditLog;

  constructor(auditLog: AuditLog) {
    this.auditLog = auditLog;
  }

  /** Score a single execution. */
  scoreExecution(executionId: string, plan: DAGPlan): QualityReport {
    const events = this.auditLog.read(executionId);
    const verification = authorityForEvents(events, plan.nodes.map((node) => node.id));

    const nodes = new Map(plan.nodes.map(n => [n.id, n]));
    const nodeOutcomes = new Map<string, { passed: boolean; remediations: number; humanRequired: boolean; durationMs: number; tokensUsed: number }>();

    // Initialize
    for (const [nodeId] of nodes) {
      nodeOutcomes.set(nodeId, {
        passed: false,
        remediations: 0,
        humanRequired: false,
        durationMs: 0,
        tokensUsed: 0,
      });
    }

    // Walk events
    let estimatedTotalTokens = plan.nodes.reduce((sum, n) => sum + n.estimated_tokens, 0);
    let actualTotalTokens = 0;
    let estimatedDurationSeconds = 0;
    let actualDurationSeconds = 0;
    let startTime: string | null = null;
    let endTime: string | null = null;

    for (const event of events) {
      if (event.event === "PLAN_CREATED") {
        startTime = event.ts;
        estimatedDurationSeconds = Math.ceil(estimatedTotalTokens / 1000) * 60; // rough estimate
      } else if (event.event === "NODE_COMPLETED") {
        const nc = event as typeof event & { node_id?: string; tokens_used?: number; duration_seconds?: number };
        const nodeId = nc.node_id ?? "";
        const outcome = nodeOutcomes.get(nodeId);
        if (outcome) {
          outcome.tokensUsed = nc.tokens_used ?? 0;
          outcome.durationMs = (nc.duration_seconds ?? 0) * 1000;
          actualTotalTokens += outcome.tokensUsed;
        }
      } else if (event.event === "AUDIT_PASS" && !isSimulatedReviewEvent(event as never)) {
        const ap = event as typeof event & { node_id?: string };
        const nodeId = ap.node_id ?? "";
        const outcome = nodeOutcomes.get(nodeId);
        if (outcome) outcome.passed = true;
      } else if (event.event === "AUDIT_FAIL" && !isSimulatedReviewEvent(event as never)) {
        const af = event as typeof event & { node_id?: string };
        const nodeId = af.node_id ?? "";
        const outcome = nodeOutcomes.get(nodeId);
        if (outcome) outcome.passed = false;
      } else if (event.event === "SCHEDULE_DECISION") {
        const sd = event as typeof event & { outcome?: string };
        if (sd.outcome !== "approved" && sd.outcome !== "timeout_degraded") {
          const nodeIds = Array.from(nodeOutcomes.keys());
          for (const nodeId of nodeIds) {
            nodeOutcomes.get(nodeId)!.humanRequired = true;
          }
        }
      } else if (event.event === "EXECUTION_COMPLETED") {
        endTime = event.ts;
      }
    }

    actualDurationSeconds = startTime && endTime
      ? Math.round((new Date(endTime).getTime() - new Date(startTime).getTime()) / 1000)
      : 0;

    // Calculate dimensions
    const auditPassRate = computeAuditPassRate(nodeOutcomes);
    const remediationEfficiency = computeRemediationEfficiency(nodeOutcomes);
    const humanInterventions = Array.from(nodeOutcomes.values()).filter(o => o.humanRequired).length;
    const timeDeviation = computeDeviation(actualDurationSeconds, estimatedDurationSeconds);
    const costDeviation = computeDeviation(actualTotalTokens, estimatedTotalTokens);

    const scores: QualityScores = {
      auditPassRate,
      remediationEfficiency,
      humanInterventions,
      timeDeviation,
      costDeviation,
    };

    const overallScore = applyVerificationCap(
      computeOverallScore(scores, nodeOutcomes.size),
      verification.state,
    );
    const badge = badgeFromScore(overallScore, verification.state);

    return {
      executionId,
      overallScore,
      badge,
      verificationState: verification.state,
      reasonCode: verification.reasonCode,
      scores,
      summary: `${badge} quality: ${overallScore}/100. Pass rate ${Math.round(auditPassRate * 100)}%, ${humanInterventions} human interventions.`,
    };
  }

  /**
   * Build a profile of an agent's performance across executions.
   *
   * `agentName` is matched against `NODE_STARTED.model` — the only per-node
   * identity field production events actually carry (see
   * `pattern-extractor.ts`'s `AgentAssignment{type, model}`, reconstructed
   * from this same field, and `StrategyAdapter.agentPreferences[nodeType] ->
   * model`, which is the sole existing "which agent should run this task
   * type" routing concept in the codebase). A `NODE_STARTED` without a
   * `model` never matches any requested `agentName` — missing identity must
   * not be silently attributed to every profile.
   */
  getAgentProfile(agentName: string, nodeType?: string): AgentProfile {
    const executions = this.auditLog.listExecutions();
    const outcomes: { success: boolean; duration: number; tokens: number; type: string }[] = [];

    for (const execId of executions) {
      const events = this.auditLog.read(execId);

      for (const event of events) {
        if (event.event === "NODE_STARTED") {
          const ns = event as typeof event & { node_type?: string; model?: string; node_id?: string };
          if (nodeType && ns.node_type !== nodeType) continue;
          if (ns.model !== agentName) continue;
          const nodeId = ns.node_id;
          const hasCompleted = events.some(e =>
            e.event === "NODE_COMPLETED" && (e as typeof e & { node_id?: string }).node_id === nodeId
          );
          if (hasCompleted) {
            const completed = events.find(e =>
              e.event === "NODE_COMPLETED" && (e as typeof e & { node_id?: string }).node_id === nodeId
            ) as typeof event & { duration_seconds?: number; tokens_used?: number } | undefined;
            outcomes.push({
              success: nodeId !== undefined && nodeVerifiedSuccess(nodeId, events),
              duration: (completed?.duration_seconds ?? 0) * 1000,
              tokens: completed?.tokens_used ?? 0,
              type: ns.node_type ?? "unknown",
            });
          }
        }
      }
    }

    const successCount = outcomes.filter(o => o.success).length;
    const avgDuration = outcomes.length > 0
      ? outcomes.reduce((sum, o) => sum + o.duration, 0) / outcomes.length / 1000
      : 0;
    const avgTokens = outcomes.length > 0
      ? outcomes.reduce((sum, o) => sum + o.tokens, 0) / outcomes.length
      : 0;

    const taskTypes = new Set(outcomes.map(o => o.type));

    return {
      agentName,
      totalExecutions: outcomes.length,
      successCount,
      successRate: outcomes.length > 0 ? successCount / outcomes.length : 0,
      avgDurationSeconds: Math.round(avgDuration),
      avgTokens: Math.round(avgTokens),
      preferredTaskTypes: Array.from(taskTypes),
    };
  }
}

// ─── Scoring helpers ─────────────────────────────────────────────────────────

function computeAuditPassRate(
  outcomes: Map<string, { passed: boolean }>
): number {
  if (outcomes.size === 0) return 0;
  const passed = Array.from(outcomes.values()).filter(o => o.passed).length;
  return passed / outcomes.size;
}

function computeRemediationEfficiency(
  outcomes: Map<string, { remediations: number }>
): number {
  if (outcomes.size === 0) return 0;
  const total = Array.from(outcomes.values()).reduce((sum, o) => sum + o.remediations, 0);
  // Lower is better; return as 0-10 scale
  return Math.max(0, 10 - Math.min(10, total / outcomes.size));
}

function computeDeviation(actual: number, estimated: number): number {
  if (estimated === 0) return 0;
  return Math.abs(actual - estimated) / estimated;
}

function computeOverallScore(scores: QualityScores, nodeCount: number): number {
  // Weighted average
  // auditPassRate: 0-10 scale
  // remediationEfficiency: already 0-10
  // humanInterventions: penalize (0-10 = low is good)
  // timeDeviation: penalize deviations
  // costDeviation: penalize deviations

  const auditScore = scores.auditPassRate * 10; // 0-10
  const remediationScore = scores.remediationEfficiency; // 0-10
  const interventionScore = Math.max(0, 10 - (scores.humanInterventions / Math.max(1, nodeCount)) * 10); // 0-10
  const timeScore = Math.max(2, 10 - Math.min(5, scores.timeDeviation * 10)); // penalize large deviations but cap
  const costScore = Math.max(2, 10 - Math.min(5, scores.costDeviation * 10)); // penalize large deviations but cap

  const weights = { audit: 0.4, remediation: 0.25, intervention: 0.15, time: 0.1, cost: 0.1 };
  return Math.round(
    auditScore * weights.audit +
    remediationScore * weights.remediation +
    interventionScore * weights.intervention +
    timeScore * weights.time +
    costScore * weights.cost
  );
}

export function badgeFromScore(score: number, state: VerificationState): QualityBadge {
  const maxBadge = badgeEligibility(state).maxBadge;
  if (score >= BADGE_THRESHOLDS.Platinum && maxBadge === "Platinum") return "Platinum";
  if (score >= BADGE_THRESHOLDS.Gold && (maxBadge === "Platinum" || maxBadge === "Gold")) return "Gold";
  if (score >= BADGE_THRESHOLDS.Silver) return "Silver";
  return "Bronze";
}
