import { describe, it, expect } from "vitest";
import { validateDAG } from "./decomposer.js";
import type { DAGPlan } from "./decomposer.js";
import {
  planGraphFromDAG,
  dagFromPlanGraph,
  blankNodeExecutionState,
  type PlanGraph,
} from "./plan-graph.js";

function samplePlan(): DAGPlan {
  return {
    goal: "Build a REST API",
    risk_level: "L2",
    nodes: [
      {
        id: "n1",
        name: "Design schema",
        description: "Design the DB schema",
        type: "research",
        depends_on: [],
        risk_level: "L1",
        estimated_tokens: 1500,
        model_hint: "sonnet",
        harness_hint: "claude",
        model_rationale: "straightforward research task",
      },
      {
        id: "n2",
        name: "Implement endpoints",
        description: "Implement CRUD endpoints",
        type: "implement",
        depends_on: ["n1"],
        risk_level: "L2",
        estimated_tokens: 4000,
      },
      {
        id: "n3",
        name: "Write tests",
        description: "Add integration tests",
        type: "test",
        depends_on: ["n2"],
        risk_level: "L2",
        estimated_tokens: 2000,
      },
    ],
  };
}

describe("planGraphFromDAG (lift)", () => {
  it("preserves node order", () => {
    const dag = samplePlan();
    const graph = planGraphFromDAG(dag, { project: "myapp" });
    expect(graph.nodes.map(n => n.id)).toEqual(["n1", "n2", "n3"]);
  });

  it("preserves every DAGNode execution field via config", () => {
    const dag = samplePlan();
    const graph = planGraphFromDAG(dag, { project: "myapp" });
    const n1 = graph.nodes[0]!;
    expect(n1.config.modelHint).toBe("sonnet");
    expect(n1.config.harnessHint).toBe("claude");
    expect(n1.config.riskLevel).toBe("L1");
    expect(n1.config.estimatedTokens).toBe(1500);
    expect(n1.config.modelRationale).toBe("straightforward research task");
  });

  it("derives explicit depends_on edges", () => {
    const dag = samplePlan();
    const graph = planGraphFromDAG(dag, { project: "myapp" });
    expect(graph.edges).toEqual([
      { id: "n1→n2", from: "n1", to: "n2", kind: "depends_on" },
      { id: "n2→n3", from: "n2", to: "n3", kind: "depends_on" },
    ]);
  });

  it("stamps a blank NodeExecutionState for every node", () => {
    const dag = samplePlan();
    const graph = planGraphFromDAG(dag, { project: "myapp" });
    for (const n of graph.nodes) expect(n.state).toEqual(blankNodeExecutionState());
  });

  it("stamps metadata with version 1 and source decomposer", () => {
    const graph = planGraphFromDAG(samplePlan(), { project: "myapp" });
    expect(graph.metadata.version).toBe(1);
    expect(graph.metadata.source).toBe("decomposer");
    expect(graph.metadata.project).toBe("myapp");
  });

  it("mirrors goal and riskLevel from the DAGPlan", () => {
    const graph = planGraphFromDAG(samplePlan(), { project: "myapp" });
    expect(graph.goal).toBe("Build a REST API");
    expect(graph.riskLevel).toBe("L2");
  });

  it("carries specId / refinedGoal through meta", () => {
    const graph = planGraphFromDAG(samplePlan(), {
      project: "myapp",
      specId: "exec_abc123",
      refinedGoal: "Build a REST API with JWT auth",
    });
    expect(graph.specId).toBe("exec_abc123");
    expect(graph.refinedGoal).toBe("Build a REST API with JWT auth");
  });

  it("generates a unique graph_ id each call", () => {
    const g1 = planGraphFromDAG(samplePlan(), { project: "myapp" });
    const g2 = planGraphFromDAG(samplePlan(), { project: "myapp" });
    expect(g1.id).toMatch(/^graph_/);
    expect(g1.id).not.toBe(g2.id);
  });
});

describe("dagFromPlanGraph (lower)", () => {
  it("round-trips and preserves every DAGNode execution field", () => {
    const dag = samplePlan();
    const graph = planGraphFromDAG(dag, { project: "myapp" });
    const lowered = dagFromPlanGraph(graph);
    expect(lowered.nodes[0]!.model_hint).toBe("sonnet");
    expect(lowered.nodes[0]!.harness_hint).toBe("claude");
    expect(lowered.nodes[0]!.model_rationale).toBe("straightforward research task");
    expect(lowered.nodes[1]!.depends_on).toEqual(["n1"]);
    expect(lowered.nodes[2]!.depends_on).toEqual(["n2"]);
  });

  it("round-trip result passes validateDAG whenever the source plan was valid", () => {
    const dag = samplePlan();
    expect(validateDAG(dag).valid).toBe(true);
    const graph = planGraphFromDAG(dag, { project: "myapp" });
    const lowered = dagFromPlanGraph(graph);
    expect(validateDAG(lowered).valid).toBe(true);
  });

  it("preserves node execution order at maxConcurrency=1 equivalent (graph.nodes order)", () => {
    const dag = samplePlan();
    const graph = planGraphFromDAG(dag, { project: "myapp" });
    const lowered = dagFromPlanGraph(graph);
    expect(lowered.nodes.map(n => n.id)).toEqual(graph.nodes.map(n => n.id));
    expect(lowered.nodes.map(n => n.id)).toEqual(["n1", "n2", "n3"]);
  });

  it("drops providerFallbackChain, capabilityGrants, humanGates on lower", () => {
    const dag = samplePlan();
    const graph = planGraphFromDAG(dag, { project: "myapp" });
    graph.nodes[0]!.config.providerFallbackChain = ["anthropic", "openai"];
    graph.nodes[0]!.config.capabilityGrants = [{ capability: "shell", requested: true }];
    graph.nodes[0]!.config.humanGates = [{ kind: "before_node", id: "gate1" }];

    const lowered = dagFromPlanGraph(graph);
    const loweredNode = lowered.nodes[0] as unknown as Record<string, unknown>;
    expect(loweredNode.providerFallbackChain).toBeUndefined();
    expect(loweredNode.capabilityGrants).toBeUndefined();
    expect(loweredNode.humanGates).toBeUndefined();
  });

  it("rejects a non-depends_on edge kind with a clear error", () => {
    const dag = samplePlan();
    const graph = planGraphFromDAG(dag, { project: "myapp" });
    graph.edges[0] = { ...graph.edges[0]!, kind: "on_failure" };
    expect(() => dagFromPlanGraph(graph)).toThrow(/unsupported edge kind/);
  });

  it("rejects a conditional edge kind too", () => {
    const dag = samplePlan();
    const graph = planGraphFromDAG(dag, { project: "myapp" });
    graph.edges[1] = { ...graph.edges[1]!, kind: "conditional" };
    expect(() => dagFromPlanGraph(graph)).toThrow(/unsupported edge kind/);
  });

  it("defaults estimated_tokens to 1000 when absent", () => {
    const graph: PlanGraph = planGraphFromDAG(samplePlan(), { project: "myapp" });
    delete graph.nodes[0]!.config.estimatedTokens;
    const lowered = dagFromPlanGraph(graph);
    expect(lowered.nodes[0]!.estimated_tokens).toBe(1000);
  });

  it("omits optional hint fields entirely when absent (no undefined keys)", () => {
    const graph: PlanGraph = planGraphFromDAG(samplePlan(), { project: "myapp" });
    const lowered = dagFromPlanGraph(graph);
    // n2/n3 had no model_hint/harness_hint/model_rationale in the source fixture
    expect("model_hint" in lowered.nodes[1]!).toBe(false);
    expect("harness_hint" in lowered.nodes[1]!).toBe(false);
    expect("model_rationale" in lowered.nodes[1]!).toBe(false);
  });

  it("handles a node with multiple dependencies (fan-in)", () => {
    const dag: DAGPlan = {
      goal: "fan-in",
      risk_level: "L2",
      nodes: [
        { id: "n1", name: "a", description: "a", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100 },
        { id: "n2", name: "b", description: "b", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100 },
        { id: "n3", name: "c", description: "c", type: "implement", depends_on: ["n1", "n2"], risk_level: "L2", estimated_tokens: 100 },
      ],
    };
    const graph = planGraphFromDAG(dag, { project: "p" });
    const lowered = dagFromPlanGraph(graph);
    expect(lowered.nodes[2]!.depends_on.sort()).toEqual(["n1", "n2"]);
  });
});
