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

describe("Fix 1: customAuthEnvVarNotSet flag for custom provider", () => {
  it("sets customAuthEnvVarNotSet:true when customAuthEnvVar is configured but the env var is absent", () => {
    const settings = updateProviderPreference(emptyDashboardSettings(), "custom", {
      customAuthEnvVar: "MY_CUSTOM_API_KEY",
      enabled: true,
    });
    const status = buildProviderSettingsStatus({
      projectName: "p",
      globalSettings: settings,
      projectSettings: emptyDashboardSettings(),
      globalPath: ".aegis/dashboard-settings.json",
      projectPath: null,
      env: { PATH: "" }, // MY_CUSTOM_API_KEY is absent
    });
    const custom = status.providers.find((p) => p.id === "custom")!;
    expect(custom.customAuthEnvVar).toBe("MY_CUSTOM_API_KEY");
    expect(custom.customAuthEnvVarNotSet).toBe(true);
  });

  it("does not set customAuthEnvVarNotSet when the env var is present", () => {
    const settings = updateProviderPreference(emptyDashboardSettings(), "custom", {
      customAuthEnvVar: "MY_CUSTOM_API_KEY",
      enabled: true,
    });
    const status = buildProviderSettingsStatus({
      projectName: "p",
      globalSettings: settings,
      projectSettings: emptyDashboardSettings(),
      globalPath: ".aegis/dashboard-settings.json",
      projectPath: null,
      env: { MY_CUSTOM_API_KEY: "sk-some-value", PATH: "" },
    });
    const custom = status.providers.find((p) => p.id === "custom")!;
    expect(custom.customAuthEnvVarNotSet).toBeUndefined();
  });

  it("does not set customAuthEnvVarNotSet when no customAuthEnvVar is configured", () => {
    const status = buildProviderSettingsStatus({
      projectName: "p",
      globalSettings: emptyDashboardSettings(),
      projectSettings: emptyDashboardSettings(),
      globalPath: ".aegis/dashboard-settings.json",
      projectPath: null,
      env: { PATH: "" },
    });
    const custom = status.providers.find((p) => p.id === "custom")!;
    expect(custom.customAuthEnvVarNotSet).toBeUndefined();
  });

  it("never sets customAuthEnvVarNotSet for non-custom providers", () => {
    const status = buildProviderSettingsStatus({
      projectName: "p",
      globalSettings: emptyDashboardSettings(),
      projectSettings: emptyDashboardSettings(),
      globalPath: ".aegis/dashboard-settings.json",
      projectPath: null,
      env: { PATH: "" },
    });
    for (const p of status.providers.filter((r) => r.id !== "custom")) {
      expect(p.customAuthEnvVarNotSet).toBeUndefined();
    }
  });
});

describe("Fix 2: Ollama probe rate limiting (1 probe per 5 seconds per baseUrl)", () => {
  it("allows the first probe through", async () => {
    const result = await probeProvider({
      providerId: "ollama",
      baseUrl: "http://127.0.0.1:19998",
      fetchImpl: (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
      timeoutMs: 50,
    });
    expect(result.ok).toBe(true);
  });

  it("rate-limits a second probe to the same URL within 5 seconds", async () => {
    const url = "http://127.0.0.1:19997";
    // First probe — allowed.
    await probeProvider({
      providerId: "ollama",
      baseUrl: url,
      fetchImpl: (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
      timeoutMs: 50,
    });
    // Second probe immediately after — rate-limited.
    const result = await probeProvider({
      providerId: "ollama",
      baseUrl: url,
      fetchImpl: (() => { throw new Error("should not be called"); }) as unknown as typeof fetch,
      timeoutMs: 50,
    });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/rate-limit/i);
  });

  it("does not rate-limit different baseUrls independently", async () => {
    const url1 = "http://127.0.0.1:19996";
    const url2 = "http://127.0.0.1:19995";
    await probeProvider({
      providerId: "ollama",
      baseUrl: url1,
      fetchImpl: (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
      timeoutMs: 50,
    });
    // url2 is not rate-limited
    const result = await probeProvider({
      providerId: "ollama",
      baseUrl: url2,
      fetchImpl: (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
      timeoutMs: 50,
    });
    expect(result.ok).toBe(true);
  });
});

describe("Fix 3: writeDashboardSettings atomic write (temp-file + rename)", () => {
  it("writes the file and the result is valid JSON with correct content", () => {
    const dir = mkdtempSync(join(tmpdir(), "aegis-atomic-write-test-"));
    try {
      const file = globalDashboardSettingsPath(join(dir, ".aegis"));
      const settings = updateProviderPreference(emptyDashboardSettings(), "openai", {
        baseUrl: "https://api.openai.com",
      });
      writeDashboardSettings(file, settings);
      const loaded = readDashboardSettings(file);
      expect(loaded.providers.openai?.baseUrl).toBe("https://api.openai.com");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves no .tmp file after a successful write", () => {
    const dir = mkdtempSync(join(tmpdir(), "aegis-atomic-write-test-"));
    try {
      const file = globalDashboardSettingsPath(join(dir, ".aegis"));
      writeDashboardSettings(file, emptyDashboardSettings());
      const { readdirSync } = require("fs");
      const files = readdirSync(join(dir, ".aegis")) as string[];
      expect(files.some((f: string) => f.includes(".tmp"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
