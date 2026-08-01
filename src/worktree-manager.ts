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
import { existsSync, mkdirSync } from "fs";
import { dirname, isAbsolute, join, resolve } from "path";
import { safePath } from "./delivery-adapters.js";
import type { DAGNode, DAGPlan } from "./decomposer.js";
import { observeIdentity, type IdentitySnapshot } from "./output-paths.js";
import { protectedCleanup, type CleanupOutcome } from "./protected-cleanup.js";
import { assertValidExecutionId } from "./execution-id.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export interface WorktreeContext {
  executionId: string;
  /** Absolute path to the isolated workspace directory. */
  worktreePath: string;
  /** true when backed by a git worktree, false when a plain isolated directory. */
  isGitWorktree: boolean;
  /** The branch HEAD pointed at when the worktree was created (git only). */
  baseBranch?: string;
  /**
   * The workspace root's identity, captured at creation (ADR-004 B2-007 A.1).
   * Cleanup refuses to delete anything that is not this exact object, so a
   * replaced or foreign directory is never removed on the strength of a
   * persisted path alone.
   *
   * NOTE on B2-007 A.1: the ADR asks Aegis to exclusively create the empty
   * workspace root BEFORE invoking Git. `git worktree add <path>` refuses a
   * path that already exists, so for the git-backed path Aegis cannot
   * pre-create the root. The identity is therefore captured at the earliest
   * moment the tool permits — immediately after `git worktree add` returns and
   * before any registration, trust, or audit-authority claim (B2-007 A.4
   * post-invocation checkpoint). This is recorded as a known deviation rather
   * than presented as satisfying A.1.
   */
  rootIdentity?: IdentitySnapshot;
  /** The approved workspaces root every cleanup target must stay inside. */
  approvedRoot?: string;
}

/** Synchronous shell runner: returns trimmed stdout, throws on non-zero exit. */
export type ShellRunner = (cmd: string, args: string[], cwd?: string) => string;

export interface CreateWorktreeOptions {
  /** Base directory for the workspace (a project's `workspacesDir`). Required. */
  workspacesRoot: string;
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
export function worktreeBranch(executionId: string, branchPrefix = "aegis/"): string {
  return `${branchPrefix}${executionId}`;
}

/**
 * Resolve the actual workspace path for a creation request. An absolute
 * `targetPath` that falls OUTSIDE the project tree (the directory containing
 * `workspacesRoot` — i.e. the aegis root) is used directly, so
 * `aegis workspace create exec_abc --target ~/my-project` places the
 * workspace at `~/my-project` rather than nesting it under `.aegis/`. A
 * relative `targetPath`, or one that resolves inside the project tree, falls
 * back to the existing `workspacesRoot/<executionId>` layout.
 */
function resolveWorktreePath(
  workspacesRoot: string,
  executionId: string,
  targetPath?: string
): string {
  if (targetPath && isAbsolute(targetPath)) {
    const resolvedTarget = resolve(targetPath);
    const projectRoot = resolve(dirname(workspacesRoot));
    const isInside = resolvedTarget === projectRoot || resolvedTarget.startsWith(projectRoot + "/");
    if (!isInside) return resolvedTarget;
  }
  return resolve(join(workspacesRoot, executionId));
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
 * Create an isolated workspace for `executionId`. Inside a git repo this is a
 * real `git worktree add <path> -b aegis/<id>`; otherwise a plain directory.
 * The workspace lives at `<workspacesRoot>/<executionId>` in both cases.
 */
export function createWorktree(executionId: string, opts: CreateWorktreeOptions): WorktreeContext {
  // U031: central validation for BOTH the branch name and the workspace path.
  // A leading '-' is rejected there because such a value reaches `git` as bare
  // argv and would be parsed as an option flag.
  assertValidExecutionId(executionId, "createWorktree");
  const runner = opts.runner ?? defaultRunner;
  const targetDir = opts.targetDir ?? process.cwd();
  const branchPrefix = opts.branchPrefix ?? "aegis/";
  const worktreePath = resolveWorktreePath(opts.workspacesRoot, executionId, opts.targetPath);

  if (existsSync(worktreePath)) {
    throw new Error(`createWorktree: workspace already exists at ${worktreePath}`);
  }

  if (isInsideGitRepo(targetDir, runner)) {
    let baseBranch: string | undefined;
    try {
      baseBranch = runner("git", ["-C", targetDir, "rev-parse", "--abbrev-ref", "HEAD"]).trim();
    } catch {
      baseBranch = undefined;
    }
    // git worktree add needs the parent to exist but the leaf to NOT exist.
    if (!existsSync(dirname(worktreePath))) mkdirSync(dirname(worktreePath), { recursive: true, mode: 0o700 });
    runner("git", ["-C", targetDir, "worktree", "add", worktreePath, "-b", worktreeBranch(executionId, branchPrefix)]);
    // Post-invocation checkpoint (B2-007 A.4): capture the exact root identity
    // before anything registers, trusts, or claims authority over this tree.
    const gitRootIdentity = observeIdentity(worktreePath);
    return {
      executionId,
      worktreePath,
      isGitWorktree: true,
      approvedRoot: resolve(opts.workspacesRoot),
      ...(gitRootIdentity ? { rootIdentity: gitRootIdentity } : {}),
      ...(baseBranch ? { baseBranch } : {}),
    };
  }

  // Aegis exclusively creates this root, so the identity is captured at the
  // moment of creation (B2-007 A.1 satisfied on the non-git path).
  mkdirSync(worktreePath, { recursive: true, mode: 0o700 });
  const rootIdentity = observeIdentity(worktreePath);
  return {
    executionId,
    worktreePath,
    isGitWorktree: false,
    approvedRoot: resolve(opts.workspacesRoot),
    ...(rootIdentity ? { rootIdentity } : {}),
  };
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
    opts.approvedRoot ?? ctx.approvedRoot ?? dirname(resolve(ctx.worktreePath));

  const ownership = {
    approvedRoot,
    executionId: ctx.executionId,
    ...(ctx.rootIdentity ? { expectedTargetIdentity: ctx.rootIdentity } : {}),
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
      runner("git", ["-C", targetDir, "worktree", "remove", "--force", ctx.worktreePath]);
      gitRemoved = true;
    } catch {
      gitRemoved = false;
    }

    // Best-effort branch delete — never fatal (branch may be checked out / gone).
    try {
      runner("git", ["-C", targetDir, "branch", "-D", worktreeBranch(ctx.executionId, branchPrefix)]);
    } catch {
      /* ignore */
    }

    // Post-invocation checkpoint (B2-007 A.4): command success is not proof of
    // removal, so the filesystem is what is believed. Anything Git left behind
    // is cleaned stepwise, never force-removed.
    if (!existsSync(ctx.worktreePath)) {
      return { status: "absent", target: resolve(ctx.worktreePath) };
    }
    if (gitRemoved) {
      // Git reported success but the tree is still present — a contradictory
      // postcondition. Fall through to protected cleanup rather than trusting
      // either signal.
      process.stderr.write(
        `[aegis] worktree-manager: git reported removal of ${ctx.worktreePath} but it still exists; ` +
          `falling back to stepwise protected cleanup\n`
      );
    }
    return protectedCleanup(ctx.worktreePath, ownership);
  }

  return protectedCleanup(ctx.worktreePath, ownership);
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
