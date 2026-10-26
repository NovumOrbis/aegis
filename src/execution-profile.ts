/**
 * Execution Profiles and the per-harness permission mapping (V1 Slice 1).
 *
 * Product Profiles (docs/AEGIS_PRODUCT_TARGET_FREEZE_2026-10-25.md §2):
 *   text_consult  process explicitly supplied material; no tool
 *   review        inspect approved candidate artifacts; no write, no shell
 *   implement     native reads and writes inside the approved workspace
 *   project_check run explicitly approved checks
 *
 * A Profile is derived from what a node is actually granted (its required
 * capabilities at decision time, its tool envelope at dispatch) — never from a
 * prompt. A harness serves a Profile only when this table says its adapter can
 * enforce that grant; everything else is refused, not downgraded. Slice 1 wires
 * Claude Code for all four (its existing worker policy path) and Codex and
 * DeepSeek for text_consult only; their review / implement / project_check
 * enforcement is a later slice and is reported unavailable until then.
 */
import type { AlphaHarnessId, AlphaRole, ToolCapabilityEnvelope } from "./agent-invocation.js";
import type { PlannerCapability } from "./node-capability-authority.js";

export type ExecutionProfile = "text_consult" | "review" | "implement" | "project_check";

export interface HarnessProfileSupport {
  readonly roles: readonly AlphaRole[];
  readonly profiles: readonly ExecutionProfile[];
  /** Whether the adapter can enforce a network grant / a git-operation grant. */
  readonly network: boolean;
  readonly gitOps: boolean;
}

export const HARNESS_PROFILE_SUPPORT: Readonly<Record<AlphaHarnessId, HarnessProfileSupport>> = Object.freeze({
  claude: Object.freeze({
    roles: ["spec_agent", "plan_agent", "task_executor", "audit_judge"] as const,
    profiles: ["text_consult", "review", "implement", "project_check"] as const,
    network: true,
    gitOps: true,
  }),
  codex: Object.freeze({
    roles: ["task_executor"] as const,
    profiles: ["text_consult"] as const,
    network: false,
    gitOps: false,
  }),
  "deepseek-acp": Object.freeze({
    roles: ["task_executor"] as const,
    profiles: ["text_consult"] as const,
    network: false,
    gitOps: false,
  }),
});

/** What a grant asks of a harness, independent of which harness serves it. */
export interface RequestedGrant {
  readonly profile: ExecutionProfile;
  readonly network: boolean;
  readonly gitOps: boolean;
  /** Capabilities no Profile expresses at all (provider, harness, delegated agent). */
  readonly unsupported: readonly string[];
}

const WRITE_TOOLS: ReadonlySet<string> = new Set(["Write", "Edit", "NotebookEdit"]);
const NETWORK_TOOLS: ReadonlySet<string> = new Set(["WebSearch", "WebFetch"]);

/** The grant a node's declared capabilities request (decision time). */
export function grantForRequiredCapabilities(required: readonly PlannerCapability[]): RequestedGrant {
  const has = (capability: PlannerCapability): boolean => required.includes(capability);
  const profile: ExecutionProfile = has("shell")
    ? "project_check"
    : has("fileWrite") ? "implement"
    : has("fileRead") ? "review"
    : "text_consult";
  return {
    profile,
    network: has("network"),
    gitOps: has("gitOps"),
    unsupported: (["provider", "harness", "delegatedAgent"] as const).filter(has),
  };
}

/** The grant a sealed tool envelope carries (dispatch time). */
export function grantForEnvelope(envelope: Pick<ToolCapabilityEnvelope, "allowed_tools" | "network" | "file_write" | "shell" | "git_ops">): RequestedGrant {
  const tools = envelope.allowed_tools;
  const profile: ExecutionProfile = envelope.shell !== false || tools.includes("Bash")
    ? "project_check"
    : envelope.file_write !== false || tools.some((tool) => WRITE_TOOLS.has(tool)) ? "implement"
    : tools.some((tool) => !NETWORK_TOOLS.has(tool)) ? "review"
    : "text_consult";
  return {
    profile,
    network: envelope.network !== false || tools.some((tool) => NETWORK_TOOLS.has(tool)),
    gitOps: envelope.git_ops !== false,
    unsupported: [],
  };
}

export type ProfileAdmission =
  | { readonly ok: true; readonly profile: ExecutionProfile }
  | { readonly ok: false; readonly reason: string };

/** Admit or refuse a requested grant for one harness and role. Never downgrades. */
export function admitHarnessGrant(harness: AlphaHarnessId, role: AlphaRole, grant: RequestedGrant): ProfileAdmission {
  const support = HARNESS_PROFILE_SUPPORT[harness];
  if (!support.roles.includes(role)) {
    return { ok: false, reason: `harness "${harness}" is not enabled for role "${role}"` };
  }
  if (grant.unsupported.length > 0) {
    return { ok: false, reason: `capabilities ${JSON.stringify(grant.unsupported)} are not expressible as an execution profile` };
  }
  if (!support.profiles.includes(grant.profile)) {
    return {
      ok: false,
      reason: `harness "${harness}" is text-only and cannot hold a tool grant: profile "${grant.profile}" is unavailable ` +
        `(supported: ${support.profiles.join(", ")})`,
    };
  }
  if (grant.network && !support.network) {
    return { ok: false, reason: `harness "${harness}" cannot enforce a network grant` };
  }
  if (grant.gitOps && !support.gitOps) {
    return { ok: false, reason: `harness "${harness}" cannot enforce a git-operation grant` };
  }
  return { ok: true, profile: grant.profile };
}
