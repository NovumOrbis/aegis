import { mkdtempSync, realpathSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { DAGPlan } from "./decomposer.js";
import { planGraphFromDAG, dagFromPlanGraph } from "./plan-graph.js";
import { contextForProject, ensureProjectDirs, type ProjectContext } from "./project-context.js";
import { createRun, patchRun, type RunConfig } from "./run-store.js";
import {
  computePlanHash,
  decisionPath,
  saveDecision,
  stampDecision,
  type PersistedPolicyDecision,
} from "./decision-store.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";
import type { ExecutableDecision, PolicyDecision } from "./policy-gate.js";

const authorityRoots = new Set<string>();

export interface PersistedTestAuthority {
  readonly path: string;
  readonly root: string;
  readonly decision: PersistedPolicyDecision;
  readonly projectContext: ProjectContext;
  readonly runId: string;
  readonly plan: DAGPlan;
}

/** Create the same persisted, executable authority record that a worker loads. */
export function persistTestAuthority(
  decision: PolicyDecision,
  plan: DAGPlan,
  prefix = "aegis-test-authority-",
): PersistedTestAuthority {
  const planHash = computePlanHash(plan);
  if (!planHash) throw new Error("test authority requires a plan hash");
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  authorityRoots.add(root);
  const baseContext = contextForProject(decision.projectIdentity.name, root);
  // Test decisions often use a synthetic canonical root. Keep the storage
  // location temporary while making the persisted project identity match the
  // decision under test; production contexts always use their real identity.
  const projectContext: ProjectContext = {
    ...baseContext,
    decisionsDir: root,
    runsDir: join(root, "runs"),
    graphsDir: join(root, "graphs"),
    projectIdentity: decision.projectIdentity,
  };
  ensureProjectDirs(projectContext);
  const graph = planGraphFromDAG(plan, { project: projectContext.name });
  const persistedPlan = dagFromPlanGraph(graph);
  const persistedPlanHash = computePlanHash(persistedPlan);
  if (!persistedPlanHash) throw new Error("test authority requires a hashable persisted PlanGraph");
  const runConfig: RunConfig = { autonomy: "full", strategy: "fixed" };
  const run = createRun(projectContext, graph, runConfig, persistedPlan.goal);
  patchRun(projectContext, run.id, {
    executionId: decision.executionId,
    status: "running",
    graphId: graph.id,
  });
  const executable: ExecutableDecision = "approvedExecutor" in decision && decision.approvedExecutor
    ? decision as ExecutableDecision
    : {
        ...decision,
        approvedExecutor: resolveLocalExecutorIdentity({ command: process.execPath }),
      };
  const stamped = stampDecision(executable, persistedPlanHash);
  const path = decisionPath(projectContext.decisionsDir, decision.executionId);
  saveDecision(path, stamped, { planHash: persistedPlanHash });
  return { path, root, decision: stamped, projectContext, runId: run.id, plan: persistedPlan };
}

/** Remove temporary authority records created by the direct-library fixtures. */
export function cleanupTestAuthorities(): void {
  for (const root of authorityRoots) rmSync(root, { recursive: true, force: true });
  authorityRoots.clear();
}
