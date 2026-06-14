/**
 * Aegis Cost Ledger — P3
 *
 * Track token consumption per Agent / Task / Turn.
 * Budget enforcement and anomaly detection (> 2σ deviation from history).
 */

import { readFileSync, writeFileSync, existsSync } from "fs";
import { dirname } from "path";
import { mkdirSync } from "fs";

// ─── Types ──────────────────────────────────────────────────────────────────

export interface TokenBudget {
  nodeId: string;
  nodeType: string;
  estimatedTokens: number;
}

export interface TokenUsage {
  nodeId: string;
  nodeType: string;
  tokensUsed: number;
  durationMs: number;
  timestamp: string;
}

export interface CostStats {
  nodeId: string;
  executionCount: number;
  avgTokens: number;
  stdDevTokens: number;
  minTokens: number;
  maxTokens: number;
  avgDurationMs: number;
}

export interface BudgetCheckResult {
  passed: boolean;
  overBudget: boolean;
  percentageOfBudget: number;
  anomaly: boolean;
  anomalyFactor: number; // σ multiplier from mean
  message: string;
}

// ─── Cost Ledger ─────────────────────────────────────────────────────────────

export class CostLedger {
  private readonly path: string;
  private history: TokenUsage[] = [];

  constructor(ledgerPath = ".aegis/cost-ledger.jsonl") {
    this.path = ledgerPath;
    this.loadHistory();
  }

  record(usage: TokenUsage): void {
    this.history.push(usage);
    const dir = dirname(this.path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(this.path, JSON.stringify(usage) + "\n", { flag: "a", encoding: "utf8" });
  }

  /** Check if a node's token usage fits within budget and isn't anomalous. */
  checkBudget(usage: TokenUsage, budget: TokenBudget): BudgetCheckResult {
    const overBudget = usage.tokensUsed > budget.estimatedTokens;
    const percentage = (usage.tokensUsed / budget.estimatedTokens) * 100;

    // Anomaly detection: > 2σ from historical mean
    const stats = this.getStats(usage.nodeId);
    const anomaly = stats !== null && usage.tokensUsed > stats.avgTokens + 2 * stats.stdDevTokens;
    const anomalyFactor = stats ? (usage.tokensUsed - stats.avgTokens) / (stats.stdDevTokens || 1) : 0;

    const message = overBudget
      ? `Over budget: ${usage.tokensUsed} tokens vs ${budget.estimatedTokens} estimated (${percentage.toFixed(1)}%)`
      : anomaly
        ? `Anomaly: ${usage.tokensUsed} tokens (${(anomalyFactor).toFixed(1)}σ above mean)`
        : `Within budget: ${usage.tokensUsed} / ${budget.estimatedTokens} tokens`;

    return {
      passed: !overBudget && !anomaly,
      overBudget,
      percentageOfBudget: percentage,
      anomaly,
      anomalyFactor,
      message,
    };
  }

  /** Get statistics for a node across all executions. */
  getStats(nodeId: string): CostStats | null {
    const executions = this.history.filter(u => u.nodeId === nodeId);
    if (executions.length === 0) return null;

    const tokens = executions.map(e => e.tokensUsed);
    const durations = executions.map(e => e.durationMs);

    const avg = tokens.reduce((a, b) => a + b, 0) / tokens.length;
    const variance = tokens.reduce((sum, t) => sum + Math.pow(t - avg, 2), 0) / tokens.length;
    const stdDev = Math.sqrt(variance);

    const avgDur = durations.reduce((a, b) => a + b, 0) / durations.length;

    return {
      nodeId,
      executionCount: executions.length,
      avgTokens: Math.round(avg),
      stdDevTokens: Math.round(stdDev),
      minTokens: Math.min(...tokens),
      maxTokens: Math.max(...tokens),
      avgDurationMs: Math.round(avgDur),
    };
  }

  /** Total tokens across all recorded executions. */
  getTotalTokens(): number {
    return this.history.reduce((sum, u) => sum + u.tokensUsed, 0);
  }

  /** Get all usage history for reporting. */
  getHistory(): TokenUsage[] {
    return [...this.history];
  }

  private loadHistory(): void {
    if (!existsSync(this.path)) return;
    const lines = readFileSync(this.path, "utf8").split("\n").filter(Boolean);
    this.history = lines.map(line => JSON.parse(line) as TokenUsage);
  }
}

// ─── Utility: estimate vs actual comparison ──────────────────────────────────

export interface EstimateVsActual {
  nodeId: string;
  estimated: number;
  actual: number;
  variance: number;
  variancePercent: number;
}

export function compareEstimates(
  actual: TokenUsage[],
  budgets: TokenBudget[]
): EstimateVsActual[] {
  const budgetMap = new Map(budgets.map(b => [b.nodeId, b.estimatedTokens]));
  const actualMap = new Map<string, number>();

  for (const usage of actual) {
    const current = actualMap.get(usage.nodeId) ?? 0;
    actualMap.set(usage.nodeId, current + usage.tokensUsed);
  }

  const result: EstimateVsActual[] = [];
  for (const [nodeId, estimated] of budgetMap) {
    const actual = actualMap.get(nodeId) ?? 0;
    const variance = actual - estimated;
    const variancePercent = (variance / estimated) * 100;
    result.push({ nodeId, estimated, actual, variance, variancePercent });
  }
  return result;
}
