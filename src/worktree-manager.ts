/**
 * Aegis Worktree Manager — isolated workspaces for external-project execution.
 *
 * When Aegis implements an EXTERNAL project (e.g. "build a Todo API"), the
 * worker sub-agents must NOT write files into Aegis's own source tree — that
 * pollutes the tree, corrupts the test count, and makes `npm test` run the
 * external project's suite. This module gives each such execution an isolated
 * workspace:
 *
 *   • inside a git repo → a real `git worktree` on branch `aegis/<execution_id>`
 *   • otherwise         → a plain directory under the project's workspaces/ root
 *
 * File-writing nodes (implement) run with cwd set to the workspace;
 * read-only nodes (research, review, test, deliver) don't need one. All writes are
 * confined to the workspace by the same SEC-3 guard the delivery adapters use
 * (safePath, reused here as safeWorkspacePath).
 *
 * The git/shell calls are synchronous (matching the simple WorktreeContext
 * lifecycle) and routed through an injectable ShellRunner so tests never touch
 * a real repo.
 */

import { execFileSync } from "child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, writeSync } from "fs";
import { dirname, isAbsolute, join, resolve } from "path";
import { safePath } from "./delivery-adapters.js";
import type { DAGNode, DAGPlan } from "./decomposer.js";
import {
  anchorChainContradiction,
  assertContained,
  inspectAnchorChain,
  observeIdentity,
  sameObject,
  type AnchorChainInspection,
  type IdentitySnapshot,
} from "./output-paths.js";
import {
  assertWorkspaceGeneration,
  captureCleanupAuthority,
  protectedCleanup,
  revalidateCleanupAuthority,
  revalidateCleanupParentAuthority,
  writeWorkspaceGeneration,
  WORKSPACE_GENERATION_NAME,
  type CleanupAuthoritySnapshot,
  type CleanupOutcome,
} from "./protected-cleanup.js";
import { assertValidExecutionId, assertValidNodeId } from "./execution-id.js";
import { type CapabilityRecord } from "./platform-capabilities.js";
import { requireFilesystemCapabilities } from "./platform-capability-enforcement.js";
import { policyCapabilitiesForNodeType } from "./node-capability-authority.js";

// ─── Types ──────────────────────────────────────────────────────────────────

/**
 * An execution+node workspace, in the two-level layout required by ADR-004
 * B2-007 (human architecture decision 2):
 *
 *   <workspaces-domain>/<execution-id>/<node-id>/      <- workspaceAuthorityRoot
 *   <workspaces-domain>/<execution-id>/<node-id>/checkout/  <- checkoutRoot
 *
 * The split exists because A.1 requires Aegis to EXCLUSIVELY CREATE the empty
 * workspace root before Git runs, while `git worktree add` refuses a path that
 * already exists. Splitting the two responsibilities satisfies both: Aegis
 * creates and captures the authority root, and Git creates `checkout/` beneath
 * it as its own fresh target.
 *
 * `workspaceAuthorityRoot` is the object Aegis owns, captured, and is entitled
 * to act on. `checkoutRoot` is Git-created; Aegis claims NO creation provenance
 * for it or anything under it.
 */
export interface WorktreeContext {
  executionId: string;
  nodeId: string;
  /** The Aegis-created, Aegis-owned authority root. Never created by Git. */
  workspaceAuthorityRoot: string;
  /** The Git-created linked-worktree target beneath the authority root. */
  checkoutRoot: string;
  /** true when backed by a git worktree, false when a plain isolated directory. */
  isGitWorktree: boolean;
  /** The branch HEAD pointed at when the worktree was created (git only). */
  baseBranch?: string;
  /**
   * Identity of the authority root, captured BEFORE Git ran (B2-007 A.1).
   * Cleanup refuses to touch anything that is not this exact object.
   */
  authorityRootIdentity?: IdentitySnapshot;
  /**
   * Digest of the generation token written into the authority root at
   * creation. Cleanup refuses a root that does not hold the token, so a
   * directory re-created at the same path is retained even when the
   * filesystem gave it the same inode number.
   */
  authorityRootGeneration?: string;
  /** Parent generation of the authority root at capture (§3 def. 8). */
  authorityParentIdentity?: IdentitySnapshot;
  /** The approved workspaces domain every cleanup target must stay inside. */
  approvedRoot?: string;
  /** Cooperative lock held for this workspace (C12). */
  lockPath?: string;
  /** Eight-row §7 record bound to the authority parent and this operation. */
  platformCapabilityRecord?: CapabilityRecord;
  /**
   * Truthful outcome state. `partial_retained` means Git failed or the
   * post-invocation checkpoint contradicted, the tree was RETAINED, and no
   * caller may treat the workspace as clean, owned per descendant, or removed.
   */
  status: "ready" | "partial_retained";
  /** The exact contradiction, when status is `partial_retained`. */
  contradiction?: string;
}

/** Synchronous shell runner: returns trimmed stdout, throws on non-zero exit. */
export type ShellRunner = (cmd: string, args: string[], cwd?: string) => string;

export interface CreateWorktreeOptions {
  /** Base directory for the workspace (a project's `workspacesDir`). Required. */
  workspacesRoot: string;
  /** Exact commit/ref Git should check out. Defaults to the current HEAD. */
  commitish?: string;
  /** Directory whose git-repo membership decides git-worktree vs plain dir. */
  targetDir?: string;
  /** Branch prefix for git worktrees (default "aegis/"). */
  branchPrefix?: string;
  /** Injectable shell runner (tests). Defaults to a real execFileSync runner. */
  runner?: ShellRunner;
  /**
   * Explicit workspace location (`--target`). When absolute and outside the
   * project tree (the resolved `workspacesRoot`'s parent — i.e. the aegis
   * root), the workspace is created directly at this path instead of nested
   * under `workspacesRoot/<executionId>`. A relative path, or an absolute
   * path that is still inside the project tree, falls back to the existing
   * `workspacesRoot/<executionId>` layout.
   */
  targetPath?: string;
}

export interface CleanupWorktreeOptions {
  targetDir?: string;
  branchPrefix?: string;
  runner?: ShellRunner;
  /**
   * The approved workspaces root. Cleanup is constrained to this subtree.
   * Falls back to `ctx.approvedRoot`, then to the workspace's own parent — a
   * target outside it is refused rather than deleted.
   */
  approvedRoot?: string;
}

// ─── Node-type workspace projection ─────────────────────────────────────────

/** True when the canonical node profile permits file writes and so needs a workspace. */
export function isFileWritingNode(node: Pick<DAGNode, "type">): boolean {
  return policyCapabilitiesForNodeType(node.type).includes("fileWrite");
}

/** True when a plan contains at least one file-writing node. */
export function planHasFileWrites(plan: Pick<DAGPlan, "nodes">): boolean {
  return plan.nodes.some(isFileWritingNode);
}

/**
 * The isolation heuristic: isolate when the plan writes files AND the operator
 * did NOT pin execution to the current directory (`--in-place`). Read-only
 * plans (research/review/test only) never need a workspace.
 */
export function shouldIsolate(
  plan: Pick<DAGPlan, "nodes">,
  opts: { inPlace?: boolean } = {}
): boolean {
  if (opts.inPlace) return false;
  return planHasFileWrites(plan);
}

/**
 * The cwd a given node should run in: the workspace for file-writing nodes,
 * `undefined` (Aegis's own cwd) for read-only nodes. Returns `undefined` when
 * no workspace is active.
 */
export function workspaceForNode(
  node: Pick<DAGNode, "type">,
  workspace: string | undefined
): string | undefined {
  if (!workspace) return undefined;
  return isFileWritingNode(node) ? workspace : undefined;
}

// ─── Shell ────────────────────────────────────────────────────────────────────

function defaultRunner(cmd: string, args: string[], cwd?: string): string {
  const out = execFileSync(cmd, args, {
    encoding: "utf8",
    timeout: 30_000,
    ...(cwd ? { cwd } : {}),
  });
  return out.toString().trim();
}

/** Branch name a git worktree is created on for a given execution. */
export function worktreeBranch(
  executionId: string,
  nodeId: string,
  prefix = "aegis/"
): string {
  assertValidExecutionId(executionId, "worktreeBranch");
  assertValidNodeId(nodeId, "worktreeBranch");
  return `${prefix}${executionId}-${nodeId}`;
}

/**
 * The authority root for one execution+node, in the required two-level layout.
 *
 * `targetPath` (`--target`) still lets an operator place a workspace outside
 * the project tree, but the execution/node nesting is preserved there too so
 * the layout invariant holds everywhere.
 */
export function workspaceAuthorityRootFor(
  workspacesRoot: string,
  executionId: string,
  nodeId: string,
  targetPath?: string
): string {
  assertValidExecutionId(executionId, "workspace authority root");
  assertValidNodeId(nodeId, "workspace authority root");
  if (targetPath && isAbsolute(targetPath)) {
    const resolvedTarget = resolve(targetPath);
    const projectRoot = resolve(dirname(workspacesRoot));
    const isInside = resolvedTarget === projectRoot || resolvedTarget.startsWith(projectRoot + "/");
    if (!isInside) return resolve(join(resolvedTarget, executionId, nodeId));
  }
  return resolve(join(workspacesRoot, executionId, nodeId));
}

/** The Git-created checkout beneath an authority root. */
export function checkoutRootFor(workspaceAuthorityRoot: string): string {
  return join(workspaceAuthorityRoot, CHECKOUT_DIR_NAME);
}

/** Fixed child directory name Git is pointed at. Never Aegis-created. */
export const CHECKOUT_DIR_NAME = "checkout";

/** Create missing workspace-domain parents without traversing an unchecked link. */
function ensureWorkspaceParentChain(path: string): void {
  const missing: string[] = [];
  let current = resolve(path);
  while (!existsSync(current)) {
    missing.unshift(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  let inspection = inspectAnchorChain(current);
  for (const next of missing) {
    requireFilesystemCapabilities(inspection.physicalRoot, "workspace-domain-create", [
      "lstat_dev_ino", "o_excl", "symlink_detection", "ownership_permission",
    ]);
    const before = observeIdentity(inspection.physicalRoot);
    if (before === null || before.type !== "dir" || !sameObject(before, inspection.rootIdentity)) {
      throw new Error(`createWorktree: workspace parent ${inspection.physicalRoot} changed before creation`);
    }
    try {
      mkdirSync(next, { recursive: false, mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    inspection = inspectAnchorChain(next);
  }
}

// ─── Git-repo detection ────────────────────────────────────────────────────────

/** True when `cwd` is inside a git working tree. Never throws (returns false). */
export function isInsideGitRepo(cwd: string, runner: ShellRunner = defaultRunner): boolean {
  try {
    return runner("git", ["-C", cwd, "rev-parse", "--is-inside-work-tree"]).trim() === "true";
  } catch {
    return false;
  }
}

// ─── Lifecycle ──────────────────────────────────────────────────────────────

/**
 * Create an isolated workspace for one execution+node (ADR-004 B2-007,
 * human architecture decision 2).
 *
 * The eight-step sequence is load-bearing and is followed literally:
 *
 *  1. validate execution and node identities BEFORE any path is constructed;
 *  2. exclusively create the EMPTY authority root (non-recursive `mkdir`, which
 *     is the strongest exclusive-create primitive Node offers for a directory:
 *     it fails with EEXIST rather than adopting anything already there);
 *  3. capture the anchor chain, physical containment, exact root identity,
 *     parent generation, bridge execution identity, and the cooperative lock;
 *  4. confirm the authority root is STILL the same object and STILL empty;
 *  5. invoke Git against the fixed child target `<authority-root>/checkout`;
 *  6. treat that invocation as a bounded external-tool sub-operation;
 *  7. revalidate everything before registration, audit authority or cleanup;
 *  8. on contradiction or Git failure, retain and report `partial_retained`.
 *
 * Aegis never deletes the captured root so Git can recreate its pathname, never
 * redefines `checkout/` as the pre-captured authority root, never infers
 * descendant provenance, never claims Git-internal mutation checkpoints, and
 * never treats command success as filesystem authority.
 */
export function createWorktree(
  executionId: string,
  nodeId: string,
  opts: CreateWorktreeOptions
): WorktreeContext {
  // ── 1. identity validation before path construction ─────────────────────
  assertValidExecutionId(executionId, "createWorktree");
  assertValidNodeId(nodeId, "createWorktree");

  const runner = opts.runner ?? defaultRunner;
  const targetDir = opts.targetDir ?? process.cwd();
  const branchPrefix = opts.branchPrefix ?? "aegis/";
  const approvedRoot = resolve(opts.workspacesRoot);
  const authorityRoot = workspaceAuthorityRootFor(
    opts.workspacesRoot,
    executionId,
    nodeId,
    opts.targetPath
  );
  const checkoutRoot = checkoutRootFor(authorityRoot);

  // ── 2. exclusively create the EMPTY authority root ──────────────────────
  // Parents may pre-exist; the leaf must not. `recursive: false` gives EEXIST
  // on an existing object instead of silently adopting a foreign directory.
  ensureWorkspaceParentChain(dirname(authorityRoot));
  const platformCapabilityRecord = requireFilesystemCapabilities(
    dirname(authorityRoot),
    "workspace-create",
    [
      "lstat_dev_ino",
      "o_nofollow",
      "o_excl",
      "symlink_detection",
      "cooperative_lockfile",
      "ownership_permission",
    ]
  );
  try {
    mkdirSync(authorityRoot, { recursive: false, mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(
        `createWorktree: workspace authority root already exists at ${authorityRoot} — ` +
          `refusing to adopt an object Aegis did not create`
      );
    }
    throw err;
  }

  // ── 3. capture the full authority set ───────────────────────────────────
  const inspection = inspectAnchorChain(authorityRoot);
  const authorityRootIdentity = observeIdentity(authorityRoot);
  const authorityParentIdentity = observeIdentity(dirname(authorityRoot));
  if (authorityRootIdentity === null || authorityParentIdentity === null) {
    throw new Error(
      `createWorktree: cannot capture identity of the authority root ${authorityRoot}`
    );
  }
  const lockPath = acquireWorkspaceLock(authorityRoot);
  const authorityRootGeneration = writeWorkspaceGeneration(authorityRoot);

  // ── 4. still the same object, still empty ───────────────────────────────
  assertAuthorityRootUnchangedAndEmpty(authorityRoot, authorityRootIdentity);

  const base: WorktreeContext = {
    executionId,
    nodeId,
    workspaceAuthorityRoot: authorityRoot,
    checkoutRoot,
    isGitWorktree: false,
    approvedRoot,
    authorityRootIdentity,
    authorityRootGeneration,
    authorityParentIdentity,
    lockPath,
    platformCapabilityRecord,
    status: "ready",
  };

  if (!isInsideGitRepo(targetDir, runner)) {
    // Plain-directory workspace: Aegis creates the checkout dir itself, so it
    // owns every object here and no external sub-operation is involved.
    mkdirSync(checkoutRoot, { recursive: false, mode: 0o700 });
    return base;
  }

  let baseBranch: string | undefined;
  try {
    baseBranch = runner("git", ["-C", targetDir, "rev-parse", "--abbrev-ref", "HEAD"]).trim();
  } catch {
    baseBranch = undefined;
  }
  const commitish = opts.commitish ?? "HEAD";

  // ── 5/6. bounded external Git sub-operation (§3 def. 14) ────────────────
  // Git's internal mutations are NOT Aegis-controlled mutations and receive no
  // invented per-mutation checkpoints. Its exit status is not authority.
  let gitFailed: string | null = null;
  try {
    runner("git", [
      "-C", targetDir,
      "worktree", "add",
      checkoutRoot,
      "-b", worktreeBranch(executionId, nodeId, branchPrefix),
      commitish,
    ]);
  } catch (err) {
    gitFailed = err instanceof Error ? err.message : String(err);
  }

  // ── 7. post-invocation checkpoint, before ANY trust ─────────────────────
  // The chain captured at step 3 is carried across the Git boundary and
  // compared. It is load-bearing: without it a replaced higher ancestor is
  // simply re-inspected and re-adopted as authority.
  const contradiction =
    gitFailed ?? postInvocationContradiction(
      authorityRoot,
      authorityRootIdentity,
      authorityRootGeneration,
      authorityParentIdentity,
      inspection,
      checkoutRoot
    );

  if (contradiction !== null) {
    // ── 8. retain by default; no recursive cleanup; truthful report ───────
    return {
      ...base,
      isGitWorktree: true,
      ...(baseBranch ? { baseBranch } : {}),
      status: "partial_retained",
      contradiction,
    };
  }

  return {
    ...base,
    isGitWorktree: true,
    ...(baseBranch ? { baseBranch } : {}),
    status: "ready",
  };
}

/** Confirm the authority root is the captured object and still holds nothing. */
function assertAuthorityRootUnchangedAndEmpty(
  authorityRoot: string,
  captured: IdentitySnapshot
): void {
  const now = observeIdentity(authorityRoot);
  if (now === null) {
    throw new Error(`createWorktree: authority root ${authorityRoot} vanished after creation`);
  }
  if (!sameObject(now, captured)) {
    throw new Error(
      `createWorktree: authority root ${authorityRoot} was replaced between creation and capture`
    );
  }
  const entries = readdirSync(authorityRoot).filter(
    e => e !== WORKSPACE_LOCK_NAME && e !== WORKSPACE_GENERATION_NAME
  );
  if (entries.length > 0) {
    throw new Error(
      `createWorktree: authority root ${authorityRoot} is not empty (${entries.join(", ")})`
    );
  }
}

/**
 * Re-observe everything the operation depends on after Git exits. Returns the
 * exact contradiction, or null when every observable still agrees.
 *
 * Only mechanically observable postconditions are validated. No claim is made
 * about which descendants Git created.
 */
function postInvocationContradiction(
  authorityRoot: string,
  capturedRoot: IdentitySnapshot,
  capturedGeneration: string,
  capturedParent: IdentitySnapshot,
  capturedChain: AnchorChainInspection,
  checkoutRoot: string
): string | null {
  const rootNow = observeIdentity(authorityRoot);
  if (rootNow === null) return `workspace authority root ${authorityRoot} disappeared`;
  if (rootNow.type === "symlink") return `workspace authority root ${authorityRoot} became a symlink`;
  if (!sameObject(rootNow, capturedRoot) || !holdsGeneration(authorityRoot, capturedGeneration)) {
    return `workspace authority root ${authorityRoot} was replaced during the Git sub-operation`;
  }

  const parentNow = observeIdentity(dirname(authorityRoot));
  if (parentNow === null) return `parent of ${authorityRoot} disappeared`;
  if (!sameObject(parentNow, capturedParent)) {
    return `parent generation of ${authorityRoot} changed during the Git sub-operation`;
  }

  // The complete chain must still be the chain that was captured. Re-inspecting
  // and accepting whatever comes back would re-adopt a substituted grandparent
  // (or any higher ancestor) as authority: the root and its immediate parent
  // can both be untouched while an ancestor above them has been replaced.
  let chainNow: AnchorChainInspection;
  try {
    chainNow = inspectAnchorChain(authorityRoot);
  } catch (err) {
    return `anchor chain contradiction: ${err instanceof Error ? err.message : String(err)}`;
  }
  const chainContradiction = anchorChainContradiction(capturedChain, chainNow);
  if (chainContradiction !== null) {
    return `anchor chain contradiction: ${chainContradiction} during the Git sub-operation`;
  }

  const checkoutNow = observeIdentity(checkoutRoot);
  if (checkoutNow === null) {
    return `git reported success but ${checkoutRoot} does not exist — command success is not filesystem authority`;
  }
  if (checkoutNow.type === "symlink") {
    return `checkout root ${checkoutRoot} is a symlink`;
  }
  if (checkoutNow.type !== "dir") {
    return `checkout root ${checkoutRoot} is a ${checkoutNow.type}, not a directory`;
  }
  try {
    assertContained(authorityRoot, checkoutRoot);
  } catch (err) {
    return `checkout containment contradiction: ${err instanceof Error ? err.message : String(err)}`;
  }
  return null;
}

/**
 * Decide, from observation alone, what the captured authority still supports
 * after the Git sub-operation exited.
 *
 * `removed: true` is POSITIVE evidence and never a bare pathname absence: the
 * approved-root chain and the captured parent generation must still hold, and
 * only then does the captured root object's disappearance from its captured
 * pathname prove removal. Anything else is a contradiction, and a contradiction
 * forbids every further destructive step.
 */
function postGitCleanupState(
  authority: CleanupAuthoritySnapshot,
  authorityRoot: string,
  generation: string | undefined
): { contradiction: string | null; removed: boolean } {
  try {
    revalidateCleanupParentAuthority(authority);
  } catch (err) {
    return {
      contradiction: err instanceof Error ? err.message : String(err),
      removed: false,
    };
  }

  let rootNow: IdentitySnapshot | null;
  try {
    rootNow = observeIdentity(authority.target.physicalRoot);
  } catch (err) {
    return {
      contradiction: `cannot observe ${authorityRoot} after the Git sub-operation: ` +
        `${err instanceof Error ? err.message : String(err)}`,
      removed: false,
    };
  }
  if (rootNow === null) return { contradiction: null, removed: true };
  if (rootNow.type !== "dir") {
    return {
      contradiction: `workspace authority root ${authorityRoot} is a ${rootNow.type}, not a directory`,
      removed: false,
    };
  }
  if (!sameObject(rootNow, authority.rootIdentity) ||
      !holdsGeneration(authority.target.physicalRoot, generation)) {
    return {
      contradiction: `workspace authority root ${authorityRoot} was replaced during the Git sub-operation`,
      removed: false,
    };
  }
  return { contradiction: null, removed: false };
}

/**
 * True when the directory still holds the generation token written at
 * creation. A directory removed and re-created at the same path may be given
 * the same device and inode, so the identity comparison alone cannot show a
 * replacement; the missing token does.
 */
function holdsGeneration(root: string, generation: string | undefined): boolean {
  try {
    assertWorkspaceGeneration(root, generation);
    return true;
  } catch {
    return false;
  }
}

/** Cooperative per-workspace lock (C12). Hygiene, never a security boundary. */
export const WORKSPACE_LOCK_NAME = ".aegis-workspace.lock";

function acquireWorkspaceLock(authorityRoot: string): string {
  const lockPath = join(authorityRoot, WORKSPACE_LOCK_NAME);
  const fd = openSync(lockPath, "wx", 0o600); // O_EXCL (C9)
  try {
    writeSync(fd, Buffer.from(`${process.pid}\n`, "utf8"));
  } finally {
    closeSync(fd);
  }
  return lockPath;
}

/**
 * Remove a workspace, reporting truthfully what actually happened.
 *
 * Cleanup is STEPWISE and PROTECTED (ADR-004 B2-003 A(i)): the target is
 * canonicalized and constrained to the approved workspaces root, its identity
 * is matched against the one captured at creation, and each entry is removed
 * by its own single syscall preceded by its own mutation checkpoint. On any
 * contradiction the remaining state is RETAINED and reported (A(ii)) rather
 * than force-deleted.
 *
 * The previous implementation called `rmSync(path, { recursive: true, force:
 * true })` on a path read from persisted context. That is an opaque recursive
 * deletion, which B2-003 declares unsupported here because the per-entry
 * mutations happen inside one call with no interposed revalidation — and it
 * obeyed an untrusted persisted path with no ownership check at all.
 *
 * Idempotent: a missing workspace reports `absent`.
 */
export function cleanupWorktree(
  ctx: WorktreeContext,
  opts: CleanupWorktreeOptions = {}
): CleanupOutcome {
  const runner = opts.runner ?? defaultRunner;
  const branchPrefix = opts.branchPrefix ?? "aegis/";
  // The approved root bounds every destructive step. Falling back to the
  // workspace's own parent keeps callers that never set one constrained to a
  // single directory instead of unbounded.
  const approvedRoot =
    opts.approvedRoot ?? ctx.approvedRoot ?? dirname(resolve(ctx.workspaceAuthorityRoot));

  const ownership = {
    approvedRoot,
    executionId: ctx.executionId,
    ...(ctx.authorityRootIdentity ? { expectedTargetIdentity: ctx.authorityRootIdentity } : {}),
    ...(ctx.authorityRootGeneration ? { expectedGeneration: ctx.authorityRootGeneration } : {}),
  };

  // The audit boundary must carry the exact authority-root identity. Without
  // it, even invoking Git's removal path could mutate a replacement workspace,
  // so retain before any external or Aegis-controlled mutation.
  if (!ctx.authorityRootIdentity) {
    return protectedCleanup(ctx.workspaceAuthorityRoot, ownership);
  }

  if (ctx.isGitWorktree) {
    const targetDir = opts.targetDir ?? process.cwd();
    // Git is destructive at this boundary. Prove the recorded authority root,
    // parent generation, complete anchor chain, containment, and fixed checkout
    // bridge identity BEFORE invoking it; a post-Git check cannot undo foreign
    // data already removed by `git worktree remove --force`.
    let authority: CleanupAuthoritySnapshot;
    try {
      authority = captureCleanupAuthority(ctx.workspaceAuthorityRoot, ownership);
      revalidateCleanupAuthority(authority);
      const expectedCheckout = join(authority.target.physicalRoot, CHECKOUT_DIR_NAME);
      if (resolve(ctx.checkoutRoot) !== resolve(join(ctx.workspaceAuthorityRoot, CHECKOUT_DIR_NAME))) {
        throw new Error("workspace checkout path is not the fixed authority-root child");
      }
      assertContained(authority.target.physicalRoot, expectedCheckout);
      const checkoutIdentity = observeIdentity(expectedCheckout);
      if (checkoutIdentity === null || checkoutIdentity.type !== "dir") {
        throw new Error("workspace checkout bridge identity is unavailable or not a directory");
      }
      requireFilesystemCapabilities(authority.target.physicalRoot, "workspace-git-cleanup", [
        "lstat_dev_ino", "o_nofollow", "symlink_detection", "ownership_permission",
      ]);
      revalidateCleanupAuthority(authority);
      const checkoutNow = observeIdentity(expectedCheckout);
      if (checkoutNow === null || checkoutNow.type !== "dir" ||
          !sameObject(checkoutNow, checkoutIdentity)) {
        throw new Error("workspace checkout bridge identity changed before Git removal");
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const now = new Date().toISOString();
      return {
        status: "retained",
        reason: `workspace Git cleanup authority refused: ${reason}`,
        evidence: {
          target: resolve(ctx.workspaceAuthorityRoot),
          approvedRoot: resolve(approvedRoot),
          executionId: ctx.executionId,
          removed: [],
          preserved: [{ path: resolve(ctx.workspaceAuthorityRoot), reason }],
          startedAt: now,
          finishedAt: now,
        },
      };
    }
    let gitRemoved = false;
    try {
      // Bounded external tool sub-operation (ADR-004 §3 def. 14). Git's own
      // internal mutations are not Aegis-controlled mutations and receive no
      // invented checkpoint coverage; its exit status is not filesystem
      // authority, which is why the post-invocation check below is what
      // decides the reported outcome.
      runner("git", ["-C", targetDir, "worktree", "remove", "--force", ctx.checkoutRoot]);
      gitRemoved = true;
    } catch {
      gitRemoved = false;
    }

    // Post-invocation checkpoint (B2-007 A.4), BEFORE any further destructive
    // work. `git branch -D` is additional destructive Git work: running it here
    // on a contradictory postcondition destroyed a branch whose workspace had
    // already been replaced underneath the operation. Nothing else may run
    // until this checkpoint passes.
    const postGit = postGitCleanupState(authority, ctx.workspaceAuthorityRoot, ctx.authorityRootGeneration);
    if (postGit.contradiction !== null) {
      const now = new Date().toISOString();
      return {
        status: "retained",
        reason: `workspace Git cleanup postcondition contradicted: ${postGit.contradiction}`,
        evidence: {
          target: resolve(ctx.workspaceAuthorityRoot),
          approvedRoot: resolve(approvedRoot),
          executionId: ctx.executionId,
          removed: [],
          preserved: [{ path: resolve(ctx.workspaceAuthorityRoot), reason: postGit.contradiction }],
          startedAt: now,
          finishedAt: now,
        },
      };
    }

    // Only now, with every post-Git authority checkpoint passed, is further
    // destructive Git work permitted. Best-effort branch delete — never fatal
    // (branch may be checked out / gone).
    try {
      runner("git", ["-C", targetDir, "branch", "-D", worktreeBranch(ctx.executionId, ctx.nodeId, branchPrefix)]);
    } catch {
      /* ignore */
    }

    if (postGit.removed) {
      // Positive evidence, not a bare `existsSync`: the approved-root chain and
      // the exact captured parent generation still hold, and the captured root
      // object is no longer present at its captured pathname.
      return { status: "absent", target: resolve(ctx.workspaceAuthorityRoot) };
    }
    if (gitRemoved) {
      // Git reported success but the tree is still present — a contradictory
      // postcondition. Fall through to protected cleanup rather than trusting
      // either signal.
      process.stderr.write(
        `[aegis] worktree-manager: git reported removal of ${ctx.checkoutRoot} but the authority root still exists; ` +
          `falling back to stepwise protected cleanup\n`
      );
    }
    return protectedCleanup(ctx.workspaceAuthorityRoot, ownership);
  }

  return protectedCleanup(ctx.workspaceAuthorityRoot, ownership);
}

// ─── Path safety ──────────────────────────────────────────────────────────────

/**
 * Resolve `fileName` inside `workspace`, rejecting any path that escapes it
 * (`..`, absolute paths, etc.). Reuses the delivery-adapter SEC-3 guard so a
 * node "can never write outside its assigned workspace".
 */
export function safeWorkspacePath(workspace: string, fileName: string): string {
  return safePath(workspace, fileName);
}
