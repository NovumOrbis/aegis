/**
 * PA-9 (PA9-B) public export exclusion contract. Verifies the private
 * manifest `release/public-export.json` against the development tree; PA-10
 * performs the actual export. This file is itself excluded from the export.
 */
import { describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import { existsSync, readFileSync } from "fs";
import { dirname, join, normalize } from "path";

const ROOT = process.cwd();
const manifest = JSON.parse(readFileSync(join(ROOT, "release", "public-export.json"), "utf8")) as {
  publicExportValidation: {
    stage: string; required: boolean; target: string; excludedPrivateTests: string[];
    assertionCarryover: string; requiredGates: Array<{ gate: string; coverage: string }>;
  };
  release: string; packageVersion: string; classification: string;
  exclude: Array<{ pattern: string; reason: string }>; requiredPublicDocuments: string[];
};
const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
const excluded = (path: string): boolean => manifest.exclude.some(({ pattern }) =>
  pattern.endsWith("/**") ? path.startsWith(pattern.slice(0, -2)) : path === pattern);
const publicTree = tracked.filter((p) => !excluded(p));

describe("PA9-B public export exclusion contract", () => {
  it("names the release identity and classification", () => {
    expect(manifest.release).toBe("v0.6.0-prealpha.1");
    expect(manifest.packageVersion).toBe(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version);
    expect(manifest.classification).toBe("Public Pre-Alpha / Restricted Research Preview");
  });

  it("excludes the exact plugin, internal, and CLAUDE.md paths, each with a reason", () => {
    const patterns = manifest.exclude.map((e) => e.pattern);
    for (const required of [
      ".claude-plugin/**", "hooks/**", "skills/audit-report/**", "skills/replay/**", "skills/learn/**",
      "skills/orchestrate/**", "agents/plan-agent.md", "docs/evidence/**", "docs/EXECUTION_PLAN.md",
      "scripts/run-s1-v2-remediation-evidence.mjs", "CLAUDE.md", "docs/program/**", "docs/verification/**",
    ]) expect(patterns, required).toContain(required);
    for (const e of manifest.exclude) expect(e.reason.length, e.pattern).toBeGreaterThan(5);
  });

  it("keeps CLAUDE.md and the plugin in the private repository", () => {
    for (const path of ["CLAUDE.md", ".claude-plugin/plugin.json", "hooks/hooks.json", "agents/plan-agent.md"]) {
      expect(tracked, path).toContain(path);
    }
  });

  it("leaves no plugin or internal material in the simulated public tree", () => {
    for (const path of publicTree) {
      expect(path).not.toMatch(/^(\.claude-plugin|hooks|skills|docs\/evidence|docs\/program|docs\/verification|release)\//);
      expect(["CLAUDE.md", "agents/plan-agent.md", "docs/EXECUTION_PLAN.md", "CURRENT_READINESS_AUTHORITY.md"]).not.toContain(path);
    }
    for (const doc of manifest.requiredPublicDocuments) expect(publicTree, doc).toContain(doc);
  });

  it("no public markdown links to an excluded or missing file", () => {
    for (const file of publicTree.filter((p) => p.endsWith(".md"))) {
      const text = readFileSync(join(ROOT, file), "utf8");
      for (const m of text.matchAll(/\]\(([^)#\s]+)(#[^)]*)?\)/g)) {
        const href = m[1]!;
        if (/^(https?:|mailto:)/.test(href)) continue;
        const target = normalize(join(dirname(file), href)).replace(/\/$/, "");
        expect(excluded(target), `${file} -> ${href}`).toBe(false);
        expect(publicTree.some((p) => p === target || p.startsWith(`${target}/`)) || existsSync(join(ROOT, target)), `${file} -> ${href}`).toBe(true);
      }
    }
  });

  it("no public test or source reads a file the export removes", () => {
    for (const file of publicTree.filter((p) => /^src\/.*\.(ts|mjs|cjs)$/.test(p))) {
      const text = readFileSync(join(ROOT, file), "utf8");
      expect(text, file).not.toMatch(/read\w*\([^)]*(CURRENT_READINESS_AUTHORITY|EXECUTION_PLAN|\.claude-plugin|docs", "verification|"skills")/);
    }
  });
});


describe("PA-9 Corrective R1 public assertion carryover", () => {
  it("requires retained export-safe cold-clone tests for all four public release gates", () => {
    const obligation = manifest.publicExportValidation;
    expect(obligation.stage).toBe("PA-10");
    expect(obligation.required).toBe(true);
    expect(obligation.target).toBe("public export / cold public clone");
    expect(obligation.excludedPrivateTests).toEqual([
      "src/alpha-c1-truthfulness.test.ts", "src/alpha-c2-cli-truthfulness.test.ts",
    ]);
    for (const file of obligation.excludedPrivateTests) {
      expect(excluded(file), file).toBe(true);
      expect(tracked, file).toContain(file);
    }
    expect(obligation.assertionCarryover).toContain("remain mandatory release obligations");
    expect(obligation.assertionCarryover).toContain("PA-10 MUST provide retained/export-safe tests");
    expect(obligation.requiredGates).toEqual([
      { gate: "G-15", coverage: "release claims / known limitations / prohibited claims" },
      { gate: "G-16", coverage: "status + SECURITY + disclosure consistency" },
      { gate: "G-21", coverage: "CLI help / supported-vs-planning-vs-legacy surface truth" },
      { gate: "G-22", coverage: "unsupported-feature truthfulness" },
    ]);
    const checklist = readFileSync(join(ROOT, "docs/RELEASE_CHECKLIST.md"), "utf8");
    expect(checklist).toContain("PA-10 MUST provide retained/export-safe tests");
    expect(checklist).toContain("cold public clone");
    for (const { gate } of obligation.requiredGates) expect(checklist).toContain(gate);
    for (const file of obligation.excludedPrivateTests) expect(checklist).toContain(file);
    expect(checklist).toContain("public-surface assertions remain mandatory release obligations");
  });
});
