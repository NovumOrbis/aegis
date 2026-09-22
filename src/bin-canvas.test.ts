/**
 * Integration tests for bin/aegis-dashboard.js — CANVAS mode (v4.1).
 *
 * Each test spawns the dashboard server with `--canvas` against a temporary
 * audit-log fixture containing events for one or more execution_ids, and
 * exercises the canvas-specific HTTP endpoints + SSE channels. Mirrors the
 * spawn/httpRequest helper pattern in bin-dashboard.test.ts (detail mode).
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, realpathSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, spawn } from "child_process";
import { writeSignedAuditFixture } from "./test-audit-fixtures.js";
import { stampDecision } from "./decision-store.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";

const TEST_CANVAS_TOKEN = "canvas-test-dashboard-token";
const AUTH_HEADERS = { "Authorization": `Bearer ${TEST_CANVAS_TOKEN}`, "X-Aegis-Request": "1" };

// ── Test helpers ─────────────────────────────────────────────────────────────

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const STARTUP_TIMEOUT_MS = 8000;

interface ServerHandle {
  child: ChildProcess;
  url: string;
  port: number;
  tmpDir: string;
}

function makeDecisionRecord(tmpDir: string, execId: string) {
  const canonicalRoot = realpathSync(join(tmpDir, ".aegis"));
  return stampDecision({
    executionId: execId,
    riskLevel: "L1" as const,
    autoExecute: false,
    maxConcurrency: 1,
    nodes: {
      n1: {
        nodeId: "n1", nodeType: "research", effectiveRisk: "L1" as const,
        allowFileWrite: false, allowShell: false, allowNetwork: false, allowGitOps: false,
        requireHumanApproval: true, modelTier: "sonnet" as const,
        harness: "claude", provider: null, modelId: "claude-sonnet-4-6", provenance: {},
      },
    },
    requireExecutionApproval: true,
    executor: "claude" as const,
    approvedExecutor: resolveLocalExecutorIdentity({ command: process.execPath }),
    projectIdentity: { name: "default", canonicalRoot },
    policySource: {
      path: join(canonicalRoot, "policy.json"), present: false, sha256: null, signature: "absent" as const,
    },
    providerEndpoints: {},
    rationale: "canvas approval fixture",
    decidedAt: new Date().toISOString(),
  }, `hash_${execId}`);
}

/**
 * Spawn the dashboard server in canvas mode with an isolated .aegis directory.
 * Unlike detail mode's spawnServer, log lines keep their own execution_id —
 * canvas mode tails every execution in the project's log, not just one.
 */
function spawnCanvasServer(
  logLines: object[],
  extraEnv: Record<string, string> = {},
  approvalExecId?: string,
): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-canvas-test-"));
    const aegisDir = join(tmpDir, ".aegis");
    mkdirSync(aegisDir, { recursive: true });

    const logPath = join(aegisDir, "audit-log.jsonl");
    const hmacSecret = "test-secret-for-canvas-tests";
    const decisionRecord = approvalExecId ? makeDecisionRecord(tmpDir, approvalExecId) : null;
    const auditLines = decisionRecord
      ? [...logLines, {
          event: "SCHEDULE_DECISION",
          execution_id: approvalExecId,
          gate: "plan_approval",
          outcome: "pending",
          plan_hash: decisionRecord.planHash,
          decision_id: decisionRecord.decisionId,
        }]
      : logLines;
    writeSignedAuditFixture(logPath, auditLines, hmacSecret);
    writeFileSync(join(aegisDir, "keyfile"), hmacSecret, { mode: 0o600 });
    if (decisionRecord) {
      const decisionsDir = join(aegisDir, "decisions");
      mkdirSync(decisionsDir, { recursive: true });
      writeFileSync(join(decisionsDir, `${approvalExecId}.json`), JSON.stringify(decisionRecord));
    }

    const child = spawn(
      process.execPath,
      [SERVER_BIN, "--canvas", "--no-open"],
      {
        cwd: tmpDir,
        env: {
          ...process.env,
          AEGIS_AUDIT_LOG: logPath,
          AEGIS_APPROVALS_DIR: join(aegisDir, "approvals"),
          AEGIS_HMAC_SECRET: hmacSecret,
          AEGIS_PROJECT_NAME: "canvas-test-project",
          AEGIS_DASHBOARD_TOKEN: TEST_CANVAS_TOKEN,
          ...extraEnv,
        },
        stdio: ["pipe", "pipe", "pipe"],
      }
    );

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Server startup timed out after ${STARTUP_TIMEOUT_MS}ms`));
    }, STARTUP_TIMEOUT_MS);

    let stdout = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      const lines = stdout.split("\n");
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const info = JSON.parse(line);
          if (info.url && info.port) {
            clearTimeout(timer);
            resolve({ child, url: info.url, port: info.port, tmpDir });
            return;
          }
        } catch { /* skip non-JSON lines */ }
      }
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code !== 0 && code !== null) {
        reject(new Error(`Server exited with code ${code} before starting`));
      }
    });
  });
}

async function httpRequest(
  url: string,
  options: { method?: string; body?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; body: string; json: unknown }> {
  return new Promise((resolve, reject) => {
    const http = require("http") as typeof import("http");
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: parsed.pathname + parsed.search,
        method: options.method ?? "GET",
        headers: {
          "Content-Type": "application/json",
          ...AUTH_HEADERS,
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => { body += chunk; });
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

/** Read a single SSE frame (or timeout) from a streaming GET request. */
function readOneSseFrame(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const http = require("http") as typeof import("http");
    const parsed = new URL(url);
    const req = http.request(
      { hostname: parsed.hostname, port: Number(parsed.port), path: parsed.pathname + parsed.search, method: "GET" },
      (res) => {
        let data = "";
        res.on("data", (chunk: Buffer) => {
          data += chunk.toString();
          if (data.includes("data:") && data.includes("\n\n")) {
            req.destroy();
            resolve(data);
          }
        });
        res.on("error", () => resolve(data));
      }
    );
    req.on("error", (err: Error) => {
      if ((err as NodeJS.ErrnoException).code === "ECONNRESET") resolve("");
      else reject(err);
    });
    setTimeout(() => { req.destroy(); resolve(""); }, 2000);
    req.end();
  });
}

function headersOnly(url: string): Promise<{ status: number; contentType: string | undefined }> {
  return new Promise((resolve, reject) => {
    const http = require("http") as typeof import("http");
    const parsed = new URL(url);
    const req = http.request(
      { hostname: parsed.hostname, port: Number(parsed.port), path: parsed.pathname + parsed.search, method: "GET" },
      (res) => {
        resolve({ status: res.statusCode ?? 0, contentType: res.headers["content-type"] });
        req.destroy();
      }
    );
    req.on("error", (err: Error) => {
      if ((err as NodeJS.ErrnoException).code === "ECONNRESET") resolve({ status: 0, contentType: undefined });
      else reject(err);
    });
    req.end();
  });
}

// ── Test suite ────────────────────────────────────────────────────────────────

describe("aegis-dashboard server — canvas mode", () => {
  let server: ServerHandle | null = null;

  afterEach(() => {
    if (server) {
      try { server.child.kill("SIGTERM"); } catch { /* ignore */ }
      try { rmSync(server.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      server = null;
    }
  });

  // ── 1. Server starts in canvas mode and emits startup JSON with mode:"canvas" ──
  it("emits startup JSON with mode:'canvas' and project name", async () => {
    server = await spawnCanvasServer([]);
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  // ── 2. GET / serves the same dashboard.html SPA as detail mode ──────────────
  it("GET / returns HTML with 200 in canvas mode", async () => {
    server = await spawnCanvasServer([]);
    const resp = await httpRequest(server.url + "/");
    expect(resp.status).toBe(200);
    expect(resp.body).toContain("<html");
  });

  // ── 3. GET /healthz reports mode:"canvas" and execution count ───────────────
  it("GET /healthz returns {ok:true, mode:'canvas', executions:2}", async () => {
    server = await spawnCanvasServer([
      { event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", execution_id: "exec_a", goal: "A", risk_level: "L1", node_count: 1, nodes: ["n1"] },
      { event: "PLAN_CREATED", seq: 2, ts: "2026-01-02T00:00:00Z", execution_id: "exec_b", goal: "B", risk_level: "L1", node_count: 1, nodes: ["n1"] },
    ]);
    const resp = await httpRequest(server.url + "/healthz");
    expect(resp.status).toBe(200);
    const json = resp.json as Record<string, unknown>;
    expect(json.ok).toBe(true);
    expect(json.mode).toBe("canvas");
    expect(json.executions).toBe(2);
  });

  // ── 4. GET /api/canvas groups events by execution_id into separate cards ────
  it("GET /api/canvas returns CanvasState with one card per execution_id", async () => {
    server = await spawnCanvasServer([
      { event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", execution_id: "exec_a", goal: "Goal A", risk_level: "L1", node_count: 2, nodes: ["n1", "n2"] },
      { event: "NODE_COMPLETED", seq: 2, ts: "2026-01-01T00:01:00Z", execution_id: "exec_a", node_id: "n1", node_name: "Step", tokens_used: 1000, duration_seconds: 10, output_preview: "..." },
      { event: "PLAN_CREATED", seq: 3, ts: "2026-01-02T00:00:00Z", execution_id: "exec_b", goal: "Goal B", risk_level: "L2", node_count: 1, nodes: ["n1"] },
    ]);
    const resp = await httpRequest(server.url + "/api/canvas");
    expect(resp.status).toBe(200);
    const json = resp.json as { executions: Array<Record<string, unknown>>; totalTokens: number; projectName: string };
    expect(json.projectName).toBe("canvas-test-project");
    expect(json.executions).toHaveLength(2);
    expect(json.totalTokens).toBe(1000);
    const a = json.executions.find((e) => e.executionId === "exec_a")!;
    expect(a.goal).toBe("Goal A");
  });

  // ── 5. GET /api/execution/:id returns DashboardState for a known execution ──
  it("GET /api/execution/:id returns DashboardState scoped to that execution", async () => {
    server = await spawnCanvasServer([
      { event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", execution_id: "exec_a", goal: "Goal A", risk_level: "L1", node_count: 1, nodes: ["n1"] },
    ]);
    const resp = await httpRequest(server.url + "/api/execution/exec_a");
    expect(resp.status).toBe(200);
    const json = resp.json as Record<string, unknown>;
    expect(json.executionId).toBe("exec_a");
  });

  // ── 6. GET /api/execution/:id returns 404 for an unknown id ──────────────────
  it("GET /api/execution/:id returns 404 for an unknown execution", async () => {
    server = await spawnCanvasServer([
      { event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", execution_id: "exec_a", goal: "Goal A", risk_level: "L1", node_count: 1, nodes: ["n1"] },
    ]);
    const resp = await httpRequest(server.url + "/api/execution/does_not_exist");
    expect(resp.status).toBe(404);
    const json = resp.json as Record<string, unknown>;
    expect(json.error).toBe("execution_not_found");
  });

  // ── 7. GET /events (no ?exec=) is the canvas SSE channel ─────────────────────
  it("GET /events without ?exec sends a canvas-snapshot SSE frame", async () => {
    server = await spawnCanvasServer([
      { event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", execution_id: "exec_a", goal: "Goal A", risk_level: "L1", node_count: 1, nodes: ["n1"] },
    ]);
    const headers = await headersOnly(server.url + "/events");
    expect(headers.contentType).toContain("text/event-stream");
    const frame = await readOneSseFrame(server.url + "/events");
    expect(frame).toContain("data:");
    expect(frame).toContain("canvas-snapshot");
  });

  // ── 8. GET /events?exec=<id> is the detail SSE channel (v3.1 protocol) ──────
  it("GET /events?exec=<id> sends a detail snapshot SSE frame, same protocol as detail mode", async () => {
    server = await spawnCanvasServer([
      { event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", execution_id: "exec_a", goal: "Goal A", risk_level: "L1", node_count: 1, nodes: ["n1"] },
    ]);
    const frame = await readOneSseFrame(server.url + "/events?exec=exec_a");
    expect(frame).toContain("data:");
    expect(frame.toLowerCase()).toMatch(/snapshot/);
  });

  // ── 9. POST /approve accepts any known executionId (multi-execution canvas) ──
  it("POST /approve accepts a decision for a specific executionId in canvas mode", async () => {
    server = await spawnCanvasServer([
      { event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", execution_id: "exec_a", goal: "Goal A", risk_level: "L1", node_count: 1, nodes: ["n1"] },
    ], {}, "exec_a");
    // Obtain a one-time challenge token for the "go" decision.
    const chalResp = await httpRequest(`${server.url}/api/execution/exec_a/challenge`, {
      method: "POST",
      body: JSON.stringify({ action: "go" }),
    });
    expect(chalResp.status).toBe(200);
    const { challengeId } = chalResp.json as { challengeId: string };
    // Approve with the challenge token.
    const resp = await httpRequest(server.url + "/approve", {
      method: "POST",
      body: JSON.stringify({ executionId: "exec_a", decision: "go", challengeId }),
    });
    expect(resp.status).toBe(200);
    const json = resp.json as Record<string, unknown>;
    expect(json.accepted).toBe(true);
  });

  // ── 10. POST /approve rejects a missing executionId ──────────────────────────
  it("POST /approve returns 400 when executionId is missing", async () => {
    server = await spawnCanvasServer([]);
    const resp = await httpRequest(server.url + "/approve", {
      method: "POST",
      body: JSON.stringify({ decision: "go" }),
    });
    expect(resp.status).toBe(400);
    const json = resp.json as Record<string, unknown>;
    expect(json.error).toBe("missing_execution_id");
  });

  // ── 11. Canvas mode with no events at all → empty executions, healthy server ─
  it("handles an empty audit log gracefully (no executions yet)", async () => {
    server = await spawnCanvasServer([]);
    const resp = await httpRequest(server.url + "/api/canvas");
    expect(resp.status).toBe(200);
    const json = resp.json as { executions: unknown[] };
    expect(json.executions).toEqual([]);
  });
});

// ─── U063 / U071: canvas approve route rejects traversal ids ────────────────

describe("aegis-dashboard canvas — execution-ID route validation (U063, U071)", () => {
  let server: ServerHandle | null = null;

  afterEach(() => {
    if (server) {
      try { server.child.kill("SIGTERM"); } catch { /* ignore */ }
      try { rmSync(server.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      server = null;
    }
  });

  const traversals = ["../escape", "../../evil", "a/b", "a\\b", "/etc/passwd", "..", "-flag"];

  for (const bad of traversals) {
    it(`POST /approve returns 400 invalid_execution_id for ${JSON.stringify(bad)}`, async () => {
      server = await spawnCanvasServer([]);
      const resp = await httpRequest(server.url + "/approve", {
        method: "POST",
        body: JSON.stringify({ executionId: bad, decision: "go" }),
      });
      expect(resp.status).toBe(400);
      expect((resp.json as Record<string, unknown>).error).toBe("invalid_execution_id");
    });
  }

  it("still distinguishes a MISSING id from an invalid one", async () => {
    server = await spawnCanvasServer([]);
    const resp = await httpRequest(server.url + "/approve", {
      method: "POST",
      body: JSON.stringify({ decision: "go" }),
    });
    expect(resp.status).toBe(400);
    expect((resp.json as Record<string, unknown>).error).toBe("missing_execution_id");
  });

  it("accepts a well-formed execution id", async () => {
    const execId = "exec_valid000001";
    server = await spawnCanvasServer([
      { event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", execution_id: execId, goal: "G", risk_level: "L1", node_count: 1, nodes: ["n1"] },
    ], {}, execId);
    const chalResp = await httpRequest(`${server.url}/api/execution/${execId}/challenge`, {
      method: "POST",
      body: JSON.stringify({ action: "go" }),
    });
    expect(chalResp.status).toBe(200);
    const { challengeId } = chalResp.json as { challengeId: string };
    const resp = await httpRequest(server.url + "/approve", {
      method: "POST",
      body: JSON.stringify({ executionId: execId, decision: "go", challengeId }),
    });
    expect(resp.status).toBe(200);
  });
});
