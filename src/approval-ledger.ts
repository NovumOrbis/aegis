/**
 * Aegis Approval Ledger — v4.4 ("Trust"), PR 2.
 *
 * Scoped approvals that let a human clear a *pattern* of nodes once instead of
 * being prompted N times (design §6). Three scopes:
 *
 *   once       — a single specific node (by nodeId), this execution only
 *   execution  — a whole node *category* (by nodeType) for the rest of this
 *                execution (the classic friction-killer, design Q3)
 *   session    — a category that persists across executions until the session
 *                ends (held in memory; never durable — §6.4)
 *
 * The ledger NEVER covers a hard-floor op: that exclusion is enforced upstream
 * (shouldPause checks the hard floor before any grant is consulted, and
 * batch-approval never records a category grant for a hard-floor node), so a
 * scoped approval can only ever blanket non-floor work (design §6.3).
 *
 * Persistence is best-effort and per-execution (.../approvals/<exec>.ledger.json)
 * — a convenience for the dashboard/CLI within a run, not a durable trust store:
 * no grant is meant to survive a process restart.
 */

import { existsSync } from "fs";
import { atomicWriteFile } from "./atomic-file.js";
import { assertValidExecutionId } from "./execution-id.js";
import { join } from "path";
import {
  inspectPersistedLeaf,
  PersistedStateContradictionError,
  securePersistedSnapshot,
} from "./persisted-append.js";

// ─── Types ─────────────────────────────────────────────────────────────────

export type ApprovalScope = "once" | "execution" | "session";

export interface ScopedApproval {
  executionId: string;
  /** Category-wide grant: covers every node of this type (execution/session scope). */
  nodeType?: string;
  /** Specific-node grant: covers exactly this node (once scope). */
  nodeId?: string;
  scope: ApprovalScope;
  grantedAt: string;
  /** When the grant lapses (execution end for "execution" scope); advisory. */
  expiresAt?: string;
}

export interface ApprovalLedger {
  approvals: ScopedApproval[];
}

/** A node identity the ledger reasons about (a DAGNode satisfies this). */
export interface LedgerNode {
  id: string;
  type: string;
}

// ─── Construction ────────────────────────────────────────────────────────────

export function emptyLedger(): ApprovalLedger {
  return { approvals: [] };
}

/** Append an approval, returning a NEW ledger (never mutates the input). */
export function recordApproval(ledger: ApprovalLedger, approval: ScopedApproval): ApprovalLedger {
  return { approvals: [...ledger.approvals, approval] };
}

// ─── Coverage ────────────────────────────────────────────────────────────────

/** Does a single approval cover `node` in `executionId`? */
function covers(a: ScopedApproval, node: LedgerNode, executionId: string): boolean {
  // once/execution grants are bound to the execution they were granted in;
  // session grants persist across executions for the rest of the session.
  if (a.scope !== "session" && a.executionId !== executionId) return false;
  if (a.nodeId !== undefined) return a.nodeId === node.id; // specific-node grant
  if (a.nodeType !== undefined) return a.nodeType === node.type; // category-wide grant (Q3)
  return false;
}

/**
 * Is `node` already cleared by an existing scoped approval? Q3: a category-wide
 * "execution" grant for nodeType "implement" auto-approves ALL implement nodes
 * for the rest of that execution.
 */
export function isPreApproved(ledger: ApprovalLedger, node: LedgerNode, executionId: string): boolean {
  return ledger.approvals.some((a) => covers(a, node, executionId));
}

/**
 * Drop the execution-bound grants ("once" + "execution") for a completed
 * execution; "session" grants survive (design §6.4 — execution scope expires on
 * completion, session persists).
 */
export function clearExecutionApprovals(ledger: ApprovalLedger, executionId: string): ApprovalLedger {
  return {
    approvals: ledger.approvals.filter(
      (a) => a.scope === "session" || a.executionId !== executionId
    ),
  };
}

// ─── Persistence ──────────────────────────────────────────────────────────────

/** Ledger file path under a project's approvals dir. */
export function ledgerPath(approvalsDir: string, executionId: string): string {
  // Validate BEFORE path construction (U002): a rejected id must not produce a
  // path at all, so no caller can accidentally create or read one.
  assertValidExecutionId(executionId, "approval-ledger path");
  return join(approvalsDir, `${executionId}.ledger.json`);
}

/** Load a ledger from disk; an absent or malformed file yields an empty ledger. */
export function loadLedger(path: string): ApprovalLedger {
  if (!existsSync(path)) return emptyLedger();
  try {
    const snapshot = securePersistedSnapshot(path, "approval-ledger-read");
    if (snapshot === null) return emptyLedger();
    const parsed: unknown = JSON.parse(snapshot.toString("utf8"));
    if (parsed && typeof parsed === "object" && Array.isArray((parsed as ApprovalLedger).approvals)) {
      // Keep only well-formed entries (fail-closed: a bad row never widens coverage).
      const approvals = (parsed as ApprovalLedger).approvals.filter(
        (a) =>
          a &&
          typeof a.executionId === "string" &&
          (a.scope === "once" || a.scope === "execution" || a.scope === "session")
      );
      return { approvals };
    }
  } catch {
    // fall through to empty
  }
  return emptyLedger();
}

/** Persist a ledger (creates the parent dir, mode 0700). */
export function saveLedger(path: string, ledger: ApprovalLedger): void {
  // Atomic (C10) + no-follow (C2): the ledger records human approvals, so a
  // torn write or a redirected destination would corrupt authority state.
  // Publication also requires a captured prior identity (C9): the ledger is
  // replaced wholesale, so the object being superseded must be named.
  const leaf = inspectPersistedLeaf(path);
  if (leaf.kind === "contradiction") {
    throw new PersistedStateContradictionError(`approval ledger at ${path}: ${leaf.reason}`, path);
  }
  atomicWriteFile(path, JSON.stringify(ledger, null, 2), 0o600, {
    priorState:
      leaf.kind === "absent"
        ? { kind: "absent" }
        : { kind: "replace", identity: leaf.identity },
  });
}
