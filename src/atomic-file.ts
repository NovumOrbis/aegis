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
  fsyncSync,
  lstatSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "fs";
import { basename, dirname, join } from "path";
import { randomBytes } from "crypto";

/** Thrown when a destination fails its pre-write identity checks. */
export class UnsafeDestinationError extends Error {
  constructor(message: string, readonly path: string) {
    super(message);
    this.name = "UnsafeDestinationError";
  }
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

/**
 * Write `data` to `path` atomically: a fresh same-directory temp file, fsync'd
 * for durability, then renamed over the destination (C10).
 *
 * A reader therefore sees either the previous complete contents or the new
 * complete contents — never a partial file.
 */
export function atomicWriteFile(path: string, data: string | Buffer, mode = 0o600): void {
  assertNoSymlink(path);
  const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(tmp, "wx", mode); // O_EXCL: never adopt an existing temp
  try {
    writeSync(fd, typeof data === "string" ? Buffer.from(data, "utf8") : data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* best effort cleanup */ }
    throw err;
  }
}

/**
 * Create `path` exclusively (C9). Fails with EEXIST if anything is already
 * there, so "new state" and "overwrite existing state" stay distinguishable
 * and a foreign object is never silently replaced.
 */
export function exclusiveCreateFile(path: string, data: string | Buffer, mode = 0o600): void {
  assertNoSymlink(path);
  const fd = openSync(path, "wx", mode);
  try {
    writeSync(fd, typeof data === "string" ? Buffer.from(data, "utf8") : data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
