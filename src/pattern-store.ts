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

export type StoredPattern = ExecutionPattern | FailurePattern;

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

function extractKeywords(text: string): string[] {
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

// ─── Pattern Store ────────────────────────────────────────────────────────────

export class PatternStore {
  private readonly path: string;
  private patterns: StoredPattern[] = [];

  constructor(storePath = ".aegis/patterns.jsonl") {
    this.path = storePath;
    this.load();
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

  // ── Private ────────────────────────────────────────────────────────────────

  private append(pattern: StoredPattern): void {
    this.patterns.push(pattern);
    const dir = dirname(this.path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(this.path, JSON.stringify(pattern) + "\n", { flag: "a", encoding: "utf8" });
  }

  private persist(): void {
    if (!existsSync(dirname(this.path))) mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, this.patterns.map(p => JSON.stringify(p)).join("\n") + "\n", "utf8");
  }

  private load(): void {
    if (!existsSync(this.path)) return;
    const lines = readFileSync(this.path, "utf8").split("\n").filter(Boolean);
    this.patterns = lines.map(l => JSON.parse(l) as StoredPattern);
  }
}
