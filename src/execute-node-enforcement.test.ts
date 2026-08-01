/**
 * Security tests for execute-node policy enforcement (fixes C1 + C3).
 *
 * C1 — PolicyGate capability grants + per-node approval are enforced at
 *      execution time, not merely displayed.
 * C3 — hard-floor ops (production_deploy / credential_access / L4-destructive)
 *      are blocked at the execution path even with NO autonomy block configured.
 *
 * The executor is always a stub — no real `claude` process is spawned.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { executeNode } from "./execute-node.js";
import { AuditLog, type AuditEvent } from "./audit-log.js";
import { saveDecision, decisionPath } from "./decision-store.js";
import {
  emptyLedger, recordApproval, saveLedger, ledgerPath,
} from "./approval-ledger.js";
import type { AgentExecutor, ExecutorResult } from "./subagent-bridge.js";
import type { DAGPlan, DAGNode } from "./decomposer.js";
import type { PolicyDecision, NodePolicy } from "./policy-gate.js";

const EXEC = "exec_enf";
let dir: string;
let outputsDir: string;
let approvalsDir: string;
let decisionsDir: string;
let auditLog: AuditLog;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aegis-enf-"));
  outputsDir = join(dir, "outputs");
  approvalsDir = join(dir, "approvals");
  decisionsDir = join(dir, "decisions");
  mkdirSync(outputsDir, { recursive: true });
  auditLog = new AuditLog(join(dir, "audit.jsonl"), "test-secret");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

interface Call { prompt: string; tools: string[]; model: string }
function stubExecutor(calls: Call[]): AgentExecutor {
  return async (prompt, tools, model): Promise<ExecutorResult> => {
    calls.push({ prompt, tools, model });
    return { output: "STUB OUTPUT", inputTokens: 100, outputTokens: 50 };
  };
}

function node(overrides: Partial<DAGNode> = {}): DAGNode {
  return {
    id: "n2", name: "Implement API", description: "Build the CRUD handlers",
    type: "implement", depends_on: [], risk_level: "L2", estimated_tokens: 3000, ...overrides,
  };
}
function plan(n: DAGNode, risk: DAGPlan["risk_level"] = "L2"): DAGPlan {
  return { goal: "build the api", risk_level: risk, nodes: [n] };
}
function events(): AuditEvent[] { return auditLog.read(EXEC); }

function nodePolicy(overrides: Partial<NodePolicy> = {}): NodePolicy {
  return {
    nodeId: "n2", nodeType: "implement", effectiveRisk: "L2",
    allowFileWrite: true, allowShell: true, allowNetwork: true, allowGitOps: false,
    requireHumanApproval: false, modelTier: "sonnet", provenance: {}, ...overrides,
  };
}
function decision(np: NodePolicy): PolicyDecision {
  return {
    executionId: EXEC, riskLevel: "L2", autoExecute: true, maxConcurrency: 3,
    nodes: { n2: np }, requireExecutionApproval: false, executor: "auto",
    rationale: "test", decidedAt: new Date().toISOString(),
  };
}

function grantOnce(nodeId: string): void {
  let ledger = emptyLedger();
  ledger = recordApproval(ledger, {
    executionId: EXEC, nodeId, scope: "once", grantedAt: new Date().toISOString(),
  });
  saveLedger(ledgerPath(approvalsDir, EXEC), ledger);
}

// ─── C1: capability grants reach the spawned sub-agent ─────────────────────────

describe("C1 — capability enforcement", () => {
  it("filters the sub-agent's tools to the approved grants (no shell, no write)", async () => {
    const calls: Call[] = [];
    await executeNode({
      plan: plan(node({ model_hint: "haiku", risk_level: "L1" }), "L1"),
      nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
      executor: stubExecutor(calls), omnigentActive: false,
      enforcePolicy: true,
      decision: decision(nodePolicy({ allowShell: false, allowFileWrite: false })),
    });
    // implement allowlist is [Read, Write, Edit, Bash]; with shell+write denied → [Read].
    expect(calls[0]!.tools).toEqual(["Read"]);
  });

  it("passes the full allowlist when the grant permits it", async () => {
    const calls: Call[] = [];
    await executeNode({
      plan: plan(node({ model_hint: "haiku", risk_level: "L1" }), "L1"),
      nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
      executor: stubExecutor(calls), omnigentActive: false,
      enforcePolicy: true,
      // U026: Bash requires the FULL transitive set, because a shell can do
      // file-write, network and git regardless of how those are flagged.
      decision: decision(nodePolicy({
        allowShell: true, allowFileWrite: true, allowNetwork: true, allowGitOps: true,
      })),
    });
    expect(calls[0]!.tools).toEqual(["Read", "Write", "Edit", "Bash"]);
  });

  it("withholds Bash when shell is granted but a transitive capability is denied (U026)", async () => {
    // Granting shell while denying file-write is incoherent: the node would
    // have Write/Edit stripped but could write through the shell anyway.
    for (const denied of ["allowFileWrite", "allowNetwork", "allowGitOps"] as const) {
      const calls: Call[] = [];
      await executeNode({
        plan: plan(node({ model_hint: "haiku", risk_level: "L1" }), "L1"),
        nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
        executor: stubExecutor(calls), omnigentActive: false,
        enforcePolicy: true,
        decision: decision(nodePolicy({
          allowShell: true, allowFileWrite: true, allowNetwork: true, allowGitOps: true,
          [denied]: false,
        })),
      });
      expect(calls[0]!.tools, `Bash must be withheld when ${denied} is denied`)
        .not.toContain("Bash");
    }
  });

  it("loads the persisted decision from decisionsDir and applies its grants", async () => {
    const calls: Call[] = [];
    saveDecision(decisionPath(decisionsDir, EXEC), decision(nodePolicy({ allowShell: false, allowFileWrite: false })));
    await executeNode({
      plan: plan(node({ model_hint: "haiku", risk_level: "L1" }), "L1"),
      nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
      executor: stubExecutor(calls), omnigentActive: false,
      enforcePolicy: true, decisionsDir,
    });
    expect(calls[0]!.tools).toEqual(["Read"]);
  });

  it("does NOT enforce when enforcePolicy is unset (backward-compatible default)", async () => {
    const calls: Call[] = [];
    await executeNode({
      plan: plan(node({ model_hint: "haiku", risk_level: "L1" }), "L1"),
      nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
      executor: stubExecutor(calls), omnigentActive: false,
      // no enforcePolicy, no decision → full allowlist, today's behavior.
    });
    expect(calls[0]!.tools).toEqual(["Read", "Write", "Edit", "Bash"]);
  });
});

// ─── C1: requireHumanApproval gate ─────────────────────────────────────────────

describe("C1 — requireHumanApproval gate", () => {
  it("hard-fails a node requiring approval when no approval record exists", async () => {
    const calls: Call[] = [];
    await expect(
      executeNode({
        plan: plan(node({ model_hint: "haiku", risk_level: "L1" }), "L1"),
        nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
        executor: stubExecutor(calls), omnigentActive: false,
        enforcePolicy: true, approvalsDir,
        decision: decision(nodePolicy({ requireHumanApproval: true })),
      })
    ).rejects.toThrow(/requires human approval/);
    expect(calls).toHaveLength(0); // never spawned
  });

  it("writes NODE_FAILED (reason approval_required) and NO NODE_STARTED, chain intact", async () => {
    await expect(
      executeNode({
        plan: plan(node({ model_hint: "haiku", risk_level: "L1" }), "L1"),
        nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
        executor: stubExecutor([]), omnigentActive: false,
        enforcePolicy: true, approvalsDir,
        decision: decision(nodePolicy({ requireHumanApproval: true })),
      })
    ).rejects.toThrow();
    const failed = events().find((e) => e.event === "NODE_FAILED");
    expect(failed?.["reason"]).toBe("approval_required");
    expect(events().find((e) => e.event === "NODE_STARTED")).toBeUndefined();
    expect(auditLog.verify().valid).toBe(true);
  });

  it("runs the node when a scoped approval record exists", async () => {
    const calls: Call[] = [];
    grantOnce("n2");
    const r = await executeNode({
      plan: plan(node({ model_hint: "haiku", risk_level: "L1" }), "L1"),
      nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
      executor: stubExecutor(calls), omnigentActive: false,
      enforcePolicy: true, approvalsDir,
      decision: decision(nodePolicy({ requireHumanApproval: true })),
    });
    expect(r.status).toBe("completed");
    expect(calls).toHaveLength(1);
  });
});

// ─── C3: hard floor enforced WITHOUT any autonomy config ───────────────────────

describe("C3 — hard floor at the execution path", () => {
  it("blocks a production_deploy node even with no autonomy block + no approval", async () => {
    const calls: Call[] = [];
    await expect(
      executeNode({
        // No decision, no decisionsDir → re-evaluated from an empty policy config
        // (no autonomy). The hard floor must STILL fire.
        plan: plan(node({ name: "Ship it", description: "deploy to production", risk_level: "L2" })),
        nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
        executor: stubExecutor(calls), omnigentActive: false,
        enforcePolicy: true, approvalsDir,
      })
    ).rejects.toThrow(/hard-floor operations detected: production_deploy/);
    expect(calls).toHaveLength(0);
    const failed = events().find((e) => e.event === "NODE_FAILED");
    expect(failed?.["reason"]).toBe("hard_floor_unapproved");
  });

  it("blocks a credential_access node without approval", async () => {
    await expect(
      executeNode({
        plan: plan(node({ name: "Read secret", description: "load the api key from .env", risk_level: "L2" })),
        nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
        executor: stubExecutor([]), omnigentActive: false,
        enforcePolicy: true, approvalsDir,
      })
    ).rejects.toThrow(/credential_access/);
  });

  it("allows a hard-floor node once an explicit approval record exists", async () => {
    const calls: Call[] = [];
    grantOnce("n2");
    const r = await executeNode({
      plan: plan(node({ name: "Ship it", description: "deploy to production", risk_level: "L2", model_hint: "haiku" })),
      nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
      executor: stubExecutor(calls), omnigentActive: false,
      enforcePolicy: true, approvalsDir,
    });
    expect(r.status).toBe("completed");
    expect(calls).toHaveLength(1);
  });

  it("does NOT block a hard-floor node when enforcement is off (default)", async () => {
    const calls: Call[] = [];
    const r = await executeNode({
      plan: plan(node({ name: "Ship it", description: "deploy to production", risk_level: "L2", model_hint: "haiku" })),
      nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
      executor: stubExecutor(calls), omnigentActive: false,
      // enforcePolicy unset → today's (pre-fix) behavior, for backward compat.
    });
    expect(r.status).toBe("completed");
  });
});

// ─── Security work B: approval and capability bypass through omission ────────
//
// The gate previously read `decision.nodes[node.id]?.requireHumanApproval &&
// !approved`. For a node the decision did not cover, the left operand is
// `undefined`, so the whole condition was false and the node ran unattended
// with its FULL tool allowlist. Omission granted more authority than any real
// decision could. These tests pin the corrected behavior.

describe("Security work B — omission cannot widen authority", () => {
  /** A valid, complete decision that simply says nothing about node n2. */
  function decisionWithoutN2(): PolicyDecision {
    return {
      executionId: EXEC, riskLevel: "L2", autoExecute: true, maxConcurrency: 3,
      nodes: { someOtherNode: nodePolicy({ nodeId: "someOtherNode" }) },
      requireExecutionApproval: false, executor: "auto",
      rationale: "test", decidedAt: new Date().toISOString(),
    };
  }

  it("hard-fails a node absent from an otherwise valid decision", async () => {
    const calls: Call[] = [];
    await expect(
      executeNode({
        plan: plan(node({ model_hint: "haiku", risk_level: "L1" }), "L1"),
        nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
        executor: stubExecutor(calls), omnigentActive: false,
        enforcePolicy: true, approvalsDir,
        decision: decisionWithoutN2(),
      })
    ).rejects.toThrow(/not covered by the approved decision/);
    expect(calls).toHaveLength(0); // never spawned
  });

  it("records the deny code so the fail-closed reason is auditable", async () => {
    await expect(
      executeNode({
        plan: plan(node({ model_hint: "haiku", risk_level: "L1" }), "L1"),
        nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
        executor: stubExecutor([]), omnigentActive: false,
        enforcePolicy: true, approvalsDir,
        decision: decisionWithoutN2(),
      })
    ).rejects.toThrow();

    const failed = events().find((e) => e.event === "NODE_FAILED");
    expect(failed?.["reason"]).toBe("approval_required");
    expect(failed?.["policy_deny_code"]).toBe("node_absent");
    expect(events().find((e) => e.event === "NODE_STARTED")).toBeUndefined();
    expect(auditLog.verify().valid).toBe(true);
  });

  it("hard-fails a node whose policy entry is malformed", async () => {
    const calls: Call[] = [];
    const malformed: PolicyDecision = {
      executionId: EXEC, riskLevel: "L2", autoExecute: true, maxConcurrency: 3,
      // allowShell / requireHumanApproval missing — a half-written entry.
      nodes: { n2: { nodeId: "n2", allowFileWrite: true } as unknown as NodePolicy },
      requireExecutionApproval: false, executor: "auto",
      rationale: "test", decidedAt: new Date().toISOString(),
    };

    await expect(
      executeNode({
        plan: plan(node({ model_hint: "haiku", risk_level: "L1" }), "L1"),
        nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
        executor: stubExecutor(calls), omnigentActive: false,
        enforcePolicy: true, approvalsDir,
        decision: malformed,
      })
    ).rejects.toThrow(/not covered by the approved decision/);
    expect(calls).toHaveLength(0);
  });

  it("an explicit approval does NOT resurrect capabilities for an uncovered node", async () => {
    const calls: Call[] = [];
    grantOnce("n2");

    // The approval satisfies the approval gate, but the node is still not
    // covered by the decision, so it must not receive write/shell tools.
    const r = await executeNode({
      plan: plan(node({ model_hint: "haiku", risk_level: "L1" }), "L1"),
      nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
      executor: stubExecutor(calls), omnigentActive: false,
      enforcePolicy: true, approvalsDir,
      decision: decisionWithoutN2(),
    });

    expect(r.status).toBe("completed");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.tools).not.toContain("Write");
    expect(calls[0]!.tools).not.toContain("Edit");
    expect(calls[0]!.tools).not.toContain("Bash");
  });
});
