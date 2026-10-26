import { describe, expect, it } from "vitest";
import { buildClaudeCliArgs, CLAUDE_SECURITY_TOOLS } from "./subagent-bridge.js";
import type { DAGPlan } from "./decomposer.js";
import { evaluatePolicyWithConfig, type PolicyDecision } from "./policy-gate.js";
import type { PlannerCapability } from "./node-capability-authority.js";
import {
  capabilityEnvelopeForNode,
  validatePlanCapabilityFeasibility,
} from "./planner-feasibility.js";

function planFor(
  type: "research" | "implement" | "review" | "test" | "deliver",
  required_capabilities: PlannerCapability[] = [],
): DAGPlan {
  return {
    goal: "capability feasibility test",
    risk_level: type === "deliver" ? "L4" : "L2",
    nodes: [{
      id: "n1",
      name: type,
      description: "bounded work",
      type,
      depends_on: [],
      risk_level: type === "deliver" ? "L4" : "L2",
      estimated_tokens: 100,
      required_capabilities,
    }],
  };
}

function decisionFor(plan: DAGPlan): PolicyDecision {
  return evaluatePolicyWithConfig(plan, {});
}

describe("planner capability feasibility", () => {
  it("accepts fileWrite for an implement node", () => {
    const plan = planFor("implement", ["fileRead", "fileWrite"]);
    const result = validatePlanCapabilityFeasibility(plan, decisionFor(plan));
    expect(result.feasible).toBe(true);
    expect(result.nodeEnvelopes.n1?.allowedCapabilities).toContain("fileWrite");
  });

  it.each([
    ["research", "fileWrite"],
    ["research", "shell"],
    ["implement", "shell"],
    ["test", "fileWrite"],
    ["test", "shell"],
    ["review", "fileWrite"],
    ["review", "shell"],
    ["deliver", "shell"],
  ] as const)("rejects %s requiring unavailable %s", (type, capability) => {
    const plan = planFor(type, [capability]);
    const result = validatePlanCapabilityFeasibility(plan, decisionFor(plan));
    expect(result.feasible).toBe(false);
    expect(result.errors.join(" ")).toContain(`node "n1" (type "${type}")`);
    expect(result.errors.join(" ")).toContain(`capability "${capability}"`);
  });

  it("rejects test authoring and shell execution requirements", () => {
    const plan = planFor("test", ["fileRead", "fileWrite", "shell"]);
    const result = validatePlanCapabilityFeasibility(plan, decisionFor(plan));
    expect(result.feasible).toBe(false);
    expect(result.nodeEnvelopes.n1?.allowedTools).toEqual(["Read"]);
    expect(result.nodeEnvelopes.n1?.capabilities.shell).toBe(false);
    expect(result.errors.join(" ")).toContain('capability "fileWrite"');
    expect(result.errors.join(" ")).toContain('capability "shell"');
  });

  it("accepts a complete Public Alpha H1 allocation with read-only verification", () => {
    const plan: DAGPlan = {
      goal: "harden source and verify it",
      risk_level: "L2",
      nodes: [
        { id: "n1", name: "research", description: "inspect", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100, required_capabilities: ["fileRead"] },
        { id: "n2", name: "source", description: "modify source", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 100, required_capabilities: ["fileRead", "fileWrite"] },
        { id: "n3", name: "tests", description: "author test files", type: "implement", depends_on: ["n2"], risk_level: "L2", estimated_tokens: 100, required_capabilities: ["fileRead", "fileWrite"] },
        { id: "n4", name: "verify", description: "inspect implementation and tests for expected coverage", type: "test", depends_on: ["n3"], risk_level: "L2", estimated_tokens: 100, required_capabilities: ["fileRead"] },
        { id: "n5", name: "review", description: "inspect the result", type: "review", depends_on: ["n4"], risk_level: "L2", estimated_tokens: 100, required_capabilities: ["fileRead"] },
        { id: "n6", name: "report", description: "report completion", type: "deliver", depends_on: ["n5"], risk_level: "L2", estimated_tokens: 100, required_capabilities: ["fileRead"] },
      ],
    };
    const decision = decisionFor(plan);
    const verifierEnvelope = capabilityEnvelopeForNode(plan.nodes[3]!, decision);
    expect(verifierEnvelope.allowedTools).toEqual(["Read"]);
    expect(verifierEnvelope.capabilities.shell).toBe(false);
    expect(validatePlanCapabilityFeasibility(plan, decision).feasible).toBe(true);
  });

  it("does not mutate or widen PolicyGate when a planner asks for unavailable authority", () => {
    const plan = planFor("research", ["fileWrite", "shell", "provider"]);
    const decision = decisionFor(plan);
    const before = JSON.stringify(decision.nodes);
    const result = validatePlanCapabilityFeasibility(plan, decision);
    expect(result.feasible).toBe(false);
    expect(JSON.stringify(decision.nodes)).toBe(before);
    expect(decision.nodes.n1?.allowFileWrite).toBe(false);
    expect(decision.nodes.n1?.allowShell).toBe(false);
  });

  it("does not treat a command-looking harness_hint as shell authority", () => {
    const plan = planFor("deliver", []);
    plan.nodes[0]!.harness_hint = "run: node --test";
    const result = validatePlanCapabilityFeasibility(plan, decisionFor(plan));
    expect(result.feasible).toBe(true);
    expect(result.nodeEnvelopes.n1?.capabilities.shell).toBe(false);
  });

  it("requires the structured field and never infers requirements from prose", () => {
    const plan = planFor("implement", []);
    delete plan.nodes[0]!.required_capabilities;
    plan.nodes[0]!.description = "write and edit the test files";
    const result = validatePlanCapabilityFeasibility(plan, decisionFor(plan));
    expect(result.feasible).toBe(false);
    expect(result.errors[0]).toContain("required_capabilities");
  });

  it("keeps delegated Agent/Task/ToolSearch surfaces outside every worker envelope", () => {
    const args = buildClaudeCliArgs("bounded", ["Read", "Task", "Agent", "ToolSearch"], "claude-sonnet-4-6");
    for (const tool of ["Task", "Agent", "ToolSearch"]) {
      expect(args).toContain("--disallowedTools");
      const index = args.lastIndexOf(tool);
      expect(index).toBeGreaterThan(-1);
      expect(args[index - 1]).toBe("--disallowedTools");
      expect(args.filter((value, index) => value === "--allowedTools" && args[index + 1] === tool)).toHaveLength(0);
    }
    expect(CLAUDE_SECURITY_TOOLS).toEqual(expect.arrayContaining(["Task", "Agent", "ToolSearch"]));
  });

  it("reports the same no-shell state through the derived capability envelope", () => {
    const plan = planFor("test", []);
    const decision = decisionFor(plan);
    const envelope = capabilityEnvelopeForNode(plan.nodes[0]!, decision);
    // The declared ceiling binds Read too: no declared fileRead, no Read tool.
    expect(envelope.allowedTools).toEqual([]);
    expect(envelope.capabilities.fileRead).toBe(false);
    expect(envelope.capabilities.shell).toBe(false);
  });
});
