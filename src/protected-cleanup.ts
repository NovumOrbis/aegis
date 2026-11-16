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

import { createHash, randomBytes } from "crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from "fs";
import { homedir } from "os";
import { dirname, join, parse, resolve, sep } from "path";
import {
  assertContained,
  inspectAnchorChain,
  observeIdentity,
  sameObject,
  type AnchorChainInspection,
  type IdentitySnapshot,
} from "./output-paths.js";
import { requireFilesystemCapabilities } from "./platform-capability-enforcement.js";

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
  /**
   * SHA-256 of the generation token Aegis wrote into the workspace root when
   * it created it (`writeWorkspaceGeneration`). Device, inode, mode and owner
   * do not survive as an identity across a delete and re-create: a filesystem
   * may hand the same numbers to the replacement directory. Cleanup therefore
   * also requires the root to still hold this token, and refuses when the
   * record carries none (a record made before the token existed).
   */
  expectedGeneration?: string;
}

/** File inside a workspace root that holds its generation token. */
export const WORKSPACE_GENERATION_NAME = ".aegis-workspace.generation";
const GENERATION_TOKEN_BYTES = 32;
const GENERATION_DIGEST = /^[0-9a-f]{64}$/;

/**
 * Exclusively create the generation marker in a workspace root Aegis has just
 * created, and return the digest to record with the workspace.
 */
export function writeWorkspaceGeneration(root: string): string {
  const token = randomBytes(GENERATION_TOKEN_BYTES).toString("hex");
  const fd = openSync(
    join(root, WORKSPACE_GENERATION_NAME),
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600
  );
  try {
    writeSync(fd, token);
  } finally {
    closeSync(fd);
  }
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Prove the directory at `root` is the generation the record describes: it
 * must hold a regular, unlinked-to marker file whose content hashes to the
 * recorded digest. Anything else refuses. A directory re-created at the same
 * path does not hold the token, whatever inode number it was given.
 *
 * Limit: this proves the directory holds the token, not how it got there. A
 * replacement into which someone copied the marker file is accepted.
 */
export function assertWorkspaceGeneration(root: string, expected: string | undefined): void {
  const fail = (message: string): never => {
    throw new CleanupRefusedError(message, "ownership_unverified", root);
  };
  if (expected === undefined) {
    return fail(
      "workspace root generation is unproven: the workspace record carries no generation token; " +
        "remove the directory manually after inspecting it"
    );
  }
  if (!GENERATION_DIGEST.test(expected)) {
    return fail("workspace root generation is unproven: the recorded generation token is malformed");
  }
  // From here the record is sound, so a failed proof is a statement about the
  // directory: it is not the one the record describes.
  const refuse = (why: string): never =>
    fail(`workspace root is not the object recorded for this execution: its generation is unproven: ${why}`);
  let fd: number;
  try {
    fd = openSync(join(root, WORKSPACE_GENERATION_NAME), constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    return refuse(`generation marker cannot be opened (${(err as NodeJS.ErrnoException).code ?? String(err)})`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size !== GENERATION_TOKEN_BYTES * 2) {
      return refuse("generation marker is not the regular file Aegis wrote");
    }
    const actual = createHash("sha256").update(readFileSync(fd)).digest("hex");
    if (actual !== expected) return refuse("generation marker does not match the recorded token");
  } finally {
    closeSync(fd);
  }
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

export interface CleanupHooks {
  /** Deterministic adversarial scheduling seam; production callers omit it. */
  beforeMutation?: (path: string, index: number) => void;
}

interface CapturedCleanupEntry {
  path: string;
  leafIdentity: IdentitySnapshot;
  parentIdentity: IdentitySnapshot;
}

export interface CleanupAuthoritySnapshot {
  target: AnchorChainInspection;
  approvedRoot: AnchorChainInspection;
  rootIdentity: IdentitySnapshot;
  parentIdentity: IdentitySnapshot;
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
  // The target is a physical path, so the home directory is compared in both
  // forms: as named, and resolved (a home reached through a symlink).
  const home = resolve(homedir());
  let physicalHome = home;
  try { physicalHome = realpathSync(home); } catch { /* unreadable home: the named form still applies */ }
  const forbidden = new Set<string>([root, home, resolve(home, ".."), physicalHome, resolve(physicalHome, "..")]);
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

function compareCleanupChain(
  captured: AnchorChainInspection,
  current: AnchorChainInspection,
  label: string
): void {
  if (captured.physicalRoot !== current.physicalRoot ||
      !sameObject(captured.rootIdentity, current.rootIdentity)) {
    throw new CleanupRefusedError(`${label} root generation changed`, "root_identity_changed", captured.configuredRoot);
  }
  for (const [kind, before, now] of [
    ["lexical", captured.lexicalComponents, current.lexicalComponents],
    ["physical", captured.physicalComponents, current.physicalComponents],
  ] as const) {
    if (before.length !== now.length) {
      throw new CleanupRefusedError(`${label} ${kind} chain length changed`, "root_identity_changed", captured.configuredRoot);
    }
    for (let index = 0; index < before.length; index++) {
      if (before[index]!.path !== now[index]!.path ||
          before[index]!.identity.type !== now[index]!.identity.type ||
          !sameObject(before[index]!.identity, now[index]!.identity)) {
        throw new CleanupRefusedError(
          `${label} ${kind} anchor component changed at ${before[index]!.path}`,
          "root_identity_changed",
          before[index]!.path
        );
      }
    }
  }
}

/** Capture every authority fact needed before cleanup or a destructive Git bridge call. */
export function captureCleanupAuthority(
  target: string,
  ownership: CleanupOwnership
): CleanupAuthoritySnapshot {
  const targetInspection = inspectAnchorChain(resolve(target));
  const approvedInspection = inspectAnchorChain(resolve(ownership.approvedRoot));
  const physical = resolveCleanupTarget(target, ownership.approvedRoot);
  if (physical !== targetInspection.physicalRoot) {
    throw new CleanupRefusedError("cleanup target physical identity is inconsistent", "root_identity_changed", target);
  }
  assertContained(approvedInspection.physicalRoot, targetInspection.physicalRoot);
  const rootIdentity = observeIdentity(targetInspection.physicalRoot);
  const parentIdentity = observeIdentity(dirname(targetInspection.physicalRoot));
  if (rootIdentity === null || rootIdentity.type !== "dir" ||
      parentIdentity === null || parentIdentity.type !== "dir") {
    throw new CleanupRefusedError("cleanup authority identity is unavailable", "identity_unavailable", target);
  }
  if (!ownership.expectedTargetIdentity) {
    throw new CleanupRefusedError(
      "workspace root has no recorded ownership identity",
      "ownership_unverified",
      target
    );
  }
  if (!sameObject(rootIdentity, ownership.expectedTargetIdentity)) {
    throw new CleanupRefusedError(
      "workspace root is not the object recorded for this execution",
      "ownership_unverified",
      target
    );
  }
  assertWorkspaceGeneration(targetInspection.physicalRoot, ownership.expectedGeneration);
  requireFilesystemCapabilities(approvedInspection.physicalRoot, "protected-cleanup", [
    "lstat_dev_ino", "symlink_detection", "ownership_permission",
  ]);
  const snapshot = {
    target: targetInspection,
    approvedRoot: approvedInspection,
    rootIdentity,
    parentIdentity,
  };
  revalidateCleanupAuthority(snapshot);
  return snapshot;
}

/**
 * Revalidate everything the captured authority still asserts once the target
 * itself may legitimately be gone.
 *
 * `revalidateCleanupAuthority` requires the target root to still exist, so it
 * cannot be used to reason about a removal. This proves the surrounding
 * authority instead — the approved-root chain and the exact captured parent
 * generation — which is what turns "the pathname no longer resolves" into
 * positive evidence rather than a bare `existsSync` guess. It deliberately
 * makes no claim about the target.
 */
export function revalidateCleanupParentAuthority(snapshot: CleanupAuthoritySnapshot): void {
  compareCleanupChain(
    snapshot.approvedRoot,
    inspectAnchorChain(snapshot.approvedRoot.configuredRoot),
    "cleanup approved root"
  );
  assertContained(snapshot.approvedRoot.physicalRoot, snapshot.target.physicalRoot);
  const parent = observeIdentity(dirname(snapshot.target.physicalRoot));
  if (parent === null || parent.type !== "dir" || !sameObject(parent, snapshot.parentIdentity)) {
    throw new CleanupRefusedError(
      "cleanup parent generation changed",
      "root_identity_changed",
      dirname(snapshot.target.physicalRoot)
    );
  }
}

/** Revalidate complete chains, containment, root ownership and parent generation. */
export function revalidateCleanupAuthority(snapshot: CleanupAuthoritySnapshot): void {
  compareCleanupChain(snapshot.target, inspectAnchorChain(snapshot.target.configuredRoot), "cleanup target");
  compareCleanupChain(
    snapshot.approvedRoot,
    inspectAnchorChain(snapshot.approvedRoot.configuredRoot),
    "cleanup approved root"
  );
  assertContained(snapshot.approvedRoot.physicalRoot, snapshot.target.physicalRoot);
  const root = observeIdentity(snapshot.target.physicalRoot);
  const parent = observeIdentity(dirname(snapshot.target.physicalRoot));
  if (root === null || root.type !== "dir" || !sameObject(root, snapshot.rootIdentity) ||
      parent === null || parent.type !== "dir" || !sameObject(parent, snapshot.parentIdentity)) {
    throw new CleanupRefusedError(
      "cleanup root or parent generation changed",
      "root_identity_changed",
      snapshot.target.physicalRoot
    );
  }
}

/**
 * Post-order list of every path under `root`, deepest first, WITHOUT following
 * symlinks. A symlinked directory is listed as a single entry to be unlinked,
 * never descended into — descending would take the traversal outside the tree.
 */
function postOrderEntries(root: string, rootIdentity: IdentitySnapshot): CapturedCleanupEntry[] {
  const out: CapturedCleanupEntry[] = [];
  const walk = (dir: string, capturedDir: IdentitySnapshot): void => {
    const before = observeIdentity(dir);
    if (before === null || before.type !== "dir" || !sameObject(before, capturedDir)) {
      throw new CleanupRefusedError(
        `directory ${dir} changed before protected traversal`,
        "root_identity_changed",
        dir
      );
    }
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (err) {
      throw new CleanupRefusedError(
        `cannot enumerate ${dir}: ${(err as NodeJS.ErrnoException).code ?? String(err)}`,
        "identity_unavailable",
        dir
      );
    }
    const afterRead = observeIdentity(dir);
    if (afterRead === null || afterRead.type !== "dir" || !sameObject(afterRead, capturedDir)) {
      throw new CleanupRefusedError(
        `directory ${dir} changed during protected traversal`,
        "root_identity_changed",
        dir
      );
    }

    if (dir === root) {
      // The generation marker goes last, so a cleanup that stops part-way
      // leaves a root that can still be proven and cleaned on a later attempt.
      names = [
        ...names.filter(name => name !== WORKSPACE_GENERATION_NAME),
        ...names.filter(name => name === WORKSPACE_GENERATION_NAME),
      ];
    }
    for (const name of names) {
      const child = join(dir, name);
      const leaf = observeIdentity(child);
      if (leaf === null) {
        throw new CleanupRefusedError(
          `entry ${child} vanished during protected traversal`,
          "identity_unavailable",
          child
        );
      }
      if (leaf.type === "dir") walk(child, leaf);

      const parentNow = observeIdentity(dir);
      const leafNow = observeIdentity(child);
      if (parentNow === null || !sameObject(parentNow, capturedDir) ||
          leafNow === null || leafNow.type !== leaf.type || !sameObject(leafNow, leaf)) {
        throw new CleanupRefusedError(
          `entry ${child} or its parent changed during protected traversal`,
          "root_identity_changed",
          child
        );
      }
      out.push({ path: child, leafIdentity: leaf, parentIdentity: capturedDir });
    }
  };

  const rootParent = observeIdentity(dirname(root));
  if (rootParent === null || rootParent.type !== "dir") {
    throw new CleanupRefusedError(
      `cannot capture containing directory of ${root}`,
      "identity_unavailable",
      root
    );
  }
  walk(root, rootIdentity);
  out.push({ path: root, leafIdentity: rootIdentity, parentIdentity: rootParent });
  return out;
}

/**
 * Remove exactly one entry, with its own mutation checkpoint immediately
 * before the single syscall (§3 def. 5, C13).
 *
 * Returns the removed entry, or throws when the entry contradicts what was
 * recorded — in which case the caller preserves it and fails closed.
 */
function removeOneEntry(
  entry: CapturedCleanupEntry,
  root: string,
  expectedRoot: IdentitySnapshot,
  authority: CleanupAuthoritySnapshot
): RemovedEntry {
  const { path, leafIdentity, parentIdentity } = entry;
  // ── mutation checkpoint ──────────────────────────────────────────────────
  revalidateCleanupAuthority(authority);
  // A symlink leaf inside an owned workspace is itself an owned directory
  // entry and may be unlinked without following it. Validate its containing
  // directory physically; leaf identity checks below bind the link object.
  if (path === root) {
    assertContained(authority.approvedRoot.physicalRoot, path);
  } else {
    assertContained(authority.target.physicalRoot, dirname(path));
  }
  const leaf = observeIdentity(path);
  if (leaf === null || leaf.type !== leafIdentity.type || !sameObject(leaf, leafIdentity)) {
    throw new CleanupRefusedError(
      `leaf ${path} was replaced or vanished after traversal`,
      "root_identity_changed",
      path
    );
  }

  const rootNow = observeIdentity(root);
  if (rootNow === null || rootNow.type !== "dir" || !sameObject(rootNow, expectedRoot)) {
    throw new CleanupRefusedError(
      `workspace root ${root} changed before cleanup mutation`,
      "root_identity_changed",
      root
    );
  }

  const parent = observeIdentity(dirname(path));
  if (parent === null) {
    throw new CleanupRefusedError(
      `containing directory of ${path} vanished mid-cleanup`,
      "identity_unavailable",
      path
    );
  }
  if (parent.type !== "dir" || !sameObject(parent, parentIdentity)) {
    // Parent-generation change: the directory itself was replaced (§3 def. 8).
    throw new CleanupRefusedError(
      `containing directory of ${path} was replaced mid-cleanup ` +
        `(captured ino=${parentIdentity.ino}, observed ino=${parent.ino})`,
      "root_identity_changed",
      path
    );
  }

  // ── exactly one mutation ─────────────────────────────────────────────────
  const record: RemovedEntry = {
    path,
    type: leafIdentity.type,
    dev: String(leafIdentity.dev),
    ino: String(leafIdentity.ino),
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
export function protectedCleanup(
  target: string,
  ownership: CleanupOwnership,
  hooks: CleanupHooks = {}
): CleanupOutcome {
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

  let authority: CleanupAuthoritySnapshot;
  try {
    authority = captureCleanupAuthority(target, ownership);
  } catch (err) {
    if (err instanceof CleanupRefusedError &&
        (err.code === "outside_approved_root" || err.code === "forbidden_target")) {
      throw err;
    }
    const reason = err instanceof Error ? err.message : String(err);
    const now = new Date().toISOString();
    let evidenceTarget = resolve(target);
    let evidenceRoot = resolve(ownership.approvedRoot);
    try { evidenceTarget = realpathSync(evidenceTarget); } catch { /* retain lexical path */ }
    try { evidenceRoot = realpathSync(evidenceRoot); } catch { /* retain lexical path */ }
    return {
      status: "retained",
      reason: `cleanup authority refused: ${reason}`,
      evidence: {
        target: evidenceTarget,
        approvedRoot: evidenceRoot,
        executionId: ownership.executionId,
        removed: [],
        preserved: [{ path: evidenceTarget, reason }],
        startedAt,
        finishedAt: now,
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

  try {
    requireFilesystemCapabilities(evidence.approvedRoot, "protected-cleanup", [
      "lstat_dev_ino",
      "symlink_detection",
      "ownership_permission",
    ]);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    evidence.preserved.push({ path: physical, reason });
    return finish({
      status: "retained",
      reason: `cleanup capability preflight refused: ${reason}`,
      evidence,
    });
  }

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
  if (!ownership.expectedTargetIdentity) {
    evidence.preserved.push({ path: physical, reason: "workspace root ownership identity is unavailable" });
    return finish({
      status: "retained",
      reason: `workspace root ${physical} has no recorded ownership identity; retaining safely`,
      evidence,
    });
  }
  if (!sameObject(rootIdentity, ownership.expectedTargetIdentity)) {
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
  let entries: CapturedCleanupEntry[];
  try {
    entries = postOrderEntries(physical, rootIdentity);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    evidence.preserved.push({ path: physical, reason });
    return finish({ status: "retained", reason: `cleanup traversal refused: ${reason}`, evidence });
  }

  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    hooks.beforeMutation?.(entry.path, index);
    // Every entry must still be inside the target — a re-pointed component
    // could otherwise carry the traversal out of the tree.
    if (entry.path !== physical && !resolve(entry.path).startsWith(physical + sep)) {
      evidence.preserved.push({ path: entry.path, reason: "escaped the cleanup target" });
      return finish({
        status: "retained",
        reason: `entry ${entry.path} is no longer inside ${physical}; retaining the remainder`,
        evidence,
      });
    }

    try {
      const removed = removeOneEntry(entry, physical, rootIdentity, authority);
      evidence.removed.push(removed);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      evidence.preserved.push({ path: entry.path, reason });
      // A(ii): stop, preserve what remains, and report truthfully. No
      // successful-cleanup claim is made.
      return finish({
        status: "retained",
        reason: `cleanup stopped at ${entry.path}: ${reason}`,
        evidence,
      });
    }
  }

  return finish({ status: "removed", entriesRemoved: evidence.removed.length, evidence });
}
