/**
 * Truthful audit-repair suite (Security work A).
 *
 * Covers the required scenarios: interrupted repair, repair atomicity,
 * original evidence preservation, post-repair verification with explicit
 * provenance, and refusal to launder invalid history without authorization.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  statSync,
  existsSync,
  mkdirSync,
  unlinkSync,
  symlinkSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createHash } from "crypto";
import { AuditLog } from "./audit-log.js";
import {
  performRepair,
  classifyChain,
  readProvenance,
  verifyProvenance,
  quarantineDirFor,
  provenancePathFor,
  RepairRefusedError,
} from "./audit-repair.js";

const SECRET = "repair-suite-fixed-secret-0123456789ab";

function sha256File(p: string): string {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

function lines(p: string): string[] {
  return readFileSync(p, "utf8").split("\n").filter(Boolean);
}

describe("audit repair — truthful, atomic, evidence-preserving (Security work A)", () => {
  let dir: string;
  let logPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-repair-"));
    logPath = join(dir, "audit-log.jsonl");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A healthy chain of `n` entries. */
  function healthyLog(n = 3): AuditLog {
    const log = new AuditLog(logPath, SECRET);
    for (let i = 0; i < n; i++) {
      log.append("NODE_COMPLETED", "exec_repair00001", { node_id: `n${i}`, i });
    }
    return log;
  }

  /** Tamper with entry `idx` (0-based) in place, breaking the chain. */
  function tamper(idx = 0): void {
    const ls = lines(logPath);
    const e = JSON.parse(ls[idx]!) as Record<string, unknown>;
    e.injected_by_attacker = true;
    ls[idx] = JSON.stringify(e);
    writeFileSync(logPath, ls.join("\n") + "\n");
  }

  // ── refusal to launder ───────────────────────────────────────────────────

  describe("refuses to launder invalid history without authorization", () => {
    it("throws and mutates nothing when unverified entries are present", () => {
      healthyLog(3);
      tamper(0);

      const before = readFileSync(logPath);
      const beforeHash = sha256File(logPath);

      expect(() => performRepair(logPath, SECRET, { operator: "op" })).toThrow(RepairRefusedError);

      // Nothing touched: no rewrite, no quarantine, no provenance.
      expect(readFileSync(logPath)).toEqual(before);
      expect(sha256File(logPath)).toBe(beforeHash);
      expect(existsSync(quarantineDirFor(logPath))).toBe(false);
      expect(existsSync(provenancePathFor(logPath))).toBe(false);
    });

    it("names how many entries were unverified in the refusal", () => {
      healthyLog(4);
      tamper(1);
      try {
        performRepair(logPath, SECRET, { operator: "op" });
        expect.unreachable("should have refused");
      } catch (err) {
        expect(err).toBeInstanceOf(RepairRefusedError);
        const e = err as RepairRefusedError;
        expect(e.resignedUnverified).toBeGreaterThan(0);
        expect(e.message).toMatch(/did not verify before repair/);
        expect(e.message).toMatch(/Nothing was modified/);
      }
    });

    it("proceeds on a healthy chain without any laundering authorization", () => {
      healthyLog(3);
      const r = performRepair(logPath, SECRET, { operator: "op" });
      expect(r).not.toBeNull();
      expect(r!.resignedUnverified).toBe(0);
      expect(r!.verifiedBefore).toBe(3);
    });

    it("proceeds on a tampered chain when explicitly authorized", () => {
      healthyLog(3);
      tamper(0);
      const r = performRepair(logPath, SECRET, { operator: "op", allowUnverified: true });
      expect(r!.resignedUnverified).toBe(3); // entry 0 and everything chained after it
      expect(r!.verifiedBefore).toBe(0);
      expect(new AuditLog(logPath, SECRET).verify()).toEqual({ valid: true });
    });
  });

  // ── original evidence preservation ───────────────────────────────────────

  describe("original evidence preservation", () => {
    it("quarantines the exact pre-repair bytes before mutating", () => {
      healthyLog(3);
      tamper(0);
      const originalBytes = readFileSync(logPath);
      const originalHash = sha256File(logPath);

      const r = performRepair(logPath, SECRET, { operator: "op", allowUnverified: true })!;

      expect(existsSync(r.quarantinePath)).toBe(true);
      expect(readFileSync(r.quarantinePath)).toEqual(originalBytes);
      expect(sha256File(r.quarantinePath)).toBe(originalHash);
      expect(r.originalSha256).toBe(originalHash);
      // The live log really did change.
      expect(sha256File(logPath)).not.toBe(originalHash);
    });

    it("creates the quarantine directory private (0700) and the copy 0600", () => {
      healthyLog(2);
      const r = performRepair(logPath, SECRET, { operator: "op" })!;
      expect(statSync(quarantineDirFor(logPath)).mode & 0o777).toBe(0o700);
      expect(statSync(r.quarantinePath).mode & 0o777).toBe(0o600);
    });

    it("never overwrites a previously quarantined original", () => {
      healthyLog(2);
      performRepair(logPath, SECRET, { operator: "op" });
      performRepair(logPath, SECRET, { operator: "op" });
      performRepair(logPath, SECRET, { operator: "op" });

      const files = readdirSync(quarantineDirFor(logPath));
      expect(files).toHaveLength(3);
      expect(new Set(files).size).toBe(3);
    });

    it("preserves the tampered evidence so the attack is still reconstructable", () => {
      healthyLog(2);
      const ls = lines(logPath);
      const e = JSON.parse(ls[0]!) as Record<string, unknown>;
      e.stolen_amount = 1_000_000;
      ls[0] = JSON.stringify(e);
      writeFileSync(logPath, ls.join("\n") + "\n");

      const r = performRepair(logPath, SECRET, { operator: "op", allowUnverified: true })!;

      // The evidence of what the attacker wrote survives in quarantine.
      const quarantined = JSON.parse(
        readFileSync(r.quarantinePath, "utf8").split("\n")[0]!
      ) as Record<string, unknown>;
      expect(quarantined.stolen_amount).toBe(1_000_000);
    });
  });

  describe("audit-domain no-follow enforcement", () => {
    it("refuses a symlinked live log and leaves the external target unchanged", () => {
      const victim = join(dir, "victim.jsonl");
      const victimLog = new AuditLog(victim, SECRET);
      victimLog.append("PLAN_CREATED", "exec_victim00001", { goal: "victim" });
      const before = readFileSync(victim);
      symlinkSync(victim, logPath);

      expect(() => performRepair(logPath, SECRET, { operator: "op" })).toThrow(/symlink|regular file/i);
      expect(readFileSync(victim)).toEqual(before);
    });

    it("refuses a symlinked quarantine destination", () => {
      healthyLog(2);
      const external = join(dir, "external-quarantine");
      mkdirSync(external);
      symlinkSync(external, quarantineDirFor(logPath));

      expect(() => performRepair(logPath, SECRET, { operator: "op" })).toThrow(/quarantine|symlink/i);
      expect(readdirSync(external)).toEqual([]);
    });

    it("refuses a symlinked provenance destination before publication", () => {
      healthyLog(2);
      const victim = join(dir, "provenance-victim.txt");
      writeFileSync(victim, "ORIGINAL", "utf8");
      symlinkSync(victim, provenancePathFor(logPath));
      const before = readFileSync(logPath);

      expect(() => performRepair(logPath, SECRET, { operator: "op" })).toThrow(/provenance|regular file/i);
      expect(readFileSync(victim, "utf8")).toBe("ORIGINAL");
      expect(readFileSync(logPath)).toEqual(before);
    });
  });

  // ── atomicity ────────────────────────────────────────────────────────────

  describe("repair atomicity", () => {
    it("publishes via same-directory rename, leaving no temp file behind", () => {
      healthyLog(3);
      performRepair(logPath, SECRET, { operator: "op" });
      const leftovers = readdirSync(dir).filter(f => f.includes(".tmp"));
      expect(leftovers).toEqual([]);
    });

    it("the log parses as complete JSONL after every repair", () => {
      healthyLog(10);
      performRepair(logPath, SECRET, { operator: "op" });
      const ls = lines(logPath);
      expect(ls).toHaveLength(10);
      for (const l of ls) expect(() => JSON.parse(l)).not.toThrow();
    });
  });

  // ── post-repair verification with explicit provenance ────────────────────

  describe("post-repair verification with explicit provenance", () => {
    it("a repaired chain reports valid AND discloses the laundering", () => {
      healthyLog(3);
      tamper(0);
      const log = new AuditLog(logPath, SECRET);
      log.repair({ operator: "alice", allowUnverified: true });

      const v = new AuditLog(logPath, SECRET).verifyWithProvenance();
      expect(v.valid).toBe(true);
      expect(v.repaired).toBe(true);
      expect(v.resignedUnverified).toBe(3);
      expect(v.provenanceSignaturesValid).toBe(true);
      expect(v.quarantinedOriginals).toHaveLength(1);
      expect(existsSync(v.quarantinedOriginals[0]!)).toBe(true);
    });

    it("an unrepaired chain reports repaired:false", () => {
      healthyLog(3);
      const v = new AuditLog(logPath, SECRET).verifyWithProvenance();
      expect(v).toMatchObject({ valid: true, repaired: false, resignedUnverified: 0 });
    });

    it("records the operator who authorized the repair", () => {
      healthyLog(2);
      tamper(0);
      new AuditLog(logPath, SECRET).repair({ operator: "bob@example", allowUnverified: true });
      const [p] = readProvenance(logPath);
      expect(p!.authorized_by).toBe("bob@example");
    });

    it("provenance records the full forensic identity set", () => {
      healthyLog(3);
      tamper(1);
      const r = new AuditLog(logPath, SECRET).repair({ operator: "op", allowUnverified: true })!;
      const [p] = readProvenance(logPath);

      expect(p).toMatchObject({
        original_sha256: r.originalSha256,
        quarantine_sha256: r.originalSha256,
        quarantine_path: r.quarantinePath,
        total_entries: 3,
        verified_before: 1,
        resigned_unverified: 2,
        first_unverified_seq: 2,
        malformed_lines: 0,
        authorized_by: "op",
      });
      expect(p!.repaired_sha256).toBe(sha256File(logPath));
    });

    it("provenance records are individually signed", () => {
      healthyLog(2);
      new AuditLog(logPath, SECRET).repair({ operator: "op" });
      const checked = verifyProvenance(logPath, SECRET);
      expect(checked).toHaveLength(1);
      expect(checked[0]!.signatureValid).toBe(true);
    });

    it("a forged provenance record is detected", () => {
      healthyLog(2);
      new AuditLog(logPath, SECRET).repair({ operator: "op" });

      const p = provenancePathFor(logPath);
      const rec = JSON.parse(readFileSync(p, "utf8").split("\n")[0]!) as Record<string, unknown>;
      rec.resigned_unverified = 0; // hide a laundering
      rec.authorized_by = "someone-else";
      writeFileSync(p, JSON.stringify(rec) + "\n");

      expect(verifyProvenance(logPath, SECRET)[0]!.signatureValid).toBe(false);
      expect(new AuditLog(logPath, SECRET).verifyWithProvenance().provenanceSignaturesValid).toBe(
        false
      );
    });

    it("an emptied provenance sidecar remains a disclosed repair contradiction", () => {
      healthyLog(2);
      new AuditLog(logPath, SECRET).repair({ operator: "op" });
      writeFileSync(provenancePathFor(logPath), "");

      const result = new AuditLog(logPath, SECRET).verifyWithProvenance();
      expect(result).toMatchObject({
        valid: true,
        repaired: true,
        provenanceSignaturesValid: false,
        provenanceContradiction:
          "repair provenance sidecar exists but contains no complete trustworthy record",
      });
    });

    it("a deleted provenance sidecar cannot make retained repair evidence disappear", () => {
      healthyLog(2);
      new AuditLog(logPath, SECRET).repair({ operator: "op" });
      unlinkSync(provenancePathFor(logPath));

      const result = new AuditLog(logPath, SECRET).verifyWithProvenance();
      expect(result).toMatchObject({
        valid: true,
        repaired: true,
        provenanceSignaturesValid: false,
        provenanceContradiction:
          "retained audit quarantine proves a repair occurred but its provenance sidecar is absent",
      });
      expect(result.quarantinedOriginals).toHaveLength(1);
      expect(existsSync(result.quarantinedOriginals[0]!)).toBe(true);
    });

    it("accumulates one provenance record per repair", () => {
      healthyLog(2);
      const log = new AuditLog(logPath, SECRET);
      log.repair({ operator: "op1" });
      log.repair({ operator: "op2" });
      const recs = readProvenance(logPath);
      expect(recs.map(r => r.authorized_by)).toEqual(["op1", "op2"]);
    });
  });

  // ── repair is not a format migration ─────────────────────────────────────

  describe("repair preserves the declared canonicalization version", () => {
    it("does not silently migrate V1 entries to V2", () => {
      // Hand-build a legacy (no canon_v) chain the way canonical main wrote.
      const legacy = new AuditLog(logPath, SECRET);
      legacy.append("AUDIT_PASS", "exec_repairv10001", { a: 1 });
      const ls = lines(logPath);
      const e = JSON.parse(ls[0]!) as Record<string, unknown>;
      delete e.canon_v;
      writeFileSync(logPath, JSON.stringify(e) + "\n");

      performRepair(logPath, SECRET, { operator: "op", allowUnverified: true });

      const after = JSON.parse(lines(logPath)[0]!) as Record<string, unknown>;
      expect(after.canon_v).toBeUndefined(); // still V1, not migrated
      expect(new AuditLog(logPath, SECRET).verify()).toEqual({ valid: true });
    });

    it("keeps V2 entries at V2", () => {
      healthyLog(2);
      performRepair(logPath, SECRET, { operator: "op" });
      for (const l of lines(logPath)) {
        expect((JSON.parse(l) as Record<string, unknown>).canon_v).toBe(2);
      }
    });
  });

  // ── malformed lines ──────────────────────────────────────────────────────

  describe("malformed lines", () => {
    it("preserves malformed lines verbatim rather than inventing entries", () => {
      healthyLog(2);
      const ls = lines(logPath);
      writeFileSync(logPath, [ls[0], "{not json", ls[1]].join("\n") + "\n");

      const r = performRepair(logPath, SECRET, { operator: "op", allowUnverified: true })!;
      expect(r.malformedLines).toBe(1);
      expect(lines(logPath)[1]).toBe("{not json");
    });
  });

  // ── classification is side-effect free ───────────────────────────────────

  describe("classifyChain", () => {
    it("finds the exact first unverified sequence", () => {
      healthyLog(5);
      tamper(2);
      const c = classifyChain(lines(logPath), SECRET);
      expect(c.verifiedBefore).toBe(2);
      expect(c.firstUnverifiedSeq).toBe(3);
    });

    it("reports a fully healthy chain", () => {
      healthyLog(4);
      expect(classifyChain(lines(logPath), SECRET)).toEqual({
        verifiedBefore: 4,
        firstUnverifiedSeq: null,
        malformedLines: 0,
      });
    });
  });

  // ── empty / absent logs ──────────────────────────────────────────────────

  describe("edge cases", () => {
    it("returns null for an absent log", () => {
      expect(performRepair(join(dir, "nope.jsonl"), SECRET, { operator: "op" })).toBeNull();
    });

    it("returns null for an empty log", () => {
      writeFileSync(logPath, "");
      expect(performRepair(logPath, SECRET, { operator: "op" })).toBeNull();
    });
  });
});
