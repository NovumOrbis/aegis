import { afterEach, describe, expect, it } from "vitest";
import { ChildProcess, spawn } from "child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "fs";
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

  it("persists global defaults and project overrides as non-secret settings", async () => {
    server = await spawnDashboard({ OPENAI_API_KEY: "raw-key-never-written" });
    const global = await httpRequest(server.url + "/api/settings/providers/openai?scope=global", {
      method: "PUT",
      headers: { "Authorization": `Bearer ${PROVIDER_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({
        baseUrl: "https://global-openai.example.com",
        selectedModels: { opus: "o3", haiku: "gpt-4o-mini" },
      }),
    });
    expect(global.status).toBe(200);
    expect(global.json.scope).toBe("global");

    const project = await httpRequest(server.url + "/api/settings/providers/openai?project=widget", {
      method: "PUT",
      headers: { "Authorization": `Bearer ${PROVIDER_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ selectedModels: { opus: "gpt-4o" } }),
    });
    expect(project.status).toBe(200);
    expect(project.json.scope).toBe("project");

    const effective = await httpRequest(server.url + "/api/settings/providers?project=widget");
    const openai = effective.json.providers.find((p: Record<string, any>) => p.id === "openai");
    expect(openai.baseUrl).toBe("https://global-openai.example.com");
    expect(openai.selectedModels).toEqual({ opus: "gpt-4o", haiku: "gpt-4o-mini" });

    const globalFile = join(server.tmpDir, ".aegis", "dashboard-settings.json");
    const projectFile = join(server.tmpDir, ".aegis", "projects", "widget", "dashboard-settings.json");
    expect(existsSync(globalFile)).toBe(true);
    expect(existsSync(projectFile)).toBe(true);
    expect((statSync(globalFile).mode & 0o777).toString(8)).toBe("600");
    const combined = readFileSync(globalFile, "utf8") + readFileSync(projectFile, "utf8");
    expect(combined).not.toContain("raw-key-never-written");
  });

  it("keeps legacy default settings from forcing .aegis/projects/default", async () => {
    server = await spawnDashboard();
    const resp = await httpRequest(server.url + "/api/settings/providers/openai?project=default", {
      method: "PUT",
      headers: { "Authorization": `Bearer ${PROVIDER_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ baseUrl: "https://api.openai.com" }),
    });
    expect(resp.status).toBe(200);
    expect(resp.json.legacyDefault).toBe(true);
    expect(resp.json.scope).toBe("global");
    expect(existsSync(join(server.tmpDir, ".aegis", "dashboard-settings.json"))).toBe(true);
    expect(existsSync(join(server.tmpDir, ".aegis", "projects", "default", "dashboard-settings.json"))).toBe(false);
  });

  it("rejects secret-like fields recursively without echoing submitted values", async () => {
    server = await spawnDashboard();
    for (const body of [
      { apiKey: "sk-secret-top" },
      { nested: { TOKEN: "secret-token" } },
      { arr: [{ password: "secret-password" }] },
    ]) {
      const resp = await httpRequest(server.url + "/api/settings/providers/openai", {
        method: "PUT",
        headers: { "Authorization": `Bearer ${PROVIDER_API_TOKEN}`, "X-Aegis-Request": "1" },
        body: JSON.stringify(body),
      });
      expect(resp.status).toBe(400);
      expect(resp.json.error).toBe("secret_field_rejected");
      expect(resp.body).not.toContain("sk-secret-top");
      expect(resp.body).not.toContain("secret-token");
      expect(resp.body).not.toContain("secret-password");
    }
  });

  it("validates custom env var names and checks only the exact configured env var", async () => {
    server = await spawnDashboard({
      AEGIS_CUSTOM_API_KEY: "custom-raw-secret",
      AEGIS_OTHER_API_KEY: "other-secret",
    });
    const invalid = await httpRequest(server.url + "/api/settings/providers/custom", {
      method: "PUT",
      headers: { "Authorization": `Bearer ${PROVIDER_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ customAuthEnvVar: "bad-name" }),
    });
    expect(invalid.status).toBe(400);

    const saved = await httpRequest(server.url + "/api/settings/providers/custom", {
      method: "PUT",
      headers: { "Authorization": `Bearer ${PROVIDER_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({
        baseUrl: "https://custom.example.com",
        customAuthEnvVar: "AEGIS_CUSTOM_API_KEY",
        selectedModels: { sonnet: "custom-sonnet" },
      }),
    });
    expect(saved.status).toBe(200);

    const status = await httpRequest(server.url + "/api/settings/providers");
    const custom = status.json.providers.find((p: Record<string, any>) => p.id === "custom");
    expect(custom.secret).toEqual({ present: true, source: "env", envVar: "AEGIS_CUSTOM_API_KEY" });
    expect(status.body).not.toContain("custom-raw-secret");
    expect(status.body).not.toContain("other-secret");
    expect(status.body).not.toContain("AEGIS_OTHER_API_KEY");
  });

  it("bounds Ollama probing to local base URLs and guards writes with origin checks", async () => {
    server = await spawnDashboard();
    const blocked = await httpRequest(server.url + "/api/settings/providers/ollama/probe", {
      method: "POST",
      headers: { "Authorization": `Bearer ${PROVIDER_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ baseUrl: "http://example.com:11434" }),
    });
    expect(blocked.status).toBe(400);
    expect(blocked.json.error).toBe("invalid_base_url");
    expect(blocked.body).not.toContain("http://example.com:11434");

    const secretBearingUrl = await httpRequest(server.url + "/api/settings/providers/openai", {
      method: "PUT",
      headers: { "Authorization": `Bearer ${PROVIDER_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ baseUrl: "https://api.example.com?api_key=sk-123" }),
    });
    expect(secretBearingUrl.status).toBe(400);
    expect(secretBearingUrl.json.error).toBe("invalid_base_url");
    expect(secretBearingUrl.body).not.toContain("sk-123");

    const probe = await httpRequest(server.url + "/api/settings/providers/ollama/probe", {
      method: "POST",
      headers: { "Authorization": `Bearer ${PROVIDER_API_TOKEN}`, "X-Aegis-Request": "1" },
      body: JSON.stringify({ baseUrl: "http://localhost:9" }),
    });
    expect(probe.status).toBe(200);
    expect(probe.json.ok).toBe(false);

    const csrf = await httpRequest(server.url + "/api/settings/providers/openai", {
      method: "PUT",
      headers: { Origin: "https://attacker.example.com" },
      body: JSON.stringify({ baseUrl: "https://api.openai.com" }),
    });
    expect(csrf.status).toBe(403);
  });
});
