/**
 * Authoritative source for Public Alpha worker execution.
 *
 * A caller-supplied DAGPlan or PolicyDecision is not an authority record. The
 * worker boundary resolves the run and graph from the project's persisted
 * stores, then loads the decision from the execution-scoped decision path.
 * Callers may provide an expected plan as a consistency check, but execution
 * always uses the plan returned by this loader.
 */

import { dagFromPlanGraph } from "./plan-graph.js";
import type { DAGPlan } from "./decomposer.js";
import { computePlanHash, decisionPath, loadBoundDecision, MAX_ENFORCEMENT_DECISION_AGE_MS } from "./decision-store.js";
import {
  assertRunGraphGoalBinding,
  getGraph,
  getRun,
  type RunRecord,
} from "./run-store.js";
import type { PolicyDecision } from "./policy-gate.js";
import type { ProjectContext } from "./project-context.js";

export interface WorkerAuthoritySourceRef {
  readonly projectContext: ProjectContext;
  readonly runId: string;
}

export interface AuthoritativeWorkerSource {
  readonly run: RunRecord;
  readonly graphId: string;
  readonly plan: DAGPlan;
  readonly planHash: string;
  readonly decision: PolicyDecision;
  readonly decisionPath: string;
  readonly decisionId: string;
}

export type WorkerAuthoritySourceFailure = {
  readonly ok: false;
  readonly code:
    | "run_absent"
    | "run_malformed"
    | "run_execution_mismatch"
    | "run_project_mismatch"
    | "graph_absent"
    | "graph_malformed"
    | "graph_lowering_failed"
    | "plan_identity_failed"
    | "run_graph_goal_mismatch"
    | "plan_mismatch"
    | "decision_absent"
    | "decision_invalid"
    | "decision_mismatch";
  readonly reason: string;
  /** Underlying persisted-decision denial, retained for audit compatibility. */
  readonly causeCode?: string;
};

export type WorkerAuthoritySourceResult =
  | { readonly ok: true; readonly source: AuthoritativeWorkerSource }
  | WorkerAuthoritySourceFailure;

/**
 * Resolve a worker's graph/decision pair from the persisted run identity.
 * `expectedPlan` is never used as the authority; it only prevents a direct
 * caller from substituting a plan whose hash differs from the graph attached
 * to the persisted run.
 */
export function loadAuthoritativeWorkerSource(
  ref: WorkerAuthoritySourceRef,
  executionId: string,
  expectedPlan?: DAGPlan,
): WorkerAuthoritySourceResult {
  let run: RunRecord | null;
  try {
    run = getRun(ref.projectContext, ref.runId);
  } catch (error) {
    return {
      ok: false,
      code: "run_malformed",
      reason: `authoritative run identity is invalid: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (run === null) {
    return { ok: false, code: "run_absent", reason: `authoritative run "${ref.runId}" is absent` };
  }
  if (run.id !== ref.runId) {
    return {
      ok: false,
      code: "run_malformed",
      reason: `authoritative run record id "${run.id}" differs from requested run "${ref.runId}"`,
    };
  }
  if (run.executionId !== executionId) {
    return {
      ok: false,
      code: "run_execution_mismatch",
      reason: `authoritative run execution "${run.executionId ?? "absent"}" differs from "${executionId}"`,
    };
  }
  if (run.project !== ref.projectContext.name) {
    return {
      ok: false,
      code: "run_project_mismatch",
      reason: `authoritative run project "${run.project}" differs from context "${ref.projectContext.name}"`,
    };
  }
  if (run.graphId === undefined) {
    return { ok: false, code: "graph_absent", reason: "authoritative run has no PlanGraph" };
  }

  let graph;
  try {
    graph = getGraph(ref.projectContext, run.graphId);
  } catch (error) {
    return {
      ok: false,
      code: "graph_malformed",
      reason: `authoritative PlanGraph identity is invalid: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (graph === null) {
    return { ok: false, code: "graph_absent", reason: `authoritative PlanGraph "${run.graphId}" is absent` };
  }
  if (graph.id !== run.graphId) {
    return {
      ok: false,
      code: "graph_malformed",
      reason: `authoritative PlanGraph id "${graph.id}" differs from RunRecord graph "${run.graphId}"`,
    };
  }
  if (graph.metadata.project !== ref.projectContext.name) {
    return {
      ok: false,
      code: "run_project_mismatch",
      reason: `authoritative PlanGraph project "${graph.metadata.project}" differs from context "${ref.projectContext.name}"`,
    };
  }
  const goalBinding = assertRunGraphGoalBinding(run, graph);
  if (!goalBinding.ok) {
    return {
      ok: false,
      code: "run_graph_goal_mismatch",
      reason: `${goalBinding.code}: ${goalBinding.reason}`,
    };
  }

  let plan: DAGPlan;
  try {
    plan = dagFromPlanGraph(graph);
  } catch (error) {
    return {
      ok: false,
      code: "graph_lowering_failed",
      reason: `authoritative PlanGraph could not be lowered: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const planHash = computePlanHash(plan);
  if (planHash === undefined) {
    return { ok: false, code: "plan_identity_failed", reason: "authoritative PlanGraph has no hashable execution plan" };
  }
  if (expectedPlan !== undefined) {
    const expectedHash = computePlanHash(expectedPlan);
    if (expectedHash === undefined || expectedHash !== planHash) {
      return {
        ok: false,
        code: "plan_mismatch",
        reason: "caller-supplied plan does not match the persisted run PlanGraph",
      };
    }
  }

  const persistedDecisionPath = decisionPath(ref.projectContext.decisionsDir, executionId);
  const loaded = loadBoundDecision(persistedDecisionPath, {
    executionId,
    planHash,
    maxAgeMs: MAX_ENFORCEMENT_DECISION_AGE_MS,
    requireDecisionId: true,
    requiredNodeIds: plan.nodes.map(node => node.id),
    canonicalRoot: ref.projectContext.projectIdentity.canonicalRoot,
  });
  if (!loaded.ok) {
    return {
      ok: false,
      code: loaded.code === "decision_absent" ? "decision_absent" : "decision_invalid",
      reason: `persisted PolicyDecision refused (${loaded.code}): ${loaded.reason}`,
      causeCode: loaded.code,
    };
  }
  if (loaded.decision.projectIdentity.name !== ref.projectContext.name) {
    return {
      ok: false,
      code: "decision_mismatch",
      reason: `persisted PolicyDecision project "${loaded.decision.projectIdentity.name}" differs from context "${ref.projectContext.name}"`,
    };
  }
  return {
    ok: true,
    source: {
      run,
      graphId: run.graphId,
      plan,
      planHash,
      decision: loaded.decision,
      decisionPath: persistedDecisionPath,
      decisionId: loaded.decisionId,
    },
  };
}
