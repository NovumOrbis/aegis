/**
 * v4.3 CLI: `aegis spec`, `spec-advance`, `spec-status`, `spec-confirm`.
 * Spawned against compiled dist/, mirroring bin-autonomy.test.ts. AEGIS_ROOT
 * isolates per-project storage; AEGIS_AUDIT_LOG pins the audit log.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const ROOT = process.cwd();
const BIN = join(ROOT, "bin", "aegis.js");
const SECRET = "cli-spec-test-secret";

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

describe("aegis CLI: spec refinement", () => {
  let dir: string;
  let logPath: string;
  let env: Record<string, string>;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "ignore" });
  }, 120000);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-spec-root-"));
    logPath = join(dir, "audit-log.jsonl");
    env = { AEGIS_ROOT: dir, AEGIS_AUDIT_LOG: logPath };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function readLog(): Array<Record<string, unknown>> {
    if (!existsSync(logPath)) return [];
    return readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  }

  function writeSpecFixture(execId: string, spec: Record<string, unknown>): void {
    mkdirSync(join(dir, "specs"), { recursive: true });
    const state = { executionId: execId, phase: "refining", spec, transcript: [], maxRounds: 5 };
    writeFileSync(join(dir, "specs", `${execId}.json`), JSON.stringify(state), { mode: 0o600 });
  }

  it("1. 'spec' engages a vague creation goal and seeds the file", () => {
    const r = runCli(["spec", "build a Todo API", "--exec", "exec_a"], env);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.engaged).toBe(true);
    expect(parsed.execution_id).toBe("exec_a");
    expect(existsSync(join(dir, "specs", "exec_a.json"))).toBe(true);
    expect(readLog().some((e) => e.event === "SPEC_STARTED")).toBe(true);
  });

  it("2. 'spec' skips a precise goal naming a file and writes SPEC_SKIPPED", () => {
    const r = runCli(["spec", "review src/auth.ts for bugs", "--exec", "exec_b"], env);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.engaged).toBe(false);
    expect(readLog().some((e) => e.event === "SPEC_SKIPPED")).toBe(true);
  });

  it("3. '--no-spec' forces a skip even on a vague goal", () => {
    const r = runCli(["spec", "build a Todo API", "--exec", "exec_c", "--no-spec"], env);
    expect(JSON.parse(r.stdout).engaged).toBe(false);
  });

  it("4. a non-interactive run skips (AEGIS_NO_INTERACTION=1)", () => {
    const r = runCli(["spec", "build a Todo API", "--exec", "exec_d"], { ...env, AEGIS_NO_INTERACTION: "1" });
    expect(JSON.parse(r.stdout).engaged).toBe(false);
  });

  it("5. '--max-rounds' is clamped and persisted", () => {
    runCli(["spec", "build a payment platform", "--exec", "exec_e", "--max-rounds", "99"], env);
    const r = runCli(["spec-status", "exec_e"], env);
    expect(JSON.parse(r.stdout).max_rounds).toBe(8);
  });

  it("6. 'spec-status' reports the phase and transcript", () => {
    runCli(["spec", "build a Todo API", "--exec", "exec_f"], env);
    const r = runCli(["spec-status", "exec_f"], env);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.phase).toBe("asking");
    expect(Array.isArray(parsed.transcript)).toBe(true);
  });

  it("7. 'spec-status' fails for an unknown execution", () => {
    const r = runCli(["spec-status", "nope"], env);
    expect(r.code).not.toBe(0);
  });

  it("8. 'spec-confirm' refuses a standalone spec without a bound run", () => {
    writeSpecFixture("exec_g", {
      goal: "build a Todo API", refinedGoal: "A REST Todo API",
      scope: { included: ["CRUD"], excluded: [] }, acceptanceCriteria: ["create todo"],
      constraints: [], edgeCases: [], assumptions: [], openQuestions: [],
      confirmed: false, refinementRounds: 2, executionId: "exec_g",
    });
    const before = readFileSync(join(dir, "specs", "exec_g.json"), "utf8");
    const r = runCli(["spec-confirm", "exec_g"], env);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("EXECUTION_NOT_FOUND");
    expect(readFileSync(join(dir, "specs", "exec_g.json"), "utf8")).toBe(before);
    expect(readLog().filter(e => e.event === "SPEC_CONFIRMED")).toEqual([]);
  });

  it("9. 'spec-confirm' fails when there is no refined spec to confirm", () => {
    runCli(["spec", "build a Todo API", "--exec", "exec_h"], env);
    const r = runCli(["spec-confirm", "exec_h"], env);
    expect(r.code).not.toBe(0);
  });

  it("10. 'spec-advance' converges when no open questions remain", () => {
    writeSpecFixture("exec_i", {
      goal: "g", refinedGoal: "G", scope: { included: [], excluded: [] },
      acceptanceCriteria: [], constraints: [], edgeCases: [], assumptions: [],
      openQuestions: [], confirmed: false, refinementRounds: 1, executionId: "exec_i",
    });
    const r = runCli(["spec-advance", "exec_i"], env);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.converged).toBe(true);
    expect(parsed.phase).toBe("refining");
    expect(readLog().some((e) => e.event === "SPEC_REFINED")).toBe(true);
  });

  it("11. 'spec' auto-generates an execution id when --exec is omitted", () => {
    const r = runCli(["spec", "build a Todo API"], env);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.execution_id).toMatch(/^exec_/);
  });

  it("12. the spec audit chain verifies end-to-end", () => {
    runCli(["spec", "build a Todo API", "--exec", "exec_j"], env);
    writeSpecFixture("exec_j", {
      goal: "build a Todo API", refinedGoal: "A REST Todo API",
      scope: { included: [], excluded: [] }, acceptanceCriteria: ["x"],
      constraints: [], edgeCases: [], assumptions: [], openQuestions: [],
      confirmed: false, refinementRounds: 1, executionId: "exec_j",
    });
    expect(runCli(["spec-confirm", "exec_j"], env).code).toBe(1);
    expect(readLog().some(e => e.event === "SPEC_CONFIRMED")).toBe(false);
    const r = runCli(["verify-chain"], env);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).valid).toBe(true);
  });
});
