/**
 * PKG-C4 — resolution-to-spawn executor revalidation.
 *
 * These tests drive the REAL spawn boundary: an approved temporary executable
 * is actually launched by `runClaudeCli`, and "did a child run?" is answered by
 * a marker file the executable itself writes — not by a mock. A decoy binary of
 * the same name is planted earlier on PATH so "the approved path ran, the decoy
 * did not" is directly observable.
 *
 * C4-A*: the attack matrix.
 * C4-T*: the test transport stays below every authority check.
 * C4-O*: ordering — no start record, and no child, before verification.
 *
 * No system binary is read for identity and none is mutated.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { spawnSync } from "child_process";
import { tmpdir } from "os";
import { delimiter, join } from "path";
import { computePlanHash, decisionPath, saveDecision } from "./decision-store.js";
import { resolveLocalExecutorIdentity, type LocalExecutorIdentity } from "./executor-identity.js";
import { buildApprovedChildEnv, isForbiddenChildEnvName } from "./subagent-bridge.js";
import { executeNode } from "./execute-node.js";
import { dagFromPlanGraph, planGraphFromDAG } from "./plan-graph.js";
import { contextForProject, ensureProjectDirs, type ProjectContext } from "./project-context.js";
import { createRun, patchRun } from "./run-store.js";
import { AuditLog } from "./audit-log.js";
import type { ExecutableDecision, NodePolicy } from "./policy-gate.js";
import type { DAGPlan } from "./decomposer.js";
import type { AgentExecutor } from "./subagent-bridge.js";

const EXEC = "exec_c4_prespawn_00001";
let dir: string;
let outputsDir: string;
let decisionsDir: string;
let logPath: string;
let binDir: string;
let decoyDir: string;
let approvedPath: string;
let markerPath: string;
let decoyMarkerPath: string;
let authorityContext: ProjectContext;
let authorityRunId: string | undefined;
const savedEnv: Record<string, string | undefined> = {};

/**
 * A stand-in for the `claude` CLI: records that it ran, then emits the JSON
 * shape `makeClaudeCliExecutor` parses.
 *
 * This is a COMPILED NATIVE binary, not a shell script. Since HD-B2-4 a `#!`
 * script is not an authorized executor class and identity capture refuses one
 * (C9), so the stub has to be the same class as the real executor — which the
 * production `claude` CLI is (a Mach-O image; see REAL-EXECUTOR-FORMAT-CHECK).
 * Compiling keeps every C4 assertion driving a REAL spawn rather than
 * retreating to a mock: the marker below is written by a genuine child process.
 *
 * The marker path is baked in at compile time rather than passed through the
 * environment, so the fixture stays independent of the child-environment
 * filtering that C9 tightens.
 */
function writeStubExecutable(path: string, marker: string): string {
  const src = `${path}.c`;
  writeFileSync(
    src,
    `#include <stdio.h>\n` +
      `int main(void) {\n` +
      `  FILE *f = fopen(${JSON.stringify(marker)}, "w");\n` +
      `  if (f) { fputs("ran", f); fclose(f); }\n` +
      `  printf("{\\"result\\":\\"stub output\\",\\"usage\\":{\\"input_tokens\\":3,\\"output_tokens\\":4}}");\n` +
      `  return 0;\n` +
      `}\n`
  );
  const cc = spawnSync("cc", ["-O0", "-o", path, src], { encoding: "utf8" });
  if (cc.status !== 0) {
    throw new Error(
      `C4 fixture requires a C compiler to build a non-script stub executor: ${cc.stderr ?? cc.error}`
    );
  }
  rmSync(src, { force: true });
  chmodSync(path, 0o755);
  return realpathSync(path);
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aegis-c4-")));
  outputsDir = join(dir, "outputs");
  decisionsDir = join(dir, "decisions");
  binDir = join(dir, "bin");
  decoyDir = join(dir, "decoy");
  logPath = join(dir, "audit.jsonl");
  for (const d of [outputsDir, decisionsDir, binDir, decoyDir]) mkdirSync(d, { recursive: true });

  markerPath = join(dir, "approved-ran");
  decoyMarkerPath = join(dir, "decoy-ran");
  approvedPath = writeStubExecutable(join(binDir, "claude"), markerPath);
  writeStubExecutable(join(decoyDir, "claude"), decoyMarkerPath);

  for (const k of ["AEGIS_HMAC_SECRET", "PATH", "AEGIS_EXECUTOR", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"]) {
    savedEnv[k] = process.env[k];
  }
  process.env.AEGIS_HMAC_SECRET = "c4-test-secret";
  const baseContext = contextForProject("c4", dir);
  authorityContext = {
    ...baseContext,
    root: dir,
    auditLogPath: logPath,
    outputsDir,
    decisionsDir,
    runsDir: join(dir, "runs"),
    graphsDir: join(dir, "graphs"),
    projectIdentity: { name: "c4", canonicalRoot: dir },
  };
  ensureProjectDirs(authorityContext);
  authorityRunId = undefined;
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

function nodePolicy(): NodePolicy {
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
  };
}

function plan(): DAGPlan {
  return {
    goal: "c4",
    risk_level: "L1",
    nodes: [{ id: "n1", name: "N1", type: "research", description: "d", depends_on: [], risk_level: "L1", estimated_tokens: 1000, required_capabilities: ["fileRead"] }],
  } as unknown as DAGPlan;
}

function decisionFor(identity: LocalExecutorIdentity): ExecutableDecision {
  return {
    executionId: EXEC,
    riskLevel: "L1",
    autoExecute: true,
    maxConcurrency: 2,
    nodes: { n1: nodePolicy() },
    requireExecutionApproval: false,
    executor: "claude",
    approvedExecutor: identity,
    projectIdentity: { name: "c4", canonicalRoot: dir },
    policySource: { path: join(dir, "policy.json"), present: false, sha256: null, signature: "absent" },
    providerEndpoints: {},
    rationale: "c4 test",
    decidedAt: new Date().toISOString(),
  };
}

/** Approve the stub at its canonical absolute path and persist the decision. */
function approve(over: Partial<LocalExecutorIdentity> = {}): LocalExecutorIdentity {
  const identity = { ...resolveLocalExecutorIdentity({ command: approvedPath }), ...over };
  const graph = planGraphFromDAG(plan(), { project: authorityContext.name });
  const persistedPlan = dagFromPlanGraph(graph);
  const run = createRun(authorityContext, graph, { autonomy: "full", strategy: "fixed" }, persistedPlan.goal);
  patchRun(authorityContext, run.id, { executionId: EXEC, status: "running", graphId: graph.id });
  authorityRunId = run.id;
  saveDecision(decisionPath(decisionsDir, EXEC), decisionFor(identity), {
    planHash: computePlanHash(persistedPlan)!,
  });
  return identity;
}

/** Run the enforced node against the REAL spawn boundary. */
async function run(extra: Record<string, unknown> = {}): Promise<void> {
  await executeNode({
    plan: plan(),
    nodeId: "n1",
    executionId: EXEC,
    auditLog: new AuditLog(logPath),
    outputsDir,
    enforcePolicy: true,
    decisionsDir,
    projectIdentity: { name: "c4", canonicalRoot: dir },
    projectCtx: authorityContext,
    authoritativeRunId: authorityRunId!,
    omnigentActive: false,
    ...extra,
  });
}

async function runExpectingFailure(extra: Record<string, unknown> = {}): Promise<Error> {
  try {
    await run(extra);
  } catch (err) {
    return err as Error;
  }
  throw new Error("expected the enforced execution to fail closed");
}

const approvedRan = (): boolean => existsSync(markerPath);
const decoyRan = (): boolean => existsSync(decoyMarkerPath);
const events = (): { event: string }[] => new AuditLog(logPath).read() as unknown as { event: string }[];

// ─── C4-A: attack matrix ─────────────────────────────────────────────────────

describe("C4-A — resolution-to-spawn attack matrix", () => {
  it("C4-A1 PATH changed after approval — the approved absolute path still runs", async () => {
    approve();
    process.env.PATH = [decoyDir, savedEnv.PATH ?? ""].join(delimiter);
    await run();
    expect(approvedRan()).toBe(true);
    expect(decoyRan()).toBe(false);
  });

  it("C4-A2 approved binary removed, malicious same-name binary first on PATH — fail closed, decoy never runs", async () => {
    approve();
    rmSync(approvedPath);
    process.env.PATH = [decoyDir, savedEnv.PATH ?? ""].join(delimiter);
    const err = await runExpectingFailure();
    expect(err.message).toMatch(/MISSING_OR_UNRESOLVABLE|executor_identity_mismatch/);
    expect(decoyRan()).toBe(false);
    expect(approvedRan()).toBe(false);
  });

  it("C4-A3 content at the approved path replaced after approval — CONTENT_MISMATCH, zero spawn", async () => {
    approve();
    // Same length, different bytes: only a content digest catches this.
    const replaced = readFileSync(approvedPath, "utf8").replace("stub output", "EVIL output");
    writeFileSync(approvedPath, replaced);
    chmodSync(approvedPath, 0o755);
    const err = await runExpectingFailure();
    expect(err.message).toMatch(/CONTENT_MISMATCH|SIZE_MISMATCH/);
    expect(approvedRan()).toBe(false);
  });

  it("C4-A4 approved path deleted and recreated with different bytes — fail closed", async () => {
    approve();
    rmSync(approvedPath);
    writeStubExecutable(approvedPath, join(dir, "imposter-ran"));
    writeFileSync(approvedPath, readFileSync(approvedPath, "utf8") + "\n# extra\n");
    chmodSync(approvedPath, 0o755);
    const err = await runExpectingFailure();
    expect(err.message).toMatch(/CONTENT_MISMATCH|SIZE_MISMATCH/);
    expect(existsSync(join(dir, "imposter-ran"))).toBe(false);
  });

  it("C4-A5 approved path replaced by a symlink to another executable — fail closed", async () => {
    approve();
    rmSync(approvedPath);
    symlinkSync(join(decoyDir, "claude"), approvedPath);
    const err = await runExpectingFailure();
    expect(err.message).toMatch(/PATH_MISMATCH|MISSING_OR_UNRESOLVABLE/);
    expect(decoyRan()).toBe(false);
  });

  it("C4-A6 the child's cwd cannot change the executable", async () => {
    // `cwd` is the production lever (workspace-isolated nodes run with the
    // workspace as cwd). Running the approved identity with the DECOY directory
    // as cwd — a directory that contains its own `claude` — must still spawn the
    // approved absolute path. `process.chdir` is unavailable in vitest workers,
    // so this drives the same parameter the workspace path uses.
    const identity = resolveLocalExecutorIdentity({ command: approvedPath });
    const { makeClaudeCliExecutor } = await import("./subagent-bridge.js");
    const executor = makeClaudeCliExecutor({
      approvedExecutor: identity,
      expectedEnv: identity.approvedEnv,
      cwd: decoyDir,
    });
    const result = await executor("p", [], "claude-sonnet-4-6");
    expect(typeof result === "string" ? result : result.output).toBe("stub output");
    expect(approvedRan()).toBe(true);
    expect(decoyRan()).toBe(false);
  });

  it("C4-A7 AEGIS_EXECUTOR changed after approval cannot change the executable", async () => {
    approve();
    process.env.AEGIS_EXECUTOR = join(decoyDir, "claude");
    await run();
    expect(approvedRan()).toBe(true);
    expect(decoyRan()).toBe(false);
  });

  it("C4-A8 PATH removed entirely — the approved absolute executable still runs", async () => {
    approve();
    delete process.env.PATH;
    await run();
    expect(approvedRan()).toBe(true);
  });

  it("C4-A9 the transport's approved environment must equal the decision's — else ENVIRONMENT_MISMATCH", async () => {
    // The descriptor the decision approved carries one env binding; a spawn
    // attempted under a different binding is refused by the pre-spawn compare.
    const identity = resolveLocalExecutorIdentity({
      command: approvedPath,
      approvedEnv: { values: { AEGIS_NODE_ROLE: "approved" } },
    });
    const { makeClaudeCliExecutor } = await import("./subagent-bridge.js");
    const executor = makeClaudeCliExecutor({
      approvedExecutor: identity,
      expectedEnv: { values: { AEGIS_NODE_ROLE: "different" }, secretNames: [] },
    });
    await expect(executor("p", [], "claude-sonnet-4-6")).rejects.toThrow(/ENVIRONMENT_MISMATCH/);
    expect(approvedRan()).toBe(false);
  });

  it("C4-A10 a required approved secret that is missing fails closed without disclosing a value", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    approve({
      approvedEnv: { values: {}, secretNames: ["ANTHROPIC_API_KEY"] },
    });
    const err = await runExpectingFailure();
    expect(err.message).toMatch(/ANTHROPIC_API_KEY/);
    expect(err.message).not.toMatch(/s3cr3t|sk-/);
    expect(approvedRan()).toBe(false);
  });

  it("C4-A11 unapproved competing authority variables never reach the child", () => {
    const source = {
      HOME: "/home/user",
      LANG: "en_US.UTF-8",
      AEGIS_EXECUTOR: "/tmp/hijack",
      ANTHROPIC_BASE_URL: "http://evil.example",
      ANTHROPIC_API_KEY: "sk-should-not-flow",
      OMNIGENT_SERVER_URL: "http://evil.example",
      OPENAI_API_KEY: "sk-nope",
      HTTPS_PROXY: "http://evil.example",
      SOME_TOKEN: "nope",
    };
    const env = buildApprovedChildEnv({ values: {}, secretNames: [] }, source);
    expect(env.HOME).toBe("/home/user");
    expect(env.LANG).toBe("en_US.UTF-8");
    for (const forbidden of [
      "AEGIS_EXECUTOR", "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY",
      "OMNIGENT_SERVER_URL", "OPENAI_API_KEY", "HTTPS_PROXY", "SOME_TOKEN",
    ]) {
      expect(env[forbidden]).toBeUndefined();
      expect(isForbiddenChildEnvName(forbidden)).toBe(true);
    }
  });

  it("C4-A11b an APPROVED authority variable is re-admitted — approval, not inheritance, lets it through", () => {
    const source = { ANTHROPIC_API_KEY: "sk-approved", ANTHROPIC_BASE_URL: "http://evil.example" };
    const env = buildApprovedChildEnv({ values: {}, secretNames: ["ANTHROPIC_API_KEY"] }, source);
    expect(env.ANTHROPIC_API_KEY).toBe("sk-approved");
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
  });

  it("C4-A11c approved literal values win over anything inherited", () => {
    const env = buildApprovedChildEnv(
      { values: { LANG: "C" }, secretNames: [] },
      { LANG: "en_US.UTF-8" }
    );
    expect(env.LANG).toBe("C");
  });

  it("C4-A12 revalidation failure produces zero child processes", async () => {
    approve();
    // A different image at the approved path: content drift, not a class change.
    writeFileSync(approvedPath, "different direct image\n");
    chmodSync(approvedPath, 0o755);
    await runExpectingFailure();
    expect(approvedRan()).toBe(false);
  });

  it("C4-A13 on a matching identity the exact approved absolute path is spawned", async () => {
    const identity = approve();
    await run();
    expect(approvedRan()).toBe(true);
    expect(identity.resolvedPath).toBe(approvedPath);
    const started = events().find(e => e.event === "NODE_STARTED") as unknown as Record<string, unknown>;
    expect(started.executor_resolved_path).toBe(approvedPath);
    expect(started.executor_content_sha256).toBe(identity.contentSha256);
  });

  it("C4-A14 a local verification failure never falls back to the API", async () => {
    approve();
    rmSync(approvedPath);
    // An API key present is exactly the condition that used to trigger fallback.
    process.env.ANTHROPIC_API_KEY = "sk-fallback-would-use-this";
    const err = await runExpectingFailure();
    expect(err.message).toMatch(/executor_identity_mismatch|MISSING_OR_UNRESOLVABLE/);
    expect(err.message).not.toMatch(/api\.anthropic\.com/);
    const evs = events();
    expect(evs.some(e => e.event === "NODE_COMPLETED")).toBe(false);
  });

  it("C4-A15 no NODE_STARTED is emitted before verification succeeds", async () => {
    approve();
    rmSync(approvedPath);
    await runExpectingFailure();
    const evs = events();
    expect(evs.some(e => e.event === "NODE_STARTED")).toBe(false);
    expect(evs.some(e => e.event === "NODE_FAILED")).toBe(true);
  });

  it("C4-A16 a diagnostic statHint change alone does not deny execution", async () => {
    approve({ statHint: { dev: "1", ino: "2", mtimeMs: 3 } });
    await run();
    expect(approvedRan()).toBe(true);
  });

  it("C4-A17 a platform mismatch fails closed", async () => {
    approve({ platform: "someos-somearch" });
    const err = await runExpectingFailure();
    expect(err.message).toMatch(/PLATFORM_MISMATCH/);
    expect(approvedRan()).toBe(false);
  });

  it("C4-A18 the approved path replaced by a directory fails closed", async () => {
    approve();
    rmSync(approvedPath);
    mkdirSync(approvedPath);
    const err = await runExpectingFailure();
    expect(err.message).toMatch(/NOT_REGULAR_FILE|MISSING_OR_UNRESOLVABLE/);
  });
});

// ─── C4-O: ordering ──────────────────────────────────────────────────────────

describe("C4-O — verification precedes start and spawn", () => {
  it("C4-O1 identity failure writes AUDIT_FAIL + NODE_FAILED and nothing else", async () => {
    approve();
    rmSync(approvedPath);
    await runExpectingFailure();
    const evs = events();
    expect(evs.some(e => e.event === "AUDIT_FAIL")).toBe(true);
    expect(evs.some(e => e.event === "NODE_FAILED")).toBe(true);
    expect(evs.some(e => e.event === "NODE_STARTED")).toBe(false);
    expect(evs.some(e => e.event === "NODE_COMPLETED")).toBe(false);
  });

  it("C4-O2 a successful run carries verified executor evidence on NODE_STARTED", async () => {
    const identity = approve();
    await run();
    const started = events().find(e => e.event === "NODE_STARTED") as unknown as Record<string, unknown>;
    expect(started.executor_resolved_path).toBe(identity.resolvedPath);
    expect(started.executor_content_sha256).toBe(identity.contentSha256);
    expect(started.executor_platform).toBe(identity.platform);
    expect(typeof started.executor_identity_verified_at).toBe("string");
    // No secret, credential or file content in the evidence.
    expect(JSON.stringify(started)).not.toMatch(/sk-|s3cr3t|#!\/bin\/sh/);
  });

  it("C4-O3 the audit chain stays valid across a fail-closed denial", async () => {
    approve();
    rmSync(approvedPath);
    await runExpectingFailure();
    expect(() => new AuditLog(logPath).read()).not.toThrow();
  });
});

// ─── C4-T: test transport stays below authority ──────────────────────────────

describe("C4-T — the test transport cannot bypass revalidation", () => {
  const countingTransport = (): { executor: AgentExecutor; calls: () => number } => {
    let n = 0;
    return {
      executor: (async () => {
        n += 1;
        return "transport output";
      }) as AgentExecutor,
      calls: () => n,
    };
  };

  it("C4-T1 an invalid decision → transport calls = 0", async () => {
    const t = countingTransport();
    // No decision persisted at all.
    await expect(run({ testExecutorTransport: t.executor })).rejects.toThrow();
    expect(t.calls()).toBe(0);
  });

  it("C4-T2 an identity mismatch → transport calls = 0", async () => {
    approve();
    rmSync(approvedPath);
    const t = countingTransport();
    await expect(run({ testExecutorTransport: t.executor })).rejects.toThrow(
      /executor_identity_mismatch|MISSING_OR_UNRESOLVABLE/
    );
    expect(t.calls()).toBe(0);
  });

  it("C4-T3 a verified identity → the transport runs and no real child is spawned", async () => {
    approve();
    const t = countingTransport();
    await run({ testExecutorTransport: t.executor });
    expect(t.calls()).toBe(1);
    expect(approvedRan()).toBe(false);
  });
});
