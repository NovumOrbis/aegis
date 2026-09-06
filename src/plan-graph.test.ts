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
        required_capabilities: ["fileRead"],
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
        required_capabilities: ["fileRead", "fileWrite"],
      },
      {
        id: "n3",
        name: "Write tests",
        description: "Add integration tests",
        type: "test",
        depends_on: ["n2"],
        risk_level: "L2",
        estimated_tokens: 2000,
        required_capabilities: ["fileRead"],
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

  it("round-trips required capabilities as live admission data", () => {
    const dag = samplePlan();
    dag.nodes[0]!.required_capabilities = ["fileRead"];
    dag.nodes[1]!.required_capabilities = ["fileRead", "fileWrite"];
    dag.nodes[2]!.required_capabilities = [];

    const graph = planGraphFromDAG(dag, { project: "myapp" });
    expect(graph.nodes.map(n => n.config.requiredCapabilities)).toEqual([
      ["fileRead"],
      ["fileRead", "fileWrite"],
      [],
    ]);

    const lowered = dagFromPlanGraph(graph);
    expect(lowered.nodes.map(n => n.required_capabilities)).toEqual([
      ["fileRead"],
      ["fileRead", "fileWrite"],
      [],
    ]);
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

import { validatePlanGraph } from "./plan-graph.js";
import type { ValidatePlanGraphResult } from "./plan-graph.js";

function validGraph(): PlanGraph {
  return planGraphFromDAG(samplePlan(), { project: "myapp" });
}

describe("validatePlanGraph", () => {
  it("accepts a valid 3-node graph and returns the lowered DAGPlan", () => {
    const result = validatePlanGraph(validGraph());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.dag.nodes).toHaveLength(3);
      expect(result.dag.goal).toBe("Build a REST API");
    }
  });

  it("rejects a graph with an invalid graphId (no graph_ prefix)", () => {
    const g = validGraph();
    g.id = "bad-id";
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("invalid_graph_id");
      expect(result.error).toMatch(/invalid graphId/);
    }
  });

  it("rejects a graph with path-traversal graphId", () => {
    const g = validGraph();
    g.id = "../../etc/passwd";
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("invalid_graph_id");
  });

  it("rejects a graph with an empty goal", () => {
    const g = validGraph();
    g.goal = "  ";
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/non-empty goal/);
  });

  it("rejects a graph with only 1 node", () => {
    const g = validGraph();
    g.nodes = [g.nodes[0]!];
    g.edges = [];
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/at least 2 nodes/);
  });

  it("rejects a graph with 13 nodes (> 12 limit)", () => {
    const dag = samplePlan();
    // Build 13 nodes
    dag.nodes = Array.from({ length: 13 }, (_, i) => ({
      id: `n${i + 1}`,
      name: `Node ${i + 1}`,
      description: `desc`,
      type: "research" as const,
      depends_on: [],
      risk_level: "L1" as const,
      estimated_tokens: 100,
    }));
    const g = planGraphFromDAG(dag, { project: "myapp" });
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/at most 12 nodes/);
  });

  it("rejects a node id with invalid characters (spaces)", () => {
    const g = validGraph();
    g.nodes[0] = { ...g.nodes[0]!, id: "bad id" };
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/invalid/i);
  });

  it("rejects a node id that is too long (> 32 chars)", () => {
    const g = validGraph();
    g.nodes[0] = { ...g.nodes[0]!, id: "a".repeat(33) };
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/invalid/i);
  });

  it("rejects duplicate node ids", () => {
    const g = validGraph();
    g.nodes[1] = { ...g.nodes[1]!, id: g.nodes[0]!.id };
    g.edges = [];
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/duplicate node id/);
  });

  it("rejects a non-depends_on edge kind with code unsupported_edge_kind", () => {
    const g = validGraph();
    g.edges[0] = { ...g.edges[0]!, kind: "on_failure" };
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("unsupported_edge_kind");
      expect(result.error).toMatch(/on_failure/);
    }
  });

  it("rejects a conditional edge kind too", () => {
    const g = validGraph();
    g.edges[0] = { ...g.edges[0]!, kind: "conditional" };
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("unsupported_edge_kind");
  });

  it("rejects a self-edge (from === to)", () => {
    const g = validGraph();
    g.edges.push({ id: "n1→n1", from: "n1", to: "n1", kind: "depends_on" });
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/self-edge/);
  });

  it("rejects an edge referencing an unknown source node", () => {
    const g = validGraph();
    g.edges.push({ id: "nX→n1", from: "nX", to: "n1", kind: "depends_on" });
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/unknown source node/);
  });

  it("rejects an edge referencing an unknown target node", () => {
    const g = validGraph();
    g.edges.push({ id: "n1→nY", from: "n1", to: "nY", kind: "depends_on" });
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/unknown target node/);
  });

  it("rejects duplicate edges (same from/to/kind)", () => {
    const g = validGraph();
    g.edges.push({ ...g.edges[0]! });
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/duplicate edge/);
  });

  it("rejects more than 64 edges", () => {
    const g = validGraph();
    // Add 63 fake-unique edges beyond the valid ones (we only have 2 real nodes
    // plus a third, so just fill edges array past 64 limit with plausible data)
    g.edges = Array.from({ length: 65 }, (_, i) => ({
      id: `e${i}`,
      from: "n1",
      to: "n2",
      kind: "depends_on" as const,
    }));
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/at most 64 edges/);
  });

  it("rejects NaN in node position.x", () => {
    const g = validGraph();
    g.nodes[0] = { ...g.nodes[0]!, position: { x: NaN, y: 0 } };
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/finite/);
  });

  it("rejects Infinity in node position.y", () => {
    const g = validGraph();
    g.nodes[0] = { ...g.nodes[0]!, position: { x: 10, y: Infinity } };
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/finite/);
  });

  it("accepts a graph with finite position values", () => {
    const g = validGraph();
    g.nodes[0] = { ...g.nodes[0]!, position: { x: 100.5, y: -200 } };
    expect(validatePlanGraph(g).ok).toBe(true);
  });

  it("catches cycles via validateDAG phase (phase 3)", () => {
    const dag = samplePlan();
    // Create cycle: n1 depends on n2, n2 depends on n1
    dag.nodes[0]!.depends_on = ["n2"];
    dag.nodes[1]!.depends_on = ["n1"];
    const g = planGraphFromDAG(dag, { project: "myapp" });
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/cycle/i);
  });

  it("catches unknown node type via validateDAG phase (phase 3)", () => {
    const g = validGraph();
    (g.nodes[0]! as any).type = "unknown_type";
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/invalid type/);
  });

  it("returns ok:true and a valid dag for the 2-node minimum case", () => {
    const dag: import("./decomposer.js").DAGPlan = {
      goal: "two node minimum",
      risk_level: "L1",
      nodes: [
        { id: "n1", name: "a", description: "do a", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100 },
        { id: "n2", name: "b", description: "do b", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 100 },
      ],
    };
    const g = planGraphFromDAG(dag, { project: "p" });
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.dag.nodes).toHaveLength(2);
  });
});

describe("validatePlanGraph — hardening against malformed input (audit C1/H2)", () => {
  it("rejects node.position: null without throwing (C1 repro)", () => {
    const g = validGraph();
    g.nodes[0] = { ...g.nodes[0]!, position: null as unknown as { x: number; y: number } };
    let result: ReturnType<typeof validatePlanGraph> | undefined;
    expect(() => { result = validatePlanGraph(g); }).not.toThrow();
    expect(result!.ok).toBe(false);
    if (!result!.ok) expect(result!.error).toMatch(/position must be an object/);
  });

  it("rejects node.position: a non-object primitive (number) without throwing", () => {
    const g = validGraph();
    g.nodes[0] = { ...g.nodes[0]!, position: 42 as unknown as { x: number; y: number } };
    expect(() => validatePlanGraph(g)).not.toThrow();
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(false);
  });

  it("rejects a null edge entry without throwing", () => {
    const g = validGraph();
    g.edges[0] = null as unknown as (typeof g.edges)[number];
    expect(() => validatePlanGraph(g)).not.toThrow();
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/edge must be an object/);
  });

  it("rejects a null node entry without throwing", () => {
    const g = validGraph();
    g.nodes[0] = null as unknown as (typeof g.nodes)[number];
    expect(() => validatePlanGraph(g)).not.toThrow();
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/node must be an object/);
  });

  it("rejects a graph with no metadata field (H2 repro)", () => {
    const g = validGraph();
    const withoutMetadata = { ...g } as Partial<PlanGraph>;
    delete withoutMetadata.metadata;
    const result = validatePlanGraph(withoutMetadata as PlanGraph);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/metadata must be an object/);
  });

  it("rejects a graph with metadata.version as a non-numeric string", () => {
    const g = validGraph();
    g.metadata = { ...g.metadata, version: "1" as unknown as number };
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/numeric version/);
  });

  it("rejects a graph with metadata: null", () => {
    const g = validGraph();
    (g as unknown as { metadata: null }).metadata = null;
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/metadata must be an object/);
  });

  it("accepts a well-formed graph with metadata and finite positions (no regression)", () => {
    const g = validGraph();
    g.nodes[0] = { ...g.nodes[0]!, position: { x: 1, y: 2 } };
    const result = validatePlanGraph(g);
    expect(result.ok).toBe(true);
  });
});
