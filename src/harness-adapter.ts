/**
 * The sole Public Alpha production dispatch boundary.
 *
 * The registry is intentionally closed: provider metadata and legacy harness
 * helpers cannot add entries. It enables the Claude Code adapter for every
 * role and the Codex CLI and DeepSeek ACP adapters for the worker role only,
 * in text-only mode. Role and Profile support per harness is the table in
 * execution-profile.ts; a grant a harness cannot enforce is refused, never
 * downgraded.
 */

import {
  AgentInvocationError,
  CLAUDE_ADAPTER_ID,
  CLAUDE_HARNESS_ID,
  CODEX_ADAPTER_ID,
  CODEX_HARNESS_ID,
  DEEPSEEK_ADAPTER_ID,
  DEEPSEEK_HARNESS_ID,
  reserveInvocationCall,
  validateWorkerAuthorityAgainstPlan,
  validateAgentInvocation,
  type AgentInvocation,
  type AgentInvocationResult,
  type AlphaRole,
  type WorkerDispatchAuthority,
} from "./agent-invocation.js";
import { ClaudeCodeAdapter } from "./claude-code-adapter.js";
import { CodexCliAdapter } from "./codex-cli-adapter.js";
import { DeepseekAcpAdapter } from "./deepseek-acp-adapter.js";
import { admitHarnessGrant, grantForEnvelope } from "./execution-profile.js";
import { delegationTargetsFor, type DelegationGrant } from "./delegation-grant.js";
import type { HarnessInvokeOptions } from "./harness-invoke-options.js";
import { loadAuthoritativeWorkerSource } from "./worker-authority-source.js";

export type HarnessIdentity =
  | {
      readonly harness_id: typeof CLAUDE_HARNESS_ID;
      readonly display_label: "Claude Code";
      readonly product_family: "claude-code";
      readonly adapter_id: typeof CLAUDE_ADAPTER_ID;
    }
  | {
      readonly harness_id: typeof CODEX_HARNESS_ID;
      readonly display_label: "Codex CLI";
      readonly product_family: "codex-cli";
      readonly adapter_id: typeof CODEX_ADAPTER_ID;
    }
  | {
      readonly harness_id: typeof DEEPSEEK_HARNESS_ID;
      readonly display_label: "DeepSeek Harness";
      readonly product_family: "deepseek-acp";
      readonly adapter_id: typeof DEEPSEEK_ADAPTER_ID;
    };

export type HarnessCapabilities =
  | {
      readonly harness_id: typeof CLAUDE_HARNESS_ID;
      readonly adapter_id: typeof CLAUDE_ADAPTER_ID;
      readonly supported_roles: readonly ["spec_agent", "plan_agent", "task_executor", "audit_judge"];
      readonly enabled: true;
      readonly supports_no_tool_profile: true;
      readonly supports_worker_node_policy: true;
      readonly supports_provider_reported_model_id: false;
    }
  | {
      readonly harness_id: typeof CODEX_HARNESS_ID;
      readonly adapter_id: typeof CODEX_ADAPTER_ID;
      /** Worker only; Planner, Spec and Audit Judge stay on Claude Code. */
      readonly supported_roles: readonly ["task_executor"];
      readonly enabled: true;
      /** Text-only: the adapter refuses any envelope that grants a tool. */
      readonly supports_no_tool_profile: true;
      readonly supports_worker_node_policy: false;
      readonly supports_provider_reported_model_id: false;
    }
  | {
      readonly harness_id: typeof DEEPSEEK_HARNESS_ID;
      readonly adapter_id: typeof DEEPSEEK_ADAPTER_ID;
      /** Worker only; Planner, Spec and Audit Judge stay on Claude Code. */
      readonly supported_roles: readonly ["task_executor"];
      readonly enabled: true;
      /** Text-only: the adapter refuses any envelope that grants a tool. */
      readonly supports_no_tool_profile: true;
      readonly supports_worker_node_policy: false;
      readonly supports_provider_reported_model_id: false;
    };

export interface HarnessAdapter {
  readonly identity: HarnessIdentity;
  readonly capabilities: HarnessCapabilities;
  invoke(request: AgentInvocation, workerAuthority?: WorkerDispatchAuthority, options?: HarnessInvokeOptions): Promise<AgentInvocationResult>;
}

const CLAUDE_CAPABILITIES = Object.freeze({
  harness_id: "claude",
  adapter_id: CLAUDE_ADAPTER_ID,
  supported_roles: ["spec_agent", "plan_agent", "task_executor", "audit_judge"] as const,
  enabled: true,
  supports_no_tool_profile: true,
  supports_worker_node_policy: true,
  supports_provider_reported_model_id: false,
} as const);

const CLAUDE_IDENTITY = Object.freeze({
  harness_id: "claude",
  display_label: "Claude Code",
  product_family: "claude-code",
  adapter_id: CLAUDE_ADAPTER_ID,
} as const);

function adapterUnavailable(request: AgentInvocation, message: string): AgentInvocationError {
  return new AgentInvocationError(
    "NO_APPROVED_RUNTIME",
    message,
    request.authority.invocation_call_id,
    request.authority.role,
    request.authority.harness_id_bound,
    request.authority.model_id_bound,
    null,
    false,
  );
}

/**
 * Exact Alpha dispatch registry. The optional constructor seams can replace the
 * Claude or Codex implementation for deterministic tests, but they cannot add a
 * further enabled harness or alter a persisted harness identity.
 */
export class HarnessAdapterRegistry {
  private readonly claudeAdapter: HarnessAdapter;
  private readonly codexAdapter: HarnessAdapter;
  private readonly deepseekAdapter: HarnessAdapter;

  constructor(options: {
    readonly claudeAdapter?: HarnessAdapter;
    readonly codexAdapter?: HarnessAdapter;
    readonly deepseekAdapter?: HarnessAdapter;
  } = {}) {
    const candidate = options.claudeAdapter ?? new ClaudeCodeAdapter();
    if (candidate.identity.harness_id !== CLAUDE_HARNESS_ID ||
        candidate.identity.adapter_id !== CLAUDE_ADAPTER_ID ||
        candidate.capabilities.harness_id !== CLAUDE_HARNESS_ID ||
        candidate.capabilities.adapter_id !== CLAUDE_ADAPTER_ID ||
        candidate.capabilities.enabled !== true) {
      throw new Error("harness-adapter: custom adapter must be the enabled Claude Code adapter identity");
    }
    const codex = options.codexAdapter ?? new CodexCliAdapter();
    if (codex.identity.harness_id !== CODEX_HARNESS_ID ||
        codex.identity.adapter_id !== CODEX_ADAPTER_ID ||
        codex.capabilities.harness_id !== CODEX_HARNESS_ID ||
        codex.capabilities.adapter_id !== CODEX_ADAPTER_ID ||
        codex.capabilities.enabled !== true ||
        codex.capabilities.supported_roles.length !== 1 ||
        codex.capabilities.supported_roles[0] !== "task_executor") {
      throw new Error("harness-adapter: custom adapter must be the worker-only Codex CLI adapter identity");
    }
    const deepseek = options.deepseekAdapter ?? new DeepseekAcpAdapter();
    if (deepseek.identity.harness_id !== DEEPSEEK_HARNESS_ID ||
        deepseek.identity.adapter_id !== DEEPSEEK_ADAPTER_ID ||
        deepseek.capabilities.harness_id !== DEEPSEEK_HARNESS_ID ||
        deepseek.capabilities.adapter_id !== DEEPSEEK_ADAPTER_ID ||
        deepseek.capabilities.enabled !== true ||
        deepseek.capabilities.supported_roles.length !== 1 ||
        deepseek.capabilities.supported_roles[0] !== "task_executor") {
      throw new Error("harness-adapter: custom adapter must be the worker-only DeepSeek ACP adapter identity");
    }
    this.claudeAdapter = candidate;
    this.codexAdapter = codex;
    this.deepseekAdapter = deepseek;
  }

  enabled_harness_ids(): readonly ["claude", "codex", "deepseek-acp"] {
    return ["claude", "codex", "deepseek-acp"] as const;
  }

  /** Camel-case alias for local TypeScript callers; the serialized IDs are unchanged. */
  enabledHarnessIds(): readonly ["claude", "codex", "deepseek-acp"] {
    return this.enabled_harness_ids();
  }

  get(harnessId: string): HarnessAdapter | null {
    if (harnessId === CLAUDE_HARNESS_ID) return this.claudeAdapter;
    if (harnessId === CODEX_HARNESS_ID) return this.codexAdapter;
    if (harnessId === DEEPSEEK_HARNESS_ID) return this.deepseekAdapter;
    return null;
  }

  async invoke(
    request: AgentInvocation,
    workerAuthority?: WorkerDispatchAuthority,
    options?: HarnessInvokeOptions,
  ): Promise<AgentInvocationResult> {
    const validation = validateAgentInvocation(request);
    if (!validation.ok) {
      throw new AgentInvocationError(
        validation.code,
        validation.reason,
        request?.authority?.invocation_call_id,
        request?.authority?.role,
        request?.authority?.harness_id_bound,
        request?.authority?.model_id_bound,
      );
    }

    let adapterWorkerAuthority: WorkerDispatchAuthority | undefined;
    if (request.authority.role === "task_executor") {
      if (workerAuthority === undefined ||
          workerAuthority.runId !== request.authority.run_id ||
          workerAuthority.projectContext.name !== request.authority.project_identity.name ||
          workerAuthority.projectContext.projectIdentity.canonicalRoot !== request.authority.project_identity.canonical_root) {
        throw new AgentInvocationError(
          "AUTHORITY_MISMATCH",
          "worker dispatch has no project-bound persisted authority source",
          request.authority.invocation_call_id,
          request.authority.role,
          request.authority.harness_id_bound,
          request.authority.model_id_bound,
        );
      }
      const source = loadAuthoritativeWorkerSource(
        workerAuthority,
        request.authority.execution_id,
      );
      if (!source.ok) {
        throw new AgentInvocationError(
          "AUTHORITY_MISMATCH",
          `worker persisted authority refused (${source.code}): ${source.reason}`,
          request.authority.invocation_call_id,
          request.authority.role,
          request.authority.harness_id_bound,
          request.authority.model_id_bound,
        );
      }
      const workerValidation = validateWorkerAuthorityAgainstPlan(
        request.authority.source_binding,
        request.authority.tool_capability_envelope,
        source.source.plan,
        source.source.decision,
      );
      if (!workerValidation.ok) {
        throw new AgentInvocationError(
          workerValidation.code,
          workerValidation.reason,
          request.authority.invocation_call_id,
          request.authority.role,
          request.authority.harness_id_bound,
          request.authority.model_id_bound,
        );
      }
      adapterWorkerAuthority = workerAuthority;
      if (options?.delegation !== undefined) {
        // The delegation surface is a grant: it is offered only to a graph-node parent
        // (never to a delegated child, which makes depth > 1 unreachable) whose
        // approved decision names this node and this invocation.
        const binding = request.authority.source_binding;
        const grant = (source.source.decision as { delegation?: DelegationGrant } | undefined)?.delegation;
        if (binding.kind !== "node_policy" ||
            delegationTargetsFor(grant, binding.node_id).length === 0 ||
            options.delegation.parentInvocationCallId !== request.authority.invocation_call_id) {
          throw new AgentInvocationError(
            "TOOL_ENVELOPE_MISMATCH",
            "a delegation surface was offered to an invocation the approved decision does not let delegate",
            request.authority.invocation_call_id,
            request.authority.role,
            request.authority.harness_id_bound,
            request.authority.model_id_bound,
          );
        }
      }
    } else if (options?.delegation !== undefined) {
      throw new AgentInvocationError(
        "TOOL_ENVELOPE_MISMATCH",
        "only a worker invocation can be offered a delegation surface",
        request.authority.invocation_call_id,
        request.authority.role,
        request.authority.harness_id_bound,
        request.authority.model_id_bound,
      );
    }

    const adapter = this.get(request.authority.harness_id_bound);
    if (adapter === null) {
      throw adapterUnavailable(request, `assigned harness "${request.authority.harness_id_bound}" is not enabled in Alpha`);
    }
    if (!(adapter.capabilities.supported_roles as readonly AlphaRole[]).includes(request.authority.role)) {
      throw adapterUnavailable(request, `harness "${request.authority.harness_id_bound}" is not enabled for role "${request.authority.role}"`);
    }
    // Permission mapping: the sealed envelope must be a grant this harness can
    // enforce. Refused before a call is reserved, so nothing is attempted.
    const admission = admitHarnessGrant(
      request.authority.harness_id_bound,
      request.authority.role,
      grantForEnvelope(request.authority.tool_capability_envelope),
    );
    if (!admission.ok) {
      throw new AgentInvocationError(
        "TOOL_ENVELOPE_MISMATCH",
        `harness "${request.authority.harness_id_bound}" refuses the granted profile: ${admission.reason}`,
        request.authority.invocation_call_id,
        request.authority.role,
        request.authority.harness_id_bound,
        request.authority.model_id_bound,
      );
    }

    // Reserve before crossing the transport boundary. A failed call is still a
    // real attempted call and cannot be silently retried or substituted.
    reserveInvocationCall(request.authority);

    let result: AgentInvocationResult;
    try {
      result = await adapter.invoke(request, adapterWorkerAuthority, options);
    } catch (error) {
      if (error instanceof AgentInvocationError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new AgentInvocationError(
        classifyTransportError(message),
        message,
        request.authority.invocation_call_id,
        request.authority.role,
        request.authority.harness_id_bound,
        request.authority.model_id_bound,
        null,
        false,
      );
    }

    if (result.invocation_call_id !== request.authority.invocation_call_id ||
        result.role !== request.authority.role ||
        result.harness_id_bound !== request.authority.harness_id_bound ||
        result.model_id_bound !== request.authority.model_id_bound ||
        result.model_id_attempted !== request.authority.model_id_bound ||
        result.invocation_profile_id !== request.authority.invocation_profile_id ||
        result.harness_adapter_id !== adapter.identity.adapter_id) {
      throw new AgentInvocationError(
        "AUTHORITY_MISMATCH",
        "adapter returned provenance that does not match the bound authority",
        request.authority.invocation_call_id,
        request.authority.role,
        request.authority.harness_id_bound,
        request.authority.model_id_bound,
        result.model_id_invoked,
        result.executor_identity_verified,
      );
    }
    if (result.model_id_invoked !== null && result.model_id_invoked !== request.authority.model_id_bound) {
      throw new AgentInvocationError(
        "MODEL_ID_MISMATCH",
        "adapter reported an invoked model different from the bound model",
        request.authority.invocation_call_id,
        request.authority.role,
        request.authority.harness_id_bound,
        request.authority.model_id_bound,
        result.model_id_invoked,
        result.executor_identity_verified,
      );
    }
    return result;
  }
}

function classifyTransportError(message: string):
  | "HARNESS_TIMEOUT"
  | "HARNESS_UNAUTHORIZED"
  | "HARNESS_NETWORK_ERROR"
  | "HARNESS_PROVIDER_ERROR"
  | "HARNESS_INVOCATION_FAILED" {
  const normalized = message.toLowerCase();
  if (normalized.includes("timeout") || normalized.includes("timed out")) return "HARNESS_TIMEOUT";
  if (normalized.includes("401") || normalized.includes("403") || normalized.includes("unauthorized") || normalized.includes("forbidden")) return "HARNESS_UNAUTHORIZED";
  if (normalized.includes("network") || normalized.includes("fetch failed") || normalized.includes("connection") || normalized.includes("dns") || normalized.includes("tls")) return "HARNESS_NETWORK_ERROR";
  if (normalized.includes("provider") || normalized.includes("api")) return "HARNESS_PROVIDER_ERROR";
  return "HARNESS_INVOCATION_FAILED";
}

export const ALPHA_HARNESS_ADAPTER_REGISTRY = new HarnessAdapterRegistry();
export const HARNESS_ADAPTER_REGISTRY = ALPHA_HARNESS_ADAPTER_REGISTRY;

export function getAlphaHarnessAdapterRegistry(): HarnessAdapterRegistry {
  return ALPHA_HARNESS_ADAPTER_REGISTRY;
}

export function enabledAlphaHarnessIds(): readonly ["claude", "codex", "deepseek-acp"] {
  return ALPHA_HARNESS_ADAPTER_REGISTRY.enabled_harness_ids();
}

export async function invokeAgent(request: AgentInvocation): Promise<AgentInvocationResult> {
  return ALPHA_HARNESS_ADAPTER_REGISTRY.invoke(request);
}

export function isHarnessRoleSupported(role: AlphaRole): boolean {
  return CLAUDE_CAPABILITIES.supported_roles.includes(role as Exclude<AlphaRole, "task_reviewer">);
}

export { CLAUDE_CAPABILITIES, CLAUDE_IDENTITY };
