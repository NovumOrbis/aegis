/**
 * B2-007 workspace authority-root / checkout boundary (human architecture
 * decision 2; ADR-004 Rev 6 B2-007 A.1–A.7, C1–C6, C9, C12, C13, C15).
 *
 * The property under test: Aegis EXCLUSIVELY CREATES and captures the empty
 * workspace authority root BEFORE Git runs, points Git at a fixed `checkout/`
 * child, and treats the invocation as a bounded external-tool sub-operation
 * whose command status is not filesystem authority.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  existsSync,
  writeFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  rmdirSync,
} from "fs";
import { tmpdir } from "os";
import { join, resolve, dirname } from "path";
import {
  createWorktree,
  cleanupWorktree,
  worktreeBranch,
  workspaceAuthorityRootFor,
  checkoutRootFor,
  CHECKOUT_DIR_NAME,
  WORKSPACE_LOCK_NAME,
  type ShellRunner,
} from "./worktree-manager.js";
import { observeIdentity, sameObject } from "./output-paths.js";
import { WORKSPACE_GENERATION_NAME } from "./protected-cleanup.js";
import { InvalidExecutionIdError } from "./execution-id.js";

const EXEC = "exec_ws000001";
const NODE = "n1";

describe("workspace authority-root / checkout split (B2-007, decision 2)", () => {
  let dir: string;
  let workspacesRoot: string;
  let commands: { cmd: string; args: string[] }[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-wsauth-"));
    workspacesRoot = join(dir, "workspaces");
    mkdirSync(workspacesRoot, { recursive: true, mode: 0o700 });
    commands = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** A runner that records commands and simulates Git creating `checkout/`. */
  function gitRunner(opts: { inGit?: boolean; failAdd?: boolean; skipCreate?: boolean } = {}): ShellRunner {
    return (cmd, args) => {
      commands.push({ cmd, args });
      if (args.includes("--is-inside-work-tree")) {
        if (opts.inGit === false) throw new Error("not a git repo");
        return "true";
      }
      if (args.includes("rev-parse") && args.includes("--abbrev-ref")) return "main";
      if (args[1] === "worktree" || args.includes("worktree")) {
        if (args.includes("add")) {
          if (opts.failAdd) throw new Error("simulated git failure");
          if (!opts.skipCreate) {
            const target = args[args.indexOf("add") + 1]!;
            mkdirSync(target, { recursive: true });
            writeFileSync(join(target, "README.md"), "from git", "utf8");
          }
          return "";
        }
        return "";
      }
      return "";
    };
  }

  // ── layout ───────────────────────────────────────────────────────────────

  describe("two-level layout", () => {
    it("places the authority root at <domain>/<exec>/<node>", () => {
      expect(workspaceAuthorityRootFor(workspacesRoot, EXEC, NODE)).toBe(
        resolve(join(workspacesRoot, EXEC, NODE))
      );
    });

    it("places the checkout beneath the authority root", () => {
      const root = workspaceAuthorityRootFor(workspacesRoot, EXEC, NODE);
      expect(checkoutRootFor(root)).toBe(join(root, CHECKOUT_DIR_NAME));
    });

    it("validates BOTH identities before constructing a path", () => {
      expect(() => workspaceAuthorityRootFor(workspacesRoot, "../escape", NODE)).toThrow(
        InvalidExecutionIdError
      );
      expect(() => workspaceAuthorityRootFor(workspacesRoot, EXEC, "../escape")).toThrow(
        InvalidExecutionIdError
      );
      expect(readdirSync(workspacesRoot)).toEqual([]);
    });

    it("keeps the execution/node nesting even under an external --target", () => {
      // Genuinely outside the project root, which is dirname(workspacesRoot).
      const external = mkdtempSync(join(tmpdir(), "aegis-external-"));
      try {
        expect(workspaceAuthorityRootFor(workspacesRoot, EXEC, NODE, external)).toBe(
          resolve(join(external, EXEC, NODE))
        );
      } finally {
        rmSync(external, { recursive: true, force: true });
      }
    });

    it("branch names bind execution AND node", () => {
      expect(worktreeBranch(EXEC, NODE)).toBe(`aegis/${EXEC}-${NODE}`);
      expect(worktreeBranch(EXEC, "n2")).not.toBe(worktreeBranch(EXEC, NODE));
    });
  });

  // ── A.1: Aegis exclusively creates the empty root BEFORE Git ─────────────

  describe("A.1 — Aegis exclusively creates the authority root before Git", () => {
    it("creates the authority root itself and captures its identity", () => {
      const ctx = createWorktree(EXEC, NODE, { workspacesRoot, runner: gitRunner() });

      expect(existsSync(ctx.workspaceAuthorityRoot)).toBe(true);
      expect(ctx.authorityRootIdentity).toBeDefined();
      // The captured identity is the object that is actually there.
      expect(
        sameObject(ctx.authorityRootIdentity!, observeIdentity(ctx.workspaceAuthorityRoot)!)
      ).toBe(true);
      expect(ctx.authorityParentIdentity).toBeDefined();
    });

    it("creates it privately (0700)", () => {
      const ctx = createWorktree(EXEC, NODE, { workspacesRoot, runner: gitRunner() });
      expect(statSync(ctx.workspaceAuthorityRoot).mode & 0o777).toBe(0o700);
    });

    it("refuses to adopt an authority root it did not create (exclusive create, C9)", () => {
      const pre = join(workspacesRoot, EXEC, NODE);
      mkdirSync(pre, { recursive: true });
      writeFileSync(join(pre, "planted.txt"), "foreign", "utf8");

      expect(() => createWorktree(EXEC, NODE, { workspacesRoot, runner: gitRunner() })).toThrow(
        /refusing to adopt an object Aegis did not create/
      );
      // The foreign content is untouched.
      expect(existsSync(join(pre, "planted.txt"))).toBe(true);
    });

    it("points Git at the checkout CHILD, never at the authority root", () => {
      const ctx = createWorktree(EXEC, NODE, { workspacesRoot, runner: gitRunner() });
      const add = commands.find(c => c.args.includes("add"));
      expect(add).toBeDefined();
      expect(add!.args).toContain(ctx.checkoutRoot);
      expect(add!.args).not.toContain(ctx.workspaceAuthorityRoot);
    });

    it("never deletes the captured root so Git can recreate its pathname", () => {
      const ctx = createWorktree(EXEC, NODE, { workspacesRoot, runner: gitRunner() });
      // Identity captured at creation still matches after Git ran — proving the
      // root was not removed and recreated at any point.
      expect(
        sameObject(ctx.authorityRootIdentity!, observeIdentity(ctx.workspaceAuthorityRoot)!)
      ).toBe(true);
    });

    it("acquires a cooperative lock inside the authority root (C12)", () => {
      const ctx = createWorktree(EXEC, NODE, { workspacesRoot, runner: gitRunner() });
      expect(ctx.lockPath).toBe(join(ctx.workspaceAuthorityRoot, WORKSPACE_LOCK_NAME));
      expect(existsSync(ctx.lockPath!)).toBe(true);
    });
  });

  // ── A.4: post-invocation checkpoint before any trust ─────────────────────

  describe("A.4 — post-invocation checkpoint", () => {
    it("reports ready when every observable agrees", () => {
      const ctx = createWorktree(EXEC, NODE, { workspacesRoot, runner: gitRunner() });
      expect(ctx.status).toBe("ready");
      expect(ctx.contradiction).toBeUndefined();
      expect(existsSync(ctx.checkoutRoot)).toBe(true);
    });

    it("git command SUCCESS is not filesystem authority", () => {
      // Git exits 0 but creates nothing. The post-invocation checkpoint, not
      // the exit status, decides the outcome.
      const ctx = createWorktree(EXEC, NODE, {
        workspacesRoot,
        runner: gitRunner({ skipCreate: true }),
      });
      expect(ctx.status).toBe("partial_retained");
      expect(ctx.contradiction).toMatch(/command success is not filesystem authority/);
    });

    it("reports partial_retained and RETAINS when Git fails", () => {
      const ctx = createWorktree(EXEC, NODE, {
        workspacesRoot,
        runner: gitRunner({ failAdd: true }),
      });
      expect(ctx.status).toBe("partial_retained");
      expect(ctx.contradiction).toMatch(/simulated git failure/);
      // Retained by default — not deleted, not claimed clean.
      expect(existsSync(ctx.workspaceAuthorityRoot)).toBe(true);
    });

    it("makes no successful-creation claim on contradiction", () => {
      const ctx = createWorktree(EXEC, NODE, {
        workspacesRoot,
        runner: gitRunner({ failAdd: true }),
      });
      expect(ctx.status).not.toBe("ready");
    });

    it("detects the checkout being a symlink", () => {
      const runner: ShellRunner = (cmd, args) => {
        commands.push({ cmd, args });
        if (args.includes("--is-inside-work-tree")) return "true";
        if (args.includes("rev-parse")) return "main";
        if (args.includes("add")) {
          const target = args[args.indexOf("add") + 1]!;
          const outside = join(dir, "outside");
          mkdirSync(outside, { recursive: true });
          symlinkSync(outside, target);
          return "";
        }
        return "";
      };
      const ctx = createWorktree(EXEC, NODE, { workspacesRoot, runner });
      expect(ctx.status).toBe("partial_retained");
      expect(ctx.contradiction).toMatch(/symlink/);
    });

    it("detects the authority root being replaced during the sub-operation", () => {
      const runner: ShellRunner = (cmd, args) => {
        commands.push({ cmd, args });
        if (args.includes("--is-inside-work-tree")) return "true";
        if (args.includes("rev-parse")) return "main";
        if (args.includes("add")) {
          const target = args[args.indexOf("add") + 1]!;
          const authority = dirname(target);
          // Swap the authority root for a different directory object.
          rmSync(join(authority, WORKSPACE_LOCK_NAME), { force: true });
          rmSync(join(authority, WORKSPACE_GENERATION_NAME), { force: true });
          rmdirSync(authority);
          mkdirSync(authority, { recursive: true });
          mkdirSync(target, { recursive: true });
          return "";
        }
        return "";
      };
      const ctx = createWorktree(EXEC, NODE, { workspacesRoot, runner });
      expect(ctx.status).toBe("partial_retained");
      expect(ctx.contradiction).toMatch(/was replaced during the Git sub-operation/);
    });
  });

  // ── no invented provenance ──────────────────────────────────────────────

  describe("no descendant provenance is claimed", () => {
    it("records only the two roots, never a per-descendant inventory", () => {
      const ctx = createWorktree(EXEC, NODE, { workspacesRoot, runner: gitRunner() });
      // The context exposes the authority root and the checkout root. There is
      // deliberately no list of "objects Git created".
      expect(Object.keys(ctx)).toContain("workspaceAuthorityRoot");
      expect(Object.keys(ctx)).toContain("checkoutRoot");
      expect(Object.keys(ctx).join(",")).not.toMatch(/descendants|createdBy|gitCreated/i);
    });

    it("does not redefine the checkout as the authority root", () => {
      const ctx = createWorktree(EXEC, NODE, { workspacesRoot, runner: gitRunner() });
      expect(ctx.checkoutRoot).not.toBe(ctx.workspaceAuthorityRoot);
      expect(ctx.checkoutRoot.startsWith(ctx.workspaceAuthorityRoot + "/")).toBe(true);
    });
  });

  // ── non-git path fully satisfies A.1 ────────────────────────────────────

  describe("non-git workspace", () => {
    it("Aegis creates both roots and no external tool is involved", () => {
      const ctx = createWorktree(EXEC, NODE, {
        workspacesRoot,
        runner: gitRunner({ inGit: false }),
      });
      expect(ctx.isGitWorktree).toBe(false);
      expect(ctx.status).toBe("ready");
      expect(existsSync(ctx.workspaceAuthorityRoot)).toBe(true);
      expect(existsSync(ctx.checkoutRoot)).toBe(true);
      expect(commands.some(c => c.args.includes("add"))).toBe(false);
    });
  });

  // ── cleanup operates on the authority root ──────────────────────────────

  describe("cleanup", () => {
    it("removes the authority root stepwise when identity matches", () => {
      const ctx = createWorktree(EXEC, NODE, {
        workspacesRoot,
        runner: gitRunner({ inGit: false }),
      });
      const outcome = cleanupWorktree(ctx, { runner: gitRunner({ inGit: false }) });
      expect(outcome.status).toBe("removed");
      expect(existsSync(ctx.workspaceAuthorityRoot)).toBe(false);
    });

    it("retains when the authority root is not the captured object", () => {
      const ctx = createWorktree(EXEC, NODE, {
        workspacesRoot,
        runner: gitRunner({ inGit: false }),
      });
      rmSync(ctx.workspaceAuthorityRoot, { recursive: true, force: true });
      mkdirSync(ctx.workspaceAuthorityRoot, { recursive: true });
      writeFileSync(join(ctx.workspaceAuthorityRoot, "foreign.txt"), "theirs", "utf8");

      const outcome = cleanupWorktree(ctx, { runner: gitRunner({ inGit: false }) });
      expect(outcome.status).toBe("retained");
      expect(existsSync(join(ctx.workspaceAuthorityRoot, "foreign.txt"))).toBe(true);
    });
  });
});
