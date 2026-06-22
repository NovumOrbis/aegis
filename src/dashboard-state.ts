/**
 * Aegis Dashboard State — pure reducer module.
 *
 * buildDashboardState(events, opts) — pure function, no side effects.
 * toSseMessages(event, prevState, nextState) — produces SSE patches from a single new event.
 */

import type { AuditEvent, RiskLevel } from "./audit-log.js";
import type { PolicyDecision, NodePolicy, ModelSource, ModelTier } from "./policy-gate.js";
import { computeParallelGroups, type NodeReplayState } from "./replay-engine.js";

// ─── Types ────────────────────────────────────────────────────────────────────

export type DashboardPhase = "review" | "executing" | "complete" | "aborted";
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
  passed: boolean;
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
  requireHumanApproval: boolean;
  provenance: NodePolicy["provenance"];
  currentLayer: CurrentLayer;
  audit: { static?: LayerResult; llm_judge?: LayerResult; consistency?: LayerResult };
  tokensUsed: number;
  tokensEstimated: boolean;
  // ── v4.2 §D.6 model decision + measured cost ──
  harness?: string;          // resolved harness (from NODE_STARTED)
  modelRationale?: string;   // Plan Agent's reasoning (from NODE_STARTED)
  inputTokens?: number;      // measured input tokens (from NODE_COMPLETED)
  outputTokens?: number;     // measured output tokens (from NODE_COMPLETED)
  costUsd?: number;          // per-node USD cost (from NODE_COMPLETED)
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
  estimatedFraction?: number;
}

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

export interface DashboardState {
  executionId: string;
  phase: DashboardPhase;
  plan: { goal: string; riskLevel: RiskLevel; nodeCount: number };
  policy: PolicyDecision | null;
  nodes: Record<string, DashboardNodeState>;
  waves: string[][];
  cost: CostState;
  approval: ApprovalRecord | null;
  badge: QualityBadgeState | null;
  lastSeq: number;
  updatedAt: string;
}

export type SseMessage =
  | { type: "snapshot"; state: DashboardState }
  | { type: "event"; event: AuditEvent }
  | { type: "patch"; nodeId: string; node: Partial<DashboardNodeState>; cost?: CostState }
  | { type: "approval"; approval: ApprovalRecord }
  | { type: "quality"; badge: QualityBadgeState }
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
    requireHumanApproval: false,
    provenance: {},
    currentLayer: null,
    audit: {},
    tokensUsed: 0,
    tokensEstimated: false,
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
  estimatedFraction: number;
} {
  const costByModel: Record<string, CostBreakdownEntry> = {};
  const costByHarness: Record<string, CostBreakdownEntry> = {};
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
  }

  const estimatedFraction = completedCount > 0 ? estimatedCount / completedCount : 0;
  return { costByModel, costByHarness, estimatedFraction };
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
  estimatedFraction: number;
  totalCostUsd: number;
} {
  return {
    costByModel: readBreakdownMap(e["by_model"]),
    costByHarness: readBreakdownMap(e["by_harness"]),
    estimatedFraction: numOrUndef(e, "estimated_fraction") ?? 0,
    totalCostUsd: numOrUndef(e, "total_cost_usd") ?? 0,
  };
}

// ─── buildDashboardState ──────────────────────────────────────────────────────

export function buildDashboardState(
  events: AuditEvent[],
  opts: {
    plan?: PlanSummary;
    policy?: PolicyDecision;
    approval?: ApprovalRecord;
    waves?: string[][];
    badge?: QualityBadgeState;
    executionId?: string;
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
  let updatedAt = new Date().toISOString();

  // Populated if a COST_SUMMARY event lands (the authoritative final rollup).
  let costSummary: {
    costByModel: Record<string, CostBreakdownEntry>;
    costByHarness: Record<string, CostBreakdownEntry>;
    estimatedFraction: number;
    totalCostUsd: number;
  } | null = null;

  // ── Walk events ──

  for (const rawEvent of events) {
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
        node.startedAt = e.ts;
        node.currentLayer = null;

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

        const tokensUsed = num(e, "tokens_used");
        node.tokensUsed = tokensUsed;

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
        break;
      }

      case "NODE_FAILED": {
        const nodeId = str(e, "node_id");
        if (!nodeId) break;

        if (!nodes[nodeId]) nodes[nodeId] = blankNodeState(nodeId);
        const node = nodes[nodeId]!;

        node.status = "FAILED";
        node.error = str(e, "error");
        break;
      }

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
      case "AUDIT_FAIL": {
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

        const passed = e.event === "AUDIT_PASS";

        const layerResult: LayerResult = {
          layer: auditLayer,
          passed,
        };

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

      case "COST_SUMMARY": {
        costSummary = readCostSummary(e);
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

  let phase: DashboardPhase;
  if (opts.approval?.decision === "abort") {
    phase = "aborted";
  } else if (hasAborted) {
    phase = "aborted";
  } else if (hasCompleted) {
    phase = "complete";
  } else if (opts.approval?.decision === "go") {
    phase = "executing";
  } else {
    phase = "review";
  }

  // ── Final cost recalc ──

  cost.burnRateTokensPerMin = computeBurnRate(cost.totalTokens, cost.firstStartedAt);

  if (costSummary) {
    // COST_SUMMARY is the authoritative final rollup (written by finalize-cost).
    cost.costByModel = costSummary.costByModel;
    cost.costByHarness = costSummary.costByHarness;
    cost.estimatedFraction = costSummary.estimatedFraction;
    if (costSummary.estimatedFraction > 0) cost.anyEstimated = true;
    cost.estimatedCostUsd = costSummary.totalCostUsd || computeCostUsd(nodes, cost.totalTokens);
  } else {
    // Mid-execution (no COST_SUMMARY yet): compute the breakdown from node state.
    const breakdown = computeCostBreakdown(nodes);
    cost.costByModel = breakdown.costByModel;
    cost.costByHarness = breakdown.costByHarness;
    cost.estimatedFraction = breakdown.estimatedFraction;
    cost.estimatedCostUsd = computeCostUsd(nodes, cost.totalTokens);
  }

  return {
    executionId,
    phase,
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
    badge: opts.badge ?? null,
    lastSeq,
    updatedAt,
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
  "AUDIT_PASS",
  "AUDIT_FAIL",
]);

export function toSseMessages(
  event: AuditEvent,
  prevState: DashboardState,
  nextState: DashboardState
): SseMessage[] {
  const messages: SseMessage[] = [{ type: "event", event }];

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
        if (nextNode.modelRationale !== undefined && (!prevNode || prevNode.modelRationale !== nextNode.modelRationale)) patch.modelRationale = nextNode.modelRationale;
        if (!prevNode || prevNode.currentLayer !== nextNode.currentLayer) patch.currentLayer = nextNode.currentLayer;
        if (!prevNode || prevNode.tokensUsed !== nextNode.tokensUsed) patch.tokensUsed = nextNode.tokensUsed;
        if (nextNode.inputTokens !== undefined && (!prevNode || prevNode.inputTokens !== nextNode.inputTokens)) patch.inputTokens = nextNode.inputTokens;
        if (nextNode.outputTokens !== undefined && (!prevNode || prevNode.outputTokens !== nextNode.outputTokens)) patch.outputTokens = nextNode.outputTokens;
        if (nextNode.costUsd !== undefined && (!prevNode || prevNode.costUsd !== nextNode.costUsd)) patch.costUsd = nextNode.costUsd;
        if (!prevNode || prevNode.tokensEstimated !== nextNode.tokensEstimated) patch.tokensEstimated = nextNode.tokensEstimated;

        // Always include audit if changed
        if (!prevNode || JSON.stringify(prevNode.audit) !== JSON.stringify(nextNode.audit)) {
          patch.audit = nextNode.audit;
        }

        // Include cost on NODE_COMPLETED
        const costChanged =
          prevState.cost.totalTokens !== nextState.cost.totalTokens ||
          prevState.cost.estimatedCostUsd !== nextState.cost.estimatedCostUsd;

        const patchMsg: SseMessage = {
          type: "patch",
          nodeId,
          node: patch,
          ...(costChanged ? { cost: nextState.cost } : {}),
        };

        messages.push(patchMsg);
      }
    }
  }

  if (event.event === "EXECUTION_COMPLETED") {
    messages.push({ type: "shutdown", reason: "completed" });
  } else if (event.event === "ABORTED") {
    messages.push({ type: "shutdown", reason: "aborted" });
  }

  return messages;
}
