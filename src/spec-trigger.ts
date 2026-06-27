/**
 * Aegis Spec Refinement — trigger heuristic (v4.3, design §2).
 *
 * Deterministic baseline (P2): a goal earns a `specNeedScore` from cheap textual
 * signals, and refinement engages iff the score clears a threshold. Explicit
 * flags always win (`--spec` / `--no-spec`), and non-interactive runs never open
 * a dialogue (S3/S8). The LLM never *decides* engagement — the score is computed
 * here and logged in SPEC_STARTED, so the choice is auditable and tunable.
 *
 * The whole point is to avoid friction where none is needed: a precise task that
 * names an existing artifact ("review src/auth.ts") skips refinement; a vague
 * creation task ("build a Todo API") engages it.
 */

import { RISK_SEVERITY, type DAGPlan, type RiskLevel } from "./decomposer.js";

// ─── Inputs / outputs ──────────────────────────────────────────────────────

export interface SpecTriggerInput {
  goal: string;
  riskLevel?: RiskLevel;    // from Step-1 classification, if known
  forceSpec?: boolean;      // --spec
  noSpec?: boolean;         // --no-spec
  interactive?: boolean;    // false in CI / no-TTY / AEGIS_NO_INTERACTION (default true)
}

export interface SpecTriggerResult {
  engage: boolean;
  score: number;            // 0–100 "how much this goal needs clarifying"
  reason: string;
}

/** Engage when the computed need-score is at least this (design §2). */
export const SPEC_ENGAGE_THRESHOLD = 50;

// ─── Signal lexicons ───────────────────────────────────────────────────────

const CREATION_VERBS = [
  "build", "implement", "create", "add", "design", "make", "develop", "write", "set up", "setup",
];

/** Precise verbs that act on a *named* artifact — already-precise work. */
const PRECISE_VERBS = [
  "review", "fix", "rename", "delete", "remove", "update", "refactor", "edit",
  "document", "format", "lint", "revert", "bump", "tweak",
];

const MULTI_COMPONENT_NOUNS = [
  "api", "service", "system", "pipeline", "feature", "platform", "framework",
  "backend", "frontend", "database", "dashboard", "integration", "workflow",
];

/** Language that signals acceptance criteria are already written into the goal. */
const ACCEPTANCE_MARKERS = [
  "should", "must", "given", "when", "then", "acceptance", "criteria", "so that",
];

// ─── Detectors ─────────────────────────────────────────────────────────────

function wordCount(goal: string): number {
  return goal.trim().split(/\s+/).filter(Boolean).length;
}

function firstWord(goal: string): string {
  return (goal.trim().split(/\s+/)[0] ?? "").toLowerCase().replace(/[^a-z]/g, "");
}

function hasCreationVerb(lower: string): boolean {
  return CREATION_VERBS.some((v) => new RegExp(`\\b${v.replace(/ /g, "\\s+")}\\b`).test(lower));
}

function hasMultiComponent(lower: string): boolean {
  if (MULTI_COMPONENT_NOUNS.some((n) => new RegExp(`\\b${n}\\b`).test(lower))) return true;
  // " and " joining two clauses suggests more than one component.
  return /\band\b/.test(lower);
}

function hasAcceptanceLanguage(goal: string): boolean {
  const lower = goal.toLowerCase();
  if (ACCEPTANCE_MARKERS.some((m) => new RegExp(`\\b${m}\\b`).test(lower))) return true;
  // A numbered / bulleted list reads as pre-written criteria.
  return /(^|\n)\s*(\d+[.)]|[-*])\s+/.test(goal);
}

/**
 * Does the goal name a specific existing artifact — a file path, a dotted
 * filename, an ALL-CAPS doc (README/LICENSE), a quoted identifier, or a
 * code-ish `symbol()`? Naming a concrete target is what makes a task precise.
 */
export function namesSpecificArtifact(goal: string): boolean {
  if (/[\w-]+\/[\w./-]+/.test(goal)) return true;          // path segment a/b
  if (/\b[\w-]+\.(ts|js|tsx|jsx|py|go|rs|java|json|ya?ml|md|txt|sh|css|html?)\b/i.test(goal)) return true;
  if (/\b(README|LICENSE|CHANGELOG|Makefile|Dockerfile|CLAUDE)\b/.test(goal)) return true;
  if (/["'`][^"'`]+["'`]/.test(goal)) return true;          // quoted identifier
  if (/\b\w+\(\)/.test(goal)) return true;                  // symbol()
  return false;
}

function isLongStructured(goal: string): boolean {
  return wordCount(goal) >= 40 && hasAcceptanceLanguage(goal);
}

// ─── Scorer (design §2 decision table) ─────────────────────────────────────

/**
 * Compute the engagement verdict with a full reason. Decision order:
 *   1. --no-spec        → skip
 *   2. not interactive  → skip (S8: an assumptions-only spec may still be made,
 *                          but no dialogue is opened here)
 *   3. --spec           → engage
 *   4. else score ≥ threshold → engage
 */
export function evaluateSpecTrigger(input: SpecTriggerInput): SpecTriggerResult {
  const goal = input.goal ?? "";
  const interactive = input.interactive !== false;

  if (input.noSpec) return { engage: false, score: 0, reason: "user opted out (--no-spec)" };
  if (!interactive) return { engage: false, score: 0, reason: "non-interactive run" };
  if (input.forceSpec) return { engage: true, score: 100, reason: "user requested (--spec)" };

  const lower = goal.toLowerCase();
  let score = 0;
  const signals: string[] = [];

  if (wordCount(goal) <= 8 && goal.trim().length > 0) { score += 25; signals.push("terse goal"); }
  if (hasCreationVerb(lower)) { score += 25; signals.push("creation verb"); }
  if (hasMultiComponent(lower)) { score += 20; signals.push("multi-component"); }
  if (!hasAcceptanceLanguage(goal)) { score += 20; signals.push("no acceptance criteria"); }
  if (RISK_SEVERITY[input.riskLevel ?? "L1"] >= RISK_SEVERITY.L3) { score += 15; signals.push("risk ≥ L3"); }

  // Strong negatives: a precise verb on a named artifact, or an already-detailed goal.
  if (PRECISE_VERBS.includes(firstWord(goal)) && namesSpecificArtifact(goal)) {
    score -= 60; signals.push("precise verb + named artifact");
  } else if (namesSpecificArtifact(goal)) {
    score -= 30; signals.push("names a specific artifact");
  }
  if (isLongStructured(goal)) { score -= 30; signals.push("long & structured"); }

  score = Math.max(0, Math.min(100, score));
  const engage = score >= SPEC_ENGAGE_THRESHOLD;
  return {
    engage,
    score,
    reason: `${engage ? "engage" : "skip"} (score ${score}: ${signals.join(", ") || "no strong signals"})`,
  };
}

/**
 * Boolean convenience used by the orchestrate skill / decomposer seam (the
 * shape the v4.3 task names). A `plan` may be passed for its `risk_level`; the
 * spec stage runs *before* full decomposition, so it's optional. `flags` carry
 * the `--spec` / `--no-spec` / interactivity overrides.
 */
export function shouldEngageSpecRefinement(
  goal: string,
  plan?: Pick<DAGPlan, "risk_level"> | null,
  flags: Pick<SpecTriggerInput, "forceSpec" | "noSpec" | "interactive"> = {}
): boolean {
  return evaluateSpecTrigger({
    goal,
    ...(plan?.risk_level ? { riskLevel: plan.risk_level } : {}),
    ...flags,
  }).engage;
}
