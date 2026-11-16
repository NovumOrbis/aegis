/**
 * Append-lock handover between ordinary writers.
 *
 * A waiter reads a lock it does not hold in order to judge whether it is
 * stale. A peer may release that lock, and the next peer create its own,
 * while the read is in progress. On a filesystem that reuses inode numbers
 * (seen on overlayfs) the new lock then has the device, inode, mode and owner
 * of the one the waiter first observed, and the waiter used to treat the
 * failed read as an authority violation and refuse the append.
 *
 * The first case reproduces exactly that observation sequence without relying
 * on the filesystem's allocation behaviour: the read's open fails once with
 * ENOENT while a regular lock with the identical identity is at the path
 * afterwards. The remaining cases pin what must stay a refusal.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "child_process";
import { tmpdir } from "os";
import { join } from "path";

const fault = vi.hoisted(() => ({
  /** Lock path whose next read-only open is intercepted; null disarms. */
  lock: null as string | null,
  /** errno code the intercepted open fails with. */
  code: "ENOENT",
  /** Runs at the moment of the intercepted open, before it fails. */
  onFire: null as (() => void) | null,
  fired: 0,
}));

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  const openSync = ((path: unknown, flags: unknown, ...rest: unknown[]) => {
    const readOnly = typeof flags === "number" &&
      (flags & (actual.constants.O_WRONLY | actual.constants.O_RDWR)) === 0;
    if (fault.lock !== null && path === fault.lock && readOnly) {
      fault.lock = null;
      fault.fired += 1;
      fault.onFire?.();
      throw Object.assign(new Error(`${fault.code}: simulated, open '${String(path)}'`), { code: fault.code });
    }
    return (actual.openSync as (...args: unknown[]) => number)(path, flags, ...rest);
  }) as typeof actual.openSync;
  return { ...actual, default: { ...actual, openSync }, openSync };
});

const fs = await vi.importActual<typeof import("fs")>("fs");
const { AuditLog } = await import("./audit-log.js");

const SECRET = "lock-handover-test-secret";

describe("append lock handover (unheld lock changes while a waiter reads it)", () => {
  let dir: string;
  let path: string;
  let lock: string;
  let deadPid: number;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "aegis-lock-handover-")));
    path = join(dir, "audit-log.jsonl");
    lock = path + ".lock";
    process.env["AEGIS_HMAC_SECRET"] = SECRET;
    process.env["AEGIS_LOCK_TIMEOUT_MS"] = "1500";
    // A pid that has provably exited, so the planted lock is abandoned.
    deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
    fault.lock = null;
    fault.code = "ENOENT";
    fault.onFire = null;
    fault.fired = 0;
  });

  afterEach(() => {
    fault.lock = null;
    delete process.env["AEGIS_LOCK_TIMEOUT_MS"];
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function plantAbandonedLock(): void {
    fs.writeFileSync(lock, `${deadPid}:0011223344556677`, { mode: 0o600 });
  }

  it("retries when the lock vanished during the read and a lock with the same identity is there afterwards", () => {
    plantAbandonedLock();
    fault.lock = lock; // the open fails once; the same regular file stays at the path
    const log = new AuditLog(path);
    const entry = log.append("PLAN_CREATED", "exec_handover01", { goal: "g" });
    expect(fault.fired).toBe(1);
    expect(entry.seq).toBe(1);
    expect(fs.existsSync(lock)).toBe(false);
    const lines = fs.readFileSync(path, "utf8").split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(new AuditLog(path).verify()).toEqual({ valid: true });
  });

  it("still refuses a permission error on the lock read", () => {
    plantAbandonedLock();
    fault.lock = lock;
    fault.code = "EACCES";
    expect(() => new AuditLog(path).append("PLAN_CREATED", "exec_handover02", {})).toThrow(/EACCES/);
    expect(fault.fired).toBe(1);
    expect(fs.existsSync(path)).toBe(false);
    expect(fs.readFileSync(lock, "utf8")).toBe(`${deadPid}:0011223344556677`);
  });

  it("still refuses when the lock is replaced by a directory during the read", () => {
    plantAbandonedLock();
    fault.lock = lock;
    fault.onFire = () => {
      fs.unlinkSync(lock);
      fs.mkdirSync(lock);
    };
    expect(() => new AuditLog(path).append("PLAN_CREATED", "exec_handover03", {})).toThrow(/ENOENT|not a regular file|non-file/);
    expect(fs.existsSync(path)).toBe(false);
    expect(fs.statSync(lock).isDirectory()).toBe(true);
  });

  it("still refuses when the lock is replaced by a symlink during the read", () => {
    plantAbandonedLock();
    const victim = join(dir, "victim.txt");
    fs.writeFileSync(victim, "UNCHANGED");
    fault.lock = lock;
    fault.onFire = () => {
      fs.unlinkSync(lock);
      fs.symlinkSync(victim, lock);
    };
    expect(() => new AuditLog(path).append("PLAN_CREATED", "exec_handover04", {})).toThrow(/ENOENT|not a regular file|non-file/);
    expect(fs.readFileSync(victim, "utf8")).toBe("UNCHANGED");
    expect(fs.existsSync(path)).toBe(false);
  });

  it("still refuses when the audit directory is replaced during the read", () => {
    plantAbandonedLock();
    const moved = dir + ".moved";
    fault.lock = lock;
    fault.onFire = () => {
      fs.renameSync(dir, moved);
      fs.mkdirSync(dir, { mode: 0o700 });
      fs.writeFileSync(lock, `${deadPid}:0011223344556677`, { mode: 0o600 });
    };
    try {
      expect(() => new AuditLog(path).append("PLAN_CREATED", "exec_handover05", {}))
        .toThrow(/anchor|root generation|changed/i);
      expect(fs.existsSync(path)).toBe(false);
    } finally {
      fs.rmSync(moved, { recursive: true, force: true });
    }
  });

  it("still refuses when the token of the lock this process holds is changed", () => {
    const log = new AuditLog(path, undefined, {
      beforeLockMutation: (phase, held) => {
        if (phase === "release") fs.writeFileSync(held, "1:ffffffffffffffff");
      },
    });
    expect(() => log.append("PLAN_CREATED", "exec_handover06", {})).toThrow(/token changed/);
  });

  it("a live holder's lock is waited for, not broken, and the wait ends in an explicit time-out", () => {
    fs.writeFileSync(lock, `${process.pid}:0011223344556677`, { mode: 0o600 });
    fault.lock = lock; // one transient read failure on the way must not change the outcome
    expect(() => new AuditLog(path).append("PLAN_CREATED", "exec_handover07", {}))
      .toThrow(/could not acquire append lock/);
    expect(fs.readFileSync(lock, "utf8")).toBe(`${process.pid}:0011223344556677`);
    expect(fs.existsSync(path)).toBe(false);
  });
});
