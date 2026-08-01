/**
 * Platform capability probe and record (ADR-004 Rev 6 §7, C14, C20).
 *
 * §7 is the ONLY definition of "where supported" and "where available" in the
 * ADR. For every primitive or observable it names a supported behavior, an
 * unsupported behavior, a fail-closed requirement, and required evidence.
 *
 * The governing rule is **no silent degradation**: a missing capability never
 * quietly weakens a checkpoint. Either the checkpoint's required observations
 * are met with supported observables, or the operation fails closed NAMING the
 * missing capability. This module is what makes that nameable — it probes each
 * §7 row once per root and produces the capability record C20 requires.
 *
 * `assertCapability` is the fail-closed gate: callers state which capability
 * their checkpoint depends on, and a missing one raises an error identifying
 * the primitive rather than falling back to a weaker check.
 */

import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { join } from "path";
import { randomBytes } from "crypto";

/** The §7 matrix rows, as machine-checkable names. */
export type CapabilityName =
  | "lstat_dev_ino"
  | "o_nofollow"
  | "o_directory"
  | "o_excl"
  | "symlink_detection"
  | "atomic_same_dir_rename"
  | "cooperative_lockfile"
  | "ownership_permission";

export interface CapabilityProbe {
  name: CapabilityName;
  supported: boolean;
  /** Why it is unsupported, when it is. */
  detail?: string;
}

export interface CapabilityRecord {
  platform: NodeJS.Platform;
  nodeVersion: string;
  /** The root the probe ran against — capabilities are per-filesystem. */
  root: string;
  probedAt: string;
  capabilities: CapabilityProbe[];
}

/** Raised when a required §7 primitive or observable is unavailable (C14). */
export class MissingCapabilityError extends Error {
  constructor(readonly capability: CapabilityName, context: string, detail?: string) {
    super(
      `Aegis: required capability "${capability}" is unavailable at ${context}` +
        (detail ? ` (${detail})` : "") +
        " — refusing to continue with a weaker check"
    );
    this.name = "MissingCapabilityError";
  }
}

/**
 * Probe every §7 row against one root.
 *
 * Probes are real operations on a scratch directory inside the root, because
 * capabilities are properties of the FILESYSTEM, not of the platform: the same
 * Node build sees different answers on different mounts.
 */
export function probeCapabilities(root: string): CapabilityRecord {
  const scratch = join(root, `.aegis-capability-probe-${randomBytes(6).toString("hex")}`);
  const capabilities: CapabilityProbe[] = [];

  const record = (name: CapabilityName, fn: () => string | null): void => {
    try {
      const detail = fn();
      capabilities.push(detail === null ? { name, supported: true } : { name, supported: false, detail });
    } catch (err) {
      capabilities.push({
        name,
        supported: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  };

  try {
    mkdirSync(scratch, { recursive: true, mode: 0o700 });
    const file = join(scratch, "probe");
    writeFileSync(file, "x", { encoding: "utf8", mode: 0o600 });

    record("lstat_dev_ino", () => {
      const st = lstatSync(file, { bigint: true });
      // An absent or zero inode means identity comparison is meaningless here.
      if (typeof st.ino !== "bigint" || typeof st.dev !== "bigint") return "dev/ino not reported";
      if (st.ino === 0n) return "filesystem reports ino 0 (unstable identity)";
      return null;
    });

    record("symlink_detection", () => {
      const link = join(scratch, "link");
      try {
        symlinkSync(file, link);
      } catch (err) {
        return `symlink creation unavailable: ${(err as Error).message}`;
      }
      const st = lstatSync(link);
      unlinkSync(link);
      return st.isSymbolicLink() ? null : "lstat does not report link status";
    });

    record("o_nofollow", () => {
      if (typeof constants.O_NOFOLLOW !== "number") return "O_NOFOLLOW constant unavailable";
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      closeSync(fd);
      return null;
    });

    record("o_directory", () => {
      if (typeof constants.O_DIRECTORY !== "number") {
        // Not fatal by itself: §7 permits proving directory type via lstat at
        // the same checkpoint. Reported so the record is truthful.
        return "O_DIRECTORY constant unavailable (lstat type check required)";
      }
      const fd = openSync(scratch, constants.O_RDONLY | constants.O_DIRECTORY);
      closeSync(fd);
      return null;
    });

    record("o_excl", () => {
      const p = join(scratch, "excl");
      const fd = openSync(p, "wx", 0o600);
      closeSync(fd);
      try {
        const again = openSync(p, "wx", 0o600);
        closeSync(again);
        return "O_EXCL did not refuse an existing path";
      } catch {
        return null; // refused, as required
      }
    });

    record("atomic_same_dir_rename", () => {
      const from = join(scratch, "from");
      const to = join(scratch, "to");
      writeFileSync(from, "y", { encoding: "utf8", mode: 0o600 });
      renameSync(from, to);
      return statSync(to).isFile() ? null : "same-directory rename did not publish";
    });

    record("cooperative_lockfile", () => {
      const p = join(scratch, "lock");
      const fd = openSync(p, "wx", 0o600);
      closeSync(fd);
      try {
        const again = openSync(p, "wx", 0o600);
        closeSync(again);
        return "exclusive lock creation did not refuse a held lock";
      } catch {
        return null;
      }
    });

    record("ownership_permission", () => {
      const st = lstatSync(file);
      if (typeof st.uid !== "number" || typeof st.mode !== "number") {
        return "st_uid/st_mode not meaningful on this platform";
      }
      return null;
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  return {
    platform: process.platform,
    nodeVersion: process.version,
    root,
    probedAt: new Date().toISOString(),
    capabilities,
  };
}

/** Look one capability up in a record. */
export function capability(record: CapabilityRecord, name: CapabilityName): CapabilityProbe {
  return record.capabilities.find(c => c.name === name) ?? {
    name,
    supported: false,
    detail: "not probed",
  };
}

/**
 * Fail closed when a checkpoint's required capability is unavailable (C14).
 *
 * This is the only sanctioned response to a missing primitive: there is no
 * "degrade to name-only identity", no "plain open fallback", no
 * "copy-then-delete instead of rename".
 */
export function assertCapability(
  record: CapabilityRecord,
  name: CapabilityName,
  context: string
): void {
  const probe = capability(record, name);
  if (!probe.supported) {
    throw new MissingCapabilityError(name, context, probe.detail);
  }
}

/** Human-readable capability record for the C20 evidence artifact. */
export function formatCapabilityRecord(record: CapabilityRecord): string {
  const rows = record.capabilities
    .map(c => `| \`${c.name}\` | ${c.supported ? "supported" : "**UNSUPPORTED**"} | ${c.detail ?? "—"} |`)
    .join("\n");
  return [
    `# Platform capability record (ADR-004 §7, C20)`,
    ``,
    `- platform: \`${record.platform}\``,
    `- node: \`${record.nodeVersion}\``,
    `- root: \`${record.root}\``,
    `- probed: ${record.probedAt}`,
    ``,
    `| Primitive / observable | Status | Detail |`,
    `|---|---|---|`,
    rows,
  ].join("\n");
}
