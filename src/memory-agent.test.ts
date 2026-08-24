import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, rmSync } from "fs";
import { AuditLog } from "./audit-log.js";
import { contextForProject } from "./project-context.js";
import type { DAGPlan } from "./decomposer.js";
import {
  detectTechStack,
  extractMemoryFromExecution,
  mergeProjectMemory,
  mergePersonalMemory,
  redactSensitive,
} from "./memory-agent.js";
import { blankPersonalMemory, blankProjectMemory } from "./memory-store.js";
import type { Convention, ProjectMemory } from "./memory-types.js";

const ROOT = ".aegis/test-memory-agent";

function cleanup() {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
}
beforeEach(cleanup);
afterEach(cleanup);

function makeLog(): AuditLog {
  return new AuditLog(`${ROOT}/audit-log.jsonl`, "test-secret");
}

function makePlan(overrides: Partial<DAGPlan> = {}): DAGPlan {
  return {
    goal: "Build a TypeScript Express API",
    risk_level: "L2",
    nodes: [
      {
        id: "n1",
        name: "Implement auth",
        description: "Implement JWT auth using Express middleware",
        type: "implement",
        depends_on: [],
        risk_level: "L2",
        estimated_tokens: 1000,
      },
    ],
    ...overrides,
  };
}

// ─── detectTechStack ──────────────────────────────────────────────────────────

describe("detectTechStack", () => {
  it("detects stacks mentioned in the plan goal", () => {
    const plan = makePlan({ goal: "Build a React app with TypeScript" });
    const stack = detectTechStack(plan);
    expect(stack).toContain("React");
    expect(stack).toContain("TypeScript");
  });

  it("detects stacks mentioned in node descriptions", () => {
    const plan = makePlan({
      nodes: [
        {
          id: "n1",
          name: "setup",
          description: "Set up a Python Flask service with PostgreSQL",
          type: "implement",
          depends_on: [],
          risk_level: "L1",
          estimated_tokens: 500,
        },
      ],
    });
    const stack = detectTechStack(plan);
    expect(stack).toContain("Python");
    expect(stack).toContain("Flask");
    expect(stack).toContain("PostgreSQL");
  });

  it("returns an empty array when nothing matches", () => {
    const plan = makePlan({ goal: "Do some abstract thing", nodes: [] });
    expect(detectTechStack(plan)).toEqual([]);
  });

  it("does not duplicate a stack mentioned multiple times", () => {
    const plan = makePlan({ goal: "TypeScript TypeScript TypeScript project" });
    const stack = detectTechStack(plan);
    expect(stack.filter((s) => s === "TypeScript")).toHaveLength(1);
  });
});

// ─── redactSensitive ──────────────────────────────────────────────────────────

describe("redactSensitive", () => {
  it("redacts API keys", () => {
    expect(redactSensitive("key is sk-abc123def456")).not.toContain("sk-abc123def456");
  });

  it("redacts Bearer tokens", () => {
    expect(redactSensitive("Authorization: Bearer abcdef123456")).not.toContain("abcdef123456");
  });

  it("redacts passwords", () => {
    expect(redactSensitive("password: superSecret123")).not.toContain("superSecret123");
  });

  it("redacts emails", () => {
    expect(redactSensitive("contact me at user@example.com")).not.toContain("user@example.com");
  });

  it("redacts phone numbers", () => {
    expect(redactSensitive("call 555-123-4567")).not.toContain("555-123-4567");
  });

  // Fix M-2: secret formats beyond the original narrow "sk-"/Bearer/password set.
  it("redacts an Anthropic sk-ant- key", () => {
    expect(redactSensitive("key is sk-ant-api03-abcDEF123456")).not.toContain("sk-ant-api03-abcDEF123456");
  });

  it("redacts an AWS access key id", () => {
    expect(redactSensitive("AKIAIOSFODNN7EXAMPLE")).not.toContain("AKIAIOSFODNN7EXAMPLE");
  });

  it("redacts a GitHub personal access token (ghp_ prefix)", () => {
    expect(redactSensitive("token: ghp_1234567890abcdef1234567890abcdef1234")).not.toContain(
      "ghp_1234567890abcdef1234567890abcdef1234"
    );
  });

  it("redacts a GitHub fine-grained PAT (github_pat_ prefix)", () => {
    expect(redactSensitive("github_pat_11ABCDEFG0abcdefghijklmnop1234567890")).not.toContain(
      "github_pat_11ABCDEFG0abcdefghijklmnop1234567890"
    );
  });

  it("redacts a Google API key", () => {
    expect(redactSensitive("AIzaSyD-1234567890abcdefghijklmnopqrstuv")).not.toContain(
      "AIzaSyD-1234567890abcdefghijklmnopqrstuv"
    );
  });

  it("redacts a Slack token", () => {
    expect(redactSensitive("xoxb-123456789012-1234567890123-abcdefghijklmnopqrstuvwx")).not.toContain(
      "xoxb-123456789012-1234567890123-abcdefghijklmnopqrstuvwx"
    );
  });

  it("redacts a PEM private key block", () => {
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAK...\n-----END RSA PRIVATE KEY-----";
    expect(redactSensitive(pem)).not.toContain("MIIBOgIBAAJBAK");
  });

  it("redacts a JWT", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    expect(redactSensitive(jwt)).not.toContain(jwt);
  });

  it("redacts a generic api_key= assignment", () => {
    expect(redactSensitive("api_key=abcdef1234567890")).not.toContain("abcdef1234567890");
  });

  it("leaves ordinary text untouched", () => {
    expect(redactSensitive("we use the factory pattern for Express apps")).toBe(
      "we use the factory pattern for Express apps"
    );
  });
});

// ─── extractMemoryFromExecution ───────────────────────────────────────────────

describe("extractMemoryFromExecution", () => {
  it("extracts tech stack from node descriptions without an LLM runner", async () => {
    const log = makeLog();
    const plan = makePlan();
    log.append("PLAN_CREATED", "exec1", { goal: plan.goal, risk_level: plan.risk_level, node_count: 1, nodes: ["n1"], approved_by: "human" });
    const ctx = contextForProject("widget", ROOT);
    const result = await extractMemoryFromExecution("exec1", log, plan, ctx);
    expect(result.projectCandidates.techStack).toContain("TypeScript");
    expect(result.projectCandidates.techStack).toContain("Express");
  });

  it("extracts a success pattern reference when quality >= Gold", async () => {
    const log = makeLog();
    const plan = makePlan();
    log.append("AUDIT_PASS", "exec1", { audit_layer: "static" });
    log.append("AUDIT_PASS", "exec1", {
      audit_layer: "llm_judge",
      verification_state: "VERIFIED",
      reason_code: "verified_pass",
      required_layers: ["static", "llm_judge"],
      layers_run: ["static", "llm_judge"],
    });
    const ctx = contextForProject("widget", ROOT);
    const result = await extractMemoryFromExecution("exec1", log, plan, ctx);
    expect(result.projectCandidates.successPatterns).toEqual([
      { patternId: "pat_exec1", qualityScore: 100, usageCount: 1 },
    ]);
  });

  it("does not extract a success pattern when quality is below Gold", async () => {
    const log = makeLog();
    const plan = makePlan();
    log.append("AUDIT_PASS", "exec1", { audit_layer: "static" });
    log.append("AUDIT_FAIL", "exec1", { audit_layer: "llm_judge", remediation_action: "human_required" });
    log.append("AUDIT_FAIL", "exec1", { audit_layer: "consistency", remediation_action: "human_required" });
    const ctx = contextForProject("widget", ROOT);
    const result = await extractMemoryFromExecution("exec1", log, plan, ctx);
    expect(result.projectCandidates.successPatterns).toEqual([]);
  });

  it("extracts decisions from node descriptions mentioning architectural choices", async () => {
    const log = makeLog();
    const plan = makePlan({
      nodes: [
        {
          id: "n1",
          name: "auth",
          description: "We chose JWT auth instead of sessions for statelessness",
          type: "implement",
          depends_on: [],
          risk_level: "L2",
          estimated_tokens: 500,
        },
      ],
    });
    const ctx = contextForProject("widget", ROOT);
    const result = await extractMemoryFromExecution("exec1", log, plan, ctx);
    expect(result.projectCandidates.pastDecisions).toHaveLength(1);
    expect(result.projectCandidates.pastDecisions?.[0]?.executionId).toBe("exec1");
  });

  it("extracts acceptance criteria templates from SPEC_CONFIRMED", async () => {
    const log = makeLog();
    const plan = makePlan();
    log.append("SPEC_CONFIRMED", "exec1", {
      spec: { acceptanceCriteria: ["All endpoints return JSON", "Tests pass with >=90% coverage"] },
      rounds: 2,
      spec_hash: "abc",
    });
    const ctx = contextForProject("widget", ROOT);
    const result = await extractMemoryFromExecution("exec1", log, plan, ctx);
    expect(result.projectCandidates.acceptanceCriteriaTemplates).toContain("All endpoints return JSON");
  });

  it("extracts conventions via the injectable runner when output mentions 'we use'", async () => {
    const log = makeLog();
    const plan = makePlan();
    log.append("NODE_COMPLETED", "exec1", {
      node_id: "n1",
      node_name: "auth",
      status: "success",
      tokens_used: 100,
      input_tokens: 50,
      output_tokens: 50,
      tokens_estimated: false,
      model: "claude-sonnet-4-6",
      cost_usd: 0.01,
      output_preview: "we use the factory pattern for Express apps",
    });
    const ctx = contextForProject("widget", ROOT);
    const runner = async () =>
      JSON.stringify({ conventions: [{ category: "structure", description: "Use factory pattern for Express apps" }] });
    const result = await extractMemoryFromExecution("exec1", log, plan, ctx, runner);
    expect(result.projectCandidates.conventions).toHaveLength(1);
    expect(result.projectCandidates.conventions?.[0]?.category).toBe("structure");
  });

  it("skips convention extraction when no runner is supplied", async () => {
    const log = makeLog();
    const plan = makePlan();
    log.append("NODE_COMPLETED", "exec1", {
      node_id: "n1",
      node_name: "auth",
      status: "success",
      tokens_used: 100,
      input_tokens: 50,
      output_tokens: 50,
      tokens_estimated: false,
      model: "claude-sonnet-4-6",
      cost_usd: 0.01,
      output_preview: "convention: always use named exports",
    });
    const ctx = contextForProject("widget", ROOT);
    const result = await extractMemoryFromExecution("exec1", log, plan, ctx);
    expect(result.projectCandidates.conventions).toEqual([]);
  });

  it("redacts secrets out of extracted decisions", async () => {
    const log = makeLog();
    const plan = makePlan({
      nodes: [
        {
          id: "n1",
          name: "auth",
          description: "We chose token sk-abc123def456ghijk instead of plain sessions",
          type: "implement",
          depends_on: [],
          risk_level: "L2",
          estimated_tokens: 500,
        },
      ],
    });
    const ctx = contextForProject("widget", ROOT);
    const result = await extractMemoryFromExecution("exec1", log, plan, ctx);
    const desc = result.projectCandidates.pastDecisions?.[0]?.description ?? "";
    expect(desc).not.toContain("sk-abc123def456ghijk");
  });

  it("extracts model preferences from explicit NODE_STARTED hints", async () => {
    const log = makeLog();
    const plan = makePlan();
    log.append("NODE_STARTED", "exec1", {
      node_id: "n1",
      node_name: "auth",
      node_type: "implement",
      model: "claude-opus-4-8",
      model_source: "hint",
    });
    const ctx = contextForProject("widget", ROOT);
    const result = await extractMemoryFromExecution("exec1", log, plan, ctx);
    expect(result.personalCandidates.modelPreferences).toEqual({ implement: "claude-opus-4-8" });
  });
});

// ─── mergeProjectMemory ───────────────────────────────────────────────────────

describe("mergeProjectMemory", () => {
  it("unions and dedupes tech stack", () => {
    const existing = blankProjectMemory("widget");
    existing.techStack = ["TypeScript"];
    const merged = mergeProjectMemory(existing, { techStack: ["TypeScript", "React"] });
    expect(merged.techStack.sort()).toEqual(["React", "TypeScript"]);
  });

  it("increases confidence when a convention is seen again", () => {
    const existing = blankProjectMemory("widget");
    const conv: Convention = {
      id: "c1",
      category: "structure",
      description: "Use factory pattern",
      confidence: 0.5,
      lastSeen: "2026-01-01T00:00:00.000Z",
      seenCount: 1,
    };
    existing.conventions = [conv];
    const merged = mergeProjectMemory(existing, {
      conventions: [{ ...conv, id: "c2", confidence: 0.5, lastSeen: "2026-02-01T00:00:00.000Z" }],
    });
    const result = merged.conventions.find((c) => c.description === "Use factory pattern");
    expect(result?.confidence).toBeCloseTo(0.65);
    expect(result?.seenCount).toBe(2);
  });

  it("decays confidence for conventions not reconfirmed", () => {
    const existing = blankProjectMemory("widget");
    existing.conventions = [
      { id: "c1", category: "structure", description: "Use factory pattern", confidence: 0.5, lastSeen: "2026-01-01T00:00:00.000Z", seenCount: 3 },
    ];
    const merged = mergeProjectMemory(existing, { conventions: [] });
    expect(merged.conventions[0]?.confidence).toBeCloseTo(0.4);
  });

  it("prunes a low-confidence, rarely-seen convention", () => {
    const existing = blankProjectMemory("widget");
    existing.conventions = [
      { id: "c1", category: "structure", description: "stale rule", confidence: 0.05, lastSeen: "2026-01-01T00:00:00.000Z", seenCount: 1 },
    ];
    const merged = mergeProjectMemory(existing, { conventions: [] });
    expect(merged.conventions).toEqual([]);
  });

  it("appends decisions without dedup", () => {
    const existing = blankProjectMemory("widget");
    const decision = { id: "d1", description: "JWT over sessions", rationale: "stateless", madeAt: "2026-01-01T00:00:00.000Z", executionId: "exec1", confidence: 0.5 };
    const merged = mergeProjectMemory(existing, { pastDecisions: [decision] });
    expect(merged.pastDecisions).toHaveLength(1);
    const merged2 = mergeProjectMemory(merged, { pastDecisions: [decision] });
    expect(merged2.pastDecisions).toHaveLength(2);
  });

  it("increments usageCount for a repeated success pattern", () => {
    const existing = blankProjectMemory("widget");
    existing.successPatterns = [{ patternId: "pat_1", qualityScore: 80, usageCount: 1 }];
    const merged = mergeProjectMemory(existing, { successPatterns: [{ patternId: "pat_1", qualityScore: 85, usageCount: 1 }] });
    expect(merged.successPatterns).toEqual([{ patternId: "pat_1", qualityScore: 85, usageCount: 2 }]);
  });

  it("adds new acceptance criteria templates without duplicating existing ones", () => {
    const existing = blankProjectMemory("widget");
    existing.acceptanceCriteriaTemplates = ["All endpoints return JSON"];
    const merged = mergeProjectMemory(existing, {
      acceptanceCriteriaTemplates: ["All endpoints return JSON", "Tests pass"],
    });
    expect(merged.acceptanceCriteriaTemplates).toEqual(["All endpoints return JSON", "Tests pass"]);
  });
});

// ─── mergePersonalMemory ──────────────────────────────────────────────────────

describe("mergePersonalMemory", () => {
  it("overwrites communicationStyle when an explicit candidate is given", () => {
    const existing = blankPersonalMemory("user@example.com");
    const merged = mergePersonalMemory(existing, { communicationStyle: "terse" });
    expect(merged.communicationStyle).toBe("terse");
  });

  it("keeps existing communicationStyle when no candidate is given", () => {
    const existing = blankPersonalMemory("user@example.com");
    existing.communicationStyle = "verbose";
    const merged = mergePersonalMemory(existing, {});
    expect(merged.communicationStyle).toBe("verbose");
  });

  it("merges modelPreferences", () => {
    const existing = blankPersonalMemory("user@example.com");
    existing.modelPreferences = { implement: "claude-sonnet-4-6" };
    const merged = mergePersonalMemory(existing, { modelPreferences: { test: "claude-haiku-4-5" } });
    expect(merged.modelPreferences).toEqual({ implement: "claude-sonnet-4-6", test: "claude-haiku-4-5" });
  });

  it("dedupes shortcuts by trigger", () => {
    const existing = blankPersonalMemory("user@example.com");
    existing.shortcuts = [{ trigger: "add tests", meaning: "add vitest tests" }];
    const merged = mergePersonalMemory(existing, {
      shortcuts: [{ trigger: "add tests", meaning: "different meaning" }, { trigger: "ship it", meaning: "merge to main" }],
    });
    expect(merged.shortcuts).toHaveLength(2);
    expect(merged.shortcuts.find((s) => s.trigger === "add tests")?.meaning).toBe("add vitest tests");
  });

  it("unions domainExpertise", () => {
    const existing = blankPersonalMemory("user@example.com");
    existing.domainExpertise = ["TypeScript"];
    const merged = mergePersonalMemory(existing, { domainExpertise: ["TypeScript", "distributed systems"] });
    expect(merged.domainExpertise.sort()).toEqual(["TypeScript", "distributed systems"].sort());
  });

  // ─── autonomyPreference occurrence gate (fix M-4) ──────────────────────────

  it("does not adopt a new autonomyPreference on the first candidate observation", () => {
    const existing = blankPersonalMemory("user@example.com"); // default "guarded"
    const merged = mergePersonalMemory(existing, { autonomyPreference: "full" });
    expect(merged.autonomyPreference).toBe("guarded");
    expect(merged.pendingAutonomyPreference).toEqual({ value: "full", count: 1 });
  });

  it("does not adopt a new autonomyPreference on the second observation either", () => {
    const existing = blankPersonalMemory("user@example.com");
    const m1 = mergePersonalMemory(existing, { autonomyPreference: "full" });
    const m2 = mergePersonalMemory(m1, { autonomyPreference: "full" });
    expect(m2.autonomyPreference).toBe("guarded");
    expect(m2.pendingAutonomyPreference).toEqual({ value: "full", count: 2 });
  });

  it("adopts a new autonomyPreference once the same candidate repeats 3 times", () => {
    const existing = blankPersonalMemory("user@example.com");
    const m1 = mergePersonalMemory(existing, { autonomyPreference: "full" });
    const m2 = mergePersonalMemory(m1, { autonomyPreference: "full" });
    const m3 = mergePersonalMemory(m2, { autonomyPreference: "full" });
    expect(m3.autonomyPreference).toBe("full");
    expect(m3.pendingAutonomyPreference).toBeUndefined();
  });

  it("resets the pending count when a different candidate value interrupts the streak", () => {
    const existing = blankPersonalMemory("user@example.com");
    const m1 = mergePersonalMemory(existing, { autonomyPreference: "full" });
    const m2 = mergePersonalMemory(m1, { autonomyPreference: "manual" });
    expect(m2.autonomyPreference).toBe("guarded");
    expect(m2.pendingAutonomyPreference).toEqual({ value: "manual", count: 1 });
  });

  it("clears any pending candidate once a matching value is already stored", () => {
    const existing = blankPersonalMemory("user@example.com");
    const m1 = mergePersonalMemory(existing, { autonomyPreference: "full" });
    const m2 = mergePersonalMemory(m1, { autonomyPreference: "guarded" }); // matches existing default
    expect(m2.autonomyPreference).toBe("guarded");
    expect(m2.pendingAutonomyPreference).toBeUndefined();
  });

  it("leaves autonomyPreference and pending state untouched when no candidate is given", () => {
    const existing = blankPersonalMemory("user@example.com");
    const m1 = mergePersonalMemory(existing, { autonomyPreference: "full" });
    const m2 = mergePersonalMemory(m1, {});
    expect(m2.autonomyPreference).toBe("guarded");
    expect(m2.pendingAutonomyPreference).toEqual({ value: "full", count: 1 });
  });
});
