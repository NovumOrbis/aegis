import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  cmdProjectCurrent,
  cmdProjectDelete,
  cmdProjectInit,
  cmdProjectList,
  cmdProjectMigrate,
  cmdProjectSwitch,
} from "./project-commands.js";
import { contextForProject, loadGlobalConfig, resolveCanonicalRoot } from "./project-context.js";
import { AuditLog } from "./audit-log.js";

const ROOT = ".aegis/test-project-commands";

function cleanup() {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
  delete process.env.AEGIS_ROOT;
  delete process.env.AEGIS_PROJECT;
}
beforeEach(() => {
  cleanup();
  process.env.AEGIS_ROOT = ROOT;
});
afterEach(cleanup);

// ─── init ─────────────────────────────────────────────────────────────────────

describe("cmdProjectInit", () => {
  it("creates the full directory scaffold", () => {
    cmdProjectInit("widget");
    const ctx = contextForProject("widget", ROOT);
    expect(existsSync(ctx.root)).toBe(true);
    expect(existsSync(ctx.checkpointsDir)).toBe(true);
    expect(existsSync(ctx.outputsDir)).toBe(true);
    expect(existsSync(ctx.approvalsDir)).toBe(true);
    expect(existsSync(join(ctx.root, "project.json"))).toBe(true);
  });

  it("generates a per-project keyfile", () => {
    cmdProjectInit("widget");
    const ctx = contextForProject("widget", ROOT);
    expect(existsSync(ctx.keyfilePath)).toBe(true);
    const secret = readFileSync(ctx.keyfilePath, "utf8").trim();
    expect(secret.length).toBeGreaterThan(0);
  });

  it("writes project.json with the given metadata", () => {
    // PA-4: the target working directory must exist; it is stored canonically.
    const target = mkdtempSync(join(tmpdir(), "aegis-widget-target-"));
    cmdProjectInit("widget", { description: "a widget service", workingDir: target });
    const ctx = contextForProject("widget", ROOT);
    const config = JSON.parse(readFileSync(join(ctx.root, "project.json"), "utf8"));
    expect(config.name).toBe("widget");
    expect(config.description).toBe("a widget service");
    expect(config.workingDirectory).toBe(realpathSync(target));
    rmSync(target, { recursive: true, force: true });
    expect(typeof config.createdAt).toBe("string");
  });

  it("sets the new project as active", () => {
    cmdProjectInit("widget");
    expect(loadGlobalConfig(ROOT).activeProject).toBe("widget");
  });

  it("registers the project's workingDirectory in aegis.json for cwd matching", () => {
    const target = mkdtempSync(join(tmpdir(), "aegis-widget-target-"));
    cmdProjectInit("widget", { workingDir: target });
    expect(loadGlobalConfig(ROOT).projects?.widget?.workingDirectory).toBe(realpathSync(target));
    rmSync(target, { recursive: true, force: true });
  });

  it("rejects invalid project names", () => {
    expect(() => cmdProjectInit("has a space")).toThrow(/invalid project name/);
    expect(() => cmdProjectInit("../escape")).toThrow(/invalid project name/);
  });

  it("rejects re-initializing an existing project", () => {
    cmdProjectInit("widget");
    expect(() => cmdProjectInit("widget")).toThrow(/already exists/);
  });
});

// ─── list ─────────────────────────────────────────────────────────────────────

describe("cmdProjectList", () => {
  it("returns an empty array when no projects/ directory exists", () => {
    expect(cmdProjectList(ROOT)).toEqual([]);
  });

  it("returns every initialized project, sorted by name", () => {
    cmdProjectInit("zeta");
    cmdProjectInit("alpha");
    const list = cmdProjectList(ROOT);
    expect(list.map((p) => p.name)).toEqual(["alpha", "zeta"]);
  });
});

// ─── switch ───────────────────────────────────────────────────────────────────

describe("cmdProjectSwitch", () => {
  it("updates aegis.json activeProject", () => {
    cmdProjectInit("alpha");
    cmdProjectInit("beta"); // init also sets active — switch back to alpha
    cmdProjectSwitch("alpha", ROOT);
    expect(loadGlobalConfig(ROOT).activeProject).toBe("alpha");
  });

  it("throws when switching to a project that does not exist", () => {
    expect(() => cmdProjectSwitch("ghost", ROOT)).toThrow(/does not exist/);
  });
});

// ─── current ──────────────────────────────────────────────────────────────────

describe("cmdProjectCurrent", () => {
  it("reflects the resolved project context", () => {
    cmdProjectInit("widget");
    const ctx = cmdProjectCurrent();
    expect(ctx.name).toBe("widget");
  });

  it("honors an explicit project override", () => {
    cmdProjectInit("widget");
    cmdProjectInit("gadget");
    const ctx = cmdProjectCurrent({ project: "widget" });
    expect(ctx.name).toBe("widget");
  });
});

// ─── delete ───────────────────────────────────────────────────────────────────

describe("cmdProjectDelete", () => {
  it("removes the project directory when forced", () => {
    cmdProjectInit("widget");
    const ctx = contextForProject("widget", ROOT);
    expect(existsSync(ctx.root)).toBe(true);
    cmdProjectDelete("widget", { force: true }, ROOT);
    expect(existsSync(ctx.root)).toBe(false);
  });

  it("throws without --force, leaving the project untouched", () => {
    cmdProjectInit("widget");
    const ctx = contextForProject("widget", ROOT);
    expect(() => cmdProjectDelete("widget", {}, ROOT)).toThrow(/without confirmation/);
    expect(existsSync(ctx.root)).toBe(true);
  });

  it("throws when deleting a project that does not exist", () => {
    expect(() => cmdProjectDelete("ghost", { force: true }, ROOT)).toThrow(/does not exist/);
  });

  it("clears activeProject in aegis.json if the deleted project was active", () => {
    cmdProjectInit("widget");
    expect(loadGlobalConfig(ROOT).activeProject).toBe("widget");
    cmdProjectDelete("widget", { force: true }, ROOT);
    expect(loadGlobalConfig(ROOT).activeProject).toBeUndefined();
  });

  it("removes the project's registry entry", () => {
    cmdProjectInit("widget");
    cmdProjectDelete("widget", { force: true }, ROOT);
    expect(loadGlobalConfig(ROOT).projects?.widget).toBeUndefined();
  });
});

// ─── migrate ──────────────────────────────────────────────────────────────────

describe("cmdProjectMigrate", () => {
  function seedFlatLayout() {
    mkdirSync(ROOT, { recursive: true });
    const log = new AuditLog(join(ROOT, "audit-log.jsonl"));
    log.append("PLAN_CREATED", "exec_1", { goal: "g", risk_level: "L1", node_count: 1, nodes: ["n1"], approved_by: "human" });
    writeFileSync(join(ROOT, "patterns.jsonl"), '{"type":"success_pattern"}\n', "utf8");
    writeFileSync(join(ROOT, "policy.json"), '{"maxConcurrency":3}\n', "utf8");
    mkdirSync(join(ROOT, "checkpoints", "exec_1"), { recursive: true });
    writeFileSync(join(ROOT, "checkpoints", "exec_1", "n1.json"), "{}", "utf8");
  }

  it("moves flat files into projects/default/, preserving .bak originals", () => {
    seedFlatLayout();
    cmdProjectMigrate(ROOT);

    const ctx = contextForProject("default", ROOT);
    expect(existsSync(ctx.auditLogPath)).toBe(true);
    expect(existsSync(ctx.patternsPath)).toBe(true);
    expect(existsSync(ctx.policyPath)).toBe(true);
    expect(existsSync(join(ctx.checkpointsDir, "exec_1", "n1.json"))).toBe(true);

    expect(existsSync(join(ROOT, "audit-log.jsonl.bak"))).toBe(true);
    expect(existsSync(join(ROOT, "patterns.jsonl.bak"))).toBe(true);
    expect(existsSync(join(ROOT, "checkpoints.bak"))).toBe(true);
  });

  it("the migrated audit log keeps a valid HMAC chain (same keyfile content)", () => {
    seedFlatLayout();
    const originalKeyfile = readFileSync(join(ROOT, "keyfile"), "utf8");
    cmdProjectMigrate(ROOT);

    const ctx = contextForProject("default", ROOT);
    expect(readFileSync(ctx.keyfilePath, "utf8")).toBe(originalKeyfile);

    const migratedLog = new AuditLog(ctx.auditLogPath);
    expect(migratedLog.verify().valid).toBe(true);
  });

  it("sets activeProject to 'default' in aegis.json", () => {
    seedFlatLayout();
    cmdProjectMigrate(ROOT);
    expect(loadGlobalConfig(ROOT).activeProject).toBe("default");
  });

  it.each(["runs", "graphs", "decisions"])("AEG-005: refuses a flat layout that holds %s and changes nothing", (dirName) => {
    seedFlatLayout();
    mkdirSync(join(ROOT, dirName), { recursive: true });
    writeFileSync(join(ROOT, dirName, "run_1.json"), "{}", "utf8");
    const before = readFileSync(join(ROOT, "audit-log.jsonl"), "utf8");

    expect(() => cmdProjectMigrate(ROOT)).toThrow(new RegExp(`does not relocate \\(${dirName}\\)`));

    expect(existsSync(join(ROOT, "projects"))).toBe(false);
    expect(readFileSync(join(ROOT, "audit-log.jsonl"), "utf8")).toBe(before);
    expect(existsSync(join(ROOT, "audit-log.jsonl.bak"))).toBe(false);
    expect(existsSync(join(ROOT, dirName, "run_1.json"))).toBe(true);
  });

  it("is idempotent — a second call is a no-op once migrated", () => {
    seedFlatLayout();
    cmdProjectMigrate(ROOT);
    const ctx = contextForProject("default", ROOT);
    const before = readFileSync(ctx.auditLogPath, "utf8");
    expect(() => cmdProjectMigrate(ROOT)).not.toThrow();
    expect(readFileSync(ctx.auditLogPath, "utf8")).toBe(before);
  });

  it("moves nothing when there are no flat files present, but still scaffolds projects/default/", () => {
    mkdirSync(ROOT, { recursive: true });
    expect(() => cmdProjectMigrate(ROOT)).not.toThrow();
    const ctx = contextForProject("default", ROOT);
    expect(existsSync(ctx.root)).toBe(true);
    expect(existsSync(ctx.auditLogPath)).toBe(false);
  });

  it("is a true no-op once projects/ already exists (post-migration)", () => {
    seedFlatLayout();
    cmdProjectMigrate(ROOT);
    const beforeConfig = readFileSync(join(ROOT, "aegis.json"), "utf8");
    cmdProjectMigrate(ROOT);
    expect(readFileSync(join(ROOT, "aegis.json"), "utf8")).toBe(beforeConfig);
  });

  it("after migration, resolveProject (no overrides) resolves into projects/default/", () => {
    seedFlatLayout();
    cmdProjectMigrate(ROOT);
    const ctx = cmdProjectCurrent();
    // R-3/F-2: AEGIS_ROOT is resolved to absolute, so ctx.root uses the absolute base.
    expect(ctx.root).toBe(join(resolveCanonicalRoot(ROOT), "projects", "default"));
  });
});
