/**
 * v4.2 PR3 CLI: `aegis cost-summary` (human-readable + --json) and
 * `aegis finalize-cost` (writes COST_SUMMARY). Spawned against the compiled
 * dist/, mirroring bin-cli.test.ts's pattern.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const ROOT = process.cwd();
const BIN = join(ROOT, "bin", "aegis.js");
const SECRET = "cli-cost-test-secret";

interface CliResult { code: number; stdout: string; stderr: string }

function runCli(args: string[], logPath: string): CliResult {
  const env = { ...process.env, AEGIS_AUDIT_LOG: logPath, AEGIS_HMAC_SECRET: SECRET };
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

describe("aegis CLI: cost-summary + finalize-cost", () => {
  let dir: string;
  let logPath: string;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "ignore" });
  }, 120000);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-cost-cli-"));
    logPath = join(dir, "audit-log.jsonl");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function seed(): void {
    runCli(["audit-append", JSON.stringify({
      event: "NODE_STARTED", execution_id: "c1", node_id: "n1", node_name: "research", harness: "claude",
    })], logPath);
    runCli(["audit-append", JSON.stringify({
      event: "NODE_COMPLETED", execution_id: "c1", node_id: "n1", node_name: "research", status: "completed",
      tokens_used: 25542, input_tokens: 5000, output_tokens: 20542, tokens_estimated: false,
      model: "claude-opus-4-8", cost_usd: 0.13,
    })], logPath);
    runCli(["audit-append", JSON.stringify({
      event: "NODE_STARTED", execution_id: "c1", node_id: "n2", node_name: "implement", harness: "claude",
    })], logPath);
    runCli(["audit-append", JSON.stringify({
      event: "NODE_COMPLETED", execution_id: "c1", node_id: "n2", node_name: "implement", status: "completed",
      tokens_used: 42000, input_tokens: 10000, output_tokens: 32000, tokens_estimated: false,
      model: "claude-sonnet-4-6", cost_usd: 0.08,
    })], logPath);
  }

  it("finalize-cost writes a COST_SUMMARY event and prints the rollup", () => {
    seed();
    const r = runCli(["finalize-cost", "c1"], logPath);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.total_input_tokens).toBe(15000);
    expect(parsed.total_output_tokens).toBe(52542);
    expect(parsed.total_cost_usd).toBeCloseTo(0.21, 6);

    const verify = runCli(["verify-chain"], logPath);
    expect(verify.code).toBe(0);
  });

  it("cost-summary prints a human-readable breakdown with model and harness sections", () => {
    seed();
    const r = runCli(["cost-summary", "c1"], logPath);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Cost Summary — c1");
    expect(r.stdout).toContain("By model:");
    expect(r.stdout).toContain("opus");
    expect(r.stdout).toContain("sonnet");
    expect(r.stdout).toContain("By harness:");
    expect(r.stdout).toContain("claude");
    expect(r.stdout).toContain("Most expensive nodes:");
  });

  it("cost-summary --json produces valid, parseable JSON", () => {
    seed();
    const r = runCli(["cost-summary", "c1", "--json"], logPath);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.execution_id).toBe("c1");
    expect(parsed.by_model["claude-opus-4-8"].node_count).toBe(1);
    expect(Array.isArray(parsed.per_node)).toBe(true);
  });

  it("cost-summary fails cleanly for a missing execution", () => {
    const r = runCli(["cost-summary", "no-such-exec"], logPath);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("no events found");
  });
});
