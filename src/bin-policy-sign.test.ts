/**
 * `aegis policy-sign` CLI command tests (security fix F06).
 *
 * Runs against the compiled engine in dist/, exactly like the other bin-*
 * suites. Verifies the CLI writes a `.sig` file that PolicyGate then trusts,
 * and that tampering with the policy file after signing is detected.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const ROOT = process.cwd();
const BIN = join(ROOT, "bin", "aegis.js");
const SECRET = "cli-policy-sign-test-secret";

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

describe("aegis CLI: policy-sign", () => {
  let dir: string;
  let policyPath: string;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "ignore" });
  }, 120000);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-policy-sign-cli-"));
    policyPath = join(dir, "policy.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function baseEnv(): Record<string, string> {
    // CS-03 §6: AEGIS_ROOT must be the temp dir itself (not dir/.aegis) so that
    // canonicalRoot = realpathSync(dir) and policyPath = join(dir, "policy.json")
    // passes the project-boundary containment check (policy.json is inside dir).
    return {
      ...process.env,
      AEGIS_HMAC_SECRET: SECRET,
      AEGIS_ROOT: dir,
    } as Record<string, string>;
  }

  it("fails clearly when the target policy file does not exist", () => {
    const result = runCli(["policy-sign", join(dir, "missing.json")], baseEnv());
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/not found/);
  });

  it("writes a `.sig` file containing a 64-char hex HMAC digest", () => {
    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: 2 }), "utf8");
    const result = runCli(["policy-sign", policyPath], baseEnv());
    expect(result.code).toBe(0);

    const sigPath = `${policyPath}.sig`;
    expect(existsSync(sigPath)).toBe(true);
    expect(readFileSync(sigPath, "utf8").trim()).toMatch(/^[0-9a-f]{64}$/);

    const printed = JSON.parse(result.stdout);
    expect(printed.policy_path).toBe(policyPath);
    expect(printed.signature_path).toBe(sigPath);
  });

  it("a policy-eval run against the signed file accepts its settings", () => {
    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: 1 }), "utf8");
    runCli(["policy-sign", policyPath], baseEnv());

    const planPath = join(dir, "plan.yml");
    writeFileSync(
      planPath,
      [
        "goal: ship a small fix",
        "risk_level: L2",
        "nodes:",
        "  - id: n1",
        "    name: Research",
        "    description: research the fix",
        "    type: research",
        "    depends_on: []",
        "    risk_level: L1",
        "    estimated_tokens: 300",
        "    required_capabilities: [fileRead]",
        "  - id: n2",
        "    name: Implement",
        "    description: implement the fix",
        "    type: implement",
        "    depends_on: [n1]",
        "    risk_level: L2",
        "    estimated_tokens: 500",
        "    required_capabilities: [fileWrite]",
      ].join("\n"),
      "utf8",
    );

    const result = runCli(["policy-eval", planPath], {
      ...baseEnv(),
      AEGIS_POLICY_CONFIG: policyPath,
      AEGIS_PATTERN_STORE: join(dir, "patterns.jsonl"),
      AEGIS_AUDIT_LOG: join(dir, "audit-log.jsonl"),
    });
    expect(result.code).toBe(0);
    const printed = JSON.parse(result.stdout);
    expect(printed.max_concurrency).toBe(1);
    expect(existsSync(join(dir, "audit-log.jsonl"))).toBe(false);
    expect(existsSync(join(dir, "decisions"))).toBe(false);
  });

  it("a policy-eval run rejects a signed file that was tampered with after signing", () => {
    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: 1 }), "utf8");
    runCli(["policy-sign", policyPath], baseEnv());

    // Tamper with the content after signing, without re-signing.
    writeFileSync(policyPath, JSON.stringify({ maxConcurrency: 10 }), "utf8");

    const planPath = join(dir, "plan.yml");
    writeFileSync(
      planPath,
      [
        "goal: ship a small fix",
        "risk_level: L2",
        "nodes:",
        "  - id: n1",
        "    name: Research",
        "    description: research the fix",
        "    type: research",
        "    depends_on: []",
        "    risk_level: L1",
        "    estimated_tokens: 300",
        "    required_capabilities: [fileRead]",
        "  - id: n2",
        "    name: Implement",
        "    description: implement the fix",
        "    type: implement",
        "    depends_on: [n1]",
        "    risk_level: L2",
        "    estimated_tokens: 500",
        "    required_capabilities: [fileWrite]",
      ].join("\n"),
      "utf8",
    );

    const result = runCli(["policy-eval", planPath], {
      ...baseEnv(),
      AEGIS_POLICY_CONFIG: policyPath,
      AEGIS_PATTERN_STORE: join(dir, "patterns.jsonl"),
      AEGIS_AUDIT_LOG: join(dir, "audit-log.jsonl"),
    });
    // F-1/F-13: tampered policy is now a hard failure, not a warn-and-default.
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("policy_signature_invalid");
    expect(result.stdout).toBe("");
    expect(existsSync(join(dir, "audit-log.jsonl"))).toBe(false);
    expect(existsSync(join(dir, "decisions"))).toBe(false);
  });
});
