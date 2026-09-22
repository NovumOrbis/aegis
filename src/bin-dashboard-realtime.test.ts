/**
 * v4.5 integration tests for the dashboard's real-time node endpoints:
 *   GET  /api/node/:id/output   (per-node output SSE stream)
 *   POST /api/node/:id/pause|resume — removed by ADR-007 G0 (must 404, append nothing)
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

  // ── ADR-007 G0: node pause/resume is not a dashboard control ────────────
  // The former v4.5 routes appended NODE_PAUSED/NODE_RESUMED that no runtime
  // path consumed. They are removed; nothing may be appended through them.

  for (const action of ["pause", "resume"]) {
    it(`3. detail mode: POST /api/node/:id/${action} is not a route and appends nothing`, async () => {
      server = await spawnServer(TEST_EXEC_ID, [
        { event: "NODE_STARTED", seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", node_name: "Step one", node_type: "research", model: "claude-sonnet-4-6" },
      ]);
      const before = readFileSync(server.logPath, "utf8");
      const resp = await httpRequest(server.url + `/api/node/n1/${action}`, { method: "POST" });
      expect(resp.status).toBe(404);
      expect(readFileSync(server.logPath, "utf8")).toBe(before);
    });
  }

  it("4. a historical NODE_PAUSED event does not project the node as paused", async () => {
    server = await spawnServer(TEST_EXEC_ID, [
      { event: "NODE_STARTED", seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", node_name: "Step one", node_type: "research", model: "claude-sonnet-4-6" },
      { event: "NODE_PAUSED", seq: 2, ts: "2026-01-01T00:00:01Z", node_id: "n1", source: "dashboard" },
    ]);
    const state = (await httpRequest(server.url + "/state")).json as Record<string, any>;
    expect(state.nodes.n1.status).toBe("RUNNING");
    expect(state.nodes.n1.paused).toBe(false);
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

  for (const action of ["pause", "resume"]) {
    it(`9. canvas mode: POST /api/node/:id/${action}?exec= is not a route and appends nothing`, async () => {
      server = await spawnCanvas(TEST_EXEC_ID, [
        { event: "NODE_STARTED", seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", node_name: "Step one", node_type: "research", model: "claude-sonnet-4-6" },
      ]);
      const before = readFileSync(server.logPath, "utf8");
      const resp = await httpRequest(
        server.url + `/api/node/n1/${action}?exec=${TEST_EXEC_ID}`, { method: "POST" }
      );
      expect(resp.status).toBe(404);
      expect(readFileSync(server.logPath, "utf8")).toBe(before);
    });
  }

  it("12. canvas mode: output stream scoped by ?exec replays the node's output", async () => {
    server = await spawnCanvas(TEST_EXEC_ID, [
      { event: "NODE_STARTED", seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", node_name: "Step one", node_type: "research", model: "claude-sonnet-4-6" },
      { event: "NODE_COMPLETED", seq: 2, ts: "2026-01-01T00:00:05Z", node_id: "n1", tokens_used: 100, output_preview: "canvas output n1" },
    ]);
    const data = await readSse(server.url + `/api/node/n1/output?exec=${TEST_EXEC_ID}`, "node-status");
    expect(data).toContain("canvas output n1");
  });
});
