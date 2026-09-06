/**
 * The sole Public Alpha production dispatch boundary.
 *
 * The registry is intentionally closed: provider metadata and legacy harness
 * helpers cannot add entries. Alpha enables exactly the Claude Code adapter.
 */

import {
  AgentInvocationError,
  CLAUDE_ADAPTER_ID,
  CLAUDE_HARNESS_ID,
  reserveInvocationCall,
  validateWorkerAuthorityAgainstPlan,
  validateAgentInvocation,
  type AgentInvocation,
  type AgentInvocationResult,
  type AlphaRole,
  type WorkerDispatchAuthority,
} from "./agent-invocation.js";
import { ClaudeCodeAdapter } from "./claude-code-adapter.js";
import { loadAuthoritativeWorkerSource } from "./worker-authority-source.js";

export interface HarnessIdentity {
  readonly harness_id: "claude";
  readonly display_label: "Claude Code";
  readonly product_family: "claude-code";
  readonly adapter_id: typeof CLAUDE_ADAPTER_ID;
}

export interface HarnessCapabilities {
  readonly harness_id: "claude";
  readonly adapter_id: typeof CLAUDE_ADAPTER_ID;
  readonly supported_roles: readonly ["spec_agent", "plan_agent", "task_executor", "audit_judge"];
  readonly enabled: true;
  readonly supports_no_tool_profile: true;
  readonly supports_worker_node_policy: true;
  readonly supports_provider_reported_model_id: false;
}

export interface HarnessAdapter {
  readonly identity: HarnessIdentity;
  readonly capabilities: HarnessCapabilities;
  invoke(request: AgentInvocation, workerAuthority?: WorkerDispatchAuthority): Promise<AgentInvocationResult>;
}

const CLAUDE_CAPABILITIES: HarnessCapabilities = Object.freeze({
  harness_id: "claude",
  adapter_id: CLAUDE_ADAPTER_ID,
  supported_roles: ["spec_agent", "plan_agent", "task_executor", "audit_judge"] as const,
  enabled: true,
  supports_no_tool_profile: true,
  supports_worker_node_policy: true,
  supports_provider_reported_model_id: false,
});

const CLAUDE_IDENTITY: HarnessIdentity = Object.freeze({
  harness_id: "claude",
  display_label: "Claude Code",
  product_family: "claude-code",
  adapter_id: CLAUDE_ADAPTER_ID,
});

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
 * Exact Alpha dispatch registry. The optional constructor seam can replace the
 * Claude implementation for deterministic tests, but it cannot add a second
 * enabled harness or alter the persisted harness identity.
 */
export class HarnessAdapterRegistry {
  private readonly claudeAdapter: HarnessAdapter;

  constructor(options: { readonly claudeAdapter?: HarnessAdapter } = {}) {
    const candidate = options.claudeAdapter ?? new ClaudeCodeAdapter();
    if (candidate.identity.harness_id !== CLAUDE_HARNESS_ID ||
        candidate.identity.adapter_id !== CLAUDE_ADAPTER_ID ||
        candidate.capabilities.harness_id !== CLAUDE_HARNESS_ID ||
        candidate.capabilities.adapter_id !== CLAUDE_ADAPTER_ID ||
        candidate.capabilities.enabled !== true) {
      throw new Error("harness-adapter: custom adapter must be the enabled Claude Code adapter identity");
    }
    this.claudeAdapter = candidate;
  }

  enabled_harness_ids(): readonly ["claude"] {
    return ["claude"] as const;
  }

  /** Camel-case alias for local TypeScript callers; the serialized ID stays `claude`. */
  enabledHarnessIds(): readonly ["claude"] {
    return this.enabled_harness_ids();
  }

  get(harnessId: string): HarnessAdapter | null {
    return harnessId === CLAUDE_HARNESS_ID ? this.claudeAdapter : null;
  }

  async invoke(
    request: AgentInvocation,
    workerAuthority?: WorkerDispatchAuthority,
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
    }

    const adapter = this.get(request.authority.harness_id_bound);
    if (adapter === null) {
      throw adapterUnavailable(request, `assigned harness "${request.authority.harness_id_bound}" is not enabled in Alpha`);
    }

    // Reserve before crossing the transport boundary. A failed call is still a
    // real attempted call and cannot be silently retried or substituted.
    reserveInvocationCall(request.authority);

    let result: AgentInvocationResult;
    try {
      result = await adapter.invoke(request, adapterWorkerAuthority);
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
        result.harness_adapter_id !== CLAUDE_ADAPTER_ID) {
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

export function enabledAlphaHarnessIds(): readonly ["claude"] {
  return ALPHA_HARNESS_ADAPTER_REGISTRY.enabled_harness_ids();
}

export async function invokeAgent(request: AgentInvocation): Promise<AgentInvocationResult> {
  return ALPHA_HARNESS_ADAPTER_REGISTRY.invoke(request);
}

export function isHarnessRoleSupported(role: AlphaRole): boolean {
  return CLAUDE_CAPABILITIES.supported_roles.includes(role as Exclude<AlphaRole, "task_reviewer">);
}

export { CLAUDE_CAPABILITIES, CLAUDE_IDENTITY };
