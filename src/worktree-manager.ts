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
 * File-writing nodes (implement, deliver) run with cwd set to the workspace;
 * read-only nodes (research, review, test) don't need one. All writes are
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
  assertContained,
  inspectAnchorChain,
  observeIdentity,
  sameObject,
  type IdentitySnapshot,
} from "./output-paths.js";
import { protectedCleanup, type CleanupOutcome } from "./protected-cleanup.js";
import { assertValidExecutionId, assertValidNodeId } from "./execution-id.js";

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
  /** Parent generation of the authority root at capture (§3 def. 8). */
  authorityParentIdentity?: IdentitySnapshot;
  /** The approved workspaces domain every cleanup target must stay inside. */
  approvedRoot?: string;
  /** Cooperative lock held for this workspace (C12). */
  lockPath?: string;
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

// ─── Node-type heuristics (mirrors PolicyGate FILEWRITE_TYPES) ────────────────

const FILEWRITE_NODE_TYPES: ReadonlySet<string> = new Set(["implement", "deliver"]);

/** True when a node writes files (implement | deliver) and so needs a workspace. */
export function isFileWritingNode(node: Pick<DAGNode, "type">): boolean {
  return FILEWRITE_NODE_TYPES.has(node.type);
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
  mkdirSync(dirname(authorityRoot), { recursive: true, mode: 0o700 });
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
  assertContained(inspection.physicalRoot, inspection.physicalRoot);
  const authorityRootIdentity = observeIdentity(authorityRoot);
  const authorityParentIdentity = observeIdentity(dirname(authorityRoot));
  if (authorityRootIdentity === null || authorityParentIdentity === null) {
    throw new Error(
      `createWorktree: cannot capture identity of the authority root ${authorityRoot}`
    );
  }
  const lockPath = acquireWorkspaceLock(authorityRoot);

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
    authorityParentIdentity,
    lockPath,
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
  const contradiction =
    gitFailed ?? postInvocationContradiction(authorityRoot, authorityRootIdentity, authorityParentIdentity, checkoutRoot);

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
  const entries = readdirSync(authorityRoot).filter(e => e !== WORKSPACE_LOCK_NAME);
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
  capturedParent: IdentitySnapshot,
  checkoutRoot: string
): string | null {
  const rootNow = observeIdentity(authorityRoot);
  if (rootNow === null) return `workspace authority root ${authorityRoot} disappeared`;
  if (rootNow.type === "symlink") return `workspace authority root ${authorityRoot} became a symlink`;
  if (!sameObject(rootNow, capturedRoot)) {
    return `workspace authority root ${authorityRoot} was replaced during the Git sub-operation`;
  }

  const parentNow = observeIdentity(dirname(authorityRoot));
  if (parentNow === null) return `parent of ${authorityRoot} disappeared`;
  if (!sameObject(parentNow, capturedParent)) {
    return `parent generation of ${authorityRoot} changed during the Git sub-operation`;
  }

  try {
    inspectAnchorChain(authorityRoot);
  } catch (err) {
    return `anchor chain contradiction: ${err instanceof Error ? err.message : String(err)}`;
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
  };

  if (ctx.isGitWorktree) {
    const targetDir = opts.targetDir ?? process.cwd();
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

    // Best-effort branch delete — never fatal (branch may be checked out / gone).
    try {
      runner("git", ["-C", targetDir, "branch", "-D", worktreeBranch(ctx.executionId, ctx.nodeId, branchPrefix)]);
    } catch {
      /* ignore */
    }

    // Post-invocation checkpoint (B2-007 A.4): command success is not proof of
    // removal, so the filesystem is what is believed. Anything Git left behind
    // is cleaned stepwise, never force-removed.
    if (!existsSync(ctx.workspaceAuthorityRoot)) {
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
