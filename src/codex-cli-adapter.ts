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
import { realpathSync, statSync } from "node:fs";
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
import { isEnforcedCodexCatalogEntry, writeCodexCatalogFile } from "./codex-model-catalog.js";
import { rmSync } from "node:fs";
import { dirname } from "node:path";

const CODEX_TIMEOUT_MS = 5 * 60 * 1000;
const CODEX_MAX_OUTPUT_BYTES = 1024 * 1024;

/**
 * Codex features that expose command execution, file reads/writes, network,
 * delegation, connectors or hooks. Each is turned off with `--disable`, which
 * the CLI rejects for an unknown key — so a Codex version without one of these
 * keys fails the call rather than running with it silently enabled.
 */
export const CODEX_DISABLED_FEATURES = Object.freeze([
  "shell_tool",
  "unified_exec",
  "view_image",
  "multi_agent",
  "apps",
  "plugins",
  "browser_use",
  "computer_use",
  "image_generation",
  "hooks",
] as const);

/** Config overrides (`-c key=value`, TOML values) for the no-tool worker. */
export const CODEX_CONFIG_OVERRIDES = Object.freeze([
  'web_search="disabled"',
  'approval_policy="never"',
  "mcp_servers={}",
] as const);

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
export function buildCodexExecArgs(prompt: string, model: string, cwd: string, catalogPath: string): string[] {
  return [
    "exec",
    "--json",
    "--color", "never",
    "--sandbox", "read-only",
    "--skip-git-repo-check",
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "-C", cwd,
    "-m", model,
    ...CODEX_DISABLED_FEATURES.flatMap((feature) => ["--disable", feature]),
    ...CODEX_CONFIG_OVERRIDES.flatMap((override) => ["-c", override]),
    "-c", `model_catalog_json=${JSON.stringify(catalogPath)}`,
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
export function parseCodexTranscript(stdout: string): CodexTranscript {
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
      if (TOOL_ITEM_TYPES.has(item["type"])) {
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
export function runCodexCli(identity: LocalExecutorIdentity, args: string[], cwd: string, timeoutMs: number): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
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
    const timer = setTimeout(() => finish(() => { child.kill(); rejectPromise(new Error(`codex CLI timed out after ${timeoutMs}ms`)); }), timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      if (Buffer.byteLength(stdout, "utf8") + stderrBytes > CODEX_MAX_OUTPUT_BYTES) {
        finish(() => { child.kill(); rejectPromise(new Error("codex CLI output exceeded maxBuffer")); });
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

  async invoke(request: AgentInvocation, workerAuthority?: WorkerDispatchAuthority): Promise<AgentInvocationResult> {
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
    if (envelope.allowed_tools.length !== 0 || envelope.network !== false || envelope.file_write !== false ||
        envelope.shell !== false || envelope.git_ops !== false) {
      throw errorFor("TOOL_ENVELOPE_MISMATCH", "the Codex worker runs only with a no-tool envelope", request);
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
    const codexWorker = (source.source.decision as { codexWorker?: { executableSha256?: unknown; catalogEntry?: unknown } } | undefined)?.codexWorker;
    if (codexWorker === undefined || codexWorker.executableSha256 !== authority.approved_executor.contentSha256 ||
        !isEnforcedCodexCatalogEntry(codexWorker.catalogEntry, authority.model_id_bound)) {
      throw errorFor("NO_APPROVED_RUNTIME", "no verified Codex executable and enforced model catalog are bound for this worker", request);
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

    const prompt = JSON.stringify({ input: request.input, context: request.bounded_context.value });
    const catalogPath = writeCodexCatalogFile(codexWorker.catalogEntry);
    const args = buildCodexExecArgs(prompt, authority.model_id_bound, cwd, catalogPath);
    let stdout: string;
    try {
      stdout = await runCodexCli(authority.approved_executor, args, cwd, this.timeoutMs);
    } catch (error) {
      rmSync(dirname(catalogPath), { recursive: true, force: true });
      if (error instanceof AgentInvocationErrorLike) throw errorFor(error.code, error.message, request);
      const message = error instanceof Error ? error.message : String(error);
      // A process was spawned with `-m <bound>`: that is a request assertion,
      // not evidence of the answering model.
      throw withToolActivity(errorFor(transportCode(message), message, request, authority.model_id_bound, true), request);
    }
    rmSync(dirname(catalogPath), { recursive: true, force: true });
    let transcript: CodexTranscript;
    try {
      transcript = parseCodexTranscript(stdout);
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
