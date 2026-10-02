/**
 * Dashboard New run (canvas mode):
 *   POST /api/runs  { goal, submission_id }  → createRun(ctx, null, defaultRunConfig(), normalizeRunGoal(goal)),
 *                                              then the `aegis run <run_id>` child
 *
 * The browser supplies the goal and a one-time submission id — nothing that
 * carries authority. The project is the dashboard's server-side selection
 * (and must be one it lists), the run/execution ids are server-generated, and
 * the configuration is exactly what `aegis run --goal` records without flags.
 * These tests drive the real dashboard server and the real CLI (compiled
 * dist/). No model is ever called: every goal engages the spec gate and stops
 * before the Spec Agent's first question, and (PA-9) the approved executor is
 * the test-only native role fixture, so even a misrouted role call reaches a
 * local fixture process rather than a real model. Every project registers a
 * target working directory, as `startRun` requires.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- HTTP/audit JSON fixtures are read untyped. */
import { describe, it, expect, afterEach } from "vitest";
import { ChildProcess, execFileSync, spawn } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import http from "http";
import { createNativeRoleFixture } from "./test-support/native-role-fixture.js";
import { registerTestTarget } from "./test-support/test-target.js";

const ROOT = process.cwd();
const CLI = join(ROOT, "bin", "aegis.js");
const SERVER_BIN = join(ROOT, "bin", "aegis-dashboard.js");
const SECRET = "dashboard-run-create-secret";
const TOKEN = "dashboard-run-create-token";
const GOAL = "build a todo api";
const SUB_A = "a".repeat(32);
const SUB_B = "b".repeat(32);

const MUTATION_HEADERS = {
  Authorization: `Bearer ${TOKEN}`,
  "X-Aegis-Request": "1",
  "Content-Type": "application/json",
};

type Root = { dir: string; env: Record<string, string> };
interface Server { child: ChildProcess; url: string }
interface Resp { status: number; body: string; json: any }

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) {
    try { cleanups.pop()!(); } catch { /* ignore */ }
  }
});

function freshRoot(): Root {
  const dir = mkdtempSync(join(tmpdir(), "aegis-dash-run-create-"));
  // The approved executor is a local fixture: a misrouted Spec call gets a
  // canned question; any other role call fails without reaching a model.
  const fixture = createNativeRoleFixture();
  fixture.respondStructured("spec", { phase: "asking", questions: ["Who is the target user?"] });
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); fixture.cleanup(); });
  registerTestTarget(join(dir, ".aegis"), join(dir, "target"));
  return { dir, env: { AEGIS_ROOT: join(dir, ".aegis"), AEGIS_HMAC_SECRET: SECRET, AEGIS_EXECUTOR: fixture.executable } };
}

/** `aegis project init <name>` with a registered target working directory. */
function initProject(root: Root, name: string): number {
  const target = join(root.dir, `target-${name}`);
  mkdirSync(target);
  return cli(root, ["project", "init", name, "--working-dir", target]).code;
}

function cli(root: Root, args: string[]): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      cwd: root.dir,
      env: { ...process.env, ...root.env },
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { code: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { code: e.status ?? 1, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") };
  }
}

function startDashboard(root: Root, args: string[]): Promise<Server> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_BIN, ...args, "--no-open"], {
      cwd: root.dir,
      env: { ...process.env, ...root.env, AEGIS_DASHBOARD_TOKEN: TOKEN },
      stdio: ["pipe", "pipe", "pipe"],
    });
    cleanups.push(() => child.kill("SIGTERM"));
    const timer = setTimeout(() => reject(new Error("dashboard startup timed out")), 8000);
    let out = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      for (const line of out.split("\n")) {
        try {
          const info = JSON.parse(line);
          if (info.url) { clearTimeout(timer); resolve({ child, url: info.url }); return; }
        } catch { /* not the startup line */ }
      }
    });
    child.on("error", reject);
  });
}

function request(url: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Resp> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: u.hostname, port: Number(u.port), path: u.pathname + u.search, method: opts.method ?? "GET", headers: opts.headers ?? {} }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => {
        let json: unknown = null;
        try { json = JSON.parse(body); } catch { /* non-JSON */ }
        resolve({ status: res.statusCode ?? 0, body, json });
      });
    });
    req.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EPIPE" || err.code === "ECONNRESET") resolve({ status: 413, body: "", json: { error: "payload_too_large" } });
      else reject(err);
    });
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

const create = (server: Server, body: unknown, query = "", headers: Record<string, string> = MUTATION_HEADERS): Promise<Resp> =>
  request(server.url + `/api/runs${query}`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });

/** Every persisted RunRecord under the root, keyed by run id. */
function runFiles(root: Root): Record<string, any> {
  const found: Record<string, any> = {};
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      const p = join(dir, entry);
      if (statSync(p).isDirectory()) walk(p);
      else if (/^run_[^.]+\.json$/.test(entry) && dir.endsWith("runs")) found[entry.slice(0, -5)] = JSON.parse(readFileSync(p, "utf8"));
    }
  };
  walk(join(root.dir, ".aegis"));
  return found;
}

function auditPath(root: Root): string {
  const projects = join(root.dir, ".aegis", "projects");
  const candidates = [join(root.dir, ".aegis", "audit-log.jsonl")];
  if (existsSync(projects)) for (const p of readdirSync(projects)) candidates.push(join(projects, p, "audit-log.jsonl"));
  return candidates.find((c) => existsSync(c)) as string;
}

function auditEvents(root: Root, executionId: string): Array<Record<string, any>> {
  const events: Array<Record<string, any>> = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      const p = join(dir, entry);
      if (statSync(p).isDirectory()) walk(p);
      else if (entry === "audit-log.jsonl") {
        for (const line of readFileSync(p, "utf8").split("\n").filter(Boolean)) {
          const e = JSON.parse(line);
          if (e.execution_id === executionId) events.push(e);
        }
      }
    }
  };
  walk(join(root.dir, ".aegis"));
  return events;
}

async function poll<T>(read: () => Promise<T>, done: (v: T) => boolean, timeoutMs = 15000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await read();
    if (done(v)) return v;
    if (Date.now() > deadline) throw new Error(`poll timed out; last value: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const specView = async (server: Server, executionId: string, query = "") =>
  (await request(server.url + `/api/execution/${executionId}/spec${query}`)).json?.spec;

describe("Dashboard New run (canvas mode)", () => {
  it("creates a run from the goal alone with server-owned ids, project and defaults, and enters spec refinement", async () => {
    const root = freshRoot();
    const server = await startDashboard(root, ["--canvas"]);

    const r = await create(server, { goal: `  ${GOAL}\n`, submission_id: SUB_A });

    expect(r.status, r.body).toBe(201);
    expect(r.json).toMatchObject({ created: true, project: "default", runner: "started" });
    expect(r.json.runId).toMatch(/^run_[0-9a-f-]{36}$/);
    expect(r.json.executionId).toMatch(/^exec_[0-9a-f]{12}$/);
    const runs = runFiles(root);
    expect(Object.keys(runs)).toEqual([r.json.runId]);
    const record = runs[r.json.runId];
    // Exactly the CLI's flagless defaults; the goal as the shared rule admits it.
    expect(record.config).toEqual({ autonomy: "guarded", strategy: "intelligent" });
    expect(record.goal).toBe(GOAL);
    expect(record.project).toBe("default");
    expect(record.executionId).toBe(r.json.executionId);

    // The runtime (not the dashboard) engages the spec gate; nothing is asked of a model yet.
    const view = await poll(() => specView(server, r.json.executionId), (v) => v?.state === "awaiting_first_question");
    expect(view).toMatchObject({ runId: r.json.runId, canRequestFirstQuestion: true });

    // Creating a run approves nothing and writes no governance record.
    const events = auditEvents(root, r.json.executionId).map((e) => e.event);
    expect(events).toContain("SPEC_STARTED");
    for (const e of ["SPEC_CONFIRMED", "SPEC_SKIPPED", "PLAN_CREATED", "SCHEDULE_DECISION", "EXECUTION_STARTED", "SPEC_QUESTION"]) {
      expect(events, e).not.toContain(e);
    }
    const governance = await request(server.url + `/api/execution/${r.json.executionId}/governance`);
    expect(governance.json?.approval ?? null).toBeNull();
    expect(JSON.stringify(governance.json)).not.toMatch(/accepted_by_evaluator|owner_acknowledgement"/);
    for (const dir of ["approvals", "decisions"]) {
      const d = join(root.dir, ".aegis", dir);
      expect(existsSync(d) ? readdirSync(d) : [], dir).toEqual([]);
    }
  }, 40000);

  it("admits one run per submission: concurrent and repeated submissions map to the same run", async () => {
    const root = freshRoot();
    const server = await startDashboard(root, ["--canvas"]);

    const [a, b] = await Promise.all([
      create(server, { goal: GOAL, submission_id: SUB_A }),
      create(server, { goal: GOAL, submission_id: SUB_A }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.json.runId).toBe(b.json.runId);
    expect(a.json.executionId).toBe(b.json.executionId);
    expect([a.json.created, b.json.created].sort()).toEqual([false, true]);

    const again = await create(server, { goal: GOAL, submission_id: SUB_A });
    expect(again.status).toBe(200);
    expect(again.json).toMatchObject({ created: false, runId: a.json.runId });

    // The same submission cannot be reused for a different goal.
    const other = await create(server, { goal: "a different goal", submission_id: SUB_A });
    expect(other.status).toBe(409);
    expect(other.json).toEqual({ error: "RUN_SUBMISSION_CONFLICT" });
    expect(Object.keys(runFiles(root))).toEqual([a.json.runId]);

    // A new submission is a new run.
    const second = await create(server, { goal: GOAL, submission_id: SUB_B });
    expect(second.status).toBe(201);
    expect(second.json.runId).not.toBe(a.json.runId);
    expect(Object.keys(runFiles(root)).sort()).toEqual([a.json.runId, second.json.runId].sort());
  }, 40000);

  it("refuses browser-selected authority, malformed bodies and invalid goals before creating anything", async () => {
    const root = freshRoot();
    const server = await startDashboard(root, ["--canvas"]);
    const good = { goal: GOAL, submission_id: SUB_A };
    const { Authorization: _a, ...noAuth } = MUTATION_HEADERS;
    const { "X-Aegis-Request": _x, ...noMarker } = MUTATION_HEADERS;

    const cases: Array<[string, () => Promise<Resp>, number, string]> = [
      ["no auth", () => create(server, good, "", noAuth), 401, "unauthorized"],
      ["cross origin", () => create(server, good, "", { ...MUTATION_HEADERS, Origin: "https://evil.example" }), 403, "forbidden_cross_origin"],
      ["wrong content type", () => create(server, good, "", { ...MUTATION_HEADERS, "Content-Type": "text/plain" }), 415, "unsupported_media_type"],
      ["no mutation marker", () => create(server, good, "", noMarker), 400, "missing_custom_header"],
      ["invalid json", () => create(server, "{nope"), 400, "invalid_json"],
      ["empty body", () => create(server, ""), 400, "invalid_json"],
      ["array body", () => create(server, [good]), 400, "invalid_run_create_request"],
      ["missing submission", () => create(server, { goal: GOAL }), 400, "invalid_run_create_request"],
      ["missing goal", () => create(server, { submission_id: SUB_A }), 400, "invalid_run_create_request"],
      ["short submission", () => create(server, { goal: GOAL, submission_id: "abc" }), 400, "invalid_run_create_request"],
      ["uppercase submission", () => create(server, { goal: GOAL, submission_id: "A".repeat(32) }), 400, "invalid_run_create_request"],
      ["numeric submission", () => create(server, { goal: GOAL, submission_id: 7 }), 400, "invalid_run_create_request"],
      ...([
        ["run_id", "run_attacker"], ["execution_id", "exec_attacker0"], ["executionId", "exec_attacker0"],
        ["project", "other"], ["root", "/tmp"], ["workspace", "/tmp"], ["workingDirectory", "/tmp"],
        ["autonomy", "full"], ["strategy", "fixed"], ["skipSpec", true], ["specMaxRounds", 10],
        ["providerStrategy", "local-first"], ["provider", "openai"], ["model", "opus"], ["executor", "codex"],
        ["config", { autonomy: "full" }], ["status", "running"], ["requirePlanApproval", false], ["policy", "open"],
      ] as Array<[string, unknown]>).map(([field, value]): [string, () => Promise<Resp>, number, string] =>
        [`browser-selected ${field}`, () => create(server, { ...good, [field]: value }), 400, "invalid_run_create_request"]),
      ["empty goal", () => create(server, { goal: "", submission_id: SUB_A }), 400, "RUN_GOAL_EMPTY"],
      ["whitespace goal", () => create(server, { goal: " \n\t ", submission_id: SUB_A }), 400, "RUN_GOAL_EMPTY"],
      ["NUL goal", () => create(server, { goal: "build\u0000it", submission_id: SUB_A }), 400, "RUN_GOAL_INVALID"],
      ["non-string goal", () => create(server, { goal: ["build"], submission_id: SUB_A }), 400, "RUN_GOAL_INVALID"],
      ["over-limit goal", () => create(server, { goal: "x".repeat(4001), submission_id: SUB_A }), 413, "RUN_GOAL_TOO_LARGE"],
      ["invalid project", () => create(server, good, "?project=..%2Fevil"), 400, "invalid_project"],
      ["unlisted project", () => create(server, good, "?project=nosuchproject"), 404, "project_not_found"],
      ["oversized body", () => create(server, JSON.stringify({ ...good, goal: "x".repeat(1_100_000) })), 413, "payload_too_large"],
    ];
    for (const [label, send, status, error] of cases) {
      const r = await send();
      expect(r.status, `${label}: ${r.body}`).toBe(status);
      expect(r.json?.error, label).toBe(error);
      expect(r.body, label).not.toMatch(/\n\s+at |RunGoalError|run-store|\/Users\/|\/private\//);
    }
    expect(runFiles(root)).toEqual({});
    // An unlisted project name must not have been materialized on disk either.
    expect(existsSync(join(root.dir, ".aegis", "projects", "nosuchproject"))).toBe(false);
  }, 60000);

  it("accepts multiline Unicode goals up to the shared limit, verbatim apart from trimming", async () => {
    const root = freshRoot();
    const server = await startDashboard(root, ["--canvas"]);
    const unicode = "构建一个待办事项 API — with émoji ✅\nand a second line";
    const u = await create(server, { goal: `\n${unicode}  `, submission_id: SUB_A });
    expect(u.status, u.body).toBe(201);
    expect(runFiles(root)[u.json.runId].goal).toBe(unicode);
    const max = await create(server, { goal: "y".repeat(4000), submission_id: SUB_B });
    expect(max.status, max.body).toBe(201);
    expect(runFiles(root)[max.json.runId].goal).toHaveLength(4000);
  }, 40000);

  it("creates in the dashboard's selected listed project only, leaving other runs and projects untouched", async () => {
    const root = freshRoot();
    expect(initProject(root, "alpha")).toBe(0);
    expect(initProject(root, "beta")).toBe(0);
    expect(cli(root, ["project", "switch", "alpha"]).code).toBe(0);
    const existing = [cli(root, ["run", "--goal", "build a widget"]), cli(root, ["run", "--goal", "build a gadget"])]
      .map((r) => { expect(r.code, r.stderr).toBe(0); const run = JSON.parse(r.stdout).run; expect(run.status).toBe("spec_refining"); return run; });
    const server = await startDashboard(root, ["--canvas"]);
    const before = runFiles(root);
    const eventsBefore = existing.map((r) => auditEvents(root, r.executionId).length);

    const inBeta = await create(server, { goal: GOAL, submission_id: SUB_A }, "?project=beta");
    expect(inBeta.status, inBeta.body).toBe(201);
    expect(inBeta.json.project).toBe("beta");
    const after = runFiles(root);
    expect(after[inBeta.json.runId].project).toBe("beta");
    // Nothing else changed: every pre-existing run record is byte-for-byte the same.
    for (const [id, record] of Object.entries(before)) expect(after[id], id).toEqual(record);
    expect(existing.map((r) => auditEvents(root, r.executionId).length)).toEqual(eventsBefore);

    // The same submission id in another project is a separate submission.
    const inDefault = await create(server, { goal: GOAL, submission_id: SUB_A });
    expect(inDefault.status, inDefault.body).toBe(201);
    expect(inDefault.json.project).toBe("alpha");
    expect(runFiles(root)[inDefault.json.runId].project).toBe("alpha");
    expect(inDefault.json.runId).not.toBe(inBeta.json.runId);

    // The new run is visible in its project's run list, and not in the other.
    const betaRuns = (await request(server.url + "/api/runs?project=beta")).json.runs.map((r: any) => r.id);
    expect(betaRuns).toContain(inBeta.json.runId);
    expect(betaRuns).not.toContain(inDefault.json.runId);
    await poll(() => specView(server, inBeta.json.executionId, "?project=beta"), (v) => v?.state === "awaiting_first_question");
  }, 60000);

  it("refuses to create on a project whose audit chain does not verify", async () => {
    const root = freshRoot();
    const seeded = cli(root, ["run", "--goal", "build a widget"]);
    expect(seeded.code, seeded.stderr).toBe(0);
    const server = await startDashboard(root, ["--canvas"]);
    const logPath = auditPath(root);
    const lines = readFileSync(logPath, "utf8").split("\n");
    const i = lines.findIndex((l) => l.includes("SPEC_STARTED"));
    lines[i] = lines[i]!.replace("build a widget", "build a WRONG widget");
    writeFileSync(logPath, lines.join("\n"));
    const before = runFiles(root);

    const r = await create(server, { goal: GOAL, submission_id: SUB_A });
    expect(r.status).toBe(409);
    expect(r.json).toEqual({ error: "AUDIT_CHAIN_INVALID" });
    expect(runFiles(root)).toEqual(before);
  }, 40000);
});

describe("Dashboard New run (detail mode)", () => {
  it("is not available on a server bound to one execution", async () => {
    const root = freshRoot();
    const seeded = JSON.parse(cli(root, ["run", "--goal", "build a widget"]).stdout).run;
    expect(seeded.status).toBe("spec_refining");
    const server = await startDashboard(root, ["--exec", seeded.executionId]);
    const before = runFiles(root);
    const r = await create(server, { goal: GOAL, submission_id: SUB_A });
    expect(r.status).toBe(404);
    expect(r.json).toEqual({ error: "run_creation_requires_canvas_mode" });
    // The mutation boundary still applies first.
    const { Authorization: _a, ...noAuth } = MUTATION_HEADERS;
    expect((await create(server, { goal: GOAL, submission_id: SUB_A }, "", noAuth)).status).toBe(401);
    expect(runFiles(root)).toEqual(before);
  }, 30000);
});

describe("CLI / Dashboard goal and default parity", () => {
  it("records the same goal and configuration from `aegis run --goal` as from New run", async () => {
    const viaCli = freshRoot();
    const viaDashboard = freshRoot();
    const c = cli(viaCli, ["run", "--goal", `  ${GOAL}\n`]);
    expect(c.code, c.stderr).toBe(0);
    expect(JSON.parse(c.stdout).run.status).toBe("spec_refining");
    const server = await startDashboard(viaDashboard, ["--canvas"]);
    const d = await create(server, { goal: `  ${GOAL}\n`, submission_id: SUB_A });
    expect(d.status).toBe(201);
    const cliRun = Object.values(runFiles(viaCli))[0];
    const dashRun = runFiles(viaDashboard)[d.json.runId];
    expect(dashRun.goal).toBe(cliRun.goal);
    expect(dashRun.config).toEqual(cliRun.config);
    expect(dashRun.project).toBe(cliRun.project);
  }, 40000);

  it("refuses the same invalid goals on the CLI before creating a run", () => {
    const root = freshRoot();
    for (const [goal, code] of [["", "RUN_GOAL_EMPTY"], ["   ", "RUN_GOAL_EMPTY"], ["x".repeat(4001), "RUN_GOAL_TOO_LARGE"]]) {
      const r = cli(root, ["run", "--goal", goal as string]);
      expect(r.code, goal as string).not.toBe(0);
      expect(r.stderr).toContain(code as string);
    }
    expect(runFiles(root)).toEqual({});
  });
});

describe("New run uses the canonical run creator and durable admission", () => {
  it("admits through admitGoalRun, which creates only through createRun with defaults and a receipt", () => {
    const server = readFileSync(SERVER_BIN, "utf8");
    const start = server.indexOf("function handleDashboardCreateRun(");
    const end = server.indexOf("\n  function handleListRuns(", start);
    expect(start).toBeGreaterThan(0);
    const handler = server.slice(start, end);
    expect(handler).toContain("admitGoalRun(selection.ctx, { goal: request.goal, submissionId: request.submissionId })");
    expect(handler).toContain("spawnRunner(selection.ctx, run.id, selection.projectParam)");
    // No second creator and no process-memory idempotency in the adapter.
    expect(handler).not.toMatch(/createRun\(|patchRun\(|writeFileSync|new Map|runSubmissions|resolveGate|recordPlanApproval|confirmSpec/);

    const admission = readFileSync(join(ROOT, "src", "run-admission.ts"), "utf8");
    expect(admission.match(/createRun\(/g)).toHaveLength(1);
    expect(admission).toContain("createRun(ctx, null, defaultRunConfig(), goal, {");
    expect(admission).toContain('admission: { source: "dashboard_new_run", submissionId, goalDigest }');
    expect(admission).toContain("findAdmittedRun(ctx, submissionId)");
  });
});

describe("Dashboard New run survives restarts and partial admissions", () => {
  it("answers a retry after a dashboard restart with the same run, and refuses a different goal", async () => {
    const root = freshRoot();
    const first = await startDashboard(root, ["--canvas"]);
    const created = await create(first, { goal: GOAL, submission_id: SUB_A });
    expect(created.status, created.body).toBe(201);
    // The response is lost; the dashboard goes away.
    first.child.kill("SIGTERM");
    await new Promise((r) => first.child.once("exit", r));

    const second = await startDashboard(root, ["--canvas"]);
    const retry = await create(second, { goal: `${GOAL}  `, submission_id: SUB_A });
    expect(retry.status, retry.body).toBe(200);
    expect(retry.json).toMatchObject({ created: false, runId: created.json.runId, executionId: created.json.executionId });
    expect(Object.keys(runFiles(root))).toEqual([created.json.runId]);

    const conflict = await create(second, { goal: "a different goal", submission_id: SUB_A });
    expect(conflict.status).toBe(409);
    expect(conflict.json).toEqual({ error: "RUN_SUBMISSION_CONFLICT" });
    expect(Object.keys(runFiles(root))).toEqual([created.json.runId]);
    // Only one run ever reached the spec gate.
    await poll(() => specView(second, created.json.executionId), (v) => v?.state === "awaiting_first_question");
    expect(auditEvents(root, created.json.executionId).filter((e) => e.event === "SPEC_STARTED")).toHaveLength(1);
  }, 60000);

  it("completes a run left without its execution id on retry and starts its runner, creating nothing new", async () => {
    const root = freshRoot();
    const server = await startDashboard(root, ["--canvas"]);
    // Seed the durable state a failure between the write and the execution-id
    // assignment could leave: an admitted draft with no execution id.
    const runsDir = join(root.dir, ".aegis", "runs");
    const runId = "run_00000000-0000-4000-8000-000000000001";
    mkdirSync(runsDir, { recursive: true });
    const { createHash } = await import("crypto");
    writeFileSync(join(runsDir, `${runId}.json`), JSON.stringify({
      id: runId, project: "default", goal: GOAL, status: "draft", config: { autonomy: "guarded", strategy: "intelligent" },
      createdAt: new Date().toISOString(),
      admission: { source: "dashboard_new_run", submissionId: SUB_A, goalDigest: createHash("sha256").update(GOAL).digest("hex") },
    }));

    const retry = await create(server, { goal: GOAL, submission_id: SUB_A });
    expect(retry.status, retry.body).toBe(200);
    expect(retry.json).toMatchObject({ created: false, runId, runner: "started" });
    expect(retry.json.executionId).toMatch(/^exec_[0-9a-f]{12}$/);
    expect(Object.keys(runFiles(root))).toEqual([runId]);
    await poll(() => specView(server, retry.json.executionId), (v) => v?.state === "awaiting_first_question");

    const again = await create(server, { goal: GOAL, submission_id: SUB_A });
    expect(again.json).toMatchObject({ created: false, runId, executionId: retry.json.executionId, runner: "already_started" });
    expect(Object.keys(runFiles(root))).toEqual([runId]);
  }, 40000);

  it("reports the exact --project a terminal recovery needs", async () => {
    const root = freshRoot();
    expect(initProject(root, "alpha")).toBe(0);
    expect(initProject(root, "beta")).toBe(0);
    expect(cli(root, ["project", "switch", "alpha"]).code).toBe(0);
    const server = await startDashboard(root, ["--canvas"]);
    const beta = await create(server, { goal: GOAL, submission_id: SUB_A }, "?project=beta");
    expect(beta.json).toMatchObject({ project: "beta", projectParam: "beta" });
    const active = await create(server, { goal: GOAL, submission_id: SUB_B });
    expect(active.json).toMatchObject({ project: "alpha", projectParam: null });
    // The reported command resolves the run from a terminal whose active project is alpha.
    const status = cli(root, ["run", beta.json.runId, "--status", "--project", "beta"]);
    expect(status.code, status.stderr).toBe(0);
    expect(JSON.parse(status.stdout).run.id).toBe(beta.json.runId);
  }, 60000);

  it("refuses a retry on a tampered audit chain without answering or repairing", async () => {
    const root = freshRoot();
    const server = await startDashboard(root, ["--canvas"]);
    const created = await create(server, { goal: GOAL, submission_id: SUB_A });
    expect(created.status).toBe(201);
    await poll(() => specView(server, created.json.executionId), (v) => v?.state === "awaiting_first_question");
    const logPath = auditPath(root);
    const lines = readFileSync(logPath, "utf8").split("\n");
    const i = lines.findIndex((l) => l.includes("SPEC_STARTED"));
    lines[i] = lines[i]!.replace(GOAL, "build a WRONG api");
    writeFileSync(logPath, lines.join("\n"));
    const before = runFiles(root);

    for (const submission of [SUB_A, SUB_B]) {
      const r = await create(server, { goal: GOAL, submission_id: submission });
      expect(r.status).toBe(409);
      expect(r.json).toEqual({ error: "AUDIT_CHAIN_INVALID" });
    }
    expect(runFiles(root)).toEqual(before);
  }, 40000);
});
