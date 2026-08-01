/**
 * Aegis Decision Store — persist a PolicyDecision so the execution path can
 * ENFORCE it (security fix C1).
 *
 * PolicyGate is evaluated up front (at `aegis schedule` / `aegis policy-eval`)
 * and shown to the human in the approval gate. Before this module, that decision
 * was thrown away after display: `execute-node` re-derived a model and ran every
 * node with its FULL tool allowlist, so the capability grants the human approved
 * were never applied. Persisting the decision here — keyed by execution id —
 * lets `execute-node` load the exact, approved `PolicyDecision` and hand it to
 * the SubAgentBridge for capability filtering and per-node approval enforcement.
 *
 * Layout mirrors approvals/checkpoints: `<project-root>/decisions/<exec_id>.json`.
 *
 * ## Security work B — what changed
 *
 * A persisted decision is an authority record, so reading one is a trust
 * decision. Previously the only check was "has a `nodes` object", which
 * accepted a decision belonging to a different execution, written against a
 * different plan, or arbitrarily old. Loading now binds identity
 * (`loadBoundDecision`) and every rejection is explicit and typed, so a
 * decision that fails validation can never reach the point where it would
 * authorize work. Writes are atomic and refuse to follow a symlink.
 */

import { existsSync, mkdirSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { createHash } from "crypto";
import type { PolicyDecision } from "./policy-gate.js";
import { atomicWriteFile } from "./atomic-file.js";
import { assertValidExecutionId } from "./execution-id.js";
import {
  computeDecisionId,
  validateDecision,
  type DecisionBinding,
  type DenyCode,
} from "./policy-decision-guard.js";

/** Path of an execution's persisted PolicyDecision. */
export function decisionPath(decisionsDir: string, executionId: string): string {
  assertValidExecutionId(executionId, "decision path"); // U034: before path use
  return join(decisionsDir, `${executionId}.json`);
}

/** Stable identity of the plan a decision was made against. */
export function computePlanHash(plan: { nodes: { id: string }[] } | undefined): string | undefined {
  if (!plan) return undefined;
  return createHash("sha256")
    .update(JSON.stringify(plan.nodes.map(n => n.id).sort()))
    .digest("hex");
}

/**
 * Persist a PolicyDecision (creates the parent dir, mode 0700/0600).
 *
 * The write is atomic (C10) and refuses to follow a symlink at the destination
 * (C2), so a crash cannot leave a half-written authority record and a planted
 * link cannot redirect it.
 */
export function saveDecision(
  path: string,
  decision: PolicyDecision,
  opts: { planHash?: string } = {}
): void {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamped: PolicyDecision & { planHash?: string; decisionId: string } = {
    ...decision,
    ...(opts.planHash !== undefined ? { planHash: opts.planHash } : {}),
    decisionId: computeDecisionId(decision),
  };
  atomicWriteFile(path, JSON.stringify(stamped, null, 2), 0o600);
}

/**
 * Load a persisted PolicyDecision; returns null when the file is absent or
 * malformed. A decision is only accepted when it carries a `nodes` map (the
 * field execution enforcement actually reads) so a truncated/garbage file is
 * treated as "no decision" rather than a permissive empty grant.
 *
 * NOTE: this unbound form performs no identity checking. Callers that know the
 * execution they are running — which is every enforcement path — should use
 * `loadBoundDecision` so a foreign, stale, or plan-mismatched decision is
 * rejected rather than obeyed.
 */
export function loadDecision(path: string): PolicyDecision | null {
  if (!existsSync(path)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as PolicyDecision).nodes === "object" &&
      (parsed as PolicyDecision).nodes !== null
    ) {
      return parsed as PolicyDecision;
    }
  } catch {
    // fall through to null
  }
  return null;
}

export type LoadDecisionResult =
  | { ok: true; decision: PolicyDecision; decisionId: string }
  | { ok: false; code: DenyCode | "decision_absent"; reason: string };

/**
 * Load and validate a decision against the identity it must be bound to.
 *
 * Every failure is typed and explicit. Nothing is mutated and no work is
 * authorized on a failure path — validation completes before the decision can
 * reach an executor.
 */
export function loadBoundDecision(path: string, binding: DecisionBinding): LoadDecisionResult {
  if (!existsSync(path)) {
    return { ok: false, code: "decision_absent", reason: `no decision at ${path}` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    return {
      ok: false,
      code: "decision_unreadable",
      reason: `decision at ${path} is unreadable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const validated = validateDecision(raw, binding);
  if (!validated.ok) return validated;
  return { ok: true, decision: validated.decision, decisionId: validated.decisionId };
}
