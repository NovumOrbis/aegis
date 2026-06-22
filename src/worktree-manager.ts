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
import { existsSync, mkdirSync, rmSync } from "fs";
import { dirname, isAbsolute, join, resolve } from "path";
import { safePath } from "./delivery-adapters.js";
import type { DAGNode, DAGPlan } from "./decomposer.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export interface WorktreeContext {
  executionId: string;
  /** Absolute path to the isolated workspace directory. */
  worktreePath: string;
  /** true when backed by a git worktree, false when a plain isolated directory. */
  isGitWorktree: boolean;
  /** The branch HEAD pointed at when the worktree was created (git only). */
  baseBranch?: string;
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
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(executionId)) {
    throw new Error(`createWorktree: invalid executionId "${executionId}"`);
  }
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
    return {
      executionId,
      worktreePath,
      isGitWorktree: true,
      ...(baseBranch ? { baseBranch } : {}),
    };
  }

  mkdirSync(worktreePath, { recursive: true, mode: 0o700 });
  return { executionId, worktreePath, isGitWorktree: false };
}

/**
 * Remove a workspace. For a git worktree this runs `git worktree remove --force`
 * and deletes the `aegis/<id>` branch (best-effort); for a plain directory it
 * recursively removes the path. Idempotent — a missing workspace is a no-op.
 */
export function cleanupWorktree(ctx: WorktreeContext, opts: CleanupWorktreeOptions = {}): void {
  const runner = opts.runner ?? defaultRunner;
  const branchPrefix = opts.branchPrefix ?? "aegis/";

  if (ctx.isGitWorktree) {
    const targetDir = opts.targetDir ?? process.cwd();
    try {
      runner("git", ["-C", targetDir, "worktree", "remove", "--force", ctx.worktreePath]);
    } catch {
      // Fall back to a plain rm so a half-registered worktree still gets cleaned.
      if (existsSync(ctx.worktreePath)) rmSync(ctx.worktreePath, { recursive: true, force: true });
    }
    // Best-effort branch delete — never fatal (branch may be checked out / gone).
    try {
      runner("git", ["-C", targetDir, "branch", "-D", worktreeBranch(ctx.executionId, branchPrefix)]);
    } catch {
      /* ignore */
    }
    return;
  }

  if (existsSync(ctx.worktreePath)) rmSync(ctx.worktreePath, { recursive: true, force: true });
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
