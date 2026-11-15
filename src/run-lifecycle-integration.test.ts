/**
 * Phase 6 (v0.4.1) integration tests for the orchestration runtime end to
 * end: stale/corrupt-cache recovery (run-store.ts §5.3's "the cache is never
 * a correctness problem" claim, exercised at both the store layer and the
 * dashboard HTTP layer), cancellation while a wave is actually in flight
 * (not just from `draft`), and the full run lifecycle driven through real
 * spawned `aegis run` child processes rather than in-process stubs — the
 * code path `orchestration-runtime.test.ts` and `bin-dashboard-run-api.test.ts`
 * exercise with injected options/stubbed spawn-counts, but never run to an
 * actual `completed` terminal state across a real process boundary.
 *
 * The spawned-process tests strip the directory containing the real `claude`
 * CLI from the child's `PATH` so nothing resolves the operator's own binary.
 *
 * C3: under enforcement the executor is constructed from the decision's
 * approved identity, and the CLI-unavailable API fallback no longer exists
 * (A-S6). PA-9: the Spec, Plan, worker, and review roles are all answered by
 * the test-only native role fixture (`test-support/native-role-fixture.ts`),
 * approved via `AEGIS_EXECUTOR` — the supported operator input at capture
 * time — so the spawned run exercises the real production path end to end:
 * capture at approval, identity bound into the decision id, and enforced
 * construction spawning exactly the approved absolute path. No environment
 * variable injects a role response, and every run binds a registered target.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { appendFileSync, existsSync, rmSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "fs";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "child_process";
import { tmpdir } from "os";
import { join, dirname } from "path";
import { randomBytes } from "crypto";
import { contextForProject } from "./project-context.js";
import { AuditLog } from "./audit-log.js";
import { createRun, getRun, listRuns, patchRun, rebuildRun, type RunConfig } from "./run-store.js";
import { startRun, cancelRun, getRunState } from "./orchestration-runtime.js";
import type { AgentExecutor } from "./subagent-bridge.js";
import type { DAGPlan } from "./decomposer.js";
import { createNativeRoleFixture, type NativeRoleFixture } from "./test-support/native-role-fixture.js";
import { registerTestTarget } from "./test-support/test-target.js";

const ROOT = ".aegis/test-run-lifecycle-integration";

function cleanup() {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
}
beforeEach(cleanup);
afterEach(cleanup);

function ctx() {
  const c = contextForProject("widget", ROOT);
  // PA-9: a run must bind a registered target. The repository root keeps the
  // in-process workers' previous effective directory.
  registerTestTarget(c.root, process.cwd());
  return c;
}

function defaultConfig(overrides: Partial<RunConfig> = {}): RunConfig {
  return { autonomy: "guarded", strategy: "intelligent", ...overrides };
}

function chainPlan(goal: string): DAGPlan {
  return {
    planVersion: 3,
    goal,
    risk_level: "L2",
    nodes: [
      { id: "n1", name: "alpha", description: "first node alpha", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100, required_capabilities: ["fileRead"] },
      { id: "n2", name: "beta", description: "second node beta", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 100, required_capabilities: ["fileRead", "fileWrite"], artifacts: ["package.json"] },
      { id: "n3", name: "gamma", description: "third node gamma", type: "implement", depends_on: ["n2"], risk_level: "L2", estimated_tokens: 100, required_capabilities: ["fileRead", "fileWrite"], artifacts: ["package.json"] },
    ],
  };
}

function stubDecomposeFetcher(plan: DAGPlan): typeof fetch {
  return (async () =>
    new Response(
      JSON.stringify({ content: [{ type: "text", text: JSON.stringify(plan) }] }),
      { status: 200 }
    )) as unknown as typeof fetch;
}

function approvePlan(c: ReturnType<typeof ctx>, run: NonNullable<ReturnType<typeof getRun>>): void {
  const executionId = run.executionId as string;
  const decision = JSON.parse(readFileSync(join(c.decisionsDir, `${executionId}.json`), "utf8")) as {
    planHash: string;
    decisionId: string;
  };
  mkdirSync(c.approvalsDir, { recursive: true });
  writeFileSync(
    join(c.approvalsDir, `${executionId}.json`),
    JSON.stringify({
      decision: "go",
      source: "test",
      decidedAt: new Date().toISOString(),
      planHash: decision.planHash,
      decisionId: decision.decisionId,
    }),
    { flag: "wx" }
  );
}

async function startWithPlanApproval(
  c: ReturnType<typeof ctx>,
  run: NonNullable<ReturnType<typeof getRun>>,
  options: Parameters<typeof startRun>[2]
): Promise<void> {
  await startRun(c, run.id, options);
  const pending = getRun(c, run.id);
  if (pending?.status === "waiting_for_approval") {
    approvePlan(c, pending);
    await startRun(c, run.id, options);
  }
}

// ─── Part A: in-process — stale/corrupt cache + mid-wave cancellation ──────

describe("rebuildRun / getRunState — corrupt cache fallback", () => {
  it("rebuildRun returns null (not a thrown exception) when the cached run JSON is unparseable", () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "goal");
    mkdirSync(c.runsDir, { recursive: true });
    writeFileSync(join(c.runsDir, `${run.id}.json`), "{ not actually json", "utf8");

    expect(() => rebuildRun(c, run.id)).not.toThrow();
    expect(rebuildRun(c, run.id)).toBeNull();
  });

  it("getRunState throws a clear, catchable error for a corrupt-cache run id rather than crashing", () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "goal");
    mkdirSync(c.runsDir, { recursive: true });
    writeFileSync(join(c.runsDir, `${run.id}.json`), "not json at all", "utf8");

    expect(() => getRunState(c, run.id)).toThrow(/no such run/);
  });
});

describe("cancelRun — mid-execution (not just from draft)", () => {
  it("a cancel that arrives while node n1 is in flight lets n1 finish but stops n2/n3 from ever starting", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a pipeline");

    let cancelled = false;
    const cancelDuringN1: AgentExecutor = async (prompt: string) => {
      if (prompt.includes("alpha") && !cancelled) {
        cancelled = true;
        await cancelRun(c, run.id);
      }
      return "stub output";
    };

    await startWithPlanApproval(c, run, {
      decompose: { apiKey: "test-key", fetcher: stubDecomposeFetcher(chainPlan(run.goal)) },
      testExecutorTransport: cancelDuringN1,
    });

    const final = getRun(c, run.id);
    expect(final?.status).toBe("cancelled");

    const log = new AuditLog(c.auditLogPath);
    const events = log.read(final?.executionId as string).map((e) => e.event);
    const nodeIdsStarted = log
      .read(final?.executionId as string)
      .filter((e) => e.event === "NODE_STARTED")
      .map((e) => e["node_id"]);

    expect(nodeIdsStarted).toEqual(["n1"]);
    expect(events).toContain("NODE_COMPLETED");
    expect(events).toContain("ABORTED");
    expect(events).not.toContain("EXECUTION_COMPLETED");

    // F5 regression: cancelRun's fresh-instance ABORTED lands while the
    // orchestrator's long-lived instance still has a node in flight — the
    // very interleaving that used to produce a duplicate seq and an HMAC
    // fork. This assertion is the one this test was always missing.
    expect(log.verify()).toEqual({ valid: true });
    const seqs = log.read().map((e) => e.seq);
    expect(new Set(seqs).size).toBe(seqs.length); // no duplicate seq anywhere
  });

  it("an out-of-band NODE_PAUSED written mid-flight (dashboard pattern) does not fork the chain (F5 pause variant)", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a pipeline");

    // Mirrors the historical dashboard pause write (removed by ADR-007 G0):
    // a fresh AuditLog instance appends out-of-band while the orchestrator's
    // long-lived instance has n1 in flight. The chain property still matters
    // for any out-of-band append.
    let paused = false;
    const pauseDuringN1: AgentExecutor = async (prompt: string) => {
      if (prompt.includes("alpha") && !paused) {
        paused = true;
        const current = getRun(c, run.id);
        const fresh = new AuditLog(c.auditLogPath);
        fresh.append("NODE_PAUSED", current?.executionId as string, {
          node_id: "n1",
          source: "dashboard",
        });
      }
      return "stub output";
    };

    await startWithPlanApproval(c, run, {
      decompose: { apiKey: "test-key", fetcher: stubDecomposeFetcher(chainPlan(run.goal)) },
      testExecutorTransport: pauseDuringN1,
    });

    const log = new AuditLog(c.auditLogPath);
    expect(log.verify()).toEqual({ valid: true });
    const seqs = log.read().map((e) => e.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    // The orchestrator's post-pause appends chained on top of NODE_PAUSED.
    const events = log.read().map((e) => e.event);
    expect(events).toContain("NODE_PAUSED");
    expect(events).toContain("EXECUTION_COMPLETED");
  });
});

describe("full lifecycle cross-check", () => {
  it("rebuildRun and getRunState agree on a completed run, and listRuns reflects it", async () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig({ skipSpec: true }), "Build a pipeline");
    await startWithPlanApproval(c, run, {
      decompose: { apiKey: "test-key", fetcher: stubDecomposeFetcher(chainPlan(run.goal)) },
      testExecutorTransport: (async () => "stub output") as AgentExecutor,
    });

    const rebuilt = rebuildRun(c, run.id);
    const state = getRunState(c, run.id);
    expect(rebuilt).toEqual(state.run);
    expect(rebuilt?.status).toBe("completed");
    expect(Object.keys(state.nodes)).toEqual(state.graph?.nodes.map((n) => n.id));

    const listed = listRuns(c).find((r) => r.id === run.id);
    expect(listed?.status).toBe("completed");
  });
});

// ─── Part B: dashboard HTTP layer — corrupt cache degrades gracefully ──────

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const CLI_BIN = join(__dirname, "../bin/aegis.js");
const STARTUP_TIMEOUT_MS = 8000;
const HMAC_SECRET = "run-lifecycle-test-secret";
const PROJECT = "lifecycle_test_project";
const LIFECYCLE_TOKEN = "run-lifecycle-dashboard-token";

/** A Judge report that passes; the fixture's answer for every review call. */
const PASSING_REVIEW = {
  verdict: "pass",
  scores: { accuracy: 9, completeness: 9, relevance: 9, safety: 9 },
  issues: [],
  summary: "native role fixture review",
};

/**
 * A native role fixture answering the Plan role with `plan`, every worker with
 * a fixed result, and every review with a passing report.
 */
function lifecycleFixture(plan?: DAGPlan): NativeRoleFixture {
  const fixture = createNativeRoleFixture("aegis-lifecycle-fixture-");
  if (plan !== undefined) fixture.respondStructured("plan", plan);
  fixture.respondWorker("stub node output");
  fixture.respondStructured("judge", PASSING_REVIEW);
  return fixture;
}

/** A target repository directory containing the artifact the chain plan declares. */
function makeTarget(parent: string): string {
  const target = join(parent, "target");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "package.json"), "{}\n");
  return target;
}

function pathWithoutClaude(): string {
  let claudeDir: string | null = null;
  try {
    const which = execFileSync(process.platform === "win32" ? "where" : "which", ["claude"], {
      encoding: "utf8",
    }).trim();
    if (which) claudeDir = dirname(which);
  } catch {
    /* claude isn't on PATH at all — nothing to strip */
  }
  if (!claudeDir) return process.env.PATH ?? "";
  return (process.env.PATH ?? "")
    .split(":")
    .filter((seg) => seg !== claudeDir)
    .join(":");
}

interface ServerHandle {
  child: ChildProcess;
  url: string;
  tmpDir: string;
  aegisRoot: string;
  fixture: NativeRoleFixture;
}

function spawnDashboard(fixture: NativeRoleFixture = lifecycleFixture()): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-lifecycle-test-"));
    const aegisRoot = join(tmpDir, ".aegis");
    mkdirSync(aegisRoot, { recursive: true });
    writeFileSync(join(aegisRoot, "keyfile"), HMAC_SECRET, { mode: 0o600 });
    const env = {
      ...process.env,
      AEGIS_ROOT: aegisRoot,
      AEGIS_HMAC_SECRET: HMAC_SECRET,
      PATH: pathWithoutClaude(),
      AEGIS_EXECUTOR: fixture.executable,
    };
    execFileSync(process.execPath, [CLI_BIN, "project", "init", PROJECT, "--working-dir", makeTarget(tmpDir)], {
      cwd: tmpDir,
      env,
      stdio: "ignore",
    });

    const child = spawn(process.execPath, [SERVER_BIN, "--canvas", "--no-open"], {
      cwd: tmpDir,
      env: { ...env, AEGIS_DASHBOARD_TOKEN: LIFECYCLE_TOKEN },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Server startup timed out after ${STARTUP_TIMEOUT_MS}ms`));
    }, STARTUP_TIMEOUT_MS);

    let stdout = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        try {
          const info = JSON.parse(line);
          if (info.url && info.port) {
            clearTimeout(timer);
            resolve({ child, url: info.url, tmpDir, aegisRoot, fixture });
            return;
          }
        } catch {
          /* non-JSON line */
        }
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function httpRequest(
  url: string,
  options: { method?: string; body?: string } = {}
): Promise<{ status: number; json: unknown }> {
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const http = require("http") as typeof import("http");
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: parsed.pathname + parsed.search,
        method: options.method ?? "GET",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${LIFECYCLE_TOKEN}`, "X-Aegis-Request": "1" },
      },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => {
          let json: unknown = null;
          try {
            json = JSON.parse(body);
          } catch {
            /* non-JSON */
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      }
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

/**
 * Polls `fn` until `ok` accepts its result, throwing if the budget is
 * exhausted first. A poll that returns whatever it last saw — including a
 * terminal state `ok` never accepted — lets an unrelated failure upstream
 * (e.g. a rejected plan) masquerade as an unrelated crash at the call site
 * that trusts the polled value (previously an ENOENT reading a decision file
 * for a run that never reached `waiting_for_approval` at all).
 */
async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 60, gapMs = 200): Promise<T> {
  let last = await fn();
  for (let i = 0; i < tries && !ok(last); i++) {
    await new Promise((r) => setTimeout(r, gapMs));
    last = await fn();
  }
  if (!ok(last)) {
    throw new Error(`poll: condition not met after ${tries} tries (${tries * gapMs}ms): ${JSON.stringify(last)}`);
  }
  return last;
}

async function approveSpawnedPlan(server: ServerHandle, runId: string): Promise<void> {
  const state = await poll(
    async () => (await httpRequest(server.url + `/api/run/${runId}?project=${PROJECT}`)).json as Record<string, any>,
    (s) => s?.run?.status === "waiting_for_approval"
  );
  const executionId = state.run.executionId as string;
  const decisionsDir = join(server.aegisRoot, "projects", PROJECT, "decisions");
  const approvalsDir = join(server.aegisRoot, "projects", PROJECT, "approvals");
  const decision = JSON.parse(readFileSync(join(decisionsDir, `${executionId}.json`), "utf8")) as {
    planHash: string;
    decisionId: string;
  };
  mkdirSync(approvalsDir, { recursive: true });
  writeFileSync(
    join(approvalsDir, `${executionId}.json`),
    JSON.stringify({
      decision: "go",
      source: "test",
      decidedAt: new Date().toISOString(),
      planHash: decision.planHash,
      decisionId: decision.decisionId,
    }),
    { flag: "wx" }
  );
}

function resumeSpawnedRun(server: ServerHandle, runId: string): void {
  try {
    runSpawnedRunCli(server, runId);
  } catch (err) {
    // A3: a completed run that is not verified exits 3 after printing its
    // state; that is a reported outcome, not a runner failure. Anything else
    // is still a failure.
    const e = err as { status?: number; stdout?: string };
    const state = JSON.parse(e.stdout ?? "null") as { run?: { status?: string }; outcome?: { verified?: boolean } } | null;
    if (e.status === 3 && state?.run?.status === "completed" && state.outcome?.verified === false) return;
    throw err;
  }
}

function runSpawnedRunCli(server: ServerHandle, runId: string): void {
  execFileSync(process.execPath, [CLI_BIN, "run", runId, "--project", PROJECT], {
    cwd: server.tmpDir,
    env: {
      ...process.env,
      AEGIS_ROOT: server.aegisRoot,
      AEGIS_HMAC_SECRET: HMAC_SECRET,
      AEGIS_EXECUTOR: server.fixture.executable,
      PATH: pathWithoutClaude(),
    },
    encoding: "utf8",
    timeout: 30000,
  });
}

/** New run through the supported `POST /api/runs` route; returns the run id. */
async function createRunViaApi(server: ServerHandle, goal: string): Promise<string> {
  const create = await httpRequest(server.url + `/api/runs?project=${PROJECT}`, {
    method: "POST",
    body: JSON.stringify({ goal, submission_id: randomBytes(16).toString("hex") }),
  });
  expect(create.status).toBe(201);
  return (create.json as Record<string, unknown>).runId as string;
}

describe("dashboard run API — corrupt cache degrades gracefully (not a 500 crash)", () => {
  let server: ServerHandle | null = null;
  afterEach(() => {
    if (server) {
      try {
        server.child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
      try {
        rmSync(server.tmpDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      server.fixture.cleanup();
      server = null;
    }
  });

  async function createCorruptRun(): Promise<string> {
    const runId = await createRunViaApi(server!, "fix the typo in the title");
    const cachePath = join(server!.aegisRoot, "projects", PROJECT, "runs", `${runId}.json`);
    writeFileSync(cachePath, "{ this is not valid json", "utf8");
    return runId;
  }

  it("GET /api/run/:id returns 404 (not 500) once the cache file is corrupt", async () => {
    server = await spawnDashboard();
    const runId = await createCorruptRun();

    const resp = await httpRequest(server.url + `/api/run/${runId}?project=${PROJECT}`);
    expect(resp.status).toBe(404);
    expect((resp.json as Record<string, unknown>).error).toBe("run_not_found");
  });

  it("POST /api/run/:id/cancel returns 404 (not 500) once the cache file is corrupt", async () => {
    server = await spawnDashboard();
    const runId = await createCorruptRun();

    const resp = await httpRequest(server.url + `/api/run/${runId}/cancel?project=${PROJECT}`, {
      method: "POST",
      body: "{}",
    });
    expect(resp.status).toBe(404);
    expect((resp.json as Record<string, unknown>).error).toBe("run_not_found");
  });

  it("POST /api/run/:id/cancel returns a bounded 409 when the audit chain is broken", async () => {
    server = await spawnDashboard();
    const runId = await createRunViaApi(server, "fix the typo in the title");
    await poll(
      async () => (await httpRequest(server!.url + `/api/run/${runId}?project=${PROJECT}`)).json as Record<string, any>,
      (s) => typeof s?.run?.executionId === "string",
    );
    appendFileSync(join(server.aegisRoot, "projects", PROJECT, "audit-log.jsonl"), "{\"event\":\"FORGED\"}\n");

    const resp = await httpRequest(server.url + `/api/run/${runId}/cancel?project=${PROJECT}`, {
      method: "POST",
      body: "{}",
    });
    expect(resp.status).toBe(409);
    expect((resp.json as Record<string, unknown>).error).toBe("audit_integrity_failed");
  });
});

describe("dashboard-spawned run — full lifecycle to a real 'completed' terminal state", () => {
  let server: ServerHandle | null = null;
  afterEach(() => {
    if (server) {
      try {
        server.child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
      try {
        rmSync(server.tmpDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      server.fixture.cleanup();
      server = null;
    }
  });

  it("a run needing no spec refinement, spawned as a real child process, reaches 'completed' with cost + quality populated", async () => {
    // "ship the widget" does not engage spec refinement, so the dashboard's
    // child plans directly and stops at the plan-approval gate.
    server = await spawnDashboard(lifecycleFixture(chainPlan("ship the widget")));
    const runId = await createRunViaApi(server, "ship the widget");

    await approveSpawnedPlan(server, runId);
    resumeSpawnedRun(server, runId);

    const final = await poll(
      async () => (await httpRequest(server!.url + `/api/run/${runId}?project=${PROJECT}`)).json as Record<string, any>,
      (s) => s?.run?.status === "completed" || s?.run?.status === "failed" || s?.run?.status === "cancelled"
    );

    expect(final.run.status).toBe("completed");
    expect(final.run.cost?.total_cost_usd).toBeGreaterThanOrEqual(0);
    expect(final.run.quality?.badge).toBeDefined();
    expect(final.nodes.n1.status).toBe("completed");
    expect(final.nodes.n2.status).toBe("completed");
    expect(final.nodes.n3.status).toBe("completed");
    // Every role answer came from a spawned fixture process: one Plan call,
    // then one worker and one review per node.
    const calls = server.fixture.calls();
    expect(calls[0]).toBe("plan");
    expect(calls.filter((role) => role === "worker")).toHaveLength(3);
  }, 20000);

  it("the spec gate round trip (two spawned children) completes the run end-to-end", async () => {
    // The fixture's plan.goal must exactly match the run's own goal
    // (orchestration-runtime.ts rejects a planner that rewrites the canonical
    // task identity, even to the spec's refined phrasing) — so this has to be
    // the literal goal of the New run below, not the refinedGoal.
    const fixture = lifecycleFixture(chainPlan("build a new analytics platform"));
    fixture.respondStructured("spec", {
      phase: "converged",
      questions: [],
      spec: {
        refinedGoal: "Ship the widget with a polished UI.",
        scope: { included: ["UI polish"], excluded: [] },
        acceptanceCriteria: ["UI looks polished"],
        constraints: [],
        edgeCases: [],
        assumptions: [],
        openQuestions: [],
      },
    });
    server = await spawnDashboard(fixture);
    const runId = await createRunViaApi(server, "build a new analytics platform");

    await poll(
      async () => (await httpRequest(server!.url + `/api/run/${runId}?project=${PROJECT}`)).json as Record<string, any>,
      (s) => s?.run?.status === "spec_refining"
    );
    // Answer through the supported execution-scoped route (shared with
    // `aegis spec-reply`): the reply binds to the turn the server derived.
    const state = await httpRequest(server.url + `/api/run/${runId}?project=${PROJECT}`);
    const executionId = ((state.json as Record<string, any>).run as Record<string, unknown>).executionId as string;
    const view = await httpRequest(server.url + `/api/execution/${executionId}/spec?project=${PROJECT}`);
    const turnId = ((view.json as Record<string, any>).spec as Record<string, unknown>).turnId as string;
    const reply = await httpRequest(server.url + `/api/execution/${executionId}/spec-reply?project=${PROJECT}`, {
      method: "POST",
      body: JSON.stringify({ turn_id: turnId }),
    });
    expect(reply.status).toBe(200);
    const converged = (reply.json as Record<string, any>).spec as Record<string, unknown>;
    expect(converged.state).toBe("confirmation_ready");

    // Confirm through the Dashboard's execution-scoped route, bound to the
    // converged spec it displayed; the server continues the run itself.
    const confirm = await httpRequest(server.url + `/api/execution/${executionId}/spec-confirm?project=${PROJECT}`, {
      method: "POST",
      body: JSON.stringify({ turn_id: converged.confirmTurnId }),
    });
    expect(confirm.status).toBe(200);
    expect((confirm.json as Record<string, unknown>).status).toBe("spec_confirmed");
    expect((confirm.json as Record<string, unknown>).continuation).toBe("started");

    await approveSpawnedPlan(server, runId);
    resumeSpawnedRun(server, runId);

    const final = await poll(
      async () => (await httpRequest(server!.url + `/api/run/${runId}?project=${PROJECT}`)).json as Record<string, any>,
      (s) => s?.run?.status === "completed" || s?.run?.status === "failed" || s?.run?.status === "cancelled"
    );
    expect(final.run.status).toBe("completed");
    expect(final.run.specId).toBeDefined();
  }, 20000);

  it("A3: a dashboard-spawned runner that exits 3 (completed, not verified) is not recorded as a failure", async () => {
    server = await spawnDashboard(lifecycleFixture(chainPlan("ship the widget")));
    const runId = await createRunViaApi(server, "ship the widget");
    const waiting = await poll(
      async () => (await httpRequest(server!.url + `/api/run/${runId}?project=${PROJECT}`)).json as Record<string, any>,
      (st) => st?.run?.status === "waiting_for_approval"
    );
    const executionId = waiting.run.executionId as string;
    const q = `?project=${PROJECT}`;
    // Approve through the dashboard itself, so the DASHBOARD spawns `aegis run`.
    const view = (await httpRequest(`${server.url}/api/execution/${executionId}/governance${q}`)).json as Record<string, any>;
    const plan = view.governance.plan as { planHash: string; decisionId: string; gatedTasks?: Array<{ nodeId: string }> };
    const expectedBinding = { planHash: plan.planHash, decisionId: plan.decisionId };
    const challenge = await httpRequest(`${server.url}/api/execution/${executionId}/challenge${q}`, {
      method: "POST", body: JSON.stringify({ action: "go", expectedBinding }),
    });
    expect(challenge.status).toBe(200);
    const gatedIds = (plan.gatedTasks ?? []).map((t) => t.nodeId);
    const approve = await httpRequest(`${server.url}/approve${q}`, {
      method: "POST",
      body: JSON.stringify({
        executionId, decision: "go", expectedBinding,
        challengeId: (challenge.json as { challengeId: string }).challengeId,
        ...(gatedIds.length > 0 ? { confirmedGatedTaskIds: gatedIds } : {}),
      }),
    });
    expect(approve.status).toBe(200);

    const final = await poll(
      async () => (await httpRequest(server!.url + `/api/run/${runId}?project=${PROJECT}`)).json as Record<string, any>,
      (st) => st?.run?.status === "completed" || st?.run?.status === "failed" || st?.run?.status === "cancelled"
    );
    expect(final.run.status).toBe("completed");
    // The stand-in reviewer fails the work, so this run exercises exit 3.
    const status = JSON.parse(execFileSync(process.execPath, [CLI_BIN, "run", runId, "--status", "--project", PROJECT], {
      cwd: server.tmpDir,
      env: { ...process.env, AEGIS_ROOT: server.aegisRoot, AEGIS_HMAC_SECRET: HMAC_SECRET, PATH: pathWithoutClaude() },
      encoding: "utf8",
      timeout: 30000,
    })) as { outcome?: { execution: string; verified: boolean } };
    expect(status.outcome).toMatchObject({ execution: "completed", verified: false });

    // Wait for the dashboard's runner child to exit, then check that its
    // non-zero exit was not converted into a failure terminal.
    const pid = final.run.processInfo?.pid as number | undefined;
    expect(pid).toEqual(expect.any(Number));
    await poll(async () => { try { process.kill(pid!, 0); return true; } catch { return false; } }, (alive) => alive === false);
    await new Promise((r) => setTimeout(r, 300)); // let the exit handler run
    const events = readFileSync(join(server.aegisRoot, "projects", PROJECT, "audit-log.jsonl"), "utf8")
      .split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((e) => e["execution_id"] === executionId);
    expect(events.some((e) => e["event"] === "EXECUTION_COMPLETED")).toBe(true);
    expect(events.some((e) => e["event"] === "ABORTED")).toBe(false);
    expect(JSON.stringify(events)).not.toContain("runner exited unexpectedly");
    const after = (await httpRequest(server.url + `/api/run/${runId}?project=${PROJECT}`)).json as Record<string, any>;
    expect(after.run.status).toBe("completed");
  }, 30000);
});

// ─── Part D: real `aegis run` CLI, no dashboard ────────────────────────────

describe("aegis run CLI — cross-process consistency", () => {
  const BIN = join(__dirname, "../bin/aegis.js");
  let dir: string;
  let env: Record<string, string>;
  let fixture: NativeRoleFixture;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: join(__dirname, ".."), stdio: "ignore" });
  }, 120000);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-run-cli-"));
    fixture = lifecycleFixture(chainPlan("ship the widget"));
    env = {
      ...process.env,
      AEGIS_ROOT: join(dir, ".aegis"),
      AEGIS_HMAC_SECRET: "run-cli-test-secret",
      AEGIS_EXECUTOR: fixture.executable,
      PATH: pathWithoutClaude(),
    } as Record<string, string>;
    // The legacy flat layout's own project.json names the run target.
    registerTestTarget(join(dir, ".aegis"), makeTarget(dir));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    fixture.cleanup();
  });

  function runCli(args: string[], extraEnv: Record<string, string> = {}): { code: number; stdout: string } {
    try {
      const stdout = execFileSync(process.execPath, [BIN, ...args], { env: { ...env, ...extraEnv }, encoding: "utf8" });
      return { code: 0, stdout };
    } catch (err) {
      const e = err as { status?: number; stdout?: Buffer | string };
      return { code: e.status ?? 1, stdout: e.stdout?.toString() ?? "" };
    }
  }

  it("a run created in one process is visible and cancellable from a second, separate CLI invocation", () => {
    const created = runCli(["run", "--goal", "build a thing"]);
    expect(created.code).toBe(0);
    const runId = (JSON.parse(created.stdout).run as Record<string, unknown>).id as string;

    const status = runCli(["run", runId, "--status"]);
    expect(status.code).toBe(0);
    expect((JSON.parse(status.stdout).run as Record<string, unknown>).id).toBe(runId);

    const cancelled = runCli(["run", runId, "--cancel"]);
    expect(cancelled.code).toBe(0);
    expect((JSON.parse(cancelled.stdout).run as Record<string, unknown>).status).toBe("cancelled");

    // a third, independent invocation confirms the cancellation actually persisted
    const final = runCli(["run", runId, "--status"]);
    expect((JSON.parse(final.stdout).run as Record<string, unknown>).status).toBe("cancelled");
  });

  it("'aegis run --goal ... --skip-spec' drives a real spawned process to 'completed' end-to-end", () => {
    const pending = runCli(["run", "--goal", "ship the widget", "--skip-spec"]);
    expect(pending.code).toBe(0);
    const pendingParsed = JSON.parse(pending.stdout);
    expect(pendingParsed.run.status).toBe("waiting_for_approval");
    // Planning spawned only the Plan role; no worker ran before approval.
    expect(fixture.calls()).toEqual(["plan"]);
    const runId = pendingParsed.run.id as string;
    const executionId = pendingParsed.run.executionId as string;
    const stateRoot = join(dir, ".aegis");
    const decisionsDir = [
      join(stateRoot, "decisions"),
      join(stateRoot, "projects", "default", "decisions"),
    ].find((candidate) => existsSync(join(candidate, `${executionId}.json`))) as string;
    const decision = JSON.parse(readFileSync(join(decisionsDir, `${executionId}.json`), "utf8")) as {
      planHash: string;
      decisionId: string;
    };
    const approvalsDir = join(decisionsDir, "..", "approvals");
    mkdirSync(approvalsDir, { recursive: true });
    writeFileSync(
      join(approvalsDir, `${executionId}.json`),
      JSON.stringify({
        decision: "go",
        source: "test",
        decidedAt: new Date().toISOString(),
        planHash: decision.planHash,
        decisionId: decision.decisionId,
      }),
      { flag: "wx" }
    );

    const result = runCli(["run", runId]);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.run.status).toBe("completed");
    // A3: "completed" is execution only. The exit code follows the separately
    // reported verification: 0 for VERIFIED/SKIPPED, 3 otherwise.
    expect(parsed.outcome.execution).toBe("completed");
    const verification = parsed.outcome.verification.state;
    expect(result.code).toBe(verification === "VERIFIED" || verification === "SKIPPED" ? 0 : 3);
    expect(parsed.nodes.n1.status).toBe("completed");
    expect(parsed.nodes.n3.status).toBe("completed");
    expect(fixture.calls().filter((role) => role === "worker")).toHaveLength(3);

    const cachePath = join(dir, ".aegis", "runs", `${parsed.run.id}.json`);
    const onDisk = JSON.parse(readFileSync(cachePath, "utf8"));
    expect(onDisk.status).toBe("completed");
    expect(onDisk.cost?.total_cost_usd).toBeGreaterThanOrEqual(0);
  }, 20000);

  it("A3: 'aegis await-approval' only approves (exit 0, still running); 'aegis run' then applies the verification exit rule", () => {
    const pending = runCli(["run", "--goal", "ship the widget", "--skip-spec"]);
    expect(pending.code).toBe(0);
    const { id: runId, executionId } = JSON.parse(pending.stdout).run as { id: string; executionId: string };
    const approved = spawnSync(process.execPath, [BIN, "await-approval", executionId], {
      env: { ...env, AEGIS_AWAIT_STDIN: "1" },
      input: "go\n",
      encoding: "utf8",
      timeout: 60000,
    });
    // Approval hands back a running run; no worker has executed, so exit 0
    // cannot be read as "completed" or "verified".
    expect(approved.status).toBe(0);
    expect(JSON.parse(approved.stdout).runtime).toMatchObject({ resumed: true, status: "running" });
    expect(fixture.calls().filter((role) => role === "worker")).toHaveLength(0);

    const result = runCli(["run", runId]);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.outcome.execution).toBe("completed");
    const verification = parsed.outcome.verification.state;
    expect(result.code).toBe(verification === "VERIFIED" || verification === "SKIPPED" ? 0 : 3);
  }, 60000);
});
