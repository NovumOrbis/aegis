/**
 * Cross-process serialization for one run's lifecycle and dispatch phases.
 *
 * This is deliberately only a coordination primitive.  It never says that a
 * transition happened and it never grants execution authority.  Callers must
 * re-read the verified audit chain while holding the lease and derive state
 * from that persisted evidence.
 */

import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  openSync,
  lstatSync,
  readFileSync,
  renameSync,
  unlinkSync,
  utimesSync,
  writeSync,
} from "fs";
import { createHash, randomUUID } from "crypto";
import { join } from "path";
import { ensureProtectedParent } from "./atomic-file.js";

const DEFAULT_STALE_MS = 10_000;
const DEFAULT_TIMEOUT_MS = 12_000;
const RETRY_MS = 10;

function configuredMs(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function staleMs(): number {
  return configuredMs(
    "AEGIS_EXECUTION_LOCK_STALE_MS",
    configuredMs("AEGIS_LOCK_STALE_MS", DEFAULT_STALE_MS),
  );
}

function timeoutMs(): number {
  return configuredMs(
    "AEGIS_EXECUTION_LOCK_TIMEOUT_MS",
    configuredMs("AEGIS_LOCK_TIMEOUT_MS", DEFAULT_TIMEOUT_MS),
  );
}

function wait(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export type ProcessLiveness = "ALIVE" | "DEAD" | "UNKNOWN";

/**
 * Process presence is only a liveness signal. A PID that has been reused is
 * conservatively classified ALIVE and blocks recovery; duplicate execution
 * is never the remedy for PID ambiguity.
 */
export function classifyProcessLiveness(pid: unknown): ProcessLiveness {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return "UNKNOWN";
  try {
    process.kill(pid, 0);
    return "ALIVE";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "DEAD";
    // EPERM means the process exists but is not signalable by this caller.
    if (code === "EPERM") return "ALIVE";
    return "UNKNOWN";
  }
}

export class ExecutionLockOwnershipError extends Error {
  readonly code = "EXECUTION_LOCK_OWNERSHIP_CHANGED" as const;

  constructor(path: string) {
    super(`execution lock ownership changed at ${path}`);
    this.name = "ExecutionLockOwnershipError";
  }
}

/** Raised when a worker can no longer truthfully act as dispatch owner. */
export class ExecutionDispatchOwnershipError extends Error {
  readonly code = "DISPATCH_OWNERSHIP_LOST" as const;

  constructor(message: string) {
    super(message);
    this.name = "ExecutionDispatchOwnershipError";
  }
}

export interface ExecutionLockLease {
  readonly path: string;
  /** The opaque lock token; it is coordination metadata, never authority. */
  readonly token: string;
  /** A fail-closed ownership probe for a pre-dispatch boundary. */
  isOwned(): boolean;
  /** Throws if the lease is no longer held by this process. */
  assertOwned(): void;
}

type FileIdentity = { dev: bigint; ino: bigint };

interface HeldLease extends ExecutionLockLease {
  path: string;
  token: string;
  identity: FileIdentity;
  heartbeat: ReturnType<typeof setInterval>;
  lost: boolean;
}

interface LockSnapshot {
  identity: FileIdentity;
  token: string;
  mtimeMs: number;
  liveness: ProcessLiveness;
}

interface RecoveryMarkerData {
  version: 1;
  oldLockToken: string;
  ownerToken: string;
  generation: number;
  createdAt: string;
}

interface RecoveryMarkerLease {
  path: string;
  identity: FileIdentity;
  data: RecoveryMarkerData;
}

/** A peer may replace a regular lock between two observation syscalls. */
class LockObservationChangedError extends Error {}

const RECOVERY_MARKER_LIMIT = 128;

const noFollow = (): number => {
  if (typeof constants.O_NOFOLLOW !== "number" || constants.O_NOFOLLOW === 0) {
    throw new Error("execution lock requires O_NOFOLLOW");
  }
  return constants.O_NOFOLLOW;
};

function identityOf(path: string): FileIdentity | null {
  try {
    // lstat is intentional: a lock symlink is not an absent lock and is never
    // followed as a regular owner file.
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isFile() || stat.ino === 0n) throw new Error(`execution lock is not a regular file: ${path}`);
    return { dev: stat.dev, ino: stat.ino };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function pidFromToken(token: string): number | undefined {
  const raw = token.trim().split(":", 1)[0];
  const pid = Number(raw);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

function observeLock(path: string): LockSnapshot | null {
  const identity = identityOf(path);
  if (identity === null) return null;

  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | noFollow());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    const descriptorIdentity = { dev: stat.dev, ino: stat.ino } satisfies FileIdentity;
    if (!stat.isFile() || !sameIdentity(descriptorIdentity, identity)) {
      throw new LockObservationChangedError(`execution lock changed while reading ${path}`);
    }
    const token = readFileSync(fd, "utf8");
    const current = identityOf(path);
    if (current === null || !sameIdentity(current, identity)) {
      throw new LockObservationChangedError(`execution lock changed while reading ${path}`);
    }
    return {
      identity,
      token,
      mtimeMs: Number(stat.mtimeMs),
      liveness: classifyProcessLiveness(pidFromToken(token)),
    };
  } finally {
    closeSync(fd);
  }
}

function createLease(path: string, token: string): FileIdentity | null {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow(),
      0o600,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.ino === 0n) throw new Error(`lock is not a regular file: ${path}`);
    writeSync(fd, token, 0, "utf8");
    fsyncSync(fd);
    return { dev: stat.dev, ino: stat.ino };
  } finally {
    closeSync(fd);
  }
}

function tokenDigest(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function recoveryMarkerBase(path: string, oldLockToken: string): string {
  return `${path}.recovery.${tokenDigest(oldLockToken)}`;
}

function nextRecoveryMarkerPath(base: string, previous: RecoveryMarkerData): string {
  return `${base}.next.${tokenDigest(previous.ownerToken).slice(0, 32)}`;
}

function recoveryMarkerData(oldLockToken: string, generation: number): RecoveryMarkerData {
  return {
    version: 1,
    oldLockToken,
    ownerToken: `${process.pid}:${randomUUID()}`,
    generation,
    createdAt: new Date().toISOString(),
  };
}

function createRecoveryMarker(path: string, data: RecoveryMarkerData): RecoveryMarkerLease | null {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow(),
      0o600,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.ino === 0n) throw new Error(`execution recovery marker is not a regular file: ${path}`);
    writeSync(fd, JSON.stringify(data), 0, "utf8");
    fsyncSync(fd);
    return {
      path,
      identity: { dev: stat.dev, ino: stat.ino },
      data,
    };
  } finally {
    closeSync(fd);
  }
}

function readRecoveryMarker(path: string): { data: RecoveryMarkerData | null; identity: FileIdentity } | null {
  const identity = identityOf(path);
  if (identity === null) return null;
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | noFollow());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    const descriptorIdentity = { dev: stat.dev, ino: stat.ino } satisfies FileIdentity;
    if (!stat.isFile() || !sameIdentity(descriptorIdentity, identity)) {
      throw new LockObservationChangedError(`execution recovery marker changed while reading ${path}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(fd, "utf8"));
    } catch {
      // A peer can observe the marker after O_EXCL creation but before its
      // JSON payload is durable. That is UNKNOWN, never DEAD; wait and retry.
      return { data: null, identity };
    }
    if (
      parsed === null || typeof parsed !== "object" || Array.isArray(parsed) ||
      (parsed as Record<string, unknown>).version !== 1 ||
      typeof (parsed as Record<string, unknown>).oldLockToken !== "string" ||
      typeof (parsed as Record<string, unknown>).ownerToken !== "string" ||
      !Number.isSafeInteger((parsed as Record<string, unknown>).generation) ||
      typeof (parsed as Record<string, unknown>).createdAt !== "string"
    ) {
      return { data: null, identity };
    }
    const current = identityOf(path);
    if (current === null || !sameIdentity(current, identity)) {
      throw new LockObservationChangedError(`execution recovery marker changed while reading ${path}`);
    }
    return { data: parsed as RecoveryMarkerData, identity };
  } finally {
    closeSync(fd);
  }
}

/**
 * Elect exactly one cooperative recovery attempt for one old lock token.
 * Marker files are intentionally write-once. Leaving a completed or
 * abandoned marker in place is safer than deleting a path that another
 * recovery winner may already own; a later lock token has a different marker
 * namespace.
 */
function acquireRecoveryMarker(path: string, oldLockToken: string): RecoveryMarkerLease | null {
  const base = recoveryMarkerBase(path, oldLockToken);
  let candidate = base;
  for (let generation = 0; generation < RECOVERY_MARKER_LIMIT; generation++) {
    const existing = readRecoveryMarker(candidate);
    if (existing === null) {
      const created = createRecoveryMarker(candidate, recoveryMarkerData(oldLockToken, generation));
      if (created !== null) return created;
      // A peer won the same O_EXCL create race; re-read its marker.
      continue;
    }
    if (existing.data === null) return null;
    if (existing.data.oldLockToken !== oldLockToken) {
      throw new Error(`execution recovery marker token collision: ${candidate}`);
    }
    const markerLiveness = classifyProcessLiveness(pidFromToken(existing.data.ownerToken));
    if (markerLiveness !== "DEAD") return null;
    candidate = nextRecoveryMarkerPath(base, existing.data);
  }
  throw new Error(`execution recovery marker chain exceeded ${RECOVERY_MARKER_LIMIT} generations`);
}

function lockStillMatches(path: string, expected: LockSnapshot): boolean {
  const current = observeLock(path);
  return current !== null &&
    sameIdentity(current.identity, expected.identity) &&
    current.token === expected.token &&
    current.liveness === "DEAD";
}

function createReplacement(path: string, token: string): { path: string; identity: FileIdentity } {
  const replacementPath = `${path}.replacement.${tokenDigest(token)}`;
  let fd: number;
  try {
    fd = openSync(
      replacementPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow(),
      0o600,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`execution lock replacement already exists: ${replacementPath}`);
    }
    throw error;
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.ino === 0n) throw new Error(`execution lock replacement is not a regular file: ${replacementPath}`);
    writeSync(fd, token, 0, "utf8");
    fsyncSync(fd);
    return { path: replacementPath, identity: { dev: stat.dev, ino: stat.ino } };
  } finally {
    closeSync(fd);
  }
}

/**
 * Replace a proven-dead owner without an absent-path window. The recovery
 * marker serializes competing waiters for the old token; rename then swaps in
 * the new token atomically, so a losing waiter cannot unlink the winner.
 */
function recoverDeadOwner(path: string, observed: LockSnapshot): { token: string; identity: FileIdentity } | null {
  if (!lockStillMatches(path, observed)) return null;
  const marker = acquireRecoveryMarker(path, observed.token);
  if (marker === null) return null;
  if (!lockStillMatches(path, observed)) return null;

  const token = `${process.pid}:${randomUUID()}`;
  const replacement = createReplacement(path, token);
  // Re-read after preparing the durable replacement. No cooperative peer can
  // create the original path while the old regular file remains present, and
  // the marker prevents another recovery replacement for this old token.
  if (!lockStillMatches(path, observed)) return null;
  renameSync(replacement.path, path);
  const identity = identityOf(path);
  if (identity === null) throw new ExecutionLockOwnershipError(path);
  return { token, identity };
}

function isHeld(lease: HeldLease): boolean {
  if (lease.lost) return false;
  try {
    const snapshot = observeLock(lease.path);
    return snapshot !== null &&
      sameIdentity(snapshot.identity, lease.identity) &&
      snapshot.token === lease.token;
  } catch {
    return false;
  }
}

function makeHeldLease(path: string, token: string, identity: FileIdentity): HeldLease {
  const lease = {
    path,
    token,
    identity,
    heartbeat: undefined as unknown as ReturnType<typeof setInterval>,
    lost: false,
    isOwned(): boolean {
      return isHeld(lease);
    },
    assertOwned(): void {
      if (!isHeld(lease)) throw new ExecutionLockOwnershipError(path);
    },
  } satisfies HeldLease;
  lease.heartbeat = setInterval(() => refresh(lease), Math.max(1, Math.floor(staleMs() / 3)));
  lease.heartbeat.unref?.();
  return lease;
}

function refresh(lease: HeldLease): void {
  try {
    const snapshot = observeLock(lease.path);
    if (
      snapshot === null ||
      !sameIdentity(snapshot.identity, lease.identity) ||
      snapshot.token !== lease.token
    ) {
      lease.lost = true;
      return;
    }
    const now = new Date();
    utimesSync(lease.path, now, now);
  } catch {
    lease.lost = true;
  }
}

async function acquire(path: string): Promise<HeldLease> {
  ensureProtectedParent(path, "execution-lock-parent-create");
  const token = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + timeoutMs();
  for (;;) {
    const identity = createLease(path, token);
    if (identity !== null) {
      return makeHeldLease(path, token, identity);
    }
    if (Date.now() >= deadline) {
      throw new Error(`could not acquire execution lock ${path} within ${timeoutMs()}ms`);
    }

    let snapshot: LockSnapshot | null;
    try {
      snapshot = observeLock(path);
    } catch (error) {
      if (error instanceof LockObservationChangedError) {
        await wait(RETRY_MS);
        continue;
      }
      throw error;
    }
    // A proven DEAD owner may be recovered immediately. For ALIVE and UNKNOWN
    // owners, even an arbitrarily old mtime remains non-authorizing.
    if (snapshot !== null && snapshot.liveness === "DEAD") {
      try {
        const recovered = recoverDeadOwner(path, snapshot);
        if (recovered !== null) return makeHeldLease(path, recovered.token, recovered.identity);
      } catch (error) {
        if (error instanceof LockObservationChangedError) {
          await wait(RETRY_MS);
          continue;
        }
        throw error;
      }
    }
    // ALIVE, UNKNOWN, fresh locks, and a marker held by another process all
    // take the ordinary wait path. Age alone can never authorize takeover.
    await wait(RETRY_MS);
  }
}

function release(lease: HeldLease): void {
  clearInterval(lease.heartbeat);
  if (!isHeld(lease)) throw new ExecutionLockOwnershipError(lease.path);
  try {
    unlinkSync(lease.path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ExecutionLockOwnershipError(lease.path);
    }
    throw error;
  }
}

/** Serialize one async critical section across OS processes. */
export async function withExecutionLock<T>(
  path: string,
  fn: (lease: ExecutionLockLease) => Promise<T>,
): Promise<T> {
  const lease = await acquire(path);
  try {
    return await fn(lease);
  } finally {
    release(lease);
  }
}

/** Stable namespaces used by the runtime; both are below the run directory. */
export function lifecycleLockPath(runsDir: string, runId: string): string {
  return join(runsDir, `${runId}.lifecycle.lock`);
}

export function dispatchLockPath(runsDir: string, runId: string): string {
  return join(runsDir, `${runId}.dispatch.lock`);
}
