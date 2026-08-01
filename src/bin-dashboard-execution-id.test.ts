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
  it("writeApproval validates before building a path or creating a directory", () => {
    const fn = dashboardSource.slice(
      dashboardSource.indexOf("function writeApproval("),
      dashboardSource.indexOf("// ─── LogTailer")
    );
    const assertIdx = fn.indexOf("assertValidDashboardExecutionId");
    const mkdirIdx = fn.indexOf("fs.mkdirSync");
    const joinIdx = fn.indexOf("path.join");

    expect(assertIdx, "writeApproval must validate its execution id").toBeGreaterThan(-1);
    // Ordering is the property: validation must precede BOTH the directory
    // creation and the path construction (pre-I/O enforcement).
    expect(assertIdx).toBeLessThan(mkdirIdx);
    expect(assertIdx).toBeLessThan(joinIdx);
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

  it("audit-append rejects an invalid execution_id", () => {
    const fn = cliSource.slice(
      cliSource.indexOf("async function cmdAuditAppend("),
      cliSource.indexOf("/** pattern-lookup")
    );
    expect(fn).toMatch(/isValidExecutionId\(execution_id\)/);
    expect(fn.indexOf("isValidExecutionId")).toBeLessThan(fn.indexOf("log.append"));
  });

  it("await-approval validates before building the approval path", () => {
    const fn = cliSource.slice(
      cliSource.indexOf("async function cmdAwaitApproval("),
      cliSource.indexOf("async function cmdAwaitApproval(") + 1600
    );
    const guard = fn.indexOf("isValidExecutionId(executionId)");
    const mkdir = fn.indexOf("mkdirSync(approvalsDir");
    const join_ = fn.indexOf("join(approvalsDir");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(mkdir);
    expect(guard).toBeLessThan(join_);
  });

  it("the engine bundle exposes the canonical validator to bin/", () => {
    expect(cliSource).toMatch(/import\("\.\.\/dist\/execution-id\.js"\)/);
    expect(dashboardSource).toMatch(/import\("\.\.\/dist\/execution-id\.js"\)/);
  });
});
