/**
 * PatternStore — two-tier (project-local + shared) pattern lookup (design D3/§8).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, rmSync } from "fs";
import { PatternStore, extractKeywords, type SplitPattern } from "./pattern-store.js";
import { fingerprintTask, type Pattern } from "./pattern-extractor.js";
import { contextForProject } from "./project-context.js";
import type { DAGPlan } from "./decomposer.js";

const ROOT = ".aegis/test-pattern-sharing";
const PROJECT_PATH = `${ROOT}/projects/widget/patterns.jsonl`;
const SHARED_PATH = `${ROOT}/shared-patterns.jsonl`;

function cleanup() {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
}
beforeEach(cleanup);
afterEach(cleanup);

const GOAL = "refactor auth module to use JWT tokens";

function dag(): DAGPlan {
  return {
    goal: GOAL,
    risk_level: "L2",
    nodes: [{ id: "n1", name: "N1", description: "d", type: "implement", depends_on: [], risk_level: "L2", estimated_tokens: 1000 }],
  };
}

function buildPattern(overrides: Partial<Pattern> = {}): Pattern {
  return {
    id: "lpat_1",
    type: "learned_pattern",
    goal: GOAL,
    fingerprint: fingerprintTask(GOAL),
    dag: dag(),
    agentAssignments: {},
    approvalStrategy: { humanRequiredNodes: [], remediatedNodes: [] },
    qualityScore: 90,
    tokenCost: 1000,
    durationSeconds: 10,
    riskLevel: "L2",
    executionId: "exec_1",
    extractedAt: new Date().toISOString(),
    reuseCount: 0,
    ...overrides,
  };
}

function buildSplitPattern(overrides: Partial<SplitPattern> = {}): SplitPattern {
  return {
    type: "split_pattern",
    id: "split_1",
    taskType: "implement",
    goalFingerprint: extractKeywords("implement authentication login session middleware"),
    splitStrategy: [{ subId: "n1.a", scope: ["auth/login.ts"], role: "worker", description: "build login" }],
    alignmentScore: 94,
    qualityScore: 88,
    tokenCost: 4200,
    reuseCount: 0,
    extractedAt: new Date().toISOString(),
    executionId: "exec_1",
    ...overrides,
  };
}

describe("PatternStore — findLearnedPattern shared-tier fallback", () => {
  it("finds a pattern in the shared store when the project store has no match", () => {
    const shared = new PatternStore(SHARED_PATH);
    shared.save(buildPattern());

    const project = new PatternStore(PROJECT_PATH, SHARED_PATH);
    const match = project.findLearnedPattern(GOAL);
    expect(match).not.toBeNull();
    expect(match!.pattern.id).toBe("lpat_1");
  });

  it("a project-local match wins over a shared match, even with a lower similarity", () => {
    const shared = new PatternStore(SHARED_PATH);
    shared.save(buildPattern({ id: "shared_pat" }));

    const project = new PatternStore(PROJECT_PATH, SHARED_PATH);
    project.save(buildPattern({ id: "local_pat" }));

    const match = project.findLearnedPattern(GOAL);
    expect(match!.pattern.id).toBe("local_pat");
  });

  it("returns null when neither tier has a match", () => {
    const project = new PatternStore(PROJECT_PATH, SHARED_PATH);
    expect(project.findLearnedPattern("totally unrelated goal about pizza")).toBeNull();
  });

  it("without a sharedPath, never consults a shared store (pre-v4.0 single-tier behavior)", () => {
    const shared = new PatternStore(SHARED_PATH);
    shared.save(buildPattern());

    const project = new PatternStore(PROJECT_PATH); // no sharedPath
    expect(project.findLearnedPattern(GOAL)).toBeNull();
  });
});

describe("PatternStore — findSplitPattern shared-tier fallback", () => {
  it("finds a split pattern in the shared store when the project store has no match", () => {
    const shared = new PatternStore(SHARED_PATH);
    shared.saveSplitPattern(buildSplitPattern());

    const project = new PatternStore(PROJECT_PATH, SHARED_PATH);
    const found = project.findSplitPattern(extractKeywords("implement authentication login session middleware"));
    expect(found).not.toBeNull();
    expect(found!.id).toBe("split_1");
  });

  it("a project-local split pattern wins over a shared one", () => {
    const shared = new PatternStore(SHARED_PATH);
    shared.saveSplitPattern(buildSplitPattern({ id: "shared_split" }));

    const project = new PatternStore(PROJECT_PATH, SHARED_PATH);
    project.saveSplitPattern(buildSplitPattern({ id: "local_split" }));

    const found = project.findSplitPattern(extractKeywords("implement authentication login session middleware"));
    expect(found!.id).toBe("local_split");
  });
});

describe("PatternStore.sharePattern", () => {
  it("copies a project pattern into the shared store", () => {
    const ctx = contextForProject("widget", ROOT);
    const project = new PatternStore(PROJECT_PATH, ctx.sharedPatternsPath);
    project.save(buildPattern());

    project.sharePattern("lpat_1", ctx);

    const shared = new PatternStore(ctx.sharedPatternsPath);
    expect(shared.getLearnedPatterns().map((p) => p.id)).toContain("lpat_1");
  });

  it("shared split patterns become visible to findSplitPattern on a sibling project store", () => {
    const ctxA = contextForProject("widget", ROOT);
    const storeA = new PatternStore(ctxA.patternsPath, ctxA.sharedPatternsPath);
    storeA.saveSplitPattern(buildSplitPattern());
    storeA.sharePattern("split_1", ctxA);

    const ctxB = contextForProject("gadget", ROOT);
    const storeB = new PatternStore(ctxB.patternsPath, ctxB.sharedPatternsPath);
    const found = storeB.findSplitPattern(extractKeywords("implement authentication login session middleware"));
    expect(found).not.toBeNull();
    expect(found!.id).toBe("split_1");
  });

  it("throws when sharing a pattern id that doesn't exist in this store", () => {
    const ctx = contextForProject("widget", ROOT);
    const project = new PatternStore(PROJECT_PATH, ctx.sharedPatternsPath);
    expect(() => project.sharePattern("nonexistent", ctx)).toThrow(/no pattern with id/);
  });
});
