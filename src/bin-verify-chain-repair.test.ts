/**
 * Security tests for `verify-chain --repair` gating (fix C2).
 *
 * repair() launders a tampered chain into a "valid" one, so the CLI must:
 *   · refuse `--repair` without an explicit `--confirm-repair`,
 *   · on confirmation, re-sign and record a CHAIN_REPAIRED event stamped with
 *     the authorizing operator.
 *
 * The CLI imports the compiled engine from dist/, so we build once first.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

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

describe("aegis CLI: verify-chain --repair gating (C2)", () => {
  let dir: string;
  let logPath: string;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "ignore" });
  }, 120000);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-repair-"));
    logPath = join(dir, "audit-log.jsonl");
    runCli(["audit-append", JSON.stringify({ event: "PLAN_CREATED", execution_id: "c1", goal: "g", nodes: ["n1"] })], logPath);
    runCli(["audit-append", JSON.stringify({ event: "NODE_COMPLETED", execution_id: "c1", node_id: "n1", tokens_used: 100 })], logPath);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function readLog(): Array<Record<string, unknown>> {
    return readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  }
  function tamper(): void {
    const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
    lines[1] = lines[1]!.replace('"tokens_used":100', '"tokens_used":999');
    writeFileSync(logPath, lines.join("\n") + "\n", "utf8");
  }

  it("refuses --repair without --confirm-repair (non-zero, no rewrite)", () => {
    const before = readFileSync(logPath, "utf8");
    const r = runCli(["verify-chain", "--repair"], logPath);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/--confirm-repair/);
    expect(readFileSync(logPath, "utf8")).toBe(before); // log untouched
    expect(readLog().some((e) => e.event === "CHAIN_REPAIRED")).toBe(false);
  });

  it("repairs with --confirm-repair and records CHAIN_REPAIRED with the operator", () => {
    const r = runCli(["verify-chain", "--repair", "--confirm-repair"], logPath, { AEGIS_OPERATOR: "alice" });
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.repaired).toBe(true);
    expect(parsed.operator).toBe("alice");

    const repaired = readLog().find((e) => e.event === "CHAIN_REPAIRED");
    expect(repaired).toBeDefined();
    expect(repaired!.operator).toBe("alice");
    expect(repaired!.was_broken).toBe(false);

    // The re-signed chain (incl. the new CHAIN_REPAIRED entry) verifies clean.
    expect(JSON.parse(runCli(["verify-chain"], logPath).stdout).valid).toBe(true);
  });

  it("re-signs a tampered chain and flags was_broken: true", () => {
    tamper();
    expect(JSON.parse(runCli(["verify-chain"], logPath).stdout).valid).toBe(false);

    const r = runCli(["verify-chain", "--repair", "--confirm-repair"], logPath, { AEGIS_OPERATOR: "bob" });
    expect(r.code).toBe(0);
    const repaired = readLog().find((e) => e.event === "CHAIN_REPAIRED");
    expect(repaired!.was_broken).toBe(true);
    expect(JSON.parse(runCli(["verify-chain"], logPath).stdout).valid).toBe(true);
  });
});
