/**
 * P4 strategy-adaptation wiring tests for SubAgentBridge.startExecution().
 *
 * Before execution starts, the bridge looks up a learned pattern, applies its
 * adapted strategy to the plan, and logs STRATEGY_ADAPTED. A below-Gold run
 * resets the streak (convergence guard).
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, rmSync } from "fs";
import { SubAgentBridge } from "./subagent-bridge.js";
import { PatternStore } from "./pattern-store.js";
import { fingerprintTask, type Pattern } from "./pattern-extractor.js";
import type { AuditEvent, AuditLog, EventType } from "./audit-log.js";
import type { DAGPlan } from "./decomposer.js";

const STORE_PATH = ".aegis/test-strategy-wiring.jsonl";
const OUT_DIR = ".aegis/outputs/exec_strat";
function cleanup() {
  if (existsSync(STORE_PATH)) rmSync(STORE_PATH);
  if (existsSync(OUT_DIR)) rmSync(OUT_DIR, { recursive: true });
}
beforeEach(cleanup);
afterEach(cleanup);

const GOAL = "refactor auth module to use JWT";

function dag(): DAGPlan {
  return {
    goal: GOAL,
    risk_level: "L3",
    nodes: [
      { id: "n1", name: "Research", description: "r", type: "research", depends_on: [], risk_level: "L2", estimated_tokens: 1000 },
      { id: "n2", name: "Deploy", description: "d", type: "deliver", depends_on: ["n1"], risk_level: "L4", estimated_tokens: 2000 },
      { id: "n3", name: "Impl", description: "i", type: "implement", depends_on: ["n1"], risk_level: "L3", estimated_tokens: 2000 },
    ],
  };
}

function buildPattern(qualityScore: number): Pattern {
  return {
    id: "lpat_seed",
    type: "learned_pattern",
    goal: GOAL,
    fingerprint: fingerprintTask(GOAL),
    dag: dag(),
    agentAssignments: { n1: { type: "research", model: "claude-haiku-4-5-20251001" } },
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

function seed(store: PatternStore, reuses: number, quality = 90): void {
  const p = buildPattern(quality);
  store.save(p);
  for (let i = 0; i < reuses; i++) store.save({ ...p });
}

function captureLog(): { events: AuditEvent[]; log: AuditLog } {
  const events: AuditEvent[] = [];
  let seq = 0;
  const log = {
    append: (event: EventType, executionId: string, fields: Record<string, unknown>) => {
      seq += 1;
      const e: AuditEvent = { ts: new Date().toISOString(), event, execution_id: executionId, hmac: `h${seq}`, seq, ...fields };
      events.push(e);
      return e;
    },
    read: (id?: string) => (id ? events.filter(e => e.execution_id === id) : events),
    listExecutions: () => [...new Set(events.map(e => e.execution_id))],
    verify: () => ({ valid: true }),
  } as unknown as AuditLog;
  return { events, log };
}

describe("SubAgentBridge.startExecution", () => {
  it("returns null and logs nothing when no adaptation applies", async () => {
    const { events, log } = captureLog();
    const store = new PatternStore(STORE_PATH); // empty
    const plan = dag();
    const bridge = new SubAgentBridge("exec_strat", { auditLog: log, plan, patternStore: store, outputDir: OUT_DIR, executor: async () => "x" });

    const strategy = await bridge.startExecution("exec_strat");
    expect(strategy).toBeNull();
    expect(events.some(e => e.event === "STRATEGY_ADAPTED")).toBe(false);
  });

  it("returns null and leaves the plan untouched even when a pattern is trusted", async () => {
    const { events, log } = captureLog();
    const store = new PatternStore(STORE_PATH);
    seed(store, 3); // reuseCount === 3, quality 90

    const plan = dag();
    const bridge = new SubAgentBridge("exec_strat", { auditLog: log, plan, patternStore: store, outputDir: OUT_DIR, executor: async () => "x" });
    const strategy = await bridge.startExecution("exec_strat");

    expect(strategy).toBeNull();
    expect(plan.nodes.map(node => node.risk_level)).toEqual(["L2", "L4", "L3"]);
    expect(plan.nodes.some(node => "preferredModel" in node)).toBe(false);
    expect(events.some(e => e.event === "STRATEGY_ADAPTED")).toBe(false);
  });

  it("acceptance: reused Gold pattern remains unreachable and does not downgrade L4", async () => {
    const store = new PatternStore(STORE_PATH);

    // Three Gold runs reinforce the pattern, then enough to cross reuseCount ≥ 3.
    seed(store, 3);
    expect(store.findLearnedPattern(GOAL)!.pattern.reuseCount).toBeGreaterThanOrEqual(3);

    const { events, log } = captureLog();
    const plan = dag();
    const bridge = new SubAgentBridge("exec_strat", { auditLog: log, plan, patternStore: store, outputDir: OUT_DIR, executor: async () => "x" });
    await bridge.startExecution("exec_strat");

    expect(events.find(e => e.event === "STRATEGY_ADAPTED")).toBeUndefined();
    expect(plan.nodes.find(n => n.id === "n1")!.risk_level).toBe("L2");
    expect(plan.nodes.find(n => n.id === "n2")!.risk_level).toBe("L4");
    expect(plan.nodes.find(n => n.id === "n3")!.risk_level).toBe("L3");
  });

  it("convergence guard: a below-Gold completeExecution resets the streak", async () => {
    const store = new PatternStore(STORE_PATH);
    seed(store, 3);
    expect(store.findLearnedPattern(GOAL)!.pattern.reuseCount).toBeGreaterThanOrEqual(3);

    // A poor run on the same task type: all audits fail with human intervention.
    const { log } = captureLog();
    log.append("PLAN_CREATED", "exec_strat", { goal: GOAL, risk_level: "L3", node_count: 1, nodes: ["n1"] });
    log.append("NODE_COMPLETED", "exec_strat", { node_id: "n1", tokens_used: 100 });
    log.append("AUDIT_FAIL", "exec_strat", { node_id: "n1", remediation_action: "human_required" });

    const plan = dag();
    const bridge = new SubAgentBridge("exec_strat", { auditLog: log, plan, patternStore: store, outputDir: OUT_DIR, executor: async () => "x" });
    const result = await bridge.completeExecution("exec_strat");

    expect(result.learned).toBe(false);       // below Gold → not saved
    expect(result.adaptationReset).toBe(true); // streak reset
    expect(store.findLearnedPattern(GOAL)!.pattern.reuseCount).toBe(0);
  });
});
