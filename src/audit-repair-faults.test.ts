/**
 * Audit-repair fault-injection suite (Security work A — interrupted repair,
 * repair atomicity, original evidence preservation under failure).
 *
 * These scenarios need failures injected at exact points inside the repair
 * transaction — mid-durable-write, at publication, and at the quarantine
 * read-back. `vi.spyOn` cannot redefine Node's `fs` builtins under ESM named
 * imports, so this file mocks the `fs` module itself and delegates to the real
 * implementation except at the injected fault.
 *
 * It lives in its own file because the module mock is hoisted and would
 * otherwise apply to every test in the suite.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

/** Fault switches, hoisted so the `vi.mock` factory can close over them. */
const faults = vi.hoisted(() => ({
  /** Throw from the Nth fsyncSync call (1-based). 0 disables. */
  failFsyncOnCall: 0,
  /** Throw from renameSync. */
  failRename: false,
  /** Return corrupted bytes when reading back the quarantined original. */
  corruptQuarantineReadback: false,
  fsyncCalls: 0,
  quarantineFds: new Set<number>(),
  replaceRootAfterWriteCall: 0,
  writeCalls: 0,
  rootToReplace: "",
}));

vi.mock("fs", async importOriginal => {
  const actual = await importOriginal<typeof import("fs")>();
  return {
    ...actual,
    default: actual,
    fsyncSync: (fd: number) => {
      faults.fsyncCalls++;
      if (faults.failFsyncOnCall > 0 && faults.fsyncCalls === faults.failFsyncOnCall) {
        throw new Error("simulated crash during durable write");
      }
      return actual.fsyncSync(fd);
    },
    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      const fd = actual.openSync(...args);
      if (typeof args[0] === "string" && args[0].includes("quarantine")) {
        faults.quarantineFds.add(fd);
      }
      return fd;
    }) as typeof actual.openSync,
    closeSync: (fd: number) => {
      faults.quarantineFds.delete(fd);
      return actual.closeSync(fd);
    },
    writeSync: ((...args: Parameters<typeof actual.writeSync>) => {
      const result = actual.writeSync(...args);
      faults.writeCalls++;
      if (faults.replaceRootAfterWriteCall === faults.writeCalls && faults.rootToReplace) {
        actual.renameSync(faults.rootToReplace, `${faults.rootToReplace}.replaced`);
        actual.mkdirSync(faults.rootToReplace);
      }
      return result;
    }) as typeof actual.writeSync,
    renameSync: (from: string, to: string) => {
      // Capability preflight also exercises same-directory rename.  Inject
      // only at the repair transaction's publication edge so this test proves
      // the original has already reached quarantine before publication fails.
      if (faults.failRename && from.includes(".repair-") && to.endsWith("audit-log.jsonl")) {
        throw new Error("simulated publication failure");
      }
      return actual.renameSync(from, to);
    },
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      const [p] = args;
      if (
        faults.corruptQuarantineReadback &&
        ((typeof p === "string" && p.includes("quarantine")) ||
          (typeof p === "number" && faults.quarantineFds.has(p)))
      ) {
        return Buffer.from("corrupted-quarantine-bytes");
      }
      return actual.readFileSync(...args);
    }) as typeof actual.readFileSync,
  };
});

const { mkdtempSync, rmSync, readFileSync, readdirSync, existsSync, writeFileSync } =
  await import("fs");
const { tmpdir } = await import("os");
const { join } = await import("path");
const { AuditLog } = await import("./audit-log.js");
const { performRepair, quarantineDirFor, provenancePathFor } = await import("./audit-repair.js");

const SECRET = "repair-fault-suite-secret-0123456789";

describe("audit repair under injected faults (Security work A)", () => {
  let dir: string;
  let logPath: string;

  beforeEach(() => {
    faults.failFsyncOnCall = 0;
    faults.failRename = false;
    faults.corruptQuarantineReadback = false;
    faults.fsyncCalls = 0;
    faults.quarantineFds.clear();
    faults.replaceRootAfterWriteCall = 0;
    faults.writeCalls = 0;
    faults.rootToReplace = "";
    dir = mkdtempSync(join(tmpdir(), "aegis-repair-fault-"));
    logPath = join(dir, "audit-log.jsonl");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(`${dir}.replaced`, { recursive: true, force: true });
  });

  function healthyLog(n = 3): void {
    const log = new AuditLog(logPath, SECRET);
    for (let i = 0; i < n; i++) {
      log.append("NODE_COMPLETED", "exec_fault0000001", { node_id: `n${i}`, i });
    }
    // AuditLog append is durable now; repair fault ordinals start at the
    // transaction boundary, not at setup writes.
    faults.fsyncCalls = 0;
    faults.writeCalls = 0;
  }

  function tamper(idx = 0): void {
    const ls = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
    const e = JSON.parse(ls[idx]!) as Record<string, unknown>;
    e.injected_by_attacker = true;
    ls[idx] = JSON.stringify(e);
    writeFileSync(logPath, ls.join("\n") + "\n");
  }

  // ── publication failure ──────────────────────────────────────────────────

  describe("publication failure", () => {
    it("leaves the original log byte-identical", () => {
      healthyLog(3);
      const before = readFileSync(logPath);

      faults.failRename = true;
      expect(() => performRepair(logPath, SECRET, { operator: "op" })).toThrow(
        /simulated publication failure/
      );

      expect(readFileSync(logPath)).toEqual(before);
      expect(new AuditLog(logPath, SECRET).verify()).toEqual({ valid: true });
    });

    it("cleans up the temp file rather than leaving debris", () => {
      healthyLog(3);
      faults.failRename = true;
      expect(() => performRepair(logPath, SECRET, { operator: "op" })).toThrow();

      expect(readdirSync(dir).filter(f => f.includes(".tmp"))).toEqual([]);
    });

    it("still preserved the original in quarantine before failing", () => {
      healthyLog(3);
      const originalBytes = readFileSync(logPath);

      faults.failRename = true;
      expect(() => performRepair(logPath, SECRET, { operator: "op" })).toThrow();

      const q = readdirSync(quarantineDirFor(logPath));
      expect(q).toHaveLength(1);
      expect(readFileSync(join(quarantineDirFor(logPath), q[0]!))).toEqual(originalBytes);
    });

    it("writes no provenance record for a transaction that never published", () => {
      healthyLog(3);
      faults.failRename = true;
      expect(() => performRepair(logPath, SECRET, { operator: "op" })).toThrow();

      expect(existsSync(provenancePathFor(logPath))).toBe(false);
    });

    it("a retry after the fault clears succeeds and produces a valid chain", () => {
      healthyLog(3);
      faults.failRename = true;
      expect(() => performRepair(logPath, SECRET, { operator: "op" })).toThrow();

      faults.failRename = false;
      const r = performRepair(logPath, SECRET, { operator: "op" });
      expect(r).not.toBeNull();
      expect(new AuditLog(logPath, SECRET).verify()).toEqual({ valid: true });
    });
  });

  // ── interruption during the durable write ────────────────────────────────

  describe("interruption during the durable write", () => {
    it("leaves the original intact when the temp write is interrupted", () => {
      healthyLog(5);
      const before = readFileSync(logPath);

      // fsync order in the transaction: 1 = quarantine copy, 2 = temp log.
      faults.failFsyncOnCall = 2;
      expect(() => performRepair(logPath, SECRET, { operator: "op" })).toThrow(
        /simulated crash during durable write/
      );

      expect(readFileSync(logPath)).toEqual(before);
      expect(new AuditLog(logPath, SECRET).verify()).toEqual({ valid: true });
    });

    it("leaves the original intact when the quarantine write is interrupted", () => {
      healthyLog(3);
      const before = readFileSync(logPath);

      faults.failFsyncOnCall = 1; // fail while preserving the original
      expect(() => performRepair(logPath, SECRET, { operator: "op" })).toThrow();

      // The live log was never reached, so it is untouched.
      expect(readFileSync(logPath)).toEqual(before);
    });

    it("never leaves the live log as a partial JSONL file", () => {
      healthyLog(8);
      faults.failFsyncOnCall = 2;
      expect(() => performRepair(logPath, SECRET, { operator: "op" })).toThrow();

      const ls = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
      expect(ls).toHaveLength(8);
      for (const l of ls) expect(() => JSON.parse(l)).not.toThrow();
    });
  });

  // ── quarantine integrity gate ────────────────────────────────────────────

  describe("quarantine integrity gate", () => {
    it("aborts before mutating when the quarantined copy does not match", () => {
      healthyLog(3);
      const before = readFileSync(logPath);

      faults.corruptQuarantineReadback = true;
      expect(() => performRepair(logPath, SECRET, { operator: "op" })).toThrow(
        /quarantined original does not match source/
      );

      expect(readFileSync(logPath)).toEqual(before);
      expect(existsSync(provenancePathFor(logPath))).toBe(false);
    });

    it("does not publish a repair whose evidence could not be preserved", () => {
      healthyLog(3);
      tamper(0);
      const brokenBefore = readFileSync(logPath);

      faults.corruptQuarantineReadback = true;
      expect(() =>
        performRepair(logPath, SECRET, { operator: "op", allowUnverified: true })
      ).toThrow(/quarantined original does not match source/);

      // The tampered log stays tampered — a repair that cannot preserve
      // evidence must not silently proceed.
      expect(readFileSync(logPath)).toEqual(brokenBefore);
      expect(new AuditLog(logPath, SECRET).verify().valid).toBe(false);
    });
  });

  describe("immutable parent-generation checkpoints (B2-005 A.2-A.4)", () => {
    it.each([1, 2, 3])(
      "aborts when the audit parent is replaced after transaction write %i",
      (writeCall) => {
        healthyLog(3);
        const before = readFileSync(logPath);
        faults.rootToReplace = dir;
        faults.replaceRootAfterWriteCall = writeCall;

        expect(() => performRepair(logPath, SECRET, { operator: "op" })).toThrow(
          /anchor component changed|root generation changed|provenance append failed/i
        );
        expect(readFileSync(join(`${dir}.replaced`, "audit-log.jsonl"))).toEqual(before);
        expect(existsSync(logPath)).toBe(false);
      }
    );
  });
});
