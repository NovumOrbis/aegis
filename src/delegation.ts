/**
 * Harness-initiated delegation host (V1 Slice 2).
 *
 * A parent worker invocation may ask, through the one MCP tool `aegis_delegate`,
 * for a bounded text task to be done by another harness; the answer comes back to
 * that parent, which consumes it and continues. This module is the Coordinator
 * side of that: it runs inside the process that already owns the run's dispatch
 * lease and dispatches the child through the same HarnessAdapterRegistry, so it
 * adds no second runtime, no new state authority and never re-enters startRun.
 *
 * Authority. The MCP bridge only carries `{token, request}`. Which parent is
 * calling is fixed by the host when it mints the endpoint (the token is bound to
 * one parent invocation); nothing in the request names a parent, run or
 * workspace. Whether the call is allowed is decided only here, from the approved
 * PolicyDecision's delegation grant and the per-invocation limits. The child is
 * sealed as an ordinary `delegated_child` AgentInvocation: no-tool text, in an
 * empty role context, bound to the model the decision names. It can never hold
 * more than its parent granted and cannot itself delegate (it is never offered a
 * surface), so depth is 1 and nested Implement is not expressible.
 *
 * Evidence. Every attempt writes DELEGATION_REFUSED, or DELEGATION_ADMITTED then
 * DELEGATION_SETTLED, plus the existing INVOCATION_ADMITTED/SETTLED coverage
 * records for the child (role `delegated_task`) so cancellation analysis counts
 * it. Nothing is retried, no other harness is substituted and no model is swapped.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AuditLog } from "./audit-log.js";
import {
  AgentInvocationError,
  CLAUDE_SECURITY_TOOL_DENIALS,
  DEFAULT_INVOCATION_PROFILE_ID,
  bindInvocationAuthorityFromSource,
  catalogIdentityBinding,
  computeAssignmentDigest,
  createBoundedContext,
  createToolCapabilityEnvelope,
  createWorkingDirectoryAuthority,
  type AgentInvocation,
  type AlphaHarnessId,
  type PolicySourceIdentity,
  type ProjectIdentityBinding,
  type WorkerDispatchAuthority,
  type WorkerInvocationInput,
} from "./agent-invocation.js";
import { appendInvocationAdmission, appendInvocationSettlement, latestCancellationRequest, type BusinessOutcome, type ResourceOutcome } from "./cancellation.js";
import { createEmptyRoleContext, roleContextManifestDigest } from "./claude-code-adapter.js";
import type { DAGPlan } from "./decomposer.js";
import {
  DELEGATION_MAX_RESULT_BYTES,
  DELEGATION_MAX_TASK_BYTES,
  DELEGATION_SERVER_NAME,
  DELEGATION_TARGET_HARNESSES,
  DELEGATION_TOOL_NAME,
  delegationTargetsFor,
  type DelegationGrant,
} from "./delegation-grant.js";
import type { HarnessAdapterRegistry } from "./harness-adapter.js";
import { terminationOf, type DelegationSurface, type TerminationState } from "./harness-invoke-options.js";
import type { LocalExecutorIdentity } from "./executor-identity.js";
import type { ExecutableDecision } from "./policy-gate.js";

export const DELEGATION_CONTRACT = "aegis.delegation.v1" as const;
/** The entry point of a delegation recorded here: the Harness itself asked through the MCP tool. */
export const DELEGATION_ENTRYPOINT = "harness_initiated" as const;
/** What a delegated child can be: text only, in an empty role context, never a tool grant. */
export const DELEGATED_CHILD_PROFILE = "text_consult" as const;
/** Role recorded for a child in the invocation-coverage records (not a graph worker). */
export const DELEGATED_TASK_ROLE = "delegated_task" as const;
const CANCELLATION_POLL_MS = 200;
/** A parent that keeps sending refused requests is cut off; the audit log is not a sink for them. */
const MAX_RECORDED_REFUSALS = 20;
const MAX_TARGET_CHARS = 64;
/** The most one request line the endpoint buffers. */
const MAX_REQUEST_LINE_BYTES = 2 * DELEGATION_MAX_TASK_BYTES + 4096;
const CHILD_CONTEXT_MAX_BYTES = 2 * DELEGATION_MAX_TASK_BYTES;

export type DelegationRefusalCode =
  | "unauthorized"
  | "malformed_request"
  | "profile_unsupported"
  | "parent_closed"
  | "target_unknown"
  | "target_is_requester"
  | "target_not_granted"
  | "target_unavailable"
  | "depth_exceeded"
  | "limit_exceeded"
  | "concurrent_exceeded"
  | "task_too_large"
  | "cancellation_requested";

export type DelegationFailureCode =
  | "child_failed"
  | "child_timed_out"
  | "child_cancelled"
  | "child_parent_finished"
  | "child_result_too_large";

export type DelegationReply =
  | {
      readonly ok: true;
      readonly result: string;
      readonly child: {
        readonly harness: string;
        readonly model_id: string;
        readonly invocation_call_id: string;
        readonly delegation_index: number;
      };
    }
  | {
      readonly ok: false;
      readonly code: DelegationRefusalCode | DelegationFailureCode;
      readonly message: string;
      /** Whether a terminated child process was seen to exit; absent when nothing was terminated. */
      readonly termination?: TerminationState;
    };

/** What the host binds on its own authority; none of it comes from the model. */
export interface DelegationHostContext {
  readonly runId: string;
  readonly executionId: string;
  readonly projectIdentity: ProjectIdentityBinding;
  readonly policySourceIdentity: PolicySourceIdentity;
  readonly workerAuthority: WorkerDispatchAuthority;
  readonly plan: DAGPlan;
  readonly decision: ExecutableDecision;
  readonly decisionId: string;
  readonly planHash: string;
  readonly parent: {
    readonly nodeId: string;
    readonly nodeType: string;
    readonly harness: AlphaHarnessId;
    readonly invocationCallId: string;
  };
  /** 0 for a graph-node parent. A child is never given a host, so >= 1 is refused. */
  readonly depth?: number;
  readonly auditLog: AuditLog;
  readonly registry: HarnessAdapterRegistry;
}

export interface DelegationRecord {
  readonly delegation_index: number;
  readonly child_invocation_call_id: string;
  readonly target_harness: string;
  readonly target_model_id: string;
  readonly outcome: "completed" | "failed" | "timed_out" | "cancelled" | "parent_finished";
  readonly termination: TerminationState | "not_applicable";
  readonly error_code?: string;
  readonly result_sha256?: string;
  readonly result_bytes?: number;
}

export interface DelegationHost {
  handle(request: unknown): Promise<DelegationReply>;
  /** Stop accepting requests, terminate any child still running, and return what happened. */
  close(): Promise<readonly DelegationRecord[]>;
}

const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function identityFor(decision: ExecutableDecision, harness: string): LocalExecutorIdentity | undefined {
  const record = decision as ExecutableDecision & { approvedCodexExecutor?: LocalExecutorIdentity; approvedDeepseekExecutor?: LocalExecutorIdentity };
  if (harness === "claude") return record.approvedExecutor;
  if (harness === "codex") return record.approvedCodexExecutor;
  if (harness === "deepseek-acp") return record.approvedDeepseekExecutor;
  return undefined;
}

export function createDelegationHost(ctx: DelegationHostContext): DelegationHost {
  const grant = (ctx.decision as { delegation?: DelegationGrant }).delegation;
  const depth = ctx.depth ?? 0;
  const records: DelegationRecord[] = [];
  let admitted = 0;
  let inFlight = 0;
  let closed = false;
  let refusals = 0;
  let currentAbort: ((reason: "parent_finished") => void) | undefined;
  const running = new Set<Promise<unknown>>();

  const base = (): Record<string, unknown> => ({
    delegation_contract: DELEGATION_CONTRACT,
    run_id: ctx.runId,
    parent_invocation_call_id: ctx.parent.invocationCallId,
    parent_node_id: ctx.parent.nodeId,
    parent_harness: ctx.parent.harness,
  });

  const refuse = (code: DelegationRefusalCode, message: string, target?: unknown): DelegationReply => {
    refusals += 1;
    if (refusals > MAX_RECORDED_REFUSALS) {
      return { ok: false, code: "limit_exceeded", message: "too many refused delegation requests from this invocation; none is recorded further" };
    }
    ctx.auditLog.append("DELEGATION_REFUSED", ctx.executionId, {
      ...base(),
      entrypoint: DELEGATION_ENTRYPOINT,
      permission: { decision: "refused", basis: "policy_delegation_grant" },
      refusal_code: code,
      reason: message,
      ...(typeof target === "string" && target.length <= 64 ? { requested_target: target } : {}),
      delegations_admitted: admitted,
    });
    return { ok: false, code, message };
  };

  async function run(request: unknown): Promise<DelegationReply> {
    if (closed) return refuse("parent_closed", "the delegating invocation has finished");
    if (!isObject(request) || typeof request["target"] !== "string" || typeof request["task"] !== "string" ||
        Object.keys(request).some((key) => key !== "target" && key !== "task" && key !== "profile")) {
      return refuse("malformed_request", "aegis_delegate takes exactly { target: string, task: string, profile?: \"text_consult\" }");
    }
    const target = request["target"];
    const task = request["task"];
    if (target.length > MAX_TARGET_CHARS) {
      return refuse("malformed_request", `target must be at most ${MAX_TARGET_CHARS} characters`);
    }
    if (request["profile"] !== undefined && request["profile"] !== "text_consult") {
      return refuse("profile_unsupported", "a delegated call is a text_consult task; nested Implement, Review and Project Check are not supported", target);
    }
    if (task.trim().length === 0 || Buffer.byteLength(task, "utf8") > DELEGATION_MAX_TASK_BYTES) {
      return refuse("task_too_large", `task must be 1..${DELEGATION_MAX_TASK_BYTES} bytes`, target);
    }
    if (!(DELEGATION_TARGET_HARNESSES as readonly string[]).includes(target)) {
      return refuse("target_unknown", `"${target}" is not a delegation target harness`, target);
    }
    if (target === ctx.parent.harness) {
      return refuse("target_is_requester", "delegation is to a different harness than the requester", target);
    }
    if (grant === undefined || !delegationTargetsFor(grant, ctx.parent.nodeId).includes(target)) {
      return refuse("target_not_granted", `the approved decision does not let node "${ctx.parent.nodeId}" delegate to "${target}"`, target);
    }
    if (depth >= grant.maxDepth) {
      return refuse("depth_exceeded", `delegation depth is limited to ${grant.maxDepth}`, target);
    }
    if (admitted >= grant.maxPerInvocation) {
      return refuse("limit_exceeded", `at most ${grant.maxPerInvocation} delegations per invocation`, target);
    }
    if (inFlight >= grant.maxConcurrent) {
      return refuse("concurrent_exceeded", `at most ${grant.maxConcurrent} delegation in flight at a time`, target);
    }
    const binding = grant.targets[target];
    const identity = identityFor(ctx.decision, target);
    if (binding === undefined || identity === undefined) {
      return refuse("target_unavailable", `no approved executable and model are bound for "${target}"`, target);
    }

    // ── seal the child as an ordinary governed invocation ────────────────────
    const index = admitted + 1;
    const harness = target as AlphaHarnessId;
    const cwd = createEmptyRoleContext("aegis-delegate-ctx-");
    const input: WorkerInvocationInput = {
      kind: "worker_node_round",
      node_id: ctx.parent.nodeId,
      node_type: ctx.parent.nodeType,
      required_capabilities: [],
      authoritative_goal: ctx.plan.goal,
      node_description: `Text task delegated by ${ctx.parent.harness} (node ${ctx.parent.nodeId}, delegation ${index})`,
      context_prompt: task,
      round_index: index,
    };
    const context = createBoundedContext({
      node_id: ctx.parent.nodeId,
      node_type: ctx.parent.nodeType,
      execution_id: ctx.executionId,
      delegated_by: ctx.parent.harness,
      delegation_index: index,
      context_prompt: task,
    }, CHILD_CONTEXT_MAX_BYTES);
    let request_: AgentInvocation;
    try {
      const authority = bindInvocationAuthorityFromSource({
        run_id: ctx.runId,
        execution_id: ctx.executionId,
        role: "task_executor",
        project_identity: ctx.projectIdentity,
        policy_source_identity: ctx.policySourceIdentity,
        catalog_identity: catalogIdentityBinding(),
        assignment_digest: computeAssignmentDigest({
          role: "task_executor",
          harness_id: harness,
          model_id: binding.modelId,
          model_tier: binding.modelTier,
          invocation_profile_id: DEFAULT_INVOCATION_PROFILE_ID,
          catalog: catalogIdentityBinding(),
          reason_codes: ["delegated_child"],
          applied_constraints: { parent_node_id: ctx.parent.nodeId, delegation_index: index },
        }),
        harness_id_bound: harness,
        model_id_bound: binding.modelId,
        model_tier_bound: binding.modelTier,
        invocation_profile_id: DEFAULT_INVOCATION_PROFILE_ID,
        approved_executor: identity,
        source_binding: {
          kind: "delegated_child",
          policy_decision_id: ctx.decisionId,
          decision_id: ctx.decisionId,
          plan_hash: ctx.planHash,
          parent_node_id: ctx.parent.nodeId,
          parent_node_type: ctx.parent.nodeType,
          parent_invocation_call_id: ctx.parent.invocationCallId,
          delegation_index: index,
          depth: depth + 1,
          target_harness: harness,
          target_model_id: binding.modelId,
          call_index: 1,
          max_calls: 1,
        },
        input,
        context,
        working_directory: createWorkingDirectoryAuthority({
          kind: "empty_role_context",
          cwd,
          projectIdentityDigest: ctx.projectIdentity.identity_digest,
          contextManifestDigest: roleContextManifestDigest(cwd),
          claudeMdPolicy: "reject_on_ancestry",
        }),
        tool_capability_envelope: createToolCapabilityEnvelope({
          envelopeId: `aegis:delegate:${ctx.parent.nodeId}:${index}`,
          allowedTools: [],
          disallowedTools: [...CLAUDE_SECURITY_TOOL_DENIALS],
        }),
        call_index: 1,
        max_calls: 1,
        expires_at: new Date(Date.parse(ctx.decision.decidedAt) + 24 * 60 * 60 * 1000).toISOString(),
        authoritative_plan: ctx.plan,
        authoritative_decision: ctx.decision,
      });
      request_ = {
        authority,
        input,
        output_contract_id: "aegis.worker-output@existing",
        bounded_context: authority.bounded_context,
        tool_capability_envelope: authority.tool_capability_envelope,
        working_directory_authority: authority.working_directory_authority,
      };
    } catch (error) {
      rmSync(cwd, { recursive: true, force: true });
      return refuse("target_unavailable", `the child authority could not be sealed: ${error instanceof Error ? error.message : String(error)}`, target);
    }
    const childCallId = request_.authority.invocation_call_id;

    // Admission is guarded: a cancellation request blocks it, like any invocation.
    const admission = appendInvocationAdmission(ctx.auditLog, {
      execution_id: ctx.executionId,
      invocation_call_id: childCallId,
      role: DELEGATED_TASK_ROLE,
      run_id: ctx.runId,
    });
    if (admission === null) {
      rmSync(cwd, { recursive: true, force: true });
      return refuse("cancellation_requested", "the run has a cancellation request, so no new invocation is admitted", target);
    }
    admitted = index;
    inFlight += 1;
    ctx.auditLog.append("DELEGATION_ADMITTED", ctx.executionId, {
      ...base(),
      child_invocation_call_id: childCallId,
      entrypoint: DELEGATION_ENTRYPOINT,
      profile: DELEGATED_CHILD_PROFILE,
      source_harness: ctx.parent.harness,
      target_harness: harness,
      target_model_id: binding.modelId,
      requested_model_id: binding.modelId,
      // The caller named a target and a task, never a permission: the child's authority comes only from the approved decision.
      permission: {
        decision: "allowed",
        basis: "policy_delegation_grant",
        parent_node_id: ctx.parent.nodeId,
        child_tools: "none",
        requested_by_caller: false,
      },
      delegation_index: index,
      depth: depth + 1,
      task_sha256: sha256(task),
      task_bytes: Buffer.byteLength(task, "utf8"),
    });

    // ── dispatch, with timeout / cancellation / parent-exit all terminating the child ──
    const controller = new AbortController();
    let stopReason: "timeout" | "cancellation" | "parent_finished" | undefined;
    const stop = (reason: "timeout" | "cancellation" | "parent_finished"): void => {
      if (stopReason === undefined) { stopReason = reason; controller.abort(); }
    };
    currentAbort = (reason) => stop(reason);
    const timer = setTimeout(() => stop("timeout"), grant.timeoutMs);
    const poll = setInterval(() => {
      if (latestCancellationRequest(ctx.auditLog.read(ctx.executionId), ctx.executionId) !== undefined) stop("cancellation");
    }, CANCELLATION_POLL_MS);

    let reply: DelegationReply;
    let business: BusinessOutcome = "failed";
    let resource: ResourceOutcome = "unknown";
    let processResult: Record<string, unknown>;
    let record: DelegationRecord;
    let invokedModel: string | null = null;
    try {
      const result = await ctx.registry.invoke(request_, ctx.workerAuthority, { signal: controller.signal, textChild: true });
      invokedModel = result.model_id_invoked;
      const bytes = Buffer.byteLength(result.output, "utf8");
      // An answer is not proof of exit: an adapter that did not see the child close says so.
      resource = result.process_exit === "unknown" ? "unknown" : "exited_and_closed";
      if (bytes > DELEGATION_MAX_RESULT_BYTES) {
        reply = { ok: false, code: "child_result_too_large", message: `the child's result is ${bytes} bytes, above the ${DELEGATION_MAX_RESULT_BYTES}-byte limit` };
        processResult = { kind: "adapter_returned", ok: false, reason: "result_too_large" };
        record = { delegation_index: index, child_invocation_call_id: childCallId, target_harness: harness, target_model_id: binding.modelId, outcome: "failed", termination: "not_applicable", error_code: "child_result_too_large", result_bytes: bytes };
      } else {
        business = "completed";
        reply = { ok: true, result: result.output, child: { harness, model_id: binding.modelId, invocation_call_id: childCallId, delegation_index: index } };
        processResult = { kind: "adapter_returned", ok: true };
        record = { delegation_index: index, child_invocation_call_id: childCallId, target_harness: harness, target_model_id: binding.modelId, outcome: "completed", termination: "not_applicable", result_sha256: sha256(result.output), result_bytes: bytes };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = error instanceof AgentInvocationError ? error.code : "HARNESS_INVOCATION_FAILED";
      const invoked = error instanceof AgentInvocationError && error.model_id_invoked !== null;
      invokedModel = error instanceof AgentInvocationError ? error.model_id_invoked : null;
      if (stopReason !== undefined) {
        // The host asked the child to stop. Only an adapter-observed process close confirms it.
        const termination = terminationOf(error) ?? "unknown";
        resource = termination === "confirmed" ? "exited_and_closed" : "unknown";
        business = stopReason === "timeout" ? "timed_out" : "failed";
        const failureCode: DelegationFailureCode = stopReason === "timeout" ? "child_timed_out"
          : stopReason === "cancellation" ? "child_cancelled" : "child_parent_finished";
        reply = { ok: false, code: failureCode, message: `the delegated call was stopped (${stopReason}); the child process exit is ${termination}`, termination };
        processResult = { kind: "adapter_error", stop_reason: stopReason, termination, error_code: code };
        record = {
          delegation_index: index, child_invocation_call_id: childCallId, target_harness: harness, target_model_id: binding.modelId,
          outcome: stopReason === "timeout" ? "timed_out" : stopReason === "cancellation" ? "cancelled" : "parent_finished",
          termination, error_code: failureCode,
        };
      } else {
        resource = invoked ? "unknown" : "spawn_failed";
        reply = { ok: false, code: "child_failed", message: `the delegated call failed (${code})` };
        processResult = { kind: "adapter_error", error_code: code, message };
        record = { delegation_index: index, child_invocation_call_id: childCallId, target_harness: harness, target_model_id: binding.modelId, outcome: "failed", termination: "not_applicable", error_code: code };
      }
    } finally {
      clearTimeout(timer);
      clearInterval(poll);
      currentAbort = undefined;
      inFlight -= 1;
      rmSync(cwd, { recursive: true, force: true });
    }

    appendInvocationSettlement(ctx.auditLog, {
      execution_id: ctx.executionId,
      invocation_call_id: childCallId,
      role: DELEGATED_TASK_ROLE,
      run_id: ctx.runId,
      business_outcome: business,
      resource_outcome: resource,
      observed_by: "delegation_host",
      process_result: processResult,
    });
    ctx.auditLog.append("DELEGATION_SETTLED", ctx.executionId, {
      ...base(),
      child_invocation_call_id: childCallId,
      entrypoint: DELEGATION_ENTRYPOINT,
      profile: DELEGATED_CHILD_PROFILE,
      source_harness: ctx.parent.harness,
      target_harness: record.target_harness,
      target_model_id: record.target_model_id,
      requested_model_id: record.target_model_id,
      // What the adapter reports is the model it asked for (a request assertion), or nothing; no adapter proves the answering model.
      model_id_invoked: invokedModel,
      model_identity_basis: invokedModel === null ? "not_reported" : "request_asserted",
      model_identity_provable: false,
      delegation_index: index,
      outcome: record.outcome,
      termination: record.termination,
      ...(record.error_code !== undefined ? { error_code: record.error_code } : {}),
      ...(record.result_sha256 !== undefined ? { result_sha256: record.result_sha256 } : {}),
      ...(record.result_bytes !== undefined ? { result_bytes: record.result_bytes } : {}),
    });
    records.push(record);
    return reply;
  }

  return {
    handle(request) {
      const call = run(request);
      running.add(call);
      void call.then(() => running.delete(call), () => running.delete(call));
      return call;
    },
    async close() {
      closed = true;
      currentAbort?.("parent_finished");
      await Promise.allSettled([...running]);
      return records;
    },
  };
}

// ─── Endpoint: how the MCP bridge reaches the host ───────────────────────────

export interface OpenDelegation {
  readonly surface: DelegationSurface;
  readonly host: DelegationHost;
  close(): Promise<readonly DelegationRecord[]>;
}

/** Locate the compiled MCP bridge next to this module, or in dist/ when run from source. */
export function delegationBridgePath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, "delegate-mcp-bridge.js"), join(here, "..", "dist", "delegate-mcp-bridge.js")]) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("delegation: the compiled MCP bridge (delegate-mcp-bridge.js) is not built; run `npm run build`");
}

/**
 * Open the endpoint for ONE parent invocation: a unix socket in a private
 * directory plus a random token that this host alone accepts. The returned
 * surface is what the adapter exposes to the harness; closing the endpoint
 * terminates any child still running and removes the socket.
 */
export async function openDelegation(ctx: DelegationHostContext, options: { bridgePath?: string; parentMaxTurns?: number } = {}): Promise<OpenDelegation> {
  const host = createDelegationHost(ctx);
  const dir = mkdtempSync(join(tmpdir(), "aegis-dlg-"));
  const socketPath = join(dir, "s");
  const token = randomBytes(24).toString("hex");
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_REQUEST_LINE_BYTES && buffer.indexOf("\n") === -1) {
        socket.destroy();
        return;
      }
      for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        void answer(socket, line);
      }
    });
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => { /* the bridge went away */ });
  });
  const answer = async (socket: Socket, line: string): Promise<void> => {
    let reply: DelegationReply;
    try {
      const message: unknown = JSON.parse(line);
      if (!isObject(message) || message["token"] !== token) {
        ctx.auditLog.append("DELEGATION_REFUSED", ctx.executionId, {
          delegation_contract: DELEGATION_CONTRACT,
          run_id: ctx.runId,
          parent_invocation_call_id: ctx.parent.invocationCallId,
          parent_node_id: ctx.parent.nodeId,
          parent_harness: ctx.parent.harness,
          refusal_code: "unauthorized",
          reason: "the request did not carry this invocation's delegation token",
        });
        reply = { ok: false, code: "unauthorized", message: "the request did not carry this invocation's delegation token" };
      } else {
        reply = await host.handle(message["request"]);
      }
    } catch (error) {
      reply = { ok: false, code: "malformed_request", message: error instanceof Error ? error.message : String(error) };
    }
    if (!socket.destroyed) socket.write(`${JSON.stringify(reply)}\n`);
  };
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  return {
    surface: {
      serverName: DELEGATION_SERVER_NAME,
      toolName: DELEGATION_TOOL_NAME,
      parentInvocationCallId: ctx.parent.invocationCallId,
      command: process.execPath,
      args: [options.bridgePath ?? delegationBridgePath(), "--socket", socketPath, "--token", token],
      ...(options.parentMaxTurns !== undefined ? { parentMaxTurns: options.parentMaxTurns } : {}),
    },
    host,
    async close() {
      const records = await host.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
      return records;
    },
  };
}
