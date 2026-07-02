import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  buildProviderSettingsStatus,
  emptyDashboardSettings,
  findSecretLikeField,
  globalDashboardSettingsPath,
  isSafeProviderBaseUrl,
  probeProvider,
  readDashboardSettings,
  sanitizeProviderPreference,
  updateProviderPreference,
  writeDashboardSettings,
  type DashboardSettings,
} from "./dashboard-provider-settings.js";

describe("dashboard provider settings security model", () => {
  it("rejects secret-like fields recursively and case-insensitively", () => {
    expect(findSecretLikeField({ apiKey: "sk-test" })).toBe("$.apiKey");
    expect(findSecretLikeField({ nested: { Authorization: "Bearer x" } })).toBe("$.nested.Authorization");
    expect(findSecretLikeField({ arr: [{ bearer: "x" }] })).toBe("$.arr[0].bearer");
    expect(findSecretLikeField({ selectedModels: { opus: "o3" }, customAuthEnvVar: "AEGIS_KEY" })).toBeNull();
  });

  it("validates custom env var names and non-secret provider preferences", () => {
    expect(sanitizeProviderPreference("custom", { customAuthEnvVar: "AEGIS_CUSTOM_API_KEY" })).toEqual({
      ok: true,
      preference: { customAuthEnvVar: "AEGIS_CUSTOM_API_KEY" },
    });
    expect(sanitizeProviderPreference("custom", { customAuthEnvVar: "bad-name" })).toMatchObject({ ok: false });
    expect(sanitizeProviderPreference("openai", { customAuthEnvVar: "AEGIS_CUSTOM_API_KEY" })).toMatchObject({ ok: false });
    expect(sanitizeProviderPreference("openai", {
      baseUrl: "https://api.openai.com",
      selectedModels: { opus: "o3", haiku: "gpt-4o-mini" },
    })).toMatchObject({ ok: true });
  });

  it("accepts only safe provider base URLs", () => {
    expect(isSafeProviderBaseUrl("https://api.openai.com")).toBe(true);
    expect(isSafeProviderBaseUrl("https://api.example.com")).toBe(true);
    expect(isSafeProviderBaseUrl("http://localhost:11434")).toBe(true);
    expect(isSafeProviderBaseUrl("http://127.0.0.1:11434")).toBe(true);
    expect(isSafeProviderBaseUrl("https://user:pass@example.com")).toBe(false);
    expect(isSafeProviderBaseUrl("https://api.example.com/v1")).toBe(false);
    expect(isSafeProviderBaseUrl("https://api.example.com?api_key=sk-123")).toBe(false);
    expect(isSafeProviderBaseUrl("https://api.example.com#secret")).toBe(false);
    expect(isSafeProviderBaseUrl("http://attacker.example.com")).toBe(false);
    expect(isSafeProviderBaseUrl("https://10.0.0.5")).toBe(false);
  });

  it("persists only non-secret settings with 0600 mode where supported", () => {
    const dir = mkdtempSync(join(tmpdir(), "aegis-provider-settings-"));
    try {
      const file = globalDashboardSettingsPath(join(dir, ".aegis"));
      const settings = updateProviderPreference(emptyDashboardSettings(), "openai", {
        baseUrl: "https://api.openai.com",
        selectedModels: { opus: "o3" },
      });
      writeDashboardSettings(file, settings);
      const raw = readFileSync(file, "utf8");
      expect(raw).toContain("https://api.openai.com");
      expect(raw).not.toContain("sk-test");
      expect(readDashboardSettings(file).providers.openai?.selectedModels?.opus).toBe("o3");
      expect((statSync(file).mode & 0o777).toString(8)).toBe("600");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves effective config as global defaults plus project override plus env status", () => {
    const globalSettings: DashboardSettings = updateProviderPreference(emptyDashboardSettings(), "openai", {
      baseUrl: "https://global.example.com",
      selectedModels: { opus: "o3", haiku: "gpt-4o-mini" },
    });
    const projectSettings: DashboardSettings = updateProviderPreference(emptyDashboardSettings(), "openai", {
      selectedModels: { opus: "gpt-4o" },
    });
    const status = buildProviderSettingsStatus({
      projectName: "widget",
      globalSettings,
      projectSettings,
      globalPath: ".aegis/dashboard-settings.json",
      projectPath: ".aegis/projects/widget/dashboard-settings.json",
      env: { OPENAI_API_KEY: "raw-value-that-must-not-return", PATH: "" },
    });
    const openai = status.providers.find((p) => p.id === "openai")!;
    expect(openai.configured).toBe(true);
    expect(openai.baseUrl).toBe("https://global.example.com");
    expect(openai.selectedModels).toEqual({ opus: "gpt-4o", haiku: "gpt-4o-mini" });
    expect(openai.secret).toEqual({ present: true, source: "env", envVar: "OPENAI_API_KEY" });
    expect(JSON.stringify(status)).not.toContain("raw-value-that-must-not-return");
  });

  it("keeps Anthropic API key status separate from Claude CLI availability", () => {
    const status = buildProviderSettingsStatus({
      projectName: "default",
      globalSettings: emptyDashboardSettings(),
      projectSettings: emptyDashboardSettings(),
      globalPath: ".aegis/dashboard-settings.json",
      projectPath: null,
      env: { ANTHROPIC_API_KEY: "", PATH: "" },
    });
    const anthropic = status.providers.find((p) => p.id === "anthropic")!;
    expect(anthropic.secret).toEqual({ present: false, source: "missing", envVar: "ANTHROPIC_API_KEY" });
    expect(anthropic.executionPaths?.anthropicApi?.available).toBe(false);
    expect(anthropic.executionPaths?.claudeCli?.available).toBe(false);
  });

  it("probes only loopback Ollama URLs with a bounded safe request", async () => {
    const unsafe = await probeProvider({ providerId: "ollama", baseUrl: "http://example.com", fetchImpl: (() => {
      throw new Error("must not fetch non-loopback");
    }) as unknown as typeof fetch });
    expect(unsafe.ok).toBe(false);
    expect(unsafe.message).toMatch(/loopback/);

    const ok = await probeProvider({
      providerId: "ollama",
      baseUrl: "http://localhost:11434",
      fetchImpl: (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
      timeoutMs: 50,
    });
    expect(ok.ok).toBe(true);
  });
});
