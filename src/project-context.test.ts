import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import {
  contextForProject,
  ensureProjectDirs,
  getAegisRoot,
  isLegacyLayout,
  loadGlobalConfig,
  loadProjectConfig,
  resolveProject,
  saveGlobalConfig,
  saveProjectConfig,
} from "./project-context.js";

const ROOT = ".aegis/test-project-context";

function cleanup() {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
}
beforeEach(cleanup);
afterEach(cleanup);

// ─── getAegisRoot ─────────────────────────────────────────────────────────────

describe("getAegisRoot", () => {
  it("returns .aegis by default", () => {
    delete process.env.AEGIS_ROOT;
    expect(getAegisRoot()).toBe(".aegis");
  });

  it("honors AEGIS_ROOT override", () => {
    process.env.AEGIS_ROOT = "/tmp/somewhere";
    expect(getAegisRoot()).toBe("/tmp/somewhere");
    delete process.env.AEGIS_ROOT;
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
    expect(ctx).toEqual({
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
    expect(ctx.root).toBe(ROOT);
    expect(ctx.auditLogPath).toBe(join(ROOT, "audit-log.jsonl"));
  });

  it("explicit --project flag wins over everything else", () => {
    process.env.AEGIS_ROOT = ROOT;
    process.env.AEGIS_PROJECT = "env-project";
    saveGlobalConfig({ activeProject: "config-project", projects: {} }, ROOT);
    const ctx = resolveProject({ project: "flag-project", cwd: "/code/cwd-project" });
    expect(ctx.name).toBe("flag-project");
    expect(ctx.root).toBe(join(ROOT, "projects", "flag-project"));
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
    expect(ctx.root).toBe(join(ROOT, "projects", "config-project"));
  });

  it("falls back to 'default' when nothing resolves and layout is already migrated", () => {
    process.env.AEGIS_ROOT = ROOT;
    mkdirSync(join(ROOT, "projects"), { recursive: true });
    const ctx = resolveProject();
    expect(ctx.name).toBe("default");
    expect(ctx.root).toBe(join(ROOT, "projects", "default"));
  });

  it("explicit --project 'default' on an unmigrated layout resolves to projects/default/, not the flat root", () => {
    process.env.AEGIS_ROOT = ROOT;
    const ctx = resolveProject({ project: "default" });
    expect(ctx.root).toBe(join(ROOT, "projects", "default"));
  });

  it("does not create or move any files on disk", () => {
    process.env.AEGIS_ROOT = ROOT;
    resolveProject();
    resolveProject({ project: "another" });
    expect(existsSync(ROOT)).toBe(false);
  });
});
