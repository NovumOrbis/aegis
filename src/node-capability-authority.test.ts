import { describe, expect, it } from "vitest";
import {
  GOVERNED_NODE_TYPES,
  NODE_TYPE_CAPABILITY_PROFILES,
  policyCapabilitiesForNodeType,
  staticToolsForNodeType,
  validateWorkerToolCapabilityEnvelope,
} from "./node-capability-authority.js";

describe("Public Alpha node capability authority", () => {
  it("exposes no generic Bash or shell capability to any worker role", () => {
    for (const nodeType of GOVERNED_NODE_TYPES) {
      expect(staticToolsForNodeType(nodeType)).not.toContain("Bash");
      expect(policyCapabilitiesForNodeType(nodeType)).not.toContain("shell");
    }
  });

  it("keeps implement write-capable and test read-only", () => {
    expect(staticToolsForNodeType("implement")).toEqual(["Read", "Write", "Edit"]);
    expect(policyCapabilitiesForNodeType("implement")).toEqual(["fileWrite"]);
    expect(staticToolsForNodeType("test")).toEqual(["Read"]);
    expect(policyCapabilitiesForNodeType("test")).toEqual([]);
  });

  it("keeps the canonical authority immutable and returns defensive tool copies", () => {
    expect(Object.isFrozen(NODE_TYPE_CAPABILITY_PROFILES)).toBe(true);
    const tools = staticToolsForNodeType("implement");
    tools.push("Bash");
    expect(staticToolsForNodeType("implement")).toEqual(["Read", "Write", "Edit"]);
  });

  it.each([
    ["test", ["Bash"]],
    ["research", ["Write"]],
    ["review", ["Edit"]],
    ["deliver", ["Bash"]],
  ] as const)("rejects %s authority tools outside the canonical profile", (nodeType, allowedTools) => {
    const allowedToolNames: readonly string[] = allowedTools;
    expect(validateWorkerToolCapabilityEnvelope(nodeType, [], {
      allowed_tools: allowedTools,
      network: false,
      file_write: allowedToolNames.includes("Write") || allowedToolNames.includes("Edit") ? "node_policy" : false,
      shell: allowedToolNames.includes("Bash") ? "node_policy" : false,
      git_ops: false,
    }, {
      allowFileWrite: nodeType === "deliver",
      allowShell: false,
      allowNetwork: nodeType === "research" || nodeType === "review",
      allowGitOps: nodeType === "deliver",
    })).toMatchObject({ valid: false });
  });

  it("permits a canonical envelope to be narrowed without sanitizing it", () => {
    expect(validateWorkerToolCapabilityEnvelope("implement", ["fileRead"], {
      allowed_tools: ["Read"],
      network: false,
      file_write: false,
      shell: false,
      git_ops: false,
    }, {
      allowFileWrite: false,
      allowShell: false,
      allowNetwork: false,
      allowGitOps: false,
    })).toEqual({ valid: true });
  });

  it("rejects a canonical write tool when the bound policy denies fileWrite", () => {
    expect(validateWorkerToolCapabilityEnvelope("implement", [], {
      allowed_tools: ["Read", "Write"],
      network: false,
      file_write: "node_policy",
      shell: false,
      git_ops: false,
    }, {
      allowFileWrite: false,
      allowShell: false,
      allowNetwork: false,
      allowGitOps: false,
    })).toMatchObject({ valid: false });
  });
});
