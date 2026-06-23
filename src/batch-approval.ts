/**
 * Aegis Batch Approval — v4.4 ("Trust"), PR 2 (design §5).
 *
 * When a wave dispatches and several nodes independently resolve to `pause`,
 * asking one-at-a-time is the friction we are eliminating. buildBatchRequest()
 * collects those pauses into a single prompt — EXCEPT hard-floor ops, which are
 * never batched and never blanket-approved (design §5.3 / §6.3): each gets its
 * own individual, explicit confirmation. collectHardFloorNodes() surfaces those
 * separately so the caller can list them apart from the batch.
 *
 * applyBatchDecision() records the resulting approvals into the ApprovalLedger:
 * an `approve_all` / `approve_selective` records per-node "once" grants, and an
 * optional `scopeGrant` records a category-wide grant (e.g. "all implement nodes
 * for this execution"). A category grant can never cover a hard-floor op because
 * the hard floor is checked before any grant is consulted (shouldPause step 1).
 */

import type { DAGNode } from "./decomposer.js";
import { shouldPause, type AutonomyConfig, type PauseDecision } from "./autonomy.js";
import {
  recordApproval,
  type ApprovalLedger,
  type ApprovalScope,
  type ScopedApproval,
} from "./approval-ledger.js";

// ─── Types ─────────────────────────────────────────────────────────────────

export interface PendingNode {
  nodeId: string;
  nodeType: string;
  riskLevel: string;
  pauseReason: string;
}

export interface BatchApprovalRequest {
  executionId: string;
  pendingNodes: PendingNode[];
}

export interface BatchApprovalDecision {
  decision: "approve_all" | "approve_selective" | "abort";
  /** For "approve_selective": the subset of node ids to approve. */
  approvedNodeIds?: string[];
  /** Optional category-wide grant, e.g. { nodeType: "implement", scope: "execution" }. */
  scopeGrant?: { nodeType: string; scope: ApprovalScope };
}

type BatchNode = Pick<DAGNode, "id" | "type" | "name" | "description" | "risk_level">;

// ─── Hard-floor detection ──────────────────────────────────────────────────

/** A pause caused by the uncustomizable hard floor (production_deploy, etc.). */
export function isHardFloorReason(reason: string): boolean {
  return reason.startsWith("hard_floor");
}

function toPending(node: BatchNode, decision: PauseDecision): PendingNode {
  return {
    nodeId: node.id,
    nodeType: node.type,
    riskLevel: node.risk_level,
    pauseReason: decision.reason,
  };
}

// ─── Request construction ──────────────────────────────────────────────────

export interface BuildBatchOptions {
  /** Already-granted scoped approvals; covered nodes are dropped from the batch. */
  ledger?: ApprovalLedger;
  /** Predicate to test ledger coverage (injected to avoid a hard import cycle). */
  isPreApproved?: (node: BatchNode, executionId: string) => boolean;
}

/**
 * Collect the nodes that should pause AND are safe to batch (everything except
 * hard-floor ops). A node already covered by a scoped approval is dropped from
 * the batch (it proceeds silently). Hard-floor nodes are excluded here — use
 * collectHardFloorNodes() for those.
 */
export function buildBatchRequest(
  nodes: BatchNode[],
  config: AutonomyConfig,
  executionId: string,
  opts: BuildBatchOptions = {}
): BatchApprovalRequest {
  const pendingNodes: PendingNode[] = [];
  for (const node of nodes) {
    const decision = shouldPause(node, config);
    if (!decision.pause) continue; // auto-proceeds
    if (isHardFloorReason(decision.reason)) continue; // never batched (§5.3)
    if (opts.isPreApproved?.(node, executionId)) continue; // already cleared by a scoped grant
    pendingNodes.push(toPending(node, decision));
  }
  return { executionId, pendingNodes };
}

/**
 * The hard-floor nodes in this wave — each requires its OWN individual explicit
 * confirmation and is never part of the batch (design §5.3). Pre-approval does
 * NOT apply: a hard-floor op can never be skipped via a ledger grant.
 */
export function collectHardFloorNodes(
  nodes: BatchNode[],
  config: AutonomyConfig
): PendingNode[] {
  const out: PendingNode[] = [];
  for (const node of nodes) {
    const decision = shouldPause(node, config);
    if (decision.pause && isHardFloorReason(decision.reason)) {
      out.push(toPending(node, decision));
    }
  }
  return out;
}

// ─── Decision application ──────────────────────────────────────────────────

/**
 * Record the approvals implied by a batch decision into the ledger, returning a
 * NEW ledger. `abort` records nothing. `approve_all` / `approve_selective`
 * record a per-node "once" grant for each approved node; a `scopeGrant` adds a
 * category-wide grant on top. (Hard-floor safety is upstream: those nodes are
 * never in `request.pendingNodes`, and a category grant can never bypass the
 * hard floor because shouldPause checks it first.)
 */
export function applyBatchDecision(
  request: BatchApprovalRequest,
  decision: BatchApprovalDecision,
  ledger: ApprovalLedger
): ApprovalLedger {
  if (decision.decision === "abort") return ledger;

  const grantedAt = new Date().toISOString();
  let next = ledger;

  const approvedIds =
    decision.decision === "approve_all"
      ? request.pendingNodes.map((n) => n.nodeId)
      : decision.approvedNodeIds ?? [];

  const batchable = new Set(request.pendingNodes.map((n) => n.nodeId));
  for (const nodeId of approvedIds) {
    if (!batchable.has(nodeId)) continue; // only approve nodes that were actually in the batch
    const grant: ScopedApproval = {
      executionId: request.executionId,
      nodeId,
      scope: "once",
      grantedAt,
    };
    next = recordApproval(next, grant);
  }

  if (decision.scopeGrant) {
    const grant: ScopedApproval = {
      executionId: request.executionId,
      nodeType: decision.scopeGrant.nodeType,
      scope: decision.scopeGrant.scope,
      grantedAt,
    };
    next = recordApproval(next, grant);
  }

  return next;
}
