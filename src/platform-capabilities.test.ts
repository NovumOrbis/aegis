/**
 * §7 capability matrix — probe, record, and UNSUPPORTED-path fault injection
 * (ADR-004 Rev 6 §7, C14, C19, C20).
 *
 * C19 requires every §7 unsupported-behavior path to be exercised, not just
 * the supported ones. A capability that is present on the development machine
 * is not evidence that its absence fails closed — so each row's unsupported
 * branch is injected here and asserted to raise a NAMED failure rather than
 * degrade.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readdirSync, writeFileSync, mkdirSync, realpathSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  probeCapabilities,
  capability,
  assertCapability,
  formatCapabilityRecord,
  MissingCapabilityError,
  type CapabilityName,
  type CapabilityRecord,
} from "./platform-capabilities.js";

const ALL_ROWS: CapabilityName[] = [
  "lstat_dev_ino",
  "o_nofollow",
  "o_directory",
  "o_excl",
  "symlink_detection",
  "atomic_same_dir_rename",
  "cooperative_lockfile",
  "ownership_permission",
];

describe("§7 capability probe (C20)", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-cap-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("probes every row of the §7 matrix", () => {
    const record = probeCapabilities(dir);
    expect(record.capabilities.map(c => c.name).sort()).toEqual([...ALL_ROWS].sort());
  });

  it("records platform, node version, root and time", () => {
    const record = probeCapabilities(dir);
    expect(record.platform).toBe(process.platform);
    expect(record.nodeVersion).toBe(process.version);
    expect(record.root).toBe(realpathSync(dir));
    expect(BigInt(record.rootIdentity!.ino)).toBeGreaterThan(0n);
    expect(record.operationContext).toBe("capability-record");
    expect(Number.isFinite(Date.parse(record.probedAt))).toBe(true);
  });

  it("leaves no scratch directory behind", () => {
    probeCapabilities(dir);
    expect(readdirSync(dir).filter(f => f.includes("capability-probe"))).toEqual([]);
  });

  it("propagates a root it cannot probe rather than reporting false support", () => {
    // A regular file cannot host the scratch directory. The probe must fail
    // loudly; silently returning "everything supported" would be the exact
    // silent degradation §7 forbids.
    const asFile = join(dir, "not-a-dir");
    writeFileSync(asFile, "x", "utf8");
    expect(() => probeCapabilities(asFile)).toThrow();
  });

  it("renders a capability record for the evidence package", () => {
    const md = formatCapabilityRecord(probeCapabilities(dir));
    expect(md).toMatch(/# Platform capability record/);
    for (const row of ALL_ROWS) expect(md).toContain(row);
  });

  it("this platform supports the primitives S1 depends on", () => {
    // Not a universal claim — a record of THIS environment, which is exactly
    // what C20 asks for. On a filesystem lacking one of these, the assertions
    // below prove the failure is named rather than silent.
    const record = probeCapabilities(dir);
    for (const row of ["lstat_dev_ino", "o_nofollow", "o_excl", "symlink_detection",
                       "atomic_same_dir_rename", "cooperative_lockfile"] as CapabilityName[]) {
      expect(capability(record, row).supported, `${row} on ${process.platform}`).toBe(true);
    }
  });
});

describe("§7 UNSUPPORTED paths fail closed and NAME the primitive (C14, C19)", () => {
  /** A record with exactly one row forced unsupported. */
  function withUnsupported(name: CapabilityName, detail = "injected"): CapabilityRecord {
    return {
      platform: process.platform,
      nodeVersion: process.version,
      root: "/injected",
      rootIdentity: { dev: "1", ino: "1", type: "dir" },
      operationContext: "test checkpoint",
      probedAt: new Date().toISOString(),
      capabilities: ALL_ROWS.map(n =>
        n === name ? { name: n, supported: false, detail } : { name: n, supported: true }
      ),
    };
  }

  for (const row of ALL_ROWS) {
    it(`refuses an operation depending on ${row} when it is unavailable`, () => {
      const record = withUnsupported(row);
      let thrown: unknown;
      try {
        assertCapability(record, row, "test checkpoint");
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(MissingCapabilityError);
      const e = thrown as MissingCapabilityError;
      // The failure NAMES the primitive — that is the C14 requirement.
      expect(e.capability).toBe(row);
      expect(e.message).toContain(row);
      expect(e.message).toContain("test checkpoint");
      expect(e.message).toMatch(/refusing to continue with a weaker check/);
    });

    it(`does NOT refuse an operation depending on ${row} when it is available`, () => {
      const record = withUnsupported("lstat_dev_ino");
      if (row === "lstat_dev_ino") return; // covered above
      expect(() => assertCapability(record, row, "test checkpoint")).not.toThrow();
    });
  }

  it("an unprobed capability is treated as unsupported, not as supported", () => {
    const empty: CapabilityRecord = {
      platform: process.platform,
      nodeVersion: process.version,
      root: "/injected",
      rootIdentity: { dev: "1", ino: "1", type: "dir" },
      operationContext: "ctx",
      probedAt: new Date().toISOString(),
      capabilities: [],
    };
    expect(capability(empty, "o_excl").supported).toBe(false);
    expect(() => assertCapability(empty, "o_excl", "ctx")).toThrow(MissingCapabilityError);
  });

  it("carries the reason into the failure so an operator can act on it", () => {
    const record = withUnsupported("atomic_same_dir_rename", "cross-device rename");
    expect(() => assertCapability(record, "atomic_same_dir_rename", "publish")).toThrow(
      /cross-device rename/
    );
  });
});
