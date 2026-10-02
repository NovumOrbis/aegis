import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const BIN = join(ROOT, "bin", "aegis.js");
const ORCHESTRATE = readFileSync(join(ROOT, "skills", "orchestrate", "SKILL.md"), "utf8");
const CLAUDE = readFileSync(join(ROOT, "CLAUDE.md"), "utf8");
const EXECUTION_PLAN = readFileSync(join(ROOT, "docs", "EXECUTION_PLAN.md"), "utf8");
const DEMO = readFileSync(join(ROOT, "docs", "demo.md"), "utf8");
const PLUGIN = JSON.parse(readFileSync(join(ROOT, ".claude-plugin", "plugin.json"), "utf8")) as {
  skills: Array<{ name: string; path: string; command: string }>;
};

describe("Alpha-C2 CLI truthfulness closure", () => {
  it("real CLI help keeps doctor wiring and does not advertise an API fallback", () => {
    const help = execFileSync(process.execPath, [BIN, "--help"], { encoding: "utf8" });

    expect(help).toContain("doctor                          read-only first-run readiness check (local Claude Code CLI)");
    expect(help).toContain("run --goal <text>");
    expect(help).not.toMatch(/\bexecute-node\b/);
    expect(help).not.toMatch(/^  audit-append\b/m);
    expect(help).not.toMatch(/^  finalize-cost\b/m);
    expect(help).not.toMatch(/^  serve\b/m);
    expect(help).not.toMatch(/falls back to direct Claude API/i);
    expect(help).not.toMatch(/Claude API \(HTTP POST/i);

    const resumeLine = help.split("\n").find((line) => line.includes("resume <exec_id>"));
    expect(resumeLine).toMatch(/list checkpoint evidence/i);
    expect(resumeLine).toMatch(/continuation is disabled \(no resume or retry\)/i);
    expect(resumeLine).not.toMatch(/\bcontinue\b/i);

    const approvalLine = help.split("\n").find((line) => line.includes("await-approval <exec_id>"));
    expect(approvalLine).toMatch(/terminal/i);
    expect(approvalLine).not.toMatch(/dashboard/i);

    for (const command of ["schedule <plan.yml>", "policy-eval <plan.yml>", "decompose", "spec <goal>", "spec-advance <exec_id>"]) {
      const line = help.split("\n").find((candidate) => candidate.includes(command));
      expect(line, `${command} is marked planning-only`).toMatch(/\(planning only\)/);
    }
  });

  it("does not export the legacy independently role-selected orchestrate skill", () => {
    expect(PLUGIN.skills.map((skill) => skill.name)).not.toContain("orchestrate");
    expect(ORCHESTRATE).toMatch(/legacy compatibility source/i);
    expect(ORCHESTRATE).toMatch(/not exported[\s\S]{0,80}Public Alpha/i);
    expect(ORCHESTRATE).toMatch(/not a supported[\s\S]{0,80}entrypoint/i);
    expect(ORCHESTRATE).toMatch(/aegis run --goal/i);
  });

  it("keeps retained legacy skill explicitly fail-closed if read as source", () => {
    expect(ORCHESTRATE).toMatch(/governed local Claude Code CLI executor/i);
    expect(ORCHESTRATE).toMatch(/fail closed/i);
    expect(ORCHESTRATE).toMatch(/dashboard[\s\S]{0,180}inspection[\s\S]{0,180}(status|evidence)/i);
    expect(ORCHESTRATE).toMatch(/await-approval[\s\S]{0,220}terminal/i);
    expect(ORCHESTRATE).not.toMatch(/Claude API|API fallback|ANTHROPIC_API_KEY/i);
    expect(ORCHESTRATE).not.toMatch(/dashboard[\s\S]{0,260}\b(?:Go|Abort)\b|click \*\*Go\*\*|click \*\*Abort\*\*/i);
  });

  it("keeps current agent and execution-plan guidance truthful", () => {
    expect(CLAUDE).toMatch(/npm test\s+# vitest — full suite; no unexplained regression from the accepted baseline/);
    expect(CLAUDE).toMatch(/Checkpoint evidence[\s\S]{0,220}checkpoint recovery and execution resume are disabled/i);
    expect(CLAUDE).not.toMatch(/one-click resume|POST \/api\/execution\/:id\/resume|Checkpoint & Resume UI/i);

    const qualityGate = EXECUTION_PLAN.slice(
      EXECUTION_PLAN.indexOf("### Quality gate (every task, no exceptions)"),
      EXECUTION_PLAN.indexOf("### Merge discipline"),
    );
    expect(qualityGate).toMatch(/no unexplained regression from\s+the accepted baseline/i);
    expect(qualityGate).not.toMatch(/Floor:\s*\*\*1700 tests\*\*/i);
  });

  it("keeps the doctor dispatch and the accepted executor authority intact", () => {
    const cli = readFileSync(BIN, "utf8");
    const doctor = readFileSync(join(ROOT, "src", "doctor.ts"), "utf8");
    const readiness = readFileSync(join(ROOT, "CURRENT_READINESS_AUTHORITY.md"), "utf8");

    expect(cli).toContain('case "doctor": return cmdDoctor(engine, args, ctx);');
    expect(doctor).toContain("const selectedCommand = defaultExecutorCommand();");
    expect(doctor).toContain("resolveLocalExecutorIdentity({ command: selectedCommand })");
    expect(readiness).toContain("defaultExecutorCommand()");
    expect(readiness).toContain("resolveLocalExecutorIdentity(...)");
  });

  it("describes runtime identity as discovery evidence, not authentication proof", () => {
    expect(DEMO).toMatch(/runtime-executable`\/`runtime-identity` rows describe runtime\s+discovery and executable identity only; they do not prove authentication/i);
    expect(DEMO).toContain("`credential-auth` remains `NOT_PROVABLE`");
    expect(DEMO).not.toMatch(/runtime-executable.*rows confirm[^\n]*authentication/i);
    expect(DEMO).not.toMatch(/runtime-identity.*proves?[^\n]*authentication/i);
  });

  it("keeps deterministic demo-smoke claims narrow", () => {
    expect(DEMO).toMatch(/development\/CI plumbing validation/i);
    expect(DEMO).toMatch(/existing integration\/test seams/i);
    expect(DEMO).toMatch(/compiled stub\s+executor/i);
    expect(DEMO).toMatch(/not prove[s]?\s+general multi-round spec convergence/i);
    expect(DEMO).toContain("does not exercise the complete evaluator-feedback-owner");
    expect(DEMO).toMatch(/C\s+compiler/i);
  });
});
