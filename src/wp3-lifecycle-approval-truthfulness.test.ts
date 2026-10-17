import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import type { AuditEvent } from "./audit-log.js";
import { buildCanvasState } from "./canvas-state.js";
import { buildDashboardState, toSseMessages } from "./dashboard-state.js";
import { derivePlanApprovalGate, deriveExecutionLifecycle } from "./lifecycle-projection.js";
import {
  automationAttribution,
  dashboardAttribution,
  humanAssertedAttribution,
  terminalAttribution,
} from "./operator-attribution.js";

// ── Builders ─────────────────────────────────────────────────────────────────

let seq = 0;
let clock = Date.parse("2026-06-14T10:00:00Z");

function ev(executionId: string, event: string, fields: Record<string, unknown> = {}): AuditEvent {
  clock += 1000;
  return {
    ts: new Date(clock).toISOString(),
    event: event as AuditEvent["event"],
    execution_id: executionId,
    hmac: "x",
    seq: ++seq,
    ...fields,
  };
}

const H = "hash-1";
const D = "decision-1";

const plan = (x: string, f: Record<string, unknown> = {}) =>
  ev(x, "PLAN_CREATED", {
    goal: "Ship it", risk_level: "L2", node_count: 2, nodes: ["n1", "n2"],
    plan_hash: H, approved_by: "auto", ...f,
  });
const policy = (x: string) =>
  ev(x, "POLICY_DECISION", {
    risk_level: "L2", auto_execute: true, require_execution_approval: false, max_concurrency: 3, nodes: {},
  });
const pending = (x: string, f: Record<string, unknown> = {}) =>
  ev(x, "SCHEDULE_DECISION", {
    gate: "plan_approval", outcome: "pending", method: "human", plan_hash: H, decision_id: D,
    reason: "human_plan_approval_required", requested_by: automationAttribution("orchestration-runtime"), ...f,
  });
const decision = (x: string, outcome: "approved" | "rejected", f: Record<string, unknown> = {}) =>
  ev(x, "SCHEDULE_DECISION", {
    gate: "plan_approval", outcome, method: "human", plan_hash: H, decision_id: D, source: "dashboard",
    attribution: { version: 1, requested_by: automationAttribution("orchestration-runtime"), decided_by: dashboardAttribution() },
    ...f,
  });
const started = (x: string) =>
  ev(x, "EXECUTION_STARTED", { plan_hash: H, decision_id: D, source: "dashboard", attribution: { version: 1 } });
const nodeStart = (x: string, id = "n1") => ev(x, "NODE_STARTED", { node_id: id });
const nodeDone = (x: string, id = "n1") => ev(x, "NODE_COMPLETED", { node_id: id, tokens_used: 0, duration_seconds: 1 });
const nodeFail = (x: string, id = "n1") => ev(x, "NODE_FAILED", { node_id: id, error: "boom" });
const completed = (x: string) => ev(x, "EXECUTION_COMPLETED", {});
const aborted = (x: string, f: Record<string, unknown> = {}) =>
  ev(x, "ABORTED", { reason: "plan approval rejected", plan_hash: H, decision_id: D, ...f });

const X = "exec-1";

function canvasOf(events: AuditEvent[], id = X) {
  const c = buildCanvasState(events, "proj");
  const e = c.executions.find(r => r.executionId === id);
  if (!e) throw new Error("execution missing from canvas");
  return { canvas: c, exec: e };
}

function views(events: AuditEvent[], id = X) {
  const { canvas, exec } = canvasOf(events, id);
  const dash = buildDashboardState(events.filter(e => e.execution_id === id));
  return {
    lifecycle: deriveExecutionLifecycle(events, id),
    gate: derivePlanApprovalGate(events, id),
    canvas, status: exec.status, exec, dash, phase: dash.phase,
  };
}

// ── N: truthfulness ──────────────────────────────────────────────────────────

describe("WP-3 waiting for approval", () => {
  const base = () => [plan(X), policy(X), pending(X)];

  it("N1 waiting for approval is never running", () => {
    const v = views(base());
    expect(v.lifecycle).toBe("waiting_for_approval");
    expect(v.status).toBe("waiting_for_approval");
    expect(v.exec.lifecycle).toBe("waiting_for_approval");
    expect(v.phase).toBe("review");
    expect(v.canvas.activeExecutionId).toBe(X);
  });

  it("N2 POLICY_DECISION auto_execute:true does not clear a pending gate", () => {
    const v = views(base());
    expect(v.status).not.toBe("running");
    expect(v.lifecycle).not.toBe("running");
    expect(v.phase).not.toBe("executing");
    expect(v.gate.state).toBe("pending");
  });

  it("N5 request without decision is pending with no identity", () => {
    const g = derivePlanApprovalGate(base(), X);
    expect(g).toEqual({ state: "pending", decisionRecorded: false, decisionSource: null, decisionSeq: null, approverIdentity: null });
  });
});

describe("WP-3 PLAN_CREATED approved_by is not approval", () => {
  it.each(["auto", "human"])("N3 approved_by:%s with no gate event", (by) => {
    const events = [plan(X, { approved_by: by })];
    const g = derivePlanApprovalGate(events, X);
    expect(g.decisionRecorded).toBe(false);
    expect(["not_observed", "pending"]).toContain(g.state);
    expect(g.state).not.toBe("approved");
    expect(g.approverIdentity).toBeNull();
    expect(deriveExecutionLifecycle(events, X)).toBe("planning");
    expect(canvasOf(events).exec.status).toBe("not_started");
  });
});

describe("WP-3 approver identity", () => {
  const withAttr = (attribution: unknown) =>
    derivePlanApprovalGate([plan(X), pending(X), decision(X, "approved", { attribution })], X);

  it("N4/P1 dashboard shared credential does not establish an approver", () => {
    const g = derivePlanApprovalGate([plan(X), pending(X), decision(X, "approved")], X);
    expect(g.decisionRecorded).toBe(true);
    expect(g.state).toBe("approved");
    expect(g.approverIdentity).toBe("not_established");
    expect(g.decisionSource).toBe("dashboard");
  });

  it("N10 missing / malformed attribution is not_recorded", () => {
    const noAttr = decision(X, "approved");
    delete (noAttr as Record<string, unknown>)["attribution"];
    expect(derivePlanApprovalGate([plan(X), pending(X), noAttr], X).approverIdentity).toBe("not_recorded");
    expect(withAttr({ version: 1, decided_by: { actor_kind: "human_verified" } }).approverIdentity).toBe("not_recorded");
    expect(withAttr("alice").approverIdentity).toBe("not_recorded");
    expect(withAttr({ version: 1 }).approverIdentity).toBe("not_recorded");
  });

  it("N10 human_asserted is self_asserted_unverified, never verified", () => {
    const g = withAttr({ version: 1, decided_by: humanAssertedAttribution("alice", { operatorId: "alice" }) });
    expect(g.approverIdentity).toBe("self_asserted_unverified");
    expect(JSON.stringify(g)).not.toMatch(/verified_human|"verified"/);
  });

  it("P2 automation attribution maps to automation; no projection yields verified", () => {
    const variants: unknown[] = [
      { version: 1, decided_by: automationAttribution("orchestration-runtime") },
      { version: 1, decided_by: humanAssertedAttribution("bob") },
      { version: 1, decided_by: dashboardAttribution() },
      { version: 1, decided_by: terminalAttribution() },
      undefined,
    ];
    const seen: string[] = [];
    for (const a of variants) {
      const g = withAttr(a);
      seen.push(String(g.approverIdentity));
      const all = JSON.stringify({ g, v: views([plan(X), pending(X), decision(X, "approved", { attribution: a })]).exec });
      expect(all).not.toMatch(/verified_human|"verified"|human_verified/);
    }
    expect(seen).toEqual(["automation", "self_asserted_unverified", "not_established", "not_established", "not_recorded"]);
  });

  // EXT-02 (external review): before R4 this expected "approved" with identity
  // "not_recorded". Two separately recorded decision rows fail closed.
  it("N10 duplicate decisions disagreeing on who decided fail closed", () => {
    const g = derivePlanApprovalGate([
      plan(X), pending(X),
      decision(X, "approved"),
      decision(X, "approved", { attribution: { version: 1, decided_by: humanAssertedAttribution("eve") } }),
    ], X);
    expect(g.state).toBe("conflicting");
    expect(g.decisionRecorded).toBe(false);
    expect(g.approverIdentity).toBeNull();
  });
});

describe("WP-3 rejection, cancellation, terminal stickiness", () => {
  it.each([true, false])("N6 rejection before execution (ABORTED=%s)", (withAbort) => {
    const events = [plan(X), pending(X), decision(X, "rejected"), ...(withAbort ? [aborted(X)] : [])];
    const v = views(events);
    expect(v.gate.state).toBe("rejected");
    expect(v.lifecycle).toBe("rejected");
    expect(v.status).toBe("aborted");
    expect(v.phase).toBe("aborted");
    expect(v.canvas.activeExecutionId).toBeUndefined();
  });

  it("N7 human cancellation is cancelled; non-human ABORTED after start is failed", () => {
    const human = [plan(X), pending(X), decision(X, "approved"), started(X), nodeStart(X),
      ev(X, "ABORTED", { reason: "stopped", human_cancelled: true })];
    const hv = views(human);
    expect(hv.lifecycle).toBe("cancelled");
    expect(hv.status).toBe("aborted");
    expect(hv.phase).toBe("aborted");

    const sys = [plan(X), pending(X), decision(X, "approved"), started(X), nodeStart(X),
      ev(X, "ABORTED", { reason: "node crashed" })];
    const sv = views(sys);
    expect(sv.lifecycle).toBe("failed");
    expect(sv.status).toBe("aborted");
  });

  it("N8 stale events after ABORTED stay terminal", () => {
    const events = [plan(X), pending(X), decision(X, "approved"), started(X), nodeStart(X),
      ev(X, "ABORTED", { reason: "node crashed" }), started(X), nodeStart(X, "n2")];
    const v = views(events);
    expect(v.lifecycle).toBe("failed");
    expect(v.status).toBe("aborted");
    expect(v.status).not.toBe("running");
    expect(v.phase).toBe("aborted");
    expect(v.canvas.activeExecutionId).toBeUndefined();
  });

  it("N8 stale NODE_STARTED after rejection without ABORTED is unknown, not running", () => {
    const events = [plan(X), pending(X), decision(X, "rejected"), nodeStart(X)];
    const v = views(events);
    expect(v.lifecycle).toBe("unknown");
    expect(v.status).not.toBe("running");
    expect(v.status).not.toBe("completed");
    expect(v.phase).not.toBe("executing");
  });
});

describe("WP-3 cross-execution evidence isolation", () => {
  it("N9 another execution's approval does not approve this one", () => {
    const A = "exec-A";
    const B = "exec-B";
    const ev2 = [
      plan(A, { plan_hash: "hA" }), pending(A, { decision_id: "dA", plan_hash: "hA" }),
      plan(B), pending(B), decision(B, "approved"), started(B), nodeStart(B),
    ];
    const { canvas, exec } = canvasOf(ev2, A);
    expect(exec.status).toBe("waiting_for_approval");
    expect(canvas.executions.find(e => e.executionId === B)!.status).toBe("running");
    expect(derivePlanApprovalGate(ev2, A).state).toBe("pending");
    expect(deriveExecutionLifecycle(ev2, A)).toBe("waiting_for_approval");
    expect(buildDashboardState(ev2.filter(e => e.execution_id === A)).phase).toBe("review");
  });
});

describe("WP-3 conflicting and unbound evidence", () => {
  it("N11 conflicting decisions project unknown, never running/completed", () => {
    const events = [plan(X), pending(X), decision(X, "approved"), decision(X, "rejected"), started(X), nodeStart(X)];
    const v = views(events);
    expect(v.gate.state).toBe("conflicting");
    expect(v.gate.decisionRecorded).toBe(false);
    expect(v.lifecycle).toBe("unknown");
    expect(v.status).toBe("unknown");
    expect(v.phase).toBe("unknown");
  });

  it("N11 conflicting + completion is still unknown", () => {
    const v = views([plan(X), pending(X), decision(X, "approved"), decision(X, "rejected"), started(X), completed(X)]);
    expect(v.lifecycle).toBe("unknown");
    expect(v.status).not.toBe("completed");
  });

  it.each([
    ["decision_id differs", { decision_id: "other" }],
    ["plan_hash differs from request", { plan_hash: "other-hash" }],
  ])("N13 unbound approval (%s) even with execution + completion", (_n, override) => {
    const events = [plan(X), pending(X), decision(X, "approved", override), started(X), nodeStart(X), nodeDone(X), completed(X)];
    const v = views(events);
    expect(v.gate.state).toBe("unbound");
    expect(v.gate.decisionRecorded).toBe(false);
    expect(v.lifecycle).toBe("unknown");
    expect(v.status).not.toBe("completed");
    expect(v.status).toBe("unknown");
    expect(v.exec.badge).toBe("");
    expect(v.phase).toBe("unknown");
  });

  it("N13 pending whose plan_hash differs from PLAN_CREATED is unbound", () => {
    const events = [plan(X), pending(X, { plan_hash: "different" }), started(X)];
    expect(derivePlanApprovalGate(events, X).state).toBe("unbound");
    expect(deriveExecutionLifecycle(events, X)).toBe("unknown");
  });
});

describe("WP-3 approved but not started", () => {
  it("N12 decision recorded, nothing executed", () => {
    const v = views([plan(X), pending(X), decision(X, "approved")]);
    expect(v.lifecycle).toBe("approved_not_started");
    expect(v.status).toBe("not_started");
    expect(v.phase).toBe("approved");
    expect(v.phase).not.toBe("executing");
  });
});

describe("WP-3 historical / ambiguous logs", () => {
  it("N14 legacy log without gate events completes", () => {
    const events = [plan(X, { plan_hash: undefined }), nodeStart(X), nodeDone(X), completed(X)];
    const v = views(events);
    expect(v.gate.state).toBe("not_observed");
    expect(v.lifecycle).toBe("completed");
    expect(v.status).toBe("completed");
    expect(v.phase).toBe("complete");
  });

  it("N14 legacy SCHEDULE_DECISION approved autoExecute without pending or hashes", () => {
    const events = [
      plan(X, { plan_hash: undefined }),
      // R4A-01: the legacy policy shape is discriminated by method "auto".
      ev(X, "SCHEDULE_DECISION", { gate: "plan_approval", outcome: "approved", method: "auto", reason: "autoExecute" }),
    ];
    const g = derivePlanApprovalGate(events, X);
    expect(g.state).toBe("approved");
    expect(g.decisionRecorded).toBe(true);
    expect(g.approverIdentity).toBe("automation");
    expect(deriveExecutionLifecycle(events, X)).toBe("approved_not_started");
  });

  it("N14 pending gate + EXECUTION_COMPLETED without decision is unknown", () => {
    const v = views([plan(X), pending(X), completed(X)]);
    expect(v.lifecycle).toBe("unknown");
    expect(v.status).not.toBe("completed");
    expect(v.status).toBe("unknown");
    expect(v.phase).toBe("unknown");
  });
});

describe("WP-3 happy path and SSE", () => {
  const upToApproved = () => [plan(X), policy(X), pending(X), decision(X, "approved")];

  it("P3 approved -> started -> node running", () => {
    const events = [...upToApproved(), started(X), nodeStart(X)];
    const v = views(events);
    expect(v.gate.state).toBe("approved");
    expect(v.lifecycle).toBe("running");
    expect(v.status).toBe("running");
    expect(v.phase).toBe("executing");
    expect(v.canvas.activeExecutionId).toBe(X);
  });

  it("P3 SSE emits a phase message with lifecycle running on EXECUTION_STARTED", () => {
    const before = upToApproved();
    const startEv = started(X);
    const prev = buildDashboardState(before);
    const next = buildDashboardState([...before, startEv]);
    expect(prev.phase).toBe("approved");
    expect(prev.lifecycle).toBe("approved_not_started");
    const msgs = toSseMessages(startEv, prev, next);
    const phase = msgs.find(m => m.type === "phase");
    expect(phase).toMatchObject({ type: "phase", phase: "executing", lifecycle: "running" });
  });

  it("P3 SSE emits nothing phase-related when neither changes", () => {
    const events = [...upToApproved(), started(X)];
    const prev = buildDashboardState(events);
    const e2 = nodeStart(X);
    const next = buildDashboardState([...events, e2]);
    expect(toSseMessages(e2, prev, next).some(m => m.type === "phase")).toBe(false);
  });

  it("P4 full completion", () => {
    const events = [...upToApproved(), started(X), nodeStart(X), nodeDone(X), nodeStart(X, "n2"), nodeDone(X, "n2"), completed(X)];
    const v = views(events);
    expect(v.lifecycle).toBe("completed");
    expect(v.status).toBe("completed");
    expect(v.phase).toBe("complete");
    expect(v.canvas.activeExecutionId).toBeUndefined();
  });
});

describe("WP-3 P10 legacy compatibility", () => {
  it("running on NODE_STARTED without any gate", () => {
    const v = views([plan(X), nodeStart(X)]);
    expect(v.lifecycle).toBe("running");
    expect(v.status).toBe("running");
  });

  it("failed node with nothing in flight is failed", () => {
    const v = views([plan(X), nodeStart(X), nodeFail(X)]);
    expect(v.lifecycle).toBe("failed");
    expect(v.status).toBe("failed");
  });

  it("retry (failed then completed) is not failed", () => {
    const events = [plan(X), nodeStart(X), nodeFail(X), nodeStart(X), nodeDone(X)];
    expect(deriveExecutionLifecycle(events, X)).not.toBe("failed");
    expect(deriveExecutionLifecycle(events, X)).toBe("running");
  });
});

describe("WP-3 purity", () => {
  it("projections do not mutate their input", () => {
    const events = [plan(X), policy(X), pending(X), decision(X, "approved"), started(X), nodeStart(X), nodeFail(X), aborted(X)];
    const snap = structuredClone(events);
    derivePlanApprovalGate(events, X);
    deriveExecutionLifecycle(events, X);
    deriveExecutionLifecycle(events);
    buildCanvasState(events, "proj");
    buildDashboardState(events);
    expect(events).toEqual(snap);
  });
});

// ── Corrective round 1 (internal review R1-01, R1-03, R1-04) ─────────────────

const HTML = readFileSync(join(process.cwd(), "bin/dashboard.html"), "utf8");
function htmlFn(name: string): string {
  const i = HTML.indexOf(`function ${name}(`);
  if (i < 0) throw new Error(`missing ${name}`);
  let depth = 0;
  for (let k = HTML.indexOf("{", i); k < HTML.length; k++) {
    if (HTML[k] === "{") depth++;
    else if (HTML[k] === "}" && --depth === 0) return HTML.slice(i, k + 1);
  }
  throw new Error(`unterminated ${name}`);
}
const cancelReq = (x: string) => ev(x, "CANCELLATION_REQUESTED", {
  cancellation_contract: "aegis.cancellation.v1", source: "dashboard", cancel_request_id: "c1", settle_deadline_ms: 1000,
});
const cancelSettled = (x: string, outcome: "confirmed" | "unconfirmed") => ev(x, "CANCELLATION_SETTLED", {
  cancellation_contract: "aegis.cancellation.v1", termination_scope: "direct_owned_children",
  cancel_request_id: "c1", evidence_digest: "x", outcome,
});

describe("WP-3 R1 — cancellation while waiting is never an approval prompt", () => {
  const attention = (events: AuditEvent[]) => {
    const det = buildDashboardState(events, { executionId: X });
    const sum = buildCanvasState(events, "p").executions[0]!;
    // R4-E01: runAttention consults the run's own admission-refusal evidence.
    const admissionLayers = HTML.match(/const ADMISSION_LAYERS = [^\n]+/)![0];
    const src = [htmlFn("reality"), htmlFn("specPhase"), htmlFn("runFacts"), htmlFn("evidenceOf"), admissionLayers,
      htmlFn("isExecuting"), htmlFn("admissionRefusal"), htmlFn("runAttention"), "return runAttention;"].join("\n");
    const runAttention = new Function("app", src)({ eventsFor: { [X]: events }, governance: null }) as
      (s: unknown, d: unknown) => { head: string } | null;
    return { det, sum, att: runAttention(sum, det) };
  };

  it("R1-01 cancellation requested while waiting → cancelling, not awaiting approval", () => {
    const r = attention([plan(X), pending(X), cancelReq(X)]);
    expect(r.det.lifecycle).toBe("cancelling");
    expect(r.sum.status).not.toBe("waiting_for_approval");
    expect(r.att?.head).toBe("Cancellation pending");
  });

  it("R1-01 unconfirmed cancellation while waiting → cancellation_unconfirmed", () => {
    const r = attention([plan(X), pending(X), cancelReq(X), cancelSettled(X, "unconfirmed")]);
    expect(r.det.lifecycle).toBe("cancellation_unconfirmed");
    expect(r.att?.head).toBe("Cancellation unconfirmed");
  });

  it("R1-01 confirmed cancellation without ABORTED → aborted phase, cancelled lifecycle", () => {
    const r = attention([plan(X), pending(X), cancelReq(X), cancelSettled(X, "confirmed")]);
    expect(r.det.lifecycle).toBe("cancelled");
    expect(r.det.phase).toBe("aborted");
    expect(r.sum.status).toBe("aborted");
  });
});

describe("WP-3 R1 — decision binding and attribution precedence", () => {
  it("R1-03 a decision omitting an id the request named is unbound", () => {
    expect(derivePlanApprovalGate([plan(X), pending(X), decision(X, "approved", { plan_hash: undefined })], X).state)
      .toBe("unbound");
    expect(derivePlanApprovalGate([plan(X), pending(X), decision(X, "approved", { decision_id: undefined })], X).state)
      .toBe("unbound");
    expect(derivePlanApprovalGate([plan(X), pending(X, { decision_id: undefined }), decision(X, "approved")], X).state)
      .toBe("unbound");
    expect(deriveExecutionLifecycle([plan(X), pending(X), decision(X, "approved", { decision_id: undefined }), started(X)], X))
      .toBe("unknown");
  });

  it("R1-04 recorded attribution wins over a policy reason", () => {
    const g = derivePlanApprovalGate([plan(X), pending(X), decision(X, "approved", { reason: "autoExecute" })], X);
    expect(g.approverIdentity).toBe("not_established");
  });
});

// ── Continuation: UI-1 (no "Running" without execution) / UI-2 (no approval wording without a request) ──

describe("WP-3 continuation — UI-1/UI-2", () => {
  const NAMES = ["reality", "specPhase", "runFacts", "evidenceOf", "isPrePlan", "isExecuting", "runLiveness", "leadMode",
    "runAttention", "runHeader", "leadSupervise", "rightNowPanel", "runRow"];
  // Everything not extracted is a stub returning "" (narrow harness: only the wording logic is real).
  const STUBS: Record<string, unknown> = {
    esc: (v: unknown) => String(v ?? ""), st: (_g: string, w: string) => `[${w}]`,
    stagesOf: () => [], stagesFromPlan: () => [], planTasks: () => [], custodyOf: () => "idle",
    runEvidence: () => ({ kind: "none", label: "-" }), standingOf: () => ({}), runStanding: () => ({}),
    openSubjectMode: () => "", freshness: () => ({ key: "x", word: "", tone: "idle" }),
    runGoal: () => "", targetDirectoryLine: () => "", trustCaveat: () => "", trustFact: () => "",
    fact: (k: string) => `<${k}>`, freshnessPill: () => "", riskMeter: () => "",
    fmtDur: (v: number) => `${v}ms`, spendRows: () => "", evSeg: () => "", taskState: () => ({ g: "" }),
    tierChip: () => "", hhmm: () => "", fmtInt: String, svg: () => "", runSpine: () => "", stageList: () => "",
    riskChip: () => "", costCoverageText: () => "", costRowLabel: () => "", fmtAgo: () => "",
    taskPlanned: () => ({}), nameOf: (id: string) => id,
  };
  function api(events: AuditEvent[], governance: unknown = null) {
    const app = { eventsFor: { [X]: events }, governance, planFor: null, plan: null, runId: X, events };
    const G: Record<string, unknown> = { ...STUBS, app };
    const real = NAMES.map(htmlFn).join("\n");
    const proxy = new Proxy(G, {
      has: (_t, k) => typeof k === "string" && !["undefined", "Date", "String", "Array", "Object", "Number", "Math", "JSON", "Set", "Map", "RegExp"].includes(k)
        && !(k in G && false),
      get: (t, k) => (typeof k === "string" && k in t ? t[k] : () => ""),
    });
    const fn = new Function("__G", `with(__G){ ${real}
      return { leadMode, runAttention, runLiveness, runHeader, leadSupervise, rightNowPanel, runRow, reality }; }`);
    const A = fn(proxy);
    const det = buildDashboardState(events, { executionId: X });
    const sum = buildCanvasState(events, "p").executions[0]!;
    return {
      det, sum, A,
      mode: A.leadMode(det) as string,
      att: A.runAttention(sum, det) as { head: string } | null,
      live: A.runLiveness(det) as string,
      header: A.runHeader(det, A.leadMode(det), A.reality(det)) as string,
      supervise: A.leadSupervise(det, A.reality(det)) as string,
      right: A.rightNowPanel(det) as string,
      row: A.runRow({ s: sum, d: det, a: A.runAttention(sum, det) }) as string,
    };
  }
  const cancelVisible = { controls: { cancel: { visible: true, enabled: true, reason: "Cancel the running execution" } }, state: "none" };

  const planning = () => api([plan(X), policy(X)], cancelVisible);
  it("UI-2 planning without an approval request shows no approval wording", () => {
    const r = planning();
    expect(r.det.lifecycle).toBe("planning");
    expect(r.att).toBeNull();
    expect(r.mode).not.toBe("authorise");
    expect(r.mode).toBe("supervise");
    expect(r.live).toBe("planning");
    expect(r.header).toContain("Plan created — approval not yet requested");
    expect(r.header).not.toMatch(/Awaiting terminal approval|Working/);
    expect(r.row).toContain("Plan created — approval not yet requested");
    expect(r.row).not.toMatch(/Awaiting terminal approval|Working/);
  });

  it("UI-2 waiting for approval keeps approval wording (positive control)", () => {
    const r = api([plan(X), policy(X), pending(X)]);
    expect(r.det.lifecycle).toBe("waiting_for_approval");
    expect(r.att?.head).toBe("Awaiting terminal approval");
    expect(r.mode).toBe("authorise");
    expect(r.header).toContain("Awaiting terminal approval");
    expect(r.row).toContain("Awaiting terminal approval");
  });

  it("UI-1 approved but not started never says running", () => {
    const r = api([plan(X), policy(X), pending(X), decision(X, "approved")], cancelVisible);
    expect(r.det.lifecycle).toBe("approved_not_started");
    expect(r.mode).toBe("supervise");
    const all = [r.header, r.supervise, r.right, r.row].join("\n");
    expect(all).not.toMatch(/Running|running for|running|Working/);
    expect(r.supervise).toContain("Approval recorded — not yet executing");
    expect(r.right).toContain("not executing");
  });

  it("UI-1 unknown state never says running", () => {
    const r = api([plan(X), policy(X), pending(X), started(X)], cancelVisible);
    expect(r.det.phase).toBe("unknown");
    const all = [r.header, r.supervise, r.right, r.row].join("\n");
    expect(all).not.toMatch(/Running|running for|running|Working/);
    expect(r.supervise).toContain("State unknown");
    expect(r.right).toContain("state unknown");
  });

  it("UI-1 planning with a cancel control never says running", () => {
    const r = planning();
    const all = [r.supervise, r.right].join("\n");
    expect(all).not.toMatch(/Running|running for|running/);
    expect(r.supervise).toContain("Cancellation available");
  });

  it("UI-1 actually running keeps Running wording (positive control)", () => {
    const r = api([plan(X), policy(X), pending(X), decision(X, "approved"), started(X), nodeStart(X)], cancelVisible);
    expect(r.det.lifecycle).toBe("running");
    expect(r.supervise).toContain("Running");
    expect(r.supervise).toContain("Cancel the running execution");
    expect(r.right).toContain("running for");
    expect(r.header).toContain("Working");
  });
});
