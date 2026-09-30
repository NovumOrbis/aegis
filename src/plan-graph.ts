/**
 * Aegis Orchestration Runtime — PlanGraph (v0.4.1, design: docs/design/orchestration-runtime.md)
 *
 * The graph-native plan model (R2). `planGraphFromDAG` lifts an existing
 * `DAGPlan` into a `PlanGraph`; `dagFromPlanGraph` lowers it back. The
 * existing engine (scheduler, policy-gate, execute-node) never sees a
 * PlanGraph — it always sees the lowered `DAGPlan` (R5).
 */

import { randomUUID } from "crypto";
import { validateDAG } from "./decomposer.js";
import type { RiskLevel, NodeType, DAGPlan, DAGNode, NodeExecutionAnnotation } from "./decomposer.js";
import type { ModelTier } from "./policy-gate.js";
import type { PlannerCapability, PolicyCapability } from "./node-capability-authority.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export type Capability = PolicyCapability;

export interface CapabilityGrant {
  capability: Capability;
  /** Requested grant. PolicyGate may downgrade (never upgrade) this. */
  requested: boolean;
  /** Optional free-text reason surfaced in the editor / approval UI. */
  reason?: string;
}

export type HumanGateKind =
  | "plan_approval"
  | "before_node"
  | "after_node"
  | "on_failure"
  | "manual_edit"
  | "choose_branch"
  | "approve_capability"
  | "rerun_node"
  | "branch_from_checkpoint"
  | "compare_outputs";

/** Type designed for editor/intervention milestones; the run-level plan_approval gate is live. */
export interface HumanGate {
  kind: HumanGateKind;
  /** Node this gate is anchored to (omitted for run-level gates like spec). */
  nodeId?: string;
  /** Stable id so a resolution can target exactly this gate instance. */
  id: string;
  /** Free-text prompt surfaced to the human in the UI. */
  prompt?: string;
}

/**
 * Everything about *how* a node runs, separated from *what* it is (name/desc/
 * type). Each live field maps to an existing DAGNode field on lower; the
 * reserved fields below are carried and persisted but dropped on lower in
 * v0.4.1 (§6.3 of the design doc) since the engine has no field for them yet.
 */
export interface NodeConfig {
  /** → DAGNode.model_hint. */
  modelHint?: ModelTier | string;
  /** → DAGNode.harness_hint. */
  harnessHint?: string;
  /** → DAGNode.risk_level. */
  riskLevel: RiskLevel;
  /** → DAGNode.estimated_tokens. */
  estimatedTokens?: number;
  /** → DAGNode.model_rationale. */
  modelRationale?: string;
  /** → DAGNode.executionPlan. */
  executionPlan?: NodeExecutionAnnotation;
  /** → DAGNode.required_capabilities; requirements are preserved through graph edits. */
  requiredCapabilities?: readonly PlannerCapability[];
  /**
   * → DAGNode.artifacts (PA-8). The declared artifact scope of a v3 implement
   * node, carried verbatim so it stays inside the plan hash the human approves.
   */
  artifacts?: readonly string[];

  // ── Reserved: carried & persisted in v0.4.1, NOT yet enforced ──
  providerFallbackChain?: string[];
  capabilityGrants?: CapabilityGrant[];
  humanGates?: HumanGate[];
}

/**
 * Per-node live state. Materialized state (R3): always rebuildable from the
 * audit log, never the source of truth.
 */
export interface NodeExecutionState {
  status:
    | "pending"
    | "running"
    | "completed"
    | "failed"
    | "blocked"
    | "timed_out"
    // reserved (not driven in v0.4.1):
    | "waiting_for_human"
    | "skipped";
  startedAt: string | null;
  completedAt: string | null;
  /** Measured (never estimated) once the node completes. */
  tokensUsed: number;
  costUsd: number | null;
  /** Concrete model id that actually ran, e.g. "claude-sonnet-4-6". */
  modelId: string | null;
  error: string | null;
}

export function blankNodeExecutionState(): NodeExecutionState {
  return {
    status: "pending",
    startedAt: null,
    completedAt: null,
    tokensUsed: 0,
    costUsd: null,
    modelId: null,
    error: null,
  };
}

/**
 * A node in the PlanGraph. On lower, the config folds back into the
 * DAGNode's model_hint / harness_hint / executionPlan fields, so the
 * existing engine sees exactly the shape it sees today.
 */
export interface GraphNode {
  id: string;              // "n1", "n2", … (same id space as DAGNode.id)
  name: string;
  description: string;
  type: NodeType;
  config: NodeConfig;
  /** Canvas layout. Absent for decomposer output; set once the editor arranges. */
  position?: { x: number; y: number };
  state: NodeExecutionState;
}

export interface GraphEdge {
  /** "<fromNodeId>→<toNodeId>" by convention; opaque to consumers. */
  id: string;
  from: string;            // source GraphNode.id (the dependency)
  to: string;              // target GraphNode.id (depends on `from`)
  /** v0.4.1: always "depends_on". Reserved kinds for the editor era. */
  kind: "depends_on" | "on_failure" | "conditional";
}

export interface GraphMetadata {
  project: string;
  createdAt: string;       // ISO-8601
  /** Monotonic counter bumped on every saved edit — the editor's optimistic-lock token. */
  version: number;
  /** Who/what produced this graph. */
  source: "decomposer" | "editor" | "imported";
  /** Free-form, additive. e.g. estimated total tokens, tags. */
  [key: string]: unknown;
}

/**
 * The canonical plan artifact (R2). A superset of DAGPlan: it carries the
 * same node set, but as graph nodes with explicit edges and rich per-node
 * config, plus optional layout for a future visual editor. A PlanGraph
 * always *lowers* to a DAGPlan that the existing scheduler / policy-gate /
 * execute-node consume unchanged (R5).
 */
export interface PlanGraph {
  /** "graph_<uuid>". Stable across edits; an edit bumps `metadata.version`. */
  id: string;
  /**
   * → DAGPlan.planVersion (PA-8 planner-format discriminator). Never confused
   * with `metadata.version`, which is the editor's edit counter.
   */
  planVersion?: number;
  /** Original user goal (verbatim), mirrored from the run / spec. */
  goal: string;
  /** Clarified one-paragraph statement, when a spec was confirmed. */
  refinedGoal?: string;
  /** Execution id of the confirmed RefinedSpec this graph was decomposed from. */
  specId?: string;
  /** Worst-case risk across nodes — mirrors DAGPlan.risk_level. */
  riskLevel: RiskLevel;
  nodes: GraphNode[];
  edges: GraphEdge[];
  metadata: GraphMetadata;
}

// ─── Lift: DAGPlan → PlanGraph ──────────────────────────────────────────────

export interface LiftMeta {
  project: string;
  specId?: string;
  refinedGoal?: string;
  source?: GraphMetadata["source"];
}

/** Lifts a DAGPlan into a PlanGraph (§6.1). Preserves dag.nodes order. */
export function planGraphFromDAG(dag: DAGPlan, meta: LiftMeta): PlanGraph {
  const nodes: GraphNode[] = dag.nodes.map(dn => {
    const config: NodeConfig = { riskLevel: dn.risk_level, estimatedTokens: dn.estimated_tokens };
    if (dn.model_hint !== undefined) config.modelHint = dn.model_hint;
    if (dn.harness_hint !== undefined) config.harnessHint = dn.harness_hint;
    if (dn.model_rationale !== undefined) config.modelRationale = dn.model_rationale;
    if (dn.executionPlan !== undefined) config.executionPlan = dn.executionPlan;
    if (dn.required_capabilities !== undefined) config.requiredCapabilities = [...dn.required_capabilities];
    if (dn.artifacts !== undefined) config.artifacts = [...dn.artifacts];
    return {
      id: dn.id,
      name: dn.name,
      description: dn.description,
      type: dn.type,
      config,
      state: blankNodeExecutionState(),
    };
  });

  const edges: GraphEdge[] = [];
  for (const dn of dag.nodes) {
    for (const dep of dn.depends_on) {
      edges.push({ id: `${dep}→${dn.id}`, from: dep, to: dn.id, kind: "depends_on" });
    }
  }

  const graph: PlanGraph = {
    id: `graph_${randomUUID()}`,
    goal: dag.goal,
    riskLevel: dag.risk_level,
    nodes,
    edges,
    metadata: {
      project: meta.project,
      createdAt: new Date().toISOString(),
      version: 1,
      source: meta.source ?? "decomposer",
    },
  };
  if (dag.planVersion !== undefined) graph.planVersion = dag.planVersion;
  if (meta.refinedGoal !== undefined) graph.refinedGoal = meta.refinedGoal;
  if (meta.specId !== undefined) graph.specId = meta.specId;
  return graph;
}

// ─── Lower: PlanGraph → DAGPlan ─────────────────────────────────────────────

/**
 * Lowers a PlanGraph into a DAGPlan (§6.2) — the shape the existing
 * scheduler / policy-gate / execute-node consume unchanged (R5).
 *
 * Validation (P2-3): rejects any GraphEdge.kind !== "depends_on" with a
 * clear error. "on_failure" / "conditional" are reserved-but-unimplemented
 * edge kinds — a graph that uses them cannot be lowered yet.
 *
 * Order guarantee: preserves graph.nodes order as the execution order.
 * Since Scheduler.getReadyNodes() iterates insertion order and caps at
 * maxConcurrency, node ordering in the graph IS execution order under
 * capped concurrency.
 *
 * The live requiredCapabilities field is preserved for the admission check,
 * and the PA-8 planVersion / per-node artifacts are preserved verbatim so the
 * lowered plan (and therefore computePlanHash) binds the declared scope.
 * The reserved NodeConfig fields (providerFallbackChain, capabilityGrants,
 * humanGates) have no DAGNode counterpart and are dropped here.
 */
export function dagFromPlanGraph(graph: PlanGraph): DAGPlan {
  for (const edge of graph.edges) {
    if (edge.kind !== "depends_on") {
      throw new Error(`unsupported edge kind for lowering: ${edge.kind}`);
    }
  }

  const nodes: DAGNode[] = graph.nodes.map(gn => {
    const depends_on = graph.edges
      .filter(e => e.to === gn.id && e.kind === "depends_on")
      .map(e => e.from);

    const node: DAGNode = {
      id: gn.id,
      name: gn.name,
      description: gn.description,
      type: gn.type,
      depends_on,
      risk_level: gn.config.riskLevel,
      estimated_tokens: gn.config.estimatedTokens ?? 1000,
    };
    if (gn.config.modelHint !== undefined) node.model_hint = gn.config.modelHint;
    if (gn.config.harnessHint !== undefined) node.harness_hint = gn.config.harnessHint;
    if (gn.config.modelRationale !== undefined) node.model_rationale = gn.config.modelRationale;
    if (gn.config.executionPlan !== undefined) node.executionPlan = gn.config.executionPlan;
    if (gn.config.requiredCapabilities !== undefined) node.required_capabilities = [...gn.config.requiredCapabilities];
    if (gn.config.artifacts !== undefined) node.artifacts = [...gn.config.artifacts];
    return node;
  });

  return {
    ...(graph.planVersion !== undefined ? { planVersion: graph.planVersion } : {}),
    goal: graph.goal,
    risk_level: graph.riskLevel,
    nodes,
  };
}

// ─── validatePlanGraph ──────────────────────────────────────────────────────

export type ValidatePlanGraphResult =
  | { ok: true; dag: DAGPlan }
  | { ok: false; error: string; code?: string };

const GRAPH_ID_RE_VALIDATE = /^graph_[A-Za-z0-9_-]+$/;
const NODE_ID_RE_VALIDATE = /^[a-zA-Z0-9_-]{1,32}$/;

/**
 * Three-phase validation before a PlanGraph is persisted or lowered (§5.3).
 *
 * Phase 1 — PlanGraph-level structural checks:
 *   graphId format, goal, node count/ids, duplicate ids, edge count, self-edges,
 *   missing edge endpoints, duplicate edges, unsupported edge kinds, position finiteness.
 * Phase 2 — lower via dagFromPlanGraph (must not throw after phase 1 passes).
 * Phase 3 — validateDAG on the lowered DAGPlan (cycles, types, risk fields).
 */
export function validatePlanGraph(graph: PlanGraph): ValidatePlanGraphResult {
  // Phase 1: PlanGraph-level checks.
  if (typeof graph !== "object" || graph === null) {
    return { ok: false, error: "graph must be an object" };
  }
  if (!GRAPH_ID_RE_VALIDATE.test(graph.id)) {
    return { ok: false, error: `invalid graphId: "${graph.id}"`, code: "invalid_graph_id" };
  }
  if (!graph.goal || graph.goal.trim().length === 0) {
    return { ok: false, error: "graph must have a non-empty goal" };
  }
  if (
    typeof graph.metadata !== "object" ||
    graph.metadata === null ||
    !Number.isFinite(graph.metadata.version)
  ) {
    return { ok: false, error: "graph.metadata must be an object with a numeric version" };
  }
  if (!Array.isArray(graph.nodes)) {
    return { ok: false, error: "graph.nodes must be an array" };
  }
  if (graph.nodes.length < 2) {
    return { ok: false, error: "graph must have at least 2 nodes" };
  }
  if (graph.nodes.length > 12) {
    return { ok: false, error: "graph must have at most 12 nodes" };
  }

  const nodeIdSet = new Set<string>();
  for (const node of graph.nodes) {
    if (typeof node !== "object" || node === null) {
      return { ok: false, error: "every node must be an object" };
    }
    if (!NODE_ID_RE_VALIDATE.test(node.id)) {
      return { ok: false, error: `node id "${node.id}" is invalid (must match ^[a-zA-Z0-9_-]{1,32}$)` };
    }
    if (nodeIdSet.has(node.id)) {
      return { ok: false, error: `duplicate node id: "${node.id}"` };
    }
    nodeIdSet.add(node.id);
    if (node.position !== undefined) {
      if (
        typeof node.position !== "object" ||
        node.position === null ||
        !Number.isFinite(node.position.x) ||
        !Number.isFinite(node.position.y)
      ) {
        return { ok: false, error: `node "${node.id}" position must be an object with finite x and y` };
      }
    }
  }

  if (!Array.isArray(graph.edges)) {
    return { ok: false, error: "graph.edges must be an array" };
  }
  if (graph.edges.length > 64) {
    return { ok: false, error: "graph must have at most 64 edges" };
  }

  const edgeKeySet = new Set<string>();
  for (const edge of graph.edges) {
    if (typeof edge !== "object" || edge === null) {
      return { ok: false, error: "every edge must be an object" };
    }
    if (edge.kind !== "depends_on") {
      return { ok: false, error: `unsupported edge kind: "${edge.kind}"`, code: "unsupported_edge_kind" };
    }
    if (edge.from === edge.to) {
      return { ok: false, error: `self-edge detected: node "${edge.from}" depends on itself` };
    }
    if (!nodeIdSet.has(edge.from)) {
      return { ok: false, error: `edge references unknown source node: "${edge.from}"` };
    }
    if (!nodeIdSet.has(edge.to)) {
      return { ok: false, error: `edge references unknown target node: "${edge.to}"` };
    }
    const edgeKey = `${edge.from}\x00${edge.to}\x00${edge.kind}`;
    if (edgeKeySet.has(edgeKey)) {
      return { ok: false, error: `duplicate edge: "${edge.from}" → "${edge.to}" (${edge.kind})` };
    }
    edgeKeySet.add(edgeKey);
  }

  // Phase 2: lower to DAGPlan (should not throw after phase 1 passes).
  let dag: DAGPlan;
  try {
    dag = dagFromPlanGraph(graph);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  // Phase 3: validateDAG on the lowered plan.
  const dagResult = validateDAG(dag);
  if (!dagResult.valid) {
    return { ok: false, error: dagResult.errors[0] ?? "invalid DAG" };
  }

  return { ok: true, dag };
}
