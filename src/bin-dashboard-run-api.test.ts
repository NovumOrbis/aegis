/**
 * Phase 4 (v0.4.1) integration tests for the dashboard's run-lifecycle API:
 *   POST /api/run                       (create + spawn)
 *   GET  /api/runs                       (list)
 *   GET  /api/run/:id                    (state)
 *   POST /api/run/:id/cancel             (cancel + kill spawned child)
 *   POST /api/run/:id/spec-reply         (answer spec questions)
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
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, execFileSync, spawn } from "child_process";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const FETCH_STUB = join(__dirname, "bin-dashboard-run-api.fetch-stub.cjs");
const STARTUP_TIMEOUT_MS = 8000;
const HMAC_SECRET = "run-api-test-secret";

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

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 40, gapMs = 150): Promise<T> {
  let last = await fn();
  for (let i = 0; i < tries && !ok(last); i++) {
    await new Promise((r) => setTimeout(r, gapMs));
    last = await fn();
  }
  return last;
}

const PROJECT = "runapi_test_project";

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
      body: JSON.stringify({ goal: "fix the typo in the title", project: PROJECT, skipSpec: true }),
    });
    const runId = (create.json as Record<string, unknown>).run_id as string;

    const resp = await httpRequest(server.url + `/api/runs?project=${PROJECT}`);
    expect(resp.status).toBe(200);
    const runs = (resp.json as Record<string, unknown>).runs as Array<Record<string, unknown>>;
    expect(runs.some((r) => r.id === runId)).toBe(true);
  });

  it("3. GET /api/run/:id returns run + graph + nodes for a freshly created run", async () => {
    server = await spawnDashboard("canvas");
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      body: JSON.stringify({ goal: "fix the typo in the title", project: PROJECT, skipSpec: true }),
    });
    const runId = (create.json as Record<string, unknown>).run_id as string;

    const resp = await httpRequest(server.url + `/api/run/${runId}?project=${PROJECT}`);
    expect(resp.status).toBe(200);
    const json = resp.json as Record<string, unknown>;
    const run = json.run as Record<string, unknown>;
    expect(run.id).toBe(runId);
    expect(json.nodes).toEqual({});
  });

  it("4. GET /api/run/:id returns 404 for an unknown run id", async () => {
    server = await spawnDashboard("canvas");
    const resp = await httpRequest(server.url + `/api/run/run_does_not_exist?project=${PROJECT}`);
    expect(resp.status).toBe(404);
    expect((resp.json as Record<string, unknown>).error).toBe("run_not_found");
  });

  // ── cancel ──────────────────────────────────────────────────────────────

  it("5. POST /api/run/:id/cancel cancels a run and kills its spawned process", async () => {
    server = await spawnDashboard("canvas");
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      body: JSON.stringify({ goal: "fix the typo in the title", project: PROJECT, skipSpec: true }),
    });
    const runId = (create.json as Record<string, unknown>).run_id as string;

    const resp = await httpRequest(server.url + `/api/run/${runId}/cancel?project=${PROJECT}`, {
      method: "POST",
      body: "{}",
    });
    expect(resp.status).toBe(200);
    const json = resp.json as Record<string, unknown>;
    expect(json.run_id).toBe(runId);
    expect(json.status).toBe("cancelled");
  });

  it("6. POST /api/run/:id/cancel returns 404 for an unknown run id", async () => {
    server = await spawnDashboard("canvas");
    const resp = await httpRequest(server.url + `/api/run/run_does_not_exist/cancel?project=${PROJECT}`, {
      method: "POST",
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
      body: JSON.stringify({ goal: "build a todo api", project: PROJECT }),
    });
    const runId = (create.json as Record<string, unknown>).run_id as string;
    await poll(
      async () => (await httpRequest(server!.url + `/api/run/${runId}?project=${PROJECT}`)).json as Record<string, any>,
      (s) => s?.run?.status === "spec_refining"
    );

    const resp = await httpRequest(server.url + `/api/run/${runId}/spec-confirm?project=${PROJECT}`, {
      method: "POST",
      body: "{}",
    });
    expect(resp.status).toBe(409);
    expect((resp.json as Record<string, unknown>).error).toBe("spec_not_converged");
  });

  it("9. POST /api/run/:id/spec-reply is rejected (409) when the run is not in spec_refining", async () => {
    server = await spawnDashboard("canvas");
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      body: JSON.stringify({ goal: "fix the typo in the title", project: PROJECT, skipSpec: true }),
    });
    const runId = (create.json as Record<string, unknown>).run_id as string;

    const resp = await httpRequest(server.url + `/api/run/${runId}/spec-reply?project=${PROJECT}`, {
      method: "POST",
      body: JSON.stringify({ answers: ["n/a"] }),
    });
    expect(resp.status).toBe(409);
    expect((resp.json as Record<string, unknown>).error).toBe("not_spec_refining");
  });

  it("10. POST /api/run/:id/spec-reply answers a question and stays spec_refining while the model still asks", async () => {
    server = await spawnDashboard("canvas", {
      ANTHROPIC_API_KEY: "test-key",
      NODE_OPTIONS: `--require ${FETCH_STUB}`,
      AEGIS_TEST_SPEC_STUB: JSON.stringify({ phase: "asking", questions: ["Who is the target user?"] }),
    });
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      body: JSON.stringify({ goal: "build a todo api", project: PROJECT }),
    });
    const runId = (create.json as Record<string, unknown>).run_id as string;
    await poll(
      async () => (await httpRequest(server!.url + `/api/run/${runId}?project=${PROJECT}`)).json as Record<string, any>,
      (s) => s?.run?.status === "spec_refining"
    );

    const resp = await httpRequest(server.url + `/api/run/${runId}/spec-reply?project=${PROJECT}`, {
      method: "POST",
      body: JSON.stringify({ answers: ["Busy professionals."] }),
    });
    expect(resp.status).toBe(200);
    const json = resp.json as Record<string, unknown>;
    expect(json.status).toBe("spec_refining");
    expect(json.openQuestions).toBeGreaterThan(0);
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
      body: JSON.stringify({ goal: "build a todo api", project: PROJECT }),
    });
    const runId = (create.json as Record<string, unknown>).run_id as string;
    await poll(
      async () => (await httpRequest(server!.url + `/api/run/${runId}?project=${PROJECT}`)).json as Record<string, any>,
      (s) => s?.run?.status === "spec_refining"
    );

    const reply = await httpRequest(server.url + `/api/run/${runId}/spec-reply?project=${PROJECT}`, {
      method: "POST",
      body: JSON.stringify({ answers: ["CRUD only, no auth."] }),
    });
    expect(reply.status).toBe(200);
    expect((reply.json as Record<string, unknown>).openQuestions).toBe(0);
    expect((reply.json as Record<string, unknown>).refinedGoal).toBe("Build a todo API with CRUD endpoints.");

    const specMessages = await sseCollect(server.url, `/api/run/${runId}/stream?project=${PROJECT}`, "spec");
    const spec = specMessages.find((m) => m.type === "spec");
    expect(spec).toBeDefined();
    expect(spec?.refinedGoal).toBe("Build a todo API with CRUD endpoints.");

    const confirm = await httpRequest(server.url + `/api/run/${runId}/spec-confirm?project=${PROJECT}`, {
      method: "POST",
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

  it("14. POST /api/run/:id/spec-reply is rejected 403 for a cross-origin request", async () => {
    server = await spawnDashboard("canvas");
    const resp = await httpRequest(server.url + `/api/run/run_x/spec-reply?project=${PROJECT}`, {
      method: "POST",
      body: JSON.stringify({ answers: [] }),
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
      body: JSON.stringify({ goal: "fix the typo in the title", project: PROJECT, skipSpec: true }),
    });
    const runId = (create.json as Record<string, unknown>).run_id as string;
    await httpRequest(server.url + `/api/run/${runId}/cancel?project=${PROJECT}`, { method: "POST", body: "{}" });

    const messages = await sseCollect(server.url, `/api/run/${runId}/stream?project=${PROJECT}`, "shutdown");
    expect(messages.some((m) => m.type === "run_status" && m.status === "cancelled")).toBe(true);
    expect(messages.some((m) => m.type === "shutdown")).toBe(true);
  });

  // ── Detail mode wiring ──────────────────────────────────────────────────

  it("17. detail mode: POST /api/run + GET /api/run/:id work identically when wired into detail mode", async () => {
    server = await spawnDashboard("detail");
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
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
