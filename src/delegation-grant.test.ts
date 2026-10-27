import { describe, expect, it } from "vitest";
import {
  delegationNeedsHarness,
  delegationTargetsFor,
  isDelegationGrant,
  parseDelegationPolicy,
  type DelegationGrant,
} from "./delegation-grant.js";
import { computeDecisionId } from "./policy-decision-guard.js";
import type { PolicyDecision } from "./policy-gate.js";

const NODE_TYPES = ["research", "implement", "review", "test", "deliver"];
const grant: DelegationGrant = {
  maxDepth: 1, maxPerInvocation: 2, maxConcurrent: 1, timeoutMs: 120000,
  nodes: { n1: ["claude", "codex"] },
  targets: { claude: { modelId: "claude-sonnet-4-6", modelTier: "sonnet" }, codex: { modelId: "gpt-5-codex", modelTier: "sonnet" } },
};

describe("delegation policy block", () => {
  it("defaults the per-invocation limit to 2 and the timeout to 120 s", () => {
    expect(parseDelegationPolicy({ nodeTypes: ["test"], targets: ["codex"] }, NODE_TYPES))
      .toEqual({ nodeTypes: ["test"], targets: ["codex"], maxPerInvocation: 2, timeoutMs: 120000 });
  });
  it.each([
    ["no node types", { nodeTypes: [], targets: ["codex"] }],
    ["an ungoverned node type", { nodeTypes: ["admin"], targets: ["codex"] }],
    ["no targets", { nodeTypes: ["test"], targets: [] }],
    ["an unknown target harness", { nodeTypes: ["test"], targets: ["gemini"] }],
    ["the legacy API provider id as a target", { nodeTypes: ["test"], targets: ["deepseek"] }],
    ["a limit of zero", { nodeTypes: ["test"], targets: ["codex"], maxPerInvocation: 0 }],
    ["a limit above the ceiling", { nodeTypes: ["test"], targets: ["codex"], maxPerInvocation: 6 }],
    ["a non-integer limit", { nodeTypes: ["test"], targets: ["codex"], maxPerInvocation: 1.5 }],
    ["a timeout under 1 s", { nodeTypes: ["test"], targets: ["codex"], timeoutMs: 10 }],
    ["a timeout over 10 min", { nodeTypes: ["test"], targets: ["codex"], timeoutMs: 700000 }],
    ["an array", [{ nodeTypes: ["test"], targets: ["codex"] }]],
    ["null", null],
  ])("rejects %s", (_name, value) => {
    expect(parseDelegationPolicy(value, NODE_TYPES)).toBeNull();
  });
});

describe("delegation grant record", () => {
  it("accepts a well-formed grant and answers per node", () => {
    expect(isDelegationGrant(grant)).toBe(true);
    expect(delegationTargetsFor(grant, "n1")).toEqual(["claude", "codex"]);
    expect(delegationTargetsFor(grant, "n2")).toEqual([]);
    expect(delegationTargetsFor(grant, "constructor")).toEqual([]);
    expect(delegationTargetsFor(undefined, "n1")).toEqual([]);
    expect(delegationNeedsHarness(grant, "codex")).toBe(true);
    expect(delegationNeedsHarness(grant, "deepseek-acp")).toBe(false);
  });
  it.each([
    ["depth above the supported 1", { ...grant, maxDepth: 2 }],
    ["concurrency above 1", { ...grant, maxConcurrent: 2 }],
    ["no granted node", { ...grant, nodes: {} }],
    ["a node naming a target with no model binding", { ...grant, nodes: { n1: ["deepseek-acp"] } }],
    ["a target that is not a delegation harness", { ...grant, targets: { ...grant.targets, bash: { modelId: "m", modelTier: "sonnet" } } }],
    ["a malformed model id", { ...grant, targets: { claude: { modelId: "bad id!", modelTier: "sonnet" }, codex: grant.targets["codex"] } }],
    ["a duplicated target", { ...grant, nodes: { n1: ["claude", "claude"] } }],
    ["an empty target list", { ...grant, nodes: { n1: [] } }],
  ])("rejects %s", (_name, value) => {
    expect(isDelegationGrant(value)).toBe(false);
  });
});

describe("the grant is part of the decision identity", () => {
  const base = {
    executionId: "exec_x", riskLevel: "L2", autoExecute: false, requireExecutionApproval: true,
    maxConcurrency: 1, executor: "claude", decidedAt: "2026-10-26T00:00:00.000Z",
    projectIdentity: { name: "p", canonicalRoot: "/p", gitRemote: null },
    policySource: { path: "/p/policy.json", present: false, sha256: null, signature: "absent" },
    providerEndpoints: {}, nodes: {},
  } as unknown as PolicyDecision;
  const id = (g?: DelegationGrant) => computeDecisionId({ ...base, ...(g ? { delegation: g } : {}) } as PolicyDecision);

  it("changes when any part of the grant changes, and is unchanged when absent", () => {
    expect(id()).toBe(id());
    expect(id(grant)).not.toBe(id());
    expect(id({ ...grant, maxPerInvocation: 5 })).not.toBe(id(grant));
    expect(id({ ...grant, timeoutMs: 1000 })).not.toBe(id(grant));
    expect(id({ ...grant, nodes: { n1: ["claude"] } })).not.toBe(id(grant));
    expect(id({ ...grant, targets: { ...grant.targets, codex: { modelId: "gpt-other", modelTier: "sonnet" } } })).not.toBe(id(grant));
  });
});
