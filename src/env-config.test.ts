/**
 * BUG 2/3 (v0.4.1 e2e fix) tests for the shared Anthropic env resolution.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { resolveAnthropicKey, resolveAnthropicBaseUrl } from "./env-config.js";

const ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "AEGIS_ANTHROPIC_BASE_URL",
  "ANTHROPIC_BASE_URL",
] as const;

describe("resolveAnthropicKey", () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = {};
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("1. uses ANTHROPIC_API_KEY when set", () => {
    process.env["ANTHROPIC_API_KEY"] = "key-from-api-key";
    expect(resolveAnthropicKey()).toBe("key-from-api-key");
  });

  it("2. falls back to ANTHROPIC_AUTH_TOKEN when API_KEY is unset", () => {
    process.env["ANTHROPIC_AUTH_TOKEN"] = "token-from-auth-token";
    expect(resolveAnthropicKey()).toBe("token-from-auth-token");
  });

  it("3. returns undefined when both are unset", () => {
    expect(resolveAnthropicKey()).toBeUndefined();
  });

  it("4. prefers ANTHROPIC_API_KEY over ANTHROPIC_AUTH_TOKEN when both are set", () => {
    process.env["ANTHROPIC_API_KEY"] = "key-from-api-key";
    process.env["ANTHROPIC_AUTH_TOKEN"] = "token-from-auth-token";
    expect(resolveAnthropicKey()).toBe("key-from-api-key");
  });

  it("5. BUG B: an empty-string ANTHROPIC_API_KEY falls through to ANTHROPIC_AUTH_TOKEN", () => {
    process.env["ANTHROPIC_API_KEY"] = "";
    process.env["ANTHROPIC_AUTH_TOKEN"] = "token-from-auth-token";
    expect(resolveAnthropicKey()).toBe("token-from-auth-token");
  });

  it("6. BUG B: an undefined ANTHROPIC_API_KEY falls through to ANTHROPIC_AUTH_TOKEN", () => {
    delete process.env["ANTHROPIC_API_KEY"];
    process.env["ANTHROPIC_AUTH_TOKEN"] = "token-from-auth-token";
    expect(resolveAnthropicKey()).toBe("token-from-auth-token");
  });

  it("7. BUG B: an empty-string ANTHROPIC_API_KEY with no AUTH_TOKEN set returns undefined (not '')", () => {
    process.env["ANTHROPIC_API_KEY"] = "";
    expect(resolveAnthropicKey()).toBeUndefined();
  });
});

describe("resolveAnthropicBaseUrl", () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = {};
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("1. defaults to https://api.anthropic.com when nothing is set", () => {
    expect(resolveAnthropicBaseUrl()).toBe("https://api.anthropic.com");
  });

  it("2. uses AEGIS_ANTHROPIC_BASE_URL when set", () => {
    process.env["AEGIS_ANTHROPIC_BASE_URL"] = "https://aegis-proxy.example.com";
    expect(resolveAnthropicBaseUrl()).toBe("https://aegis-proxy.example.com");
  });

  it("3. falls back to ANTHROPIC_BASE_URL when AEGIS_ANTHROPIC_BASE_URL is unset", () => {
    process.env["ANTHROPIC_BASE_URL"] = "https://deepseek-proxy.example.com";
    expect(resolveAnthropicBaseUrl()).toBe("https://deepseek-proxy.example.com");
  });

  it("4. prefers AEGIS_ANTHROPIC_BASE_URL over ANTHROPIC_BASE_URL when both are set", () => {
    process.env["AEGIS_ANTHROPIC_BASE_URL"] = "https://aegis-proxy.example.com";
    process.env["ANTHROPIC_BASE_URL"] = "https://deepseek-proxy.example.com";
    expect(resolveAnthropicBaseUrl()).toBe("https://aegis-proxy.example.com");
  });
});
