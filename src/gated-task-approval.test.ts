/**
 * PA-2 (HD-1 Option A) — gated tasks confirmed through the one G1 plan
 * approval, and enforced at execution from the same canonical derivation.
 *
 * Runs are driven by the REAL runtime to the plan gate (stubbed planner
 * transport, stubbed worker transport — no model call, no spawn). Approvals
 * go through the real `recordPlanApproval`; execution goes through the real
 * `startRun` → `executeNode` gate.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AuditLog, type AuditEvent } from "./audit-log.js";
import { saveLedger } from "./approval-ledger.js";
import type { DAGNode, DAGPlan } from "./decomposer.js";
import {
  compareGatedTaskIds,
  describeGatedTaskReason,
  GATED_TASK_SET_CONTRACT,
  gatedTaskFor,
  gatedTasks,
  parseGatedTaskSet,
  type GatedTaskSet,
} from "./execution-gates.js";
import { projectGovernanceView } from "./governance-view.js";
import { terminalAttribution } from "./operator-attribution.js";
import { startRun, type OrchestrationRuntimeOptions } from "./orchestration-runtime.js";
import {
  checkPlanApprovalAdmission,
  checkPlanApprovalGatedConfirmation,
  derivePlanApprovalGatedTasks,
  planApprovalConfirmsGatedTask,
  readPlanApprovalRecord,
  recordPlanApproval,
  type PlanApprovalStores,
} from "./plan-approval.js";
import { contextForProject, type ProjectContext } from "./project-context.js";
import { createRun, getGraph, getRun } from "./run-store.js";
import { loadAuthoritativeWorkerSource } from "./worker-authority-source.js";
import { boundTestContext } from "./test-support/test-target.js";

// ─── fixtures ────────────────────────────────────────────────────────────────

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function node(
  id: string,
  name: string,
  description: string,
  type: DAGNode["type"],
  risk: DAGNode["risk_level"],
  caps: string[],
  deps: string[] = [],
): DAGNode {
  return {
    id, name, description, type, depends_on: deps, risk_level: risk, estimated_tokens: 1000,
    required_capabilities: caps as NonNullable<DAGNode["required_capabilities"]>,
    ...(type === "implement" ? { artifacts: ["package.json"] } : {}),
  };
}

const JWT = node("n1", "Implement JWT token validation", "Add middleware in src/auth.ts that validates bearer tokens",
  "implement", "L2", ["fileRead", "fileWrite"]);
const PARSER = node("n1", "Build URL parser", "Write src/url.ts exporting parseUrl", "implement", "L2", ["fileRead", "fileWrite"]);
const SUMMARY = node("n2", "Summarize", "Report what was built", "deliver", "L1", ["fileRead"], ["n1"]);

function plan(goal: string, nodes: DAGNode[]): DAGPlan {
  return { planVersion: 3, goal, risk_level: nodes.some(n => n.risk_level === "L4") ? "L4" : "L2", nodes };
}

const PLAIN = () => plan("Build a URL parser", [PARSER, SUMMARY]);
const E3 = () => plan("Add JWT auth to the API", [JWT, SUMMARY]);
const L4 = () => plan("Refactor billing", [
  node("n1", "Refactor the billing module", "Restructure src/billing.ts into smaller functions", "implement", "L4", ["fileRead", "fileWrite"]),
  SUMMARY,
]);
const MULTI = () => plan("Harden the API", [
  JWT,
  node("n2", "Survey endpoints", "Read the route table in src/routes.ts", "research", "L1", ["fileRead"]),
  node("n3", "Refactor the billing module", "Restructure src/billing.ts", "implement", "L4", ["fileRead", "fileWrite"], ["n1"]),
]);

function fetcherFor(value: DAGPlan): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(value) }] }), { status: 200 })) as unknown as typeof fetch;
}

function optionsFor(value: DAGPlan): OrchestrationRuntimeOptions {
  return {
    decompose: { apiKey: "test-key", fetcher: fetcherFor(value) },
    testExecutorTransport: async () => "Implemented the requested change in src/auth.ts and reported the result.",
  };
}

interface GatedRun {
  ctx: ProjectContext;
  runId: string;
  executionId: string;
  value: DAGPlan;
}

async function runToGate(value: DAGPlan, policy?: Record<string, unknown>): Promise<GatedRun> {
  const root = mkdtempSync(join(tmpdir(), "aegis-pa2-"));
  dirs.push(root);
  const ctx = boundTestContext("pa2", join(root, ".aegis"));
  if (policy !== undefined) {
    mkdirSync(ctx.root, { recursive: true });
    writeFileSync(ctx.policyPath, JSON.stringify(policy));
  }
  const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true }, value.goal);
  await startRun(ctx, run.id, optionsFor(value));
  const gated = getRun(ctx, run.id);
  expect(gated?.status).toBe("waiting_for_approval");
  return { ctx, runId: run.id, executionId: gated!.executionId as string, value };
}

function storesFor(ctx: ProjectContext, withContext = true): PlanApprovalStores {
  return {
    approvalsDir: ctx.approvalsDir,
    decisionsDir: ctx.decisionsDir,
    auditLogPath: ctx.auditLogPath,
    canonicalRoot: ctx.projectIdentity.canonicalRoot,
    ...(withContext ? { projectContext: ctx } : {}),
  };
}

function bindingOf(r: GatedRun) {
  const admission = checkPlanApprovalAdmission(storesFor(r.ctx), r.executionId);
  if (!admission.ok) throw new Error(`admission failed: ${admission.code}`);
  return admission.binding;
}

function derivedSet(r: GatedRun): GatedTaskSet {
  const derived = derivePlanApprovalGatedTasks(storesFor(r.ctx), r.executionId, bindingOf(r));
  if (!derived.ok || derived.derivation.kind !== "derived") throw new Error("gated set was not derived");
  return derived.derivation.set;
}

function approve(r: GatedRun, confirmedGatedTaskIds?: unknown, decision: "go" | "abort" = "go") {
  return recordPlanApproval(storesFor(r.ctx), {
    executionId: r.executionId,
    decision,
    source: "terminal",
    expectedBinding: bindingOf(r),
    decidedBy: terminalAttribution(),
    ...(confirmedGatedTaskIds !== undefined ? { confirmedGatedTaskIds } : {}),
  });
}

function events(r: GatedRun): AuditEvent[] {
  return new AuditLog(r.ctx.auditLogPath).read(r.executionId);
}

function approvalFile(r: GatedRun): string {
  return join(r.ctx.approvalsDir, `${r.executionId}.json`);
}

function expectNothingWritten(r: GatedRun): void {
  expect(existsSync(approvalFile(r))).toBe(false);
  const gateEvents = events(r).filter(e => e.event === "SCHEDULE_DECISION");
  expect(gateEvents.map(e => e["outcome"])).toEqual(["pending"]);
  expect(events(r).some(e => e.event === "EXECUTION_STARTED")).toBe(false);
  expect(getRun(r.ctx, r.runId)?.status).toBe("waiting_for_approval");
}

/** A pre-PA-2 (v1) approval record: valid, bound, and silent about gated tasks. */
function writeV1Approval(r: GatedRun): void {
  const persisted = JSON.parse(readFileSync(join(r.ctx.decisionsDir, `${r.executionId}.json`), "utf8")) as {
    planHash: string; decisionId: string;
  };
  mkdirSync(r.ctx.approvalsDir, { recursive: true });
  writeFileSync(approvalFile(r), JSON.stringify({
    decision: "go", source: "terminal", decidedAt: new Date().toISOString(),
    planHash: persisted.planHash, decisionId: persisted.decisionId,
  }), { flag: "wx", mode: 0o600 });
}

async function continueRun(r: GatedRun): Promise<void> {
  await startRun(r.ctx, r.runId, optionsFor(r.value));
}

function nodeOutcome(r: GatedRun, nodeId: string): string | undefined {
  const last = events(r).filter(e => e["node_id"] === nodeId &&
    (e.event === "NODE_COMPLETED" || e.event === "NODE_FAILED")).at(-1);
  return last === undefined ? undefined : last.event === "NODE_FAILED" ? `failed:${String(last["reason"])}` : "completed";
}

// ─── canonical derivation ────────────────────────────────────────────────────

describe("PA-2 canonical gated-task derivation (one source)", () => {
  it("derives hard-floor, L4-destructive and policy reasons in canonical order with a stable digest", async () => {
    const r = await runToGate(plan("Clean up", [
      node("n2", "Remove legacy files", "delete the legacy/ directory files", "implement", "L4", ["fileRead", "fileWrite"]),
      // Two unordered implement tasks may not declare the same file (AEG-008), so n1 names its own.
      { ...node("n1", "Rotate the API key", "Update the API key loading in src/config.ts", "implement", "L2", ["fileRead", "fileWrite"]), artifacts: ["src/config.ts"] },
    ]));
    const source = loadAuthoritativeWorkerSource({ projectContext: r.ctx, runId: r.runId }, r.executionId);
    if (!source.ok) throw new Error(source.reason);
    const set = gatedTasks(source.source.plan, source.source.decision);
    expect(set.contract).toBe(GATED_TASK_SET_CONTRACT);
    expect(set.tasks).toEqual([
      { nodeId: "n1", reasons: [{ kind: "hard_floor", op: "credential_access" }] },
      { nodeId: "n2", reasons: [{ kind: "l4_destructive" }, { kind: "policy_requires_approval", provenance: "risk_baseline" }] },
    ]);
    // Deterministic: same inputs, same bytes; reordered plan nodes, same set.
    const reordered = { ...source.source.plan, nodes: [...source.source.plan.nodes].reverse() };
    expect(gatedTasks(reordered, source.source.decision)).toEqual(set);
    expect(parseGatedTaskSet(JSON.parse(JSON.stringify(set)))).toEqual(set);
    // The per-node function the execution gate uses is the same source.
    for (const n of source.source.plan.nodes) {
      expect(gatedTaskFor(n, source.source.decision)).toEqual(set.tasks.find(t => t.nodeId === n.id) ?? null);
    }
    expect(describeGatedTaskReason({ kind: "hard_floor", op: "credential_access" })).toMatch(/credentials or secrets/);
  });

  it("refuses a persisted set that was reordered, extended or re-digested", async () => {
    const r = await runToGate(MULTI());
    const set = derivedSet(r);
    const raw = JSON.parse(JSON.stringify(set)) as { tasks: unknown[]; digest: string };
    expect(() => parseGatedTaskSet({ ...raw, tasks: [...raw.tasks].reverse() })).toThrow(/ascending/);
    expect(() => parseGatedTaskSet({ ...raw, digest: "0".repeat(64) })).toThrow(/recompute/);
    expect(() => parseGatedTaskSet({ ...raw, extra: true })).toThrow(/exactly/);
    expect(() => parseGatedTaskSet({ ...raw, tasks: [{ nodeId: "n1", reasons: [{ kind: "hard_floor", op: "git_push" }] }] }))
      .toThrow(/outside the hard floor/);
  });

  it("compares confirmations as exact sets: order-free, no duplicates, no extras", async () => {
    const r = await runToGate(MULTI());
    const set = derivedSet(r);
    expect(set.tasks.map(t => t.nodeId)).toEqual(["n1", "n3"]);
    expect(compareGatedTaskIds(set, ["n3", "n1"])).toEqual({ equal: true });
    expect(compareGatedTaskIds(set, ["n1"])).toMatchObject({ equal: false, missing: ["n3"] });
    expect(compareGatedTaskIds(set, ["n1", "n2", "n3"])).toMatchObject({ equal: false, extra: ["n2"] });
    expect(compareGatedTaskIds(set, ["n1", "n1", "n3"])).toMatchObject({ equal: false, duplicate: ["n1"] });
  });
});

// ─── the mandatory security matrix ──────────────────────────────────────────

describe("PA-2 security matrix (G1 primitive + execution gate)", () => {
  it("A: a plan without gated tasks approves as before and executes", async () => {
    const r = await runToGate(PLAIN());
    expect(derivedSet(r).tasks).toEqual([]);
    const result = approve(r);
    expect(result.kind).toBe("recorded");
    const record = JSON.parse(readFileSync(approvalFile(r), "utf8")) as Record<string, unknown>;
    expect(Object.keys(record).sort()).toEqual(["attribution", "decidedAt", "decision", "decisionId", "planHash", "source"]);
    await continueRun(r);
    expect(getRun(r.ctx, r.runId)?.status).toBe("completed");
    expect(events(r).find(e => e.event === "SCHEDULE_DECISION" && e["outcome"] === "approved")?.["gated_tasks_confirmed"])
      .toBeUndefined();
  });

  it("B (E3): a hard-floor task is confirmed with the plan and then executes instead of failing", async () => {
    const r = await runToGate(E3());
    const set = derivedSet(r);
    expect(set.tasks).toEqual([{ nodeId: "n1", reasons: [{ kind: "hard_floor", op: "credential_access" }] }]);
    const result = approve(r, ["n1"]);
    expect(result.kind).toBe("recorded");
    const read = readPlanApprovalRecord(r.ctx.approvalsDir, r.executionId);
    expect(read).toMatchObject({ kind: "valid", record: { decision: "go", confirmedGatedTasks: set } });
    await continueRun(r);
    expect(nodeOutcome(r, "n1")).toBe("completed");
    expect(getRun(r.ctx, r.runId)?.status).toBe("completed");
    const approved = events(r).find(e => e.event === "SCHEDULE_DECISION" && e["outcome"] === "approved");
    expect(approved).toMatchObject({ gated_tasks_confirmed: ["n1"], gated_tasks_digest: set.digest });
    expect(events(r).some(e => e["reason"] === "hard_floor_unapproved")).toBe(false);
  });

  it("C: an L4 task (policy risk baseline) is confirmed with the plan and executes", async () => {
    const r = await runToGate(L4());
    expect(derivedSet(r).tasks).toEqual([
      { nodeId: "n1", reasons: [{ kind: "policy_requires_approval", provenance: "risk_baseline" }] },
    ]);
    expect(approve(r).kind).toBe("denied");
    expect(approve(r, ["n1"]).kind).toBe("recorded");
    await continueRun(r);
    expect(nodeOutcome(r, "n1")).toBe("completed");
  });

  it("D: a policy-file requireHumanApproval task is confirmed with the plan and executes", async () => {
    const r = await runToGate(PLAIN(), { requireApprovalForTypes: ["implement"] });
    expect(derivedSet(r).tasks).toEqual([
      { nodeId: "n1", reasons: [{ kind: "policy_requires_approval", provenance: "policy_file" }] },
    ]);
    expect(approve(r, ["n1"]).kind).toBe("recorded");
    await continueRun(r);
    expect(nodeOutcome(r, "n1")).toBe("completed");
  });

  it("E: several gated tasks are confirmed as one exact set", async () => {
    const r = await runToGate(MULTI());
    expect(approve(r, ["n3", "n1"]).kind).toBe("recorded");
    await continueRun(r);
    expect(nodeOutcome(r, "n1")).toBe("completed");
    expect(nodeOutcome(r, "n3")).toBe("completed");
    expect(getRun(r.ctx, r.runId)?.status).toBe("completed");
  });

  it.each([
    ["F: a missing id", ["n1"]],
    ["G: an extra (ungated) id", ["n1", "n2", "n3"]],
    ["G: an unknown id", ["n1", "n3", "n9"]],
    ["H: an empty confirmation", []],
    ["H: no confirmation at all", undefined],
    ["M: a duplicated id", ["n1", "n1", "n3"]],
    ["M: a malformed confirmation", "n1,n3"],
  ])("%s is refused as gated_tasks_unconfirmed and writes nothing", async (_label, ids) => {
    const r = await runToGate(MULTI());
    const result = approve(r, ids);
    expect(result).toMatchObject({ kind: "denied", denial: { code: "gated_tasks_unconfirmed" } });
    expectNothingWritten(r);
  });

  it("I/J: a stale plan hash or decision id is refused under the existing binding rules", async () => {
    const r = await runToGate(E3());
    const binding = bindingOf(r);
    for (const expectedBinding of [
      { ...binding, planHash: "0".repeat(64) },
      { ...binding, decisionId: "0".repeat(64) },
    ]) {
      const result = recordPlanApproval(storesFor(r.ctx), {
        executionId: r.executionId, decision: "go", source: "terminal", expectedBinding, confirmedGatedTaskIds: ["n1"],
      });
      expect(result).toMatchObject({ kind: "denied", denial: { code: "binding_stale" } });
      // The gated-task check itself also refuses a binding it cannot reproduce.
      expect(checkPlanApprovalGatedConfirmation(storesFor(r.ctx), r.executionId, expectedBinding, ["n1"]))
        .toMatchObject({ ok: false, code: "binding_stale" });
    }
    expectNothingWritten(r);
  });

  it("K: a legacy v1 approval record is valid evidence but confirms no gated task", async () => {
    const r = await runToGate(E3());
    writeV1Approval(r);
    const read = readPlanApprovalRecord(r.ctx.approvalsDir, r.executionId);
    expect(read.kind).toBe("valid");
    expect(read.kind === "valid" && read.record.confirmedGatedTasks).toBeUndefined();
    await continueRun(r);
    expect(nodeOutcome(r, "n1")).toBe("failed:hard_floor_unapproved");
    expect(getRun(r.ctx, r.runId)?.status).toBe("failed");
  });

  it("L: an exact legacy approval-ledger grant keeps its existing compatibility behaviour", async () => {
    const r = await runToGate(E3());
    writeV1Approval(r);
    mkdirSync(r.ctx.approvalsDir, { recursive: true });
    saveLedger(join(r.ctx.approvalsDir, `${r.executionId}.ledger.json`), {
      approvals: [{ executionId: r.executionId, nodeId: "n1", scope: "once", grantedAt: new Date().toISOString() }],
    });
    await continueRun(r);
    expect(nodeOutcome(r, "n1")).toBe("completed");
  });

  it("M: the recorded set is the server's — reasons and digest never come from the request", async () => {
    const r = await runToGate(MULTI());
    const expected = derivedSet(r);
    const result = recordPlanApproval(storesFor(r.ctx), {
      executionId: r.executionId, decision: "go", source: "terminal", expectedBinding: bindingOf(r),
      // Reordered ids; any extra request fields are ignored by the primitive.
      confirmedGatedTaskIds: ["n3", "n1"],
      ...({ confirmedGatedTasks: { contract: GATED_TASK_SET_CONTRACT, tasks: [], digest: "0".repeat(64) } } as object),
    });
    expect(result.kind).toBe("recorded");
    const read = readPlanApprovalRecord(r.ctx.approvalsDir, r.executionId);
    expect(read.kind === "valid" && read.record.confirmedGatedTasks).toEqual(expected);
  });

  it("M: a tampered confirmation on disk invalidates the record and authorizes nothing", async () => {
    const r = await runToGate(E3());
    const set = derivedSet(r);
    const binding = bindingOf(r);
    expect(approve(r, ["n1"]).kind).toBe("recorded");
    expect(planApprovalConfirmsGatedTask(r.ctx.approvalsDir, r.executionId,
      { planHash: binding.planHash, decisionId: binding.decisionId, set }, "n1")).toBe(true);
    const record = JSON.parse(readFileSync(approvalFile(r), "utf8")) as Record<string, unknown>;
    const confirmed = record["confirmedGatedTasks"] as { tasks: Array<{ nodeId: string }> };
    confirmed.tasks[0]!.nodeId = "n2";
    unlinkSync(approvalFile(r));
    writeFileSync(approvalFile(r), JSON.stringify(record), { mode: 0o600 });
    expect(readPlanApprovalRecord(r.ctx.approvalsDir, r.executionId)).toMatchObject({ kind: "invalid" });
    expect(planApprovalConfirmsGatedTask(r.ctx.approvalsDir, r.executionId,
      { planHash: binding.planHash, decisionId: binding.decisionId, set }, "n1")).toBe(false);
  });

  it("N: a confirmation authorizes only the exact plan, decision and gated set it was recorded under", async () => {
    const r = await runToGate(E3());
    const set = derivedSet(r);
    expect(approve(r, ["n1"]).kind).toBe("recorded");
    const read = readPlanApprovalRecord(r.ctx.approvalsDir, r.executionId);
    if (read.kind !== "valid") throw new Error("record invalid");
    const current = { planHash: read.record.planHash, decisionId: read.record.decisionId, set };
    expect(planApprovalConfirmsGatedTask(r.ctx.approvalsDir, r.executionId, current, "n1")).toBe(true);
    expect(planApprovalConfirmsGatedTask(r.ctx.approvalsDir, r.executionId, current, "n2")).toBe(false);
    expect(planApprovalConfirmsGatedTask(r.ctx.approvalsDir, r.executionId,
      { ...current, planHash: "0".repeat(64) }, "n1")).toBe(false);
    expect(planApprovalConfirmsGatedTask(r.ctx.approvalsDir, r.executionId,
      { ...current, decisionId: "0".repeat(64) }, "n1")).toBe(false);
    const changed = gatedTasks(
      { nodes: [{ ...JWT, description: `${JWT.description} and the password reset flow` }, SUMMARY] },
      loadDecisionOf(r),
    );
    expect(planApprovalConfirmsGatedTask(r.ctx.approvalsDir, r.executionId,
      { ...current, set: { ...changed, digest: "f".repeat(64) } }, "n1")).toBe(false);

    // A plan changed after approval never inherits the confirmation: the
    // runtime refuses the stale binding and the gated node never starts.
    const run = getRun(r.ctx, r.runId)!;
    const graphPath = join(r.ctx.graphsDir, `${run.graphId}.json`);
    const graph = getGraph(r.ctx, run.graphId as string)!;
    const edited = { ...graph, nodes: graph.nodes.map(n => n.id === "n1" ? { ...n, description: `${n.description} (edited)` } : n) };
    writeFileSync(graphPath, JSON.stringify(edited));
    await continueRun(r);
    expect(events(r).some(e => e.event === "NODE_STARTED" && e["node_id"] === "n1")).toBe(false);
    expect(getRun(r.ctx, r.runId)?.status).toBe("failed");
  });

  it("O: abort is unchanged and never records a gated-task confirmation", async () => {
    const r = await runToGate(MULTI());
    const result = approve(r, ["n1", "n3"], "abort");
    expect(result.kind).toBe("recorded");
    const record = JSON.parse(readFileSync(approvalFile(r), "utf8")) as Record<string, unknown>;
    expect(record["decision"]).toBe("abort");
    expect(record["confirmedGatedTasks"]).toBeUndefined();
    await continueRun(r);
    expect(getRun(r.ctx, r.runId)?.status).toBe("failed");
    expect(events(r).some(e => e.event === "ABORTED")).toBe(true);
  });

  it("legacy audit-only callers (no project context) cannot claim gated tasks and confirm none", async () => {
    const r = await runToGate(E3());
    const legacy = storesFor(r.ctx, false);
    const derived = derivePlanApprovalGatedTasks(legacy, r.executionId, bindingOf(r));
    expect(derived).toMatchObject({ ok: true, derivation: { kind: "unavailable" } });
    expect(recordPlanApproval(legacy, {
      executionId: r.executionId, decision: "go", source: "terminal", confirmedGatedTaskIds: ["n1"],
    })).toMatchObject({ kind: "denied", denial: { code: "gated_tasks_unverifiable" } });
    expect(existsSync(approvalFile(r))).toBe(false);
    expect(recordPlanApproval(legacy, { executionId: r.executionId, decision: "go", source: "terminal" }).kind)
      .toBe("recorded");
    await continueRun(r);
    expect(nodeOutcome(r, "n1")).toBe("failed:hard_floor_unapproved");
  });

  it("refuses Go when a run plan exists but its gated tasks cannot be derived; Abort stays available", async () => {
    const r = await runToGate(E3());
    const run = getRun(r.ctx, r.runId)!;
    unlinkSync(join(r.ctx.graphsDir, `${run.graphId}.json`));
    expect(approve(r, ["n1"])).toMatchObject({ kind: "denied", denial: { code: "gated_tasks_unverifiable" } });
    expect(existsSync(approvalFile(r))).toBe(false);
    const view = projectGovernanceView(r.ctx, r.executionId);
    expect(view.plan.gatedTaskSet.status).toBe("unavailable");
    expect(view.controls.approve.enabled).toBe(false);
    expect(view.controls.approve.reason).toMatch(/gated tasks could not be derived/);
    expect(view.controls.reject.enabled).toBe(true);
    expect(approve(r, undefined, "abort").kind).toBe("recorded");
  });
});

describe("PA-2 derivation freshness", () => {
  it("refuses Go when the decision is past the execution freshness limit — a run the runtime would abort anyway", async () => {
    const r = await runToGate(PLAIN());
    // Only Date is faked: the persisted decision is now older than the 24h
    // enforcement limit that execution (and so the derivation) applies.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
    const refused = approve(r);
    expect(refused).toMatchObject({ kind: "denied", denial: { code: "gated_tasks_unverifiable" } });
    expect(refused.kind === "denied" && refused.denial.reason).toMatch(/decision_stale/);
    expectNothingWritten(r);
    const view = projectGovernanceView(r.ctx, r.executionId);
    expect(view.plan.gatedTaskSet.status).toBe("unavailable");
    expect(view.controls.approve.enabled).toBe(false);
    expect(view.controls.reject.enabled).toBe(true);
    // Unchanged pre-PA-2 runtime behaviour: continuing such a run refuses it.
    await continueRun(r);
    expect(getRun(r.ctx, r.runId)?.status).toBe("failed");
    expect(events(r).some(e => e.event === "EXECUTION_STARTED")).toBe(false);
  });
});

function loadDecisionOf(r: GatedRun) {
  const source = loadAuthoritativeWorkerSource({ projectContext: r.ctx, runId: r.runId }, r.executionId);
  if (!source.ok) throw new Error(source.reason);
  return source.source.decision;
}

// ─── runtime evidence and the approved-transition recovery branch ───────────

describe("PA-2 runtime evidence and recovery", () => {
  it("an approved SCHEDULE_DECISION alone never authorizes a gated node", async () => {
    const r = await runToGate(E3());
    const binding = bindingOf(r);
    // Simulate a recovered/injected approved transition with NO approval record.
    new AuditLog(r.ctx.auditLogPath).append("SCHEDULE_DECISION", r.executionId, {
      gate: "plan_approval", outcome: "approved", method: "human",
      plan_hash: binding.planHash, decision_id: binding.decisionId, source: "terminal",
    });
    await continueRun(r);
    expect(events(r).some(e => e.event === "EXECUTION_STARTED")).toBe(true);
    expect(nodeOutcome(r, "n1")).toBe("failed:hard_floor_unapproved");
    expect(existsSync(approvalFile(r))).toBe(false);
  });
});

// ─── governance projection ───────────────────────────────────────────────────

describe("PA-2 governance projection", () => {
  it("projects the authoritative gated tasks with explanations, then the confirmed ids", async () => {
    const r = await runToGate(E3());
    const before = projectGovernanceView(r.ctx, r.executionId);
    expect(before.state).toBe("waiting_for_approval");
    expect(before.plan.gatedTaskSet).toMatchObject({ status: "derived", digest: derivedSet(r).digest });
    expect(before.plan.gatedTasks).toEqual([{
      nodeId: "n1",
      name: "Implement JWT token validation",
      reasons: [{ kind: "hard_floor", op: "credential_access", explanation: expect.stringMatching(/credentials or secrets/) }],
    }]);
    expect(before.controls.approve.enabled).toBe(true);
    expect(approve(r, ["n1"]).kind).toBe("recorded");
    const after = projectGovernanceView(r.ctx, r.executionId);
    expect(after.approval?.confirmedGatedTaskIds).toEqual(["n1"]);
  });

  it("projects no gated tasks for an ordinary plan", async () => {
    const r = await runToGate(PLAIN());
    const view = projectGovernanceView(r.ctx, r.executionId);
    expect(view.plan.gatedTasks).toEqual([]);
    expect(view.plan.gatedTaskSet.status).toBe("derived");
    expect(view.controls.approve.enabled).toBe(true);
  });
});
