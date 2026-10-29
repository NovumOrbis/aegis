/**
 * ADR-007 G1 Corrective R3 — dispatch ownership and execution-lock evidence.
 *
 * The lock cases cross a real OS process boundary. The runtime cases exercise
 * the durable claim consumer, recovery supersession, and the final ownership
 * check immediately before each governed worker invocation.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { tmpdir } from "os";
import { AuditLog, type AuditEvent } from "./audit-log.js";
import {
  dispatchLockPath,
  withExecutionLock,
} from "./execution-lock.js";
import {
  getRun,
  createRun,
  type RunConfig,
} from "./run-store.js";
import {
  resolveGate,
  startRun,
  type OrchestrationRuntimeOptions,
} from "./orchestration-runtime.js";
import { contextForProject } from "./project-context.js";
import type { AgentExecutor } from "./subagent-bridge.js";
import type { DAGPlan } from "./decomposer.js";
import { boundTestContext } from "./test-support/test-target.js";

const HMAC = "adr007-r3-corrective-test-secret";
const PROJECT = "r3-corrective";
const rootDirs: string[] = [];
const children = new Set<ChildProcess>();
const envNames = [
  "AEGIS_EXECUTION_LOCK_STALE_MS",
  "AEGIS_EXECUTION_LOCK_TIMEOUT_MS",
  "AEGIS_LOCK_STALE_MS",
  "AEGIS_LOCK_TIMEOUT_MS",
] as const;
let savedEnv: Partial<Record<(typeof envNames)[number], string | undefined>>;

const LOCK_MODULE = JSON.stringify(resolve("dist/execution-lock.js"));
const CONTROLLABLE_HOLDER_SOURCE = `
  import { existsSync } from "node:fs";
  const { withExecutionLock } = await import(${LOCK_MODULE});
  await withExecutionLock(process.env.R3_LOCK_PATH, async () => {
    process.stdout.write("READY\\n");
    if (process.env.R3_BUSY_MS) {
      const until = Date.now() + Number(process.env.R3_BUSY_MS);
      while (Date.now() < until) {}
    } else if (process.env.R3_RELEASE_PATH) {
      await new Promise(resolve => {
        const poll = setInterval(() => {
          if (existsSync(process.env.R3_RELEASE_PATH)) {
            clearInterval(poll);
            resolve();
          }
        }, 5);
      });
    } else {
      process.stdin.resume();
      await new Promise(resolve => process.stdin.once("data", resolve));
    }
  });
  process.stdout.write("DONE\\n");
`;
const WAITING_LOCK_SOURCE = `
  const { withExecutionLock } = await import(${LOCK_MODULE});
  try {
    await withExecutionLock(process.env.R3_LOCK_PATH, async () => {
      process.stdout.write("ACQUIRED\\n");
      if (process.env.R3_HOLD_MS) {
        await new Promise(resolve => setTimeout(resolve, Number(process.env.R3_HOLD_MS)));
      }
    });
    process.stdout.write("DONE\\n");
  } catch (error) {
    process.stderr.write(String(error?.stack ?? error));
    process.exitCode = 2;
  }
`;
const RUNTIME_MODULE = JSON.stringify(resolve("dist/orchestration-runtime.js"));
const PROJECT_CONTEXT_MODULE = JSON.stringify(resolve("dist/project-context.js"));
const RUNTIME_CHILD_SOURCE = `
  import { appendFileSync } from "node:fs";
  const { contextForProject } = await import(${PROJECT_CONTEXT_MODULE});
  const runtime = await import(${RUNTIME_MODULE});
  const c = contextForProject(process.env.R3_PROJECT, process.env.R3_ROOT);
  const transport = async () => {
    appendFileSync(process.env.R3_SIGNAL, process.pid + ":invoke\\n", "utf8");
    await new Promise(resolve => setTimeout(resolve, Number(process.env.R3_WORK_MS ?? "0")));
    return "r3 child output";
  };
  await runtime.startRun(c, process.env.R3_RUN_ID, { testExecutorTransport: transport });
`;

interface ChildResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

interface ControlledChild {
  child: ChildProcess;
  ready: Promise<void>;
  result: Promise<ChildResult>;
  releasePath?: string;
}

beforeEach(() => {
  savedEnv = {};
  for (const name of envNames) savedEnv[name] = process.env[name];
  process.env.AEGIS_HMAC_SECRET = HMAC;
});

afterEach(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGCONT"); } catch { /* already gone */ }
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
    }
  }
  children.clear();
  for (const root of rootDirs.splice(0)) rmSync(root, { recursive: true, force: true });
  for (const name of envNames) {
    const value = savedEnv[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function context() {
  const root = mkdtempSync(join(tmpdir(), "aegis-r3-corrective-"));
  rootDirs.push(root);
  return boundTestContext(PROJECT, join(root, ".aegis"));
}

function config(): RunConfig {
  return { autonomy: "guarded", strategy: "intelligent", skipSpec: true };
}

function plan(goal: string): DAGPlan {
  return {
    planVersion: 3,
    goal,
    risk_level: "L1",
    nodes: [
      {
        id: "r3n1",
        name: "first",
        description: "read bounded context",
        type: "research",
        depends_on: [],
        risk_level: "L1",
        estimated_tokens: 100,
        required_capabilities: ["fileRead"],
      },
      {
        id: "r3n2",
        name: "second",
        description: "summarize bounded context",
        type: "research",
        depends_on: ["r3n1"],
        risk_level: "L1",
        estimated_tokens: 100,
        required_capabilities: ["fileRead"],
      },
    ],
  } as DAGPlan;
}

function fetcher(value: DAGPlan): typeof fetch {
  return (async () => new Response(
    JSON.stringify({ content: [{ type: "text", text: JSON.stringify(value) }] }),
    { status: 200 },
  )) as unknown as typeof fetch;
}

function runtimeOptions(goal: string, value = plan(goal), executor?: AgentExecutor): OrchestrationRuntimeOptions {
  return {
    decompose: { apiKey: "r3-test-key", fetcher: fetcher(value) },
    testExecutorTransport: executor ?? (async () => "r3 test output"),
  };
}

function events(ctx: ReturnType<typeof context>, executionId: string): AuditEvent[] {
  return new AuditLog(ctx.auditLogPath).read(executionId);
}

function count(
  ctx: ReturnType<typeof context>,
  executionId: string,
  event: AuditEvent["event"],
): number {
  return events(ctx, executionId).filter(candidate => candidate.event === event).length;
}

function binding(ctx: ReturnType<typeof context>, executionId: string): { planHash: string; decisionId: string } {
  const record = JSON.parse(readFileSync(join(ctx.decisionsDir, `${executionId}.json`), "utf8")) as Record<string, unknown>;
  return { planHash: record.planHash as string, decisionId: record.decisionId as string };
}

function writeApproval(ctx: ReturnType<typeof context>, executionId: string): void {
  mkdirSync(ctx.approvalsDir, { recursive: true });
  writeFileSync(join(ctx.approvalsDir, `${executionId}.json`), JSON.stringify({
    decision: "go",
    source: "r3-test",
    decidedAt: new Date().toISOString(),
    ...binding(ctx, executionId),
  }), { flag: "wx" });
}

async function pendingRun(ctx: ReturnType<typeof context>, goal: string): Promise<NonNullable<ReturnType<typeof getRun>>> {
  const run = createRun(ctx, null, config(), goal);
  await startRun(ctx, run.id, runtimeOptions(goal));
  const current = getRun(ctx, run.id);
  if (!current?.executionId || current.status !== "waiting_for_approval") {
    throw new Error(`run did not reach approval gate: ${current?.status}`);
  }
  return current;
}

async function runningRun(ctx: ReturnType<typeof context>, goal: string): Promise<NonNullable<ReturnType<typeof getRun>>> {
  const run = await pendingRun(ctx, goal);
  writeApproval(ctx, run.executionId as string);
  await resolveGate(ctx, { gateId: "plan_approval", runId: run.id, decision: "proceed" });
  const current = getRun(ctx, run.id);
  if (!current || current.status !== "running") throw new Error(`run did not become running: ${current?.status}`);
  return current;
}

function spawnModule(source: string, env: Record<string, string>): ControlledChild {
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
    cwd: process.cwd(),
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.add(child);
  let stdout = "";
  let stderr = "";
  let readyResolve!: () => void;
  let readyReject!: (error: Error) => void;
  let readySeen = false;
  const ready = new Promise<void>((resolveReady, rejectReady) => {
    readyResolve = resolveReady;
    readyReject = rejectReady;
  });
  // Most children are waiters/runtime consumers and intentionally never emit
  // READY. Keep their diagnostic rejection observed even when the test only
  // awaits the process result.
  void ready.catch(() => {});
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
    if (!readySeen && stdout.includes("READY\n")) {
      readySeen = true;
      readyResolve();
    }
  });
  child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  const result = new Promise<ChildResult>((resolveResult) => {
    child.once("error", error => {
      if (!readySeen) readyReject(error);
    });
    child.once("close", (code, signal) => {
      children.delete(child);
      if (!readySeen && code !== 0) readyReject(new Error(stderr || `child exited ${code}`));
      resolveResult({ code, signal, stdout, stderr });
    });
  });
  return { child, ready, result, ...(env.R3_RELEASE_PATH ? { releasePath: env.R3_RELEASE_PATH } : {}) };
}

async function runModule(source: string, env: Record<string, string>): Promise<ChildResult> {
  return (await spawnModule(source, env).result);
}

async function releaseControlled(child: ControlledChild): Promise<ChildResult> {
  try { child.child.kill("SIGCONT"); } catch { /* already gone */ }
  if (child.releasePath) writeFileSync(child.releasePath, "release", "utf8");
  else child.child.stdin?.write("release\n");
  return child.result;
}

async function waitForFileLine(path: string, expected: number, timeoutMs = 5000): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (existsSync(path)) {
      const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
      if (lines.length >= expected) return lines;
    }
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${expected} lines in ${path}`);
    await delay(10);
  }
}

describe("ADR-007 G1 Corrective R3 — A–E execution-lock liveness and recovery", () => {
  it("R3-A: a live owner blocked in the event loop is never stolen after the stale threshold", async () => {
    const root = mkdtempSync(join(tmpdir(), "aegis-r3-a-"));
    rootDirs.push(root);
    const lock = join(root, "dispatch.lock");
    const owner = spawnModule(CONTROLLABLE_HOLDER_SOURCE, {
      R3_LOCK_PATH: lock,
      R3_BUSY_MS: "500",
      AEGIS_EXECUTION_LOCK_STALE_MS: "50",
      AEGIS_EXECUTION_LOCK_TIMEOUT_MS: "1000",
    });
    await owner.ready;
    const waiter = await runModule(WAITING_LOCK_SOURCE, {
      R3_LOCK_PATH: lock,
      AEGIS_EXECUTION_LOCK_STALE_MS: "50",
      AEGIS_EXECUTION_LOCK_TIMEOUT_MS: "150",
    });
    expect(waiter.code).toBe(2);
    expect(waiter.stdout).not.toContain("ACQUIRED");
    expect(waiter.stderr).toMatch(/could not acquire execution lock/);
    expect((await owner.result).code).toBe(0);
  }, 10000);

  it("R3-B: a SIGSTOP-paused live owner is never taken over and resumes safely", async () => {
    const root = mkdtempSync(join(tmpdir(), "aegis-r3-b-"));
    rootDirs.push(root);
    const lock = join(root, "dispatch.lock");
    const owner = spawnModule(CONTROLLABLE_HOLDER_SOURCE, {
      R3_LOCK_PATH: lock,
      R3_RELEASE_PATH: join(root, "release"),
      AEGIS_EXECUTION_LOCK_STALE_MS: "50",
      AEGIS_EXECUTION_LOCK_TIMEOUT_MS: "2000",
    });
    await owner.ready;
    expect(owner.child.kill("SIGSTOP")).toBe(true);
    await delay(150);
    const waiter = await runModule(WAITING_LOCK_SOURCE, {
      R3_LOCK_PATH: lock,
      AEGIS_EXECUTION_LOCK_STALE_MS: "50",
      AEGIS_EXECUTION_LOCK_TIMEOUT_MS: "200",
    });
    expect(waiter.code).toBe(2);
    expect(waiter.stdout).not.toContain("ACQUIRED");
    expect(waiter.stderr).toMatch(/could not acquire execution lock/);
    expect((await releaseControlled(owner)).code).toBe(0);
  }, 10000);

  it("R3-C: a waiter with a shorter stale setting cannot steal a live owner", async () => {
    const root = mkdtempSync(join(tmpdir(), "aegis-r3-c-"));
    rootDirs.push(root);
    const lock = join(root, "dispatch.lock");
    const owner = spawnModule(CONTROLLABLE_HOLDER_SOURCE, {
      R3_LOCK_PATH: lock,
      R3_RELEASE_PATH: join(root, "release"),
      AEGIS_EXECUTION_LOCK_STALE_MS: "60000",
      AEGIS_EXECUTION_LOCK_TIMEOUT_MS: "2000",
    });
    await owner.ready;
    await delay(120);
    const waiter = await runModule(WAITING_LOCK_SOURCE, {
      R3_LOCK_PATH: lock,
      AEGIS_EXECUTION_LOCK_STALE_MS: "10000",
      AEGIS_EXECUTION_LOCK_TIMEOUT_MS: "200",
    });
    expect(waiter.code).toBe(2);
    expect(waiter.stdout).not.toContain("ACQUIRED");
    expect(waiter.stderr).toMatch(/could not acquire execution lock/);
    expect((await releaseControlled(owner)).code).toBe(0);
  }, 10000);

  it("R3-D: recovery succeeds after the actual owner process dies", async () => {
    const root = mkdtempSync(join(tmpdir(), "aegis-r3-d-"));
    rootDirs.push(root);
    const lock = join(root, "dispatch.lock");
    const owner = spawnModule(CONTROLLABLE_HOLDER_SOURCE, {
      R3_LOCK_PATH: lock,
      AEGIS_EXECUTION_LOCK_STALE_MS: "60000",
      AEGIS_EXECUTION_LOCK_TIMEOUT_MS: "2000",
    });
    await owner.ready;
    expect(owner.child.kill("SIGKILL")).toBe(true);
    expect((await owner.result).signal).toBe("SIGKILL");

    let acquired = false;
    process.env.AEGIS_EXECUTION_LOCK_STALE_MS = "60000";
    process.env.AEGIS_EXECUTION_LOCK_TIMEOUT_MS = "500";
    await withExecutionLock(lock, async () => {
      acquired = true;
    });
    expect(acquired).toBe(true);
    expect(existsSync(lock)).toBe(false);
  }, 10000);

  it("R3-E: two simultaneous recovery waiters serialize without removing the new winner", async () => {
    const root = mkdtempSync(join(tmpdir(), "aegis-r3-e-"));
    rootDirs.push(root);
    const lock = join(root, "dispatch.lock");
    const signal = join(root, "critical-sections.log");
    const owner = spawnModule(CONTROLLABLE_HOLDER_SOURCE, {
      R3_LOCK_PATH: lock,
      AEGIS_EXECUTION_LOCK_STALE_MS: "50",
      AEGIS_EXECUTION_LOCK_TIMEOUT_MS: "2000",
    });
    await owner.ready;
    expect(owner.child.kill("SIGKILL")).toBe(true);
    await owner.result;

    const waiterEnv = {
      R3_LOCK_PATH: lock,
      R3_HOLD_MS: "200",
      R3_SIGNAL: signal,
      AEGIS_EXECUTION_LOCK_STALE_MS: "50",
      AEGIS_EXECUTION_LOCK_TIMEOUT_MS: "2000",
    };
    const first = spawnModule(`
      const { appendFileSync } = await import("node:fs");
      const { withExecutionLock } = await import(${LOCK_MODULE});
      try {
        await withExecutionLock(process.env.R3_LOCK_PATH, async () => {
          appendFileSync(process.env.R3_SIGNAL, "enter\\n");
          await new Promise(resolve => setTimeout(resolve, Number(process.env.R3_HOLD_MS)));
          appendFileSync(process.env.R3_SIGNAL, "leave\\n");
        });
      } catch (error) { process.stderr.write(String(error)); process.exitCode = 2; }
    `, waiterEnv);
    const second = spawnModule(`
      const { appendFileSync } = await import("node:fs");
      const { withExecutionLock } = await import(${LOCK_MODULE});
      try {
        await withExecutionLock(process.env.R3_LOCK_PATH, async () => {
          appendFileSync(process.env.R3_SIGNAL, "enter\\n");
          await new Promise(resolve => setTimeout(resolve, Number(process.env.R3_HOLD_MS)));
          appendFileSync(process.env.R3_SIGNAL, "leave\\n");
        });
      } catch (error) { process.stderr.write(String(error)); process.exitCode = 2; }
    `, waiterEnv);
    const [firstResult, secondResult] = await Promise.all([first.result, second.result]);
    expect(firstResult.code).toBe(0);
    expect(secondResult.code).toBe(0);
    expect(readFileSync(signal, "utf8").split("\n").filter(Boolean)).toEqual([
      "enter", "leave", "enter", "leave",
    ]);
    expect(readdirSync(root).filter(name => name.includes(".recovery.")).length).toBe(1);
    expect(existsSync(lock)).toBe(false);
  }, 10000);

  it("UNKNOWN liveness fails closed instead of using age as takeover authority", async () => {
    const root = mkdtempSync(join(tmpdir(), "aegis-r3-unknown-"));
    rootDirs.push(root);
    const lock = join(root, "dispatch.lock");
    writeFileSync(lock, "not-a-pid:opaque-owner", "utf8");
    const waiter = await runModule(WAITING_LOCK_SOURCE, {
      R3_LOCK_PATH: lock,
      AEGIS_EXECUTION_LOCK_STALE_MS: "1",
      AEGIS_EXECUTION_LOCK_TIMEOUT_MS: "150",
    });
    expect(waiter.code).toBe(2);
    expect(waiter.stdout).not.toContain("ACQUIRED");
    expect(existsSync(lock)).toBe(true);
  }, 10000);

  it("a replaced lock is retained on token mismatch and cannot remove the replacement", async () => {
    const root = mkdtempSync(join(tmpdir(), "aegis-r3-token-"));
    rootDirs.push(root);
    const lock = join(root, "dispatch.lock");
    await expect(withExecutionLock(lock, async () => {
      unlinkSync(lock);
      writeFileSync(lock, "foreign-owner", "utf8");
    })).rejects.toMatchObject({ code: "EXECUTION_LOCK_OWNERSHIP_CHANGED" });
    expect(readFileSync(lock, "utf8")).toBe("foreign-owner");
    unlinkSync(lock);
  }, 10000);

  it("a replacement symlink fails closed without touching its target", async () => {
    const root = mkdtempSync(join(tmpdir(), "aegis-r3-symlink-"));
    rootDirs.push(root);
    const lock = join(root, "dispatch.lock");
    const victim = join(root, "victim.txt");
    writeFileSync(victim, "UNCHANGED", "utf8");
    await expect(withExecutionLock(lock, async () => {
      unlinkSync(lock);
      symlinkSync(victim, lock);
    })).rejects.toMatchObject({ code: "EXECUTION_LOCK_OWNERSHIP_CHANGED" });
    expect(readFileSync(victim, "utf8")).toBe("UNCHANGED");
    unlinkSync(lock);
  }, 10000);
});

describe("ADR-007 G1 Corrective R3 — F–J durable dispatch ownership", () => {
  it("R3-F: a long worker plus a competing start produces one claim and one worker per node", async () => {
    const ctx = context();
    const goal = "R3 long worker contention";
    const run = await pendingRun(ctx, goal);
    writeApproval(ctx, run.executionId as string);
    const signal = join(ctx.root, "worker-invocations.log");
    const childEnv = {
      R3_PROJECT: PROJECT,
      R3_ROOT: resolve(ctx.root, "../.."),
      R3_RUN_ID: run.id,
      R3_SIGNAL: signal,
      R3_WORK_MS: "600",
      AEGIS_HMAC_SECRET: HMAC,
      AEGIS_EXECUTION_LOCK_STALE_MS: "50",
      AEGIS_EXECUTION_LOCK_TIMEOUT_MS: "3000",
    };
    const first = spawnModule(RUNTIME_CHILD_SOURCE, childEnv);
    await waitForFileLine(signal, 1);
    const second = spawnModule(RUNTIME_CHILD_SOURCE, childEnv);
    const [firstResult, secondResult] = await Promise.all([first.result, second.result]);
    expect(firstResult.code).toBe(0);
    expect(secondResult.code).toBe(0);

    const executionId = run.executionId as string;
    const allEvents = events(ctx, executionId);
    expect(allEvents.filter(event => event.event === "EXECUTION_DISPATCH_CLAIMED")).toHaveLength(1);
    expect(allEvents.filter(event => event.event === "NODE_STARTED")).toHaveLength(2);
    expect(allEvents.filter(event => event.event === "NODE_COMPLETED")).toHaveLength(2);
    expect(readFileSync(signal, "utf8").split("\n").filter(Boolean)).toHaveLength(2);
    expect(allEvents.filter(event => event.event === "ABORTED")).toHaveLength(0);
    expect(allEvents.filter(event => event.event === "EXECUTION_COMPLETED")).toHaveLength(1);
    expect(getRun(ctx, run.id)?.status).toBe("completed");
  }, 20000);

  it("R3-G: a second consumer cannot supersede an ALIVE claim or dispatch", async () => {
    const ctx = context();
    const goal = "R3 live claim refusal";
    const run = await runningRun(ctx, goal);
    const ids = binding(ctx, run.executionId as string);
    await withExecutionLock(dispatchLockPath(ctx.runsDir, run.id), async lease => {
      new AuditLog(ctx.auditLogPath).append("EXECUTION_DISPATCH_CLAIMED", run.executionId as string, {
        claim_version: "aegis.dispatch-claim.v1",
        run_id: run.id,
        owner_pid: process.pid,
        owner_token: lease.token,
        claimed_at: new Date().toISOString(),
        claim_kind: "initial",
        recovery: false,
        plan_hash: ids.planHash,
        decision_id: ids.decisionId,
      });
    });
    const signal = join(ctx.root, "must-not-invoke.log");
    const result = await runModule(RUNTIME_CHILD_SOURCE, {
      R3_PROJECT: PROJECT,
      R3_ROOT: resolve(ctx.root, "../.."),
      R3_RUN_ID: run.id,
      R3_SIGNAL: signal,
      R3_WORK_MS: "0",
      AEGIS_HMAC_SECRET: HMAC,
      AEGIS_EXECUTION_LOCK_STALE_MS: "50",
      AEGIS_EXECUTION_LOCK_TIMEOUT_MS: "1000",
    });
    expect(result.code).toBe(0);
    const allEvents = events(ctx, run.executionId as string);
    expect(allEvents.filter(event => event.event === "EXECUTION_DISPATCH_CLAIMED")).toHaveLength(1);
    expect(allEvents.filter(event => event.event === "NODE_STARTED")).toHaveLength(0);
    expect(allEvents.filter(event => event.event === "NODE_COMPLETED")).toHaveLength(0);
    expect(allEvents.filter(event => event.event === "EXECUTION_COMPLETED")).toHaveLength(0);
    expect(allEvents.filter(event => event.event === "ABORTED")).toHaveLength(0);
    expect(existsSync(signal)).toBe(false);
  }, 20000);

  it("R3-H: a DEAD old claim is explicitly superseded and completed nodes are not redelivered", async () => {
    const ctx = context();
    const goal = "R3 dead claim recovery";
    const run = await runningRun(ctx, goal);
    const executionId = run.executionId as string;
    const graph = getRun(ctx, run.id);
    if (!graph?.graphId) throw new Error("missing graph binding");
    const ids = binding(ctx, executionId);
    const log = new AuditLog(ctx.auditLogPath);
    const deadClaim = log.append("EXECUTION_DISPATCH_CLAIMED", executionId, {
      claim_version: "aegis.dispatch-claim.v1",
      run_id: run.id,
      owner_pid: 999999999,
      owner_token: "999999999:dead-owner",
      claimed_at: new Date().toISOString(),
      claim_kind: "initial",
      recovery: false,
      plan_hash: ids.planHash,
      decision_id: ids.decisionId,
    });
    log.append("NODE_STARTED", executionId, { node_id: "r3n1" });
    log.append("NODE_COMPLETED", executionId, { node_id: "r3n1", output_preview: "already done" });
    // A completed node always has its output on disk (it is written before NODE_COMPLETED), and the next node reads it.
    mkdirSync(join(ctx.outputsDir, executionId, "r3n1"), { recursive: true });
    writeFileSync(join(ctx.outputsDir, executionId, ".aegis-execution"), executionId, { mode: 0o600 });
    writeFileSync(join(ctx.outputsDir, executionId, "r3n1", "r3n1.txt"), "already done", "utf8");
    const invocations: string[] = [];
    await startRun(ctx, run.id, {
      testExecutorTransport: (async () => {
        invocations.push("r3n2");
        return "recovered output";
      }) as AgentExecutor,
    });
    const allEvents = events(ctx, executionId);
    const claims = allEvents.filter(event => event.event === "EXECUTION_DISPATCH_CLAIMED");
    const recovery = claims.at(-1);
    expect(claims).toHaveLength(2);
    expect(recovery).toMatchObject({
      recovery: true,
      supersedes_claim_seq: deadClaim.seq,
      superseded_owner_pid: 999999999,
      superseded_owner_liveness: "DEAD",
    });
    expect(invocations).toEqual(["r3n2"]);
    expect(allEvents.filter(event => event.event === "NODE_STARTED").map(event => event["node_id"]))
      .toEqual(["r3n1", "r3n2"]);
    expect(allEvents.filter(event => event.event === "NODE_COMPLETED")).toHaveLength(2);
    expect(allEvents.filter(event => event.event === "ABORTED")).toHaveLength(0);
    expect(allEvents.filter(event => event.event === "EXECUTION_COMPLETED")).toHaveLength(1);
    expect(getRun(ctx, run.id)?.status).toBe("completed");
  }, 20000);

  it("R3-I: ownership is rechecked before the next NODE_STARTED", async () => {
    const ctx = context();
    const goal = "R3 ownership loss before next node";
    const run = await pendingRun(ctx, goal);
    writeApproval(ctx, run.executionId as string);
    const executionId = run.executionId as string;
    let calls = 0;
    const executor = (async () => {
      calls += 1;
      if (calls === 1) {
        const latest = events(ctx, executionId).filter(event => event.event === "EXECUTION_DISPATCH_CLAIMED").at(-1);
        if (!latest) throw new Error("missing current claim");
        const log = new AuditLog(ctx.auditLogPath);
        log.append("EXECUTION_DISPATCH_CLAIMED", executionId, {
          claim_version: "aegis.dispatch-claim.v1",
          run_id: run.id,
          owner_pid: process.pid,
          owner_token: "foreign-live-owner-token",
          claimed_at: new Date().toISOString(),
          claim_kind: "initial",
          recovery: false,
          plan_hash: latest["plan_hash"],
          decision_id: latest["decision_id"],
        });
      }
      return "first node output";
    }) as AgentExecutor;
    await startRun(ctx, run.id, runtimeOptions(goal, plan(goal), executor));
    const allEvents = events(ctx, executionId);
    expect(calls).toBe(1);
    expect(allEvents.filter(event => event.event === "NODE_STARTED").map(event => event["node_id"]))
      .toEqual(["r3n1"]);
    expect(allEvents.filter(event => event.event === "NODE_COMPLETED")).toHaveLength(1);
    expect(allEvents.filter(event => event.event === "EXECUTION_COMPLETED")).toHaveLength(0);
    expect(allEvents.filter(event => event.event === "ABORTED")).toHaveLength(0);
    expect(getRun(ctx, run.id)?.status).toBe("running");
  }, 20000);

  it("R3-J: a competing non-owner returns without appending ABORTED", async () => {
    const ctx = context();
    const goal = "R3 truthful non-owner";
    const run = await runningRun(ctx, goal);
    const ids = binding(ctx, run.executionId as string);
    await withExecutionLock(dispatchLockPath(ctx.runsDir, run.id), async lease => {
      new AuditLog(ctx.auditLogPath).append("EXECUTION_DISPATCH_CLAIMED", run.executionId as string, {
        claim_version: "aegis.dispatch-claim.v1",
        run_id: run.id,
        owner_pid: process.pid,
        owner_token: lease.token,
        claimed_at: new Date().toISOString(),
        claim_kind: "initial",
        recovery: false,
        plan_hash: ids.planHash,
        decision_id: ids.decisionId,
      });
    });
    const result = await runModule(RUNTIME_CHILD_SOURCE, {
      R3_PROJECT: PROJECT,
      R3_ROOT: resolve(ctx.root, "../.."),
      R3_RUN_ID: run.id,
      R3_SIGNAL: join(ctx.root, "j-must-not-invoke.log"),
      R3_WORK_MS: "0",
      AEGIS_HMAC_SECRET: HMAC,
      AEGIS_EXECUTION_LOCK_STALE_MS: "50",
      AEGIS_EXECUTION_LOCK_TIMEOUT_MS: "1000",
    });
    expect(result.code).toBe(0);
    const allEvents = events(ctx, run.executionId as string);
    expect(allEvents.filter(event => event.event === "ABORTED")).toHaveLength(0);
    expect(allEvents.filter(event => event.event === "NODE_STARTED")).toHaveLength(0);
    expect(allEvents.filter(event => event.event === "NODE_COMPLETED")).toHaveLength(0);
    expect(allEvents.filter(event => event.event === "EXECUTION_COMPLETED")).toHaveLength(0);
    expect(allEvents.filter(event => event.event === "EXECUTION_DISPATCH_CLAIMED")).toHaveLength(1);
  }, 20000);
});
