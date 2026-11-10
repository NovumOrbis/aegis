/**
 * Thin Claude Code HarnessAdapter for Public Alpha-D1.
 *
 * All process execution remains in subagent-bridge.ts. This adapter validates
 * the bound authority, builds the exact CLI request, and then delegates to the
 * existing makeClaudeCliExecutor. A deterministic transport seam is available
 * only for tests and is still below every authority check.
 */

import {
  AgentInvocationError,
  CLAUDE_ADAPTER_ID,
  CLAUDE_HARNESS_ID,
  validateWorkerAuthorityAgainstPlan,
  validateAgentInvocation,
  type AgentInvocation,
  type AgentInvocationResult,
  type AlphaRole,
  type WorkerDispatchAuthority,
} from "./agent-invocation.js";
import type { HarnessAdapter, HarnessCapabilities, HarnessIdentity } from "./harness-adapter.js";
import { markTermination, roleNoBuiltinToolsOn, terminationOf, textNodeConfinementOn, type HarnessInvokeOptions } from "./harness-invoke-options.js";
import { DELEGATION_CLAUDE_TOOL } from "./delegation-grant.js";
import { loadAuthoritativeWorkerSource } from "./worker-authority-source.js";
import {
  buildClaudeCliArgs,
  claudeCliToolEnvelope,
  makeClaudeCliExecutor,
  type AgentExecutor,
  type ClaudeCliInvocationOptions,
  type ExecutorResult,
} from "./subagent-bridge.js";
import {
  verifyLocalExecutorIdentity,
  type LocalExecutorIdentity,
} from "./executor-identity.js";
import { AUDIT_JUDGE_ROLE_CONTRACT } from "./audit-judge-contract.js";
import { PLAN_AGENT_ROLE_CONTRACT } from "./planner-contract.js";
import { SPEC_AGENT_OUTPUT_SCHEMA, SPEC_AGENT_SYSTEM, SPEC_AGENT_SYSTEM_PROMPT_ID } from "./spec-agent.js";
import { CLAUDE_EXPLICIT_DENIAL_TOOLS } from "./node-capability-authority.js";
import { isToolActivityObservation, type ToolActivityInvocation, type ToolActivityObservation } from "./tool-activity.js";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, join, parse } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";

export interface ClaudeAdapterTransportRequest {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly authority: AgentInvocation["authority"];
}

export type ClaudeAdapterTransport = (
  request: ClaudeAdapterTransportRequest,
) => Promise<string | ExecutorResult>;

export interface ClaudeCodeAdapterOptions {
  /**
   * Test-only in-process transport below authority validation; production
   * leaves this unset. No process is spawned and no model is invoked through
   * it, so results it produces never report an invoked model.
   */
  readonly transport?: ClaudeAdapterTransport;
  /** Test-only executable builder; production always uses makeClaudeCliExecutor. */
  readonly executor?: AgentExecutor;
  readonly now?: () => Date;
}

const NO_TOOL_ROLES: ReadonlySet<AlphaRole> = new Set(["spec_agent", "plan_agent", "audit_judge"]);
const CLAUDE_SECURITY_TOOLS = CLAUDE_EXPLICIT_DENIAL_TOOLS;

const IDENTITY: HarnessIdentity = Object.freeze({
  harness_id: CLAUDE_HARNESS_ID,
  display_label: "Claude Code",
  product_family: "claude-code",
  adapter_id: CLAUDE_ADAPTER_ID,
});

const CAPABILITIES: HarnessCapabilities = Object.freeze({
  harness_id: CLAUDE_HARNESS_ID,
  adapter_id: CLAUDE_ADAPTER_ID,
  supported_roles: ["spec_agent", "plan_agent", "task_executor", "audit_judge"] as const,
  enabled: true,
  supports_no_tool_profile: true,
  supports_worker_node_policy: true,
  supports_provider_reported_model_id: false,
});

function errorFor(
  code: ConstructorParameters<typeof AgentInvocationError>[0],
  message: string,
  request: AgentInvocation,
  invoked: string | null = null,
  verified = false,
): AgentInvocationError {
  return new AgentInvocationError(
    code,
    message,
    request.authority.invocation_call_id,
    request.authority.role,
    request.authority.harness_id_bound,
    request.authority.model_id_bound,
    invoked,
    verified,
  );
}

function manifestFor(cwd: string): string {
  const entries: Array<Record<string, unknown>> = [];
  let current = realpathSync(cwd);
  for (;;) {
    const stat = lstatSync(current, { bigint: true });
    entries.push({
      path: current,
      type: stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "other",
      mode: Number(stat.mode),
      uid: Number(stat.uid),
      gid: Number(stat.gid),
      claude_md: ["CLAUDE.md", "claude.md"].some((name) => existsSync(join(current, name))),
    });
    const root = parse(current).root;
    if (current === root) break;
    current = dirname(current);
  }
  return createHash("sha256").update(JSON.stringify(entries), "utf8").digest("hex");
}

function findInstructionAncestor(cwd: string): string | null {
  let current = realpathSync(cwd);
  for (;;) {
    for (const name of ["CLAUDE.md", "claude.md"]) {
      const candidate = join(current, name);
      if (existsSync(candidate)) return candidate;
    }
    const root = parse(current).root;
    if (current === root) return null;
    current = dirname(current);
  }
}

function verifyRoleCwd(request: AgentInvocation): void {
  const authority = request.authority.working_directory_authority;
  const cwd = authority.cwd;
  if (!cwd.startsWith("/")) {
    throw errorFor("WORKING_DIRECTORY_MISMATCH", "bound role cwd must be absolute", request);
  }
  let observed: string;
  try {
    observed = realpathSync(cwd);
  } catch {
    throw errorFor("WORKING_DIRECTORY_MISMATCH", "bound role cwd is unavailable", request);
  }
  if (observed !== cwd) {
    throw errorFor("WORKING_DIRECTORY_MISMATCH", "bound role cwd is not its canonical realpath", request);
  }
  try {
    if (!statSync(cwd).isDirectory()) {
      throw errorFor("WORKING_DIRECTORY_MISMATCH", "bound role cwd is not a directory", request);
    }
  } catch (error) {
    if (error instanceof AgentInvocationError) throw error;
    throw errorFor("WORKING_DIRECTORY_MISMATCH", "bound role cwd cannot be inspected", request);
  }
  if (authority.context_manifest_digest !== manifestFor(cwd)) {
    throw errorFor("WORKING_DIRECTORY_MISMATCH", "bound role context manifest changed", request);
  }
  if (authority.kind === "empty_role_context" && authority.claude_md_policy === "reject_on_ancestry") {
    const instruction = findInstructionAncestor(cwd);
    if (instruction !== null) {
      throw errorFor("WORKING_DIRECTORY_MISMATCH", "role context ancestry contains CLAUDE.md instructions", request);
    }
  }
}

function verifyRoleEnvelope(request: AgentInvocation): void {
  const envelope = request.authority.tool_capability_envelope;
  if (NO_TOOL_ROLES.has(request.authority.role)) {
    if (envelope.allowed_tools.length !== 0 || envelope.network !== false || envelope.file_write !== false || envelope.shell !== false || envelope.git_ops !== false) {
      throw errorFor("TOOL_ENVELOPE_MISMATCH", "Spec, Plan, and Audit profiles are no-tool envelopes", request);
    }
    for (const tool of CLAUDE_SECURITY_TOOLS) {
      if (!envelope.disallowed_tools.includes(tool)) {
        throw errorFor("TOOL_ENVELOPE_MISMATCH", `security tool ${tool} is not explicitly denied`, request);
      }
    }
  }
}

function promptFor(request: AgentInvocation): string {
  // The role module owns the structured input. The adapter serializes exactly
  // that input and bounded context; it does not re-resolve policy or compose a
  // prompt from a provider/model hint.
  return JSON.stringify({
    input: request.input,
    context: request.bounded_context.value,
  });
}

/**
 * I-03: tool surface of the three no-tool roles. Their envelope grants nothing; the argv must also say so for the
 * CLI's built-in read tools, which an empty allow-list does not remove. The explicit denials are always on; removing
 * every built-in tool (`--tools ""`) is opt-in until verified with structured output on a real CLI.
 */
function noToolRoleSurface(): Pick<ClaudeCliInvocationOptions, "denyReadOnlyBuiltins" | "noBuiltinTools"> {
  return {
    denyReadOnlyBuiltins: true,
    ...(roleNoBuiltinToolsOn() ? { noBuiltinTools: true } : {}),
  };
}

function cliOptionsFor(request: AgentInvocation): ClaudeCliInvocationOptions | undefined {
  if (request.authority.role === "plan_agent" &&
      request.output_contract_id === PLAN_AGENT_ROLE_CONTRACT.contract_id &&
      request.input.kind === "plan_request") {
    return {
      jsonSchema: request.input.role_contract.json_schema,
      appendSystemPrompt: request.input.role_contract.instructions,
      ...noToolRoleSurface(),
    };
  }
  if (request.authority.role === "audit_judge" &&
      request.output_contract_id === AUDIT_JUDGE_ROLE_CONTRACT.contract_id &&
      request.input.kind === "audit_judge") {
    return {
      jsonSchema: request.input.role_contract.json_schema,
      appendSystemPrompt: request.input.role_contract.instructions,
      ...noToolRoleSurface(),
    };
  }
  // The Spec Agent's sealed input names its system prompt by id; deliver that
  // exact prompt and the JSON output contract `refineSpec` parses. Without
  // them a real model answers in prose (or with non-string questions) and no
  // round yields an answerable question.
  if (request.authority.role === "spec_agent" &&
      request.output_contract_id === "aegis.spec-agent-json@v1" &&
      request.input.kind === "spec_round" &&
      request.input.system_prompt_id === SPEC_AGENT_SYSTEM_PROMPT_ID) {
    return { jsonSchema: SPEC_AGENT_OUTPUT_SCHEMA, appendSystemPrompt: SPEC_AGENT_SYSTEM, ...noToolRoleSurface() };
  }
  // F8: workers run in transcript mode so the CLI-reported tool calls can be
  // recorded (record-and-display only). No-tool roles keep the JSON envelope.
  if (request.authority.role === "task_executor") return { toolTranscript: true };
  // I-03: a no-tool role keeps its tool surface even when none of the contract-specific branches above matched.
  if (NO_TOOL_ROLES.has(request.authority.role)) return noToolRoleSurface();
  return undefined;
}

/**
 * F8: the worker's ledger entry. Only a transcript parsed by the adapter's
 * own production executor counts (L1-05). An injected transport or executor
 * seam, a plain-string result, or a result without an observation is
 * `unavailable: not_observed` — never zero calls, never a seam-supplied record.
 */
function toolActivityFor(
  request: AgentInvocation,
  allowedTools: readonly string[],
  raw: string | ExecutorResult,
  productionExecutor: boolean,
): ToolActivityInvocation {
  const observed: ToolActivityObservation | undefined =
    productionExecutor && typeof raw !== "string" ? raw.toolActivity : undefined;
  return {
    ...(observed ?? { status: "unavailable" as const, reason: "not_observed" as const }),
    invocation_call_id: request.authority.invocation_call_id,
    envelope: claudeCliToolEnvelope(allowedTools),
  };
}

/**
 * `injected` marks the in-process test transport: no executor process was
 * spawned and no model was invoked, so no invoked model is reported for it.
 */
function resultFrom(
  request: AgentInvocation,
  output: string,
  raw: ExecutorResult | undefined,
  verified: boolean,
  injected: boolean,
  toolActivity?: ToolActivityInvocation,
): AgentInvocationResult {
  const tokenData = raw && (raw.inputTokens !== undefined || raw.outputTokens !== undefined)
    ? {
        ...(raw.inputTokens !== undefined ? { input_tokens: raw.inputTokens } : {}),
        ...(raw.outputTokens !== undefined ? { output_tokens: raw.outputTokens } : {}),
        ...(raw.inputTokens !== undefined && raw.outputTokens !== undefined
          ? { total_tokens: raw.inputTokens + raw.outputTokens }
          : {}),
        estimated: false,
      }
    : undefined;
  return {
    invocation_call_id: request.authority.invocation_call_id,
    role: request.authority.role,
    invocation_profile_id: request.authority.invocation_profile_id,
    harness_id_bound: CLAUDE_HARNESS_ID,
    harness_adapter_id: CLAUDE_ADAPTER_ID,
    executor_identity_verified: verified,
    model_id_bound: request.authority.model_id_bound,
    model_id_attempted: request.authority.model_id_bound,
    model_id_invoked: injected ? null : request.authority.model_id_bound,
    completion_status: "completed",
    output,
    ...(tokenData !== undefined ? { token_data: tokenData } : {}),
    ...(toolActivity !== undefined ? { tool_activity: toolActivity } : {}),
  };
}

function transportError(request: AgentInvocation, error: unknown, verified: boolean): AgentInvocationError {
  const message = error instanceof Error ? error.message : String(error);
  const normalized = message.toLowerCase();
  const code = normalized.includes("timeout") || normalized.includes("timed out")
    ? "HARNESS_TIMEOUT"
    : normalized.includes("401") || normalized.includes("403") || normalized.includes("unauthorized") || normalized.includes("forbidden")
      ? "HARNESS_UNAUTHORIZED"
      : normalized.includes("network") || normalized.includes("connection") || normalized.includes("fetch failed") || normalized.includes("dns") || normalized.includes("tls")
        ? "HARNESS_NETWORK_ERROR"
        : "HARNESS_INVOCATION_FAILED";
  return errorFor(code, message, request, verified ? request.authority.model_id_bound : null, verified);
}

export class ClaudeCodeAdapter implements HarnessAdapter {
  readonly identity = IDENTITY;
  readonly capabilities = CAPABILITIES;
  private readonly transport: ClaudeAdapterTransport | undefined;
  private readonly executor: AgentExecutor | undefined;
  private readonly now: () => Date;

  constructor(options: ClaudeCodeAdapterOptions = {}) {
    this.transport = options.transport;
    this.executor = options.executor;
    this.now = options.now ?? (() => new Date());
  }

  async invoke(
    request: AgentInvocation,
    workerAuthority?: WorkerDispatchAuthority,
    invokeOptions?: HarnessInvokeOptions,
  ): Promise<AgentInvocationResult> {
    const validation = validateAgentInvocation(request, this.now());
    if (!validation.ok) throw errorFor(validation.code, validation.reason, request);
    if (request.authority.role === "task_executor") {
      if (workerAuthority === undefined ||
          workerAuthority.runId !== request.authority.run_id ||
          workerAuthority.projectContext.name !== request.authority.project_identity.name ||
          workerAuthority.projectContext.projectIdentity.canonicalRoot !== request.authority.project_identity.canonical_root) {
        throw errorFor(
          "AUTHORITY_MISMATCH",
          "worker dispatch has no project-bound persisted authority source",
          request,
        );
      }
      const source = loadAuthoritativeWorkerSource(
        workerAuthority,
        request.authority.execution_id,
      );
      if (!source.ok) {
        throw errorFor(
          "AUTHORITY_MISMATCH",
          `worker persisted authority refused (${source.code}): ${source.reason}`,
          request,
        );
      }
      const workerValidation = validateWorkerAuthorityAgainstPlan(
        request.authority.source_binding,
        request.authority.tool_capability_envelope,
        source.source.plan,
        source.source.decision,
      );
      if (!workerValidation.ok) throw errorFor(workerValidation.code, workerValidation.reason, request);
    }
    if (request.authority.harness_id_bound !== CLAUDE_HARNESS_ID) {
      throw errorFor("HARNESS_ID_MISMATCH", "ClaudeCodeAdapter received a non-Claude authority", request);
    }
    verifyRoleEnvelope(request);
    verifyRoleCwd(request);

    const identity = verifyLocalExecutorIdentity(request.authority.approved_executor);
    if (!identity.ok) {
      const code = identity.code === "ENVIRONMENT_MISMATCH" ? "EXECUTOR_ENVIRONMENT_MISMATCH" : "EXECUTOR_IDENTITY_MISMATCH";
      throw errorFor(code, identity.reason, request);
    }

    const prompt = promptFor(request);
    // V1 Slice 2: a delegating parent is additionally given the one Aegis MCP server and
    // exactly its one tool (the registry has already checked it is the approved surface).
    const delegation = invokeOptions?.delegation;
    const allowedTools = [
      ...request.authority.tool_capability_envelope.allowed_tools,
      ...(delegation !== undefined ? [DELEGATION_CLAUDE_TOOL] : []),
    ];
    // A delegated child, or (with the explicit switch) an ordinary node that holds no tool grant, answers once with no built-in tool.
    const textChild = invokeOptions?.textChild === true ||
      (textNodeConfinementOn() && delegation === undefined && request.authority.role === "task_executor" && request.authority.tool_capability_envelope.allowed_tools.length === 0);
    const cliOptions: ClaudeCliInvocationOptions | undefined =
      delegation !== undefined || invokeOptions?.signal !== undefined || textChild
        ? {
            ...(cliOptionsFor(request) ?? {}),
            ...(delegation !== undefined
              ? { mcpConfig: JSON.stringify({ mcpServers: { [delegation.serverName]: { command: delegation.command, args: [...delegation.args] } } }) }
              : {}),
            ...(delegation?.parentMaxTurns !== undefined ? { maxTurns: delegation.parentMaxTurns } : {}),
            // A delegated child answers once and holds no built-in tool.
            ...(textChild ? { maxTurns: 1, noBuiltinTools: true } : {}),
            // A delegating parent with no built-in grant runs with no built-in tool at all.
            ...(delegation !== undefined && request.authority.tool_capability_envelope.allowed_tools.length === 0 ? { noBuiltinTools: true } : {}),
            ...(invokeOptions?.signal !== undefined ? { signal: invokeOptions.signal } : {}),
          }
        : cliOptionsFor(request);
    const args = buildClaudeCliArgs(prompt, allowedTools, request.authority.model_id_bound, cliOptions);
    let raw: string | ExecutorResult;
    try {
      if (this.transport !== undefined) {
        raw = await this.transport({
          args,
          cwd: request.authority.working_directory_authority.cwd,
          authority: request.authority,
        });
      } else {
        const executor = this.executor ?? makeClaudeCliExecutor({
          cwd: request.authority.working_directory_authority.cwd,
          bin: request.authority.approved_executor.resolvedPath,
          approvedExecutor: request.authority.approved_executor,
          expectedEnv: request.authority.approved_executor.approvedEnv,
        });
        raw = await executor(prompt, allowedTools, request.authority.model_id_bound, cliOptions);
      }
    } catch (error) {
      const failure = transportError(request, error, true);
      const termination = terminationOf(error);
      if (termination !== undefined) markTermination(failure, termination);
      // F8 (L3-04): a worker call that failed after its transcript was read
      // keeps that ledger — only from the adapter's own production executor.
      if (request.authority.role === "task_executor" && this.transport === undefined && this.executor === undefined &&
          error instanceof Error && isToolActivityObservation((error as Error & { toolActivity?: unknown }).toolActivity)) {
        Object.defineProperty(failure, "toolActivity", {
          value: toolActivityFor(request, allowedTools, { output: "", toolActivity: (error as Error & { toolActivity: ToolActivityObservation }).toolActivity }, true),
          enumerable: false,
        });
      }
      throw failure;
    }

    const normalized = typeof raw === "string" ? { output: raw } : raw;
    if (typeof normalized.output !== "string") {
      throw errorFor("OUTPUT_CONTRACT_INVALID", "Claude adapter returned no text output", request, request.authority.model_id_bound, true);
    }
    return resultFrom(
      request,
      normalized.output,
      typeof raw === "string" ? undefined : raw,
      true,
      this.transport !== undefined,
      request.authority.role === "task_executor"
        ? toolActivityFor(request, allowedTools, raw, this.transport === undefined && this.executor === undefined)
        : undefined,
    );
  }
}

/** Create a fresh empty context for Spec, Plan, or Audit calls. */
export function createEmptyRoleContext(prefix = "aegis-role-context-"): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/**
 * Compute the context manifest used in a role working-directory authority.
 * The adapter recomputes this immediately before transport.
 */
export function roleContextManifestDigest(cwd: string): string {
  return manifestFor(realpathSync(cwd));
}

export { IDENTITY as CLAUDE_HARNESS_IDENTITY, CAPABILITIES as CLAUDE_HARNESS_CAPABILITIES };
