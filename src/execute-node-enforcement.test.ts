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
import { mkdtempSync, rmSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { executeNode } from "./execute-node.js";
import { AuditLog, type AuditEvent } from "./audit-log.js";
import { computePlanHash, saveDecision, decisionPath } from "./decision-store.js";
import {
  emptyLedger, recordApproval, saveLedger, ledgerPath,
} from "./approval-ledger.js";
import type { AgentExecutor, ExecutorResult } from "./subagent-bridge.js";
import type { DAGPlan, DAGNode } from "./decomposer.js";
import type { PolicyDecision, NodePolicy, ExecutableDecision } from "./policy-gate.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";

/** C3: every executable decision must name an approved executor. Node's own
 * binary is a stable, real, absolute executable — no fixture file to manage. */
const APPROVED_EXECUTOR = resolveLocalExecutorIdentity({ command: process.execPath });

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
    requireHumanApproval: false, modelTier: "sonnet", provenance: {},
    harness: "claude", provider: null, modelId: "claude-sonnet-4-6",
    ...overrides,
  };
}
function decision(np: NodePolicy): ExecutableDecision {
  return {
    executionId: EXEC, riskLevel: "L2", autoExecute: true, maxConcurrency: 3,
    nodes: { n2: np }, requireExecutionApproval: false, executor: "claude", approvedExecutor: APPROVED_EXECUTOR,
    rationale: "test", decidedAt: new Date().toISOString(),
    projectIdentity: { name: "test", canonicalRoot: "/test" },
    policySource: { path: "/test/policy.json", present: false, sha256: null, signature: "absent" },
    providerEndpoints: {},
  };
}

function grantOnce(nodeId: string): void {
  let ledger = emptyLedger();
  ledger = recordApproval(ledger, {
    executionId: EXEC, nodeId, scope: "once", grantedAt: new Date().toISOString(),
  });
  saveLedger(ledgerPath(approvalsDir, EXEC), ledger);
}

function persist(executionPlan: DAGPlan, value: ExecutableDecision): void {
  saveDecision(decisionPath(decisionsDir, EXEC), value, {
    planHash: computePlanHash(executionPlan)!,
  });
}

async function runPersisted(executionPlan: DAGPlan, calls: Call[] = []): Promise<void> {
  await executeNode({
    plan: executionPlan,
    nodeId: "n2",
    executionId: EXEC,
    auditLog,
    outputsDir,
    testExecutorTransport: stubExecutor(calls),
    omnigentActive: false,
    enforcePolicy: true,
    decisionsDir,
    approvalsDir,
    // F-4: projectIdentity must match the canonicalRoot stored in the persisted decision.
    // decision() uses "/test" as canonicalRoot, so supply the same value here.
    projectIdentity: { name: "test", canonicalRoot: "/test" },
  });
}

// ─── C1: capability grants reach the spawned sub-agent ─────────────────────────

describe("C1 — capability enforcement", () => {
  it("routes an enforced worker through the Alpha adapter with truthful provenance", async () => {
    const calls: Call[] = [];
    await executeNode({
      plan: plan(node({ model_hint: "haiku", risk_level: "L1" }), "L1"),
      nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
      testExecutorTransport: stubExecutor(calls), omnigentActive: false,
      enforcePolicy: true,
      decision: decision(nodePolicy({ allowShell: false, allowFileWrite: false })),
      projectIdentity: { name: "test", canonicalRoot: "/test" },
    });

    expect(calls[0]).toMatchObject({
      model: "claude-sonnet-4-6",
      tools: ["Read"],
    });
    const completed = events().find((event) => event.event === "NODE_COMPLETED");
    const provenance = completed?.["invocation_provenance"] as Record<string, unknown>;
    expect(provenance).toMatchObject({
      role: "task_executor",
      harness_id_bound: "claude",
      harness_adapter_id: "claude-code-adapter@v1",
      model_id_bound: "claude-sonnet-4-6",
      model_id_attempted: "claude-sonnet-4-6",
      model_id_invoked: "claude-sonnet-4-6",
      outcome: "completed",
    });
    expect(provenance.executor_identity_digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("filters the sub-agent's tools to the approved grants (no shell, no write)", async () => {
    const calls: Call[] = [];
    await executeNode({
      plan: plan(node({ model_hint: "haiku", risk_level: "L1" }), "L1"),
      nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
      testExecutorTransport: stubExecutor(calls), omnigentActive: false,
      enforcePolicy: true,
      decision: decision(nodePolicy({ allowShell: false, allowFileWrite: false })),
      projectIdentity: { name: "test", canonicalRoot: "/test" },
    });
    // implement allowlist is [Read, Write, Edit, Bash]; with shell+write denied → [Read].
    expect(calls[0]!.tools).toEqual(["Read"]);
  });

  it("passes the full allowlist when the grant permits it", async () => {
    const calls: Call[] = [];
    await executeNode({
      plan: plan(node({ model_hint: "haiku", risk_level: "L1" }), "L1"),
      nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
      testExecutorTransport: stubExecutor(calls), omnigentActive: false,
      enforcePolicy: true,
      // U026: Bash requires the FULL transitive set, because a shell can do
      // file-write, network and git regardless of how those are flagged.
      decision: decision(nodePolicy({
        allowShell: true, allowFileWrite: true, allowNetwork: true, allowGitOps: true,
      })),
      projectIdentity: { name: "test", canonicalRoot: "/test" },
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
        testExecutorTransport: stubExecutor(calls), omnigentActive: false,
        enforcePolicy: true,
        decision: decision(nodePolicy({
          allowShell: true, allowFileWrite: true, allowNetwork: true, allowGitOps: true,
          [denied]: false,
        })),
        projectIdentity: { name: "test", canonicalRoot: "/test" },
      });
      expect(calls[0]!.tools, `Bash must be withheld when ${denied} is denied`)
        .not.toContain("Bash");
    }
  });

  it("loads the persisted decision from decisionsDir and applies its grants", async () => {
    const calls: Call[] = [];
    const executionPlan = plan(node({ model_hint: "haiku", risk_level: "L1" }), "L1");
    saveDecision(
      decisionPath(decisionsDir, EXEC),
      decision(nodePolicy({ allowShell: false, allowFileWrite: false })),
      { planHash: computePlanHash(executionPlan)! }
    );
    await executeNode({
      plan: executionPlan,
      nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
      testExecutorTransport: stubExecutor(calls), omnigentActive: false,
      enforcePolicy: true, decisionsDir,
      // F-4: canonicalRoot must match the value stored in the decision (decision() uses "/test").
      projectIdentity: { name: "test", canonicalRoot: "/test" },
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
        testExecutorTransport: stubExecutor(calls), omnigentActive: false,
        enforcePolicy: true, approvalsDir,
        decision: decision(nodePolicy({ requireHumanApproval: true })),
        projectIdentity: { name: "test", canonicalRoot: "/test" },
      })
    ).rejects.toThrow(/requires human approval/);
    expect(calls).toHaveLength(0); // never spawned
  });

  it("writes NODE_FAILED (reason approval_required) and NO NODE_STARTED, chain intact", async () => {
    await expect(
      executeNode({
        plan: plan(node({ model_hint: "haiku", risk_level: "L1" }), "L1"),
        nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
        testExecutorTransport: stubExecutor([]), omnigentActive: false,
        enforcePolicy: true, approvalsDir,
        decision: decision(nodePolicy({ requireHumanApproval: true })),
        projectIdentity: { name: "test", canonicalRoot: "/test" },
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
      testExecutorTransport: stubExecutor(calls), omnigentActive: false,
      enforcePolicy: true, approvalsDir,
      decision: decision(nodePolicy({ requireHumanApproval: true })),
      projectIdentity: { name: "test", canonicalRoot: "/test" },
    });
    expect(r.status).toBe("completed");
    expect(calls).toHaveLength(1);
  });
});

// ─── C3: hard floor enforced WITHOUT any autonomy config ───────────────────────

describe("C3 — hard floor at the execution path", () => {
  it("blocks a production_deploy node even with no autonomy block + no approval", async () => {
    const calls: Call[] = [];
    const executionPlan = plan(node({ name: "Ship it", description: "deploy to production", risk_level: "L2" }));
    persist(executionPlan, decision(nodePolicy()));
    await expect(
      executeNode({
        plan: executionPlan,
        nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
        testExecutorTransport: stubExecutor(calls), omnigentActive: false,
        enforcePolicy: true, approvalsDir, decisionsDir,
        projectIdentity: { name: "test", canonicalRoot: "/test" },
      })
    ).rejects.toThrow(/hard-floor operations detected: production_deploy/);
    expect(calls).toHaveLength(0);
    const failed = events().find((e) => e.event === "NODE_FAILED");
    expect(failed?.["reason"]).toBe("hard_floor_unapproved");
  });

  it("blocks a credential_access node without approval", async () => {
    const executionPlan = plan(node({ name: "Read secret", description: "load the api key from .env", risk_level: "L2" }));
    persist(executionPlan, decision(nodePolicy()));
    await expect(
      executeNode({
        plan: executionPlan,
        nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
        testExecutorTransport: stubExecutor([]), omnigentActive: false,
        enforcePolicy: true, approvalsDir, decisionsDir,
        projectIdentity: { name: "test", canonicalRoot: "/test" },
      })
    ).rejects.toThrow(/credential_access/);
  });

  it("allows a hard-floor node once an explicit approval record exists", async () => {
    const calls: Call[] = [];
    grantOnce("n2");
    const executionPlan = plan(node({ name: "Ship it", description: "deploy to production", risk_level: "L2", model_hint: "haiku" }));
    persist(executionPlan, decision(nodePolicy()));
    const r = await executeNode({
      plan: executionPlan,
      nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
      testExecutorTransport: stubExecutor(calls), omnigentActive: false,
      enforcePolicy: true, approvalsDir, decisionsDir,
      projectIdentity: { name: "test", canonicalRoot: "/test" },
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
  function decisionWithoutN2(): ExecutableDecision {
    return {
      executionId: EXEC, riskLevel: "L2", autoExecute: true, maxConcurrency: 3,
      nodes: { someOtherNode: nodePolicy({ nodeId: "someOtherNode" }) },
      requireExecutionApproval: false, executor: "claude", approvedExecutor: APPROVED_EXECUTOR,
      rationale: "test", decidedAt: new Date().toISOString(),
      projectIdentity: { name: "test", canonicalRoot: "/test" },
      policySource: { path: "/test/policy.json", present: false, sha256: null, signature: "absent" },
      providerEndpoints: {},
    };
  }

  it("hard-fails a partial decision before node execution", async () => {
    const calls: Call[] = [];
    await expect(
      executeNode({
        plan: plan(node({ model_hint: "haiku", risk_level: "L1" }), "L1"),
        nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
        testExecutorTransport: stubExecutor(calls), omnigentActive: false,
        enforcePolicy: true, approvalsDir,
        decision: decisionWithoutN2(),
        projectIdentity: { name: "test", canonicalRoot: "/test" },
      })
    ).rejects.toThrow(/decision_malformed/);
    expect(calls).toHaveLength(0); // never spawned
  });

  it("records the partial-decision refusal so the fail-closed reason is auditable", async () => {
    await expect(
      executeNode({
        plan: plan(node({ model_hint: "haiku", risk_level: "L1" }), "L1"),
        nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
        testExecutorTransport: stubExecutor([]), omnigentActive: false,
        enforcePolicy: true, approvalsDir,
        decision: decisionWithoutN2(),
        projectIdentity: { name: "test", canonicalRoot: "/test" },
      })
    ).rejects.toThrow();

    const failed = events().find((e) => e.event === "AUDIT_FAIL");
    expect(failed?.["audit_layer"]).toBe("policy_decision");
    expect(failed?.["policy_deny_code"]).toBe("decision_malformed");
    expect(events().find((e) => e.event === "NODE_STARTED")).toBeUndefined();
    expect(auditLog.verify().valid).toBe(true);
  });

  it("hard-fails a node whose policy entry is malformed", async () => {
    const calls: Call[] = [];
    const malformed: ExecutableDecision = {
      executionId: EXEC, riskLevel: "L2", autoExecute: true, maxConcurrency: 3,
      // allowShell / requireHumanApproval missing — a half-written entry.
      nodes: { n2: { nodeId: "n2", allowFileWrite: true } as unknown as NodePolicy },
      requireExecutionApproval: false, executor: "claude", approvedExecutor: APPROVED_EXECUTOR,
      rationale: "test", decidedAt: new Date().toISOString(),
      projectIdentity: { name: "test", canonicalRoot: "/test" },
      policySource: { path: "/test/policy.json", present: false, sha256: null, signature: "absent" },
      providerEndpoints: {},
    };

    await expect(
      executeNode({
        plan: plan(node({ model_hint: "haiku", risk_level: "L1" }), "L1"),
        nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
        testExecutorTransport: stubExecutor(calls), omnigentActive: false,
        enforcePolicy: true, approvalsDir,
        decision: malformed,
        projectIdentity: { name: "test", canonicalRoot: "/test" },
      })
    ).rejects.toThrow(/decision_malformed/);
    expect(calls).toHaveLength(0);
  });

  it("an explicit approval does NOT resurrect a partial decision", async () => {
    const calls: Call[] = [];
    grantOnce("n2");

    await expect(executeNode({
      plan: plan(node({ model_hint: "haiku", risk_level: "L1" }), "L1"),
      nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
      testExecutorTransport: stubExecutor(calls), omnigentActive: false,
      enforcePolicy: true, approvalsDir,
      decision: decisionWithoutN2(),
      projectIdentity: { name: "test", canonicalRoot: "/test" },
    })).rejects.toThrow(/decision_malformed/);

    expect(calls).toHaveLength(0);
  });
});

describe("P0-B2-001/P0-B2-002 — bound production decision loading", () => {
  const executionPlan = () => plan(node({ model_hint: "haiku", risk_level: "L1" }), "L1");

  function expectRefusedWithoutExecution(calls: Call[], code: string): void {
    expect(calls).toHaveLength(0);
    expect(events().find(event => event.event === "NODE_STARTED")).toBeUndefined();
    expect(events().find(event =>
      event.event === "AUDIT_FAIL" && event["policy_deny_code"] === code
    )).toBeDefined();
  }

  it("refuses a foreign execution decision through executeNode", async () => {
    const p = executionPlan();
    const calls: Call[] = [];
    persist(p, { ...decision(nodePolicy()), executionId: "exec_foreign" });
    await expect(runPersisted(p, calls)).rejects.toThrow(/execution_mismatch/);
    expectRefusedWithoutExecution(calls, "execution_mismatch");
  });

  it("refuses a truncated existing decision without policy re-derivation", async () => {
    const p = executionPlan();
    const calls: Call[] = [];
    mkdirSync(decisionsDir, { recursive: true });
    writeFileSync(decisionPath(decisionsDir, EXEC), '{"executionId":"exec_enf","nodes":', "utf8");
    await expect(runPersisted(p, calls)).rejects.toThrow(/decision_unreadable/);
    expectRefusedWithoutExecution(calls, "decision_unreadable");
  });

  it("refuses a persisted authority decision reached through a symlink", async () => {
    const p = executionPlan();
    const calls: Call[] = [];
    mkdirSync(decisionsDir, { recursive: true });
    const outside = join(dir, "foreign-decision.json");
    saveDecision(outside, decision(nodePolicy()), { planHash: computePlanHash(p)! });
    symlinkSync(outside, decisionPath(decisionsDir, EXEC));
    // Third cycle RC-2: a symlinked authority leaf is reported as its own
    // contradiction, never as absence and never as an unreadable body.
    await expect(runPersisted(p, calls)).rejects.toThrow(/decision_contradiction/);
    expectRefusedWithoutExecution(calls, "decision_contradiction");
  });

  it("refuses an absent decision instead of deriving replacement authority", async () => {
    const calls: Call[] = [];
    await expect(runPersisted(executionPlan(), calls)).rejects.toThrow(/decision_absent/);
    expectRefusedWithoutExecution(calls, "decision_absent");
  });

  it("refuses stale and future-dated decisions", async () => {
    for (const decidedAt of ["1999-01-01T00:00:00.000Z", "2999-01-01T00:00:00.000Z"]) {
      const p = executionPlan();
      const calls: Call[] = [];
      persist(p, { ...decision(nodePolicy()), decidedAt });
      await expect(runPersisted(p, calls)).rejects.toThrow(/decision_stale/);
      expectRefusedWithoutExecution(calls, "decision_stale");
      rmSync(decisionPath(decisionsDir, EXEC));
    }
  });

  it("refuses a decision bound to a different plan", async () => {
    const p = executionPlan();
    const calls: Call[] = [];
    const foreignPlan = plan(node({ name: "different approved work" }), "L1");
    saveDecision(decisionPath(decisionsDir, EXEC), decision(nodePolicy()), {
      planHash: computePlanHash(foreignPlan)!,
    });
    await expect(runPersisted(p, calls)).rejects.toThrow(/plan_mismatch/);
    expectRefusedWithoutExecution(calls, "plan_mismatch");
  });

  it("refuses a partial decision even when an approval exists", async () => {
    const p = executionPlan();
    const calls: Call[] = [];
    grantOnce("n2");
    persist(p, { ...decision(nodePolicy()), nodes: {} });
    await expect(runPersisted(p, calls)).rejects.toThrow(/decision_malformed/);
    expectRefusedWithoutExecution(calls, "decision_malformed");
  });

  it("refuses authoritative-content mutation when decisionId is unchanged", async () => {
    const p = executionPlan();
    const calls: Call[] = [];
    persist(p, decision(nodePolicy({ allowShell: false })));
    const path = decisionPath(decisionsDir, EXEC);
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    ((raw.nodes as Record<string, Record<string, unknown>>).n2!).allowShell = true;
    writeFileSync(path, JSON.stringify(raw), "utf8");
    await expect(runPersisted(p, calls)).rejects.toThrow(/decision_identity_mismatch/);
    expectRefusedWithoutExecution(calls, "decision_identity_mismatch");
  });

  it("refuses a changed hard model override when decisionId is unchanged", async () => {
    const p = executionPlan();
    const calls: Call[] = [];
    persist(p, decision(nodePolicy({ model: "sonnet" })));
    const path = decisionPath(decisionsDir, EXEC);
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    ((raw.nodes as Record<string, Record<string, unknown>>).n2!).model = "haiku";
    writeFileSync(path, JSON.stringify(raw), "utf8");
    await expect(runPersisted(p, calls)).rejects.toThrow(/decision_identity_mismatch/);
    expectRefusedWithoutExecution(calls, "decision_identity_mismatch");
  });

  it("does not honor an approval ledger reached through a symlink", async () => {
    const p = executionPlan();
    const calls: Call[] = [];
    persist(p, decision(nodePolicy({ requireHumanApproval: true })));
    mkdirSync(approvalsDir, { recursive: true });
    const outside = join(dir, "foreign-approval.json");
    let ledger = emptyLedger();
    ledger = recordApproval(ledger, {
      executionId: EXEC, nodeId: "n2", scope: "once", grantedAt: new Date().toISOString(),
    });
    saveLedger(outside, ledger);
    symlinkSync(outside, ledgerPath(approvalsDir, EXEC));

    await expect(runPersisted(p, calls)).rejects.toThrow(/requires human approval/);
    expect(calls).toHaveLength(0);
    expect(events().find(event => event.event === "NODE_STARTED")).toBeUndefined();
  });
});
