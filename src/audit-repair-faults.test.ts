/** C1: refused repair has no transaction side effects to fault-inject. */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHash } from "crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AuditLog, AuditRepairUnavailableError } from "./audit-log.js";

const SECRET = "repair-fault-suite-secret-0123456789";

describe("audit repair refusal atomicity (C1)", () => {
  let dir: string;
  let logPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-repair-fault-disabled-"));
    logPath = join(dir, "audit-log.jsonl");
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("does not acquire a lock or create repair artifacts when refused", () => {
    const log = new AuditLog(logPath, SECRET);
    log.append("AUDIT_PASS", "exec_fault0000001", { ok: true });
    const before = readFileSync(logPath);
    const hash = createHash("sha256").update(before).digest("hex");

    expect(() => log.repair({ operator: "op", allowUnverified: true }))
      .toThrow(AuditRepairUnavailableError);

    expect(readFileSync(logPath)).toEqual(before);
    expect(createHash("sha256").update(readFileSync(logPath)).digest("hex")).toBe(hash);
    expect(readdirSync(dir).filter(name => /\.lock|quarantine|provenance|\.tmp/.test(name))).toEqual([]);
  });
});
