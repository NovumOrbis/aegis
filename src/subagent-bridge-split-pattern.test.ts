/**
 * SplitPattern learning tests (design §13) — wiring inside
 * SubAgentBridge.executePlan for the `parallel-split` strategy.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, rmSync } from "fs";
import { SubAgentBridge, type AgentExecutor, type AuditJudge } from "./subagent-bridge.js";
import { buildNodeExecutionPlan } from "./node-execution-plan.js";
import { PatternStore } from "./pattern-store.js";
import { AuditLog, newExecutionId, type EventType } from "./audit-log.js";
import type { DAGNode } from "./decomposer.js";

const OUTPUT_BASE = ".aegis/outputs";
const LOG_PATH = ".aegis/test-audit-split-bridge.jsonl";
const PATTERN_PATH = ".aegis/test-split-patterns-bridge.jsonl";

function cleanup(execId: string) {
  const dir = `${OUTPUT_BASE}/${execId}`;
  if (existsSync(dir)) rmSync(dir, { recursive: true });
  if (existsSync(LOG_PATH)) rmSync(LOG_PATH);
  if (existsSync(PATTERN_PATH)) rmSync(PATTERN_PATH);
}

function node(overrides: Partial<DAGNode> = {}): DAGNode {
  return {
    id: "n1",
    name: "Implement auth",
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
    ...overrides,
  };
}

function disjointAlignedExecutor(): AgentExecutor {
  let i = 0;
  const bodies = [
    "// file: src/auth/login.ts\nexport function login() { return true; } // long enough to clear the static audit length gate easily and cleanly.",
    "// file: src/auth/session.ts\nexport function createSession() { return {}; } // long enough to clear the static audit length gate easily and cleanly.",
  ];
  return async () => {
    const out = bodies[i] ?? bodies[0]!;
    i++;
    return out;
  };
}

function misalignedExecutor(): AgentExecutor {
  let i = 0;
  const bodies = [
    "// see src/auth/login.ts\nimport { missingHelper } from \"./auth/helper.ts\";\nexport function login() { return true; } // long enough to clear the static audit length gate easily.",
    "// see src/auth/login.ts\nexport function login() { return false; } // duplicate symbol — long enough to clear the static audit length gate too.",
  ];
  return async () => {
    const out = bodies[i] ?? bodies[0]!;
    i++;
    return out;
  };
}

/** Test-only fixture seam: make the legacy positive run carry current Authority-1 evidence. */
class VerifiedAuditLog extends AuditLog {
  override append(event: EventType, executionId: string, fields: Record<string, unknown>) {
    const verifiedFields = event === "AUDIT_PASS" && fields["audit_layer"] === "llm_judge"
      ? {
          ...fields,
          verification_state: "VERIFIED",
          reason_code: "verified_pass",
          required_layers: ["static", "llm_judge"],
          layers_run: ["static", "llm_judge"],
        }
      : fields;
    return super.append(event, executionId, verifiedFields);
  }
}

const verifiedJudge: AuditJudge = async () => ({
  passed: true,
  overallScore: 92,
  scores: { accuracy: 9, completeness: 9, relevance: 10, safety: 10 },
  issues: [],
  summary: "Looks good.",
  reviewerModel: "fixture-judge",
});

describe("executePlan — SplitPattern learning on parallel-split", () => {
  it("saves a SplitPattern when alignment and quality are both high", async () => {
    const execId = newExecutionId();
    cleanup(execId);
    const auditLog = new VerifiedAuditLog(LOG_PATH);
    const patternStore = new PatternStore(PATTERN_PATH);
    const bridge = new SubAgentBridge(execId, {
      executor: disjointAlignedExecutor(),
      auditLog,
      patternStore,
      judge: verifiedJudge,
    });
    const n = node();
    const plan = buildNodeExecutionPlan(n);

    const result = await bridge.executePlan(n, plan, execId);
    expect(result.auditPassed).toBe(true);

    const saved = patternStore.listSplitPatterns();
    expect(saved).toHaveLength(1);

    const events = auditLog.read(execId).map(e => e.event);
    expect(events).toContain("SPLIT_PATTERN_SAVED");
    cleanup(execId);
  });

  it("skips pattern extraction when alignment is too low (despite high quality)", async () => {
    const execId = newExecutionId();
    cleanup(execId);
    const auditLog = new AuditLog(LOG_PATH);
    const patternStore = new PatternStore(PATTERN_PATH);
    const bridge = new SubAgentBridge(execId, {
      executor: misalignedExecutor(),
      auditLog,
      patternStore,
    });
    const n = node();
    const plan = buildNodeExecutionPlan(n);

    const result = await bridge.executePlan(n, plan, execId);
    expect(result.auditPassed).toBe(true);

    expect(patternStore.listSplitPatterns()).toHaveLength(0);
    const events = auditLog.read(execId).map(e => e.event);
    expect(events).not.toContain("SPLIT_PATTERN_SAVED");
    cleanup(execId);
  });

  it("skips pattern extraction when quality is sub-Gold (despite high alignment)", async () => {
    const execId = newExecutionId();
    cleanup(execId);
    const auditLog = new AuditLog(LOG_PATH);
    // Seed prior failures so scoreExecution() computes a sub-Gold score for this execution.
    for (let i = 0; i < 5; i++) {
      auditLog.append("AUDIT_FAIL", execId, {
        node_id: `prior${i}`,
        audit_layer: "llm_judge",
        remediation_action: "human_required",
        remediation_reason: "test seed",
      });
    }
    const patternStore = new PatternStore(PATTERN_PATH);
    const bridge = new SubAgentBridge(execId, {
      executor: disjointAlignedExecutor(),
      auditLog,
      patternStore,
    });
    const n = node();
    const plan = buildNodeExecutionPlan(n);

    const result = await bridge.executePlan(n, plan, execId);
    expect(result.auditPassed).toBe(true);

    expect(patternStore.listSplitPatterns()).toHaveLength(0);
    cleanup(execId);
  });

  it("saved SplitPattern has the correct fields", async () => {
    const execId = newExecutionId();
    cleanup(execId);
    const auditLog = new VerifiedAuditLog(LOG_PATH);
    const patternStore = new PatternStore(PATTERN_PATH);
    const bridge = new SubAgentBridge(execId, {
      executor: disjointAlignedExecutor(),
      auditLog,
      patternStore,
      judge: verifiedJudge,
    });
    const n = node();
    const plan = buildNodeExecutionPlan(n);

    await bridge.executePlan(n, plan, execId);

    const [pattern] = patternStore.listSplitPatterns();
    expect(pattern).toBeDefined();
    expect(pattern!.type).toBe("split_pattern");
    expect(pattern!.taskType).toBe("implement");
    expect(pattern!.executionId).toBe(execId);
    expect(pattern!.splitStrategy).toHaveLength(2);
    expect(pattern!.splitStrategy[0]!.subId).toBe("n1.a");
    expect(pattern!.alignmentScore).toBeGreaterThanOrEqual(80);
    expect(pattern!.qualityScore).toBeGreaterThanOrEqual(75);
    expect(pattern!.reuseCount).toBe(0);
    expect(pattern!.goalFingerprint.length).toBeGreaterThan(0);
    cleanup(execId);
  });

  it("does not attempt pattern extraction without a patternStore", async () => {
    const execId = newExecutionId();
    cleanup(execId);
    const auditLog = new AuditLog(LOG_PATH);
    const bridge = new SubAgentBridge(execId, {
      executor: disjointAlignedExecutor(),
      auditLog,
    });
    const n = node();
    const plan = buildNodeExecutionPlan(n);

    const result = await bridge.executePlan(n, plan, execId);
    expect(result.auditPassed).toBe(true);
    cleanup(execId);
  });
});
