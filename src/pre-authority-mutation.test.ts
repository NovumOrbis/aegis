/**
 * Pre-authority mutation regressions (third cycle, RC-1 — rows RA3x-A, RA3x-D).
 *
 * RA3x-A: the capability probe performs REAL filesystem writes inside the root
 * it is handed. Because the shared preflight resolved that root with
 * `realpathSync` before observing it, replacing an audit directory with a
 * symlink made the probe create `.aegis-capability-probe-<hex>/`, write `probe`
 * into it and create a symlink there — all INSIDE the attacker's victim
 * directory — before the audit-domain refusal fired.
 *
 * RA3x-D: `performRepair` recaptured its own authority domain at its entry
 * check, so a domain substituted exactly at that moment became the authority
 * the whole transaction mutated: the refusal was raised only after a FOREIGN
 * audit log's HMAC had been rewritten and a provenance sidecar and
 * `quarantine/` had been created in it.
 *
 * Every case below drives a production entrypoint and asserts that the victim
 * or foreign directory is unchanged afterwards — no probe artifact, no
 * sidecar, no quarantine, byte-identical contents.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createHash } from "crypto";
import { AuditLog } from "./audit-log.js";
import {
  inspectProvenance,
  inspectRepairQuarantine,
  performRepair,
  provenancePathFor,
  quarantineDirFor,
} from "./audit-repair.js";
import { captureAuditDomain } from "./audit-authority.js";
import { requireFilesystemCapabilities } from "./platform-capability-enforcement.js";
import { atomicWriteFile } from "./atomic-file.js";
import { securePersistedAppend, securePersistedSnapshot } from "./persisted-append.js";

const SECRET = "pre-authority-mutation-fixed-secret-0123";

/** Every file under `root`, with its sha256 — the victim's exact end state. */
function inventory(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      const rel = prefix ? `${prefix}/${name.name}` : name.name;
      const full = join(dir, name.name);
      if (name.isDirectory()) {
        out[`${rel}/`] = "<dir>";
        walk(full, rel);
      } else if (name.isSymbolicLink()) {
        out[rel] = "<symlink>";
      } else {
        out[rel] = createHash("sha256").update(readFileSync(full)).digest("hex");
      }
    }
  };
  walk(root, "");
  return out;
}

describe("RA3x-A — capability probing never mutates before authority capture", () => {
  let dir: string;
  let victim: string;
  let lexical: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-preauth-"));
    victim = join(dir, "victim");
    lexical = join(dir, "lexical");
    mkdirSync(victim, { recursive: true, mode: 0o700 });
    mkdirSync(lexical, { recursive: true, mode: 0o700 });
    writeFileSync(join(victim, "victim-owned.txt"), "DO NOT TOUCH\n", { mode: 0o600 });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Point `<lexical>/<name>` at the victim directory. */
  function substitute(name: string): string {
    const link = join(lexical, name);
    symlinkSync(victim, link);
    return link;
  }

  /** No probe scratch object may ever appear inside the victim. */
  function expectNoProbeArtifact(): void {
    const stray = readdirSync(victim).filter((entry) =>
      entry.startsWith(".aegis-capability-probe-")
    );
    expect(stray).toEqual([]);
  }

  it("refuses the shared preflight on a symlinked root and leaves no probe artifact", () => {
    const link = substitute("probe-root");
    const before = inventory(victim);

    expect(() =>
      requireFilesystemCapabilities(link, "audit-append", [
        "lstat_dev_ino",
        "o_nofollow",
        "symlink_detection",
        "ownership_permission",
      ])
    ).toThrow(/not a directory when observed without following a link/);

    expectNoProbeArtifact();
    expect(inventory(victim)).toEqual(before);
  });

  it("refuses every production operation context on a symlinked root", () => {
    // Every production caller of requireFilesystemCapabilities, by the exact
    // operation context it passes. None may probe through a substituted root.
    const contexts = [
      "audit-append",
      "audit-snapshot",
      "audit-repair",
      "audit-provenance-read",
      "audit-quarantine-read",
      "workspace-create",
      "workspace-domain-create",
      "workspace-git-cleanup",
      "protected-cleanup",
      "output-domain-create",
      "output-execution-root-create",
      "output-scope",
      "atomic-persisted-state-publication",
      "atomic-persisted-state-parent-create",
      "exclusive-persisted-state-creation",
      "persisted-state-append",
      "persisted-state-read",
    ];
    const before = inventory(victim);
    for (const context of contexts) {
      const link = substitute(`root-${context}`);
      expect(() =>
        requireFilesystemCapabilities(link, context, ["lstat_dev_ino", "symlink_detection"])
      ).toThrow(/not a directory when observed without following a link/);
    }
    expectNoProbeArtifact();
    expect(inventory(victim)).toEqual(before);
  });

  it("the AuditLog append path refuses a symlinked audit directory without touching the victim", () => {
    substitute("audit");
    const before = inventory(victim);
    const logPath = join(lexical, "audit", "audit-log.jsonl");

    // The refusal may land at construction or at append; what may never happen
    // is a probe artifact or any other mutation inside the victim.
    expect(() => {
      const log = new AuditLog(logPath, SECRET);
      log.append("PLAN_CREATED", "exec_preauth", { goal: "g" });
    }).toThrow(/symlink/);

    expectNoProbeArtifact();
    expect(inventory(victim)).toEqual(before);
  });

  it("audit repair, provenance and quarantine reads refuse without touching the victim", () => {
    substitute("audit");
    const logPath = join(lexical, "audit", "audit-log.jsonl");
    const before = inventory(victim);

    expect(() => performRepair(logPath, SECRET, { operator: "op" })).toThrow();
    expect(() => inspectProvenance(logPath)).toThrow();
    expect(() => inspectRepairQuarantine(logPath)).toThrow();

    expectNoProbeArtifact();
    expect(inventory(victim)).toEqual(before);
  });

  it("persisted-state writes and reads refuse a symlinked parent without touching the victim", () => {
    substitute("state");
    const destination = join(lexical, "state", "spec.json");
    const before = inventory(victim);

    expect(() => atomicWriteFile(destination, "{}\n")).toThrow();
    expect(() => securePersistedAppend(destination, "{}\n")).toThrow();
    expect(() => securePersistedSnapshot(destination, "spec-state-read")).toThrow();

    expectNoProbeArtifact();
    expect(inventory(victim)).toEqual(before);
  });
});

describe("RA3x-D — a retained audit domain governs repair across substitution", () => {
  let dir: string;
  let auditDir: string;
  let foreign: string;
  let logPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-preauth-repair-"));
    auditDir = join(dir, "audit");
    foreign = join(dir, "foreign-audit");
    mkdirSync(auditDir, { recursive: true, mode: 0o700 });
    mkdirSync(foreign, { recursive: true, mode: 0o700 });
    logPath = join(auditDir, "audit-log.jsonl");
    const log = new AuditLog(logPath, SECRET);
    log.append("PLAN_CREATED", "exec_preauthrepair", { goal: "g" });
    log.append("NODE_STARTED", "exec_preauthrepair", { node_id: "n1" });
    // A foreign audit root with its own log, sitting in a separate directory.
    writeFileSync(join(foreign, "audit-log.jsonl"), readFileSync(logPath), { mode: 0o600 });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /**
   * Swap the real audit directory for the foreign root at the same pathname —
   * the substitution Review A landed exactly at `performRepair`'s entry check.
   */
  function substituteForeignRoot(): void {
    renameSync(auditDir, join(dir, "parked-real-audit"));
    renameSync(foreign, auditDir);
    foreign = auditDir;
  }

  it("refuses when the pathname is re-pointed at a foreign root after capture", () => {
    // Capture the authority domain the way AuditLog.repair does — before any
    // capability probe and before any content read — then substitute.
    const domain = captureAuditDomain(logPath);
    substituteForeignRoot();

    const before = inventory(foreign);
    expect(() =>
      performRepair(logPath, SECRET, { operator: "op", allowUnverified: true }, domain)
    ).toThrow(/audit domain root generation changed/);

    // The foreign root is byte-identical: no rewritten HMAC, no sidecar, no
    // quarantine directory.
    expect(inventory(foreign)).toEqual(before);
    expect(readdirSync(foreign)).toEqual(["audit-log.jsonl"]);
    expect(readdirSync(foreign)).not.toContain("quarantine");
    expect(
      readdirSync(foreign).some((entry) => entry.endsWith(".repair-provenance.jsonl"))
    ).toBe(false);
  });

  it("a retained snapshot that does not describe the log's own directory is refused", () => {
    // The retained snapshot is authority: it cannot be replayed for another
    // root, so a foreign domain can never license mutation of the foreign root.
    const foreignDomain = captureAuditDomain(join(foreign, "audit-log.jsonl"));
    const before = inventory(foreign);

    expect(() =>
      performRepair(logPath, SECRET, { operator: "op", allowUnverified: true }, foreignDomain)
    ).toThrow();

    expect(inventory(foreign)).toEqual(before);
    expect(readdirSync(foreign)).not.toContain("quarantine");
    expect(
      readdirSync(foreign).some((entry) => entry.endsWith(".repair-provenance.jsonl"))
    ).toBe(false);
  });

  it("AuditLog.repair still completes on a healthy log through the retained domain", () => {
    const log = new AuditLog(logPath, SECRET);
    expect(() => log.repair({ operator: "op" })).not.toThrow();
    // The foreign root is never a party to a repair of the real log.
    expect(readdirSync(foreign)).toEqual(["audit-log.jsonl"]);
  });

  it("a dangling audit leaf is a contradiction, never nothing-to-repair", () => {
    const danglingDir = join(dir, "dangling");
    mkdirSync(danglingDir, { recursive: true, mode: 0o700 });
    const dangling = join(danglingDir, "audit-log.jsonl");
    symlinkSync(join(dir, "does-not-exist"), dangling);

    // The distinguishing property: a typed refusal, never the `null` that
    // means "no log here, nothing to repair".
    let returned: unknown = "not-called";
    expect(() => {
      returned = performRepair(dangling, SECRET, { operator: "op" });
    }).toThrow(/is a symlink inside the output root|not a regular file/);
    expect(returned).toBe("not-called");
    expect(readdirSync(danglingDir)).toEqual(["audit-log.jsonl"]);
    expect(readdirSync(danglingDir)).not.toContain("quarantine");
  });

  it("a genuinely absent log is still distinguishable from a contradiction", () => {
    const emptyDir = join(dir, "empty-audit");
    mkdirSync(emptyDir, { recursive: true, mode: 0o700 });
    expect(performRepair(join(emptyDir, "audit-log.jsonl"), SECRET, { operator: "op" })).toBeNull();
  });

  it("a healthy retained domain still repairs normally", () => {
    const domain = captureAuditDomain(logPath);
    const result = performRepair(logPath, SECRET, { operator: "op" }, domain);
    // A healthy chain needs no re-signing, but the transaction must complete
    // through the retained-domain path rather than refuse.
    expect(result).not.toBeNull();
    expect(quarantineDirFor(logPath)).toContain("quarantine");
    expect(provenancePathFor(logPath)).toContain("repair-provenance");
  });
});
