#!/usr/bin/env node
/**
 * Mutation harness for the output containment guard (Security work C).
 *
 * The authorization requires "mutation or equivalent negative evidence proving
 * the tests bind the guard" — i.e. that disabling, deleting or inverting the
 * guard makes the focused tests FAIL. A suite that passes both with and
 * without the guard proves nothing.
 *
 * The outer process first creates a no-hardlink disposable scratch clone. For
 * each mutation the inner process:
 *   1. patches only the scratch clone's `src/output-paths.ts`,
 *   2. runs ONLY the focused suite `src/output-containment.test.ts`,
 *   3. asserts the run fails (the mutant is "killed"),
 *   4. restores the original file — always, including on error.
 *
 * A surviving mutant means the guard can be removed without any test
 * noticing, which is a blocking defect. Exit code is non-zero if any mutant
 * survives.
 *
 * Usage: node scripts/mutation-output-guard.mjs [--json]
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const GUARD = join(repoRoot, "src", "output-paths.ts");
const SUITE = "src/output-containment.test.ts";

const sha256File = path => createHash("sha256").update(readFileSync(path)).digest("hex");

// The author/frozen/reviewer checkout is never a mutation subject. A normal
// invocation delegates to an inner invocation in a disposable scratch clone.
if (process.env.AEGIS_MUTATION_SCRATCH !== "1") {
  const authorBefore = sha256File(GUARD);
  const scratchParent = mkdtempSync(join(tmpdir(), "aegis-mutation-"));
  const scratchRepo = join(scratchParent, "repo");
  let child = null;
  let cleaned = false;
  const cleanup = () => {
    if (!cleaned) {
      rmSync(scratchParent, { recursive: true, force: true });
      cleaned = true;
    }
  };
  const stop = signal => {
    try { child?.kill(signal); } catch { /* already gone */ }
    const authorAfter = sha256File(GUARD);
    console.error(`[mutation-isolation] signal=${signal} author_before=${authorBefore} author_after=${authorAfter}`);
    cleanup();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", () => stop("SIGINT"));
  process.once("SIGTERM", () => stop("SIGTERM"));
  process.once("SIGHUP", () => stop("SIGHUP"));

  try {
    const clone = spawnSync(
      "git",
      ["clone", "--quiet", "--local", "--no-hardlinks", repoRoot, scratchRepo],
      { encoding: "utf8", timeout: 120_000 }
    );
    if (clone.status !== 0) {
      throw new Error(`scratch clone failed: ${clone.stderr || clone.error?.message || `exit ${clone.status}`}`);
    }
    const authorModules = join(repoRoot, "node_modules");
    if (!existsSync(authorModules)) throw new Error("node_modules is absent; run npm ci before mutation qualification");
    symlinkSync(authorModules, join(scratchRepo, "node_modules"), "dir");

    child = spawn(
      process.execPath,
      [join(scratchRepo, "scripts", "mutation-output-guard.mjs"), ...process.argv.slice(2)],
      {
        cwd: scratchRepo,
        env: {
          ...process.env,
          AEGIS_MUTATION_SCRATCH: "1",
          AEGIS_MUTATION_AUTHOR_SHA256: authorBefore,
        },
        stdio: "inherit",
      }
    );
    const exitCode = await new Promise((resolveExit, reject) => {
      child.once("error", reject);
      child.once("close", code => resolveExit(code ?? 1));
    });
    const authorAfter = sha256File(GUARD);
    console.error(
      `[mutation-isolation] mode=scratch-clone author_before=${authorBefore} ` +
      `author_after=${authorAfter} unchanged=${authorBefore === authorAfter}`
    );
    cleanup();
    process.exit(authorBefore === authorAfter ? exitCode : 3);
  } catch (err) {
    const authorAfter = sha256File(GUARD);
    console.error(`[mutation-isolation] error=${err instanceof Error ? err.message : String(err)}`);
    console.error(`[mutation-isolation] author_before=${authorBefore} author_after=${authorAfter}`);
    cleanup();
    process.exit(2);
  }
}

/**
 * Each mutation names one guarantee and removes exactly it. `find` must match
 * the current source verbatim; a mutation that no longer applies is reported
 * as an error rather than silently skipped, so the harness cannot rot into a
 * no-op after a refactor.
 */
const MUTATIONS = [
  {
    id: "M1-disable-containment",
    guarantee: "assertContained rejects paths outside the captured root",
    find: "export function assertContained(root: string, leaf: string): void {",
    replace:
      "export function assertContained(root: string, leaf: string): void {\n  if (root || leaf) return; // MUTANT: containment disabled",
  },
  {
    id: "M2-invert-containment",
    guarantee: "the lexical containment comparison is the right way round",
    find: "  if (absLeaf !== absRoot && !absLeaf.startsWith(absRoot + sep)) {",
    replace: "  if (absLeaf === absRoot || absLeaf.startsWith(absRoot + sep)) { // MUTANT: inverted",
  },
  {
    id: "M3-blind-to-symlinks",
    guarantee: "observeIdentity reports symlink status (no-follow, C2)",
    find: '    const type = st.isSymbolicLink()\n      ? "symlink"',
    replace: '    const type = false // MUTANT: symlink detection removed\n      ? "symlink"',
  },
  {
    id: "M4-skip-descendant-symlink-scan",
    guarantee: "no symlink may appear below the captured root",
    find: "  const below = absLeaf.slice(absRoot.length).split(sep).filter(Boolean);",
    replace: "  const below = []; // MUTANT: descendant symlink scan skipped",
  },
  {
    id: "M5-disable-revalidation",
    guarantee: "the captured root is revalidated at each mutation checkpoint (C13)",
    find: "  revalidate(): void {",
    replace: "  revalidate(): void {\n    if (this.root) return; // MUTANT: revalidation disabled",
  },
  {
    id: "M6-disable-execution-binding",
    guarantee: "an execution-exclusive root refuses a foreign execution (C4)",
    find: "  private bindExecution(createdRoot: boolean): void {",
    replace:
      "  private bindExecution(createdRoot: boolean): void {\n    if (this.executionId || createdRoot) return; // MUTANT: execution binding disabled",
  },
  {
    id: "M7-disable-node-id-validation",
    guarantee: "node ids carrying path structure are rejected (T16)",
    find: "export function assertSafeNodeId(nodeId: string): void {",
    replace:
      "export function assertSafeNodeId(nodeId: string): void {\n  if (nodeId !== undefined) return; // MUTANT: node id validation disabled",
  },
  {
    id: "M8-identity-always-matches",
    guarantee: "root identity comparison detects a replaced object",
    find: "export function sameObject(a: IdentitySnapshot, b: IdentitySnapshot): boolean {",
    replace:
      "export function sameObject(a: IdentitySnapshot, b: IdentitySnapshot): boolean {\n  if (a && b) return true; // MUTANT: identity always matches",
  },
  // ── Decision 3: the six required mutation classes for the output guard ──
  {
    id: "M10-guard-deleted",
    guarantee: "DELETED: leafPath performs no validation at all",
    find: "  leafPath(nodeId: string): string {\n    this.physicalLeafPath(nodeId); // validates; throws on any contradiction",
    replace: "  leafPath(nodeId: string): string {\n    if (nodeId) return join(this.configuredRoot, nodeId, `${nodeId}.txt`); // MUTANT: guard deleted",
  },
  {
    id: "M11-guard-if-false",
    guarantee: "REPLACED WITH if(false): containment never rejects",
    find: "  if (absLeaf !== absRoot && !absLeaf.startsWith(absRoot + sep)) {",
    replace: "  if (false) { // MUTANT: replaced with if (false)",
  },
  {
    id: "M12-lexical-only-containment",
    guarantee: "CHANGED TO LEXICAL-ONLY: the physical symlink scan is dropped",
    find: "  // Physical gate: no symlink may appear anywhere below the root, because a\n  // link there redirects the write regardless of how the string looks.\n  const below = absLeaf.slice(absRoot.length).split(sep).filter(Boolean);",
    replace: "  // MUTANT: lexical-only containment\n  const below = [];",
  },
  {
    id: "M13-shared-output-root",
    guarantee: "CHANGED TO THE SHARED ROOT: outputs are no longer execution-scoped",
    find: "export function executionScopedOutputsDir(outputsRoot: string, executionId: string): string {\n  assertValidExecutionId(executionId, \"execution-scoped outputs dir\");\n  return join(resolve(outputsRoot), executionId);",
    replace: "export function executionScopedOutputsDir(outputsRoot: string, executionId: string): string {\n  assertValidExecutionId(executionId, \"execution-scoped outputs dir\");\n  return resolve(outputsRoot); // MUTANT: shared output root",
  },
  {
    id: "M14-execution-binding-stripped",
    guarantee: "STRIPPED EXECUTION BINDING: the exclusivity marker is never written or checked",
    find: "    scope.bindExecution(createdRoot);",
    replace: "    if (false) scope.bindExecution(createdRoot); // MUTANT: execution binding stripped",
  },
  {
    id: "M15-node-scope-collapsed",
    guarantee: "COLLAPSED NODE SCOPE: two executions can name the same object again",
    find: "  nodeDir(nodeId: string): string {\n    assertSafeNodeId(nodeId);\n    const dir = join(this.root, nodeId);",
    replace: "  nodeDir(nodeId: string): string {\n    assertSafeNodeId(nodeId);\n    const dir = this.root; // MUTANT: node scope collapsed",
  },
  {
    id: "M9-accept-symlinked-leaf-on-read",
    guarantee: "reading refuses to follow a symlinked leaf",
    find: '    if (identity.type === "symlink") {\n      throw new OutputAuthorityError(\n        `refusing to read output through a symlink at ${physical}`,',
    replace: '    if (false) { // MUTANT: symlinked leaf accepted on read\n      throw new OutputAuthorityError(\n        `refusing to read output through a symlink at ${physical}`,',
    // Historical result: SURVIVED, NOT EQUIVALENT. The focused suite now
    // schedules a regular-leaf -> symlink substitution after containment and
    // before this observation, so removing the branch must fail that test.
  },
];

const original = readFileSync(GUARD, "utf8");
const originalSha = createHash("sha256").update(original).digest("hex");
const results = [];
let restored = false;

function restore() {
  if (!restored) {
    writeFileSync(GUARD, original, "utf8");
    restored = true;
  }
}

process.on("exit", restore);
process.on("SIGINT", () => { restore(); process.exit(130); });
process.on("SIGTERM", () => { restore(); process.exit(143); });
process.on("SIGHUP", () => { restore(); process.exit(129); });

try {
  // Baseline: the suite must PASS unmutated, or nothing below means anything.
  const baseline = spawnSync("npx", ["vitest", "run", "--no-file-parallelism", SUITE], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: "pipe",
    timeout: 120_000,
  });
  if (baseline.status !== 0) {
    console.error("BASELINE FAILED — the focused suite must pass before mutating.");
    console.error(baseline.stdout?.slice(-3000) ?? "");
    process.exit(2);
  }

  for (const m of MUTATIONS) {
    restored = false;
    if (!original.includes(m.find)) {
      results.push({ ...m, outcome: "ERROR", detail: "anchor text not found — mutation is stale" });
      continue;
    }
    const mutated = original.replace(m.find, m.replace);
    if (mutated === original) {
      results.push({ ...m, outcome: "ERROR", detail: "replacement produced identical source" });
      continue;
    }

    writeFileSync(GUARD, mutated, "utf8");
    const run = spawnSync("npx", ["vitest", "run", "--no-file-parallelism", SUITE], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: "pipe",
      timeout: 120_000,
    });
    restore();

    if (run.error) {
      results.push({
        id: m.id,
        guarantee: m.guarantee,
        outcome: "ERROR",
        detail: `mutation test process failed: ${run.error.message}`,
        exitCode: run.status,
      });
      continue;
    }

    const out = `${run.stdout ?? ""}${run.stderr ?? ""}`;
    const failedMatch = out.match(/Tests\s+(\d+) failed/);
    const survivedRun = run.status === 0;
    results.push({
      id: m.id,
      guarantee: m.guarantee,
      outcome: survivedRun
        ? (m.expectedSurvivor ? "EQUIVALENT" : "SURVIVED")
        : "KILLED",
      expectedSurvivor: Boolean(m.expectedSurvivor),
      testsFailed: failedMatch ? Number(failedMatch[1]) : null,
      exitCode: run.status,
    });
    // A declared-equivalent mutant that gets KILLED is also notable: the
    // equivalence claim was wrong and should be withdrawn.
    if (m.expectedSurvivor && !survivedRun) {
      results[results.length - 1].detail =
        "declared equivalent but was killed — withdraw the equivalence claim";
    }
  }
} finally {
  restore();
}

const after = createHash("sha256").update(readFileSync(GUARD, "utf8")).digest("hex");
const survived = results.filter(r => r.outcome === "SURVIVED" || r.outcome === "ERROR");
const equivalent = results.filter(r => r.outcome === "EQUIVALENT");

const report = {
  tool: "mutation-output-guard",
  target: "src/output-paths.ts",
  suite: SUITE,
  targetSha256Before: originalSha,
  targetSha256After: after,
  targetRestored: after === originalSha,
  isolationMode: "scratch-clone",
  authorTargetSha256Before: process.env.AEGIS_MUTATION_AUTHOR_SHA256 ?? null,
  total: results.length,
  killed: results.filter(r => r.outcome === "KILLED").length,
  declaredEquivalent: equivalent.length,
  unexpectedSurvivors: survived.length,
  results,
};

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`\nMutation harness — ${report.target}`);
  console.log(`suite: ${SUITE}`);
  console.log(`target restored: ${report.targetRestored ? "yes" : "NO — INVESTIGATE"} (${after === originalSha ? originalSha.slice(0, 16) : "MISMATCH"})\n`);
  for (const r of results) {
    const mark =
      r.outcome === "KILLED" ? "KILLED    "
      : r.outcome === "EQUIVALENT" ? "EQUIVALENT"
      : r.outcome === "SURVIVED" ? "SURVIVED  "
      : "ERROR     ";
    const detail = r.testsFailed != null ? ` (${r.testsFailed} tests failed)` : r.detail ? ` — ${r.detail}` : "";
    console.log(`  ${mark} ${r.id.padEnd(34)} ${r.guarantee}${detail}`);
  }
  console.log(`\n${report.killed}/${report.total} killed, ${report.declaredEquivalent} declared-equivalent, ${report.unexpectedSurvivors} unexpected survivors.`);
}

if (!report.targetRestored) {
  console.error("\nFATAL: the guard source was not restored to its original bytes.");
  process.exit(3);
}
process.exit(survived.length === 0 ? 0 : 1);
