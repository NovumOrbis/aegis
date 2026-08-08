/**
 * Aegis Pattern Store — P4
 *
 * Extract and store execution patterns from completed runs.
 * JSONL storage compatible with Metaswarm knowledge-base schema.
 * Pattern fingerprint: deterministic hash over task keywords + node types + risk level.
 */

import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname } from "path";
import type { RiskLevel, DAGPlan } from "./decomposer.js";
import { jaccardSimilarity, fingerprintTask, SIMILARITY_THRESHOLD, type Pattern } from "./pattern-extractor.js";
import type { SubAgentRole } from "./node-execution-plan.js";
import type { ProjectContext } from "./project-context.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export interface DAGStructure {
  nodeCount: number;
  nodeTypes: string[];
  parallelRoots: number; // root nodes (no deps) = max initial parallelism
}

export interface ExecutionPattern {
  id: string;
  fingerprint: string;
  goal: string;
  riskLevel: RiskLevel;
  dag: DAGStructure;
  qualityScore: number;
  totalTokens: number;
  durationSeconds: number;
  createdAt: string;
  // Metaswarm knowledge-base compatible fields
  type: "success_pattern";
  tags: string[];
}

export interface FailurePattern {
  id: string;
  fingerprint: string;
  goal: string;
  riskLevel: RiskLevel;
  failureType: "static_audit" | "llm_judge" | "timeout" | "agent_error" | "consistency";
  description: string;
  mitigation: string;
  occurrences: number;
  firstSeen: string;
  lastSeen: string;
  type: "failure_pattern";
  tags: string[];
}

/**
 * A learned, reusable intra-node `parallel-split` partition (design §13). Distilled
 * from a `parallel-split` node that finished with both a high alignment score
 * (§13.2) and a Gold-or-better quality badge — a misaligned or low-quality split
 * is never learned from.
 */
export interface SplitPattern {
  type: "split_pattern";
  id: string;
  taskType: string; // NodeType
  /** Keyword list from extractKeywords() — Jaccard-matched against future tasks. */
  goalFingerprint: string[];
  splitStrategy: {
    subId: string;
    scope: string[];
    role: SubAgentRole;
    description: string;
  }[];
  alignmentScore: number; // 0-100 (§13.2)
  qualityScore: number; // from scoreExecution()
  tokenCost: number;
  reuseCount: number;
  extractedAt: string;
  executionId: string;
}

export type StoredPattern = ExecutionPattern | FailurePattern | Pattern | SplitPattern;

/** Outcome of saving a learned pattern through the dedup logic. */
export interface SaveResult {
  /** "inserted" — new entry; "updated" — replaced a similar lower-quality one;
   *  "reinforced" — a similar entry already existed with ≥ quality, kept as-is. */
  action: "inserted" | "updated" | "reinforced";
  pattern: Pattern;
}

export interface PatternMatch {
  pattern: ExecutionPattern;
  similarity: number; // 0-1
  reason: string;
}

// ─── Fingerprinting ──────────────────────────────────────────────────────────

export function computeFingerprint(
  goal: string,
  riskLevel: RiskLevel,
  nodeTypes: string[]
): string {
  const keywords = extractKeywords(goal);
  const sorted = [...nodeTypes].sort().join(",");
  const payload = `${keywords.join("|")}::${riskLevel}::${sorted}`;
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

export function extractKeywords(text: string): string[] {
  const stopWords = new Set(["a", "an", "the", "to", "for", "and", "or", "in", "of", "with", "on", "at"]);
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(w => w.length > 2 && !stopWords.has(w))
    .slice(0, 8); // top 8 keywords
}

function cosineSimilarity(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  const intersection = [...setA].filter(x => setB.has(x)).length;
  return intersection / Math.sqrt(setA.size * setB.size);
}

const VALID_RISK_LEVELS = new Set<RiskLevel>(["L1", "L2", "L3", "L4"]);
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Accept JSON records only; never carry attacker-controlled class instances into the store. */
function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return !Object.keys(value).some(key => DANGEROUS_KEYS.has(key));
}

function isRiskLevel(value: unknown): value is RiskLevel {
  return typeof value === "string" && VALID_RISK_LEVELS.has(value as RiskLevel);
}

function isDAGStructure(value: unknown): boolean {
  if (!isSafePlainRecord(value)) return false;
  return Number.isInteger(value.nodeCount) && (value.nodeCount as number) >= 0
    && Array.isArray(value.nodeTypes) && value.nodeTypes.every(type => typeof type === "string")
    && Number.isInteger(value.parallelRoots) && (value.parallelRoots as number) >= 0;
}

function isDAGPlanShape(value: unknown): boolean {
  if (!isSafePlainRecord(value)) return false;
  return typeof value.goal === "string"
    && isRiskLevel(value.risk_level)
    && Array.isArray(value.nodes)
    && value.nodes.every(node => isSafePlainRecord(node));
}

function isExecutionPatternShape(value: Record<string, unknown>): boolean {
  return typeof value.id === "string"
    && typeof value.fingerprint === "string"
    && typeof value.goal === "string"
    && isRiskLevel(value.riskLevel)
    && isDAGStructure(value.dag)
    && typeof value.qualityScore === "number" && Number.isFinite(value.qualityScore)
    && typeof value.totalTokens === "number" && Number.isFinite(value.totalTokens)
    && typeof value.durationSeconds === "number" && Number.isFinite(value.durationSeconds)
    && typeof value.createdAt === "string"
    && value.type === "success_pattern"
    && Array.isArray(value.tags) && value.tags.every(tag => typeof tag === "string");
}

function isFailurePatternShape(value: Record<string, unknown>): boolean {
  return typeof value.id === "string"
    && typeof value.fingerprint === "string"
    && typeof value.goal === "string"
    && isRiskLevel(value.riskLevel)
    && ["static_audit", "llm_judge", "timeout", "agent_error", "consistency"].includes(String(value.failureType))
    && typeof value.description === "string"
    && typeof value.mitigation === "string"
    && typeof value.occurrences === "number" && Number.isFinite(value.occurrences)
    && typeof value.firstSeen === "string"
    && typeof value.lastSeen === "string"
    && value.type === "failure_pattern"
    && Array.isArray(value.tags) && value.tags.every(tag => typeof tag === "string");
}

function isSplitPatternShape(value: Record<string, unknown>): boolean {
  return value.type === "split_pattern"
    && typeof value.id === "string"
    && typeof value.taskType === "string"
    && Array.isArray(value.goalFingerprint) && value.goalFingerprint.every(word => typeof word === "string")
    && Array.isArray(value.splitStrategy)
    && value.splitStrategy.every(item => {
      if (!isSafePlainRecord(item)) return false;
      return typeof item.subId === "string"
        && Array.isArray(item.scope) && item.scope.every(scope => typeof scope === "string")
        && typeof item.role === "string"
        && typeof item.description === "string";
    })
    && typeof value.alignmentScore === "number" && Number.isFinite(value.alignmentScore)
    && typeof value.qualityScore === "number" && Number.isFinite(value.qualityScore)
    && typeof value.tokenCost === "number" && Number.isFinite(value.tokenCost)
    && typeof value.reuseCount === "number" && Number.isFinite(value.reuseCount)
    && typeof value.extractedAt === "string"
    && typeof value.executionId === "string";
}

function isLearnedPatternShape(value: Record<string, unknown>): boolean {
  if (value.type !== "learned_pattern"
    || typeof value.id !== "string"
    || typeof value.goal !== "string"
    || !Array.isArray(value.fingerprint) || !value.fingerprint.every(word => typeof word === "string")
    || !isDAGPlanShape(value.dag)
    || !isSafePlainRecord(value.agentAssignments)
    || !isSafePlainRecord(value.approvalStrategy)
    || typeof value.qualityScore !== "number" || !Number.isFinite(value.qualityScore)
    || typeof value.tokenCost !== "number" || !Number.isFinite(value.tokenCost)
    || typeof value.durationSeconds !== "number" || !Number.isFinite(value.durationSeconds)
    || !isRiskLevel(value.riskLevel)
    || typeof value.executionId !== "string"
    || typeof value.extractedAt !== "string"
    || typeof value.reuseCount !== "number" || !Number.isFinite(value.reuseCount)) return false;

  const assignments = value.agentAssignments as Record<string, unknown>;
  if (!Object.values(assignments).every(assignment => {
    if (!isSafePlainRecord(assignment)) return false;
    return typeof assignment.type === "string" && typeof assignment.model === "string";
  })) return false;

  const approval = value.approvalStrategy as Record<string, unknown>;
  return Array.isArray(approval.humanRequiredNodes)
    && approval.humanRequiredNodes.every(nodeId => typeof nodeId === "string")
    && Array.isArray(approval.remediatedNodes)
    && approval.remediatedNodes.every(item => {
      if (!isSafePlainRecord(item)) return false;
      return typeof item.nodeId === "string" && typeof item.action === "string";
    });
}

function isValidStoredPattern(value: unknown): value is StoredPattern {
  if (!isSafePlainRecord(value) || typeof value.type !== "string") return false;
  switch (value.type) {
    case "success_pattern": return isExecutionPatternShape(value);
    case "failure_pattern": return isFailurePatternShape(value);
    case "split_pattern": return isSplitPatternShape(value);
    case "learned_pattern": return isLearnedPatternShape(value);
    default: return false;
  }
}

/**
 * Load a JSONL pattern file from disk. A single malformed line must never
 * take down the whole store — it's skipped with a warning, every
 * well-formed pattern around it is kept.
 */
function loadPatternsFromFile(path: string): StoredPattern[] {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
  const patterns: StoredPattern[] = [];
  lines.forEach((line, i) => {
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isValidStoredPattern(parsed)) {
        process.stderr.write(`[aegis] PatternStore: skipping invalid line ${i + 1} in ${path}: invalid pattern shape\n`);
        return;
      }
      patterns.push(parsed);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[aegis] PatternStore: skipping corrupt line ${i + 1} in ${path}: ${reason}\n`);
    }
  });
  return patterns;
}

/** Best learned pattern whose fingerprint Jaccard-matches `fp` (§13.4-equivalent for learned patterns). */
function bestLearnedMatch(fp: string[], patterns: Pattern[]): { pattern: Pattern; similarity: number } | null {
  let best: { pattern: Pattern; similarity: number } | null = null;
  for (const pattern of patterns) {
    const similarity = jaccardSimilarity(fp, pattern.fingerprint);
    if (similarity >= SIMILARITY_THRESHOLD && (!best || similarity > best.similarity)) {
      best = { pattern, similarity };
    }
  }
  return best;
}

/** Best SplitPattern whose goalFingerprint Jaccard-matches `keywords`. */
function bestSplitMatch(keywords: string[], patterns: SplitPattern[]): SplitPattern | null {
  let best: SplitPattern | null = null;
  let bestSimilarity = 0;
  for (const pattern of patterns) {
    const similarity = jaccardSimilarity(keywords, pattern.goalFingerprint);
    if (similarity >= SIMILARITY_THRESHOLD && similarity > bestSimilarity) {
      best = pattern;
      bestSimilarity = similarity;
    }
  }
  return best;
}

// ─── Pattern Store ────────────────────────────────────────────────────────────

export class PatternStore {
  private readonly path: string;
  private readonly sharedPath: string | undefined;
  private patterns: StoredPattern[] = [];
  private sharedPatterns: StoredPattern[] = [];

  /**
   * `sharedPath` is the optional global tier (design D3/§8): a project-local
   * store always writes only to `storePath`; lookups consult `storePath`
   * first and fall back to `sharedPath` only when the project has no match of
   * its own. Omitting `sharedPath` reproduces pre-v4.0 single-tier behavior.
   */
  constructor(storePath = ".aegis/patterns.jsonl", sharedPath?: string) {
    this.path = storePath;
    this.sharedPath = sharedPath;
    this.patterns = loadPatternsFromFile(this.path);
    this.sharedPatterns = sharedPath ? loadPatternsFromFile(sharedPath) : [];
  }

  /** Record a successful execution as a pattern. */
  recordSuccess(
    executionId: string,
    plan: DAGPlan,
    qualityScore: number,
    totalTokens: number,
    durationSeconds: number
  ): ExecutionPattern {
    const nodeTypes = plan.nodes.map(n => n.type);
    const fingerprint = computeFingerprint(plan.goal, plan.risk_level, nodeTypes);

    const pattern: ExecutionPattern = {
      id: `pat_${executionId}`,
      fingerprint,
      goal: plan.goal,
      riskLevel: plan.risk_level,
      dag: {
        nodeCount: plan.nodes.length,
        nodeTypes,
        parallelRoots: plan.nodes.filter(n => n.depends_on.length === 0).length,
      },
      qualityScore,
      totalTokens,
      durationSeconds,
      createdAt: new Date().toISOString(),
      type: "success_pattern",
      tags: extractKeywords(plan.goal),
    };

    this.append(pattern);
    return pattern;
  }

  /**
   * Save a learned (P4) pattern with Jaccard deduplication. If a learned
   * pattern with fingerprint similarity ≥ SIMILARITY_THRESHOLD already exists,
   * update it in place rather than inserting a duplicate — keeping whichever
   * version has the higher quality score and bumping its reuse counter.
   */
  save(pattern: Pattern): SaveResult {
    const existing = this.patterns.find(
      (p): p is Pattern =>
        p.type === "learned_pattern" &&
        jaccardSimilarity(p.fingerprint, pattern.fingerprint) >= SIMILARITY_THRESHOLD
    );

    if (existing) {
      if (pattern.qualityScore > existing.qualityScore) {
        // New run is better — replace, preserving the accumulated reuse count.
        const replacement: Pattern = { ...pattern, reuseCount: existing.reuseCount + 1 };
        this.patterns[this.patterns.indexOf(existing)] = replacement;
        this.persist();
        return { action: "updated", pattern: replacement };
      }
      // Existing run is as good or better — keep it, record the recurrence.
      existing.reuseCount += 1;
      this.persist();
      return { action: "reinforced", pattern: existing };
    }

    this.append(pattern);
    return { action: "inserted", pattern };
  }

  /** All learned (P4) patterns. */
  getLearnedPatterns(): Pattern[] {
    return this.patterns.filter((p): p is Pattern => p.type === "learned_pattern");
  }

  /**
   * Convergence guard for P4 strategy adaptation: when a task matching a learned
   * pattern regresses (a sub-Gold run — the kind the learning loop refuses to
   * save), reset that pattern's reuse streak to 0 so any adapted approval
   * downgrade reverts. The pattern must re-earn MIN_REUSE_FOR_ADAPTATION fresh
   * Gold+ reuses before adaptation fires again, preventing oscillation.
   * Returns true if a matching pattern was reset.
   */
  resetAdaptation(goal: string): boolean {
    const match = this.findLearnedPattern(goal);
    if (!match) return false;
    match.pattern.reuseCount = 0;
    match.pattern.lastFailureAt = new Date().toISOString();
    this.persist();
    return true;
  }

  /**
   * Best learned pattern whose fingerprint matches the goal (Jaccard ≥
   * threshold). Project-local patterns are checked first; the shared tier
   * (design D3) is consulted only when the project has no match of its own —
   * a project's own learning always wins over a shared, less-specific hit.
   */
  findLearnedPattern(goal: string): { pattern: Pattern; similarity: number } | null {
    const fp = fingerprintTask(goal);
    const local = bestLearnedMatch(fp, this.getLearnedPatterns());
    if (local) return local;
    if (!this.sharedPath) return null;
    return bestLearnedMatch(fp, this.getSharedLearnedPatterns());
  }

  /** Learned patterns available in the global shared store (empty when no `sharedPath`). */
  getSharedLearnedPatterns(): Pattern[] {
    return this.sharedPatterns.filter((p): p is Pattern => p.type === "learned_pattern");
  }

  /**
   * Promote a project-local pattern into the global shared store (design §8) —
   * deliberate, per-pattern opt-in; patterns never bleed across projects
   * automatically. Re-uses `save()`/`saveSplitPattern()` for their Jaccard-dedup
   * semantics; success/failure patterns have no learned-pattern dedup concept
   * and are appended to the shared store as-is.
   */
  sharePattern(patternId: string, ctx: ProjectContext): void {
    const pattern = this.patterns.find((p) => p.id === patternId);
    if (!pattern) {
      throw new Error(`Aegis: PatternStore: no pattern with id "${patternId}" in this project's store.`);
    }
    const sharedStore = new PatternStore(ctx.sharedPatternsPath);
    if (pattern.type === "learned_pattern") {
      sharedStore.save(pattern);
    } else if (pattern.type === "split_pattern") {
      sharedStore.saveSplitPattern(pattern);
    } else {
      sharedStore.append(pattern);
    }
  }

  /** Record a failure pattern (merges with existing same-fingerprint failures). */
  recordFailure(
    executionId: string,
    goal: string,
    riskLevel: RiskLevel,
    failureType: FailurePattern["failureType"],
    description: string,
    mitigation: string,
    nodeTypes: string[]
  ): FailurePattern {
    const fingerprint = computeFingerprint(goal, riskLevel, nodeTypes);
    const now = new Date().toISOString();

    // Merge with existing failure pattern if fingerprint matches
    const existing = this.patterns.find(
      p => p.type === "failure_pattern" && p.fingerprint === fingerprint
    ) as FailurePattern | undefined;

    if (existing) {
      existing.occurrences += 1;
      existing.lastSeen = now;
      this.persist();
      return existing;
    }

    const pattern: FailurePattern = {
      id: `fail_${executionId}`,
      fingerprint,
      goal,
      riskLevel,
      failureType,
      description,
      mitigation,
      occurrences: 1,
      firstSeen: now,
      lastSeen: now,
      type: "failure_pattern",
      tags: extractKeywords(goal),
    };

    this.append(pattern);
    return pattern;
  }

  /** Find similar successful patterns for a new task. */
  findSimilar(goal: string, riskLevel: RiskLevel, topK = 3): PatternMatch[] {
    const keywords = extractKeywords(goal);
    const successes = this.patterns.filter(
      (p): p is ExecutionPattern => p.type === "success_pattern"
    );

    const scored = successes.map(pattern => {
      const patternKeywords = pattern.tags;
      const keywordSim = cosineSimilarity(keywords, patternKeywords);
      const riskBonus = pattern.riskLevel === riskLevel ? 0.1 : 0;
      const qualityBonus = (pattern.qualityScore / 100) * 0.1;
      const similarity = Math.min(1, keywordSim + riskBonus + qualityBonus);

      return {
        pattern,
        similarity,
        reason: `${Math.round(keywordSim * 100)}% keyword overlap, quality=${pattern.qualityScore}`,
      };
    });

    return scored
      .filter(m => m.similarity > 0.1)
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, topK);
  }

  /** Return failure patterns relevant to a goal (for pre-flight risk checks). */
  findRelevantFailures(goal: string, topK = 3): FailurePattern[] {
    const keywords = extractKeywords(goal);
    const failures = this.patterns.filter(
      (p): p is FailurePattern => p.type === "failure_pattern"
    );

    return failures
      .map(f => ({ f, sim: cosineSimilarity(keywords, f.tags) }))
      .filter(x => x.sim > 0.1)
      .sort((a, b) => b.f.occurrences - a.f.occurrences || b.sim - a.sim)
      .slice(0, topK)
      .map(x => x.f);
  }

  /** All stored patterns. */
  getAll(): StoredPattern[] {
    return [...this.patterns];
  }

  getSuccessPatterns(): ExecutionPattern[] {
    return this.patterns.filter((p): p is ExecutionPattern => p.type === "success_pattern");
  }

  getFailurePatterns(): FailurePattern[] {
    return this.patterns.filter((p): p is FailurePattern => p.type === "failure_pattern");
  }

  /**
   * Save a SplitPattern with Jaccard dedup on `goalFingerprint` (design §13.3):
   * a match ≥ SIMILARITY_THRESHOLD is treated as the same split — keep whichever
   * version has the higher qualityScore and bump the reuse counter. Otherwise
   * insert a new entry.
   */
  saveSplitPattern(pattern: SplitPattern): void {
    const idx = this.patterns.findIndex(
      (p): p is SplitPattern =>
        p.type === "split_pattern" &&
        jaccardSimilarity(p.goalFingerprint, pattern.goalFingerprint) >= SIMILARITY_THRESHOLD
    );

    if (idx >= 0) {
      const existing = this.patterns[idx] as SplitPattern;
      const reuseCount = existing.reuseCount + 1;
      this.patterns[idx] = existing.qualityScore >= pattern.qualityScore
        ? { ...existing, reuseCount }
        : { ...pattern, reuseCount };
      this.persist();
      return;
    }

    this.append(pattern);
  }

  /**
   * Best SplitPattern whose goalFingerprint Jaccard-matches `keywords` (§13.4).
   * Project-local split patterns are checked first; the shared tier is
   * consulted only when the project has no match of its own.
   */
  findSplitPattern(keywords: string[]): SplitPattern | null {
    const local = bestSplitMatch(keywords, this.listSplitPatterns());
    if (local) return local;
    if (!this.sharedPath) return null;
    return bestSplitMatch(keywords, this.getSharedSplitPatterns());
  }

  /** All stored split patterns. */
  listSplitPatterns(): SplitPattern[] {
    return this.patterns.filter((p): p is SplitPattern => p.type === "split_pattern");
  }

  /** Split patterns available in the global shared store (empty when no `sharedPath`). */
  getSharedSplitPatterns(): SplitPattern[] {
    return this.sharedPatterns.filter((p): p is SplitPattern => p.type === "split_pattern");
  }

  // ── Private ────────────────────────────────────────────────────────────────

  /** Append a pattern to this store's file. Public so `sharePattern` can append into a sibling store. */
  append(pattern: StoredPattern): void {
    this.patterns.push(pattern);
    const dir = dirname(this.path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(this.path, JSON.stringify(pattern) + "\n", { flag: "a", encoding: "utf8" });
  }

  private persist(): void {
    if (!existsSync(dirname(this.path))) mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, this.patterns.map(p => JSON.stringify(p)).join("\n") + "\n", "utf8");
  }
}
