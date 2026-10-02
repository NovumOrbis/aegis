/**
 * CS-05 corrective tests: each mutation route previously gated by
 * denyIfCrossOrigin-only must now reject unauthenticated same-origin
 * requests with 401 after the corrective pass.
 *
 * Covers the 12 routes listed in CS05-RESULT.md as STILL_REPRODUCIBLE:
 *   Run API      (4): POST /api/run, cancel, execution spec-reply, spec-confirm
 *   Graph API    (3): POST /api/graphs, PUT /api/graphs/:id, POST .../validate
 *   Provider API (2): PUT /api/settings/providers/:id, POST .../probe
 *   Canvas       (3): POST /api/execution/:id/resume, POST /api/plan,
 *                     POST /api/plan/validate
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, spawn } from "child_process";
import http from "http";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const STARTUP_TIMEOUT_MS = 8000;
const HMAC_SECRET = "cs05-corrective-hmac-secret";
const GOOD_TOKEN = "cs05-corrective-good-token";

interface ServerHandle {
  child: ChildProcess;
  url: string;
  tmpDir: string;
}

function spawnCanvas(extraEnv: Record<string, string> = {}): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-cs05-corr-"));
    const aegisDir = join(tmpDir, ".aegis");
    mkdirSync(aegisDir, { recursive: true });
    writeFileSync(join(aegisDir, "keyfile"), HMAC_SECRET, { mode: 0o600 });

    const child = spawn(process.execPath, [SERVER_BIN, "--canvas", "--no-open"], {
      cwd: tmpDir,
      env: {
        ...process.env,
        AEGIS_ROOT: aegisDir,
        AEGIS_HMAC_SECRET: HMAC_SECRET,
        AEGIS_DASHBOARD_TOKEN: GOOD_TOKEN,
        PATH: process.env.PATH ?? "",
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("canvas startup timed out"));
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
        } catch { /* non-JSON */ }
      }
    });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

function post(
  base: string,
  path: string,
  body: string,
  extraHeaders: Record<string, string> = {}
): Promise<{ status: number; json: unknown }> {
  const parsed = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path,
        method: "POST",
        headers: { "Content-Type": "application/json", ...extraHeaders },
      },
      (res) => {
        let buf = "";
        res.on("data", (c) => { buf += c; });
        res.on("end", () => {
          let json: unknown = null;
          try { json = JSON.parse(buf); } catch { /* non-JSON */ }
          resolve({ status: res.statusCode ?? 0, json });
        });
      }
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

function put(
  base: string,
  path: string,
  body: string,
  extraHeaders: Record<string, string> = {}
): Promise<{ status: number; json: unknown }> {
  const parsed = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path,
        method: "PUT",
        headers: { "Content-Type": "application/json", ...extraHeaders },
      },
      (res) => {
        let buf = "";
        res.on("data", (c) => { buf += c; });
        res.on("end", () => {
          let json: unknown = null;
          try { json = JSON.parse(buf); } catch { /* non-JSON */ }
          resolve({ status: res.statusCode ?? 0, json });
        });
      }
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

/** Headers for an unauthenticated same-origin request (missing Authorization). */
function noAuth(): Record<string, string> {
  return { "X-Aegis-Request": "1" };
}

/** Headers for a fully authenticated request. */
function withAuth(): Record<string, string> {
  return { "Authorization": `Bearer ${GOOD_TOKEN}`, "X-Aegis-Request": "1" };
}

describe("CS-05 corrective: mutation routes require authentication", () => {
  let server: ServerHandle | null = null;

  afterEach(() => {
    if (server) {
      try { server.child.kill("SIGTERM"); } catch { /* ignore */ }
      try { rmSync(server.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      server = null;
    }
  });

  // ── Run API ──────────────────────────────────────────────────────────────

  it("CS-05-R1: POST /api/runs without auth → 401", async () => {
    server = await spawnCanvas();
    const { status, json } = await post(server.url, "/api/runs",
      JSON.stringify({ goal: "test", submission_id: "d".repeat(32) }),
      noAuth()
    );
    expect(status).toBe(401);
    expect((json as Record<string, unknown>).error).toBe("unauthorized");
  });

  it("CS-05-R1-disabled: the legacy POST /api/run → 410 with or without auth (PA-9)", async () => {
    server = await spawnCanvas();
    for (const headers of [noAuth(), withAuth()]) {
      const { status, json } = await post(server.url, "/api/run",
        JSON.stringify({ goal: "test", project: "cs05_proj", skipSpec: true }),
        headers
      );
      expect(status).toBe(410);
      expect((json as Record<string, unknown>).error).toBe("unsupported_surface");
    }
  });

  it("CS-05-R2: POST /api/run/:id/cancel without auth → 401", async () => {
    server = await spawnCanvas();
    const { status, json } = await post(server.url, "/api/run/run_cs05_x/cancel",
      "{}",
      noAuth()
    );
    expect(status).toBe(401);
    expect((json as Record<string, unknown>).error).toBe("unauthorized");
  });

  it("CS-05-R3: POST /api/execution/:id/spec-reply without auth → 401", async () => {
    server = await spawnCanvas();
    const { status, json } = await post(server.url, "/api/execution/exec_cs05_x/spec-reply",
      JSON.stringify({ turn_id: "0".repeat(64), answer: "n/a" }),
      noAuth()
    );
    expect(status).toBe(401);
    expect((json as Record<string, unknown>).error).toBe("unauthorized");
  });

  it("CS-05-R4: POST /api/run/:id/spec-confirm without auth → 401", async () => {
    server = await spawnCanvas();
    const { status, json } = await post(server.url, "/api/run/run_cs05_x/spec-confirm",
      "{}",
      noAuth()
    );
    expect(status).toBe(401);
    expect((json as Record<string, unknown>).error).toBe("unauthorized");
  });

  // ── Graph API ────────────────────────────────────────────────────────────

  it("CS-05-G1: POST /api/graphs → 410, disabled before auth or body (PA-9)", async () => {
    server = await spawnCanvas();
    const { status, json } = await post(server.url, "/api/graphs",
      JSON.stringify({ graph: {} }),
      noAuth()
    );
    expect(status).toBe(410);
    expect((json as Record<string, unknown>).error).toBe("unsupported_surface");
  });

  it("CS-05-G2: PUT /api/graphs/:id → 410, disabled before auth or body (PA-9)", async () => {
    server = await spawnCanvas();
    const { status, json } = await put(server.url, "/api/graphs/graph_cs05_x",
      JSON.stringify({ expectedVersion: 1 }),
      noAuth()
    );
    expect(status).toBe(410);
    expect((json as Record<string, unknown>).error).toBe("unsupported_surface");
  });

  it("CS-05-G3: POST /api/graphs/:id/validate → 410, disabled before auth or body (PA-9)", async () => {
    server = await spawnCanvas();
    const { status, json } = await post(server.url, "/api/graphs/graph_cs05_x/validate",
      JSON.stringify({}),
      noAuth()
    );
    expect(status).toBe(410);
    expect((json as Record<string, unknown>).error).toBe("unsupported_surface");
  });

  // ── Provider Settings API ────────────────────────────────────────────────

  it("CS-05-P1: PUT /api/settings/providers/:id → 410, disabled before auth or body (PA-9)", async () => {
    server = await spawnCanvas();
    const { status, json } = await put(server.url, "/api/settings/providers/openai",
      JSON.stringify({ baseUrl: "https://api.openai.com" }),
      noAuth()
    );
    expect(status).toBe(410);
    expect((json as Record<string, unknown>).error).toBe("unsupported_surface");
  });

  it("CS-05-P2: POST /api/settings/providers/:id/probe → 410, disabled before auth or body (PA-9)", async () => {
    server = await spawnCanvas();
    const { status, json } = await post(server.url, "/api/settings/providers/ollama/probe",
      JSON.stringify({ baseUrl: "http://localhost:11434" }),
      noAuth()
    );
    expect(status).toBe(410);
    expect((json as Record<string, unknown>).error).toBe("unsupported_surface");
  });

  // ── Canvas-exclusive routes ───────────────────────────────────────────────

  it("CS-05-C1: POST /api/execution/:id/resume (canvas) without auth → 401", async () => {
    server = await spawnCanvas();
    const { status, json } = await post(server.url, "/api/execution/exec_cs05_x/resume",
      "{}",
      noAuth()
    );
    expect(status).toBe(401);
    expect((json as Record<string, unknown>).error).toBe("unauthorized");
  });

  it("CS-05-C2: POST /api/plan (canvas) → 410, disabled before auth or body (PA-9)", async () => {
    server = await spawnCanvas();
    const { status, json } = await post(server.url, "/api/plan",
      JSON.stringify({ plan: "" }),
      noAuth()
    );
    expect(status).toBe(410);
    expect((json as Record<string, unknown>).error).toBe("unsupported_surface");
  });

  it("CS-05-C3: POST /api/plan/validate (canvas) → 410, disabled before auth or body (PA-9)", async () => {
    server = await spawnCanvas();
    const { status, json } = await post(server.url, "/api/plan/validate",
      JSON.stringify({ plan: "" }),
      noAuth()
    );
    expect(status).toBe(410);
    expect((json as Record<string, unknown>).error).toBe("unsupported_surface");
  });
});
