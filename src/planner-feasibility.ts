/**
 * Deterministic plan admission against the execution capability envelope.
 *
 * This module treats planner declarations as requirements only.  It derives
 * the available envelope from the same node profile used by PolicyGate and the
 * bridge, then applies the accepted transitive Bash closure.  It never changes
 * a PolicyDecision or grants a capability.
 */

import type { DAGNode, DAGPlan } from "./decomposer.js";
import {
  DELEGATION_SURFACE_TOOLS,
  NODE_TYPE_CAPABILITY_PROFILES,
  PLANNER_CAPABILITIES,
  isGovernedNodeType,
  isPlannerCapability,
  policyCapabilitiesForNodeType,
  staticToolsForNodeType,
  validateWorkerToolCapabilityEnvelope,
  type PlannerCapability,
} from "./node-capability-authority.js";
import { grantsShell } from "./policy-decision-guard.js";
import type { NodePolicy, PolicyDecision } from "./policy-gate.js";

export interface NodeCapabilityEnvelope {
  readonly nodeId: string;
  readonly nodeType: string;
  readonly capabilities: Readonly<Record<PlannerCapability, boolean>>;
  readonly allowedCapabilities: readonly PlannerCapability[];
  readonly allowedTools: readonly string[];
}

export interface CapabilityFeasibilityViolation {
  readonly nodeId: string;
  readonly nodeType: string;
  /** Safe enum value when known; diagnostic sentinel for malformed input. */
  readonly requiredCapability: string;
  readonly allowedCapabilities: readonly PlannerCapability[];
  readonly reason: string;
}

export interface CapabilityFeasibilityResult {
  readonly valid: boolean;
  /** Alias used by callers that frame the result as a feasibility question. */
  readonly feasible: boolean;
  readonly errors: readonly string[];
  readonly violations: readonly CapabilityFeasibilityViolation[];
  readonly nodeEnvelopes: Readonly<Record<string, NodeCapabilityEnvelope>>;
}

const EMPTY_CAPABILITIES: Readonly<Record<PlannerCapability, boolean>> = Object.freeze({
  fileRead: false,
  fileWrite: false,
  shell: false,
  network: false,
  gitOps: false,
  provider: false,
  harness: false,
  delegatedAgent: false,
});

function policyCapability(policy: NodePolicy, capability: "fileWrite" | "shell" | "network" | "gitOps"): boolean {
  switch (capability) {
    case "fileWrite": return policy.allowFileWrite;
    case "shell": return policy.allowShell;
    case "network": return policy.allowNetwork;
    case "gitOps": return policy.allowGitOps;
  }
}

/**
 * Derive the actual worker envelope for one policy decision entry.
 *
 * The `shell` result deliberately uses `grantsShell()` rather than the raw
 * PolicyGate flag: the accepted U026 closure is what determines whether Bash
 * can appear in the CLI tool list.  `gitOps` is a delivery-pipeline authority,
 * not a Claude CLI tool, and therefore comes from the node-type PolicyGate
 * capability mask.
 */
export function capabilityEnvelopeForNode(
  node: Pick<DAGNode, "id" | "type" | "required_capabilities">,
  decision: Pick<PolicyDecision, "nodes">,
): NodeCapabilityEnvelope {
  const policy = decision.nodes[node.id];
  const knownType = isGovernedNodeType(node.type);
  const profile = knownType ? NODE_TYPE_CAPABILITY_PROFILES[node.type] : undefined;
  const staticTools = staticToolsForNodeType(node.type);
  const policyCapabilities = new Set(policyCapabilitiesForNodeType(node.type));
  // An absent field is retained only for legacy callers that never reach a
  // governed admission/execution boundary. Once the graph declares the field,
  // it is a binding ceiling, including for the otherwise-universal Read tool.
  const required = Array.isArray(node.required_capabilities)
    ? new Set(node.required_capabilities)
    : node.required_capabilities === undefined
      ? undefined
      : new Set<PlannerCapability>();
  const requiredAllows = (capability: PlannerCapability): boolean =>
    required === undefined || required.has(capability);

  if (!policy || !profile) {
    return {
      nodeId: node.id,
      nodeType: node.type,
      capabilities: EMPTY_CAPABILITIES,
      allowedCapabilities: [],
      allowedTools: [],
    };
  }

  const toolSet = new Set(staticTools);
  const capabilities: Record<PlannerCapability, boolean> = {
    fileRead: toolSet.has("Read") && requiredAllows("fileRead"),
    fileWrite: policyCapabilities.has("fileWrite") &&
      (toolSet.has("Write") || toolSet.has("Edit") || toolSet.has("NotebookEdit")) &&
      policyCapability(policy, "fileWrite") && requiredAllows("fileWrite"),
    // Bash is only an effective capability when both the static role and the
    // full transitive policy closure permit it.
    shell: policyCapabilities.has("shell") &&
      toolSet.has("Bash") && policyCapability(policy, "shell") && grantsShell(policy) && requiredAllows("shell"),
    network: policyCapabilities.has("network") &&
      (toolSet.has("WebSearch") || toolSet.has("WebFetch")) && policyCapability(policy, "network") && requiredAllows("network"),
    gitOps: policyCapabilities.has("gitOps") && policyCapability(policy, "gitOps") && requiredAllows("gitOps"),
    provider: typeof policy.provider === "string" && policy.provider.length > 0,
    harness: typeof policy.harness === "string" && policy.harness.length > 0,
    // Task/Agent/ToolSearch are never in a static profile and are explicitly
    // denied by every Claude invocation path.  This is intentionally constant.
    delegatedAgent: false,
  };

  const allowedCapabilities = PLANNER_CAPABILITIES.filter(capability => capabilities[capability]);
  const allowedTools = staticTools.filter(tool => {
    // The declared ceiling binds Read too (see `required` above): a node that
    // declares no fileRead is offered no Read tool.
    if (tool === "Read" && !capabilities.fileRead) return false;
    if ((tool === "Write" || tool === "Edit" || tool === "NotebookEdit") && !capabilities.fileWrite) return false;
    if (tool === "Bash" && !capabilities.shell) return false;
    if ((tool === "WebSearch" || tool === "WebFetch") && !capabilities.network) return false;
    return true;
  });

  return {
    nodeId: node.id,
    nodeType: node.type,
    capabilities,
    allowedCapabilities,
    allowedTools,
  };
}

function missingRequirementViolation(
  node: DAGNode,
  allowedCapabilities: readonly PlannerCapability[],
  requiredCapability: string,
  reason: string,
): CapabilityFeasibilityViolation {
  return {
    nodeId: node.id,
    nodeType: node.type,
    requiredCapability,
    allowedCapabilities,
    reason,
  };
}

function unavailableViolation(
  node: DAGNode,
  envelope: NodeCapabilityEnvelope,
  capability: PlannerCapability,
): CapabilityFeasibilityViolation {
  return missingRequirementViolation(
    node,
    envelope.allowedCapabilities,
    capability,
    `node "${node.id}" (type "${node.type}") requires capability "${capability}", ` +
      "but it is unavailable under the authoritative capability envelope",
  );
}

/**
 * Validate every node's machine-readable requirements before graph creation or
 * approval.  Missing requirements are rejected on this governed admission
 * path; legacy in-memory DAG helpers remain structurally compatible until they
 * reach this gate.
 */
export function validatePlanCapabilityFeasibility(
  plan: DAGPlan,
  decision: Pick<PolicyDecision, "nodes">,
): CapabilityFeasibilityResult {
  const errors: string[] = [];
  const violations: CapabilityFeasibilityViolation[] = [];
  const nodeEnvelopes: Record<string, NodeCapabilityEnvelope> = {};

  for (const node of plan.nodes) {
    const envelope = capabilityEnvelopeForNode(node, decision);
    nodeEnvelopes[node.id] = envelope;

    if (!isGovernedNodeType(node.type)) {
      violations.push(missingRequirementViolation(
        node,
        [],
        "node_type",
        `node "${node.id}" has no authoritative capability profile for type "${String(node.type)}"`,
      ));
      continue;
    }

    const policy = decision.nodes[node.id];
    if (policy !== undefined && policy.nodeType !== node.type) {
      violations.push(missingRequirementViolation(
        node,
        envelope.allowedCapabilities,
        "node_type",
        `node "${node.id}" type "${node.type}" does not match the bound PolicyDecision type "${policy.nodeType}"`,
      ));
      continue;
    }

    if (!Object.prototype.hasOwnProperty.call(node, "required_capabilities")) {
      violations.push(missingRequirementViolation(
        node,
        envelope.allowedCapabilities,
        "required_capabilities",
        `node "${node.id}" (type "${node.type}") must declare required_capabilities before approval`,
      ));
      continue;
    }

    const required = node.required_capabilities;
    if (!Array.isArray(required)) {
      violations.push(missingRequirementViolation(
        node,
        envelope.allowedCapabilities,
        "required_capabilities",
        `node "${node.id}" (type "${node.type}") has malformed required_capabilities; expected an array`,
      ));
      continue;
    }

    const seen = new Set<string>();
    for (const rawCapability of required) {
      if (!isPlannerCapability(rawCapability)) {
        violations.push(missingRequirementViolation(
          node,
          envelope.allowedCapabilities,
          "unsupported",
          `node "${node.id}" (type "${node.type}") declares an unsupported required capability`,
        ));
        continue;
      }
      if (seen.has(rawCapability)) {
        violations.push(missingRequirementViolation(
          node,
          envelope.allowedCapabilities,
          rawCapability,
          `node "${node.id}" (type "${node.type}") declares duplicate required capability "${rawCapability}"`,
        ));
        continue;
      }
      seen.add(rawCapability);
      if (!envelope.capabilities[rawCapability]) {
        violations.push(unavailableViolation(node, envelope, rawCapability));
      }
    }
  }

  for (const violation of violations) errors.push(violation.reason);
  return {
    valid: violations.length === 0,
    feasible: violations.length === 0,
    errors,
    violations,
    nodeEnvelopes,
  };
}

/**
 * Execution-boundary validation.  Admission already validates the declared
 * requirements; execution repeats that check and also validates the concrete
 * canonical tool/effect envelope that the bridge is expected to carry.
 */
export function validateExecutionCapabilityFeasibility(
  plan: DAGPlan,
  decision: Pick<PolicyDecision, "nodes">,
): CapabilityFeasibilityResult {
  const requirements = validatePlanCapabilityFeasibility(plan, decision);
  if (!requirements.feasible) return requirements;

  const envelopeViolations: CapabilityFeasibilityViolation[] = [];
  const ceilingViolations: CapabilityFeasibilityViolation[] = [];
  for (const node of plan.nodes) {
    const envelope = requirements.nodeEnvelopes[node.id];
    if (envelope === undefined) {
      envelopeViolations.push(missingRequirementViolation(
        node,
        [],
        "tool_envelope",
        `node "${node.id}" has no execution capability envelope`,
      ));
      continue;
    }

    const policy = decision.nodes[node.id];
    if (policy !== undefined && Array.isArray(node.required_capabilities)) {
      const required = new Set(node.required_capabilities);
      const canonicalActionCapabilities = new Set<PlannerCapability>([
        ...(staticToolsForNodeType(node.type).includes("Read") ? ["fileRead" as const] : []),
        ...policyCapabilitiesForNodeType(node.type),
      ]);
      const grants: ReadonlyArray<readonly [PlannerCapability, boolean]> = [
        ["fileWrite", policy.allowFileWrite],
        ["shell", policy.allowShell],
        ["network", policy.allowNetwork],
        ["gitOps", policy.allowGitOps],
      ];
      for (const [capability, granted] of grants) {
        if (!granted) continue;
        if (!required.has(capability)) {
          ceilingViolations.push(missingRequirementViolation(
            node,
            envelope.allowedCapabilities,
            capability,
            `node "${node.id}" (type "${node.type}") PolicyDecision grants capability "${capability}" ` +
              "omitted from authoritative required_capabilities (plan_capability_ceiling)",
          ));
        } else if (!canonicalActionCapabilities.has(capability)) {
          ceilingViolations.push(missingRequirementViolation(
            node,
            envelope.allowedCapabilities,
            capability,
            `node "${node.id}" (type "${node.type}") PolicyDecision grants non-canonical capability "${capability}" ` +
              "outside the canonical node capability profile",
          ));
        }
      }
    }

    const envelopeValidation = validateWorkerToolCapabilityEnvelope(
      node.type,
      node.required_capabilities,
      {
        allowed_tools: envelope.allowedTools,
        network: envelope.capabilities.network ? "node_policy" : false,
        file_write: envelope.capabilities.fileWrite ? "node_policy" : false,
        shell: envelope.capabilities.shell ? "node_policy" : false,
        git_ops: envelope.capabilities.gitOps ? "node_policy" : false,
      },
      {
        allowFileWrite: envelope.capabilities.fileWrite,
        allowShell: envelope.capabilities.shell,
        allowNetwork: envelope.capabilities.network,
        allowGitOps: envelope.capabilities.gitOps,
      },
    );
    if (!envelopeValidation.valid) {
      envelopeViolations.push(missingRequirementViolation(
        node,
        envelope.allowedCapabilities,
        "tool_envelope",
        `node "${node.id}" (type "${node.type}") has an invalid execution tool envelope: ${envelopeValidation.reason}`,
      ));
    }
  }

  if (ceilingViolations.length === 0 && envelopeViolations.length === 0) return requirements;
  return {
    ...requirements,
    valid: false,
    feasible: false,
    errors: [
      ...requirements.errors,
      ...ceilingViolations.map((violation) => violation.reason),
      ...envelopeViolations.map((violation) => violation.reason),
    ],
    violations: [...requirements.violations, ...ceilingViolations, ...envelopeViolations],
  };
}

/** Alias kept explicit for callers that use the shorter admission terminology. */
export const validateCapabilityFeasibility = validatePlanCapabilityFeasibility;

/** Expose the deny list for focused delegation-boundary tests without re-owning it. */
export const DELEGATION_DENIALS = DELEGATION_SURFACE_TOOLS;
