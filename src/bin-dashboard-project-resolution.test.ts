/**
 * BUG 4 (v0.4.1 e2e fix) regression tests.
 *
 * Root cause: `spawnRunner` in bin/aegis-dashboard.js always passed the
 * *resolved* `ctx.name` (e.g. "default") as an explicit `--project` flag to
 * the spawned `aegis.js run` child, even when the original HTTP request had
 * no `project` field at all. `resolveProject()` treats those two cases
 * differently (project-context.ts): an *implicit* request on an unmigrated
 * flat `.aegis/` resolves to the flat legacy paths, while an *explicit*
 * `--project default` always resolves to the nested `projects/default/`
 * layout — and just touching that nested layout (e.g. via `patchRun`)
 * permanently flips `isLegacyLayout()` to false for the whole `.aegis/`
 * root. That made runs created without an explicit project disappear from
 * `GET /api/runs` (no `?project=`) the moment their spawned child touched
 * disk. The fix makes `spawnRunner` pass through the raw, possibly
 * `undefined` project value instead of `ctx.name`, so the child performs the
 * same implicit resolution as the parent.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, execFileSync, spawn } from "child_process";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const STARTUP_TIMEOUT_MS = 8000;
const HMAC_SECRET = "project-resolution-test-secret";
const PROJ_RES_TOKEN = "proj-res-dashboard-token";

interface ServerHandle {
  child: ChildProcess;
  url: string;
  port: number;
  tmpDir: string;
  aegisRoot: string;
}

function processLinesForParent(parentPid: number | undefined): string[] {
  if (parentPid === undefined) return [];
  const out = execFileSync("ps", ["-axo", "ppid,pid,command"], { encoding: "utf8" });
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith(`${parentPid} `));
}

function spawnDashboard(): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-projres-test-"));
    const aegisRoot = join(tmpDir, ".aegis");
    mkdirSync(aegisRoot, { recursive: true });
    writeFileSync(join(aegisRoot, "keyfile"), HMAC_SECRET, { mode: 0o600 });

    const child = spawn(process.execPath, [SERVER_BIN, "--canvas", "--no-open"], {
      cwd: tmpDir,
      env: { ...process.env, AEGIS_ROOT: aegisRoot, AEGIS_HMAC_SECRET: HMAC_SECRET, AEGIS_DASHBOARD_TOKEN: PROJ_RES_TOKEN },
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
            resolve({ child, url: info.url, port: info.port, tmpDir, aegisRoot });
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
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${PROJ_RES_TOKEN}`, "X-Aegis-Request": "1" },
      },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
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

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 40, gapMs = 150): Promise<T> {
  let last = await fn();
  for (let i = 0; i < tries && !ok(last); i++) {
    await new Promise((r) => setTimeout(r, gapMs));
    last = await fn();
  }
  return last;
}

describe("BUG 4: dashboard runs created without an explicit project must not disappear", () => {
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

  it("1. POST /api/run without a project field spawns a child with no --project flag", async () => {
    server = await spawnDashboard();
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      body: JSON.stringify({ goal: "fix the typo in the title", skipSpec: true }),
    });
    expect(create.status).toBe(201);

    const aegisRunLine = processLinesForParent(server.child.pid).find((l) => l.includes("aegis.js") && l.includes("run"));
    expect(aegisRunLine).toBeDefined();
    expect(aegisRunLine).not.toContain("--project");
  });

  it("2. GET /api/runs (no ?project=) still lists a run created without a project, even after its spawned child has written to disk", async () => {
    server = await spawnDashboard();
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      body: JSON.stringify({ goal: "fix the typo in the title", skipSpec: true }),
    });
    expect(create.status).toBe(201);
    const runId = (create.json as Record<string, unknown>).run_id as string;

    // Give the spawned grandchild (which independently re-resolves the
    // project context) time to start and patch the run record at least once.
    await poll(
      async () => (await httpRequest(server!.url + `/api/run/${runId}`)).json as Record<string, any>,
      (s) => s?.run?.executionId !== undefined || s?.run?.status !== "draft"
    );

    const resp = await httpRequest(server.url + "/api/runs");
    expect(resp.status).toBe(200);
    const runs = (resp.json as Record<string, unknown>).runs as Array<Record<string, unknown>>;
    expect(runs.some((r) => r.id === runId)).toBe(true);

    // The legacy flat layout must not have been silently migrated by the
    // child touching `projects/default/`.
    expect(existsSync(join(server.aegisRoot, "projects"))).toBe(false);
  });

  it("3. GET /api/run/:id (no ?project=) still finds a run created without a project after its child runs", async () => {
    server = await spawnDashboard();
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      body: JSON.stringify({ goal: "fix the typo in the title", skipSpec: true }),
    });
    const runId = (create.json as Record<string, unknown>).run_id as string;

    await poll(
      async () => (await httpRequest(server!.url + `/api/run/${runId}`)).json as Record<string, any>,
      (s) => s?.run?.executionId !== undefined || s?.run?.status !== "draft"
    );

    const resp = await httpRequest(server.url + `/api/run/${runId}`);
    expect(resp.status).toBe(200);
    expect((resp.json as Record<string, unknown> as any).run.id).toBe(runId);
  });

  it("4. POST /api/run WITH an explicit project still spawns the child with --project <name> (no regression)", async () => {
    server = await spawnDashboard();
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      body: JSON.stringify({ goal: "fix the typo in the title", project: "explicit_proj", skipSpec: true }),
    });
    expect(create.status).toBe(201);

    const aegisRunLine = processLinesForParent(server.child.pid).find((l) => l.includes("aegis.js") && l.includes("run"));
    expect(aegisRunLine).toBeDefined();
    expect(aegisRunLine).toContain("--project explicit_proj");
  });
});

describe("BUG 6: missing ?project= on a failed run lookup gets a helpful error", () => {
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

  it("1. GET /api/run/:id for an unknown run with no ?project= returns 400 missing_project_param, not 404", async () => {
    server = await spawnDashboard();
    const resp = await httpRequest(server.url + "/api/run/run_does_not_exist");
    expect(resp.status).toBe(400);
    expect((resp.json as Record<string, unknown>).error).toBe("missing_project_param");
  });

  it("2. GET /api/run/:id for an unknown run WITH ?project= still returns plain 404 run_not_found", async () => {
    server = await spawnDashboard();
    const resp = await httpRequest(server.url + "/api/run/run_does_not_exist?project=some_project");
    expect(resp.status).toBe(404);
    expect((resp.json as Record<string, unknown>).error).toBe("run_not_found");
  });
});
