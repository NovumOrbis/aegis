/**
 * WP-3 continuation — R1-07 / R1-08 read-side residual corrections.
 *
 * R1-07: governance `state` keeps its control semantics (a rejected plan's
 * runtime ABORTED is `state:"failed"`); the additive display-only `lifecycle`
 * says "rejected", and controls are unchanged.
 * R1-08: a run whose EXECUTION_COMPLETED follows a failed task is "completed"
 * (it finished), but the canvas summary carries the failed-task count and the
 * summary-only row never reads a bare green "Finished".
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { AuditLog, type AuditEvent } from "./audit-log.js";
import { buildCanvasState } from "./canvas-state.js";
import { projectGovernanceView } from "./governance-view.js";
import { createRun, patchRun } from "./run-store.js";
import { planGraphFromDAG } from "./plan-graph.js";
import type { DAGPlan } from "./decomposer.js";
import { boundTestContext } from "./test-support/test-target.js";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) if (existsSync(r)) rmSync(r, { recursive: true, force: true }); });

const dag = {
  planVersion: 3, goal: "inspect", risk_level: "L2",
  nodes: [{ id: "n1", name: "One", description: "d", type: "research", depends_on: [], risk_level: "L2", estimated_tokens: 1, required_capabilities: ["fileRead"] }],
} as unknown as DAGPlan;

describe("R1-07 — governance lifecycle names a rejection without changing controls", () => {
  it("rejected plan: state stays failed (controls), lifecycle says rejected", () => {
    const root = mkdtempSync(join(tmpdir(), "aegis-wp3-r107-")); roots.push(root);
    const ctx = boundTestContext("alpha", root);
    const graph = planGraphFromDAG(dag, { project: "alpha" });
    const run = createRun(ctx, graph, { autonomy: "guarded", strategy: "intelligent" }, graph.goal);
    patchRun(ctx, run.id, { executionId: "exec_rej", status: "failed" });
    const log = new AuditLog(ctx.auditLogPath);
    log.append("PLAN_CREATED", "exec_rej", { graph_id: graph.id, goal: graph.goal, plan_hash: "h" });
    log.append("SCHEDULE_DECISION", "exec_rej", { gate: "plan_approval", outcome: "pending", method: "human", plan_hash: "h", decision_id: "d" });
    log.append("SCHEDULE_DECISION", "exec_rej", { gate: "plan_approval", outcome: "rejected", method: "human", plan_hash: "h", decision_id: "d", source: "dashboard" });
    log.append("ABORTED", "exec_rej", { reason: "plan approval rejected", plan_hash: "h", decision_id: "d" });

    const view = projectGovernanceView(ctx, "exec_rej");
    expect(view.state).toBe("failed");
    expect(view.lifecycle).toBe("rejected");
    expect(view.controls.approve.enabled).toBe(false);
    expect(view.controls.reject.enabled).toBe(false);
  });
});

let seq = 0;
const ev = (event: string, f: Record<string, unknown> = {}): AuditEvent =>
  ({ ts: new Date(Date.UTC(2026, 0, 1, 0, 0, ++seq)).toISOString(), event, execution_id: "exec_r108", seq, hmac: "x", ...f }) as AuditEvent;

describe("R1-08 — completed with a failed task is never a bare green Finished", () => {
  const events = [
    ev("PLAN_CREATED", { goal: "g", risk_level: "L2", node_count: 2, nodes: ["n1", "n2"] }),
    ev("EXECUTION_STARTED"),
    ev("NODE_STARTED", { node_id: "n1" }), ev("NODE_COMPLETED", { node_id: "n1", tokens_used: 1 }),
    ev("NODE_STARTED", { node_id: "n2" }), ev("NODE_FAILED", { node_id: "n2", error: "boom" }),
    ev("EXECUTION_COMPLETED", { nodes_completed: 1, nodes_failed: 1 }),
  ];

  it("canvas summary keeps completed and reports the failed task count", () => {
    const s = buildCanvasState(events, "p").executions[0]!;
    expect(s.status).toBe("completed");
    expect(s.failedNodeCount).toBe(1);
  });

  it("a retried task that later completed is not counted as failed", () => {
    const retried = [...events.slice(0, 6), ev("NODE_STARTED", { node_id: "n2" }), ev("NODE_COMPLETED", { node_id: "n2" }), ev("EXECUTION_COMPLETED")];
    expect(buildCanvasState(retried, "p").executions[0]!.failedNodeCount).toBe(0);
  });

  it("summary-only row (no detail) says the task failed, not plain Finished", () => {
    const html = readFileSync(join(process.cwd(), "bin/dashboard.html"), "utf8");
    const i = html.indexOf("function runRow(");
    let d = 0, end = -1;
    for (let k = html.indexOf("{", i); k < html.length; k++) { if (html[k] === "{") d++; else if (html[k] === "}" && --d === 0) { end = k + 1; break; } }
    // Every global the row touches besides the overrides is stubbed to "".
    const overrides: Record<string, unknown> = {
      runEvidence: () => null, reality: () => ({ running: [], done: [] }), esc: (x: unknown) => String(x),
    };
    const scope = new Proxy(overrides, {
      has: (_t, k) => k !== "Symbol" && typeof k === "string" && !(k in globalThis && k !== "esc"),
      get: (t, k) => (k in t ? t[k as string] : () => ""),
    });
    const runRow = new Function("__scope", `with (__scope) { ${html.slice(i, end)}; return runRow; }`)(scope) as
      (i: unknown) => string;
    const s = buildCanvasState(events, "p").executions[0]!;
    let out = "";
    try { out = runRow({ s, d: null, a: null }); } catch (e) { out = String(e); }
    expect(out).toContain("Finished — 1 task failed");
    expect(out).toContain("g-bad");
  });
});

describe("Browser-found — stripped event attribution is not 'not recorded'", () => {
  const html = readFileSync(join(process.cwd(), "bin/dashboard.html"), "utf8");
  const i = html.indexOf("function gateActor(");
  let d = 0, end = -1;
  for (let k = html.indexOf("{", i); k < html.length; k++) { if (html[k] === "{") d++; else if (html[k] === "}" && --d === 0) { end = k + 1; break; } }
  const gateActor = new Function(`${html.slice(i, end)}; return gateActor;`)() as
    (e: unknown, st: unknown) => { who: string; identity?: string };
  // The server strips `attribution` from browser-bound events (as the real
  // /api/execution/:id payload does); the decision event arrives without it.
  const stripped = { event: "SCHEDULE_DECISION", gate: "plan_approval", outcome: "approved", method: "human", source: "dashboard", seq: 7 };

  it("uses the detail projection's approver identity", () => {
    const st = { approval: null, approvalGate: { state: "approved", decisionRecorded: true, decisionSeq: 7, approverIdentity: "self_asserted_unverified" } };
    expect(gateActor(stripped, st).identity).toBe("approver self-asserted, identity not verified");
    const unknown = { ...st, approvalGate: { ...st.approvalGate, approverIdentity: "not_established" } };
    expect(gateActor(stripped, unknown).identity).toBe("approver identity not established");
  });

  it("without any projection says not established — never 'not recorded' or verified", () => {
    const who = gateActor(stripped, { approval: null });
    expect(who.who).toBe("operator");
    expect(who.identity).toBe("approver identity not established");
    expect(who.identity).not.toMatch(/verified human|recorded\.?$/);
  });
});

// ── Continuation corrective round 1 (internal review C2-01 … C2-06) ──────────

import { buildDashboardState, toSseMessages } from "./dashboard-state.js";
import { derivePlanApprovalGate, deriveExecutionLifecycle } from "./lifecycle-projection.js";

let s2 = 1000;
const at = (x: string, event: string, f: Record<string, unknown> = {}): AuditEvent =>
  ({ ts: new Date(Date.UTC(2026, 1, 1, 0, 0, ++s2)).toISOString(), event, execution_id: x, seq: s2, hmac: "x", ...f }) as AuditEvent;
const G = { gate: "plan_approval", method: "human", plan_hash: "h", decision_id: "d" };
const cancelReq = (x: string) => at(x, "CANCELLATION_REQUESTED", {
  cancellation_contract: "aegis.cancellation.v1", source: "dashboard", cancel_request_id: "c1", settle_deadline_ms: 1000,
});

// C3-02 superseded C2-01's "keep the terminal": every contract-impossible
// ordering is contradictory evidence and projects "unknown".
describe("C2-01/C3-02 — a stale cancellation request never yields an affirmative terminal", () => {
  const X = "exec_c201";
  const base = () => [at(X, "PLAN_CREATED", { goal: "g", node_count: 1, nodes: ["n1"], plan_hash: "h" }),
    at(X, "SCHEDULE_DECISION", { ...G, outcome: "pending" }), at(X, "SCHEDULE_DECISION", { ...G, outcome: "approved" }),
    at(X, "EXECUTION_STARTED"), at(X, "NODE_STARTED", { node_id: "n1" })];

  it("completed, then a stale request → unknown (neither completed nor cancelling)", () => {
    const evs = [...base(), at(X, "NODE_COMPLETED", { node_id: "n1" }), at(X, "EXECUTION_COMPLETED"), cancelReq(X)];
    expect(deriveExecutionLifecycle(evs, X)).toBe("unknown");
    expect(buildDashboardState(evs, { executionId: X }).phase).toBe("unknown");
    expect(buildCanvasState(evs, "p").executions[0]!.status).toBe("unknown");
  });

  it("an unsettled request followed by EXECUTION_COMPLETED → unknown", () => {
    const evs = [...base(), cancelReq(X), at(X, "NODE_COMPLETED", { node_id: "n1" }), at(X, "EXECUTION_COMPLETED")];
    expect(deriveExecutionLifecycle(evs, X)).toBe("unknown");
    expect(buildCanvasState(evs, "p").executions[0]!.status).not.toBe("completed");
  });

  it("confirmed settlement then a human ABORTED → cancelled (the contract path)", () => {
    const settled = at(X, "CANCELLATION_SETTLED", { cancellation_contract: "aegis.cancellation.v1",
      termination_scope: "direct_owned_children", cancel_request_id: "c1", evidence_digest: "x", outcome: "confirmed" });
    // EXT-03: the runtime's terminal publication names the request it settles.
    const evs = [...base(), cancelReq(X), settled,
      at(X, "ABORTED", { human_cancelled: true, cause: "human_cancellation", cancel_request_id: "c1", reason: "cancelled by user" })];
    expect(deriveExecutionLifecycle(evs, X)).toBe("cancelled");
  });

  it("failed or rejected, then a stale request → unknown", () => {
    const failed = [...base(), at(X, "NODE_FAILED", { node_id: "n1" }), at(X, "ABORTED", { reason: "node failed" }), cancelReq(X)];
    expect(deriveExecutionLifecycle(failed, X)).toBe("unknown");
    const rejected = [base()[0]!, base()[1]!, at(X, "SCHEDULE_DECISION", { ...G, outcome: "rejected" }),
      at(X, "ABORTED", { reason: "plan approval rejected" }), cancelReq(X)];
    expect(deriveExecutionLifecycle(rejected, X)).toBe("unknown");
  });

  it("a live request before any terminal event is still cancelling (positive control)", () => {
    expect(deriveExecutionLifecycle([...base(), cancelReq(X)], X)).toBe("cancelling");
  });
});

describe("C2-02 — blocked/timed-out tasks while the gate is pending are contradictory, not executing", () => {
  const X = "exec_c202";
  for (const ev of ["NODE_BLOCKED", "NODE_TIMEOUT"]) {
    it(`pending + ${ev} → unknown lifecycle and phase`, () => {
      const evs = [at(X, "PLAN_CREATED", { goal: "g", node_count: 1, nodes: ["n1"], plan_hash: "h" }),
        at(X, "SCHEDULE_DECISION", { ...G, outcome: "pending" }), at(X, ev, { node_id: "n1" })];
      expect(deriveExecutionLifecycle(evs, X)).toBe("unknown");
      expect(buildDashboardState(evs, { executionId: X }).phase).toBe("unknown");
    });
  }
});

describe("C2-04/C2-05 — approver identity attaches only to the decision it describes", () => {
  const html = readFileSync(join(process.cwd(), "bin/dashboard.html"), "utf8");
  const i = html.indexOf("function gateActor(");
  let d = 0, end = -1;
  for (let k = html.indexOf("{", i); k < html.length; k++) { if (html[k] === "{") d++; else if (html[k] === "}" && --d === 0) { end = k + 1; break; } }
  const gateActor = new Function(`${html.slice(i, end)}; return gateActor;`)() as
    (e: unknown, st: unknown) => { who: string; identity?: string };
  const decided = (seq: number) => ({ event: "SCHEDULE_DECISION", gate: "plan_approval", outcome: "approved", method: "human", source: "dashboard", seq });
  const gate = { state: "approved", decisionRecorded: true, decisionSeq: 9, approverIdentity: "self_asserted_unverified" };

  it("the bound decision gets the projected identity", () => {
    expect(gateActor(decided(9), { approval: null, approvalGate: gate }).identity).toBe("approver self-asserted, identity not verified");
  });

  it("an earlier or duplicate decision does not inherit it", () => {
    expect(gateActor(decided(4), { approval: null, approvalGate: gate }).identity).toBe("approver identity not established");
    const automation = { ...gate, approverIdentity: "automation" };
    expect(gateActor(decided(4), { approval: null, approvalGate: automation }).identity).toBe("approver identity not established");
  });

  it("an approval record's attribution names only the bound decision", () => {
    const rec = { decision: "go", source: "dashboard", attribution: { decidedBy: { actorKind: "human_asserted" } } };
    expect(gateActor(decided(4), { approval: rec, approvalGate: gate }).identity).toBe("approver identity not established");
    expect(gateActor(decided(9), { approval: rec, approvalGate: gate }).identity).toBe("approver self-asserted, identity not verified");
    expect(gateActor({}, { approval: rec }).identity).toBe("approver self-asserted, identity not verified");
  });

  it("the projection carries the decision seq, and the SSE phase message carries the gate", () => {
    const X = "exec_c205";
    const before = [at(X, "PLAN_CREATED", { goal: "g", node_count: 1, nodes: ["n1"], plan_hash: "h" }),
      at(X, "SCHEDULE_DECISION", { ...G, outcome: "pending" })];
    const dec = at(X, "SCHEDULE_DECISION", { ...G, outcome: "approved", source: "dashboard" });
    expect(derivePlanApprovalGate([...before, dec], X).decisionSeq).toBe(dec.seq);
    const msgs = toSseMessages(dec, buildDashboardState(before, { executionId: X }), buildDashboardState([...before, dec], { executionId: X }));
    const phase = msgs.find(m => m.type === "phase") as { approvalGate?: { decisionSeq: number } } | undefined;
    expect(phase?.approvalGate?.decisionSeq).toBe(dec.seq);
  });
});

describe("C3-01 — a timed-out task with nothing in flight is failed, not running", () => {
  it("approved → started → NODE_TIMEOUT, no terminal → failed everywhere", () => {
    const X = "exec_c301";
    const evs = [at(X, "PLAN_CREATED", { goal: "g", node_count: 1, nodes: ["n1"], plan_hash: "h" }),
      at(X, "SCHEDULE_DECISION", { ...G, outcome: "pending" }), at(X, "SCHEDULE_DECISION", { ...G, outcome: "approved" }),
      at(X, "EXECUTION_STARTED"), at(X, "NODE_STARTED", { node_id: "n1" }), at(X, "NODE_TIMEOUT", { node_id: "n1" })];
    expect(deriveExecutionLifecycle(evs, X)).toBe("failed");
    expect(buildCanvasState(evs, "p").executions[0]!.status).toBe("failed");
  });
});

describe("C2-06 — a timed-out task counts as failed on the card", () => {
  it("NODE_TIMEOUT is counted", () => {
    const X = "exec_c206";
    const evs = [at(X, "PLAN_CREATED", { goal: "g", node_count: 1, nodes: ["n1"] }), at(X, "NODE_STARTED", { node_id: "n1" }),
      at(X, "NODE_TIMEOUT", { node_id: "n1" }), at(X, "EXECUTION_COMPLETED")];
    expect(buildCanvasState(evs, "p").executions[0]!.failedNodeCount).toBe(1);
  });
});

// ── External corrective R4 (EXT-01 … EXT-03) ─────────────────────────────────

describe("EXT-01 — approval requires positive plan/request binding", () => {
  const X = "exec_ext01";
  const plan = () => at(X, "PLAN_CREATED", { goal: "g", node_count: 1, nodes: ["n1"], plan_hash: "h", approved_by: "auto" });
  const pending = (f: Record<string, unknown> = {}) => at(X, "SCHEDULE_DECISION", { ...G, outcome: "pending", ...f });
  const approve = (f: Record<string, unknown> = {}) => at(X, "SCHEDULE_DECISION", { ...G, outcome: "approved", source: "dashboard", ...f });
  const start = () => at(X, "EXECUTION_STARTED", { plan_hash: "h", decision_id: "d" });

  const negatives: Array<[string, () => AuditEvent[]]> = [
    ["request missing plan_hash", () => [plan(), pending({ plan_hash: undefined }), approve()]],
    ["request missing decision_id", () => [plan(), pending({ decision_id: undefined }), approve()]],
    ["both identifiers missing on both sides", () => [plan(), pending({ plan_hash: undefined, decision_id: undefined }),
      approve({ plan_hash: undefined, decision_id: undefined })]],
    ["decision missing plan_hash", () => [plan(), pending(), approve({ plan_hash: undefined })]],
    ["decision missing decision_id", () => [plan(), pending(), approve({ decision_id: undefined })]],
    ["absent request (fully identified approval)", () => [plan(), approve()]],
    ["wrong request (decision_id differs)", () => [plan(), pending(), approve({ decision_id: "other" })]],
    ["contradictory plan identity", () => [plan(), pending({ plan_hash: "h2" }), approve({ plan_hash: "h2" })]],
    ["ordinary unbound human decision (reviewer case)", () => [plan(),
      at(X, "SCHEDULE_DECISION", { gate: "plan_approval", outcome: "approved", method: "human", source: "dashboard" })]],
  ];
  for (const [name, make] of negatives) {
    it(`${name} → no approval, and execution after it is unknown`, () => {
      const evs = make();
      const g = derivePlanApprovalGate(evs, X);
      expect(g.decisionRecorded).toBe(false);
      expect(g.approverIdentity).toBeNull();
      expect(["approved", "rejected"]).not.toContain(g.state);
      expect(deriveExecutionLifecycle(evs, X)).not.toBe("approved_not_started");
      const withStart = [...evs, start()];
      expect(deriveExecutionLifecycle(withStart, X)).toBe("unknown");
      expect(buildCanvasState(withStart, "p").executions[0]!.status).toBe("unknown");
      expect(buildDashboardState(withStart, { executionId: X }).phase).toBe("unknown");
    });
  }

  it("wrong execution: another execution's decision never approves this one", () => {
    const other = at("exec_other", "SCHEDULE_DECISION", { ...G, outcome: "approved", source: "dashboard" });
    const evs = [plan(), pending(), other];
    expect(derivePlanApprovalGate(evs, X).state).toBe("pending");
    expect(deriveExecutionLifecycle(evs, X)).toBe("waiting_for_approval");
    // Unscoped callers cannot bind across executions either.
    expect(derivePlanApprovalGate(evs).state).toBe("unbound");
  });

  it("positive: one fully bound approval → approved_not_started, then running on its own start", () => {
    const evs = [plan(), pending(), approve()];
    const g = derivePlanApprovalGate(evs, X);
    expect(g).toMatchObject({ state: "approved", decisionRecorded: true, decisionSource: "dashboard" });
    expect(deriveExecutionLifecycle(evs, X)).toBe("approved_not_started");
    expect(deriveExecutionLifecycle([...evs, start()], X)).toBe("running");
  });

  it("positive: bound rejection with a request, and the runtime's requestless fully-identified rejection", () => {
    expect(derivePlanApprovalGate([plan(), pending(), approve({ outcome: "rejected" })], X).state).toBe("rejected");
    const requestless = [plan(), approve({ outcome: "rejected" }), at(X, "ABORTED", { reason: "plan approval rejected" })];
    expect(derivePlanApprovalGate(requestless, X).state).toBe("rejected");
    expect(deriveExecutionLifecycle(requestless, X)).toBe("rejected");
  });

  it("positive: the discriminated legacy policy approval still reads as policy, not a person", () => {
    // R4B-03: the legacy row carries the plan's hash when the plan names one.
    const evs = [plan(), at(X, "SCHEDULE_DECISION", { gate: "plan_approval", outcome: "approved", method: "auto", reason: "autoExecute", plan_hash: "h" })];
    const g = derivePlanApprovalGate(evs, X);
    expect(g).toMatchObject({ state: "approved", approverIdentity: "automation" });
    // …but a human-method decision naming the same reason is not that legacy shape.
    const human = [plan(), at(X, "SCHEDULE_DECISION", { gate: "plan_approval", outcome: "approved", method: "human", reason: "autoExecute" })];
    expect(derivePlanApprovalGate(human, X).state).toBe("unbound");
  });

  it("positive: legacy histories without any gate keep their execution lifecycle", () => {
    const evs = [plan(), at(X, "NODE_STARTED", { node_id: "n1" })];
    expect(deriveExecutionLifecycle(evs, X)).toBe("running");
    expect(deriveExecutionLifecycle([...evs, at(X, "NODE_COMPLETED", { node_id: "n1" }), at(X, "EXECUTION_COMPLETED")], X)).toBe("completed");
  });
});

describe("EXT-02 — separately recorded decisions fail closed; transport replay does not", () => {
  const X = "exec_ext02";
  const plan = () => at(X, "PLAN_CREATED", { goal: "g", node_count: 1, nodes: ["n1"], plan_hash: "h" });
  const pending = () => at(X, "SCHEDULE_DECISION", { ...G, outcome: "pending" });
  const dec = (outcome: string, f: Record<string, unknown> = {}) =>
    at(X, "SCHEDULE_DECISION", { ...G, outcome, source: "dashboard", ...f });
  const start = () => at(X, "EXECUTION_STARTED", { plan_hash: "h", decision_id: "d" });
  const asserted = { attribution: { version: 1, decided_by: { version: 1, actor_kind: "human_asserted", operator_id: null,
    identity_source: "explicit_assertion", assertion: { label: "fixture-label" }, context: { evidence: "source_only" } } } };

  const cases: Array<[string, () => AuditEvent[]]> = [
    ["same outcome, same identity", () => [dec("approved"), dec("approved")]],
    ["same outcome, different identity", () => [dec("approved"), dec("approved", asserted)]],
    ["different decision sources", () => [dec("approved"), dec("approved", { source: "terminal" })]],
    ["opposite outcomes", () => [dec("approved"), dec("rejected")]],
    ["conflicting bindings", () => [dec("approved"), dec("approved", { decision_id: "d2" })]],
  ];
  for (const [name, decisions] of cases) {
    it(`${name} → no approval, no identity, never running`, () => {
      const evs = [plan(), pending(), ...decisions(), start(), at(X, "NODE_STARTED", { node_id: "n1" })];
      const g = derivePlanApprovalGate(evs, X);
      expect(["approved", "rejected"]).not.toContain(g.state);
      expect(g.decisionRecorded).toBe(false);
      expect(g.approverIdentity).toBeNull();
      expect(deriveExecutionLifecycle(evs, X)).toBe("unknown");
      expect(buildCanvasState(evs, "p").executions[0]!.status).toBe("unknown");
      const det = buildDashboardState(evs, { executionId: X });
      expect(det.phase).toBe("unknown");
      expect(det.approvalGate.approverIdentity).toBeNull();
      const done = [...evs, at(X, "NODE_COMPLETED", { node_id: "n1" }), at(X, "EXECUTION_COMPLETED")];
      expect(deriveExecutionLifecycle(done, X)).toBe("unknown");
    });
  }

  it("a decision before a re-opened request is not a fresh single decision", () => {
    const evs = [plan(), pending(), dec("approved"), pending(), dec("approved"), start()];
    expect(derivePlanApprovalGate(evs, X).state).toBe("conflicting");
    expect(deriveExecutionLifecycle(evs, X)).toBe("unknown");
  });

  it("positive: one real decision", () => {
    expect(derivePlanApprovalGate([plan(), pending(), dec("approved")], X).state).toBe("approved");
  });

  it("positive: the same immutable row delivered twice (replay) is one decision", () => {
    const d = dec("approved");
    const evs = [plan(), pending(), d, { ...d }, start()];
    expect(derivePlanApprovalGate(evs, X)).toMatchObject({ state: "approved", decisionRecorded: true, decisionSeq: d.seq });
    expect(deriveExecutionLifecycle(evs, X)).toBe("running");
    expect(buildDashboardState(evs, { executionId: X }).phase).toBe("executing");
  });
});

describe("EXT-03 — every terminal row is inspected", () => {
  const X = "exec_ext03";
  const run = () => [at(X, "PLAN_CREATED", { goal: "g", node_count: 1, nodes: ["n1"], plan_hash: "h" }),
    at(X, "SCHEDULE_DECISION", { ...G, outcome: "pending" }), at(X, "SCHEDULE_DECISION", { ...G, outcome: "approved" }),
    at(X, "EXECUTION_STARTED"), at(X, "NODE_STARTED", { node_id: "n1" })];
  const settled = (id = "c1", outcome = "confirmed") => at(X, "CANCELLATION_SETTLED", { cancellation_contract: "aegis.cancellation.v1",
    termination_scope: "direct_owned_children", cancel_request_id: id, evidence_digest: "x", outcome });
  const humanAbort = (id = "c1") => at(X, "ABORTED", { human_cancelled: true, cause: "human_cancellation", cancel_request_id: id });
  const completed = () => at(X, "EXECUTION_COMPLETED", { nodes_completed: 1, nodes_failed: 0 });

  const negatives: Array<[string, () => AuditEvent[]]> = [
    ["confirmed cancellation + human ABORTED + completion (reviewer case)", () => [...run(), cancelReq(X), settled(), humanAbort(), completed()]],
    ["completion before the cancellation terminal", () => [...run(), cancelReq(X), settled(), completed(), humanAbort()]],
    ["completion after the cancellation terminal", () => [...run(), cancelReq(X), settled(), humanAbort(), at(X, "NODE_COMPLETED", { node_id: "n1" }), completed()]],
    ["wrong cancellation id on the terminal", () => [...run(), cancelReq(X), settled(), humanAbort("c-other")]],
    ["cancellation terminal without its request id", () => [...run(), cancelReq(X), settled(),
      at(X, "ABORTED", { human_cancelled: true, cause: "human_cancellation" })]],
    ["repeated contradictory terminals", () => [...run(), humanAbort(), at(X, "ABORTED", { reason: "node failed" })]],
    ["terminal before its claimed request", () => [...run(), humanAbort(), cancelReq(X), settled()]],
    ["failed and completed together", () => [...run(), at(X, "NODE_FAILED", { node_id: "n1" }), at(X, "ABORTED", { reason: "node failed" }), completed()]],
    ["settlement for a different request", () => [...run(), cancelReq(X), settled("c-other"), humanAbort()]],
  ];
  for (const [name, make] of negatives) {
    it(`${name} → unknown everywhere`, () => {
      const evs = make();
      expect(deriveExecutionLifecycle(evs, X)).toBe("unknown");
      const card = buildCanvasState(evs, "p").executions[0]!;
      expect(card.status).toBe("unknown");
      expect(card.badge).toBe("");
      const det = buildDashboardState(evs, { executionId: X });
      expect(det.phase).toBe("unknown");
      expect(det.lifecycle).toBe("unknown");
    });
  }

  it("positive: bound confirmed cancellation + matching human ABORTED → cancelled; stale activity does not restart it", () => {
    const evs = [...run(), cancelReq(X), settled(), humanAbort()];
    expect(deriveExecutionLifecycle(evs, X)).toBe("cancelled");
    expect(buildCanvasState(evs, "p").executions[0]!.status).toBe("aborted");
    expect(buildDashboardState(evs, { executionId: X }).phase).toBe("aborted");
    const stale = [...evs, at(X, "NODE_STARTED", { node_id: "n1" })];
    expect(deriveExecutionLifecycle(stale, X)).toBe("cancelled");
  });

  it("positive: clean completion stays completed; clean failure stays failed", () => {
    const ok = [...run(), at(X, "NODE_COMPLETED", { node_id: "n1" }), completed()];
    expect(deriveExecutionLifecycle(ok, X)).toBe("completed");
    expect(buildCanvasState(ok, "p").executions[0]!.status).toBe("completed");
    const bad = [...run(), at(X, "NODE_FAILED", { node_id: "n1" }), at(X, "ABORTED", { reason: "node failed" })];
    expect(deriveExecutionLifecycle(bad, X)).toBe("failed");
    expect(buildCanvasState(bad, "p").executions[0]!.status).toBe("aborted");
  });
});

// ── R4 corrective round 1 (internal review R4A-01 … R4A-09) ──────────────────

describe("R4A — residual binding, replay, ordering and cancellation evidence", () => {
  const X = "exec_r4a";
  const plan = (f: Record<string, unknown> = {}) => at(X, "PLAN_CREATED", { goal: "g", node_count: 1, nodes: ["n1"], plan_hash: "h", ...f });
  const pending = () => at(X, "SCHEDULE_DECISION", { ...G, outcome: "pending" });
  const approve = (f: Record<string, unknown> = {}) => at(X, "SCHEDULE_DECISION", { ...G, outcome: "approved", source: "dashboard", ...f });
  const start = () => at(X, "EXECUTION_STARTED");
  const node = (event: string) => at(X, event, { node_id: "n1" });
  const done = () => at(X, "EXECUTION_COMPLETED", { nodes_completed: 1, nodes_failed: 0 });
  const legacy = (f: Record<string, unknown> = {}) =>
    at(X, "SCHEDULE_DECISION", { gate: "plan_approval", outcome: "approved", reason: "autoExecute", ...f });

  it("R4A-01 the legacy policy branch never accepts a human-facing or mis-bound row", () => {
    const humanish: Array<Record<string, unknown>> = [
      { source: "dashboard", attribution: { version: 1, decided_by: { actor_kind: "human_asserted" } } },
      { method: "Human" },
      { method: "auto", plan_hash: "OTHER", decision_id: "D-other" },
      { method: "auto", source: "dashboard" },
      {},
    ];
    for (const f of humanish) {
      const evs = [plan(), legacy(f), start(), node("NODE_STARTED"), node("NODE_COMPLETED"), done()];
      expect(derivePlanApprovalGate(evs, X).state).toBe("unbound");
      expect(deriveExecutionLifecycle(evs, X)).toBe("unknown");
    }
    expect(derivePlanApprovalGate([plan(), legacy({ method: "auto", plan_hash: "h" })], X).state).toBe("approved");
  });

  it("R4A-03 rows sharing seq/hmac but differing in content are not replay", () => {
    const a = approve();
    const forged = { ...a, outcome: "rejected" };
    expect(derivePlanApprovalGate([plan(), pending(), a, forged], X).state).toBe("conflicting");
    const fin = done();
    const forgedTerminal = { ...fin, event: "ABORTED" } as AuditEvent;
    const evs = [plan(), pending(), approve(), start(), node("NODE_STARTED"), node("NODE_COMPLETED"), fin, forgedTerminal];
    expect(deriveExecutionLifecycle(evs, X)).toBe("unknown");
    expect(buildCanvasState(evs, "p").executions[0]!.status).toBe("unknown");
    expect(buildDashboardState(evs, { executionId: X }).phase).toBe("unknown");
  });

  it("R4A-04 execution recorded before its approval is contradictory", () => {
    const beforeDecision = [plan(), pending(), start(), node("NODE_STARTED"), node("NODE_COMPLETED"), approve(), done()];
    expect(deriveExecutionLifecycle(beforeDecision, X)).toBe("unknown");
    const beforeRequest = [plan(), start(), node("NODE_STARTED"), pending(), approve(), node("NODE_COMPLETED"), done()];
    expect(deriveExecutionLifecycle(beforeRequest, X)).toBe("unknown");
    expect(buildCanvasState(beforeRequest, "p").executions[0]!.status).toBe("unknown");
  });

  it("R4A-05 a settlement without its request is contradictory, even with a clean completion", () => {
    const orphan = at(X, "CANCELLATION_SETTLED", { cancellation_contract: "aegis.cancellation.v1",
      termination_scope: "direct_owned_children", cancel_request_id: "c1", evidence_digest: "x", outcome: "confirmed" });
    const evs = [plan(), pending(), approve(), start(), node("NODE_STARTED"), node("NODE_COMPLETED"), orphan, done()];
    expect(deriveExecutionLifecycle(evs, X)).toBe("unknown");
    expect(buildCanvasState(evs, "p").executions[0]!.status).toBe("unknown");
  });

  it("R4A-06 plan identity must be single and precede the decision", () => {
    expect(derivePlanApprovalGate([plan(), pending(), approve(), plan({ plan_hash: undefined })], X).state).toBe("unbound");
    expect(derivePlanApprovalGate([plan(), pending(), approve(), plan({ plan_hash: "h2" })], X).state).toBe("unbound");
    expect(derivePlanApprovalGate([pending(), approve(), plan()], X).state).toBe("unbound");
  });

  it("R4A-07 a terminal claiming a cancellation id with no request is not a cancellation", () => {
    const evs = [plan(), pending(), approve(), start(), at(X, "ABORTED", { human_cancelled: true, cause: "human_cancellation", cancel_request_id: "NOPE" })];
    expect(deriveExecutionLifecycle(evs, X)).toBe("unknown");
    // A plain human ABORTED without any request id stays a cancellation (legacy).
    expect(deriveExecutionLifecycle([plan(), pending(), approve(), start(), at(X, "ABORTED", { human_cancelled: true })], X)).toBe("cancelled");
  });

  it("R4A-09 an unscoped lifecycle over several executions establishes nothing", () => {
    const evs = [plan(), pending(), approve(), at("exec_other", "EXECUTION_STARTED"), at("exec_other", "EXECUTION_COMPLETED")];
    expect(deriveExecutionLifecycle(evs)).toBe("unknown");
    expect(deriveExecutionLifecycle(evs, X)).toBe("approved_not_started");
  });

  it("whitespace-only identifiers never bind", () => {
    const blank = (f: Record<string, unknown>) => [plan({ plan_hash: " " }), at(X, "SCHEDULE_DECISION", { ...G, outcome: "pending", ...f }),
      at(X, "SCHEDULE_DECISION", { ...G, outcome: "approved", ...f })];
    expect(derivePlanApprovalGate(blank({ plan_hash: " ", decision_id: " " }), X).decisionRecorded).toBe(false);
  });
});

describe("R4A-02 — the governance Cancelled banner never contradicts an unknown run", () => {
  const html = readFileSync(join(process.cwd(), "bin/dashboard.html"), "utf8");
  const i = html.indexOf("function governanceStatusBanner(");
  let d = 0, end = -1;
  for (let k = html.indexOf("{", i); k < html.length; k++) { if (html[k] === "{") d++; else if (html[k] === "}" && --d === 0) { end = k + 1; break; } }
  const banner = (app: unknown) => new Function("app", "esc", `${html.slice(i, end)}; return governanceStatusBanner();`)(app,
    (x: unknown) => String(x)) as string;

  it("unknown lifecycle + governance cancelled → no 'confirms cancellation' notice", () => {
    const out = banner({ governance: { state: "cancelled" }, run: { lifecycle: "unknown", phase: "unknown" }, governanceMessage: null });
    expect(out).not.toContain("confirms cancellation");
    expect(out).toContain("Outcome not established");
  });

  it("a genuinely cancelled run keeps its notice (positive control)", () => {
    const out = banner({ governance: { state: "cancelled" }, run: { lifecycle: "cancelled", phase: "aborted" }, governanceMessage: null });
    expect(out).toContain("confirms cancellation");
  });
});

// ── R4 corrective round 2 (internal review R4B-01 … R4B-04, N-1) ─────────────

describe("R4B — a terminal never turns a contradictory history into a definite outcome", () => {
  const X = "exec_r4b";
  const plan = (f: Record<string, unknown> = {}) => at(X, "PLAN_CREATED", { goal: "g", node_count: 1, nodes: ["n1"], plan_hash: "h", ...f });
  const pending = () => at(X, "SCHEDULE_DECISION", { ...G, outcome: "pending" });
  const dec = (outcome: string, f: Record<string, unknown> = {}) => at(X, "SCHEDULE_DECISION", { ...G, outcome, source: "dashboard", ...f });
  const exec = () => [at(X, "EXECUTION_STARTED"), at(X, "NODE_STARTED", { node_id: "n1" }), at(X, "NODE_COMPLETED", { node_id: "n1" })];
  const abort = () => at(X, "ABORTED", { reason: "plan approval rejected" });

  const contradictory: Array<[string, () => AuditEvent[]]> = [
    ["rejected, then execution, then ABORTED", () => [plan(), pending(), dec("rejected"), ...exec(), abort()]],
    ["execution before the rejection, then ABORTED", () => [plan(), pending(), ...exec(), dec("rejected"), abort()]],
    ["execution before the approval, then ABORTED", () => [plan(), pending(), ...exec(), dec("approved"), abort()]],
    ["duplicate approvals, execution, then ABORTED", () => [plan(), pending(), dec("approved"), dec("approved"), ...exec(), abort()]],
    ["unbound approval, execution, then ABORTED", () => [plan(), dec("approved", { plan_hash: undefined, decision_id: undefined }), ...exec(), abort()]],
    ["pending gate, execution, then a human ABORTED", () => [plan(), pending(), ...exec(), at(X, "ABORTED", { human_cancelled: true })]],
  ];
  for (const [name, make] of contradictory) {
    it(`${name} → unknown everywhere`, () => {
      const evs = make();
      expect(deriveExecutionLifecycle(evs, X)).toBe("unknown");
      expect(buildCanvasState(evs, "p").executions[0]!.status).toBe("unknown");
      expect(buildDashboardState(evs, { executionId: X }).phase).toBe("unknown");
    });
  }

  it("positive: a clean rejection and a clean pre-execution policy abort keep their outcome", () => {
    expect(deriveExecutionLifecycle([plan(), pending(), dec("rejected"), abort()], X)).toBe("rejected");
    expect(deriveExecutionLifecycle([plan(), pending(), dec("approved"), at(X, "ABORTED", { reason: "policy" })], X)).toBe("failed");
    expect(deriveExecutionLifecycle([plan(), pending(), dec("approved"), ...exec(), at(X, "ABORTED", { reason: "node failed" })], X)).toBe("failed");
  });

  it("R4B-02 a request binds only to one hashed plan", () => {
    expect(derivePlanApprovalGate([pending(), dec("approved")], X).state).toBe("unbound");
    expect(derivePlanApprovalGate([plan({ plan_hash: undefined }), pending(), dec("approved")], X).state).toBe("unbound");
    expect(deriveExecutionLifecycle([pending(), dec("approved"), ...exec(), at(X, "EXECUTION_COMPLETED")], X)).toBe("unknown");
    expect(derivePlanApprovalGate([plan(), pending()], X).state).toBe("pending");
  });

  it("R4B-03 the legacy policy row must carry the plan's hash when the plan names one", () => {
    const legacy = (f: Record<string, unknown>) => at(X, "SCHEDULE_DECISION", { gate: "plan_approval", outcome: "approved", method: "auto", reason: "autoExecute", ...f });
    expect(derivePlanApprovalGate([plan(), legacy({})], X).state).toBe("unbound");
    expect(derivePlanApprovalGate([plan(), legacy({ plan_hash: "h" })], X).state).toBe("approved");
    expect(derivePlanApprovalGate([plan({ plan_hash: undefined }), legacy({})], X).state).toBe("approved");
  });

  it("N-1 a replayed cancellation request does not move the request after its settlement", () => {
    const req = at(X, "CANCELLATION_REQUESTED", { cancellation_contract: "aegis.cancellation.v1", source: "dashboard", cancel_request_id: "c1", settle_deadline_ms: 1000 });
    const settled = at(X, "CANCELLATION_SETTLED", { cancellation_contract: "aegis.cancellation.v1", termination_scope: "direct_owned_children", cancel_request_id: "c1", evidence_digest: "x", outcome: "confirmed" });
    const evs = [plan(), pending(), dec("approved"), at(X, "EXECUTION_STARTED"), req, settled, { ...req }];
    expect(deriveExecutionLifecycle(evs, X)).toBe("cancelled");
  });
});

describe("R4B-03/04 — dashboard narration and header/lead gating", () => {
  const html = readFileSync(join(process.cwd(), "bin/dashboard.html"), "utf8");
  const fn = (name: string) => {
    const i = html.indexOf(`function ${name}(`);
    let d = 0;
    for (let k = html.indexOf("{", i); k < html.length; k++) { if (html[k] === "{") d++; else if (html[k] === "}" && --d === 0) return html.slice(i, k + 1); }
    throw new Error(name);
  };

  it("R4B-03 a human-method decision naming a policy reason is not narrated as policy", () => {
    const gateActor = new Function(`${fn("gateActor")}; return gateActor;`)() as (e: unknown, s: unknown) => { who: string };
    expect(gateActor({ event: "SCHEDULE_DECISION", outcome: "approved", method: "human", reason: "autoExecute" }, { approval: null }).who).toBe("operator");
    expect(gateActor({ event: "SCHEDULE_DECISION", outcome: "approved", method: "auto", reason: "autoExecute" }, { approval: null }).who).toBe("policy");
  });

  it("R4B-04 the run header says State unknown even when governance says cancelled", () => {
    const src = `${fn("runHeader")}; return runHeader;`;
    const scope = new Proxy({ app: { governance: { state: "cancelled" } },
      st: (g: string, w: string) => `<span class="${g}">${w}</span>` } as Record<string, unknown>, {
      has: (_t, k) => typeof k === "string" && !["Symbol", "Object", "JSON", "Math", "String", "Number", "Array", "Date", "RegExp"].includes(k),
      get: (t, k) => (k in t ? t[k as string] : k === "esc" ? (x: unknown) => String(x) : () => ""),
    });
    const runHeader = new Function("__s", `with (__s) { ${src} }`)(scope) as (s: unknown, m: string, r: unknown) => string;
    const s = { phase: "aborted", lifecycle: "unknown", plan: { nodeCount: 1 }, executionId: "x" };
    let out = "";
    try { out = runHeader(s, "supervise", { nodes: [], failed: [], blocked: [], running: [], done: [], paused: [], acting: [] }); } catch (e) { out = String(e); }
    expect(out).toContain("State unknown");
    expect(out).not.toMatch(/>Cancelled<|>Stopped</);
  });

  it("R4B-04 leadStopped never asserts a confirmed cancellation for an unknown run", () => {
    const body = fn("leadStopped");
    expect(body).toContain("s.lifecycle!=='unknown'");
  });
});

describe("R4 browser-found — Activity never narrates an unbound or duplicate decision as approval", () => {
  const html = readFileSync(join(process.cwd(), "bin/dashboard.html"), "utf8");
  const fn = (name: string) => {
    const i = html.indexOf(`function ${name}(`);
    let d = 0;
    for (let k = html.indexOf("{", i); k < html.length; k++) { if (html[k] === "{") d++; else if (html[k] === "}" && --d === 0) return html.slice(i, k + 1); }
    throw new Error(name);
  };
  const scope = new Proxy({ esc: (x: unknown) => String(x), app: {} } as Record<string, unknown>, {
    has: (_t, k) => typeof k === "string" && !["Symbol", "Object", "JSON", "Math", "String", "Number", "Array", "Date", "RegExp", "Map", "Set"].includes(k),
    get: (t, k) => (k in t ? t[k as string] : () => ""),
  });
  const narrate = new Function("__s", `with (__s) { ${fn("gateActor")}; ${fn("narrate")}; return narrate; }`)(scope) as
    (e: unknown, st: unknown) => string;
  const decision = (seq: number) => ({ event: "SCHEDULE_DECISION", gate: "plan_approval", outcome: "approved", method: "human", source: "dashboard", seq, plan_hash: "h" });

  it("an unbound or conflicting gate narrates the row as not counted", () => {
    for (const state of ["unbound", "conflicting"]) {
      const out = narrate(decision(5), { approval: null, approvalGate: { state, decisionRecorded: false, decisionSeq: null, approverIdentity: null } });
      expect(out).toContain("not counted as an approval");
      expect(out).not.toContain("Terminal approval was recorded");
    }
  });

  it("only the bound decision row is narrated as recorded (positive control)", () => {
    const st = { approval: null, approvalGate: { state: "approved", decisionRecorded: true, decisionSeq: 5, approverIdentity: "not_established" } };
    expect(narrate(decision(5), st)).toContain("Terminal approval was recorded via the Dashboard");
    expect(narrate(decision(6), st)).toContain("not counted as an approval");
  });
});

// ── R4 corrective round 3 (internal review R4C-01 … R4C-05) ──────────────────

describe("R4C — projection residuals", () => {
  const X = "exec_r4c";
  const plan = (f: Record<string, unknown> = {}) => at(X, "PLAN_CREATED", { goal: "g", node_count: 1, nodes: ["n1"], plan_hash: "h", ...f });
  const pending = () => at(X, "SCHEDULE_DECISION", { ...G, outcome: "pending" });
  const approve = () => at(X, "SCHEDULE_DECISION", { ...G, outcome: "approved", source: "dashboard" });
  const req = () => at(X, "CANCELLATION_REQUESTED", { cancellation_contract: "aegis.cancellation.v1", source: "dashboard", cancel_request_id: "c1", settle_deadline_ms: 1000 });
  const settled = () => at(X, "CANCELLATION_SETTLED", { cancellation_contract: "aegis.cancellation.v1", termination_scope: "direct_owned_children", cancel_request_id: "c1", evidence_digest: "x", outcome: "confirmed" });
  const humanAbort = () => at(X, "ABORTED", { human_cancelled: true, cause: "human_cancellation", cancel_request_id: "c1" });

  it("R4C-01 a replayed settlement does not move the settlement after its terminal", () => {
    const s = settled();
    const evs = [plan(), pending(), approve(), at(X, "EXECUTION_STARTED"), req(), s, humanAbort(), { ...s }];
    expect(deriveExecutionLifecycle(evs, X)).toBe("cancelled");
  });

  it("M08 a cancellation terminal before its settlement is contradictory", () => {
    const evs = [plan(), pending(), approve(), at(X, "EXECUTION_STARTED"), req(), humanAbort(), settled()];
    expect(deriveExecutionLifecycle(evs, X)).toBe("unknown");
  });

  it("M03 a completion recorded before the decision is contradictory even without node activity", () => {
    const evs = [plan(), pending(), at(X, "EXECUTION_COMPLETED"), approve()];
    expect(deriveExecutionLifecycle(evs, X)).toBe("unknown");
  });

  it("R4C-02 execution-only rows while the gate is pending are contradictory", () => {
    const rows = [
      at(X, "EXECUTION_DISPATCH_CLAIMED", { claim_kind: "initial" }),
      at(X, "INVOCATION_ADMITTED", { node_id: "n1", role: "task_executor" }),
      at(X, "AUDIT_PASS", { node_id: "n1", audit_layer: "llm_judge" }),
      at(X, "NODE_ROUND_STARTED", { node_id: "n1", round: 1 }),
    ];
    for (const row of rows) {
      expect(deriveExecutionLifecycle([plan(), pending(), row], X)).toBe("unknown");
      expect(deriveExecutionLifecycle([plan(), pending(), row, req(), settled()], X)).toBe("unknown");
    }
    // Plan-agent invocations and whole-run audits are not task execution.
    expect(deriveExecutionLifecycle([plan(), at(X, "INVOCATION_ADMITTED", { role: "plan_agent" }), pending()], X)).toBe("waiting_for_approval");
    expect(deriveExecutionLifecycle([plan(), pending(), at(X, "AUDIT_PASS", { node_id: "*", audit_layer: "consistency" })], X)).toBe("waiting_for_approval");
  });

  it("R4C-03 exactly one plan row, and the request after it", () => {
    expect(derivePlanApprovalGate([plan(), plan({ nodes: ["n1", "n2"], node_count: 2 }), pending(), approve()], X).state).toBe("unbound");
    expect(derivePlanApprovalGate([pending(), plan(), approve()], X).state).toBe("unbound");
    expect(derivePlanApprovalGate([plan(), pending(), approve()], X).state).toBe("approved");
  });
});

describe("R4C-04/05 — dashboard behaviour, not source text", () => {
  const html = readFileSync(join(process.cwd(), "bin/dashboard.html"), "utf8");
  const fn = (name: string) => {
    const i = html.indexOf(`function ${name}(`);
    let d = 0;
    for (let k = html.indexOf("{", i); k < html.length; k++) { if (html[k] === "{") d++; else if (html[k] === "}" && --d === 0) return html.slice(i, k + 1); }
    throw new Error(name);
  };
  const BUILTINS = ["Symbol", "Object", "JSON", "Math", "String", "Number", "Array", "Date", "RegExp", "Map", "Set", "undefined"];
  const harness = (names: string[], overrides: Record<string, unknown>) => {
    const scope = new Proxy(overrides, {
      has: (_t, k) => typeof k === "string" && !BUILTINS.includes(k),
      get: (t, k) => (k in t ? t[k as string] : k === "esc" ? (x: unknown) => String(x) : () => ""),
    });
    return new Function("__s", `with (__s) { ${names.map(fn).join(";\n")}; return { ${names.join(",")} }; }`)(scope) as
      Record<string, (...a: unknown[]) => unknown>;
  };
  const st = (g: string, w: string) => `<span class="${g}">${w}</span>`;
  const r = { nodes: [], failed: [], blocked: [], running: [], done: [], paused: [], acting: [] };

  it("M11/M12 'Held for you' never overrides an unknown or cancelling run", () => {
    for (const s of [
      { phase: "executing", lifecycle: "unknown", plan: { nodeCount: 1 } },
      { phase: "executing", lifecycle: "cancelling", plan: { nodeCount: 1 } },
    ]) {
      const h = harness(["runHeader"], { app: { governance: null }, st, runLiveness: () => "held" });
      const out = String(h.runHeader!(s, "supervise", r));
      expect(out).not.toContain("Held for you");
    }
  });

  it("M13 leadStopped never asserts a confirmed cancellation for an unknown run", () => {
    const h = harness(["leadStopped"], { app: { governance: { state: "cancelled" }, events: [] },
      preExecutionEnd: () => null, runStanding: () => ({}), plannedCompletion: () => ({ known: false, completed: [] }) });
    const out = String(h.leadStopped!({ lifecycle: "unknown", phase: "aborted" }, r));
    expect(out).not.toContain("confirms cancellation");
    expect(out).not.toMatch(/>Cancelled</);
    const ok = String(h.leadStopped!({ lifecycle: "cancelled", phase: "aborted" }, r));
    expect(ok).toContain("confirms cancellation");
  });

  it("M17 the Working filter admits only an executing run with acting tasks", () => {
    const reality = (d: { running?: unknown[] }) => ({ running: d.running ?? [] });
    const h = harness(["isWorkingRun", "isExecuting"], { reality });
    const running = { s: { status: "running" }, d: { lifecycle: "running", running: [1] } };
    expect(h.isWorkingRun!(running)).toBe(true);
    expect(h.isWorkingRun!({ s: { status: "unknown" }, d: { lifecycle: "unknown", running: [1] } })).toBe(false);
    expect(h.isWorkingRun!({ s: { status: "running" }, d: { lifecycle: "cancelling", running: [1] } })).toBe(false);
    expect(h.isWorkingRun!({ s: { status: "running" }, d: null })).toBe(false);
  });

  it("M18 runAttention reports State unknown for an unknown run", () => {
    const h = harness(["runAttention"], { app: {}, reality: () => r });
    const out = h.runAttention!({ status: "unknown", executionId: "x" }, { phase: "unknown", lifecycle: "unknown" }) as { head: string };
    expect(out.head).toBe("State unknown");
  });

  it("R4C-05 narration's policy branch mirrors the projection's legacy shape", () => {
    const h = harness(["gateActor"], {});
    const g = (e: Record<string, unknown>) => (h.gateActor!({ event: "SCHEDULE_DECISION", gate: "plan_approval", outcome: "approved", reason: "autoExecute", ...e }, { approval: null }) as { who: string }).who;
    expect(g({ method: "auto" })).toBe("policy");
    expect(g({})).not.toBe("policy");
    expect(g({ method: "auto", attribution: { decided_by: { actor_kind: "human_asserted" } } })).not.toBe("policy");
    expect(g({ method: "auto", source: "dashboard" })).not.toBe("policy");
  });
});

// ── FR-01 (authorized single corrective): admission audits are not execution ──

describe("FR-01 — a pre-approval admission audit row is never execution evidence", () => {
  const X = "exec_fr01";
  const planAgent = () => [at(X, "INVOCATION_ADMITTED", { role: "plan_agent" }), at(X, "INVOCATION_SETTLED", { role: "plan_agent" })];
  const refusal = (layer: string) => at(X, "AUDIT_FAIL", { node_id: "n1", audit_layer: layer, reason: "refused",
    policy_deny_code: "CAPABILITY_FEASIBILITY_FAILED", remediation_action: "human_required" });

  for (const layer of ["capability_feasibility", "policy_decision", "plan_approval", "workspace_authority", "workspace_binding"]) {
    it(`${layer} refusal before ABORTED (crash window) → not running`, () => {
      const evs = [...planAgent(), refusal(layer)];
      expect(deriveExecutionLifecycle(evs, X)).toBe("planning");
      expect(buildCanvasState(evs, "p").executions[0]!.status).toBe("not_started");
      expect(buildDashboardState(evs, { executionId: X }).phase).toBe("review");
      // …and the completed refusal (with its ABORTED) stays a stopped run.
      expect(deriveExecutionLifecycle([...evs, at(X, "ABORTED", { reason: "pre-approval capability feasibility refused" })], X)).toBe("failed");
    });
  }

  it("an admission refusal while the gate is pending stays waiting, not contradictory", () => {
    const evs = [at(X, "PLAN_CREATED", { goal: "g", node_count: 1, nodes: ["n1"], plan_hash: "h" }),
      at(X, "SCHEDULE_DECISION", { ...G, outcome: "pending" }), refusal("policy_decision")];
    expect(deriveExecutionLifecycle(evs, X)).toBe("waiting_for_approval");
  });

  it("positive: post-completion review layers still count as task execution", () => {
    for (const layer of ["static", "llm_judge", "consistency"]) {
      const evs = [at(X, "PLAN_CREATED", { goal: "g", node_count: 1, nodes: ["n1"], plan_hash: "h" }),
        at(X, "SCHEDULE_DECISION", { ...G, outcome: "pending" }), at(X, "AUDIT_PASS", { node_id: "n1", audit_layer: layer })];
      expect(deriveExecutionLifecycle(evs, X)).toBe("unknown");
    }
  });
});

// ── Final corrective (external R4 review): R4-E02 and R4-E01 ─────────────────

describe("R4-E02 — only a real review-layer string is execution evidence", () => {
  const X = "exec_r4e02";
  const bound = () => [at(X, "PLAN_CREATED", { goal: "g", node_count: 1, nodes: ["n1"], plan_hash: "h" }),
    at(X, "SCHEDULE_DECISION", { ...G, outcome: "pending" }), at(X, "SCHEDULE_DECISION", { ...G, outcome: "approved", source: "dashboard" })];
  const audit = (event: string, layer: unknown, present = true) =>
    at(X, event, present ? { node_id: "n1", audit_layer: layer } : { node_id: "n1" });

  const malformed: Array<[string, unknown, boolean]> = [
    ['["static"]', ["static"], true], ['["llm_judge"]', ["llm_judge"], true], ['["consistency"]', ["consistency"], true],
    ["null", null, true], ["number 0", 0, true], ["number 1", 1, true], ['{layer:"static"}', { layer: "static" }, true],
    ["missing field", undefined, false], ['" static"', " static", true], ['"STATIC"', "STATIC", true], ["true", true, true],
  ];
  for (const event of ["AUDIT_FAIL", "AUDIT_PASS"]) {
    for (const [label, layer, present] of malformed) {
      it(`${event} audit_layer ${label} never establishes running`, () => {
        const evs = [...bound(), audit(event, layer, present)];
        expect(deriveExecutionLifecycle(evs, X)).toBe("approved_not_started");
        expect(buildCanvasState(evs, "p").executions[0]!.status).toBe("not_started");
        expect(buildDashboardState(evs, { executionId: X }).phase).toBe("approved");
      });
    }
  }

  it("positive: the genuine string layers still count", () => {
    for (const layer of ["static", "llm_judge", "consistency"]) {
      expect(deriveExecutionLifecycle([...bound(), audit("AUDIT_PASS", layer)], X)).toBe("running");
    }
  });

  it("positive: a valid layer on a non-task node still does not count", () => {
    for (const node of ["*", "plan_approval", ""]) {
      expect(deriveExecutionLifecycle([...bound(), at(X, "AUDIT_PASS", { node_id: node, audit_layer: "static" })], X)).toBe("approved_not_started");
    }
  });
});

describe("R4-E01 — dashboard: a PENDING node is never 'work started'", () => {
  const html = readFileSync(join(process.cwd(), "bin/dashboard.html"), "utf8");
  const fn = (name: string) => {
    const i = html.indexOf(`function ${name}(`);
    let d = 0;
    for (let k = html.indexOf("{", i); k < html.length; k++) { if (html[k] === "{") d++; else if (html[k] === "}" && --d === 0) return html.slice(i, k + 1); }
    throw new Error(name);
  };
  const constLine = (name: string) => { const m = html.match(new RegExp(`const ${name} = [^\\n]+`)); if (!m) throw new Error(name); return m[0]; };
  const X = "exec_fr01";
  const prefix = (): AuditEvent[] => [
    at(X, "ROLE_INVOCATION_DECISION", { role: "plan_agent" }),
    at(X, "INVOCATION_ADMITTED", { role: "plan_agent", invocation_call_id: "inv_plan" }),
    at(X, "INVOCATION_SETTLED", { role: "plan_agent", invocation_call_id: "inv_plan", business_outcome: "completed" }),
    at(X, "AUDIT_FAIL", { node_id: "n1", audit_layer: "capability_feasibility", reason: "synthetic refusal",
      policy_deny_code: "CAPABILITY_FEASIBILITY_FAILED", remediation_action: "human_required" }),
  ];
  const BUILTINS = ["Symbol", "Object", "JSON", "Math", "String", "Number", "Array", "Date", "RegExp", "Map", "Set", "undefined"];
  const load = (events: AuditEvent[]) => {
    const app = { runId: X, events, governance: null, eventsFor: {} };
    const scope = new Proxy({ app, esc: (x: unknown) => String(x), st: (g: string, w: string) => `<span class="${g}">${w}</span>` } as Record<string, unknown>, {
      has: (_t, k) => typeof k === "string" && !BUILTINS.includes(k),
      get: (t, k) => (k in t ? t[k as string] : () => ""),
    });
    const names = ["reality", "isExecuting", "isPrePlan", "admissionRefusal", "leadMode", "runLiveness", "runHeader"];
    return new Function("__s", `with (__s) { ${constLine("ADMISSION_LAYERS")}; ${names.map(fn).join(";\n")}; return { ${names.join(",")} }; }`)(scope) as
      Record<string, (...a: unknown[]) => unknown>;
  };

  it("the reviewer's exact four-record prefix renders no Working/Live claim and names the refusal", () => {
    const evs = prefix();
    const det = buildDashboardState(evs, { executionId: X });
    expect(det.lifecycle).toBe("planning");
    expect(Object.values(det.nodes).every(n => n.status === "PENDING" && n.startedAt === null)).toBe(true);
    const h = load(evs);
    expect((h.reality!(det) as { started: boolean }).started).toBe(false);
    expect(h.runLiveness!(det)).toBe("unknown");
    const mode = h.leadMode!(det) as string;
    expect(mode).not.toBe("clarify");
    const header = String(h.runHeader!(det, mode, h.reality!(det)));
    expect(header).toContain("Admission refused — execution not started; final outcome not established");
    expect(header).not.toMatch(/\bWorking\b|\bLive\b|Executing/);
  });

  it("controls: the refusal with its ABORTED is stopped; actual running stays Working", () => {
    const aborted = [...prefix(), at(X, "ABORTED", { reason: "pre-approval capability feasibility refused: synthetic refusal" })];
    const h1 = load(aborted);
    expect(h1.admissionRefusal!(buildDashboardState(aborted, { executionId: X }))).toBeNull();
    const running = [at(X, "PLAN_CREATED", { goal: "g", node_count: 1, nodes: ["n1"], plan_hash: "h" }),
      at(X, "SCHEDULE_DECISION", { ...G, outcome: "pending" }), at(X, "SCHEDULE_DECISION", { ...G, outcome: "approved" }),
      at(X, "EXECUTION_STARTED"), at(X, "NODE_STARTED", { node_id: "n1" })];
    const det = buildDashboardState(running, { executionId: X });
    const h2 = load(running);
    expect((h2.reality!(det) as { started: boolean }).started).toBe(true);
    expect(h2.admissionRefusal!(det)).toBeNull();
    expect(String(h2.runHeader!(det, h2.leadMode!(det), h2.reality!(det)))).toContain("Working");
  });

  it("a refused run's pending task is not presented as queued work, and nothing is 'next'", () => {
    const evs = prefix();
    const det = buildDashboardState(evs, { executionId: X });
    const app = { runId: X, events: evs, governance: null, eventsFor: {} };
    const scope = new Proxy({ app, esc: (x: unknown) => String(x), stagesOf: () => [], stagesFromPlan: () => null,
      custodyOf: () => "idle" } as Record<string, unknown>, {
      has: (_t, k) => typeof k === "string" && !BUILTINS.includes(k),
      get: (t, k) => (k in t ? t[k as string] : () => ""),
    });
    const h = new Function("__s", `with (__s) { ${constLine("ADMISSION_LAYERS")}; ${["isExecuting", "admissionRefusal", "taskState", "rightNowPanel", "reality"].map(fn).join(";\n")};
      return { taskState, rightNowPanel }; }`)(scope) as Record<string, (...a: unknown[]) => unknown>;
    const node = Object.values(det.nodes)[0]!;
    expect((h.taskState!(node, det) as { w: string }).w).toBe("Not started — admission refused");
    const panel = String(h.rightNowPanel!(det));
    expect(panel).toContain("Nothing will run — admission was refused before execution started.");
    expect(panel).not.toMatch(/once the work above clears|running for/);
    // Without a refusal a pending task stays Queued (positive control).
    const plain = buildDashboardState([at(X, "PLAN_CREATED", { goal: "g", node_count: 1, nodes: ["n1"], plan_hash: "h" })], { executionId: X });
    expect((h.taskState!({ status: "PENDING" }, { ...plain, executionId: "exec_plain" }) as { w: string }).w).toBe("Queued");
  });

  it("R5-03 runAttention names the refusal; a later start or re-plan clears it", () => {
    const scopeFor = (events: AuditEvent[]) => {
      const app = { runId: X, events, governance: null, eventsFor: {} };
      return new Proxy({ app, esc: (x: unknown) => String(x) } as Record<string, unknown>, {
        has: (_t, k) => typeof k === "string" && !BUILTINS.includes(k),
        get: (t, k) => (k in t ? t[k as string] : () => ""),
      });
    };
    const load2 = (events: AuditEvent[]) => new Function("__s", `with (__s) { ${constLine("ADMISSION_LAYERS")};
      ${["reality", "isExecuting", "admissionRefusal", "runAttention", "taskState", "specPhase"].map(fn).join(";\n")};
      return { runAttention, taskState, admissionRefusal }; }`)(scopeFor(events)) as Record<string, (...a: unknown[]) => unknown>;
    const evs = prefix();
    const det = buildDashboardState(evs, { executionId: X });
    const h = load2(evs);
    expect((h.runAttention!({ status: "not_started", executionId: X }, det) as { head: string }).head).toBe("Admission refused — not started");
    // A recorded start after the refusal: the pending task is queued work again, no refusal.
    const started = [...evs, at(X, "EXECUTION_STARTED")];
    const detStarted = buildDashboardState(started, { executionId: X });
    const h2 = load2(started);
    expect(h2.admissionRefusal!(detStarted)).toBeNull();
    expect((h2.taskState!({ status: "PENDING" }, detStarted) as { w: string }).w).toBe("Queued");
    // R5-01: a re-plan with a fresh request after the refusal.
    const replanned = [...evs, at(X, "PLAN_CREATED", { goal: "g", node_count: 1, nodes: ["n1"], plan_hash: "h" }),
      at(X, "POLICY_DECISION", { nodes: {} }), at(X, "SCHEDULE_DECISION", { ...G, outcome: "pending" })];
    const detRe = buildDashboardState(replanned, { executionId: X });
    expect(detRe.lifecycle).toBe("waiting_for_approval");
    expect(load2(replanned).admissionRefusal!(detRe)).toBeNull();
  });

  it("R5-03 the Runs row distinguishes a plan-less run from a created plan", () => {
    const i = html.indexOf("function runRow(");
    let d = 0, end = -1;
    for (let k = html.indexOf("{", i); k < html.length; k++) { if (html[k] === "{") d++; else if (html[k] === "}" && --d === 0) { end = k + 1; break; } }
    const scope = new Proxy({ esc: (x: unknown) => String(x), runEvidence: () => null, reality: () => ({ running: [], done: [] }) } as Record<string, unknown>, {
      has: (_t, k) => typeof k === "string" && !BUILTINS.includes(k),
      get: (t, k) => (k in t ? t[k as string] : () => ""),
    });
    const runRow = new Function("__s", `with (__s) { ${html.slice(i, end)}; return runRow; }`)(scope) as (x: unknown) => string;
    const row = (nodeCount: number) => runRow({ s: { status: "not_started", lifecycle: "planning", nodeCount, executionId: "x", goal: "g" }, d: null, a: null });
    expect(row(0)).toContain("Not started — no plan recorded");
    expect(row(2)).toContain("Plan created — approval not yet requested");
  });

  it("a refusal recorded for another execution never marks the shown run", () => {
    const h = load(prefix());
    expect(h.admissionRefusal!({ executionId: "exec_other", nodes: {} })).toBeNull();
  });
});

// ── Authorized follow-up corrective: R5B-01 / R5B-02 ─────────────────────────

describe("R5B-01 — a refusal after the plan gate exists is still a refusal", () => {
  const html = readFileSync(join(process.cwd(), "bin/dashboard.html"), "utf8");
  const fn = (name: string) => {
    const i = html.indexOf(`function ${name}(`);
    if (i < 0) throw new Error(name);
    let d = 0;
    for (let k = html.indexOf("{", i); k < html.length; k++) { if (html[k] === "{") d++; else if (html[k] === "}" && --d === 0) return html.slice(i, k + 1); }
    throw new Error(name);
  };
  const constLine = (name: string) => { const m = html.match(new RegExp(`const ${name} = [^\\n]+`)); if (!m) throw new Error(name); return m[0]; };
  const BUILTINS = ["Symbol", "Object", "JSON", "Math", "String", "Number", "Array", "Date", "RegExp", "Map", "Set", "undefined", "Promise"];
  const X = "exec_r5b";
  const load = (events: AuditEvent[]) => {
    const app = { runId: X, events, governance: null, eventsFor: {} };
    const scope = new Proxy({ app, esc: (x: unknown) => String(x), st: (g: string, w: string) => `<span class="${g}">${w}</span>` } as Record<string, unknown>, {
      has: (_t, k) => typeof k === "string" && !BUILTINS.includes(k),
      get: (t, k) => (k in t ? t[k as string] : () => ""),
    });
    const names = ["reality", "isExecuting", "isPrePlan", "admissionRefusal", "leadMode", "runLiveness", "runHeader"];
    return new Function("__s", `with (__s) { ${constLine("ADMISSION_LAYERS")}; ${names.map(fn).join(";\n")}; return { ${names.join(",")} }; }`)(scope) as
      Record<string, (...a: unknown[]) => unknown>;
  };
  const plan = () => at(X, "PLAN_CREATED", { goal: "g", node_count: 1, nodes: ["n1"], plan_hash: "h" });
  const pending = () => at(X, "SCHEDULE_DECISION", { ...G, outcome: "pending" });
  const approved = () => at(X, "SCHEDULE_DECISION", { ...G, outcome: "approved", source: "dashboard" });
  const refusal = (reason: string) => at(X, "AUDIT_FAIL", { node_id: "*", audit_layer: "plan_approval", reason, remediation_action: "human_required" });

  const windows: Array<[string, () => AuditEvent[], string]> = [
    ["pending gate refused (abortForPlanApprovalFailure, crash before ABORTED)",
      () => [plan(), pending(), refusal("pending plan approval gate does not match the current PolicyDecision")], "waiting_for_approval"],
    ["approved gate refused before EXECUTION_STARTED (crash before ABORTED)",
      () => [plan(), pending(), approved(), refusal("approved plan approval transition does not match the current PolicyDecision")], "approved_not_started"],
  ];
  for (const [name, make, lifecycle] of windows) {
    it(`${name}: the refusal is shown and no decision is re-offered`, () => {
      const evs = make();
      const det = buildDashboardState(evs, { executionId: X });
      expect(det.lifecycle).toBe(lifecycle);
      const h = load(evs);
      expect(h.admissionRefusal!(det)).toMatchObject({ layer: "plan_approval" });
      const mode = h.leadMode!(det) as string;
      expect(mode).not.toBe("authorise");
      const header = String(h.runHeader!(det, mode, h.reality!(det)));
      expect(header).toContain("Admission refused — execution not started; final outcome not established");
      expect(header).not.toMatch(/Awaiting terminal approval|Approval recorded — not yet executing|\bWorking\b/);
    });
  }

  it("controls: a re-plan clears it; a terminal, a start or a contradiction never shows it", () => {
    const evs = [plan(), pending(), refusal("x")];
    const replanned = [at(X, "AUDIT_FAIL", { node_id: "n1", audit_layer: "capability_feasibility", reason: "x" }), plan(), pending()];
    expect(load(replanned).admissionRefusal!(buildDashboardState(replanned, { executionId: X }))).toBeNull();
    for (const tail of [at(X, "ABORTED", { reason: "plan approval refused" }), at(X, "EXECUTION_STARTED")]) {
      const e2 = [...evs, tail];
      expect(load(e2).admissionRefusal!(buildDashboardState(e2, { executionId: X }))).toBeNull();
    }
    // A projection that already says the run is executing, settled or contradictory wins.
    for (const lifecycle of ["running", "completed", "failed", "rejected", "cancelled", "cancelling", "cancellation_unconfirmed", "unknown"]) {
      expect(load(evs).admissionRefusal!({ ...buildDashboardState(evs, { executionId: X }), lifecycle })).toBeNull();
    }
  });
  // R5C-01: two crash windows on one plan — an admission refusal before the
  // gate, recovery records the policy decision and gate, then the gate itself
  // is refused. The latest refusal is current; anchoring on the first one
  // re-offered the decision. (A second PLAN_CREATED is a contradiction the
  // projection already reads as unknown.)
  const early = (layer: string, reason: string) => at(X, "AUDIT_FAIL", { node_id: layer === "capability_feasibility" ? "n1" : "*", audit_layer: layer, reason });
  const policy = () => at(X, "POLICY_DECISION", { risk_level: "L2", auto_execute: false, require_execution_approval: true, nodes: {} });
  const doubles: Array<[string, () => AuditEvent[], string]> = [
    ["capability refusal → recovered gate → pending gate refused",
      () => [plan(), early("capability_feasibility", "first"), policy(), pending(), refusal("second, pending gate")], "waiting_for_approval"],
    ["policy refusal → recovered gate → pending gate refused (review case V_double)",
      () => [plan(), early("policy_decision", "first"), policy(), pending(), refusal("second, pending gate")], "waiting_for_approval"],
    ["capability refusal → recovered gate → approved gate refused",
      () => [plan(), early("capability_feasibility", "first"), policy(), pending(), approved(), refusal("second, approved gate")], "approved_not_started"],
  ];
  for (const [name, make, lifecycle] of doubles) {
    it(`R5C-01 ${name}: the latest refusal is shown and no decision is re-offered`, () => {
      const evs = make();
      const det = buildDashboardState(evs, { executionId: X });
      expect(det.lifecycle).toBe(lifecycle);
      const h = load(evs);
      const last = evs[evs.length - 1] as Record<string, unknown>;
      expect(h.admissionRefusal!(det)).toEqual({ layer: "plan_approval", reason: last.reason });
      const mode = h.leadMode!(det) as string;
      expect(mode).not.toBe("authorise");
      const header = String(h.runHeader!(det, mode, h.reality!(det)));
      expect(header).toContain("Admission refused — execution not started; final outcome not established");
      expect(header).not.toMatch(/Awaiting terminal approval|Approval recorded — not yet executing|\bWorking\b/);
    });
  }

  it("R5C-01 controls: recovery after the latest refusal still clears it; a terminal or start still wins", () => {
    const base = [plan(), early("capability_feasibility", "first"), policy(), pending(), refusal("second")];
    const recovered = [...base, policy()];
    expect(load(recovered).admissionRefusal!(buildDashboardState(recovered, { executionId: X }))).toBeNull();
    // A single refusal followed by recovery (R5-01) is still cleared.
    const once = [plan(), early("capability_feasibility", "first"), policy(), pending()];
    expect(load(once).admissionRefusal!(buildDashboardState(once, { executionId: X }))).toBeNull();
    for (const tail of [at(X, "ABORTED", { reason: "plan approval refused" }), at(X, "EXECUTION_STARTED"), at(X, "NODE_STARTED", { node_id: "n1" })]) {
      const e2 = [...base, tail];
      expect(load(e2).admissionRefusal!(buildDashboardState(e2, { executionId: X }))).toBeNull();
    }
    // A non-admission AUDIT_FAIL (plan-level, not execution evidence) after the
    // latest refusal is not a new anchor.
    const withReview = [...base, at(X, "AUDIT_FAIL", { node_id: "*", audit_layer: "static", reason: "review" })];
    expect(load(withReview).admissionRefusal!(buildDashboardState(withReview, { executionId: X }))).toMatchObject({ layer: "plan_approval", reason: "second" });
  });
});

describe("R5B-02 — run-event prefetch is bounded so every qualifying run gets its events", () => {
  const html = readFileSync(join(process.cwd(), "bin/dashboard.html"), "utf8");
  const i = html.indexOf("async function mapLimited(");
  it("mapLimited exists and never runs more than its limit at once", async () => {
    expect(i).toBeGreaterThan(-1);
    let d = 0, end = -1;
    for (let k = html.indexOf("{", i); k < html.length; k++) { if (html[k] === "{") d++; else if (html[k] === "}" && --d === 0) { end = k + 1; break; } }
    const mapLimited = new Function(`${html.slice(i, end)}; return mapLimited;`)() as
      <T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>) => Promise<R[]>;
    let active = 0, peak = 0;
    const out = await mapLimited(Array.from({ length: 12 }, (_, n) => n), 3, async (n) => {
      active++; peak = Math.max(peak, active);
      await new Promise(r => setTimeout(r, 5));
      active--; return n * 2;
    });
    expect(peak).toBeLessThanOrEqual(3);
    expect(out).toEqual(Array.from({ length: 12 }, (_, n) => n * 2));
  });

  it("loadCanvas fetches run events through the bounded helper", () => {
    const start = html.indexOf("async function loadCanvas(");
    const body = html.slice(start, html.indexOf("\n}\n", start));
    expect(body).toContain("mapLimited(");
    // A refused run can sit in phase review (planning/waiting) or approved (gate approved, never started).
    expect(body).toMatch(/d\.phase==='review' \|\| d\.phase==='approved'/);
    expect(body).not.toMatch(/\.map\(async \(s\)=>\{ app\.eventsFor\[s\.executionId\] = await runEventsOnce/);
  });
});
