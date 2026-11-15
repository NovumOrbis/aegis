import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  rmSync,
  readFileSync,
  writeFileSync,
  mkdtempSync,
  mkdirSync,
  symlinkSync,
  statSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  safePath,
  safeWriteFile,
  lstatIfPresent,
  isWithin,
  acquireDeliveryLock,
  DELIVERY_LOCK_NAME,
} from "./delivery-adapters.js";

const OUTPUT_DIR = ".aegis/test-delivery-output";
const EXEC_ID = "exec_delivery_test";

function cleanup() {
  if (existsSync(OUTPUT_DIR)) rmSync(OUTPUT_DIR, { recursive: true });
}

beforeEach(cleanup);
afterEach(cleanup);

// ─── U011–U014: delivery filesystem protections ─────────────────────────────

describe("delivery filesystem protections (U011-U014)", () => {
  let dir: string;
  let base: string;
  let outside: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-delivery-sec-"));
    base = join(dir, "workspace");
    outside = join(dir, "outside");
    mkdirSync(base, { recursive: true, mode: 0o700 });
    mkdirSync(outside, { recursive: true, mode: 0o700 });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // ── U011: safePath / lstatIfPresent / isWithin ──────────────────────────

  describe("safePath — lexical escapes", () => {
    const escapes = [
      "../escape.txt",
      "a/../../escape.txt",
      "/etc/passwd",
      "..",
      ".",
      "",
      "   ",
      "sub/../../out.txt",
    ];
    for (const bad of escapes) {
      it(`rejects ${JSON.stringify(bad)}`, () => {
        expect(() => safePath(base, bad)).toThrow(/Path traversal detected/);
      });
    }

    it("accepts a legitimate nested name", () => {
      expect(safePath(base, "sub/dir/file.txt")).toBe(join(base, "sub/dir/file.txt"));
    });

    it("accepts a name containing dots that is NOT a traversal", () => {
      // `..` as a substring is legitimate; only a `..` SEGMENT is a traversal.
      expect(safePath(base, "notes..draft.txt")).toBe(join(base, "notes..draft.txt"));
      expect(safePath(base, "v1.2.3.txt")).toBe(join(base, "v1.2.3.txt"));
    });
  });

  describe("safePath — symlink components", () => {
    it("rejects a symlinked intermediate directory", () => {
      symlinkSync(outside, join(base, "link"));
      expect(() => safePath(base, "link/file.txt")).toThrow(/symlink component/);
    });

    it("rejects a symlinked leaf", () => {
      const target = join(outside, "target.txt");
      writeFileSync(target, "ORIGINAL", "utf8");
      symlinkSync(target, join(base, "leaf.txt"));
      expect(() => safePath(base, "leaf.txt")).toThrow(/symlink component/);
    });

    it("rejects a DANGLING symlinked leaf (not treated as absent)", () => {
      symlinkSync(join(outside, "nope"), join(base, "dangling.txt"));
      expect(() => safePath(base, "dangling.txt")).toThrow(/symlink component/);
    });

    it("rejects a non-directory parent", () => {
      writeFileSync(join(base, "afile"), "x", "utf8");
      expect(() => safePath(base, "afile/child.txt")).toThrow(/non-directory parent/);
    });
  });

  describe("lstatIfPresent / isWithin", () => {
    it("lstatIfPresent returns null for an absent path", () => {
      expect(lstatIfPresent(join(base, "nope"))).toBeNull();
    });

    it("lstatIfPresent reports a symlink without following it", () => {
      symlinkSync(outside, join(base, "l"));
      expect(lstatIfPresent(join(base, "l"))!.isSymbolicLink()).toBe(true);
    });

    it("isWithin accepts a contained path and rejects an escape", () => {
      expect(isWithin(base, join(base, "a", "b.txt"))).toBe(true);
      expect(isWithin(base, join(outside, "b.txt"))).toBe(false);
      expect(isWithin(base, `${base}-sibling/x.txt`)).toBe(false);
    });

    it("isWithin rejects a path reached through a symlink", () => {
      symlinkSync(outside, join(base, "link"));
      expect(isWithin(base, join(base, "link", "x.txt"))).toBe(false);
    });
  });

  // ── U012: safeWriteFile no-follow leaf protection ───────────────────────

  describe("safeWriteFile", () => {
    it("writes a file inside the base", () => {
      const p = safeWriteFile(base, "out.txt", "hello");
      expect(readFileSync(p, "utf8")).toBe("hello");
      expect(p).toBe(join(base, "out.txt"));
    });

    it("creates missing parents privately", () => {
      safeWriteFile(base, "deep/nested/out.txt", "x");
      expect(statSync(join(base, "deep")).mode & 0o777).toBe(0o700);
    });

    it("refuses to write THROUGH a symlinked leaf (the leaf-swap attack)", () => {
      const target = join(outside, "captured.txt");
      writeFileSync(target, "ORIGINAL", "utf8");
      symlinkSync(target, join(base, "out.txt"));

      expect(() => safeWriteFile(base, "out.txt", "ATTACKER")).toThrow(
        /Path traversal detected/
      );
      // The link target is untouched — this is the whole point of O_NOFOLLOW.
      expect(readFileSync(target, "utf8")).toBe("ORIGINAL");
    });

    it("refuses a symlinked intermediate directory", () => {
      symlinkSync(outside, join(base, "link"));
      expect(() => safeWriteFile(base, "link/out.txt", "x")).toThrow(/Path traversal detected/);
      expect(existsSync(join(outside, "out.txt"))).toBe(false);
    });

    it("overwrites its own regular file", () => {
      safeWriteFile(base, "out.txt", "first");
      const p = safeWriteFile(base, "out.txt", "second");
      expect(readFileSync(p, "utf8")).toBe("second");
    });

    it("writes 0600", () => {
      const p = safeWriteFile(base, "out.txt", "x");
      expect(statSync(p).mode & 0o777).toBe(0o600);
    });
  });
});

// ─── C12 / B2-002: cooperative delivery lock ────────────────────────────────

describe("cooperative delivery lock (C12, B2-002)", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-dlock-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("acquires and releases a per-root lock", () => {
    const release = acquireDeliveryLock(dir);
    expect(existsSync(join(dir, DELIVERY_LOCK_NAME))).toBe(true);
    release();
    expect(existsSync(join(dir, DELIVERY_LOCK_NAME))).toBe(false);
  });

  it("refuses a second concurrent holder of the same root", () => {
    const release = acquireDeliveryLock(dir);
    expect(() => acquireDeliveryLock(dir)).toThrow();
    release();
    expect(() => acquireDeliveryLock(dir)()).not.toThrow();
  });

  it("is documented as cooperative, not a security boundary (ADR-004 §5.3)", () => {
    // The lock coordinates cooperating Aegis processes. A malicious same-UID
    // process simply does not participate, and nothing here claims otherwise.
    const release = acquireDeliveryLock(dir);
    rmSync(join(dir, DELIVERY_LOCK_NAME)); // a non-participant removes it
    expect(() => acquireDeliveryLock(dir)).not.toThrow();
    release();
  });
});
