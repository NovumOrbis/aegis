/**
 * Cleanup ordering and absence-as-success regressions
 * (third cycle, RC-6 — rows RB3-04 and RA3x-B, the only defect both third-cycle
 * reviewers independently reproduced).
 *
 * RB3-04 / RA3x-B: `cleanupWorktree` ran `git branch -D` immediately after
 * `git worktree remove --force`, i.e. BEFORE the post-invocation checkpoint.
 * Review A drove it with an injected runner that replaced the authority root
 * during `worktree remove`; the recorded call sequence was
 * `worktree remove --force` then `branch -D`, both completing before the
 * contradiction was detected and the result reported as `retained`. Separately,
 * an absent root returned `status: "absent"` from a bare `existsSync`, i.e.
 * removal was claimed without ever having been verified.
 *
 * These tests assert the Git call SEQUENCE, not just the reported status.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { cleanupWorktree, createWorktree, type ShellRunner } from "./worktree-manager.js";

interface RunCall {
  cmd: string;
  args: string[];
}

let dir: string;
let workspacesRoot: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aegis-cleanup-order-"));
  workspacesRoot = join(dir, "workspaces");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/**
 * A recording git runner. `onRemove` fires while `git worktree remove` is
 * "running" — the exact window Review A exploited.
 */
function recordingRunner(opts: {
  calls: RunCall[];
  onRemove?: () => void;
  removeMaterializes?: boolean;
}): ShellRunner {
  return (cmd, args) => {
    opts.calls.push({ cmd, args });
    if (args.includes("--is-inside-work-tree")) return "true";
    if (args.includes("--abbrev-ref")) return "main";
    if (args.includes("worktree") && args.includes("add")) {
      const path = args[args.indexOf("add") + 1];
      if (path) mkdirSync(path, { recursive: true });
      return "";
    }
    if (args.includes("worktree") && args.includes("remove")) {
      if (opts.removeMaterializes !== false) {
        const path = args[args.indexOf("remove") + 1] ?? args.at(-1);
        if (path && existsSync(path)) rmSync(path, { recursive: true, force: true });
      }
      opts.onRemove?.();
      return "";
    }
    return "";
  };
}

/** Git calls made after cleanup started, in order. */
function gitCallsDuringCleanup(calls: RunCall[], from: number): string[][] {
  return calls.slice(from).map((call) => call.args);
}

function isBranchDelete(args: string[]): boolean {
  return args.includes("branch") && args.includes("-D");
}

describe("RB3-04 / RA3x-B — no destructive Git work before the post-Git checkpoint", () => {
  it("runs zero further Git commands when the root is replaced during worktree remove", () => {
    const calls: RunCall[] = [];
    let authorityRoot = "";
    const runner = recordingRunner({
      calls,
      removeMaterializes: false,
      onRemove: () => {
        // Replace the captured authority root with a different object while
        // Git is mid-removal — the reproduced attack.
        rmSync(authorityRoot, { recursive: true, force: true });
        mkdirSync(authorityRoot, { recursive: true, mode: 0o700 });
        writeFileSync(join(authorityRoot, "foreign-victim.txt"), "KEEP", "utf8");
      },
    });
    const ctx = createWorktree("exec_replaced", "n1", {
      workspacesRoot,
      targetDir: dir,
      runner,
    });
    authorityRoot = ctx.workspaceAuthorityRoot;

    const from = calls.length;
    const result = cleanupWorktree(ctx, { targetDir: dir, runner });

    expect(result.status).toBe("retained");
    const during = gitCallsDuringCleanup(calls, from);
    // `worktree remove` is the only destructive Git call permitted; the
    // contradiction must stop everything after it.
    expect(during.filter(isBranchDelete)).toEqual([]);
    expect(during.at(-1)).toEqual(
      expect.arrayContaining(["worktree", "remove", "--force"])
    );
    // The foreign object that replaced the root is untouched.
    expect(readFileSync(join(authorityRoot, "foreign-victim.txt"), "utf8")).toBe("KEEP");
  });

  it("runs zero further Git commands when the parent generation changes during remove", () => {
    const calls: RunCall[] = [];
    let parentDir = "";
    const runner = recordingRunner({
      calls,
      onRemove: () => {
        // Swap the parent generation for a different directory object. The
        // authority root's pathname then resolves under an object that was
        // never captured, so nothing about removal can be concluded.
        renameSync(parentDir, `${parentDir}-parked`);
        mkdirSync(parentDir, { recursive: true, mode: 0o700 });
      },
    });
    const ctx = createWorktree("exec_parentswap", "n1", {
      workspacesRoot,
      targetDir: dir,
      runner,
    });
    parentDir = join(workspacesRoot, "exec_parentswap");

    const from = calls.length;
    const result = cleanupWorktree(ctx, { targetDir: dir, runner });

    // Absence at the pathname is NOT verified removal: the parent generation
    // that would have proven it no longer holds.
    expect(result.status).toBe("retained");
    if (result.status === "retained") {
      expect(result.reason).toMatch(/parent generation changed/);
    }
    expect(gitCallsDuringCleanup(calls, from).filter(isBranchDelete)).toEqual([]);
  });

  it("reports absent only with positive evidence, and only then deletes the branch", () => {
    const calls: RunCall[] = [];
    let authorityRoot = "";
    // A third party removes the authority root while Git is mid-removal — the
    // captured parent generation is untouched, so the disappearance of the
    // captured object is provable rather than merely observed.
    const runner = recordingRunner({
      calls,
      onRemove: () => rmSync(authorityRoot, { recursive: true, force: true }),
    });
    const ctx = createWorktree("exec_clean", "n1", {
      workspacesRoot,
      targetDir: dir,
      runner,
    });
    authorityRoot = ctx.workspaceAuthorityRoot;
    const from = calls.length;

    const result = cleanupWorktree(ctx, { targetDir: dir, runner });

    expect(result.status).toBe("absent");
    const during = gitCallsDuringCleanup(calls, from);
    const removeIndex = during.findIndex(
      (args) => args.includes("worktree") && args.includes("remove")
    );
    const branchIndex = during.findIndex(isBranchDelete);
    expect(removeIndex).toBeGreaterThanOrEqual(0);
    // The branch delete happens, but strictly after the removal call and only
    // because the post-Git checkpoint passed.
    expect(branchIndex).toBeGreaterThan(removeIndex);
    expect(during[branchIndex]).toContain("aegis/exec_clean-n1");
  });

  it("still deletes the branch on the ordinary success path", () => {
    const calls: RunCall[] = [];
    const runner = recordingRunner({ calls });
    const ctx = createWorktree("exec_ok", "n1", {
      workspacesRoot,
      targetDir: dir,
      runner,
    });
    const from = calls.length;

    const result = cleanupWorktree(ctx, { targetDir: dir, runner });

    expect(["removed", "absent"]).toContain(result.status);
    const during = gitCallsDuringCleanup(calls, from);
    expect(during.some(isBranchDelete)).toBe(true);
    expect(existsSync(ctx.workspaceAuthorityRoot)).toBe(false);
  });
});
