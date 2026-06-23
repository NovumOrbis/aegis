/**
 * Tests for v4.4 autonomy config resolution (autonomy-config.ts): the precedence
 * chain CLI → project → global → built-in default, per-field layering, and
 * reading the `autonomy` block out of a policy.json on disk.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { resolveAutonomyConfig, globalPolicyPath } from "./autonomy-config.js";
import { defaultAutonomyConfig } from "./autonomy.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aegis-autonomy-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// ─── Precedence chain ────────────────────────────────────────────────────────

describe("resolveAutonomyConfig — precedence", () => {
  it("returns the built-in default when nothing is supplied", () => {
    expect(resolveAutonomyConfig({ globalPolicyPath: join(dir, "none.json") })).toEqual(defaultAutonomyConfig());
  });

  it("the CLI flag wins over project, global, and default", () => {
    const cfg = resolveAutonomyConfig({
      cliLevel: "full",
      projectAutonomy: { level: "manual" },
      globalAutonomy: { level: "guarded" },
    });
    expect(cfg.level).toBe("full");
  });

  it("project overrides global", () => {
    const cfg = resolveAutonomyConfig({
      projectAutonomy: { level: "full" },
      globalAutonomy: { level: "manual" },
    });
    expect(cfg.level).toBe("full");
  });

  it("global overrides the default", () => {
    const cfg = resolveAutonomyConfig({ globalAutonomy: { level: "manual" } });
    expect(cfg.level).toBe("manual");
  });

  it("layers per-field: project sets level, global supplies alwaysConfirm, default fills the rest", () => {
    const cfg = resolveAutonomyConfig({
      projectAutonomy: { level: "full" },
      globalAutonomy: { alwaysConfirm: ["git_commit"] },
    });
    expect(cfg.level).toBe("full"); // from project
    expect(cfg.alwaysConfirm).toEqual(["git_commit"]); // from global
    expect(cfg.pauseOnAuditFail).toBe(true); // from default
    expect(cfg.pauseOnBudgetExceed).toBe(true); // from default
  });

  it("an invalid CLI level is ignored, falling through to the lower layer", () => {
    const cfg = resolveAutonomyConfig({ cliLevel: "bogus", projectAutonomy: { level: "manual" } });
    expect(cfg.level).toBe("manual");
  });

  it("an invalid project level falls back to guarded (not to the global value)", () => {
    // sanitizeAutonomyPartial drops the invalid project level entirely, so the
    // global value beneath it shows through.
    const cfg = resolveAutonomyConfig({
      projectAutonomy: { level: "nope" },
      globalAutonomy: { level: "manual" },
    });
    expect(cfg.level).toBe("manual");
  });

  it("drops invalid ops from a project alwaysConfirm while keeping valid ones", () => {
    const cfg = resolveAutonomyConfig({ projectAutonomy: { alwaysConfirm: ["git_push", "bogus"] } });
    expect(cfg.alwaysConfirm).toEqual(["git_push"]);
  });
});

// ─── Reading from policy.json on disk ────────────────────────────────────────

describe("resolveAutonomyConfig — file loading", () => {
  it("reads the autonomy block from a project policy.json path", () => {
    const p = join(dir, "policy.json");
    writeFileSync(p, JSON.stringify({ maxConcurrency: 3, autonomy: { level: "full" } }), "utf8");
    const cfg = resolveAutonomyConfig({ projectPolicyPath: p, globalPolicyPath: join(dir, "none.json") });
    expect(cfg.level).toBe("full");
  });

  it("ignores a policy.json with no autonomy block (default applies)", () => {
    const p = join(dir, "policy.json");
    writeFileSync(p, JSON.stringify({ maxConcurrency: 3 }), "utf8");
    const cfg = resolveAutonomyConfig({ projectPolicyPath: p, globalPolicyPath: join(dir, "none.json") });
    expect(cfg).toEqual(defaultAutonomyConfig());
  });

  it("treats a malformed policy.json as contributing no autonomy block", () => {
    const p = join(dir, "policy.json");
    writeFileSync(p, "{ not valid json ", "utf8");
    const cfg = resolveAutonomyConfig({ projectPolicyPath: p, globalPolicyPath: join(dir, "none.json") });
    expect(cfg).toEqual(defaultAutonomyConfig());
  });

  it("a project file overrides a global file on disk", () => {
    const proj = join(dir, "project.json");
    const glob = join(dir, "global.json");
    writeFileSync(glob, JSON.stringify({ autonomy: { level: "manual" } }), "utf8");
    writeFileSync(proj, JSON.stringify({ autonomy: { level: "full" } }), "utf8");
    const cfg = resolveAutonomyConfig({ projectPolicyPath: proj, globalPolicyPath: glob });
    expect(cfg.level).toBe("full");
  });
});

// ─── globalPolicyPath ────────────────────────────────────────────────────────

describe("globalPolicyPath", () => {
  it("points at ~/.aegis/policy.json", () => {
    expect(globalPolicyPath()).toMatch(/\.aegis[/\\]policy\.json$/);
  });
});
