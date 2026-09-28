/**
 * Dashboard and CLI execution-ID boundaries (ADR-003 U063, U064, U065, U071,
 * U072).
 *
 * The dashboard builds approval-file paths from an execution id that, in
 * canvas mode, arrives directly in an HTTP request body. Before this, that id
 * reached `path.join(approvalsDir, execId + ".json")` with only a
 * non-empty-string check, so `"../../evil"` wrote an approval record outside
 * the approvals directory.
 *
 * The dashboard carries its own copy of the canonical allowlist because argv
 * parsing and route setup run before the engine is loaded. This file asserts
 * the copy AGREES with `src/execution-id.ts` over a shared corpus, so the two
 * cannot drift — which is the only thing that makes a second copy acceptable.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { isValidExecutionId } from "./execution-id.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const dashboardSource = readFileSync(join(repoRoot, "bin", "aegis-dashboard.js"), "utf8");

/**
 * Re-create the dashboard's validator from its own source, so the test
 * exercises the shipped predicate rather than a transcription of it.
 */
function dashboardValidator(): (v: unknown) => boolean {
  const reMatch = dashboardSource.match(/const DASHBOARD_EXECUTION_ID_RE = (\/.+?\/);/);
  if (!reMatch) throw new Error("DASHBOARD_EXECUTION_ID_RE not found in bin/aegis-dashboard.js");
  const body = dashboardSource.slice(
    dashboardSource.indexOf("function isValidDashboardExecutionId(value) {"),
    dashboardSource.indexOf("function assertValidDashboardExecutionId(")
  );
  if (!body) throw new Error("isValidDashboardExecutionId not found");
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const factory = new Function(
    `const DASHBOARD_EXECUTION_ID_RE = ${reMatch[1]};\n${body}\nreturn isValidDashboardExecutionId;`
  ) as () => (v: unknown) => boolean;
  return factory();
}

/** Shared corpus both validators must agree on. */
const CORPUS: unknown[] = [
  "exec_abc123",
  "a",
  "A0",
  "with-hyphen",
  "with_underscore",
  "x".repeat(64),
  "x".repeat(65),
  "",
  " ",
  "..",
  ".",
  "../escape",
  "../../evil",
  "a/b",
  "a\\b",
  "/etc/passwd",
  "a\0b",
  "a\nb",
  "a.b",
  ".hidden",
  "-flag",
  "--upload-pack=evil",
  "%2e%2e%2f",
  "exec⁄id",
  "exec​id",
  "a;b",
  "a|b",
  "a*b",
  "~root",
  123,
  null,
  undefined,
  {},
  [],
  true,
];

describe("dashboard execution-id validator agrees with the canonical one (U063)", () => {
  const isValidDashboard = dashboardValidator();

  for (const value of CORPUS) {
    const label = typeof value === "string" ? JSON.stringify(value) : String(value);
    it(`agrees on ${label}`, () => {
      expect(isValidDashboard(value)).toBe(isValidExecutionId(value));
    });
  }

  it("both reject every traversal form in the corpus", () => {
    for (const bad of ["..", "../escape", "a/b", "a\\b", "/etc/passwd"]) {
      expect(isValidDashboard(bad)).toBe(false);
      expect(isValidExecutionId(bad)).toBe(false);
    }
  });

  it("both reject option-shaped ids", () => {
    for (const bad of ["-flag", "--upload-pack=evil"]) {
      expect(isValidDashboard(bad)).toBe(false);
      expect(isValidExecutionId(bad)).toBe(false);
    }
  });
});

describe("dashboard approval sink is guarded (U064)", () => {
  it("the dashboard has no approval sink of its own (ADR-007 G1)", () => {
    // The only approval writer is recordPlanApproval in src/plan-approval.ts,
    // whose pre-I/O id validation is exercised in plan-approval.test.ts.
    expect(dashboardSource).not.toMatch(/function writeApproval\(/);
    expect(dashboardSource).toMatch(/recordPlanApproval\(/);
  });

  it("the canvas /approve route rejects an invalid id before the sink", () => {
    expect(dashboardSource).toMatch(/isValidDashboardExecutionId\(reqExecId\)/);
    expect(dashboardSource).toMatch(/invalid_execution_id/);
  });

  it("detail mode validates the --exec argv before serving", () => {
    const argvGuard = dashboardSource.indexOf("aegis-dashboard: invalid execution id");
    expect(argvGuard).toBeGreaterThan(-1);
  });
});

describe("CLI execution-id boundaries (U065, U072)", () => {
  const cliSource = readFileSync(join(repoRoot, "bin", "aegis.js"), "utf8");

  it("audit-append is unavailable before engine or project initialization", () => {
    const main = cliSource.slice(cliSource.indexOf("async function main()"));
    const refusal = main.indexOf('if (command === "audit-append")');
    expect(main).toContain("audit events are written only by Aegis governance writers");
    expect(refusal).toBeGreaterThan(-1);
    expect(refusal).toBeLessThan(main.indexOf("const engine = await loadEngine()"));
    expect(refusal).toBeLessThan(main.indexOf("engine.resolveProject({ project })"));
  });

  it("await-approval validates before any approval-store access", () => {
    const start = cliSource.indexOf("async function cmdAwaitApproval(");
    const fn = cliSource.slice(start, cliSource.indexOf("\n}\n", start));
    const guard = fn.indexOf("isValidExecutionId(executionId)");
    const firstStoreUse = Math.min(
      ...["readPlanApprovalRecord(", "checkPlanApprovalAdmission(", "mkdirSync(stores.approvalsDir"]
        .map((needle) => fn.indexOf(needle))
        .filter((idx) => idx > -1)
    );
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(firstStoreUse);
    // ADR-007 G1: the CLI serializes no approval record itself.
    expect(fn).not.toMatch(/writeFileSync/);
  });

  it("the engine bundle exposes the canonical validator to bin/", () => {
    expect(cliSource).toMatch(/import\("\.\.\/dist\/execution-id\.js"\)/);
    expect(dashboardSource).toMatch(/import\("\.\.\/dist\/execution-id\.js"\)/);
  });
});
