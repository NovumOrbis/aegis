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

  it("applies overrides, mutates the plan, and logs STRATEGY_ADAPTED once a pattern is trusted", async () => {
    const { events, log } = captureLog();
    const store = new PatternStore(STORE_PATH);
    seed(store, 3); // reuseCount === 3, quality 90

    const plan = dag();
    const bridge = new SubAgentBridge("exec_strat", { auditLog: log, plan, patternStore: store, outputDir: OUT_DIR, executor: async () => "x" });
    const strategy = await bridge.startExecution("exec_strat");

    expect(strategy).not.toBeNull();
    // plan mutated: n1 L2→L1, n3 L3→L2, n2 L4 untouched
    expect(plan.nodes[0]!.risk_level).toBe("L1");
    expect(plan.nodes[2]!.risk_level).toBe("L2");
    expect(plan.nodes[1]!.risk_level).toBe("L4");
    // agent hint applied
    expect(plan.nodes[0]!.preferredModel).toBe("claude-haiku-4-5-20251001");

    const adapted = events.find(e => e.event === "STRATEGY_ADAPTED");
    expect(adapted).toBeDefined();
    expect((adapted as { approval_overrides?: Record<string, string> }).approval_overrides).toEqual({ L2: "L1", L3: "L2" });
  });

  it("acceptance: reused Gold pattern → 4th run logs STRATEGY_ADAPTED with downgrades, L4 untouched", async () => {
    const store = new PatternStore(STORE_PATH);

    // Three Gold runs reinforce the pattern, then enough to cross reuseCount ≥ 3.
    seed(store, 3);
    expect(store.findLearnedPattern(GOAL)!.pattern.reuseCount).toBeGreaterThanOrEqual(3);

    const { events, log } = captureLog();
    const plan = dag();
    const bridge = new SubAgentBridge("exec_strat", { auditLog: log, plan, patternStore: store, outputDir: OUT_DIR, executor: async () => "x" });
    await bridge.startExecution("exec_strat");

    const adapted = events.find(e => e.event === "STRATEGY_ADAPTED") as
      | (AuditEvent & { approval_overrides: Record<string, string> })
      | undefined;
    expect(adapted).toBeDefined();
    expect(adapted!.approval_overrides["L3"]).toBe("L2");
    // L4 node never downgraded
    expect(plan.nodes.find(n => n.id === "n2")!.risk_level).toBe("L4");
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
