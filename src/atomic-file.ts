/**
 * Atomic, identity-bound persisted-state primitives (Security work F).
 *
 * Every S1 state writer — spec state, checkpoints, policy decisions — was a
 * plain `writeFileSync` over the live path. That has three failure modes the
 * ADR-004 controls forbid:
 *
 *  - **Not atomic** (C10): a crash mid-write leaves a truncated file that the
 *    next reader parses as malformed state, or worse, as partially valid.
 *  - **No exclusive creation** (C9): "create if new" and "overwrite if
 *    present" are indistinguishable, so a foreign object at the destination is
 *    silently overwritten.
 *  - **No no-follow check** (C2): a symlink at the destination redirects the
 *    write outside the intended directory.
 *
 * `atomicWriteFile` publishes through a same-directory temp file and a
 * `rename`, which is atomic on the platforms in the §7 matrix. `exclusiveCreateFile`
 * uses `O_EXCL` semantics. `assertNoSymlink` refuses to write through a link.
 *
 * Per ADR-004 §5, none of this is a boundary against a same-UID actor who wins
 * the residual race window; it makes every *detectable* contradiction fail
 * closed and every partial write impossible.
 */

import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  mkdirSync,
  lstatSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "fs";
import { basename, dirname, join, resolve } from "path";
import { randomBytes } from "crypto";
import { requireFilesystemCapabilities } from "./platform-capability-enforcement.js";
import {
  assertContained,
  inspectAnchorChain,
  observeIdentity,
  sameObject,
  type AnchorChainInspection,
  type IdentitySnapshot,
} from "./output-paths.js";

/** Thrown when a destination fails its pre-write identity checks. */
export class UnsafeDestinationError extends Error {
  constructor(message: string, readonly path: string) {
    super(message);
    this.name = "UnsafeDestinationError";
  }
}

export interface AtomicWriteHooks {
  /** Deterministic fault-injection seam; production callers omit it. */
  beforePublish?: (path: string) => void;
}

/**
 * The exact prior state a caller proved before it decided to publish.
 *
 * `absent` means the caller observed nothing at the destination; `replace`
 * names the exact object it intends to supersede.
 */
export type AtomicWritePriorState =
  | { kind: "absent" }
  | { kind: "replace"; identity: IdentitySnapshot };

export interface AtomicWriteOptions extends AtomicWriteHooks {
  /**
   * Required whenever anything already exists at the destination. Publication
   * is atomic replacement of whatever is there, so without a captured prior
   * identity a writer can silently overwrite a malformed, foreign, or simply
   * unrelated record it has no claim to — exactly what happened when a loader
   * collapsed such a record into "absent".
   */
  priorState?: AtomicWritePriorState;
}

/**
 * Refuse to operate on a path whose final component is a symlink.
 *
 * Checked with `lstat` so the link itself is inspected rather than followed
 * (C2). A missing path is fine — that is the create case. Any other stat
 * failure fails closed rather than being treated as "absent" (C14).
 */
export function assertNoSymlink(path: string): void {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) {
      throw new UnsafeDestinationError(
        `refusing to write through a symlink at ${path}`,
        path
      );
    }
  } catch (err) {
    if (err instanceof UnsafeDestinationError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return; // absent destination is the create case
    throw new UnsafeDestinationError(
      `cannot determine link status of ${path}: ${code ?? String(err)}`,
      path
    );
  }
}

function compareParentChain(captured: AnchorChainInspection, current: AnchorChainInspection): void {
  if (captured.physicalRoot !== current.physicalRoot ||
      !sameObject(captured.rootIdentity, current.rootIdentity)) {
    throw new UnsafeDestinationError("persisted-state parent generation changed", captured.configuredRoot);
  }
  for (const [label, before, now] of [
    ["lexical", captured.lexicalComponents, current.lexicalComponents],
    ["physical", captured.physicalComponents, current.physicalComponents],
  ] as const) {
    if (before.length !== now.length) {
      throw new UnsafeDestinationError(`${label} persisted-state parent chain changed`, captured.configuredRoot);
    }
    for (let index = 0; index < before.length; index++) {
      if (before[index]!.path !== now[index]!.path ||
          before[index]!.identity.type !== now[index]!.identity.type ||
          !sameObject(before[index]!.identity, now[index]!.identity)) {
        throw new UnsafeDestinationError(
          `${label} persisted-state parent component changed at ${before[index]!.path}`,
          before[index]!.path
        );
      }
    }
  }
}

function revalidateParent(captured: AnchorChainInspection): void {
  compareParentChain(captured, inspectAnchorChain(captured.configuredRoot));
}

/**
 * Create missing parent components one at a time under a captured, revalidated
 * anchor chain. No recursive mkdir is permitted to traverse an unchecked link.
 */
export function ensureProtectedParent(path: string, operation: string): AnchorChainInspection {
  const target = resolve(dirname(path));
  const missing: string[] = [];
  let current = target;
  for (;;) {
    const identity = observeIdentity(current);
    if (identity !== null) break;
    missing.unshift(current);
    const parent = dirname(current);
    if (parent === current) throw new UnsafeDestinationError("no existing persisted-state anchor", target);
    current = parent;
  }
  let inspection = inspectAnchorChain(current);
  for (const next of missing) {
    requireFilesystemCapabilities(inspection.physicalRoot, operation, [
      "lstat_dev_ino", "o_excl", "symlink_detection", "ownership_permission",
    ]);
    revalidateParent(inspection);
    try {
      mkdirSync(next, { recursive: false, mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    inspection = inspectAnchorChain(next);
  }
  return inspection.configuredRoot === target ? inspection : inspectAnchorChain(target);
}

function descriptorIdentity(fd: number, path: string): IdentitySnapshot {
  const st = fstatSync(fd, { bigint: true });
  if (!st.isFile() || st.ino === 0n) {
    throw new UnsafeDestinationError("persisted-state descriptor has no usable file identity", path);
  }
  return {
    dev: st.dev,
    ino: st.ino,
    type: "file",
    mode: Number(st.mode) & 0o7777,
    uid: Number(st.uid),
    gid: Number(st.gid),
  };
}

/**
 * Zero-overwrite authority (C9): publication may only replace an object the
 * caller captured, or create one where the caller proved nothing was.
 *
 * Publishing by atomic rename is unconditional at the filesystem level, so this
 * is the only place the distinction between "new state" and "overwrite existing
 * state" can be enforced.
 */
function assertPriorStateAuthorizes(
  leaf: string,
  initial: IdentitySnapshot | null,
  prior: AtomicWritePriorState | undefined
): void {
  if (prior === undefined) {
    if (initial !== null) {
      throw new UnsafeDestinationError(
        `refusing to replace existing persisted state at ${leaf}: ` +
          `the caller captured no prior identity for it`,
        leaf
      );
    }
    return;
  }
  if (prior.kind === "absent") {
    if (initial !== null) {
      throw new UnsafeDestinationError(
        `persisted state appeared at ${leaf} after the caller proved it absent`,
        leaf
      );
    }
    return;
  }
  if (initial === null) {
    throw new UnsafeDestinationError(
      `persisted state at ${leaf} vanished after the caller captured it`,
      leaf
    );
  }
  if (initial.type !== "file" || !sameObject(initial, prior.identity)) {
    throw new UnsafeDestinationError(
      `persisted-state destination ${leaf} is not the object the caller captured`,
      leaf
    );
  }
}

function assertLeaf(path: string, expected: IdentitySnapshot | null, label: string): void {
  const current = observeIdentity(path);
  if (expected === null ? current !== null :
      current === null || current.type !== "file" || !sameObject(current, expected)) {
    throw new UnsafeDestinationError(`${label} identity changed`, path);
  }
}

/**
 * Write every byte of `data` or throw. `writeSync` may return a short count on
 * a regular file (disk full, quota) without throwing; ignoring it would let a
 * caller fsync, publish, or report a truncated record as complete.
 */
export function writeFully(fd: number, data: string | Buffer): void {
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset);
    if (!(written > 0)) throw new Error(`short write: ${offset} of ${bytes.length} bytes written`);
    offset += written;
  }
}

/**
 * Write `data` to `path` atomically: a fresh same-directory temp file, fsync'd
 * for durability, then renamed over the destination (C10).
 *
 * A reader therefore sees either the previous complete contents or the new
 * complete contents — never a partial file.
 */
export function atomicWriteFile(
  path: string,
  data: string | Buffer,
  mode = 0o600,
  hooks: AtomicWriteOptions = {}
): void {
  const parent = ensureProtectedParent(path, "atomic-persisted-state-parent-create");
  const leaf = join(parent.physicalRoot, basename(path));
  const initial = observeIdentity(leaf);
  if (initial !== null && initial.type !== "file") {
    throw new UnsafeDestinationError(`refusing non-file persisted-state destination ${leaf}`, leaf);
  }
  assertPriorStateAuthorizes(leaf, initial, hooks.priorState);
  assertContained(parent.physicalRoot, leaf);
  requireFilesystemCapabilities(parent.physicalRoot, "atomic-persisted-state-publication", [
    "lstat_dev_ino",
    "o_nofollow",
    "o_excl",
    "symlink_detection",
    "atomic_same_dir_rename",
    "ownership_permission",
  ]);
  revalidateParent(parent);
  assertLeaf(leaf, initial, "persisted-state destination");
  const tmp = join(parent.physicalRoot, `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(
    tmp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    mode
  );
  const tempIdentity = descriptorIdentity(fd, tmp);
  try {
    revalidateParent(parent);
    assertLeaf(tmp, tempIdentity, "persisted-state temporary");
    assertLeaf(leaf, initial, "persisted-state destination");
    writeFully(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    hooks.beforePublish?.(leaf);
    revalidateParent(parent);
    assertLeaf(tmp, tempIdentity, "persisted-state temporary");
    assertLeaf(leaf, initial, "persisted-state destination");
    renameSync(tmp, leaf);
    revalidateParent(parent);
    assertLeaf(leaf, tempIdentity, "published persisted state");
  } catch (err) {
    try {
      revalidateParent(parent);
      assertLeaf(tmp, tempIdentity, "persisted-state temporary");
      unlinkSync(tmp);
    } catch { /* retain contradictory forensic state */ }
    throw err;
  }
}

/**
 * Create `path` exclusively (C9). Fails with EEXIST if anything is already
 * there, so "new state" and "overwrite existing state" stay distinguishable
 * and a foreign object is never silently replaced.
 */
export function exclusiveCreateFile(path: string, data: string | Buffer, mode = 0o600): void {
  const parent = ensureProtectedParent(path, "exclusive-persisted-state-parent-create");
  const leaf = join(parent.physicalRoot, basename(path));
  assertLeaf(leaf, null, "exclusive persisted-state destination");
  assertContained(parent.physicalRoot, leaf);
  requireFilesystemCapabilities(parent.physicalRoot, "exclusive-persisted-state-creation", [
    "lstat_dev_ino",
    "o_nofollow",
    "o_excl",
    "symlink_detection",
    "ownership_permission",
  ]);
  revalidateParent(parent);
  assertLeaf(leaf, null, "exclusive persisted-state destination");
  const fd = openSync(
    leaf,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    mode
  );
  const created = descriptorIdentity(fd, leaf);
  try {
    revalidateParent(parent);
    assertLeaf(leaf, created, "exclusive persisted-state destination");
    writeFully(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
