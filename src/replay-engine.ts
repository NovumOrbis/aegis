/**
 * Aegis Replay Engine — P3
 *
 * Reconstruct execution state from audit log at any point in time.
 * Support execution path diff (compare two executions).
 * Dry-run mode: walk the entire flow without actually calling agents.
 */

import type { AuditEvent, AuditLog } from "./audit-log.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export interface ExecutionSnapshot {
  executionId: string;
  plan: {
    goal: string;
    risk_level: string;
    node_count: number;
  };
  nodeStates: Map<string, NodeReplayState>;
  timeline: AuditEvent[];
  completedAt: string | null;
  totalTokens: number;
  durationSeconds: number;
  /**
   * Nodes grouped into execution "waves": each inner array holds node IDs whose
   * [startedAt, completedAt] windows overlap (transitively). Singletons ran
   * sequentially; multi-node groups ran in parallel.
   */
  parallelGroups: string[][];
  /** Human-readable summary of parallelGroups, e.g. "Wave 1: [n1,n2] parallel | Wave 2: [n3] sequential". */
  parallelSummary: string;
}

export interface NodeReplayState {
  nodeId: string;
  state: "PENDING" | "RUNNING" | "COMPLETED" | "FAILED" | "BLOCKED" | "TIMED_OUT";
  startedAt: string | null;
  completedAt: string | null;
  tokensUsed: number;
  /** True when tokensUsed came from the character estimator, not the executor. */
  tokensEstimated: boolean;
  error: string | null;
}

export interface ExecutionPathDiff {
  commonNodes: string[];
  onlyInA: string[];
  onlyInB: string[];
  stateChanges: Array<{
    nodeId: string;
    stateA: string;
    stateB: string;
  }>;
  tokenDifference: number;
}

// ─── Replay Engine ───────────────────────────────────────────────────────────

export class ReplayEngine {
  private readonly auditLog: AuditLog;

  constructor(auditLog: AuditLog) {
    this.auditLog = auditLog;
  }

  /** Rebuild the execution snapshot from audit log for a given execution ID. */
  replay(executionId: string): ExecutionSnapshot {
    const events = this.auditLog.read(executionId);

    const nodeStates = new Map<string, NodeReplayState>();
    let plan = { goal: "", risk_level: "", node_count: 0 };
    let totalTokens = 0;
    let completedAt: string | null = null;

    for (const event of events) {
      if (event.event === "PLAN_CREATED") {
        const pc = event as AuditEvent & { goal?: string; risk_level?: string; node_count?: number; nodes?: string[] };
        plan = {
          goal: pc.goal ?? "",
          risk_level: pc.risk_level ?? "",
          node_count: pc.node_count ?? 0,
        };
        // Initialize node states from the plan
        const nodes = pc.nodes ?? [];
        for (const nodeId of nodes) {
          nodeStates.set(nodeId, {
            nodeId,
            state: "PENDING",
            startedAt: null,
            completedAt: null,
            tokensUsed: 0,
            tokensEstimated: true,
            error: null,
          });
        }
      } else if (event.event === "NODE_STARTED") {
        const ns = event as AuditEvent & { node_id?: string; ts?: string };
        const nodeId = ns.node_id ?? "";
        const state = nodeStates.get(nodeId) ?? { nodeId, state: "PENDING" as const, startedAt: null, completedAt: null, tokensUsed: 0, tokensEstimated: true, error: null };
        state.state = "RUNNING";
        state.startedAt = ns.ts ?? null;
        nodeStates.set(nodeId, state);
      } else if (event.event === "NODE_COMPLETED") {
        const nc = event as AuditEvent & { node_id?: string; ts?: string; tokens_used?: number; tokens_estimated?: boolean };
        const nodeId = nc.node_id ?? "";
        const state = nodeStates.get(nodeId) ?? { nodeId, state: "PENDING" as const, startedAt: null, completedAt: null, tokensUsed: 0, tokensEstimated: true, error: null };
        state.state = "COMPLETED";
        state.completedAt = nc.ts ?? null;
        state.tokensUsed = nc.tokens_used ?? 0;
        // A recorded count with no explicit estimated flag is a real measured value.
        state.tokensEstimated = nc.tokens_estimated ?? false;
        totalTokens += state.tokensUsed;
        nodeStates.set(nodeId, state);
      } else if (event.event === "NODE_FAILED") {
        const nf = event as AuditEvent & { node_id?: string; ts?: string; error?: string };
        const nodeId = nf.node_id ?? "";
        const state = nodeStates.get(nodeId) ?? { nodeId, state: "PENDING" as const, startedAt: null, completedAt: null, tokensUsed: 0, tokensEstimated: true, error: null };
        state.state = "FAILED";
        state.completedAt = nf.ts ?? null;
        state.error = nf.error ?? null;
        nodeStates.set(nodeId, state);
      } else if (event.event === "NODE_BLOCKED") {
        const nb = event as AuditEvent & { node_id?: string };
        const nodeId = nb.node_id ?? "";
        const state = nodeStates.get(nodeId) ?? { nodeId, state: "PENDING" as const, startedAt: null, completedAt: null, tokensUsed: 0, tokensEstimated: true, error: null };
        state.state = "BLOCKED";
        nodeStates.set(nodeId, state);
      } else if (event.event === "NODE_TIMEOUT") {
        const nt = event as AuditEvent & { node_id?: string };
        const nodeId = nt.node_id ?? "";
        const state = nodeStates.get(nodeId) ?? { nodeId, state: "PENDING" as const, startedAt: null, completedAt: null, tokensUsed: 0, tokensEstimated: true, error: null };
        state.state = "TIMED_OUT";
        nodeStates.set(nodeId, state);
      } else if (event.event === "EXECUTION_COMPLETED") {
        completedAt = event.ts;
      }
    }

    const durationSeconds = events.length > 0
      ? Math.round((new Date(events[events.length - 1]!.ts).getTime() - new Date(events[0]!.ts).getTime()) / 1000)
      : 0;

    const parallelGroups = computeParallelGroups(nodeStates);
    const parallelSummary = summarizeParallelGroups(parallelGroups);

    return {
      executionId,
      plan,
      nodeStates,
      timeline: events,
      completedAt,
      totalTokens,
      durationSeconds,
      parallelGroups,
      parallelSummary,
    };
  }

  /** Compare execution paths between two executions. */
  diff(execIdA: string, execIdB: string): ExecutionPathDiff {
    const snapshotA = this.replay(execIdA);
    const snapshotB = this.replay(execIdB);

    const nodesA = new Set(snapshotA.nodeStates.keys());
    const nodesB = new Set(snapshotB.nodeStates.keys());

    const common = [...nodesA].filter(n => nodesB.has(n));
    const onlyA = [...nodesA].filter(n => !nodesB.has(n));
    const onlyB = [...nodesB].filter(n => !nodesA.has(n));

    const stateChanges: Array<{ nodeId: string; stateA: string; stateB: string }> = [];
    for (const nodeId of common) {
      const sA = snapshotA.nodeStates.get(nodeId)?.state ?? "UNKNOWN";
      const sB = snapshotB.nodeStates.get(nodeId)?.state ?? "UNKNOWN";
      if (sA !== sB) {
        stateChanges.push({ nodeId, stateA: sA, stateB: sB });
      }
    }

    return {
      commonNodes: common,
      onlyInA: onlyA,
      onlyInB: onlyB,
      stateChanges,
      tokenDifference: snapshotB.totalTokens - snapshotA.totalTokens,
    };
  }
}

// ─── Parallel group reconstruction ──────────────────────────────────────────

/**
 * Reconstruct execution "waves" by merging nodes whose [startedAt, completedAt]
 * windows overlap. Algorithm (interval-sweep / merge-overlapping-intervals):
 *
 *  1. Keep only nodes that actually started; window end defaults to startedAt
 *     when a node has no completedAt (still running / no recorded end).
 *  2. Sort by startedAt (ties broken by nodeId for determinism).
 *  3. Sweep: a node joins the current wave iff it starts strictly before the
 *     wave's running max-end (overlap). Touching boundaries (start == prevEnd)
 *     are treated as sequential, not parallel.
 *
 * Returns an array of node-ID groups in chronological wave order; node IDs
 * within each group are sorted by start time then ID.
 */
export function computeParallelGroups(nodeStates: Map<string, NodeReplayState>): string[][] {
  const intervals = [...nodeStates.values()]
    .filter(s => s.startedAt !== null)
    .map(s => {
      const start = new Date(s.startedAt as string).getTime();
      const end = s.completedAt !== null ? new Date(s.completedAt).getTime() : start;
      return { nodeId: s.nodeId, start, end };
    })
    .sort((a, b) => (a.start - b.start) || a.nodeId.localeCompare(b.nodeId));

  const groups: string[][] = [];
  let current: typeof intervals = [];
  let groupEnd = -Infinity;

  for (const iv of intervals) {
    if (current.length > 0 && iv.start < groupEnd) {
      // Overlaps the current wave — extend it.
      current.push(iv);
      groupEnd = Math.max(groupEnd, iv.end);
    } else {
      // No overlap — close the current wave and start a new one.
      if (current.length > 0) groups.push(current.map(i => i.nodeId));
      current = [iv];
      groupEnd = iv.end;
    }
  }
  if (current.length > 0) groups.push(current.map(i => i.nodeId));

  return groups;
}

/** Render parallelGroups as "Wave 1: [n1,n2] parallel | Wave 2: [n3] sequential". */
export function summarizeParallelGroups(groups: string[][]): string {
  if (groups.length === 0) return "No execution windows recorded.";
  return groups
    .map((g, i) => `Wave ${i + 1}: [${g.join(",")}] ${g.length > 1 ? "parallel" : "sequential"}`)
    .join(" | ");
}

// ─── Dry-run mode (planning only, no actual execution) ──────────────────────

export interface DryRunResult {
  planValid: boolean;
  topologicalOrder: string[];
  estimatedTokens: number;
  estimatedDurationSeconds: number;
  potentialIssues: string[];
}

export function dryRun(
  nodeIds: string[],
  dependencies: Map<string, string[]>,
  estimatedTokensPerNode: Map<string, number>
): DryRunResult {
  const issues: string[] = [];

  // Check for cycles
  const visited = new Set<string>();
  const rec = new Set<string>();
  function hasCycle(id: string): boolean {
    visited.add(id);
    rec.add(id);
    for (const dep of dependencies.get(id) ?? []) {
      if (!visited.has(dep) && hasCycle(dep)) return true;
      if (rec.has(dep)) return true;
    }
    rec.delete(id);
    return false;
  }
  for (const id of nodeIds) {
    if (!visited.has(id) && hasCycle(id)) {
      issues.push(`Cycle detected involving ${id}`);
    }
  }

  // Topological sort
  const inDegree = new Map(nodeIds.map(n => [n, 0]));
  const adj = new Map<string, string[]>(nodeIds.map(n => [n, []]));
  for (const [id, deps] of dependencies) {
    for (const dep of deps) {
      if (nodeIds.includes(dep) && nodeIds.includes(id)) {
        adj.get(dep)?.push(id);
        inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
      }
    }
  }

  const queue = nodeIds.filter(n => (inDegree.get(n) ?? 0) === 0);
  const order: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    order.push(id);
    for (const dep of adj.get(id) ?? []) {
      const newDeg = (inDegree.get(dep) ?? 1) - 1;
      inDegree.set(dep, newDeg);
      if (newDeg === 0) queue.push(dep);
    }
  }

  const totalTokens = nodeIds.reduce((sum, id) => sum + (estimatedTokensPerNode.get(id) ?? 1000), 0);
  const estimatedDuration = Math.ceil(totalTokens / 500); // rough heuristic

  return {
    planValid: issues.length === 0,
    topologicalOrder: order,
    estimatedTokens: totalTokens,
    estimatedDurationSeconds: estimatedDuration,
    potentialIssues: issues,
  };
}
