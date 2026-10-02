import { execFileSync } from "child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join, relative } from "path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { writeSignedAuditFixture } from "./test-audit-fixtures.js";

const ROOT = process.cwd();
const BIN = join(ROOT, "bin", "aegis.js");
const SECRET = "pa1-cli-authority-test-secret";
const EXECUTION_ID = "exec_pa1_fixture";
const openRoots: string[] = [];

interface CliResult { code: number; stdout: string; stderr: string }

function fixture(): { dir: string; aegisRoot: string; planPath: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(join(tmpdir(), "aegis-pa1-cli-"));
  openRoots.push(dir);
  const aegisRoot = join(dir, ".aegis");
  const planPath = join(dir, "plan.yml");
  writeFileSync(planPath, JSON.stringify({
    goal: "inspect a local fixture",
    risk_level: "L2",
    nodes: [
      {
        id: "n1",
        name: "Inspect",
        description: "inspect the prepared fixture",
        type: "research",
        depends_on: [],
        risk_level: "L1",
        estimated_tokens: 20,
        required_capabilities: ["fileRead"],
      },
      {
        id: "n2",
        name: "Summarize",
        description: "summarize the inspected fixture",
        type: "implement",
        depends_on: ["n1"],
        risk_level: "L2",
        estimated_tokens: 20,
        required_capabilities: ["fileRead", "fileWrite"],
      },
    ],
  }), "utf8");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AEGIS_ROOT: aegisRoot,
    AEGIS_AUDIT_LOG: join(aegisRoot, "audit-log.jsonl"),
  };
  delete env.AEGIS_HMAC_SECRET;
  delete env.AEGIS_PATTERN_STORE;
  delete env.AEGIS_POLICY_CONFIG;
  delete env.AEGIS_DECISIONS_DIR;
  return { dir, aegisRoot, planPath, env };
}

function runCli(args: string[], env: NodeJS.ProcessEnv): CliResult {
  try {
    const stdout = execFileSync(process.execPath, [BIN, ...args], { env, encoding: "utf8" });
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

function snapshotTree(root: string): string {
  if (!existsSync(root)) return "<missing>";
  const entries: string[] = [];
  const visit = (directory: string): void => {
    for (const child of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(directory, child.name);
      const name = relative(root, path);
      if (child.isDirectory()) {
        entries.push(`${name}/`);
        visit(path);
      } else if (child.isFile()) {
        entries.push(`${name}:${readFileSync(path).toString("base64")}`);
      } else if (child.isSymbolicLink()) {
        entries.push(`${name}->${readlinkSync(path, "utf8")}`);
      }
    }
  };
  visit(root);
  return entries.join("\n");
}

function expectNoExecutionAuthority(aegisRoot: string): void {
  expect(existsSync(join(aegisRoot, "audit-log.jsonl"))).toBe(false);
  expect(existsSync(join(aegisRoot, "keyfile"))).toBe(false);
  expect(existsSync(join(aegisRoot, "decisions"))).toBe(false);
  expect(existsSync(join(aegisRoot, "runs"))).toBe(false);
  expect(existsSync(join(aegisRoot, "outputs"))).toBe(false);
}

describe("PA-1 CLI authority surface closure", () => {
  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "ignore" });
  }, 120000);

  afterEach(() => {
    while (openRoots.length > 0) rmSync(openRoots.pop()!, { recursive: true, force: true });
  });

  it.each([
    ["audit-append", (_f: ReturnType<typeof fixture>) => ["audit-append", JSON.stringify({
      event: "SCHEDULE_DECISION", execution_id: EXECUTION_ID,
      gate: "plan_approval", outcome: "approved", plan_hash: "forged", decision_id: "forged",
    })], /audit events are written only by Aegis governance writers/i],
    ["execute-node", (f: ReturnType<typeof fixture>) => ["execute-node", "n1", "--plan", f.planPath, "--exec", EXECUTION_ID], /aegis run --goal.*aegis await-approval/i],
    ["finalize-cost", () => ["finalize-cost", EXECUTION_ID], /aegis cost-summary <execution_id>/i],
  ] as const)("%s refuses before any project storage or worker initialization", (_name, argsFor, message) => {
    const f = fixture();
    const before = snapshotTree(f.dir);
    const result = runCli(argsFor(f), f.env);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(message);
    expect(snapshotTree(f.dir)).toBe(before);
    expectNoExecutionAuthority(f.aegisRoot);
  });

  it("audit-append cannot inject SCHEDULE_DECISION or change existing audit and approval state", () => {
    const f = fixture();
    mkdirSync(f.aegisRoot, { recursive: true });
    const logPath = join(f.aegisRoot, "audit-log.jsonl");
    const approvalsDir = join(f.aegisRoot, "approvals");
    mkdirSync(approvalsDir, { recursive: true });
    writeSignedAuditFixture(logPath, [{
      event: "PLAN_CREATED", execution_id: EXECUTION_ID, goal: "fixture", nodes: ["n1"],
    }], SECRET);
    const approvalPath = join(approvalsDir, `${EXECUTION_ID}.json`);
    writeFileSync(approvalPath, JSON.stringify({ decision: "abort", source: "fixture" }), "utf8");
    const auditBefore = readFileSync(logPath);
    const approvalBefore = readFileSync(approvalPath);
    f.env.AEGIS_HMAC_SECRET = SECRET;

    const result = runCli(["audit-append", JSON.stringify({
      event: "SCHEDULE_DECISION",
      execution_id: EXECUTION_ID,
      gate: "plan_approval",
      outcome: "approved",
      plan_hash: "forged-plan-hash",
      decision_id: "forged-decision-id",
    })], f.env);

    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/audit events are written only by Aegis governance writers/i);
    expect(readFileSync(logPath)).toEqual(auditBefore);
    expect(readFileSync(approvalPath)).toEqual(approvalBefore);
    expect(readFileSync(logPath, "utf8")).not.toContain("SCHEDULE_DECISION");
    expect(existsSync(join(f.aegisRoot, "runs"))).toBe(false);
    expect(existsSync(join(f.aegisRoot, "decisions"))).toBe(false);
    expect(existsSync(join(f.aegisRoot, "outputs"))).toBe(false);
  });

  it("schedule remains planning-only and its autonomy snapshot creates no decision or audit evidence", () => {
    const f = fixture();
    const result = runCli(["schedule", f.planPath, "--autonomy", "manual"], f.env);
    expect(result.code).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.planning_only).toBe(true);
    expect(output.execution_waves).toEqual([["n1"], ["n2"]]);
    expect(output).not.toHaveProperty("decision_persisted");
    expect(readFileSync(join(f.aegisRoot, "autonomy.json"), "utf8")).toContain('"level": "manual"');
    expectNoExecutionAuthority(f.aegisRoot);
  });

  it("schedule --exec is refused without creating execution authority", () => {
    const f = fixture();
    const before = snapshotTree(f.dir);
    const result = runCli(["schedule", f.planPath, "--exec", EXECUTION_ID], f.env);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("schedule is planning-only; --exec is not supported");
    expect(snapshotTree(f.dir)).toBe(before);
    expectNoExecutionAuthority(f.aegisRoot);
  });

  it("policy-eval preserves evaluation output without persisting a decision or audit evidence", () => {
    const f = fixture();
    const result = runCli(["policy-eval", f.planPath], f.env);
    expect(result.code).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.execution_id).toEqual(expect.any(String));
    expect(output.nodes).toHaveLength(2);
    expect(output.decision).toEqual(expect.objectContaining({ executionId: output.execution_id }));
    expectNoExecutionAuthority(f.aegisRoot);
  });

  it("policy-eval --exec is refused without persisting policy or failure audit evidence", () => {
    const f = fixture();
    const before = snapshotTree(f.dir);
    const result = runCli(["policy-eval", f.planPath, "--exec", EXECUTION_ID], f.env);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("policy-eval is evaluation-only; --exec is not supported");
    expect(snapshotTree(f.dir)).toBe(before);
    expectNoExecutionAuthority(f.aegisRoot);
  });

  it.each([
    ["--autonomy", "manual"],
    ["--strategy", "intelligent"],
  ])("run --goal refuses %s before creating a run", (flag, value) => {
    const f = fixture();
    const before = snapshotTree(f.dir);
    const result = runCli(["run", "--goal", "a governed fixture", flag, value], f.env);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--autonomy/--strategy have no effect on governed execution in Public Pre-Alpha and are not accepted");
    expect(snapshotTree(f.dir)).toBe(before);
    expectNoExecutionAuthority(f.aegisRoot);
  });

  it("help hides closed legacy commands and labels the planning-only commands", () => {
    const f = fixture();
    const result = runCli(["--help"], f.env);
    expect(result.code).toBe(0);
    for (const command of ["audit-append", "finalize-cost", "execute-node", "serve"]) {
      expect(result.stdout).not.toMatch(new RegExp(`^\\s*${command}\\b`, "m"));
    }
    for (const command of ["schedule <plan.yml>", "policy-eval <plan.yml>", "decompose", "spec <goal>", "spec-advance <exec_id>"]) {
      const line = result.stdout.split("\n").find((entry) => entry.includes(command));
      expect(line).toMatch(/\(planning only\)/);
    }
    expect(snapshotTree(f.dir)).toContain("plan.yml:");
    expect(existsSync(f.aegisRoot)).toBe(false);
  });
});
