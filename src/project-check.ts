/**
 * Project Check (V1 Slice 3): explicitly authorized commands Aegis itself runs
 * against the run's bound workspace once the plan's work has finished, with each
 * actual result recorded separately from every model's claim and every review
 * verdict.
 *
 * Authority. A check exists only if the operator's policy names it
 * (`projectChecks`: an id, an exact argv and a timeout). PolicyGate copies it
 * into the PolicyDecision a human approves; approval captures the executable's
 * identity exactly like a harness executable (path, content digest, approved
 * environment), and the whole record is part of the decision id. Nothing a model,
 * a plan or a delegated child says can add, widen or select a check.
 *
 * No shell. The command is `argv[0]` executed directly with `argv.slice(1)` as
 * literal arguments: no `sh -c`, no expansion, no pipeline. Naming a shell as the
 * command is refused. (An operator who authorizes an interpreter such as
 * `node -e` has granted exactly that; Aegis does not second-guess it.)
 *
 * Evidence. PROJECT_CHECK_STARTED / PROJECT_CHECK_COMPLETED (or _SKIPPED) record
 * what Aegis observed: the exit status, the duration, bounded output, and for a
 * stop, whether the process was seen to exit. The result does not change any
 * node's audit verdict, and a passing check shows only that this command exited 0.
 * Each check is also an admitted/settled invocation (role `project_check`) so
 * cancellation analysis counts it, and a cancellation request stops a running one.
 */
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { basename } from "node:path";
import type { AuditEvent, AuditLog } from "./audit-log.js";
import { sha256Json } from "./agent-invocation.js";
import {
  appendInvocationAdmission,
  appendInvocationSettlement,
  latestCancellationRequest,
  type BusinessOutcome,
  type ResourceOutcome,
} from "./cancellation.js";
import {
  canonicalExecutorIdentityMaterial,
  validateExecutorIdentity,
  verifyLocalExecutorIdentity,
  type LocalExecutorIdentity,
} from "./executor-identity.js";
import { buildApprovedChildEnv } from "./subagent-bridge.js";

export const PROJECT_CHECK_CONTRACT = "aegis.project-check.v1" as const;
export const PROJECT_CHECK_ROLE = "project_check" as const;
export const PROJECT_CHECK_MAX_CHECKS = 8;
export const PROJECT_CHECK_MAX_ARGV = 16;
export const PROJECT_CHECK_MAX_ARG_CHARS = 512;
export const PROJECT_CHECK_DEFAULT_TIMEOUT_MS = 120_000;
export const PROJECT_CHECK_MAX_TIMEOUT_MS = 600_000;
/** Bytes of combined output held; the rest is drained and counted, not kept. */
const OUTPUT_KEEP_BYTES = 64 * 1024;
/** Characters of output the audit record carries (head and tail). */
const PREVIEW_CHARS = 1024;
const CANCELLATION_POLL_MS = 200;
const EXIT_CONFIRM_MS = 3000;

/** A command that is a generic shell is never a project check. */
const REFUSED_COMMANDS: ReadonlySet<string> = new Set([
  "sh", "bash", "zsh", "dash", "ksh", "csh", "tcsh", "fish", "ash", "busybox",
  "pwsh", "powershell", "cmd", "cmd.exe", "sudo", "su", "doas", "env", "xargs", "nohup", "eval",
]);

export interface ProjectCheckGrant {
  readonly id: string;
  readonly argv: readonly string[];
  readonly timeoutMs: number;
  /** Captured at approval; absent on an evaluated (not yet executable) decision. */
  readonly executor?: LocalExecutorIdentity;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Why this command line can never be a project check, or null. */
export function projectCheckArgvProblem(argv: readonly string[]): string | null {
  if (argv.length === 0 || argv.length > PROJECT_CHECK_MAX_ARGV) return `argv must have 1..${PROJECT_CHECK_MAX_ARGV} entries`;
  if (!argv.every((a) => typeof a === "string" && a.length > 0 && a.length <= PROJECT_CHECK_MAX_ARG_CHARS && !a.includes("\0"))) {
    return `every argv entry must be a non-empty string of at most ${PROJECT_CHECK_MAX_ARG_CHARS} characters`;
  }
  if (REFUSED_COMMANDS.has(basename(argv[0]!).toLowerCase())) {
    return `"${basename(argv[0]!)}" is a generic shell or privilege wrapper; a project check names the program it runs`;
  }
  return null;
}

/** Parse the policy block; null when it is unusable (the policy loader warns and ignores it). */
export function parseProjectChecks(value: unknown): ProjectCheckGrant[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > PROJECT_CHECK_MAX_CHECKS) return null;
  const out: ProjectCheckGrant[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isObject(entry) || typeof entry["id"] !== "string" || !ID_RE.test(entry["id"]) || seen.has(entry["id"])) return null;
    if (!Array.isArray(entry["argv"]) || projectCheckArgvProblem(entry["argv"] as string[]) !== null) return null;
    const timeout = entry["timeoutMs"] ?? PROJECT_CHECK_DEFAULT_TIMEOUT_MS;
    if (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout < 1000 || timeout > PROJECT_CHECK_MAX_TIMEOUT_MS) return null;
    seen.add(entry["id"]);
    out.push({ id: entry["id"], argv: [...(entry["argv"] as string[])], timeoutMs: timeout });
  }
  return out;
}

/** Structural check of persisted grants; `executable` additionally requires the approval-time identity. */
export function isProjectCheckList(value: unknown, executable: boolean): value is readonly ProjectCheckGrant[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > PROJECT_CHECK_MAX_CHECKS) return false;
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isObject(entry) || typeof entry["id"] !== "string" || !ID_RE.test(entry["id"]) || seen.has(entry["id"])) return false;
    seen.add(entry["id"]);
    if (!Array.isArray(entry["argv"]) || projectCheckArgvProblem(entry["argv"] as string[]) !== null) return false;
    const t = entry["timeoutMs"];
    if (typeof t !== "number" || !Number.isSafeInteger(t) || t < 1000 || t > PROJECT_CHECK_MAX_TIMEOUT_MS) return false;
    if (executable && !validateExecutorIdentity(entry["executor"]).ok) return false;
  }
  return true;
}

/** The canonical material of the grants, for the decision id. */
export function projectCheckMaterial(checks: readonly ProjectCheckGrant[]): unknown {
  return checks.map((check) => {
    const identity = check.executor === undefined ? undefined : validateExecutorIdentity(check.executor);
    return {
      id: check.id, argv: [...check.argv], timeoutMs: check.timeoutMs,
      ...(identity !== undefined ? { executor: identity.ok ? canonicalExecutorIdentityMaterial(identity.identity) : null } : {}),
    };
  });
}

export interface WorkspaceProducer {
  readonly node_id: string;
  readonly node_type: string | null;
  readonly harness: string | null;
  readonly model: string | null;
}

/**
 * Who could have changed the workspace a check inspects: the nodes that completed AND whose
 * approved policy allowed file writes, with the harness and model each recorded. This ties a
 * check's result to the real artifacts of the real harnesses without claiming more than the
 * records show: a node with no write permission is not listed, and a listed node is "permitted
 * and completed", not "changed these files".
 */
export function workspaceProducers(events: readonly AuditEvent[], executionId: string): WorkspaceProducer[] {
  const scoped = events.filter((e) => e.execution_id === executionId);
  const writable = new Set<string>();
  for (const e of scoped) {
    if (e.event !== "POLICY_DECISION" || typeof e["nodes"] !== "object" || e["nodes"] === null) continue;
    for (const [id, policy] of Object.entries(e["nodes"] as Record<string, Record<string, unknown>>)) {
      if (policy?.["allowFileWrite"] === true) writable.add(id); else writable.delete(id);
    }
  }
  const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
  const out: WorkspaceProducer[] = [];
  for (const e of scoped) {
    if (e.event !== "NODE_COMPLETED" || typeof e["node_id"] !== "string" || !writable.has(e["node_id"]) ||
        out.some((p) => p.node_id === e["node_id"])) continue;
    out.push({ node_id: e["node_id"], node_type: str(e["node_type"]), harness: str(e["harness"]), model: str(e["model"]) });
  }
  return out;
}

export function projectCheckCallId(executionId: string, checkId: string): string {
  return `chk_${createHash("sha256").update(`${executionId}\0${checkId}`).digest("hex").slice(0, 32)}`;
}

export type ProjectCheckOutcome = "passed" | "failed" | "timed_out" | "cancelled" | "spawn_failed" | "identity_mismatch";

export interface ProjectCheckRecord {
  readonly check_id: string;
  readonly outcome: ProjectCheckOutcome;
  readonly exit_code: number | null;
  readonly signal: string | null;
  readonly duration_ms: number;
  readonly termination: "not_applicable" | "confirmed" | "unknown";
}

export interface ProjectCheckContext {
  readonly runId: string;
  readonly executionId: string;
  readonly auditLog: AuditLog;
  readonly checks: readonly ProjectCheckGrant[];
  /** The run's one bound workspace; never taken from the check or the environment. */
  readonly workspace: string;
}

const head = (text: string): string => text.slice(0, PREVIEW_CHARS);
const tail = (text: string): string => (text.length > PREVIEW_CHARS ? text.slice(-PREVIEW_CHARS) : "");

/** Run every approved check in order. Never throws for a check's own failure; each is recorded. */
export async function runProjectChecks(ctx: ProjectCheckContext): Promise<ProjectCheckRecord[]> {
  const records: ProjectCheckRecord[] = [];
  const cancelled = (): boolean => latestCancellationRequest(ctx.auditLog.read(ctx.executionId), ctx.executionId) !== undefined;
  for (const check of ctx.checks) {
    // Execution belongs to Aegis, not to any harness; the subject is the workspace its writers left.
    const base = {
      project_check_contract: PROJECT_CHECK_CONTRACT,
      run_id: ctx.runId,
      check_id: check.id,
      executed_by: "aegis",
      subject: {
        workspace: ctx.workspace,
        workspace_writers: workspaceProducers(ctx.auditLog.read(ctx.executionId), ctx.executionId),
        basis: "nodes that completed and whose approved policy allowed file writes",
      },
    };
    const callId = projectCheckCallId(ctx.executionId, check.id);
    if (cancelled()) {
      ctx.auditLog.append("PROJECT_CHECK_SKIPPED", ctx.executionId, { ...base, reason: "cancellation_requested" });
      continue;
    }
    const identity = check.executor;
    const verification = identity === undefined ? undefined : verifyLocalExecutorIdentity(identity, { expectedEnv: identity.approvedEnv });
    if (identity === undefined || verification === undefined || !verification.ok) {
      ctx.auditLog.append("PROJECT_CHECK_COMPLETED", ctx.executionId, {
        ...base, outcome: "identity_mismatch", exit_code: null, signal: null, duration_ms: 0,
        output_bytes: 0, output_truncated: false, output_sha256: null, termination: "not_applicable",
        reason: verification !== undefined && !verification.ok ? `approved executable failed revalidation (${verification.code})` : "no approved executable identity",
      });
      records.push({ check_id: check.id, outcome: "identity_mismatch", exit_code: null, signal: null, duration_ms: 0, termination: "not_applicable" });
      continue;
    }
    const admitted = appendInvocationAdmission(ctx.auditLog, { execution_id: ctx.executionId, invocation_call_id: callId, role: PROJECT_CHECK_ROLE, run_id: ctx.runId });
    if (admitted === null) {
      ctx.auditLog.append("PROJECT_CHECK_SKIPPED", ctx.executionId, { ...base, reason: "cancellation_requested" });
      continue;
    }
    ctx.auditLog.append("PROJECT_CHECK_STARTED", ctx.executionId, {
      ...base, argv: [...check.argv], timeout_ms: check.timeoutMs, cwd: ctx.workspace,
      executor_identity_digest: sha256Json(canonicalExecutorIdentityMaterial(identity)),
      invocation_call_id: callId,
    });
    const result = await spawnCheck(identity, check, ctx, cancelled);
    const business: BusinessOutcome = result.outcome === "passed" ? "completed" : result.outcome === "timed_out" ? "timed_out" : "failed";
    const resource: ResourceOutcome = result.outcome === "spawn_failed" ? "spawn_failed"
      : result.termination === "unknown" ? "unknown" : "exited_and_closed";
    appendInvocationSettlement(ctx.auditLog, {
      execution_id: ctx.executionId, invocation_call_id: callId, role: PROJECT_CHECK_ROLE, run_id: ctx.runId,
      business_outcome: business, resource_outcome: resource, observed_by: "project_check_runner",
      process_result: { kind: "process", outcome: result.outcome, exit_code: result.exit_code, signal: result.signal },
    });
    ctx.auditLog.append("PROJECT_CHECK_COMPLETED", ctx.executionId, {
      ...base, invocation_call_id: callId,
      outcome: result.outcome, exit_code: result.exit_code, signal: result.signal, duration_ms: result.duration_ms,
      output_bytes: result.output_bytes, output_truncated: result.output_truncated, output_sha256: result.output_sha256,
      output_head: result.output_head, ...(result.output_tail !== "" ? { output_tail: result.output_tail } : {}),
      termination: result.termination,
      // What this is, and is not: stated on the record so no surface has to guess.
      evidence_class: "aegis_observed_process_exit",
    });
    records.push({ check_id: check.id, outcome: result.outcome, exit_code: result.exit_code, signal: result.signal, duration_ms: result.duration_ms, termination: result.termination });
  }
  return records;
}

interface SpawnResult extends ProjectCheckRecord {
  readonly output_bytes: number;
  readonly output_truncated: boolean;
  readonly output_sha256: string;
  readonly output_head: string;
  readonly output_tail: string;
}

function spawnCheck(
  identity: LocalExecutorIdentity,
  check: ProjectCheckGrant,
  ctx: ProjectCheckContext,
  cancelled: () => boolean,
): Promise<SpawnResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const finish = (outcome: ProjectCheckOutcome, exit: number | null, signal: string | null, termination: SpawnResult["termination"], out: Buffer, total: number): void => {
      const text = out.toString("utf8");
      resolve({
        check_id: check.id, outcome, exit_code: exit, signal, duration_ms: Date.now() - started, termination,
        output_bytes: total, output_truncated: total > out.length,
        output_sha256: createHash("sha256").update(out).digest("hex"),
        output_head: head(text), output_tail: tail(text),
      });
    };
    let env: Record<string, string>;
    try { env = buildApprovedChildEnv(identity.approvedEnv); } catch {
      finish("identity_mismatch", null, null, "not_applicable", Buffer.alloc(0), 0);
      return;
    }
    // Direct exec of the approved absolute path with literal arguments: no shell.
    const child = spawn(identity.resolvedPath, check.argv.slice(1), {
      cwd: ctx.workspace, env, stdio: ["ignore", "pipe", "pipe"],
      ...(identity.approvedArgv0 !== undefined ? { argv0: identity.approvedArgv0 } : {}),
    });
    const kept: Buffer[] = [];
    let keptBytes = 0;
    let total = 0;
    let stop: "timed_out" | "cancelled" | undefined;
    let stopAt = 0;
    let spawnError = false;
    let closed = false;
    const collect = (chunk: Buffer): void => {
      total += chunk.length;
      if (keptBytes < OUTPUT_KEEP_BYTES) {
        const slice = chunk.subarray(0, OUTPUT_KEEP_BYTES - keptBytes);
        kept.push(slice);
        keptBytes += slice.length;
      }
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    const terminate = (reason: "timed_out" | "cancelled"): void => {
      if (stop !== undefined || closed) return;
      stop = reason;
      stopAt = Date.now();
      child.kill();
      setTimeout(() => { if (!closed) child.kill("SIGKILL"); }, 1000).unref();
    };
    const timer = setTimeout(() => terminate("timed_out"), check.timeoutMs);
    const poll = setInterval(() => { if (cancelled()) terminate("cancelled"); }, CANCELLATION_POLL_MS);
    const cleanup = (): void => { clearTimeout(timer); clearInterval(poll); };
    child.on("error", () => {
      spawnError = true;
      cleanup();
      finish("spawn_failed", null, null, "not_applicable", Buffer.concat(kept), total);
    });
    child.on("close", (code, signal) => {
      closed = true;
      cleanup();
      if (spawnError) return;
      const out = Buffer.concat(kept);
      if (stop !== undefined) finish(stop, code, signal, "confirmed", out, total);
      else finish(code === 0 ? "passed" : "failed", code, signal, "not_applicable", out, total);
    });
    // A child that survives its kill (a descendant holding the pipes) is reported unknown, not confirmed.
    const watchdog = setInterval(() => {
      if (stop !== undefined && !closed && Date.now() - stopAt > EXIT_CONFIRM_MS) {
        clearInterval(watchdog);
        cleanup();
        finish(stop, null, null, "unknown", Buffer.concat(kept), total);
      }
      if (closed) clearInterval(watchdog);
    }, 500);
    watchdog.unref();
  });
}
