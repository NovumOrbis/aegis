/**
 * v4.8 CLI: `aegis memory <show|edit|clear|stats|update>` — two-layer memory.
 * Spawned against the compiled dist/, mirroring bin-workspace.test.ts.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "fs";
import { tmpdir, homedir } from "os";
import { join } from "path";
import { AuditLog } from "./audit-log.js";

const ROOT = process.cwd();
const BIN = join(ROOT, "bin", "aegis.js");
const SECRET = "cli-memory-test-secret";

interface CliResult { code: number; stdout: string; stderr: string }

function runCli(args: string[], env: Record<string, string>): CliResult {
  try {
    const stdout = execFileSync("node", [BIN, ...args], {
      env: { ...process.env, AEGIS_HMAC_SECRET: SECRET, ...env },
      encoding: "utf8",
    });
    return { code: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string };
    return { code: e.status ?? 1, stdout: e.stdout?.toString() ?? "", stderr: e.stderr?.toString() ?? "" };
  }
}

const PERSONAL_MEMORY_PATH = join(homedir(), ".aegis", "personal-memory.json");

describe("aegis CLI: memory show/edit/clear/stats/update", () => {
  let dir: string;
  let env: Record<string, string>;
  let hadPersonalBackup = false;
  const backupPath = PERSONAL_MEMORY_PATH + ".test-backup";

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "ignore" });
  }, 120000);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-memory-root-"));
    env = { AEGIS_ROOT: dir, AEGIS_AUDIT_LOG: join(dir, "audit-log.jsonl") };
    hadPersonalBackup = existsSync(PERSONAL_MEMORY_PATH);
    if (hadPersonalBackup) writeFileSync(backupPath, readFileSync(PERSONAL_MEMORY_PATH, "utf8"), "utf8");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (hadPersonalBackup) {
      writeFileSync(PERSONAL_MEMORY_PATH, readFileSync(backupPath, "utf8"), "utf8");
      rmSync(backupPath, { force: true });
    } else if (existsSync(PERSONAL_MEMORY_PATH)) {
      rmSync(PERSONAL_MEMORY_PATH, { force: true });
    }
  });

  it("show prints blank Project Memory as JSON when nothing exists yet", () => {
    const r = runCli(["memory", "show"], env);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.projectName).toBe("default");
    expect(parsed.techStack).toEqual([]);
  });

  it("show --personal prints Personal Memory as JSON", () => {
    const r = runCli(["memory", "show", "--personal"], env);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.communicationStyle).toBe("plain");
  });

  it("clear refuses without --confirm", () => {
    const r = runCli(["memory", "clear"], env);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("--confirm");
  });

  it("clear --confirm resets project memory to blank", () => {
    const memoryPath = join(dir, "memory", "project-memory.json");
    const before = runCli(["memory", "show"], env);
    expect(JSON.parse(before.stdout).techStack).toEqual([]);
    const r = runCli(["memory", "clear", "--confirm"], env);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).cleared).toBe(true);
    expect(existsSync(memoryPath)).toBe(true);
  });

  it("stats shows last-updated dates and counts for both layers", () => {
    const r = runCli(["memory", "stats"], env);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(typeof parsed.project.lastUpdated).toBe("string");
    expect(typeof parsed.personal.lastUpdated).toBe("string");
    expect(parsed.project.techStackCount).toBe(0);
  });

  it("update extracts and merges learnings from a completed execution", () => {
    const planPath = join(dir, "plan.yml");
    writeFileSync(
      planPath,
      [
        "goal: \"Build a TypeScript Express API\"",
        "risk_level: L2",
        "nodes:",
        "  - id: n1",
        "    name: \"Implement auth\"",
        "    description: \"Implement JWT auth using Express middleware\"",
        "    type: implement",
        "    depends_on: []",
        "    risk_level: L2",
        "    estimated_tokens: 500",
      ].join("\n"),
      "utf8"
    );
    new AuditLog(env.AEGIS_AUDIT_LOG!, SECRET).append("AUDIT_PASS", "exec_mem1", { audit_layer: "static" });
    const r = runCli(["memory", "update", "exec_mem1", "--plan", planPath], env);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.updated).toBe(true);
    expect(parsed.tech_stack_added).toContain("TypeScript");

    const after = runCli(["memory", "show"], env);
    expect(JSON.parse(after.stdout).techStack).toContain("Express");
  });
});
