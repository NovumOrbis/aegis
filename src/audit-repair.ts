/**
 * Truthful, atomic, evidence-preserving audit-chain repair (Security work A).
 *
 * ## The defect this closes
 *
 * The base implementation re-signed every entry with the current key and wrote
 * the result straight over the log with a single `writeFileSync`. Its own
 * comment conceded the consequence: it "launders a tampered chain into a valid
 * one". Three separate problems:
 *
 *  1. **Laundering.** A chain that failed verification came out valid, with no
 *     surviving record that it had ever failed. The tamper evidence the chain
 *     exists to preserve was destroyed by the tool meant to maintain it.
 *  2. **No atomicity.** A crash mid-write left a truncated log — neither the
 *     original nor a complete repair.
 *  3. **No preserved original.** The pre-repair bytes were gone, so no
 *     forensic reconstruction was possible afterwards.
 *
 * ## The contract implemented here
 *
 * Repair is a transaction that **never converts invalid history into valid
 * history silently**:
 *
 *  - The pre-repair log is hashed and copied into a private quarantine
 *    directory with exclusive creation (C9, C11) **before any mutation**, and
 *    the copy is read back and hash-compared before the transaction proceeds.
 *  - Every entry is classified against the pre-repair chain first, so the
 *    number of entries re-signed *without* prior verification is known and
 *    recorded rather than erased.
 *  - Re-signing preserves each entry's declared canonicalization version, so a
 *    repair is not also a silent format migration.
 *  - Publication is a same-directory `rename` over a fsync'd temp file (C10),
 *    so an interruption leaves either the untouched original or the complete
 *    repair — never a partial log.
 *  - A provenance record is appended to a sidecar and is itself HMAC-signed.
 *    `verifyWithProvenance` surfaces it, so a chain that reads "valid" after a
 *    repair still reports which entries were re-signed unverified, and from
 *    which quarantined original.
 *  - Laundering requires explicit authorization: with unverified entries
 *    present, the transaction refuses unless the caller passes
 *    `allowUnverified`, and the authorizing operator is recorded.
 *
 * Repair still trades historical non-repudiation for chain durability — that
 * is inherent to re-signing with a rotated key. The difference is that the
 * trade is now recorded, attributable, and reversible from the quarantined
 * original instead of silent and destructive.
 */

import {
  closeSync,
  constants,
  fsyncSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "fs";
import { createHash, createHmac, randomBytes } from "crypto";
import { basename, dirname, join } from "path";
import { requireFilesystemCapabilities } from "./platform-capability-enforcement.js";
import {
  CANON_VERSION_CURRENT,
  canonicalizeForVersion,
  resolveCanonVersion,
} from "./audit-canon.js";
import {
  assertAuditLeaf,
  assertDescriptorIdentity,
  assertDomainDescribes,
  AuditAuthorityError,
  captureAuditDomain,
  identityFromFd,
  openNoFollow,
  physicalAuditLeaf,
  revalidateAuditDomain,
  type AuditDomainSnapshot,
} from "./audit-authority.js";
import { assertContained, observeIdentity, sameObject, type IdentitySnapshot } from "./output-paths.js";

/** One repair transaction's forensic record. Appended to the provenance sidecar. */
export interface RepairProvenanceRecord {
  /** ISO-8601 UTC instant the transaction published. */
  repaired_at: string;
  /** SHA-256 of the exact pre-repair log bytes. */
  original_sha256: string;
  original_bytes: number;
  /** Absolute path of the preserved pre-repair original. */
  quarantine_path: string;
  /** SHA-256 of the quarantined copy — equal to `original_sha256` when intact. */
  quarantine_sha256: string;
  /** SHA-256 of the published post-repair log bytes. */
  repaired_sha256: string;
  total_entries: number;
  /** Entries that verified against the chain BEFORE repair. */
  verified_before: number;
  /**
   * Entries re-signed WITHOUT prior verification. Any value above zero means
   * this repair converted unverified history into a chain that now reads
   * valid. This is the laundering surface, kept explicit on purpose.
   */
  resigned_unverified: number;
  /** Sequence number of the first entry that failed pre-repair verification. */
  first_unverified_seq: number | null;
  /** Lines preserved verbatim because they were not parseable JSON. */
  malformed_lines: number;
  /** Operator who authorized the repair. */
  authorized_by: string;
  /** HMAC over this record (all fields except `hmac`), chained to the original hash. */
  hmac: string;
}

export interface RepairResult {
  entriesResigned: number;
  verifiedBefore: number;
  resignedUnverified: number;
  firstUnverifiedSeq: number | null;
  malformedLines: number;
  originalSha256: string;
  quarantinePath: string;
  provenance: RepairProvenanceRecord;
}

export interface RepairOptions {
  /** Operator accountable for the repair. Recorded in provenance. */
  operator: string;
  /**
   * Permit re-signing entries that did not verify beforehand. Without this the
   * transaction refuses rather than laundering, and nothing is mutated.
   */
  allowUnverified?: boolean;
  /**
   * Called periodically while walking a large log. The caller uses this to
   * refresh its append lock's mtime: a repair over a very large log can
   * otherwise outlive the staleness window, letting a concurrent appender
   * steal the lock mid-transaction and lose its own append.
   */
  onProgress?: (entriesProcessed: number) => void;
}

/** How often `onProgress` fires while walking entries. */
export const REPAIR_PROGRESS_EVERY_ENTRIES = 1_000;

/** Thrown when a repair would launder unverified history without authorization. */
export class RepairRefusedError extends Error {
  constructor(
    message: string,
    readonly firstUnverifiedSeq: number | null,
    readonly resignedUnverified: number
  ) {
    super(message);
    this.name = "RepairRefusedError";
  }
}

/** Exact observed end state when a transaction cannot complete. */
export class AuditRepairStateError extends Error {
  constructor(
    message: string,
    readonly published: boolean,
    readonly quarantinePath: string | null,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "AuditRepairStateError";
  }
}

function requireIdentity(path: string, type: IdentitySnapshot["type"], label: string): IdentitySnapshot {
  const identity = observeIdentity(path);
  if (identity === null || identity.type !== type) {
    throw new AuditAuthorityError(`${label} is not an observable ${type}`, path);
  }
  return identity;
}

function captureCreatedFile(fd: number, path: string, label: string): IdentitySnapshot {
  const descriptor = identityFromFd(fd);
  const leaf = requireIdentity(path, "file", label);
  if (!sameObject(descriptor, leaf)) {
    throw new AuditAuthorityError(`${label} descriptor does not match its directory entry`, path);
  }
  return leaf;
}

function checkpoint(
  domain: AuditDomainSnapshot,
  objects: readonly [path: string, expected: IdentitySnapshot | null, label: string][]
): void {
  for (const [path, expected, label] of objects) {
    assertAuditLeaf(domain, path, expected, label);
  }
}

function readBoundFile(
  domain: AuditDomainSnapshot,
  path: string,
  expected: IdentitySnapshot,
  label: string
): Buffer {
  checkpoint(domain, [[path, expected, label]]);
  const fd = openNoFollow(path, constants.O_RDONLY);
  try {
    assertDescriptorIdentity(fd, path, expected);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function quarantineDirFor(logPath: string): string {
  return join(dirname(logPath), "quarantine");
}

export function provenancePathFor(logPath: string): string {
  return join(dirname(logPath), `${basename(logPath)}.repair-provenance.jsonl`);
}

function sha256(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function recordHmac(record: Omit<RepairProvenanceRecord, "hmac">, secret: string): string {
  const payload = canonicalizeForVersion(
    record as unknown as Record<string, unknown>,
    record.original_sha256,
    CANON_VERSION_CURRENT
  );
  return createHmac("sha256", secret).update(payload).digest("hex");
}

/**
 * Read every provenance record for a log. Each record's `hmac` is re-checked;
 * a record that fails is still returned but flagged by `verifyProvenance`.
 */
export function readProvenance(logPath: string): RepairProvenanceRecord[] {
  return inspectProvenance(logPath).records;
}

/**
 * Inspect the provenance leaf without collapsing an existing-but-empty or
 * malformed sidecar into the same state as an absent sidecar.  That
 * distinction is security-significant: once a repair sidecar exists, losing
 * its records must be reported as a contradiction, not as "never repaired".
 */
export function inspectProvenance(logPath: string): {
  present: boolean;
  bytes: number;
  nonEmptyLines: number;
  malformedLines: number;
  records: RepairProvenanceRecord[];
} {
  // Domain first: the capability probe mutates inside the root it is given, so
  // it may not run against a lexical `dirname(logPath)` that has not yet been
  // captured as this read's authority.
  const domain = captureAuditDomain(logPath);
  requireFilesystemCapabilities(domain.physicalRoot, "audit-provenance-read", [
    "lstat_dev_ino", "o_nofollow", "symlink_detection", "ownership_permission",
  ]);
  revalidateAuditDomain(domain);
  const p = physicalAuditLeaf(domain, provenancePathFor(logPath));
  const identity = observeIdentity(p);
  if (identity === null) {
    return { present: false, bytes: 0, nonEmptyLines: 0, malformedLines: 0, records: [] };
  }
  if (identity.type !== "file") {
    throw new AuditAuthorityError("repair provenance leaf is not a regular file", p);
  }
  const bytes = readBoundFile(domain, p, identity, "repair provenance");
  const lines = bytes.toString("utf8").split("\n").filter(Boolean);
  let malformedLines = 0;
  const records = lines
    .map(line => {
      try {
        return JSON.parse(line) as RepairProvenanceRecord;
      } catch {
        malformedLines++;
        return null;
      }
    })
    .filter((r): r is RepairProvenanceRecord => r !== null);
  return {
    present: true,
    bytes: bytes.length,
    nonEmptyLines: lines.length,
    malformedLines,
    records,
  };
}

/** Check each provenance record's own signature. */
export function verifyProvenance(
  logPath: string,
  secret: string
): { record: RepairProvenanceRecord; signatureValid: boolean }[] {
  return inspectAndVerifyProvenance(logPath, secret).checked;
}

/** Read and authenticate one stable, descriptor-bound provenance snapshot. */
export function inspectAndVerifyProvenance(
  logPath: string,
  secret: string
): ReturnType<typeof inspectProvenance> & {
  checked: { record: RepairProvenanceRecord; signatureValid: boolean }[];
} {
  const inspection = inspectProvenance(logPath);
  const checked = inspection.records.map(record => {
    const { hmac, ...rest } = record;
    let signatureValid = false;
    try {
      signatureValid = hmac === recordHmac(rest as Omit<RepairProvenanceRecord, "hmac">, secret);
    } catch {
      signatureValid = false;
    }
    return { record, signatureValid };
  });
  return { ...inspection, checked };
}

/**
 * Inspect retained quarantine objects independently of the provenance
 * sidecar. A deleted sidecar must not make a completed repair appear to have
 * never happened while its preserved original still proves otherwise.
 */
export function inspectRepairQuarantine(logPath: string): {
  present: boolean;
  originals: string[];
} {
  // Domain first, for the same reason as `inspectProvenance`.
  const domain = captureAuditDomain(logPath);
  requireFilesystemCapabilities(domain.physicalRoot, "audit-quarantine-read", [
    "lstat_dev_ino", "o_nofollow", "symlink_detection", "ownership_permission",
  ]);
  revalidateAuditDomain(domain);
  const qDir = join(domain.physicalRoot, "quarantine");
  assertContained(domain.physicalRoot, qDir);
  const qIdentity = observeIdentity(qDir);
  if (qIdentity === null) return { present: false, originals: [] };
  if (qIdentity.type !== "dir") {
    throw new AuditAuthorityError("audit quarantine destination is not a directory", qDir);
  }
  assertAuditLeaf(domain, qDir, qIdentity, "audit quarantine directory");
  const names = readdirSync(qDir);
  assertAuditLeaf(domain, qDir, qIdentity, "audit quarantine directory");
  const prefix = `${basename(logPath)}.`;
  const originals: string[] = [];
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(".orig")) continue;
    const candidate = join(qDir, name);
    assertContained(domain.physicalRoot, candidate);
    const identity = observeIdentity(candidate);
    if (identity === null || identity.type !== "file") {
      throw new AuditAuthorityError(
        "audit quarantine evidence is not a regular no-follow file",
        candidate
      );
    }
    assertAuditLeaf(domain, candidate, identity, "quarantined original");
    originals.push(candidate);
  }
  assertAuditLeaf(domain, qDir, qIdentity, "audit quarantine directory");
  return { present: originals.length > 0, originals: originals.sort() };
}

/**
 * Classify a log against its own chain WITHOUT mutating anything: how many
 * leading entries verify, and where the first contradiction is.
 */
export function classifyChain(
  lines: string[],
  secret: string,
  onProgress?: (n: number) => void
): { verifiedBefore: number; firstUnverifiedSeq: number | null; malformedLines: number } {
  let prev = "genesis";
  let verifiedBefore = 0;
  let firstUnverifiedSeq: number | null = null;
  let malformedLines = 0;
  let stillValid = true;
  let seen = 0;

  for (const raw of lines) {
    seen++;
    if (onProgress && seen % REPAIR_PROGRESS_EVERY_ENTRIES === 0) onProgress(seen);
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      malformedLines++;
      if (stillValid) {
        stillValid = false;
        firstUnverifiedSeq = null;
      }
      continue;
    }
    if (!stillValid) continue;

    const stored = entry.hmac;
    let expected: string | null = null;
    try {
      const { hmac: _omit, ...rest } = entry;
      expected = createHmac("sha256", secret)
        .update(canonicalizeForVersion(rest, prev, resolveCanonVersion(rest)))
        .digest("hex");
    } catch {
      expected = null;
    }

    if (typeof stored === "string" && expected !== null && stored === expected) {
      verifiedBefore++;
      prev = stored;
    } else {
      stillValid = false;
      firstUnverifiedSeq = typeof entry.seq === "number" ? entry.seq : null;
    }
  }

  return { verifiedBefore, firstUnverifiedSeq, malformedLines };
}

/**
 * Execute one repair transaction. The caller owns the append lock.
 *
 * Ordering is load-bearing: classification and quarantine both complete before
 * the first mutation of the live log, so a refusal or a crash leaves the
 * original exactly as it was.
 */
export function performRepair(
  logPath: string,
  secret: string,
  options: RepairOptions,
  capturedDomain?: AuditDomainSnapshot
): RepairResult | null {
  // One immutable authority snapshot governs the whole transaction, and it is
  // established BEFORE any capability probe and BEFORE any content read. The
  // caller's snapshot is retained when supplied (AuditLog.repair captures it to
  // take the append lock) rather than recaptured here: recapturing at the entry
  // check let a domain substituted exactly at that moment become the authority
  // the whole transaction then mutated, so the refusal fired only after a
  // foreign audit root had already been written to.
  const domain = capturedDomain ?? captureAuditDomain(logPath);
  assertDomainDescribes(domain, logPath);
  requireFilesystemCapabilities(domain.physicalRoot, "audit-repair", [
    "lstat_dev_ino",
    "o_nofollow",
    "o_excl",
    "symlink_detection",
    "atomic_same_dir_rename",
    "ownership_permission",
  ]);
  revalidateAuditDomain(domain);

  const liveLogPath = physicalAuditLeaf(domain, logPath);
  // Presence is decided no-follow inside the captured domain. A dangling or
  // otherwise non-file leaf is a contradiction, never "nothing to repair".
  const observedLeaf = observeIdentity(liveLogPath);
  if (observedLeaf === null) return null;
  if (observedLeaf.type !== "file") {
    throw new AuditAuthorityError(
      `audit log leaf is a ${observedLeaf.type}, not a regular file`,
      liveLogPath
    );
  }
  const logIdentity = requireIdentity(liveLogPath, "file", "audit log");
  const qDir = join(domain.physicalRoot, "quarantine");
  assertContained(domain.physicalRoot, qDir);
  const qDirAtStart = observeIdentity(qDir);
  if (qDirAtStart !== null && qDirAtStart.type !== "dir") {
    throw new AuditAuthorityError("audit quarantine destination is not a directory", qDir);
  }
  const pPath = join(domain.physicalRoot, `${basename(liveLogPath)}.repair-provenance.jsonl`);
  assertContained(domain.physicalRoot, pPath);
  const provenanceAtStart = observeIdentity(pPath);
  if (provenanceAtStart !== null && provenanceAtStart.type !== "file") {
    throw new AuditAuthorityError("audit provenance destination is not a regular file", pPath);
  }

  const originalBuf = readBoundFile(domain, liveLogPath, logIdentity, "audit log");
  const lines = originalBuf.toString("utf8").split("\n").filter(Boolean);
  if (lines.length === 0) return null;

  const originalSha256 = sha256(originalBuf);

  // ── 1. Classify BEFORE touching anything ────────────────────────────────
  const { verifiedBefore, firstUnverifiedSeq, malformedLines } = classifyChain(
    lines,
    secret,
    options.onProgress
  );
  const parseableCount = lines.length - malformedLines;
  const resignedUnverified = Math.max(0, parseableCount - verifiedBefore);

  // ── 2. Refuse to launder unless explicitly authorized ────────────────────
  if (resignedUnverified > 0 && options.allowUnverified !== true) {
    throw new RepairRefusedError(
      `audit repair refused: ${resignedUnverified} entr${resignedUnverified === 1 ? "y" : "ies"} ` +
        `did not verify before repair` +
        (firstUnverifiedSeq !== null ? ` (first at seq ${firstUnverifiedSeq})` : "") +
        `. Repairing would convert unverified history into a chain that reads valid. ` +
        `Nothing was modified. Re-run with explicit authorization if this is intended.`,
      firstUnverifiedSeq,
      resignedUnverified
    );
  }

  // ── 3. Preserve the original BEFORE any mutation ─────────────────────────
  // 0700: quarantine holds pre-repair audit bytes. Hygiene per ADR-004 C11 —
  // explicitly NOT a security boundary against a same-UID actor.
  let qDirIdentity: IdentitySnapshot;
  if (qDirAtStart === null) {
    checkpoint(domain, [
      [liveLogPath, logIdentity, "audit log"],
      [qDir, null, "audit quarantine directory"],
      [pPath, provenanceAtStart, "audit provenance"],
    ]);
    mkdirSync(qDir, { recursive: false, mode: 0o700 });
    qDirIdentity = requireIdentity(qDir, "dir", "audit quarantine directory");
  } else {
    qDirIdentity = qDirAtStart;
    checkpoint(domain, [[qDir, qDirIdentity, "audit quarantine directory"]]);
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let quarantinePath = join(qDir, `${basename(logPath)}.${stamp}.${originalSha256.slice(0, 12)}.orig`);
  // Exclusive creation (C9): never overwrite an existing quarantined original.
  let qFd: number;
  for (let attempt = 0; ; attempt++) {
    try {
      checkpoint(domain, [
        [liveLogPath, logIdentity, "audit log"],
        [qDir, qDirIdentity, "audit quarantine directory"],
        [quarantinePath, null, "quarantined original"],
      ]);
      qFd = openNoFollow(
        quarantinePath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600
      );
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 32) throw err;
      quarantinePath = join(
        qDir,
        `${basename(logPath)}.${stamp}.${originalSha256.slice(0, 12)}.${randomBytes(4).toString("hex")}.orig`
      );
    }
  }
  const quarantineIdentity = captureCreatedFile(qFd, quarantinePath, "quarantined original");
  try {
    checkpoint(domain, [
      [liveLogPath, logIdentity, "audit log"],
      [qDir, qDirIdentity, "audit quarantine directory"],
      [quarantinePath, quarantineIdentity, "quarantined original"],
    ]);
    assertDescriptorIdentity(qFd, quarantinePath, quarantineIdentity);
    writeSync(qFd, originalBuf);
    checkpoint(domain, [
      [liveLogPath, logIdentity, "audit log"],
      [qDir, qDirIdentity, "audit quarantine directory"],
      [quarantinePath, quarantineIdentity, "quarantined original"],
    ]);
    assertDescriptorIdentity(qFd, quarantinePath, quarantineIdentity);
    fsyncSync(qFd);
  } finally {
    closeSync(qFd);
  }

  // Read the quarantined copy back and prove it matches before proceeding.
  checkpoint(domain, [
    [liveLogPath, logIdentity, "audit log"],
    [qDir, qDirIdentity, "audit quarantine directory"],
    [quarantinePath, quarantineIdentity, "quarantined original"],
  ]);
  const quarantineSha256 = sha256(
    readBoundFile(domain, quarantinePath, quarantineIdentity, "quarantined original")
  );
  if (quarantineSha256 !== originalSha256) {
    throw new Error(
      `audit repair aborted: quarantined original does not match source ` +
        `(${quarantineSha256} != ${originalSha256}). The live log was not modified.`
    );
  }

  // ── 4. Re-sign, preserving each entry's declared canonicalization version ─
  const repaired: string[] = [];
  let prev = "genesis";
  let entriesResigned = 0;

  for (const raw of lines) {
    if (options.onProgress && repaired.length > 0 && repaired.length % REPAIR_PROGRESS_EVERY_ENTRIES === 0) {
      options.onProgress(repaired.length);
    }
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      repaired.push(raw); // malformed lines are preserved verbatim, never invented
      continue;
    }
    const { hmac: _omit, ...rest } = entry;
    // Repair is not a format migration: keep the entry at the version it was
    // written under so its bytes stay exactly what they were.
    const version = resolveCanonVersion(rest);
    const signed = createHmac("sha256", secret)
      .update(canonicalizeForVersion(rest, prev, version))
      .digest("hex");
    entry.hmac = signed;
    prev = signed;
    repaired.push(JSON.stringify(entry));
    entriesResigned++;
  }

  const repairedBytes = Buffer.from(repaired.join("\n") + "\n", "utf8");
  const repairedSha256 = sha256(repairedBytes);

  // ── 5. Atomic same-directory publication (C10) ───────────────────────────
  const tmpPath = join(domain.physicalRoot, `.${basename(liveLogPath)}.repair-${randomBytes(6).toString("hex")}.tmp`);
  checkpoint(domain, [
    [liveLogPath, logIdentity, "audit log"],
    [qDir, qDirIdentity, "audit quarantine directory"],
    [quarantinePath, quarantineIdentity, "quarantined original"],
    [tmpPath, null, "repair temporary"],
  ]);
  const tFd = openNoFollow(
    tmpPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
    0o600
  );
  const tmpIdentity = captureCreatedFile(tFd, tmpPath, "repair temporary");
  try {
    checkpoint(domain, [
      [liveLogPath, logIdentity, "audit log"],
      [tmpPath, tmpIdentity, "repair temporary"],
    ]);
    assertDescriptorIdentity(tFd, tmpPath, tmpIdentity);
    writeSync(tFd, repairedBytes);
    checkpoint(domain, [
      [liveLogPath, logIdentity, "audit log"],
      [tmpPath, tmpIdentity, "repair temporary"],
    ]);
    assertDescriptorIdentity(tFd, tmpPath, tmpIdentity);
    fsyncSync(tFd); // durable before it becomes the live log
  } finally {
    closeSync(tFd);
  }
  checkpoint(domain, [
    [liveLogPath, logIdentity, "audit log"],
    [qDir, qDirIdentity, "audit quarantine directory"],
    [quarantinePath, quarantineIdentity, "quarantined original"],
    [tmpPath, tmpIdentity, "repair temporary"],
  ]);
  try {
    renameSync(tmpPath, liveLogPath);
  } catch (err) {
    try {
      checkpoint(domain, [
        [liveLogPath, logIdentity, "audit log"],
        [tmpPath, tmpIdentity, "repair temporary"],
      ]);
      unlinkSync(tmpPath);
    } catch { /* retain contradictory state for inspection */ }
    throw new AuditRepairStateError(
      `audit repair publication failed; original log was not reported as replaced and quarantine was retained: ` +
        `${err instanceof Error ? err.message : String(err)}`,
      false,
      quarantinePath,
      { cause: err }
    );
  }
  const publishedIdentity = requireIdentity(liveLogPath, "file", "published audit log");
  if (!sameObject(publishedIdentity, tmpIdentity)) {
    throw new AuditRepairStateError(
      "audit repair rename returned but the published identity does not match the repair temporary",
      true,
      quarantinePath
    );
  }

  // ── 6. Signed provenance record ──────────────────────────────────────────
  const base: Omit<RepairProvenanceRecord, "hmac"> = {
    repaired_at: new Date().toISOString(),
    original_sha256: originalSha256,
    original_bytes: originalBuf.length,
    quarantine_path: quarantinePath,
    quarantine_sha256: quarantineSha256,
    repaired_sha256: repairedSha256,
    total_entries: lines.length,
    verified_before: verifiedBefore,
    resigned_unverified: resignedUnverified,
    first_unverified_seq: firstUnverifiedSeq,
    malformed_lines: malformedLines,
    authorized_by: options.operator,
  };
  const provenance: RepairProvenanceRecord = { ...base, hmac: recordHmac(base, secret) };

  checkpoint(domain, [
    [liveLogPath, publishedIdentity, "published audit log"],
    [qDir, qDirIdentity, "audit quarantine directory"],
    [quarantinePath, quarantineIdentity, "quarantined original"],
    [pPath, provenanceAtStart, "repair provenance"],
  ]);
  let pFd: number;
  try {
    pFd = openNoFollow(
      pPath,
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT,
      0o600
    );
    const provenanceIdentity = captureCreatedFile(pFd, pPath, "repair provenance");
    if (provenanceAtStart !== null && !sameObject(provenanceIdentity, provenanceAtStart)) {
      throw new AuditAuthorityError("repair provenance was replaced before append", pPath);
    }
    checkpoint(domain, [
      [liveLogPath, publishedIdentity, "published audit log"],
      [qDir, qDirIdentity, "audit quarantine directory"],
      [quarantinePath, quarantineIdentity, "quarantined original"],
      [pPath, provenanceIdentity, "repair provenance"],
    ]);
    assertDescriptorIdentity(pFd, pPath, provenanceIdentity);
    writeSync(pFd, JSON.stringify(provenance) + "\n");
    checkpoint(domain, [
      [liveLogPath, publishedIdentity, "published audit log"],
      [pPath, provenanceIdentity, "repair provenance"],
    ]);
    assertDescriptorIdentity(pFd, pPath, provenanceIdentity);
    fsyncSync(pFd);
  } catch (err) {
    throw new AuditRepairStateError(
      "audit repair was published but provenance append failed; quarantined original was retained",
      true,
      quarantinePath,
      { cause: err }
    );
  } finally {
    if (pFd! !== undefined) closeSync(pFd!);
  }

  return {
    entriesResigned,
    verifiedBefore,
    resignedUnverified,
    firstUnverifiedSeq,
    malformedLines,
    originalSha256,
    quarantinePath,
    provenance,
  };
}

/** Size of a file, or null when absent — used by interruption tests and reporting. */
export function fileSizeOrNull(path: string): number | null {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
}
