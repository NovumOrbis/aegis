import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { existsSync, readFileSync, rmSync } from "fs";
import { join } from "path";
import { AuditLog, newExecutionId, type AuditEvent, type AuditLog as AuditLogType } from "./audit-log.js";
import { buildCanvasState } from "./canvas-state.js";
import { contextForProject } from "./project-context.js";
import {
  blankProjectMemory,
  projectMemoryPath,
  saveProjectMemory,
} from "./memory-store.js";
import { extractMemoryFromExecution } from "./memory-agent.js";
import { extractPattern, isPatternExtractionEligible } from "./pattern-extractor.js";
import { PatternStore } from "./pattern-store.js";
import { scoreExecution } from "./quality-scorer.js";
import { JudgeApiError } from "./llm-judge.js";
import { SubAgentBridge, type AgentExecutor } from "./subagent-bridge.js";
import { buildNodeExecutionPlan } from "./node-execution-plan.js";
import { isLearningEligible, type VerificationState } from "./verification-state.js";
import type { DAGPlan, DAGNode } from "./decomposer.js";

const ROOT = ".aegis/test-p4-learning-eligibility";

function cleanup(): void {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
}

beforeEach(cleanup);
afterEach(cleanup);

const PLAN: DAGPlan = {
  goal: "Build a verified API",
  risk_level: "L2",
  nodes: [
    {
      id: "n1",
      name: "Implement API",
      description: "Implement the API",
      type: "implement",
      depends_on: [],
      risk_level: "L2",
      estimated_tokens: 1000,
    },
  ],
};

function event(
  executionId: string,
  seq: number,
  eventName: AuditEvent["event"],
  fields: Record<string, unknown> = {},
): AuditEvent {
  return {
    ts: `2026-08-23T10:00:${String(seq).padStart(2, "0")}Z`,
    event: eventName,
    execution_id: executionId,
    hmac: `h${seq}`,
    seq,
    ...fields,
  };
}

function learningEvents(state: VerificationState, executionId: string): AuditEvent[] {
  const events: AuditEvent[] = [
    event(executionId, 1, "PLAN_CREATED", {
      goal: PLAN.goal,
      risk_level: PLAN.risk_level,
      node_count: 1,
      nodes: ["n1"],
    }),
    // CVC-1: the planned task's own lifecycle evidence; without it the plan
    // is incomplete and never learnable.
    event(executionId, 2, "NODE_STARTED", { node_id: "n1" }),
    event(executionId, 3, "NODE_COMPLETED", { node_id: "n1" }),
    event(executionId, 4, "AUDIT_PASS", {
      node_id: "n1",
      audit_layer: "static",
      checks_passed: ["non_empty"],
      checks_failed: [],
    }),
  ];

  if (state === "UNKNOWN_LEGACY") {
    events.push(event(executionId, 5, "AUDIT_PASS", {
      node_id: "n1",
      audit_layer: "llm_judge",
      reviewer_model: "legacy-reviewer",
    }));
  } else {
    const eventName = state === "VERIFIED"
      ? "AUDIT_PASS"
      : state === "SKIPPED"
        ? "AUDIT_SKIPPED"
        : "AUDIT_UNVERIFIED";
    const reasonCode = state === "VERIFIED"
      ? "verified_pass"
      : state === "SKIPPED"
        ? "policy_layer2_not_required"
        : "reviewer_credential_absent";
    events.push(event(executionId, 5, eventName, {
      node_id: "n1",
      audit_layer: "llm_judge",
      verification_state: state,
      reason_code: reasonCode,
      required_layers: ["static", "llm_judge"],
      layers_run: ["static", "llm_judge"],
    }));
  }

  events.push(event(executionId, 6, "EXECUTION_COMPLETED", {
    nodes_completed: 1,
    nodes_failed: 0,
  }));
  return events;
}

function readOnlyLog(events: AuditEvent[]): AuditLogType {
  return {
    read: (executionId?: string) => executionId
      ? events.filter((entry) => entry.execution_id === executionId)
      : events,
  } as unknown as AuditLogType;
}

function durableLog(events: AuditEvent[], path: string): AuditLog {
  const log = new AuditLog(path, "p4-learning-secret");
  for (const entry of events) {
    const { event: eventName, execution_id: executionId, hmac: _hmac, seq: _seq, ts: _ts, ...fields } = entry;
    log.append(eventName, executionId, fields);
  }
  return log;
}

describe("P4-H Authority-1 learning eligibility matrix", () => {
  it.each([
    ["VERIFIED", true],
    ["SKIPPED", true],
    ["UNVERIFIED", false],
    ["UNKNOWN_LEGACY", false],
  ] as const)("uses Authority 1 for %s", (state, expected) => {
    expect(isLearningEligible(state)).toBe(expected);
  });

  it.each([
    ["VERIFIED", true],
    ["SKIPPED", true],
    ["UNVERIFIED", false],
    ["UNKNOWN_LEGACY", false],
  ] as const)("applies the state gate to pattern extraction for %s", (state, expected) => {
    expect(isPatternExtractionEligible({ score: 100, verificationState: state })).toBe(expected);
  });

  it.each([
    ["VERIFIED", true],
    ["SKIPPED", true],
    ["UNVERIFIED", false],
    ["UNKNOWN_LEGACY", false],
  ] as const)("applies the state gate to memory success patterns for %s", async (state, expected) => {
    const executionId = `exec_memory_${state.toLowerCase()}`;
    const events = learningEvents(state, executionId);
    const result = await extractMemoryFromExecution(
      executionId,
      readOnlyLog(events),
      PLAN,
      contextForProject("p4-learning", ROOT),
    );
    expect(result.projectCandidates.successPatterns).toHaveLength(expected ? 1 : 0);
  });

  it.each([
    ["VERIFIED", 1],
    ["SKIPPED", 1],
    ["UNVERIFIED", 0],
    ["UNKNOWN_LEGACY", 0],
  ] as const)("applies the state gate to canvas patternsLearned for %s", (state, expected) => {
    const executionId = `exec_canvas_${state.toLowerCase()}`;
    const canvas = buildCanvasState(learningEvents(state, executionId), "p4-learning");
    expect(canvas.patternsLearned).toBe(expected);
  });
});

describe("P4-H split-pattern learning admission", () => {
  function splitNode(): DAGNode {
    return {
      id: "n1",
      name: "Implement API",
      description: "implement authentication login session",
      type: "implement",
      depends_on: [],
      risk_level: "L2",
      estimated_tokens: 20000,
      executionPlan: {
        strategy: "parallel-split",
        subTasks: [
          { subId: "n1.a", scope: ["src/auth/login.ts"], role: "worker", description: "Build login" },
          { subId: "n1.b", scope: ["src/auth/session.ts"], role: "worker", description: "Build session" },
        ],
      },
    };
  }

  it("rejects an UNVERIFIED Gold-range split from durable split-pattern learning", async () => {
    const executionId = newExecutionId();
    const auditPath = join(ROOT, `${executionId}.audit.jsonl`);
    const patternPath = join(ROOT, `${executionId}.patterns.jsonl`);
    const auditLog = new AuditLog(auditPath, "p4-learning-secret");
    const patternStore = new PatternStore(patternPath);
    const plan: DAGPlan = { ...PLAN, nodes: [splitNode()] };
    const outputBodies = [
      "// file: src/auth/login.ts\nexport function login() { return true; } // enough output for the static audit.",
      "// file: src/auth/session.ts\nexport function createSession() { return {}; } // enough output for the static audit.",
    ];
    let outputIndex = 0;
    const executor: AgentExecutor = async () => outputBodies[outputIndex++] ?? outputBodies[0]!;
    const bridge = new SubAgentBridge(executionId, {
      outputDir: join(ROOT, "outputs", executionId),
      executor,
      auditLog,
      patternStore,
      plan,
      judge: async () => {
        throw new JudgeApiError(403, "reviewer forbidden");
      },
    });

    const node = splitNode();
    const result = await bridge.executePlan(node, buildNodeExecutionPlan(node), executionId);

    expect(result.auditPassed).toBe(true);
    expect(scoreExecution(executionId, auditLog).verificationState).toBe("UNVERIFIED");
    expect(patternStore.listSplitPatterns()).toEqual([]);
  });

  it.each([
    ["VERIFIED", "AUDIT_PASS", "verified_pass"],
    ["SKIPPED", "AUDIT_SKIPPED", "policy_layer2_not_required"],
  ] as const)("admits %s split-pattern learning when existing gates pass", (state, layer2Event, reason) => {
    const executionId = newExecutionId();
    const auditLog = new AuditLog(join(ROOT, `${executionId}.audit.jsonl`), "p4-learning-secret");
    auditLog.append("AUDIT_PASS", executionId, { node_id: "n1", audit_layer: "static" });
    auditLog.append(layer2Event, executionId, {
      node_id: "n1",
      audit_layer: "llm_judge",
      verification_state: state,
      reason_code: reason,
      required_layers: ["static", "llm_judge"],
      layers_run: ["static", "llm_judge"],
    });
    const patternStore = new PatternStore(join(ROOT, `${executionId}.patterns.jsonl`));
    const bridge = new SubAgentBridge(executionId, {
      outputDir: join(ROOT, "outputs", executionId),
      executor: async () => "unused",
      auditLog,
      patternStore,
      plan: { ...PLAN, nodes: [splitNode()] },
    });
    type SplitTestOutput = {
      subId: string;
      role: string;
      output: string;
      tokensUsed: number;
    };
    const outputs: SplitTestOutput[] = [
      {
        subId: "n1.a",
        role: "worker",
        output: "Implement authentication login flow with a session boundary.",
        tokensUsed: 10,
      },
      {
        subId: "n1.b",
        role: "worker",
        output: "Implement authentication session storage and login handoff.",
        tokensUsed: 10,
      },
    ];
    const internal = bridge as unknown as {
      maybeSaveSplitPattern: (
        node: DAGNode,
        plan: ReturnType<typeof buildNodeExecutionPlan>,
        outputs: SplitTestOutput[],
        id: string,
      ) => void;
    };
    internal.maybeSaveSplitPattern(
      splitNode(),
      buildNodeExecutionPlan(splitNode()),
      outputs,
      executionId,
    );

    expect(patternStore.listSplitPatterns()).toHaveLength(1);
  });
});

describe("P4-H whole-pattern learning admission", () => {
  it.each(["VERIFIED", "SKIPPED"] as const)("admits %s through SubAgentBridge.completeExecution", async (state) => {
    const executionId = `exec_bridge_${state.toLowerCase()}`;
    const log = durableLog(
      learningEvents(state, executionId).slice(0, -1),
      join(ROOT, `${executionId}.audit.jsonl`),
    );
    const store = new PatternStore(join(ROOT, `${executionId}.patterns.jsonl`));
    const bridge = new SubAgentBridge(executionId, {
      outputDir: join(ROOT, "outputs", executionId),
      executor: async () => "unused",
      auditLog: log,
      patternStore: store,
      plan: PLAN,
    });

    const result = await bridge.completeExecution(executionId);
    expect(result.learned).toBe(true);
    expect(store.getLearnedPatterns()).toHaveLength(1);
  });
});

describe("P4-H historical learning preservation", () => {
  it("leaves existing patterns and memories byte-identical while rejecting new learning", async () => {
    const existingExecutionId = "exec_existing";
    const existingEvents = learningEvents("VERIFIED", existingExecutionId);
    const existingPattern = extractPattern(
      existingExecutionId,
      readOnlyLog(existingEvents),
      PLAN,
    );
    const patternPath = join(ROOT, "patterns.jsonl");
    const patternStore = new PatternStore(patternPath);
    patternStore.save(existingPattern);
    const patternsBefore = readFileSync(patternPath, "utf8");

    const ctx = contextForProject("p4-learning", ROOT);
    const existingMemory = blankProjectMemory(ctx.name);
    existingMemory.successPatterns = [{ patternId: "historical", qualityScore: 91, usageCount: 4 }];
    saveProjectMemory(ctx, existingMemory);
    const memoryPath = projectMemoryPath(ctx);
    const memoryBefore = readFileSync(memoryPath, "utf8");

    const executionId = "exec_unverified_existing_store";
    const events = learningEvents("UNVERIFIED", executionId);
    const auditPath = join(ROOT, "unverified.audit.jsonl");
    const auditLog = new AuditLog(auditPath, "p4-learning-secret");
    for (const entry of events.slice(0, -1)) {
      const { event: eventName, execution_id: _executionId, hmac: _hmac, seq: _seq, ts: _ts, ...fields } = entry;
      auditLog.append(eventName, executionId, fields);
    }
    const bridge = new SubAgentBridge(executionId, {
      outputDir: join(ROOT, "outputs", executionId),
      executor: async () => "unused",
      auditLog,
      patternStore,
      plan: PLAN,
    });
    const result = await bridge.completeExecution(executionId);
    const memoryResult = await extractMemoryFromExecution(executionId, auditLog, PLAN, ctx);

    expect(result.learned).toBe(false);
    expect(memoryResult.projectCandidates.successPatterns).toEqual([]);
    expect(readFileSync(patternPath, "utf8")).toBe(patternsBefore);
    expect(readFileSync(memoryPath, "utf8")).toBe(memoryBefore);
    expect(new PatternStore(patternPath).getLearnedPatterns()).toHaveLength(1);
  });
});
