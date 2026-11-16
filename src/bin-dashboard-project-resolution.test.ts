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
 *
 * PA-9: runs are created through the supported `POST /api/runs` route (the
 * legacy `POST /api/run` is disabled), each root registers a target working
 * directory, and the approved executor is the test-only native role fixture.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, execFileSync, spawn } from "child_process";
import { randomBytes } from "crypto";
import { createNativeRoleFixture, type NativeRoleFixture } from "./test-support/native-role-fixture.js";
import { registerTestTarget } from "./test-support/test-target.js";
import { AuditLog } from "./audit-log.js";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const CLI_BIN = join(__dirname, "../bin/aegis.js");
const STARTUP_TIMEOUT_MS = 8000;
const HMAC_SECRET = "project-resolution-test-secret";
const PROJ_RES_TOKEN = "proj-res-dashboard-token";

interface ServerHandle {
  child: ChildProcess;
  url: string;
  port: number;
  tmpDir: string;
  aegisRoot: string;
  fixture: NativeRoleFixture;
}

function processLinesForParent(parentPid: number | undefined): string[] {
  if (parentPid === undefined) return [];
  const out = execFileSync("ps", ["-axo", "ppid,pid,command"], { encoding: "utf8" });
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith(`${parentPid} `));
}

/**
 * A canvas server over a legacy flat `.aegis/` whose own project.json names a
 * target; `initProject` instead runs `aegis project init <name> --working-dir`.
 */
function spawnDashboard(initProject?: string): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-projres-test-"));
    const aegisRoot = join(tmpDir, ".aegis");
    mkdirSync(aegisRoot, { recursive: true });
    writeFileSync(join(aegisRoot, "keyfile"), HMAC_SECRET, { mode: 0o600 });
    const fixture = createNativeRoleFixture();
    const env = { ...process.env, AEGIS_ROOT: aegisRoot, AEGIS_HMAC_SECRET: HMAC_SECRET, AEGIS_EXECUTOR: fixture.executable };
    const target = join(tmpDir, "target");
    if (initProject === undefined) {
      registerTestTarget(aegisRoot, target);
    } else {
      mkdirSync(target);
      execFileSync(process.execPath, [CLI_BIN, "project", "init", initProject, "--working-dir", target], { cwd: tmpDir, env, stdio: "ignore" });
    }

    const child = spawn(process.execPath, [SERVER_BIN, "--canvas", "--no-open"], {
      cwd: tmpDir,
      env: { ...env, AEGIS_DASHBOARD_TOKEN: PROJ_RES_TOKEN },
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
            resolve({ child, url: info.url, port: info.port, tmpDir, aegisRoot, fixture });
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

/** New run through the supported route; no `project` follows the server's implicit selection. */
function createRun(server: ServerHandle, project?: string): Promise<{ status: number; body: string; json: unknown }> {
  return httpRequest(server.url + `/api/runs${project === undefined ? "" : `?project=${project}`}`, {
    method: "POST",
    body: JSON.stringify({ goal: "build a todo api", submission_id: randomBytes(16).toString("hex") }),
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
      server.fixture.cleanup();
      server = null;
    }
  });

  it("1. POST /api/runs without a project selection spawns a child with no --project flag", async () => {
    server = await spawnDashboard();
    const create = await createRun(server);
    expect(create.status).toBe(201);

    const aegisRunLine = processLinesForParent(server.child.pid).find((l) => l.includes("aegis.js") && l.includes("run"));
    expect(aegisRunLine).toBeDefined();
    expect(aegisRunLine).not.toContain("--project");
  });

  it("2. GET /api/runs (no ?project=) still lists a run created without a project, even after its spawned child has written to disk", async () => {
    server = await spawnDashboard();
    const create = await createRun(server);
    expect(create.status).toBe(201);
    const runId = (create.json as Record<string, unknown>).runId as string;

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
    const create = await createRun(server);
    const runId = (create.json as Record<string, unknown>).runId as string;

    await poll(
      async () => (await httpRequest(server!.url + `/api/run/${runId}`)).json as Record<string, any>,
      (s) => s?.run?.executionId !== undefined || s?.run?.status !== "draft"
    );

    const resp = await httpRequest(server.url + `/api/run/${runId}`);
    expect(resp.status).toBe(200);
    expect((resp.json as Record<string, unknown> as any).run.id).toBe(runId);
  });

  it("4. POST /api/runs WITH an explicit project still spawns the child with --project <name> (no regression)", async () => {
    server = await spawnDashboard("explicit_proj");
    const create = await createRun(server, "explicit_proj");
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
      server.fixture.cleanup();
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

// AEG-007: a node's output is read from the SELECTED project, like every other
// execution read. Two projects hold the same execution id and node id; before
// the fix the stream for Beta replayed the startup project's (Alpha's) output.
describe("AEG-007: GET /api/node/:id/output resolves against the selected project", () => {
  const EXEC = "exec_shared_fixture";
  let child: ChildProcess | null = null;
  let tmpDir: string | null = null;

  afterEach(() => {
    try { child?.kill("SIGKILL"); } catch { /* ignore */ }
    child = null;
    if (tmpDir) { try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } }
    tmpDir = null;
  });

  /** Two projects with one completed node each; the server starts on Alpha. */
  async function startTwoProjectServer(): Promise<string> {
    tmpDir = mkdtempSync(join(tmpdir(), "aegis-nodeout-test-"));
    const state = join(tmpDir, ".aegis");
    const dirs: Record<string, string> = {};
    for (const project of ["Alpha", "Beta"]) {
      const dir = join(state, "projects", project);
      dirs[project] = dir;
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "project.json"), JSON.stringify({ name: project, createdAt: new Date().toISOString(), workingDirectory: tmpDir }));
      writeFileSync(join(dir, "keyfile"), HMAC_SECRET, { mode: 0o600 });
      const log = new AuditLog(join(dir, "audit-log.jsonl"), HMAC_SECRET);
      log.append("PLAN_CREATED", EXEC, { goal: `${project} goal`, risk_level: "L1", node_count: 1, nodes: ["n1"], approved_by: "human" });
      log.append("NODE_STARTED", EXEC, { node_id: "n1", node_name: "Fixture", node_type: "research", model: "fixture" });
      log.append("NODE_COMPLETED", EXEC, { node_id: "n1", status: "completed", tokens_used: 0, output_preview: `${project.toUpperCase()}_OUTPUT` });
    }
    writeFileSync(join(state, "aegis.json"), JSON.stringify({ activeProject: "Alpha", projects: { Alpha: {}, Beta: {} } }));
    const spawned = spawn(process.execPath, [SERVER_BIN, "--canvas", "--no-open"], {
      cwd: tmpDir,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin", AEGIS_ROOT: state, AEGIS_PROJECT: "Alpha", AEGIS_PROJECT_NAME: "Alpha",
        AEGIS_AUDIT_LOG: join(dirs["Alpha"]!, "audit-log.jsonl"), AEGIS_APPROVALS_DIR: join(dirs["Alpha"]!, "approvals"),
        AEGIS_DECISIONS_DIR: join(dirs["Alpha"]!, "decisions"), AEGIS_HMAC_SECRET: HMAC_SECRET, AEGIS_DASHBOARD_TOKEN: PROJ_RES_TOKEN,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child = spawned;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("server startup timed out")), STARTUP_TIMEOUT_MS);
      let stdout = "";
      spawned.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        for (const line of stdout.split("\n")) {
          try { const info = JSON.parse(line); if (info.url) { clearTimeout(timer); resolve(new URL(info.url).origin); return; } } catch { /* non-JSON line */ }
        }
      });
      spawned.on("error", (err) => { clearTimeout(timer); reject(err); });
    });
  }

  /** Read one output stream up to its node-status frame (the end of the replay). */
  async function replayFrames(url: string): Promise<{ status: number; frames: string }> {
    const resp = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!resp.body || resp.status !== 200) return { status: resp.status, frames: await resp.text() };
    const reader = resp.body.getReader();
    let frames = "";
    while (!frames.includes("node-status")) {
      const { done, value } = await reader.read();
      if (done) break;
      frames += new TextDecoder().decode(value);
    }
    await reader.cancel();
    return { status: resp.status, frames };
  }

  it("serves each project its own recorded output for the same execution and node ids", async () => {
    const base = await startTwoProjectServer();
    const out = `${base}/api/node/n1/output?exec=${EXEC}`;

    const beta = await replayFrames(`${out}&project=Beta`);
    expect(beta.status).toBe(200);
    expect(beta.frames).toContain("BETA_OUTPUT");
    expect(beta.frames).not.toContain("ALPHA_OUTPUT");
    expect(beta.frames).toContain('"status":"COMPLETED"');

    for (const url of [out, `${out}&project=Alpha`]) {
      const alpha = await replayFrames(url);
      expect(alpha.frames).toContain("ALPHA_OUTPUT");
      expect(alpha.frames).not.toContain("BETA_OUTPUT");
      expect(alpha.frames).toContain('"status":"COMPLETED"');
    }
  });

  it("refuses an invalid project name instead of falling back to the startup project", async () => {
    const base = await startTwoProjectServer();
    const resp = await fetch(`${base}/api/node/n1/output?exec=${EXEC}&project=..%2Fx`, { signal: AbortSignal.timeout(4000) });
    expect(resp.status).toBe(400);
    expect(await resp.text()).not.toContain("ALPHA_OUTPUT");
  });

  it("the page asks for the output of the project it has selected", () => {
    const html = readFileSync(join(__dirname, "../bin/dashboard.html"), "utf8");
    const start = html.indexOf("function connectOutput(");
    const body = html.slice(start, html.indexOf("\n}\n", start));
    expect(body).toContain("withProject(`${path}?exec=${encodeURIComponent(app.runId)}`)");
  });
});
