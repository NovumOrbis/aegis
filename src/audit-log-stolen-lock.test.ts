/**
 * N-LOCK-01 regression: an append whose cross-process lock was broken by a
 * waiter's staleness rule while the holder was still inside its critical
 * section must not write. Otherwise two writers compose from the same tail and
 * the HMAC chain forks (duplicate seq), which is unrepairable in this build.
 *
 * The thief runs inside the holder's synchronous guard only as a deterministic
 * scheduler for "the holder's critical section outlived AEGIS_LOCK_STALE_MS
 * while another process waited".
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync, utimesSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AuditLog } from "./audit-log.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aegis-stolen-lock-"));
  process.env["AEGIS_HMAC_SECRET"] = "stolen-lock-test-secret";
});
afterEach(() => {
  delete process.env["AEGIS_HMAC_SECRET"];
  delete process.env["AEGIS_LOCK_STALE_MS"];
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
});

describe("AuditLog append lock ownership", () => {
  it("a holder whose lock was stale-broken mid-critical-section refuses to write and the chain stays valid", () => {
    process.env["AEGIS_LOCK_STALE_MS"] = "300";
    const path = join(dir, "audit-log.jsonl");
    const holder = new AuditLog(path);
    holder.append("PLAN_CREATED", "exec_holder", {});
    const thief = new AuditLog(path);

    let thiefSeq: number | undefined;
    const slowCriticalSection = (): boolean => {
      // The holder's lock now looks older than the staleness window.
      const old = new Date(Date.now() - 1_000);
      utimesSync(`${path}.lock`, old, old);
      // A waiting writer breaks it by age and appends from the same tail.
      thiefSeq = thief.append("NODE_STARTED", "exec_thief", {}).seq;
      return true;
    };

    expect(() => holder.appendGuarded("NODE_STARTED", "exec_holder", {}, slowCriticalSection)).toThrow();
    expect(thiefSeq).toBe(2);
    const verdict = new AuditLog(path).verify();
    expect(verdict).toEqual({ valid: true });
    expect(new AuditLog(path).read().map(event => event.seq)).toEqual([1, 2]);
  });
});
