/**
 * Aegis Strategy Adapter — P4
 *
 * Uses Pattern Store and Agent profiles to adapt decomposition,
 * scheduling, approval thresholds, and cost estimates for new tasks.
 * All decisions are deterministic — no additional LLM calls (P2 principle).
 */

import type { DAGPlan, RiskLevel } from "./decomposer.js";
import type { PatternStore, ExecutionPattern } from "./pattern-store.js";
import type { AgentProfile } from "./quality-scorer.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export type AdaptationSource = "pattern_match" | "agent_profile" | "threshold_calibration" | "cost_calibration";

export interface AdaptationSuggestion {
  source: AdaptationSource;
  confidence: number; // 0-1
  field: string;       // what is being suggested
  current: unknown;
  suggested: unknown;
  reason: string;
}

export interface ThresholdPolicy {
  taskFingerprint: string;
  originalLevel: RiskLevel;
  adaptedLevel: RiskLevel;
  consecutivePasses: number;
  adaptedAt: string;
}

export interface CostCalibration {
  nodeType: string;
  historicalAvg: number;
  calibrationFactor: number; // multiply estimate by this
  sampleCount: number;
}

export interface AdaptedPlan {
  plan: DAGPlan;
  suggestions: AdaptationSuggestion[];
  skipDecomposition: boolean; // true if we found a nearly-identical pattern
  referencePatternId?: string;
}

// ─── Strategy Adapter ────────────────────────────────────────────────────────

export class StrategyAdapter {
  private readonly store: PatternStore;
  private thresholds: ThresholdPolicy[] = [];
  private calibrations: CostCalibration[] = [];

  constructor(store: PatternStore) {
    this.store = store;
  }

  /**
   * Suggest adaptations for a new task before decomposition.
   * Returns similar patterns and whether to skip LLM decomposition.
   */
  adaptDecomposition(
    goal: string,
    riskLevel: RiskLevel
  ): { suggestions: AdaptationSuggestion[]; bestMatch: ExecutionPattern | null } {
    const matches = this.store.findSimilar(goal, riskLevel, 3);
    const suggestions: AdaptationSuggestion[] = [];

    for (const match of matches) {
      suggestions.push({
        source: "pattern_match",
        confidence: match.similarity,
        field: "dag_structure",
        current: null,
        suggested: match.pattern.dag,
        reason: match.reason,
      });
    }

    // Check for known failure patterns and warn
    const failures = this.store.findRelevantFailures(goal, 3);
    for (const failure of failures) {
      suggestions.push({
        source: "pattern_match",
        confidence: 0.8,
        field: "risk_warning",
        current: null,
        suggested: failure.mitigation,
        reason: `This task type has failed ${failure.occurrences}× with "${failure.failureType}": ${failure.description}`,
      });
    }

    const bestMatch = matches.length > 0 && matches[0]!.similarity >= 0.7
      ? matches[0]!.pattern
      : null;

    return { suggestions, bestMatch };
  }

  /**
   * Given a plan and Agent profiles, suggest optimal Agent assignments per node type.
   */
  adaptScheduling(
    plan: DAGPlan,
    profiles: AgentProfile[]
  ): AdaptationSuggestion[] {
    const suggestions: AdaptationSuggestion[] = [];

    for (const node of plan.nodes) {
      const candidates = profiles
        .filter(p => p.preferredTaskTypes.includes(node.type))
        .sort((a, b) => b.successRate - a.successRate);

      if (candidates.length > 0) {
        const best = candidates[0]!;
        suggestions.push({
          source: "agent_profile",
          confidence: best.successRate,
          field: `node_${node.id}_agent`,
          current: "default",
          suggested: best.agentName,
          reason: `${best.agentName} has ${Math.round(best.successRate * 100)}% success rate on ${node.type} tasks`,
        });
      }
    }

    return suggestions;
  }

  /**
   * Update approval threshold policy after a task type consistently passes.
   * After N consecutive passes at L3, suggest downgrade to L2.
   */
  updateApprovalThreshold(
    fingerprint: string,
    currentLevel: RiskLevel,
    passed: boolean,
    consecutivePassesRequired = 5
  ): ThresholdPolicy | null {
    let policy = this.thresholds.find(t => t.taskFingerprint === fingerprint);

    if (!policy) {
      policy = {
        taskFingerprint: fingerprint,
        originalLevel: currentLevel,
        adaptedLevel: currentLevel,
        consecutivePasses: 0,
        adaptedAt: new Date().toISOString(),
      };
      this.thresholds.push(policy);
    }

    if (passed) {
      policy.consecutivePasses += 1;
    } else {
      // Reset on failure
      policy.consecutivePasses = 0;
      policy.adaptedLevel = policy.originalLevel;
      return policy;
    }

    // Downgrade L3 → L2 after enough consecutive passes
    if (
      policy.consecutivePasses >= consecutivePassesRequired &&
      policy.adaptedLevel === "L3"
    ) {
      policy.adaptedLevel = "L2";
      policy.adaptedAt = new Date().toISOString();
    }

    return policy;
  }

  getAdaptedRiskLevel(fingerprint: string, baseLevel: RiskLevel): RiskLevel {
    const policy = this.thresholds.find(t => t.taskFingerprint === fingerprint);
    return policy?.adaptedLevel ?? baseLevel;
  }

  /**
   * Calibrate cost estimates based on actual vs estimated token usage.
   */
  calibrateCost(
    nodeType: string,
    estimated: number,
    actual: number
  ): CostCalibration {
    let cal = this.calibrations.find(c => c.nodeType === nodeType);

    if (!cal) {
      cal = {
        nodeType,
        historicalAvg: actual,
        calibrationFactor: 1.0,
        sampleCount: 1,
      };
      this.calibrations.push(cal);
      return cal;
    }

    // Rolling average update
    cal.historicalAvg = (cal.historicalAvg * cal.sampleCount + actual) / (cal.sampleCount + 1);
    cal.sampleCount += 1;

    // Calibration factor: how much to multiply future estimates
    if (estimated > 0) {
      const rawFactor = cal.historicalAvg / estimated;
      // Smooth: 70% old factor, 30% new signal
      cal.calibrationFactor = cal.calibrationFactor * 0.7 + rawFactor * 0.3;
    }

    return cal;
  }

  applyCalibration(nodeType: string, estimatedTokens: number): number {
    const cal = this.calibrations.find(c => c.nodeType === nodeType);
    if (!cal) return estimatedTokens;
    return Math.round(estimatedTokens * cal.calibrationFactor);
  }

  getThresholds(): ThresholdPolicy[] {
    return [...this.thresholds];
  }

  getCalibrations(): CostCalibration[] {
    return [...this.calibrations];
  }
}
