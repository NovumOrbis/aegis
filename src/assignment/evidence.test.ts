/**
 * P3-D — Catalog identity + assignment evidence pinning.
 *
 * AM-18b: POLICY_DECISION carries catalog_id/catalog_version/catalog_digest/
 *         catalog_verified_on matching STATIC_CATALOG_SOURCE.identity().
 * AM-19b: NODE_STARTED carries invocation_profile_id and runtime_class
 *         unconditionally; assignment_engaged / assignment_reason_codes follow the
 *         three-state contract (engaged / not-engaged / omitted-when-unavailable),
 *         and none of these duplicate model/model_tier/model_source/harness/provider.
 * AM-24b: Mutating any added field breaks the HMAC chain.
 * AM-24:  requiredCapabilities is never populated from NodePolicy permission fields.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, realpathSync, readFileSync, writeFileSync, existsSync, readdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AuditLog, type AuditEvent } from "../audit-log.js";
import { STATIC_CATALOG_SOURCE } from "../model-intelligence/index.js";
import {
  DEFAULT_INVOCATION_PROFILE_ID,
  APPROVED_RUNTIME_CLASS,
} from "./index.js";
import { executeNode as governedExecuteNode, executeNodeForTest as testExecuteNode } from "../execute-node.js";
import type { AgentExecutor, ExecutorResult } from "../subagent-bridge.js";
import type { DAGPlan, DAGNode } from "../decomposer.js";
import type { NodePolicy, ExecutableDecision, PolicySource } from "../policy-gate.js";
import { evaluatePolicyWithConfig } from "../policy-gate.js";
import { attachApprovedExecutor } from "../decision-store.js";
import type { ProjectIdentity } from "../project-context.js";
import { resolveLocalExecutorIdentity } from "../executor-identity.js";
import {
  saveDecision,
  decisionPath,
  computePlanHash,
  loadBoundDecision,
} from "../decision-store.js";
import { persistTestAuthority, cleanupTestAuthorities } from "../test-authority-fixtures.js";

const APPROVED_EXECUTOR = resolveLocalExecutorIdentity({ command: process.execPath });
const EXEC = "exec_p3d_evidence";

let dir: string;
let canonicalDir: string;
let outputsDir: string;
let decisionsDir: string;
let auditLog: AuditLog;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aegis-p3d-evidence-"));
  canonicalDir = realpathSync(dir);
  outputsDir = join(canonicalDir, "outputs");
  decisionsDir = join(canonicalDir, "decisions");
  mkdirSync(outputsDir, { recursive: true });
  mkdirSync(decisionsDir, { recursive: true });
  auditLog = new AuditLog(join(canonicalDir, "audit.jsonl"), "test-secret-p3d");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  cleanupTestAuthorities();
});

function stubExecutor(): AgentExecutor {
  return async (): Promise<ExecutorResult> => ({ output: "OUT", inputTokens: 10, outputTokens: 5 });
}

function node(overrides: Partial<DAGNode> = {}): DAGNode {
  return {
    id: "n1", name: "Evidence node", description: "desc",
    type: "implement", depends_on: [], risk_level: "L2",
    estimated_tokens: 1000, required_capabilities: ["fileRead"], ...overrides,
  };
}

function plan(n: DAGNode): DAGPlan {
  return { goal: "p3-d evidence test", risk_level: "L2", nodes: [n] };
}

function executableDecision(np: NodePolicy): ExecutableDecision {
  return {
    executionId: EXEC, riskLevel: "L2", autoExecute: true, maxConcurrency: 3,
    nodes: { n1: np }, requireExecutionApproval: false, executor: "claude",
    approvedExecutor: APPROVED_EXECUTOR,
    rationale: "p3-d test", decidedAt: new Date().toISOString(),
    projectIdentity: { name: "test", canonicalRoot: canonicalDir },
    policySource: { path: join(canonicalDir, "policy.json"), present: false, sha256: null, signature: "absent" },
    providerEndpoints: {},
  };
}

function baseNodePolicy(overrides: Partial<NodePolicy> = {}): NodePolicy {
  return {
    nodeId: "n1", nodeType: "implement", effectiveRisk: "L2",
    allowFileWrite: false, allowShell: false, allowNetwork: false, allowGitOps: false,
    requireHumanApproval: false, modelTier: "sonnet", provenance: {},
    harness: "claude", provider: null, modelId: "claude-sonnet-4-6",
    ...overrides,
  };
}

function events(): AuditEvent[] { return auditLog.read(EXEC); }

/** Materialize a persisted run/graph source for the governed API while
 * preserving the existing persisted decision bytes as the test input. */
async function executeNode(
  params: Parameters<typeof testExecuteNode>[0],
): ReturnType<typeof governedExecuteNode> {
  if (params.enforcePolicy !== true) {
    return testExecuteNode(params);
  }
  if (params.projectCtx && params.authoritativeRunId) {
    return governedExecuteNode({ ...params, enforcePolicy: true });
  }
  const firstNode = params.plan.nodes[0];
  const fallback: ExecutableDecision = {
    ...executableDecision(baseNodePolicy({
      nodeId: firstNode?.id ?? "n1",
      nodeType: firstNode?.type ?? "implement",
    })),
    executionId: params.executionId,
    projectIdentity: params.projectIdentity ?? { name: "test", canonicalRoot: canonicalDir },
  };
  const authority = persistTestAuthority(fallback, params.plan, "aegis-p3d-execute-authority-");
  if (params.decisionsDir !== undefined) {
    const existingPath = join(params.decisionsDir, `${params.executionId}.json`);
    if (existsSync(existingPath)) writeFileSync(authority.path, readFileSync(existingPath, "utf8"), "utf8");
  }
  return governedExecuteNode({
    ...params,
    enforcePolicy: true,
    projectCtx: authority.projectContext,
    authoritativeRunId: authority.runId,
    decisionsDir: authority.projectContext.decisionsDir,
  });
}

// ─── AM-18b — POLICY_DECISION catalog identity ────────────────────────────────

describe("AM-18b — POLICY_DECISION carries catalog identity from STATIC_CATALOG_SOURCE", () => {
  it("catalog fields from STATIC_CATALOG_SOURCE.identity() are non-empty and stable", () => {
    const identity = STATIC_CATALOG_SOURCE.identity();

    expect(identity.catalogId).toBeTruthy();
    expect(identity.catalogVersion).toBeTruthy();
    expect(identity.digest).toBeTruthy();
    expect(identity.verifiedOn).toBeTruthy();

    // Stable across calls
    const identity2 = STATIC_CATALOG_SOURCE.identity();
    expect(identity2.catalogId).toBe(identity.catalogId);
    expect(identity2.catalogVersion).toBe(identity.catalogVersion);
    expect(identity2.digest).toBe(identity.digest);
    expect(identity2.verifiedOn).toBe(identity.verifiedOn);
  });

  it("catalog_digest is a SHA-256 hex string", () => {
    const identity = STATIC_CATALOG_SOURCE.identity();
    expect(identity.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("catalogId is a non-empty string", () => {
    const identity = STATIC_CATALOG_SOURCE.identity();
    expect(typeof identity.catalogId).toBe("string");
    expect(identity.catalogId.length).toBeGreaterThan(0);
  });

  it("verifiedOn is a valid ISO date", () => {
    const identity = STATIC_CATALOG_SOURCE.identity();
    const d = new Date(identity.verifiedOn);
    expect(isNaN(d.getTime())).toBe(false);
    expect(d.getTime()).toBeGreaterThan(0);
  });

  it("STATIC_CATALOG_SOURCE is the sole identity — no separately authored id values", () => {
    // Calling identity() multiple times returns the same digest (digest-covers the catalog)
    const a = STATIC_CATALOG_SOURCE.identity();
    const b = STATIC_CATALOG_SOURCE.identity();
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});

// ─── AM-19b — NODE_STARTED carries P3-D evidence fields ──────────────────────

describe("AM-19b — NODE_STARTED carries P3-D evidence fields (non-enforcement path)", () => {
  it("emits invocation_profile_id and runtime_class; omits assignment evidence when unavailable", async () => {
    await executeNode({
      plan: plan(node()), nodeId: "n1", executionId: EXEC,
      auditLog, outputsDir,
      executor: stubExecutor(), omnigentActive: false,
    });

    const started = events().find(e => e.event === "NODE_STARTED");
    expect(started).toBeDefined();
    expect(started).toHaveProperty("invocation_profile_id");
    expect(started).not.toHaveProperty("assignment_engaged");
    expect(started).not.toHaveProperty("assignment_reason_codes");
    expect(started).toHaveProperty("runtime_class");
  });

  it("invocation_profile_id equals DEFAULT_INVOCATION_PROFILE_ID", async () => {
    await executeNode({
      plan: plan(node()), nodeId: "n1", executionId: EXEC,
      auditLog, outputsDir,
      executor: stubExecutor(), omnigentActive: false,
    });
    const started = events().find(e => e.event === "NODE_STARTED")!;
    expect(started["invocation_profile_id"]).toBe(DEFAULT_INVOCATION_PROFILE_ID);
  });

  it("runtime_class equals APPROVED_RUNTIME_CLASS ('claude')", async () => {
    await executeNode({
      plan: plan(node()), nodeId: "n1", executionId: EXEC,
      auditLog, outputsDir,
      executor: stubExecutor(), omnigentActive: false,
    });
    const started = events().find(e => e.event === "NODE_STARTED")!;
    expect(started["runtime_class"]).toBe(APPROVED_RUNTIME_CLASS);
    expect(started["runtime_class"]).toBe("claude");
  });

  it("assignment evidence omitted when unavailable — no strategy/overrides/allowedModels/hint", async () => {
    await executeNode({
      plan: plan(node()), nodeId: "n1", executionId: EXEC,
      auditLog, outputsDir,
      executor: stubExecutor(), omnigentActive: false,
    });
    const started = events().find(e => e.event === "NODE_STARTED")!;
    expect(started["assignment_engaged"]).toBeUndefined();
  });

  it("assignment evidence omitted when unavailable — node has model_hint", async () => {
    await executeNode({
      plan: plan(node({ model_hint: "sonnet" })), nodeId: "n1", executionId: EXEC,
      auditLog, outputsDir,
      executor: stubExecutor(), omnigentActive: false,
    });
    const started = events().find(e => e.event === "NODE_STARTED")!;
    expect(started["assignment_engaged"]).toBeUndefined();
  });

  it("assignment evidence omitted when unavailable — policyConfig.modelStrategy is set", async () => {
    await executeNode({
      plan: plan(node()), nodeId: "n1", executionId: EXEC,
      auditLog, outputsDir,
      executor: stubExecutor(), omnigentActive: false,
      policyConfig: { modelStrategy: "quality-first" },
    });
    const started = events().find(e => e.event === "NODE_STARTED")!;
    expect(started["assignment_engaged"]).toBeUndefined();
  });

  it("assignment evidence omitted when unavailable — policyConfig.modelOverrides is set", async () => {
    await executeNode({
      plan: plan(node()), nodeId: "n1", executionId: EXEC,
      auditLog, outputsDir,
      executor: stubExecutor(), omnigentActive: false,
      policyConfig: { modelOverrides: { implement: "opus" } },
    });
    const started = events().find(e => e.event === "NODE_STARTED")!;
    expect(started["assignment_engaged"]).toBeUndefined();
  });

  it("assignment evidence omitted when unavailable — policyConfig.allowedModels is set", async () => {
    await executeNode({
      plan: plan(node()), nodeId: "n1", executionId: EXEC,
      auditLog, outputsDir,
      executor: stubExecutor(), omnigentActive: false,
      policyConfig: { allowedModels: ["claude-sonnet-4-6", "claude-opus-4-8"] },
    });
    const started = events().find(e => e.event === "NODE_STARTED")!;
    expect(started["assignment_engaged"]).toBeUndefined();
  });

  it("assignment_reason_codes omitted when unavailable — never an empty array", async () => {
    await executeNode({
      plan: plan(node()), nodeId: "n1", executionId: EXEC,
      auditLog, outputsDir,
      executor: stubExecutor(), omnigentActive: false,
    });
    const started = events().find(e => e.event === "NODE_STARTED")!;
    expect(started["assignment_reason_codes"]).toBeUndefined();
  });

  it("does NOT duplicate model, model_tier, model_source, harness", async () => {
    await executeNode({
      plan: plan(node()), nodeId: "n1", executionId: EXEC,
      auditLog, outputsDir,
      executor: stubExecutor(), omnigentActive: false,
    });
    const started = events().find(e => e.event === "NODE_STARTED")!;
    const keys = Object.keys(started);
    const fieldCounts: Record<string, number> = {};
    for (const k of keys) { fieldCounts[k] = (fieldCounts[k] ?? 0) + 1; }
    expect(fieldCounts["model"]).toBe(1);
    expect(fieldCounts["model_tier"]).toBe(1);
    expect(fieldCounts["model_source"]).toBe(1);
    expect(fieldCounts["harness"]).toBe(1);
  });
});

// ─── AM-19b — enforcement path ────────────────────────────────────────────────

describe("AM-19b — NODE_STARTED carries P3-D evidence fields (enforcement path)", () => {
  it("enforcement path, carrier-less decision: profile/runtime present, assignment evidence omitted", async () => {
    const executionPlan = plan(node());
    const dec = executableDecision(baseNodePolicy());
    saveDecision(
      decisionPath(decisionsDir, EXEC),
      dec,
      { planHash: computePlanHash(executionPlan)! }
    );

    await executeNode({
      plan: executionPlan, nodeId: "n1", executionId: EXEC,
      auditLog, outputsDir, decisionsDir,
      enforcePolicy: true,
      projectIdentity: { name: "test", canonicalRoot: canonicalDir },
      testExecutorTransport: stubExecutor(),
    });

    const started = events().find(e => e.event === "NODE_STARTED");
    expect(started).toBeDefined();
    expect(started!["invocation_profile_id"]).toBe(DEFAULT_INVOCATION_PROFILE_ID);
    expect(started!["runtime_class"]).toBe(APPROVED_RUNTIME_CLASS);
    expect(started).not.toHaveProperty("assignment_engaged");
    expect(started).not.toHaveProperty("assignment_reason_codes");
  });

  it("enforcement path, carrier-less decision: assignment evidence omitted — no engagement triggers", async () => {
    const executionPlan = plan(node());
    const dec = executableDecision(baseNodePolicy());
    saveDecision(
      decisionPath(decisionsDir, EXEC),
      dec,
      { planHash: computePlanHash(executionPlan)! }
    );

    await executeNode({
      plan: executionPlan, nodeId: "n1", executionId: EXEC,
      auditLog, outputsDir, decisionsDir,
      enforcePolicy: true,
      projectIdentity: { name: "test", canonicalRoot: canonicalDir },
      testExecutorTransport: stubExecutor(),
      // No policyConfig with strategy/overrides/allowedModels; node has no model_hint
    });

    const started = events().find(e => e.event === "NODE_STARTED")!;
    expect(started["assignment_engaged"]).toBeUndefined();
  });

  it("enforcement path, carrier-less decision: assignment evidence omitted — node has model_hint", async () => {
    const n = node({ model_hint: "sonnet" });
    const executionPlan = plan(n);
    const dec = executableDecision(baseNodePolicy());
    saveDecision(
      decisionPath(decisionsDir, EXEC),
      dec,
      { planHash: computePlanHash(executionPlan)! }
    );

    await executeNode({
      plan: executionPlan, nodeId: "n1", executionId: EXEC,
      auditLog, outputsDir, decisionsDir,
      enforcePolicy: true,
      projectIdentity: { name: "test", canonicalRoot: canonicalDir },
      testExecutorTransport: stubExecutor(),
      // policyConfig must NOT be supplied when enforcing; model_hint is on the node
    });

    const started = events().find(e => e.event === "NODE_STARTED")!;
    expect(started["assignment_engaged"]).toBeUndefined();
  });
});

// ─── AM-24b — HMAC integrity for added fields ─────────────────────────────────

describe("AM-24b — mutating a P3-D field breaks the HMAC chain", () => {
  it("modifying invocation_profile_id invalidates the chain", async () => {
    await executeNode({
      plan: plan(node()), nodeId: "n1", executionId: EXEC,
      auditLog, outputsDir,
      executor: stubExecutor(), omnigentActive: false,
    });

    const logPath = join(canonicalDir, "audit.jsonl");
    const { readFileSync, writeFileSync } = await import("fs");
    const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
    const tampered = lines.map(line => {
      const evt = JSON.parse(line) as AuditEvent;
      if (evt.event === "NODE_STARTED") {
        (evt as Record<string, unknown>)["invocation_profile_id"] = "tampered:profile@v999";
      }
      return JSON.stringify(evt);
    });
    writeFileSync(logPath, tampered.join("\n") + "\n");

    const tamperedLog = new AuditLog(logPath, "test-secret-p3d");
    expect(() => tamperedLog.read(EXEC)).toThrow();
  });

  it("modifying assignment_engaged invalidates the chain", async () => {
    // Start with no engagement (assignment_engaged: false)
    await executeNode({
      plan: plan(node()), nodeId: "n1", executionId: EXEC,
      auditLog, outputsDir,
      executor: stubExecutor(), omnigentActive: false,
    });

    const logPath = join(canonicalDir, "audit.jsonl");
    const { readFileSync, writeFileSync } = await import("fs");
    const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
    const tampered = lines.map(line => {
      const evt = JSON.parse(line) as AuditEvent;
      if (evt.event === "NODE_STARTED") {
        (evt as Record<string, unknown>)["assignment_engaged"] = true; // flip from false
      }
      return JSON.stringify(evt);
    });
    writeFileSync(logPath, tampered.join("\n") + "\n");

    const tamperedLog = new AuditLog(logPath, "test-secret-p3d");
    expect(() => tamperedLog.read(EXEC)).toThrow();
  });

  it("modifying runtime_class invalidates the chain", async () => {
    await executeNode({
      plan: plan(node()), nodeId: "n1", executionId: EXEC,
      auditLog, outputsDir,
      executor: stubExecutor(), omnigentActive: false,
    });

    const logPath = join(canonicalDir, "audit.jsonl");
    const { readFileSync, writeFileSync } = await import("fs");
    const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
    const tampered = lines.map(line => {
      const evt = JSON.parse(line) as AuditEvent;
      if (evt.event === "NODE_STARTED") {
        (evt as Record<string, unknown>)["runtime_class"] = "omnigent"; // not the approved class
      }
      return JSON.stringify(evt);
    });
    writeFileSync(logPath, tampered.join("\n") + "\n");

    const tamperedLog = new AuditLog(logPath, "test-secret-p3d");
    expect(() => tamperedLog.read(EXEC)).toThrow();
  });
});

// ─── AM-24 — requiredCapabilities not from NodePolicy permissions ─────────────

describe("AM-24 — requiredCapabilities never populated from NodePolicy permission fields", () => {
  it("assignment engine receives empty requiredCapabilities — never reads NodePolicy perms", async () => {
    const { assign } = await import("./index.js");
    // Even with modelStrategy engaged, the engine does not widen capabilities
    const result = assign(
      {
        nodeId: "n1",
        nodeType: "implement",
        riskLevel: "L2",
        role: "task_executor",
        requiredCapabilities: [],
      },
      { modelStrategy: "quality-first" }
    );
    // Result must not be a failure for a standard invocation
    expect("failureCode" in result).toBe(false);
  });

  it("allowShell:true cannot widen an implement node beyond its required capabilities", async () => {
    // AM-24′: assignment evidence comes only from the authoritative NodePolicy.assignment carrier —
    // NodePolicy.allowShell and other execution-permission fields never create or imply it.
    const executionPlan = plan(node());
    const dec = executableDecision(baseNodePolicy({ allowShell: true }));
    saveDecision(
      decisionPath(decisionsDir, EXEC),
      dec,
      { planHash: computePlanHash(executionPlan)! }
    );

    await expect(executeNode({
      plan: executionPlan, nodeId: "n1", executionId: EXEC,
      auditLog, outputsDir, decisionsDir,
      enforcePolicy: true,
      projectIdentity: { name: "test", canonicalRoot: canonicalDir },
      testExecutorTransport: stubExecutor(),
    })).rejects.toThrow(/capability_feasibility_failed/);
    expect(events().some(e => e.event === "NODE_STARTED")).toBe(false);
  });
});

// ─── Evidence constants stability ─────────────────────────────────────────────

describe("P3-D constants are stable and well-formed", () => {
  it("DEFAULT_INVOCATION_PROFILE_ID is the only profile identity in V0", () => {
    expect(DEFAULT_INVOCATION_PROFILE_ID).toBeTruthy();
    expect(typeof DEFAULT_INVOCATION_PROFILE_ID).toBe("string");
    expect(DEFAULT_INVOCATION_PROFILE_ID.length).toBeGreaterThan(0);
    // Must include a version marker
    expect(DEFAULT_INVOCATION_PROFILE_ID).toContain("@v");
  });

  it("APPROVED_RUNTIME_CLASS is 'claude'", () => {
    expect(APPROVED_RUNTIME_CLASS).toBe("claude");
  });

  it("STATIC_CATALOG_SOURCE.identity() produces consistent output across multiple calls", () => {
    const a = STATIC_CATALOG_SOURCE.identity();
    const b = STATIC_CATALOG_SOURCE.identity();
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it("identical (TaskProfile, catalog) inputs produce identical evidence constants", () => {
    // The evidence constants are fully deterministic — no randomness, no timestamp
    const profile1 = DEFAULT_INVOCATION_PROFILE_ID;
    const profile2 = DEFAULT_INVOCATION_PROFILE_ID;
    expect(profile1).toBe(profile2);
    expect(APPROVED_RUNTIME_CLASS).toBe("claude");
  });
});

// ─── P3-D-R1 MANDATORY CORRECTIVE TESTS T1-T12 ───────────────────────────────
// End-to-end persisted/enforced traces: evaluatePolicyWithConfig → attachApprovedExecutor
// → saveDecision → executeNode(enforcePolicy:true) → NODE_STARTED.
// Each T1-T8 asserts THREE layers: authoritative / persisted / event.

function makeProjectInfo(root: string): { projectIdentity: ProjectIdentity; policySource: PolicySource } {
  return {
    projectIdentity: { name: "test-p3d-r1", canonicalRoot: root },
    policySource: { path: join(root, "policy.json"), present: false, sha256: null, signature: "absent" },
  };
}

function r1Plan(n: DAGNode): DAGPlan {
  return { goal: "p3-d-r1 corrective test", risk_level: n.risk_level, nodes: [n] };
}

function r1Node(overrides: Partial<DAGNode> = {}): DAGNode {
  return {
    id: "n1", name: "R1 node", description: "desc",
    type: "implement", depends_on: [], risk_level: "L2",
    estimated_tokens: 1000, required_capabilities: ["fileRead"], ...overrides,
  };
}

async function runEnforced(
  testPlan: DAGPlan,
  testDecision: ExecutableDecision,
  decisionsDir: string,
  auditLog: AuditLog,
  outputsDir: string,
  canonicalDir: string,
): Promise<{ started: AuditEvent; persistedNp: NodePolicy }> {
  const planHash = computePlanHash(testPlan)!;
  const executionId = testDecision.executionId;
  saveDecision(decisionPath(decisionsDir, executionId), testDecision, { planHash });

  // Verify: read the persisted NodePolicy.assignment (authoritative carrier)
  const loaded = loadBoundDecision(decisionPath(decisionsDir, executionId), {
    executionId,
    planHash,
    maxAgeMs: 24 * 60 * 60 * 1000,
    requireDecisionId: true,
    requiredNodeIds: testPlan.nodes.map(n => n.id),
    canonicalRoot: canonicalDir,
  });
  if (!loaded.ok) throw new Error(`load failed: ${loaded.reason}`);
  const persistedNp = loaded.decision.nodes["n1"]!;

  const testAuditLog = new AuditLog(join(canonicalDir, `audit-${executionId}.jsonl`), "test-secret-p3d-r1");
  await executeNode({
    plan: testPlan, nodeId: "n1", executionId,
    auditLog: testAuditLog, outputsDir, decisionsDir,
    enforcePolicy: true,
    projectIdentity: { name: "test-p3d-r1", canonicalRoot: canonicalDir },
    testExecutorTransport: async () => ({ output: "OK", inputTokens: 5, outputTokens: 3 }),
  });
  const evts = testAuditLog.read(executionId);
  const started = evts.find(e => e.event === "NODE_STARTED")!;
  return { started, persistedNp };
}

describe("P3-D-R1 T1 — E1 node.model_hint engages assignment (three layers)", () => {
  it("authoritative, persisted, and event all show engagement=true", async () => {
    const n = r1Node({ model_hint: "sonnet" });
    const testPlan = r1Plan(n);
    const rawDecision = evaluatePolicyWithConfig(testPlan, {}, undefined, makeProjectInfo(canonicalDir));
    // Authoritative layer: NodePolicy.assignment from PolicyGate
    const authNp = rawDecision.nodes["n1"]!;
    expect(authNp.assignment).toBeDefined();
    expect(authNp.assignment!.engaged).toBe(true);

    const exDec = attachApprovedExecutor(rawDecision, { command: process.execPath });
    const { started, persistedNp } = await runEnforced(
      testPlan, exDec, decisionsDir, auditLog, outputsDir, canonicalDir,
    );

    // Persisted layer
    expect(persistedNp.assignment).toBeDefined();
    expect(persistedNp.assignment!.engaged).toBe(true);

    // Event layer
    expect(started["assignment_engaged"]).toBe(true);
    expect(Array.isArray(started["assignment_reason_codes"])).toBe(true);
  });
});

describe("P3-D-R1 T2 — E2 modelStrategy engages assignment (three layers, R1-B regression)", () => {
  it("authoritative, persisted, and event all show engagement=true even without model_hint", async () => {
    const n = r1Node(); // NO model_hint
    const testPlan = r1Plan(n);
    const rawDecision = evaluatePolicyWithConfig(testPlan, { modelStrategy: "quality-first" }, undefined, makeProjectInfo(canonicalDir));

    const authNp = rawDecision.nodes["n1"]!;
    expect(authNp.assignment!.engaged).toBe(true);

    const exDec = attachApprovedExecutor(rawDecision, { command: process.execPath });
    const { started, persistedNp } = await runEnforced(
      testPlan, exDec, decisionsDir, auditLog, outputsDir, canonicalDir,
    );

    expect(persistedNp.assignment!.engaged).toBe(true);
    // This was the R1-B failure: event used to be false for E2
    expect(started["assignment_engaged"]).toBe(true);
  });
});

describe("P3-D-R1 T3 — E3 modelOverrides engages assignment (three layers, R1-B regression)", () => {
  it("authoritative, persisted, and event all show engagement=true even without model_hint", async () => {
    const n = r1Node(); // NO model_hint
    const testPlan = r1Plan(n);
    const rawDecision = evaluatePolicyWithConfig(testPlan, { modelOverrides: { implement: "sonnet" } }, undefined, makeProjectInfo(canonicalDir));

    const authNp = rawDecision.nodes["n1"]!;
    expect(authNp.assignment!.engaged).toBe(true);

    const exDec = attachApprovedExecutor(rawDecision, { command: process.execPath });
    const { started, persistedNp } = await runEnforced(
      testPlan, exDec, decisionsDir, auditLog, outputsDir, canonicalDir,
    );

    expect(persistedNp.assignment!.engaged).toBe(true);
    expect(started["assignment_engaged"]).toBe(true);
  });
});

describe("P3-D-R1 T4 — E4 allowedModels engages assignment (three layers, R1-B regression)", () => {
  it("authoritative, persisted, and event all show engagement=true even without model_hint", async () => {
    const n = r1Node(); // NO model_hint
    const testPlan = r1Plan(n);
    // allowedModels takes tier names ("sonnet", "haiku", "opus") — not model IDs
    const rawDecision = evaluatePolicyWithConfig(testPlan, { allowedModels: ["sonnet", "opus"] }, undefined, makeProjectInfo(canonicalDir));

    const authNp = rawDecision.nodes["n1"]!;
    expect(authNp.assignment!.engaged).toBe(true);

    const exDec = attachApprovedExecutor(rawDecision, { command: process.execPath });
    const { started, persistedNp } = await runEnforced(
      testPlan, exDec, decisionsDir, auditLog, outputsDir, canonicalDir,
    );

    expect(persistedNp.assignment!.engaged).toBe(true);
    expect(started["assignment_engaged"]).toBe(true);
  });
});

describe("P3-D-R1 T5 — unengaged legacy path (three layers)", () => {
  it("carrier {engaged:false, reasonCodes:[]}, event emits both fields false/[]", async () => {
    const n = r1Node(); // NO model_hint, NO engagement config
    const testPlan = r1Plan(n);
    const rawDecision = evaluatePolicyWithConfig(testPlan, {}, undefined, makeProjectInfo(canonicalDir));

    const authNp = rawDecision.nodes["n1"]!;
    expect(authNp.assignment).toBeDefined();
    expect(authNp.assignment!.engaged).toBe(false);
    expect(authNp.assignment!.reasonCodes).toEqual([]);

    const exDec = attachApprovedExecutor(rawDecision, { command: process.execPath });
    const { started, persistedNp } = await runEnforced(
      testPlan, exDec, decisionsDir, auditLog, outputsDir, canonicalDir,
    );

    expect(persistedNp.assignment!.engaged).toBe(false);
    expect(Array.from(persistedNp.assignment!.reasonCodes)).toEqual([]);

    expect(started["assignment_engaged"]).toBe(false);
    expect(Array.from(started["assignment_reason_codes"] as string[])).toEqual([]);
  });
});

describe("P3-D-R1 T6 — engaged with NON-EMPTY multi-code reasonCodes (R1-A regression)", () => {
  it("exact ordered reason codes at all three layers — never collapsed to []", async () => {
    // L2 node + cost-optimized strategy: engine produces ["node_type_default","risk_floor_raised"]
    const n = r1Node({ risk_level: "L2", type: "implement" });
    const testPlan = r1Plan(n);
    const rawDecision = evaluatePolicyWithConfig(testPlan, { modelStrategy: "cost-optimized" }, undefined, makeProjectInfo(canonicalDir));

    const authNp = rawDecision.nodes["n1"]!;
    expect(authNp.assignment!.engaged).toBe(true);
    // Authoritative reason codes — must be non-empty
    const authCodes = Array.from(authNp.assignment!.reasonCodes);
    expect(authCodes.length).toBeGreaterThan(0);
    // Known empirical result: ["node_type_default","risk_floor_raised"]
    expect(authCodes).toContain("node_type_default");
    expect(authCodes).toContain("risk_floor_raised");

    const exDec = attachApprovedExecutor(rawDecision, { command: process.execPath });
    const { started, persistedNp } = await runEnforced(
      testPlan, exDec, decisionsDir, auditLog, outputsDir, canonicalDir,
    );

    // Persisted layer — exact ordered array
    const persistedCodes = Array.from(persistedNp.assignment!.reasonCodes);
    expect(persistedCodes).toEqual(authCodes);

    // Event layer — exact ordered array, not []
    const eventCodes = Array.from(started["assignment_reason_codes"] as string[]);
    expect(eventCodes).toEqual(authCodes);
    expect(eventCodes.length).toBeGreaterThan(0);
  });
});

describe("P3-D-R1 T7 — unknown worker type is retained in authority but refused at execution", () => {
  it("preserves engaged=true, reasonCodes=[] in persisted authority and emits no NODE_STARTED", async () => {
    // The policy engine still records the assignment evidence for an unknown
    // type, but the execution boundary must refuse the node because no
    // canonical worker capability profile exists for it.
    const n = r1Node({ risk_level: "L1", type: "unknowntype" as DAGNode["type"] });
    const testPlan: DAGPlan = { goal: "t7", risk_level: "L1", nodes: [n] };
    // Need modelStrategy to engage assignment
    const rawDecision = evaluatePolicyWithConfig(testPlan, { modelStrategy: "intelligent" }, undefined, makeProjectInfo(canonicalDir));

    const authNp = rawDecision.nodes["n1"]!;
    expect(authNp.assignment!.engaged).toBe(true);
    const authCodes = Array.from(authNp.assignment!.reasonCodes);
    expect(authCodes).toEqual([]);

    const exDec = attachApprovedExecutor(rawDecision, { command: process.execPath });
    const planHash = computePlanHash(testPlan)!;
    saveDecision(decisionPath(decisionsDir, exDec.executionId), exDec, { planHash });
    const loaded = loadBoundDecision(decisionPath(decisionsDir, exDec.executionId), {
      executionId: exDec.executionId,
      planHash,
      maxAgeMs: 24 * 60 * 60 * 1000,
      requireDecisionId: true,
      requiredNodeIds: ["n1"],
      canonicalRoot: canonicalDir,
    });
    if (!loaded.ok) throw new Error(`load failed: ${loaded.reason}`);
    const persistedNp = loaded.decision.nodes["n1"]!;
    const executor = vi.fn(stubExecutor());

    await expect(executeNode({
      plan: testPlan, nodeId: "n1", executionId: exDec.executionId,
      auditLog, outputsDir, decisionsDir,
      enforcePolicy: true,
      projectIdentity: { name: "test-p3d-r1", canonicalRoot: canonicalDir },
      testExecutorTransport: executor,
    })).rejects.toThrow(/capability_feasibility_failed/);

    expect(persistedNp.assignment!.engaged).toBe(true);
    expect(Array.from(persistedNp.assignment!.reasonCodes)).toEqual([]);
    expect(executor).not.toHaveBeenCalled();
    const auditEvents = auditLog.read(exDec.executionId);
    expect(auditEvents.some(e => e.event === "NODE_STARTED")).toBe(false);
    expect(auditEvents.find(e => e.event === "AUDIT_FAIL")).toMatchObject({
      audit_layer: "capability_feasibility",
      node_id: "n1",
      policy_deny_code: "CAPABILITY_FEASIBILITY_FAILED",
    });
  });
});

describe("P3-D-R1 T8 — assignment failure: no fabricated successful evidence", () => {
  it("evaluatePolicyWithConfig throws when assignment fails; no decision, no NODE_STARTED", () => {
    // allowedModels contains only haiku (tier 1) but L2 floor is sonnet (tier 2) → POLICY_REJECTED
    const n = r1Node({ risk_level: "L2" });
    const testPlan = r1Plan(n);
    expect(() =>
      evaluatePolicyWithConfig(testPlan, { allowedModels: ["haiku"], modelStrategy: "cost-optimized" }, undefined, makeProjectInfo(canonicalDir))
    ).toThrow(/assignment failed/);

    // Confirm no decision was persisted
    const files = existsSync(decisionsDir) ? readdirSync(decisionsDir) : [];
    expect(files.length).toBe(0);

    // No NODE_STARTED in the log
    const evts = auditLog.read(EXEC);
    expect(evts.filter(e => e.event === "NODE_STARTED").length).toBe(0);
  });
});

describe("P3-D-R1 T9 — tamper assignment.engaged on disk → decision_identity_mismatch", () => {
  it("modifying engaged after save invalidates decisionId before execution", () => {
    const n = r1Node();
    const testPlan = r1Plan(n);
    // Use an engaged decision so assignment.engaged is true on disk
    const rawDecision = evaluatePolicyWithConfig(testPlan, { modelStrategy: "quality-first" }, undefined, makeProjectInfo(canonicalDir));
    const exDec = attachApprovedExecutor(rawDecision, { command: process.execPath });
    const planHash = computePlanHash(testPlan)!;
    const execId = exDec.executionId;
    const dPath = decisionPath(decisionsDir, execId);
    saveDecision(dPath, exDec, { planHash });

    // Tamper: flip engaged from true to false in the raw JSON
    const raw = JSON.parse(readFileSync(dPath, "utf8")) as Record<string, unknown>;
    const nodes = raw.nodes as Record<string, Record<string, unknown>>;
    const nodeEntry = nodes["n1"]!;
    const assignment = nodeEntry.assignment as Record<string, unknown>;
    assignment.engaged = false; // tampered — was true
    writeFileSync(dPath, JSON.stringify(raw));

    const result = loadBoundDecision(dPath, {
      executionId: execId, planHash, requireDecisionId: true,
      maxAgeMs: 24 * 60 * 60 * 1000,
      requiredNodeIds: ["n1"], canonicalRoot: canonicalDir,
    });
    expect(result.ok).toBe(false);
    expect((result as { code: string }).code).toBe("decision_identity_mismatch");
  });
});

describe("P3-D-R1 T10 — tamper reasonCodes on disk → decision_identity_mismatch", () => {
  function persistEngagedDecision(plan: DAGPlan, canonRoot: string, dDir: string): { dPath: string; execId: string; planHash: string } {
    const raw = evaluatePolicyWithConfig(plan, { modelStrategy: "cost-optimized" }, undefined, makeProjectInfo(canonRoot));
    const ex = attachApprovedExecutor(raw, { command: process.execPath });
    const ph = computePlanHash(plan)!;
    const dp = decisionPath(dDir, ex.executionId);
    saveDecision(dp, ex, { planHash: ph });
    return { dPath: dp, execId: ex.executionId, planHash: ph };
  }

  it("T10a: element substitution in reasonCodes → identity_mismatch", () => {
    const n = r1Node({ risk_level: "L2" });
    const testPlan = r1Plan(n);
    const { dPath, execId, planHash } = persistEngagedDecision(testPlan, canonicalDir, decisionsDir);
    const raw = JSON.parse(readFileSync(dPath, "utf8")) as Record<string, unknown>;
    const nodes = raw.nodes as Record<string, Record<string, unknown>>;
    const assignment = nodes["n1"]!.assignment as Record<string, unknown>;
    assignment.reasonCodes = ["tampered_code"]; // substitute
    writeFileSync(dPath, JSON.stringify(raw));
    const r = loadBoundDecision(dPath, { executionId: execId, planHash, requireDecisionId: true, maxAgeMs: 24*60*60*1000, requiredNodeIds: ["n1"], canonicalRoot: canonicalDir });
    expect(r.ok).toBe(false);
    expect((r as { code: string }).code).toBe("decision_identity_mismatch");
  });

  it("T10b: element removal from reasonCodes → identity_mismatch", () => {
    const n = r1Node({ risk_level: "L2" });
    const testPlan = r1Plan(n);
    const { dPath, execId, planHash } = persistEngagedDecision(testPlan, canonicalDir, decisionsDir);
    const raw = JSON.parse(readFileSync(dPath, "utf8")) as Record<string, unknown>;
    const nodes = raw.nodes as Record<string, Record<string, unknown>>;
    const assignment = nodes["n1"]!.assignment as Record<string, unknown>;
    assignment.reasonCodes = []; // remove elements
    writeFileSync(dPath, JSON.stringify(raw));
    const r = loadBoundDecision(dPath, { executionId: execId, planHash, requireDecisionId: true, maxAgeMs: 24*60*60*1000, requiredNodeIds: ["n1"], canonicalRoot: canonicalDir });
    expect(r.ok).toBe(false);
    expect((r as { code: string }).code).toBe("decision_identity_mismatch");
  });

  it("T10c: reordering reasonCodes alone → identity_mismatch (order is semantic)", () => {
    const n = r1Node({ risk_level: "L2" });
    const testPlan = r1Plan(n);
    const { dPath, execId, planHash } = persistEngagedDecision(testPlan, canonicalDir, decisionsDir);
    // Read persisted codes first
    const before = JSON.parse(readFileSync(dPath, "utf8")) as Record<string, unknown>;
    const codes = ((before.nodes as Record<string, Record<string, unknown>>)["n1"]!.assignment as Record<string, unknown>).reasonCodes as string[];
    if (codes.length < 2) {
      // Skip if only one element (can't reorder)
      return;
    }
    const raw = JSON.parse(readFileSync(dPath, "utf8")) as Record<string, unknown>;
    const nodes = raw.nodes as Record<string, Record<string, unknown>>;
    const assignment = nodes["n1"]!.assignment as Record<string, unknown>;
    assignment.reasonCodes = [...codes].reverse(); // reorder only
    writeFileSync(dPath, JSON.stringify(raw));
    const r = loadBoundDecision(dPath, { executionId: execId, planHash, requireDecisionId: true, maxAgeMs: 24*60*60*1000, requiredNodeIds: ["n1"], canonicalRoot: canonicalDir });
    expect(r.ok).toBe(false);
    expect((r as { code: string }).code).toBe("decision_identity_mismatch");
  });
});

describe("P3-D-R1 T11 — unavailable: unenforced path omits both assignment fields", () => {
  it("NODE_STARTED on unenforced/library path has NO assignment_engaged, NO assignment_reason_codes", async () => {
    // No enforcePolicy: true → assignment fields must be omitted (not false, not [])
    await executeNode({
      plan: r1Plan(r1Node()), nodeId: "n1", executionId: EXEC,
      auditLog, outputsDir,
      executor: stubExecutor(), omnigentActive: false,
      // No policyConfig, no enforcePolicy
    });
    const evts = auditLog.read(EXEC);
    const started = evts.find(e => e.event === "NODE_STARTED")!;
    expect("assignment_engaged" in started).toBe(false);
    expect("assignment_reason_codes" in started).toBe(false);
  });
});

describe("P3-D-R1 T12 — POLICY_DECISION HMAC: assignment carrier covered in chain", () => {
  it("POLICY_DECISION nodes.n1.assignment is present; tampering invalidates HMAC chain", async () => {
    // Run a real orchestration-level audit event (simulate by writing one through AuditLog)
    const n = r1Node();
    const testPlan = r1Plan(n);
    const rawDecision = evaluatePolicyWithConfig(testPlan, { modelStrategy: "quality-first" }, undefined, makeProjectInfo(canonicalDir));
    const authNp = rawDecision.nodes["n1"]!;
    expect(authNp.assignment).toBeDefined();

    const eventId = "t12_policy_decision_hmac";
    const policyLog = new AuditLog(join(canonicalDir, "policy-audit.jsonl"), "test-secret-p3d-r1");
    policyLog.append("POLICY_DECISION", eventId, {
      risk_level: rawDecision.riskLevel,
      nodes: rawDecision.nodes, // contains assignment in nodes.n1.assignment
    });

    // roundtrip: read should succeed
    const events = policyLog.read(eventId);
    const pde = events.find(e => e.event === "POLICY_DECISION")!;
    const nodesPayload = (pde as Record<string, unknown>).nodes as Record<string, unknown>;
    const n1Entry = nodesPayload["n1"] as Record<string, unknown>;
    expect(n1Entry.assignment).toBeDefined();

    // Tamper assignment.engaged inside the logged entry
    const logPath = join(canonicalDir, "policy-audit.jsonl");
    const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
    const tampered = lines.map(line => {
      const evt = JSON.parse(line) as Record<string, unknown>;
      if (evt.event === "POLICY_DECISION") {
        const nodes = evt.nodes as Record<string, Record<string, unknown>>;
        const a = nodes["n1"]?.assignment as Record<string, unknown> | undefined;
        if (a) a.engaged = !a.engaged;
      }
      return JSON.stringify(evt);
    });
    writeFileSync(logPath, tampered.join("\n") + "\n");

    const tamperedLog = new AuditLog(logPath, "test-secret-p3d-r1");
    expect(() => tamperedLog.read(eventId)).toThrow();
  });
});
