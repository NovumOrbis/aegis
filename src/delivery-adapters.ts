/**
 * Aegis delivery filesystem helpers.
 *
 * The path guards and protected writer (safePath, safeWriteFile, isWithin,
 * lstatIfPresent) and the cooperative delivery lock are shared with the
 * workspace layer (worktree-manager). The former git/file/callback `deliver()`
 * adapters had no production caller and were removed.
 */

import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "fs";
import { dirname, isAbsolute, resolve } from "path";

/**
 * Resolve `fileName` against `baseDir` and reject the result unless it stays
 * inside `baseDir` — blocks `..` segments, absolute paths, and symlink-style
 * escapes regardless of how the path string is spelled (SEC-3). Exported so the
 * workspace layer (worktree-manager) reuses the exact same guard for files
 * written inside an isolated workspace.
 */
export function safePath(baseDir: string, fileName: string): string {
  if (!fileName || fileName.trim().length === 0) {
    throw new Error("Path traversal detected: empty filename");
  }
  if (isAbsolute(fileName)) {
    throw new Error(`Path traversal detected: ${fileName}`);
  }
  // Reject `..` as a PATH SEGMENT rather than as a substring, so a legitimate
  // name like `notes..draft.txt` is allowed while every real traversal is not.
  const segments = fileName.split(/[/\\]/);
  if (segments.some(seg => seg === ".." || seg === "." || seg.length === 0)) {
    throw new Error(`Path traversal detected: ${fileName}`);
  }
  const base = resolve(baseDir);
  const full = resolve(base, fileName);
  if (full !== base && !full.startsWith(base + "/")) {
    throw new Error(`Path traversal detected: ${fileName}`);
  }

  // Physical gate (U011): a lexical check proves only that the STRING sits
  // under the base. Every component below the base is inspected no-follow, so
  // a symlink — including a dangling one — is refused rather than followed.
  assertNoSymlinkComponents(base, full);
  return full;
}

/** `lstat` without throwing on absence. Any other error propagates (C14). */
export function lstatIfPresent(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(
      `cannot determine link status of ${path}: ${(err as NodeJS.ErrnoException).code ?? String(err)}`
    );
  }
}

/** True when `candidate` resolves physically inside `base`. */
export function isWithin(base: string, candidate: string): boolean {
  const absBase = resolve(base);
  const absCandidate = resolve(candidate);
  if (absCandidate !== absBase && !absCandidate.startsWith(absBase + "/")) return false;
  // A symlink anywhere below the base can redirect out of it, so physical
  // containment requires the whole descendant chain to be link-free.
  try {
    assertNoSymlinkComponents(absBase, absCandidate);
    return true;
  } catch {
    return false;
  }
}

/**
 * Refuse a symlink, reparse point, or non-directory parent at any component
 * strictly below `base` (U011; ADR-004 C2, C3).
 */
function assertNoSymlinkComponents(base: string, full: string): void {
  const below = full.slice(base.length).split("/").filter(Boolean);
  let cursor = base;
  for (let i = 0; i < below.length; i++) {
    cursor = resolve(cursor, below[i]!);
    const st = lstatIfPresent(cursor);
    if (st === null) return; // not created yet; nothing below it exists either
    if (st.isSymbolicLink()) {
      throw new Error(`Path traversal detected: symlink component at ${cursor}`);
    }
    const isLeaf = i === below.length - 1;
    if (!isLeaf && !st.isDirectory()) {
      throw new Error(`Path traversal detected: non-directory parent at ${cursor}`);
    }
  }
}

/** Cooperative per-root delivery lock (C12, B2-002). Hygiene, never a boundary. */
export const DELIVERY_LOCK_NAME = ".aegis-delivery.lock";

/**
 * Acquire the cooperative lock for one delivery root (C12).
 *
 * Per ADR-004 §5.3 statement 2 this is explicitly NOT a security boundary: a
 * malicious process simply does not participate. It coordinates concurrent
 * cooperating Aegis deliveries into the same root, which is what B2-002 asks
 * for, and nothing more.
 */
export function acquireDeliveryLock(rootDir: string): () => void {
  if (!existsSync(rootDir)) mkdirSync(rootDir, { recursive: true, mode: 0o700 });
  const lockPath = resolve(rootDir, DELIVERY_LOCK_NAME);
  const fd = openSync(lockPath, "wx", 0o600); // O_EXCL (C9)
  try {
    writeSync(fd, Buffer.from(`${process.pid}\n`, "utf8"));
  } finally {
    closeSync(fd);
  }
  return () => {
    try {
      unlinkSync(lockPath);
    } catch {
      /* already released */
    }
  };
}

/**
 * Write `content` to `fileName` under `baseDir` without ever following a link
 * at the leaf (U012; ADR-004 C2, C14).
 *
 * `writeFileSync` resolves the pathname and follows a symlink at the
 * destination, so a planted link redirects the write outside the workspace
 * even after `safePath` approved the string. This opens the leaf with
 * `O_NOFOLLOW`, which fails with ELOOP instead.
 *
 * `O_NOFOLLOW` is required, not preferred: when the platform does not provide
 * it the operation fails deterministically rather than falling back to a plain
 * open (C14 — no silent degradation).
 */
export function safeWriteFile(baseDir: string, fileName: string, content: string): string {
  const full = safePath(baseDir, fileName);

  const parent = dirname(full);
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true, mode: 0o700 });
  // Re-prove containment after creating the parent (C13): the directory
  // creation is a mutation, so the earlier validation does not survive it.
  assertNoSymlinkComponents(resolve(baseDir), full);

  const noFollow = constants.O_NOFOLLOW;
  if (typeof noFollow !== "number") {
    throw new Error(
      "delivery: O_NOFOLLOW is unavailable on this platform — refusing to write " +
        "without no-follow leaf protection"
    );
  }

  let fd: number;
  try {
    fd = openSync(full, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | noFollow, 0o600);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      throw new Error(`Path traversal detected: refusing to write through a symlink at ${full}`);
    }
    throw err;
  }
  try {
    writeSync(fd, Buffer.from(content, "utf8"));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return full;
}
