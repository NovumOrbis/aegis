/**
 * Tests for v4.3 git-worktree isolation (worktree-manager). The git/shell layer
 * is an injectable ShellRunner, so these never touch a real repo unless the test
 * explicitly exercises the plain-directory (non-git) path on the filesystem.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync, rmSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import {
  createWorktree,
  cleanupWorktree,
  isInsideGitRepo,
  isFileWritingNode,
  planHasFileWrites,
  shouldIsolate,
  workspaceForNode,
  safeWorkspacePath,
  worktreeBranch,
  type ShellRunner,
  type WorktreeContext,
} from "./worktree-manager.js";
import type { DAGNode, DAGPlan } from "./decomposer.js";

let dir: string;
let workspacesRoot: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aegis-wt-"));
  workspacesRoot = join(dir, "workspaces");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// ── A recording fake git runner ──
interface RunCall { cmd: string; args: string[]; cwd?: string }
function fakeGitRunner(opts: { inGit: boolean; head?: string; calls?: RunCall[] }): ShellRunner {
  return (cmd, args, cwd) => {
    opts.calls?.push({ cmd, args, ...(cwd ? { cwd } : {}) });
    if (args.includes("--is-inside-work-tree")) return opts.inGit ? "true" : "false";
    if (args.includes("--abbrev-ref")) return opts.head ?? "main";
    if (args.includes("worktree") && args.includes("add")) {
      // Emulate `git worktree add <path>` materializing the directory.
      const path = args[args.indexOf("add") + 1];
      if (path) mkdirSync(path, { recursive: true });
      return "";
    }
    return "";
  };
}

function node(overrides: Partial<DAGNode> = {}): DAGNode {
  return {
    id: "n1", name: "N", description: "d", type: "implement",
    depends_on: [], risk_level: "L2", estimated_tokens: 1000, ...overrides,
  };
}
function plan(nodes: DAGNode[]): DAGPlan {
  return { goal: "g", risk_level: "L2", nodes };
}

// ─── Node-type heuristics ──────────────────────────────────────────────────────

describe("node-type heuristics", () => {
  it("isFileWritingNode is true for implement & deliver, false otherwise", () => {
    expect(isFileWritingNode(node({ type: "implement" }))).toBe(true);
    expect(isFileWritingNode(node({ type: "deliver" }))).toBe(true);
    expect(isFileWritingNode(node({ type: "research" }))).toBe(false);
    expect(isFileWritingNode(node({ type: "review" }))).toBe(false);
    expect(isFileWritingNode(node({ type: "test" }))).toBe(false);
  });

  it("planHasFileWrites detects any implement/deliver node", () => {
    expect(planHasFileWrites(plan([node({ type: "research" }), node({ type: "implement" })]))).toBe(true);
    expect(planHasFileWrites(plan([node({ type: "research" }), node({ type: "review" })]))).toBe(false);
  });

  it("shouldIsolate is true for a file-writing plan, false when --in-place or read-only", () => {
    const writePlan = plan([node({ type: "implement" })]);
    const readPlan = plan([node({ type: "research" }), node({ type: "review" })]);
    expect(shouldIsolate(writePlan)).toBe(true);
    expect(shouldIsolate(writePlan, { inPlace: true })).toBe(false);
    expect(shouldIsolate(readPlan)).toBe(false);
  });

  it("workspaceForNode returns the workspace only for file-writing nodes", () => {
    expect(workspaceForNode(node({ type: "implement" }), "/ws")).toBe("/ws");
    expect(workspaceForNode(node({ type: "deliver" }), "/ws")).toBe("/ws");
    expect(workspaceForNode(node({ type: "research" }), "/ws")).toBeUndefined();
    // No active workspace → undefined regardless of type.
    expect(workspaceForNode(node({ type: "implement" }), undefined)).toBeUndefined();
  });
});

// ─── isInsideGitRepo ───────────────────────────────────────────────────────────

describe("isInsideGitRepo", () => {
  it("returns true when git reports inside-work-tree", () => {
    expect(isInsideGitRepo(dir, fakeGitRunner({ inGit: true }))).toBe(true);
  });
  it("returns false when git reports false", () => {
    expect(isInsideGitRepo(dir, fakeGitRunner({ inGit: false }))).toBe(false);
  });
  it("returns false (never throws) when git errors", () => {
    const throwing: ShellRunner = () => { throw new Error("not a git repo"); };
    expect(isInsideGitRepo(dir, throwing)).toBe(false);
  });
});

// ─── createWorktree ────────────────────────────────────────────────────────────

describe("createWorktree", () => {
  it("creates a git worktree (with branch) when target is inside a git repo", () => {
    const calls: RunCall[] = [];
    const ctx = createWorktree("exec_git1", "n1", {
      workspacesRoot, targetDir: dir, runner: fakeGitRunner({ inGit: true, head: "develop", calls }),
    });
    expect(ctx.isGitWorktree).toBe(true);
    expect(ctx.baseBranch).toBe("develop");
    expect(ctx.workspaceAuthorityRoot).toBe(resolve(join(workspacesRoot, "exec_git1", "n1")));
    // It issued `git worktree add <authority-root>/checkout -b aegis/exec_git1-n1 HEAD`.
    const add = calls.find((c) => c.args.includes("worktree") && c.args.includes("add"));
    expect(add).toBeDefined();
    expect(add!.args).toContain("-b");
    expect(add!.args).toContain("aegis/exec_git1-n1");
    // Git is pointed at the CHECKOUT child, never at the authority root.
    expect(add!.args).toContain(join(ctx.workspaceAuthorityRoot, "checkout"));
    expect(add!.args).not.toContain(ctx.workspaceAuthorityRoot);
  });

  it("creates a plain isolated directory when target is NOT a git repo", () => {
    const ctx = createWorktree("exec_plain1", "n1", {
      workspacesRoot, targetDir: dir, runner: fakeGitRunner({ inGit: false }),
    });
    expect(ctx.isGitWorktree).toBe(false);
    expect(ctx.baseBranch).toBeUndefined();
    expect(existsSync(ctx.workspaceAuthorityRoot)).toBe(true);
    expect(ctx.workspaceAuthorityRoot).toBe(resolve(join(workspacesRoot, "exec_plain1", "n1")));
  });

  it("rejects an invalid execution id", () => {
    // U031/U032: the central validator refuses before any path or branch is
    // built, and the runner must record ZERO mutating commands.
    const seen: string[][] = [];
    const recordingRunner = (cmd: string, args: string[]): string => {
      seen.push([cmd, ...args]);
      return "";
    };
    for (const bad of ["../escape", "a/b", "a\\b", "", "-flag", "x".repeat(65), "a b", "a.b"]) {
      expect(() => createWorktree(bad, "n1", { workspacesRoot, runner: recordingRunner }))
        .toThrow(/invalid execution id/);
    }
    expect(seen.filter(c => c.includes("worktree") || c.includes("branch"))).toEqual([]);
  });

  it("refuses to clobber an existing workspace", () => {
    createWorktree("exec_dup", "n1", { workspacesRoot, runner: fakeGitRunner({ inGit: false }) });
    expect(() => createWorktree("exec_dup", "n1", { workspacesRoot, runner: fakeGitRunner({ inGit: false }) }))
      .toThrow(/already exists/);
  });

  it("refuses a symlinked workspace parent before creating anything through it", () => {
    const outside = join(dir, "outside");
    const redirect = join(dir, "redirect");
    mkdirSync(outside);
    symlinkSync(outside, redirect);

    expect(() => createWorktree("exec_parentlink", "n1", {
      workspacesRoot: join(redirect, "workspaces"),
      targetDir: dir,
      runner: fakeGitRunner({ inGit: false }),
    })).toThrow(/symlink|platform alias/);
    expect(existsSync(join(outside, "workspaces"))).toBe(false);
  });
});

// ─── createWorktree — targetPath (--target) ────────────────────────────────────

describe("createWorktree — targetPath", () => {
  it("uses an absolute targetPath directly when it is outside the project tree", () => {
    const external = mkdtempSync(join(tmpdir(), "aegis-ext-"));
    rmSync(external, { recursive: true, force: true }); // must not exist yet (plain-dir path)
    try {
      const ctx = createWorktree("exec_ext1", "n1", {
        workspacesRoot, targetDir: dir, targetPath: external, runner: fakeGitRunner({ inGit: false }),
      });
      expect(ctx.workspaceAuthorityRoot).toBe(resolve(join(external, "exec_ext1", "n1")));
      expect(ctx.workspaceAuthorityRoot).not.toContain(workspacesRoot);
    } finally {
      rmSync(external, { recursive: true, force: true });
    }
  });

  it("still resolves under workspacesRoot for a relative targetPath", () => {
    const ctx = createWorktree("exec_rel1", "n1", {
      workspacesRoot, targetDir: dir, targetPath: "some/relative/dir", runner: fakeGitRunner({ inGit: false }),
    });
    expect(ctx.workspaceAuthorityRoot).toBe(resolve(join(workspacesRoot, "exec_rel1", "n1")));
  });

  it("still resolves under workspacesRoot for an absolute targetPath inside the project tree", () => {
    const internal = join(dir, "somewhere-inside");
    const ctx = createWorktree("exec_int1", "n1", {
      workspacesRoot, targetDir: dir, targetPath: internal, runner: fakeGitRunner({ inGit: false }),
    });
    expect(ctx.workspaceAuthorityRoot).toBe(resolve(join(workspacesRoot, "exec_int1", "n1")));
  });
});

// ─── cleanupWorktree ───────────────────────────────────────────────────────────

describe("cleanupWorktree", () => {
  it("removes a plain directory workspace from disk", () => {
    const ctx = createWorktree("exec_rm", "n1", { workspacesRoot, runner: fakeGitRunner({ inGit: false }) });
    writeFileSync(join(ctx.workspaceAuthorityRoot, "file.txt"), "x", "utf8");
    expect(existsSync(ctx.workspaceAuthorityRoot)).toBe(true);
    cleanupWorktree(ctx);
    expect(existsSync(ctx.workspaceAuthorityRoot)).toBe(false);
  });

  it("runs `git worktree remove --force` and deletes the branch for a git worktree", () => {
    const calls: RunCall[] = [];
    const runner = fakeGitRunner({ inGit: true, head: "main", calls });
    const ctx = createWorktree("exec_gitrm", "n1", {
      workspacesRoot, targetDir: dir, runner,
    });
    cleanupWorktree(ctx, { targetDir: dir, runner });
    const remove = calls.find((c) => c.args.includes("worktree") && c.args.includes("remove"));
    expect(remove).toBeDefined();
    expect(remove!.args).toContain("--force");
    const branchDel = calls.find((c) => c.args.includes("branch") && c.args.includes("-D"));
    expect(branchDel).toBeDefined();
    expect(branchDel!.args).toContain("aegis/exec_gitrm-n1");
  });

  it("invokes no destructive Git command when the recorded root was replaced", () => {
    const calls: RunCall[] = [];
    const runner = fakeGitRunner({ inGit: true, head: "main", calls });
    const ctx = createWorktree("exec_gitforeign", "n1", {
      workspacesRoot, targetDir: dir, runner,
    });
    const callsBeforeCleanup = calls.length;
    rmSync(ctx.workspaceAuthorityRoot, { recursive: true, force: true });
    mkdirSync(ctx.checkoutRoot, { recursive: true });
    writeFileSync(join(ctx.checkoutRoot, "foreign-victim.txt"), "KEEP", "utf8");

    const result = cleanupWorktree(ctx, { targetDir: dir, runner });
    expect(result.status).toBe("retained");
    expect(readFileSync(join(ctx.checkoutRoot, "foreign-victim.txt"), "utf8")).toBe("KEEP");
    expect(calls.slice(callsBeforeCleanup).filter(call =>
      call.args.includes("worktree") || call.args.includes("branch")
    )).toEqual([]);
  });

  it("is a no-op when the workspace is already gone", () => {
    const ctx: WorktreeContext = {
      executionId: "exec_missing", nodeId: "n1", status: "ready" as const,
      workspaceAuthorityRoot: join(workspacesRoot, "nope"),
      checkoutRoot: join(workspacesRoot, "nope", "checkout"), isGitWorktree: false,
    };
    expect(() => cleanupWorktree(ctx)).not.toThrow();
  });
});

// ─── Path traversal protection ────────────────────────────────────────────────

describe("safeWorkspacePath", () => {
  it("resolves a normal file inside the workspace", () => {
    const full = safeWorkspacePath(dir, "src/index.ts");
    expect(full).toBe(resolve(dir, "src/index.ts"));
  });
  it("blocks a `..` traversal outside the workspace", () => {
    expect(() => safeWorkspacePath(dir, "../../etc/passwd")).toThrow(/Path traversal/);
  });
  it("blocks an absolute path", () => {
    expect(() => safeWorkspacePath(dir, "/etc/passwd")).toThrow(/Path traversal/);
  });
});

// ─── worktreeBranch ────────────────────────────────────────────────────────────

describe("worktreeBranch", () => {
  it("prefixes the execution id with aegis/ by default", () => {
    expect(worktreeBranch("exec_abc", "n1")).toBe("aegis/exec_abc-n1");
    expect(worktreeBranch("exec_abc", "n1", "wt/")).toBe("wt/exec_abc-n1");
  });
});
