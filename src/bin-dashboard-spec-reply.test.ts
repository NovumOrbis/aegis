/**
 * Dashboard spec-reply surface:
 *   GET  /api/execution/:id/spec        read-only SpecRefinementView
 *   POST /api/execution/:id/spec-reply  { turn_id, answer? } → submitSpecReply
 *
 * The route is a transport adapter over the same canonical writer the CLI's
 * `aegis spec-reply` uses. These tests drive the real dashboard server against
 * a run created by the real CLI (compiled dist/, built before the suite like
 * the other dashboard process tests). PA-9: the Spec Agent is answered by
 * the test-only native role fixture approved through `AEGIS_EXECUTOR` (a real
 * spawned fixture process, so no model is ever called), and each root
 * registers a target working directory.
 */
import { describe, it, expect, afterEach } from "vitest";
import { ChildProcess, execFileSync, spawn } from "child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import http from "http";
import { withExecutionLock, lifecycleLockPath } from "./execution-lock.js";
import { createNativeRoleFixture, type NativeRoleFixture } from "./test-support/native-role-fixture.js";
import { registerTestTarget } from "./test-support/test-target.js";

const ROOT = process.cwd();
const CLI = join(ROOT, "bin", "aegis.js");
const SERVER_BIN = join(ROOT, "bin", "aegis-dashboard.js");
const SECRET = "dashboard-spec-reply-secret";
const TOKEN = "dashboard-spec-reply-token";

const ASKING = JSON.stringify({ phase: "asking", questions: ["Who is the target user?", "Which storage?"] });
const CONVERGED = JSON.stringify({
  phase: "converged",
  spec: { refinedGoal: "Todo API with CRUD over SQLite", acceptanceCriteria: ["CRUD works"], openQuestions: [] },
});

const MUTATION_HEADERS = {
  Authorization: `Bearer ${TOKEN}`,
  "X-Aegis-Request": "1",
  "Content-Type": "application/json",
};

interface Server { child: ChildProcess; url: string }
interface Resp { status: number; body: string; json: any }

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) {
    try { cleanups.pop()!(); } catch { /* ignore */ }
  }
});

interface Root { dir: string; env: Record<string, string>; fixture: NativeRoleFixture }

function freshRoot(): Root {
  const dir = mkdtempSync(join(tmpdir(), "aegis-dash-spec-reply-"));
  const fixture = createNativeRoleFixture();
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); fixture.cleanup(); });
  registerTestTarget(join(dir, ".aegis"), join(dir, "target"));
  return { dir, fixture, env: { AEGIS_ROOT: join(dir, ".aegis"), AEGIS_HMAC_SECRET: SECRET, AEGIS_EXECUTOR: fixture.executable } };
}

/** The Spec Agent's next answer: a JSON reply, or raw non-JSON text for malformed-output cases. */
function respondSpec(root: Root, stub?: string): void {
  if (stub === undefined) { root.fixture.clear("spec"); return; }
  let value: unknown;
  try { value = JSON.parse(stub); } catch { value = stub; }
  root.fixture.respondStructured("spec", value);
}

function cli(root: Root, args: string[], input = "", stub?: string): { code: number; stdout: string; stderr: string } {
  respondSpec(root, stub);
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

function createRefiningRun(root: Root): { executionId: string; runId: string } {
  const r = cli(root, ["run", "--goal", "build a todo api"]);
  expect(r.code, r.stderr).toBe(0);
  const run = JSON.parse(r.stdout).run;
  expect(run.status).toBe("spec_refining");
  return { executionId: run.executionId, runId: run.id };
}

function startDashboard(root: Root, args: string[], stub?: string): Promise<Server> {
  respondSpec(root, stub);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_BIN, ...args, "--no-open"], {
      cwd: root.dir,
      env: {
        ...process.env,
        ...root.env,
        AEGIS_DASHBOARD_TOKEN: TOKEN,
      },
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
      // An oversized body is refused and the socket destroyed mid-upload.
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

function auditText(root: { dir: string }): string {
  const projects = join(root.dir, ".aegis", "projects");
  const candidates = [join(root.dir, ".aegis", "audit-log.jsonl")];
  if (existsSync(projects)) for (const p of readdirSync(projects)) candidates.push(join(projects, p, "audit-log.jsonl"));
  const found = candidates.find((c) => existsSync(c));
  return found ? readFileSync(found, "utf8") : "";
}

function eventsFor(root: { dir: string }, executionId: string): Array<Record<string, any>> {
  return auditText(root).split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.execution_id === executionId);
}

function specFiles(root: { dir: string }, executionId: string): { state: any; transcript: any[] } {
  const projects = join(root.dir, ".aegis", "projects");
  const dirs = [join(root.dir, ".aegis", "specs")];
  if (existsSync(projects)) for (const p of readdirSync(projects)) dirs.push(join(projects, p, "specs"));
  const specs = dirs.find((d) => existsSync(join(d, `${executionId}.json`))) as string;
  const transcriptPath = join(specs, `${executionId}.transcript.jsonl`);
  return {
    state: JSON.parse(readFileSync(join(specs, `${executionId}.json`), "utf8")),
    transcript: existsSync(transcriptPath)
      ? readFileSync(transcriptPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
      : [],
  };
}

const specPath = (executionId: string, leaf: "spec" | "spec-reply", project?: string) =>
  `/api/execution/${encodeURIComponent(executionId)}/${leaf}${project ? `?project=${encodeURIComponent(project)}` : ""}`;

describe("Dashboard spec reply (canvas mode)", () => {
  it("shows the pending turn, asks the first question, accepts an answer and returns the next question", async () => {
    const root = freshRoot();
    const { executionId, runId } = createRefiningRun(root);
    const server = await startDashboard(root, ["--canvas"], ASKING);

    const opening = await request(server.url + specPath(executionId, "spec"));
    expect(opening.status).toBe(200);
    expect(opening.json.spec.state).toBe("awaiting_first_question");
    expect(opening.json.spec.runId).toBe(runId);

    const first = await post(server, specPath(executionId, "spec-reply"), { turn_id: opening.json.spec.turnId });
    expect(first.status, first.body).toBe(200);
    expect(first.json.accepted.kind).toBe("first_question_request");
    expect(first.json.spec.state).toBe("question_pending");
    expect(first.json.spec.questions).toEqual(["Who is the target user?", "Which storage?"]);

    const shown = await request(server.url + specPath(executionId, "spec"));
    expect(shown.json.spec.turnId).toBe(first.json.spec.turnId);

    const reply = await post(server, specPath(executionId, "spec-reply"), { turn_id: shown.json.spec.turnId, answer: "Busy professionals; SQLite." });
    expect(reply.status, reply.body).toBe(200);
    expect(reply.json.accepted).toEqual({ turnId: shown.json.spec.turnId, kind: "answer", round: 0 });
    expect(reply.json.spec.state).toBe("question_pending");
    expect(reply.json.spec.turnId).not.toBe(shown.json.spec.turnId);
    expect(specFiles(root, executionId).transcript.filter((e) => e.role === "user").map((e) => e.content))
      .toEqual(["Busy professionals; SQLite."]);
  }, 30000);

  it("AEG-004: an answer whose multi-byte characters are split across request chunks is stored unchanged", async () => {
    const root = freshRoot();
    const { executionId } = createRefiningRun(root);
    const server = await startDashboard(root, ["--canvas"], ASKING);
    const opening = await request(server.url + specPath(executionId, "spec"));
    const first = await post(server, specPath(executionId, "spec-reply"), { turn_id: opening.json.spec.turnId });
    expect(first.status, first.body).toBe(200);

    const answer = "你好，München 🌍";
    const bytes = Buffer.from(JSON.stringify({ turn_id: first.json.spec.turnId, answer }), "utf8");
    // Cut inside the first CJK character and inside the emoji: three chunks, two torn characters.
    const cutA = bytes.indexOf(Buffer.from("你", "utf8")) + 1;
    const cutB = bytes.indexOf(Buffer.from("🌍", "utf8")) + 2;
    const u = new URL(server.url + specPath(executionId, "spec-reply"));
    const reply = await new Promise<Resp>((resolve, reject) => {
      const req = http.request({ hostname: u.hostname, port: Number(u.port), path: u.pathname + u.search, method: "POST", headers: { ...MUTATION_HEADERS, "Content-Length": String(bytes.length) } }, (res) => {
        let body = "";
        res.on("data", (c) => { body += c; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body, json: JSON.parse(body) }));
      });
      req.on("error", reject);
      req.setNoDelay(true);
      req.write(bytes.subarray(0, cutA));
      setTimeout(() => { req.write(bytes.subarray(cutA, cutB)); setTimeout(() => req.end(bytes.subarray(cutB)), 150); }, 150);
    });
    expect(reply.status, reply.body).toBe(200);
    expect(specFiles(root, executionId).transcript.filter((e) => e.role === "user").map((e) => e.content)).toEqual([answer]);
  }, 30000);

  it("refuses an answer for a stale question with 409 and advances nothing", async () => {
    const root = freshRoot();
    const { executionId } = createRefiningRun(root);
    const server = await startDashboard(root, ["--canvas"], ASKING);
    const opening = (await request(server.url + specPath(executionId, "spec"))).json.spec.turnId;
    const q1 = (await post(server, specPath(executionId, "spec-reply"), { turn_id: opening })).json.spec.turnId;
    // The state advances elsewhere (the CLI) while the browser still shows Q1.
    const cliReply = cli(root, ["spec-reply", executionId, "--turn", q1], "answered in the terminal\n", ASKING);
    expect(cliReply.code, cliReply.stderr).toBe(0);
    const before = auditText(root);
    const stateBefore = JSON.stringify(specFiles(root, executionId));

    const stale = await post(server, specPath(executionId, "spec-reply"), { turn_id: q1, answer: "meant for Q1" });
    expect(stale.status).toBe(409);
    expect(stale.json).toEqual({ error: "SPEC_TURN_STALE" });
    expect(auditText(root)).toBe(before);
    expect(JSON.stringify(specFiles(root, executionId))).toBe(stateBefore);
  }, 30000);

  it("applies the existing mutation boundary and a strict body schema before any write", async () => {
    const root = freshRoot();
    const { executionId } = createRefiningRun(root);
    const server = await startDashboard(root, ["--canvas"], ASKING);
    const opening = (await request(server.url + specPath(executionId, "spec"))).json.spec.turnId;
    const turn = (await post(server, specPath(executionId, "spec-reply"), { turn_id: opening })).json.spec.turnId;
    const before = auditText(root);
    const path = specPath(executionId, "spec-reply");
    const good = { turn_id: turn, answer: "ok" };
    const { Authorization: _a, ...noAuth } = MUTATION_HEADERS;
    const { "X-Aegis-Request": _x, ...noMarker } = MUTATION_HEADERS;

    const cases: Array<[string, Promise<Resp>, number, string]> = [
      ["no auth", post(server, path, good, noAuth), 401, "unauthorized"],
      ["cross origin", post(server, path, good, { ...MUTATION_HEADERS, Origin: "https://evil.example" }), 403, "forbidden_cross_origin"],
      ["wrong content type", post(server, path, good, { ...MUTATION_HEADERS, "Content-Type": "text/plain" }), 415, "unsupported_media_type"],
      ["no mutation marker", post(server, path, good, noMarker), 400, "missing_custom_header"],
      ["invalid json", post(server, path, "{nope"), 400, "invalid_json"],
      ["array body", post(server, path, [good]), 400, "invalid_spec_reply_request"],
      ["browser-selected state", post(server, path, { ...good, state: "confirmation_ready" }), 400, "invalid_spec_reply_request"],
      ["browser-selected project", post(server, path, { ...good, project: "other" }), 400, "invalid_spec_reply_request"],
      ["browser-selected execution", post(server, path, { ...good, execution_id: "exec_other" }), 400, "invalid_spec_reply_request"],
      ["browser-selected questions", post(server, path, { ...good, questions: ["forged"] }), 400, "invalid_spec_reply_request"],
      ["legacy answers array", post(server, path, { answers: ["ok"] }), 400, "invalid_spec_reply_request"],
      ["non-hex turn", post(server, path, { turn_id: "Q1", answer: "ok" }), 400, "invalid_spec_reply_request"],
      ["non-string answer", post(server, path, { turn_id: turn, answer: 7 }), 400, "invalid_spec_reply_request"],
      ["empty answer", post(server, path, { turn_id: turn, answer: "  " }), 400, "SPEC_ANSWER_EMPTY"],
      ["missing answer", post(server, path, { turn_id: turn }), 400, "SPEC_ANSWER_REQUIRED"],
      ["oversized answer", post(server, path, { turn_id: turn, answer: "x".repeat(4001) }), 413, "SPEC_ANSWER_TOO_LARGE"],
      ["oversized body", post(server, path, JSON.stringify({ turn_id: turn, answer: "x".repeat(1_100_000) })), 413, "payload_too_large"],
      ["malformed execution id", post(server, "/api/execution/bad%20id/spec-reply", good), 400, "invalid_execution_id"],
      ["undecodable execution id", post(server, "/api/execution/%E0%A4%A/spec-reply", good), 400, "invalid_execution_id"],
      ["unknown execution", post(server, specPath("exec_unknown", "spec-reply"), good), 404, "EXECUTION_NOT_FOUND"],
      ["other project", post(server, specPath(executionId, "spec-reply", "other"), good), 404, "EXECUTION_NOT_FOUND"],
      ["invalid project", post(server, specPath(executionId, "spec-reply", "../evil"), good), 400, "invalid_project"],
    ];
    for (const [label, pending, status, error] of cases) {
      const r = await pending;
      expect(r.status, label).toBe(status);
      expect(r.json?.error, label).toBe(error);
      // No stack traces or domain messages leak to the browser.
      expect(r.body, label).not.toMatch(/\n\s+at |SpecReplyError|orchestration-runtime/);
    }
    expect(auditText(root)).toBe(before);
  }, 30000);

  it("enforces the same five-call budget as CLI, including asking-only calls", async () => {
    const root = freshRoot(); const { executionId } = createRefiningRun(root);
    const server = await startDashboard(root, ["--canvas"], ASKING);
    let turn = (await request(server.url + specPath(executionId, "spec"))).json.spec.turnId;
    for (let i = 1; i <= 5; i++) {
      const reply = await post(server, specPath(executionId, "spec-reply"), { turn_id: turn, ...(i > 1 ? { answer: "SQLite" } : {}) });
      expect(reply.status, reply.body).toBe(200);
      expect(reply.json.spec.callsUsed).toBe(i);
      if (i === 5) expect(reply.json.spec.state).toBe("budget_exhausted");
      turn = reply.json.spec.turnId ?? turn;
    }
    const before = auditText(root), files = specFiles(root, executionId);
    const refused = await post(server, specPath(executionId, "spec-reply"), { turn_id: turn, answer: "sixth" });
    expect(refused.status).toBe(409); expect(refused.json.error).toBe("SPEC_BUDGET_EXHAUSTED");
    expect(auditText(root)).toBe(before); expect(specFiles(root, executionId)).toEqual(files);
    expect(eventsFor(root, executionId).filter(e => e.event === "INVOCATION_ADMITTED")).toHaveLength(5);
    expect(eventsFor(root, executionId).map(e => e.event)).not.toContain("SPEC_CONFIRMED");
  }, 30000);

  it("does not disclose malformed model diagnostics through mutation or subsequent reads", async () => {
    const root = freshRoot(); const { executionId, runId } = createRefiningRun(root);
    const markers = ["/Users/private/secret", "C:\\Users\\private\\secret", "sk-test-secret", "Bearer abc123", "ANTHROPIC_API_KEY=sentinel", "at hidden.run"];
    // PA-9: the reply comes through the real executor path, which only admits
    // a structured envelope, so the diagnostics travel inside a
    // contract-violating structured reply rather than as raw non-JSON text.
    const server = await startDashboard(root, ["--canvas"], JSON.stringify({ phase: markers.join("\n"), questions: markers }));
    const turn = (await request(server.url + specPath(executionId, "spec"))).json.spec.turnId;
    const reply = await post(server, specPath(executionId, "spec-reply"), { turn_id: turn });
    expect(reply.status, reply.body).toBe(200);
    expect(reply.json.failure.code).toBe("SPEC_OUTPUT_REJECTED");
    // The marker-laden reply was produced by one spawned fixture process and
    // processed by the server before it was rejected.
    expect(root.fixture.calls()).toEqual(["spec"]);
    const reads = await Promise.all([specPath(executionId, "spec"), `/api/run/${runId}`, "/api/runs"].map(p => request(server.url + p)));
    for (const response of [reply, ...reads]) {
      expect(response.status, response.body).toBe(200);
      for (const marker of markers) expect(response.body).not.toContain(marker);
    }
    expect(reads[0]!.json.spec.failure.code).toBe("SPEC_OUTPUT_REJECTED");
  }, 30000);

  it("HTTP confirmation shares the lifecycle lock and fails closed on malformed state", async () => {
    const root = freshRoot(); root.env.AEGIS_EXECUTION_LOCK_TIMEOUT_MS = "30";
    const { executionId, runId } = createRefiningRun(root);
    expect(cli(root, ["spec-reply", executionId], "", CONVERGED).code).toBe(0);
    const path = join(root.env.AEGIS_ROOT!, "specs", `${executionId}.json`), before = readFileSync(path, "utf8"), audit = auditText(root);
    const server = await startDashboard(root, ["--canvas"], CONVERGED);
    await withExecutionLock(lifecycleLockPath(join(root.env.AEGIS_ROOT!, "runs"), runId), async () => {
      const busy = await post(server, `/api/run/${runId}/spec-confirm`, {});
      expect(busy.status, busy.body).toBe(409); expect(busy.json.error).toBe("SPEC_BUSY");
    });
    expect(readFileSync(path, "utf8")).toBe(before); expect(auditText(root)).toBe(audit);
    writeFileSync(path, "{bad");
    const malformed = await post(server, `/api/run/${runId}/spec-confirm`, {});
    expect(malformed.status, malformed.body).toBe(409); expect(malformed.json.error).toBe("SPEC_STATE_INVALID");
    expect(readFileSync(path, "utf8")).toBe("{bad"); expect(auditText(root)).toBe(audit);
  }, 30000);

  it("no longer serves the unguarded run-scoped spec-reply route", async () => {
    const root = freshRoot();
    const { executionId, runId } = createRefiningRun(root);
    const server = await startDashboard(root, ["--canvas"], ASKING);
    const before = auditText(root);
    const legacy = await post(server, `/api/run/${runId}/spec-reply`, { answers: ["bypass"] });
    expect(legacy.status).toBe(404);
    expect(auditText(root)).toBe(before);
    expect(eventsFor(root, executionId).map((e) => e.event)).not.toContain("SPEC_QUESTION");
  }, 30000);

  it("reaches confirmation_ready without confirming or granting any governance authority", async () => {
    const root = freshRoot();
    const { executionId } = createRefiningRun(root);
    const server = await startDashboard(root, ["--canvas"], CONVERGED);
    const opening = (await request(server.url + specPath(executionId, "spec"))).json.spec.turnId;
    const before = eventsFor(root, executionId).length;

    const done = await post(server, specPath(executionId, "spec-reply"), { turn_id: opening });
    expect(done.status, done.body).toBe(200);
    expect(done.json.spec.state).toBe("confirmation_ready");
    expect(done.json.spec.turnId).toBeNull();
    expect(done.json.spec.refinedSpec.refinedGoal).toBe("Todo API with CRUD over SQLite");

    const added = eventsFor(root, executionId).slice(before).map((e) => e.event);
    expect(added).toEqual(["INVOCATION_ADMITTED", "INVOCATION_SETTLED", "SPEC_REFINED"]);
    const governance = await request(server.url + `/api/execution/${executionId}/governance`);
    expect(governance.status).toBe(200);
    expect(JSON.stringify(governance.json)).not.toMatch(/"approved"|accepted_by_evaluator|owner_acknowledgement"/);

    const after = await post(server, specPath(executionId, "spec-reply"), { turn_id: opening, answer: "more" });
    expect(after.status).toBe(409);
    expect(after.json.error).toBe("SPEC_NO_QUESTION_PENDING");
  }, 30000);
});

describe("Dashboard spec reply (detail mode)", () => {
  it("serves only the execution the server is bound to", async () => {
    const root = freshRoot();
    const { executionId } = createRefiningRun(root);
    const server = await startDashboard(root, ["--exec", executionId], ASKING);
    const view = await request(server.url + specPath(executionId, "spec"));
    expect(view.status).toBe(200);
    const reply = await post(server, specPath(executionId, "spec-reply"), { turn_id: view.json.spec.turnId });
    expect(reply.status, reply.body).toBe(200);
    expect(reply.json.spec.state).toBe("question_pending");

    const other = await post(server, specPath("exec_other", "spec-reply"), { turn_id: reply.json.spec.turnId, answer: "x" });
    expect(other.status).toBe(404);
  }, 30000);
});

describe("CLI / Dashboard parity", () => {
  it("the same replies through either surface persist the same spec result", async () => {
    const viaCli = freshRoot();
    const viaDashboard = freshRoot();
    const a = createRefiningRun(viaCli);
    const b = createRefiningRun(viaDashboard);

    // CLI: ask, then answer.
    const q = JSON.parse(cli(viaCli, ["spec-reply", a.executionId], "", ASKING).stdout);
    const cliDone = JSON.parse(cli(viaCli, ["spec-reply", a.executionId, "--turn", q.turn_id], "  Busy professionals.\n", CONVERGED).stdout);

    // Dashboard: the same two replies.
    const s1 = await startDashboard(viaDashboard, ["--canvas"], ASKING);
    const opening = (await request(s1.url + specPath(b.executionId, "spec"))).json.spec.turnId;
    const dq = (await post(s1, specPath(b.executionId, "spec-reply"), { turn_id: opening })).json.spec;
    s1.child.kill("SIGTERM");
    const s2 = await startDashboard(viaDashboard, ["--canvas"], CONVERGED);
    const dashDone = (await post(s2, specPath(b.executionId, "spec-reply"), { turn_id: dq.turnId, answer: "  Busy professionals.\n" })).json.spec;

    // Same projection.
    expect(dq.questions).toEqual(q.questions);
    expect(dashDone.state).toBe(cliDone.state);
    expect(dashDone.round).toBe(cliDone.round);
    expect(dashDone.refinedSpec).toEqual(cliDone.refined_spec);

    // Same persisted spec state and transcript (modulo the execution id).
    const norm = (x: unknown, id: string) => JSON.parse(JSON.stringify(x).split(id).join("<exec>"));
    const fa = specFiles(viaCli, a.executionId);
    const fb = specFiles(viaDashboard, b.executionId);
    expect(norm(fb.state, b.executionId)).toEqual(norm(fa.state, a.executionId));
    expect(norm(fb.transcript, b.executionId)).toEqual(norm(fa.transcript, a.executionId));

    // Same audit event sequence and dialogue payloads.
    const dialogue = (root: { dir: string }, id: string) => eventsFor(root, id).map((e) => ({
      event: e.event,
      ...(e.event === "SPEC_QUESTION" ? { questions: e.questions, round: e.round } : {}),
      ...(e.event === "SPEC_REFINED" ? { spec_summary: e.spec_summary, open_questions: e.open_questions } : {}),
    }));
    expect(dialogue(viaDashboard, b.executionId)).toEqual(dialogue(viaCli, a.executionId));
  }, 60000);
});
