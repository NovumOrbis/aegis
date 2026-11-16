/**
 * Workspace cleanup authority suite (Security work D; ADR-004 B2-003, B2-007).
 *
 * Governing requirements: the cleanup target derives from validated ownership
 * state; the path is canonicalized and constrained to the approved workspace
 * root; symlink and replacement races fail closed; the repository root, parent
 * directories and foreign worktrees cannot be deleted; cleanup is idempotent
 * and evidence-producing; and destructive cleanup never occurs merely from an
 * untrusted persisted path.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
  existsSync,
  readdirSync,
  renameSync,
} from "fs";
import { tmpdir, homedir } from "os";
import { join, resolve, parse } from "path";
import { realpathSync } from "fs";
import {
  protectedCleanup,
  resolveCleanupTarget,
  CleanupRefusedError,
  writeWorkspaceGeneration,
  WORKSPACE_GENERATION_NAME,
  type CleanupOwnership,
} from "./protected-cleanup.js";
import { observeIdentity, type IdentitySnapshot } from "./output-paths.js";

const EXEC = "exec_cleanup00001";

describe("stepwise protected cleanup (Security work D)", () => {
  let dir: string;
  let approvedRoot: string;
  let workspace: string;
  let outside: string;
  /** Digest of the generation token the workspace root holds, as creation records it. */
  let generation: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-cleanup-"));
    approvedRoot = join(dir, "workspaces");
    workspace = join(approvedRoot, EXEC);
    outside = join(dir, "precious");
    mkdirSync(workspace, { recursive: true, mode: 0o700 });
    generation = writeWorkspaceGeneration(workspace);
    mkdirSync(outside, { recursive: true, mode: 0o700 });
    writeFileSync(join(outside, "do-not-delete.txt"), "PRECIOUS");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Populate the workspace with a nested tree. */
  function populate(): void {
    mkdirSync(join(workspace, "src", "deep"), { recursive: true });
    writeFileSync(join(workspace, "top.txt"), "a");
    writeFileSync(join(workspace, "src", "mid.txt"), "b");
    writeFileSync(join(workspace, "src", "deep", "leaf.txt"), "c");
  }

  /** Physical form of a path — macOS resolves /var -> /private/var. */
  function phys(p: string): string {
    return realpathSync(resolve(p));
  }

  function ownership(over: { expectedTargetIdentity?: IdentitySnapshot | undefined } = {}) {
    const captured = observeIdentity(workspace);
    const base: CleanupOwnership = { approvedRoot, executionId: EXEC, expectedGeneration: generation };
    const identity = "expectedTargetIdentity" in over ? over.expectedTargetIdentity : captured;
    return identity ? { ...base, expectedTargetIdentity: identity } : base;
  }

  // ── the happy path still works ───────────────────────────────────────────

  describe("legitimate cleanup", () => {
    it("removes a nested workspace stepwise", () => {
      populate();
      const r = protectedCleanup(workspace, ownership());
      expect(r.status).toBe("removed");
      expect(existsSync(workspace)).toBe(false);
    });

    it("produces evidence naming every removed object", () => {
      populate();
      const physWorkspace = phys(workspace); // capture before removal
      const r = protectedCleanup(workspace, ownership());
      if (r.status !== "removed") throw new Error("expected removal");

      const paths = r.evidence.removed.map(e => e.path);
      expect(paths).toContain(join(physWorkspace, "top.txt"));
      expect(paths).toContain(join(physWorkspace, "src", "deep", "leaf.txt"));
      expect(paths).toContain(physWorkspace);
      // Every record carries the identity the action was entitled to touch (C15).
      for (const e of r.evidence.removed) {
        expect(e.dev).toMatch(/^\d+$/);
        expect(e.ino).toMatch(/^\d+$/);
      }
      expect(r.evidence.executionId).toBe(EXEC);
    });

    it("removes deepest-first (post-order)", () => {
      populate();
      const physWorkspace = phys(workspace); // capture before removal
      const r = protectedCleanup(workspace, ownership());
      if (r.status !== "removed") throw new Error("expected removal");
      const paths = r.evidence.removed.map(e => e.path);
      expect(paths.indexOf(join(physWorkspace, "src", "deep", "leaf.txt"))).toBeLessThan(
        paths.indexOf(join(physWorkspace, "src", "deep"))
      );
      expect(paths.indexOf(join(physWorkspace, "src"))).toBeLessThan(
        paths.indexOf(physWorkspace)
      );
    });

    it("is idempotent — a missing workspace reports absent", () => {
      const r1 = protectedCleanup(workspace, ownership());
      expect(r1.status).toBe("removed");
      const r2 = protectedCleanup(workspace, ownership());
      expect(r2.status).toBe("absent");
    });

    it("handles an empty workspace", () => {
      const r = protectedCleanup(workspace, ownership());
      expect(r.status).toBe("removed");
    });
  });

  // ── untrusted persisted path ─────────────────────────────────────────────

  describe("destructive cleanup never follows an untrusted persisted path", () => {
    it("refuses a target outside the approved root", () => {
      expect(() => protectedCleanup(outside, ownership({ expectedTargetIdentity: undefined })))
        .toThrow(CleanupRefusedError);
      expect(readFileSync(join(outside, "do-not-delete.txt"), "utf8")).toBe("PRECIOUS");
    });

    it("refuses a traversal escaping the approved root", () => {
      const escaped = join(workspace, "..", "..", "precious");
      expect(() => protectedCleanup(escaped, ownership({ expectedTargetIdentity: undefined })))
        .toThrow(/outside the approved workspace root/);
      expect(existsSync(join(outside, "do-not-delete.txt"))).toBe(true);
    });

    it("refuses an ancestor of the approved root", () => {
      expect(() => resolveCleanupTarget(dir, approvedRoot)).toThrow(/outside the approved|ancestor/);
    });

    it("refuses the filesystem root", () => {
      const { root } = parse(resolve(dir));
      expect(() => resolveCleanupTarget(root, root)).toThrow(/protected location|filesystem root/);
    });

    it("refuses the home directory", () => {
      expect(() => resolveCleanupTarget(homedir(), homedir())).toThrow(/protected location/);
    });

    it("refuses the home directory when HOME names it through a symlink", () => {
      const realHome = join(dir, "real-home");
      const linkedHome = join(dir, "linked-home");
      mkdirSync(realHome);
      symlinkSync(realHome, linkedHome);
      const saved = process.env["HOME"];
      process.env["HOME"] = linkedHome;
      try {
        expect(homedir()).toBe(linkedHome);
        expect(() => resolveCleanupTarget(linkedHome, linkedHome)).toThrow(/protected location/);
        expect(() => resolveCleanupTarget(realHome, realHome)).toThrow(/protected location/);
      } finally {
        if (saved === undefined) delete process.env["HOME"]; else process.env["HOME"] = saved;
      }
    });

    it("refuses a target that cannot be resolved", () => {
      expect(() => resolveCleanupTarget(join(dir, "no-such-path"), approvedRoot))
        .toThrow(CleanupRefusedError);
    });

    it("accepts the approved root itself", () => {
      expect(() => resolveCleanupTarget(workspace, approvedRoot)).not.toThrow();
    });
  });

  // ── ownership validation ─────────────────────────────────────────────────

  describe("ownership validation", () => {
    it("retains a workspace whose identity does not match the captured one", () => {
      populate();
      const stale = observeIdentity(workspace)!;

      // Replace the workspace with a different directory at the same path.
      rmSync(workspace, { recursive: true, force: true });
      mkdirSync(workspace, { recursive: true, mode: 0o700 });
      writeFileSync(join(workspace, "someone-elses.txt"), "FOREIGN");

      const r = protectedCleanup(workspace, ownership({ expectedTargetIdentity: stale }));
      expect(r.status).toBe("retained");
      if (r.status !== "retained") return;
      expect(r.reason).toMatch(/is not the object recorded/);
      // The foreign content survived.
      expect(readFileSync(join(workspace, "someone-elses.txt"), "utf8")).toBe("FOREIGN");
    });

    it("makes no successful-cleanup claim when it retains", () => {
      populate();
      const stale = observeIdentity(workspace)!;
      rmSync(workspace, { recursive: true, force: true });
      mkdirSync(workspace, { recursive: true, mode: 0o700 });

      const r = protectedCleanup(workspace, ownership({ expectedTargetIdentity: stale }));
      expect(r.status).not.toBe("removed");
    });

    it("proceeds when the identity matches", () => {
      populate();
      const r = protectedCleanup(workspace, ownership());
      expect(r.status).toBe("removed");
    });

    it("retains safely when no ownership identity was recorded", () => {
      populate();
      const r = protectedCleanup(workspace, ownership({ expectedTargetIdentity: undefined }));
      expect(r.status).toBe("retained");
      expect(existsSync(join(workspace, "top.txt"))).toBe(true);
      if (r.status === "retained") expect(r.reason).toMatch(/no recorded ownership identity/);
    });
  });

  // ── symlink handling ─────────────────────────────────────────────────────

  describe("symlinks fail closed", () => {
    it("retains rather than deleting through a symlinked workspace root", () => {
      rmSync(workspace, { recursive: true, force: true });
      symlinkSync(outside, workspace);

      const r = protectedCleanup(workspace, {
        approvedRoot,
        executionId: EXEC,
      });
      expect(r.status).toBe("retained");
      if (r.status !== "retained") return;
      expect(r.reason).toMatch(/is a symlink/);
      expect(readFileSync(join(outside, "do-not-delete.txt"), "utf8")).toBe("PRECIOUS");
    });

    it("unlinks a symlink INSIDE the workspace without following it", () => {
      populate();
      symlinkSync(outside, join(workspace, "escape-hatch"));

      const r = protectedCleanup(workspace, ownership());
      expect(r.status).toBe("removed");
      // The link is gone; its target is untouched.
      expect(existsSync(join(workspace, "escape-hatch"))).toBe(false);
      expect(readFileSync(join(outside, "do-not-delete.txt"), "utf8")).toBe("PRECIOUS");
      expect(readdirSync(outside)).toContain("do-not-delete.txt");
    });

    it("does not descend into a symlinked directory inside the workspace", () => {
      populate();
      mkdirSync(join(outside, "nested"), { recursive: true });
      writeFileSync(join(outside, "nested", "keep.txt"), "KEEP");
      symlinkSync(join(outside, "nested"), join(workspace, "linked-dir"));

      const r = protectedCleanup(workspace, ownership());
      expect(r.status).toBe("removed");
      // Contents beyond the link survived — the link was unlinked, not walked.
      expect(readFileSync(join(outside, "nested", "keep.txt"), "utf8")).toBe("KEEP");
    });

    it("records symlink removals as links in the evidence", () => {
      populate();
      symlinkSync(join(outside, "do-not-delete.txt"), join(workspace, "a-link"));
      const r = protectedCleanup(workspace, ownership());
      if (r.status !== "removed") throw new Error("expected removal");
      const link = r.evidence.removed.find(e => e.path.endsWith("a-link"));
      expect(link?.type).toBe("symlink");
    });
  });

  describe("post-traversal substitution (P0-B2-003 reviewer probe)", () => {
    it("stops when an ancestor becomes a symlink back to the same physical tree", () => {
      populate();
      const capturedRoot = `${approvedRoot}-captured`;
      let substituted = false;
      const r = protectedCleanup(workspace, ownership(), {
        beforeMutation: () => {
          if (substituted) return;
          substituted = true;
          renameSync(approvedRoot, capturedRoot);
          symlinkSync(capturedRoot, approvedRoot);
        },
      });

      expect(r.status).toBe("retained");
      expect(readFileSync(join(capturedRoot, EXEC, "top.txt"), "utf8")).toBe("a");
      if (r.status === "retained") expect(r.evidence.removed).toEqual([]);
    });

    it("stops before deleting through a directory replaced by a symlink", () => {
      populate();
      mkdirSync(join(outside, "deep"), { recursive: true });
      writeFileSync(join(outside, "deep", "leaf.txt"), "VICTIM");
      writeFileSync(join(outside, "mid.txt"), "VICTIM-MID");
      let substituted = false;

      const r = protectedCleanup(workspace, ownership(), {
        beforeMutation: () => {
          if (substituted) return;
          substituted = true;
          rmSync(join(workspace, "src"), { recursive: true, force: true });
          symlinkSync(outside, join(workspace, "src"));
        },
      });

      expect(r.status).toBe("retained");
      expect(readFileSync(join(outside, "deep", "leaf.txt"), "utf8")).toBe("VICTIM");
      expect(readFileSync(join(outside, "mid.txt"), "utf8")).toBe("VICTIM-MID");
      if (r.status === "retained") {
        expect(r.evidence.removed).toEqual([]);
        expect(r.evidence.removed.every(entry => entry.path.startsWith(phys(workspace) + "/"))).toBe(true);
      }
    });

    it("stops when the exact enumerated leaf identity changes", () => {
      populate();
      let replaced = false;
      const r = protectedCleanup(workspace, ownership(), {
        beforeMutation: (entry) => {
          if (replaced) return;
          replaced = true;
          rmSync(entry, { recursive: true, force: true });
          symlinkSync(join(outside, "do-not-delete.txt"), entry);
        },
      });
      expect(r.status).toBe("retained");
      expect(readFileSync(join(outside, "do-not-delete.txt"), "utf8")).toBe("PRECIOUS");
      if (r.status === "retained") expect(r.evidence.removed).toEqual([]);
    });
  });

  // ── foreign worktrees / repository roots ─────────────────────────────────

  describe("foreign trees cannot be deleted", () => {
    it("refuses a sibling workspace belonging to another execution", () => {
      const foreign = join(approvedRoot, "exec_someoneelse1");
      mkdirSync(foreign, { recursive: true });
      writeFileSync(join(foreign, "theirs.txt"), "THEIRS");

      // The persisted path names a foreign workspace, but the captured identity
      // is ours — the mismatch retains rather than deletes.
      const r = protectedCleanup(foreign, ownership());
      expect(r.status).toBe("retained");
      expect(readFileSync(join(foreign, "theirs.txt"), "utf8")).toBe("THEIRS");
    });

    it("refuses a repository root outside the approved tree", () => {
      const repo = join(dir, "some-repo");
      mkdirSync(join(repo, ".git"), { recursive: true });
      writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main");

      expect(() => protectedCleanup(repo, ownership({ expectedTargetIdentity: undefined })))
        .toThrow(CleanupRefusedError);
      expect(existsSync(join(repo, ".git", "HEAD"))).toBe(true);
    });
  });

  // ── evidence on retention ────────────────────────────────────────────────

  describe("retention is evidence-producing", () => {
    it("names the preserved object and the reason", () => {
      populate();
      const stale = observeIdentity(workspace)!;
      rmSync(workspace, { recursive: true, force: true });
      mkdirSync(workspace, { recursive: true, mode: 0o700 });

      const r = protectedCleanup(workspace, ownership({ expectedTargetIdentity: stale }));
      if (r.status !== "retained") throw new Error("expected retention");
      expect(r.evidence.preserved.length).toBeGreaterThan(0);
      expect(r.evidence.preserved[0]!.path).toBe(phys(workspace));
      expect(r.evidence.target).toBe(phys(workspace));
      expect(r.evidence.approvedRoot).toBe(phys(approvedRoot));
    });

    it("timestamps every outcome", () => {
      populate();
      const r = protectedCleanup(workspace, ownership());
      if (r.status !== "removed") throw new Error("expected removal");
      expect(Date.parse(r.evidence.startedAt)).toBeLessThanOrEqual(Date.parse(r.evidence.finishedAt));
    });
  });
});
