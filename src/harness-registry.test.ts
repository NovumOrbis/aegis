/**
 * Tests for the v4.2 harness registry (design §D.3), extended v4.7 (design:
 * private multi-provider design document).
 */

import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import {
  HARNESS_REGISTRY,
  getHarnessProfile,
  isHarnessAvailable,
  resolveHarnessWithFallback,
  getExecutorForHarness,
  DEFAULT_HARNESS,
} from "./harness-registry.js";

const ENV_KEYS = ["OPENAI_API_KEY", "DEEPSEEK_API_KEY"];
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  for (const k of ENV_KEYS) delete process.env[k];
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

// ─── Profile lookup ─────────────────────────────────────────────────────────

describe("getHarnessProfile", () => {
  it("returns the claude profile with its strengths and models", () => {
    const p = getHarnessProfile("claude");
    expect(p).not.toBeNull();
    expect(p!.id).toBe("claude");
    expect(p!.strengths).toContain("audit");
    expect(p!.availableModels).toEqual(["opus", "sonnet", "haiku"]);
    expect(p!.costMultiplier).toBe(1.0);
    expect(p!.available).toBe(true);
  });

  it("returns a known-but-unavailable profile for codex/gemini", () => {
    expect(getHarnessProfile("codex")!.available).toBe(false);
    expect(getHarnessProfile("gemini")!.strengths).toContain("frontend");
  });

  it("returns null for an unknown harness id", () => {
    expect(getHarnessProfile("nonsense")).toBeNull();
  });

  it("registry includes the four declared harnesses", () => {
    expect(Object.keys(HARNESS_REGISTRY).sort()).toEqual(["claude", "codex", "gemini", "opencode"]);
  });
});

// ─── Availability ───────────────────────────────────────────────────────────

describe("isHarnessAvailable", () => {
  it("claude is always available, with or without omnigent", () => {
    expect(isHarnessAvailable("claude", false)).toBe(true);
    expect(isHarnessAvailable("claude", true)).toBe(true);
  });

  it("a non-claude harness is unavailable without omnigent", () => {
    expect(isHarnessAvailable("codex", false)).toBe(false);
    expect(isHarnessAvailable("gemini", false)).toBe(false);
  });

  it("a known non-claude harness becomes available with omnigent active", () => {
    expect(isHarnessAvailable("codex", true)).toBe(true);
    expect(isHarnessAvailable("opencode", true)).toBe(true);
  });

  it("an unknown harness is never available, even with omnigent", () => {
    expect(isHarnessAvailable("nonsense", false)).toBe(false);
    expect(isHarnessAvailable("nonsense", true)).toBe(false);
  });
});

// ─── Resolution + fallback ────────────────────────────────────────────────────

describe("resolveHarnessWithFallback", () => {
  it("returns claude with source 'default' when no hint is given", () => {
    expect(resolveHarnessWithFallback(undefined, false)).toEqual({ harness: "claude", source: "default" });
    expect(resolveHarnessWithFallback("", true)).toEqual({ harness: "claude", source: "default" });
  });

  it("honors an available hint with source 'hint'", () => {
    expect(resolveHarnessWithFallback("claude", false)).toEqual({ harness: "claude", source: "hint" });
    expect(resolveHarnessWithFallback("codex", true)).toEqual({ harness: "codex", source: "hint" });
  });

  it("falls back to claude with source 'fallback' when the hint needs an inactive omnigent", () => {
    const warn = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const r = resolveHarnessWithFallback("codex", false);
    expect(r).toEqual({ harness: DEFAULT_HARNESS, source: "fallback" });
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0]![0])).toMatch(/Omnigent/);
  });

  it("falls back to claude with a warning for an unknown harness", () => {
    const warn = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const r = resolveHarnessWithFallback("nonsense", true);
    expect(r).toEqual({ harness: "claude", source: "fallback" });
    expect(String(warn.mock.calls[0]![0])).toMatch(/unknown harness/);
  });

  it("does not warn when the hint resolves cleanly", () => {
    const warn = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    resolveHarnessWithFallback("claude", false);
    expect(warn).not.toHaveBeenCalled();
  });
});

// ─── v4.7 multi-provider extensions ──────────────────────────────────────────

describe("getHarnessProfile (provider-backed harnesses)", () => {
  it("synthesizes a profile for a provider id not in HARNESS_REGISTRY", () => {
    const p = getHarnessProfile("deepseek");
    expect(p).not.toBeNull();
    expect(p!.id).toBe("deepseek");
    expect(p!.availableModels).toEqual(["sonnet"]);
  });

  it("does not mutate the static HARNESS_REGISTRY when synthesizing", () => {
    getHarnessProfile("openai");
    expect(Object.keys(HARNESS_REGISTRY).sort()).toEqual(["claude", "codex", "gemini", "opencode"]);
  });

  it("reflects env-based availability for a provider-backed harness", () => {
    expect(getHarnessProfile("openai")!.available).toBe(false);
    process.env.OPENAI_API_KEY = "sk-test";
    expect(getHarnessProfile("openai")!.available).toBe(true);
  });
});

describe("isHarnessAvailable (provider-backed harnesses)", () => {
  it("a provider-backed harness is unavailable without its API key, regardless of omnigent", () => {
    expect(isHarnessAvailable("deepseek", false)).toBe(false);
    expect(isHarnessAvailable("deepseek", true)).toBe(false);
  });

  it("becomes available once its API key env var is set", () => {
    process.env.DEEPSEEK_API_KEY = "ds-test";
    expect(isHarnessAvailable("deepseek", false)).toBe(true);
  });
});

describe("resolveHarnessWithFallback (provider-backed harnesses)", () => {
  it("falls back to claude with a provider-specific warning when unconfigured", () => {
    const warn = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const r = resolveHarnessWithFallback("deepseek", false);
    expect(r).toEqual({ harness: DEFAULT_HARNESS, source: "fallback" });
    expect(String(warn.mock.calls[0]![0])).toMatch(/provider/);
  });

  it("honors a provider-backed hint once its API key is set", () => {
    process.env.OPENAI_API_KEY = "sk-test";
    expect(resolveHarnessWithFallback("openai", false)).toEqual({ harness: "openai", source: "hint" });
  });
});

describe("getExecutorForHarness", () => {
  it("returns a claude executor for the claude harness", async () => {
    const executor = await getExecutorForHarness("claude", "claude-sonnet-4-6", null);
    expect(typeof executor).toBe("function");
  });

  it("returns an openai-compat executor for a provider-backed harness", async () => {
    const executor = await getExecutorForHarness("deepseek", "deepseek-chat", null);
    expect(typeof executor).toBe("function");
  });

  it("throws for an unknown harness with no backing provider", async () => {
    await expect(getExecutorForHarness("nonsense", "model", null)).rejects.toThrow(/no provider/);
  });
});
