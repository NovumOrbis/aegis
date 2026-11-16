/** C14/C19 fault injection through real production entrypoints. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fault = vi.hoisted(() => ({ name: null as string | null }));

vi.mock("./platform-capabilities.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./platform-capabilities.js")>();
  return {
    ...actual,
    probeCapabilities(root: string, context?: string) {
      const record = actual.probeCapabilities(root, context);
      if (fault.name === null) return record;
      return {
        ...record,
        capabilities: record.capabilities.map((row) =>
          row.name === fault.name
            ? { name: row.name, supported: false, detail: "C19 injected unsupported capability" }
            : row
        ),
      };
    },
  };
});

const { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readdirSync } = await import("fs");
const { tmpdir } = await import("os");
const { join } = await import("path");
const { atomicWriteFile } = await import("./atomic-file.js");
const { AuditLog } = await import("./audit-log.js");
const { observeIdentity } = await import("./output-paths.js");
const { protectedCleanup, writeWorkspaceGeneration } = await import("./protected-cleanup.js");
const { createWorktree } = await import("./worktree-manager.js");

const WORKSPACE_REQUIRED = [
  "lstat_dev_ino",
  "o_nofollow",
  "o_excl",
  "symlink_detection",
  "cooperative_lockfile",
  "ownership_permission",
] as const;

const ATOMIC_REQUIRED = [
  "lstat_dev_ino",
  "o_nofollow",
  "o_excl",
  "symlink_detection",
  "atomic_same_dir_rename",
  "ownership_permission",
] as const;

const CLEANUP_REQUIRED = ["lstat_dev_ino", "symlink_detection", "ownership_permission"] as const;

const AUDIT_REQUIRED = [
  "lstat_dev_ino",
  "o_nofollow",
  "o_excl",
  "symlink_detection",
  "cooperative_lockfile",
  "ownership_permission",
] as const;

describe("§7 unsupported rows fail through production entrypoints", () => {
  let dir: string;

  beforeEach(() => {
    fault.name = null;
    dir = mkdtempSync(join(tmpdir(), "aegis-cap-prod-"));
  });
  afterEach(() => {
    fault.name = null;
    rmSync(dir, { recursive: true, force: true });
  });

  for (const name of WORKSPACE_REQUIRED) {
    it(`workspace creation refuses before authority creation without ${name}`, () => {
      fault.name = name;
      const workspacesRoot = join(dir, "workspaces");
      expect(() => createWorktree("exec_capws", "n1", {
        workspacesRoot,
        targetDir: dir,
        runner: () => "false",
      })).toThrow(new RegExp(name));
      expect(existsSync(join(workspacesRoot, "exec_capws", "n1"))).toBe(false);
    });
  }

  for (const name of ATOMIC_REQUIRED) {
    it(`atomic persisted-state publication refuses without ${name}`, () => {
      fault.name = name;
      const destination = join(dir, "state.json");
      expect(() => atomicWriteFile(destination, "{}\n")).toThrow(new RegExp(name));
      expect(existsSync(destination)).toBe(false);
      expect(readdirSync(dir).filter((entry) => entry.endsWith(".tmp"))).toEqual([]);
    });
  }

  for (const name of CLEANUP_REQUIRED) {
    it(`protected cleanup retains the owned tree without ${name}`, () => {
      const target = join(dir, "workspaces", "exec_cleanup", "n1");
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, "keep.txt"), "KEEP", "utf8");
      const expectedGeneration = writeWorkspaceGeneration(target);
      const identity = observeIdentity(target)!;
      fault.name = name;
      const result = protectedCleanup(target, {
        approvedRoot: join(dir, "workspaces"),
        executionId: "exec_cleanup",
        expectedTargetIdentity: identity,
        expectedGeneration,
      });
      expect(result.status).toBe("retained");
      if (result.status === "retained") expect(result.reason).toContain(name);
      expect(existsSync(join(target, "keep.txt"))).toBe(true);
    });
  }

  for (const name of AUDIT_REQUIRED) {
    it(`audit append mutates no log or lock without ${name}`, () => {
      const logPath = join(dir, "audit", "audit-log.jsonl");
      const log = new AuditLog(logPath, "test-secret");
      fault.name = name;
      expect(() => log.append("PLAN_CREATED", "exec_capaudit", { goal: "g" }))
        .toThrow(new RegExp(name));
      expect(existsSync(logPath)).toBe(false);
      expect(existsSync(logPath + ".lock")).toBe(false);
    });
  }

  it("O_DIRECTORY absence takes the normative lstat directory-type path", () => {
    fault.name = "o_directory";
    const ctx = createWorktree("exec_capdir", "n1", {
      workspacesRoot: join(dir, "workspaces"),
      targetDir: dir,
      runner: () => "false",
    });
    expect(ctx.status).toBe("ready");
    expect(ctx.platformCapabilityRecord?.capabilities.find((row) => row.name === "o_directory"))
      .toMatchObject({ supported: false });
  });
});
