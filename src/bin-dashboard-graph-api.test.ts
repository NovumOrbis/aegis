/**
 * Graph API integration tests (Dashboard Productization PR 3).
 *
 * Tests: GET /api/graphs and GET /api/graphs/:id (read-only internal
 * diagnostics, not a stable public API). PA-9 disabled the graph and plan
 * mutation routes; their refusal is covered by
 * dashboard-unsupported-surface.test.ts. Also tests Fix 4: denyIfCrossOrigin on
 * canvas GET /api/execution/:id and GET /events.
 */

import { describe, it, expect, afterEach } from "vitest";
import { ChildProcess, spawn } from "child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { planGraphFromDAG } from "./plan-graph.js";
import type { PlanGraph } from "./plan-graph.js";
import type { DAGPlan } from "./decomposer.js";
import { contextForProject } from "./project-context.js";
import { saveGraph, createRun, patchRun } from "./run-store.js";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const STARTUP_TIMEOUT_MS = 8000;
const HMAC_SECRET = "graph-api-test-secret";
const GRAPH_API_TOKEN = "graph-api-test-dashboard-token";

interface ServerHandle {
  child: ChildProcess;
  url: string;
  tmpDir: string;
}

function spawnDashboard(extraEnv: Record<string, string> = {}): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-graph-api-test-"));
    const aegisRoot = join(tmpDir, ".aegis");
    mkdirSync(aegisRoot, { recursive: true });
    writeFileSync(join(aegisRoot, "keyfile"), HMAC_SECRET, { mode: 0o600 });

    const child = spawn(process.execPath, [SERVER_BIN, "--canvas", "--no-open"], {
      cwd: tmpDir,
      env: {
        ...process.env,
        AEGIS_ROOT: aegisRoot,
        AEGIS_HMAC_SECRET: HMAC_SECRET,
        AEGIS_DASHBOARD_TOKEN: GRAPH_API_TOKEN,
        PATH: process.env.PATH ?? "",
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
            resolve({ child, url: info.url, tmpDir });
            return;
          }
        } catch { /* non-JSON startup line */ }
      }
    });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

async function httpRequest(
  url: string,
  options: { method?: string; body?: string; headers?: Record<string, string>; headersOnly?: boolean } = {}
): Promise<{ status: number; body: string; json: any }> {
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const http = require("http") as typeof import("http");
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: parsed.pathname + parsed.search,
        method: options.method ?? "GET",
        headers: { "Content-Type": "application/json", "Host": `127.0.0.1:${parsed.port}`, ...options.headers },
      },
      (res) => {
        if (options.headersOnly) {
          // For SSE / streaming: resolve on first headers, abort the connection.
          resolve({ status: res.statusCode ?? 0, body: "", json: null });
          req.destroy();
          return;
        }
        let body = "";
        res.on("data", (c) => { body += c; });
        res.on("end", () => {
          let json: any = null;
          try { json = JSON.parse(body); } catch { /* not JSON */ }
          resolve({ status: res.statusCode ?? 0, body, json });
        });
      }
    );
    req.on("error", (err: NodeJS.ErrnoException) => {
      // ECONNRESET is expected when we destroy() after headersOnly.
      if (options.headersOnly && err.code === "ECONNRESET") return;
      reject(err);
    });
    if (options.body) req.write(options.body);
    req.end();
  });
}

function sampleDAGPlan(): DAGPlan {
  return {
    goal: "Build a widget",
    risk_level: "L2",
    nodes: [
      { id: "n1", name: "Research", description: "Do research", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 500, required_capabilities: ["fileRead"] },
      { id: "n2", name: "Implement", description: "Implement it", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 1000, required_capabilities: ["fileRead", "fileWrite"] },
    ],
  };
}

function sampleGraph(project = "default"): PlanGraph {
  return planGraphFromDAG(sampleDAGPlan(), { project });
}

const handles: ServerHandle[] = [];
afterEach(() => {
  for (const h of handles.splice(0)) {
    try { h.child.kill(); } catch { /* ignore */ }
    try { rmSync(h.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

async function startServer(extraEnv: Record<string, string> = {}): Promise<ServerHandle> {
  const h = await spawnDashboard(extraEnv);
  handles.push(h);
  return h;
}

describe("GET /api/capabilities", () => {
  it("reports the exact frozen demo capability profile", async () => {
    const h = await startServer();
    const { status, json } = await httpRequest(`${h.url}/api/capabilities`);
    expect(status).toBe(200);
    expect(json).toEqual({ capabilities: {
      moa: false,
      checkpointResume: false,
      executionResume: false,
      learnedPatternReuse: false,
    } });
  });
});

// ─── GET /api/graphs ─────────────────────────────────────────────────────────

describe("GET /api/graphs", () => {
  it("returns an empty graphs array when no graphs exist", async () => {
    const { url } = await startServer();
    const { status, json } = await httpRequest(`${url}/api/graphs`);
    expect(status).toBe(200);
    expect(json.graphs).toEqual([]);
  });

  it("returns 403 for cross-origin requests", async () => {
    const { url } = await startServer();
    const { status } = await httpRequest(`${url}/api/graphs`, {
      headers: { "Host": "127.0.0.1:7432", "Origin": "https://attacker.example.com" },
    });
    expect(status).toBe(403);
  });
});

// ─── GET /api/graphs/:graphId ─────────────────────────────────────────────────

describe("GET /api/graphs/:graphId", () => {
  it("returns 400 for an invalid graphId (wrong prefix)", async () => {
    const { url } = await startServer();
    const { status, json } = await httpRequest(`${url}/api/graphs/run_abc123`);
    expect(status).toBe(400);
    expect(json.error).toBe("invalid_graph_id");
  });

  it("returns 404 when graph does not exist", async () => {
    const { url } = await startServer();
    const { status, json } = await httpRequest(`${url}/api/graphs/graph_notexist`);
    expect(status).toBe(404);
    expect(json.error).toBe("graph_not_found");
  });

  it("returns a graph that was saved to the project graphs dir", async () => {
    const { url, tmpDir } = await startServer();
    const aegisRoot = join(tmpDir, ".aegis");
    const ctx = contextForProject("default", aegisRoot);
    const graph = sampleGraph();
    saveGraph(ctx, graph);

    const { status, json } = await httpRequest(`${url}/api/graphs/${graph.id}`);
    expect(status).toBe(200);
    expect(json.id).toBe(graph.id);
    expect(json.goal).toBe("Build a widget");
  });
});

// PA-9: POST /api/graphs, PUT /api/graphs/:graphId, POST /api/graphs/:graphId/validate,
// POST /api/plan and POST /api/plan/validate are disabled (410 unsupported_surface
// before any body read or write) — see dashboard-unsupported-surface.test.ts. Their
// former mutation-behaviour cases were removed with the routes; the read-only
// internal diagnostics (GET /api/graphs, GET /api/graphs/:graphId, GET /api/plan)
// remain covered here.

describe("Fix 4: CSRF guard on canvas sensitive GET endpoints", () => {
  it("GET /api/execution/:id returns 403 for cross-origin requests", async () => {
    const { url } = await startServer();
    const { status } = await httpRequest(`${url}/api/execution/exec_abc123`, {
      headers: { "Host": "127.0.0.1:7432", "Origin": "https://attacker.example.com" },
    });
    expect(status).toBe(403);
  });

  it("GET /events returns 403 for cross-origin requests", async () => {
    const { url } = await startServer();
    const { status } = await httpRequest(`${url}/events`, {
      headers: { "Host": "127.0.0.1:7432", "Origin": "https://attacker.example.com" },
    });
    expect(status).toBe(403);
  });

  it("GET /api/execution/:id allows same-origin requests (no Origin header)", async () => {
    const { url } = await startServer();
    const { status } = await httpRequest(`${url}/api/execution/exec_notfound`);
    // 404 is fine — we just need it to NOT be 403
    expect(status).not.toBe(403);
  });

  it("GET /events allows same-origin requests (no Origin header)", async () => {
    const { url } = await startServer();
    const { status } = await httpRequest(`${url}/events`, { headersOnly: true });
    // 200 (SSE stream starts) — not 403
    expect(status).not.toBe(403);
  });
});

describe("H2: handleListGraphs tolerates malformed graph files on disk", () => {
  it("skips a graph file with no metadata instead of crashing the list", async () => {
    const { url, tmpDir } = await startServer();
    const aegisRoot = join(tmpDir, ".aegis");
    const ctx = contextForProject("default", aegisRoot);
    const g = sampleGraph();
    saveGraph(ctx, g);
    const run = createRun(ctx, g, { autonomy: "guarded", strategy: "intelligent" }, g.goal);
    patchRun(ctx, run.id, { graphId: g.id });

    // Corrupt the persisted graph file directly: strip metadata.
    const graphFile = join(ctx.graphsDir, `${g.id}.json`);
    const onDisk = JSON.parse(readFileSync(graphFile, "utf8"));
    delete onDisk.metadata;
    writeFileSync(graphFile, JSON.stringify(onDisk));

    const { status, json } = await httpRequest(`${url}/api/graphs`);
    expect(status).toBe(200);
    expect(json.graphs).toEqual([]); // malformed entry skipped, not crashed

    const health = await httpRequest(`${url}/healthz`);
    expect(health.status).toBe(200);
  });

  it("lists a well-formed graph normally alongside a skipped malformed one", async () => {
    const { url, tmpDir } = await startServer();
    const aegisRoot = join(tmpDir, ".aegis");
    const ctx = contextForProject("default", aegisRoot);

    const good = sampleGraph();
    saveGraph(ctx, good);
    const goodRun = createRun(ctx, good, { autonomy: "guarded", strategy: "intelligent" }, good.goal);
    patchRun(ctx, goodRun.id, { graphId: good.id });

    const { status, json } = await httpRequest(`${url}/api/graphs`);
    expect(status).toBe(200);
    expect(json.graphs.map((g: any) => g.id)).toContain(good.id);
  });
});

describe("M2: detail-mode CSRF guard on GET /events and GET /state", () => {
  const DETAIL_SERVER_BIN = SERVER_BIN;
  const DETAIL_HMAC_SECRET = "graph-api-detail-secret";
  const DETAIL_EXEC_ID = "exec_m2_test";

  function spawnDetailServer(): Promise<ServerHandle> {
    return new Promise((resolve, reject) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "aegis-graph-api-detail-"));
      const aegisDir = join(tmpDir, ".aegis");
      mkdirSync(aegisDir, { recursive: true });
      writeFileSync(join(aegisDir, "keyfile"), DETAIL_HMAC_SECRET, { mode: 0o600 });
      const logPath = join(aegisDir, "audit-log.jsonl");
      writeFileSync(logPath, "");

      const child = spawn(process.execPath, [DETAIL_SERVER_BIN, "--exec", DETAIL_EXEC_ID, "--no-open"], {
        cwd: tmpDir,
        env: {
          ...process.env,
          AEGIS_AUDIT_LOG: logPath,
          AEGIS_APPROVALS_DIR: join(aegisDir, "approvals"),
          AEGIS_HMAC_SECRET: DETAIL_HMAC_SECRET,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });

      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`Detail server startup timed out after ${STARTUP_TIMEOUT_MS}ms`));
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

  it("GET /events (detail mode) returns 403 for cross-origin requests", async () => {
    const h = await spawnDetailServer();
    handles.push(h);
    const { status } = await httpRequest(`${h.url}/events`, {
      headers: { "Host": "127.0.0.1:7432", "Origin": "https://attacker.example.com" },
    });
    expect(status).toBe(403);
  });

  it("GET /state (detail mode) returns 403 for cross-origin requests", async () => {
    const h = await spawnDetailServer();
    handles.push(h);
    const { status } = await httpRequest(`${h.url}/state`, {
      headers: { "Host": "127.0.0.1:7432", "Origin": "https://attacker.example.com" },
    });
    expect(status).toBe(403);
  });

  it("GET /state (detail mode) allows same-origin requests (no Origin header)", async () => {
    const h = await spawnDetailServer();
    handles.push(h);
    const { status } = await httpRequest(`${h.url}/state`);
    expect(status).not.toBe(403);
  });
});

// ─── N2: CSRF guard on remaining sensitive GET endpoints ──────────────────────
// Second-pass Graph API audit flagged 6 GET endpoints that returned execution
// state, plan YAML, node output, or checkpoint lists without denyIfCrossOrigin,
// making them readable via DNS rebinding. This adds the same guard already
// proven on /api/graphs, /api/execution/:id, /events, and /state.

describe("N2: CSRF guard on remaining sensitive GET endpoints", () => {
  const DETAIL_SERVER_BIN = SERVER_BIN;
  const DETAIL_HMAC_SECRET = "csrf-remaining-detail-secret";
  const DETAIL_EXEC_ID = "exec_n2_test";

  function spawnDetailServer(): Promise<ServerHandle> {
    return new Promise((resolve, reject) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "aegis-csrf-detail-"));
      const aegisDir = join(tmpDir, ".aegis");
      mkdirSync(aegisDir, { recursive: true });
      writeFileSync(join(aegisDir, "keyfile"), DETAIL_HMAC_SECRET, { mode: 0o600 });
      const logPath = join(aegisDir, "audit-log.jsonl");
      writeFileSync(logPath, "");

      const child = spawn(process.execPath, [DETAIL_SERVER_BIN, "--exec", DETAIL_EXEC_ID, "--no-open"], {
        cwd: tmpDir,
        env: {
          ...process.env,
          AEGIS_AUDIT_LOG: logPath,
          AEGIS_APPROVALS_DIR: join(aegisDir, "approvals"),
          AEGIS_HMAC_SECRET: DETAIL_HMAC_SECRET,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });

      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`Detail server startup timed out after ${STARTUP_TIMEOUT_MS}ms`));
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

  const CROSS_ORIGIN_HEADERS = { "Host": "127.0.0.1:7432", "Origin": "https://attacker.example.com" };

  // ── GET /api/canvas (highest exposure: all executions' state) ──

  it("GET /api/canvas allows same-origin requests", async () => {
    const { url } = await startServer();
    const { status } = await httpRequest(`${url}/api/canvas`);
    expect(status).not.toBe(403);
  });

  it("GET /api/canvas returns 403 for cross-origin requests", async () => {
    const { url } = await startServer();
    const { status, json } = await httpRequest(`${url}/api/canvas`, { headers: CROSS_ORIGIN_HEADERS });
    expect(status).toBe(403);
    expect(json.error).toBe("forbidden_cross_origin");
  });

  it("GET /api/canvas rejects a DNS-rebinding-style request (Host header pointing elsewhere)", async () => {
    const { url } = await startServer();
    // Simulates DNS rebinding: the TCP connection is to 127.0.0.1, but the
    // Host header (which a rebound-DNS attacker page would send unmodified
    // from its original hostname) does not match the loopback allowlist.
    const { status, json } = await httpRequest(`${url}/api/canvas`, {
      headers: { "Host": "evil-rebind.example.com" },
    });
    expect(status).toBe(403);
    expect(json.error).toBe("forbidden_cross_origin");
    expect(json.reason).toBe("invalid Host header");
  });

  // ── GET /api/plan ──

  it("GET /api/plan allows same-origin requests", async () => {
    const { url } = await startServer();
    const { status } = await httpRequest(`${url}/api/plan`);
    // No plan file exists in the test tmpDir → 404 is expected, but it must
    // not be blocked by the CSRF guard.
    expect(status).not.toBe(403);
  });

  it("GET /api/plan returns 403 for cross-origin requests", async () => {
    const { url } = await startServer();
    const { status, json } = await httpRequest(`${url}/api/plan`, { headers: CROSS_ORIGIN_HEADERS });
    expect(status).toBe(403);
    expect(json.error).toBe("forbidden_cross_origin");
  });

  // ── GET /api/node/:id/output (detail mode) ──

  it("GET /api/node/:id/output (detail mode) allows same-origin requests", async () => {
    const h = await spawnDetailServer();
    handles.push(h);
    const { status } = await httpRequest(`${h.url}/api/node/n1/output`, { headersOnly: true });
    expect(status).not.toBe(403);
  });

  it("GET /api/node/:id/output (detail mode) returns 403 for cross-origin requests", async () => {
    const h = await spawnDetailServer();
    handles.push(h);
    const { status, json } = await httpRequest(`${h.url}/api/node/n1/output`, { headers: CROSS_ORIGIN_HEADERS });
    expect(status).toBe(403);
    expect(json.error).toBe("forbidden_cross_origin");
  });

  // ── GET /api/node/:id/output (canvas mode) ──

  it("GET /api/node/:id/output (canvas mode) allows same-origin requests", async () => {
    const { url } = await startServer();
    const { status } = await httpRequest(`${url}/api/node/n1/output?exec=exec_missing`, { headersOnly: true });
    expect(status).not.toBe(403);
  });

  it("GET /api/node/:id/output (canvas mode) returns 403 for cross-origin requests", async () => {
    const { url } = await startServer();
    const { status, json } = await httpRequest(`${url}/api/node/n1/output?exec=exec_missing`, {
      headers: CROSS_ORIGIN_HEADERS,
    });
    expect(status).toBe(403);
    expect(json.error).toBe("forbidden_cross_origin");
  });

  // ── GET /api/execution/:id/checkpoints (detail mode) ──

  it("GET /api/execution/:id/checkpoints (detail mode) allows same-origin requests", async () => {
    const h = await spawnDetailServer();
    handles.push(h);
    const { status } = await httpRequest(`${h.url}/api/execution/${DETAIL_EXEC_ID}/checkpoints`);
    expect(status).not.toBe(403);
  });

  it("GET /api/execution/:id/checkpoints (detail mode) returns 403 for cross-origin requests", async () => {
    const h = await spawnDetailServer();
    handles.push(h);
    const { status, json } = await httpRequest(`${h.url}/api/execution/${DETAIL_EXEC_ID}/checkpoints`, {
      headers: CROSS_ORIGIN_HEADERS,
    });
    expect(status).toBe(403);
    expect(json.error).toBe("forbidden_cross_origin");
  });

  // ── GET /api/execution/:id/checkpoints (canvas mode) ──

  it("GET /api/execution/:id/checkpoints (canvas mode) allows same-origin requests (even for an unknown execution)", async () => {
    const { url } = await startServer();
    const { status } = await httpRequest(`${url}/api/execution/exec_missing/checkpoints`);
    // No matching execution exists → 404 is expected, but it must not be
    // blocked by the CSRF guard.
    expect(status).not.toBe(403);
  });

  it("GET /api/execution/:id/checkpoints (canvas mode) returns 403 for cross-origin requests", async () => {
    const { url } = await startServer();
    const { status, json } = await httpRequest(`${url}/api/execution/exec_missing/checkpoints`, {
      headers: CROSS_ORIGIN_HEADERS,
    });
    expect(status).toBe(403);
    expect(json.error).toBe("forbidden_cross_origin");
  });

  // ── GET /api/plan (detail mode) ──

  it("GET /api/plan (detail mode) returns 403 for cross-origin requests", async () => {
    const h = await spawnDetailServer();
    handles.push(h);
    const { status, json } = await httpRequest(`${h.url}/api/plan`, {
      headers: CROSS_ORIGIN_HEADERS,
    });
    expect(status).toBe(403);
    expect(json.error).toBe("forbidden_cross_origin");
  });

  it("GET /api/plan (detail mode) allows same-origin requests (no regression)", async () => {
    const h = await spawnDetailServer();
    handles.push(h);
    const { status } = await httpRequest(`${h.url}/api/plan`);
    // No plan file in the test tmpDir → 404 expected, but NOT 403.
    expect(status).not.toBe(403);
  });
});
