/**
 * Workspace generation proof for destructive cleanup.
 *
 * Device, inode, mode and owner do not identify a directory across a delete
 * and re-create: a filesystem may give the replacement the same numbers (seen
 * on overlayfs, where `workspace clean --force` then deleted the replacement's
 * new content). Cleanup therefore also requires the root to hold the token
 * written at creation. These cases cover an ordinary replacement, a
 * replacement with the same recorded identity, a permission change, a record
 * with no token, a damaged marker, and the retained ability to clean an
 * untouched workspace.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  cleanupWorktree,
  createWorktree,
  type ShellRunner,
  type WorktreeContext,
} from "./worktree-manager.js";
import { WORKSPACE_GENERATION_NAME } from "./protected-cleanup.js";
import { observeIdentity } from "./output-paths.js";

const EXEC = "exec_generation01";
const NODE = "n1";
const notGit: ShellRunner = () => { throw new Error("not a git repository"); };

describe("workspace generation proof (inode reuse)", () => {
  let dir: string;
  let workspacesRoot: string;
  let ctx: WorktreeContext;
  let root: string;
  let later: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-generation-"));
    workspacesRoot = join(dir, "workspaces");
    ctx = createWorktree(EXEC, NODE, { workspacesRoot, targetDir: dir, runner: notGit });
    root = ctx.workspaceAuthorityRoot;
    later = join(root, "created-later.txt");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const clean = (context: WorktreeContext = ctx) =>
    cleanupWorktree(context, { targetDir: dir, approvedRoot: workspacesRoot, runner: notGit });

  /** Delete the workspace root and put a new directory with new content at its path. */
  function replaceRoot(): void {
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root, { mode: 0o700 });
    writeFileSync(later, "NEW CONTENT");
  }

  function expectRetained(outcome: ReturnType<typeof clean>, reason: RegExp): void {
    expect(outcome.status).toBe("retained");
    if (outcome.status === "retained") {
      expect(outcome.reason).toMatch(reason);
      expect(outcome.evidence.removed).toEqual([]);
    }
  }

  it("records a generation digest at creation and writes the marker into the root", () => {
    expect(ctx.authorityRootGeneration).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(join(root, WORKSPACE_GENERATION_NAME), "utf8")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("still removes an untouched workspace, marker included", () => {
    writeFileSync(join(ctx.checkoutRoot, "work.txt"), "w");
    const outcome = clean();
    expect(outcome.status).toBe("removed");
    expect(existsSync(root)).toBe(false);
    if (outcome.status === "removed") {
      // The marker is the last entry removed before the root itself.
      const names = outcome.evidence.removed.map(entry => entry.path);
      expect(names.at(-2)).toMatch(new RegExp(`${WORKSPACE_GENERATION_NAME.replace(/\./g, "\\.")}$`));
    }
  });

  it("retains an ordinary replacement and its new content", () => {
    replaceRoot();
    expectRetained(clean(), /not the object recorded|generation is unproven/);
    expect(readFileSync(later, "utf8")).toBe("NEW CONTENT");
  });

  it("retains a replacement that has the recorded device, inode, mode and owner", () => {
    replaceRoot();
    // What inode reuse produces: the record made for the old directory equals
    // every identity field observed on the replacement. Built here by taking
    // those fields from the replacement, so the case does not depend on the
    // filesystem's allocation behaviour.
    const forged: WorktreeContext = { ...ctx, authorityRootIdentity: observeIdentity(root)! };
    expectRetained(clean(forged), /is not the object recorded.*generation is unproven: generation marker cannot be opened \(ENOENT\)/);
    expect(readFileSync(later, "utf8")).toBe("NEW CONTENT");
  });

  it("retains when the root's permissions changed, even with the marker intact", () => {
    writeFileSync(later, "KEEP");
    chmodSync(root, 0o755);
    expectRetained(clean(), /not the object recorded/);
    expect(readFileSync(later, "utf8")).toBe("KEEP");
    expect(existsSync(join(root, WORKSPACE_GENERATION_NAME))).toBe(true);
  });

  it("retains when the record carries no generation token (a record made before the token existed)", () => {
    writeFileSync(later, "KEEP");
    const { authorityRootGeneration: _dropped, ...legacy } = ctx;
    expectRetained(clean(legacy), /carries no generation token/);
    expect(readFileSync(later, "utf8")).toBe("KEEP");
  });

  it("retains when the recorded token is malformed", () => {
    expectRetained(clean({ ...ctx, authorityRootGeneration: "not-a-digest" }), /recorded generation token is malformed/);
    expect(existsSync(root)).toBe(true);
  });

  it("retains when the marker holds a different token", () => {
    writeFileSync(later, "KEEP");
    writeFileSync(join(root, WORKSPACE_GENERATION_NAME), "0".repeat(64));
    expectRetained(clean(), /does not match the recorded token/);
    expect(readFileSync(later, "utf8")).toBe("KEEP");
  });

  it("retains when the marker is a symlink to a file holding the right token", () => {
    const marker = join(root, WORKSPACE_GENERATION_NAME);
    const elsewhere = join(dir, "token-copy");
    writeFileSync(elsewhere, readFileSync(marker));
    rmSync(marker);
    symlinkSync(elsewhere, marker);
    expectRetained(clean(), /generation marker cannot be opened/);
    expect(existsSync(elsewhere)).toBe(true);
  });

  it("retains when the marker has a second hard link", () => {
    linkSync(join(root, WORKSPACE_GENERATION_NAME), join(dir, "second-link"));
    expectRetained(clean(), /not the regular file Aegis wrote/);
    expect(existsSync(root)).toBe(true);
  });

  it("can be cleaned on a later attempt after a retained attempt left it intact", () => {
    chmodSync(root, 0o755);
    expectRetained(clean(), /not the object recorded/);
    chmodSync(root, 0o700);
    expect(clean().status).toBe("removed");
  });
});
