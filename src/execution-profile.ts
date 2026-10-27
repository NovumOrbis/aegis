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

/**
 * What stands between each harness and each Profile it does not serve yet, and the one
 * qualification fact this build can honestly state: no real-harness qualification exists.
 *
 * "Not served" is a refusal, not a gap to paper over: the reason names the missing
 * enforcement, so a later slice can remove an entry only by supplying it. Nothing here
 * can be set to a real-qualified state; the type has no such value, and a test pins that
 * no entry says otherwise.
 */
export type RealQualification = "pending";

export interface HarnessQualification {
  readonly realQualification: RealQualification;
  readonly blockedProfiles: Readonly<Partial<Record<ExecutionProfile, string>>>;
}

/**
 * How far each native Profile is wired on each harness. "wired_disabled" means the production
 * path exists end to end — PolicyGate admission, the sealed envelope, the adapter's launch
 * configuration and its tool policy — but the Profile is NOT in HARNESS_PROFILE_SUPPORT, so every
 * dispatch is refused until a source change enables it after a real run has verified the items
 * listed in `unverified`. Enabling is deliberately a compile-time edit (no runtime switch).
 */
export type ProfileWiring = "wired_disabled" | "not_wired";

export interface ProfileWiringRecord {
  readonly state: ProfileWiring;
  /** What the configuration is built from. */
  readonly basis: string;
  /** What only a real run can establish; the Profile stays disabled until each is verified. */
  readonly unverified: readonly string[];
}

const CODEX_BASIS =
  "Codex official permission profiles (default_permissions + [permissions.<name>], reads confined with \":root\" = \"deny\"), " +
  "an enforced per-profile model catalog, no --sandbox flag, and a refusal when a project .codex config could override the profile";
const CODEX_UNVERIFIED = [
  "that the installed Codex version honours the profile (permission profiles are documented as beta)",
  "that reads outside the workspace are actually denied and writes outside it are actually denied",
  "that no project, managed or system config layer sets sandbox_mode, which silently reverts Codex to the legacy sandbox",
  "that apply_patch/shell tool availability follows the enforced model catalog entry",
];
const DSH_BASIS =
  "the pinned dsh-v0.2.1-rc.3 acp profile (base + acp-app) with an Aegis overlay that disables every model-visible tool row the Profile does not allow, " +
  "literal sandbox and approval rows, and a client-side ACP tool policy; composed with --from-default-profile and a private DSH_HOME";
const DSH_UNVERIFIED = [
  "that the composed tree (dsh --dump-config) matches the expected rows on a real install",
  "that disabling each tool row boots cleanly and removes its tool from the model's catalog",
  "that dsh routes edits and reads through ACP permission requests carrying a tool kind and workspace locations",
  "rc.3 documents that reads and network access are not confined by its sandbox, so a Review/Implement read scope is not enforced",
];

export const NATIVE_PROFILE_WIRING: Readonly<Record<AlphaHarnessId, Readonly<Partial<Record<ExecutionProfile, ProfileWiringRecord>>>>> = Object.freeze({
  claude: Object.freeze({}),
  codex: Object.freeze({
    review: Object.freeze({ state: "wired_disabled" as const, basis: CODEX_BASIS, unverified: CODEX_UNVERIFIED }),
    implement: Object.freeze({ state: "wired_disabled" as const, basis: CODEX_BASIS, unverified: CODEX_UNVERIFIED }),
    project_check: Object.freeze({ state: "not_wired" as const, basis: "project checks are run by Aegis from the approved plan, not by a Codex tool", unverified: [] }),
  }),
  "deepseek-acp": Object.freeze({
    // text_consult is released (deepseek-acp-config.ts: qualification "real" for that one Profile) and is not listed here.
    review: Object.freeze({ state: "wired_disabled" as const, basis: DSH_BASIS, unverified: DSH_UNVERIFIED }),
    implement: Object.freeze({ state: "wired_disabled" as const, basis: DSH_BASIS, unverified: DSH_UNVERIFIED }),
    project_check: Object.freeze({ state: "not_wired" as const, basis: "project checks are run by Aegis from the approved plan, not by a DeepSeek tool", unverified: [] }),
  }),
});

function blockReason(harness: AlphaHarnessId, profile: ExecutionProfile): string | undefined {
  const wiring = NATIVE_PROFILE_WIRING[harness][profile];
  if (wiring === undefined) return undefined;
  if (wiring.state === "not_wired") return wiring.basis;
  return `wired but disabled until a real run verifies it (built from ${wiring.basis}; unverified: ${wiring.unverified.join("; ")})`;
}

const blocked = (harness: AlphaHarnessId, profiles: readonly ExecutionProfile[]): Readonly<Partial<Record<ExecutionProfile, string>>> =>
  Object.freeze(Object.fromEntries(profiles.map((p) => [p, blockReason(harness, p)!])));

export const HARNESS_QUALIFICATION: Readonly<Record<AlphaHarnessId, HarnessQualification>> = Object.freeze({
  claude: Object.freeze({ realQualification: "pending" as const, blockedProfiles: Object.freeze({}) }),
  codex: Object.freeze({ realQualification: "pending" as const, blockedProfiles: blocked("codex", ["review", "implement", "project_check"]) }),
  "deepseek-acp": Object.freeze({
    realQualification: "pending" as const,
    blockedProfiles: blocked("deepseek-acp", ["review", "implement", "project_check"]),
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
        `(supported: ${support.profiles.join(", ")})` +
        (HARNESS_QUALIFICATION[harness].blockedProfiles[grant.profile] !== undefined
          ? `; ${HARNESS_QUALIFICATION[harness].blockedProfiles[grant.profile]}`
          : ""),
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
