import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { isAbsolute } from "path";
import {
  contextForProject,
  ensureProjectDirs,
  getAegisRoot,
  isLegacyLayout,
  loadGlobalConfig,
  loadProjectConfig,
  resolveCanonicalRoot,
  resolveProject,
  saveGlobalConfig,
  saveProjectConfig,
  __resetAegisRootForTests,
} from "./project-context.js";

const ROOT = ".aegis/test-project-context";

function cleanup() {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
}
beforeEach(() => {
  // F-2: reset the memoized aegis root before each test so AEGIS_ROOT env changes take effect.
  __resetAegisRootForTests();
  cleanup();
});
afterEach(() => {
  __resetAegisRootForTests();
  delete process.env.AEGIS_ROOT;
  cleanup();
});

// ─── getAegisRoot ─────────────────────────────────────────────────────────────

describe("getAegisRoot", () => {
  it("returns an absolute canonical path to .aegis by default (F-2)", () => {
    delete process.env.AEGIS_ROOT;
    const root = getAegisRoot();
    // F-2: must be absolute and canonical, ending with ".aegis".
    expect(isAbsolute(root)).toBe(true);
    expect(root).toBe(resolveCanonicalRoot(join(process.cwd(), ".aegis")));
  });

  it("honors AEGIS_ROOT override and returns a canonical absolute path (F-2)", () => {
    process.env.AEGIS_ROOT = join(process.cwd(), ".aegis");
    const root = getAegisRoot();
    expect(isAbsolute(root)).toBe(true);
    expect(root).toBe(resolveCanonicalRoot(join(process.cwd(), ".aegis")));
  });

  it("getAegisRoot() is memoized — same value on every call (F-2)", () => {
    delete process.env.AEGIS_ROOT;
    const first = getAegisRoot();
    process.env.AEGIS_ROOT = "/should-not-change-anything";
    const second = getAegisRoot();
    expect(first).toBe(second);
  });

  it("R-3: relative AEGIS_ROOT is resolved to an absolute canonical path (R-3/F-2 regression pin)", () => {
    // Before R-3 fix: AEGIS_ROOT=myroot returned "myroot" as-is (relative).
    // After fix: resolveCanonicalRoot(fromEnv) is applied, making it absolute.
    process.env.AEGIS_ROOT = "myroot";
    const root = getAegisRoot();
    expect(isAbsolute(root)).toBe(true);
    // Must equal what resolveCanonicalRoot would produce from cwd
    expect(root).toBe(resolveCanonicalRoot("myroot"));
  });

  it("R-3: relative AEGIS_ROOT — all ProjectContext paths are absolute", () => {
    // Verify that when a relative AEGIS_ROOT is set, the contextForProject paths are absolute.
    process.env.AEGIS_ROOT = "myroot";
    const aegisRoot = getAegisRoot();
    expect(isAbsolute(aegisRoot)).toBe(true);

    const ctx = contextForProject("myproj", aegisRoot);
    // Every authority-bearing path must be absolute.
    expect(isAbsolute(ctx.root)).toBe(true);
    expect(isAbsolute(ctx.policyPath)).toBe(true);
    expect(isAbsolute(ctx.decisionsDir)).toBe(true);
    expect(isAbsolute(ctx.approvalsDir)).toBe(true);
    expect(isAbsolute(ctx.auditLogPath)).toBe(true);
  });
});

// ─── isLegacyLayout ───────────────────────────────────────────────────────────

describe("isLegacyLayout", () => {
  it("is true when the aegis root has no projects/ subdir", () => {
    mkdirSync(ROOT, { recursive: true });
    expect(isLegacyLayout(ROOT)).toBe(true);
  });

  it("is true when the aegis root does not exist at all", () => {
    expect(isLegacyLayout(ROOT)).toBe(true);
  });

  it("is false once projects/ exists", () => {
    mkdirSync(join(ROOT, "projects"), { recursive: true });
    expect(isLegacyLayout(ROOT)).toBe(false);
  });
});

// ─── contextForProject — path correctness ────────────────────────────────────

describe("contextForProject", () => {
  it("computes all paths under projects/<name>/", () => {
    const ctx = contextForProject("my-auth-service", ROOT);
    const root = join(ROOT, "projects", "my-auth-service");
    // Use toMatchObject so adding new fields to ProjectContext does not break this test.
    expect(ctx).toMatchObject({
      name: "my-auth-service",
      root,
      auditLogPath: join(root, "audit-log.jsonl"),
      patternsPath: join(root, "patterns.jsonl"),
      sharedPatternsPath: join(ROOT, "shared-patterns.jsonl"),
      costLedgerPath: join(root, "cost-ledger.jsonl"),
      checkpointsDir: join(root, "checkpoints"),
      outputsDir: join(root, "outputs"),
      approvalsDir: join(root, "approvals"),
      decisionsDir: join(root, "decisions"),
      workspacesDir: join(root, "workspaces"),
      policyPath: join(root, "policy.json"),
      keyfilePath: join(root, "keyfile"),
      runsDir: join(root, "runs"),
      graphsDir: join(root, "graphs"),
    });
    // projectIdentity must be present with the correct name (CS-03 §2).
    expect(ctx.projectIdentity.name).toBe("my-auth-service");
  });

  it("shared patterns path is global — not nested under the project root", () => {
    const a = contextForProject("project-a", ROOT);
    const b = contextForProject("project-b", ROOT);
    expect(a.sharedPatternsPath).toBe(b.sharedPatternsPath);
    expect(a.sharedPatternsPath).toBe(join(ROOT, "shared-patterns.jsonl"));
  });
});

// ─── ensureProjectDirs ────────────────────────────────────────────────────────

describe("ensureProjectDirs", () => {
  it("creates root, checkpoints, outputs, and approvals directories", () => {
    const ctx = contextForProject("widget", ROOT);
    expect(existsSync(ctx.root)).toBe(false);
    ensureProjectDirs(ctx);
    expect(existsSync(ctx.root)).toBe(true);
    expect(existsSync(ctx.checkpointsDir)).toBe(true);
    expect(existsSync(ctx.outputsDir)).toBe(true);
    expect(existsSync(ctx.approvalsDir)).toBe(true);
    expect(existsSync(ctx.runsDir)).toBe(true);
    expect(existsSync(ctx.graphsDir)).toBe(true);
  });

  it("is idempotent — calling twice does not throw", () => {
    const ctx = contextForProject("widget", ROOT);
    ensureProjectDirs(ctx);
    expect(() => ensureProjectDirs(ctx)).not.toThrow();
  });
});

// ─── loadGlobalConfig / saveGlobalConfig ─────────────────────────────────────

describe("loadGlobalConfig", () => {
  it("returns defaults when aegis.json does not exist", () => {
    expect(loadGlobalConfig(ROOT)).toEqual({ projects: {} });
  });

  it("returns defaults when aegis.json is malformed", () => {
    mkdirSync(ROOT, { recursive: true });
    writeFileSync(join(ROOT, "aegis.json"), "{not json", "utf8");
    expect(loadGlobalConfig(ROOT)).toEqual({ projects: {} });
  });

  it("round-trips through saveGlobalConfig", () => {
    saveGlobalConfig({ activeProject: "foo", projects: { foo: { workingDirectory: "/code/foo" } } }, ROOT);
    expect(loadGlobalConfig(ROOT)).toEqual({
      activeProject: "foo",
      projects: { foo: { workingDirectory: "/code/foo" } },
    });
  });

  it("saveGlobalConfig creates the aegis root if missing", () => {
    expect(existsSync(ROOT)).toBe(false);
    saveGlobalConfig({ activeProject: "x", projects: {} }, ROOT);
    expect(existsSync(join(ROOT, "aegis.json"))).toBe(true);
  });
});

// ─── loadProjectConfig / saveProjectConfig ───────────────────────────────────

describe("loadProjectConfig / saveProjectConfig", () => {
  it("throws a clear error when project.json is missing", () => {
    const ctx = contextForProject("ghost", ROOT);
    expect(() => loadProjectConfig(ctx)).toThrow(/project config not found/);
  });

  it("round-trips project metadata", () => {
    const ctx = contextForProject("widget", ROOT);
    const config = { name: "widget", description: "a widget", createdAt: "2026-06-21T00:00:00.000Z" };
    saveProjectConfig(ctx, config);
    expect(loadProjectConfig(ctx)).toEqual(config);
  });
});

// ─── resolveProject — resolution chain priority ──────────────────────────────

describe("resolveProject — resolution chain (flag > env > cwd > config > default)", () => {
  beforeEach(() => {
    delete process.env.AEGIS_PROJECT;
    delete process.env.AEGIS_ROOT;
  });
  afterEach(() => {
    delete process.env.AEGIS_PROJECT;
    delete process.env.AEGIS_ROOT;
  });

  it("legacy layout + no overrides → flat paths, name 'default'", () => {
    process.env.AEGIS_ROOT = ROOT;
    const ctx = resolveProject();
    expect(ctx.name).toBe("default");
    // R-3/F-2: AEGIS_ROOT is now resolved to absolute, so ctx.root and all paths are absolute.
    const absROOT = resolveCanonicalRoot(ROOT);
    expect(ctx.root).toBe(absROOT);
    expect(ctx.auditLogPath).toBe(join(absROOT, "audit-log.jsonl"));
    expect(ctx.projectIdentity.canonicalRoot).toBe(absROOT);
  });

  it("explicit --project flag wins over everything else", () => {
    process.env.AEGIS_ROOT = ROOT;
    process.env.AEGIS_PROJECT = "env-project";
    saveGlobalConfig({ activeProject: "config-project", projects: {} }, ROOT);
    const ctx = resolveProject({ project: "flag-project", cwd: "/code/cwd-project" });
    expect(ctx.name).toBe("flag-project");
    // R-3: AEGIS_ROOT is resolved absolute, so ctx.root uses the absolute base.
    expect(ctx.root).toBe(join(resolveCanonicalRoot(ROOT), "projects", "flag-project"));
  });

  it("AEGIS_PROJECT env wins over cwd-match and config default", () => {
    process.env.AEGIS_ROOT = ROOT;
    process.env.AEGIS_PROJECT = "env-project";
    saveGlobalConfig(
      { activeProject: "config-project", projects: { "cwd-project": { workingDirectory: "/code/cwd-project" } } },
      ROOT
    );
    const ctx = resolveProject({ cwd: "/code/cwd-project" });
    expect(ctx.name).toBe("env-project");
  });

  it("cwd match wins over the persisted activeProject default", () => {
    process.env.AEGIS_ROOT = ROOT;
    saveGlobalConfig(
      { activeProject: "config-project", projects: { "cwd-project": { workingDirectory: "/code/cwd-project" } } },
      ROOT
    );
    const ctx = resolveProject({ cwd: "/code/cwd-project/nested/dir" });
    expect(ctx.name).toBe("cwd-project");
  });

  it("longest matching workingDirectory prefix wins among overlapping projects", () => {
    process.env.AEGIS_ROOT = ROOT;
    saveGlobalConfig(
      {
        projects: {
          parent: { workingDirectory: "/code" },
          child: { workingDirectory: "/code/billing-module" },
        },
      },
      ROOT
    );
    const ctx = resolveProject({ cwd: "/code/billing-module/src" });
    expect(ctx.name).toBe("child");
  });

  it("falls back to the persisted activeProject when no flag/env/cwd match", () => {
    process.env.AEGIS_ROOT = ROOT;
    saveGlobalConfig({ activeProject: "config-project", projects: {} }, ROOT);
    const ctx = resolveProject({ cwd: "/unrelated/dir" });
    expect(ctx.name).toBe("config-project");
    // Explicit (via config), so it resolves to a real project path, not the flat fallback.
    // R-3: AEGIS_ROOT is resolved absolute.
    expect(ctx.root).toBe(join(resolveCanonicalRoot(ROOT), "projects", "config-project"));
  });

  it("falls back to 'default' when nothing resolves and layout is already migrated", () => {
    process.env.AEGIS_ROOT = ROOT;
    mkdirSync(join(ROOT, "projects"), { recursive: true });
    const ctx = resolveProject();
    expect(ctx.name).toBe("default");
    // R-3: AEGIS_ROOT resolved absolute (dir now exists so realpathSync works).
    expect(ctx.root).toBe(join(resolveCanonicalRoot(ROOT), "projects", "default"));
  });

  it("explicit --project 'default' on an unmigrated layout resolves to projects/default/, not the flat root", () => {
    process.env.AEGIS_ROOT = ROOT;
    const ctx = resolveProject({ project: "default" });
    // R-3: AEGIS_ROOT resolved absolute.
    expect(ctx.root).toBe(join(resolveCanonicalRoot(ROOT), "projects", "default"));
  });

  it("does not create or move any files on disk", () => {
    process.env.AEGIS_ROOT = ROOT;
    resolveProject();
    resolveProject({ project: "another" });
    expect(existsSync(ROOT)).toBe(false);
  });
});
