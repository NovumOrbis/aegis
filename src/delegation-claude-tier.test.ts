/**
 * Experimental, default-off: a delegation policy may bind its Claude target to Haiku (`claudeTier`).
 * Without it nothing changes - the target stays Sonnet.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { attachApprovedExecutor } from "./decision-store.js";
import { syntheticCodexModelInfo } from "./test-support/native-codex-fixture.js";
import { parseDelegationPolicy } from "./delegation-grant.js";
import { DEFAULT_MODEL_IDS } from "./model-selection.js";
import { evaluatePolicyWithConfig, type PolicyConfig } from "./policy-gate.js";
import { dshProfileId } from "./dsh-profile-ids.js";
import { DEEPSEEK_TEXT_PROFILES } from "./deepseek-acp-config.js";
import type { DAGPlan } from "./decomposer.js";

const GOVERNED = ["test", "research", "implement", "review"];
const base = { nodeTypes: ["test"], targets: ["claude"], maxPerInvocation: 1, timeoutMs: 120000 };

describe("parseDelegationPolicy: claudeTier", () => {
  it("is absent by default and accepted as haiku or sonnet", () => {
    expect(parseDelegationPolicy(base, GOVERNED)).not.toHaveProperty("claudeTier");
    expect(parseDelegationPolicy({ ...base, claudeTier: "haiku" }, GOVERNED)).toMatchObject({ claudeTier: "haiku", maxPerInvocation: 1 });
    expect(parseDelegationPolicy({ ...base, claudeTier: "sonnet" }, GOVERNED)).toMatchObject({ claudeTier: "sonnet" });
  });
  it.each(["opus", "Haiku", "", 3, null, ["haiku"]])("rejects %j", (tier) => {
    expect(parseDelegationPolicy({ ...base, claudeTier: tier }, GOVERNED)).toBeNull();
  });
});

describe("PolicyGate: the delegation grant for a DeepSeek parent", () => {
  const plan = (): DAGPlan => ({
    planVersion: 3, goal: "delegate once", risk_level: "L2",
    nodes: [
      { id: "n1", name: "p", description: "d", type: "test", depends_on: [], risk_level: "L2", estimated_tokens: 10, required_capabilities: [], harness_hint: "deepseek-acp" },
      { id: "n2", name: "q", description: "d", type: "research", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 10, required_capabilities: [], harness_hint: "claude" },
    ],
  } as DAGPlan);
  const verified = {
    executableSha256: "a".repeat(64), acpProtocolVersion: 1,
    launchArgs: [...DEEPSEEK_TEXT_PROFILES[dshProfileId("text_consult")]!.launchArgs], textProfile: dshProfileId("text_consult"),
    launchEntry: { path: "/opt/aegis/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js", sha256: "c".repeat(64) }, dshHome: "/opt/aegis/dsh-home",
  };
  const config = (delegation: Record<string, unknown>): PolicyConfig => ({
    allowedHarnesses: ["claude", "deepseek-acp"], deepseekModel: "deepseek-flash", deepseekVerified: verified as never,
    delegation: delegation as never,
  });

  it("binds the Claude target to Haiku when asked, for the DeepSeek node only, depth 1 and one call", () => {
    const decision = evaluatePolicyWithConfig(plan(), config({ ...base, claudeTier: "haiku" }));
    expect(decision.nodes["n1"]).toMatchObject({ harness: "deepseek-acp", modelId: "deepseek-flash" });
    expect(decision.delegation).toMatchObject({
      maxDepth: 1, maxPerInvocation: 1, maxConcurrent: 1, nodes: { n1: ["claude"] },
      targets: { claude: { modelId: DEFAULT_MODEL_IDS.haiku, modelTier: "haiku" } },
    });
    expect(Object.keys(decision.delegation!.nodes)).toEqual(["n1"]);
  });
  it("keeps Sonnet when claudeTier is absent", () => {
    const decision = evaluatePolicyWithConfig(plan(), config(base));
    expect(decision.delegation!.targets["claude"]).toEqual({ modelId: DEFAULT_MODEL_IDS.sonnet, modelTier: "sonnet" });
  });
  it("grants nothing to the Claude node itself: a parent never delegates to its own harness", () => {
    const decision = evaluatePolicyWithConfig(plan(), config({ ...base, nodeTypes: ["research"], claudeTier: "haiku" }));
    expect(decision.delegation).toBeUndefined();
  });
});

describe("a Codex parent delegating to a Haiku Claude child", () => {
  const plan = (): DAGPlan => ({
    planVersion: 3, goal: "delegate once", risk_level: "L2",
    nodes: [
      { id: "n1", name: "p", description: "d", type: "test", depends_on: [], risk_level: "L2", estimated_tokens: 10, required_capabilities: [], harness_hint: "codex" },
      { id: "n2", name: "q", description: "d", type: "research", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 10, required_capabilities: [], harness_hint: "claude" },
    ],
  } as DAGPlan);
  const sha = createHash("sha256").update(readFileSync(process.execPath)).digest("hex");
  const config = (delegation: Record<string, unknown>): PolicyConfig => ({
    allowedHarnesses: ["claude", "codex"], codexModel: "gpt-6-luna", codexVerified: { executableSha256: sha, modelInfo: syntheticCodexModelInfo("gpt-6-luna") },
    delegation: delegation as never,
  });

  it("grants the Codex node, and only it, one call to a Haiku Claude, depth 1", () => {
    const decision = evaluatePolicyWithConfig(plan(), config({ ...base, claudeTier: "haiku" }));
    expect(decision.nodes["n1"]).toMatchObject({ harness: "codex", modelId: "gpt-6-luna" });
    expect(decision.delegation).toMatchObject({
      maxDepth: 1, maxPerInvocation: 1, nodes: { n1: ["claude"] },
      targets: { claude: { modelId: DEFAULT_MODEL_IDS.haiku, modelTier: "haiku" } },
    });
  });
  it("without a delegation block nothing is granted", () => {
    const { delegation: _omitted, ...withoutDelegation } = config(base);
    expect(evaluatePolicyWithConfig(plan(), withoutDelegation).delegation).toBeUndefined();
  });
  it("targeting codex from a Codex node grants nothing: a parent never delegates to its own harness", () => {
    expect(evaluatePolicyWithConfig(plan(), config({ ...base, targets: ["codex"] })).delegation).toBeUndefined();
  });
  it("only the Codex executable gets the Codex-specific environment; the others keep theirs", () => {
    const decision = evaluatePolicyWithConfig(plan(), config({ ...base, claudeTier: "haiku" }));
    const bound = attachApprovedExecutor(decision, { command: process.execPath, codexCommand: process.execPath, codexApprovedEnv: { values: { CODEX_HOME: "/dedicated/codex-home" } } });
    expect(bound.approvedCodexExecutor!.approvedEnv.values).toEqual({ CODEX_HOME: "/dedicated/codex-home" });
    expect(bound.approvedExecutor.approvedEnv.values).toEqual({});
  });
});

describe("a Haiku Claude parent delegating to a Codex text child", () => {
  const plan = (hint?: string, risk: "L1" | "L2" = "L2"): DAGPlan => ({
    planVersion: 3, goal: "delegate once", risk_level: risk,
    nodes: [
      { id: "n1", name: "p", description: "d", type: "test", depends_on: [], risk_level: risk, estimated_tokens: 10, required_capabilities: [], harness_hint: "claude", ...(hint ? { model_hint: hint } : {}) },
      { id: "n2", name: "q", description: "d", type: "research", depends_on: ["n1"], risk_level: risk, estimated_tokens: 10, required_capabilities: [], harness_hint: "claude" },
    ],
  } as DAGPlan);
  const sha = createHash("sha256").update(readFileSync(process.execPath)).digest("hex");
  const config = (delegation: Record<string, unknown>): PolicyConfig => ({
    allowedHarnesses: ["claude", "codex"], codexModel: "gpt-6-luna", codexVerified: { executableSha256: sha, modelInfo: syntheticCodexModelInfo("gpt-6-luna") },
    delegation: delegation as never,
  });

  it("approves exactly claude -> codex, once, depth 1, for the parent node only, bound to the verified Codex model", () => {
    const decision = evaluatePolicyWithConfig(plan(), config({ ...base, targets: ["codex"] }));
    expect(decision.delegation).toEqual({
      maxDepth: 1, maxPerInvocation: 1, maxConcurrent: 1, timeoutMs: 120000,
      nodes: { n1: ["codex"] }, targets: { codex: { modelId: "gpt-6-luna", modelTier: "sonnet" } },
    });
    expect(decision.nodes["n1"]).toMatchObject({ harness: "claude" });
  });
  it("never approves a target the policy did not name", () => {
    const decision = evaluatePolicyWithConfig(plan(), config({ ...base, targets: ["codex"] }));
    expect(Object.keys(decision.delegation!.targets)).toEqual(["codex"]);
    expect(decision.delegation!.nodes["n1"]).not.toContain("claude");
  });
  it("without the Codex model and verified record the grant is refused, not silently dropped", () => {
    const { codexModel: _m, codexVerified: _v, ...noCodex } = config({ ...base, targets: ["codex"] });
    expect(() => evaluatePolicyWithConfig(plan(), noCodex)).toThrow(/delegation target "codex" requires/);
  });
  it("a Haiku parent comes only from an L1 node with model_hint haiku; PolicyGate's risk floor keeps L2 on Sonnet", () => {
    const l1 = evaluatePolicyWithConfig(plan("haiku", "L1"), config({ ...base, targets: ["codex"] }));
    expect(l1.nodes["n1"]).toMatchObject({ harness: "claude", modelTier: "haiku", modelId: DEFAULT_MODEL_IDS.haiku });
    expect(l1.delegation).toMatchObject({ nodes: { n1: ["codex"] }, targets: { codex: { modelId: "gpt-6-luna", modelTier: "sonnet" } } });
    const l2 = evaluatePolicyWithConfig(plan("haiku", "L2"), config({ ...base, targets: ["codex"] }));
    expect(l2.nodes["n1"]).toMatchObject({ modelTier: "sonnet" });
  });
});

describe("a Codex parent delegating to a DeepSeek text_consult child", () => {
  const plan = (): DAGPlan => ({
    planVersion: 3, goal: "delegate once", risk_level: "L2",
    nodes: [
      { id: "n1", name: "p", description: "d", type: "test", depends_on: [], risk_level: "L2", estimated_tokens: 10, required_capabilities: [], harness_hint: "codex" },
      { id: "n2", name: "q", description: "d", type: "research", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 10, required_capabilities: [], harness_hint: "claude" },
    ],
  } as DAGPlan);
  const sha = createHash("sha256").update(readFileSync(process.execPath)).digest("hex");
  const dsh = {
    executableSha256: sha, acpProtocolVersion: 1,
    launchArgs: [...DEEPSEEK_TEXT_PROFILES[dshProfileId("text_consult")]!.launchArgs], textProfile: dshProfileId("text_consult"),
    launchEntry: { path: "/opt/aegis/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js", sha256: "c".repeat(64) }, dshHome: "/opt/aegis/dsh-home",
  };
  const config = (over: Record<string, unknown> = {}, delegation: Record<string, unknown> = { ...base, targets: ["deepseek-acp"] }): PolicyConfig => ({
    allowedHarnesses: ["claude", "codex", "deepseek-acp"], codexModel: "gpt-6-luna", codexVerified: { executableSha256: sha, modelInfo: syntheticCodexModelInfo("gpt-6-luna") },
    deepseekModel: "deepseek-flash", deepseekVerified: dsh as never, delegation: delegation as never, ...over,
  });

  it("grants the Codex node, and only it, one text_consult call to deepseek-acp, depth 1, bound to deepseek-flash", () => {
    const decision = evaluatePolicyWithConfig(plan(), config());
    expect(decision.nodes["n1"]).toMatchObject({ harness: "codex", modelId: "gpt-6-luna" });
    expect(decision.delegation).toEqual({
      maxDepth: 1, maxPerInvocation: 1, maxConcurrent: 1, timeoutMs: 120000,
      nodes: { n1: ["deepseek-acp"] }, targets: { "deepseek-acp": { modelId: "deepseek-flash", modelTier: "sonnet" } },
    });
  });
  it("refuses the grant when the DeepSeek record is not the released text_consult one", () => {
    expect(() => evaluatePolicyWithConfig(plan(), config({ deepseekVerified: { ...dsh, textProfile: dshProfileId("review") } }))).toThrow(/delegation target "deepseek-acp"/);
    const { launchEntry: _e, ...noEntry } = dsh;
    expect(() => evaluatePolicyWithConfig(plan(), config({ deepseekVerified: noEntry }))).toThrow(/delegation target "deepseek-acp"/);
  });
  it("refuses the grant without a DeepSeek model or record: delegation to it is off by default", () => {
    const { deepseekModel: _m, deepseekVerified: _v, ...noDeepseek } = config();
    expect(() => evaluatePolicyWithConfig(plan(), noDeepseek)).toThrow(/delegation target "deepseek-acp" requires/);
  });
  it("targeting codex from a Codex node, or claude when only deepseek-acp is named, grants nothing extra", () => {
    expect(evaluatePolicyWithConfig(plan(), config({}, { ...base, targets: ["codex"] })).delegation).toBeUndefined();
    const decision = evaluatePolicyWithConfig(plan(), config());
    expect(Object.keys(decision.delegation!.targets)).toEqual(["deepseek-acp"]);
  });
  it("the Codex login environment reaches the Codex executable only, never the DeepSeek one", () => {
    const decision = evaluatePolicyWithConfig(plan(), config());
    const bound = attachApprovedExecutor(decision, {
      command: process.execPath, codexCommand: process.execPath, deepseekCommand: process.execPath,
      codexApprovedEnv: { values: { CODEX_HOME: "/dedicated/codex-home", HOME: "/dedicated/codex-home-parent" } },
    });
    expect(bound.approvedCodexExecutor!.approvedEnv.values).toEqual({ CODEX_HOME: "/dedicated/codex-home", HOME: "/dedicated/codex-home-parent" });
    expect(bound.approvedDeepseekExecutor!.approvedEnv.values).toEqual({});
    expect(bound.approvedExecutor.approvedEnv.values).toEqual({});
  });
});

describe("a DeepSeek parent delegating to a Codex text child", () => {
  const plan = (): DAGPlan => ({
    planVersion: 3, goal: "delegate once", risk_level: "L2",
    nodes: [
      { id: "n1", name: "p", description: "d", type: "test", depends_on: [], risk_level: "L2", estimated_tokens: 10, required_capabilities: [], harness_hint: "deepseek-acp" },
      { id: "n2", name: "q", description: "d", type: "research", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 10, required_capabilities: [], harness_hint: "claude" },
    ],
  } as DAGPlan);
  const sha = createHash("sha256").update(readFileSync(process.execPath)).digest("hex");
  const dsh = {
    executableSha256: sha, acpProtocolVersion: 1,
    launchArgs: [...DEEPSEEK_TEXT_PROFILES[dshProfileId("text_consult")]!.launchArgs], textProfile: dshProfileId("text_consult"),
    launchEntry: { path: "/opt/aegis/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js", sha256: "c".repeat(64) }, dshHome: "/opt/aegis/dsh-home",
  };
  const config = (delegation: Record<string, unknown> = { ...base, targets: ["codex"] }): PolicyConfig => ({
    allowedHarnesses: ["claude", "codex", "deepseek-acp"], deepseekModel: "deepseek-flash", deepseekVerified: dsh as never,
    codexModel: "gpt-6-luna", codexVerified: { executableSha256: sha, modelInfo: syntheticCodexModelInfo("gpt-6-luna") }, delegation: delegation as never,
  });

  it("grants the DeepSeek node, and only it, one text_consult call to codex, depth 1, bound to gpt-6-luna", () => {
    const decision = evaluatePolicyWithConfig(plan(), config());
    expect(decision.nodes["n1"]).toMatchObject({ harness: "deepseek-acp", modelId: "deepseek-flash" });
    expect(decision.delegation).toEqual({
      maxDepth: 1, maxPerInvocation: 1, maxConcurrent: 1, timeoutMs: 120000,
      nodes: { n1: ["codex"] }, targets: { codex: { modelId: "gpt-6-luna", modelTier: "sonnet" } },
    });
  });
  it("grants nothing when the policy names only the DeepSeek harness for a DeepSeek node, and refuses a Codex target without its record", () => {
    expect(evaluatePolicyWithConfig(plan(), config({ ...base, targets: ["deepseek-acp"] })).delegation).toBeUndefined();
    const { codexModel: _m, codexVerified: _v, ...noCodex } = config();
    expect(() => evaluatePolicyWithConfig(plan(), noCodex)).toThrow(/delegation target "codex" requires/);
  });
  it("the Codex login environment reaches the Codex child's executable only, not the DeepSeek parent's", () => {
    const bound = attachApprovedExecutor(evaluatePolicyWithConfig(plan(), config()), {
      command: process.execPath, codexCommand: process.execPath, deepseekCommand: process.execPath,
      codexApprovedEnv: { values: { CODEX_HOME: "/dedicated/codex-home" } },
    });
    expect(bound.approvedCodexExecutor!.approvedEnv.values).toEqual({ CODEX_HOME: "/dedicated/codex-home" });
    expect(bound.approvedDeepseekExecutor!.approvedEnv.values).toEqual({});
  });
});
