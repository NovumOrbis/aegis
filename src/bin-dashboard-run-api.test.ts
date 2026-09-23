/**
 * Phase 4 (v0.4.1) integration tests for the dashboard's run-lifecycle API:
 *   POST /api/run                       (create + spawn)
 *   GET  /api/runs                       (list)
 *   GET  /api/run/:id                    (state)
 *   POST /api/run/:id/cancel             (cooperative cancellation request)
 *   POST /api/execution/:id/spec-reply   (answer spec questions; shared with `aegis spec-reply`)
 *   POST /api/run/:id/spec-confirm       (explicit confirm, never automatic)
 *   GET  /api/run/:id/stream             (SSE)
 *
 * Each test spawns the real dashboard server (canvas or detail mode) against
 * a fresh `AEGIS_ROOT`, so `resolveProject`/`createRun`/etc. operate on a real
 * (if empty) project tree, mirroring bin-dashboard-checkpoints.test.ts.
 *
 * `POST /api/run` and a converged `spec-confirm` each spawn a real
 * `node bin/aegis.js run <run_id> --project <name>` grandchild. Without
 * ANTHROPIC_API_KEY that grandchild fails fast inside decompose (by design,
 * see decomposer.ts) — fine, since these tests only assert on the
 * dashboard's own immediate HTTP contract, not on a full run completing.
 * Tests that exercise the spec Q&A round-trip set ANTHROPIC_API_KEY to a
 * dummy value and load `bin-dashboard-run-api.fetch-stub.cjs` via
 * NODE_OPTIONS, which intercepts the spec agent's network call.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, execFileSync, spawn } from "child_process";
import { AuditLog } from "./audit-log.js";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const FETCH_STUB = join(__dirname, "bin-dashboard-run-api.fetch-stub.cjs");
const STARTUP_TIMEOUT_MS = 8000;
const HMAC_SECRET = "run-api-test-secret";
const RUN_API_TOKEN = "run-api-test-dashboard-token";

interface ServerHandle {
  child: ChildProcess;
  url: string;
  port: number;
  tmpDir: string;
}

function processLinesForParent(parentPid: number | undefined): string[] {
  if (parentPid === undefined) return [];
  const out = execFileSync("ps", ["-axo", "ppid,pid,command"], { encoding: "utf8" });
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith(`${parentPid} `));
}

function writeProjectAudit(tmpDir: string, project: string, execId: string): void {
  const root = join(tmpDir, ".aegis", "projects", project);
  mkdirSync(root, { recursive: true });
  const audit = new AuditLog(join(root, "audit-log.jsonl"), HMAC_SECRET);
  audit.append("PLAN_CREATED", execId, { goal: `goal for ${project}`, risk_level: "L1" });
}

function spawnDashboard(mode: "canvas" | "detail", extraEnv: Record<string, string> = {}): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-runapi-test-"));
    const aegisRoot = join(tmpDir, ".aegis");
    mkdirSync(aegisRoot, { recursive: true });
    writeFileSync(join(aegisRoot, "keyfile"), HMAC_SECRET, { mode: 0o600 });

    const args =
      mode === "canvas"
        ? ["--canvas", "--no-open"]
        : ["--exec", "exec_placeholder", "--no-open"];

    const child = spawn(process.execPath, [SERVER_BIN, ...args], {
      cwd: tmpDir,
      env: {
        ...process.env,
        AEGIS_ROOT: aegisRoot,
        AEGIS_HMAC_SECRET: HMAC_SECRET,
        AEGIS_DASHBOARD_TOKEN: RUN_API_TOKEN,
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
            resolve({ child, url: info.url, port: info.port, tmpDir });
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
  options: { method?: string; body?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; body: string; json: unknown }> {
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const http = require("http") as typeof import("http");
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: parsed.pathname + parsed.search,
        method: options.method ?? "GET",
        headers: { "Content-Type": "application/json", ...options.headers },
      },
      (res) => {
        let body = "";
        res.on("data", (c) => {
          body += c;
        });
        res.on("end", () => {
          let json: unknown = null;
          try {
            json = JSON.parse(body);
          } catch {
            /* non-JSON */
          }
          resolve({ status: res.statusCode ?? 0, body, json });
        });
      }
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

/** Collects SSE frames from `path` until `stopType` is seen or `timeoutMs` elapses. */
function sseCollect(
  baseUrl: string,
  path: string,
  stopType: string,
  timeoutMs = 4000
): Promise<Array<Record<string, unknown>>> {
  const parsed = new URL(baseUrl);
  const http = require("http") as typeof import("http");
  return new Promise((resolve, reject) => {
    const messages: Array<Record<string, unknown>> = [];
    const req = http.request(
      { hostname: parsed.hostname, port: Number(parsed.port), path, method: "GET" },
      (res) => {
        let buf = "";
        const timer = setTimeout(() => {
          req.destroy();
          resolve(messages);
        }, timeoutMs);
        res.on("data", (chunk: Buffer) => {
          buf += chunk.toString();
          const frames = buf.split("\n\n");
          buf = frames.pop() ?? "";
          for (const frame of frames) {
            const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
            if (!dataLine) continue;
            try {
              const msg = JSON.parse(dataLine.slice("data: ".length));
              messages.push(msg);
              if (msg.type === stopType) {
                clearTimeout(timer);
                req.destroy();
                resolve(messages);
              }
            } catch {
              /* ignore */
            }
          }
        });
        res.on("end", () => {
          clearTimeout(timer);
          resolve(messages);
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

function sseCollectWithStatus(
  baseUrl: string,
  path: string,
  stopType: string,
  timeoutMs = 2500
): Promise<{ status: number; messages: Array<Record<string, unknown>> }> {
  const parsed = new URL(baseUrl);
  const http = require("http") as typeof import("http");
  return new Promise((resolve, reject) => {
    const messages: Array<Record<string, unknown>> = [];
    let status = 0;
    let settled = false;
    const finish = (timer?: NodeJS.Timeout) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ status, messages });
    };
    const req = http.request(
      { hostname: parsed.hostname, port: Number(parsed.port), path, method: "GET" },
      (res) => {
        status = res.statusCode ?? 0;
        let buf = "";
        const timer = setTimeout(() => {
          req.destroy();
          finish();
        }, timeoutMs);
        res.on("data", (chunk: Buffer) => {
          buf += chunk.toString();
          const frames = buf.split("\n\n");
          buf = frames.pop() ?? "";
          for (const frame of frames) {
            const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
            if (!dataLine) continue;
            try {
              const msg = JSON.parse(dataLine.slice("data: ".length));
              messages.push(msg);
              if (msg.type === stopType) {
                finish(timer);
                req.destroy();
              }
            } catch {
              /* ignore */
            }
          }
        });
        res.on("end", () => {
          finish(timer);
        });
        res.on("error", (err: NodeJS.ErrnoException) => {
          if (err.code === "ECONNRESET") finish(timer);
          else reject(err);
        });
      }
    );
    req.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ECONNRESET") finish();
      else reject(err);
    });
    req.end();
  });
}

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 40, gapMs = 150): Promise<T> {
  let last = await fn();
  for (let i = 0; i < tries && !ok(last); i++) {
    await new Promise((r) => setTimeout(r, gapMs));
    last = await fn();
  }
  return last;
}

const PROJECT = "runapi_test_project";

const MUTATION = { "Authorization": `Bearer ${RUN_API_TOKEN}`, "X-Aegis-Request": "1" };

/** The run's execution id plus its current server-derived spec turn. */
async function specTurn(baseUrl: string, runId: string): Promise<{ executionId: string; spec: Record<string, any> }> {
  // The spawned `aegis run` child assigns the execution id.
  const state = await poll(
    async () => (await httpRequest(baseUrl + `/api/run/${runId}?project=${PROJECT}`)).json as Record<string, any>,
    (s) => typeof s?.run?.executionId === "string"
  );
  const executionId = state.run.executionId as string;
  const view = await httpRequest(baseUrl + `/api/execution/${executionId}/spec?project=${PROJECT}`);
  return { executionId, spec: (view.json as Record<string, any>).spec };
}

describe("aegis-dashboard run-lifecycle API (Phase 4, v0.4.1)", () => {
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

  // ── create / list / get ────────────────────────────────────────────────

  it("1. POST /api/run creates a run, returns run_id + status, and spawns exactly one child process", async () => {
    server = await spawnDashboard("canvas");
    const resp = await httpRequest(server.url + "/api/run", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RUN_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ goal: "fix the typo in the title", project: PROJECT, skipSpec: true }),
    });
    expect(resp.status).toBe(201);
    const json = resp.json as Record<string, unknown>;
    expect(typeof json.run_id).toBe("string");
    expect(json.status).toBe("draft");

    const aegisRunLines = processLinesForParent(server.child.pid).filter((l) => l.includes("aegis.js") && l.includes("run"));
    expect(aegisRunLines).toHaveLength(1);
  });

  it("2. GET /api/runs lists the created run for its project", async () => {
    server = await spawnDashboard("canvas");
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RUN_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ goal: "fix the typo in the title", project: PROJECT, skipSpec: true }),
    });
    const runId = (create.json as Record<string, unknown>).run_id as string;

    const resp = await httpRequest(server.url + `/api/runs?project=${PROJECT}`);
    expect(resp.status).toBe(200);
    const runs = (resp.json as Record<string, unknown>).runs as Array<Record<string, unknown>>;
    expect(runs.some((r) => r.id === runId)).toBe(true);
    expect((resp.json as Record<string, unknown>).project).toBe(PROJECT);
    expect(runs.find((r) => r.id === runId)?.project).toBe(PROJECT);
  });

  it("3. GET /api/run/:id returns run + graph + nodes for a freshly created run", async () => {
    server = await spawnDashboard("canvas");
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RUN_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ goal: "fix the typo in the title", project: PROJECT, skipSpec: true }),
    });
    const runId = (create.json as Record<string, unknown>).run_id as string;

    const resp = await httpRequest(server.url + `/api/run/${runId}?project=${PROJECT}`);
    expect(resp.status).toBe(200);
    const json = resp.json as Record<string, unknown>;
    const run = json.run as Record<string, unknown>;
    expect(run.id).toBe(runId);
    expect(json.project).toBe(PROJECT);
    expect(json.nodes).toEqual({});
  });

  it("3b. GET /api/run/:id returns 404 when the run is requested under the wrong project", async () => {
    server = await spawnDashboard("canvas");
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RUN_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ goal: "fix the typo in the title", project: PROJECT, skipSpec: true }),
    });
    const runId = (create.json as Record<string, unknown>).run_id as string;

    const resp = await httpRequest(server.url + `/api/run/${runId}?project=other_project`);
    expect(resp.status).toBe(404);
    expect((resp.json as Record<string, unknown>).error).toBe("run_not_found");
  });

  it("4. GET /api/run/:id returns 404 for an unknown run id", async () => {
    server = await spawnDashboard("canvas");
    const resp = await httpRequest(server.url + `/api/run/run_does_not_exist?project=${PROJECT}`);
    expect(resp.status).toBe(404);
    expect((resp.json as Record<string, unknown>).error).toBe("run_not_found");
  });

  it("4b. project query/body values are validated before path resolution", async () => {
    server = await spawnDashboard("canvas");
    for (const project of ["../evil", "a/b", "", "a..b", ".hidden"]) {
      const resp = await httpRequest(server.url + `/api/runs?project=${encodeURIComponent(project)}`);
      expect(resp.status).toBe(400);
      expect((resp.json as Record<string, unknown>).error).toBe("invalid_project");
    }

    const bodyResp = await httpRequest(server.url + "/api/run", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RUN_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ goal: "x", project: "../evil", skipSpec: true }),
    });
    expect(bodyResp.status).toBe(400);
    expect((bodyResp.json as Record<string, unknown>).error).toBe("invalid_project");

    const valid = await httpRequest(server.url + "/api/runs?project=Valid_1.name-ok");
    expect(valid.status).toBe(200);
    expect((valid.json as Record<string, unknown>).project).toBe("Valid_1.name-ok");
  });

  // ── cancel ──────────────────────────────────────────────────────────────

  it("5. POST /api/run/:id/cancel requests cooperative cancellation through G2", async () => {
    server = await spawnDashboard("canvas");
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RUN_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ goal: "fix the typo in the title", project: PROJECT, skipSpec: true }),
    });
    const runId = (create.json as Record<string, unknown>).run_id as string;
    const state = await httpRequest(server.url + `/api/run/${runId}?project=${PROJECT}`);
    const executionId = ((state.json as Record<string, any>).run as Record<string, unknown>).executionId as string;

    const resp = await httpRequest(server.url + `/api/run/${runId}/cancel?project=${PROJECT}`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${RUN_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ executionId }),
    });
    expect(resp.status).toBe(200);
    const json = resp.json as Record<string, unknown>;
    expect(json.run_id).toBe(runId);
    expect(json.status).toBe("cancelled");
  });

  it("5b. POST /api/run/:id/cancel rejects an execution binding mismatch", async () => {
    server = await spawnDashboard("canvas");
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RUN_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ goal: "fix the typo in the title", project: PROJECT, skipSpec: true }),
    });
    const runId = (create.json as Record<string, unknown>).run_id as string;
    const state = await httpRequest(server.url + `/api/run/${runId}?project=${PROJECT}`);
    const executionId = ((state.json as Record<string, any>).run as Record<string, unknown>).executionId as string;

    const resp = await httpRequest(server.url + `/api/run/${runId}/cancel?project=${PROJECT}`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${RUN_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ executionId: `${executionId}_stale` }),
    });
    expect(resp.status).toBe(409);
    expect((resp.json as Record<string, unknown>).error).toBe("execution_mismatch");
  });

  it("6. POST /api/run/:id/cancel returns 404 for an unknown run id", async () => {
    server = await spawnDashboard("canvas");
    const resp = await httpRequest(server.url + `/api/run/run_does_not_exist/cancel?project=${PROJECT}`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${RUN_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: "{}",
    });
    expect(resp.status).toBe(404);
    expect((resp.json as Record<string, unknown>).error).toBe("run_not_found");
  });

  // ── spec gate ───────────────────────────────────────────────────────────

  it("7. POST /api/run with a vague goal puts the run into spec_refining (no LLM call needed)", async () => {
    server = await spawnDashboard("canvas");
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RUN_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ goal: "build a todo api", project: PROJECT }),
    });
    expect(create.status).toBe(201);
    const runId = (create.json as Record<string, unknown>).run_id as string;

    const state = await poll(
      async () => (await httpRequest(server!.url + `/api/run/${runId}?project=${PROJECT}`)).json as Record<string, any>,
      (s) => s?.run?.status === "spec_refining"
    );
    expect(state.run.status).toBe("spec_refining");
  });

  it("8. POST /api/run/:id/spec-confirm is rejected (409) before the spec has converged", async () => {
    server = await spawnDashboard("canvas");
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RUN_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ goal: "build a todo api", project: PROJECT }),
    });
    const runId = (create.json as Record<string, unknown>).run_id as string;
    await poll(
      async () => (await httpRequest(server!.url + `/api/run/${runId}?project=${PROJECT}`)).json as Record<string, any>,
      (s) => s?.run?.status === "spec_refining"
    );

    const resp = await httpRequest(server.url + `/api/run/${runId}/spec-confirm?project=${PROJECT}`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${RUN_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: "{}",
    });
    expect(resp.status).toBe(409);
    expect((resp.json as Record<string, unknown>).error).toBe("SPEC_CONFIRM_NOT_READY");
  });

  it("9. POST /api/execution/:id/spec-reply is rejected (409) when the run is not in spec_refining", async () => {
    server = await spawnDashboard("canvas");
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RUN_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ goal: "fix the typo in the title", project: PROJECT, skipSpec: true }),
    });
    const runId = (create.json as Record<string, unknown>).run_id as string;
    const { executionId } = await specTurn(server.url, runId);

    const resp = await httpRequest(server.url + `/api/execution/${executionId}/spec-reply?project=${PROJECT}`, {
      method: "POST",
      headers: MUTATION,
      body: JSON.stringify({ turn_id: "0".repeat(64), answer: "n/a" }),
    });
    expect(resp.status).toBe(409);
    expect((resp.json as Record<string, unknown>).error).toBe("SPEC_NOT_REFINING");
  });

  it("10. POST /api/execution/:id/spec-reply answers a question and stays spec_refining while the model still asks", async () => {
    server = await spawnDashboard("canvas", {
      ANTHROPIC_API_KEY: "test-key",
      NODE_OPTIONS: `--require ${FETCH_STUB}`,
      AEGIS_TEST_SPEC_STUB: JSON.stringify({ phase: "asking", questions: ["Who is the target user?"] }),
    });
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RUN_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ goal: "build a todo api", project: PROJECT }),
    });
    const runId = (create.json as Record<string, unknown>).run_id as string;
    await poll(
      async () => (await httpRequest(server!.url + `/api/run/${runId}?project=${PROJECT}`)).json as Record<string, any>,
      (s) => s?.run?.status === "spec_refining"
    );

    const opening = await specTurn(server.url, runId);
    expect(opening.spec.state).toBe("awaiting_first_question");
    const replyUrl = server.url + `/api/execution/${opening.executionId}/spec-reply?project=${PROJECT}`;
    const first = await httpRequest(replyUrl, {
      method: "POST",
      headers: MUTATION,
      body: JSON.stringify({ turn_id: opening.spec.turnId }),
    });
    expect(first.status).toBe(200);
    const asked = (first.json as Record<string, any>).spec;
    expect(asked.state).toBe("question_pending");

    const resp = await httpRequest(replyUrl, {
      method: "POST",
      headers: MUTATION,
      body: JSON.stringify({ turn_id: asked.turnId, answer: "Busy professionals." }),
    });
    expect(resp.status).toBe(200);
    const json = (resp.json as Record<string, any>).spec;
    expect(json.runStatus).toBe("spec_refining");
    expect(json.state).toBe("question_pending");
    expect(json.questions).toEqual(["Who is the target user?"]);
  });

  it("11. POST /api/run/:id/spec-confirm succeeds once converged, transitioning to spec_confirmed", async () => {
    server = await spawnDashboard("canvas", {
      ANTHROPIC_API_KEY: "test-key",
      NODE_OPTIONS: `--require ${FETCH_STUB}`,
      AEGIS_TEST_SPEC_STUB: JSON.stringify({
        phase: "converged",
        questions: [],
        spec: {
          refinedGoal: "Build a todo API with CRUD endpoints.",
          scope: { included: ["CRUD endpoints"], excluded: [] },
          acceptanceCriteria: ["Can create, read, update, delete a todo"],
          constraints: [],
          edgeCases: [],
          assumptions: [],
          openQuestions: [],
        },
      }),
    });
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RUN_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ goal: "build a todo api", project: PROJECT }),
    });
    const runId = (create.json as Record<string, unknown>).run_id as string;
    await poll(
      async () => (await httpRequest(server!.url + `/api/run/${runId}?project=${PROJECT}`)).json as Record<string, any>,
      (s) => s?.run?.status === "spec_refining"
    );

    const opening = await specTurn(server.url, runId);
    const reply = await httpRequest(server.url + `/api/execution/${opening.executionId}/spec-reply?project=${PROJECT}`, {
      method: "POST",
      headers: MUTATION,
      body: JSON.stringify({ turn_id: opening.spec.turnId }),
    });
    expect(reply.status).toBe(200);
    const converged = (reply.json as Record<string, any>).spec;
    expect(converged.state).toBe("confirmation_ready");
    expect(converged.refinedSpec.openQuestions).toEqual([]);
    expect(converged.refinedSpec.refinedGoal).toBe("Build a todo API with CRUD endpoints.");

    const specMessages = await sseCollect(server.url, `/api/run/${runId}/stream?project=${PROJECT}`, "spec");
    const spec = specMessages.find((m) => m.type === "spec");
    expect(spec).toBeDefined();
    expect(spec?.refinedGoal).toBe("Build a todo API with CRUD endpoints.");

    const confirm = await httpRequest(server.url + `/api/run/${runId}/spec-confirm?project=${PROJECT}`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${RUN_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: "{}",
    });
    expect(confirm.status).toBe(200);
    const json = confirm.json as Record<string, unknown>;
    expect(json.run_id).toBe(runId);
    expect(json.status).toBe("spec_confirmed");
    expect(typeof json.specHash).toBe("string");
  });

  // ── CSRF (H1 guard) ─────────────────────────────────────────────────────

  it("12. POST /api/run is rejected 403 for a cross-origin request", async () => {
    server = await spawnDashboard("canvas");
    const resp = await httpRequest(server.url + "/api/run", {
      method: "POST",
      body: JSON.stringify({ goal: "x", project: PROJECT, skipSpec: true }),
      headers: { Origin: "https://evil.example.com" },
    });
    expect(resp.status).toBe(403);
    expect((resp.json as Record<string, unknown>).error).toBe("forbidden_cross_origin");
  });

  it("13. POST /api/run/:id/cancel is rejected 403 for a cross-origin request", async () => {
    server = await spawnDashboard("canvas");
    const resp = await httpRequest(server.url + `/api/run/run_x/cancel?project=${PROJECT}`, {
      method: "POST",
      body: "{}",
      headers: { Origin: "https://evil.example.com" },
    });
    expect(resp.status).toBe(403);
  });

  it("14. POST /api/execution/:id/spec-reply is rejected 403 for a cross-origin request", async () => {
    server = await spawnDashboard("canvas");
    const resp = await httpRequest(server.url + `/api/execution/exec_x/spec-reply?project=${PROJECT}`, {
      method: "POST",
      body: JSON.stringify({ turn_id: "0".repeat(64), answer: "n/a" }),
      headers: { Origin: "https://evil.example.com" },
    });
    expect(resp.status).toBe(403);
  });

  it("15. POST /api/run/:id/spec-confirm is rejected 403 for a cross-origin request", async () => {
    server = await spawnDashboard("canvas");
    const resp = await httpRequest(server.url + `/api/run/run_x/spec-confirm?project=${PROJECT}`, {
      method: "POST",
      body: "{}",
      headers: { Origin: "https://evil.example.com" },
    });
    expect(resp.status).toBe(403);
  });

  // ── SSE stream ──────────────────────────────────────────────────────────

  it("16. GET /api/run/:id/stream emits a run_status event and shuts down for a terminal run", async () => {
    server = await spawnDashboard("canvas");
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RUN_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ goal: "fix the typo in the title", project: PROJECT, skipSpec: true }),
    });
    const runId = (create.json as Record<string, unknown>).run_id as string;
    await httpRequest(server.url + `/api/run/${runId}/cancel?project=${PROJECT}`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${RUN_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: "{}",
    });

    const messages = await sseCollect(server.url, `/api/run/${runId}/stream?project=${PROJECT}`, "shutdown");
    expect(messages.some((m) => m.type === "run_status" && m.status === "cancelled")).toBe(true);
    expect(messages.some((m) => m.type === "shutdown")).toBe(true);
    expect(messages.every((m) => m.project === PROJECT)).toBe(true);
    expect(messages.every((m) => m.runId === runId)).toBe(true);
  });

  it("16b. GET /api/run/:id/stream returns 404 for the wrong project", async () => {
    server = await spawnDashboard("canvas");
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RUN_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ goal: "fix the typo in the title", project: PROJECT, skipSpec: true }),
    });
    const runId = (create.json as Record<string, unknown>).run_id as string;

    const resp = await httpRequest(server.url + `/api/run/${runId}/stream?project=other_project`);
    expect(resp.status).toBe(404);
    expect((resp.json as Record<string, unknown>).error).toBe("run_not_found");
  });

  it("16c. GET /api/projects lists the legacy default project without forcing migration", async () => {
    server = await spawnDashboard("canvas");
    const resp = await httpRequest(server.url + "/api/projects");
    expect(resp.status).toBe(200);
    const json = resp.json as Record<string, any>;
    expect(json.activeProject).toBe("default");
    const legacyDefault = json.projects.find((p: Record<string, unknown>) => p.name === "default");
    expect(legacyDefault).toMatchObject({ legacy: true, projectParam: null, storage: "legacy-flat" });
  });

  it("16d. POST /api/run with legacy default does not force .aegis/projects/default", async () => {
    server = await spawnDashboard("canvas");
    const resp = await httpRequest(server.url + "/api/run", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RUN_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ goal: "fix the typo in the title", project: "default", skipSpec: true }),
    });
    expect(resp.status).toBe(201);
    expect((resp.json as Record<string, unknown>).project).toBe("default");
    expect((resp.json as Record<string, unknown>).stream).not.toContain("project=default");

    const aegisRunLine = processLinesForParent(server.child.pid).find((l) => l.includes("aegis.js") && l.includes("run"));
    expect(aegisRunLine).toBeDefined();
    expect(aegisRunLine).not.toContain("--project default");
  });

  it("16e. explicit real project named default is supported after migration", async () => {
    server = await spawnDashboard("canvas");
    mkdirSync(join(server.tmpDir, ".aegis", "projects"), { recursive: true });
    const resp = await httpRequest(server.url + "/api/run", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RUN_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ goal: "fix the typo in the title", project: "default", skipSpec: true }),
    });
    expect(resp.status).toBe(201);
    expect((resp.json as Record<string, unknown>).stream).toContain("project=default");

    const aegisRunLine = processLinesForParent(server.child.pid).find((l) => l.includes("aegis.js") && l.includes("run"));
    expect(aegisRunLine).toBeDefined();
    expect(aegisRunLine).toContain("--project default");
  });

  it("16f. /events and /api/execution are scoped to the requested project", async () => {
    server = await spawnDashboard("canvas");
    writeProjectAudit(server.tmpDir, "alpha", "exec_alpha");
    writeProjectAudit(server.tmpDir, "beta", "exec_beta");

    const alphaState = await httpRequest(server.url + "/api/execution/exec_alpha?project=alpha");
    expect(alphaState.status).toBe(200);
    expect((alphaState.json as Record<string, unknown>).project).toBe("alpha");

    const wrongState = await httpRequest(server.url + "/api/execution/exec_alpha?project=beta");
    expect(wrongState.status).toBe(404);
    expect((wrongState.json as Record<string, unknown>).project).toBe("beta");

    const stream = await sseCollectWithStatus(server.url, "/events?exec=exec_alpha&project=alpha", "event");
    expect(stream.status).toBe(200);
    expect(stream.messages.some((m) => m.type === "snapshot" && m.project === "alpha")).toBe(true);
    const eventMsg = stream.messages.find((m) => m.type === "event");
    expect(eventMsg?.project).toBe("alpha");
    expect((eventMsg?.event as Record<string, unknown>).execution_id).toBe("exec_alpha");

    const wrongStream = await sseCollectWithStatus(server.url, "/events?exec=exec_alpha&project=beta", "event");
    expect(wrongStream.status).toBe(404);
  });

  // ── Detail mode wiring ──────────────────────────────────────────────────

  it("17. detail mode: POST /api/run + GET /api/run/:id work identically when wired into detail mode", async () => {
    server = await spawnDashboard("detail");
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RUN_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ goal: "fix the typo in the title", project: PROJECT, skipSpec: true }),
    });
    expect(create.status).toBe(201);
    const runId = (create.json as Record<string, unknown>).run_id as string;

    const resp = await httpRequest(server.url + `/api/run/${runId}?project=${PROJECT}`);
    expect(resp.status).toBe(200);
    expect((resp.json as Record<string, any>).run.id).toBe(runId);
  });

  it("18. detail mode: GET /api/run/:id returns 404 for an unknown run id", async () => {
    server = await spawnDashboard("detail");
    const resp = await httpRequest(server.url + `/api/run/run_does_not_exist?project=${PROJECT}`);
    expect(resp.status).toBe(404);
    expect((resp.json as Record<string, unknown>).error).toBe("run_not_found");
  });
});

describe("dashboard project switcher client contract", () => {
  // The property under test is a race: after the operator switches project, a
  // late callback from the PREVIOUS project's stream must not write into the
  // new project's state. The client guards this with a monotonic epoch that
  // every async callback captures and re-checks before it mutates state.
  //
  // These assertions target the V2 client (state → derive → render). They check
  // the same invariant the previous assertions did, against the identifiers the
  // current implementation actually uses.
  const html = readFileSync(join(__dirname, "../bin/dashboard.html"), "utf8");

  it("captures the project epoch and re-checks it before applying async results", () => {
    expect(html).toContain("projectEpoch");
    // the epoch is captured into a local before any await
    expect(html).toMatch(/const epoch = app\.projectEpoch;/);
    // and re-checked afterwards, in more than one async path
    const guards = html.match(/if\(epoch!==app\.projectEpoch\)\s*return;/g) || [];
    expect(guards.length).toBeGreaterThanOrEqual(3);
  });

  it("bumps the epoch, closes both streams and clears scoped state on switch", () => {
    expect(html).toContain("function switchProject(");
    const fn = html.slice(html.indexOf("function switchProject("));
    const body = fn.slice(0, fn.indexOf("\n}\n") + 2);
    expect(body).toContain("app.projectEpoch++");
    expect(body).toContain("disconnectCanvas()");
    expect(body).toContain("disconnectRun()");
    expect(body).toContain("clearProjectScopedState()");
    // and scoped state really is emptied
    const clear = html.slice(html.indexOf("function clearProjectScopedState("));
    const clearBody = clear.slice(0, clear.indexOf("\n}\n") + 2);
    for (const key of ["app.runs", "app.runDetail", "app.run ", "app.providers"]) {
      expect(clearBody).toContain(key);
    }
  });
});
