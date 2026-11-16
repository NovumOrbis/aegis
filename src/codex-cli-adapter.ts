/**
 * Codex CLI HarnessAdapter — Codex Worker MVP, text-only.
 *
 * Scope: the `task_executor` role only. Planner, Spec and Audit Judge stay on
 * Claude Code. The worker runs with NO tool: Public Alpha forbids generic shell
 * for every worker, and Codex reads files through its shell, so the adapter
 * refuses any envelope that grants a tool and turns off every Codex surface
 * that could execute commands, write files, reach the network or delegate.
 *
 * Protocol (openai/codex `codex-rs/exec`, read from source, not from a run):
 *   codex exec --json [flags] <PROMPT>
 *   stdout is JSONL: thread.started{thread_id}, turn.started,
 *   item.started|item.updated|item.completed{item:{id,type,…}},
 *   turn.completed{usage}, turn.failed{error{message}}, error{message}.
 * No event carries the answering model id, so no CLI-reported model is ever
 * recorded. Codex tool items do not satisfy the F8 tool_use contract, so the
 * worker's tool ledger is always `unavailable: not_observed`; a tool item in
 * the transcript of a no-tool worker fails the invocation instead.
 *
 * Process execution keeps the C4 rule: the approved identity is revalidated
 * immediately before `spawn`, the approved absolute path is executed, and the
 * child receives the approved environment only.
 */
import { spawn } from "node:child_process";
import { appendFileSync, realpathSync, statSync } from "node:fs";
import {
  AgentInvocationError,
  CODEX_ADAPTER_ID,
  CODEX_HARNESS_ID,
  isCodexModelId,
  validateAgentInvocation,
  validateWorkerAuthorityAgainstPlan,
  type AgentInvocation,
  type AgentInvocationResult,
  type WorkerDispatchAuthority,
} from "./agent-invocation.js";
import type { HarnessAdapter, HarnessCapabilities, HarnessIdentity } from "./harness-adapter.js";
import { loadAuthoritativeWorkerSource } from "./worker-authority-source.js";
import { buildApprovedChildEnv, claudeCliToolEnvelope } from "./subagent-bridge.js";
import { verifyLocalExecutorIdentity, type LocalExecutorIdentity } from "./executor-identity.js";
import type { ToolActivityInvocation } from "./tool-activity.js";
import {
  isEnforcedCodexCatalogEntry,
  isEnforcedCodexNativeCatalogEntry,
  writeCodexCatalogFile,
  type CodexNativeProfile,
} from "./codex-model-catalog.js";
import { buildCodexNativeExecArgs, codexPermissionOverrides, codexProjectConfigAncestor } from "./codex-native-profile.js";
import { admitHarnessGrant, grantForEnvelope } from "./execution-profile.js";
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { DELEGATION_SERVER_NAME, DELEGATION_TOOL_NAME } from "./delegation-grant.js";
import { markTermination, terminationOf, textNodeConfinementOn, type DelegationSurface, type HarnessInvokeOptions } from "./harness-invoke-options.js";

const CODEX_TIMEOUT_MS = 5 * 60 * 1000;
const CODEX_MAX_OUTPUT_BYTES = 1024 * 1024;

import { CODEX_CONFIG_OVERRIDES, CODEX_DISABLED_FEATURES } from "./codex-launch-constants.js";
export { CODEX_CONFIG_OVERRIDES, CODEX_DISABLED_FEATURES };

const IDENTITY: HarnessIdentity = Object.freeze({
  harness_id: CODEX_HARNESS_ID,
  display_label: "Codex CLI",
  product_family: "codex-cli",
  adapter_id: CODEX_ADAPTER_ID,
} as const);

const CAPABILITIES: HarnessCapabilities = Object.freeze({
  harness_id: CODEX_HARNESS_ID,
  adapter_id: CODEX_ADAPTER_ID,
  supported_roles: ["task_executor"] as const,
  enabled: true,
  supports_no_tool_profile: true,
  supports_worker_node_policy: false,
  supports_provider_reported_model_id: false,
} as const);

/**
 * The exact argv (without argv[0]) for one text-only Codex worker call.
 * `catalogPath` is the enforced single-entry startup model catalog
 * (`model_catalog_json`): it carries no apply_patch tool type and a disabled
 * shell type for exactly `model`.
 */
export function buildCodexExecArgs(
  prompt: string,
  model: string,
  cwd: string,
  catalogPath: string,
  delegation?: DelegationSurface,
  /** A delegated child: one text answer, confined like a delegating parent (no MCP server of its own). */
  textChild = false,
): string[] {
  // V1 Slice 2: a delegating parent gets exactly one MCP server in place of the empty set. The server is
  // required (a failed start fails the call), exposes only the delegation tool, and its calls are approved
  // by the config rather than by a prompt nobody can answer in `exec`.
  const overrides = delegation === undefined
    ? CODEX_CONFIG_OVERRIDES
    : CODEX_CONFIG_OVERRIDES.map((override) => override === "mcp_servers={}"
        ? `mcp_servers={${delegation.serverName}={command=${JSON.stringify(delegation.command)},args=${JSON.stringify([...delegation.args])},` +
          `required=true,enabled_tools=[${JSON.stringify(delegation.toolName)}],default_tools_approval_mode="approve",startup_timeout_sec=30}}`
        : override);
  // A delegating parent also runs under the read-only permission profile that confines reads to its (empty)
  // workspace and has no network, instead of the legacy read-only sandbox, which can read the whole disk.
  // Profiles and `--sandbox` do not compose, so exactly one of them is on the argv.
  const confined = delegation !== undefined || textChild;
  const confinement = confined ? [] : ["--sandbox", "read-only"];
  const profile = confined ? codexPermissionOverrides("review").flatMap((override) => ["-c", override]) : [];
  return [
    "exec",
    "--json",
    "--color", "never",
    ...confinement,
    "--skip-git-repo-check",
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "-C", cwd,
    "-m", model,
    ...CODEX_DISABLED_FEATURES.flatMap((feature) => ["--disable", feature]),
    ...overrides.flatMap((override) => ["-c", override]),
    "-c", `model_catalog_json=${JSON.stringify(catalogPath)}`,
    ...profile,
    "--",
    prompt,
  ];
}

export interface CodexTranscript {
  readonly output: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

export class CodexTranscriptError extends Error {
  constructor(readonly code: "OUTPUT_CONTRACT_INVALID" | "HARNESS_INVOCATION_FAILED" | "TOOL_ENVELOPE_MISMATCH", message: string) {
    super(message);
  }
}

const TOOL_ITEM_TYPES: ReadonlySet<string> = new Set([
  "command_execution", "file_change", "mcp_tool_call", "web_search", "collab_tool_call",
]);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const tokenCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/**
 * Parse a `codex exec --json` transcript. The result is the text of the last
 * completed `agent_message`; usage is the last `turn.completed` usage when both
 * token counts are well-typed (otherwise absent, never zero). Fails on: a line
 * that is not a JSON object, a `turn.failed` or `error` event, any tool item
 * (the worker is text-only), no completed turn, or no agent message.
 */
export interface CodexParseOptions {
  /** The Aegis delegation MCP tool call is tolerated. */
  readonly delegation?: boolean;
  /**
   * A native Profile: command execution is tolerated (Codex reads and edits through it), and a
   * file change only under `implement`. Everything else that reaches outside text stays a failure.
   */
  readonly native?: CodexNativeProfile;
}

export function parseCodexTranscript(stdout: string, options: boolean | CodexParseOptions = false): CodexTranscript {
  const delegationAllowed = typeof options === "boolean" ? options : options.delegation === true;
  const native = typeof options === "boolean" ? undefined : options.native;
  let message: string | undefined;
  let usage: { input_tokens?: unknown; output_tokens?: unknown } | undefined;
  let completed = false;
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    let event: unknown;
    try { event = JSON.parse(line); } catch {
      throw new CodexTranscriptError("OUTPUT_CONTRACT_INVALID", "codex transcript contains a line that is not JSON");
    }
    if (!isObject(event) || typeof event["type"] !== "string") {
      throw new CodexTranscriptError("OUTPUT_CONTRACT_INVALID", "codex transcript contains a line that is not an event object");
    }
    const type = event["type"];
    if (type === "turn.failed" || type === "error") {
      throw new CodexTranscriptError("HARNESS_INVOCATION_FAILED", `codex reported ${type}`);
    }
    if (type === "item.started" || type === "item.updated" || type === "item.completed") {
      const item = event["item"];
      if (!isObject(item) || typeof item["type"] !== "string") {
        throw new CodexTranscriptError("OUTPUT_CONTRACT_INVALID", "codex item event has no typed item");
      }
      // The one tool a delegating parent may use is the Aegis delegation tool, by exact server and name.
      const isDelegateCall = delegationAllowed && item["type"] === "mcp_tool_call" &&
        item["server"] === DELEGATION_SERVER_NAME && item["tool"] === DELEGATION_TOOL_NAME;
      const isNativeCall = native !== undefined &&
        (item["type"] === "command_execution" || (item["type"] === "file_change" && native === "implement"));
      if (TOOL_ITEM_TYPES.has(item["type"]) && !isDelegateCall && !isNativeCall) {
        throw new CodexTranscriptError("TOOL_ENVELOPE_MISMATCH", `codex reported a ${item["type"]} item in a no-tool worker`);
      }
      if (type === "item.completed" && item["type"] === "agent_message") {
        if (typeof item["text"] !== "string") {
          throw new CodexTranscriptError("OUTPUT_CONTRACT_INVALID", "codex agent_message has no text");
        }
        message = item["text"];
      }
    }
    if (type === "turn.completed") {
      completed = true;
      usage = isObject(event["usage"]) ? event["usage"] : undefined;
    }
  }
  if (!completed) throw new CodexTranscriptError("OUTPUT_CONTRACT_INVALID", "codex transcript has no completed turn");
  if (message === undefined) throw new CodexTranscriptError("OUTPUT_CONTRACT_INVALID", "codex transcript has no agent message");
  const counted = usage !== undefined && tokenCount(usage.input_tokens) && tokenCount(usage.output_tokens);
  return {
    output: message,
    ...(counted ? { inputTokens: usage!.input_tokens as number, outputTokens: usage!.output_tokens as number } : {}),
  };
}

/** Spawn the approved Codex executable (C4 pre-spawn revalidation) and collect stdout. */
export function runCodexCli(
  identity: LocalExecutorIdentity,
  args: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted === true) {
      rejectPromise(markTermination(new Error("codex CLI was stopped by Aegis before it started"), "confirmed"));
      return;
    }
    const verification = verifyLocalExecutorIdentity(identity, { expectedEnv: identity.approvedEnv });
    if (!verification.ok) {
      rejectPromise(new AgentInvocationErrorLike("EXECUTOR_IDENTITY_MISMATCH", `approved executor failed pre-spawn revalidation: ${verification.reason}`));
      return;
    }
    let env: Record<string, string>;
    try { env = buildApprovedChildEnv(identity.approvedEnv); } catch (error) {
      rejectPromise(new AgentInvocationErrorLike("EXECUTOR_ENVIRONMENT_MISMATCH", error instanceof Error ? error.message : String(error)));
      return;
    }
    const child = spawn(identity.resolvedPath, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      ...(identity.approvedArgv0 !== undefined ? { argv0: identity.approvedArgv0 } : {}),
    });
    let stdout = "";
    let stderrBytes = 0;
    let settled = false;
    const finish = (fn: () => void): void => { if (!settled) { settled = true; clearTimeout(timer); fn(); } };
    /**
     * Stop the child and reject only once its exit is known: SIGTERM, SIGKILL after 1s, and after
     * 3s without a close the failure says the exit was not confirmed. Used by every path that gives
     * up on a running child (time-out, output limit, stop request), so a failure is never reported
     * while the process is silently left running.
     */
    const stopAndReject = (reason: string): void => finish(() => {
      child.kill();
      const escalate = setTimeout(() => child.kill("SIGKILL"), 1000);
      const unconfirmed = setTimeout(() => {
        clearTimeout(escalate);
        rejectPromise(markTermination(new Error(`${reason}; its exit was not confirmed`), "unknown"));
      }, 3000);
      child.once("close", () => {
        clearTimeout(escalate);
        clearTimeout(unconfirmed);
        rejectPromise(markTermination(new Error(reason), "confirmed"));
      });
    });
    const timer = setTimeout(() => stopAndReject(`codex CLI timed out after ${timeoutMs}ms`), timeoutMs);
    if (signal !== undefined) {
      signal.addEventListener("abort", () => stopAndReject("codex CLI was stopped by Aegis request"), { once: true });
    }
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      if (Buffer.byteLength(stdout, "utf8") + stderrBytes > CODEX_MAX_OUTPUT_BYTES) {
        stopAndReject("codex CLI output exceeded maxBuffer");
      }
    });
    // stderr may carry prompt or file content; only its size is kept.
    child.stderr?.on("data", (chunk: Buffer) => { stderrBytes += chunk.length; });
    child.on("error", (error) => finish(() => rejectPromise(error)));
    child.on("close", (code) => finish(() => {
      if (code !== 0) rejectPromise(new Error(`codex CLI exited with code ${code}: output withheld`));
      else resolvePromise(stdout);
    }));
  });
}

/** Carries an AgentInvocationError code across the spawn promise without an authority context. */
class AgentInvocationErrorLike extends Error {
  constructor(readonly code: "EXECUTOR_IDENTITY_MISMATCH" | "EXECUTOR_ENVIRONMENT_MISMATCH", message: string) {
    super(message);
  }
}

export interface CodexCliAdapterOptions {
  /** Test-only: shorter timeout for the timeout path. Production uses the default. */
  readonly timeoutMs?: number;
  readonly now?: () => Date;
}

function errorFor(
  code: ConstructorParameters<typeof AgentInvocationError>[0],
  message: string,
  request: AgentInvocation,
  invoked: string | null = null,
  verified = false,
): AgentInvocationError {
  return new AgentInvocationError(
    code, message,
    request.authority.invocation_call_id, request.authority.role,
    request.authority.harness_id_bound, request.authority.model_id_bound,
    invoked, verified,
  );
}

function transportCode(message: string): ConstructorParameters<typeof AgentInvocationError>[0] {
  const m = message.toLowerCase();
  if (m.includes("timed out") || m.includes("timeout")) return "HARNESS_TIMEOUT";
  return "HARNESS_INVOCATION_FAILED";
}

/** F8: Codex events are not CLI-reported tool_use records; the ledger is never filled from them. */
function toolActivityFor(request: AgentInvocation): ToolActivityInvocation {
  return {
    status: "unavailable",
    reason: "not_observed",
    invocation_call_id: request.authority.invocation_call_id,
    envelope: claudeCliToolEnvelope([...request.authority.tool_capability_envelope.allowed_tools]),
  };
}

export class CodexCliAdapter implements HarnessAdapter {
  readonly identity = IDENTITY;
  readonly capabilities = CAPABILITIES;
  private readonly timeoutMs: number;
  private readonly now: () => Date;

  constructor(options: CodexCliAdapterOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? CODEX_TIMEOUT_MS;
    this.now = options.now ?? (() => new Date());
  }

  async invoke(request: AgentInvocation, workerAuthority?: WorkerDispatchAuthority, invokeOptions?: HarnessInvokeOptions): Promise<AgentInvocationResult> {
    const validation = validateAgentInvocation(request, this.now());
    if (!validation.ok) throw errorFor(validation.code, validation.reason, request);
    const authority = request.authority;
    if (authority.harness_id_bound !== CODEX_HARNESS_ID) {
      throw errorFor("HARNESS_ID_MISMATCH", "CodexCliAdapter received a non-Codex authority", request);
    }
    if (authority.role !== "task_executor") {
      throw errorFor("NO_APPROVED_RUNTIME", "the Codex adapter serves the worker role only", request);
    }
    if (!isCodexModelId(authority.model_id_bound)) {
      throw errorFor("MODEL_ID_MISMATCH", "bound Codex model id is malformed", request);
    }
    const envelope = authority.tool_capability_envelope;
    // The Profile the sealed envelope asks for must be one Codex is enabled to serve. Today that is
    // text_consult only; review and implement are wired but refused here until enabled in source.
    const admission = admitHarnessGrant(CODEX_HARNESS_ID, "task_executor", grantForEnvelope(envelope));
    if (!admission.ok) throw errorFor("TOOL_ENVELOPE_MISMATCH", `the Codex harness refuses the granted profile: ${admission.reason}`, request);
    const profile = admission.profile;
    const native: CodexNativeProfile | undefined = profile === "review" || profile === "implement" ? profile : undefined;
    if (profile !== "text_consult" && native === undefined) {
      throw errorFor("TOOL_ENVELOPE_MISMATCH", `the Codex adapter has no launch configuration for profile "${profile}"`, request);
    }
    if (native === undefined && (envelope.allowed_tools.length !== 0 || envelope.network !== false || envelope.file_write !== false ||
        envelope.shell !== false || envelope.git_ops !== false)) {
      throw errorFor("TOOL_ENVELOPE_MISMATCH", "the Codex worker runs only with a no-tool envelope", request);
    }
    if (native !== undefined && (envelope.network !== false || envelope.shell !== false || envelope.git_ops !== false ||
        (native === "review" && envelope.file_write !== false))) {
      throw errorFor("TOOL_ENVELOPE_MISMATCH", `a native ${native} Codex call carries no network, shell-grant or git effect${native === "review" ? " and no file-write effect" : ""}`, request);
    }
    if (workerAuthority === undefined ||
        workerAuthority.runId !== authority.run_id ||
        workerAuthority.projectContext.name !== authority.project_identity.name ||
        workerAuthority.projectContext.projectIdentity.canonicalRoot !== authority.project_identity.canonical_root) {
      throw errorFor("AUTHORITY_MISMATCH", "worker dispatch has no project-bound persisted authority source", request);
    }
    const source = loadAuthoritativeWorkerSource(workerAuthority, authority.execution_id);
    if (!source.ok) {
      throw errorFor("AUTHORITY_MISMATCH", `worker persisted authority refused (${source.code}): ${source.reason}`, request);
    }
    const workerValidation = validateWorkerAuthorityAgainstPlan(authority.source_binding, envelope, source.source.plan, source.source.decision);
    if (!workerValidation.ok) throw errorFor(workerValidation.code, workerValidation.reason, request);
    // The enforced startup catalog and the verified executable come from the
    // authoritative decision only; both are rechecked before any spawn.
    const codexWorker = (source.source.decision as { codexWorker?: { executableSha256?: unknown; catalogEntry?: unknown; nativeCatalogEntries?: Record<string, unknown> } } | undefined)?.codexWorker;
    const catalogEntry = native === undefined ? codexWorker?.catalogEntry : codexWorker?.nativeCatalogEntries?.[native];
    const entryEnforced = native === undefined
      ? isEnforcedCodexCatalogEntry(catalogEntry, authority.model_id_bound)
      : isEnforcedCodexNativeCatalogEntry(catalogEntry, authority.model_id_bound, native);
    if (codexWorker === undefined || codexWorker.executableSha256 !== authority.approved_executor.contentSha256 || !entryEnforced) {
      throw errorFor("NO_APPROVED_RUNTIME", `no verified Codex executable and enforced model catalog are bound for this ${native ?? "text"} worker`, request);
    }

    const cwd = authority.working_directory_authority.cwd;
    try {
      if (realpathSync(cwd) !== cwd || !statSync(cwd).isDirectory()) {
        throw errorFor("WORKING_DIRECTORY_MISMATCH", "bound worker cwd is not a canonical directory", request);
      }
    } catch (error) {
      if (error instanceof AgentInvocationError) throw error;
      throw errorFor("WORKING_DIRECTORY_MISMATCH", "bound worker cwd is unavailable", request);
    }

    if (native !== undefined || invokeOptions?.delegation !== undefined || invokeOptions?.textChild === true || textNodeConfinementOn()) {
      const projectConfig = codexProjectConfigAncestor(cwd);
      if (projectConfig !== null) {
        throw errorFor("WORKING_DIRECTORY_MISMATCH", `${projectConfig} is a Codex project config layer that could replace the permission profile with the legacy sandbox; a native or delegating Codex call is not dispatched beside it`, request);
      }
    }
    const prompt = JSON.stringify({ input: request.input, context: request.bounded_context.value });
    const catalogPath = writeCodexCatalogFile(catalogEntry as Record<string, unknown>);
    const args = native === undefined
      ? buildCodexExecArgs(prompt, authority.model_id_bound, cwd, catalogPath, invokeOptions?.delegation, invokeOptions?.textChild === true || textNodeConfinementOn())
      : buildCodexNativeExecArgs(native, prompt, authority.model_id_bound, cwd, catalogPath, invokeOptions?.delegation);
    let stdout: string;
    try {
      stdout = await runCodexCli(authority.approved_executor, args, cwd, this.timeoutMs, invokeOptions?.signal);
    } catch (error) {
      rmSync(dirname(catalogPath), { recursive: true, force: true });
      if (error instanceof AgentInvocationErrorLike) throw errorFor(error.code, error.message, request);
      const message = error instanceof Error ? error.message : String(error);
      // A process was spawned with `-m <bound>`: that is a request assertion,
      // not evidence of the answering model.
      const failure = withToolActivity(errorFor(transportCode(message), message, request, authority.model_id_bound, true), request);
      const termination = terminationOf(error);
      if (termination !== undefined) markTermination(failure, termination);
      throw failure;
    }
    rmSync(dirname(catalogPath), { recursive: true, force: true });
    // Diagnostics, off unless a file is named: the raw `--json` stream (prompt and reply, never credentials).
    const rawCapture = process.env["AEGIS_CODEX_STDOUT_TRACE_FILE"];
    if (rawCapture !== undefined && rawCapture !== "") { try { appendFileSync(rawCapture, stdout); } catch { /* diagnostics only */ } }
    let transcript: CodexTranscript;
    try {
      transcript = parseCodexTranscript(stdout, {
        delegation: invokeOptions?.delegation !== undefined,
        ...(native !== undefined ? { native } : {}),
      });
    } catch (error) {
      const code = error instanceof CodexTranscriptError ? error.code : "OUTPUT_CONTRACT_INVALID";
      throw withToolActivity(errorFor(code, error instanceof Error ? error.message : String(error), request, authority.model_id_bound, true), request);
    }
    return {
      invocation_call_id: authority.invocation_call_id,
      role: authority.role,
      invocation_profile_id: authority.invocation_profile_id,
      harness_id_bound: CODEX_HARNESS_ID,
      harness_adapter_id: CODEX_ADAPTER_ID,
      executor_identity_verified: true,
      model_id_bound: authority.model_id_bound,
      model_id_attempted: authority.model_id_bound,
      // S4 request assertion (`-m` on the argv); the CLI reports no model id.
      model_id_invoked: authority.model_id_bound,
      completion_status: "completed",
      output: transcript.output,
      ...(transcript.inputTokens !== undefined && transcript.outputTokens !== undefined
        ? { token_data: {
            input_tokens: transcript.inputTokens,
            output_tokens: transcript.outputTokens,
            total_tokens: transcript.inputTokens + transcript.outputTokens,
            estimated: false,
          } }
        : {}),
      tool_activity: toolActivityFor(request),
    };
  }
}

function withToolActivity(error: AgentInvocationError, request: AgentInvocation): AgentInvocationError {
  Object.defineProperty(error, "toolActivity", { value: toolActivityFor(request), enumerable: false });
  return error;
}

export { IDENTITY as CODEX_HARNESS_IDENTITY, CAPABILITIES as CODEX_HARNESS_CAPABILITIES };
