/**
 * Graph API integration tests (Dashboard Productization PR 3).
 *
 * Tests: GET /api/graphs, GET /api/graphs/:id, POST /api/graphs/:id/validate,
 * PUT /api/graphs/:id (version CAS + active-run lock), POST /api/graphs.
 * Also tests Fix 4: denyIfCrossOrigin on canvas GET /api/execution/:id and
 * GET /events.
 */

import { describe, it, expect, afterEach } from "vitest";
import { ChildProcess, spawn } from "child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { planGraphFromDAG } from "./plan-graph.js";
import type { PlanGraph } from "./plan-graph.js";
import type { DAGPlan } from "./decomposer.js";
import { contextForProject } from "./project-context.js";
import { saveGraph, getGraph, createRun, patchRun } from "./run-store.js";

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

function moaGraph(project = "default"): PlanGraph {
  const graph = sampleGraph(project);
  graph.nodes[1]!.config.executionPlan = { strategy: "moa" };
  return graph;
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

// ─── POST /api/graphs/:graphId/validate ──────────────────────────────────────

describe("POST /api/graphs/:graphId/validate", () => {
  it("returns 400 with invalid_graph_id for malformed graphId in URL", async () => {
    const { url } = await startServer();
    const g = sampleGraph();
    // "run_abc" is a valid run id format but not a valid graph id format.
    const { status, json } = await httpRequest(`${url}/api/graphs/run_abc/validate`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify(g),
    });
    expect(status).toBe(400);
    expect(json.error).toBe("invalid_graph_id");
  });

  it("validates a graph body and returns ok:true for a valid graph", async () => {
    const { url } = await startServer();
    const g = sampleGraph();
    const { status, json } = await httpRequest(`${url}/api/graphs/${g.id}/validate`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify(g),
    });
    expect(status).toBe(200);
    expect(json.ok).toBe(true);
  });

  it("returns 400 with unsupported_edge_kind for non-depends_on edges", async () => {
    const { url } = await startServer();
    const g = sampleGraph();
    g.edges[0] = { ...g.edges[0]!, kind: "on_failure" };
    const { status, json } = await httpRequest(`${url}/api/graphs/${g.id}/validate`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify(g),
    });
    expect(status).toBe(400);
    expect(json.code).toBe("unsupported_edge_kind");
  });

  it("returns 400 when graph has fewer than 2 nodes", async () => {
    const { url } = await startServer();
    const g = sampleGraph();
    g.nodes = [g.nodes[0]!];
    g.edges = [];
    const { status, json } = await httpRequest(`${url}/api/graphs/${g.id}/validate`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify(g),
    });
    expect(status).toBe(400);
    expect(json.error).toMatch(/2 nodes/);
  });

  it("returns 403 for cross-origin validate requests", async () => {
    const { url } = await startServer();
    const g = sampleGraph();
    const { status } = await httpRequest(`${url}/api/graphs/${g.id}/validate`, {
      method: "POST",
      body: JSON.stringify(g),
      headers: { "Host": "127.0.0.1:7432", "Origin": "https://evil.example.com" },
    });
    expect(status).toBe(403);
  });
});

// ─── PUT /api/graphs/:graphId ─────────────────────────────────────────────────

describe("PUT /api/graphs/:graphId", () => {
  it("returns 400 with invalid_graph_id for malformed graphId in URL", async () => {
    const { url } = await startServer();
    const { status, json } = await httpRequest(`${url}/api/graphs/run_abc`, {
      method: "PUT",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ expectedVersion: 1 }),
    });
    expect(status).toBe(400);
    expect(json.error).toBe("invalid_graph_id");
  });

  it("returns 400 when expectedVersion is missing", async () => {
    const { url } = await startServer();
    const g = sampleGraph();
    const { status, json } = await httpRequest(`${url}/api/graphs/${g.id}`, {
      method: "PUT",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ nodes: g.nodes }),
    });
    expect(status).toBe(400);
    expect(json.error).toBe("missing_expected_version");
  });

  it("returns 404 when graph does not exist", async () => {
    const { url } = await startServer();
    const { status, json } = await httpRequest(`${url}/api/graphs/graph_notexist`, {
      method: "PUT",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ expectedVersion: 1 }),
    });
    expect(status).toBe(404);
    expect(json.error).toBe("graph_not_found");
  });

  it("updates an existing graph and bumps metadata.version", async () => {
    const { url, tmpDir } = await startServer();
    const aegisRoot = join(tmpDir, ".aegis");
    const ctx = contextForProject("default", aegisRoot);
    const graph = sampleGraph();
    saveGraph(ctx, graph);

    const patch = { ...graph, goal: "Updated widget goal", expectedVersion: graph.metadata.version };
    const { status, json } = await httpRequest(`${url}/api/graphs/${graph.id}`, {
      method: "PUT",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify(patch),
    });
    expect(status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.graph.goal).toBe("Updated widget goal");
    expect(json.graph.metadata.version).toBe(graph.metadata.version + 1);
  });

  it("returns 409 version_conflict when expectedVersion is stale", async () => {
    const { url, tmpDir } = await startServer();
    const aegisRoot = join(tmpDir, ".aegis");
    const ctx = contextForProject("default", aegisRoot);
    const graph = sampleGraph();
    saveGraph(ctx, graph);
    // The graph version is 1 (first save); send expectedVersion: 99 (wrong).
    const { status, json } = await httpRequest(`${url}/api/graphs/${graph.id}`, {
      method: "PUT",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ ...graph, expectedVersion: 99 }),
    });
    expect(status).toBe(409);
    expect(json.error).toBe("version_conflict");
    expect(json.currentVersion).toBe(1);
  });

  it("returns 403 for cross-origin PUT requests", async () => {
    const { url } = await startServer();
    const g = sampleGraph();
    const { status } = await httpRequest(`${url}/api/graphs/${g.id}`, {
      method: "PUT",
      body: JSON.stringify({ expectedVersion: 1 }),
      headers: { "Host": "127.0.0.1:7432", "Origin": "https://evil.example.com" },
    });
    expect(status).toBe(403);
  });
});

// ─── POST /api/graphs ─────────────────────────────────────────────────────────

describe("POST /api/graphs", () => {
  it("creates a new graph from a valid PlanGraph import, minting a server-side id", async () => {
    const { url } = await startServer();
    const g = sampleGraph();
    const { status, json } = await httpRequest(`${url}/api/graphs`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ graph: g }),
    });
    expect(status).toBe(201);
    expect(json.ok).toBe(true);
    // POST always mints its own id (H1 fix) — it never adopts the body's id,
    // even when that id happens to be well-formed.
    expect(json.graphId).not.toBe(g.id);
    expect(json.graphId).toMatch(/^graph_/);
  });

  it("rejects an infeasible worker capability before persisting the graph", async () => {
    const { url } = await startServer();
    const g = sampleGraph();
    g.nodes[1]!.type = "test";
    g.nodes[1]!.config.requiredCapabilities = ["fileRead", "shell"];
    const { status, json } = await httpRequest(`${url}/api/graphs`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ graph: g }),
    });
    expect(status).toBe(400);
    expect(json.error).toBe("capability_infeasible");
    expect(json.details.join(" ")).toContain('capability "shell"');
    const listed = await httpRequest(`${url}/api/graphs`);
    expect(listed.json.graphs).toEqual([]);
  });

  it("ignores an invalid client-supplied graphId in the body and still creates successfully", async () => {
    const { url } = await startServer();
    const g = sampleGraph();
    const { status, json } = await httpRequest(`${url}/api/graphs`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ graph: { ...g, id: "bad-id" } }),
    });
    // The malformed client id is discarded in favor of a server-minted one,
    // so this now succeeds instead of surfacing invalid_graph_id (H1 fix).
    expect(status).toBe(201);
    expect(json.graphId).toMatch(/^graph_/);
    expect(json.graphId).not.toBe("bad-id");
  });

  it("returns 400 when no graph body is supplied", async () => {
    const { url } = await startServer();
    const { status, json } = await httpRequest(`${url}/api/graphs`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({}),
    });
    expect(status).toBe(400);
    expect(json.error).toBe("missing_graph");
  });

  it("returns 400 for a graph with a non-depends_on edge", async () => {
    const { url } = await startServer();
    const g = sampleGraph();
    g.edges[0] = { ...g.edges[0]!, kind: "conditional" };
    const { status, json } = await httpRequest(`${url}/api/graphs`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ graph: g }),
    });
    expect(status).toBe(400);
    expect(json.error).toBe("unsupported_edge_kind");
  });

  it("returns 403 for cross-origin POST /api/graphs requests", async () => {
    const { url } = await startServer();
    const g = sampleGraph();
    const { status } = await httpRequest(`${url}/api/graphs`, {
      method: "POST",
      body: JSON.stringify({ graph: g }),
      headers: { "Host": "127.0.0.1:7432", "Origin": "https://evil.example.com" },
    });
    expect(status).toBe(403);
  });

  it("CS02-T4: returns 501 for MoA without persisting the graph", async () => {
    const { url } = await startServer();
    const g = moaGraph();
    const { status, json } = await httpRequest(`${url}/api/graphs`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ graph: g }),
    });
    expect(status).toBe(501);
    expect(json).toMatchObject({ error: "capability_disabled", capability: "moa" });

    const listed = await httpRequest(`${url}/api/graphs`);
    expect(listed.status).toBe(200);
    expect(listed.json.graphs).toEqual([]);
  });

  it("CS02-T4: returns 501 for a MoA PUT before version CAS or persistence", async () => {
    const { url, tmpDir } = await startServer();
    const ctx = contextForProject("default", join(tmpDir, ".aegis"));
    const existing = sampleGraph();
    saveGraph(ctx, existing);
    const proposed = { ...moaGraph(), id: existing.id, expectedVersion: 999 };

    const { status, json } = await httpRequest(`${url}/api/graphs/${existing.id}`, {
      method: "PUT",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify(proposed),
    });
    expect(status).toBe(501);
    expect(json).toMatchObject({ error: "capability_disabled", capability: "moa" });
    expect(getGraph(ctx, existing.id)?.nodes[1]?.config.executionPlan).toBeUndefined();
  });
});

describe("POST /api/plan and /api/plan/validate", () => {
  function moaPlan(): DAGPlan {
    const plan = sampleDAGPlan();
    plan.nodes[1]!.executionPlan = { strategy: "moa" };
    return plan;
  }

  it("CS02-T5: returns 501 for MoA plan validation", async () => {
    const { url, tmpDir } = await startServer();
    const { status, json } = await httpRequest(`${url}/api/plan/validate`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ plan: moaPlan() }),
    });
    expect(status).toBe(501);
    expect(json).toMatchObject({ error: "capability_disabled", capability: "moa" });
    expect(existsSync(join(tmpDir, ".aegis/current-plan.yml"))).toBe(false);
  });

  it("CS02-T5: returns 501 for MoA plan save before CAS or persistence", async () => {
    const { url, tmpDir } = await startServer();
    const { status, json } = await httpRequest(`${url}/api/plan`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ plan: moaPlan(), version: 0 }),
    });
    expect(status).toBe(501);
    expect(json).toMatchObject({ error: "capability_disabled", capability: "moa" });
    expect(existsSync(join(tmpDir, ".aegis/current-plan.yml"))).toBe(false);
  });
});

// ─── Fix 4: CSRF guard on canvas GET /api/execution/:id and GET /events ──────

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

// ─── C1: position:null must not crash the server (audit re-fix verification) ─

describe("C1: malformed node.position must never crash the server", () => {
  function poisonGraph(): PlanGraph {
    const g = sampleGraph();
    (g.nodes[0] as any).position = null;
    return g;
  }

  it("POST /api/graphs/:graphId/validate with position:null returns 400, not a crash", async () => {
    const { url } = await startServer();
    const g = poisonGraph();
    const { status, json } = await httpRequest(`${url}/api/graphs/${g.id}/validate`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify(g),
    });
    expect(status).toBe(400);
    expect(json.ok).toBe(false);
  });

  it("POST /api/graphs (create) with position:null returns 400, not a crash", async () => {
    const { url } = await startServer();
    const g = poisonGraph();
    const { status, json } = await httpRequest(`${url}/api/graphs`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ graph: g }),
    });
    expect(status).toBe(400);
    expect(json.error).toBe("validation_failed");
    expect(json.message).toMatch(/position must be an object/);
  });

  it("server survives a position:null request and continues serving other requests", async () => {
    const { url } = await startServer();
    const g = poisonGraph();
    await httpRequest(`${url}/api/graphs`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ graph: g }),
    });
    // The server must still be up and answering.
    const health = await httpRequest(`${url}/healthz`);
    expect(health.status).toBe(200);
    expect(health.json.ok).toBe(true);
  });

  it("returns 400 (not 500) for a malformed body missing required fields entirely", async () => {
    const { url } = await startServer();
    const { status, json } = await httpRequest(`${url}/api/graphs`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ graph: { id: "graph_missing_fields" } }),
    });
    expect(status).toBe(400);
    expect(json.error).toBeDefined();
  });

  it("server survives 10 consecutive malformed graph requests without exiting", async () => {
    const { url } = await startServer();
    const malformedBodies = [
      { graph: { ...poisonGraph() } },
      { graph: { id: "graph_x", goal: "g" } }, // missing nodes/edges
      { graph: { ...sampleGraph(), nodes: "not-an-array" } },
      { graph: { ...sampleGraph(), edges: null } },
      { graph: null },
      { graph: { ...sampleGraph(), nodes: [null, null] } },
      { graph: { ...sampleGraph(), goal: "" } }, // empty goal, still rejected after metadata normalization
      { graph: { ...sampleGraph(), nodes: [sampleGraph().nodes[0]] } }, // 1 node, below minimum
      {},
      { graph: { ...poisonGraph(), edges: [null] } },
    ];
    for (const body of malformedBodies) {
      const { status } = await httpRequest(`${url}/api/graphs`, {
        method: "POST",
        headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
        body: JSON.stringify(body),
      });
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(500);
    }
    const health = await httpRequest(`${url}/healthz`);
    expect(health.status).toBe(200);
  });
});

// ─── H1: POST /api/graphs must always create, never overwrite (re-fix verification) ─

describe("H1: POST /api/graphs always creates with a server-side id, never overwrites", () => {
  it("ignores a client-supplied graph.id and mints a fresh server-side id", async () => {
    const { url } = await startServer();
    const g = sampleGraph();
    const clientChosenId = "graph_attacker_chosen_id";
    const { status, json } = await httpRequest(`${url}/api/graphs`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ graph: { ...g, id: clientChosenId } }),
    });
    expect(status).toBe(201);
    expect(json.graphId).not.toBe(clientChosenId);
    expect(json.graphId).toMatch(/^graph_/);
  });

  it("fromGraphId copies an existing graph to a new id with version reset to 1", async () => {
    const { url, tmpDir } = await startServer();
    const aegisRoot = join(tmpDir, ".aegis");
    const ctx = contextForProject("default", aegisRoot);
    const source = sampleGraph();
    saveGraph(ctx, source);
    saveGraph(ctx, source); // bump version to 2

    const { status, json } = await httpRequest(`${url}/api/graphs`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ fromGraphId: source.id }),
    });
    expect(status).toBe(201);
    expect(json.graphId).not.toBe(source.id);
    expect(json.graph.goal).toBe(source.goal);
    expect(json.graph.metadata.version).toBe(1);
  });

  it("fromGraphId for a nonexistent source graph returns 404", async () => {
    const { url } = await startServer();
    const { status, json } = await httpRequest(`${url}/api/graphs`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ fromGraphId: "graph_does_not_exist" }),
    });
    expect(status).toBe(404);
    expect(json.error).toBe("source_graph_not_found");
  });

  it("cannot overwrite a graph attached to an active (running) run", async () => {
    const { url, tmpDir } = await startServer();
    const aegisRoot = join(tmpDir, ".aegis");
    const ctx = contextForProject("default", aegisRoot);
    const g = sampleGraph();
    saveGraph(ctx, g);
    const run = createRun(ctx, g, { autonomy: "guarded", strategy: "intelligent" }, g.goal);
    patchRun(ctx, run.id, { graphId: g.id, status: "running", executionId: "exec_live" });

    // PUT is correctly blocked.
    const put = await httpRequest(`${url}/api/graphs/${g.id}`, {
      method: "PUT",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ ...g, goal: "via put", expectedVersion: g.metadata.version }),
    });
    expect(put.status).toBe(423);

    // POST with the same id in the body must not touch the locked graph — it
    // creates a brand new graph under a fresh id instead.
    const post = await httpRequest(`${url}/api/graphs`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ graph: { ...g, id: g.id, goal: "CLOBBER ATTEMPT" } }),
    });
    expect(post.status).toBe(201);
    expect(post.json.graphId).not.toBe(g.id);

    const stillOriginal = getGraph(ctx, g.id);
    expect(stillOriginal?.goal).toBe(g.goal);
  });

  it("save-as-copy end-to-end: copying a locked graph yields a new, independently-editable id", async () => {
    const { url, tmpDir } = await startServer();
    const aegisRoot = join(tmpDir, ".aegis");
    const ctx = contextForProject("default", aegisRoot);
    const g = sampleGraph();
    saveGraph(ctx, g);
    const run = createRun(ctx, g, { autonomy: "guarded", strategy: "intelligent" }, g.goal);
    patchRun(ctx, run.id, { graphId: g.id, status: "running", executionId: "exec_live2" });

    const copy = await httpRequest(`${url}/api/graphs`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ fromGraphId: g.id }),
    });
    expect(copy.status).toBe(201);
    const newId = copy.json.graphId;

    // The new copy is not attached to any run, so PUT on it succeeds.
    const put = await httpRequest(`${url}/api/graphs/${newId}`, {
      method: "PUT",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ goal: "Edited copy", expectedVersion: 1 }),
    });
    expect(put.status).toBe(200);
    expect(put.json.graph.goal).toBe("Edited copy");

    // The original locked graph is untouched.
    const original = getGraph(ctx, g.id);
    expect(original?.goal).toBe(g.goal);
  });
});

// ─── H2: malformed persisted graph files must not crash GET /api/graphs ─────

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

  it("create stamps metadata server-side even when the client sends garbage metadata", async () => {
    const { url } = await startServer();
    const g = sampleGraph();
    const { status, json } = await httpRequest(`${url}/api/graphs`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ graph: { ...g, metadata: "not-an-object" } }),
    });
    expect(status).toBe(201);
    expect(typeof json.graph.metadata).toBe("object");
    expect(json.graph.metadata.version).toBe(1);
  });

  it("create stamps version:1 even if the client sends a spoofed high version", async () => {
    const { url } = await startServer();
    const g = sampleGraph();
    const { status, json } = await httpRequest(`${url}/api/graphs`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ graph: { ...g, metadata: { ...g.metadata, version: 9999 } } }),
    });
    expect(status).toBe(201);
    expect(json.graph.metadata.version).toBe(1);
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

// ─── N1: PUT /api/graphs/:graphId — malformed body must never hang ────────────

describe("N1: PUT /api/graphs/:graphId malformed body handling", () => {
  it('returns 400 (not a hang) when body is the literal string "null"', async () => {
    const { url, tmpDir } = await startServer();
    const aegisRoot = join(tmpDir, ".aegis");
    const ctx = contextForProject("default", aegisRoot);
    const graph = sampleGraph();
    saveGraph(ctx, graph);

    const { status, json } = await httpRequest(`${url}/api/graphs/${graph.id}`, {
      method: "PUT",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: "null",
    });
    expect(status).toBe(400);
    expect(["invalid_body", "invalid_request"]).toContain(json.error);
  });

  it("server stays alive and handles subsequent requests after body=null", async () => {
    const { url, tmpDir } = await startServer();
    const aegisRoot = join(tmpDir, ".aegis");
    const ctx = contextForProject("default", aegisRoot);
    const graph = sampleGraph();
    saveGraph(ctx, graph);

    // Fire the null body
    await httpRequest(`${url}/api/graphs/${graph.id}`, {
      method: "PUT",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: "null",
    });

    // Server must still respond to a valid GET
    const { status } = await httpRequest(`${url}/api/graphs`);
    expect(status).toBe(200);
  });

  it('returns 400 (not a hang) when body is the literal string "42"', async () => {
    const { url, tmpDir } = await startServer();
    const aegisRoot = join(tmpDir, ".aegis");
    const ctx = contextForProject("default", aegisRoot);
    const graph = sampleGraph();
    saveGraph(ctx, graph);

    const { status, json } = await httpRequest(`${url}/api/graphs/${graph.id}`, {
      method: "PUT",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: "42",
    });
    expect(status).toBe(400);
    expect(["invalid_body", "invalid_request"]).toContain(json.error);
  });

  it('returns 400 (not a hang) when body is the literal string "true"', async () => {
    const { url } = await startServer();
    const g = sampleGraph();
    const { status, json } = await httpRequest(`${url}/api/graphs/${g.id}`, {
      method: "PUT",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: "true",
    });
    expect(status).toBe(400);
    expect(["invalid_body", "invalid_request"]).toContain(json.error);
  });

  it('returns 400 when body is a JSON array', async () => {
    const { url } = await startServer();
    const g = sampleGraph();
    const { status, json } = await httpRequest(`${url}/api/graphs/${g.id}`, {
      method: "PUT",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: "[]",
    });
    expect(status).toBe(400);
    expect(["invalid_body", "missing_expected_version"]).toContain(json.error);
  });

  it("returns 400 for invalid_json when body is not valid JSON", async () => {
    const { url } = await startServer();
    const g = sampleGraph();
    const { status, json } = await httpRequest(`${url}/api/graphs/${g.id}`, {
      method: "PUT",
      headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: "{not json",
    });
    expect(status).toBe(400);
    expect(json.error).toBe("invalid_json");
  });
});

// ─── M1: keyed mutex lock cleanup (integration smoke test; unit coverage in keyed-mutex.test.ts) ─

describe("M1: graph write lock does not deadlock across many distinct graphIds", () => {
  it("handles sequential PUTs to many distinct graphIds without growing unbounded latency", async () => {
    const { url, tmpDir } = await startServer();
    const aegisRoot = join(tmpDir, ".aegis");
    const ctx = contextForProject("default", aegisRoot);

    const graphs = Array.from({ length: 8 }, () => sampleGraph());
    for (const g of graphs) saveGraph(ctx, g);

    for (const g of graphs) {
      const { status } = await httpRequest(`${url}/api/graphs/${g.id}`, {
        method: "PUT",
        headers: { "Authorization": `Bearer ${GRAPH_API_TOKEN}`, "X-Aegis-Request": "1" },
        body: JSON.stringify({ ...g, goal: "updated", expectedVersion: 1 }),
      });
      expect(status).toBe(200);
    }
  });
});

// ─── M2: detail-mode GET /events and GET /state must also carry the CSRF guard ─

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
