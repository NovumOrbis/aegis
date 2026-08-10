/**
 * Security/correctness tests for execute-node model resolution (fix M1).
 *
 * Bug: execute-node always re-resolved the model via resolveNodeModel,
 * ignoring a hard `model` override carried by an approved PolicyDecision
 * (e.g. set by `modelTierByRisk`). The displayed/approved model could thus
 * diverge from the model that actually ran. The PolicyDecision's per-node
 * `model` is now the primary source; resolveNodeModel is only a fallback
 * for when no decision is available.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { executeNode } from "./execute-node.js";
import { AuditLog, type AuditEvent } from "./audit-log.js";
import { computePlanHash, saveDecision, decisionPath } from "./decision-store.js";
import type { AgentExecutor, ExecutorResult } from "./subagent-bridge.js";
import type { DAGPlan, DAGNode } from "./decomposer.js";
import type { PolicyDecision, NodePolicy, ExecutableDecision } from "./policy-gate.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";

/** C3: every executable decision must name an approved executor. Node's own
 * binary is a stable, real, absolute executable — no fixture file to manage. */
const APPROVED_EXECUTOR = resolveLocalExecutorIdentity({ command: process.execPath });

const EXEC = "exec_modelsrc";
let dir: string;
let outputsDir: string;
let decisionsDir: string;
let auditLog: AuditLog;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aegis-modelsrc-"));
  outputsDir = join(dir, "outputs");
  decisionsDir = join(dir, "decisions");
  mkdirSync(outputsDir, { recursive: true });
  auditLog = new AuditLog(join(dir, "audit.jsonl"), "test-secret");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function stubExecutor(): AgentExecutor {
  return async (): Promise<ExecutorResult> => ({ output: "OUT", inputTokens: 10, outputTokens: 5 });
}
function node(overrides: Partial<DAGNode> = {}): DAGNode {
  return {
    id: "n1", name: "Do thing", description: "desc",
    type: "implement", depends_on: [], risk_level: "L2", estimated_tokens: 1000, ...overrides,
  };
}
function plan(n: DAGNode): DAGPlan {
  return { goal: "g", risk_level: "L2", nodes: [n] };
}
function nodePolicy(overrides: Partial<NodePolicy> = {}): NodePolicy {
  return {
    nodeId: "n1", nodeType: "implement", effectiveRisk: "L2",
    allowFileWrite: true, allowShell: true, allowNetwork: true, allowGitOps: false,
    requireHumanApproval: false, modelTier: "sonnet", provenance: {},
    harness: "claude", provider: null, modelId: "claude-sonnet-4-6",
    ...overrides,
  };
}
function decision(np: NodePolicy): ExecutableDecision {
  return {
    executionId: EXEC, riskLevel: "L2", autoExecute: true, maxConcurrency: 3,
    nodes: { n1: np }, requireExecutionApproval: false, executor: "claude", approvedExecutor: APPROVED_EXECUTOR,
    rationale: "test", decidedAt: new Date().toISOString(),
    projectIdentity: { name: "test", canonicalRoot: "/test" },
    policySource: { path: "/test/policy.json", present: false, sha256: null, signature: "absent" },
    providerEndpoints: {},
  };
}
function events(): AuditEvent[] { return auditLog.read(EXEC); }

describe("M1 — model resolved from PolicyDecision, not re-derived", () => {
  it("uses the decision's hard model override (injected) over resolveNodeModel", async () => {
    const r = await executeNode({
      plan: plan(node()), nodeId: "n1", executionId: EXEC, auditLog, outputsDir,
      executor: stubExecutor(), omnigentActive: false,
      decision: decision(nodePolicy({ model: "opus" })),
    });
    expect(r.model).toBe("opus");
    expect(r.model_source).toBe("decision");
  });

  it("uses the decision's hard model override when loaded from decisionsDir", async () => {
    const executionPlan = plan(node());
    saveDecision(
      decisionPath(decisionsDir, EXEC),
      decision(nodePolicy({ model: "opus" })),
      { planHash: computePlanHash(executionPlan)! }
    );
    const r = await executeNode({
      plan: executionPlan, nodeId: "n1", executionId: EXEC, auditLog, outputsDir,
      executor: stubExecutor(), omnigentActive: false,
      decisionsDir,
    });
    expect(r.model).toBe("opus");
    expect(r.model_source).toBe("decision");
  });

  it("falls back to resolveNodeModel when no PolicyDecision is available", async () => {
    const r = await executeNode({
      plan: plan(node({ model_hint: "haiku", risk_level: "L1" })), nodeId: "n1", executionId: EXEC, auditLog, outputsDir,
      executor: stubExecutor(), omnigentActive: false,
    });
    expect(r.model).toBe("haiku");
    expect(r.model_source).not.toBe("decision");
  });

  it("falls back to resolveNodeModel when the decision has no hard override for this node", async () => {
    const r = await executeNode({
      plan: plan(node({ model_hint: "haiku", risk_level: "L1" })), nodeId: "n1", executionId: EXEC, auditLog, outputsDir,
      executor: stubExecutor(), omnigentActive: false,
      decision: decision(nodePolicy({ model: undefined })),
    });
    expect(r.model).toBe("haiku");
    expect(r.model_source).not.toBe("decision");
  });

  it("logs model_source: 'decision' on NODE_STARTED when the decision drove the model", async () => {
    await executeNode({
      plan: plan(node()), nodeId: "n1", executionId: EXEC, auditLog, outputsDir,
      executor: stubExecutor(), omnigentActive: false,
      decision: decision(nodePolicy({ model: "opus" })),
    });
    const started = events().find((e) => e.event === "NODE_STARTED");
    expect(started?.["model_source"]).toBe("decision");
    expect(started?.["model_tier"]).toBe("opus");
  });
});
