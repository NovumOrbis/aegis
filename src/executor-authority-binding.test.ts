/**
 * PKG-C3 — executor authority binding.
 *
 * C3-M*: the approved executor identity is STRUCTURALLY MANDATORY for any
 *        decision that can authorize execution, and its authoritative material
 *        binds into the one decision-identity authority.
 * C3-I*: injection and factory output can no longer become competing executor
 *        authority, and the approved executor CLASS cannot be substituted.
 * C3-T*: the test-only transport seam sits below the authority boundary.
 * C3-P*: plan-hash authority is untouched.
 *
 * Fixtures are controlled temporary executables plus node's own binary. No
 * system binary is mutated.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  attachApprovedExecutor,
  computePlanHash,
  decisionPath,
  defaultExecutorCommand,
  loadBoundDecision,
  saveDecision,
  stampDecision,
} from "./decision-store.js";
import { computeDecisionId, validateDecision } from "./policy-decision-guard.js";
import { resolveLocalExecutorIdentity, type LocalExecutorIdentity } from "./executor-identity.js";
import { executeNode as governedExecuteNode } from "./execute-node.js";
import { AuditLog } from "./audit-log.js";
import type { ExecutableDecision, NodePolicy, PolicyDecision } from "./policy-gate.js";
import type { DAGPlan } from "./decomposer.js";
import type { AgentExecutor } from "./subagent-bridge.js";
import { persistTestAuthority, cleanupTestAuthorities } from "./test-authority-fixtures.js";

const EXEC = "exec_c3_authority_0001";
let dir: string;
let outputsDir: string;
let decisionsDir: string;
let logPath: string;
let approvedExecutor: LocalExecutorIdentity;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aegis-c3-")));
  outputsDir = join(dir, "outputs");
  decisionsDir = join(dir, "decisions");
  logPath = join(dir, "audit.jsonl");
  mkdirSync(outputsDir, { recursive: true });
  mkdirSync(decisionsDir, { recursive: true });
  process.env.AEGIS_HMAC_SECRET = "c3-test-secret";
  approvedExecutor = resolveLocalExecutorIdentity({ command: process.execPath });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  cleanupTestAuthorities();
  delete process.env.AEGIS_EXECUTOR;
});

/** Materialize the persisted graph/run source expected by the governed API;
 * the decision bytes in the test's original decisionsDir remain the fixture
 * under test. */
async function executeNode(
  params: Parameters<typeof governedExecuteNode>[0],
): ReturnType<typeof governedExecuteNode> {
  if (params.enforcePolicy !== true || (params.projectCtx && params.authoritativeRunId)) {
    return governedExecuteNode(params);
  }
  const firstNode = params.plan.nodes[0];
  const fallback: ExecutableDecision = {
    ...baseDecision({
      nodes: {
        [firstNode?.id ?? "n1"]: nodePolicy({
          nodeId: firstNode?.id ?? "n1",
          nodeType: firstNode?.type ?? "research",
        }),
      },
    }),
    executionId: params.executionId,
    projectIdentity: params.projectIdentity ?? { name: "c3", canonicalRoot: dir },
  };
  const authority = persistTestAuthority(params.decision ?? fallback, params.plan, "aegis-c3-execute-authority-");
  if (params.decision === undefined && params.decisionsDir !== undefined) {
    const existingPath = decisionPath(params.decisionsDir, params.executionId);
    try {
      writeFileSync(authority.path, require("fs").readFileSync(existingPath, "utf8"), "utf8");
    } catch {
      // The production loader will classify an absent decision from the new
      // source; no fallback decision is an authority substitute.
    }
  }
  return governedExecuteNode({
    ...params,
    projectCtx: authority.projectContext,
    authoritativeRunId: authority.runId,
    decisionsDir: authority.projectContext.decisionsDir,
    ...(params.projectIdentity !== undefined ? { projectIdentity: params.projectIdentity } : {}),
  });
}

function nodePolicy(over: Partial<NodePolicy> = {}): NodePolicy {
  return {
    nodeId: "n1",
    nodeType: "research",
    effectiveRisk: "L1",
    allowFileWrite: false,
    allowShell: false,
    allowNetwork: false,
    allowGitOps: false,
    requireHumanApproval: false,
    modelTier: "sonnet",
    harness: "claude",
    provider: null,
    modelId: "claude-sonnet-4-6",
    provenance: {},
    ...over,
  };
}

function baseDecision(over: Partial<ExecutableDecision> = {}): ExecutableDecision {
  return {
    executionId: EXEC,
    riskLevel: "L1",
    autoExecute: true,
    maxConcurrency: 2,
    nodes: { n1: nodePolicy() },
    requireExecutionApproval: false,
    executor: "claude",
    approvedExecutor,
    projectIdentity: { name: "c3", canonicalRoot: dir },
    policySource: { path: join(dir, "policy.json"), present: false, sha256: null, signature: "absent" },
    providerEndpoints: {},
    rationale: "c3 test",
    decidedAt: new Date().toISOString(),
    ...over,
  };
}

function plan(): DAGPlan {
  return {
    goal: "c3",
    risk_level: "L1",
    nodes: [{ id: "n1", name: "N1", type: "research", description: "d", depends_on: [], risk_level: "L1", estimated_tokens: 1000, required_capabilities: ["fileRead"] }],
  } as unknown as DAGPlan;
}

const binding = () => ({
  executionId: EXEC,
  planHash: computePlanHash(plan())!,
  requireDecisionId: false,
  canonicalRoot: dir,
});

/**
 * Write a distinct temporary executable and return its canonical path.
 *
 * The default body is deliberately NOT a `#!` script: since HD-B2-4 a script is
 * not an authorized executor class, and identity capture refuses one (C9).
 */
function tempExecutable(name: string, body = `direct image ${Math.random()}\n`): string {
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const path = join(binDir, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return realpathSync(path);
}

// ─── C3-M: mandatory field ───────────────────────────────────────────────────

describe("C3-M — approved executor identity is structurally mandatory", () => {
  it("C3-M1 a decision without executor identity is rejected", () => {
    const { approvedExecutor: _omitted, ...withoutIdentity } = baseDecision();
    const result = validateDecision({ ...withoutIdentity, planHash: binding().planHash }, binding());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("decision_incomplete");
      expect(result.reason).toMatch(/approvedExecutor/);
    }
  });

  it("C3-M2 a null executor identity is rejected", () => {
    const raw = { ...baseDecision(), approvedExecutor: null, planHash: binding().planHash };
    const result = validateDecision(raw, binding());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("decision_incomplete");
  });

  it("C3-M3 a malformed executor descriptor is rejected", () => {
    for (const bad of [
      {},
      { ...approvedExecutor, kind: "remote_api" },
      { ...approvedExecutor, resolvedPath: "relative/path" },
      { ...approvedExecutor, contentSha256: "nope" },
      { ...approvedExecutor, sizeBytes: -1 },
      { ...approvedExecutor, approvedEnv: { values: { API_KEY: "s3cr3t" }, secretNames: [] } },
    ]) {
      const raw = { ...baseDecision(), approvedExecutor: bad, planHash: binding().planHash };
      const result = validateDecision(raw, binding());
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("decision_malformed");
        expect(result.reason).not.toContain("s3cr3t");
      }
    }
  });

  it("C3-M12 a legacy executable decision lacking identity fails closed on load — no upgrade path", () => {
    const { approvedExecutor: _omitted, ...legacy } = baseDecision();
    const stamped = {
      ...legacy,
      planHash: binding().planHash,
      decisionId: computeDecisionId({ ...legacy, planHash: binding().planHash } as PolicyDecision),
    };
    const p = decisionPath(decisionsDir, EXEC);
    writeFileSync(p, JSON.stringify(stamped, null, 2), { mode: 0o600 });
    const loaded = loadBoundDecision(p, { ...binding(), requireDecisionId: true });
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.code).toBe("decision_incomplete");
  });

  it("C3-M13 stampDecision refuses a decision without a valid identity", () => {
    const { approvedExecutor: _omitted, ...withoutIdentity } = baseDecision();
    expect(() => stampDecision(withoutIdentity as ExecutableDecision, "plan-hash")).toThrowError(
      /approved executor identity/
    );
    expect(() =>
      stampDecision({ ...baseDecision(), approvedExecutor: {} as LocalExecutorIdentity }, "plan-hash")
    ).toThrowError(/approved executor identity/);
  });

  it("C3-M14 saveDecision cannot persist an unbound executable decision", () => {
    const { approvedExecutor: _omitted, ...withoutIdentity } = baseDecision();
    expect(() =>
      saveDecision(decisionPath(decisionsDir, EXEC), withoutIdentity as ExecutableDecision, {
        planHash: binding().planHash,
      })
    ).toThrowError(/approved executor identity/);
  });

  it("C3-M15 attachApprovedExecutor refuses a decision approving a non-local executor", () => {
    const providerDecision = baseDecision({
      nodes: { n1: nodePolicy({ harness: "codex", provider: "openai" }) },
    }) as PolicyDecision;
    expect(() => attachApprovedExecutor(providerDecision)).toThrowError(
      /remote executor identity is not representable/
    );
  });
});

// ─── C3-M4..M11: decision identity binding ───────────────────────────────────

describe("C3-M — executor identity binds into decision identity", () => {
  // One fixed decision; ONLY the executor identity varies between calls, so a
  // difference in decision id can come from nothing else.
  let fixed: ExecutableDecision;
  beforeEach(() => { fixed = baseDecision(); });
  const idFor = (identity: LocalExecutorIdentity): string =>
    computeDecisionId({ ...fixed, approvedExecutor: identity, planHash: "ph" } as PolicyDecision);

  it("C3-M4 changing resolvedPath changes the decision id", () => {
    const other = { ...approvedExecutor, resolvedPath: tempExecutable("other") };
    expect(idFor(other)).not.toBe(idFor(approvedExecutor));
  });

  it("C3-M5 changing contentSha256 changes the decision id", () => {
    const other = { ...approvedExecutor, contentSha256: "a".repeat(64) };
    expect(idFor(other)).not.toBe(idFor(approvedExecutor));
  });

  it("C3-M6 changing size changes the decision id", () => {
    expect(idFor({ ...approvedExecutor, sizeBytes: approvedExecutor.sizeBytes + 1 })).not.toBe(
      idFor(approvedExecutor)
    );
  });

  it("C3-M7 changing platform changes the decision id", () => {
    expect(idFor({ ...approvedExecutor, platform: "someos-somearch" })).not.toBe(idFor(approvedExecutor));
  });

  it("C3-M8 changing the approved environment changes the decision id", () => {
    const withEnv = resolveLocalExecutorIdentity({
      command: process.execPath,
      approvedEnv: { values: { PATH: "/usr/bin" } },
    });
    const withOtherEnv = resolveLocalExecutorIdentity({
      command: process.execPath,
      approvedEnv: { values: { PATH: "/opt/bin" } },
    });
    const withSecret = resolveLocalExecutorIdentity({
      command: process.execPath,
      approvedEnv: { values: { PATH: "/usr/bin" }, secretNames: ["ANTHROPIC_API_KEY"] },
    });
    expect(idFor(withEnv)).not.toBe(idFor(withOtherEnv));
    expect(idFor(withEnv)).not.toBe(idFor(withSecret));
  });

  it("C3-M8b changing approvedArgv0 changes the decision id", () => {
    expect(idFor({ ...approvedExecutor, approvedArgv0: "claude" })).not.toBe(idFor(approvedExecutor));
  });

  it("C3-M9 the diagnostic resolvedAt does NOT change the decision id", () => {
    expect(idFor({ ...approvedExecutor, resolvedAt: "2099-01-01T00:00:00.000Z" })).toBe(
      idFor(approvedExecutor)
    );
  });

  it("C3-M10 the non-authoritative statHint does NOT change the decision id", () => {
    expect(idFor({ ...approvedExecutor, statHint: { dev: "9", ino: "9", mtimeMs: 9 } })).toBe(
      idFor(approvedExecutor)
    );
    expect(idFor({ ...approvedExecutor, requestedCommand: "asked/for/it/differently" })).toBe(
      idFor(approvedExecutor)
    );
  });

  it("C3-M11 approved-environment key order does not change the decision id", () => {
    const a = resolveLocalExecutorIdentity({
      command: process.execPath,
      approvedEnv: { values: { B: "2", A: "1" }, secretNames: ["Z_TOKEN", "A_TOKEN"] },
    });
    const b = resolveLocalExecutorIdentity({
      command: process.execPath,
      approvedEnv: { values: { A: "1", B: "2" }, secretNames: ["A_TOKEN", "Z_TOKEN"] },
    });
    expect(idFor(a)).toBe(idFor(b));
  });

  it("C3-M16 a tampered identity invalidates the persisted decision id", () => {
    const p = decisionPath(decisionsDir, EXEC);
    saveDecision(p, baseDecision(), { planHash: binding().planHash });
    const raw = JSON.parse(require("fs").readFileSync(p, "utf8")) as Record<string, unknown>;
    (raw.approvedExecutor as Record<string, unknown>).contentSha256 = "b".repeat(64);
    writeFileSync(p, JSON.stringify(raw, null, 2));
    const loaded = loadBoundDecision(p, { ...binding(), requireDecisionId: true });
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.code).toBe("decision_identity_mismatch");
  });
});

// ─── C3-P: plan hash authority ───────────────────────────────────────────────

describe("C3-P — plan hash authority is untouched", () => {
  it("C3-P1 computePlanHash ignores executor identity entirely", () => {
    const before = computePlanHash(plan());
    // The plan object is the only input; identity lives on the decision.
    expect(computePlanHash(plan())).toBe(before);
    expect(before).toHaveLength(64);
  });
});

// ─── C3-I: injection / factory / class substitution ──────────────────────────

describe("C3-I — injection and factory cannot become executor authority", () => {
  const neverExecutor: AgentExecutor = async () => {
    throw new Error("the injected executor must never be invoked");
  };

  async function runEnforced(extra: Record<string, unknown>): Promise<Error> {
    const log = new AuditLog(logPath);
    saveDecision(decisionPath(decisionsDir, EXEC), baseDecision(), { planHash: binding().planHash });
    try {
      await executeNode({
        plan: plan(),
        nodeId: "n1",
        executionId: EXEC,
        auditLog: log,
        outputsDir,
        enforcePolicy: true,
        decisionsDir,
        projectIdentity: { name: "c3", canonicalRoot: dir },
        omnigentActive: false,
        ...extra,
      });
    } catch (err) {
      return err as Error;
    }
    throw new Error("expected the enforced execution to fail closed");
  }

  it("C3-I1 params.executor cannot replace the approved executor", async () => {
    const err = await runEnforced({ executor: neverExecutor });
    expect(err.message).toMatch(/decision_conflict/);
    expect(err.message).toMatch(/executor must not be supplied/);
  });

  it("C3-I3 an executor factory is refused under enforcement — never invoked", async () => {
    let called = 0;
    const err = await runEnforced({
      executorFactory: () => {
        called += 1;
        return neverExecutor;
      },
    });
    expect(err.message).toMatch(/decision_conflict/);
    expect(called).toBe(0);
  });

  it("C3-I4 an injected availability check cannot select the executor class", async () => {
    const err = await runEnforced({ executorAvailabilityCheck: async () => false });
    expect(err.message).toMatch(/decision_conflict/);
  });

  it("C3-I5 the rejection is audited before any NODE_STARTED", async () => {
    await runEnforced({ executor: neverExecutor });
    const entries = new AuditLog(logPath).read();
    expect(entries.some(e => e.event === "NODE_STARTED")).toBe(false);
    const fail = entries.find(e => e.event === "AUDIT_FAIL");
    expect(fail).toBeDefined();
    expect((fail as unknown as { policy_deny_code?: string }).policy_deny_code).toBe("decision_conflict");
  });

  it("C3-I6/I7 an approved local CLI cannot be served by a provider harness (class substitution)", async () => {
    const log = new AuditLog(logPath);
    // A decision whose node approves a provider harness can never pair with a
    // local_cli identity; the pairing is refused at the authority layer.
    const mismatched = baseDecision({
      nodes: { n1: nodePolicy({ harness: "codex", provider: "openai" }) },
      providerEndpoints: { openai: { baseUrl: "https://api.openai.com", apiKeyEnv: "OPENAI_API_KEY" } },
    });
    saveDecision(decisionPath(decisionsDir, EXEC), mismatched, { planHash: binding().planHash });
    await expect(
      executeNode({
        plan: plan(),
        nodeId: "n1",
        executionId: EXEC,
        auditLog: log,
        outputsDir,
        enforcePolicy: true,
        decisionsDir,
        projectIdentity: { name: "c3", canonicalRoot: dir },
        omnigentActive: false,
      })
    ).rejects.toThrow(/executor_mismatch/);
    const entries = new AuditLog(logPath).read();
    expect(entries.some(e => e.event === "NODE_STARTED")).toBe(false);
  });

  it("C3-I8 AEGIS_EXECUTOR after approval cannot alter the approved identity", () => {
    process.env.AEGIS_EXECUTOR = "";
    const decision = attachApprovedExecutor(baseDecision() as PolicyDecision, {
      command: process.execPath,
    });
    const before = computeDecisionId({ ...decision, planHash: "ph" } as PolicyDecision);

    // Change the variable after approval: it is read nowhere downstream.
    process.env.AEGIS_EXECUTOR = tempExecutable("hijack");
    const after = computeDecisionId({ ...decision, planHash: "ph" } as PolicyDecision);
    expect(after).toBe(before);
    expect(decision.approvedExecutor.resolvedPath).toBe(realpathSync(process.execPath));
  });

  it("C3-I9 AEGIS_EXECUTOR is bounded selection input at capture time only", () => {
    const stub = tempExecutable("operator-chosen");
    process.env.AEGIS_EXECUTOR = stub;
    expect(defaultExecutorCommand()).toBe(stub);
    const decision = attachApprovedExecutor(baseDecision() as PolicyDecision);
    expect(decision.approvedExecutor.resolvedPath).toBe(stub);
    delete process.env.AEGIS_EXECUTOR;
    expect(defaultExecutorCommand()).toBe("claude");
  });
});

// ─── C3-T: the test-only transport seam ──────────────────────────────────────

describe("C3-T — the test transport seam sits below the authority boundary", () => {
  it("C3-T1 it does not bypass the mandatory identity: an unbound decision still fails closed", async () => {
    const log = new AuditLog(logPath);
    const { approvedExecutor: _omitted, ...legacy } = baseDecision();
    const stamped = {
      ...legacy,
      planHash: binding().planHash,
      decisionId: computeDecisionId({ ...legacy, planHash: binding().planHash } as PolicyDecision),
    };
    writeFileSync(decisionPath(decisionsDir, EXEC), JSON.stringify(stamped, null, 2), { mode: 0o600 });

    let transportCalled = 0;
    await expect(
      executeNode({
        plan: plan(),
        nodeId: "n1",
        executionId: EXEC,
        auditLog: log,
        outputsDir,
        enforcePolicy: true,
        decisionsDir,
        projectIdentity: { name: "c3", canonicalRoot: dir },
        omnigentActive: false,
        testExecutorTransport: (async () => {
          transportCalled += 1;
          return "out";
        }) as AgentExecutor,
      })
    ).rejects.toThrow(/decision_incomplete/);
    expect(transportCalled).toBe(0);
  });

  it("C3-T2 with a valid approved identity the enforced path runs and uses the transport", async () => {
    const log = new AuditLog(logPath);
    saveDecision(decisionPath(decisionsDir, EXEC), baseDecision(), { planHash: binding().planHash });
    let transportCalled = 0;
    const result = await executeNode({
      plan: plan(),
      nodeId: "n1",
      executionId: EXEC,
      auditLog: log,
      outputsDir,
      enforcePolicy: true,
      decisionsDir,
      projectIdentity: { name: "c3", canonicalRoot: dir },
      omnigentActive: false,
      testExecutorTransport: (async () => {
        transportCalled += 1;
        return "stub output";
      }) as AgentExecutor,
    });
    expect(result.status).toBe("completed");
    expect(transportCalled).toBe(1);
  });

  it("C3-T3 no production entrypoint sets the transport seam", () => {
    const { readFileSync, readdirSync, existsSync } = require("fs") as typeof import("fs");
    // Archive migration: discover every retained launcher rather than reading
    // the deliberately excluded standalone Serve launcher. Include provisioning
    // launchers too; package.json's advertised entrypoints must be covered.
    const root = process.cwd();
    function launchers(directory: string): string[] {
      return readdirSync(join(root, directory), { withFileTypes: true }).flatMap(entry => {
        const path = join(directory, entry.name);
        return entry.isDirectory() ? launchers(path) : /\.[cm]?js$/.test(entry.name) ? [path] : [];
      });
    }
    const files = launchers("bin");
    expect(files).toEqual(expect.arrayContaining(["bin/aegis.js", "bin/aegis-dashboard.js", "bin/aegis-principal.js"]));
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    for (const entry of Object.values(pkg.bin)) expect(files).toContain(entry);
    expect(existsSync(join(root, "bin/aegis-serve.js"))).toBe(false);
    expect(files).not.toContain("bin/aegis-serve.js");
    expect(pkg.files).not.toContain("bin/aegis-serve.js");
    for (const file of files) {
      expect(readFileSync(join(process.cwd(), file), "utf8")).not.toContain("testExecutorTransport");
    }
    // The runtime forwards it only when a caller supplied it; it never
    // originates one, and `bin` never supplies one.
    const runtime = readFileSync(join(process.cwd(), "src/orchestration-runtime.ts"), "utf8");
    expect(runtime).toContain("options.testExecutorTransport !== undefined");
  });
});
