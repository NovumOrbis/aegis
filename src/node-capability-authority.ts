/**
 * Canonical worker node capability authority.
 *
 * The planner, PolicyGate, bridge, and feasibility check must all consult the
 * same node-type profile.  The profile intentionally records both the static
 * Claude tool candidates and the node-type capability mask used by PolicyGate;
 * neither planner declarations nor hints are authority.
 *
 * Public Alpha decisions: PUBLIC_ALPHA_NO_GENERIC_SHELL and
 * PUBLIC_ALPHA_DELIVER_READ_ONLY. No governed Claude worker role receives
 * generic Bash or the shell capability, and delivery workers have no task-file
 * mutation or Git capability. The entries remain in the planner vocabulary so
 * explicit forbidden requirements fail feasibility rather than being dropped.
 */

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return value;
}

export const GOVERNED_NODE_TYPES = deepFreeze([
  "research",
  "implement",
  "review",
  "test",
  "deliver",
] as const);

export type GovernedNodeType = typeof GOVERNED_NODE_TYPES[number];

/** Capability flags that PolicyGate can grant or mask for a worker node. */
export const POLICY_CAPABILITIES = deepFreeze([
  "fileWrite",
  "shell",
  "network",
  "gitOps",
] as const);

export type PolicyCapability = typeof POLICY_CAPABILITIES[number];

/** Machine-readable effects a planner node may require. */
export const PLANNER_CAPABILITIES = deepFreeze([
  "fileRead",
  "fileWrite",
  "shell",
  "network",
  "gitOps",
  "provider",
  "harness",
  "delegatedAgent",
] as const);

export type PlannerCapability = typeof PLANNER_CAPABILITIES[number];

/**
 * Tools which can introduce authority if they are acquired indirectly.  They
 * are explicitly denied on the Claude CLI path and are never static worker
 * grants.  Keeping them here makes the delegation boundary inspectable by all
 * invocation paths.
 */
export const DELEGATION_SURFACE_TOOLS = deepFreeze([
  "Task",
  "Agent",
  "ToolSearch",
] as const);

/** Every capability/delegation tool that the CLI must explicitly deny when absent. */
export const CLAUDE_EXPLICIT_DENIAL_TOOLS = deepFreeze([
  "Write",
  "Edit",
  "NotebookEdit",
  "Bash",
  "WebSearch",
  "WebFetch",
  ...DELEGATION_SURFACE_TOOLS,
] as const);

/**
 * I-03: Claude Code built-in tools that read local files. The Spec, Plan and
 * Audit Judge roles are no-tool roles, but "not granted" is not "denied": the
 * CLI keeps its default built-in read tools unless told otherwise. These are
 * named as explicit denials for those three roles. A deny list is, by nature,
 * only as complete as the names it knows for a given CLI version; removing
 * every built-in tool (`--tools ""`) is the stronger control and is available
 * behind AEGIS_ROLE_NO_BUILTIN_TOOLS=1 until it is verified on a real CLI
 * together with structured output.
 */
export const CLAUDE_READ_ONLY_BUILTIN_TOOLS = deepFreeze([
  "Read",
  "Grep",
  "Glob",
  "LS",
  "NotebookRead",
] as const);

export interface NodeCapabilityProfile {
  /** Static candidate tools before the per-decision PolicyGate filter. */
  readonly staticTools: readonly string[];
  /** Node-type PolicyGate mask, before policy-file/history tightening. */
  readonly policyCapabilities: readonly PolicyCapability[];
}

/**
 * One source of truth for node-type tool candidates and PolicyGate masks.
 *
 * `Bash` is absent from every Public Alpha worker profile.  The U026
 * transitive closure in
 * policy-decision-guard.ts remains defense-in-depth for explicit lower-level
 * policy tests and future capability re-audits.
 */
export const NODE_TYPE_CAPABILITY_PROFILES = deepFreeze({
  research: {
    staticTools: ["WebSearch", "Read"],
    policyCapabilities: ["network"],
  },
  implement: {
    staticTools: ["Read", "Write", "Edit"],
    policyCapabilities: ["fileWrite"],
  },
  review: {
    staticTools: ["Read", "WebSearch"],
    policyCapabilities: ["network"],
  },
  test: {
    staticTools: ["Read"],
    policyCapabilities: [],
  },
  deliver: {
    // Public Alpha delivery is inspection-only. Packaging and Git mutation are
    // deliberately outside the worker role and have no compatibility escape.
    staticTools: ["Read"],
    policyCapabilities: [],
  },
} as const satisfies Record<GovernedNodeType, NodeCapabilityProfile>);

export function isGovernedNodeType(value: unknown): value is GovernedNodeType {
  return typeof value === "string" && (GOVERNED_NODE_TYPES as readonly string[]).includes(value);
}

export function isPlannerCapability(value: unknown): value is PlannerCapability {
  return typeof value === "string" && (PLANNER_CAPABILITIES as readonly string[]).includes(value);
}

/** Return a defensive copy so callers cannot mutate the canonical profile. */
export function staticToolsForNodeType(nodeType: string): string[] {
  if (!isGovernedNodeType(nodeType)) return [];
  return [...NODE_TYPE_CAPABILITY_PROFILES[nodeType].staticTools];
}

export function policyCapabilitiesForNodeType(nodeType: string): readonly PolicyCapability[] {
  if (!isGovernedNodeType(nodeType)) return [];
  return NODE_TYPE_CAPABILITY_PROFILES[nodeType].policyCapabilities;
}

export interface WorkerToolCapabilityEnvelopeView {
  readonly allowed_tools: unknown;
  readonly network: unknown;
  readonly file_write: unknown;
  readonly shell: unknown;
  readonly git_ops: unknown;
}

/** Effective PolicyGate grants carried with a task-executor source binding. */
export interface WorkerPolicyCapabilityBinding {
  readonly allowFileWrite: boolean;
  readonly allowShell: boolean;
  readonly allowNetwork: boolean;
  readonly allowGitOps: boolean;
}

export type WorkerToolCapabilityValidation =
  | { readonly valid: true }
  | { readonly valid: false; readonly reason: string };

function invalidWorkerToolCapability(reason: string): WorkerToolCapabilityValidation {
  return { valid: false, reason };
}

function policyCapabilityForTool(tool: string): PolicyCapability | null {
  if (tool === "Write" || tool === "Edit" || tool === "NotebookEdit") return "fileWrite";
  if (tool === "WebSearch" || tool === "WebFetch") return "network";
  if (tool === "Bash") return "shell";
  return null;
}

/**
 * Validate the effective tool/effect envelope for a task-executor authority.
 *
 * This is intentionally a subset check: a caller may request a narrower
 * envelope, but no caller-supplied artifact may introduce a tool or effect
 * outside the canonical node profile.  The function accepts unknown values so
 * the authority boundary remains defensive even when called on deserialized
 * data.  It never sanitizes an invalid envelope into a valid one.
 */
export function validateWorkerToolCapabilityEnvelope(
  nodeType: unknown,
  requiredCapabilities: unknown,
  envelope: unknown,
  policyGrants: unknown,
): WorkerToolCapabilityValidation {
  if (!isGovernedNodeType(nodeType)) {
    return invalidWorkerToolCapability(
      `node type "${String(nodeType)}" has no canonical Public Pre-Alpha worker profile`,
    );
  }
  if (!Array.isArray(requiredCapabilities)) {
    return invalidWorkerToolCapability("required_capabilities must be an array");
  }
  const required = requiredCapabilities as unknown[];
  const requiredSeen = new Set<string>();
  for (const rawCapability of required) {
    if (!isPlannerCapability(rawCapability)) {
      return invalidWorkerToolCapability("required_capabilities contains an unsupported capability");
    }
    if (requiredSeen.has(rawCapability)) {
      return invalidWorkerToolCapability(
        `required_capabilities contains duplicate capability "${rawCapability}"`,
      );
    }
    requiredSeen.add(rawCapability);
  }
  const requiredHas = (capability: PlannerCapability): boolean => requiredSeen.has(capability);

  if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)) {
    return invalidWorkerToolCapability("worker tool-capability envelope is not an object");
  }
  const candidate = envelope as unknown as WorkerToolCapabilityEnvelopeView;
  if (!Array.isArray(candidate.allowed_tools) ||
      !candidate.allowed_tools.every((tool) => typeof tool === "string")) {
    return invalidWorkerToolCapability("worker allowed_tools must be an array of strings");
  }
  const allowedTools = candidate.allowed_tools as string[];
  const allowedSeen = new Set<string>();
  const canonicalTools = new Set(staticToolsForNodeType(nodeType));
  for (const tool of allowedTools) {
    if (allowedSeen.has(tool)) {
      return invalidWorkerToolCapability(`worker allowed_tools contains duplicate tool "${tool}"`);
    }
    allowedSeen.add(tool);
    // Explicitly retain the Public Alpha shell decision even if a future
    // profile accidentally lists Bash: generic Bash is never a worker grant.
    if (tool === "Bash") {
      return invalidWorkerToolCapability("generic Bash is forbidden for Public Pre-Alpha worker authorities");
    }
    if (!canonicalTools.has(tool)) {
      return invalidWorkerToolCapability(
        `tool "${tool}" is not canonical for node type "${nodeType}"`,
      );
    }
  }

  const profileCapabilities = new Set(policyCapabilitiesForNodeType(nodeType));
  if (typeof policyGrants !== "object" || policyGrants === null || Array.isArray(policyGrants)) {
    return invalidWorkerToolCapability("worker policy capability binding is malformed");
  }
  const grants = policyGrants as WorkerPolicyCapabilityBinding;
  for (const field of ["allowFileWrite", "allowShell", "allowNetwork", "allowGitOps"] as const) {
    if (typeof grants[field] !== "boolean") {
      return invalidWorkerToolCapability(`worker policy capability binding field "${field}" is malformed`);
    }
  }
  const grantByCapability: Record<PolicyCapability, boolean> = {
    fileWrite: grants.allowFileWrite,
    shell: grants.allowShell,
    network: grants.allowNetwork,
    gitOps: grants.allowGitOps,
  };
  for (const [capability, granted] of Object.entries(grantByCapability) as Array<[PolicyCapability, boolean]>) {
    if (granted && !profileCapabilities.has(capability)) {
      return invalidWorkerToolCapability(
        `worker policy grants non-canonical capability "${capability}" for node type "${nodeType}"`,
      );
    }
    if (granted && !requiredHas(capability)) {
      return invalidWorkerToolCapability(
        `worker policy grant "${capability}" exceeds the approved required_capabilities ceiling`,
      );
    }
  }
  const effects: ReadonlyArray<readonly [keyof WorkerToolCapabilityEnvelopeView, PolicyCapability]> = [
    ["network", "network"],
    ["file_write", "fileWrite"],
    ["shell", "shell"],
    ["git_ops", "gitOps"],
  ];
  for (const [field, capability] of effects) {
    const value = candidate[field];
    if (value !== false && value !== "node_policy") {
      return invalidWorkerToolCapability(`worker ${field} effect is malformed`);
    }
    if (value === "node_policy" && !profileCapabilities.has(capability)) {
      return invalidWorkerToolCapability(
        `worker ${field} effect is not canonical for node type "${nodeType}"`,
      );
    }
    if (value === "node_policy" && !grantByCapability[capability]) {
      return invalidWorkerToolCapability(
        `worker ${field} effect is not permitted by the bound PolicyDecision`,
      );
    }
    if (value === "node_policy" && !requiredHas(capability)) {
      return invalidWorkerToolCapability(
        `worker ${field} effect exceeds the approved required_capabilities ceiling`,
      );
    }
  }

  for (const tool of allowedTools) {
    if (tool === "Read" && !requiredHas("fileRead")) {
      return invalidWorkerToolCapability(
        `tool "Read" exceeds the approved required_capabilities ceiling`,
      );
    }
    const capability = policyCapabilityForTool(tool);
    if (capability === null) continue;
    if (!requiredHas(capability)) {
      return invalidWorkerToolCapability(
        `tool "${tool}" exceeds the approved required_capabilities ceiling`,
      );
    }
    const field: keyof WorkerToolCapabilityEnvelopeView = capability === "fileWrite"
      ? "file_write"
      : capability === "gitOps"
        ? "git_ops"
        : capability;
    if (candidate[field] !== "node_policy") {
      return invalidWorkerToolCapability(
        `tool "${tool}" requires the matching ${String(field)} effect`,
      );
    }
    if (!grantByCapability[capability]) {
      return invalidWorkerToolCapability(
        `tool "${tool}" is not permitted by the bound PolicyDecision`,
      );
    }
  }

  for (const capability of required) {
    switch (capability) {
      case "fileRead":
        if (!allowedSeen.has("Read")) {
          return invalidWorkerToolCapability("required capability \"fileRead\" is absent from allowed_tools");
        }
        break;
      case "fileWrite":
        if (candidate.file_write !== "node_policy" ||
            !grantByCapability.fileWrite ||
            !allowedTools.some((tool) => tool === "Write" || tool === "Edit" || tool === "NotebookEdit")) {
          return invalidWorkerToolCapability("required capability \"fileWrite\" is absent from the worker envelope");
        }
        break;
      case "network":
        if (candidate.network !== "node_policy" ||
            !grantByCapability.network ||
            !allowedTools.some((tool) => tool === "WebSearch" || tool === "WebFetch")) {
          return invalidWorkerToolCapability("required capability \"network\" is absent from the worker envelope");
        }
        break;
      case "shell":
        return invalidWorkerToolCapability("required capability \"shell\" is forbidden for Public Pre-Alpha workers");
      case "gitOps":
        if (candidate.git_ops !== "node_policy" || !grantByCapability.gitOps) {
          return invalidWorkerToolCapability("required capability \"gitOps\" is absent from the worker envelope");
        }
        break;
      case "delegatedAgent":
        return invalidWorkerToolCapability("required capability \"delegatedAgent\" is forbidden for Public Pre-Alpha workers");
      case "provider":
      case "harness":
        // These are decision metadata, not Claude CLI tools/effects. Their
        // availability is checked by the PolicyDecision and adapter boundary.
        break;
    }
  }

  return { valid: true };
}
