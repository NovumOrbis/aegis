/**
 * Security tests for the keyfile tamper-evidence warning (fix C2).
 *
 * The keyfile is the last-resort HMAC key source and lives beside the log it
 * protects, so it provides no tamper-evidence against a local attacker. Aegis
 * must warn (once) when it falls back to the keyfile, and stay silent when a
 * real secret (AEGIS_HMAC_SECRET / explicit arg) is used.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AuditLog, __resetKeyfileWarningForTests } from "./audit-log.js";

let dir: string;
let logPath: string;
let captured: string[];
let savedSecret: string | undefined;
let savedSuppress: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aegis-keywarn-"));
  logPath = join(dir, "audit.jsonl");
  savedSecret = process.env.AEGIS_HMAC_SECRET;
  savedSuppress = process.env.AEGIS_SUPPRESS_KEYFILE_WARNING;
  delete process.env.AEGIS_HMAC_SECRET;
  delete process.env.AEGIS_SUPPRESS_KEYFILE_WARNING;
  __resetKeyfileWarningForTests();
  captured = [];
  vi.spyOn(process.stderr, "write").mockImplementation(((msg: unknown) => {
    captured.push(String(msg));
    return true;
  }) as unknown as typeof process.stderr.write);
});
afterEach(() => {
  vi.restoreAllMocks();
  if (savedSecret === undefined) delete process.env.AEGIS_HMAC_SECRET;
  else process.env.AEGIS_HMAC_SECRET = savedSecret;
  if (savedSuppress === undefined) delete process.env.AEGIS_SUPPRESS_KEYFILE_WARNING;
  else process.env.AEGIS_SUPPRESS_KEYFILE_WARNING = savedSuppress;
  rmSync(dir, { recursive: true, force: true });
});

function warnings(): string[] {
  return captured.filter((m) => m.includes("AEGIS SECURITY WARNING"));
}

describe("C2 — keyfile security warning", () => {
  it("warns when the keyfile fallback is used (no AEGIS_HMAC_SECRET)", () => {
    new AuditLog(logPath); // no explicit secret, env unset → keyfile created
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain("AEGIS_HMAC_SECRET");
  });

  it("does NOT warn when AEGIS_HMAC_SECRET is set", () => {
    process.env.AEGIS_HMAC_SECRET = "an-external-secret";
    new AuditLog(logPath);
    expect(warnings()).toHaveLength(0);
  });

  it("does NOT warn when an explicit secret is passed", () => {
    new AuditLog(logPath, "explicit-secret");
    expect(warnings()).toHaveLength(0);
  });

  it("is suppressed by AEGIS_SUPPRESS_KEYFILE_WARNING=1", () => {
    process.env.AEGIS_SUPPRESS_KEYFILE_WARNING = "1";
    new AuditLog(logPath);
    expect(warnings()).toHaveLength(0);
  });

  it("warns only once per process", () => {
    new AuditLog(logPath);
    new AuditLog(join(dir, "another.jsonl"));
    expect(warnings()).toHaveLength(1);
  });
});
