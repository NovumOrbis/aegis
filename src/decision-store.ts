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
 * Loading is fail-soft (a missing/corrupt file returns null); `execute-node`
 * falls back to re-evaluating the policy so enforcement is never silently
 * skipped just because the file is absent.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import type { PolicyDecision } from "./policy-gate.js";

/** Path of an execution's persisted PolicyDecision. */
export function decisionPath(decisionsDir: string, executionId: string): string {
  return join(decisionsDir, `${executionId}.json`);
}

/** Persist a PolicyDecision (creates the parent dir, mode 0700/0600). */
export function saveDecision(path: string, decision: PolicyDecision): void {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(decision, null, 2), { encoding: "utf8", mode: 0o600 });
}

/**
 * Load a persisted PolicyDecision; returns null when the file is absent or
 * malformed. A decision is only accepted when it carries a `nodes` map (the
 * field execution enforcement actually reads) so a truncated/garbage file is
 * treated as "no decision" rather than a permissive empty grant.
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
