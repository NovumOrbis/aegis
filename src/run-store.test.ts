import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { contextForProject } from "./project-context.js";
import { AuditLog } from "./audit-log.js";
import {
  createRun,
  getRun,
  listRuns,
  updateRunStatus,
  patchRun,
  getGraph,
  saveGraph,
  rebuildRun,
  rebuildRunReadOnly,
  isValidGraphId,
  type RunConfig,
} from "./run-store.js";
import { planGraphFromDAG } from "./plan-graph.js";
import type { DAGPlan } from "./decomposer.js";

const ROOT = ".aegis/test-run-store";

function cleanup() {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
}
beforeEach(cleanup);
afterEach(cleanup);

function ctx() {
  return contextForProject("widget", ROOT);
}

function defaultConfig(): RunConfig {
  return { autonomy: "guarded", strategy: "intelligent" };
}

function samplePlan(): DAGPlan {
  return {
    goal: "Build a REST API",
    risk_level: "L2",
    nodes: [
      { id: "n1", name: "a", description: "a", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100 },
      { id: "n2", name: "b", description: "b", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 100 },
    ],
  };
}

describe("createRun / getRun", () => {
  it("creates a run in draft status with a generated id", () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig(), "Build a REST API");
    expect(run.id).toMatch(/^run_/);
    expect(run.status).toBe("draft");
    expect(run.goal).toBe("Build a REST API");
    expect(run.graphId).toBeUndefined();
  });

  it("persists the run so getRun can reload it", () => {
    const c = ctx();
    const created = createRun(c, null, defaultConfig(), "goal");
    const loaded = getRun(c, created.id);
    expect(loaded).toEqual(created);
  });

  it("getRun returns null for a nonexistent run", () => {
    expect(getRun(ctx(), "run_does_not_exist")).toBeNull();
  });

  it("getRun returns null for a malformed cache file", () => {
    const c = ctx();
    mkdirSync(c.runsDir, { recursive: true });
    writeFileSync(join(c.runsDir, "run_bad.json"), "{ not json", "utf8");
    expect(getRun(c, "run_bad")).toBeNull();
  });

  it("createRun with a graph sets graphId and persists the graph", () => {
    const c = ctx();
    const graph = planGraphFromDAG(samplePlan(), { project: "widget" });
    const run = createRun(c, graph, defaultConfig(), graph.goal);
    expect(run.graphId).toBe(graph.id);
    expect(getGraph(c, graph.id)).toEqual(graph);
  });

  it("rejects a graph whose goal differs from the canonical run goal", () => {
    const c = ctx();
    const graph = planGraphFromDAG(samplePlan(), { project: "widget" });

    expect(() => createRun(c, graph, defaultConfig(), "different canonical goal"))
      .toThrow(/RUN_GRAPH_GOAL_MISMATCH/);
    expect(getGraph(c, graph.id)).toBeNull();
    expect(listRuns(c)).toEqual([]);
  });
});

describe("listRuns", () => {
  it("returns an empty array when no runs exist", () => {
    expect(listRuns(ctx())).toEqual([]);
  });

  it("lists every created run, most-recently-created first", async () => {
    const c = ctx();
    const r1 = createRun(c, null, defaultConfig(), "first");
    await new Promise(r => setTimeout(r, 5));
    const r2 = createRun(c, null, defaultConfig(), "second");
    const runs = listRuns(c);
    expect(runs.map(r => r.id)).toEqual([r2.id, r1.id]);
  });
});

describe("updateRunStatus / patchRun", () => {
  it("updateRunStatus changes only the status field", () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig(), "goal");
    updateRunStatus(c, run.id, "spec_refining");
    expect(getRun(c, run.id)?.status).toBe("spec_refining");
  });

  it("updateRunStatus on a nonexistent run is a silent no-op", () => {
    expect(() => updateRunStatus(ctx(), "run_missing", "running")).not.toThrow();
  });

  it("patchRun merges arbitrary fields without clobbering the rest", () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig(), "goal");
    patchRun(c, run.id, { startedAt: "2026-06-28T10:00:00Z", executionId: "exec_1" });
    const loaded = getRun(c, run.id);
    expect(loaded?.startedAt).toBe("2026-06-28T10:00:00Z");
    expect(loaded?.executionId).toBe("exec_1");
    expect(loaded?.goal).toBe("goal");
  });
});

describe("getGraph / saveGraph", () => {
  it("round-trips a PlanGraph", () => {
    const c = ctx();
    const graph = planGraphFromDAG(samplePlan(), { project: "widget" });
    saveGraph(c, graph);
    expect(getGraph(c, graph.id)).toEqual(graph);
  });

  it("getGraph returns null for a nonexistent graph", () => {
    expect(getGraph(ctx(), "graph_missing")).toBeNull();
  });

  it("saveGraph bumps metadata.version on overwrite", () => {
    const c = ctx();
    const graph = planGraphFromDAG(samplePlan(), { project: "widget" });
    saveGraph(c, graph);
    saveGraph(c, graph);
    expect(getGraph(c, graph.id)?.metadata.version).toBe(2);
  });
});

describe("rebuildRun", () => {
  it("returns null for a nonexistent run", () => {
    expect(rebuildRun(ctx(), "run_missing")).toBeNull();
  });

  it("returns the cached run unchanged when it has no executionId yet", () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig(), "goal");
    expect(rebuildRun(c, run.id)).toEqual(run);
  });

  it("derives 'running' from NODE_STARTED, overriding a stale cached 'draft' status", () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig(), "goal");
    patchRun(c, run.id, { executionId: "exec_run" });
    const log = new AuditLog(c.auditLogPath);
    log.append("NODE_STARTED", "exec_run", { node_id: "n1" });

    const rebuilt = rebuildRun(c, run.id);
    expect(rebuilt?.status).toBe("running");
    // the cache itself is corrected, not just the return value
    expect(getRun(c, run.id)?.status).toBe("running");
  });

  it("derives 'completed' + quality from EXECUTION_COMPLETED/COST_SUMMARY, overriding stale cache", () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig(), "goal");
    patchRun(c, run.id, { executionId: "exec_done", status: "running" });
    const log = new AuditLog(c.auditLogPath);
    log.append("NODE_STARTED", "exec_done", { node_id: "n1" });
    log.append("NODE_COMPLETED", "exec_done", { node_id: "n1" });
    log.append("COST_SUMMARY", "exec_done", {
      total_input_tokens: 100,
      total_output_tokens: 50,
      total_cost_usd: 0.01,
      by_model: {},
      by_harness: {},
      by_provider: {},
      estimated_fraction: 0,
    });
    log.append("EXECUTION_COMPLETED", "exec_done", { total_tokens: 150, duration_seconds: 1, nodes_completed: 1, nodes_failed: 0 });

    const rebuilt = rebuildRun(c, run.id);
    expect(rebuilt?.status).toBe("completed");
    expect(rebuilt?.cost?.total_cost_usd).toBe(0.01);
    expect(rebuilt?.quality?.score).toBeGreaterThanOrEqual(0);
    expect(rebuilt?.completedAt).toBeDefined();
  });

  it.each([
    ["VERIFIED", "verified_pass", "AUDIT_PASS"],
    ["UNVERIFIED", "reviewer_credential_absent", "AUDIT_UNVERIFIED"],
    ["SKIPPED", "policy_layer2_not_required", "AUDIT_SKIPPED"],
    ["UNKNOWN_LEGACY", "legacy_no_evidence", "AUDIT_PASS"],
  ] as const)("materializes score state/reason for %s without widening RunStatus", (state, reason, layer2Event) => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig(), `quality-${state}`);
    const executionId = `exec_run_quality_${state.toLowerCase()}`;
    patchRun(c, run.id, { executionId, status: "running" });
    const log = new AuditLog(c.auditLogPath);
    log.append("PLAN_CREATED", executionId, {
      goal: "quality fixture",
      risk_level: "L2",
      node_count: 1,
      nodes: ["n1"],
    });
    // CVC-1: the planned task's own lifecycle evidence — a planned task that
    // never completed cannot carry any of these four verdicts.
    log.append("NODE_STARTED", executionId, { node_id: "n1" });
    log.append("NODE_COMPLETED", executionId, { node_id: "n1" });
    log.append("AUDIT_PASS", executionId, { node_id: "n1", audit_layer: "static" });
    log.append(layer2Event, executionId, {
      node_id: "n1",
      audit_layer: "llm_judge",
      ...(state === "UNKNOWN_LEGACY"
        ? { reviewer_model: "legacy-reviewer" }
        : {
            verification_state: state,
            reason_code: reason,
            required_layers: ["static", "llm_judge"],
            layers_run: ["static", "llm_judge"],
          }),
    });
    log.append("EXECUTION_COMPLETED", executionId, { nodes_completed: 1, nodes_failed: 0 });

    const rebuilt = rebuildRun(c, run.id);
    expect(rebuilt?.status).toBe("completed");
    expect(rebuilt?.quality).toMatchObject({ verificationState: state, reasonCode: reason });
    expect(typeof rebuilt?.quality?.score).toBe("number");
    expect(typeof rebuilt?.quality?.badge).toBe("string");

    // A read-only machine consumer receives the same additive fields through
    // the second existing reconstruction site, without reading the log.
    const readOnly = rebuildRunReadOnly(c, run.id);
    expect(readOnly?.quality).toMatchObject({ verificationState: state, reasonCode: reason });
    expect(readOnly?.status).toBe("completed");
  });

  it("derives 'cancelled' from an ABORTED event", () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig(), "goal");
    patchRun(c, run.id, { executionId: "exec_abort", status: "running" });
    const log = new AuditLog(c.auditLogPath);
    log.append("NODE_STARTED", "exec_abort", { node_id: "n1" });
    log.append("ABORTED", "exec_abort", { reason: "human cancel" });

    const rebuilt = rebuildRun(c, run.id);
    expect(rebuilt?.status).toBe("cancelled");
    expect(rebuilt?.failureReason).toBeUndefined();
  });

  it.each([
    ["human_cancelled", { human_cancelled: true }],
    ["user_cancelled", { user_cancelled: true }],
    ["structured human cancellation", { cause: "human_cancellation" }],
  ] as const)("derives 'cancelled' from %s", (_label, fields) => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig(), "goal");
    const executionId = `exec_abort_${_label.replaceAll(" ", "_")}`;
    patchRun(c, run.id, { executionId, status: "running" });
    const log = new AuditLog(c.auditLogPath);
    log.append("ABORTED", executionId, fields);

    const rebuilt = rebuildRun(c, run.id);
    expect(rebuilt?.status).toBe("cancelled");
    expect(rebuilt?.failureReason).toBeUndefined();
  });

  it("derives 'failed' and preserves reason from a non-human ABORTED event", () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig(), "goal");
    patchRun(c, run.id, { executionId: "exec_abort_failed", status: "running" });
    const log = new AuditLog(c.auditLogPath);
    log.append("ABORTED", "exec_abort_failed", { reason: "decompose failed: ANTHROPIC_API_KEY not set" });

    const rebuilt = rebuildRun(c, run.id);
    expect(rebuilt?.status).toBe("failed");
    expect(rebuilt?.failureReason).toBe("decompose failed: ANTHROPIC_API_KEY not set");
  });

  it("derives 'failed' from a terminally-failed node with nothing in flight", () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig(), "goal");
    patchRun(c, run.id, { executionId: "exec_fail", status: "running" });
    const log = new AuditLog(c.auditLogPath);
    log.append("NODE_STARTED", "exec_fail", { node_id: "n1" });
    log.append("NODE_FAILED", "exec_fail", { node_id: "n1", error: "boom" });

    expect(rebuildRun(c, run.id)?.status).toBe("failed");
  });

  it("does not call a node failed when it was retried and later completed", () => {
    const c = ctx();
    const run = createRun(c, null, defaultConfig(), "goal");
    patchRun(c, run.id, { executionId: "exec_retry", status: "running" });
    const log = new AuditLog(c.auditLogPath);
    log.append("NODE_STARTED", "exec_retry", { node_id: "n1" });
    log.append("NODE_FAILED", "exec_retry", { node_id: "n1", error: "transient" });
    log.append("NODE_STARTED", "exec_retry", { node_id: "n1" });
    log.append("NODE_COMPLETED", "exec_retry", { node_id: "n1" });

    expect(rebuildRun(c, run.id)?.status).toBe("running");
  });
});

describe("isValidGraphId", () => {
  it("accepts canonical graph_ ids", () => {
    expect(isValidGraphId("graph_abc123")).toBe(true);
    expect(isValidGraphId("graph_A1-B2_C3")).toBe(true);
  });

  it("rejects ids without the graph_ prefix", () => {
    expect(isValidGraphId("run_abc")).toBe(false);
    expect(isValidGraphId("abc123")).toBe(false);
    expect(isValidGraphId("")).toBe(false);
  });

  it("rejects path-traversal payloads", () => {
    expect(isValidGraphId("../etc/passwd")).toBe(false);
    expect(isValidGraphId("graph_../../secret")).toBe(false);
  });

  it("rejects non-string inputs", () => {
    expect(isValidGraphId(null)).toBe(false);
    expect(isValidGraphId(undefined)).toBe(false);
    expect(isValidGraphId(42)).toBe(false);
  });

  it("enforced in getGraph/saveGraph: throws on invalid graphId", () => {
    const c = ctx();
    expect(() => getGraph(c, "../../etc/passwd")).toThrow(/invalid graphId/);
    const graph = planGraphFromDAG(samplePlan(), { project: "widget" });
    expect(() => saveGraph(c, { ...graph, id: "bad/id" })).toThrow(/invalid graphId/);
  });
});
