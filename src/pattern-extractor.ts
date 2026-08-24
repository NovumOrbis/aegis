/**
 * Aegis Execution Pattern Extractor — P4 (Learn)
 *
 * Closes the learning loop: after a high-quality execution completes, distil a
 * reusable Pattern from the audit log so future similar tasks can reuse the
 * proven DAG instead of paying for a fresh LLM decomposition.
 *
 * Two tasks are "similar" when their keyword fingerprints share ≥ 60% of their
 * combined vocabulary (Jaccard). 60% is chosen because Jaccard is symmetric —
 * it penalises both missing AND extra keywords — so for typical 3–6-keyword
 * goals, 0.60 means roughly two-thirds of the combined vocabulary overlaps:
 * high enough to keep unrelated tasks apart ("refactor auth" vs "deploy k8s" →
 * 0.0) yet low enough to cluster genuine rephrasings ("refactor the auth
 * module" vs "refactor auth module" → 1.0). For longer goals Jaccard trends
 * lower, so 0.50 may serve better there; the value is exposed as a constant.
 */

import { BADGE_THRESHOLDS, scoreExecution, type QualityScore } from "./quality-scorer.js";
import type { AuditLog } from "./audit-log.js";
import type { DAGPlan, RiskLevel } from "./decomposer.js";
import { isLearningEligible } from "./verification-state.js";

/**
 * Admission predicate for newly durable learned patterns. The caller retains
 * the existing Gold threshold; Authority 1 owns the verification-state rule.
 */
export function isPatternExtractionEligible(
  quality: Pick<QualityScore, "score" | "verificationState">,
): boolean {
  return quality.score >= BADGE_THRESHOLDS.Gold && isLearningEligible(quality.verificationState);
}

// ─── Tunables ─────────────────────────────────────────────────────────────────

/** Jaccard similarity at/above which two fingerprints are "the same task". */
export const SIMILARITY_THRESHOLD = 0.6;

const STOPWORDS = new Set([
  "a", "an", "the", "to", "for", "and", "or", "in", "of", "with", "on", "at",
  "is", "are", "be", "this", "that", "by", "from", "as", "it", "its", "into",
  "then", "than", "but", "so", "if", "we", "you", "our", "your", "use", "using",
  "via", "per", "out", "up", "do", "does",
]);

// ─── Types ──────────────────────────────────────────────────────────────────

/** Per-node agent assignment recovered from NODE_STARTED events. */
export interface AgentAssignment {
  type: string;
  model: string;
}

/** Which nodes required intervention, and the full remediation trail. */
export interface ApprovalStrategy {
  /** Nodes that hit a `human_required` remediation decision. */
  humanRequiredNodes: string[];
  /** Every remediation decision recorded during the run, in order. */
  remediatedNodes: Array<{ nodeId: string; action: string }>;
}

/**
 * A distilled, reusable execution pattern. Stored by PatternStore and keyed for
 * lookup by its keyword `fingerprint`.
 */
export interface Pattern {
  id: string;
  type: "learned_pattern";
  goal: string;
  /** Normalised keyword set used for Jaccard similarity matching. */
  fingerprint: string[];
  /** The full successful DAG — reusable as-is for similar future tasks. */
  dag: DAGPlan;
  /** Which agent/model handled each node. */
  agentAssignments: Record<string, AgentAssignment>;
  /** Which nodes needed human intervention (and the remediation trail). */
  approvalStrategy: ApprovalStrategy;
  qualityScore: number;
  tokenCost: number;
  durationSeconds: number;
  riskLevel: RiskLevel;
  /** Provenance: the execution this pattern was distilled from. */
  executionId: string;
  extractedAt: string;
  /** How many times a matching task has reinforced/updated this pattern. */
  reuseCount: number;
  /** Set by PatternStore.resetAdaptation when a matching task regressed (P4 guard). */
  lastFailureAt?: string;
}

// ─── Fingerprinting ───────────────────────────────────────────────────────────

/**
 * Light suffix stemmer — collapses plurals and common verb forms to a shared
 * root so "tokens"/"token" and "refactoring"/"refactor" fingerprint identically.
 * Deliberately conservative (not Porter): consistency matters more than
 * linguistic correctness for fingerprint matching.
 */
function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return word.slice(0, -3) + "y";
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  // Strip "es" only after a sibilant (boxes→box, watches→watch); otherwise the
  // plural is a plain "s" (modules→module), handled below.
  if (word.length > 4 && /(s|x|z|ch|sh)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/**
 * Extract a normalised, deduped keyword set from a goal: lowercase → strip
 * punctuation → drop stopwords and sub-3-char tokens → stem → dedupe.
 */
export function fingerprintTask(goal: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of goal.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/)) {
    if (raw.length < 3 || STOPWORDS.has(raw)) continue;
    const stemmed = stem(raw);
    if (stemmed.length < 3 || STOPWORDS.has(stemmed) || seen.has(stemmed)) continue;
    seen.add(stemmed);
    out.push(stemmed);
  }
  return out;
}

/** Jaccard similarity (|A∩B| / |A∪B|) of two keyword sets. 0 when both empty. */
export function jaccardSimilarity(a: string[], b: string[]): number {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size === 0 && setB.size === 0) return 0;
  let intersection = 0;
  for (const x of setA) if (setB.has(x)) intersection++;
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

// ─── Extraction ─────────────────────────────────────────────────────────────

/**
 * Read the audit log for `executionId` and distil a reusable Pattern from it.
 * Does not gate on quality — the caller decides whether the pattern is worth
 * saving (the bridge saves only Gold-or-better runs).
 */
export function extractPattern(executionId: string, log: AuditLog, dag: DAGPlan): Pattern {
  const events = log.read(executionId);

  const agentAssignments: Record<string, AgentAssignment> = {};
  const remediatedNodes: Array<{ nodeId: string; action: string }> = [];
  const humanRequiredNodes = new Set<string>();
  let tokenCost = 0;
  let firstTs: string | null = null;
  let lastTs: string | null = null;

  for (const event of events) {
    firstTs ??= event.ts;
    lastTs = event.ts;

    if (event.event === "NODE_STARTED") {
      const ns = event as typeof event & { node_id?: string; node_type?: string; model?: string };
      if (ns.node_id) {
        agentAssignments[ns.node_id] = { type: ns.node_type ?? "unknown", model: ns.model ?? "unknown" };
      }
    } else if (event.event === "NODE_COMPLETED") {
      tokenCost += (event as typeof event & { tokens_used?: number }).tokens_used ?? 0;
    } else if (event.event === "AUDIT_FAIL") {
      const af = event as typeof event & { node_id?: string; remediation_action?: string };
      if (af.node_id && af.remediation_action !== undefined) {
        remediatedNodes.push({ nodeId: af.node_id, action: af.remediation_action });
        if (af.remediation_action === "human_required") humanRequiredNodes.add(af.node_id);
      }
    }
  }

  const durationSeconds = firstTs && lastTs
    ? Math.round((new Date(lastTs).getTime() - new Date(firstTs).getTime()) / 1000)
    : 0;
  const quality = scoreExecution(executionId, log);

  return {
    id: `lpat_${executionId}`,
    type: "learned_pattern",
    goal: dag.goal,
    fingerprint: fingerprintTask(dag.goal),
    dag,
    agentAssignments,
    approvalStrategy: {
      humanRequiredNodes: [...humanRequiredNodes],
      remediatedNodes,
    },
    qualityScore: quality.score,
    tokenCost,
    durationSeconds,
    riskLevel: dag.risk_level,
    executionId,
    extractedAt: new Date().toISOString(),
    reuseCount: 0,
  };
}
