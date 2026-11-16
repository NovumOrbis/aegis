import { describe, it, expect } from "vitest";
import { checkConsistency, buildOutputList, type NodeOutput } from "./consistency-checker.js";
import type { DAGPlan } from "./decomposer.js";

const PLAN: DAGPlan = {
  goal: "Refactor auth",
  risk_level: "L2",
  nodes: [
    { id: "n1", name: "Research", description: "Research JWT", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 1000 },
    { id: "n2", name: "Implement", description: "Update auth.ts", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 3000 },
    { id: "n3", name: "Review", description: "Review the changes", type: "review", depends_on: ["n2"], risk_level: "L1", estimated_tokens: 1000 },
    { id: "n4", name: "Test", description: "Run tests", type: "test", depends_on: ["n2"], risk_level: "L1", estimated_tokens: 800 },
    { id: "n5", name: "Deliver", description: "Summarize", type: "deliver", depends_on: ["n3", "n4"], risk_level: "L1", estimated_tokens: 500 },
  ],
};

function makeOutputs(map: Record<string, string>): NodeOutput[] {
  return Object.entries(map).map(([nodeId, output]) => ({ nodeId, output }));
}

// ─── Missing upstream output ──────────────────────────────────────────────────

describe("missing_upstream_output", () => {
  it("passes when all upstream outputs present", () => {
    const outputs = makeOutputs({
      n1: "JWT research: stateless tokens are best for microservices.",
      n2: "Updated auth.ts to use JWT. Changed 3 files.",
      n3: "Review complete. No issues found. LGTM.",
    });
    const result = checkConsistency(outputs, PLAN);
    const missingIssues = result.issues.filter(i => i.type === "missing_upstream_output");
    expect(missingIssues).toHaveLength(0);
  });

  it("flags when a completed node's upstream has no output", () => {
    // n2 ran but n1's output is absent
    const outputs = makeOutputs({
      n2: "Updated auth.ts to use JWT. Changed 3 files.",
    });
    const result = checkConsistency(outputs, PLAN);
    const missing = result.issues.filter(i => i.type === "missing_upstream_output");
    expect(missing.length).toBeGreaterThan(0);
    expect(missing[0]!.nodeIds).toContain("n2");
    expect(missing[0]!.nodeIds).toContain("n1");
  });
});

// ─── Empty dependency ─────────────────────────────────────────────────────────

describe("empty_dependency", () => {
  it("flags when upstream output is too short to be useful", () => {
    const outputs = makeOutputs({
      n1: "ok",  // too short
      n2: "Updated auth.ts to use JWT tokens.",
    });
    const result = checkConsistency(outputs, PLAN);
    const empty = result.issues.filter(i => i.type === "empty_dependency");
    expect(empty.length).toBeGreaterThan(0);
  });

  it("does not flag outputs of adequate length", () => {
    const outputs = makeOutputs({
      n1: "JWT research: stateless tokens work well for distributed systems.",
      n2: "Updated auth.ts with JWT tokens. Modified config.json too.",
    });
    const result = checkConsistency(outputs, PLAN);
    expect(result.issues.filter(i => i.type === "empty_dependency")).toHaveLength(0);
  });
});

// ─── Contradiction detection ──────────────────────────────────────────────────

describe("contradiction", () => {
  // A keyword contradiction is a hint for a reader. It is reported under
  // `advisories` and never fails the check (AEG-009).
  it("reports a pass/fail keyword contradiction between two nodes as an advisory", () => {
    const outputs = makeOutputs({
      n3: "No issues found. All tests pass. LGTM.",
      n4: "3 tests failed: test_auth, test_login, test_jwt",
    });
    const result = checkConsistency(outputs, PLAN);
    expect((result.advisories ?? []).filter(i => i.type === "contradiction").length).toBeGreaterThan(0);
    expect(result.issues.filter(i => i.type === "contradiction")).toHaveLength(0);
  });

  it("AEG-009: \"0 failed\" beside \"passed\" does not fail the check", () => {
    const outputs = makeOutputs({
      n1: "Research complete. All 20 tests passed. No errors in the requirements.",
      n2: "Implementation complete. All 20 tests passed, 0 failed.",
    });
    const result = checkConsistency(outputs, PLAN);
    expect(result.passed).toBe(true);
    expect(result.issues).toEqual([]);
  });

  it("AEG-009: a structural issue still fails the check when an advisory is also present", () => {
    const outputs = makeOutputs({
      n1: "short",
      n2: "Implementation passed every check and the result is documented here.",
      n4: "The run failed one unrelated lint rule; details are in the notes.",
    });
    const result = checkConsistency(outputs, PLAN);
    expect(result.passed).toBe(false);
    expect(result.issues.map(i => i.type)).toContain("empty_dependency");
    expect(result.issues.map(i => i.type)).not.toContain("contradiction");
    expect((result.advisories ?? []).map(i => i.type)).toContain("contradiction");
  });

  it("AEG-009: a result without advisories carries no advisories key", () => {
    const result = checkConsistency(makeOutputs({ n1: "Research complete and written up in full detail." }), PLAN);
    expect("advisories" in result).toBe(false);
  });

  it("does not flag consistent outputs", () => {
    const outputs = makeOutputs({
      n3: "Review complete. Found 1 minor issue.",
      n4: "All tests passed. 42 tests ran.",
    });
    const result = checkConsistency(outputs, PLAN);
    expect(result.issues.filter(i => i.type === "contradiction")).toHaveLength(0);
    expect((result.advisories ?? []).filter(i => i.type === "contradiction")).toHaveLength(0);
  });

  it("reports a no-errors vs errors keyword contradiction as an advisory", () => {
    const outputs = makeOutputs({
      n2: "Updated auth.ts. No errors encountered.",
      n4: "2 errors found during testing.",
    });
    const result = checkConsistency(outputs, PLAN);
    expect((result.advisories ?? []).filter(i => i.type === "contradiction").length).toBeGreaterThan(0);
    expect(result.issues.filter(i => i.type === "contradiction")).toHaveLength(0);
  });
});

// ─── Overall result ────────────────────────────────────────────────────────────

describe("checkConsistency result", () => {
  it("passed=true when no issues", () => {
    const outputs = makeOutputs({
      n1: "JWT is stateless and scalable for microservices environments.",
      n2: "Updated auth.ts and config.json to use JWT. Migration complete.",
    });
    const result = checkConsistency(outputs, PLAN);
    expect(result.passed).toBe(result.issues.length === 0);
  });

  it("passed=false when issues exist", () => {
    const outputs = makeOutputs({
      n2: "Updated auth.ts to use JWT.",  // n1 output missing
    });
    const result = checkConsistency(outputs, PLAN);
    expect(result.passed).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
  });

  it("handles empty outputs list gracefully", () => {
    const result = checkConsistency([], PLAN);
    expect(result.passed).toBe(true);
    expect(result.issues).toHaveLength(0);
  });

  it("handles plan with no nodes gracefully", () => {
    const emptyPlan: DAGPlan = { ...PLAN, nodes: [] };
    const result = checkConsistency(makeOutputs({ n1: "output" }), emptyPlan);
    expect(result.passed).toBe(true);
  });
});

// ─── buildOutputList ──────────────────────────────────────────────────────────

describe("buildOutputList", () => {
  it("includes nodes that have output", () => {
    const store: Record<string, string> = { n1: "output for n1", n2: "output for n2" };
    const list = buildOutputList(["n1", "n2", "n3"], id => store[id] ?? null);
    expect(list).toHaveLength(2);
    expect(list.map(o => o.nodeId)).toContain("n1");
  });

  it("excludes nodes with no output", () => {
    const list = buildOutputList(["n1", "n2"], () => null);
    expect(list).toHaveLength(0);
  });
});
