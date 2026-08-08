/**
 * v4.5 integration tests for the dashboard's real-time node endpoints:
 *   GET  /api/node/:id/output   (per-node output SSE stream)
 *   POST /api/node/:id/pause    (append NODE_PAUSED)
 *   POST /api/node/:id/resume   (append NODE_RESUMED)
 *
 * Each test spawns the detail-mode server against a temp audit-log fixture and
 * exercises the HTTP endpoints, mirroring bin-dashboard.test.ts.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, spawn } from "child_process";
import { AuditLog, type EventType } from "./audit-log.js";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const TEST_EXEC_ID = "exec_rt_test";
const STARTUP_TIMEOUT_MS = 8000;
const HMAC_SECRET = "rt-test-secret";
const TEST_DASHBOARD_TOKEN = "test-dashboard-token-realtime";

interface ServerHandle {
  child: ChildProcess;
  url: string;
  port: number;
  tmpDir: string;
  logPath: string;
}

function writeSignedAuditLog(logPath: string, execId: string, logLines: object[]): void {
  if (logLines.length === 0) {
    writeFileSync(logPath, "");
    return;
  }
  const audit = new AuditLog(logPath, HMAC_SECRET);
  for (const line of logLines) {
    const fields = { ...(line as Record<string, unknown>) };
    const event = fields.event;
    delete fields.event;
    delete fields.execution_id;
    delete fields.hmac;
    delete fields.seq;
    delete fields.ts;
    if (typeof event !== "string") throw new Error("test audit fixture event must be a string");
    audit.append(event as EventType, execId, fields);
  }
}

function spawnServer(execId: string, logLines: object[]): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-rt-test-"));
    const aegisDir = join(tmpDir, ".aegis");
    mkdirSync(aegisDir, { recursive: true });

    const logPath = join(aegisDir, "audit-log.jsonl");
    writeSignedAuditLog(logPath, execId, logLines);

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
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-rt-canvas-"));
    const aegisDir = join(tmpDir, ".aegis");
    mkdirSync(aegisDir, { recursive: true });
    const logPath = join(aegisDir, "audit-log.jsonl");
    writeSignedAuditLog(logPath, execId, logLines);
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

/** Open an SSE stream and resolve with the accumulated text once `marker` is seen (or on timeout). */
function readSse(url: string, marker: string, timeoutMs = 2500): Promise<string> {
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const http = require("http") as typeof import("http");
    const req = http.request(
      { hostname: parsed.hostname, port: Number(parsed.port), path: parsed.pathname + parsed.search, method: "GET" },
      (res) => {
        let data = "";
        res.on("data", (chunk: Buffer) => {
          data += chunk.toString();
          if (data.includes(marker)) { req.destroy(); resolve(data); }
        });
        res.on("error", () => resolve(data));
      }
    );
    req.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ECONNRESET") resolve(""); else reject(err);
    });
    setTimeout(() => { req.destroy(); resolve(""); }, timeoutMs);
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

describe("aegis-dashboard real-time node endpoints", () => {
  let server: ServerHandle | null = null;

  afterEach(() => {
    if (server) {
      try { server.child.kill("SIGTERM"); } catch { /* ignore */ }
      try { rmSync(server.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      server = null;
    }
  });

  it("1. GET /api/node/:id/output streams buffered output_preview then a status frame", async () => {
    server = await spawnServer(TEST_EXEC_ID, [
      { event: "NODE_STARTED", seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", node_name: "Step one", node_type: "research", model: "claude-sonnet-4-6" },
      { event: "NODE_COMPLETED", seq: 2, ts: "2026-01-01T00:00:05Z", node_id: "n1", tokens_used: 100, output_preview: "hello from n1" },
    ]);
    const data = await readSse(server.url + "/api/node/n1/output", "node-status");
    expect(data).toContain("hello from n1");
    expect(data).toContain("node-output");
    expect(data).toContain("node-status");
  });

  it("2. GET /api/node/:id/output for an unknown node yields a status frame with UNKNOWN", async () => {
    server = await spawnServer(TEST_EXEC_ID, []);
    const data = await readSse(server.url + "/api/node/ghost/output", "node-status");
    expect(data).toContain("node-status");
    expect(data).toContain("UNKNOWN");
  });

  it("3. POST /api/node/:id/pause on a known node returns 200 and reports paused", async () => {
    server = await spawnServer(TEST_EXEC_ID, [
      { event: "NODE_STARTED", seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", node_name: "Step one", node_type: "research", model: "claude-sonnet-4-6" },
    ]);
    const resp = await httpRequest(server.url + "/api/node/n1/pause", { method: "POST" });
    expect(resp.status).toBe(200);
    const json = resp.json as Record<string, unknown>;
    expect(json.ok).toBe(true);
    expect(json.state).toBe("paused");
    expect(json.nodeId).toBe("n1");
  });

  it("4. POST /api/node/:id/pause appends a NODE_PAUSED event to the audit log", async () => {
    server = await spawnServer(TEST_EXEC_ID, [
      { event: "NODE_STARTED", seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", node_name: "Step one", node_type: "research", model: "claude-sonnet-4-6" },
    ]);
    await httpRequest(server.url + "/api/node/n1/pause", { method: "POST" });
    const paused = readLog(server.logPath).find((e) => e.event === "NODE_PAUSED");
    expect(paused).toBeDefined();
    expect(paused!.node_id).toBe("n1");
    expect(paused!.source).toBe("dashboard");
  });

  it("5. POST /api/node/:id/resume appends a NODE_RESUMED event", async () => {
    server = await spawnServer(TEST_EXEC_ID, [
      { event: "NODE_STARTED", seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", node_name: "Step one", node_type: "research", model: "claude-sonnet-4-6" },
    ]);
    const resp = await httpRequest(server.url + "/api/node/n1/resume", { method: "POST" });
    expect(resp.status).toBe(200);
    expect((resp.json as Record<string, unknown>).state).toBe("running");
    const resumed = readLog(server.logPath).find((e) => e.event === "NODE_RESUMED");
    expect(resumed).toBeDefined();
  });

  it("6. POST /api/node/:id/pause on an unknown node returns 404", async () => {
    server = await spawnServer(TEST_EXEC_ID, []);
    const resp = await httpRequest(server.url + "/api/node/ghost/pause", { method: "POST" });
    expect(resp.status).toBe(404);
    expect((resp.json as Record<string, unknown>).error).toBe("node_not_found");
  });

  it("7. a pause propagates into /state via the tailer (node.paused becomes true)", async () => {
    server = await spawnServer(TEST_EXEC_ID, [
      { event: "NODE_STARTED", seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", node_name: "Step one", node_type: "research", model: "claude-sonnet-4-6" },
    ]);
    await httpRequest(server.url + "/api/node/n1/pause", { method: "POST" });
    const state = await poll(
      async () => (await httpRequest(server!.url + "/state")).json as Record<string, any>,
      (s) => s?.nodes?.n1?.paused === true
    );
    expect(state.nodes.n1.paused).toBe(true);
    expect(state.nodes.n1.status).toBe("RUNNING");
  });

  it("8. /state exposes nodeProgress + currentNode for a running node", async () => {
    server = await spawnServer(TEST_EXEC_ID, [
      { event: "NODE_STARTED", seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", node_name: "Step one", node_type: "research", model: "claude-sonnet-4-6", estimated_tokens: 50000 },
      { event: "NODE_ROUND_COMPLETED", seq: 2, ts: "2026-01-01T00:00:02Z", node_id: "n1", round: 1, tokens_used: 12500 },
    ]);
    const json = (await httpRequest(server.url + "/state")).json as Record<string, any>;
    expect(json.currentNode).toBe("n1");
    expect(json.nodeProgress.n1).toEqual({ used: 12500, estimate: 50000, pct: 25 });
  });

  // ── Canvas mode (project-wide): the same endpoints, scoped by ?exec= ──────

  it("9. canvas mode: pause without ?exec returns 400 missing_exec", async () => {
    server = await spawnCanvas(TEST_EXEC_ID, [
      { event: "NODE_STARTED", seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", node_name: "Step one", node_type: "research", model: "claude-sonnet-4-6" },
    ]);
    const resp = await httpRequest(server.url + "/api/node/n1/pause", { method: "POST" });
    expect(resp.status).toBe(400);
    expect((resp.json as Record<string, unknown>).error).toBe("missing_exec");
  });

  it("10. canvas mode: pause with ?exec on a known node appends NODE_PAUSED", async () => {
    server = await spawnCanvas(TEST_EXEC_ID, [
      { event: "NODE_STARTED", seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", node_name: "Step one", node_type: "research", model: "claude-sonnet-4-6" },
    ]);
    const resp = await httpRequest(
      server.url + `/api/node/n1/pause?exec=${TEST_EXEC_ID}`, { method: "POST" }
    );
    expect(resp.status).toBe(200);
    expect((resp.json as Record<string, unknown>).state).toBe("paused");
    const paused = readLog(server.logPath).find((e) => e.event === "NODE_PAUSED");
    expect(paused).toBeDefined();
  });

  it("C1. invalid audit history refuses a dashboard pause without appending", async () => {
    server = await spawnServer(TEST_EXEC_ID, [
      { event: "NODE_STARTED", seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", node_name: "Step one", node_type: "research", model: "claude-sonnet-4-6" },
    ]);
    const tampered = JSON.parse(readFileSync(server.logPath, "utf8")) as Record<string, unknown>;
    tampered.hmac = "0".repeat(64);
    const invalidBytes = JSON.stringify(tampered) + "\n";
    writeFileSync(server.logPath, invalidBytes);

    const resp = await httpRequest(server.url + "/api/node/n1/pause", { method: "POST" });
    expect(resp.status).toBe(500);
    expect(readFileSync(server.logPath, "utf8")).toBe(invalidBytes);
    expect(readLog(server.logPath).some((e) => e.event === "NODE_PAUSED")).toBe(false);
  });

  it("11. canvas mode: pause an unknown node returns 404", async () => {
    server = await spawnCanvas(TEST_EXEC_ID, [
      { event: "NODE_STARTED", seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", node_name: "Step one", node_type: "research", model: "claude-sonnet-4-6" },
    ]);
    const resp = await httpRequest(
      server.url + `/api/node/ghost/pause?exec=${TEST_EXEC_ID}`, { method: "POST" }
    );
    expect(resp.status).toBe(404);
  });

  it("12. canvas mode: output stream scoped by ?exec replays the node's output", async () => {
    server = await spawnCanvas(TEST_EXEC_ID, [
      { event: "NODE_STARTED", seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", node_name: "Step one", node_type: "research", model: "claude-sonnet-4-6" },
      { event: "NODE_COMPLETED", seq: 2, ts: "2026-01-01T00:00:05Z", node_id: "n1", tokens_used: 100, output_preview: "canvas output n1" },
    ]);
    const data = await readSse(server.url + `/api/node/n1/output?exec=${TEST_EXEC_ID}`, "node-status");
    expect(data).toContain("canvas output n1");
  });
});
