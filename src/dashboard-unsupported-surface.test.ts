/**
 * PA-9 (PA9-A) dashboard surface.
 *
 * The unsupported hidden mutation routes are disabled in both server modes:
 * each answers HTTP 410 `unsupported_surface` before reading the request body,
 * writing any file, saving a graph or plan, spawning a runner, probing a
 * provider, or making any network request — with or without valid request
 * credentials. The supported New run route (`POST /api/runs`) and the
 * governance routes backed by canonical core writers stay available, and an
 * unbound dashboard run is refused by the same runtime rule as the CLI.
 */
import { afterEach, describe, expect, it } from "vitest";
import { ChildProcess, execFileSync, spawn } from "child_process";
import { createHash, randomBytes } from "crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { createServer, type Server as NetServer } from "http";
import type { AddressInfo } from "net";
import { tmpdir } from "os";
import { join } from "path";
import http from "http";
import { createNativeRoleFixture, type NativeRoleFixture } from "./test-support/native-role-fixture.js";

const ROOT = process.cwd();
const SERVER_BIN = join(ROOT, "bin", "aegis-dashboard.js");
const CLI = join(ROOT, "bin", "aegis.js");
const SECRET = "pa9-unsupported-surface-secret";
const TOKEN = "pa9-unsupported-surface-token";
const PROJECT = "pa9_surface";

const AUTH = { Authorization: `Bearer ${TOKEN}`, "X-Aegis-Request": "1", "Content-Type": "application/json" };

/** Every disabled route, with a body that the old handler would have acted on. */
const DISABLED: Array<{ method: string; path: string; body: (probeUrl: string) => unknown }> = [
  { method: "POST", path: "/api/run", body: () => ({ goal: "fix the typo in the title", project: PROJECT, skipSpec: true }) },
  { method: "POST", path: "/api/graphs", body: () => ({ graph: { id: "graph_x", goal: "g", nodes: [], edges: [] } }) },
  { method: "PUT", path: "/api/graphs/graph_abc", body: () => ({ expectedVersion: 1, graph: {} }) },
  { method: "POST", path: "/api/graphs/graph_abc/validate", body: () => ({ graph: {} }) },
  { method: "POST", path: "/api/plan", body: () => ({ plan: { goal: "g", nodes: [] }, version: 0 }) },
  { method: "POST", path: "/api/plan/validate", body: () => ({ plan: { goal: "g", nodes: [] } }) },
  { method: "PUT", path: "/api/settings/providers/ollama", body: (probeUrl) => ({ baseUrl: probeUrl, enabled: true }) },
  { method: "POST", path: "/api/settings/providers/ollama/probe", body: (probeUrl) => ({ baseUrl: probeUrl }) },
];

interface Handle { child: ChildProcess; url: string; dir: string; aegisRoot: string; fixture: NativeRoleFixture }
interface Resp { status: number; body: string; json: any }

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) {
    try { cleanups.pop()!(); } catch { /* ignore */ }
  }
});

function processLinesForParent(parentPid: number | undefined): string[] {
  if (parentPid === undefined) return [];
  return execFileSync("ps", ["-axo", "ppid,pid,command"], { encoding: "utf8" })
    .split("\n").map((l) => l.trim()).filter((l) => l.startsWith(`${parentPid} `));
}

async function startDashboard(mode: "canvas" | "detail", opts: { bound?: boolean } = {}): Promise<Handle> {
  const dir = mkdtempSync(join(tmpdir(), "aegis-pa9-surface-"));
  const aegisRoot = join(dir, ".aegis");
  const fixture = createNativeRoleFixture();
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); fixture.cleanup(); });
  const env = { ...process.env, AEGIS_ROOT: aegisRoot, AEGIS_HMAC_SECRET: SECRET, AEGIS_EXECUTOR: fixture.executable };
  const initArgs = ["project", "init", PROJECT];
  if (opts.bound !== false) {
    const target = join(dir, "target");
    mkdirSync(target);
    initArgs.push("--working-dir", target);
  }
  execFileSync(process.execPath, [CLI, ...initArgs], { cwd: dir, env, stdio: "ignore" });
  // A plan file the old plan editor would have overwritten.
  mkdirSync(join(dir, ".aegis"), { recursive: true });
  writeFileSync(join(dir, ".aegis", "current-plan.yml"), JSON.stringify({ goal: "keep me", nodes: [] }));
  const args = mode === "canvas" ? ["--canvas", "--no-open"] : ["--exec", "exec_placeholder", "--no-open"];
  const child = spawn(process.execPath, [SERVER_BIN, ...args], {
    cwd: dir,
    env: { ...env, AEGIS_DASHBOARD_TOKEN: TOKEN },
    stdio: ["pipe", "pipe", "pipe"],
  });
  cleanups.push(() => child.kill("SIGTERM"));
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("dashboard startup timed out")), 8000);
    let out = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      for (const line of out.split("\n")) {
        try {
          const info = JSON.parse(line);
          if (info.url) { clearTimeout(timer); resolve(info.url); return; }
        } catch { /* not the startup line */ }
      }
    });
    child.on("error", reject);
  });
  return { child, url, dir, aegisRoot, fixture };
}

function request(url: string, method: string, headers: Record<string, string>, body?: string): Promise<Resp> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: u.hostname, port: Number(u.port), path: u.pathname + u.search, method, headers }, (res) => {
      let text = "";
      res.on("data", (c) => { text += c; });
      res.on("end", () => {
        let json: unknown = null;
        try { json = JSON.parse(text); } catch { /* non-JSON */ }
        resolve({ status: res.statusCode ?? 0, body: text, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/** Path → sha256 of every file under `dir` (directories included as markers). */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const entry of readdirSync(d)) {
      const p = join(d, entry);
      if (statSync(p).isDirectory()) { out[p] = "dir"; walk(p); }
      else out[p] = createHash("sha256").update(readFileSync(p)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

async function loopbackProbeTarget(): Promise<{ url: string; hits: () => number; close: () => Promise<void> }> {
  let hits = 0;
  const server: NetServer = createServer((_req, res) => { hits += 1; res.end("{}"); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, hits: () => hits, close: () => new Promise((r) => server.close(() => r())) };
}

describe.each(["canvas", "detail"] as const)("PA9-A disabled hidden write routes (%s mode)", (mode) => {
  it("7–9, 12. every disabled route answers 410 unsupported_surface, with or without credentials, before any effect", async () => {
    const server = await startDashboard(mode);
    const probe = await loopbackProbeTarget();
    cleanups.push(() => { void probe.close(); });
    const before = snapshot(server.dir);

    for (const route of DISABLED) {
      const body = JSON.stringify(route.body(probe.url));
      for (const headers of [AUTH, { "Content-Type": "application/json" }, {}]) {
        const r = await request(server.url + route.path, route.method, headers, body);
        expect(r.status, `${route.method} ${route.path}`).toBe(410);
        expect(r.json, `${route.method} ${route.path}`).toMatchObject({ error: "unsupported_surface", reason: "unsupported_surface" });
      }
    }

    // No file was written or changed anywhere under the root (audit log,
    // approvals, decisions, graphs, runs, provider settings, plan file).
    expect(snapshot(server.dir)).toEqual(before);
    // No runner was spawned and no provider endpoint was contacted.
    expect(processLinesForParent(server.child.pid).filter((l) => l.includes("aegis.js"))).toEqual([]);
    expect(probe.hits()).toBe(0);
    expect(server.fixture.calls()).toEqual([]);
    // The server is still healthy.
    expect((await request(server.url + "/healthz", "GET", {})).status).toBe(200);
  }, 30000);

  it("retained diagnostic reads still answer (not 410): GET /api/graphs, /api/plan, /api/settings/providers", async () => {
    const server = await startDashboard(mode);
    for (const path of ["/api/graphs", "/api/plan", "/api/settings/providers"]) {
      const r = await request(server.url + path, "GET", {});
      expect(r.status, path).not.toBe(410);
    }
  }, 30000);
});

describe("PA9-A supported dashboard routes stay supported", () => {
  it("10–11. POST /api/runs creates and starts a run; cancellation, spec, challenge, approval and governance routes are not disabled", async () => {
    const server = await startDashboard("canvas");
    const created = await request(server.url + `/api/runs?project=${PROJECT}`, "POST", AUTH,
      JSON.stringify({ goal: "build a todo api", submission_id: randomBytes(16).toString("hex") }));
    expect(created.status, created.body).toBe(201);
    expect(created.json.runner).toBe("started");
    const runId = created.json.runId as string;
    const executionId = created.json.executionId as string;

    let state: Resp;
    for (let i = 0; i < 60; i++) {
      state = await request(server.url + `/api/run/${runId}?project=${PROJECT}`, "GET", {});
      if (state.json?.run?.status === "spec_refining") break;
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(state!.json.run.status).toBe("spec_refining");

    const spec = await request(server.url + `/api/execution/${executionId}/spec?project=${PROJECT}`, "GET", {});
    expect(spec.status).toBe(200);
    for (const [method, path] of [
      ["POST", `/api/execution/${executionId}/spec-reply?project=${PROJECT}`],
      ["POST", `/api/execution/${executionId}/spec-confirm?project=${PROJECT}`],
      ["POST", `/api/execution/${executionId}/challenge?project=${PROJECT}`],
      ["POST", `/approve?project=${PROJECT}`],
      ["POST", `/api/execution/${executionId}/acceptance?project=${PROJECT}`],
      ["POST", `/api/execution/${executionId}/feedback?project=${PROJECT}`],
      ["POST", `/api/execution/${executionId}/owner-signoff?project=${PROJECT}`],
      ["GET", `/api/execution/${executionId}/governance?project=${PROJECT}`],
    ] as const) {
      const r = await request(server.url + path, method, AUTH, method === "POST" ? "{}" : undefined);
      expect(r.status, `${method} ${path}`).not.toBe(410);
      expect(r.json?.error, `${method} ${path}`).not.toBe("unsupported_surface");
    }

    const cancel = await request(server.url + `/api/run/${runId}/cancel?project=${PROJECT}`, "POST", AUTH, JSON.stringify({ executionId }));
    expect(cancel.status, cancel.body).toBe(200);
    expect(cancel.json.status).toBe("cancelled");
  }, 40000);

  it("14. an unbound dashboard New run is refused by the same runtime rule, before any role call", async () => {
    const server = await startDashboard("canvas", { bound: false });
    server.fixture.respondStructured("spec", { phase: "asking", questions: ["Who?"] });
    const created = await request(server.url + `/api/runs?project=${PROJECT}`, "POST", AUTH,
      JSON.stringify({ goal: "ship the widget", submission_id: randomBytes(16).toString("hex") }));
    expect(created.status, created.body).toBe(201);
    const runId = created.json.runId as string;
    let run: any;
    for (let i = 0; i < 60; i++) {
      run = (await request(server.url + `/api/run/${runId}?project=${PROJECT}`, "GET", {})).json?.run;
      if (run?.status === "failed") break;
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(run.status).toBe("failed");
    expect(run.failureReason).toContain("target_working_directory_required");
    expect(run.boundWorkspace).toBeUndefined();
    expect(server.fixture.calls()).toEqual([]);
    const audit = readFileSync(join(server.aegisRoot, "projects", PROJECT, "audit-log.jsonl"), "utf8");
    expect(audit).not.toContain("ROLE_INVOCATION_DECISION");
    expect(audit).not.toContain("PLAN_CREATED");
    expect(existsSync(join(server.aegisRoot, "projects", PROJECT, "approvals"))
      ? readdirSync(join(server.aegisRoot, "projects", PROJECT, "approvals")) : []).toEqual([]);
  }, 40000);
});

describe("PA9-A refusal is structural", () => {
  const source = readFileSync(SERVER_BIN, "utf8");

  it("both server request handlers refuse unsupported routes before any other routing", () => {
    const handlers = source.split("const server = http.createServer((req, res) => {").slice(1);
    expect(handlers).toHaveLength(2);
    for (const handler of handlers) {
      const guard = handler.indexOf("denyIfUnsupportedSurface(res, method, pathname)");
      expect(guard).toBeGreaterThan(-1);
      const firstRoute = handler.search(/pathname ===|pathname\.match|pathname\.startsWith|dispatch\w+\(/);
      expect(guard).toBeLessThan(firstRoute);
    }
  });

  it("no environment variable or flag re-enables a disabled route", () => {
    const start = source.indexOf("const UNSUPPORTED_SURFACE_ROUTES");
    const end = source.indexOf("function denyIfInvalidMutationHeader");
    const block = source.slice(start, end);
    expect(block).not.toMatch(/process\.env|argv/);
  });
});
