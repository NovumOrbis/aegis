/**
 * Aegis Deterministic Scheduler — P1
 *
 * Kahn's-algorithm topological sort + parallel dispatch.
 * Zero LLM calls — all decisions are pure TypeScript (P2 principle).
 */

import type { AuditLog } from "./audit-log.js";
import type { PolicyDecision } from "./policy-gate.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export type NodeState =
  | "PENDING"
  | "RUNNING"
  | "COMPLETED"
  | "FAILED"
  | "BLOCKED"
  | "TIMED_OUT";

export interface SchedulerNode {
  id: string;
  depends_on: string[];
  state: NodeState;
  startedAt: number | undefined;
  completedAt: number | undefined;
  error: string | undefined;
}

export interface SchedulerOptions {
  maxConcurrency?: number;
  timeoutMs?: number;
  onTimeout?: "skip" | "retry" | "abort";
  auditLog?: AuditLog;
  executionId?: string;
  /** Max failure-driven retries per node before resetNode() refuses (default 2). */
  maxRetries?: number;
}

/** Optional context recorded on the NODE_RETRY event written by resetNode(). */
export interface ResetNodeOptions {
  /** Why the node is being retried (e.g. remediation reason). */
  reason?: string;
  /** The audit score that triggered the retry, if any. */
  previousScore?: number;
}

export interface SchedulerStatus {
  pending: string[];
  running: string[];
  completed: string[];
  failed: string[];
  blocked: string[];
  timedOut: string[];
}

// ─── Scheduler ──────────────────────────────────────────────────────────────

export class Scheduler {
  private readonly nodes: Map<string, SchedulerNode>;
  private maxConcurrency: number;
  private readonly timeoutMs: number;
  private readonly onTimeout: "skip" | "retry" | "abort";
  private readonly auditLog: AuditLog | undefined;
  private readonly executionId: string;
  private readonly maxRetries: number;
  /** Failure-driven retry count per node (number of resetNode() calls). */
  private readonly attempts: Map<string, number> = new Map();

  constructor(
    nodes: ReadonlyArray<{ id: string; depends_on: string[] }>,
    options: SchedulerOptions = {}
  ) {
    this.maxConcurrency = options.maxConcurrency ?? 3;
    // Guard against a deadlock: maxConcurrency <= 0 would make getReadyNodes()
    // return [] forever, so no node ever starts and isComplete() never holds.
    // `?? 3` does not catch 0, so validate explicitly (RES-1).
    if (!Number.isInteger(this.maxConcurrency) || this.maxConcurrency < 1) {
      throw new Error(`maxConcurrency must be an integer >= 1, got ${this.maxConcurrency}`);
    }
    this.timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;
    this.onTimeout = options.onTimeout ?? "abort";
    this.auditLog = options.auditLog;
    this.executionId = options.executionId ?? "unknown";
    this.maxRetries = options.maxRetries ?? 2;
    if (!Number.isInteger(this.maxRetries) || this.maxRetries < 0) {
      throw new Error(`maxRetries must be an integer >= 0, got ${this.maxRetries}`);
    }
    this.nodes = new Map(
      nodes.map(n => [n.id, {
        id: n.id,
        depends_on: [...n.depends_on],
        state: "PENDING" as NodeState,
        startedAt: undefined,
        completedAt: undefined,
        error: undefined,
      }])
    );
  }

  /**
   * Override maxConcurrency with the PolicyGate's computed ceiling
   * (PolicyDecision.maxConcurrency), applying the same RES-1 guard as the
   * constructor.
   */
  applyPolicy(decision: PolicyDecision): void {
    if (!Number.isInteger(decision.maxConcurrency) || decision.maxConcurrency < 1) {
      throw new Error(`maxConcurrency must be an integer >= 1, got ${decision.maxConcurrency}`);
    }
    this.maxConcurrency = decision.maxConcurrency;
  }

  // ── Retry (failure-driven re-execution, P3) ─────────────────────────────────

  /**
   * Reset a node to PENDING for a fresh retry attempt (P3 — fresh agents).
   * Increments the node's retry counter and refuses once it exceeds maxRetries.
   * Clears startedAt/completedAt/error so getReadyNodes() can release it again
   * (a PENDING node is re-gated on its dependencies there). Writes NODE_RETRY.
   *
   * Throws on an unknown id, or when the node has already been retried
   * `maxRetries` times.
   */
  resetNode(id: string, options: ResetNodeOptions = {}): void {
    const node = this.requireNode(id);

    const attempt = (this.attempts.get(id) ?? 0) + 1;
    if (attempt > this.maxRetries) {
      throw new Error(
        `Node ${id} exceeded maxRetries (${this.maxRetries}); not resetting`
      );
    }
    this.attempts.set(id, attempt);

    node.state = "PENDING";
    node.startedAt = undefined;
    node.completedAt = undefined;
    node.error = undefined;

    this.auditLog?.append("NODE_RETRY", this.executionId, {
      node_id: id,
      attempt,
      max_attempts: this.maxRetries,
      reason: options.reason ?? "audit failure",
      ...(options.previousScore !== undefined ? { previous_score: options.previousScore } : {}),
    });
  }

  /** Number of failure-driven retries performed for a node so far (0 if none). */
  getAttempts(id: string): number {
    return this.attempts.get(id) ?? 0;
  }

  // ── Topological sort (Kahn's algorithm) ─────────────────────────────────

  topologicalOrder(): string[] {
    const inDegree = new Map<string, number>();
    const dependents = new Map<string, string[]>(); // node → nodes that depend on it

    for (const id of this.nodes.keys()) {
      inDegree.set(id, 0);
      dependents.set(id, []);
    }
    for (const [id, node] of this.nodes) {
      for (const dep of node.depends_on) {
        dependents.get(dep)?.push(id);
        inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
      }
    }

    const queue: string[] = [];
    for (const [id, deg] of inDegree) {
      if (deg === 0) queue.push(id);
    }
    queue.sort(); // deterministic tie-breaking

    const order: string[] = [];
    while (queue.length > 0) {
      const id = queue.shift()!;
      order.push(id);
      const deps = [...(dependents.get(id) ?? [])].sort();
      for (const dep of deps) {
        const newDeg = (inDegree.get(dep) ?? 1) - 1;
        inDegree.set(dep, newDeg);
        if (newDeg === 0) queue.push(dep);
      }
    }

    if (order.length !== this.nodes.size) {
      throw new Error("Cycle detected — cannot produce topological order");
    }
    return order;
  }

  // ── State transitions ─────────────────────────────────────────────────────

  /** Returns node IDs that are ready to start (deps satisfied, slot available). */
  getReadyNodes(): string[] {
    const running = this.countByState("RUNNING");
    const available = this.maxConcurrency - running;
    if (available <= 0) return [];

    const ready: string[] = [];
    for (const [id, node] of this.nodes) {
      if (node.state !== "PENDING") continue;
      if (this.allDepsCompleted(id)) {
        ready.push(id);
        if (ready.length >= available) break;
      }
    }
    return ready;
  }

  markStarted(id: string): void {
    const node = this.requireNode(id);
    node.state = "RUNNING";
    node.startedAt = Date.now();
    this.auditLog?.append("NODE_STARTED", this.executionId, { node_id: id });
  }

  markCompleted(id: string): void {
    const node = this.requireNode(id);
    node.state = "COMPLETED";
    node.completedAt = Date.now();
    this.auditLog?.append("NODE_COMPLETED", this.executionId, { node_id: id });
    this.propagateBlocked();
  }

  markFailed(id: string, error: string): void {
    const node = this.requireNode(id);
    node.state = "FAILED";
    node.error = error;
    node.completedAt = Date.now();
    this.auditLog?.append("NODE_FAILED", this.executionId, { node_id: id, error });
    this.propagateBlocked();
  }

  /**
   * Restore a durable node outcome without emitting a second audit event.
   * Recovery derives authority from the verified audit chain; this method only
   * reconstructs the in-memory scheduling projection from that evidence.
   */
  restoreCompleted(id: string): void {
    const node = this.requireNode(id);
    if (node.state !== "PENDING") return;
    node.state = "COMPLETED";
    node.completedAt = Date.now();
    this.propagateBlocked();
  }

  /** Restore a durable node failure without emitting a second audit event. */
  restoreFailed(id: string, error: string): void {
    const node = this.requireNode(id);
    if (node.state !== "PENDING") return;
    node.state = "FAILED";
    node.error = error;
    node.completedAt = Date.now();
    this.propagateBlocked();
  }

  /** Check for stalled nodes and return their IDs. */
  getStalledNodes(): string[] {
    const now = Date.now();
    const stalled: string[] = [];
    for (const [id, node] of this.nodes) {
      if (node.state === "RUNNING" && node.startedAt !== undefined) {
        if (now - node.startedAt > this.timeoutMs) stalled.push(id);
      }
    }
    return stalled;
  }

  /** Handle a stalled node per the configured timeout strategy. Returns new state. */
  handleStalled(id: string): NodeState {
    const node = this.requireNode(id);
    this.auditLog?.append("NODE_TIMEOUT", this.executionId, {
      node_id: id,
      strategy: this.onTimeout,
      elapsed_ms: node.startedAt !== undefined ? Date.now() - node.startedAt : null,
    });
    if (this.onTimeout === "retry") {
      const reset: SchedulerNode = { ...node, state: "PENDING", startedAt: undefined };
      this.nodes.set(id, reset);
      return "PENDING";
    }
    node.state = "TIMED_OUT";
    node.completedAt = Date.now();
    this.propagateBlocked();
    return "TIMED_OUT";
  }

  /** True when no node is PENDING or RUNNING. */
  isComplete(): boolean {
    for (const node of this.nodes.values()) {
      if (node.state === "PENDING" || node.state === "RUNNING") return false;
    }
    return true;
  }

  getNodeState(id: string): NodeState | undefined {
    return this.nodes.get(id)?.state;
  }

  getStatus(): SchedulerStatus {
    const status: SchedulerStatus = {
      pending: [], running: [], completed: [], failed: [], blocked: [], timedOut: [],
    };
    for (const [id, node] of this.nodes) {
      switch (node.state) {
        case "PENDING": status.pending.push(id); break;
        case "RUNNING": status.running.push(id); break;
        case "COMPLETED": status.completed.push(id); break;
        case "FAILED": status.failed.push(id); break;
        case "BLOCKED": status.blocked.push(id); break;
        case "TIMED_OUT": status.timedOut.push(id); break;
      }
    }
    return status;
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  private requireNode(id: string): SchedulerNode {
    const node = this.nodes.get(id);
    if (!node) throw new Error(`Unknown node: ${id}`);
    return node;
  }

  private countByState(state: NodeState): number {
    let n = 0;
    for (const node of this.nodes.values()) if (node.state === state) n++;
    return n;
  }

  private allDepsCompleted(id: string): boolean {
    const node = this.nodes.get(id);
    if (!node) return false;
    return node.depends_on.every(depId => this.nodes.get(depId)?.state === "COMPLETED");
  }

  private propagateBlocked(): void {
    let changed = true;
    while (changed) {
      changed = false;
      for (const [id, node] of this.nodes) {
        if (node.state !== "PENDING") continue;
        if (this.hasFailedUpstream(id)) {
          node.state = "BLOCKED";
          this.auditLog?.append("NODE_BLOCKED", this.executionId, { node_id: id });
          changed = true;
        }
      }
    }
  }

  private hasFailedUpstream(id: string): boolean {
    const node = this.nodes.get(id);
    if (!node) return false;
    for (const depId of node.depends_on) {
      const dep = this.nodes.get(depId);
      if (!dep) continue;
      const terminal = dep.state === "FAILED" || dep.state === "BLOCKED" || dep.state === "TIMED_OUT";
      if (terminal) return true;
    }
    return false;
  }
}
