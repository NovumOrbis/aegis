> **Historical record — partly implemented.**
> Written 2026-06-28–2026-08-01 during private development of Aegis (June 2026 design for the graph-native run model, targeting what was then called v0.4.1; the text carries edits up to August 2026, before the v4.0.0-preview line). Reproduced from the development history as it stood in the v4.0.0-preview.1 source snapshot; the text below the line is the original, with only the edits listed here.
> It records a design as proposed at the time. It is not a description of the current code, not a roadmap, and not a claim that the current snapshot was verified against it. Version numbers and future work named in it (including the ROADMAP v5.x items) are plans of that time, none of which is a commitment. Aegis is an experimental reference implementation whose active development has stopped.
>
> **Differences from the current tree** (checked against the source on 2026-11-11, by reading code, not by running it):
> - The status line "DESIGN — proposed, not yet approved. Zero runtime code" no longer applies. The types and runtime exist, as flat modules in `src/` rather than under `src/runtime/`: `src/plan-graph.ts` (`PlanGraph`, `planGraphFromDAG` line 195, `dagFromPlanGraph` line 261), `src/run-store.ts` (`RunRecord`, `RunStatus`, store functions, `rebuildRun`), `src/orchestration-runtime.ts` (`startRun`, `resolveGate`, the `OrchestrationRuntime` interface at line 245). The store is a set of functions, not an `ExecutionStateStore` object.
> - The state machine differs. `waiting_for_approval`, listed as reserved with no transitions, is the live plan-approval gate that every governed run passes between `spec_confirmed` and `running` (`src/orchestration-runtime.ts:1166`, `:1696`, `:3089`). `cancelling` and `cancellation_unconfirmed` were added (`src/run-store.ts:41-42`). `waiting_for_human_edit`, `paused_on_failure`, `branching` and `rerunning_node` remain type-only. `RunRecord` gained fields (`goal`, `failureReason`, a richer `quality`), and `graphId` is optional (`src/run-store.ts:66-110`).
> - CLI: `aegis run --goal`, `aegis run <run_id>` and `--cancel` exist (`bin/aegis.js:1484-1545`), with `--skip-spec` and `--spec-max-rounds` added. `--autonomy` and `--strategy` are rejected (`bin/aegis.js:1526-1527`), so the autonomy dial in `RunConfig` has no effect. There is no `aegis runs` command (dispatch table, `bin/aegis.js:2075-2108`). Continuing a run with `aegis run <run_id>` is limited; checkpoint and execution resume are compile-time disabled (`src/capability-profile.ts:7-12`), there is no retry, and the dashboard resume route is not functional (`docs/known-limitations.md`).
> - Dashboard API: the dashboard does spawn an `aegis run` child and records `processInfo` (`bin/aegis-dashboard.js:1112-1137`). The routes in §9 differ: `POST /api/run` is disabled and answers HTTP 410 (`bin/aegis-dashboard.js:326,336-347`); a new run is `POST /api/runs`; spec replies go to `POST /api/execution/:id/spec-reply`, not `/api/run/:id/spec-reply` (`bin/aegis-dashboard.js:3211`). `GET /api/run/:id`, `GET /api/runs`, `/cancel`, `/spec-confirm` and `/stream` exist (`bin/aegis-dashboard.js:1670-1703`); the stream emits `run_status`, `spec`, `patch` and `shutdown` messages (`bin/aegis-dashboard.js:1529-1555`).
> - Node editor and human gates (§7, §11, §12) are not implemented. The graph is read-only; the graph write routes answer HTTP 410 (`src/dashboard-unsupported-surface.test.ts:35-37`). Of the `HumanGate` kinds only the run-level plan-approval and spec gates are live (`src/plan-graph.ts:40-41`, `src/orchestration-runtime.ts:3376`). `providerFallbackChain`, `capabilityGrants` and `humanGates` are persisted and dropped on lowering, as described (`src/plan-graph.ts:79-81`, `:258-259`).
> - `aegis serve` is a fail-closed stub (`bin/aegis.js:716-725`). `src/serve-handler.ts` exists but is not a supported entry point. The ROADMAP v5.x references point at a roadmap that is not in this repository and that no one is working on.
> - Learned routing, mixture-of-agents and recursive orchestration are not available. `RunConfig.strategy` has no `"learned"` value (`src/run-store.ts:52-58`); `moa` and `learnedPatternReuse` are compile-time off (`src/capability-profile.ts:8-11`); `src/recursive-orchestration.ts` is contracts only and states that it creates no child runs (lines 1-6); node types stay research, implement, review, test and deliver (`src/node-capability-authority.ts:23-29`).
> - R3 is only partly kept: `rebuildRun` carries identity fields (id, project, goal, config, graphId, createdAt) over from the cached record rather than regenerating everything from the log (`src/run-store.ts:549-557`). The development history holds a later revision (2026-09-07) that rewords R3 and the rebuild semantics along these lines; it is not part of this text. The `outputs/<execution_id>/<node_id>/` layout and `runsDir`/`graphsDir` match the code (`src/project-context.ts:253-254`).
>
> **Design status today:** The run model, graph lowering, run store and plan-approval lifecycle are implemented in a more constrained form than designed. The editor, gate kinds beyond plan approval, autonomy modes, `aegis serve`, retry, resume and learned routing were never built.
>
> **Edits made for publication:** none.
>
> References in the text to documents, pull requests, branches or review rounds that are not in this repository (for example ADR-003, the ROADMAP items, `CLAUDE.md`, and the M-5 and C1 labels) point at private development records.

---

# Aegis Orchestration Runtime — Graph-Native Run Model

- **Status:** **DESIGN — proposed, not yet approved. Zero runtime code.**
- **Author:** Aegis core
- **Target version:** v0.4.1 ("Runtime") — minimal closed loop; types designed for the long-term node-editor vision
- **Date:** 2026-06-28
- **Scope:** The shared graph/run model that the CLI, the Dashboard, and the
  future `aegis serve` (ROADMAP v5.4) all build on. Defines `PlanGraph`,
  `GraphNode`, `NodeConfig`, `RunRecord`, the `RunStatus` state machine,
  `ExecutionStateStore`, `HumanGate`, `OrchestrationRuntime`, and the Dashboard
  API surface.
- **Non-goal:** This document ships **no runtime code**. Every TypeScript block
  below is a **type declaration or pseudocode**. No file under `src/` or `bin/`
  changes as a result of this doc; the implementation is a separate, approved
  follow-on.

---

## 1. Overview & principles

### 1.1 The problem this solves

Today there is no single "run" object. An orchestration is a *sequence of CLI
invocations* the `orchestrate` skill makes by hand:

```
aegis spec <goal>  →  aegis spec-confirm <id>  →  aegis decompose --from-spec <id>
  →  aegis policy-eval  →  aegis schedule  →  aegis execute-node n1  →  … nN
  →  aegis finalize-cost  →  aegis cost-summary
```

Each step is a separate process; the only shared state is the audit log and a
handful of files (`current-plan.yml`, `specs/<id>.json`, `decisions/<id>.json`).
There is no first-class handle for "this run" — no object you can list, resume,
cancel, or stream as a unit.

If the Dashboard's **New Run** button were built by literally concatenating
those commands (spawn `aegis spec`, parse stdout, spawn `aegis decompose`, …) it
would **duplicate the conductor logic that lives in the `orchestrate` skill**,
in JavaScript, in the dashboard server. The moment `aegis serve` (v5.4) arrives,
that logic would be triplicated. This is the trap we are explicitly avoiding.

### 1.2 Principles

| # | Principle | Consequence |
|---|-----------|-------------|
| **R1** | **Runtime-first.** There is exactly one component that drives a run through its lifecycle: the `OrchestrationRuntime`. CLI, Dashboard, and `serve` are all *thin callers* of it. | No surface re-implements spec→plan→execute→audit. The Dashboard's New Run = "create a `RunRecord`, then ask the runtime to drive it." |
| **R2** | **Graph-native.** The canonical plan artifact is a `PlanGraph` (nodes + explicit edges + per-node config), not a flat `DAGPlan`. The graph is the thing a future visual editor edits. | Data structures are designed for the editor now, even though v0.4.1 renders no editor. We never hardcode a run as `{ goal, project, pid }`. |
| **R3** | **The audit log stays the source of truth.** A `RunRecord` is *materialized state* — a fast-to-read projection of the HMAC-chained event stream (P4). When they disagree, the log wins; the record is rebuildable from `(log, graph)`. | We never invent a second authoritative store. `RunRecord` is a cache with provenance, not a parallel truth. |
| **R4** | **Determinism preserved (P2).** The runtime orchestrates, but every *decision* (scheduling waves, PolicyGate, convergence verdict) still comes from the existing deterministic modules. The runtime is glue, not judgment. | `OrchestrationRuntime` calls `Scheduler`, `evaluatePolicy`, `advanceSpec`, `executeNode` — it does not re-derive what they decide. |
| **R5** | **The existing `DAGPlan` engine is untouched.** `PlanGraph` *lowers* to a `DAGPlan` that the current scheduler / policy-gate / execute-node consume unchanged. | Migration is additive. v0.4.1 wraps; it does not rewrite `decomposer.ts`, `policy-gate.ts`, or `execute-node.ts`. |

### 1.3 How the surfaces relate

```
        ┌──────────┐   ┌───────────┐   ┌──────────────┐
        │   CLI    │   │ Dashboard │   │ aegis serve  │  (v5.4)
        │ aegis run│   │  New Run  │   │ /v1/chat/... │
        └────┬─────┘   └─────┬─────┘   └──────┬───────┘
             │               │                 │
             │   create RunRecord + drive      │
             └───────────────┼─────────────────┘
                             ▼
                 ┌────────────────────────┐
                 │  OrchestrationRuntime  │   drives the lifecycle (R1)
                 └───────────┬────────────┘
            ┌────────────────┼─────────────────────┐
            ▼                ▼                      ▼
   ExecutionStateStore   existing engine     AuditLog (P4)
   runs/  graphs/        decomposeTask        event stream =
   (materialized state)  evaluatePolicy       source of truth (R3)
                         Scheduler
                         executeNode
                         finalizeCost
```

The CLI's `aegis run <id>` **is** the process boundary the Dashboard uses: New
Run creates a `RunRecord`, then spawns `aegis run <run_id>` as a child process.
Both go through the *same* `OrchestrationRuntime` in-process inside that command
— neither re-spawns `aegis spec`/`aegis decompose`/`aegis execute-node`.

---

## 2. Core types

All types below live in a new module `src/runtime/types.ts` (proposed). They
import and re-use the existing `DAGNode`, `RefinedSpec`, `PolicyDecision`,
`CostSummaryFields`, etc., rather than redefining them.

### 2.1 PlanGraph — the graph model (supersedes raw `DAGPlan`)

```typescript
import type { RiskLevel, NodeType, DAGPlan, DAGNode } from "../decomposer.js";

/**
 * The canonical plan artifact (R2). A superset of DAGPlan: it carries the same
 * node set, but as graph nodes with explicit edges and rich per-node config,
 * plus optional layout for a future visual editor. A PlanGraph always *lowers*
 * to a DAGPlan (§6) that the existing scheduler / policy-gate / execute-node
 * consume unchanged (R5).
 */
export interface PlanGraph {
  /** "graph_<uuid>". Stable across edits; an edit bumps `metadata.version`. */
  id: string;
  /** Original user goal (verbatim), mirrored from the run / spec. */
  goal: string;
  /** Clarified one-paragraph statement, when a spec was confirmed. */
  refinedGoal?: string;
  /** Execution id of the confirmed RefinedSpec this graph was decomposed from. */
  specId?: string;
  /** Worst-case risk across nodes — mirrors DAGPlan.risk_level. */
  riskLevel: RiskLevel;
  nodes: GraphNode[];
  /**
   * Explicit edges (R2). The editor manipulates these directly; the flat
   * `DAGNode.depends_on` array is *derived* from them on lower (§6). For
   * v0.4.1 every edge is a plain data dependency (kind "depends_on"); the
   * `kind` field is reserved so the editor can later add control edges
   * (e.g. on_failure, conditional) without a schema change.
   */
  edges: GraphEdge[];
  metadata: GraphMetadata;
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
  /** Monotonic counter bumped on every saved edit — the editor's optimistic-lock token (fixes M-5's mtime weakness). */
  version: number;
  /** Who/what produced this graph. */
  source: "decomposer" | "editor" | "imported";
  /** Free-form, additive. e.g. estimated total tokens, tags. */
  [key: string]: unknown;
}
```

### 2.2 GraphNode — richer than `DAGNode`

```typescript
/**
 * A node in the PlanGraph. Wraps everything a DAGNode carries (id/name/
 * description/type) and adds (a) a structured NodeConfig that the editor edits,
 * (b) optional layout `position` for the visual canvas, and (c) live
 * NodeExecutionState. On lower (§6) the config folds back into the DAGNode's
 * model_hint / harness_hint / executionPlan fields, so the existing engine sees
 * exactly the shape it sees today.
 */
export interface GraphNode {
  id: string;              // "n1", "n2", … (same id space as DAGNode.id)
  name: string;
  description: string;
  type: NodeType;          // research | implement | review | test | deliver
                           //   + reserved future kinds, see NodeType extension §8
  config: NodeConfig;
  /** Canvas layout. Absent for decomposer output; set once the editor arranges. */
  position?: { x: number; y: number };
  state: NodeExecutionState;
}

/**
 * Per-node live state. v0.4.1 mirrors what dashboard-state.ts already derives
 * from the audit log, but anchored on the graph node so the editor can color
 * nodes by status. This is materialized state (R3): always rebuildable from the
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
```

### 2.3 NodeConfig — execution configuration (designed for editing)

```typescript
import type { ModelTier } from "../policy-gate.js";
import type { NodeExecutionAnnotation } from "../decomposer.js";

/**
 * Everything about *how* a node runs, separated from *what* it is (name/desc/
 * type). This is the struct the visual editor binds form controls to. Each
 * field maps to an existing DAGNode hint on lower (§6) so nothing here is new
 * to the engine — it is a re-housing of model_hint / harness_hint /
 * executionPlan into one editable object, plus forward-looking fields that are
 * *carried and persisted* but not yet enforced in v0.4.1.
 */
export interface NodeConfig {
  /** → DAGNode.model_hint. "opus" | "sonnet" | "haiku" (advisory; PolicyGate floors it). */
  modelHint?: ModelTier | string;
  /** → DAGNode.harness_hint. Registered harness id, e.g. "claude" | "codex" | "deepseek". */
  harnessHint?: string;
  /** Risk level for this node. → DAGNode.risk_level. */
  riskLevel: RiskLevel;
  /** → DAGNode.estimated_tokens. Drives the live progress-bar budget. */
  estimatedTokens?: number;
  /** → DAGNode.model_rationale. The Plan Agent's one-line justification. */
  modelRationale?: string;
  /** → DAGNode.executionPlan (v3.2 intra-node multi-agent annotation). */
  executionPlan?: NodeExecutionAnnotation;

  // ── Reserved: carried & persisted in v0.4.1, NOT yet enforced (§8) ──
  /**
   * Ordered provider fallback, e.g. ["anthropic", "openai", "ollama"]. The
   * runtime would try each in order on provider failure. v0.4.1 persists it but
   * always uses the single resolved harness; enforcement is a later milestone.
   */
  providerFallbackChain?: string[];
  /**
   * Capabilities this node is *requested* to be granted. PolicyGate remains the
   * authority — a grant here can only be *intersected* with the risk baseline,
   * never expand it (same most-restrictive-wins rule as policy-gate.ts).
   */
  capabilityGrants?: CapabilityGrant[];
  /**
   * Human gates attached to this node (before/after/on-failure/…). v0.4.1
   * persists the type but drives none of them except the run-level
   * spec_refining preflight (§7).
   */
  humanGates?: HumanGate[];
}

export type Capability = "fileWrite" | "shell" | "network" | "gitOps";

export interface CapabilityGrant {
  capability: Capability;
  /** Requested grant. PolicyGate may downgrade (never upgrade) this. */
  requested: boolean;
  /** Optional free-text reason surfaced in the editor / approval UI. */
  reason?: string;
}
```

### 2.4 RunRecord — a single orchestration run

```typescript
import type { CostSummaryFields } from "../audit-log.js";

/**
 * The first-class handle for one orchestration run (R1). This is what `aegis
 * runs` lists, the Dashboard streams, and `serve` maps a chat request onto.
 *
 * MATERIALIZED STATE (R3): every field here is derivable from the audit log
 * plus the PlanGraph. The store persists it as a fast-read cache
 * (runs/<run_id>.json); a rebuild from the log is always authoritative (§5.3).
 */
export interface RunRecord {
  id: string;                 // "run_<uuid>"
  graphId: string;            // → PlanGraph.id (graphs/<graph_id>.json)
  project: string;
  status: RunStatus;          // §3
  config: RunConfig;
  /** The confirmed RefinedSpec's execution id, if spec refinement ran. */
  specId?: string;
  /**
   * The audit-log execution_id this run's events are tagged with. The bridge
   * between a RunRecord and the P4 event stream. May equal specId when a single
   * id threads spec→decompose→execute (recommended); kept distinct in the type
   * so a run can adopt a pre-existing execution id.
   */
  executionId?: string;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  /** Final rollup, mirrored from the COST_SUMMARY event once finalize-cost runs. */
  cost?: CostSummaryFields;
  /** Final quality score (0–100) + badge, mirrored from the audit log. */
  quality?: { score: number; badge: "Platinum" | "Gold" | "Silver" | "Bronze" };
  /** How this run is being executed (process boundary). */
  processInfo?: {
    /** PID of the spawned `aegis run <id>` child, when run out-of-process. */
    pid?: number;
    /** "in_process" (serve/library) | "spawned" (dashboard/CLI child). */
    executorType: "in_process" | "spawned";
  };
}

/**
 * The execution-wide knobs for a run — distinct from per-node NodeConfig. Maps
 * onto the existing PolicyConfig / autonomy / provider-strategy surface.
 */
export interface RunConfig {
  /** "full" | "guarded" (default) | "manual" — the autonomy dial. */
  autonomy: "full" | "guarded" | "manual";
  /** Model selection strategy. → PolicyConfig.modelStrategy. */
  strategy: "intelligent" | "cost-optimized" | "quality-first" | "fixed";
  /** Cross-provider tie-break. → PolicyConfig.providerStrategy. */
  providerStrategy?: "cost-optimized" | "quality-first" | "local-first";
  /** Skip spec refinement entirely (trivial goals / CI). */
  skipSpec?: boolean;
  /** Round cap for spec refinement. → SpecState.maxRounds. */
  specMaxRounds?: number;
}
```

### 2.5 RunStatus — see §3.

### 2.6 ExecutionStateStore — see §5.

### 2.7 HumanGate / Intervention — see §7.

### 2.8 OrchestrationRuntime — see §8 (interface) and §4 (usage).

---

## 3. RunStatus state machine

### 3.1 The type union (v0.4.1 + reserved)

```typescript
export type RunStatus =
  // ── v0.4.1: implemented, transitions driven by the runtime ──
  | "draft"            // RunRecord created, nothing started
  | "spec_refining"    // Socratic spec dialogue in progress (preflight human gate)
  | "spec_confirmed"   // spec locked (or skipped/auto-assumed); ready to decompose+run
  | "running"          // decomposed; scheduler dispatching nodes
  | "completed"        // EXECUTION_COMPLETED + COST_SUMMARY written
  | "failed"           // a node failed unrecoverably, or the runtime errored
  | "cancelled"        // a human cancelled the run
  // ── reserved: defined now, NO transitions implemented in v0.4.1 (§8) ──
  | "waiting_for_approval"    // a node hit an approval gate (PolicyGate / autonomy)
  | "waiting_for_human_edit"  // run paused for manual graph/node edit in the editor
  | "paused_on_failure"       // a node failed; run held for human triage instead of failing
  | "branching"               // a checkpoint is being forked into an alternate run
  | "rerunning_node";         // a single completed node is being re-executed in place
```

### 3.2 v0.4.1 transition diagram (implemented)

```
                         ┌─────────┐
                         │  draft  │
                         └────┬────┘
              spec needed     │     spec skipped / auto-assumed
            ┌─────────────────┴──────────────────┐
            ▼                                     ▼
     ┌──────────────┐   confirm / converge  ┌────────────────┐
     │ spec_refining ├──────────────────────▶│ spec_confirmed │
     └──────┬───────┘                        └───────┬────────┘
            │ cancel                                 │ decompose + dispatch
            │                                        ▼
            │                                  ┌───────────┐
            │                                  │  running  │
            │                                  └─────┬─────┘
            │                       ┌────────────────┼─────────────────┐
            │                       ▼                ▼                  ▼
            │                 ┌───────────┐    ┌──────────┐      ┌────────────┐
            └────────────────▶│ cancelled │    │ completed│      │   failed   │
              (cancel from    └───────────┘    └──────────┘      └────────────┘
               any non-terminal state)
```

**Valid v0.4.1 transitions:**

| From | To | Trigger |
|------|----|---------|
| `draft` | `spec_refining` | run started, `shouldEngageSpecRefinement` ⇒ engage |
| `draft` | `spec_confirmed` | run started, spec skipped / trivial / `RunConfig.skipSpec` |
| `spec_refining` | `spec_refining` | another Q&A round (self-loop; `advanceSpec` ⇒ "asking") |
| `spec_refining` | `spec_confirmed` | `advanceSpec` ⇒ "refining" + explicit user confirm (`SPEC_CONFIRMED`) |
| `spec_confirmed` | `running` | decompose (PlanGraph built) + PolicyGate evaluated + first wave dispatched |
| `running` | `completed` | all nodes completed, `finalize-cost` wrote `COST_SUMMARY` |
| `running` | `failed` | a node failed unrecoverably (hard-floor unapproved, executor unavailable, spawn error) |
| `{draft, spec_refining, spec_confirmed, running}` | `cancelled` | human cancel (`aegis run --cancel` / `POST /api/run/:id/cancel`) |

Terminal states: `completed`, `failed`, `cancelled`. No transitions out.

### 3.3 Where the reserved states slot in (later)

| Reserved state | Inserted between | Driven by |
|----------------|------------------|-----------|
| `waiting_for_approval` | `running` ↔ `running` | A node whose `NodePolicy.requireHumanApproval` is set pauses the wave; resolving the gate resumes. Replaces today's hard-fail-without-approval with an interactive hold. |
| `waiting_for_human_edit` | `spec_confirmed` ↔ `running`, or `running` ↔ `running` | The visual editor opens; the run holds while the human rewires the graph, then resumes. |
| `paused_on_failure` | `running` → (instead of `failed`) | `HumanGate { kind: "on_failure" }`. Failed node holds for triage (retry / edit / abort) rather than failing the whole run. |
| `branching` | from any checkpoint | Forking a completed-node checkpoint (v4.6) into a new `RunRecord` with a copied PlanGraph. |
| `rerunning_node` | `running`/`completed` ↔ `running` | `HumanGate { kind: "rerun_node" }`. Re-execute one node in place (ComfyUI-style), roll its new output forward. |

The state union includes these now so the persisted `RunRecord.status` field and
the SSE contract never need a breaking schema change to add them.

---

## 4. How CLI / Dashboard / serve all use the runtime

### 4.1 The `aegis run` command (the process boundary)

The single new CLI entry point. It does **not** re-spawn `aegis spec` /
`aegis decompose` / `aegis execute-node`; it constructs the runtime in-process
and drives the whole lifecycle through it (R1, R4).

```
aegis run --goal <text> [--project P] [--autonomy guarded] [--strategy intelligent]
aegis run <run_id>                  # resume / drive an existing RunRecord
aegis run <run_id> --cancel         # request cancellation
```

Pseudocode (the *only* place the pipeline is sequenced):

```
function cmdRun(engine, args, ctx):
    store   = new ExecutionStateStore(ctx)
    runtime = new OrchestrationRuntime(engine, store, ctx)

    if args has --goal:
        run = store.createRun(/* graph built lazily */ null, runConfigFromArgs(args), goalFromArgs)
    else:
        run = store.getRun(args[0]) or fail("no such run")

    if args has --cancel:
        await runtime.cancelRun(run.id); return

    await runtime.startRun(run.id)        # drives draft → … → completed/failed
    out(store.getRun(run.id))             # final RunRecord as JSON
```

`startRun` internally (pseudocode — uses the existing deterministic modules):

```
async startRun(runId):
    run = store.getRun(runId)
    transition(run, run.config.skipSpec ? "spec_confirmed" : "spec_refining")

    # ── spec stage (preflight human gate, §7) ──
    if run.status == "spec_refining":
        # advanceSpec is deterministic (P2); the Spec Agent is the only LLM call.
        # In spawned mode the run *pauses here* and surfaces questions to the UI;
        # spec-reply (§9) feeds answers back and re-enters this loop.
        loop until advanceSpec(state).phase == "refining" and user confirmed:
            await runSpecRound(state)        # writes SPEC_QUESTION/SPEC_REFINED
        confirmSpec(state)                   # writes SPEC_CONFIRMED
        transition(run, "spec_confirmed")

    # ── decompose → PlanGraph (R2) ──
    dag   = await engine.decomposeTask(goalOf(run))      # existing LLM decomposer
    graph = planGraphFromDAG(dag, { project: run.project, specId: run.specId })  # lift, §6
    store.saveGraph(graph); run.graphId = graph.id

    # ── policy + schedule (deterministic, P2/R4) ──
    plan     = dagFromPlanGraph(graph)                   # lower, §6 → existing DAGPlan
    decision = engine.evaluatePolicy(plan, patternStore, ctx.policyPath)
    store.persistDecision(run.executionId, decision)
    transition(run, "running")

    # ── execute waves (existing scheduler + executeNode, R4) ──
    sched = new engine.Scheduler(plan.nodes.map(toSchedNode), { maxConcurrency: decision.maxConcurrency })
    while not sched.isComplete():
        if cancelRequested(run): transition(run, "cancelled"); return
        ready = sched.getReadyNodes()
        await Promise.all(ready.map(id =>
            engine.executeNode({ plan, nodeId: id, executionId: run.executionId,
                                 auditLog, outputsDir: ctx.outputsDir,
                                 enforcePolicy: true, decisionsDir, approvalsDir, … })
        ))
        for id in ready: sched.markStarted(id); sched.markCompleted(id)

    # ── finalize ──
    engine.finalizeCost(run.executionId, auditLog)       # writes COST_SUMMARY
    auditLog.append("EXECUTION_COMPLETED", run.executionId, { … })
    transition(run, "completed")
```

Every `transition()` (a) updates `RunRecord.status` in the store and (b) is
reflected by an audit event already in the chain (`SPEC_*`, `NODE_*`,
`EXECUTION_COMPLETED`, `ABORTED`) so the status is reconstructable from the log
(R3). `RunStatus` itself is the materialized convenience; the log is the truth.

### 4.2 CLI (interactive / scripted)

Two ways to use the CLI, both through the runtime:

- **One-shot:** `aegis run --goal "build a REST API" --project myapp` drives the
  whole loop and prints the final `RunRecord`.
- **Stepwise (unchanged):** the existing `aegis spec` / `decompose` /
  `execute-node` commands stay for power users and the current `orchestrate`
  skill. They now *also* write/refresh a `RunRecord` via the store so a
  hand-driven pipeline still shows up in `aegis runs` and the Dashboard. (The
  runtime and the manual commands share the store; the manual path is just the
  runtime with the human as the loop driver.)

### 4.3 Dashboard (New Run)

```
POST /api/run { goal, project, config }     →  store.createRun(...) → run_id
   server spawns:  `aegis run <run_id>`      →  processInfo.executorType = "spawned"
GET  /api/run/:id/stream (SSE)               →  tails the audit log, emits run + node patches
POST /api/run/:id/spec-reply { answers }     →  feeds the preflight spec gate (§7)
POST /api/run/:id/cancel                     →  signals the spawned child / sets cancel flag
```

The Dashboard server is now **thin**: it creates a `RunRecord`, spawns one
`aegis run` child, and streams the audit log. It contains **zero** orchestration
logic — no command concatenation, no pipeline sequencing (R1). This is the whole
point of the design.

### 4.4 `aegis serve` (v5.4, future)

`POST /v1/chat/completions { model: "aegis", messages }` maps to:

```
run = store.createRun(null, runConfigFromModelParam("aegis"|"aegis-full"|"aegis-careful"), userMessage)
await runtime.startRun(run.id)            # in_process (executorType = "in_process")
return openAiResponseFrom(store.getRun(run.id))   # result + usage + quality
```

Same runtime, same store, same audit log — just a different *caller* and a
different *response shaping*. The extended usage field (orchestration_tokens vs
work_tokens) comes straight from the `CostSummaryFields` already on the
`RunRecord`. This is why the runtime must exist before `serve` is built.

---

## 5. ExecutionStateStore

### 5.1 Interface

```typescript
export interface ExecutionStateStore {
  // ── Runs ──
  createRun(graph: PlanGraph | null, config: RunConfig, goal: string): RunRecord;
  getRun(runId: string): RunRecord | null;
  listRuns(project?: string): RunRecord[];
  updateRunStatus(runId: string, status: RunStatus): void;
  patchRun(runId: string, patch: Partial<RunRecord>): void;   // startedAt, cost, quality, …

  // ── Graphs ──
  getGraph(graphId: string): PlanGraph | null;
  saveGraph(graph: PlanGraph): void;          // bumps metadata.version on overwrite

  // ── Rebuild (R3) ──
  /**
   * Rebuild a RunRecord's materialized fields purely from the audit log + graph,
   * ignoring the cached runs/<id>.json. The authoritative path; the cache is an
   * optimization over this.
   */
  rebuildRun(runId: string): RunRecord | null;
}
```

### 5.2 Storage layout

Extends the existing per-project layout (`project-context.ts`) with two new
directories. Nothing existing moves.

```
.aegis/projects/<name>/
├── runs/
│   └── <run_id>.json          # RunRecord (materialized state, R3)
├── graphs/
│   └── <graph_id>.json        # PlanGraph (canonical plan artifact, R2)
├── audit-log.jsonl            # event stream — SOURCE OF TRUTH (P4, R3)
├── specs/<exec_id>.json       # RefinedSpec (unchanged, v4.3)
├── decisions/<exec_id>.json   # PolicyDecision (unchanged, C1)
├── outputs/<execution_id>/<node_id>/<node_id>.txt
│                               # node outputs — execution- AND node-scoped
│                               # (ADR-003 U044). All three levels bind, so two
│                               # concurrent executions sharing a node id can
│                               # never name the same physical object. The path
│                               # is recorded as NODE_COMPLETED.output_path
│                               # alongside output_sha256; consumers verify
│                               # both before treating it as authoritative.
└── …                          # checkpoints/, approvals/, workspaces/ (unchanged)
```

`ProjectContext` (project-context.ts) gains two fields — `runsDir`, `graphsDir`
— resolved exactly like `decisionsDir` / `outputsDir`, and `ensureProjectDirs`
creates them. That is the *only* change to an existing file the store requires.

> The legacy flat layout (`.aegis/` without `projects/`) gets the same
> treatment as today: `runs/` and `graphs/` resolve directly under `.aegis/`
> via `legacyContext`. No migration of existing data is needed — old runs simply
> have no `RunRecord` (they predate the concept); `rebuildRun` can synthesize
> one from their audit log on demand if ever needed.

### 5.3 Relationship to the audit log (event stream vs materialized state)

This is the most important design decision in the store, so it gets its own
section.

| | Audit log (`audit-log.jsonl`) | RunRecord (`runs/<id>.json`) |
|---|---|---|
| **Role** | **Source of truth** (R3, P4) | Materialized cache / projection |
| **Shape** | Append-only JSONL, HMAC-chained | Single mutable JSON object |
| **Trust** | Tamper-evident; verifiable | Convenience; rebuildable, not verified |
| **Writer** | `executeNode`, `finalizeCost`, spec/runtime via `AuditLog.append` | The store, on each `transition()` |
| **On conflict** | **Wins.** | Discarded; `rebuildRun` regenerates it |

The rule: **the store may never record anything in a `RunRecord` that is not
also reflected by an audit event.** `status` mirrors `SPEC_*` / `NODE_*` /
`EXECUTION_COMPLETED` / `ABORTED`; `cost` mirrors `COST_SUMMARY`; per-node
`state` mirrors `NODE_STARTED`/`NODE_COMPLETED`/`NODE_FAILED`. This is exactly
the projection `dashboard-state.ts`'s `buildDashboardState` already performs over
the event stream — `rebuildRun` is its run-level sibling and should share the
reducer logic rather than duplicate it.

Why keep the cache at all? Listing 200 runs should not require replaying 200
audit logs. The `RunRecord` makes `aegis runs` and the Dashboard run-list O(1)
per run. But because it is *only* a cache, a corrupted or stale `runs/<id>.json`
is never a correctness problem — `rebuildRun` is always available and
authoritative.

---

## 6. Migration: PlanGraph coexists with the existing DAGPlan

The existing engine (`scheduler.ts`, `policy-gate.ts`, `execute-node.ts`,
`subagent-bridge.ts`) speaks `DAGPlan`/`DAGNode` and **does not change** (R5).
Two pure, total converters bridge the models:

### 6.1 Lift — `planGraphFromDAG(dag, meta): PlanGraph`

```
for each DAGNode dn:
    GraphNode {
      id, name, description, type,
      config: {
        modelHint:       dn.model_hint,
        harnessHint:     dn.harness_hint,
        riskLevel:       dn.risk_level,
        estimatedTokens: dn.estimated_tokens,
        modelRationale:  dn.model_rationale,
        executionPlan:   dn.executionPlan,
      },
      state: blankNodeExecutionState(),   # status: "pending"
      # position omitted — decomposer output has no layout
    }
edges = for each dn, for each dep in dn.depends_on:
            GraphEdge { from: dep, to: dn.id, kind: "depends_on" }
PlanGraph { id: "graph_"+uuid, goal: dag.goal, riskLevel: dag.risk_level,
            nodes, edges, metadata: { ...meta, version: 1, source: "decomposer" } }
```

### 6.2 Lower — `dagFromPlanGraph(graph): DAGPlan`

The inverse. This is what the runtime feeds to `evaluatePolicy`, `Scheduler`,
and `executeNode` — the existing engine sees the exact shape it sees today.

```
for each GraphNode gn:
    DAGNode {
      id, name, description, type,
      depends_on: edges.filter(e => e.to == gn.id && e.kind == "depends_on")
                       .map(e => e.from),
      risk_level:      gn.config.riskLevel,
      estimated_tokens: gn.config.estimatedTokens ?? 1000,
      model_hint:      gn.config.modelHint,
      harness_hint:    gn.config.harnessHint,
      model_rationale: gn.config.modelRationale,
      executionPlan:   gn.config.executionPlan,
    }
DAGPlan { goal: graph.goal, risk_level: graph.riskLevel, nodes }
# validateDAG(result) must pass — same invariants (ids, cycles, roots) as today.
```

### 6.3 Round-trip & compatibility guarantees

- **`validateDAG(dagFromPlanGraph(planGraphFromDAG(dag)))` is valid** whenever
  `dag` was valid — lift/lower is loss-free for every field the engine reads.
- **The reserved `NodeConfig` fields** (`providerFallbackChain`,
  `capabilityGrants`, `humanGates`) have **no `DAGNode` counterpart** and are
  simply *dropped on lower* in v0.4.1 — they ride along in the persisted
  `PlanGraph` for the editor, but the engine never sees them, so they cannot
  change execution behavior until a later milestone wires them in. This is how
  we "design for the editor now" without changing today's execution semantics.
- **The on-disk `current-plan.yml`** stays valid: `aegis decompose` and
  `aegis schedule` keep reading/writing it. The runtime path simply prefers the
  in-memory `dagFromPlanGraph(graph)` and persists the `PlanGraph` as the
  canonical artifact; YAML becomes a compatibility/inspection format, not the
  source of the graph.

---

## 7. HumanGate / Intervention (type designed, not implemented)

### 7.1 The type

```typescript
export type HumanGateKind =
  // node-anchored execution gates
  | "before_node"        // hold before this node runs
  | "after_node"         // hold after this node completes (review its output)
  | "on_failure"         // node failed → hold for triage instead of failing the run
  // editor / interactive gates
  | "manual_edit"        // open the graph/node editor and hold
  | "choose_branch"      // present alternative sub-plans; user picks one
  | "approve_capability" // a capability grant needs explicit human OK
  // checkpoint operations
  | "rerun_node"         // re-execute one completed node in place
  | "branch_from_checkpoint" // fork a completed-node checkpoint into a new run
  | "compare_outputs";   // diff two runs' / two checkpoints' outputs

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
 * The resolution a human (or `serve` caller) sends back to release a gate.
 * Mirrors how spec-reply already feeds the preflight spec gate (§7.3).
 */
export interface GateResolution {
  gateId: string;
  runId: string;
  /** Generic verdict; gate-specific payload rides in `data`. */
  decision: "proceed" | "abort" | "retry" | "edit" | "select";
  data?: unknown;   // e.g. { branch: "n3-alt" } | { answers: [...] } | { graph: PlanGraph }
}
```

### 7.2 The resolution protocol (how a gate pauses → surfaces → resumes)

The *mechanism* is designed now; only the spec preflight (§7.3) is wired in
v0.4.1. The general protocol, reusing the existing pause/resume + audit
machinery:

```
1. PAUSE   The runtime reaches a gate. It writes an audit event
           (reusing NODE_PAUSED / AUTONOMY_DECISION{paused:true}, or a future
           HUMAN_GATE event) and transitions the run to the matching reserved
           status (waiting_for_approval / waiting_for_human_edit /
           paused_on_failure). The runtime's wave loop *awaits* a resolution
           for that gate id and does NOT dispatch dependents.

2. SURFACE The tailer turns the pause event into an SSE message; the UI renders
           the prompt (a button, a Q&A panel, the editor, a diff view).
           In spawned mode the child process persists a "pending gate" marker in
           the RunRecord so a reconnecting client re-discovers it (the same
           reason spec state is persisted to disk in v4.3 — a turn boundary is
           the "wait").

3. RESUME  The human acts; the surface POSTs a GateResolution (§9). The runtime
           records it (audit event, e.g. NODE_RESUMED / BATCH_APPROVAL /
           EXECUTION_RESUMED depending on kind), applies the payload (e.g.
           swap in an edited PlanGraph, pick a branch, re-enqueue a node), and
           the wave loop continues. The run transitions back to "running".
```

Because every pause and resume is an audit event, the entire gate history is
tamper-evident and replayable (P4) — a paused run reconstructs exactly where it
stood from the log, exactly as spec refinement already does across turn
boundaries.

### 7.3 v0.4.1 scope: only `spec_refining` is a live gate

The **single implemented gate** in v0.4.1 is the **preflight spec-refinement
gate**: a run in `spec_refining` is paused awaiting the human's answers to the
Spec Agent's questions. It already has its full protocol today — persisted
`SpecState`, `SPEC_QUESTION`/`SPEC_REFINED`/`SPEC_CONFIRMED` events, resume
across turns — so v0.4.1 simply *re-houses* it under the general gate model
(`POST /api/run/:id/spec-reply` is the `GateResolution` for it, §9). No other
gate kind is driven; they are types waiting for their milestone (§3.3).

---

## 8. OrchestrationRuntime / RunManager — interface

```typescript
export interface OrchestrationRuntime {
  /**
   * Drive a run through its lifecycle: spec → decompose (PlanGraph) → policy →
   * schedule → execute waves → finalize. Idempotent-ish: calling it on a run
   * already mid-flight resumes from its current status (e.g. re-enter the spec
   * loop, or continue dispatching un-run nodes). Uses the existing deterministic
   * modules for every decision (R4); the runtime is glue, not judgment.
   */
  startRun(runId: string): Promise<void>;

  /** Request cancellation; transitions to "cancelled" at the next safe boundary
   *  (between waves — never mid-node, so no partial NODE_STARTED without a
   *  terminal event). Writes ABORTED to the chain. */
  cancelRun(runId: string): Promise<void>;

  /** Current materialized run state (RunRecord + derived node states), for a
   *  poll-style caller. Streaming callers use GET /api/run/:id/stream instead. */
  getRunState(runId: string): RunState;

  // ── reserved (types only in v0.4.1) ──
  /** Release a human gate (§7). v0.4.1 supports only the spec-reply resolution. */
  resolveGate(resolution: GateResolution): Promise<void>;
}

export interface RunState {
  run: RunRecord;
  graph: PlanGraph | null;
  /** Per-node live state, keyed by node id (mirrors dashboard-state.ts nodes). */
  nodes: Record<string, NodeExecutionState>;
  /** Open human gates awaiting resolution (v0.4.1: at most the spec gate). */
  pendingGates: HumanGate[];
}
```

### 8.1 How the runtime executes — the key decision

**Decision: the runtime runs *in-process* inside one `aegis run <run_id>`
command, using the existing engine modules directly. The Dashboard achieves a
process boundary by *spawning that one command*, not by concatenating
sub-commands.**

Rejected alternative: the Dashboard spawns `aegis spec`, parses its JSON, spawns
`aegis decompose`, parses, spawns `aegis execute-node` per node, … This
duplicates the conductor loop in the dashboard server, can't be reused by
`serve`, and scatters the lifecycle across N processes with no single owner. R1
forbids it.

Chosen model:

- `OrchestrationRuntime` is a **library object** (`src/runtime/runtime.ts`) that
  imports `decomposeTask`, `evaluatePolicy`, `Scheduler`, `executeNode`,
  `finalizeCost` and calls them as functions — the same modules the stepwise CLI
  commands call, now sequenced in one place.
- **`aegis run <run_id>`** constructs the runtime and `await`s `startRun`. This
  is the process boundary.
- **Dashboard** spawns `aegis run <run_id>` as a child
  (`processInfo.executorType: "spawned"`, records `pid`) and streams the audit
  log. It never imports the runtime; it just starts the child and tails events.
- **`serve`** constructs the runtime **in-process**
  (`executorType: "in_process"`) and `await`s `startRun` directly within the
  request handler (or a worker), because an HTTP server already owns a
  long-lived process — spawning a child per request would be wasteful.

One runtime, two process topologies, selected by `processInfo.executorType`.

---

## 9. API surface for the Dashboard

All endpoints are additive to the existing dashboard server. Shapes below are
the contract; no handler code is written in this design.

### 9.1 `POST /api/run` — create + start a run

```jsonc
// Request
{
  "goal": "Build a REST API with JWT auth",
  "project": "myapp",
  "config": {                      // → RunConfig (all optional; defaults shown)
    "autonomy": "guarded",
    "strategy": "intelligent",
    "skipSpec": false,
    "specMaxRounds": 5
  }
}
// Response 201
{
  "run_id": "run_9f3c…",
  "status": "draft",               // becomes spec_refining|spec_confirmed once started
  "project": "myapp",
  "stream": "/api/run/run_9f3c…/stream"
}
```

Server: `store.createRun(...)` → spawn `aegis run <run_id>` → return immediately.
The run's progress arrives over the stream, not this response.

### 9.2 `GET /api/run/:id` — run state (poll)

```jsonc
// Response 200 — the materialized RunRecord + derived node states (RunState, §8)
{
  "run": {
    "id": "run_9f3c…", "graphId": "graph_a1…", "project": "myapp",
    "status": "running", "config": { "autonomy": "guarded", "strategy": "intelligent" },
    "specId": "exec_…", "executionId": "exec_…",
    "createdAt": "2026-06-28T10:00:00Z", "startedAt": "2026-06-28T10:00:12Z",
    "cost": null, "quality": null,
    "processInfo": { "pid": 4821, "executorType": "spawned" }
  },
  "graph": { "id": "graph_a1…", "nodes": [ … ], "edges": [ … ], "metadata": { "version": 3, … } },
  "nodes": {
    "n1": { "status": "completed", "tokensUsed": 1820, "costUsd": 0.0055, "modelId": "claude-sonnet-4-6", … },
    "n2": { "status": "running", "startedAt": "…", "tokensUsed": 0, "costUsd": null, … }
  },
  "pendingGates": []
}
```

### 9.3 `GET /api/runs` — list runs

```jsonc
// GET /api/runs?project=myapp
// Response 200 — O(1) per run from the runs/ cache (§5.3); no log replay
{
  "runs": [
    { "id": "run_9f3c…", "status": "running",   "goal": "Build a REST API…", "createdAt": "…", "cost": null },
    { "id": "run_7a21…", "status": "completed", "goal": "Add OAuth…",        "createdAt": "…",
      "cost": { "total_cost_usd": 0.41, … }, "quality": { "score": 92, "badge": "Gold" } }
  ]
}
```

### 9.4 `POST /api/run/:id/cancel`

```jsonc
// Request  (empty body)
// Response 200
{ "run_id": "run_9f3c…", "status": "cancelled", "cancelledAt": "2026-06-28T10:03:44Z" }
```

Server signals the spawned child (sets a cancel flag the runtime checks between
waves, §4.1); the runtime writes `ABORTED` and transitions to `cancelled`.

### 9.5 `POST /api/run/:id/spec-reply` — answer the preflight spec gate

The v0.4.1 `GateResolution` for the one live gate (§7.3).

```jsonc
// Request
{
  "answers": [
    "Postgres, not MySQL",
    "JWT in an httpOnly cookie",
    "Rate-limit: 100 req/min per IP"
  ]
}
// Response 200
{
  "run_id": "run_9f3c…",
  "status": "spec_refining",       // → "spec_confirmed" once advanceSpec converges + user confirms
  "phase": "asking",               // SpecPhase
  "round": 2,
  "openQuestions": 1
}
```

Server feeds the answers into the persisted `SpecState`, runs one Spec Agent
round, writes `SPEC_QUESTION`/`SPEC_REFINED`, and (when converged + confirmed)
`SPEC_CONFIRMED` — exactly the v4.3 flow, now addressed by run id.

### 9.6 `GET /api/run/:id/stream` — SSE live state

Server-Sent Events; reuses the existing `dashboard-state.ts` SSE message types
(`snapshot` / `patch` / `checkpoints` / `resumed` / `shutdown`) plus two
run-level additions:

```jsonc
// event: run-status
data: { "type": "run_status", "runId": "run_9f3c…", "status": "running", "seq": 41 }

// event: spec  (drives the preflight Q&A panel)
data: { "type": "spec", "runId": "run_9f3c…", "phase": "asking", "round": 2,
        "questions": ["Which database?"], "openQuestions": 1 }

// existing node/cost/checkpoint patches, unchanged from dashboard-state.ts
data: { "type": "patch", "nodeId": "n2", "node": { "status": "RUNNING", … }, "cost": { … } }

// terminal
data: { "type": "shutdown", "reason": "completed" }
```

The stream is produced by tailing the audit log and running the
`buildDashboardState` reducer (R3) — the server holds no orchestration state of
its own, only the projection.

---

## 10. v0.4.1 scope — the minimal closed loop

**Implemented:**

1. `PlanGraph` / `GraphNode` / `NodeConfig` / `RunRecord` / `RunConfig` /
   `RunStatus` types (`src/runtime/types.ts`).
2. `planGraphFromDAG` / `dagFromPlanGraph` converters (§6), with round-trip
   tests against `validateDAG`.
3. `ExecutionStateStore` over `runs/` + `graphs/` (§5), plus `runsDir`/
   `graphsDir` on `ProjectContext` and `rebuildRun` sharing the
   `buildDashboardState` reducer.
4. `OrchestrationRuntime.startRun` / `cancelRun` / `getRunState` driving the
   **v0.4.1 transitions only** (§3.2), in-process, over the existing engine
   modules (§4.1, §8.1).
5. `aegis run` CLI command (one-shot `--goal`, resume `<run_id>`, `--cancel`).
6. Dashboard endpoints `POST /api/run`, `GET /api/run/:id`, `GET /api/runs`,
   `POST /api/run/:id/cancel`, `POST /api/run/:id/spec-reply`,
   `GET /api/run/:id/stream` (§9), with the Dashboard spawning `aegis run`.
7. The **one live human gate**: the preflight `spec_refining` gate (§7.3).

**The closed loop v0.4.1 delivers:** a user (CLI or Dashboard) submits a goal →
optional spec refinement → automatic decompose into a PlanGraph → policy +
schedule → execute every node → finalize cost → a `completed` `RunRecord` with
cost and quality, listable and streamable as one object.

---

## 11. Future extension points (designed, not built)

| Extension | Hook already in the design |
|-----------|----------------------------|
| **Visual node editor** (DaVinci/ComfyUI-style) | `PlanGraph.edges` are explicit; `GraphNode.position`, `NodeConfig` as an editable struct, `GraphMetadata.version` as the optimistic-lock token. `saveGraph` bumps the version. |
| **Human gates** (approval, manual edit, on-failure triage) | `HumanGate` / `GateResolution` types (§7), reserved `RunStatus` states (§3.3), the pause→surface→resume protocol (§7.2), `resolveGate` on the runtime. |
| **Mixture-of-Agents / orchestrate nodes** | Reserved `NodeType` extensions ("orchestrate", "moa", "human_gate", §2.2); `NodeConfig.executionPlan` already carries intra-node multi-agent strategy (v3.2). |
| **Recursive orchestration** (ROADMAP v5.6) | An "orchestrate"-type `GraphNode` whose `startRun` spawns a child `RunRecord`; `RunRecord.executionId` links parent↔child in the audit chain. |
| **Learned routing** (ROADMAP v5.5) | `RunConfig.strategy` is an enum; add a `"learned"` value. The router *suggests* a `NodeConfig.modelHint`; PolicyGate still decides (white-box preserved). |
| **`aegis serve`** (ROADMAP v5.4) | `processInfo.executorType: "in_process"`; the runtime is already caller-agnostic (§4.4); extended usage comes from `RunRecord.cost`. |
| **Provider fallback** | `NodeConfig.providerFallbackChain` carried & persisted now, enforced later (§6.3). |
| **Branch / compare / rerun** | `branching` / `rerunning_node` reserved states + `branch_from_checkpoint` / `compare_outputs` / `rerun_node` gate kinds, anchored on the existing v4.6 completed-node checkpoints. |

---

## 12. What NOT to build in v0.4.1

- **No visual editor / canvas.** Types support it; no UI ships. The Dashboard's
  New Run is a form + a live run view, not a node canvas.
- **No human gates beyond the spec preflight.** `waiting_for_approval`,
  `waiting_for_human_edit`, `paused_on_failure` are *types and reserved
  statuses only* — no transitions, no UI.
- **No enforcement of the reserved `NodeConfig` fields**
  (`providerFallbackChain`, `capabilityGrants`, `humanGates`). They are persisted
  in the `PlanGraph` and dropped on lower (§6.3); the engine never sees them.
- **No new authoritative store.** The audit log stays the source of truth (R3);
  `RunRecord` is a rebuildable cache. We do not build a database.
- **No changes to `decomposer.ts`, `policy-gate.ts`, `execute-node.ts`,
  `scheduler.ts`, or `subagent-bridge.ts`.** The runtime wraps them (R5). The
  only edit to an existing file is adding `runsDir`/`graphsDir` to
  `ProjectContext` + `ensureProjectDirs`.
- **No recursive / MoA / learned routing.** Those are v5.5/v5.6 (§11); v0.4.1
  ships the single-level closed loop.
- **No OpenAI-compatible endpoint.** `serve` is v5.4; v0.4.1 only ensures the
  runtime is shaped so `serve` can call it without re-plumbing (§4.4).

---

## 13. Open questions (to resolve before implementation)

1. **Single id vs. separate ids.** Should `RunRecord.executionId` always equal
   `specId` (one id threading the whole run), or stay distinct? Recommendation:
   thread one `exec_<uuid>` from spec through execute so the audit log, spec
   file, decision file, and run share a key — simplest to reason about and to
   `rebuildRun` from. Keep the field distinct in the *type* for the rare adopt
   case.
2. **Reducer sharing.** `rebuildRun` (§5.3) and the SSE stream (§9.6) should
   share `buildDashboardState`. Does the run-level projection need its own
   reducer, or can `buildDashboardState` return run status directly? Lean
   toward extending `buildDashboardState` so there is one projection, not two.
3. **Cancellation granularity.** v0.4.1 cancels between waves (§8). Is mid-node
   cancellation ever needed, or is wave-boundary cancellation sufficient until
   the gate machinery lands? Recommendation: wave-boundary only for v0.4.1.
4. **Graph version vs. plan mtime.** `GraphMetadata.version` is the intended
   replacement for the M-5 mtime optimistic-lock (CLAUDE.md known issue). Should
   v0.4.1 migrate the existing `POST /api/plan` editor to the version counter, or
   leave that to the editor milestone? Recommendation: leave `current-plan.yml`'s
   mtime lock as-is; new graph edits use `version` from day one.
```
