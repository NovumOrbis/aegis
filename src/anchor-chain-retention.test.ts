/**
 * Anchor-chain retention regressions (third cycle, RC-5 — row RB3-03).
 *
 * `createWorktree` captured the complete anchor chain at step 3 and then threw
 * it away: the pre-Git check validated only the authority root, and the post-Git
 * check called `inspectAnchorChain` AFRESH and compared only the root and its
 * immediate parent. A higher ancestor replaced during the Git sub-operation was
 * therefore re-inspected and re-adopted as authority — recapture standing in
 * for retention.
 *
 * The decisive case is a GRANDPARENT replacement: the authority root and its
 * immediate parent are both untouched, so every check the old code performed
 * still passed. Only comparison against the retained chain detects it, which is
 * also what makes the captured value provably load-bearing (§9): delete the
 * comparison and this test fails.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createWorktree, type ShellRunner } from "./worktree-manager.js";
import { anchorChainContradiction, inspectAnchorChain } from "./output-paths.js";

const EXEC = "exec_anchor00001";

let dir: string;
let workspacesRoot: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aegis-anchor-"));
  workspacesRoot = join(dir, "workspaces");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A git runner that runs `duringAdd` while `git worktree add` is executing. */
function runnerWithHook(duringAdd?: () => void): ShellRunner {
  return (_cmd, args) => {
    if (args.includes("--is-inside-work-tree")) return "true";
    if (args.includes("--abbrev-ref")) return "main";
    if (args.includes("worktree") && args.includes("add")) {
      const path = args[args.indexOf("add") + 1];
      if (path) mkdirSync(path, { recursive: true });
      duringAdd?.();
      return "";
    }
    return "";
  };
}

describe("RB3-03 — the captured anchor chain is retained across the Git boundary", () => {
  it("reports a contradiction when a GRANDPARENT is replaced during the sub-operation", () => {
    // Layout: <workspacesRoot>/<exec>/<node>. The grandparent of the authority
    // root is <workspacesRoot> — above the root and its immediate parent, so
    // every root/parent check passes while the chain has in fact changed.
    const grandparent = workspacesRoot;

    const ctx = createWorktree(EXEC, "n1", {
      workspacesRoot,
      targetDir: dir,
      runner: runnerWithHook(() => {
        // Swap the grandparent directory object for a fresh one carrying the
        // same pathname and the same descendants.
        const parked = `${grandparent}-parked`;
        renameSync(grandparent, parked);
        mkdirSync(grandparent, { recursive: true, mode: 0o700 });
        renameSync(join(parked, EXEC), join(grandparent, EXEC));
        rmSync(parked, { recursive: true, force: true });
      }),
    });

    expect(ctx.status).toBe("partial_retained");
    expect(ctx.contradiction).toMatch(/anchor chain contradiction/);
    // Retention, not recapture: the workspace is retained rather than reported
    // ready on a chain that a fresh inspection alone would have accepted.
  });

  it("a fresh re-inspection alone cannot satisfy the check", () => {
    // This is the property the old code relied on and the new code must not:
    // after the grandparent swap, inspecting the chain afresh succeeds and
    // reports a perfectly well-formed chain. Only comparison against the
    // retained capture reveals the substitution.
    const nested = join(workspacesRoot, EXEC, "n1");
    mkdirSync(nested, { recursive: true, mode: 0o700 });
    const captured = inspectAnchorChain(nested);

    const parked = `${workspacesRoot}-parked`;
    renameSync(workspacesRoot, parked);
    mkdirSync(workspacesRoot, { recursive: true, mode: 0o700 });
    renameSync(join(parked, EXEC), join(workspacesRoot, EXEC));
    rmSync(parked, { recursive: true, force: true });

    // A fresh inspection succeeds and looks healthy…
    const fresh = inspectAnchorChain(nested);
    expect(fresh.physicalRoot).toBe(captured.physicalRoot);
    // …yet the retained comparison names the substituted component.
    expect(anchorChainContradiction(captured, fresh)).toMatch(/anchor component changed/);
  });

  it("reports no contradiction when the chain is genuinely untouched", () => {
    const ctx = createWorktree(EXEC, "n1", {
      workspacesRoot,
      targetDir: dir,
      runner: runnerWithHook(),
    });
    expect(ctx.status).toBe("ready");
    expect(ctx.contradiction).toBeUndefined();
  });

  it("still reports a contradiction when the immediate parent is replaced", () => {
    const ctx = createWorktree(EXEC, "n1", {
      workspacesRoot,
      targetDir: dir,
      runner: runnerWithHook(() => {
        const parent = join(workspacesRoot, EXEC);
        const parked = `${parent}-parked`;
        renameSync(parent, parked);
        mkdirSync(parent, { recursive: true, mode: 0o700 });
        renameSync(join(parked, "n1"), join(parent, "n1"));
        rmSync(parked, { recursive: true, force: true });
      }),
    });

    expect(ctx.status).toBe("partial_retained");
    expect(ctx.contradiction).toMatch(/parent generation|anchor chain contradiction/);
  });

  it("retains rather than deletes on a chain contradiction", () => {
    let authorityRoot = "";
    const ctx = createWorktree(EXEC, "n1", {
      workspacesRoot,
      targetDir: dir,
      runner: runnerWithHook(() => {
        authorityRoot = join(workspacesRoot, EXEC, "n1");
        writeFileSync(join(authorityRoot, "checkout", "foreign.txt"), "KEEP", "utf8");
        const parked = `${workspacesRoot}-parked`;
        renameSync(workspacesRoot, parked);
        mkdirSync(workspacesRoot, { recursive: true, mode: 0o700 });
        renameSync(join(parked, EXEC), join(workspacesRoot, EXEC));
        rmSync(parked, { recursive: true, force: true });
      }),
    });

    expect(ctx.status).toBe("partial_retained");
    expect(readFileSync(join(authorityRoot, "checkout", "foreign.txt"), "utf8")).toBe("KEEP");
  });
});
