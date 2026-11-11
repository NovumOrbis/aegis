/**
 * Tests for the v4.7 provider registry (design: private multi-provider design document).
 */

import { describe, it, expect } from "vitest";
import {
  PROVIDER_REGISTRY,
  getProvider,
  detectAvailableProviders,
  resolveModelForProvider,
  getProviderForHarness,
} from "./provider-registry.js";
import { CANONICAL_MODEL_IDS, STATIC_CATALOG_SOURCE } from "./model-intelligence/index.js";

// ─── getProvider ────────────────────────────────────────────────────────────

describe("getProvider", () => {
  it("returns the anthropic provider, always available", () => {
    const p = getProvider("anthropic");
    expect(p).not.toBeNull();
    expect(p!.apiCompatibility).toBe("anthropic");
    expect(p!.available).toBe(true);
  });

  it("returns the openai provider with its models", () => {
    const p = getProvider("openai");
    expect(p).not.toBeNull();
    expect(p!.apiCompatibility).toBe("openai-compat");
    expect(p!.models.map((m) => m.id)).toEqual(["gpt-4o", "gpt-4o-mini", "o3"]);
  });

  it("returns the deepseek provider with its models", () => {
    const p = getProvider("deepseek");
    expect(p).not.toBeNull();
    expect(p!.models.map((m) => m.id)).toEqual(["deepseek-chat", "deepseek-coder"]);
  });

  it("returns the ollama provider with a localhost baseUrl and no authEnvVar", () => {
    const p = getProvider("ollama");
    expect(p).not.toBeNull();
    expect(p!.baseUrl).toBe("http://localhost:11434");
    expect(p!.authEnvVar).toBeUndefined();
  });

  it("returns the custom provider with no built-in models", () => {
    const p = getProvider("custom");
    expect(p).not.toBeNull();
    expect(p!.models).toEqual([]);
  });

  it("returns null for an unknown provider id", () => {
    expect(getProvider("nonsense")).toBeNull();
  });

  it("registry contains exactly the five declared providers", () => {
    expect(Object.keys(PROVIDER_REGISTRY).sort()).toEqual(
      ["anthropic", "custom", "deepseek", "ollama", "openai"]
    );
  });
});

// ─── detectAvailableProviders ───────────────────────────────────────────────

describe("detectAvailableProviders", () => {
  it("anthropic is always available even with an empty env", () => {
    expect(detectAvailableProviders({})).toEqual(["anthropic"]);
  });

  it("detects openai when OPENAI_API_KEY is set and non-empty", () => {
    const result = detectAvailableProviders({ OPENAI_API_KEY: "sk-test" });
    expect(result).toContain("anthropic");
    expect(result).toContain("openai");
  });

  it("does not detect openai when OPENAI_API_KEY is an empty string", () => {
    const result = detectAvailableProviders({ OPENAI_API_KEY: "" });
    expect(result).not.toContain("openai");
  });

  it("detects deepseek when DEEPSEEK_API_KEY is set", () => {
    const result = detectAvailableProviders({ DEEPSEEK_API_KEY: "ds-test" });
    expect(result).toContain("deepseek");
  });

  it("does not probe ollama by default (no network call implied)", () => {
    const result = detectAvailableProviders({});
    expect(result).not.toContain("ollama");
  });

  it("includes ollama only when ollamaAvailable opt is explicitly true", () => {
    const result = detectAvailableProviders({}, { ollamaAvailable: true });
    expect(result).toContain("ollama");
  });

  it("detects multiple providers simultaneously", () => {
    const result = detectAvailableProviders(
      { OPENAI_API_KEY: "a", DEEPSEEK_API_KEY: "b" },
      { ollamaAvailable: true }
    );
    expect(result.sort()).toEqual(["anthropic", "deepseek", "ollama", "openai"]);
  });

  it("custom provider is never auto-detected (no authEnvVar declared)", () => {
    const result = detectAvailableProviders({ MY_LLM_KEY: "x" });
    expect(result).not.toContain("custom");
  });
});

// ─── resolveModelForProvider ─────────────────────────────────────────────────

describe("resolveModelForProvider", () => {
  it("resolves opus tier on anthropic to claude-opus-4-8", () => {
    const spec = resolveModelForProvider("opus", "anthropic");
    expect(spec?.id).toBe("claude-opus-4-8");
  });

  it("resolves haiku tier on openai to gpt-4o-mini", () => {
    const spec = resolveModelForProvider("haiku", "openai");
    expect(spec?.id).toBe("gpt-4o-mini");
  });

  it("resolves sonnet tier on deepseek to deepseek-chat (first match)", () => {
    const spec = resolveModelForProvider("sonnet", "deepseek");
    expect(spec?.id).toBe("deepseek-chat");
  });

  it("returns null when the provider has no model at the requested tier", () => {
    expect(resolveModelForProvider("opus", "ollama")).toBeNull();
  });

  it("returns null for an unknown provider", () => {
    expect(resolveModelForProvider("opus", "nonsense")).toBeNull();
  });

  it("does not reconcile the provider haiku spelling with the static catalog id", () => {
    const providerId = resolveModelForProvider("haiku", "anthropic")?.id;
    const catalogId = STATIC_CATALOG_SOURCE.models().find(
      (model) => model.tier === "haiku",
    )?.modelId;

    expect(providerId).toBe("claude-haiku-4-5");
    expect(catalogId).toBe(CANONICAL_MODEL_IDS.haiku);
    expect(providerId).not.toBe(catalogId);
  });
});

// ─── getProviderForHarness ───────────────────────────────────────────────────

describe("getProviderForHarness", () => {
  it("maps the claude harness to the anthropic provider", () => {
    expect(getProviderForHarness("claude")?.id).toBe("anthropic");
  });

  it("maps a provider-named harness directly to itself", () => {
    expect(getProviderForHarness("deepseek")?.id).toBe("deepseek");
    expect(getProviderForHarness("ollama")?.id).toBe("ollama");
  });

  it("returns null for an unknown harness", () => {
    expect(getProviderForHarness("nonsense")).toBeNull();
  });
});
