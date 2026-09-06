/**
 * Tests for the v4.2 cold-start node context builder (design §B.3).
 */

import { describe, it, expect } from "vitest";
import { buildNodeContext, summarize } from "./node-context.js";
import type { DAGNode, DAGPlan } from "./decomposer.js";

function node(overrides: Partial<DAGNode> = {}): DAGNode {
  return {
    id: "n2", name: "Implement API", description: "Build the CRUD handlers",
    type: "implement", depends_on: [], risk_level: "L2", estimated_tokens: 3000, ...overrides,
  };
}
function plan(nodes: DAGNode[]): DAGPlan {
  return { goal: "g", risk_level: "L2", nodes };
}

describe("summarize", () => {
  it("returns short text unchanged", () => {
    expect(summarize("hello")).toBe("hello");
  });
  it("truncates long text with a marker", () => {
    const long = "x".repeat(2000);
    const s = summarize(long, 100);
    expect(s.length).toBeLessThan(long.length);
    expect(s).toMatch(/summarized: 2000 chars total/);
  });
});

describe("buildNodeContext", () => {
  it("includes the node description and name", () => {
    const n = node();
    const ctx = buildNodeContext(n, plan([n]), { outputsDir: "/tmp/none", readOutput: () => null });
    expect(ctx).toContain("Implement API");
    expect(ctx).toContain("Build the CRUD handlers");
  });

  it("includes the canonical goal and keeps the node description scoped", () => {
    const n = node({ type: "review", description: 'Compare source and tests; numeric strings must return null.' });
    const p = { ...plan([n]), goal: 'Port inputs: numeric strings such as "80" and "0" are rejected and return null.' };
    const ctx = buildNodeContext(n, p, { outputsDir: "/tmp/none", readOutput: () => null });
    expect(ctx).toContain("## Authoritative approved goal");
    expect(ctx).toContain(p.goal);
    expect(ctx).toContain("## Scoped node responsibility");
    expect(ctx).toContain(n.description);
    expect(ctx).not.toContain("## Upstream results");
  });

  it("a no-dependency node gets a clean context (no upstream section)", () => {
    const n = node({ depends_on: [] });
    const ctx = buildNodeContext(n, plan([n]), { outputsDir: "/tmp/none", readOutput: () => null });
    expect(ctx).not.toContain("Upstream results");
  });

  it("includes dependency outputs read from the output files", () => {
    const dep = node({ id: "n1", name: "Research", description: "research", depends_on: [] });
    const n = node({ id: "n2", depends_on: ["n1"] });
    const ctx = buildNodeContext(n, plan([dep, n]), {
      outputsDir: "/tmp/none",
      readOutput: (id) => (id === "n1" ? "JWT is the recommended approach." : null),
    });
    expect(ctx).toContain("Upstream results you depend on");
    expect(ctx).toContain("n1 (Research)");
    expect(ctx).toContain("JWT is the recommended approach.");
  });

  it("keeps dependency output below the canonical goal", () => {
    const dep = node({ id: "n1", name: "Research", description: "research", depends_on: [] });
    const n = node({ id: "n2", depends_on: ["n1"] });
    const p = { ...plan([dep, n]), goal: 'Numeric strings such as "80" are rejected and return null.' };
    const ctx = buildNodeContext(n, p, {
      outputsDir: "/tmp/none",
      readOutput: () => 'Conflicting upstream suggestion: accept "80" as port 80.',
    });
    expect(ctx.indexOf("## Authoritative approved goal")).toBeLessThan(ctx.indexOf(p.goal));
    expect(ctx.indexOf(p.goal)).toBeLessThan(ctx.indexOf("## Upstream results"));
    expect(ctx).toContain("supporting evidence only");
    expect(ctx).toContain('Conflicting upstream suggestion: accept "80" as port 80.');
  });

  it("summarizes a long dependency output", () => {
    const dep = node({ id: "n1", depends_on: [] });
    const n = node({ id: "n2", depends_on: ["n1"] });
    const long = "y".repeat(5000);
    const ctx = buildNodeContext(n, plan([dep, n]), {
      outputsDir: "/tmp/none",
      maxDepChars: 200,
      readOutput: () => long,
    });
    expect(ctx).toMatch(/summarized: 5000 chars total/);
    expect(ctx).not.toContain("y".repeat(5000));
  });

  it("notes a missing dependency output instead of failing", () => {
    const dep = node({ id: "n1", depends_on: [] });
    const n = node({ id: "n2", depends_on: ["n1"] });
    const ctx = buildNodeContext(n, plan([dep, n]), { outputsDir: "/tmp/none", readOutput: () => null });
    expect(ctx).toContain("(no output recorded)");
  });

  it("lists sub-task file scopes when present", () => {
    const n = node({
      executionPlan: {
        strategy: "parallel-split",
        subTasks: [
          { subId: "n2.a", scope: ["src/auth.ts"], role: "worker", description: "auth" },
          { subId: "n2.b", scope: ["src/routes.ts"], role: "worker", description: "routes" },
        ],
      },
    });
    const ctx = buildNodeContext(n, plan([n]), { outputsDir: "/tmp/none", readOutput: () => null });
    expect(ctx).toContain("Files in scope");
    expect(ctx).toContain("src/auth.ts");
    expect(ctx).toContain("src/routes.ts");
  });
});
