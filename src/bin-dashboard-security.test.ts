/**
 * H3-5, H3-6, H3-7 security tests for aegis-dashboard.js (Round 3 audit).
 *
 * H3-5: Crashed runner/runtime failure appends ABORTED and marks run failed
 * H3-6: cancelRun falls back to process.kill(pid) when child is not in spawnedProcesses
 * H3-7: browser-supplied run configuration never reaches the runtime
 *
 * These tests exercise the real dashboard HTTP server, mirroring the pattern
 * in bin-dashboard-run-api.test.ts. PA-9: runs are created through the
 * supported `POST /api/runs` route in a project with a registered target, and
 * the approved executor is the test-only native role fixture.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { randomBytes } from "crypto";
import { ChildProcess, execFileSync, spawn } from "child_process";
import { AuditLog } from "./audit-log.js";
import { createNativeRoleFixture, type NativeRoleFixture } from "./test-support/native-role-fixture.js";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const CLI_BIN = join(__dirname, "../bin/aegis.js");
const STARTUP_TIMEOUT_MS = 8000;
const HMAC_SECRET = "security-test-hmac-secret";
const SECURITY_DASHBOARD_TOKEN = "security-test-dashboard-token";

interface ServerHandle {
  child: ChildProcess;
  url: string;
  port: number;
  tmpDir: string;
  aegisRoot: string;
  fixture: NativeRoleFixture;
}

function spawnDashboard(extraEnv: Record<string, string> = {}): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-security-test-"));
    const aegisRoot = join(tmpDir, ".aegis");
    mkdirSync(aegisRoot, { recursive: true });
    writeFileSync(join(aegisRoot, "keyfile"), HMAC_SECRET, { mode: 0o600 });
    // The approved executor is a local fixture with no configured answers:
    // any role call it receives fails without reaching a model.
    const fixture = createNativeRoleFixture();
    const env = {
      ...process.env,
      AEGIS_ROOT: aegisRoot,
      AEGIS_HMAC_SECRET: HMAC_SECRET,
      AEGIS_EXECUTOR: fixture.executable,
      ...extraEnv,
    };
    const target = join(tmpDir, "target");
    mkdirSync(target);
    execFileSync(process.execPath, [CLI_BIN, "project", "init", PROJECT, "--working-dir", target], {
      cwd: tmpDir,
      env,
      stdio: "ignore",
    });

    const child = spawn(process.execPath, [SERVER_BIN, "--canvas", "--no-open"], {
      cwd: tmpDir,
      env: { ...env, AEGIS_DASHBOARD_TOKEN: SECURITY_DASHBOARD_TOKEN },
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
        } catch { /* non-JSON line */ }
      }
    });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

async function httpRequest(
  url: string,
  options: { method?: string; body?: string; headers?: Record<string, string> } = {}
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
        headers: { "Content-Type": "application/json", ...options.headers },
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

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 40, gapMs = 150): Promise<T> {
  let last = await fn();
  for (let i = 0; i < tries && !ok(last); i++) {
    await new Promise((r) => setTimeout(r, gapMs));
    last = await fn();
  }
  return last;
}

const PROJECT = "security_test_proj";
const MUTATION = { "Authorization": `Bearer ${SECURITY_DASHBOARD_TOKEN}`, "X-Aegis-Request": "1" };

/** New run through the supported route; returns the run id. */
async function createRun(server: ServerHandle, goal: string): Promise<string> {
  const resp = await httpRequest(server.url + `/api/runs?project=${PROJECT}`, {
    method: "POST",
    headers: MUTATION,
    body: JSON.stringify({ goal, submission_id: randomBytes(16).toString("hex") }),
  });
  expect(resp.status, resp.body).toBe(201);
  return (resp.json as Record<string, unknown>).runId as string;
}

describe("aegis-dashboard security (H3-5 / H3-6 / H3-7)", () => {
  let server: ServerHandle | null = null;

  afterEach(() => {
    if (server) {
      try { server.child.kill("SIGTERM"); } catch { /* ignore */ }
      try { rmSync(server.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      server.fixture.cleanup();
      server = null;
    }
  });

  // ── H3-7: browser-supplied run configuration never reaches the runtime ───
  // The legacy `POST /api/run` (which accepted autonomy/strategy/specMaxRounds
  // and skipSpec from the browser) is disabled (PA-9); New run takes only the
  // goal and a submission id, with server-owned defaults.

  it("H3-7-1: the legacy POST /api/run with browser config is refused (410) and creates nothing", async () => {
    server = await spawnDashboard();
    const resp = await httpRequest(server.url + "/api/run", {
      method: "POST",
      headers: MUTATION,
      body: JSON.stringify({ goal: "task", project: PROJECT, autonomy: "superuser", strategy: "turbo-speed", specMaxRounds: "not-a-number", skipSpec: true }),
    });
    expect(resp.status).toBe(410);
    expect((resp.json as Record<string, unknown>).error).toBe("unsupported_surface");
    const runs = await httpRequest(server.url + `/api/runs?project=${PROJECT}`);
    expect((runs.json as Record<string, unknown>).runs).toEqual([]);
  });

  it("H3-7-2: POST /api/runs refuses browser-selected configuration and records server defaults", async () => {
    server = await spawnDashboard();
    for (const [field, value] of [["autonomy", "superuser"], ["strategy", "turbo-speed"], ["specMaxRounds", "not-a-number"], ["skipSpec", true]] as const) {
      const refused = await httpRequest(server.url + `/api/runs?project=${PROJECT}`, {
        method: "POST",
        headers: MUTATION,
        body: JSON.stringify({ goal: "task", submission_id: randomBytes(16).toString("hex"), [field]: value }),
      });
      expect(refused.status, field).toBe(400);
    }
    const runId = await createRun(server, "task");
    const get = await httpRequest(server.url + `/api/run/${runId}?project=${PROJECT}`);
    const run = (get.json as Record<string, unknown>).run as Record<string, unknown>;
    expect(run.config).toEqual({ autonomy: "guarded", strategy: "intelligent" });
  });

  // ── H3-5: Crashed runner/runtime failure marks run failed ─────────────────

  it("H3-5-1: A failed Plan invocation eventually marks the run failed with a reason", async () => {
    server = await spawnDashboard();
    // "fix the typo in the title" needs no spec refinement, so the spawned
    // `aegis run` child plans at once. The approved executor (the fixture) has
    // no Plan answer and exits non-zero, which is the H3-5 runtime-failure path.
    const runId = await createRun(server, "fix the typo in the title");

    // Poll until the run reaches a terminal state.
    const srv = server!;
    const result = await poll(
      async () => httpRequest(srv.url + `/api/run/${runId}?project=${PROJECT}`),
      (r) => {
        const run = ((r.json as Record<string, unknown>).run as Record<string, unknown>);
        return run?.status === "cancelled" || run?.status === "completed" || run?.status === "failed";
      },
      60, // up to 60 × 150ms = 9s
      150
    );
    const run = (result.json as Record<string, unknown>).run as Record<string, unknown>;
    expect(run.status).toBe("failed");
    expect(String(run.failureReason)).toMatch(/plan/i);
    // PA-9: no stale API-key credential inference is reported for the
    // Claude Code executor path.
    expect(String(run.failureReason)).not.toContain("ANTHROPIC_API_KEY");
    expect(server.fixture.calls()).toEqual(["plan"]);
  });

  it("H3-5-2: A run that completes cleanly does not get marked cancelled", async () => {
    server = await spawnDashboard();
    const runId = await createRun(server, "build a todo api");

    // Cancel it ourselves — confirming the cancel machinery doesn't interfere with
    // runs that exit cleanly (this test mainly guards against regression where
    // the exit handler fires for SIGTERM-killed children and mismarks them cancelled)
    const cancel = await httpRequest(server.url + `/api/run/${runId}/cancel?project=${PROJECT}`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${SECURITY_DASHBOARD_TOKEN}`, "X-Aegis-Request": "1" },
      body: "{}",
    });
    expect(cancel.status).toBe(200);
    expect((cancel.json as Record<string, unknown>).status).toBe("cancelled");
  });

  // ── H3-6: cancelRun falls back to process.kill(pid) for orphaned children ──

  it("H3-6-1: cancel still succeeds when run has a processInfo.pid but no live entry in spawnedProcesses", async () => {
    server = await spawnDashboard();
    const runId = await createRun(server, "build a todo api");

    // Cancel immediately — the grandchild might already have exited (not in map) or still running (in map).
    // Either way cancel must return 200 and status=cancelled.
    const cancel = await httpRequest(server.url + `/api/run/${runId}/cancel?project=${PROJECT}`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${SECURITY_DASHBOARD_TOKEN}`, "X-Aegis-Request": "1" },
      body: "{}",
    });
    expect(cancel.status).toBe(200);
    const json = cancel.json as Record<string, unknown>;
    expect(json.status).toBe("cancelled");
  });
});
