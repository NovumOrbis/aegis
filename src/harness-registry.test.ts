/**
 * Tests for the v4.2 harness registry (design §D.3).
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import {
  HARNESS_REGISTRY,
  getHarnessProfile,
  isHarnessAvailable,
  resolveHarnessWithFallback,
  DEFAULT_HARNESS,
} from "./harness-registry.js";

afterEach(() => {
  vi.restoreAllMocks();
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
