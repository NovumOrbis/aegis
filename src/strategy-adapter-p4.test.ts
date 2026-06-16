/**
 * P4 strategy-adaptation tests — adaptStrategy() / applyAdaptedStrategy().
 *
 * Covers the required scenarios: no pattern → null, reuseCount < 3 → null,
 * reuseCount ≥ 3 + high score → downgrade fires, L4 never downgraded, failure
 * resets the threshold, and agent preference wiring.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, rmSync } from "fs";
import {
  adaptStrategy,
  applyAdaptedStrategy,
  MIN_REUSE_FOR_ADAPTATION,
  ADAPTATION_QUALITY_FLOOR,
} from "./strategy-adapter.js";
import { PatternStore } from "./pattern-store.js";
import { fingerprintTask, type Pattern } from "./pattern-extractor.js";
import type { DAGPlan, RiskLevel } from "./decomposer.js";

const STORE_PATH = ".aegis/test-p4-strategy.jsonl";
function cleanup() {
  if (existsSync(STORE_PATH)) rmSync(STORE_PATH);
}
beforeEach(cleanup);
afterEach(cleanup);

const GOAL = "refactor auth module to use JWT";

function dagWithLevels(levels: RiskLevel[]): DAGPlan {
  return {
    goal: GOAL,
    risk_level: "L3",
    nodes: levels.map((lvl, i) => ({
      id: `n${i + 1}`,
      name: `N${i + 1}`,
      description: "d",
      type: i === 0 ? "research" : "implement",
      depends_on: i === 0 ? [] : [`n${i}`],
      risk_level: lvl,
      estimated_tokens: 1000,
    })),
  };
}

function buildPattern(
  goal: string,
  qualityScore: number,
  agentAssignments: Pattern["agentAssignments"] = {},
): Pattern {
  return {
    id: `lpat_${goal}`,
    type: "learned_pattern",
    goal,
    fingerprint: fingerprintTask(goal),
    dag: dagWithLevels(["L1", "L2"]),
    agentAssignments,
    approvalStrategy: { humanRequiredNodes: [], remediatedNodes: [] },
    qualityScore,
    tokenCost: 1000,
    durationSeconds: 10,
    riskLevel: "L3",
    executionId: "exec_seed",
    extractedAt: new Date().toISOString(),
    reuseCount: 0,
  };
}

/** Save a pattern, then reinforce it `reuses` times to reach reuseCount === reuses. */
function seed(store: PatternStore, pattern: Pattern, reuses: number): void {
  store.save(pattern);
  for (let i = 0; i < reuses; i++) store.save({ ...pattern });
}

// ─── null cases ───────────────────────────────────────────────────────────────

describe("adaptStrategy — null cases", () => {
  it("returns null when no pattern matches", () => {
    const store = new PatternStore(STORE_PATH);
    expect(adaptStrategy(GOAL, dagWithLevels(["L2"]), store)).toBeNull();
  });

  it("returns null when the matching pattern has reuseCount < 3", () => {
    const store = new PatternStore(STORE_PATH);
    seed(store, buildPattern(GOAL, 95), 2); // reuseCount === 2
    expect(store.findLearnedPattern(GOAL)!.pattern.reuseCount).toBe(2);
    expect(adaptStrategy(GOAL, dagWithLevels(["L2"]), store)).toBeNull();
  });
});

// ─── downgrade fires ─────────────────────────────────────────────────────────

describe("adaptStrategy — approval downgrade", () => {
  it("downgrades one level when reuseCount ≥ 3 and quality ≥ floor", () => {
    const store = new PatternStore(STORE_PATH);
    seed(store, buildPattern(GOAL, 90), MIN_REUSE_FOR_ADAPTATION); // reuseCount === 3

    const strategy = adaptStrategy(GOAL, dagWithLevels(["L1", "L2", "L3"]), store);
    expect(strategy).not.toBeNull();
    expect(strategy!.approvalOverrides["L3"]).toBe("L2");
    expect(strategy!.approvalOverrides["L2"]).toBe("L1");
    // L1 never produces a downgrade entry (cannot go below L1)
    expect(strategy!.approvalOverrides["L1"]).toBeUndefined();
  });

  it("suppresses the downgrade when quality is below the floor", () => {
    const store = new PatternStore(STORE_PATH);
    seed(store, buildPattern(GOAL, ADAPTATION_QUALITY_FLOOR - 1), MIN_REUSE_FOR_ADAPTATION);
    const strategy = adaptStrategy(GOAL, dagWithLevels(["L2", "L3"]), store);
    // reuseCount ≥ 3 → not null, but no approval overrides because quality < 80
    expect(strategy).not.toBeNull();
    expect(Object.keys(strategy!.approvalOverrides)).toHaveLength(0);
  });

  it("never downgrades L4 nodes", () => {
    const store = new PatternStore(STORE_PATH);
    seed(store, buildPattern(GOAL, 99), MIN_REUSE_FOR_ADAPTATION);
    const strategy = adaptStrategy(GOAL, dagWithLevels(["L4", "L3"]), store);
    expect(strategy!.approvalOverrides["L4"]).toBeUndefined();
    expect(strategy!.approvalOverrides["L3"]).toBe("L2");
  });
});

// ─── failure reset (convergence guard) ─────────────────────────────────────────

describe("adaptStrategy — convergence guard", () => {
  it("a failure reset reverts the threshold (adaptation stops firing)", () => {
    const store = new PatternStore(STORE_PATH);
    seed(store, buildPattern(GOAL, 90), MIN_REUSE_FOR_ADAPTATION);
    expect(adaptStrategy(GOAL, dagWithLevels(["L3"]), store)).not.toBeNull();

    // A sub-Gold run on a matching task resets the streak.
    expect(store.resetAdaptation(GOAL)).toBe(true);
    expect(store.findLearnedPattern(GOAL)!.pattern.reuseCount).toBe(0);
    expect(adaptStrategy(GOAL, dagWithLevels(["L3"]), store)).toBeNull();
  });

  it("resetAdaptation returns false when no pattern matches", () => {
    const store = new PatternStore(STORE_PATH);
    expect(store.resetAdaptation("totally unrelated goal")).toBe(false);
  });
});

// ─── agent preference ───────────────────────────────────────────────────────

describe("adaptStrategy — agent preferences", () => {
  it("derives preferred model per node type from the pattern's assignments", () => {
    const store = new PatternStore(STORE_PATH);
    const assignments = {
      n1: { type: "research", model: "claude-haiku-4-5-20251001" },
      n2: { type: "implement", model: "claude-opus-4-8" },
    };
    seed(store, buildPattern(GOAL, 92, assignments), MIN_REUSE_FOR_ADAPTATION);
    const strategy = adaptStrategy(GOAL, dagWithLevels(["L1", "L2"]), store);
    expect(strategy!.agentPreferences["research"]).toBe("claude-haiku-4-5-20251001");
    expect(strategy!.agentPreferences["implement"]).toBe("claude-opus-4-8");
  });
});

// ─── applyAdaptedStrategy ─────────────────────────────────────────────────────

describe("applyAdaptedStrategy", () => {
  it("mutates node risk levels and sets preferredModel hints", () => {
    const store = new PatternStore(STORE_PATH);
    seed(store, buildPattern(GOAL, 95, {
      n1: { type: "research", model: "claude-haiku-4-5-20251001" },
      n2: { type: "implement", model: "claude-opus-4-8" },
    }), MIN_REUSE_FOR_ADAPTATION);

    const dag = dagWithLevels(["L2", "L3"]); // n1 research L2, n2 implement L3
    const strategy = adaptStrategy(GOAL, dag, store)!;
    applyAdaptedStrategy(dag, strategy);

    expect(dag.nodes[0]!.risk_level).toBe("L1"); // L2 → L1
    expect(dag.nodes[1]!.risk_level).toBe("L2"); // L3 → L2
    expect(dag.nodes[0]!.preferredModel).toBe("claude-haiku-4-5-20251001");
    expect(dag.nodes[1]!.preferredModel).toBe("claude-opus-4-8");
  });

  it("leaves L4 nodes' risk level untouched", () => {
    const store = new PatternStore(STORE_PATH);
    seed(store, buildPattern(GOAL, 95), MIN_REUSE_FOR_ADAPTATION);
    const dag = dagWithLevels(["L4", "L2"]);
    const strategy = adaptStrategy(GOAL, dag, store)!;
    applyAdaptedStrategy(dag, strategy);
    expect(dag.nodes[0]!.risk_level).toBe("L4"); // untouched
    expect(dag.nodes[1]!.risk_level).toBe("L1"); // L2 → L1
  });
});
