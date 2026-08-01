/**
 * Central execution-identifier validation (ADR-003 S1 units U015–U017).
 *
 * U016 — the validator and the path builders that consume it.
 * U017 — boundary consumers cannot escape: a rejected id creates ZERO
 *        artifacts outside the intended root and appends NO audit entry.
 *
 * Assertions inspect rejection BEFORE I/O, not merely that an error was
 * thrown: every negative case checks the filesystem afterwards.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readdirSync, existsSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  isValidExecutionId,
  assertValidExecutionId,
  isValidNodeId,
  assertValidNodeId,
  InvalidExecutionIdError,
  EXECUTION_ID_MAX_LENGTH,
} from "./execution-id.js";
import { AuditLog } from "./audit-log.js";
import { CheckpointStore } from "./checkpoint-store.js";
import { decisionPath } from "./decision-store.js";
import { ledgerPath } from "./approval-ledger.js";
import { specPath, transcriptPath } from "./spec-state.js";
import type { ProjectContext } from "./project-context.js";

/** Ids that must be accepted. */
const VALID = [
  "exec_abc123",
  "a",
  "A",
  "0",
  "exec-with-hyphens",
  "exec_with_underscores",
  "MixedCase123",
  "x".repeat(EXECUTION_ID_MAX_LENGTH),
];

/** Ids that must be rejected, each with what it is probing. */
const INVALID: [string, unknown][] = [
  ["empty", ""],
  ["too long", "x".repeat(EXECUTION_ID_MAX_LENGTH + 1)],
  ["parent traversal", ".."],
  ["current dir", "."],
  ["relative traversal", "../escape"],
  ["nested traversal", "a/../../b"],
  ["forward slash", "a/b"],
  ["backslash", "a\\b"],
  ["absolute path", "/etc/passwd"],
  ["windows absolute", "C:\\Windows"],
  ["NUL byte", "a\0b"],
  ["newline", "a\nb"],
  ["carriage return", "a\rb"],
  ["tab", "a\tb"],
  ["space", "a b"],
  ["dot", "a.b"],
  ["leading dot", ".hidden"],
  ["option-shaped", "-flag"],
  ["long option-shaped", "--upload-pack=evil"],
  ["url-encoded traversal", "%2e%2e%2f"],
  ["unicode look-alike", "exec\u2044id"],
  ["unicode digit", "exec\uff11"],
  ["zero-width space", "exec\u200bid"],
  ["semicolon", "a;b"],
  ["dollar", "a$b"],
  ["backtick", "a`b"],
  ["glob star", "a*b"],
  ["tilde", "~root"],
  ["colon", "a:b"],
  ["pipe", "a|b"],
  ["not a string — number", 123],
  ["not a string — null", null],
  ["not a string — undefined", undefined],
  ["not a string — object", {}],
  ["not a string — array", []],
];

describe("execution-id validator (U015, U016)", () => {
  describe("accepts well-formed ids", () => {
    for (const id of VALID) {
      it(`accepts ${JSON.stringify(id.length > 20 ? `${id.slice(0, 12)}…(${id.length})` : id)}`, () => {
        expect(isValidExecutionId(id)).toBe(true);
        expect(() => assertValidExecutionId(id, "test")).not.toThrow();
      });
    }
  });

  describe("rejects malformed ids", () => {
    for (const [label, value] of INVALID) {
      it(`rejects ${label}`, () => {
        expect(isValidExecutionId(value)).toBe(false);
        expect(() => assertValidExecutionId(value, "test")).toThrow(InvalidExecutionIdError);
      });
    }
  });

  it("names the rejecting boundary in the error", () => {
    try {
      assertValidExecutionId("../escape", "my-boundary");
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidExecutionIdError);
      expect((err as Error).message).toMatch(/my-boundary/);
      expect((err as Error).message).toMatch(/escape/);
    }
  });

  it("rejects a leading hyphen even though the character class allows it", () => {
    // Such a value reaches `git` as bare argv and would be parsed as a flag.
    expect(isValidExecutionId("-x")).toBe(false);
    expect(isValidExecutionId("x-")).toBe(true);
    expect(isValidExecutionId("x-y")).toBe(true);
  });

  it("applies the same rule to node ids", () => {
    expect(isValidNodeId("n1")).toBe(true);
    expect(isValidNodeId("../n1")).toBe(false);
    expect(() => assertValidNodeId("a/b", "test")).toThrow(InvalidExecutionIdError);
  });

  it("is total over unknown input (no type guard needed first)", () => {
    for (const v of [Symbol("x"), 1n, () => {}, new Date(), NaN]) {
      expect(isValidExecutionId(v)).toBe(false);
    }
  });
});

describe("boundary consumers cannot escape (U017)", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-execid-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Every path-building boundary that takes an execution id. */
  const builders: [string, (root: string, id: string) => string][] = [
    ["decisionPath", (root, id) => decisionPath(join(root, "decisions"), id)],
    ["ledgerPath", (root, id) => ledgerPath(join(root, "approvals"), id)],
    ["specPath", (root, id) => specPath({ root } as ProjectContext, id)],
    ["transcriptPath", (root, id) => transcriptPath({ root } as ProjectContext, id)],
    ["checkpoint pathFor", (root, id) => new CheckpointStore(join(root, "ckpt")).pathFor(id, "n1")],
  ];

  for (const [name, build] of builders) {
    it(`${name} refuses a traversal id before constructing a path`, () => {
      expect(() => build(dir, "../escape")).toThrow(InvalidExecutionIdError);
      // Nothing was created anywhere under the root.
      expect(readdirSync(dir)).toEqual([]);
    });

    it(`${name} accepts a well-formed id`, () => {
      expect(() => build(dir, "exec_ok123")).not.toThrow();
    });
  }

  it("checkpoint pathFor also validates the node id", () => {
    const store = new CheckpointStore(join(dir, "ckpt"));
    expect(() => store.pathFor("exec_ok123", "../escape")).toThrow(InvalidExecutionIdError);
    expect(() => store.pathFor("exec_ok123", "a/b")).toThrow(InvalidExecutionIdError);
    expect(readdirSync(dir)).toEqual([]);
  });

  // ── audit append writes zero bytes on a rejected id (U005, U017) ─────────

  describe("AuditLog.append", () => {
    it("rejects an unsafe execution id and writes NO bytes", () => {
      const logPath = join(dir, "audit.jsonl");
      const log = new AuditLog(logPath, "test-secret");

      expect(() => log.append("AUDIT_PASS", "../escape", {})).toThrow(InvalidExecutionIdError);

      // No log file, and no lock file left behind.
      expect(existsSync(logPath)).toBe(false);
      expect(readdirSync(dir).filter(f => f.includes("lock"))).toEqual([]);
    });

    it("does not advance the sequence after a rejected append", () => {
      const logPath = join(dir, "audit.jsonl");
      const log = new AuditLog(logPath, "test-secret");

      const first = log.append("AUDIT_PASS", "exec_ok123", {});
      expect(first.seq).toBe(1);

      expect(() => log.append("AUDIT_PASS", "a/b", {})).toThrow(InvalidExecutionIdError);

      const second = log.append("AUDIT_PASS", "exec_ok123", {});
      expect(second.seq).toBe(2); // the rejected append consumed no sequence
      expect(log.verify()).toEqual({ valid: true });
    });

    it("leaves the chain valid after a rejected append", () => {
      const logPath = join(dir, "audit.jsonl");
      const log = new AuditLog(logPath, "test-secret");
      log.append("AUDIT_PASS", "exec_ok123", { a: 1 });
      for (const bad of ["../x", "", "-flag", "a b"]) {
        expect(() => log.append("AUDIT_PASS", bad, {})).toThrow();
      }
      expect(new AuditLog(logPath, "test-secret").verify()).toEqual({ valid: true });
    });
  });

  // ── checkpoint store creates nothing outside its root (U010, U017) ───────

  describe("CheckpointStore", () => {
    it("creates no directory for a rejected execution id", () => {
      const base = join(dir, "ckpt");
      mkdirSync(base, { recursive: true });
      const store = new CheckpointStore(base);

      expect(() => store.loadCheckpoint("../escape", "n1")).toThrow(InvalidExecutionIdError);
      expect(readdirSync(base)).toEqual([]);
    });
  });
});
