/** Identity-bound, no-follow primitives for the audit filesystem domain. */
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readFileSync,
} from "fs";
import { basename, dirname, join, resolve } from "path";
import {
  assertContained,
  inspectAnchorChain,
  observeIdentity,
  sameObject,
  type AnchorChainInspection,
  type IdentitySnapshot,
} from "./output-paths.js";
import { requireFilesystemCapabilities } from "./platform-capability-enforcement.js";
import { writeFully } from "./atomic-file.js";

export class AuditAuthorityError extends Error {
  constructor(message: string, readonly path: string) {
    super(message);
    this.name = "AuditAuthorityError";
  }
}

export interface AuditDomainSnapshot {
  configuredRoot: string;
  physicalRoot: string;
  inspection: AnchorChainInspection;
}

export function identityFromFd(fd: number): IdentitySnapshot {
  const st = fstatSync(fd, { bigint: true });
  if (st.ino === 0n) {
    throw new AuditAuthorityError("audit descriptor reports unusable inode 0", `fd:${fd}`);
  }
  const type = st.isSymbolicLink()
    ? "symlink"
    : st.isDirectory()
      ? "dir"
      : st.isFile()
        ? "file"
        : "other";
  return {
    dev: st.dev,
    ino: st.ino,
    type,
    mode: Number(st.mode) & 0o7777,
    uid: Number(st.uid),
    gid: Number(st.gid),
  };
}

function compareChain(
  label: string,
  captured: { path: string; identity: IdentitySnapshot }[],
  current: { path: string; identity: IdentitySnapshot }[]
): void {
  if (captured.length !== current.length) {
    throw new AuditAuthorityError(`audit ${label} anchor chain length changed`, current.at(-1)?.path ?? label);
  }
  for (let index = 0; index < captured.length; index++) {
    const before = captured[index]!;
    const now = current[index]!;
    if (before.path !== now.path || before.identity.type !== now.identity.type ||
        !sameObject(before.identity, now.identity)) {
      throw new AuditAuthorityError(
        `audit ${label} anchor component changed: ${before.path}`,
        before.path
      );
    }
  }
}

export function captureAuditDomain(logPath: string): AuditDomainSnapshot {
  const configuredRoot = resolve(dirname(logPath));
  const inspection = inspectAnchorChain(configuredRoot);
  return { configuredRoot, physicalRoot: inspection.physicalRoot, inspection };
}

/** Revalidate the complete lexical and physical anchor chains without recapture. */
export function revalidateAuditDomain(snapshot: AuditDomainSnapshot): void {
  const current = inspectAnchorChain(snapshot.configuredRoot);
  if (current.physicalRoot !== snapshot.physicalRoot ||
      !sameObject(current.rootIdentity, snapshot.inspection.rootIdentity)) {
    throw new AuditAuthorityError("audit domain root generation changed", snapshot.configuredRoot);
  }
  compareChain("lexical", snapshot.inspection.lexicalComponents, current.lexicalComponents);
  compareChain("physical", snapshot.inspection.physicalComponents, current.physicalComponents);
}

/**
 * A retained domain snapshot is evidence bound to one directory, not ambient
 * authority. Accepting a caller's snapshot without proving it describes this
 * path's own directory would let a snapshot of an unrelated root silently
 * retarget every leaf this transaction touches.
 */
export function assertDomainDescribes(snapshot: AuditDomainSnapshot, path: string): void {
  const configuredRoot = resolve(dirname(path));
  if (snapshot.configuredRoot !== configuredRoot) {
    throw new AuditAuthorityError(
      `retained audit domain ${snapshot.configuredRoot} does not describe ${configuredRoot}`,
      path
    );
  }
}

export function physicalAuditLeaf(snapshot: AuditDomainSnapshot, path: string): string {
  const leaf = join(snapshot.physicalRoot, basename(path));
  assertContained(snapshot.physicalRoot, leaf);
  return leaf;
}

/** Check containment plus the exact expected no-follow leaf identity. */
export function assertAuditLeaf(
  snapshot: AuditDomainSnapshot,
  path: string,
  expected: IdentitySnapshot | null,
  label: string
): void {
  revalidateAuditDomain(snapshot);
  assertContained(snapshot.physicalRoot, path);
  const current = observeIdentity(path);
  if (expected === null) {
    if (current !== null) {
      throw new AuditAuthorityError(`${label} appeared or was substituted`, path);
    }
    return;
  }
  if (current === null || current.type === "symlink" || current.type !== expected.type ||
      !sameObject(current, expected)) {
    throw new AuditAuthorityError(`${label} identity changed`, path);
  }
}

export function openNoFollow(path: string, flags: number, mode = 0o600): number {
  if (typeof constants.O_NOFOLLOW !== "number" || constants.O_NOFOLLOW === 0) {
    throw new AuditAuthorityError("O_NOFOLLOW is unavailable for audit mutation", path);
  }
  return openSync(path, flags | constants.O_NOFOLLOW, mode);
}

export function assertDescriptorIdentity(fd: number, path: string, expected: IdentitySnapshot): void {
  const descriptor = identityFromFd(fd);
  const current = observeIdentity(path);
  if (descriptor.type !== "file" || current === null || current.type !== "file" ||
      !sameObject(descriptor, expected) || !sameObject(current, expected)) {
    throw new AuditAuthorityError("audit descriptor or leaf identity changed", path);
  }
}

/** Descriptor-safe append used by the production AuditLog writer. */
export function secureAuditAppend(
  path: string,
  data: string,
  capturedDomain?: AuditDomainSnapshot
): void {
  const domain = capturedDomain ?? captureAuditDomain(path);
  assertDomainDescribes(domain, path);
  requireFilesystemCapabilities(domain.physicalRoot, "audit-append", [
    "lstat_dev_ino", "o_nofollow", "symlink_detection", "cooperative_lockfile",
    "ownership_permission",
  ]);
  revalidateAuditDomain(domain);
  const leaf = physicalAuditLeaf(domain, path);
  const initial = observeIdentity(leaf);
  if (initial !== null && initial.type !== "file") {
    throw new AuditAuthorityError("audit log leaf is not a regular file", leaf);
  }

  assertAuditLeaf(domain, leaf, initial, "audit log");
  const fd = openNoFollow(
    leaf,
    constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT,
    0o600
  );
  try {
    const opened = identityFromFd(fd);
    if (opened.type !== "file" || (initial !== null && !sameObject(opened, initial))) {
      throw new AuditAuthorityError("audit append opened a different leaf", leaf);
    }
    assertAuditLeaf(domain, leaf, opened, "audit log");
    assertDescriptorIdentity(fd, leaf, opened);
    writeFully(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * A2: truncate the audit log to `keepLength` bytes through a no-follow,
 * identity-checked descriptor. The caller must hold the append lock. The
 * current bytes are re-read through the same descriptor and must equal
 * `expected` exactly, so only the snapshot the caller verified can be cut.
 */
export function secureAuditTruncate(
  path: string,
  expected: Buffer,
  keepLength: number,
  capturedDomain: AuditDomainSnapshot
): void {
  assertDomainDescribes(capturedDomain, path);
  requireFilesystemCapabilities(capturedDomain.physicalRoot, "audit-append", [
    "lstat_dev_ino", "o_nofollow", "symlink_detection", "cooperative_lockfile",
    "ownership_permission",
  ]);
  if (!Number.isInteger(keepLength) || keepLength < 0 || keepLength > expected.length) {
    throw new AuditAuthorityError("audit truncate length out of range", path);
  }
  revalidateAuditDomain(capturedDomain);
  const leaf = physicalAuditLeaf(capturedDomain, path);
  const initial = observeIdentity(leaf);
  if (initial === null || initial.type !== "file") {
    throw new AuditAuthorityError("audit truncate leaf is not a regular file", leaf);
  }
  assertAuditLeaf(capturedDomain, leaf, initial, "audit log");
  const fd = openNoFollow(leaf, constants.O_RDWR);
  try {
    assertDescriptorIdentity(fd, leaf, initial);
    const current = readFileSync(fd);
    if (!current.equals(expected)) {
      throw new AuditAuthorityError("audit log changed between verification and truncation", leaf);
    }
    assertAuditLeaf(capturedDomain, leaf, initial, "audit log");
    ftruncateSync(fd, keepLength);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Read one immutable, descriptor-bound audit snapshot without following leaf links. */
export function secureAuditSnapshot(path: string, capturedDomain?: AuditDomainSnapshot): Buffer {
  const domain = capturedDomain ?? captureAuditDomain(path);
  assertDomainDescribes(domain, path);
  requireFilesystemCapabilities(domain.physicalRoot, "audit-snapshot", [
    "lstat_dev_ino", "o_nofollow", "symlink_detection", "ownership_permission",
  ]);
  revalidateAuditDomain(domain);
  const leaf = physicalAuditLeaf(domain, path);
  const initial = observeIdentity(leaf);
  if (initial === null) return Buffer.alloc(0);
  if (initial.type !== "file") {
    throw new AuditAuthorityError("audit snapshot leaf is not a regular file", leaf);
  }
  assertAuditLeaf(domain, leaf, initial, "audit log snapshot");
  const fd = openNoFollow(leaf, constants.O_RDONLY);
  try {
    assertDescriptorIdentity(fd, leaf, initial);
    const bytes = readFileSync(fd);
    assertAuditLeaf(domain, leaf, initial, "audit log snapshot");
    assertDescriptorIdentity(fd, leaf, initial);
    return bytes;
  } finally {
    closeSync(fd);
  }
}
