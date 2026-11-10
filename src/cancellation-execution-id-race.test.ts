/**
 * N-CANCEL-01 regression: a cancel for a run that has no execution id yet must
 * not mint one outside the run's lifecycle lock. `startRun` assigns the id
 * under that lock from a read taken under the same lock; a cancel that assigns
 * its own id concurrently records the request under an id the run record then
 * no longer names, so the cancellation is silently lost.
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AuditLog, newExecutionId } from "./audit-log.js";
import { lifecycleLockPath, withExecutionLock } from "./execution-lock.js";
import { reconcileCancellation } from "./orchestration-runtime.js";
import { contextForProject } from "./project-context.js";
import { createRun, getRun, patchRun } from "./run-store.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    if (existsSync(root)) rmSync(root, { recursive: true, force: true });
  }
});

describe("cancellation of a run without an execution id", () => {
  it("binds the request to the execution id assigned by a concurrent lifecycle owner", async () => {
    const root = mkdtempSync(join(tmpdir(), "aegis-cancel-id-race-"));
    roots.push(root);
    const ctx = contextForProject("alpha", root);
    const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent" }, "cancel id race");
    expect(run.executionId).toBeUndefined();

    let cancellation: ReturnType<typeof reconcileCancellation> | undefined;
    // Shape of startRun: under the lifecycle lock it reads the run, then
    // assigns an execution id if that read had none.
    await withExecutionLock(lifecycleLockPath(ctx.runsDir, run.id), async () => {
      const observed = getRun(ctx, run.id)!;
      cancellation = reconcileCancellation(ctx, run.id, "dashboard");
      await new Promise(resolve => setTimeout(resolve, 20));
      if (observed.executionId === undefined) patchRun(ctx, run.id, { executionId: newExecutionId() });
    });
    const result = await cancellation!;

    const finalExecutionId = getRun(ctx, run.id)!.executionId!;
    const requests = new AuditLog(ctx.auditLogPath).read()
      .filter(event => event.event === "CANCELLATION_REQUESTED");
    expect(requests.map(event => event.execution_id)).toEqual([finalExecutionId]);
    expect(result.run.executionId).toBe(finalExecutionId);
    expect(result.status).toBe("cancelled");
  });
});
