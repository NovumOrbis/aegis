/** Identity-bound, no-follow append for persisted JSONL state. */
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  openSync,
  readFileSync,
  writeSync,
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
import { ensureProtectedParent } from "./atomic-file.js";

export class PersistedAppendError extends Error {
  constructor(message: string, readonly path: string) {
    super(message);
    this.name = "PersistedAppendError";
  }
}

export interface PersistedAppendHooks {
  /** Deterministic C19 scheduling seam; production callers omit it. */
  beforeMutation?: (path: string) => void;
}

/**
 * A persisted-state leaf is malformed, foreign, dangling, or otherwise
 * contradicts what authority state is expected to be there.
 *
 * This exists so a contradiction can never be reported as absence. `existsSync`
 * follows links, so a dangling symlink read as "nothing here"; a parse failure
 * collapsed to `null` for the same reason. Both then licensed an overwrite of
 * an object the caller had no claim to.
 */
export class PersistedStateContradictionError extends Error {
  constructor(message: string, readonly path: string) {
    super(message);
    this.name = "PersistedStateContradictionError";
  }
}

/** What is observably at a persisted-state leaf, contradictions kept distinct. */
export type PersistedLeafState =
  | { kind: "absent" }
  | { kind: "present"; identity: IdentitySnapshot }
  | { kind: "contradiction"; reason: string };

/**
 * Observe a persisted-state leaf no-follow, WITHOUT collapsing a symlink,
 * dangling, or non-file leaf into absence.
 *
 * Genuine absence stays `absent`; everything else is a named contradiction the
 * caller must fail closed on.
 */
export function inspectPersistedLeaf(path: string): PersistedLeafState {
  const configuredParent = resolve(dirname(path));
  if (observeIdentity(configuredParent) === null) return { kind: "absent" };
  const parent = inspectAnchorChain(configuredParent);
  const leaf = join(parent.physicalRoot, basename(path));
  const identity = observeIdentity(leaf);
  if (identity === null) return { kind: "absent" };
  if (identity.type !== "file") {
    return {
      kind: "contradiction",
      reason: `persisted state leaf ${leaf} is a ${identity.type}, not a regular file`,
    };
  }
  try {
    assertContained(parent.physicalRoot, leaf);
  } catch (err) {
    return { kind: "contradiction", reason: err instanceof Error ? err.message : String(err) };
  }
  return { kind: "present", identity };
}

/** Read one immutable persisted-state leaf without following its parent or leaf. */
export function securePersistedSnapshot(path: string, operation = "persisted-state-read"): Buffer | null {
  const configuredParent = resolve(dirname(path));
  const parent = inspectAnchorChain(configuredParent);
  const leaf = join(parent.physicalRoot, basename(path));
  assertContained(parent.physicalRoot, leaf);
  const initial = observeIdentity(leaf);
  if (initial === null) return null;
  if (initial.type !== "file") {
    throw new PersistedAppendError(`persisted state leaf ${leaf} is a ${initial.type}`, leaf);
  }
  requireFilesystemCapabilities(parent.physicalRoot, operation, [
    "lstat_dev_ino", "o_nofollow", "symlink_detection", "ownership_permission",
  ]);
  revalidateParent(parent);
  if (typeof constants.O_NOFOLLOW !== "number") {
    throw new PersistedAppendError("O_NOFOLLOW unavailable for persisted-state read", leaf);
  }
  const fd = openSync(leaf, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.ino === 0n ||
        opened.dev !== initial.dev || opened.ino !== initial.ino) {
      throw new PersistedAppendError(`persisted-state read opened a different leaf ${leaf}`, leaf);
    }
    const bytes = readFileSync(fd);
    revalidateParent(parent);
    const current = observeIdentity(leaf);
    if (current === null || current.type !== "file" || !sameObject(current, initial)) {
      throw new PersistedAppendError(`persisted-state leaf changed during read ${leaf}`, leaf);
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function compareChain(
  captured: { path: string; identity: IdentitySnapshot }[],
  current: { path: string; identity: IdentitySnapshot }[],
  label: string
): void {
  if (captured.length !== current.length) {
    throw new PersistedAppendError(`${label} parent chain length changed`, captured.at(-1)?.path ?? label);
  }
  for (let index = 0; index < captured.length; index++) {
    const before = captured[index]!;
    const now = current[index]!;
    if (before.path !== now.path || before.identity.type !== now.identity.type ||
        !sameObject(before.identity, now.identity)) {
      throw new PersistedAppendError(`${label} parent chain changed at ${before.path}`, before.path);
    }
  }
}

function revalidateParent(captured: AnchorChainInspection): void {
  const current = inspectAnchorChain(captured.configuredRoot);
  if (current.physicalRoot !== captured.physicalRoot ||
      !sameObject(current.rootIdentity, captured.rootIdentity)) {
    throw new PersistedAppendError("persisted append parent generation changed", captured.configuredRoot);
  }
  compareChain(captured.lexicalComponents, current.lexicalComponents, "lexical");
  compareChain(captured.physicalComponents, current.physicalComponents, "physical");
}

/** Append exactly once, refusing link, leaf, or parent substitution. */
export function securePersistedAppend(
  path: string,
  data: string | Buffer,
  mode = 0o600,
  hooks: PersistedAppendHooks = {}
): void {
  ensureProtectedParent(path, "persisted-state-append-parent-create");
  const configuredParent = resolve(dirname(path));
  const parent = inspectAnchorChain(configuredParent);
  const leaf = join(parent.physicalRoot, basename(path));
  assertContained(parent.physicalRoot, leaf);
  const initial = observeIdentity(leaf);
  if (initial !== null && initial.type !== "file") {
    throw new PersistedAppendError(`persisted append leaf ${leaf} is a ${initial.type}`, leaf);
  }

  requireFilesystemCapabilities(parent.physicalRoot, "persisted-state-append", [
    "lstat_dev_ino", "o_nofollow", "o_excl", "symlink_detection", "ownership_permission",
  ]);
  revalidateParent(parent);
  hooks.beforeMutation?.(leaf);

  // Mutation checkpoint: no parent recapture and no adoption of a replacement
  // leaf. If the leaf was absent, O_EXCL makes a racing appearance a refusal.
  revalidateParent(parent);
  const current = observeIdentity(leaf);
  if (initial === null ? current !== null : current === null || current.type !== "file" || !sameObject(current, initial)) {
    throw new PersistedAppendError(`persisted append leaf ${leaf} changed before mutation`, leaf);
  }
  if (typeof constants.O_NOFOLLOW !== "number") {
    throw new PersistedAppendError("O_NOFOLLOW unavailable for persisted append", leaf);
  }
  const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW |
    (initial === null ? constants.O_CREAT | constants.O_EXCL : 0);
  let fd: number;
  try {
    fd = openSync(leaf, flags, mode);
  } catch (err) {
    throw new PersistedAppendError(
      `persisted append no-follow open refused ${leaf}: ${(err as NodeJS.ErrnoException).code ?? String(err)}`,
      leaf
    );
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.ino === 0n ||
        (initial !== null && (opened.dev !== initial.dev || opened.ino !== initial.ino))) {
      throw new PersistedAppendError(`persisted append opened a different leaf ${leaf}`, leaf);
    }
    const openedIdentity = observeIdentity(leaf);
    if (openedIdentity === null || openedIdentity.type !== "file" ||
        openedIdentity.dev !== opened.dev || openedIdentity.ino !== opened.ino) {
      throw new PersistedAppendError(`persisted append descriptor/path identity differs at ${leaf}`, leaf);
    }
    revalidateParent(parent);
    writeSync(fd, typeof data === "string" ? Buffer.from(data, "utf8") : data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
