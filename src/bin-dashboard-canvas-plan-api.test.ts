/**
 * Canvas-mode (project-wide) coverage for the v4.9 DAG editor's server
 * endpoints: GET/POST /api/plan, POST /api/plan/validate. Detail mode's
 * equivalent surface is covered by bin-dashboard-plan-api.test.ts; this file
 * exercises the separate implementation inside runCanvasMode, including the
 * "execution in progress" lock generalized across every tracked execution
 * (PLAN_PATH is shared project-wide, not per-execution) and the CSRF guard.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, spawn } from "child_process";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const STARTUP_TIMEOUT_MS = 8000;
const HMAC_SECRET = "canvas-plan-api-test-secret";
const TEST_DASHBOARD_TOKEN = "test-dashboard-token-canvas-plan-api";

interface ServerHandle {
  child: ChildProcess;
  url: string;
  tmpDir: string;
}

function validPlan(goal = "Build a thing") {
  return {
    goal,
    risk_level: "L2",
    nodes: [
      { id: "n1", name: "Research", description: "Research the approach", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 200, required_capabilities: ["fileRead"] },
      { id: "n2", name: "Implement", description: "Implement the feature", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 500, required_capabilities: ["fileRead", "fileWrite"] },
    ],
  };
}

function spawnCanvas(logLines: object[] = []): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-canvas-plan-api-"));
    const aegisDir = join(tmpDir, ".aegis");
    mkdirSync(aegisDir, { recursive: true });
    const logPath = join(aegisDir, "audit-log.jsonl");
    const logContent =
      logLines.map((l) => JSON.stringify({ hmac: "x", ...l })).join("\n") + (logLines.length ? "\n" : "");
    writeFileSync(logPath, logContent);
    writeFileSync(join(aegisDir, "current-plan.yml"), JSON.stringify(validPlan()), "utf8");
    writeFileSync(join(aegisDir, "keyfile"), HMAC_SECRET, { mode: 0o600 });

    const child = spawn(process.execPath, [SERVER_BIN, "--canvas", "--no-open"], {
      cwd: tmpDir,
      env: { ...process.env, AEGIS_AUDIT_LOG: logPath, AEGIS_HMAC_SECRET: HMAC_SECRET, AEGIS_DASHBOARD_TOKEN: TEST_DASHBOARD_TOKEN },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`canvas startup timed out after ${STARTUP_TIMEOUT_MS}ms`));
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
            resolve({ child, url: info.url, tmpDir });
            return;
          }
        } catch { /* non-JSON line */ }
      }
    });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

async function httpRequest(
  url: string,
  options: { method?: string; body?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; json: any }> {
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const http = require("http") as typeof import("http");
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: parsed.pathname + parsed.search,
        method: options.method ?? "GET",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${TEST_DASHBOARD_TOKEN}`,
          "X-Aegis-Request": "1",
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        let body = "";
        res.on("data", (c) => { body += c; });
        res.on("end", () => {
          let json: any = null;
          try { json = JSON.parse(body); } catch { /* leave null */ }
          resolve({ status: res.statusCode ?? 0, json });
        });
      }
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 30, gapMs = 100): Promise<T> {
  let last = await fn();
  for (let i = 0; i < tries && !ok(last); i++) {
    await new Promise((r) => setTimeout(r, gapMs));
    last = await fn();
  }
  return last;
}

describe("aegis dashboard canvas mode: /api/plan endpoints", () => {
  let server: ServerHandle | null = null;

  afterEach(() => {
    if (server) {
      try { server.child.kill("SIGTERM"); } catch { /* ignore */ }
      try { rmSync(server.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      server = null;
    }
  });

  it("GET /api/plan returns { plan, version }", async () => {
    server = await spawnCanvas();
    const r = await poll(() => httpRequest(server!.url + "/api/plan"), (resp) => resp.status !== 0);
    expect(r.status).toBe(200);
    expect(r.json.plan.goal).toBe("Build a thing");
    expect(typeof r.json.version).toBe("number");
  });

  it("POST /api/plan/validate returns valid:true for a well-formed plan", async () => {
    server = await spawnCanvas();
    const r = await httpRequest(server.url + "/api/plan/validate", {
      method: "POST",
      body: JSON.stringify({ plan: validPlan() }),
    });
    expect(r.status).toBe(200);
    expect(r.json.valid).toBe(true);
  });

  it("POST /api/plan/validate returns 403 on a cross-origin Origin header (CSRF guard)", async () => {
    server = await spawnCanvas();
    const r = await httpRequest(server.url + "/api/plan/validate", {
      method: "POST",
      headers: { Origin: "http://evil.example.com" },
      body: JSON.stringify({ plan: validPlan() }),
    });
    expect(r.status).toBe(403);
    expect(r.json.error).toBe("forbidden_cross_origin");
  });

  it("POST /api/plan returns 403 on a cross-origin Origin header (CSRF guard)", async () => {
    server = await spawnCanvas();
    const get = await httpRequest(server.url + "/api/plan");
    const r = await httpRequest(server.url + "/api/plan", {
      method: "POST",
      headers: { Origin: "http://evil.example.com" },
      body: JSON.stringify({ plan: validPlan(), version: get.json.version }),
    });
    expect(r.status).toBe(403);
    expect(r.json.error).toBe("forbidden_cross_origin");
  });

  it("POST /api/plan saves the plan and returns a policyDecision", async () => {
    server = await spawnCanvas();
    const get = await httpRequest(server.url + "/api/plan");
    const updated = validPlan("Build a different thing");
    const post = await httpRequest(server.url + "/api/plan", {
      method: "POST",
      body: JSON.stringify({ plan: updated, version: get.json.version }),
    });
    expect(post.status).toBe(200);
    expect(post.json.success).toBe(true);
    expect(post.json.policyDecision).toBeTruthy();

    const reread = await httpRequest(server.url + "/api/plan");
    expect(reread.json.plan.goal).toBe("Build a different thing");
  });

  it("POST /api/plan returns 409 'plan changed' on version mismatch", async () => {
    server = await spawnCanvas();
    const r = await httpRequest(server.url + "/api/plan", {
      method: "POST",
      body: JSON.stringify({ plan: validPlan(), version: 1 }),
    });
    expect(r.status).toBe(409);
    expect(r.json.error).toBe("plan changed");
  });

  it("POST /api/plan returns 400 with details on an invalid DAG", async () => {
    server = await spawnCanvas();
    const get = await httpRequest(server.url + "/api/plan");
    const bad = validPlan();
    bad.nodes[1]!.depends_on = ["nope"];
    const r = await httpRequest(server.url + "/api/plan", {
      method: "POST",
      body: JSON.stringify({ plan: bad, version: get.json.version }),
    });
    expect(r.status).toBe(400);
    expect(r.json.error).toBe("invalid_plan");
    expect(Array.isArray(r.json.details)).toBe(true);
  });

  it("POST /api/plan returns 409 'execution in progress' when a tracked execution is past review", async () => {
    // A NODE_STARTED with no terminal event puts that execution's phase at
    // "executing" — PLAN_PATH is shared, so this must lock edits even though
    // no --exec was passed and the request names no executionId itself.
    server = await spawnCanvas([
      { execution_id: "exec_a", event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", goal: "g", risk_level: "L1", nodes: [] },
      { execution_id: "exec_a", event: "NODE_STARTED", seq: 2, ts: "2026-01-01T00:00:01Z", node_id: "n1", node_name: "Step", node_type: "research", model: "claude-sonnet-4-6" },
    ]);
    // Wait for the tailer to ingest the seeded log into executionsMap before
    // relying on it to lock the plan — the canvas card shows up once it has.
    await poll(
      () => httpRequest(server!.url + "/api/canvas"),
      (resp) => resp.json?.executions?.some((e: any) => e.executionId === "exec_a")
    );
    const get = await httpRequest(server.url + "/api/plan");
    const r = await httpRequest(server.url + "/api/plan", {
      method: "POST",
      body: JSON.stringify({ plan: validPlan(), version: get.json.version }),
    });
    expect(r.status).toBe(409);
    expect(r.json.error).toBe("execution in progress");
  });
});
