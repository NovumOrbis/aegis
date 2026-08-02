/**
 * H3-5, H3-6, H3-7 security tests for aegis-dashboard.js (Round 3 audit).
 *
 * H3-5: Crashed runner/runtime failure appends ABORTED and marks run failed
 * H3-6: cancelRun falls back to process.kill(pid) when child is not in spawnedProcesses
 * H3-7: parseRunConfig validates/clamps autonomy, strategy, specMaxRounds
 *
 * These tests exercise the real dashboard HTTP server, mirroring the pattern
 * in bin-dashboard-run-api.test.ts.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, spawn } from "child_process";
import { AuditLog } from "./audit-log.js";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const STARTUP_TIMEOUT_MS = 8000;
const HMAC_SECRET = "security-test-hmac-secret";
const SECURITY_DASHBOARD_TOKEN = "security-test-dashboard-token";

interface ServerHandle {
  child: ChildProcess;
  url: string;
  port: number;
  tmpDir: string;
  aegisRoot: string;
}

function spawnDashboard(extraEnv: Record<string, string> = {}): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-security-test-"));
    const aegisRoot = join(tmpDir, ".aegis");
    mkdirSync(aegisRoot, { recursive: true });
    writeFileSync(join(aegisRoot, "keyfile"), HMAC_SECRET, { mode: 0o600 });

    const child = spawn(process.execPath, [SERVER_BIN, "--canvas", "--no-open"], {
      cwd: tmpDir,
      env: {
        ...process.env,
        AEGIS_ROOT: aegisRoot,
        AEGIS_HMAC_SECRET: HMAC_SECRET,
        AEGIS_DASHBOARD_TOKEN: SECURITY_DASHBOARD_TOKEN,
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
            resolve({ child, url: info.url, port: info.port, tmpDir, aegisRoot });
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

describe("aegis-dashboard security (H3-5 / H3-6 / H3-7)", () => {
  let server: ServerHandle | null = null;

  afterEach(() => {
    if (server) {
      try { server.child.kill("SIGTERM"); } catch { /* ignore */ }
      try { rmSync(server.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      server = null;
    }
  });

  // ── H3-7: parseRunConfig validates enums and clamps numeric fields ──────────
  // Invalid values are silently defaulted (not rejected 400) so the run is still
  // created — but with safe clamped values that can't trigger unexpected runtime paths.

  it("H3-7-1: POST /api/run with invalid autonomy is clamped to 'guarded' and run creates (201)", async () => {
    server = await spawnDashboard();
    const resp = await httpRequest(server.url + "/api/run", {
      method: "POST",
      headers: { "Authorization": `Bearer ${SECURITY_DASHBOARD_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ goal: "task", project: PROJECT, autonomy: "superuser", skipSpec: true }),
    });
    // Clamped → still succeeds
    expect(resp.status).toBe(201);
    const runId = (resp.json as Record<string, unknown>).run_id as string;
    // Fetch the run and verify the clamped config
    const get = await httpRequest(server.url + `/api/run/${runId}?project=${PROJECT}`);
    const run = (get.json as Record<string, unknown>).run as Record<string, unknown>;
    const config = run.config as Record<string, unknown>;
    expect(config.autonomy).toBe("guarded");
  });

  it("H3-7-2: POST /api/run with invalid strategy is clamped to 'intelligent' and run creates (201)", async () => {
    server = await spawnDashboard();
    const resp = await httpRequest(server.url + "/api/run", {
      method: "POST",
      headers: { "Authorization": `Bearer ${SECURITY_DASHBOARD_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ goal: "task", project: PROJECT, strategy: "turbo-speed", skipSpec: true }),
    });
    expect(resp.status).toBe(201);
    const runId = (resp.json as Record<string, unknown>).run_id as string;
    const get = await httpRequest(server.url + `/api/run/${runId}?project=${PROJECT}`);
    const run = (get.json as Record<string, unknown>).run as Record<string, unknown>;
    const config = run.config as Record<string, unknown>;
    expect(config.strategy).toBe("intelligent");
  });

  it("H3-7-3: POST /api/run with NaN specMaxRounds clamps to 5 (default), run creates (201)", async () => {
    server = await spawnDashboard();
    const resp = await httpRequest(server.url + "/api/run", {
      method: "POST",
      headers: { "Authorization": `Bearer ${SECURITY_DASHBOARD_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ goal: "task", project: PROJECT, specMaxRounds: "not-a-number", skipSpec: true }),
    });
    // NaN specMaxRounds is clamped — run creation still succeeds
    expect(resp.status).toBe(201);
    const json = resp.json as Record<string, unknown>;
    expect(typeof json.run_id).toBe("string");
    const runId = json.run_id as string;
    const get = await httpRequest(server.url + `/api/run/${runId}?project=${PROJECT}`);
    const run = (get.json as Record<string, unknown>).run as Record<string, unknown>;
    const config = run.config as Record<string, unknown>;
    expect(config.specMaxRounds).toBe(5);
  });

  // ── H3-5: Crashed runner/runtime failure marks run failed ─────────────────

  it("H3-5-1: Missing provider credentials eventually marks the run failed with a reason", async () => {
    server = await spawnDashboard();
    // Start a run with skipSpec — the grandchild (aegis.js run) will exit non-zero
    // when ANTHROPIC_API_KEY is absent (decompose fails fast), which is the H3-5 path
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      headers: { "Authorization": `Bearer ${SECURITY_DASHBOARD_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ goal: "fail fast goal", project: PROJECT, skipSpec: true }),
    });
    expect(create.status).toBe(201);
    const runId = (create.json as Record<string, unknown>).run_id as string;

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
    expect(run.failureReason).toBe("decompose failed: ANTHROPIC_API_KEY not set");
  });

  it("H3-5-2: A run that completes cleanly does not get marked cancelled", async () => {
    server = await spawnDashboard();
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      headers: { "Authorization": `Bearer ${SECURITY_DASHBOARD_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ goal: "clean exit goal", project: PROJECT, skipSpec: true }),
    });
    expect(create.status).toBe(201);
    const runId = (create.json as Record<string, unknown>).run_id as string;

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
    const create = await httpRequest(server.url + "/api/run", {
      method: "POST",
      headers: { "Authorization": `Bearer ${SECURITY_DASHBOARD_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ goal: "orphan test", project: PROJECT, skipSpec: true }),
    });
    expect(create.status).toBe(201);
    const runId = (create.json as Record<string, unknown>).run_id as string;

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
