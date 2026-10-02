/**
 * GET /api/settings/providers (an internal diagnostic, not a stable public
 * API). PA-9 disabled PUT /api/settings/providers/:id and
 * POST /api/settings/providers/:id/probe; their refusal is covered by
 * dashboard-unsupported-surface.test.ts.
 */
import { afterEach, describe, expect, it } from "vitest";
import { ChildProcess, spawn } from "child_process";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const STARTUP_TIMEOUT_MS = 8000;
const HMAC_SECRET = "provider-settings-test-secret";
const PROVIDER_API_TOKEN = "provider-settings-test-dashboard-token";

interface ServerHandle {
  child: ChildProcess;
  url: string;
  tmpDir: string;
}

function spawnDashboard(extraEnv: Record<string, string> = {}): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-provider-api-test-"));
    const aegisRoot = join(tmpDir, ".aegis");
    const child = spawn(process.execPath, [SERVER_BIN, "--canvas", "--no-open"], {
      cwd: tmpDir,
      env: {
        ...process.env,
        AEGIS_ROOT: aegisRoot,
        AEGIS_HMAC_SECRET: HMAC_SECRET,
        AEGIS_DASHBOARD_TOKEN: PROVIDER_API_TOKEN,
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
        } catch {
          /* non-JSON startup line */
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
  options: { method?: string; body?: string; headers?: Record<string, string> } = {}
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
        headers: { "Content-Type": "application/json", ...options.headers },
      },
      (res) => {
        let body = "";
        res.on("data", (c) => {
          body += c;
        });
        res.on("end", () => {
          let json: any = null;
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

describe("aegis-dashboard provider settings API", () => {
  let server: ServerHandle | null = null;

  afterEach(() => {
    if (server) {
      try { server.child.kill("SIGTERM"); } catch { /* ignore */ }
      try { rmSync(server.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      server = null;
    }
  });

  it("returns safe provider rows without raw env values or env enumeration", async () => {
    server = await spawnDashboard({
      OPENAI_API_KEY: "openai-raw-secret-value",
      AEGIS_UNRELATED_SECRET_ENV: "must-not-appear",
      PATH: "",
    });
    const resp = await httpRequest(server.url + "/api/settings/providers");
    expect(resp.status).toBe(200);
    const ids = resp.json.providers.map((p: Record<string, unknown>) => p.id);
    expect(ids).toEqual(["anthropic", "openai", "deepseek", "ollama", "custom"]);
    const openai = resp.json.providers.find((p: Record<string, unknown>) => p.id === "openai");
    expect(openai.secret).toEqual({ present: true, source: "env", envVar: "OPENAI_API_KEY" });
    const anthropic = resp.json.providers.find((p: Record<string, any>) => p.id === "anthropic");
    expect(anthropic.executionPaths.anthropicApi.envVar).toBe("ANTHROPIC_API_KEY");
    expect(anthropic.executionPaths.claudeCli.available).toBe(false);
    expect(resp.body).not.toContain("openai-raw-secret-value");
    expect(resp.body).not.toContain("must-not-appear");
    expect(resp.body).not.toContain("AEGIS_UNRELATED_SECRET_ENV");
  });

});
