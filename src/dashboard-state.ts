/**
 * Aegis Dashboard State — pure reducer module.
 *
 * buildDashboardState(events, opts) — pure function, no side effects.
 * toSseMessages(event, prevState, nextState) — produces SSE patches from a single new event.
 */

import { projectToolActivity, reconcileToolActivity, type InvocationIndex, type ToolActivityView } from "./tool-activity.js";
export { buildInvocationIndex, type InvocationIndex } from "./tool-activity.js";
import type { AuditEvent, CostCoverage, RiskLevel } from "./audit-log.js";
import { computeCostCoverage } from "./cost-summary.js";
import type { PolicyDecision, NodePolicy, ModelSource, ModelTier } from "./policy-gate.js";
import { computeParallelGroups, type NodeReplayState } from "./replay-engine.js";
import {
  applyVerificationCap,
  badgeEligibility,
  deriveExecutionVerification,
  deriveNodeVerification,
  countAuditEvents,
  type VerificationEvidence,
  type VerificationReasonCode,
  type VerificationState,
} from "./verification-state.js";

import {
  deriveExecutionLifecycle,
  derivePlanApprovalGate,
  type ExecutionLifecycle,
  type PlanApprovalGateProjection,
} from "./lifecycle-projection.js";

// ─── Types ────────────────────────────────────────────────────────────────────

/**
 * WP-3 (F3): "approved" — an approval decision is recorded but execution has
 * not begun; "unknown" — the plan gate and execution evidence contradict each
 * other, so neither executing nor complete is claimed. `lifecycle` on the
 * state carries the finer distinction.
 */
export type DashboardPhase = "review" | "approved" | "executing" | "complete" | "aborted" | "unknown";
export type CurrentLayer = "static" | "llm_judge" | "consistency" | null;

/**
 * Where a node's model choice came from. Widens policy-gate's ModelSource with
 * the v4.2 §D.4 precedence sources that NODE_STARTED now carries (user override,
 * plan hint, node-type default).
 */
export type DashboardModelSource = ModelSource | "user" | "plan_hint" | "node_type";

/** Per-tier cost rollup used by the cost tracker's by-model / by-harness bars. */
export interface CostBreakdownEntry {
  tokens: number;
  cost: number;
  nodeCount: number;
}

export interface LayerResult {
  layer: "static" | "llm_judge" | "consistency";
  /** `null` is used for AUDIT_UNVERIFIED/AUDIT_SKIPPED: neither is a verdict. */
  passed: boolean | null;
  verificationState?: VerificationState;
  reasonCode?: VerificationReasonCode;
  overallScore?: number;
  subScores?: { accuracy: number; completeness: number; relevance: number; safety: number };
  reviewerModel?: string;
  checksPassed?: string[];
  checksFailed?: string[];
  issues?: unknown[];
  reason?: string;
  remediationAction?: "auto_fix" | "re_execute" | "human_required";
  remediationReason?: string;
}

export interface DashboardNodeState {
  nodeId: string;
  name: string;
  description: string;
  type: string;
  dependsOn: string[];
  effectiveRisk: RiskLevel;
  status: "PENDING" | "RUNNING" | "COMPLETED" | "FAILED" | "BLOCKED" | "TIMED_OUT";
  startedAt: string | null;
  completedAt: string | null;
  error: string | null;
  model: string;
  modelTier: ModelTier;
  modelSource: DashboardModelSource;
  toolsAllowed: string[];
  /**
   * F8: the worker CLI's own transcript of its tool calls from the node's
   * terminal event (NODE_COMPLETED / NODE_FAILED). `not_recorded` when the
   * field is absent. Display only.
   */
  toolActivity: ToolActivityView;
  requireHumanApproval: boolean;
  provenance: NodePolicy["provenance"];
  currentLayer: CurrentLayer;
  audit: { static?: LayerResult; llm_judge?: LayerResult; consistency?: LayerResult };
  tokensUsed: number;
  tokensEstimated: boolean;
  // ── v4.5 real-time tracking (design §10) ──
  tokensEstimate: number;    // planned token budget for the live progress bar (0 if unknown)
  liveTokens: number;        // running tally from NODE_ROUND_COMPLETED; equals tokensUsed once done
  errorStack: string | null; // full stack trace from NODE_FAILED (error panel)
  // Always false. No runtime path pauses a node. Historical NODE_PAUSED /
  // NODE_RESUMED events were unenforced dashboard requests (ADR-007 G0), so
  // they must not project a node as held by a person.
  paused: boolean;
  // ── v4.2 §D.6 model decision + measured cost ──
  harness?: string;          // resolved harness (from NODE_STARTED)
  provider?: string;         // backing provider (v4.7, from NODE_STARTED — undefined for "claude")
  modelRationale?: string;   // Plan Agent's reasoning (from NODE_STARTED)
  inputTokens?: number;      // measured input tokens (from NODE_COMPLETED)
  outputTokens?: number;     // measured output tokens (from NODE_COMPLETED)
  costUsd?: number;          // per-node USD cost (from NODE_COMPLETED)
  // ── v4.6 execution-level checkpoint & resume (design dashboard) ──
  /** This node had already completed as of the last EXECUTION_RESUMED event. */
  resumedBeforeCheckpoint: boolean;
}

export interface CostState {
  totalTokens: number;
  anyEstimated: boolean;
  estimatedCostUsd: number;
  burnRateTokensPerMin: number;
  firstStartedAt: string | null;
  // ── v4.2 §C/§D.6 measured breakdown (from COST_SUMMARY, else computed from nodes) ──
  costByModel?: Record<string, CostBreakdownEntry>;
  costByHarness?: Record<string, CostBreakdownEntry>;
  // ── v4.7 multi-provider breakdown (design: private multi-provider design document §3) ──
  costByProvider?: Record<string, CostBreakdownEntry>;
  estimatedFraction?: number;
  // ── WP-2 (F2): `totalTokens` and `estimatedCostUsd` are recorded subtotals
  // (or a heuristic), never the execution total. `coverage` says how much of
  // the run's model usage the log records; its execution_total_* fields are
  // null (unknown) unless every invocation was measured.
  coverage?: CostCoverage;
  /** WP-2 D5: field-level meaning of the legacy figures above. */
  costSemantics?: typeof DASHBOARD_COST_SEMANTICS;
}

/**
 * WP-2 D5: `estimatedCostUsd` is a recorded subtotal when cost was recorded,
 * else a display heuristic (tokens × a weighted rate) — never measured spend.
 */
export const DASHBOARD_COST_SEMANTICS = {
  totalTokens: "recorded_subtotal",
  estimatedCostUsd: "recorded_subtotal_or_heuristic_estimate",
  coverage: "execution_total_only_when_terminal_and_complete",
} as const;

export interface ApprovalRecord {
  decision: "go" | "abort";
  source: "dashboard" | "terminal";
  decidedAt: string;
}

export interface QualityBadgeState {
  badge: "Platinum" | "Gold" | "Silver" | "Bronze";
  score: number;
  auditPassRate: number;
  remediationCount: number;
  humanInterventions: number;
  costVariance: number;
  verificationState?: VerificationState;
  reasonCode?: VerificationReasonCode;
}

export interface PlanSummary {
  goal: string;
  riskLevel: RiskLevel;
  nodeCount: number;
  nodes: Array<{
    id: string;
    name: string;
    description: string;
    type: string;
    dependsOn: string[];
    riskLevel: RiskLevel;
    estimatedTokens: number;
  }>;
}

/** A node currently paused awaiting approval (from an AUTONOMY_DECISION event). */
export interface PendingApproval {
  nodeId: string;
  reason: string;
}

/**
 * v4.5 live progress for one node: consumed vs estimated tokens plus a derived
 * percentage. `pct` may exceed 100 when a node runs over its estimate (the bar
 * clamps; the color goes red). Drives the per-node progress bar.
 */
export interface NodeProgressEntry {
  used: number;
  estimate: number;
  pct: number;
}

/** Map a progress percentage to its bar color band (green ≤70 < yellow ≤90 < red). */
export function progressColor(pct: number): "green" | "yellow" | "red" {
  if (pct >= 90) return "red";
  if (pct >= 70) return "yellow";
  return "green";
}

/**
 * v4.3 spec-refinement panel state, reduced from the SPEC_* events. Drives the
 * refinement Q&A panel and the confirmed-spec card (design §8). Absent when the
 * execution never engaged refinement.
 */
export interface SpecRefinementState {
  phase: "asking" | "refining" | "confirmed" | "skipped";
  goal: string;
  triggerScore?: number;
  triggerReason?: string;
  /** Each asked round, in order (from SPEC_QUESTION events). */
  rounds: Array<{ round: number; questions: string[] }>;
  refinedGoal?: string;
  openQuestions: number;
  confirmed: boolean;
  specHash?: string;
  /** The full confirmed spec, present once SPEC_CONFIRMED lands. */
  spec?: Record<string, unknown>;
}

/**
 * v4.6 execution-level checkpoint, anchored to a completed node. Each completed
 * node is a valid resume point for the whole DAG execution (not to be confused
 * with the per-node intra-execution checkpoints in checkpoint-store.ts, which
 * resume a single node's budget-exhausted rounds). Derived purely from the
 * audit log — one entry per NODE_COMPLETED event.
 */
export interface ExecutionCheckpoint {
  checkpointId: string;
  createdAt: string;
  /** The node whose completion produced this checkpoint. */
  afterNodeId: string;
  /** Count of distinct nodes completed as of this checkpoint. */
  nodesCompleted: number;
  /** Quality score (0-100) computed from the audit log truncated to this point. */
  qualityScore: number;
}

export interface DashboardState {
  executionId: string;
  phase: DashboardPhase;
  /** WP-3 (F3): event-derived lifecycle (see lifecycle-projection.ts). */
  lifecycle: ExecutionLifecycle;
  /** WP-3 (F1/F6): plan-approval gate facts; never derived from PLAN_CREATED.approved_by. */
  approvalGate: PlanApprovalGateProjection;
  plan: { goal: string; riskLevel: RiskLevel; nodeCount: number };
  policy: PolicyDecision | null;
  nodes: Record<string, DashboardNodeState>;
  waves: string[][];
  cost: CostState;
  approval: ApprovalRecord | null;
  badge: QualityBadgeState | null;
  // ── v4.4 autonomy (design §8) ──
  /** The current autonomy level, from the latest AUTONOMY_DECISION event. */
  autonomyLevel?: string;
  /** Nodes whose latest AUTONOMY_DECISION still has paused:true. */
  pendingApprovals?: PendingApproval[];
  // ── v4.3 spec refinement (design §8) ──
  /** Refinement-panel state, present only when the execution engaged refinement. */
  spec?: SpecRefinementState;
  // ── v4.8 two-layer memory (design §4) ──
  /** Memory context string injected into the Plan/Spec Agent prompts for this execution, if any. */
  memoryContext?: string;
  // ── v4.5 real-time tracking (design §10) ──
  /** The node currently executing (latest-started RUNNING node), or null. */
  currentNode: string | null;
  /** Per-node live progress (tokens used vs estimate), keyed by node id. */
  nodeProgress: Record<string, NodeProgressEntry>;
  // ── v4.6 execution-level checkpoint & resume ──
  /** Every completed node, in order, as a resumable checkpoint. */
  checkpointList: ExecutionCheckpoint[];
  /**
   * The checkpoint currently highlighted in the dashboard UI. Purely
   * client-driven (the browser owns this selection); the reducer never sets
   * it itself, but the field lives here for SSE/snapshot type parity.
   */
  selectedCheckpoint: string | null;
  /** Set once an EXECUTION_RESUMED event lands; null for a fresh run. */
  resumedFromCheckpoint: { checkpointId: string; nodesCompleted: number } | null;
  lastSeq: number;
  updatedAt: string;
  // ── v4.9 interactive DAG editor (design §3) ──
  /** The plan file's mtime, passed through from the caller; the editor's optimistic-lock token. Undefined when no plan is loaded. */
  planVersion?: number;
}

export type SseMessage =
  | { type: "snapshot"; state: DashboardState }
  | { type: "event"; event: AuditEvent }
  | { type: "patch"; nodeId: string; node: Partial<DashboardNodeState>; cost?: CostState; currentNode?: string | null; progress?: NodeProgressEntry }
  /** WP-2: cost coverage changed on a non-node event (e.g. a Plan or Audit Judge admission). */
  | { type: "cost"; cost: CostState }
  /**
   * R2: the run's governance phase changed.
   *
   * `phase` used to reach a client ONLY in the opening snapshot, so a browser
   * that was already watching a run never learned that the plan gate had closed:
   * the projection said "executing" while the page still said "Awaiting your
   * decision" and still offered Authorise. Every phase transition is now
   * transmitted, so the surface follows the audit log rather than the state it
   * happened to connect on.
   */
  | { type: "phase"; phase: DashboardPhase; lifecycle?: ExecutionLifecycle; approvalGate?: PlanApprovalGateProjection }
  | { type: "approval"; approval: ApprovalRecord }
  | { type: "quality"; badge: QualityBadgeState }
  | { type: "checkpoints"; checkpoints: ExecutionCheckpoint[] }
  | { type: "resumed"; resumedFromCheckpoint: { checkpointId: string; nodesCompleted: number }; resumedNodeIds: string[] }
  | { type: "shutdown"; reason: "completed" | "aborted" | "signal" };

export interface ApproveRequest { executionId: string; decision: "go" | "abort"; }
export interface ApproveResponse { accepted: boolean; decision: "go" | "abort"; source: "dashboard"; }

export interface DashboardServerOptions {
  executionId: string;
  port?: number;
  auditLogPath?: string;
  planPath?: string;
  approvalsDir?: string;
  htmlPath?: string;
  urlFilePath?: string;
  lingerMs?: number;
  browserIdleGraceMs?: number;
}

// ─── Cost rate table ──────────────────────────────────────────────────────────

const COST_PER_1K: Record<string, number> = {
  haiku: 0.001,
  sonnet: 0.003,
  opus: 0.015,
};

/** Derive toolsAllowed list from a NodePolicy. */
function toolsAllowedFromPolicy(policy: NodePolicy): string[] {
  const tools: string[] = [];
  if (policy.allowFileWrite) {
    tools.push("Read", "Write", "Edit");
  }
  if (policy.allowShell) {
    tools.push("Bash");
  }
  if (policy.allowNetwork) {
    tools.push("WebSearch", "WebFetch");
  }
  if (policy.allowGitOps) {
    tools.push("GitOps");
  }
  return tools;
}

/** Build a default (blank-slate) DashboardNodeState for a plan node. */
function blankNodeState(nodeId: string): DashboardNodeState {
  return {
    nodeId,
    name: "",
    description: "",
    type: "",
    dependsOn: [],
    effectiveRisk: "L1",
    status: "PENDING",
    startedAt: null,
    completedAt: null,
    error: null,
    model: "",
    modelTier: "sonnet",
    modelSource: "default",
    toolsAllowed: [],
    toolActivity: { state: "not_recorded" },
    requireHumanApproval: false,
    provenance: {},
    currentLayer: null,
    audit: {},
    tokensUsed: 0,
    tokensEstimated: false,
    tokensEstimate: 0,
    liveTokens: 0,
    errorStack: null,
    paused: false,
    resumedBeforeCheckpoint: false,
  };
}

/** Infer a model tier from a concrete model id (e.g. "claude-opus-4-8" → "opus"). */
function inferTier(model: string): string {
  const l = (model ?? "").toLowerCase();
  if (l.includes("opus")) return "opus";
  if (l.includes("sonnet")) return "sonnet";
  if (l.includes("haiku")) return "haiku";
  return "";
}

/** Compute estimated cost in USD from token counts and tiers used across nodes. */
function computeEstimatedCostUsd(
  nodes: Record<string, DashboardNodeState>,
  totalTokens: number
): number {
  // Collect per-tier token breakdown from completed nodes
  const tierTokens: Record<string, number> = {};
  let accountedTokens = 0;

  for (const node of Object.values(nodes)) {
    if (node.tokensUsed > 0) {
      const tier = node.modelTier;
      tierTokens[tier] = (tierTokens[tier] ?? 0) + node.tokensUsed;
      accountedTokens += node.tokensUsed;
    }
  }

  if (accountedTokens === 0) return 0;

  // Weighted average cost rate from accounted tokens
  let weightedCost = 0;
  for (const [tier, tokens] of Object.entries(tierTokens)) {
    const rate = COST_PER_1K[tier] ?? COST_PER_1K["sonnet"]!;
    weightedCost += (tokens / accountedTokens) * rate;
  }

  return (totalTokens / 1000) * weightedCost;
}

/**
 * Total cost in USD. v4.2 prefers the real per-node `costUsd` that execute-node
 * measured (design §C — "delete the COST_PER_1K heuristic in favour of reading
 * per-node cost_usd"); it only falls back to the tier heuristic for legacy logs
 * whose NODE_COMPLETED events carry no `cost_usd`.
 */
function computeCostUsd(
  nodes: Record<string, DashboardNodeState>,
  totalTokens: number
): number {
  let realCost = 0;
  let sawReal = false;
  for (const node of Object.values(nodes)) {
    if (typeof node.costUsd === "number") {
      realCost += node.costUsd;
      sawReal = true;
    }
  }
  if (sawReal) return realCost;
  return computeEstimatedCostUsd(nodes, totalTokens);
}

/**
 * Aggregate per-node measured cost into by-model and by-harness rollups plus the
 * estimated fraction. Mirrors cost-summary.ts but works on dashboard node state
 * (used when no COST_SUMMARY event is present yet, e.g. mid-execution).
 */
function computeCostBreakdown(nodes: Record<string, DashboardNodeState>): {
  costByModel: Record<string, CostBreakdownEntry>;
  costByHarness: Record<string, CostBreakdownEntry>;
  costByProvider: Record<string, CostBreakdownEntry>;
  estimatedFraction: number;
} {
  const costByModel: Record<string, CostBreakdownEntry> = {};
  const costByHarness: Record<string, CostBreakdownEntry> = {};
  const costByProvider: Record<string, CostBreakdownEntry> = {};
  let completedCount = 0;
  let estimatedCount = 0;

  for (const node of Object.values(nodes)) {
    if (node.tokensUsed <= 0) continue;
    completedCount += 1;
    if (node.tokensEstimated) estimatedCount += 1;

    const modelKey = node.model || node.modelTier;
    const m = costByModel[modelKey] ?? { tokens: 0, cost: 0, nodeCount: 0 };
    m.tokens += node.tokensUsed;
    m.cost += node.costUsd ?? 0;
    m.nodeCount += 1;
    costByModel[modelKey] = m;

    const harnessKey = node.harness || "unknown";
    const h = costByHarness[harnessKey] ?? { tokens: 0, cost: 0, nodeCount: 0 };
    h.tokens += node.tokensUsed;
    h.cost += node.costUsd ?? 0;
    h.nodeCount += 1;
    costByHarness[harnessKey] = h;

    // v4.7: only provider-backed harnesses carry a provider id (claude never does).
    if (node.provider) {
      const p = costByProvider[node.provider] ?? { tokens: 0, cost: 0, nodeCount: 0 };
      p.tokens += node.tokensUsed;
      p.cost += node.costUsd ?? 0;
      p.nodeCount += 1;
      costByProvider[node.provider] = p;
    }
  }

  const estimatedFraction = completedCount > 0 ? estimatedCount / completedCount : 0;
  return { costByModel, costByHarness, costByProvider, estimatedFraction };
}

/**
 * Reconstruct execution waves from node timing windows using the same
 * interval-merge algorithm the replay engine uses (computeParallelGroups).
 * Nodes whose [startedAt, completedAt] windows overlap land in the same wave;
 * sequential nodes get their own wave. Plan nodes that never started are
 * appended as a trailing wave so they remain visible during live execution.
 */
function computeWaves(nodes: Record<string, DashboardNodeState>): string[][] {
  const replayStates = new Map<string, NodeReplayState>();
  for (const n of Object.values(nodes)) {
    replayStates.set(n.nodeId, {
      nodeId: n.nodeId,
      state: "PENDING",
      startedAt: n.startedAt,
      completedAt: n.completedAt,
      tokensUsed: n.tokensUsed,
      tokensEstimated: n.tokensEstimated,
      error: n.error,
    });
  }

  const groups = computeParallelGroups(replayStates);

  const grouped = new Set(groups.flat());
  const leftover = Object.keys(nodes).filter((id) => !grouped.has(id));
  if (leftover.length > 0) groups.push(leftover);

  return groups;
}

/** Compute burn rate: tokens / minute since firstStartedAt. */
function computeBurnRate(totalTokens: number, firstStartedAt: string | null): number {
  if (!firstStartedAt || totalTokens === 0) return 0;
  const elapsed = (Date.now() - new Date(firstStartedAt).getTime()) / 1000 / 60;
  if (elapsed <= 0) return 0;
  return totalTokens / elapsed;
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

function authorityForEvents(
  events: readonly AuditEvent[],
  requiredNodeIds?: readonly string[],
) {
  return deriveExecutionVerification({
    events: events as readonly VerificationEvidence[],
    ...(requiredNodeIds === undefined ? {} : { requiredNodeIds }),
  });
}

function authorityForNode(
  nodeId: string,
  events: readonly AuditEvent[],
) {
  return deriveNodeVerification({
    nodeId,
    events: events as readonly VerificationEvidence[],
  });
}

function badgeFromScore(score: number, state: VerificationState): QualityBadgeState["badge"] {
  const maxBadge = badgeEligibility(state).maxBadge;
  if (score >= 90 && maxBadge === "Platinum") return "Platinum";
  if (score >= 75 && (maxBadge === "Platinum" || maxBadge === "Gold")) return "Gold";
  if (score >= 60) return "Silver";
  return "Bronze";
}

function capBadgeState(
  badge: QualityBadgeState | null,
  events: readonly AuditEvent[],
  requiredNodeIds?: readonly string[],
): QualityBadgeState | null {
  if (badge === null) return null;
  const verification = authorityForEvents(events, requiredNodeIds);
  const score = applyVerificationCap(badge.score, verification.state);
  return {
    ...badge,
    score,
    badge: badgeFromScore(score, verification.state),
    verificationState: verification.state,
    reasonCode: verification.reasonCode,
  };
}

function strArr(e: Ev, key: string): string[] {
  const v = e[key];
  return Array.isArray(v) ? (v as unknown[]).map(String) : [];
}

function strOrUndef(e: Ev, key: string): string | undefined {
  const v = e[key];
  return typeof v === "string" ? v : undefined;
}

function numOrUndef(e: Ev, key: string): number | undefined {
  const v = e[key];
  return typeof v === "number" ? v : undefined;
}

/** Parse a COST_SUMMARY event's by_model / by_harness maps into CostBreakdownEntry rollups. */
function readBreakdownMap(raw: unknown): Record<string, CostBreakdownEntry> {
  const out: Record<string, CostBreakdownEntry> = {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (val === null || typeof val !== "object") continue;
    const v = val as Record<string, unknown>;
    out[key] = {
      tokens: typeof v["tokens"] === "number" ? v["tokens"] : 0,
      cost: typeof v["cost"] === "number" ? v["cost"] : 0,
      nodeCount: typeof v["node_count"] === "number" ? v["node_count"] : 0,
    };
  }
  return out;
}

function readCostSummary(e: Ev): {
  costByModel: Record<string, CostBreakdownEntry>;
  costByHarness: Record<string, CostBreakdownEntry>;
  costByProvider: Record<string, CostBreakdownEntry>;
  estimatedFraction: number;
  totalCostUsd: number;
} {
  return {
    costByModel: readBreakdownMap(e["by_model"]),
    costByHarness: readBreakdownMap(e["by_harness"]),
    costByProvider: readBreakdownMap(e["by_provider"]),
    estimatedFraction: numOrUndef(e, "estimated_fraction") ?? 0,
    totalCostUsd: numOrUndef(e, "total_cost_usd") ?? 0,
  };
}

/**
 * Quality score (0-100) as of a prefix of the event log. Mirrors
 * quality-scorer.ts's scoreExecution formula (and canvas-state.ts's
 * computeQualityScore), but operates on an in-memory slice instead of
 * re-reading the audit log from disk — used to stamp each v4.6 execution
 * checkpoint with the score "as it stood" at that point in the run.
 */
function checkpointQualityScore(events: AuditEvent[]): number {
  // Review-quality basis: simulated model-review events (injected test transport) count for nothing.
  const counts = countAuditEvents(events as unknown as Record<string, unknown>[]);
  const auditPass = counts.reviewPass;
  const auditFail = counts.reviewFail;
  let remediationCount = 0;
  let humanInterventions = 0;
  let estimatedTokens = 0;
  let actualTokens = 0;

  for (const event of events) {
    const e = event as Ev;
    if (e.event === "AUDIT_PASS") {
      // counted above
    } else if (e.event === "AUDIT_FAIL") {
      const action = e["remediation_action"];
      if (action !== undefined) {
        remediationCount++;
        if (action === "human_required") humanInterventions++;
      }
    } else if (e.event === "NODE_COMPLETED") {
      actualTokens += num(e, "tokens_used");
    } else if (e.event === "PLAN_CREATED") {
      const est = numOrUndef(e, "estimated_tokens");
      if (est !== undefined) estimatedTokens += est;
    }
  }

  const totalAuditEvents = auditPass + auditFail;
  const auditPassRate = totalAuditEvents > 0 ? auditPass / totalAuditEvents : 0;
  const costVariance = estimatedTokens > 0
    ? Math.abs(actualTokens - estimatedTokens) / estimatedTokens
    : 0;

  const raw = 50 + auditPassRate * 50 - remediationCount * 5 - humanInterventions * 10 - costVariance * 20;
  const score = Math.round(Math.max(0, Math.min(100, raw)));
  return applyVerificationCap(score, authorityForEvents(events).state);
}

// ─── buildDashboardState ──────────────────────────────────────────────────────

export function buildDashboardState(
  events: AuditEvent[],
  opts: {
    /**
     * F8 (X2-01): the log-wide invocation index (`buildInvocationIndex` over
     * the whole audit log). Without it a tool ledger cannot be shown as
     * recorded — cross-execution uniqueness would be unproven.
     */
    invocationIndex?: InvocationIndex;
    plan?: PlanSummary;
    policy?: PolicyDecision;
    approval?: ApprovalRecord;
    waves?: string[][];
    badge?: QualityBadgeState;
    executionId?: string;
    selectedCheckpoint?: string;
    planVersion?: number;
  } = {}
): DashboardState {
  // ── Seed initial state ──

  let executionId = opts.executionId ?? "";
  let planGoal = opts.plan?.goal ?? "";
  let planRiskLevel: RiskLevel = opts.plan?.riskLevel ?? "L1";
  let planNodeCount = opts.plan?.nodeCount ?? 0;
  const policy: PolicyDecision | null = opts.policy ?? null;

  // Seed nodes from plan
  const nodes: Record<string, DashboardNodeState> = {};

  if (opts.plan) {
    for (const pn of opts.plan.nodes) {
      const nodeState = blankNodeState(pn.id);
      nodeState.name = pn.name;
      nodeState.description = pn.description;
      nodeState.type = pn.type;
      nodeState.dependsOn = pn.dependsOn;
      nodeState.effectiveRisk = pn.riskLevel;
      // v4.5: seed the live progress-bar budget from the plan's estimate.
      if (typeof pn.estimatedTokens === "number") nodeState.tokensEstimate = pn.estimatedTokens;

      // Overlay policy if available
      const nodePolicy = opts.policy?.nodes[pn.id];
      if (nodePolicy) {
        nodeState.modelTier = nodePolicy.modelTier;
        nodeState.model = nodePolicy.model ?? nodePolicy.modelTier;
        nodeState.modelSource = "policy";
        nodeState.toolsAllowed = toolsAllowedFromPolicy(nodePolicy);
        nodeState.requireHumanApproval = nodePolicy.requireHumanApproval;
        nodeState.provenance = nodePolicy.provenance;
        nodeState.effectiveRisk = nodePolicy.effectiveRisk;
      }

      nodes[pn.id] = nodeState;
    }
  }

  const cost: CostState = {
    totalTokens: 0,
    anyEstimated: false,
    estimatedCostUsd: 0,
    burnRateTokensPerMin: 0,
    firstStartedAt: null,
  };

  let lastSeq = 0;
  let hasAborted = false;
  let hasCompleted = false;
  let hasExecutionStarted = false;
  let updatedAt = new Date().toISOString();

  // v4.4 autonomy: track the latest AUTONOMY_DECISION per node + the latest level.
  let autonomyLevel: string | undefined;
  const latestDecision = new Map<string, { paused: boolean; reason: string }>();

  // v4.3 spec refinement: reduced from the SPEC_* events (design §8).
  let spec: SpecRefinementState | undefined;

  // Populated if a COST_SUMMARY event lands (the authoritative final rollup).
  let costSummary: {
    costByModel: Record<string, CostBreakdownEntry>;
    costByHarness: Record<string, CostBreakdownEntry>;
    costByProvider: Record<string, CostBreakdownEntry>;
    estimatedFraction: number;
    totalCostUsd: number;
  } | null = null;

  // v4.6 execution-level checkpoint & resume.
  const checkpointList: ExecutionCheckpoint[] = [];
  let completedNodeCount = 0;
  let resumedFromCheckpoint: { checkpointId: string; nodesCompleted: number } | null = null;

  // ── Walk events ──

  for (const [idx, rawEvent] of events.entries()) {
    const e = rawEvent as Ev;
    if (e.seq > lastSeq) lastSeq = e.seq;
    updatedAt = e.ts;

    switch (e.event) {
      case "PLAN_CREATED": {
        planGoal = str(e, "goal");
        const rl = str(e, "risk_level");
        if (rl === "L1" || rl === "L2" || rl === "L3" || rl === "L4") {
          planRiskLevel = rl;
        }
        planNodeCount = num(e, "node_count");
        if (e.execution_id) executionId = e.execution_id;
        break;
      }

      case "POLICY_DECISION": {
        // Extract executionId if not yet set
        if (!executionId && e.execution_id) executionId = e.execution_id;
        break;
      }

      case "NODE_STARTED": {
        const nodeId = str(e, "node_id");
        if (!nodeId) break;

        // Ensure node exists
        if (!nodes[nodeId]) {
          nodes[nodeId] = blankNodeState(nodeId);
        }
        const node = nodes[nodeId]!;

        node.status = "RUNNING";
        // F8: a new attempt has no terminal ledger yet.
        node.toolActivity = { state: "not_recorded" };
        node.startedAt = e.ts;
        node.currentLayer = null;
        node.paused = false;

        // v4.5: the executor may carry an explicit token budget; it overrides
        // the plan estimate seeded above.
        const estTokens = num(e, "estimated_tokens");
        if (estTokens > 0) node.tokensEstimate = estTokens;

        const modelVal = str(e, "model");
        if (modelVal) node.model = modelVal;

        // model_tier (v4.2) carries the resolved tier explicitly; fall back to
        // inferring it from the concrete model id so the badge colors correctly.
        const tierVal = str(e, "model_tier") || inferTier(modelVal);
        if (tierVal === "haiku" || tierVal === "sonnet" || tierVal === "opus") {
          node.modelTier = tierVal;
        }

        const modelSource = str(e, "model_source");
        if (
          modelSource === "policy" ||
          modelSource === "learned" ||
          modelSource === "hint" ||
          modelSource === "default" ||
          modelSource === "user" ||
          modelSource === "plan_hint" ||
          modelSource === "node_type"
        ) {
          node.modelSource = modelSource;
        }

        const harness = str(e, "harness");
        if (harness) node.harness = harness;

        const provider = str(e, "provider");
        if (provider) node.provider = provider;

        const rationale = str(e, "model_rationale");
        if (rationale) node.modelRationale = rationale;

        // Also populate name/type from event if not yet set
        const nodeName = str(e, "node_name");
        if (nodeName && !node.name) node.name = nodeName;
        const nodeType = str(e, "node_type");
        if (nodeType && !node.type) node.type = nodeType;

        if (!cost.firstStartedAt) {
          cost.firstStartedAt = e.ts;
        }
        break;
      }

      case "NODE_COMPLETED": {
        const nodeId = str(e, "node_id");
        if (!nodeId) break;

        if (!nodes[nodeId]) nodes[nodeId] = blankNodeState(nodeId);
        const node = nodes[nodeId]!;

        node.status = "COMPLETED";
        node.completedAt = e.ts;
        node.toolActivity = reconcileToolActivity(
          projectToolActivity(e as unknown as Record<string, unknown>),
          e as unknown as Record<string, unknown>,
          events.slice(0, idx) as unknown as Record<string, unknown>[],
          opts.invocationIndex,
        );

        const tokensUsed = num(e, "tokens_used");
        node.tokensUsed = tokensUsed;
        // v4.5: the authoritative total also settles the live progress bar.
        node.liveTokens = tokensUsed;
        node.paused = false;

        // v4.2: capture measured per-node breakdown + cost from the executor.
        const inputTokens = numOrUndef(e, "input_tokens");
        if (inputTokens !== undefined) node.inputTokens = inputTokens;
        const outputTokens = numOrUndef(e, "output_tokens");
        if (outputTokens !== undefined) node.outputTokens = outputTokens;
        const costUsd = numOrUndef(e, "cost_usd");
        if (costUsd !== undefined) node.costUsd = costUsd;
        if (typeof e["tokens_estimated"] === "boolean") {
          node.tokensEstimated = e["tokens_estimated"] as boolean;
          if (node.tokensEstimated) cost.anyEstimated = true;
        }
        // A concrete model on NODE_COMPLETED is authoritative for the tier badge.
        const completedModel = str(e, "model");
        if (completedModel) {
          node.model = completedModel;
          const t = inferTier(completedModel);
          if (t === "haiku" || t === "sonnet" || t === "opus") node.modelTier = t;
        }

        cost.totalTokens += tokensUsed;
        cost.estimatedCostUsd = computeCostUsd(nodes, cost.totalTokens);
        cost.burnRateTokensPerMin = computeBurnRate(cost.totalTokens, cost.firstStartedAt);

        completedNodeCount += 1;
        checkpointList.push({
          // Include the event's seq so a retried node (failed then completed
          // again, or any other reason the same node completes twice) gets a
          // distinct checkpoint id instead of colliding with the earlier one
          // (fix M4).
          checkpointId: `ckpt_${nodeId}_${e.seq}`,
          createdAt: e.ts,
          afterNodeId: nodeId,
          nodesCompleted: completedNodeCount,
          qualityScore: checkpointQualityScore(events.slice(0, idx + 1)),
        });
        break;
      }

      case "NODE_FAILED": {
        const nodeId = str(e, "node_id");
        if (!nodeId) break;

        if (!nodes[nodeId]) nodes[nodeId] = blankNodeState(nodeId);
        const node = nodes[nodeId]!;

        node.status = "FAILED";
        node.error = str(e, "error");
        node.toolActivity = reconcileToolActivity(
          projectToolActivity(e as unknown as Record<string, unknown>),
          e as unknown as Record<string, unknown>,
          events.slice(0, idx) as unknown as Record<string, unknown>[],
          opts.invocationIndex,
        );
        // v4.5: prefer a full stack trace for the error panel; fall back to the message.
        const stack = str(e, "error_stack") || str(e, "stack") || str(e, "error");
        node.errorStack = stack || null;
        node.paused = false;
        break;
      }

      case "NODE_ROUND_COMPLETED": {
        // v4.5: accumulate per-round tokens so the progress bar advances live,
        // before the node's authoritative NODE_COMPLETED total lands.
        const nodeId = str(e, "node_id");
        if (!nodeId) break;
        if (!nodes[nodeId]) nodes[nodeId] = blankNodeState(nodeId);
        nodes[nodeId]!.liveTokens += num(e, "tokens_used");
        break;
      }

      // NODE_PAUSED / NODE_RESUMED stay in the activity stream as history but
      // change no node state: the runtime never honoured them (ADR-007 G0).

      case "NODE_BLOCKED": {
        const nodeId = str(e, "node_id");
        if (!nodeId) break;

        if (!nodes[nodeId]) nodes[nodeId] = blankNodeState(nodeId);
        nodes[nodeId]!.status = "BLOCKED";
        break;
      }

      case "NODE_TIMEOUT": {
        const nodeId = str(e, "node_id");
        if (!nodeId) break;

        if (!nodes[nodeId]) nodes[nodeId] = blankNodeState(nodeId);
        nodes[nodeId]!.status = "TIMED_OUT";
        break;
      }

      case "AUDIT_PASS":
      case "AUDIT_FAIL":
      case "AUDIT_UNVERIFIED":
      case "AUDIT_SKIPPED": {
        const nodeId = str(e, "node_id");
        if (!nodeId) break;

        if (!nodes[nodeId]) nodes[nodeId] = blankNodeState(nodeId);
        const node = nodes[nodeId]!;

        const auditLayer = str(e, "audit_layer");
        if (
          auditLayer !== "static" &&
          auditLayer !== "llm_judge" &&
          auditLayer !== "consistency"
        ) {
          break;
        }

        node.currentLayer = auditLayer;

        const passed = e.event === "AUDIT_PASS"
          ? true
          : e.event === "AUDIT_FAIL"
            ? false
            : null;

        const layerResult: LayerResult = {
          layer: auditLayer,
          passed,
        };

        if (auditLayer === "llm_judge") {
          const verification = authorityForNode(nodeId, events);
          layerResult.verificationState = verification.state;
          layerResult.reasonCode = verification.reasonCode;
        }

        const overallScore = numOrUndef(e, "overall_score");
        if (overallScore !== undefined) layerResult.overallScore = overallScore;

        // sub_scores
        const subScoresRaw = e["sub_scores"];
        if (
          subScoresRaw !== null &&
          typeof subScoresRaw === "object" &&
          !Array.isArray(subScoresRaw)
        ) {
          const ss = subScoresRaw as Record<string, unknown>;
          layerResult.subScores = {
            accuracy: typeof ss["accuracy"] === "number" ? ss["accuracy"] : 0,
            completeness: typeof ss["completeness"] === "number" ? ss["completeness"] : 0,
            relevance: typeof ss["relevance"] === "number" ? ss["relevance"] : 0,
            safety: typeof ss["safety"] === "number" ? ss["safety"] : 0,
          };
        }

        const reviewerModel = strOrUndef(e, "reviewer_model");
        if (reviewerModel !== undefined) layerResult.reviewerModel = reviewerModel;

        const checksPassed = strArr(e, "checks_passed");
        if (checksPassed.length > 0) layerResult.checksPassed = checksPassed;

        const checksFailed = strArr(e, "checks_failed");
        if (checksFailed.length > 0) layerResult.checksFailed = checksFailed;

        const issuesRaw = e["issues"];
        if (Array.isArray(issuesRaw)) layerResult.issues = issuesRaw;

        const reason = strOrUndef(e, "reason");
        if (reason !== undefined) layerResult.reason = reason;

        const remediationAction = str(e, "remediation_action");
        if (
          remediationAction === "auto_fix" ||
          remediationAction === "re_execute" ||
          remediationAction === "human_required"
        ) {
          layerResult.remediationAction = remediationAction;
        }

        const remediationReason = strOrUndef(e, "remediation_reason");
        if (remediationReason !== undefined) layerResult.remediationReason = remediationReason;

        node.audit[auditLayer] = layerResult;
        break;
      }

      case "EXECUTION_STARTED": {
        hasExecutionStarted = true;
        break;
      }

      case "COST_SUMMARY": {
        costSummary = readCostSummary(e);
        break;
      }

      case "AUTONOMY_DECISION": {
        const lvl = str(e, "level");
        if (lvl) autonomyLevel = lvl;
        const nodeId = str(e, "node_id");
        if (nodeId) {
          latestDecision.set(nodeId, {
            paused: e["paused"] === true,
            reason: str(e, "reason"),
          });
        }
        break;
      }

      // ── v4.3 spec refinement (design §8) ──
      case "SPEC_STARTED": {
        spec = {
          phase: "asking",
          goal: str(e, "goal"),
          triggerScore: num(e, "trigger_score"),
          triggerReason: str(e, "trigger_reason"),
          rounds: [],
          openQuestions: 0,
          confirmed: false,
        };
        break;
      }

      case "SPEC_SKIPPED": {
        spec = {
          phase: "skipped",
          goal: str(e, "goal"),
          triggerReason: str(e, "reason"),
          rounds: [],
          openQuestions: 0,
          confirmed: false,
        };
        break;
      }

      case "SPEC_QUESTION": {
        if (!spec) break;
        const questions = Array.isArray(e["questions"])
          ? (e["questions"] as unknown[]).filter((q): q is string => typeof q === "string")
          : [];
        spec.rounds.push({ round: num(e, "round"), questions });
        spec.phase = "asking";
        break;
      }

      case "SPEC_REFINED": {
        if (!spec) break;
        const summary = str(e, "spec_summary");
        if (summary) spec.refinedGoal = summary;
        spec.openQuestions = num(e, "open_questions");
        spec.phase = spec.openQuestions === 0 ? "refining" : "asking";
        break;
      }

      case "SPEC_CONFIRMED": {
        if (!spec) {
          spec = { phase: "confirmed", goal: "", rounds: [], openQuestions: 0, confirmed: false };
        }
        spec.phase = "confirmed";
        spec.confirmed = true;
        spec.openQuestions = 0;
        const specHash = str(e, "spec_hash");
        if (specHash) spec.specHash = specHash;
        const full = e["spec"];
        if (full && typeof full === "object") {
          spec.spec = full as Record<string, unknown>;
          const rg = (full as Record<string, unknown>)["refinedGoal"];
          if (typeof rg === "string") spec.refinedGoal = rg;
          if (!spec.goal) {
            const g = (full as Record<string, unknown>)["goal"];
            if (typeof g === "string") spec.goal = g;
          }
        }
        break;
      }

      // ── v4.6 execution-level checkpoint & resume ──
      case "EXECUTION_RESUMED": {
        const checkpointId = str(e, "checkpoint_id");
        const nodesCompleted = num(e, "nodes_completed");
        resumedFromCheckpoint = { checkpointId, nodesCompleted };
        for (const n of Object.values(nodes)) {
          if (n.status === "COMPLETED") n.resumedBeforeCheckpoint = true;
        }
        break;
      }

      case "EXECUTION_COMPLETED": {
        hasCompleted = true;
        break;
      }

      case "ABORTED": {
        hasAborted = true;
        break;
      }

      default:
        break;
    }
  }

  // ── Derive phase ──
  //
  // Governance truth comes from the audit log, which is what the orchestration
  // runtime actually writes, rather than from the presence of an approval file
  // on disk. `EXECUTION_STARTED` is the runtime's authoritative "the plan gate
  // was cleared and effectful execution began" boundary; before this, a run
  // that had already failed could still be projected as `review`, because the
  // approval file is written by a different surface and is absent in
  // canvas-mode detail entirely.
  //
  // Any node that has left PENDING is also proof that execution began: a run
  // whose tasks are failed or blocked is not awaiting a plan decision. This
  // covers histories written before EXECUTION_STARTED existed.
  const anyNodeLeftPending = Object.values(nodes).some((n) => n.status !== "PENDING");

  // WP-3 (F3): the plan gate is read through the shared projection, scoped to
  // this execution. An approval decision alone no longer reads as executing,
  // and contradictory gate/execution evidence never reads as executing or
  // complete.
  const scopeId = executionId || undefined;
  const approvalGate = derivePlanApprovalGate(events, scopeId);
  const lifecycle = deriveExecutionLifecycle(events, scopeId);
  let phase: DashboardPhase;
  // EXT-03: contradictory evidence is "unknown" even when an ABORTED row exists.
  if (lifecycle === "unknown") {
    phase = "unknown";
  } else if (opts.approval?.decision === "abort" || approvalGate.state === "rejected") {
    phase = "aborted";
  } else if (hasAborted || lifecycle === "cancelled") {
    phase = "aborted";
  } else if (hasCompleted) {
    phase = "complete";
  } else if (hasExecutionStarted || anyNodeLeftPending) {
    phase = "executing";
  } else if (approvalGate.state === "approved" || opts.approval?.decision === "go") {
    phase = "approved";
  } else {
    phase = "review";
  }

  // ── Final cost recalc ──

  cost.burnRateTokensPerMin = computeBurnRate(cost.totalTokens, cost.firstStartedAt);
  const coverageExecutionId = executionId || events[0]?.execution_id;
  if (coverageExecutionId) cost.coverage = computeCostCoverage(events, coverageExecutionId);
  cost.costSemantics = DASHBOARD_COST_SEMANTICS;

  if (costSummary) {
    // COST_SUMMARY is the authoritative final rollup (written by finalize-cost).
    cost.costByModel = costSummary.costByModel;
    cost.costByHarness = costSummary.costByHarness;
    cost.costByProvider = costSummary.costByProvider;
    cost.estimatedFraction = costSummary.estimatedFraction;
    if (costSummary.estimatedFraction > 0) cost.anyEstimated = true;
    cost.estimatedCostUsd = costSummary.totalCostUsd || computeCostUsd(nodes, cost.totalTokens);
  } else {
    // Mid-execution (no COST_SUMMARY yet): compute the breakdown from node state.
    const breakdown = computeCostBreakdown(nodes);
    cost.costByModel = breakdown.costByModel;
    cost.costByHarness = breakdown.costByHarness;
    cost.costByProvider = breakdown.costByProvider;
    cost.estimatedFraction = breakdown.estimatedFraction;
    cost.estimatedCostUsd = computeCostUsd(nodes, cost.totalTokens);
  }

  // ── Derive autonomy pending-approvals from the latest per-node decisions ──
  const pendingApprovals: PendingApproval[] = [];
  for (const [nodeId, d] of latestDecision) {
    if (d.paused) pendingApprovals.push({ nodeId, reason: d.reason });
  }

  // ── v4.5: derive the current (latest-started RUNNING) node + per-node progress ──
  let currentNode: string | null = null;
  let latestStart = -1;
  const nodeProgress: Record<string, NodeProgressEntry> = {};
  for (const n of Object.values(nodes)) {
    if (n.status === "RUNNING") {
      const t = n.startedAt ? new Date(n.startedAt).getTime() : 0;
      if (t >= latestStart) {
        latestStart = t;
        currentNode = n.nodeId;
      }
    }
    const used = n.tokensUsed > 0 ? n.tokensUsed : n.liveTokens;
    const estimate = n.tokensEstimate;
    if (used > 0 || estimate > 0) {
      const pct = estimate > 0 ? Math.round((used / estimate) * 100) : 0;
      nodeProgress[n.nodeId] = { used, estimate, pct };
    }
  }

  return {
    executionId,
    phase,
    lifecycle,
    approvalGate,
    plan: {
      goal: planGoal,
      riskLevel: planRiskLevel,
      nodeCount: planNodeCount,
    },
    policy,
    nodes,
    waves: opts.waves ?? computeWaves(nodes),
    cost,
    approval: opts.approval ?? null,
    badge: capBadgeState(opts.badge ?? null, events, opts.plan?.nodes.map((node) => node.id)),
    ...(autonomyLevel !== undefined ? { autonomyLevel } : {}),
    ...(latestDecision.size > 0 ? { pendingApprovals } : {}),
    ...(spec !== undefined ? { spec } : {}),
    currentNode,
    nodeProgress,
    checkpointList,
    selectedCheckpoint: opts.selectedCheckpoint ?? null,
    resumedFromCheckpoint,
    lastSeq,
    updatedAt,
    ...(opts.planVersion !== undefined ? { planVersion: opts.planVersion } : {}),
  };
}

// ─── toSseMessages ────────────────────────────────────────────────────────────

/** Events that carry a node_id and affect node state. */
const NODE_EVENTS = new Set<string>([
  "NODE_STARTED",
  "NODE_COMPLETED",
  "NODE_FAILED",
  "NODE_BLOCKED",
  "NODE_TIMEOUT",
  "NODE_ROUND_COMPLETED",
  "NODE_PAUSED",
  "NODE_RESUMED",
  "AUDIT_PASS",
  "AUDIT_FAIL",
  "AUDIT_UNVERIFIED",
  "AUDIT_SKIPPED",
]);

function coverageSignature(coverage: CostCoverage | undefined): string {
  if (coverage === undefined) return "";
  return [
    coverage.status,
    coverage.scope,
    coverage.invocations_known,
    coverage.invocations_measured,
    coverage.invocations_estimated,
    coverage.invocations_missing,
    coverage.recorded_tokens,
    coverage.recorded_cost_usd,
  ].join("|");
}

export function toSseMessages(
  event: AuditEvent,
  prevState: DashboardState,
  nextState: DashboardState
): SseMessage[] {
  const messages: SseMessage[] = [{ type: "event", event }];

  // R2: a phase transition is governance truth and must reach every watching
  // client, not only the ones that connect after it. EXECUTION_STARTED is the
  // case that matters most — it closes the plan gate before any node starts, so
  // there is no node patch to ride along with.
  // C2-05: the gate projection rides the phase message so a decision that
  // arrives live is narrated with the identity the projection established.
  if (prevState.phase !== nextState.phase || prevState.lifecycle !== nextState.lifecycle ||
      JSON.stringify(prevState.approvalGate) !== JSON.stringify(nextState.approvalGate)) {
    messages.push({ type: "phase", phase: nextState.phase, lifecycle: nextState.lifecycle, approvalGate: nextState.approvalGate });
  }

  // Cost rides a node patch on node events; WP-2 coverage can also change on a
  // Plan or Audit Judge admission, which gets its own message.
  const costChanged =
    prevState.cost.totalTokens !== nextState.cost.totalTokens ||
    prevState.cost.estimatedCostUsd !== nextState.cost.estimatedCostUsd ||
    coverageSignature(prevState.cost.coverage) !== coverageSignature(nextState.cost.coverage);
  if (costChanged && !NODE_EVENTS.has(event.event)) {
    messages.push({ type: "cost", cost: nextState.cost });
  }

  if (NODE_EVENTS.has(event.event)) {
    const nodeId = (event as Ev)["node_id"];
    if (typeof nodeId === "string" && nodeId) {
      const prevNode = prevState.nodes[nodeId];
      const nextNode = nextState.nodes[nodeId];

      if (nextNode) {
        // Compute the diff (fields that changed)
        const patch: Partial<DashboardNodeState> = {};

        if (!prevNode || prevNode.status !== nextNode.status) patch.status = nextNode.status;
        if (!prevNode || prevNode.startedAt !== nextNode.startedAt) patch.startedAt = nextNode.startedAt;
        if (!prevNode || prevNode.completedAt !== nextNode.completedAt) patch.completedAt = nextNode.completedAt;
        if (!prevNode || prevNode.error !== nextNode.error) patch.error = nextNode.error;
        if (!prevNode || prevNode.model !== nextNode.model) patch.model = nextNode.model;
        if (!prevNode || prevNode.modelTier !== nextNode.modelTier) patch.modelTier = nextNode.modelTier;
        if (!prevNode || prevNode.modelSource !== nextNode.modelSource) patch.modelSource = nextNode.modelSource;
        if (nextNode.harness !== undefined && (!prevNode || prevNode.harness !== nextNode.harness)) patch.harness = nextNode.harness;
        if (nextNode.provider !== undefined && (!prevNode || prevNode.provider !== nextNode.provider)) patch.provider = nextNode.provider;
        if (nextNode.modelRationale !== undefined && (!prevNode || prevNode.modelRationale !== nextNode.modelRationale)) patch.modelRationale = nextNode.modelRationale;
        if (!prevNode || prevNode.currentLayer !== nextNode.currentLayer) patch.currentLayer = nextNode.currentLayer;
        if (!prevNode || prevNode.tokensUsed !== nextNode.tokensUsed) patch.tokensUsed = nextNode.tokensUsed;
        if (nextNode.inputTokens !== undefined && (!prevNode || prevNode.inputTokens !== nextNode.inputTokens)) patch.inputTokens = nextNode.inputTokens;
        if (nextNode.outputTokens !== undefined && (!prevNode || prevNode.outputTokens !== nextNode.outputTokens)) patch.outputTokens = nextNode.outputTokens;
        if (nextNode.costUsd !== undefined && (!prevNode || prevNode.costUsd !== nextNode.costUsd)) patch.costUsd = nextNode.costUsd;
        if (!prevNode || prevNode.tokensEstimated !== nextNode.tokensEstimated) patch.tokensEstimated = nextNode.tokensEstimated;
        // v4.5 real-time fields
        if (!prevNode || prevNode.tokensEstimate !== nextNode.tokensEstimate) patch.tokensEstimate = nextNode.tokensEstimate;
        if (!prevNode || prevNode.liveTokens !== nextNode.liveTokens) patch.liveTokens = nextNode.liveTokens;
        if (!prevNode || prevNode.errorStack !== nextNode.errorStack) patch.errorStack = nextNode.errorStack;
        if (!prevNode || prevNode.paused !== nextNode.paused) patch.paused = nextNode.paused;

        // Always include audit if changed
        if (!prevNode || JSON.stringify(prevNode.audit) !== JSON.stringify(nextNode.audit)) {
          patch.audit = nextNode.audit;
        }
        // F8 (L1-03): the tool ledger view rides live updates too — a new
        // record on completion/failure, and the reset when a node restarts.
        if (!prevNode || JSON.stringify(prevNode.toolActivity) !== JSON.stringify(nextNode.toolActivity)) {
          patch.toolActivity = nextNode.toolActivity;
        }

        // v4.5: ride the per-node progress entry and any current-node change
        // along with the patch so the UI updates the bar without a full rebuild.
        const progress = nextState.nodeProgress[nodeId];
        const currentNodeChanged = prevState.currentNode !== nextState.currentNode;

        const patchMsg: SseMessage = {
          type: "patch",
          nodeId,
          node: patch,
          ...(costChanged ? { cost: nextState.cost } : {}),
          ...(currentNodeChanged ? { currentNode: nextState.currentNode } : {}),
          ...(progress ? { progress } : {}),
        };

        messages.push(patchMsg);
      }
    }
  }

  if (event.event === "NODE_COMPLETED") {
    messages.push({ type: "checkpoints", checkpoints: nextState.checkpointList });
  }

  if (event.event === "EXECUTION_RESUMED" && nextState.resumedFromCheckpoint) {
    const resumedNodeIds = Object.values(nextState.nodes)
      .filter((n) => n.resumedBeforeCheckpoint)
      .map((n) => n.nodeId);
    messages.push({
      type: "resumed",
      resumedFromCheckpoint: nextState.resumedFromCheckpoint,
      resumedNodeIds,
    });
  }

  if (event.event === "EXECUTION_COMPLETED") {
    messages.push({ type: "shutdown", reason: "completed" });
  } else if (event.event === "ABORTED") {
    messages.push({ type: "shutdown", reason: "aborted" });
  }

  return messages;
}
