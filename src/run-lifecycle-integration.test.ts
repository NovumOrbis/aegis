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
 * The spawned-process tests stub every `api.anthropic.com/v1/messages` call
 * (decompose, spec agent, node execution) via `run-lifecycle-integration
 * .fetch-stub.cjs`, dispatching on the request body's `system` field, and
 * strip the directory containing the real `claude` CLI from the child's
 * `PATH` so nothing resolves the operator's own binary.
 *
 * C3: under enforcement the executor is constructed from the decision's
 * approved identity, and the CLI-unavailable API fallback no longer exists
 * (A-S6). These tests therefore approve a STUB executable via `AEGIS_EXECUTOR`
 * — the supported operator input at capture time — which makes the spawned run
 * exercise the real production path end to end: capture at approval, identity
 * bound into the decision id, and enforced construction spawning exactly the
 * approved absolute path.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { appendFileSync, chmodSync, existsSync, rmSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "fs";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "child_process";
import { tmpdir } from "os";
import { join, dirname } from "path";
import { contextForProject } from "./project-context.js";
import { AuditLog } from "./audit-log.js";
import { createRun, getRun, listRuns, patchRun, rebuildRun, type RunConfig } from "./run-store.js";
import { startRun, cancelRun, getRunState } from "./orchestration-runtime.js";
import type { AgentExecutor } from "./subagent-bridge.js";
import type { DAGPlan } from "./decomposer.js";

const ROOT = ".aegis/test-run-lifecycle-integration";

function cleanup() {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
}
beforeEach(cleanup);
afterEach(cleanup);

function ctx() {
  return contextForProject("widget", ROOT);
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
const FETCH_STUB = join(__dirname, "run-lifecycle-integration.fetch-stub.cjs");
const STARTUP_TIMEOUT_MS = 8000;
const HMAC_SECRET = "run-lifecycle-test-secret";
const PROJECT = "lifecycle_test_project";
const LIFECYCLE_TOKEN = "run-lifecycle-dashboard-token";

/** PATH with the real `claude` CLI's directory removed, forcing execute-node.ts's
 * smart executor selection to fall through to the (stubbable) ANTHROPIC_API_KEY path. */
/**
 * A stub `claude` CLI: emits the JSON shape `makeClaudeCliExecutor` parses.
 * Created once per suite; never a system binary, never mutated in place.
 *
 * Compiled as a NATIVE image rather than written as a `#!` script: since
 * HD-B2-4 a script is not an authorized executor class and approval refuses one
 * (C9). The production `claude` CLI is likewise a native image, so this keeps
 * the lifecycle suite driving a real spawn of the same class it does in
 * production.
 */
let stubExecutorPath: string | null = null;
function approvedStubExecutor(): string {
  if (stubExecutorPath && existsSync(stubExecutorPath)) return stubExecutorPath;
  const dir = mkdtempSync(join(tmpdir(), "aegis-lifecycle-bin-"));
  const path = join(dir, "claude-stub");
  const src = join(dir, "claude-stub.c");
  writeFileSync(
    src,
    '#include <stdio.h>\n#include <stdlib.h>\n' +
      "int main(void) {\n" +
      '  const char *home = getenv("HOME");\n' +
      '  if (home != NULL) { char marker[4096]; snprintf(marker, sizeof(marker), "%s/executor-spawns.txt", home); FILE *f = fopen(marker, "a"); if (f != NULL) { fputs("spawned\\n", f); fclose(f); } }\n' +
      '  printf("{\\"result\\":\\"stub node output\\",\\"usage\\":{\\"input_tokens\\":11,\\"output_tokens\\":7}}");\n' +
      "  return 0;\n" +
      "}\n"
  );
  const cc = spawnSync("cc", ["-O0", "-o", path, src], { encoding: "utf8" });
  if (cc.status !== 0) {
    throw new Error(
      `lifecycle fixture requires a C compiler to build a non-script stub executor: ${cc.stderr ?? cc.error}`
    );
  }
  rmSync(src, { force: true });
  chmodSync(path, 0o755);
  stubExecutorPath = path;
  return path;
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
}

function spawnDashboard(extraEnv: Record<string, string> = {}): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-lifecycle-test-"));
    const aegisRoot = join(tmpDir, ".aegis");
    mkdirSync(aegisRoot, { recursive: true });
    writeFileSync(join(aegisRoot, "keyfile"), HMAC_SECRET, { mode: 0o600 });

    const child = spawn(process.execPath, [SERVER_BIN, "--canvas", "--no-open"], {
      cwd: tmpDir,
      env: {
        ...process.env,
        AEGIS_ROOT: aegisRoot,
        AEGIS_HMAC_SECRET: HMAC_SECRET,
        AEGIS_DASHBOARD_TOKEN: LIFECYCLE_TOKEN,
        PATH: pathWithoutClaude(),
        AEGIS_EXECUTOR: approvedStubExecutor(),
        ...extraEnv,
      },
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
            resolve({ child, url: info.url, tmpDir, aegisRoot });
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

function resumeSpawnedRun(server: ServerHandle, runId: string, goal: string): void {
  execFileSync(process.execPath, [SERVER_BIN.replace("aegis-dashboard.js", "aegis.js"), "run", runId, "--project", PROJECT], {
    cwd: server.tmpDir,
    env: {
      ...process.env,
      AEGIS_ROOT: server.aegisRoot,
      AEGIS_HMAC_SECRET: HMAC_SECRET,
      AEGIS_EXECUTOR: approvedStubExecutor(),
      ANTHROPIC_API_KEY: "test-key",
      NODE_OPTIONS: `--require ${FETCH_STUB}`,
      AEGIS_TEST_DECOMPOSE_STUB: JSON.stringify(chainPlan(goal)),
      PATH: pathWithoutClaude(),
    },
    encoding: "utf8",
    timeout: 30000,
  });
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
      server = null;
    }
  });

  async function createCorruptRun(): Promise<string> {
    const create = await httpRequest(server!.url + "/api/run", {
      method: "POST",
      body: JSON.stringify({ goal: "fix the typo in the title", project: PROJECT, skipSpec: true }),
    });
    const runId = (create.json as Record<string, unknown>).run_id as string;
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
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      body: JSON.stringify({ goal: "fix the typo in the title", project: PROJECT, skipSpec: true }),
    });
    const runId = (create.json as Record<string, unknown>).run_id as string;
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
      server = null;
    }
  });

  it("a skipSpec run, spawned as a real child process, reaches 'completed' with cost + quality populated", async () => {
    server = await spawnDashboard({
      ANTHROPIC_API_KEY: "test-key",
      NODE_OPTIONS: `--require ${FETCH_STUB}`,
      AEGIS_TEST_DECOMPOSE_STUB: JSON.stringify(chainPlan("ship the widget")),
    });
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      body: JSON.stringify({ goal: "ship the widget", project: PROJECT, skipSpec: true }),
    });
    expect(create.status).toBe(201);
    const runId = (create.json as Record<string, unknown>).run_id as string;

    await approveSpawnedPlan(server, runId);
    resumeSpawnedRun(server, runId, "ship the widget");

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
  }, 20000);

  it("the spec gate round trip (two spawned children) completes the run end-to-end", async () => {
    server = await spawnDashboard({
      ANTHROPIC_API_KEY: "test-key",
      NODE_OPTIONS: `--require ${FETCH_STUB}`,
      AEGIS_TEST_SPEC_STUB: JSON.stringify({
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
      }),
      // The decomposer's stubbed plan.goal must exactly match the run's own
      // goal (orchestration-runtime.ts rejects a planner that rewrites the
      // canonical task identity, even to the spec's refined phrasing) — so
      // this has to be the literal goal passed to POST /api/run below, not
      // the refinedGoal above or the unrelated "ship the widget" used by the
      // other test in this file.
      AEGIS_TEST_DECOMPOSE_STUB: JSON.stringify(chainPlan("build a new analytics platform")),
    });
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      body: JSON.stringify({ goal: "build a new analytics platform", project: PROJECT }),
    });
    const runId = (create.json as Record<string, unknown>).run_id as string;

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
    resumeSpawnedRun(server, runId, "build a new analytics platform");

    const final = await poll(
      async () => (await httpRequest(server!.url + `/api/run/${runId}?project=${PROJECT}`)).json as Record<string, any>,
      (s) => s?.run?.status === "completed" || s?.run?.status === "failed" || s?.run?.status === "cancelled"
    );
    expect(final.run.status).toBe("completed");
    expect(final.run.specId).toBeDefined();
  }, 20000);
});

// ─── Part D: real `aegis run` CLI, no dashboard ────────────────────────────

describe("aegis run CLI — cross-process consistency", () => {
  const BIN = join(__dirname, "../bin/aegis.js");
  let dir: string;
  let env: Record<string, string>;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: join(__dirname, ".."), stdio: "ignore" });
  }, 120000);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-run-cli-"));
    env = { ...process.env, AEGIS_ROOT: join(dir, ".aegis"), AEGIS_HMAC_SECRET: "run-cli-test-secret" };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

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
    const executorHome = join(dir, "fake-home");
    mkdirSync(executorHome, { recursive: true });
    const executorMarker = join(executorHome, "executor-spawns.txt");
    const runnerEnv = {
      ANTHROPIC_API_KEY: "test-key",
      NODE_OPTIONS: `--require ${FETCH_STUB}`,
      AEGIS_TEST_DECOMPOSE_STUB: JSON.stringify(chainPlan("ship the widget")),
      PATH: pathWithoutClaude(),
      AEGIS_EXECUTOR: approvedStubExecutor(),
      HOME: executorHome,
    };
    const pending = runCli(
      ["run", "--goal", "ship the widget", "--skip-spec"],
      runnerEnv
    );
    expect(pending.code).toBe(0);
    const pendingParsed = JSON.parse(pending.stdout);
    expect(pendingParsed.run.status).toBe("waiting_for_approval");
    expect(existsSync(executorMarker)).toBe(false);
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

    const result = runCli(["run", runId], runnerEnv);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.run.status).toBe("completed");
    expect(parsed.nodes.n1.status).toBe("completed");
    expect(parsed.nodes.n3.status).toBe("completed");
    expect(readFileSync(executorMarker, "utf8").trim().split("\n")).toHaveLength(3);

    const cachePath = join(dir, ".aegis", "runs", `${parsed.run.id}.json`);
    const onDisk = JSON.parse(readFileSync(cachePath, "utf8"));
    expect(onDisk.status).toBe("completed");
    expect(onDisk.cost?.total_cost_usd).toBeGreaterThanOrEqual(0);
  }, 20000);
});
