/**
 * D0 corrective: --stay-open dashboard lifecycle regression tests (T1–T8).
 *
 * Confirms that:
 *  T1  default completion behavior is unchanged (linger → exit after LINGER_MS)
 *  T2  --stay-open keeps the process alive past the linger window after completion
 *  T3  completed state remains visible via HTTP with --stay-open
 *  T4  no completion-triggered shutdown SSE is emitted with --stay-open
 *  T5  browser idle does not terminate a --stay-open dashboard
 *  T6  default idle behavior is unchanged (exits after idle grace)
 *  T7  explicit SIGTERM still terminates a --stay-open dashboard cleanly
 *  T8  replay mode is unaffected by --stay-open (and without it)
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, appendFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, spawn } from "child_process";
import http from "http";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const STARTUP_TIMEOUT_MS = 8000;

// Short grace for idle-shutdown tests (same convention as idle-shutdown suite).
const GRACE_MS = 150;
// Short linger for default-completion tests — override LINGER_MS via env.
// We use a real process so we can't modify the constant, but we CAN set an
// env var.  aegis-dashboard reads AEGIS_LINGER_MS if present.
// Actually LINGER_MS is a module-level constant (5_000 ms) without an env
// override in the current codebase.  For T1 we observe that the process exits
// within a generous window rather than requiring the exact 5 s.
const T1_EXIT_WAIT_MS = 8000; // well above LINGER_MS=5000
// For T2 we wait longer than LINGER_MS to confirm the process is still alive.
const T2_STAY_ALIVE_MS = 6500;

interface ServerHandle {
  child: ChildProcess;
  url: string;
  port: number;
  tmpDir: string;
  logPath: string;
}

function buildLogLine(obj: Record<string, unknown>): string {
  return JSON.stringify({ ...obj, hmac: "x" }) + "\n";
}

function spawnDashboard(
  args: string[],
  logLines: Record<string, unknown>[],
  extraEnv: Record<string, string> = {},
): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-stay-open-test-"));
    const aegisDir = join(tmpDir, ".aegis");
    mkdirSync(aegisDir, { recursive: true });

    const logPath = join(aegisDir, "audit-log.jsonl");
    const hmacSecret = "test-secret-for-stay-open-tests";
    const logContent = logLines.map((l) => buildLogLine(l)).join("");
    writeFileSync(logPath, logContent);
    writeFileSync(join(aegisDir, "keyfile"), hmacSecret, { mode: 0o600 });

    const child = spawn(process.execPath, [SERVER_BIN, ...args], {
      cwd: tmpDir,
      env: {
        ...process.env,
        AEGIS_AUDIT_LOG: logPath,
        AEGIS_APPROVALS_DIR: join(aegisDir, "approvals"),
        AEGIS_HMAC_SECRET: hmacSecret,
        AEGIS_PROJECT_NAME: "stay-open-test",
        AEGIS_BROWSER_IDLE_GRACE_MS: String(GRACE_MS),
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
            resolve({ child, url: info.url, port: info.port, tmpDir, logPath });
            return;
          }
        } catch { /* skip non-JSON lines */ }
      }
    });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

function httpGet(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      { hostname: parsed.hostname, port: Number(parsed.port), path: parsed.pathname, method: "GET" },
      (res) => {
        let body = "";
        res.on("data", (d: Buffer) => { body += d.toString(); });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** Collect SSE events from /events for up to `maxMs`. Returns all data: lines received. */
function collectSseEvents(url: string, maxMs: number): Promise<string[]> {
  return new Promise((resolve) => {
    const parsed = new URL(url);
    const events: string[] = [];
    const req = http.request(
      { hostname: parsed.hostname, port: Number(parsed.port), path: parsed.pathname, method: "GET" },
      (res) => {
        res.on("data", (chunk: Buffer) => {
          for (const line of chunk.toString().split("\n")) {
            if (line.startsWith("data:")) events.push(line.slice(5).trim());
          }
        });
        res.on("end", () => resolve(events));
      },
    );
    req.on("error", () => resolve(events));
    req.end();
    setTimeout(() => { req.destroy(); resolve(events); }, maxMs);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Wait for the process to exit, resolving with exit code, or "timeout". */
function waitForExit(child: ChildProcess, ms: number): Promise<number | null | "timeout"> {
  // If already exited, return immediately (the "exit" event already fired).
  if (child.exitCode !== null || child.killed) return Promise.resolve(child.exitCode);
  return Promise.race([
    new Promise<number | null>((resolve) => { child.on("exit", (code) => resolve(code)); }),
    sleep(ms).then(() => "timeout" as const),
  ]);
}

const EXEC_ID = "exec_stay_open_test";

function completedLogLines(execId = EXEC_ID): Record<string, unknown>[] {
  return [
    { event: "NODE_STARTED", execution_id: execId, seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", node_name: "Step 1", node_type: "research", model: "claude-sonnet-4-6" },
    { event: "NODE_COMPLETED", execution_id: execId, seq: 2, ts: "2026-01-01T00:00:05Z", node_id: "n1", tokens_used: 100 },
    { event: "EXECUTION_COMPLETED", execution_id: execId, seq: 3, ts: "2026-01-01T00:00:06Z" },
  ];
}

describe("aegis-dashboard --stay-open lifecycle", () => {
  let server: ServerHandle | null = null;

  afterEach(() => {
    if (server) {
      try { server.child.kill("SIGTERM"); } catch { /* ignore */ }
      try { rmSync(server.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      server = null;
    }
  });

  // ── T1: default completion behavior unchanged ────────────────────────────────
  it("T1: without --stay-open, completion triggers shutdown after linger", async () => {
    // Start in live mode (empty log initially), then append EXECUTION_COMPLETED.
    server = await spawnDashboard(["--exec", EXEC_ID, "--no-open"], []);
    // Append the terminal event to trigger completion path.
    for (const line of completedLogLines()) {
      appendFileSync(server.logPath, buildLogLine(line));
      await sleep(50);
    }
    const result = await waitForExit(server.child, T1_EXIT_WAIT_MS);
    expect(result).not.toBe("timeout");
    expect(result).toBe(0);
  }, 15000);

  // ── T2: --stay-open survives completion ──────────────────────────────────────
  it("T2: with --stay-open, process stays alive beyond linger window after completion", async () => {
    server = await spawnDashboard(["--exec", EXEC_ID, "--no-open", "--stay-open"], []);
    for (const line of completedLogLines()) {
      appendFileSync(server.logPath, buildLogLine(line));
      await sleep(50);
    }
    // Wait well past LINGER_MS (5 s)
    await sleep(T2_STAY_ALIVE_MS);
    expect(server.child.exitCode).toBeNull();
    const resp = await httpGet(server.url + "/healthz");
    expect(resp.status).toBe(200);
  }, 15000);

  // ── T3: completed state remains visible ──────────────────────────────────────
  it("T3: with --stay-open, completed run state is visible via /state after completion", async () => {
    server = await spawnDashboard(["--exec", EXEC_ID, "--no-open", "--stay-open"], []);
    for (const line of completedLogLines()) {
      appendFileSync(server.logPath, buildLogLine(line));
      await sleep(50);
    }
    await sleep(200); // allow tailer to process
    const resp = await httpGet(server.url + "/state");
    expect(resp.status).toBe(200);
    const state = JSON.parse(resp.body);
    // Phase should be "complete" (or equivalent terminal phase name)
    expect(state.phase).toMatch(/complet/i);
  }, 12000);

  // ── T4: no completion shutdown SSE ───────────────────────────────────────────
  it("T4: with --stay-open, no shutdown SSE event is sent when execution completes", async () => {
    server = await spawnDashboard(["--exec", EXEC_ID, "--no-open", "--stay-open"], []);
    // Open SSE before completion
    const eventsPromise = collectSseEvents(server.url + "/events", 3000);
    await sleep(100);
    for (const line of completedLogLines()) {
      appendFileSync(server.logPath, buildLogLine(line));
      await sleep(50);
    }
    const received = await eventsPromise;
    const shutdownEvents = received.filter((d) => {
      try { return JSON.parse(d)?.type === "shutdown"; } catch { return false; }
    });
    expect(shutdownEvents).toHaveLength(0);
  }, 12000);

  // ── T5: browser idle does not terminate persistent mode ─────────────────────
  it("T5: with --stay-open and --open, zero SSE clients past idle grace does not exit", async () => {
    server = await spawnDashboard(["--exec", EXEC_ID, "--open", "--stay-open"], completedLogLines());
    // Open then close an SSE connection to prime checkBrowserIdle
    await sleep(200);
    const req = http.request({ hostname: "127.0.0.1", port: server.port, path: "/events", method: "GET" }, (res) => {
      res.on("data", () => { /* consume */ });
    });
    req.end();
    await sleep(100);
    req.destroy();
    // Wait well past GRACE_MS
    await sleep(GRACE_MS * 6);
    expect(server.child.exitCode).toBeNull();
    const resp = await httpGet(server.url + "/healthz");
    expect(resp.status).toBe(200);
  }, 10000);

  // ── T6: default idle behavior unchanged ─────────────────────────────────────
  it("T6: without --stay-open, idle shutdown behavior is preserved (browser-idle timer fires)", async () => {
    // Start in replay mode (already-completed log) with --open so the idle
    // timer is eligible to arm. The tailer processes the completed log at
    // startup → checkBrowserIdle() arms the GRACE_MS timer immediately.
    // The process must exit on its own before our deadline.
    server = await spawnDashboard(["--exec", EXEC_ID, "--open"], completedLogLines());
    // Wait longer than the idle grace period; by then the process should have
    // exited. waitForExit handles the "already exited" case via exitCode check.
    const result = await waitForExit(server.child, GRACE_MS * 8 + 1000);
    expect(result).not.toBe("timeout");
  }, 10000);

  // ── T7: explicit termination still works ─────────────────────────────────────
  it("T7: with --stay-open, SIGTERM cleanly terminates the server", async () => {
    server = await spawnDashboard(["--exec", EXEC_ID, "--no-open", "--stay-open"], completedLogLines());
    await sleep(200);
    server.child.kill("SIGTERM");
    const result = await waitForExit(server.child, 5000);
    expect(result).not.toBe("timeout");
    // Should exit cleanly (exit code 0 or null/non-positive, not a crash code)
    expect(typeof result === "number" || result === null).toBe(true);
    expect(result).not.toBe(1);
    expect(result).not.toBe(2);
  }, 10000);

  // ── T8: replay compatibility ──────────────────────────────────────────────────
  it("T8: replay mode (already-completed log) works without --stay-open", async () => {
    server = await spawnDashboard(["--exec", EXEC_ID, "--no-open"], completedLogLines());
    await sleep(200);
    const resp = await httpGet(server.url + "/state");
    expect(resp.status).toBe(200);
    const state = JSON.parse(resp.body);
    expect(state.phase).toMatch(/complet/i);
    // Process should still be alive (replay mode does not linger-exit)
    expect(server.child.exitCode).toBeNull();
  }, 10000);

  it("T8b: replay mode with --stay-open is harmless (no error, state still visible)", async () => {
    server = await spawnDashboard(["--exec", EXEC_ID, "--no-open", "--stay-open"], completedLogLines());
    await sleep(200);
    const resp = await httpGet(server.url + "/state");
    expect(resp.status).toBe(200);
    const state = JSON.parse(resp.body);
    expect(state.phase).toMatch(/complet/i);
    expect(server.child.exitCode).toBeNull();
  }, 10000);
});
