/**
 * Goal-only run admission for the dashboard's New run.
 *
 * A browser submission is `{ goal, submission_id }`. The first admission of a
 * submission id in a project creates the run through the canonical
 * `createRun`, with `defaultRunConfig()`, a server-generated execution id and
 * a `RunRecord.admission` receipt — all in one atomic write. Every later
 * admission of the same id in the same project is answered from that durable
 * receipt: the same run for the same normalized goal, a conflict for any other
 * goal. Nothing in process memory decides the answer, so a lost response, a
 * dashboard restart, or a failure after the write can all be retried safely.
 *
 * The receipt is non-authoritative: it selects no project, id, configuration
 * or lifecycle phase, and it is never manufactured for runs created any other
 * way. The project audit chain must verify before anything is read or written.
 */

import { join } from "path";
import { newExecutionId, newReadOnlyAuditLog } from "./audit-log.js";
import { lifecycleLockPath, withExecutionLock } from "./execution-lock.js";
import type { ProjectContext } from "./project-context.js";
import {
  createRun,
  defaultRunConfig,
  getRun,
  isValidRunAdmission,
  listRuns,
  normalizeRunGoal,
  patchRun,
  RUN_SUBMISSION_ID_RE,
  runGoalDigest,
  type RunRecord,
} from "./run-store.js";

export type RunAdmissionErrorCode =
  | "RUN_SUBMISSION_INVALID"
  | "RUN_SUBMISSION_CONFLICT"
  | "RUN_SUBMISSION_BUSY"
  | "RUN_ADMISSION_INVALID"
  | "AUDIT_CHAIN_INVALID";

export class RunAdmissionError extends Error {
  constructor(readonly code: RunAdmissionErrorCode, message: string) {
    super(message);
    this.name = "RunAdmissionError";
  }
}

export interface GoalRunAdmission {
  /** True only for the admission that wrote the run. */
  readonly created: boolean;
  readonly run: RunRecord;
}

/** Test-only fault seam: runs after the durable write, before returning. */
export interface GoalRunAdmissionOptions {
  readonly afterDurableCreate?: (run: RunRecord) => void;
}

/** Serializes admissions of one submission id within one project. */
export function submissionLockPath(runsDir: string, submissionId: string): string {
  return join(runsDir, `submission-${submissionId}.lock`);
}

function assertAuditVerifies(ctx: ProjectContext): void {
  let valid = false;
  try {
    valid = newReadOnlyAuditLog(ctx.auditLogPath).verify().valid;
  } catch {
    valid = false;
  }
  if (!valid) throw new RunAdmissionError("AUDIT_CHAIN_INVALID", "the project audit chain does not verify");
}

/**
 * The run this project admitted for `submissionId`, or null. Any run whose
 * receipt names this id but is malformed, or more than one run naming it,
 * fails closed rather than being guessed around.
 */
export function findAdmittedRun(ctx: ProjectContext, submissionId: string): RunRecord | null {
  const matches = listRuns(ctx).filter((run) => {
    const receipt = (run as { admission?: unknown }).admission;
    if (receipt === undefined) return false;
    const named = receipt !== null && typeof receipt === "object" && (receipt as { submissionId?: unknown }).submissionId === submissionId;
    if (named && !isValidRunAdmission(receipt)) {
      throw new RunAdmissionError("RUN_ADMISSION_INVALID", `run ${run.id} carries a malformed admission receipt`);
    }
    return named;
  });
  if (matches.length > 1) {
    throw new RunAdmissionError("RUN_ADMISSION_INVALID", `more than one run was admitted for submission ${submissionId}`);
  }
  return matches[0] ?? null;
}

/**
 * Give an admitted run the execution id it would have had if its admission
 * had completed. Only ever for a draft that still has none, under the run's
 * lifecycle lock, so `startRun` (which assigns one under the same lock) and
 * this can never both assign.
 */
async function ensureExecutionId(ctx: ProjectContext, run: RunRecord): Promise<RunRecord> {
  if (run.executionId !== undefined || run.status !== "draft") return run;
  await withExecutionLock(lifecycleLockPath(ctx.runsDir, run.id), async () => {
    const current = getRun(ctx, run.id);
    if (current !== null && current.executionId === undefined && current.status === "draft") {
      patchRun(ctx, run.id, { executionId: newExecutionId() });
    }
  });
  return getRun(ctx, run.id) ?? run;
}

export async function admitGoalRun(
  ctx: ProjectContext,
  request: { readonly goal: unknown; readonly submissionId: unknown },
  options: GoalRunAdmissionOptions = {},
): Promise<GoalRunAdmission> {
  const submissionId = request.submissionId;
  if (typeof submissionId !== "string" || !RUN_SUBMISSION_ID_RE.test(submissionId)) {
    throw new RunAdmissionError("RUN_SUBMISSION_INVALID", "submission id must be 32 lowercase hex characters");
  }
  const goal = normalizeRunGoal(request.goal);
  const goalDigest = runGoalDigest(goal);
  assertAuditVerifies(ctx);

  let admitted: GoalRunAdmission;
  // Set the moment the run is durable: from then on this admission HAS created
  // it, whatever fails afterwards, and says so.
  let written: RunRecord | undefined;
  try {
    admitted = await withExecutionLock(submissionLockPath(ctx.runsDir, submissionId), async () => {
      // Re-checked under the lock: nothing is read or written on a broken chain.
      assertAuditVerifies(ctx);
      const existing = findAdmittedRun(ctx, submissionId);
      if (existing !== null) {
        if (existing.admission?.goalDigest !== goalDigest) {
          throw new RunAdmissionError("RUN_SUBMISSION_CONFLICT", "this submission id was admitted for a different goal");
        }
        return { created: false, run: existing };
      }
      const run = createRun(ctx, null, defaultRunConfig(), goal, {
        executionId: newExecutionId(),
        admission: { source: "dashboard_new_run", submissionId, goalDigest },
      });
      written = run;
      options.afterDurableCreate?.(run);
      return { created: true, run };
    });
  } catch (error) {
    if (written !== undefined) return { created: true, run: await ensureExecutionId(ctx, getRun(ctx, written.id) ?? written) };
    if (error instanceof Error && /could not acquire execution lock/.test(error.message)) {
      throw new RunAdmissionError("RUN_SUBMISSION_BUSY", "another admission of this submission is in progress; retry shortly");
    }
    throw error;
  }
  return { created: admitted.created, run: await ensureExecutionId(ctx, admitted.run) };
}
