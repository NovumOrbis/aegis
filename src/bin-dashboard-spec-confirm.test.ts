/**
 * Dashboard spec confirmation + continuation:
 *   POST /api/execution/:id/spec-confirm  { turn_id } → confirmSpecForExecution,
 *                                          then the `aegis run <run_id>` continuation
 *
 * The route is a transport adapter over the one confirmation writer
 * (`confirmSpecForExecution`, shared with `aegis spec-confirm`). The browser
 * sends only the `confirmTurnId` of the converged spec it displayed; the
 * server derives the run, readiness and the continuation. These tests drive
 * the real dashboard server against runs created by the real CLI (compiled
 * dist/). PA-9: the Spec and Plan roles are answered by the test-only native
 * role fixture approved through `AEGIS_EXECUTOR` (a real spawned fixture
 * process, so no model is ever called), and each root registers a target
 * working directory.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- HTTP/audit JSON fixtures are read untyped. */
import { describe, it, expect, afterEach } from "vitest";
import { ChildProcess, execFileSync, spawn } from "child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import http from "http";
import { createNativeRoleFixture, type NativeRoleFixture } from "./test-support/native-role-fixture.js";
import { registerTestTarget } from "./test-support/test-target.js";

const ROOT = process.cwd();
const CLI = join(ROOT, "bin", "aegis.js");
const SERVER_BIN = join(ROOT, "bin", "aegis-dashboard.js");
const SECRET = "dashboard-spec-confirm-secret";
const TOKEN = "dashboard-spec-confirm-token";
const GOAL = "build a todo api";

const ASKING = JSON.stringify({ phase: "asking", questions: ["Who is the target user?"] });
const CONVERGED = JSON.stringify({
  phase: "converged",
  spec: { refinedGoal: "Todo API with CRUD over SQLite", acceptanceCriteria: ["CRUD works"], openQuestions: [] },
});
// The decomposer's plan.goal must equal the run's own goal.
const PLAN = JSON.stringify({
  planVersion: 3,
  goal: GOAL,
  risk_level: "L2",
  nodes: [
    { id: "n1", name: "alpha", description: "first node alpha", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100, required_capabilities: ["fileRead"] },
    { id: "n2", name: "beta", description: "second node beta", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 100, required_capabilities: ["fileRead", "fileWrite"], artifacts: ["package.json"] },
  ],
});
interface RoleStubs { spec?: string; plan?: string }
const STUBS: RoleStubs = { spec: CONVERGED, plan: PLAN };

const MUTATION_HEADERS = {
  Authorization: `Bearer ${TOKEN}`,
  "X-Aegis-Request": "1",
  "Content-Type": "application/json",
};

type Root = { dir: string; env: Record<string, string>; fixture: NativeRoleFixture };
interface Server { child: ChildProcess; url: string }
interface Resp { status: number; body: string; json: any }

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) {
    try { cleanups.pop()!(); } catch { /* ignore */ }
  }
});

function freshRoot(): Root {
  const dir = mkdtempSync(join(tmpdir(), "aegis-dash-spec-confirm-"));
  const fixture = createNativeRoleFixture();
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); fixture.cleanup(); });
  registerTestTarget(join(dir, ".aegis"), join(dir, "target"));
  return { dir, fixture, env: { AEGIS_ROOT: join(dir, ".aegis"), AEGIS_HMAC_SECRET: SECRET, AEGIS_EXECUTOR: fixture.executable } };
}

/** Configure the fixture's next Spec and Plan answers; an absent role has none. */
function respond(root: Root, stubs: RoleStubs): void {
  if (stubs.spec !== undefined) root.fixture.respondStructured("spec", JSON.parse(stubs.spec));
  else root.fixture.clear("spec");
  if (stubs.plan !== undefined) root.fixture.respondStructured("plan", JSON.parse(stubs.plan));
  else root.fixture.clear("plan");
}

function cli(root: Root, args: string[], input = "", stub?: string): { code: number; stdout: string; stderr: string } {
  respond(root, stub !== undefined ? { spec: stub } : {});
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      cwd: root.dir,
      env: { ...process.env, ...root.env },
      encoding: "utf8",
      input,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { code: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { code: e.status ?? 1, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") };
  }
}

/** A run whose Spec Agent has converged: the spec awaits confirmation. */
function convergedRun(root: Root): { executionId: string; runId: string } {
  const r = cli(root, ["run", "--goal", GOAL]);
  expect(r.code, r.stderr).toBe(0);
  const run = JSON.parse(r.stdout).run;
  expect(run.status).toBe("spec_refining");
  const reply = cli(root, ["spec-reply", run.executionId], "", CONVERGED);
  expect(reply.code, reply.stderr).toBe(0);
  expect(JSON.parse(reply.stdout).state).toBe("confirmation_ready");
  return { executionId: run.executionId, runId: run.id };
}

function startDashboard(root: Root, args: string[], stubs: RoleStubs = STUBS): Promise<Server> {
  respond(root, stubs);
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

function post(server: Server, path: string, body: unknown, headers: Record<string, string> = MUTATION_HEADERS): Promise<Resp> {
  return request(server.url + path, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
}

function auditPath(root: Root): string {
  const projects = join(root.dir, ".aegis", "projects");
  const candidates = [join(root.dir, ".aegis", "audit-log.jsonl")];
  if (existsSync(projects)) for (const p of readdirSync(projects)) candidates.push(join(projects, p, "audit-log.jsonl"));
  return candidates.find((c) => existsSync(c)) as string;
}
const auditText = (root: Root) => readFileSync(auditPath(root), "utf8");
function eventsFor(root: Root, executionId: string): Array<Record<string, any>> {
  return auditText(root).split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.execution_id === executionId);
}
function specState(root: Root, executionId: string): string {
  const projects = join(root.dir, ".aegis", "projects");
  const dirs = [join(root.dir, ".aegis", "specs")];
  if (existsSync(projects)) for (const p of readdirSync(projects)) dirs.push(join(projects, p, "specs"));
  return readFileSync(join(dirs.find((d) => existsSync(join(d, `${executionId}.json`))) as string, `${executionId}.json`), "utf8");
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

const specRoute = (executionId: string, leaf: "spec" | "spec-confirm", project?: string) =>
  `/api/execution/${encodeURIComponent(executionId)}/${leaf}${project ? `?project=${encodeURIComponent(project)}` : ""}`;

async function displayed(server: Server, executionId: string): Promise<any> {
  const view = await request(server.url + specRoute(executionId, "spec"));
  expect(view.status, view.body).toBe(200);
  return view.json.spec;
}

const runStatus = async (server: Server, runId: string) => (await request(server.url + `/api/run/${runId}`)).json?.run?.status;

describe("Dashboard spec confirmation (canvas mode)", () => {
  it("confirms the displayed spec and continues to the plan-approval gate without approving anything", async () => {
    const root = freshRoot();
    const { executionId, runId } = convergedRun(root);
    const server = await startDashboard(root, ["--canvas"]);
    const shown = await displayed(server, executionId);
    expect(shown.state).toBe("confirmation_ready");
    expect(shown.confirmTurnId).toMatch(/^[0-9a-f]{64}$/);
    const before = eventsFor(root, executionId).length;

    const confirm = await post(server, specRoute(executionId, "spec-confirm"), { turn_id: shown.confirmTurnId });

    expect(confirm.status, confirm.body).toBe(200);
    expect(confirm.json).toMatchObject({ executionId, runId, status: "spec_confirmed", continuation: "started" });
    expect(confirm.json.specHash).toMatch(/^[0-9a-f]{64}$/);
    expect(confirm.json.spec).toMatchObject({ state: "not_refining", confirmTurnId: null });
    expect(eventsFor(root, executionId).slice(before)[0]?.event).toBe("SPEC_CONFIRMED");

    // The runtime, not the dashboard, decides what follows: decomposition,
    // then a pending plan-approval gate that nobody has decided.
    await poll(() => runStatus(server, runId), (s) => s === "waiting_for_approval" || s === "failed");
    expect(await runStatus(server, runId)).toBe("waiting_for_approval");
    const events = eventsFor(root, executionId).map((e) => e.event);
    expect(events.filter((e) => e === "SPEC_CONFIRMED")).toHaveLength(1);
    expect(events).toContain("PLAN_CREATED");
    expect(events).not.toContain("EXECUTION_STARTED");
    expect(eventsFor(root, executionId).filter((e) => e.event === "SCHEDULE_DECISION" && e.outcome === "approved")).toEqual([]);
    const approvals = join(root.dir, ".aegis", "approvals");
    expect(existsSync(approvals) ? readdirSync(approvals).filter((f) => f.includes(executionId)) : []).toEqual([]);
    const governance = await request(server.url + `/api/execution/${executionId}/governance`);
    expect(JSON.stringify(governance.json)).not.toMatch(/accepted_by_evaluator|owner_acknowledgement"/);
  }, 40000);

  it("refuses a question that is still pending as not ready, writing nothing", async () => {
    const root = freshRoot();
    const r = cli(root, ["run", "--goal", GOAL]);
    const run = JSON.parse(r.stdout).run;
    expect(cli(root, ["spec-reply", run.executionId], "", ASKING).code).toBe(0);
    const server = await startDashboard(root, ["--canvas"]);
    const shown = await displayed(server, run.executionId);
    expect(shown).toMatchObject({ state: "question_pending", confirmTurnId: null });
    const audit = auditText(root);

    const refused = await post(server, specRoute(run.executionId, "spec-confirm"), { turn_id: shown.turnId });
    expect(refused.status).toBe(409);
    expect(refused.json).toEqual({ error: "SPEC_CONFIRM_NOT_READY" });
    expect(auditText(root)).toBe(audit);
    expect(await runStatus(server, run.id)).toBe("spec_refining");
  }, 30000);

  it("refuses a stale turn and a spec already confirmed in the terminal, writing nothing and starting no continuation", async () => {
    const root = freshRoot();
    const { executionId, runId } = convergedRun(root);
    const server = await startDashboard(root, ["--canvas"]);
    const shown = await displayed(server, executionId);
    const audit = auditText(root), state = specState(root, executionId);

    const stale = await post(server, specRoute(executionId, "spec-confirm"), { turn_id: "0".repeat(64) });
    expect(stale.status).toBe(409);
    expect(stale.json).toEqual({ error: "SPEC_TURN_STALE" });
    expect(auditText(root)).toBe(audit);
    expect(specState(root, executionId)).toBe(state);

    // Confirmed from the other surface while the browser still shows the spec.
    const viaCli = cli(root, ["spec-confirm", executionId]);
    expect(viaCli.code, viaCli.stderr).toBe(0);
    const afterCli = auditText(root);
    const late = await post(server, specRoute(executionId, "spec-confirm"), { turn_id: shown.confirmTurnId });
    expect(late.status).toBe(409);
    expect(late.json).toEqual({ error: "SPEC_NOT_REFINING" });
    await new Promise((r) => setTimeout(r, 800));
    expect(auditText(root)).toBe(afterCli);
    // No dashboard continuation was spawned: the run waits for `aegis run`.
    expect(await runStatus(server, runId)).toBe("spec_confirmed");
  }, 30000);

  it("serializes a double click: one confirmation, one continuation", async () => {
    const root = freshRoot();
    const { executionId, runId } = convergedRun(root);
    const server = await startDashboard(root, ["--canvas"]);
    const shown = await displayed(server, executionId);

    const [a, b] = await Promise.all([
      post(server, specRoute(executionId, "spec-confirm"), { turn_id: shown.confirmTurnId }),
      post(server, specRoute(executionId, "spec-confirm"), { turn_id: shown.confirmTurnId }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);
    const loser = a.status === 409 ? a : b;
    expect(["SPEC_NOT_REFINING", "SPEC_BUSY"]).toContain(loser.json.error);

    await poll(() => runStatus(server, runId), (s) => s === "waiting_for_approval" || s === "failed");
    await new Promise((r) => setTimeout(r, 500));
    const events = eventsFor(root, executionId).map((e) => e.event);
    expect(events.filter((e) => e === "SPEC_CONFIRMED")).toHaveLength(1);
    expect(events.filter((e) => e === "PLAN_CREATED")).toHaveLength(1);
  }, 40000);

  it("applies the mutation boundary and a strict body schema before any write", async () => {
    const root = freshRoot();
    const { executionId } = convergedRun(root);
    const server = await startDashboard(root, ["--canvas"]);
    const turn = (await displayed(server, executionId)).confirmTurnId;
    const audit = auditText(root), state = specState(root, executionId);
    const path = specRoute(executionId, "spec-confirm");
    const good = { turn_id: turn };
    const { Authorization: _a, ...noAuth } = MUTATION_HEADERS;
    const { "X-Aegis-Request": _x, ...noMarker } = MUTATION_HEADERS;

    const cases: Array<[string, () => Promise<Resp>, number, string]> = [
      ["no auth", () => post(server, path, good, noAuth), 401, "unauthorized"],
      ["cross origin", () => post(server, path, good, { ...MUTATION_HEADERS, Origin: "https://evil.example" }), 403, "forbidden_cross_origin"],
      ["wrong content type", () => post(server, path, good, { ...MUTATION_HEADERS, "Content-Type": "text/plain" }), 415, "unsupported_media_type"],
      ["no mutation marker", () => post(server, path, good, noMarker), 400, "missing_custom_header"],
      ["invalid json", () => post(server, path, "{nope"), 400, "invalid_json"],
      ["empty body", () => post(server, path, ""), 400, "invalid_json"],
      ["array body", () => post(server, path, [good]), 400, "invalid_spec_confirm_request"],
      ["missing turn", () => post(server, path, {}), 400, "invalid_spec_confirm_request"],
      ["non-hex turn", () => post(server, path, { turn_id: "Q1" }), 400, "invalid_spec_confirm_request"],
      ["numeric turn", () => post(server, path, { turn_id: 7 }), 400, "invalid_spec_confirm_request"],
      ["browser-selected state", () => post(server, path, { ...good, state: "confirmation_ready" }), 400, "invalid_spec_confirm_request"],
      ["browser-selected run", () => post(server, path, { ...good, run_id: "run_other" }), 400, "invalid_spec_confirm_request"],
      ["browser-selected execution", () => post(server, path, { ...good, execution_id: "exec_other" }), 400, "invalid_spec_confirm_request"],
      ["browser-selected project", () => post(server, path, { ...good, project: "other" }), 400, "invalid_spec_confirm_request"],
      ["browser-selected hash", () => post(server, path, { ...good, specHash: "f".repeat(64) }), 400, "invalid_spec_confirm_request"],
      ["browser-selected continuation", () => post(server, path, { ...good, continue: false }), 400, "invalid_spec_confirm_request"],
      ["answer on confirm", () => post(server, path, { ...good, answer: "and also..." }), 400, "invalid_spec_confirm_request"],
      ["malformed execution id", () => post(server, "/api/execution/bad%20id/spec-confirm", good), 400, "invalid_execution_id"],
      ["undecodable execution id", () => post(server, "/api/execution/%E0%A4%A/spec-confirm", good), 400, "invalid_execution_id"],
      ["unknown execution", () => post(server, specRoute("exec_unknown", "spec-confirm"), good), 404, "EXECUTION_NOT_FOUND"],
      ["other project", () => post(server, specRoute(executionId, "spec-confirm", "other"), good), 404, "EXECUTION_NOT_FOUND"],
      ["invalid project", () => post(server, specRoute(executionId, "spec-confirm", "../evil"), good), 400, "invalid_project"],
      ["oversized body", () => post(server, path, JSON.stringify({ turn_id: turn, pad: "x".repeat(1_100_000) })), 413, "payload_too_large"],
    ];
    for (const [label, send, status, error] of cases) {
      const r = await send();
      expect(r.status, `${label}: ${r.body}`).toBe(status);
      expect(r.json?.error, label).toBe(error);
      expect(r.body, label).not.toMatch(/\n\s+at |SpecReplyError|orchestration-runtime|\/Users\//);
    }
    expect(auditText(root)).toBe(audit);
    expect(specState(root, executionId)).toBe(state);
    // A read of the same path is never a confirmation.
    const read = await request(server.url + path);
    expect(read.status).not.toBe(200);
    expect(auditText(root)).toBe(audit);
  }, 60000);

  it("fails closed on a tampered audit chain without leaking diagnostics", async () => {
    const root = freshRoot();
    const { executionId } = convergedRun(root);
    const server = await startDashboard(root, ["--canvas"]);
    const turn = (await displayed(server, executionId)).confirmTurnId;
    const lines = auditText(root).split("\n");
    const i = lines.findIndex((l) => l.includes("SPEC_STARTED"));
    lines[i] = lines[i]!.replace(GOAL, "build a WRONG api");
    writeFileSync(auditPath(root), lines.join("\n"));
    const tampered = auditText(root);

    const refused = await post(server, specRoute(executionId, "spec-confirm"), { turn_id: turn });
    expect(refused.status).toBe(409);
    expect(refused.json).toEqual({ error: "AUDIT_CHAIN_INVALID" });
    expect(auditText(root)).toBe(tampered);
  }, 30000);
});

describe("Dashboard spec confirmation (detail mode)", () => {
  it("confirms only the execution the server is bound to", async () => {
    const root = freshRoot();
    const a = convergedRun(root);
    const b = convergedRun(root);
    const server = await startDashboard(root, ["--exec", a.executionId], { spec: CONVERGED });
    const shownB = JSON.parse(cli(root, ["spec-reply", b.executionId, "--show"]).stdout);
    expect(shownB.state).toBe("confirmation_ready");
    const auditBefore = auditText(root);

    // Another execution in the same project is not reachable from this server.
    const other = await post(server, specRoute(b.executionId, "spec-confirm"), { turn_id: "a".repeat(64) });
    expect(other.status).toBe(404);
    expect(auditText(root)).toBe(auditBefore);

    // A's turn cannot confirm B, and B's turn cannot confirm A.
    const shownA = await displayed(server, a.executionId);
    expect(shownA.confirmTurnId).not.toBe(shownB.turn_id);
    const ok = await post(server, specRoute(a.executionId, "spec-confirm"), { turn_id: shownA.confirmTurnId });
    expect(ok.status, ok.body).toBe(200);
    expect(ok.json).toMatchObject({ runId: a.runId, status: "spec_confirmed", continuation: "started" });
    expect(eventsFor(root, b.executionId).map((e) => e.event)).not.toContain("SPEC_CONFIRMED");
  }, 40000);
});

describe("run-scoped POST /api/run/:id/spec-confirm", () => {
  it("shares the writer: strict body, optional turn binding, same refusals", async () => {
    const root = freshRoot();
    const { executionId, runId } = convergedRun(root);
    const server = await startDashboard(root, ["--canvas"]);
    const turn = (await displayed(server, executionId)).confirmTurnId;
    const audit = auditText(root);
    const path = `/api/run/${runId}/spec-confirm`;

    for (const [label, body, status, error] of [
      ["extra field", { turn_id: turn, state: "confirmation_ready" }, 400, "invalid_spec_confirm_request"],
      ["array", [turn], 400, "invalid_spec_confirm_request"],
      ["malformed turn", { turn_id: "Q1" }, 400, "SPEC_TURN_INVALID"],
      ["stale turn", { turn_id: "0".repeat(64) }, 409, "SPEC_TURN_STALE"],
    ] as Array<[string, unknown, number, string]>) {
      const r = await post(server, path, body);
      expect(r.status, `${label}: ${r.body}`).toBe(status);
      expect(r.json.error, label).toBe(error);
    }
    expect(auditText(root)).toBe(audit);

    const ok = await post(server, path, { turn_id: turn });
    expect(ok.status, ok.body).toBe(200);
    expect(ok.json).toMatchObject({ run_id: runId, status: "spec_confirmed", continuation: "started" });
  }, 40000);
});

describe("CLI / Dashboard confirmation parity", () => {
  it("both surfaces write the same SPEC_CONFIRMED record through the same writer", async () => {
    const viaCli = freshRoot();
    const viaDashboard = freshRoot();
    const a = convergedRun(viaCli);
    const b = convergedRun(viaDashboard);

    expect(cli(viaCli, ["spec-confirm", a.executionId]).code).toBe(0);
    const server = await startDashboard(viaDashboard, ["--canvas"], { spec: CONVERGED });
    const turn = (await displayed(server, b.executionId)).confirmTurnId;
    expect((await post(server, specRoute(b.executionId, "spec-confirm"), { turn_id: turn })).status).toBe(200);

    const record = (root: Root, id: string) => {
      const e = eventsFor(root, id).find((x) => x.event === "SPEC_CONFIRMED")!;
      return { keys: Object.keys(e).sort(), spec: { ...e.spec, specHash: undefined, confirmedAt: undefined }, rounds: e.rounds };
    };
    const norm = (x: unknown, id: string) => JSON.parse(JSON.stringify(x).split(id).join("<exec>"));
    expect(norm(record(viaDashboard, b.executionId), b.executionId)).toEqual(norm(record(viaCli, a.executionId), a.executionId));
  }, 40000);
});
