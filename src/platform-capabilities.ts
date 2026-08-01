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
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { resolve, join } from "path";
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
  /** Exact filesystem object to which this record is bound. */
  rootIdentity: { dev: string; ino: string; type: "dir" } | null;
  /** Protected operation class for which the record was established. */
  operationContext: string;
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
export function probeCapabilities(root: string, operationContext = "capability-record"): CapabilityRecord {
  const physicalRoot = realpathSync(resolve(root));
  const initialRoot = lstatSync(physicalRoot, { bigint: true });
  if (!initialRoot.isDirectory()) {
    throw new Error(`Aegis: capability root ${physicalRoot} is not a directory`);
  }
  const rootIdentity = initialRoot.ino === 0n
    ? null
    : { dev: String(initialRoot.dev), ino: String(initialRoot.ino), type: "dir" as const };
  const scratch = join(physicalRoot, `.aegis-capability-probe-${randomBytes(12).toString("hex")}`);
  const capabilities: CapabilityProbe[] = [];
  type ProbeIdentity = { dev: bigint; ino: bigint; type: "file" | "dir" | "symlink" | "other" };
  const tracked = new Map<string, ProbeIdentity>();
  let scratchIdentity: ProbeIdentity | null = null;

  const identity = (path: string): ProbeIdentity => {
    const st = lstatSync(path, { bigint: true });
    if (st.ino === 0n) throw new Error(`unusable inode 0 at ${path}`);
    return {
      dev: st.dev,
      ino: st.ino,
      type: st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "dir" : st.isFile() ? "file" : "other",
    };
  };
  const same = (left: ProbeIdentity, right: ProbeIdentity): boolean =>
    left.ino !== 0n && right.ino !== 0n && left.dev === right.dev && left.ino === right.ino &&
    left.type === right.type;
  const checkpointRoot = (): void => {
    const now = identity(physicalRoot);
    if (!now.type || now.type !== "dir" || rootIdentity === null ||
        String(now.dev) !== rootIdentity.dev || String(now.ino) !== rootIdentity.ino) {
      throw new Error(`capability root ${physicalRoot} changed during probe mutation`);
    }
  };
  const checkpointScratch = (): void => {
    checkpointRoot();
    if (scratchIdentity === null || !same(identity(scratch), scratchIdentity)) {
      throw new Error(`capability scratch ${scratch} changed during probing`);
    }
  };
  const track = (path: string): void => { tracked.set(path, identity(path)); };
  const unlinkTracked = (path: string): void => {
    checkpointScratch();
    const expected = tracked.get(path);
    if (!expected || !same(identity(path), expected)) {
      throw new Error(`capability probe object ${path} changed before unlink`);
    }
    unlinkSync(path);
    tracked.delete(path);
  };
  const renameTracked = (from: string, to: string): void => {
    checkpointScratch();
    const expected = tracked.get(from);
    if (!expected || !same(identity(from), expected)) {
      throw new Error(`capability probe object ${from} changed before rename`);
    }
    try {
      lstatSync(to);
      throw new Error(`capability rename destination ${to} unexpectedly exists`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    renameSync(from, to);
    tracked.delete(from);
    track(to);
  };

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
    checkpointRoot();
    mkdirSync(scratch, { recursive: false, mode: 0o700 });
    scratchIdentity = identity(scratch);
    const file = join(scratch, "probe");
    checkpointScratch();
    writeFileSync(file, "x", { encoding: "utf8", mode: 0o600, flag: "wx" });
    track(file);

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
        checkpointScratch();
        symlinkSync(file, link);
        track(link);
      } catch (err) {
        return `symlink creation unavailable: ${(err as Error).message}`;
      }
      const st = lstatSync(link);
      unlinkTracked(link);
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
      checkpointScratch();
      const fd = openSync(p, "wx", 0o600);
      closeSync(fd);
      track(p);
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
      checkpointScratch();
      writeFileSync(from, "y", { encoding: "utf8", mode: 0o600, flag: "wx" });
      track(from);
      renameTracked(from, to);
      return identity(to).type === "file" ? null : "same-directory rename did not publish";
    });

    record("cooperative_lockfile", () => {
      const p = join(scratch, "lock");
      checkpointScratch();
      const fd = openSync(p, "wx", 0o600);
      closeSync(fd);
      track(p);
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
    // The probe is itself a production mutation. Remove only exact objects we
    // created, with an identity checkpoint before every unlink; never run an
    // opaque recursive cleanup over a possibly substituted scratch path.
    if (scratchIdentity !== null) {
      for (const path of [...tracked.keys()].reverse()) unlinkTracked(path);
      checkpointScratch();
      if (readdirSync(scratch).length !== 0) {
        throw new Error(`capability scratch ${scratch} contains an unowned object; retaining it`);
      }
      rmdirSync(scratch);
      scratchIdentity = null;
    }
  }

  const finalRoot = lstatSync(physicalRoot, { bigint: true });
  if (!finalRoot.isDirectory() || finalRoot.ino === 0n || rootIdentity === null ||
      String(finalRoot.dev) !== rootIdentity.dev || String(finalRoot.ino) !== rootIdentity.ino) {
    throw new Error(`Aegis: capability root ${physicalRoot} changed during probing`);
  }

  return {
    platform: process.platform,
    nodeVersion: process.version,
    root: physicalRoot,
    rootIdentity,
    operationContext,
    probedAt: new Date().toISOString(),
    capabilities,
  };
}

/**
 * Prove that a record still describes this platform, operation class and exact
 * filesystem root. A record is evidence, not ambient authority: it cannot be
 * replayed for a different mount or operation.
 */
export function assertCapabilityRecordBinding(
  record: CapabilityRecord,
  root: string,
  operationContext: string
): void {
  const physicalRoot = realpathSync(resolve(root));
  if (record.platform !== process.platform || record.root !== physicalRoot ||
      record.operationContext !== operationContext || record.rootIdentity === null) {
    throw new MissingCapabilityError(
      "lstat_dev_ino",
      operationContext,
      "capability record is foreign, unbound, or lacks a stable root identity"
    );
  }
  const now = lstatSync(physicalRoot, { bigint: true });
  if (!now.isDirectory() || now.ino === 0n || String(now.dev) !== record.rootIdentity.dev ||
      String(now.ino) !== record.rootIdentity.ino) {
    throw new MissingCapabilityError(
      "lstat_dev_ino",
      operationContext,
      "capability root identity changed or is unusable"
    );
  }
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
    `- root identity: \`dev=${record.rootIdentity?.dev ?? "unavailable"} ino=${record.rootIdentity?.ino ?? "unavailable"}\``,
    `- operation context: \`${record.operationContext}\``,
    `- probed: ${record.probedAt}`,
    ``,
    `| Primitive / observable | Status | Detail |`,
    `|---|---|---|`,
    rows,
  ].join("\n");
}
