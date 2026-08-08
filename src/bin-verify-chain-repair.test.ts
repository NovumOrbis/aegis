/** C1: every CLI repair request is unavailable and byte-preserving. */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createHash } from "crypto";

const ROOT = process.cwd();
const BIN = join(ROOT, "bin", "aegis.js");
const SECRET = "repair-test-secret";

interface CliResult { code: number; stdout: string; stderr: string }

function runCli(args: string[], logPath: string, extraEnv: Record<string, string> = {}): CliResult {
  const env = { ...process.env, AEGIS_AUDIT_LOG: logPath, AEGIS_HMAC_SECRET: SECRET, ...extraEnv };
  try {
    const stdout = execFileSync("node", [BIN, ...args], { env, encoding: "utf8" });
    return { code: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string };
    return { code: e.status ?? 1, stdout: e.stdout?.toString() ?? "", stderr: e.stderr?.toString() ?? "" };
  }
}

describe("aegis CLI: verify-chain repair hard-disable (C1)", () => {
  let dir: string;
  let logPath: string;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "ignore" });
  }, 120000);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-repair-disabled-"));
    logPath = join(dir, "audit-log.jsonl");
    runCli(["audit-append", JSON.stringify({ event: "PLAN_CREATED", execution_id: "c1", goal: "g", nodes: ["n1"] })], logPath);
    runCli(["audit-append", JSON.stringify({ event: "NODE_COMPLETED", execution_id: "c1", node_id: "n1", tokens_used: 100 })], logPath);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.each([
    ["--repair"],
    ["--repair", "--confirm-repair"],
    ["--confirm-repair", "--repair"],
    ["--repair", "--repair"],
    ["--repair", "--confirm-repair", "--repair"],
  ])("refuses repair flags %j before mutation", (...args: string[]) => {
    const before = readFileSync(logPath);
    const beforeHash = createHash("sha256").update(before).digest("hex");
    const result = runCli(["verify-chain", ...args], logPath, { AEGIS_OPERATOR: "alice" });

    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/repair is unavailable/i);
    expect(readFileSync(logPath)).toEqual(before);
    expect(createHash("sha256").update(readFileSync(logPath)).digest("hex")).toBe(beforeHash);
    expect(readFileSync(logPath, "utf8")).not.toMatch(/CHAIN_REPAIRED/);
  });
});
