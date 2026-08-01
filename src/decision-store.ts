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

import { join } from "path";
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
import {
  inspectPersistedLeaf,
  PersistedStateContradictionError,
  securePersistedSnapshot,
} from "./persisted-append.js";

/** Path of an execution's persisted PolicyDecision. */
export function decisionPath(decisionsDir: string, executionId: string): string {
  assertValidExecutionId(executionId, "decision path"); // U034: before path use
  return join(decisionsDir, `${executionId}.json`);
}

/** Stable identity of the plan a decision was made against. */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, canonicalize(entry)])
    );
  }
  return value;
}

export function computePlanHash(plan: { nodes: { id: string }[] } | undefined): string | undefined {
  if (!plan) return undefined;
  const normalized = {
    ...plan,
    nodes: [...plan.nodes].sort((a, b) => a.id.localeCompare(b.id)),
  };
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(normalized)))
    .digest("hex");
}

export type PersistedPolicyDecision = PolicyDecision & {
  planHash: string;
  decisionId: string;
};

/** Maximum lifetime of an execution authority record. */
export const MAX_ENFORCEMENT_DECISION_AGE_MS = 24 * 60 * 60 * 1000;

/** Stamp all identity fields before a decision crosses an authority boundary. */
export function stampDecision(decision: PolicyDecision, planHash: string): PersistedPolicyDecision {
  const withPlan = { ...decision, planHash };
  return { ...withPlan, decisionId: computeDecisionId(withPlan) };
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
  opts: { planHash: string }
): void {
  const stamped = stampDecision(decision, opts.planHash);
  // Zero-overwrite authority: an authority record already at this path must be
  // accounted for before it can be replaced.
  const leaf = inspectPersistedLeaf(path);
  if (leaf.kind === "contradiction") {
    throw new PersistedStateContradictionError(`decision at ${path}: ${leaf.reason}`, path);
  }
  atomicWriteFile(path, JSON.stringify(stamped, null, 2), 0o600, {
    priorState:
      leaf.kind === "absent"
        ? { kind: "absent" }
        : { kind: "replace", identity: leaf.identity },
  });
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
  const leaf = inspectPersistedLeaf(path);
  if (leaf.kind === "absent") return null;
  if (leaf.kind === "contradiction") {
    throw new PersistedStateContradictionError(`decision at ${path}: ${leaf.reason}`, path);
  }
  const snapshot = securePersistedSnapshot(path, "decision-read");
  if (snapshot === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(snapshot.toString("utf8"));
  } catch (err) {
    throw new PersistedStateContradictionError(
      `decision at ${path} is malformed: ${err instanceof Error ? err.message : String(err)}`,
      path
    );
  }
  if (
    parsed &&
    typeof parsed === "object" &&
    typeof (parsed as PolicyDecision).nodes === "object" &&
    (parsed as PolicyDecision).nodes !== null
  ) {
    return parsed as PolicyDecision;
  }
  throw new PersistedStateContradictionError(
    `decision at ${path} carries no node capability map`,
    path
  );
}

export type LoadDecisionResult =
  | { ok: true; decision: PolicyDecision; decisionId: string }
  | {
      ok: false;
      /**
       * `decision_absent` means nothing is there. `decision_contradiction`
       * means something IS there that contradicts what a decision must be — a
       * symlink, a dangling leaf, or an unreadable object. The two must never
       * be reported with the same code.
       */
      code: DenyCode | "decision_absent" | "decision_contradiction";
      reason: string;
    };

/**
 * Load and validate a decision against the identity it must be bound to.
 *
 * Every failure is typed and explicit. Nothing is mutated and no work is
 * authorized on a failure path — validation completes before the decision can
 * reach an executor.
 */
export function loadBoundDecision(path: string, binding: DecisionBinding): LoadDecisionResult {
  // A dangling symlink at the decision leaf used to read as ordinary absence,
  // because `existsSync` follows links. A hostile leaf substitution was
  // therefore indistinguishable from "nothing here". It is now its own code.
  const leaf = inspectPersistedLeaf(path);
  if (leaf.kind === "absent") {
    return { ok: false, code: "decision_absent", reason: `no decision at ${path}` };
  }
  if (leaf.kind === "contradiction") {
    return {
      ok: false,
      code: "decision_contradiction",
      reason: `decision at ${path} contradicts an authority record: ${leaf.reason}`,
    };
  }
  let raw: unknown;
  try {
    const snapshot = securePersistedSnapshot(path, "bound-decision-read");
    if (snapshot === null) {
      return { ok: false, code: "decision_absent", reason: `no decision at ${path}` };
    }
    raw = JSON.parse(snapshot.toString("utf8"));
  } catch (err) {
    return {
      ok: false,
      code: "decision_unreadable",
      reason: `decision at ${path} is unreadable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const validated = validateDecision(raw, { ...binding, requireDecisionId: true });
  if (!validated.ok) return validated;
  return { ok: true, decision: validated.decision, decisionId: validated.decisionId };
}
