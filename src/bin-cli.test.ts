/**
 * Regression: the `verify-chain` and `replay` CLI commands must be wired into
 * bin/aegis.js. Both wrap already-tested engine methods, so these tests assert
 * the dispatch + output contract end-to-end against the spawned CLI.
 *
 * The CLI runs as a separate node process and imports the *compiled* engine
 * from dist/, so we build once before the suite (vitest itself runs against
 * src/ via vite, leaving dist/ potentially stale).
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const ROOT = process.cwd();
const BIN = join(ROOT, "bin", "aegis.js");
const SECRET = "cli-test-secret";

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

describe("aegis CLI: verify-chain + replay", () => {
  let dir: string;
  let logPath: string;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "ignore" });
  }, 120000);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-cli-"));
    logPath = join(dir, "audit-log.jsonl");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function seedChain(): void {
    runCli(["audit-append", JSON.stringify({ event: "PLAN_CREATED", execution_id: "c1", goal: "g", nodes: ["n1", "n2"] })], logPath);
    runCli(["audit-append", JSON.stringify({ event: "NODE_STARTED", execution_id: "c1", node_id: "n1" })], logPath);
    runCli(["audit-append", JSON.stringify({ event: "NODE_COMPLETED", execution_id: "c1", node_id: "n1", tokens_used: 100 })], logPath);
  }

  it("verify-chain reports valid on an intact log (exit 0)", () => {
    seedChain();
    const r = runCli(["verify-chain"], logPath);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ valid: true });
  });

  it("verify-chain detects tampering and exits 1", () => {
    seedChain();
    const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
    lines[2] = lines[2]!.replace('"tokens_used":100', '"tokens_used":999');
    writeFileSync(logPath, lines.join("\n") + "\n", "utf8");

    const r = runCli(["verify-chain"], logPath);
    expect(r.code).toBe(1);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.valid).toBe(false);
    expect(parsed.brokenAt).toBe(3);
  });

  it("replay reconstructs a snapshot with parallel groups", () => {
    seedChain();
    runCli(["audit-append", JSON.stringify({ event: "NODE_COMPLETED", execution_id: "c1", node_id: "n2", tokens_used: 50 })], logPath);

    const r = runCli(["replay", "c1"], logPath);
    expect(r.code).toBe(0);
    const snap = JSON.parse(r.stdout);
    expect(snap.execution_id).toBe("c1");
    expect(snap.total_tokens).toBe(150);
    expect(Array.isArray(snap.parallel_groups)).toBe(true);
    expect(typeof snap.parallel_summary).toBe("string");
    expect(snap.node_states.map((n: { node_id: string }) => n.node_id).sort()).toEqual(["n1", "n2"]);
  });
});
