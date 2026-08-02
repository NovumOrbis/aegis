/**
 * v4.6 integration tests for the dashboard's execution-level checkpoint &
 * resume endpoints:
 *   GET  /api/execution/:id/checkpoints  (list completed-node checkpoints)
 *   POST /api/execution/:id/resume       (append EXECUTION_RESUMED)
 *
 * Each test spawns the server against a temp audit-log fixture and exercises
 * the HTTP endpoints, mirroring bin-dashboard-realtime.test.ts.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, spawn } from "child_process";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const TEST_EXEC_ID = "exec_ckpt_test";
const STARTUP_TIMEOUT_MS = 8000;
const HMAC_SECRET = "ckpt-test-secret";
const TEST_DASHBOARD_TOKEN = "test-dashboard-token-checkpoints";

interface ServerHandle {
  child: ChildProcess;
  url: string;
  port: number;
  tmpDir: string;
  logPath: string;
}

function spawnServer(execId: string, logLines: object[]): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-ckpt-test-"));
    const aegisDir = join(tmpDir, ".aegis");
    mkdirSync(aegisDir, { recursive: true });

    const logPath = join(aegisDir, "audit-log.jsonl");
    const logContent =
      logLines.map((l) => JSON.stringify({ execution_id: execId, hmac: "x", ...l })).join("\n") +
      (logLines.length ? "\n" : "");
    writeFileSync(logPath, logContent);

    const planYaml =
      `goal: "Test plan"\nrisk_level: L1\nnodes:\n` +
      `  - id: n1\n    name: "Step one"\n    description: "do"\n    type: research\n    depends_on: []\n    risk_level: L1\n    estimated_tokens: 50000\n` +
      `  - id: n2\n    name: "Step two"\n    description: "more"\n    type: implement\n    depends_on: [n1]\n    risk_level: L1\n    estimated_tokens: 2000\n`;
    writeFileSync(join(aegisDir, "current-plan.yml"), planYaml);
    writeFileSync(join(aegisDir, "keyfile"), HMAC_SECRET, { mode: 0o600 });

    const child = spawn(process.execPath, [SERVER_BIN, "--exec", execId, "--no-open"], {
      cwd: tmpDir,
      env: {
        ...process.env,
        AEGIS_AUDIT_LOG: logPath,
        AEGIS_APPROVALS_DIR: join(aegisDir, "approvals"),
        AEGIS_HMAC_SECRET: HMAC_SECRET,
        AEGIS_DASHBOARD_TOKEN: TEST_DASHBOARD_TOKEN,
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
            resolve({ child, url: info.url, port: info.port, tmpDir, logPath });
            return;
          }
        } catch { /* non-JSON line */ }
      }
    });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

function spawnCanvas(execId: string, logLines: object[]): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-ckpt-canvas-"));
    const aegisDir = join(tmpDir, ".aegis");
    mkdirSync(aegisDir, { recursive: true });
    const logPath = join(aegisDir, "audit-log.jsonl");
    const logContent =
      logLines.map((l) => JSON.stringify({ execution_id: execId, hmac: "x", ...l })).join("\n") +
      (logLines.length ? "\n" : "");
    writeFileSync(logPath, logContent);
    writeFileSync(join(aegisDir, "keyfile"), HMAC_SECRET, { mode: 0o600 });

    const child = spawn(process.execPath, [SERVER_BIN, "--canvas", "--no-open"], {
      cwd: tmpDir,
      env: { ...process.env, AEGIS_AUDIT_LOG: logPath, AEGIS_HMAC_SECRET: HMAC_SECRET, AEGIS_DASHBOARD_TOKEN: TEST_DASHBOARD_TOKEN },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const timer = setTimeout(() => { child.kill(); reject(new Error("canvas startup timed out")); }, STARTUP_TIMEOUT_MS);
    let stdout = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        try {
          const info = JSON.parse(line);
          if (info.url && info.port) {
            clearTimeout(timer);
            resolve({ child, url: info.url, port: info.port, tmpDir, logPath });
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
  options: { method?: string; body?: string } = {}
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
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${TEST_DASHBOARD_TOKEN}`,
          "X-Aegis-Request": "1",
        },
      },
      (res) => {
        let body = "";
        res.on("data", (c) => { body += c; });
        res.on("end", () => {
          let json: unknown = null;
          try { json = JSON.parse(body); } catch { /* non-JSON */ }
          resolve({ status: res.statusCode ?? 0, body, json });
        });
      }
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function readLog(logPath: string): Array<Record<string, unknown>> {
  return readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 30, gapMs = 100): Promise<T> {
  let last = await fn();
  for (let i = 0; i < tries && !ok(last); i++) {
    await new Promise((r) => setTimeout(r, gapMs));
    last = await fn();
  }
  return last;
}

describe("aegis-dashboard execution checkpoint & resume endpoints", () => {
  let server: ServerHandle | null = null;

  afterEach(() => {
    if (server) {
      try { server.child.kill("SIGTERM"); } catch { /* ignore */ }
      try { rmSync(server.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      server = null;
    }
  });

  it("1. GET /api/execution/:id/checkpoints lists one checkpoint per completed node", async () => {
    server = await spawnServer(TEST_EXEC_ID, [
      { event: "NODE_STARTED", seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", node_name: "Step one", node_type: "research", model: "claude-sonnet-4-6" },
      { event: "NODE_COMPLETED", seq: 2, ts: "2026-01-01T00:00:05Z", node_id: "n1", tokens_used: 100 },
    ]);
    const resp = await httpRequest(server.url + `/api/execution/${TEST_EXEC_ID}/checkpoints`);
    expect(resp.status).toBe(200);
    const json = resp.json as Record<string, unknown>;
    expect(json.executionId).toBe(TEST_EXEC_ID);
    const checkpoints = json.checkpoints as Array<Record<string, unknown>>;
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]!.checkpointId).toBe("ckpt_n1_2");
    expect(checkpoints[0]!.nodesCompleted).toBe(1);
  });

  it("2. GET checkpoints for a mismatched execution id returns 404", async () => {
    server = await spawnServer(TEST_EXEC_ID, []);
    const resp = await httpRequest(server.url + "/api/execution/wrong_id/checkpoints");
    expect(resp.status).toBe(404);
    expect((resp.json as Record<string, unknown>).error).toBe("execution_not_found");
  });

  it("3. POST resume with an unknown checkpoint_id returns 404", async () => {
    server = await spawnServer(TEST_EXEC_ID, [
      { event: "NODE_COMPLETED", seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", tokens_used: 100 },
    ]);
    const resp = await httpRequest(server.url + `/api/execution/${TEST_EXEC_ID}/resume`, {
      method: "POST",
      body: JSON.stringify({ checkpoint_id: "ckpt_ghost" }),
    });
    expect(resp.status).toBe(404);
    expect((resp.json as Record<string, unknown>).error).toBe("checkpoint_not_found");
  });

  it("4. POST resume with a known checkpoint_id appends EXECUTION_RESUMED to the audit log", async () => {
    server = await spawnServer(TEST_EXEC_ID, [
      { event: "NODE_COMPLETED", seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", tokens_used: 100 },
    ]);
    const resp = await httpRequest(server.url + `/api/execution/${TEST_EXEC_ID}/resume`, {
      method: "POST",
      body: JSON.stringify({ checkpoint_id: "ckpt_n1_1" }),
    });
    expect(resp.status).toBe(200);
    const json = resp.json as Record<string, unknown>;
    expect(json.ok).toBe(true);
    expect(json.checkpointId).toBe("ckpt_n1_1");
    expect(json.nodesCompleted).toBe(1);

    const resumed = readLog(server.logPath).find((e) => e.event === "EXECUTION_RESUMED");
    expect(resumed).toBeDefined();
    expect(resumed!.checkpoint_id).toBe("ckpt_n1_1");
    expect(resumed!.source).toBe("dashboard");
  });

  it("5. a resume propagates into /state via the tailer (resumedFromCheckpoint set, node marked)", async () => {
    server = await spawnServer(TEST_EXEC_ID, [
      { event: "NODE_COMPLETED", seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", tokens_used: 100 },
    ]);
    await httpRequest(server.url + `/api/execution/${TEST_EXEC_ID}/resume`, {
      method: "POST",
      body: JSON.stringify({ checkpoint_id: "ckpt_n1_1" }),
    });
    const state = await poll(
      async () => (await httpRequest(server!.url + "/state")).json as Record<string, any>,
      (s) => s?.resumedFromCheckpoint !== null
    );
    expect(state.resumedFromCheckpoint).toEqual({ checkpointId: "ckpt_n1_1", nodesCompleted: 1 });
    expect(state.nodes.n1.resumedBeforeCheckpoint).toBe(true);
  });

  // ── Canvas mode (project-wide): same endpoints, path-scoped by :id ────────

  it("6. canvas mode: GET checkpoints for a known execution lists completed-node checkpoints", async () => {
    server = await spawnCanvas(TEST_EXEC_ID, [
      { event: "NODE_COMPLETED", seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", tokens_used: 100 },
      { event: "NODE_COMPLETED", seq: 2, ts: "2026-01-01T00:00:05Z", node_id: "n2", tokens_used: 200 },
    ]);
    const resp = await poll(
      () => httpRequest(server!.url + `/api/execution/${TEST_EXEC_ID}/checkpoints`),
      (r) => r.status === 200
    );
    expect(resp.status).toBe(200);
    const checkpoints = (resp.json as Record<string, unknown>).checkpoints as Array<Record<string, unknown>>;
    expect(checkpoints).toHaveLength(2);
    expect(checkpoints[1]!.checkpointId).toBe("ckpt_n2_2");
  });

  it("7. canvas mode: GET checkpoints for an unknown execution returns 404", async () => {
    server = await spawnCanvas(TEST_EXEC_ID, []);
    const resp = await httpRequest(server.url + "/api/execution/ghost_exec/checkpoints");
    expect(resp.status).toBe(404);
    expect((resp.json as Record<string, unknown>).error).toBe("execution_not_found");
  });

  it("8. canvas mode: POST resume on a known checkpoint appends EXECUTION_RESUMED", async () => {
    server = await spawnCanvas(TEST_EXEC_ID, [
      { event: "NODE_COMPLETED", seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", tokens_used: 100 },
    ]);
    await poll(
      () => httpRequest(server!.url + `/api/execution/${TEST_EXEC_ID}/checkpoints`),
      (r) => r.status === 200
    );
    const resp = await httpRequest(server.url + `/api/execution/${TEST_EXEC_ID}/resume`, {
      method: "POST",
      body: JSON.stringify({ checkpoint_id: "ckpt_n1_1" }),
    });
    expect(resp.status).toBe(200);
    const resumed = readLog(server.logPath).find((e) => e.event === "EXECUTION_RESUMED");
    expect(resumed).toBeDefined();
  });

  // ── M4: idempotent resume ──────────────────────────────────────────────────

  it("9. a second resume of the SAME checkpoint returns 409 and does not double-append", async () => {
    server = await spawnServer(TEST_EXEC_ID, [
      { event: "NODE_COMPLETED", seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", tokens_used: 100 },
    ]);
    const first = await httpRequest(server.url + `/api/execution/${TEST_EXEC_ID}/resume`, {
      method: "POST",
      body: JSON.stringify({ checkpoint_id: "ckpt_n1_1" }),
    });
    expect(first.status).toBe(200);

    const second = await httpRequest(server.url + `/api/execution/${TEST_EXEC_ID}/resume`, {
      method: "POST",
      body: JSON.stringify({ checkpoint_id: "ckpt_n1_1" }),
    });
    expect(second.status).toBe(409);
    expect((second.json as Record<string, unknown>).error).toBe("already_resumed");

    const resumedEvents = readLog(server.logPath).filter((e) => e.event === "EXECUTION_RESUMED");
    expect(resumedEvents).toHaveLength(1);
  });

  it("10. distinct checkpoints (each node's own seq) can each be resumed once", async () => {
    server = await spawnServer(TEST_EXEC_ID, [
      { event: "NODE_COMPLETED", seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", tokens_used: 100 },
      { event: "NODE_COMPLETED", seq: 2, ts: "2026-01-01T00:00:05Z", node_id: "n2", tokens_used: 200 },
    ]);
    const r1 = await httpRequest(server.url + `/api/execution/${TEST_EXEC_ID}/resume`, {
      method: "POST",
      body: JSON.stringify({ checkpoint_id: "ckpt_n1_1" }),
    });
    expect(r1.status).toBe(200);
    const r2 = await httpRequest(server.url + `/api/execution/${TEST_EXEC_ID}/resume`, {
      method: "POST",
      body: JSON.stringify({ checkpoint_id: "ckpt_n2_2" }),
    });
    expect(r2.status).toBe(200);

    const resumedEvents = readLog(server.logPath).filter((e) => e.event === "EXECUTION_RESUMED");
    expect(resumedEvents).toHaveLength(2);
  });

  it("11. canvas mode: a second resume of the same checkpoint also returns 409", async () => {
    server = await spawnCanvas(TEST_EXEC_ID, [
      { event: "NODE_COMPLETED", seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", tokens_used: 100 },
    ]);
    await poll(
      () => httpRequest(server!.url + `/api/execution/${TEST_EXEC_ID}/checkpoints`),
      (r) => r.status === 200
    );
    const first = await httpRequest(server.url + `/api/execution/${TEST_EXEC_ID}/resume`, {
      method: "POST",
      body: JSON.stringify({ checkpoint_id: "ckpt_n1_1" }),
    });
    expect(first.status).toBe(200);
    const second = await httpRequest(server.url + `/api/execution/${TEST_EXEC_ID}/resume`, {
      method: "POST",
      body: JSON.stringify({ checkpoint_id: "ckpt_n1_1" }),
    });
    expect(second.status).toBe(409);
  });
});
