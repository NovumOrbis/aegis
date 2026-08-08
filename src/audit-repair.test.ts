/** C1: AuditLog.repair() is unavailable and cannot mutate history. */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHash } from "crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  AuditIntegrityError,
  AuditLog,
  AuditRepairUnavailableError,
} from "./audit-log.js";

const SECRET = "repair-suite-fixed-secret-0123456789ab";

describe("audit repair hard-disable (C1)", () => {
  let dir: string;
  let logPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-repair-disabled-"));
    logPath = join(dir, "audit-log.jsonl");
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function healthyLog(): AuditLog {
    const log = new AuditLog(logPath, SECRET);
    log.append("PLAN_CREATED", "exec_repair00001", { goal: "g" });
    log.append("NODE_COMPLETED", "exec_repair00001", { node_id: "n1", i: 1 });
    return log;
  }

  function tamper(): void {
    const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
    const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
    entry.injected_by_attacker = true;
    lines[0] = JSON.stringify(entry);
    writeFileSync(logPath, lines.join("\n") + "\n");
  }

  function digest(): string {
    return createHash("sha256").update(readFileSync(logPath)).digest("hex");
  }

  it("direct repair refuses before lock or mutation on a healthy chain", () => {
    const log = healthyLog();
    const before = readFileSync(logPath);
    const beforeHash = digest();

    expect(() => log.repair({ operator: "alice", allowUnverified: true }))
      .toThrow(AuditRepairUnavailableError);

    expect(readFileSync(logPath)).toEqual(before);
    expect(digest()).toBe(beforeHash);
    expect(readdirSync(dir).filter(name => /quarantine|provenance|\.tmp|\.lock/.test(name))).toEqual([]);
  });

  it("direct repair refuses before mutation on an invalid chain regardless of options", () => {
    const log = healthyLog();
    tamper();
    const before = readFileSync(logPath);
    const beforeHash = digest();

    expect(() => log.repair({ operator: "alice", allowUnverified: true }))
      .toThrow(AuditRepairUnavailableError);

    expect(readFileSync(logPath)).toEqual(before);
    expect(digest()).toBe(beforeHash);
    expect(() => log.read()).toThrow(AuditIntegrityError);
    expect(readdirSync(dir).filter(name => /quarantine|provenance|\.tmp|\.lock/.test(name))).toEqual([]);
    expect(existsSync(join(dir, "audit-log.jsonl.repair-provenance.jsonl"))).toBe(false);
  });
});
