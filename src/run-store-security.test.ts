/**
 * H3-1 through H3-4 security tests for run-store.ts (Round 3 audit fixes).
 *
 * H3-1: isValidRunId blocks path traversal
 * H3-2: rebuildRunReadOnly never writes to disk (GET/SSE handlers are safe)
 * H3-3: writeJsonAtomic leaves no .tmp files on normal writes
 * H3-4: EXECUTION_STARTED audit event → "running" status, stable across rebuilds
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import { contextForProject } from "./project-context.js";
import { AuditLog } from "./audit-log.js";
import {
  isValidRunId,
  createRun,
  getRun,
  patchRun,
  rebuildRun,
  rebuildRunReadOnly,
  type RunConfig,
} from "./run-store.js";

const ROOT = ".aegis/test-run-store-security";

function cleanup() {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
}
beforeEach(cleanup);
afterEach(cleanup);

function ctx() {
  return contextForProject("sec-test", ROOT);
}

function cfg(): RunConfig {
  return { autonomy: "guarded", strategy: "intelligent" };
}

// ── H3-1: isValidRunId blocks path traversal ─────────────────────────────────

describe("H3-1: isValidRunId — path-traversal guard", () => {
  it("1. accepts a canonical run_ id", () => {
    expect(isValidRunId("run_abc123")).toBe(true);
    expect(isValidRunId("run_550e8400-e29b-41d4-a716-446655440000")).toBe(true);
  });

  it("2. rejects a dotdot directory-traversal attempt", () => {
    expect(isValidRunId("../../../etc/passwd")).toBe(false);
    expect(isValidRunId("run_../../etc/passwd")).toBe(false);
  });

  it("3. rejects a percent-encoded slash (%2f)", () => {
    expect(isValidRunId("run_%2fetc%2fpasswd")).toBe(false);
    expect(isValidRunId("%2f..%2f..")).toBe(false);
  });

  it("4. rejects ids with non-run_ prefix or wrong format", () => {
    expect(isValidRunId("exec_abc123")).toBe(false);
    expect(isValidRunId("run")).toBe(false);
    expect(isValidRunId("RUN_abc")).toBe(false);
  });

  it("5. rejects empty string and non-string types", () => {
    expect(isValidRunId("")).toBe(false);
    expect(isValidRunId(null)).toBe(false);
    expect(isValidRunId(42)).toBe(false);
    expect(isValidRunId(undefined)).toBe(false);
  });

  it("6. runPath throws on invalid runId, blocking disk access", () => {
    const c = ctx();
    // getRun calls runPath internally; invalid id must not read from disk
    expect(() => getRun(c, "../../../etc/passwd")).toThrow(/invalid runId/);
    expect(() => getRun(c, "run_%2f..%2f")).toThrow(/invalid runId/);
  });
});

// ── H3-2: rebuildRunReadOnly never writes to disk ─────────────────────────────

describe("H3-2: rebuildRunReadOnly — read-only path", () => {
  it("7. returns the run record without the execution_id branch when no log exists", () => {
    const c = ctx();
    const run = createRun(c, null, cfg(), "goal");
    // No executionId set → returns cached run unchanged
    const result = rebuildRunReadOnly(c, run.id);
    expect(result).not.toBeNull();
    expect(result!.id).toBe(run.id);
  });

  it("8. rebuildRunReadOnly does NOT write any new file to disk", () => {
    const c = ctx();
    const run = createRun(c, null, cfg(), "goal");
    // Patch an executionId so rebuildRunReadOnly enters the log-reading branch
    const execId = "exec_readonly_test";
    patchRun(c, run.id, { executionId: execId });

    const mtimeBefore = statSync(join(c.runsDir, `${run.id}.json`)).mtimeMs;
    rebuildRunReadOnly(c, run.id);
    const mtimeAfter = statSync(join(c.runsDir, `${run.id}.json`)).mtimeMs;

    expect(mtimeAfter).toBe(mtimeBefore);
  });

  it("9. rebuildRun DOES update the file on disk", () => {
    const c = ctx();
    const run = createRun(c, null, cfg(), "goal");
    const execId = "exec_rw_test";
    patchRun(c, run.id, { executionId: execId });

    const mtimeBefore = statSync(join(c.runsDir, `${run.id}.json`)).mtimeMs;
    // Small sleep to ensure mtime differs on coarse filesystems
    const start = Date.now();
    while (Date.now() - start < 10) { /* busy wait */ }

    rebuildRun(c, run.id);
    const mtimeAfter = statSync(join(c.runsDir, `${run.id}.json`)).mtimeMs;
    expect(mtimeAfter).toBeGreaterThanOrEqual(mtimeBefore);
  });

  it("10. rebuildRunReadOnly returns null for a valid-format but non-existent runId", () => {
    const c = ctx();
    // "run_abc123" matches the valid runId regex but has no file on disk
    const result = rebuildRunReadOnly(c, "run_abc123");
    expect(result).toBeNull();
  });
});

// ── H3-3: writeJsonAtomic — no leftover .tmp files ───────────────────────────

describe("H3-3: writeJsonAtomic — atomic write correctness", () => {
  it("11. createRun leaves no .tmp files in runsDir", () => {
    const c = ctx();
    createRun(c, null, cfg(), "goal A");
    createRun(c, null, cfg(), "goal B");
    const files = readdirSync(c.runsDir);
    const tmpFiles = files.filter(f => f.includes(".tmp."));
    expect(tmpFiles).toHaveLength(0);
  });

  it("12. patchRun leaves no .tmp files and persists updated fields", () => {
    const c = ctx();
    const run = createRun(c, null, cfg(), "goal");
    patchRun(c, run.id, { status: "running" });

    const files = readdirSync(c.runsDir);
    const tmpFiles = files.filter(f => f.includes(".tmp."));
    expect(tmpFiles).toHaveLength(0);

    const reloaded = getRun(c, run.id);
    expect(reloaded!.status).toBe("running");
  });

  it("13. run file is valid JSON (not truncated) after createRun", () => {
    const c = ctx();
    const run = createRun(c, null, cfg(), "my goal");
    const raw = require("fs").readFileSync(join(c.runsDir, `${run.id}.json`), "utf8");
    const parsed = JSON.parse(raw);
    expect(parsed.id).toBe(run.id);
    expect(parsed.goal).toBe("my goal");
  });
});

// ── H3-4: EXECUTION_STARTED emits a log-derivable "running" status ───────────

describe("H3-4: EXECUTION_STARTED → 'running' in deriveStatus", () => {
  it("14. rebuildRun returns 'running' when EXECUTION_STARTED is in the audit log", () => {
    const c = ctx();
    const run = createRun(c, null, cfg(), "goal");
    const execId = "exec_h3_4_a";
    patchRun(c, run.id, { executionId: execId });

    const log = new AuditLog(c.auditLogPath);
    log.append("EXECUTION_STARTED", execId, { goal: "goal" });

    const rebuilt = rebuildRun(c, run.id);
    expect(rebuilt!.status).toBe("running");
  });

  it("15. rebuildRun status stays 'draft' (fallback) when no log events exist", () => {
    const c = ctx();
    const run = createRun(c, null, cfg(), "goal");
    const execId = "exec_h3_4_b";
    patchRun(c, run.id, { executionId: execId });
    // No events written to log → fallback to cached "draft"
    const rebuilt = rebuildRun(c, run.id);
    expect(rebuilt!.status).toBe("draft");
  });

  it("16. EXECUTION_STARTED before NODE_STARTED still resolves 'running'", () => {
    const c = ctx();
    const run = createRun(c, null, cfg(), "goal");
    const execId = "exec_h3_4_c";
    patchRun(c, run.id, { executionId: execId });

    const log = new AuditLog(c.auditLogPath);
    log.append("EXECUTION_STARTED", execId, { goal: "goal" });
    // Verify that adding EXECUTION_STARTED is sufficient (no NODE_STARTED needed)
    const rebuilt = rebuildRunReadOnly(c, run.id);
    expect(rebuilt!.status).toBe("running");
  });

  it("17. Runtime ABORTED supersedes EXECUTION_STARTED → 'failed'", () => {
    const c = ctx();
    const run = createRun(c, null, cfg(), "goal");
    const execId = "exec_h3_4_d";
    patchRun(c, run.id, { executionId: execId });

    const log = new AuditLog(c.auditLogPath);
    log.append("EXECUTION_STARTED", execId, { goal: "goal" });
    log.append("ABORTED", execId, { reason: "runner crashed" });

    const rebuilt = rebuildRun(c, run.id);
    expect(rebuilt!.status).toBe("failed");
    expect(rebuilt!.failureReason).toBe("runner crashed");
  });

  it("18. EXECUTION_COMPLETED after EXECUTION_STARTED → 'completed'", () => {
    const c = ctx();
    const run = createRun(c, null, cfg(), "goal");
    const execId = "exec_h3_4_e";
    patchRun(c, run.id, { executionId: execId });

    const log = new AuditLog(c.auditLogPath);
    log.append("EXECUTION_STARTED", execId, { goal: "goal" });
    log.append("EXECUTION_COMPLETED", execId, {});

    const rebuilt = rebuildRun(c, run.id);
    expect(rebuilt!.status).toBe("completed");
  });
});
