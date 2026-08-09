/**
 * W2.1 integration tests: spawn bin/aegis-serve.js as a real child process and
 * drive it over HTTP. Spawn pattern copied from bin-dashboard-graph-api.test.ts.
 *
 * These exercise the REAL network surface end to end but avoid real API calls
 * by pointing the decomposer at a loopback stub via AEGIS_ANTHROPIC_BASE_URL
 * and forcing node execution to the direct-API path against the same stub
 * (AEGIS_EXECUTOR unset, no `claude` CLI on PATH → the bridge would try the
 * API; we stub that too). To keep the child hermetic we instead assert the
 * request/response CONTRACT on paths that do not require a completed run:
 * validation, auth, origin, routing, and async 202. The completion math is
 * covered exhaustively by the in-process unit tests.
 */

import { describe, it, expect, afterEach } from "vitest";
import { spawn, type ChildProcess } from "child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { request as httpReq } from "http";

const SERVER_BIN = join(__dirname, "../bin/aegis-serve.js");
const STARTUP_TIMEOUT_MS = 8000;
const TEST_TIMEOUT_MS = 15000;
const HMAC_SECRET = "serve-integration-secret";
const TEST_SERVE_TOKEN = "serve-integration-token";

interface Handle { child: ChildProcess; url: string; tmpDir: string; }
const handles: Handle[] = [];

afterEach(() => {
  while (handles.length) {
    const h = handles.pop()!;
    try { h.child.kill("SIGKILL"); } catch { /* already gone */ }
    try { rmSync(h.tmpDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

function spawnServe(extraEnv: Record<string, string> = {}): Promise<Handle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-serve-test-"));
    const aegisRoot = join(tmpDir, ".aegis");
    mkdirSync(aegisRoot, { recursive: true });
    writeFileSync(join(aegisRoot, "keyfile"), HMAC_SECRET, { mode: 0o600 });

    const child = spawn(process.execPath, [SERVER_BIN, "--port", "0"], {
      cwd: tmpDir,
      env: { ...process.env, AEGIS_ROOT: aegisRoot, AEGIS_HMAC_SECRET: HMAC_SECRET, PATH: process.env.PATH ?? "", ...extraEnv },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const timer = setTimeout(() => { child.kill(); reject(new Error("serve startup timed out")); }, STARTUP_TIMEOUT_MS);
    let stdout = "";
    child.stdout?.on("data", (c: Buffer) => {
      stdout += c.toString();
      for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        try {
          const info = JSON.parse(line);
          if (info.url && info.port) {
            clearTimeout(timer);
            const h = { child, url: info.url, tmpDir };
            handles.push(h);
            resolve(h);
            return;
          }
        } catch { /* non-JSON boot line */ }
      }
    });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

function httpJson(url: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; json: unknown; text: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = httpReq(
      { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: opts.method ?? "GET", headers: opts.headers ?? {} },
      (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, json: (() => { try { return JSON.parse(text); } catch { return null; } })(), text }));
      }
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

const JH = { "content-type": "application/json", host: "127.0.0.1" };

describe("bin/aegis-serve — spawned integration", () => {
  it("reports the exact frozen demo capability profile", async () => {
    const h = await spawnServe({ AEGIS_SERVE_TOKEN: "serve-capability-token" });
    const host = new URL(h.url).host;
    const r = await httpJson(`${h.url}/api/capabilities`, {
      headers: { host, authorization: "Bearer serve-capability-token" },
    });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ capabilities: {
      moa: false,
      checkpointResume: false,
      executionResume: false,
      learnedPatternReuse: false,
    } });
  }, TEST_TIMEOUT_MS);

  it("boots, binds loopback, and rejects an unknown model (E1) over real HTTP", async () => {
    const h = await spawnServe({ AEGIS_SERVE_TOKEN: TEST_SERVE_TOKEN });
    expect(h.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const host = new URL(h.url).host;
    const r = await httpJson(`${h.url}/v1/chat/completions`, {
      method: "POST", headers: { ...JH, host, authorization: `Bearer ${TEST_SERVE_TOKEN}` },
      body: JSON.stringify({ model: "gpt-4", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(r.status).toBe(404);
    expect((r.json as { error: { code: string } }).error.code).toBe("model_not_found");
  }, TEST_TIMEOUT_MS);

  it("E2 invalid JSON and E3 invalid messages over real HTTP", async () => {
    const h = await spawnServe({ AEGIS_SERVE_TOKEN: TEST_SERVE_TOKEN });
    const host = new URL(h.url).host;
    const authJH = { ...JH, host, authorization: `Bearer ${TEST_SERVE_TOKEN}` };
    const bad = await httpJson(`${h.url}/v1/chat/completions`, { method: "POST", headers: authJH, body: "{oops" });
    expect(bad.status).toBe(400);
    expect((bad.json as { error: { code: string } }).error.code).toBe("invalid_json");

    const noUser = await httpJson(`${h.url}/v1/chat/completions`, {
      method: "POST", headers: authJH,
      body: JSON.stringify({ model: "aegis", messages: [{ role: "assistant", content: "x" }] }),
    });
    expect(noUser.status).toBe(400);
    expect((noUser.json as { error: { code: string } }).error.code).toBe("invalid_messages");
  }, TEST_TIMEOUT_MS);

  it("E5 rejects a cross-origin Host header", async () => {
    const h = await spawnServe();
    const r = await httpJson(`${h.url}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", host: "evil.example.com" },
      body: JSON.stringify({ model: "aegis", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(r.status).toBe(403);
    expect((r.json as { error: { code: string } }).error.code).toBe("forbidden_origin");
  }, TEST_TIMEOUT_MS);

  it("E6 enforces the bearer token when AEGIS_SERVE_TOKEN is set", async () => {
    const h = await spawnServe({ AEGIS_SERVE_TOKEN: "topsecret" });
    const host = new URL(h.url).host;
    const noAuth = await httpJson(`${h.url}/v1/chat/completions`, {
      method: "POST", headers: { ...JH, host },
      body: JSON.stringify({ model: "aegis", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(noAuth.status).toBe(401);
    expect((noAuth.json as { error: { code: string } }).error.code).toBe("invalid_api_key");
    expect(noAuth.text).not.toContain("topsecret");
  }, TEST_TIMEOUT_MS);

  it("E8/E9 poll route validates run_id shape then existence", async () => {
    const h = await spawnServe({ AEGIS_SERVE_TOKEN: TEST_SERVE_TOKEN });
    const host = new URL(h.url).host;
    const authH = { host, authorization: `Bearer ${TEST_SERVE_TOKEN}` };
    const bad = await httpJson(`${h.url}/aegis/v1/runs/..%2f..%2fetc`, { headers: authH });
    expect(bad.status).toBe(400);
    expect((bad.json as { error: { code: string } }).error.code).toBe("invalid_run_id");

    const missing = await httpJson(`${h.url}/aegis/v1/runs/run_00000000-0000-0000-0000-000000000000`, { headers: authH });
    expect(missing.status).toBe(404);
    expect((missing.json as { error: { code: string } }).error.code).toBe("run_not_found");
  }, TEST_TIMEOUT_MS);

  it("E4 rejects an oversized body with 413", async () => {
    const h = await spawnServe({ AEGIS_SERVE_TOKEN: TEST_SERVE_TOKEN });
    const host = new URL(h.url).host;
    const r = await httpJson(`${h.url}/v1/chat/completions`, {
      method: "POST", headers: { ...JH, host, authorization: `Bearer ${TEST_SERVE_TOKEN}` },
      body: JSON.stringify({ model: "aegis", messages: [{ role: "user", content: "x".repeat(1_100_000) }] }),
    });
    expect(r.status).toBe(413);
    expect((r.json as { error: { code: string } }).error.code).toBe("payload_too_large");
  }, TEST_TIMEOUT_MS);
});
