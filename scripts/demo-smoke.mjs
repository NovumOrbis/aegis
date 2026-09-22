#!/usr/bin/env node
/**
 * Deterministic demo validation (docs/demo.md §3). This is development/CI
 * plumbing validation over existing build, doctor, and integration/test
 * seams. The lifecycle fixture may use intercepted role responses and a
 * compiled native stub executor; it is not live-model end-to-end execution,
 * does not prove general multi-round spec convergence, and does not exercise
 * the complete evaluator-feedback-owner workflow.
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");

function step(label, command, args) {
  process.stdout.write(`\n[demo-smoke] ${label}\n`);
  const result = spawnSync(command, args, { cwd: repo, stdio: "inherit" });
  if (result.status !== 0) {
    process.stderr.write(`[demo-smoke] FAILED: ${label}\n`);
    process.exit(result.status ?? 1);
  }
}

step("build (npm run build)", "npm", ["run", "build"]);
step(
  "readiness check (node bin/aegis.js doctor) — WARN is expected without live credentials, BLOCKED is not",
  "node",
  ["bin/aegis.js", "doctor"],
);
step(
  "deterministic development/CI plumbing validation (npx vitest run src/run-lifecycle-integration.test.ts) — existing test seams, stubbed responses, real spawned processes; a C compiler may be required",
  "npx",
  ["vitest", "run", "src/run-lifecycle-integration.test.ts"],
);

process.stdout.write("\n[demo-smoke] deterministic development/CI plumbing validation passed. See docs/demo.md §2 for real-host mode.\n");
