/**
 * `aegis resume` CLI command tests (design §14).
 *
 * The CLI runs as a separate node process against the *compiled* engine in
 * dist/, so we build once before the suite. Real agent dispatch happens
 * through the system `claude` binary (claudeCliExecutor) — for the
 * "resumes with --budget" case we put a fake `claude` script on PATH instead
 * of spawning a real one.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, chmodSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const ROOT = process.cwd();
const BIN = join(ROOT, "bin", "aegis.js");
const SECRET = "cli-resume-test-secret";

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

/** Write a fake `claude` executable on its own dir and return that dir for PATH. */
function fakeClaudeBin(dir: string): string {
  const binDir = join(dir, "fake-bin");
  mkdirSync(binDir, { recursive: true });
  const script = join(binDir, "claude");
  const payload = JSON.stringify({
    result: "Reviewed src/auth.ts thoroughly. Finding: no issues found, all tests pass. This is long enough to clear the static audit length gate.",
    usage: { input_tokens: 10, output_tokens: 50 },
  }).replace(/'/g, "'\\''");
  writeFileSync(script, `#!/bin/sh\necho '${payload}'\n`, "utf8");
  chmodSync(script, 0o755);
  return binDir;
}

describe("aegis CLI: resume", () => {
  let dir: string;
  let logPath: string;
  let checkpointDir: string;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "ignore" });
  }, 120000);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-resume-cli-"));
    logPath = join(dir, "audit-log.jsonl");
    checkpointDir = join(dir, "checkpoints");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function baseEnv(): Record<string, string> {
    return {
      ...process.env,
      AEGIS_AUDIT_LOG: logPath,
      AEGIS_HMAC_SECRET: SECRET,
      AEGIS_CHECKPOINT_DIR: checkpointDir,
    } as Record<string, string>;
  }

  function seedCheckpoint(executionId: string, nodeId: string): string {
    const execDir = join(checkpointDir, executionId);
    mkdirSync(execDir, { recursive: true });
    const path = join(execDir, `${nodeId}.json`);
    writeFileSync(path, JSON.stringify({
      version: 1,
      nodeId,
      executionId,
      strategy: "sequential-pipeline",
      completedRounds: [
        { round: 1, role: "drafter", output: "draft output text", tokensUsed: 50, completedAt: new Date().toISOString() },
      ],
      completedSubAgents: [],
      nextRound: 2,
      pendingSubAgents: [
        { subId: `${nodeId}.r2`, scope: [], role: "reviser", description: "revise it" },
      ],
      tokensBudget: 50,
      tokensUsed: 50,
      savedAt: new Date().toISOString(),
      reason: "budget_exhausted",
    }), "utf8");
    return path;
  }

  it("reports cleanly when there are no checkpoints for the execution", () => {
    const r = runCli(["resume", "exec_none"], baseEnv());
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.checkpoints).toEqual([]);
    expect(parsed.message).toMatch(/no checkpoints/i);
  });

  it("lists checkpoints without executing anything when --budget is omitted", () => {
    seedCheckpoint("exec_list", "n1");
    const r = runCli(["resume", "exec_list"], baseEnv());
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.checkpoints).toHaveLength(1);
    const cp = parsed.checkpoints[0];
    expect(cp.node_id).toBe("n1");
    expect(cp.strategy).toBe("sequential-pipeline");
    expect(cp.completed_rounds).toBe(1);
    expect(cp.pending_rounds).toBe(1);
    expect(cp.tokens_used).toBe(50);
    expect(cp.reason).toBe("budget_exhausted");
    expect(cp.stale).toBe(false);
    // No execution happened — the checkpoint file must still exist.
    expect(existsSync(join(checkpointDir, "exec_list", "n1.json"))).toBe(true);
  });

  it("resumes with --budget, completes the node, and deletes the checkpoint", () => {
    seedCheckpoint("exec_run", "n1");
    const fakeBinDir = fakeClaudeBin(dir);
    const env = { ...baseEnv(), PATH: `${fakeBinDir}:${process.env.PATH}` };

    const r = runCli(["resume", "exec_run", "--budget", "5000"], env);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.resumed).toHaveLength(1);
    expect(parsed.resumed[0].node_id).toBe("n1");
    expect(parsed.resumed[0].completed).toBe(true);
    expect(existsSync(join(checkpointDir, "exec_run", "n1.json"))).toBe(false);
  });

  it("rejects a non-positive --budget", () => {
    seedCheckpoint("exec_bad_budget", "n1");
    const r = runCli(["resume", "exec_bad_budget", "--budget", "0"], baseEnv());
    expect(r.code).not.toBe(0);
  });
});
