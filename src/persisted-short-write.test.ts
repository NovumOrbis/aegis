/**
 * N-LOCK-02 regression: write(2) on a regular file may write fewer bytes than
 * requested (disk full / quota: a partial count, then ENOSPC on the next
 * write). `fs.writeSync` returns that count without throwing, so a writer that
 * ignores it reports success for a truncated record. For the atomic writer that
 * means a truncated temporary is renamed over the good file; for the audit log
 * it means a torn line is reported as a durable event.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const disk = vi.hoisted(() => ({ fillAfterPartial: false, calls: 0 }));

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  const writeSync = ((fd: number, buffer: unknown, ...rest: unknown[]) => {
    if (disk.fillAfterPartial && Buffer.isBuffer(buffer) && buffer.includes("SHORTWRITE")) {
      disk.calls += 1;
      if (disk.calls === 1) {
        const offset = typeof rest[0] === "number" ? rest[0] : 0;
        const length = typeof rest[1] === "number" ? rest[1] : buffer.length - offset;
        return actual.writeSync(fd, buffer, offset, Math.floor(length / 2));
      }
      disk.fillAfterPartial = false;
      throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    }
    return (actual.writeSync as (...args: unknown[]) => number)(fd, buffer, ...rest);
  }) as typeof actual.writeSync;
  return { ...actual, writeSync, default: { ...actual, writeSync } };
});

const { atomicWriteFile } = await import("./atomic-file.js");
const { AuditLog } = await import("./audit-log.js");

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aegis-short-write-"));
  process.env["AEGIS_HMAC_SECRET"] = "short-write-test-secret";
  disk.fillAfterPartial = false;
  disk.calls = 0;
});
afterEach(() => {
  disk.fillAfterPartial = false;
  delete process.env["AEGIS_HMAC_SECRET"];
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
});

describe("persisted writers on a short write", () => {
  it("atomicWriteFile never publishes a truncated file", () => {
    const path = join(dir, "run.json");
    const record = JSON.stringify({ id: "run_short", status: "completed", detail: "SHORTWRITE".repeat(32) });

    disk.fillAfterPartial = true;
    let threw = false;
    try {
      atomicWriteFile(path, record);
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(existsSync(path)).toBe(false);
  });

  it("AuditLog.append does not report a torn line as a durable event", () => {
    const path = join(dir, "audit-log.jsonl");
    const log = new AuditLog(path);
    log.append("PLAN_CREATED", "exec_short", {});

    disk.fillAfterPartial = true;
    expect(() => log.append("NODE_STARTED", "exec_short", { node_id: "n1", detail: "SHORTWRITE".repeat(32) })).toThrow();
  });
});
