/**
 * §7 unsupported-primitive fault injection at a real call site (ADR-004 C14,
 * C19).
 *
 * A capability that is present on the development machine proves nothing about
 * what happens when it is absent. `fs.constants` is non-configurable, so this
 * file mocks the `fs` module to remove `O_NOFOLLOW` and asserts the delivery
 * writer refuses deterministically, naming the primitive, instead of falling
 * back to a plain open — the exact silent degradation §7 forbids.
 *
 * It lives in its own file because the module mock is hoisted.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const faults = vi.hoisted(() => ({ removeNoFollow: false }));

vi.mock("fs", async importOriginal => {
  const actual = await importOriginal<typeof import("fs")>();
  return {
    ...actual,
    default: actual,
    get constants() {
      if (!faults.removeNoFollow) return actual.constants;
      const { O_NOFOLLOW: _omit, ...rest } = actual.constants;
      return rest as typeof actual.constants;
    },
  };
});

const { mkdtempSync, mkdirSync, rmSync, readdirSync } = await import("fs");
const { tmpdir } = await import("os");
const { join } = await import("path");
const { safeWriteFile } = await import("./delivery-adapters.js");

describe("O_NOFOLLOW unavailable → deterministic refusal (C14, C19)", () => {
  let dir: string;
  let ws: string;

  beforeEach(() => {
    faults.removeNoFollow = false;
    dir = mkdtempSync(join(tmpdir(), "aegis-nofollow-"));
    ws = join(dir, "ws");
    mkdirSync(ws, { recursive: true, mode: 0o700 });
  });
  afterEach(() => {
    faults.removeNoFollow = false;
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes normally while O_NOFOLLOW is available", () => {
    expect(safeWriteFile(ws, "out.txt", "x")).toBe(join(ws, "out.txt"));
  });

  it("REFUSES when O_NOFOLLOW is unavailable, naming the primitive", () => {
    faults.removeNoFollow = true;
    expect(() => safeWriteFile(ws, "out.txt", "x")).toThrow(/O_NOFOLLOW is unavailable/);
  });

  it("writes nothing on the unsupported path (no plain-open fallback)", () => {
    faults.removeNoFollow = true;
    expect(() => safeWriteFile(ws, "out.txt", "x")).toThrow();
    expect(readdirSync(ws)).toEqual([]);
  });

  it("the refusal explicitly declines to proceed without protection", () => {
    faults.removeNoFollow = true;
    expect(() => safeWriteFile(ws, "out.txt", "x")).toThrow(
      /refusing to write without no-follow leaf protection/
    );
  });

  it("recovers once the capability returns", () => {
    faults.removeNoFollow = true;
    expect(() => safeWriteFile(ws, "out.txt", "x")).toThrow();
    faults.removeNoFollow = false;
    expect(safeWriteFile(ws, "out.txt", "x")).toBe(join(ws, "out.txt"));
  });
});
