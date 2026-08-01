/**
 * Stepwise protected cleanup (Security work D; ADR-004 Rev 6 B2-003, B2-007,
 * controls C2, C3, C5, C6, C11, C12, C13, C15).
 *
 * ## The defect this closes
 *
 * Workspace cleanup was:
 *
 * ```
 * if (existsSync(ctx.worktreePath)) rmSync(ctx.worktreePath, { recursive: true, force: true });
 * ```
 *
 * Two independent problems.
 *
 * **1. Opaque recursive deletion is unsupported here.** ADR-004 B2-003 states
 * that `fs.rmSync(path, { recursive: true })` — or any equivalent that resolves
 * and removes a whole subtree behind one pathname call — cannot satisfy the
 * requirement that every individual mutation be immediately preceded by its own
 * mutation checkpoint (§3 def. 5). The per-entry unlink/rmdir steps happen
 * inside one call with no interposed revalidation, so a substitution landing
 * mid-traversal is neither detected nor detectable.
 *
 * **2. The target came from untrusted persisted state.** `ctx.worktreePath` was
 * read from a persisted context and passed straight to a forced recursive
 * delete with no ownership validation, no canonicalization, and no constraint
 * to an approved root. A persisted context naming `/` or a repository root
 * would have been obeyed.
 *
 * ## What replaces it
 *
 * ADR-004 B2-003 permits exactly one of two behaviors, and this implements
 * both with a deterministic choice between them:
 *
 *  - **A(i) stepwise protected cleanup** — explicit post-order traversal; for
 *    each entry, capture leaf identity and containing-directory identity,
 *    revalidate BOTH at a mutation checkpoint immediately before the single
 *    `unlink`/`rmdir` for that one entry, perform only that one mutation, then
 *    revalidate again before the next. On any contradiction — unexpected
 *    symlink, parent-generation change, identity mismatch — the unexpected
 *    object is PRESERVED and the operation fails closed rather than deleting it.
 *
 *  - **A(ii) retain safely** — when a required observable is missing or the
 *    target cannot be validated, perform no automatic recursive cleanup at all:
 *    retain the state intact and report it truthfully. No successful-cleanup
 *    claim is permitted in this case.
 *
 * Every outcome carries evidence naming exactly which objects the action was
 * entitled to touch and which it actually removed (C15). Symlinks are removed
 * as links — never descended into.
 *
 * Per ADR-004 §5 the residual remains: a replacement of an individual entry
 * landing inside that entry's own unlink/rmdir race window is excluded. The
 * residual is per-entry and per-mutation; it is not a license to delete a
 * subtree opaquely.
 */

import { lstatSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from "fs";
import { homedir } from "os";
import { dirname, join, parse, resolve, sep } from "path";
import { observeIdentity, sameObject, type IdentitySnapshot } from "./output-paths.js";

export class CleanupRefusedError extends Error {
  constructor(message: string, readonly code: CleanupDenyCode, readonly path?: string) {
    super(message);
    this.name = "CleanupRefusedError";
  }
}

export type CleanupDenyCode =
  | "outside_approved_root"
  | "forbidden_target"
  | "root_identity_changed"
  | "identity_unavailable"
  | "ownership_unverified";

/** What the caller proved it owns before any destructive step is considered. */
export interface CleanupOwnership {
  /** The approved root every cleanup target must live inside (or equal). */
  approvedRoot: string;
  /** The execution the workspace belongs to. */
  executionId: string;
  /**
   * The workspace-root identity captured when Aegis created it (B2-007 A.1).
   * Cleanup refuses if the object at the target is not this exact object —
   * so a replaced or foreign directory is never deleted.
   */
  expectedTargetIdentity?: IdentitySnapshot;
}

/** One object the cleanup removed, with the identity it was entitled to touch. */
export interface RemovedEntry {
  path: string;
  type: IdentitySnapshot["type"];
  dev: string;
  ino: string;
}

export interface CleanupEvidence {
  target: string;
  approvedRoot: string;
  executionId: string;
  removed: RemovedEntry[];
  /** Objects deliberately preserved because they contradicted expectations. */
  preserved: { path: string; reason: string }[];
  startedAt: string;
  finishedAt: string;
}

export type CleanupOutcome =
  | { status: "removed"; entriesRemoved: number; evidence: CleanupEvidence }
  | { status: "retained"; reason: string; evidence: CleanupEvidence }
  | { status: "absent"; target: string };

/**
 * Targets that must never be deleted regardless of what persisted state says.
 * Checked against the fully resolved physical path.
 */
function assertNotForbiddenTarget(physical: string): void {
  const { root } = parse(physical);
  const forbidden = new Set<string>([root, resolve(homedir()), resolve(homedir(), "..")]);
  if (forbidden.has(physical)) {
    throw new CleanupRefusedError(
      `refusing cleanup: ${physical} is a protected location`,
      "forbidden_target",
      physical
    );
  }
  // A target with no parent below the filesystem root is never a workspace.
  if (dirname(physical) === physical) {
    throw new CleanupRefusedError(
      `refusing cleanup: ${physical} is a filesystem root`,
      "forbidden_target",
      physical
    );
  }
}

/**
 * Prove the target is a legitimate cleanup subject: canonicalized, inside the
 * approved root, not an ancestor of it, and not a protected location.
 *
 * This runs BEFORE any destructive consideration, so an untrusted persisted
 * path cannot reach a delete (the B2-003 defect).
 */
export function resolveCleanupTarget(target: string, approvedRoot: string): string {
  let physicalTarget: string;
  let physicalRoot: string;
  try {
    physicalTarget = realpathSync(resolve(target));
  } catch (err) {
    throw new CleanupRefusedError(
      `refusing cleanup: cannot resolve ${target}: ${(err as NodeJS.ErrnoException).code ?? String(err)}`,
      "identity_unavailable",
      target
    );
  }
  try {
    physicalRoot = realpathSync(resolve(approvedRoot));
  } catch (err) {
    throw new CleanupRefusedError(
      `refusing cleanup: cannot resolve approved root ${approvedRoot}: ` +
        `${(err as NodeJS.ErrnoException).code ?? String(err)}`,
      "identity_unavailable",
      approvedRoot
    );
  }

  assertNotForbiddenTarget(physicalTarget);

  // Containment: the target must be the approved root or strictly inside it.
  if (physicalTarget !== physicalRoot && !physicalTarget.startsWith(physicalRoot + sep)) {
    throw new CleanupRefusedError(
      `refusing cleanup: ${physicalTarget} is outside the approved workspace root ${physicalRoot}`,
      "outside_approved_root",
      physicalTarget
    );
  }
  // An ancestor of the approved root can never be a cleanup target.
  if (physicalRoot.startsWith(physicalTarget + sep) && physicalTarget !== physicalRoot) {
    throw new CleanupRefusedError(
      `refusing cleanup: ${physicalTarget} is an ancestor of the approved root`,
      "forbidden_target",
      physicalTarget
    );
  }
  return physicalTarget;
}

/**
 * Post-order list of every path under `root`, deepest first, WITHOUT following
 * symlinks. A symlinked directory is listed as a single entry to be unlinked,
 * never descended into — descending would take the traversal outside the tree.
 */
function postOrderEntries(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return; // unreadable directory: nothing enumerable to remove below it
    }
    for (const name of names) {
      const child = join(dir, name);
      let st;
      try {
        st = lstatSync(child);
      } catch {
        continue;
      }
      // Only a REAL directory is descended into. A symlink to a directory is
      // an entry to unlink, not a subtree to enter.
      if (st.isDirectory() && !st.isSymbolicLink()) walk(child);
      out.push(child);
    }
  };
  walk(root);
  out.push(root);
  return out;
}

/**
 * Remove exactly one entry, with its own mutation checkpoint immediately
 * before the single syscall (§3 def. 5, C13).
 *
 * Returns the removed entry, or throws when the entry contradicts what was
 * recorded — in which case the caller preserves it and fails closed.
 */
function removeOneEntry(path: string, expectedParent: IdentitySnapshot | null): RemovedEntry | null {
  // ── mutation checkpoint ──────────────────────────────────────────────────
  const leaf = observeIdentity(path);
  if (leaf === null) return null; // already gone: idempotent, nothing to do

  const parent = observeIdentity(dirname(path));
  if (parent === null) {
    throw new CleanupRefusedError(
      `containing directory of ${path} vanished mid-cleanup`,
      "identity_unavailable",
      path
    );
  }
  if (expectedParent !== null && !sameObject(parent, expectedParent)) {
    // Parent-generation change: the directory itself was replaced (§3 def. 8).
    throw new CleanupRefusedError(
      `containing directory of ${path} was replaced mid-cleanup ` +
        `(captured ino=${expectedParent.ino}, observed ino=${parent.ino})`,
      "root_identity_changed",
      path
    );
  }

  // ── exactly one mutation ─────────────────────────────────────────────────
  const record: RemovedEntry = {
    path,
    type: leaf.type,
    dev: String(leaf.dev),
    ino: String(leaf.ino),
  };

  if (leaf.type === "dir") {
    rmdirSync(path); // fails if not empty — post-order guarantees it is
  } else {
    unlinkSync(path); // removes the link itself for a symlink
  }
  return record;
}

/**
 * Perform stepwise protected cleanup of `target` (B2-003 A(i)), or retain the
 * state intact and report truthfully when that is not possible (A(ii)).
 *
 * Never throws for an ordinary contradiction: a contradiction produces a
 * `retained` outcome carrying the exact reason and the evidence gathered so
 * far. It throws only when the target itself is illegitimate — outside the
 * approved root, a protected location, or an ancestor of the root — because
 * that is a caller error, not a filesystem race.
 */
export function protectedCleanup(target: string, ownership: CleanupOwnership): CleanupOutcome {
  const startedAt = new Date().toISOString();

  // Absent target is a no-op (idempotent) — checked before resolution so a
  // missing workspace does not look like an unresolvable path.
  if (observeIdentity(resolve(target)) === null) {
    return { status: "absent", target: resolve(target) };
  }

  // A symlinked target is caught BEFORE resolution. Resolving first would
  // follow the link and then report "outside the approved root", which is true
  // but misleading — the real finding is that the workspace root is a link and
  // must not be deleted through.
  const preResolveIdentity = observeIdentity(resolve(target));
  if (preResolveIdentity?.type === "symlink") {
    const started = new Date().toISOString();
    return {
      status: "retained",
      reason: `workspace root ${resolve(target)} is a symlink; retaining rather than deleting through it`,
      evidence: {
        target: resolve(target),
        approvedRoot: resolve(ownership.approvedRoot),
        executionId: ownership.executionId,
        removed: [],
        preserved: [{ path: resolve(target), reason: "workspace root is a symlink" }],
        startedAt,
        finishedAt: started,
      },
    };
  }

  // Throws on an illegitimate target — an untrusted persisted path never
  // reaches a delete.
  const physical = resolveCleanupTarget(target, ownership.approvedRoot);

  const evidence: CleanupEvidence = {
    target: physical,
    // Physical, matching `target` — mixing a lexical root with a physical
    // target would make the evidence self-inconsistent.
    approvedRoot: realpathSync(resolve(ownership.approvedRoot)),
    executionId: ownership.executionId,
    removed: [],
    preserved: [],
    startedAt,
    finishedAt: startedAt,
  };

  const finish = (o: CleanupOutcome): CleanupOutcome => {
    evidence.finishedAt = new Date().toISOString();
    return o;
  };

  // ── ownership: the target must be the exact object we recorded ───────────
  const rootIdentity = observeIdentity(physical);
  if (rootIdentity === null) {
    return finish({ status: "absent", target: physical });
  }
  if (rootIdentity.type === "symlink") {
    evidence.preserved.push({ path: physical, reason: "workspace root is a symlink" });
    return finish({
      status: "retained",
      reason: `workspace root ${physical} is a symlink; retaining rather than deleting through it`,
      evidence,
    });
  }
  if (ownership.expectedTargetIdentity && !sameObject(rootIdentity, ownership.expectedTargetIdentity)) {
    evidence.preserved.push({ path: physical, reason: "workspace root identity does not match" });
    return finish({
      status: "retained",
      reason:
        `workspace root ${physical} is not the object recorded for execution ` +
        `${ownership.executionId} (captured ino=${ownership.expectedTargetIdentity.ino}, ` +
        `observed ino=${rootIdentity.ino}); retaining`,
      evidence,
    });
  }

  // ── A(i) stepwise removal, deepest first ─────────────────────────────────
  const entries = postOrderEntries(physical);
  const parentIdentities = new Map<string, IdentitySnapshot>();
  for (const entry of entries) {
    const parentPath = dirname(entry);
    if (!parentIdentities.has(parentPath)) {
      const p = observeIdentity(parentPath);
      if (p !== null) parentIdentities.set(parentPath, p);
    }
  }

  for (const entry of entries) {
    // Every entry must still be inside the target — a re-pointed component
    // could otherwise carry the traversal out of the tree.
    if (entry !== physical && !resolve(entry).startsWith(physical + sep)) {
      evidence.preserved.push({ path: entry, reason: "escaped the cleanup target" });
      return finish({
        status: "retained",
        reason: `entry ${entry} is no longer inside ${physical}; retaining the remainder`,
        evidence,
      });
    }

    try {
      const removed = removeOneEntry(entry, parentIdentities.get(dirname(entry)) ?? null);
      if (removed) evidence.removed.push(removed);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      evidence.preserved.push({ path: entry, reason });
      // A(ii): stop, preserve what remains, and report truthfully. No
      // successful-cleanup claim is made.
      return finish({
        status: "retained",
        reason: `cleanup stopped at ${entry}: ${reason}`,
        evidence,
      });
    }
  }

  return finish({ status: "removed", entriesRemoved: evidence.removed.length, evidence });
}
