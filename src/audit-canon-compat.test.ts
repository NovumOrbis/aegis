/**
 * Audit canonicalization backward-compatibility suite (Security work A).
 *
 * The governing requirement: **valid historical audit entries must not become
 * false tamper alarms after an upgrade.** A canonicalization change is a
 * format-contract change, and it is only legitimate if history written under
 * the old contract still verifies.
 *
 * The "historical writer" in this file is an *independent transcription* of
 * the canonical-`main` HMAC scheme (`stableStringifyLegacyWriter` /
 * `legacyWriterHmac`), deliberately not imported from `audit-canon.ts`. If the
 * frozen V1 canonicalizer in the implementation ever drifts, these tests fail
 * — which is the point. Two independent copies that must agree byte for byte
 * is the only way a frozen contract stays frozen.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createHmac } from "crypto";
import { AuditLog } from "./audit-log.js";
import {
  CANON_V1,
  CANON_V2,
  CANON_VERSION_FIELD,
  CanonicalizationError,
  canonicalizeForVersion,
  resolveCanonVersion,
} from "./audit-canon.js";

const SECRET = "compat-suite-fixed-secret-0123456789abcdef";

// ── Independent transcription of the canonical-`main` writer ───────────────
// Do not refactor this to call the implementation. It is a second source of
// truth on purpose.

const LEGACY_MAX_DEPTH = 15;

function stableStringifyLegacyWriter(value: unknown, depth = 0): string {
  if (depth > LEGACY_MAX_DEPTH) return JSON.stringify("[truncated]");
  if (value === undefined) return "null";
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) {
    return "[" + value.map(v => stableStringifyLegacyWriter(v, depth + 1)).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter(k => obj[k] !== undefined).sort();
  return (
    "{" +
    keys.map(k => JSON.stringify(k) + ":" + stableStringifyLegacyWriter(obj[k], depth + 1)).join(",") +
    "}"
  );
}

function legacyWriterHmac(entry: Record<string, unknown>, prev: string, secret: string): string {
  const { hmac: _omit, ...rest } = entry;
  const payload = stableStringifyLegacyWriter({ ...rest, _prev: prev });
  return createHmac("sha256", secret).update(payload).digest("hex");
}

/**
 * Write a JSONL audit log exactly the way canonical `main` would have: no
 * `canon_v` field, V1 canonicalization, chained from "genesis".
 */
function writeLegacyLog(path: string, entries: Record<string, unknown>[], secret = SECRET): void {
  let prev = "genesis";
  const lines = entries.map(e => {
    const entry = { ...e, hmac: "" };
    entry.hmac = legacyWriterHmac(entry, prev, secret);
    prev = entry.hmac;
    return JSON.stringify(entry);
  });
  writeFileSync(path, lines.join("\n") + "\n", { encoding: "utf8", mode: 0o600 });
}

/** Build a legacy entry with the shape the real writer produced. */
function legacyEntry(seq: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...extra,
    ts: `2026-07-0${seq}T10:00:00.000Z`,
    event: "NODE_COMPLETED",
    execution_id: "exec_compat000001",
    seq,
  };
}

/** Nest an object `depth` levels deep, with a distinguishable leaf. */
function nest(depth: number, leaf: unknown = "leaf-value"): unknown {
  let v: unknown = leaf;
  for (let i = 0; i < depth; i++) v = { level: i, inner: v };
  return v;
}

describe("audit canonicalization — backward compatibility (Security work A)", () => {
  let dir: string;
  let logPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-canon-compat-"));
    logPath = join(dir, "audit-log.jsonl");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // ── historical writer → new reader, multiple nesting depths ──────────────

  describe("historical writer → new reader", () => {
    for (const depth of [0, 1, 2, 5, 10, 14, 15, 16, 25, 40]) {
      it(`verifies a legacy chain whose payload nests ${depth} levels deep`, () => {
        writeLegacyLog(logPath, [
          legacyEntry(1, { payload: nest(depth) }),
          legacyEntry(2, { payload: nest(depth), node_id: "n2" }),
          legacyEntry(3, { note: "flat" }),
        ]);

        const log = new AuditLog(logPath, SECRET);
        const result = log.verify();

        expect(result).toEqual({ valid: true });
      });
    }

    it("verifies a legacy chain with deep nesting inside arrays", () => {
      writeLegacyLog(logPath, [
        legacyEntry(1, { items: [nest(20), nest(3), [nest(18), "x"]] }),
        legacyEntry(2, { items: [] }),
      ]);

      expect(new AuditLog(logPath, SECRET).verify()).toEqual({ valid: true });
    });

    it("verifies a legacy chain carrying every JSON scalar shape", () => {
      writeLegacyLog(logPath, [
        legacyEntry(1, {
          s: "str",
          n: 0,
          neg: -12.5,
          t: true,
          f: false,
          nul: null,
          arr: [1, "two", null, false],
          obj: { a: 1, b: { c: [true, null] } },
          unicode: "ünïcødé — 漢字 — 🔐",
          empty_obj: {},
          empty_arr: [],
        }),
      ]);

      expect(new AuditLog(logPath, SECRET).verify()).toEqual({ valid: true });
    });

    it("verifies a long legacy chain end to end", () => {
      const entries = Array.from({ length: 200 }, (_, i) =>
        legacyEntry(i + 1, { i, payload: nest(i % 30) })
      );
      writeLegacyLog(logPath, entries);

      expect(new AuditLog(logPath, SECRET).verify()).toEqual({ valid: true });
    });
  });

  // ── insertion-order variation ────────────────────────────────────────────

  describe("insertion-order variation", () => {
    it("verifies regardless of the key order the legacy writer serialized", () => {
      // Same logical content, different physical key insertion order.
      const a: Record<string, unknown> = {};
      a.zeta = 1;
      a.alpha = 2;
      a.mid = { z: 1, a: 2, m: 3 };

      const b: Record<string, unknown> = {};
      b.mid = { m: 3, a: 2, z: 1 };
      b.alpha = 2;
      b.zeta = 1;

      writeLegacyLog(logPath, [legacyEntry(1, a), legacyEntry(2, b)]);

      expect(new AuditLog(logPath, SECRET).verify()).toEqual({ valid: true });
    });

    it("produces identical canonical bytes for reordered keys at both versions", () => {
      const first: Record<string, unknown> = { b: 1, a: { d: 4, c: 3 }, seq: 1 };
      const second: Record<string, unknown> = { seq: 1, a: { c: 3, d: 4 }, b: 1 };

      for (const v of [CANON_V1, CANON_V2]) {
        expect(canonicalizeForVersion(first, "prev", v)).toBe(
          canonicalizeForVersion(second, "prev", v)
        );
      }
    });

    it("distinguishes array order at both versions (arrays are ordered)", () => {
      for (const v of [CANON_V1, CANON_V2]) {
        expect(canonicalizeForVersion({ a: [1, 2] }, "p", v)).not.toBe(
          canonicalizeForVersion({ a: [2, 1] }, "p", v)
        );
      }
    });
  });

  // ── genuine tampering still fails ────────────────────────────────────────

  describe("genuine tampering on legacy entries still fails closed", () => {
    const mutations: [string, (e: Record<string, unknown>) => void][] = [
      ["payload value changed", e => { e.amount = 999999; }],
      ["event type changed", e => { e.event = "AUDIT_PASS"; }],
      ["execution_id changed", e => { e.execution_id = "exec_attacker0001"; }],
      ["seq changed", e => { e.seq = 42; }],
      ["timestamp changed", e => { e.ts = "2020-01-01T00:00:00.000Z"; }],
      ["field added", e => { e.injected = "extra"; }],
      ["field removed", e => { delete e.amount; }],
      // Depth 5 sits comfortably inside V1's depth-15 authenticated region.
      ["nested value inside the V1 authenticated depth changed", e => {
        let cur = e.shallow as Record<string, unknown>;
        while (cur && typeof cur.inner === "object" && cur.inner !== null) {
          cur = cur.inner as Record<string, unknown>;
        }
        if (cur) cur.inner = "tampered-leaf";
      }],
    ];

    for (const [label, mutate] of mutations) {
      it(`rejects a legacy chain where ${label}`, () => {
        writeLegacyLog(logPath, [
          legacyEntry(1, { amount: 10, payload: nest(20), shallow: nest(5) }),
          legacyEntry(2, { amount: 20 }),
        ]);

        const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
        const first = JSON.parse(lines[0]!) as Record<string, unknown>;
        mutate(first);
        lines[0] = JSON.stringify(first);
        writeFileSync(logPath, lines.join("\n") + "\n");

        const result = new AuditLog(logPath, SECRET).verify();
        expect(result.valid).toBe(false);
        expect(result.brokenAt).toBe(1);
      });
    }

    /**
     * Inherited V1 blind spot, asserted explicitly rather than glossed over.
     *
     * V1 truncated payloads past depth 15, so a change beyond that cap was
     * never authenticated — under V1, and under any faithful V1 reader. The
     * compatible read path verifies legacy entries at exactly the strength
     * they were written with; it does not manufacture a guarantee V1 never
     * had, and it does not weaken V2, where the same change IS caught.
     *
     * This test exists so the limitation is a recorded, tested property of
     * the compatibility contract instead of an unstated surprise.
     */
    it("does NOT detect a legacy change beyond the V1 depth cap (documented inherited weakness)", () => {
      writeLegacyLog(logPath, [legacyEntry(1, { payload: nest(20, "original") })]);

      const line = JSON.parse(readFileSync(logPath, "utf8").split("\n")[0]!) as Record<string, unknown>;
      let cur = line.payload as Record<string, unknown>;
      while (cur && typeof cur.inner === "object" && cur.inner !== null) {
        cur = cur.inner as Record<string, unknown>;
      }
      cur.inner = "tampered-past-the-cap";
      writeFileSync(logPath, JSON.stringify(line) + "\n");

      // Honest expectation: V1 cannot see this. Recorded, not hidden.
      expect(new AuditLog(logPath, SECRET).verify()).toEqual({ valid: true });
    });

    it("DOES detect the same beyond-cap change on a V2 entry", () => {
      const log = new AuditLog(logPath, SECRET);
      log.append("AUDIT_PASS", "exec_v2deep000001", { payload: nest(20, "original") });

      const line = JSON.parse(readFileSync(logPath, "utf8").split("\n")[0]!) as Record<string, unknown>;
      let cur = line.payload as Record<string, unknown>;
      while (cur && typeof cur.inner === "object" && cur.inner !== null) {
        cur = cur.inner as Record<string, unknown>;
      }
      cur.inner = "tampered-past-the-cap";
      writeFileSync(logPath, JSON.stringify(line) + "\n");

      expect(new AuditLog(logPath, SECRET).verify().valid).toBe(false);
    });

    it("rejects a legacy entry re-signed under a different secret", () => {
      writeLegacyLog(logPath, [legacyEntry(1, { a: 1 })], "a-different-secret-entirely");
      expect(new AuditLog(logPath, SECRET).verify().valid).toBe(false);
    });

    it("rejects a deleted middle entry (chain discontinuity)", () => {
      writeLegacyLog(logPath, [legacyEntry(1), legacyEntry(2), legacyEntry(3)]);
      const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
      writeFileSync(logPath, [lines[0], lines[2]].join("\n") + "\n");

      const result = new AuditLog(logPath, SECRET).verify();
      expect(result.valid).toBe(false);
      expect(result.brokenAt).toBe(2);
    });

    it("rejects reordered entries", () => {
      writeLegacyLog(logPath, [legacyEntry(1), legacyEntry(2), legacyEntry(3)]);
      const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
      writeFileSync(logPath, [lines[1], lines[0], lines[2]].join("\n") + "\n");

      expect(new AuditLog(logPath, SECRET).verify().valid).toBe(false);
    });
  });

  // ── malformed legacy records ─────────────────────────────────────────────

  describe("malformed legacy records", () => {
    it("reports malformed JSON at the exact line", () => {
      writeLegacyLog(logPath, [legacyEntry(1), legacyEntry(2)]);
      const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
      writeFileSync(logPath, [lines[0], "{not valid json", lines[1]].join("\n") + "\n");

      const result = new AuditLog(logPath, SECRET).verify();
      expect(result).toMatchObject({ valid: false, brokenAt: 2, reason: "malformed JSON" });
    });

    it("rejects a record that is valid JSON but not an object", () => {
      writeFileSync(logPath, '"just a string"\n');
      expect(new AuditLog(logPath, SECRET).verify().valid).toBe(false);
    });

    it("rejects a record with no hmac field", () => {
      writeFileSync(logPath, JSON.stringify({ ts: "x", event: "AUDIT_PASS", seq: 1 }) + "\n");
      expect(new AuditLog(logPath, SECRET).verify().valid).toBe(false);
    });

    it("rejects an empty JSON object record", () => {
      writeFileSync(logPath, "{}\n");
      expect(new AuditLog(logPath, SECRET).verify().valid).toBe(false);
    });
  });

  // ── the version contract itself ──────────────────────────────────────────

  describe("version contract", () => {
    it("treats an entry with no canon_v as V1", () => {
      expect(resolveCanonVersion({ seq: 1 })).toBe(CANON_V1);
    });

    it("reads the declared version when present", () => {
      expect(resolveCanonVersion({ [CANON_VERSION_FIELD]: CANON_V2 })).toBe(CANON_V2);
      expect(resolveCanonVersion({ [CANON_VERSION_FIELD]: CANON_V1 })).toBe(CANON_V1);
    });

    it("fails closed on an unsupported version rather than guessing", () => {
      expect(() => resolveCanonVersion({ [CANON_VERSION_FIELD]: 99 })).toThrow(CanonicalizationError);
      expect(() => resolveCanonVersion({ [CANON_VERSION_FIELD]: 0 })).toThrow(CanonicalizationError);
      expect(() => resolveCanonVersion({ [CANON_VERSION_FIELD]: -1 })).toThrow(CanonicalizationError);
    });

    it("fails closed on a malformed version field rather than guessing", () => {
      for (const bad of ["2", 2.5, null, {}, [], true]) {
        expect(() => resolveCanonVersion({ [CANON_VERSION_FIELD]: bad })).toThrow(
          CanonicalizationError
        );
      }
    });

    it("surfaces an unsupported version as a fail-closed verification result", () => {
      // A well-formed, correctly-HMACed entry that declares a future version
      // this build cannot verify must not be reported as valid.
      const entry: Record<string, unknown> = {
        ts: "2026-07-01T00:00:00.000Z",
        event: "AUDIT_PASS",
        execution_id: "exec_future000001",
        seq: 1,
        [CANON_VERSION_FIELD]: 99,
        hmac: "0".repeat(64),
      };
      writeFileSync(logPath, JSON.stringify(entry) + "\n");

      const result = new AuditLog(logPath, SECRET).verify();
      expect(result.valid).toBe(false);
      expect(result.reason).toMatch(/canonicalization failed/);
      expect(result.reason).toMatch(/unsupported/);
    });

    it("detects a version downgrade attempt on a V2 entry", () => {
      const log = new AuditLog(logPath, SECRET);
      log.append("AUDIT_PASS", "exec_downgrade001", { detail: nest(30) });
      expect(log.verify()).toEqual({ valid: true });

      // Rewrite canon_v 2 → 1, keeping the original HMAC.
      const line = JSON.parse(readFileSync(logPath, "utf8").split("\n")[0]!) as Record<string, unknown>;
      line[CANON_VERSION_FIELD] = CANON_V1;
      writeFileSync(logPath, JSON.stringify(line) + "\n");

      expect(new AuditLog(logPath, SECRET).verify().valid).toBe(false);
    });

    it("detects removal of canon_v from a V2 entry (legacy impersonation)", () => {
      const log = new AuditLog(logPath, SECRET);
      log.append("AUDIT_PASS", "exec_strip00000001", { detail: "x" });

      const line = JSON.parse(readFileSync(logPath, "utf8").split("\n")[0]!) as Record<string, unknown>;
      delete line[CANON_VERSION_FIELD];
      writeFileSync(logPath, JSON.stringify(line) + "\n");

      expect(new AuditLog(logPath, SECRET).verify().valid).toBe(false);
    });

    it("stamps new appends with the current version", () => {
      const log = new AuditLog(logPath, SECRET);
      const e = log.append("AUDIT_PASS", "exec_stamp00000001", {});
      expect(e[CANON_VERSION_FIELD]).toBe(CANON_V2);
    });
  });

  // ── V2 closes the two known V1 weaknesses ────────────────────────────────

  describe("V2 closes the known V1 weaknesses", () => {
    it("V1 truncates beyond the depth cap; V2 authenticates the full payload", () => {
      const shallowLeaf = { deep: nest(40, "original") };
      const changedLeaf = { deep: nest(40, "tampered") };

      // V1: the differing leaf sits past the cap, so the bytes collide.
      expect(canonicalizeForVersion(shallowLeaf, "p", CANON_V1)).toBe(
        canonicalizeForVersion(changedLeaf, "p", CANON_V1)
      );
      // V2: the difference is authenticated.
      expect(canonicalizeForVersion(shallowLeaf, "p", CANON_V2)).not.toBe(
        canonicalizeForVersion(changedLeaf, "p", CANON_V2)
      );
    });

    it("V1 leaves a caller-supplied _prev unauthenticated; V2 authenticates it", () => {
      const a = { seq: 1, _prev: "caller-value-A" };
      const b = { seq: 1, _prev: "caller-value-B" };

      // V1: the object spread overwrites `_prev` with the chain hash, so the
      // caller's differing values produce identical bytes.
      expect(canonicalizeForVersion(a, "chain", CANON_V1)).toBe(
        canonicalizeForVersion(b, "chain", CANON_V1)
      );
      // V2: nesting the entry under a dedicated key removes the collision.
      expect(canonicalizeForVersion(a, "chain", CANON_V2)).not.toBe(
        canonicalizeForVersion(b, "chain", CANON_V2)
      );
    });

    it("V2 still binds the entry to its chain predecessor", () => {
      const entry = { seq: 1, event: "AUDIT_PASS" };
      expect(canonicalizeForVersion(entry, "prevA", CANON_V2)).not.toBe(
        canonicalizeForVersion(entry, "prevB", CANON_V2)
      );
    });

    it("V2 rejects a circular payload instead of silently flattening it", () => {
      const cyclic: Record<string, unknown> = { a: 1 };
      cyclic.self = cyclic;
      expect(() => canonicalizeForVersion(cyclic, "p", CANON_V2)).toThrow(CanonicalizationError);
    });

    it("V2 allows a diamond (same object in two non-cyclic branches)", () => {
      const shared = { v: 1 };
      expect(() => canonicalizeForVersion({ l: shared, r: shared }, "p", CANON_V2)).not.toThrow();
    });
  });

  // ── mixed-version chains ─────────────────────────────────────────────────

  describe("mixed legacy/current chains", () => {
    it("verifies a chain that starts legacy and continues with new appends", () => {
      writeLegacyLog(logPath, [
        legacyEntry(1, { a: 1, deep: nest(30) }),
        legacyEntry(2, { a: 2 }),
      ]);
      expect(new AuditLog(logPath, SECRET).verify()).toEqual({ valid: true });

      // A fresh AuditLog picks up the legacy tail and appends V2 entries.
      const log = new AuditLog(logPath, SECRET);
      expect(log.chainBroken).toBe(false);
      log.append("AUDIT_PASS", "exec_compat000001", { note: "new-1" });
      log.append("AUDIT_PASS", "exec_compat000001", { note: "new-2", deep: nest(40) });

      expect(log.verify()).toEqual({ valid: true });

      const parsed = readFileSync(logPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map(l => JSON.parse(l) as Record<string, unknown>);
      expect(parsed).toHaveLength(4);
      expect(parsed[0]![CANON_VERSION_FIELD]).toBeUndefined();
      expect(parsed[1]![CANON_VERSION_FIELD]).toBeUndefined();
      expect(parsed[2]![CANON_VERSION_FIELD]).toBe(CANON_V2);
      expect(parsed[3]![CANON_VERSION_FIELD]).toBe(CANON_V2);
    });

    it("does not report a broken chain on load for a healthy legacy log", () => {
      writeLegacyLog(logPath, [legacyEntry(1), legacyEntry(2), legacyEntry(3)]);
      const log = new AuditLog(logPath, SECRET);
      expect(log.chainBroken).toBe(false);
    });

    it("tampering with the legacy prefix is still caught after new appends", () => {
      writeLegacyLog(logPath, [legacyEntry(1, { a: 1 }), legacyEntry(2, { a: 2 })]);
      const log = new AuditLog(logPath, SECRET);
      log.append("AUDIT_PASS", "exec_compat000001", { note: "new" });

      const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
      const first = JSON.parse(lines[0]!) as Record<string, unknown>;
      first.a = 999;
      lines[0] = JSON.stringify(first);
      writeFileSync(logPath, lines.join("\n") + "\n");

      const result = new AuditLog(logPath, SECRET).verify();
      expect(result.valid).toBe(false);
      expect(result.brokenAt).toBe(1);
    });
  });
});

// ─── U009: cycle rejection releases the lock and stays deterministic ─────────

describe("circular payloads and deterministic ordering (ADR-003 U009)", () => {
  let dir: string;
  let logPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-u009-"));
    logPath = join(dir, "audit-log.jsonl");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("rejects a circular payload BEFORE any partial event is written", () => {
    const log = new AuditLog(logPath, SECRET);
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;

    expect(() => log.append("AUDIT_PASS", "exec_u009000000001", cyclic)).toThrow();
    // Zero partial event: the log does not exist at all.
    expect(existsSync(logPath)).toBe(false);
  });

  it("releases the append lock so a subsequent append succeeds", () => {
    const log = new AuditLog(logPath, SECRET);
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;

    expect(() => log.append("AUDIT_PASS", "exec_u009000000001", cyclic)).toThrow();
    // No lock file was left behind...
    expect(readdirSync(dir).filter(f => f.includes("lock"))).toEqual([]);
    // ...and the next append goes through immediately.
    const e = log.append("AUDIT_PASS", "exec_u009000000001", { ok: true });
    expect(e.seq).toBe(1);
    expect(log.verify()).toEqual({ valid: true });
  });

  it("a rejected cycle consumes no sequence number", () => {
    const log = new AuditLog(logPath, SECRET);
    log.append("AUDIT_PASS", "exec_u009000000001", { first: true });

    const cyclic: Record<string, unknown> = {};
    cyclic.loop = cyclic;
    expect(() => log.append("AUDIT_PASS", "exec_u009000000001", cyclic)).toThrow();

    expect(log.append("AUDIT_PASS", "exec_u009000000001", { third: true }).seq).toBe(2);
    expect(log.verify()).toEqual({ valid: true });
  });

  it("nested keys canonicalize deterministically regardless of insertion order", () => {
    const a: Record<string, unknown> = {};
    a.z = { q: 1, b: { y: 2, a: 3 } };
    a.a = [1, { m: 1, d: 2 }];

    const b: Record<string, unknown> = {};
    b.a = [1, { d: 2, m: 1 }];
    b.z = { b: { a: 3, y: 2 }, q: 1 };

    // Equal canonical bytes ⇒ equal HMAC for the same chain position.
    expect(canonicalizeForVersion(a, "prev", CANON_V2)).toBe(
      canonicalizeForVersion(b, "prev", CANON_V2)
    );
  });

  it("two appends of reordered-but-equal payloads produce equal canonical bytes", () => {
    const log = new AuditLog(logPath, SECRET);
    const e1 = log.append("AUDIT_PASS", "exec_u009000000001", { z: 1, a: { d: 1, c: 2 } });
    const e2 = log.append("AUDIT_PASS", "exec_u009000000001", { a: { c: 2, d: 1 }, z: 1 });

    const strip = (e: Record<string, unknown>): Record<string, unknown> => {
      const { hmac: _h, ts: _t, seq: _s, ...rest } = e;
      return rest;
    };
    expect(canonicalizeForVersion(strip(e1), "p", CANON_V2)).toBe(
      canonicalizeForVersion(strip(e2), "p", CANON_V2)
    );
  });
});
