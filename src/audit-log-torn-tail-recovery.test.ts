/**
 * A2 (2026-11-15 remediation): recovery from a torn final audit line.
 *
 * A crashed writer can leave an unterminated, unparsable fragment after the
 * last complete entry. Append then refuses forever (fail closed). Recovery is
 * an explicit operator action that:
 *   - only accepts a fragment that is unterminated AND not a valid entry, after
 *     a prefix whose whole chain verifies;
 *   - preserves the fragment bytes and digest as evidence BEFORE truncating;
 *   - truncates only those bytes — every complete entry and HMAC is unchanged;
 *   - chains an AUDIT_TAIL_RECOVERED event, so the recovery is itself
 *     tamper-evident; nothing is re-signed.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { createHash } from "crypto";
import { spawnSync } from "child_process";
import { tmpdir } from "os";
import { join } from "path";
import {
  AUDIT_MAINTENANCE_EXECUTION_ID,
  AuditIntegrityError,
  AuditLog,
  AuditTailRecoveryRefusedError,
} from "./audit-log.js";

const SECRET = "a2-torn-tail-secret";
let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aegis-a2-"));
  path = join(dir, "audit-log.jsonl");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function seedTwo(): Buffer {
  const log = new AuditLog(path, SECRET);
  log.append("PLAN_CREATED", "exec_torn", {});
  log.append("NODE_STARTED", "exec_torn", { node_id: "n1" });
  return readFileSync(path);
}

const FRAGMENT = '{"seq":3,"event":"NODE_COMP';

describe("A2 — torn-tail recovery", () => {
  it("crash-injected fragment: preserve evidence, truncate it, chain a recovery event, then append", () => {
    const good = seedTwo();
    appendFileSync(path, FRAGMENT, "utf8");
    expect(() => new AuditLog(path, SECRET).append("ABORTED", "exec_torn", { reason: "x" }))
      .toThrow(/recover-torn-tail/);

    const result = new AuditLog(path, SECRET).recoverTornTail();

    // Evidence holds the exact fragment bytes and digest.
    const digest = createHash("sha256").update(FRAGMENT, "utf8").digest("hex");
    expect(result.fragmentSha256).toBe(digest);
    expect(result.fragmentBytes).toBe(Buffer.byteLength(FRAGMENT));
    expect(result.truncatedAtOffset).toBe(good.length);
    const evidence = JSON.parse(readFileSync(result.evidencePath, "utf8")) as Record<string, unknown>;
    expect(Buffer.from(evidence["fragment_base64"] as string, "base64").toString("utf8")).toBe(FRAGMENT);
    expect(evidence["fragment_sha256"]).toBe(digest);
    expect(evidence["prior_seq"]).toBe(2);

    // Every complete entry is byte-identical; the recovery event is chained.
    const after = readFileSync(path);
    expect(after.subarray(0, good.length)).toEqual(good);
    const log = new AuditLog(path, SECRET);
    expect(log.verify()).toEqual({ valid: true });
    const events = log.read();
    expect(events).toHaveLength(3);
    expect(events[2]).toMatchObject({
      event: "AUDIT_TAIL_RECOVERED",
      execution_id: AUDIT_MAINTENANCE_EXECUTION_ID,
      seq: 3,
      fragment_sha256: digest,
      fragment_bytes: Buffer.byteLength(FRAGMENT),
      truncated_at_offset: good.length,
      prior_seq: 2,
      prior_hmac: events[1]!.hmac,
    });
    expect(result.recoverySeq).toBe(3);

    // Appends resume and the chain stays valid.
    expect(log.append("ABORTED", "exec_torn", { reason: "x" })!.seq).toBe(4);
    expect(new AuditLog(path, SECRET).verify()).toEqual({ valid: true });
    expect(existsSync(path + ".lock")).toBe(false);
  });

  it("a fragment as the whole file (crash on the very first write) recovers to a genesis event", () => {
    writeFileSync(path, FRAGMENT, "utf8");
    const result = new AuditLog(path, SECRET).recoverTornTail();
    expect(result.truncatedAtOffset).toBe(0);
    const events = new AuditLog(path, SECRET).read();
    expect(events.map(e => e.event)).toEqual(["AUDIT_TAIL_RECOVERED"]);
    expect(events[0]).toMatchObject({ seq: 1, prior_seq: 0, prior_hmac: null });
  });

  it("refuses when the log has no torn tail, and changes nothing", () => {
    const good = seedTwo();
    expect(() => new AuditLog(path, SECRET).recoverTornTail()).toThrow(AuditTailRecoveryRefusedError);
    expect(readFileSync(path)).toEqual(good);
    expect(existsSync(path + ".lock")).toBe(false);
  });

  it("refuses when corruption is not confined to the final fragment", () => {
    seedTwo();
    const lines = readFileSync(path, "utf8").split("\n");
    const first = JSON.parse(lines[0]!) as Record<string, unknown>;
    first["hmac"] = "0".repeat(64);
    lines[0] = JSON.stringify(first);
    writeFileSync(path, lines.join("\n") + FRAGMENT, "utf8");
    const before = readFileSync(path);
    expect(() => new AuditLog(path, SECRET).recoverTornTail()).toThrow(/not confined to the final fragment/);
    expect(readFileSync(path)).toEqual(before);
    expect(existsSync(`${path}.torn-tail`)).toBe(false);
  });

  it("refuses to truncate a complete valid entry that only lacks its newline", () => {
    seedTwo();
    // Remove only the final newline: the last entry is complete and valid.
    const bytes = readFileSync(path);
    writeFileSync(path, bytes.subarray(0, bytes.length - 1));
    const before = readFileSync(path);
    expect(() => new AuditLog(path, SECRET).recoverTornTail()).toThrow(/complete, valid entry/);
    expect(readFileSync(path)).toEqual(before);
    // The existing separator path still appends after it.
    expect(new AuditLog(path, SECRET).append("ABORTED", "exec_torn", { reason: "x" })!.seq).toBe(3);
  });

  it("refuses under a different secret (the prefix cannot be verified)", () => {
    seedTwo();
    appendFileSync(path, FRAGMENT, "utf8");
    const before = readFileSync(path);
    expect(() => new AuditLog(path, "wrong-secret").recoverTornTail()).toThrow(AuditTailRecoveryRefusedError);
    expect(readFileSync(path)).toEqual(before);
  });

  it("a second torn tail after a recovery records a second, distinct evidence file", () => {
    seedTwo();
    appendFileSync(path, FRAGMENT, "utf8");
    const first = new AuditLog(path, SECRET).recoverTornTail();
    appendFileSync(path, '{"seq":4,"ev', "utf8");
    const second = new AuditLog(path, SECRET).recoverTornTail();
    expect(second.evidencePath).not.toBe(first.evidencePath);
    expect(existsSync(first.evidencePath)).toBe(true);
    expect(new AuditLog(path, SECRET).verify()).toEqual({ valid: true });
    expect(new AuditLog(path, SECRET).read().filter(e => e.event === "AUDIT_TAIL_RECOVERED")).toHaveLength(2);
  });

  it("append still fails closed with AuditIntegrityError on a torn tail (no automatic recovery)", () => {
    const good = seedTwo();
    appendFileSync(path, FRAGMENT, "utf8");
    const before = readFileSync(path);
    expect(() => new AuditLog(path, SECRET).append("ABORTED", "exec_torn", {})).toThrow(AuditIntegrityError);
    expect(readFileSync(path)).toEqual(before);
    expect(before.subarray(0, good.length)).toEqual(good);
  });

  it("refuses a complete final record with a wrong HMAC (tampering, not a tear)", () => {
    seedTwo();
    const bytes = readFileSync(path, "utf8");
    const lines = bytes.split("\n").filter(Boolean);
    const last = JSON.parse(lines[1]!) as Record<string, unknown>;
    last["node_id"] = "edited";
    // Complete JSON, no trailing newline, chain-invalid.
    writeFileSync(path, lines[0] + "\n" + JSON.stringify(last), "utf8");
    const before = readFileSync(path);
    expect(() => new AuditLog(path, SECRET).recoverTornTail()).toThrow(/not a torn write/);
    expect(readFileSync(path)).toEqual(before);
    expect(existsSync(`${path}.torn-tail`)).toBe(false);
  });

  // ── fault injection: truncation succeeds, the recovery event append fails ──
  function failNextChainedWrite(log: AuditLog): void {
    // Inject at the single private seam both append() and recovery use. The
    // first call (the recovery event) fails; later calls are unaffected.
    const target = log as unknown as { writeChainedEntry: (...args: unknown[]) => unknown };
    const original = target.writeChainedEntry.bind(log);
    let failed = false;
    target.writeChainedEntry = (...args: unknown[]) => {
      if (!failed) {
        failed = true;
        throw new Error("injected append failure");
      }
      return original(...args);
    };
  }

  it("event append failure after truncation: loud error, evidence kept, no silent loss, completable", () => {
    const good = seedTwo();
    appendFileSync(path, FRAGMENT, "utf8");

    const log = new AuditLog(path, SECRET);
    failNextChainedWrite(log);
    let message = "";
    try {
      log.recoverTornTail();
    } catch (err) {
      message = (err as Error).message;
    }
    // 1. The error states exactly what happened and where the bytes are.
    expect(message).toMatch(/recovery incomplete/);
    expect(message).toMatch(/injected append failure/);
    expect(message).toContain(`${path}.torn-tail`);
    expect(message).toMatch(/recover-torn-tail/);

    // 2. The log holds exactly the complete entries: truncated, still valid,
    //    no recovery event yet, and no lock left behind.
    expect(readFileSync(path)).toEqual(good);
    expect(new AuditLog(path, SECRET).verify()).toEqual({ valid: true });
    expect(new AuditLog(path, SECRET).read().some(e => e.event === "AUDIT_TAIL_RECOVERED")).toBe(false);
    expect(existsSync(path + ".lock")).toBe(false);

    // 3. Not silent: the evidence holds the fragment and is reported unrecorded.
    const inspection = new AuditLog(path, SECRET).inspectTornTailEvidence();
    expect(inspection.unrecorded).toHaveLength(1);
    expect(inspection.recorded).toHaveLength(0);
    const evidence = JSON.parse(readFileSync(inspection.unrecorded[0]!, "utf8")) as Record<string, unknown>;
    expect(Buffer.from(evidence["fragment_base64"] as string, "base64").toString("utf8")).toBe(FRAGMENT);

    // 4. Running recovery again chains the missing event from the evidence.
    const completed = new AuditLog(path, SECRET).recoverTornTail();
    expect(completed.completedEarlierRecovery).toBe(true);
    expect(completed.evidencePath).toBe(inspection.unrecorded[0]);
    const events = new AuditLog(path, SECRET).read();
    expect(events.at(-1)).toMatchObject({
      event: "AUDIT_TAIL_RECOVERED", seq: 3, prior_seq: 2, recorded_late: true,
      fragment_sha256: createHash("sha256").update(FRAGMENT, "utf8").digest("hex"),
    });
    expect(new AuditLog(path, SECRET).verify()).toEqual({ valid: true });
    expect(new AuditLog(path, SECRET).inspectTornTailEvidence()).toMatchObject({ unrecorded: [], recorded: [completed.evidencePath] });
    // 5. Nothing further to do; ordinary appends continue.
    expect(() => new AuditLog(path, SECRET).recoverTornTail()).toThrow(AuditTailRecoveryRefusedError);
    expect(new AuditLog(path, SECRET).append("ABORTED", "exec_torn", {})!.seq).toBe(4);
  });

  it("completion refuses genuine evidence that does not match this log's chain", () => {
    seedTwo();
    appendFileSync(path, FRAGMENT, "utf8");
    const log = new AuditLog(path, SECRET);
    failNextChainedWrite(log);
    expect(() => log.recoverTornTail()).toThrow(/recovery incomplete/);
    // Replace the log with a different chain (same key, same path); the
    // authentic evidence now describes a chain head this log does not have.
    rmSync(path);
    const other = new AuditLog(path, SECRET);
    other.append("PLAN_CREATED", "exec_other", { different: true });
    other.append("NODE_STARTED", "exec_other", { node_id: "n9" });
    expect(new AuditLog(path, SECRET).inspectTornTailEvidence().unrecorded).toHaveLength(1);
    const before = readFileSync(path);
    expect(() => new AuditLog(path, SECRET).recoverTornTail()).toThrow(/does not match this log's chain/);
    expect(readFileSync(path)).toEqual(before);
  });

  it("evidence edited or forged without the audit key is invalid, never chained", () => {
    seedTwo();
    appendFileSync(path, FRAGMENT, "utf8");
    const log = new AuditLog(path, SECRET);
    failNextChainedWrite(log);
    expect(() => log.recoverTornTail()).toThrow(/recovery incomplete/);
    const [file] = new AuditLog(path, SECRET).inspectTornTailEvidence().unrecorded;
    const evidence = JSON.parse(readFileSync(file!, "utf8")) as Record<string, unknown>;
    // A self-consistent edit (digest and length still match) without the key.
    const forged = Buffer.from('{"seq":3,"event":"FORGED', "utf8");
    evidence["fragment_base64"] = forged.toString("base64");
    evidence["fragment_bytes"] = forged.length;
    evidence["fragment_sha256"] = createHash("sha256").update(forged).digest("hex");
    writeFileSync(file!, JSON.stringify(evidence));
    // A wholly new file claiming prior_seq 0, with a guessed HMAC.
    const fake = join(`${path}.torn-tail`, "after-seq-0-fake.json");
    writeFileSync(fake, JSON.stringify({ ...evidence, prior_seq: 0, prior_hmac: null, truncated_at_offset: 0, evidence_hmac: "0".repeat(64) }));
    const before = readFileSync(path);
    expect(new AuditLog(path, SECRET).inspectTornTailEvidence()).toMatchObject({ unrecorded: [], invalid: [fake, file].sort() });
    expect(() => new AuditLog(path, SECRET).recoverTornTail()).toThrow(/no unrecorded recovery evidence/);
    expect(readFileSync(path)).toEqual(before);
  });

  it("a symlinked evidence directory is reported invalid and never read", () => {
    seedTwo();
    appendFileSync(path, FRAGMENT, "utf8");
    const log = new AuditLog(path, SECRET);
    failNextChainedWrite(log);
    expect(() => log.recoverTornTail()).toThrow(/recovery incomplete/);
    const evidenceDir = `${path}.torn-tail`;
    const elsewhere = join(dir, "elsewhere");
    renameSync(evidenceDir, elsewhere);
    symlinkSync(elsewhere, evidenceDir);
    expect(readdirSync(elsewhere)).toHaveLength(1); // authentic evidence, reachable only via the link
    expect(new AuditLog(path, SECRET).inspectTornTailEvidence()).toEqual({ recorded: [], unrecorded: [], invalid: [evidenceDir] });
    expect(() => new AuditLog(path, SECRET).recoverTornTail()).toThrow(/no unrecorded recovery evidence/);
  });

  it("a non-directory at the evidence location is reported invalid", () => {
    seedTwo();
    writeFileSync(`${path}.torn-tail`, "not a directory");
    expect(new AuditLog(path, SECRET).inspectTornTailEvidence()).toEqual({ recorded: [], unrecorded: [], invalid: [`${path}.torn-tail`] });
  });

  it("evidence whose bytes do not match its digest is reported invalid, never chained", () => {
    seedTwo();
    appendFileSync(path, FRAGMENT, "utf8");
    const log = new AuditLog(path, SECRET);
    failNextChainedWrite(log);
    expect(() => log.recoverTornTail()).toThrow(/recovery incomplete/);
    const [file] = new AuditLog(path, SECRET).inspectTornTailEvidence().unrecorded;
    const evidence = JSON.parse(readFileSync(file!, "utf8")) as Record<string, unknown>;
    evidence["fragment_base64"] = Buffer.from("other bytes").toString("base64");
    writeFileSync(file!, JSON.stringify(evidence));
    expect(new AuditLog(path, SECRET).inspectTornTailEvidence()).toMatchObject({ invalid: [file], unrecorded: [] });
    expect(() => new AuditLog(path, SECRET).recoverTornTail()).toThrow(/no unrecorded recovery evidence/);
  });

  it("evidence directory fsync failure aborts before truncation: log untouched, evidence kept, rerun recovers", () => {
    seedTwo();
    appendFileSync(path, FRAGMENT, "utf8");
    const torn = readFileSync(path);
    const log = new AuditLog(path, SECRET);
    (log as unknown as { syncEvidenceDirectory: (dir: string) => void }).syncEvidenceDirectory = () => {
      throw new Error("injected directory fsync failure");
    };
    expect(() => log.recoverTornTail()).toThrow(/injected directory fsync failure/);
    // Nothing removed, no recovery event, lock released, evidence on disk.
    expect(readFileSync(path)).toEqual(torn);
    expect(existsSync(path + ".lock")).toBe(false);
    const evidenceFiles = readdirSync(`${path}.torn-tail`);
    expect(evidenceFiles).toHaveLength(1);
    // A rerun recovers normally; the earlier, never-acted-on evidence is
    // matched by digest, offset and prior seq and so is not left "unrecorded".
    const result = new AuditLog(path, SECRET).recoverTornTail();
    expect(result.completedEarlierRecovery).toBe(false);
    expect(new AuditLog(path, SECRET).verify()).toEqual({ valid: true });
    const inspection = new AuditLog(path, SECRET).inspectTornTailEvidence();
    expect(inspection.unrecorded).toEqual([]);
    expect(inspection.invalid).toEqual([]);
    expect(inspection.recorded).toHaveLength(2);
  });
});

describe("A2 — identical evidence from a failed attempt does not block completion", () => {
  it("fsync failure, then a truncating rerun whose event fails: both files describe one recovery; completion chains it", () => {
    seedTwo();
    appendFileSync(path, FRAGMENT, "utf8");
    const first = new AuditLog(path, SECRET);
    (first as unknown as { syncEvidenceDirectory: (dir: string) => void }).syncEvidenceDirectory = () => {
      throw new Error("injected directory fsync failure");
    };
    expect(() => first.recoverTornTail()).toThrow(/injected directory fsync failure/);
    const second = new AuditLog(path, SECRET);
    (second as unknown as { writeChainedEntry: () => never }).writeChainedEntry = () => { throw new Error("injected append failure"); };
    expect(() => second.recoverTornTail()).toThrow(/recovery incomplete/);
    expect(new AuditLog(path, SECRET).inspectTornTailEvidence().unrecorded).toHaveLength(2);

    const done = new AuditLog(path, SECRET).recoverTornTail();
    expect(done.completedEarlierRecovery).toBe(true);
    const recovered = new AuditLog(path, SECRET).read().filter((e) => e.event === "AUDIT_TAIL_RECOVERED");
    expect(recovered).toHaveLength(1);
    expect(new AuditLog(path, SECRET).inspectTornTailEvidence()).toMatchObject({ unrecorded: [], invalid: [] });
    expect(new AuditLog(path, SECRET).inspectTornTailEvidence().recorded).toHaveLength(2);
  });

  it("evidence files describing DIFFERENT truncations still require a human", () => {
    seedTwo();
    appendFileSync(path, FRAGMENT, "utf8");
    const a = new AuditLog(path, SECRET);
    (a as unknown as { writeChainedEntry: () => never }).writeChainedEntry = () => { throw new Error("injected append failure"); };
    expect(() => a.recoverTornTail()).toThrow(/recovery incomplete/);
    // A second, different torn tail on the now-valid log, also left unchained.
    appendFileSync(path, '{"seq":3,"event":"OTHER', "utf8");
    const b = new AuditLog(path, SECRET);
    (b as unknown as { writeChainedEntry: () => never }).writeChainedEntry = () => { throw new Error("injected append failure"); };
    expect(() => b.recoverTornTail()).toThrow(/recovery incomplete/);
    expect(() => new AuditLog(path, SECRET).recoverTornTail()).toThrow(/2 unrecorded recovery evidence files exist; resolve them by hand/);
  });
});

describe("A2 — aegis verify-chain reports torn-tail evidence through its exit code", () => {
  const BIN = join(__dirname, "../bin/aegis.js");
  function verifyChain(): { code: number | null; stdout: string; stderr: string } {
    const r = spawnSync(process.execPath, [BIN, "verify-chain"], {
      env: { ...process.env, AEGIS_HMAC_SECRET: SECRET, AEGIS_AUDIT_LOG: path, AEGIS_ROOT: join(dir, ".aegis") },
      encoding: "utf8",
      timeout: 30000,
    });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  }

  it("valid chain with only recorded evidence exits 0", () => {
    seedTwo();
    appendFileSync(path, FRAGMENT, "utf8");
    new AuditLog(path, SECRET).recoverTornTail();
    const r = verifyChain();
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).torn_tail_evidence.recorded).toHaveLength(1);
  });

  it("unrecorded evidence (incomplete recovery) exits 1 and says how to finish it", () => {
    seedTwo();
    appendFileSync(path, FRAGMENT, "utf8");
    const log = new AuditLog(path, SECRET);
    const target = log as unknown as { writeChainedEntry: (...args: unknown[]) => unknown };
    target.writeChainedEntry = () => { throw new Error("injected append failure"); };
    expect(() => log.recoverTornTail()).toThrow(/recovery incomplete/);
    const r = verifyChain();
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/not recorded in the chain.*--recover-torn-tail/s);
  });

  it("a planted, unauthenticated evidence file exits 1 even though the chain verifies", () => {
    seedTwo();
    mkdirSync(`${path}.torn-tail`);
    writeFileSync(join(`${path}.torn-tail`, "after-seq-2-planted.json"), JSON.stringify({ kind: "aegis.audit.torn_tail_evidence", version: 1 }));
    const r = verifyChain();
    expect(r.code).toBe(1);
    const out = JSON.parse(r.stdout);
    expect(out.valid).toBe(true);
    expect(out.torn_tail_evidence.invalid).toHaveLength(1);
    expect(r.stderr).toMatch(/not valid evidence/);
  });
});
