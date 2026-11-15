/**
 * F2 regression tests (W0.1 verification report): the dashboard's
 * browser-idle-grace shutdown timer must never fire while `--no-open` is
 * set — that flag signals headless/programmatic driving (curl, tests, CI),
 * where "zero SSE clients" is the expected steady state, not an abandoned
 * server. Before the fix, canvas mode's checkBrowserIdle() ignored --no-open
 * entirely and shut the process down ~30s after boot if no browser ever
 * connected, killing any API-only walkthrough mid-run.
 *
 * AEGIS_BROWSER_IDLE_GRACE_MS is a test-only override of the (otherwise
 * fixed 30s) grace period so these tests don't need to wait 30 real seconds.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, spawn } from "child_process";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const STARTUP_TIMEOUT_MS = 8000;
const GRACE_MS = 150;

interface ServerHandle {
  child: ChildProcess;
  url: string;
  port: number;
  tmpDir: string;
}

function spawnDashboard(args: string[], logLines: object[], extraEnv: Record<string, string> = {}): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-idle-test-"));
    const aegisDir = join(tmpDir, ".aegis");
    mkdirSync(aegisDir, { recursive: true });

    const logPath = join(aegisDir, "audit-log.jsonl");
    const hmacSecret = "test-secret-for-idle-tests";
    const logContent = logLines.map((l) => JSON.stringify({ ...l, hmac: "x" })).join("\n") + (logLines.length ? "\n" : "");
    writeFileSync(logPath, logContent);
    writeFileSync(join(aegisDir, "keyfile"), hmacSecret, { mode: 0o600 });

    const child = spawn(process.execPath, [SERVER_BIN, ...args], {
      cwd: tmpDir,
      env: {
        ...process.env,
        AEGIS_AUDIT_LOG: logPath,
        AEGIS_APPROVALS_DIR: join(aegisDir, "approvals"),
        AEGIS_HMAC_SECRET: hmacSecret,
        AEGIS_PROJECT_NAME: "idle-test-project",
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
            resolve({ child, url: info.url, port: info.port, tmpDir });
            return;
          }
        } catch { /* skip non-JSON lines */ }
      }
    });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

function httpRequest(url: string): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const http = require("http") as typeof import("http");
    const parsed = new URL(url);
    const req = http.request(
      { hostname: parsed.hostname, port: Number(parsed.port), path: parsed.pathname, method: "GET" },
      (res) => { res.resume(); resolve({ status: res.statusCode ?? 0 }); }
    );
    req.on("error", reject);
    req.end();
  });
}

/** Open an SSE GET and return a handle whose `close()` destroys the request. */
function openSse(url: string): { close: () => void; connected: Promise<void> } {
  const http = require("http") as typeof import("http");
  const parsed = new URL(url);
  let resolveConnected!: () => void;
  let response: import("http").IncomingMessage | undefined;
  const connected = new Promise<void>((res) => { resolveConnected = res; });
  const req = http.request(
    { hostname: parsed.hostname, port: Number(parsed.port), path: parsed.pathname, method: "GET" },
    (res) => {
      response = res;
      res.on("data", () => resolveConnected());
    }
  );
  req.on("error", () => { /* ignore — expected on forced close */ });
  req.end();
  return {
    close: () => {
      response?.socket.destroy();
      response?.destroy();
      req.destroy();
    },
    connected,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe("aegis-dashboard idle-shutdown timer (F2)", () => {
  let server: ServerHandle | null = null;

  afterEach(() => {
    if (server) {
      try { server.child.kill("SIGTERM"); } catch { /* ignore */ }
      try { rmSync(server.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      server = null;
    }
  });

  it("canvas + --no-open: does not shut down with zero SSE clients past the idle grace period", async () => {
    server = await spawnDashboard(["--canvas", "--no-open"], []);
    await sleep(GRACE_MS * 4);
    expect(server.child.exitCode).toBeNull();
    const resp = await httpRequest(server.url + "/healthz");
    expect(resp.status).toBe(200);
  });

  it("canvas + --no-open: does not shut down after an SSE connection opens then closes", async () => {
    server = await spawnDashboard(["--canvas", "--no-open"], []);
    const sse = openSse(server.url + "/events");
    await sse.connected;
    sse.close();
    await sleep(GRACE_MS * 4);
    expect(server.child.exitCode).toBeNull();
    const resp = await httpRequest(server.url + "/healthz");
    expect(resp.status).toBe(200);
  });

  it("canvas WITH --open: original idle-shutdown behavior is preserved (shuts down after grace with zero clients)", async () => {
    // Auto-open is now opt-in (--open). Pass --open so checkBrowserIdle() arms
    // the timer, then confirm the idle-shutdown behavior still holds.
    // The platform opener is replaced by a stand-in that records the URL, so
    // no real browser tab can connect and keep the server alive (that made
    // this case depend on the host's desktop session).
    const stubDir = mkdtempSync(join(tmpdir(), "aegis-opener-"));
    const openerLog = join(stubDir, "opened.txt");
    const opener = join(stubDir, "opener");
    writeFileSync(opener, `#!/bin/sh\nprintf '%s\\n' "$1" >> ${JSON.stringify(openerLog)}\n`, { mode: 0o755 });
    server = await spawnDashboard(["--canvas", "--open"], [], { AEGIS_BROWSER_OPENER: opener });
    // checkBrowserIdle() only runs off SSE connect/disconnect or log-tail
    // activity — it is never invoked spontaneously. Open-then-close one SSE
    // connection to prime it (mirrors how a real browser tab disconnecting
    // arms the timer), then confirm the *original* behavior still holds:
    // with --open, zero clients past the grace period shuts the server down.
    const sse = openSse(server.url + "/events");
    await sse.connected;
    sse.close();
    const exited = new Promise<number | null>((resolve) => {
      server!.child.on("exit", (code) => resolve(code));
    });
    const code = await Promise.race([
      exited,
      sleep(GRACE_MS * 8).then(() => "timeout" as const),
    ]);
    expect(code).not.toBe("timeout");
    // --open did ask for the dashboard URL to be opened, once, on loopback.
    // The stand-in runs asynchronously to the server, so wait (bounded) for it.
    for (let i = 0; i < 40 && !existsSync(openerLog); i++) await sleep(50);
    const opened = readFileSync(openerLog, "utf8").trim().split("\n");
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatch(/^http:\/\/(127\.0\.0\.1|localhost):\d+/);
    rmSync(stubDir, { recursive: true, force: true });
  });

  it("detail mode (replay, terminal phase) + --no-open: does not shut down with zero clients past the idle grace period", async () => {
    const execId = "exec_idle_replay_test";
    server = await spawnDashboard(["--exec", execId, "--no-open"], [
      { event: "NODE_STARTED", execution_id: execId, seq: 1, ts: "2026-01-01T00:00:00Z", node_id: "n1", node_name: "Step one", node_type: "research", model: "claude-sonnet-4-6" },
      { event: "NODE_COMPLETED", execution_id: execId, seq: 2, ts: "2026-01-01T00:00:05Z", node_id: "n1", tokens_used: 100 },
      { event: "EXECUTION_COMPLETED", execution_id: execId, seq: 3, ts: "2026-01-01T00:00:06Z" },
    ]);
    // detectReplayMode sees EXECUTION_COMPLETED for this exec_id at startup, so
    // the unrelated post-completion linger-shutdown path is skipped (that path
    // is for live sessions, not replay) — only checkBrowserIdle governs exit.
    await sleep(GRACE_MS * 4);
    expect(server.child.exitCode).toBeNull();
    const resp = await httpRequest(server.url + "/healthz");
    expect(resp.status).toBe(200);
  });
});
