/**
 * `aegis pattern-lookup` CLI test for SplitPattern reuse (design §13.5).
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const ROOT = process.cwd();
const BIN = join(ROOT, "bin", "aegis.js");

interface CliResult { code: number; stdout: string; stderr: string }

function runCli(args: string[], env: Record<string, string>): CliResult {
  try {
    const stdout = execFileSync("node", [BIN, ...args], { env, encoding: "utf8" });
    return { code: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string };
    return {
      code: e.status ?? 1,
      stdout: e.stdout?.toString() ?? "",
      stderr: e.stderr?.toString() ?? "",
    };
  }
}

describe("aegis CLI: pattern-lookup split patterns", () => {
  let dir: string;
  let storePath: string;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "ignore" });
  }, 120000);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-pattern-lookup-split-"));
    storePath = join(dir, "patterns.jsonl");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function seedSplitPattern(): void {
    const pattern = {
      type: "split_pattern",
      id: "split_abc123",
      taskType: "implement",
      goalFingerprint: ["implement", "authentication", "login", "session", "middleware"],
      splitStrategy: [
        { subId: "n1.a", scope: ["auth/login.ts"], role: "worker", description: "Build login" },
        { subId: "n1.b", scope: ["auth/session.ts"], role: "worker", description: "Build session" },
        { subId: "n1.c", scope: ["auth/middleware.ts"], role: "worker", description: "Build middleware" },
      ],
      alignmentScore: 94,
      qualityScore: 88,
      tokenCost: 4200,
      reuseCount: 3,
      extractedAt: new Date().toISOString(),
      executionId: "exec_seed",
    };
    writeFileSync(storePath, JSON.stringify(pattern) + "\n", "utf8");
  }

  it("returns a matching split pattern alongside the reusable pattern key", () => {
    seedSplitPattern();
    const env = { ...process.env, AEGIS_PATTERN_STORE: storePath } as Record<string, string>;
    const r = runCli(["pattern-lookup", "implement", "authentication", "login", "session", "middleware"], env);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.split_pattern).not.toBeNull();
    expect(parsed.split_pattern.id).toBe("split_abc123");
    expect(parsed.split_pattern.task_type).toBe("implement");
    expect(parsed.split_pattern.alignment_score).toBe(94);
    expect(parsed.split_pattern.quality_score).toBe(88);
    expect(parsed.split_pattern.split_strategy).toHaveLength(3);
    expect(parsed.split_pattern.reuse_count).toBe(3);
    expect(parsed.reusable_pattern).toBeNull();
  });

  it("returns null split_pattern when no keyword overlap is high enough", () => {
    seedSplitPattern();
    const env = { ...process.env, AEGIS_PATTERN_STORE: storePath } as Record<string, string>;
    const r = runCli(["pattern-lookup", "deploy", "kubernetes", "cluster", "networking"], env);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.split_pattern).toBeNull();
  });

  it("returns null split_pattern on an empty pattern store", () => {
    const env = { ...process.env, AEGIS_PATTERN_STORE: storePath } as Record<string, string>;
    const r = runCli(["pattern-lookup", "implement", "authentication"], env);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.split_pattern).toBeNull();
  });
});
