/**
 * P4 learning-loop wiring tests for SubAgentBridge.completeExecution().
 *
 * After EXECUTION_COMPLETED is written, a Gold-or-better execution extracts a
 * reusable pattern and saves it; below-Gold executions leave the store
 * untouched. Re-running the same task updates in place rather than duplicating.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, rmSync } from "fs";
import { SubAgentBridge } from "./subagent-bridge.js";
import { PatternStore } from "./pattern-store.js";
import type { AuditEvent, AuditLog, EventType } from "./audit-log.js";
import type { DAGPlan } from "./decomposer.js";

const STORE_PATH = ".aegis/test-learning-patterns.jsonl";
const OUT_DIR = ".aegis/outputs/exec_learn";

function cleanup() {
  if (existsSync(STORE_PATH)) rmSync(STORE_PATH);
  if (existsSync(OUT_DIR)) rmSync(OUT_DIR, { recursive: true });
}
beforeEach(cleanup);
afterEach(cleanup);

const DAG: DAGPlan = {
  goal: "refactor auth module to use JWT",
  risk_level: "L2",
  nodes: [
    { id: "n1", name: "Research", description: "research jwt", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 1000 },
    { id: "n2", name: "Implement", description: "implement jwt", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 2000 },
  ],
};

/**
 * A stateful in-memory audit log: append() pushes (so EXECUTION_COMPLETED lands)
 * and read() filters by execution_id — enough for completeExecution + scoring.
 */
function statefulLog(seed: AuditEvent[]): AuditLog {
  const events = [...seed];
  let seq = seed.length;
  return {
    append: (event: EventType, executionId: string, fields: Record<string, unknown>) => {
      seq += 1;
      const entry: AuditEvent = {
        ts: `2026-01-01T11:00:${String(seq).padStart(2, "0")}Z`,
        event, execution_id: executionId, hmac: `h${seq}`, seq, ...fields,
      };
      events.push(entry);
      return entry;
    },
    read: (id?: string) => (id ? events.filter(e => e.execution_id === id) : events),
    listExecutions: () => [...new Set(events.map(e => e.execution_id))],
    verify: () => ({ valid: true }),
  } as unknown as AuditLog;
}

function ev(execId: string, seq: number, event: string, extra: Record<string, unknown> = {}): AuditEvent {
  return {
    ts: `2026-01-01T10:00:${String(seq).padStart(2, "0")}Z`,
    event: event as AuditEvent["event"],
    execution_id: execId,
    hmac: `h${seq}`,
    seq,
    ...extra,
  };
}

/** All-pass run → score 100 (Platinum, ≥ Gold). */
function goldRun(execId: string): AuditEvent[] {
  return [
    ev(execId, 1, "PLAN_CREATED", { goal: DAG.goal, risk_level: "L2", node_count: 2, nodes: ["n1", "n2"] }),
    ev(execId, 2, "NODE_STARTED", { node_id: "n1", node_type: "research", model: "claude-sonnet-4-6" }),
    ev(execId, 3, "NODE_COMPLETED", { node_id: "n1", tokens_used: 600, duration_seconds: 3 }),
    ev(execId, 4, "AUDIT_PASS", { node_id: "n1", audit_layer: "static" }),
    ev(execId, 5, "AUDIT_PASS", {
      node_id: "n1",
      audit_layer: "llm_judge",
      verification_state: "VERIFIED",
      reason_code: "verified_pass",
      required_layers: ["static", "llm_judge"],
      layers_run: ["static", "llm_judge"],
    }),
    ev(execId, 6, "NODE_STARTED", { node_id: "n2", node_type: "implement", model: "claude-sonnet-4-6" }),
    ev(execId, 7, "NODE_COMPLETED", { node_id: "n2", tokens_used: 1400, duration_seconds: 7 }),
    ev(execId, 8, "AUDIT_PASS", { node_id: "n2", audit_layer: "static" }),
    ev(execId, 9, "AUDIT_PASS", {
      node_id: "n2",
      audit_layer: "llm_judge",
      verification_state: "VERIFIED",
      reason_code: "verified_pass",
      required_layers: ["static", "llm_judge"],
      layers_run: ["static", "llm_judge"],
    }),
  ];
}

/** Poor run → many human-required failures → score < Gold. */
function poorRun(execId: string): AuditEvent[] {
  return [
    ev(execId, 1, "PLAN_CREATED", { goal: DAG.goal, risk_level: "L2", node_count: 2, nodes: ["n1", "n2"] }),
    ev(execId, 2, "NODE_STARTED", { node_id: "n1", node_type: "research", model: "claude-sonnet-4-6" }),
    ev(execId, 3, "NODE_COMPLETED", { node_id: "n1", tokens_used: 600 }),
    ev(execId, 4, "AUDIT_FAIL", { node_id: "n1", remediation_action: "human_required" }),
    ev(execId, 5, "NODE_STARTED", { node_id: "n2", node_type: "implement", model: "claude-sonnet-4-6" }),
    ev(execId, 6, "NODE_COMPLETED", { node_id: "n2", tokens_used: 1400 }),
    ev(execId, 7, "AUDIT_FAIL", { node_id: "n2", remediation_action: "human_required" }),
  ];
}

function makeBridge(log: AuditLog, store: PatternStore): SubAgentBridge {
  return new SubAgentBridge("exec_learn", {
    outputDir: OUT_DIR,
    auditLog: log,
    plan: DAG,
    patternStore: store,
    executor: async () => "noop",
  });
}

describe("SubAgentBridge.completeExecution", () => {
  it("writes EXECUTION_COMPLETED to the audit log", async () => {
    const log = statefulLog(goldRun("exec_learn"));
    const store = new PatternStore(STORE_PATH);
    await makeBridge(log, store).completeExecution("exec_learn");

    const events = log.read("exec_learn");
    expect(events.some(e => e.event === "EXECUTION_COMPLETED")).toBe(true);
  });

  it("extracts and saves a pattern for a Gold-or-better execution", async () => {
    const log = statefulLog(goldRun("exec_learn"));
    const store = new PatternStore(STORE_PATH);
    const result = await makeBridge(log, store).completeExecution("exec_learn");

    expect(result.score.score).toBeGreaterThanOrEqual(75);
    expect(result.learned).toBe(true);
    expect(result.action).toBe("inserted");
    expect(store.getLearnedPatterns()).toHaveLength(1);
    expect(store.getLearnedPatterns()[0]!.goal).toBe(DAG.goal);
  });

  it("does NOT save a pattern for a below-Gold execution", async () => {
    const log = statefulLog(poorRun("exec_learn"));
    const store = new PatternStore(STORE_PATH);
    const result = await makeBridge(log, store).completeExecution("exec_learn");

    expect(result.score.score).toBeLessThan(75);
    expect(result.learned).toBe(false);
    expect(store.getLearnedPatterns()).toHaveLength(0);
  });

  it("re-running the same task keeps a single entry (updated, not duplicated)", async () => {
    const store = new PatternStore(STORE_PATH);

    const log1 = statefulLog(goldRun("exec_learn"));
    await makeBridge(log1, store).completeExecution("exec_learn");
    expect(store.getLearnedPatterns()).toHaveLength(1);

    // Second run of the same task — fresh log, same goal/dag.
    const log2 = statefulLog(goldRun("exec_learn"));
    const result2 = await makeBridge(log2, store).completeExecution("exec_learn");
    expect(["updated", "reinforced"]).toContain(result2.action);
    expect(store.getLearnedPatterns()).toHaveLength(1);
  });

  it("acceptance: Gold → 1 entry, same task again → 1 entry, low-quality → unchanged", async () => {
    const store = new PatternStore(STORE_PATH);

    await makeBridge(statefulLog(goldRun("exec_learn")), store).completeExecution("exec_learn");
    expect(store.getLearnedPatterns()).toHaveLength(1);

    await makeBridge(statefulLog(goldRun("exec_learn")), store).completeExecution("exec_learn");
    expect(store.getLearnedPatterns()).toHaveLength(1);

    await makeBridge(statefulLog(poorRun("exec_learn")), store).completeExecution("exec_learn");
    expect(store.getLearnedPatterns()).toHaveLength(1); // unchanged
  });

  it("learns nothing when no pattern store is configured", async () => {
    const log = statefulLog(goldRun("exec_learn"));
    const bridge = new SubAgentBridge("exec_learn", {
      outputDir: OUT_DIR,
      auditLog: log,
      plan: DAG,
      executor: async () => "noop",
    });
    const result = await bridge.completeExecution("exec_learn");
    expect(result.learned).toBe(false);
  });
});
