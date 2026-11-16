/**
 * Tests for v4.2 intelligent model & harness selection integrated into
 * PolicyGate (design §D.4 / §D.5). Uses a signed temp policy file so the
 * loader trusts it (F06), mirroring the existing policy-gate test pattern.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { evaluatePolicy, loadPolicyConfig, signPolicyFile, type PolicyConfig } from "./policy-gate.js";
import type { DAGPlan, DAGNode } from "./decomposer.js";

let dir: string;
let configPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aegis-sel-"));
  configPath = join(dir, "policy.json");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Write a policy file and sign it so loadPolicyConfig trusts it (F06). */
function writePolicy(config: Record<string, unknown>): void {
  writeFileSync(configPath, JSON.stringify(config), "utf8");
  // Sign relative to the config's own dir so resolveHmacSecret uses a keyfile there.
  signPolicyFile(configPath, dir);
}

function node(overrides: Partial<DAGNode> = {}): DAGNode {
  return {
    id: "n1", name: "Implement", description: "do it", type: "implement",
    depends_on: [], risk_level: "L2", estimated_tokens: 2000, ...overrides,
  };
}
function plan(nodes: DAGNode[], risk: DAGPlan["risk_level"] = "L2"): DAGPlan {
  return { goal: "selection test", risk_level: risk, nodes };
}

// ─── Config parsing/validation ────────────────────────────────────────────────

describe("loadPolicyConfig — v4.2 fields", () => {
  it("reads modelStrategy, modelOverrides, harnessPreferences, allow-lists", () => {
    writePolicy({
      modelStrategy: "cost-optimized",
      modelOverrides: { implement: "sonnet", review: "opus" },
      harnessPreferences: { frontend: "gemini", default: "claude" },
      allowedModels: ["opus", "sonnet", "haiku"],
      allowedHarnesses: ["claude"],
    });
    const cfg: PolicyConfig = loadPolicyConfig(configPath, dir);
    expect(cfg.modelStrategy).toBe("cost-optimized");
    expect(cfg.modelOverrides).toEqual({ implement: "sonnet", review: "opus" });
    expect(cfg.harnessPreferences).toEqual({ frontend: "gemini", default: "claude" });
    expect(cfg.allowedModels).toEqual(["opus", "sonnet", "haiku"]);
    expect(cfg.allowedHarnesses).toEqual(["claude"]);
  });

  it("drops invalid modelStrategy and invalid override values, keeping valid ones", () => {
    writePolicy({ modelStrategy: "bogus", modelOverrides: { implement: "gpt", review: "opus" } });
    const cfg = loadPolicyConfig(configPath, dir);
    expect(cfg.modelStrategy).toBeUndefined();
    expect(cfg.modelOverrides).toEqual({ review: "opus" });
  });

  it("rejects the policy file for a non-array allowedModels", () => {
    writePolicy({ allowedModels: "opus" });
    expect(() => loadPolicyConfig(configPath, dir)).toThrow(/invalid security field allowedModels /);
  });
});

// ─── Model resolution through PolicyGate ──────────────────────────────────────

describe("evaluatePolicy — model selection", () => {
  it("honors a node model_hint within bounds (plan_hint provenance)", () => {
    const d = evaluatePolicy(plan([node({ model_hint: "haiku", risk_level: "L1" })]), undefined, configPath);
    const np = d.nodes.n1!;
    expect(np.modelTier).toBe("haiku");
    expect(np.model).toBe("haiku");
    expect(np.provenance.modelTier).toBe("plan_hint");
  });

  it("applies modelOverrides per node type", () => {
    writePolicy({ modelOverrides: { implement: "opus" } });
    const d = evaluatePolicy(plan([node({ risk_level: "L2" })]), undefined, configPath);
    expect(d.nodes.n1!.modelTier).toBe("opus");
    expect(d.nodes.n1!.model).toBe("opus");
  });

  it("L4 floor still forces opus over a haiku hint", () => {
    const d = evaluatePolicy(plan([node({ model_hint: "haiku", risk_level: "L4" })], "L4"), undefined, configPath);
    expect(d.nodes.n1!.modelTier).toBe("opus");
    expect(d.nodes.n1!.model).toBe("opus");
  });

  it("allowedModels clamps a resolved model to the nearest allowed", () => {
    // research node-type default is opus; clamp down to nearest allowed (sonnet).
    writePolicy({ modelStrategy: "intelligent", allowedModels: ["haiku", "sonnet"] });
    const d = evaluatePolicy(plan([node({ type: "research", risk_level: "L1" })]), undefined, configPath);
    expect(d.nodes.n1!.modelTier).toBe("sonnet");
  });

  it("fixed strategy ignores a plan hint and uses the override/node-type", () => {
    writePolicy({ modelStrategy: "fixed", modelOverrides: { implement: "haiku" } });
    const d = evaluatePolicy(plan([node({ model_hint: "opus", risk_level: "L1" })]), undefined, configPath);
    expect(d.nodes.n1!.modelTier).toBe("haiku"); // override wins, hint ignored
  });

  it("leaves legacy behavior untouched when no selection is engaged", () => {
    // No config fields, no hint → existing baseline (sonnet, advisory, model unset).
    const d = evaluatePolicy(plan([node({ risk_level: "L2" })]), undefined, configPath);
    expect(d.nodes.n1!.modelTier).toBe("sonnet");
    expect(d.nodes.n1!.model).toBeUndefined();
  });
});

// ─── Harness resolution through PolicyGate ────────────────────────────────────

describe("evaluatePolicy — harness selection", () => {
  it("resolves a node harness_hint, falling back to claude when omnigent is inactive", () => {
    const prev = process.env.OMNIGENT_SERVER_URL;
    delete process.env.OMNIGENT_SERVER_URL;
    try {
      const d = evaluatePolicy(plan([node({ harness_hint: "codex", model_hint: "haiku" })]), undefined, configPath);
      expect(d.nodes.n1!.harness).toBe("claude"); // codex needs omnigent → fallback
    } finally {
      if (prev !== undefined) process.env.OMNIGENT_SERVER_URL = prev;
    }
  });

  it("keeps a claude harness_hint as claude", () => {
    const d = evaluatePolicy(plan([node({ harness_hint: "claude", model_hint: "haiku" })]), undefined, configPath);
    expect(d.nodes.n1!.harness).toBe("claude");
  });

  it("clamps a hint-derived harness to an explicit allow-list", () => {
    const prev = process.env.OMNIGENT_SERVER_URL;
    process.env.OMNIGENT_SERVER_URL = "http://localhost:9999";
    writePolicy({ allowedHarnesses: ["claude"] });
    try {
      const d = evaluatePolicy(plan([node({ harness_hint: "codex", model_hint: "haiku" })]), undefined, configPath);
      // codex available with omnigent, but allow-list forbids it → clamp to claude.
      expect(d.nodes.n1!.harness).toBe("claude");
    } finally {
      if (prev === undefined) delete process.env.OMNIGENT_SERVER_URL;
      else process.env.OMNIGENT_SERVER_URL = prev;
    }
  });

  // AEG-001: allowedHarnesses binds the final harness, so an explicit pin that
  // its own allow-list excludes is a contradictory policy and is refused.
  it("refuses an explicit harness that the same policy's allow-list excludes", () => {
    for (const pinned of ["codex", "deepseek-acp", "openai"]) {
      writePolicy({ harness: pinned, allowedHarnesses: ["claude"], codexModel: "gpt-6-luna", deepseekModel: "deepseek-flash" });
      expect(() => evaluatePolicy(plan([node({ type: "research", risk_level: "L1" })]), undefined, configPath))
        .toThrow(new RegExp(`resolves to harness "${pinned}", which policy allowedHarnesses \\["claude"\\] does not list`));
    }
  });

  it("accepts an explicit harness that the allow-list names", () => {
    writePolicy({ harness: "claude", allowedHarnesses: ["claude", "codex"] });
    expect(evaluatePolicy(plan([node()]), undefined, configPath).nodes.n1!.harness).toBe("claude");
  });

  it("refuses a policy whose allow-list excludes every harness a node resolves to", () => {
    writePolicy({ allowedHarnesses: [] });
    expect(() => evaluatePolicy(plan([node()]), undefined, configPath)).toThrow(/allowedHarnesses \[\] does not list/);
  });
});
