/**
 * FINAL TRUTH CORRECTIVE — P1-B, P2-1, P2-2, P2-3 state/presentation truth.
 *
 * These lift the REAL shipped functions out of `bin/dashboard.html` and run
 * them against projections built by `buildDashboardState` over real audit
 * events. Nothing is asserted on source text.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { buildDashboardState } from "./dashboard-state.js";
import type { AuditEvent } from "./audit-log.js";

const HTML = readFileSync(new URL("../bin/dashboard.html", import.meta.url), "utf8");

function fnSource(name: string): string {
  const start = HTML.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found in dashboard.html`);
  const end = HTML.indexOf("\n}\n", start);
  if (end < 0) throw new Error(`could not find the end of ${name}`);
  return HTML.slice(start, end + 2);
}
function constLineSource(name: string): string {
  const start = HTML.indexOf(`const ${name} =`);
  if (start < 0) throw new Error(`const ${name} not found in dashboard.html`);
  return HTML.slice(start, HTML.indexOf(";\n", start) + 1);
}

const ev = (event: string, seq: number, extra: Record<string, unknown> = {}): AuditEvent => ({
  ts: new Date(1770000000000 + seq * 1000).toISOString(),
  event, execution_id: "exec_truth_0001", seq, ...extra,
} as unknown as AuditEvent);

// ─── harnesses ───────────────────────────────────────────────────────────────

interface ModeHarness {
  leadMode: (st: unknown) => string;
  isPrePlan: (st: unknown) => boolean;
  runLiveness: (st: unknown) => string;
  runIsLive: (st: unknown) => boolean;
  reality: (st: unknown) => { acting: unknown[]; running: unknown[]; paused: unknown[] };
}
function modeHarness(): ModeHarness {
  const src = [
    fnSource("reality"),
    fnSource("isPrePlan"),
    // WP-3 R5 (R4-E01): leadMode/runLiveness/runAttention consult the admission-refusal helper.
    fnSource("isExecuting"), fnSource("admissionRefusal"), (HTML.match(/const ADMISSION_LAYERS = [^\n]+/) || [""])[0],
    fnSource("leadMode"),
    fnSource("runLiveness"),
    fnSource("runIsLive"),
    "return { leadMode, isPrePlan, runLiveness, runIsLive, reality };",
  ].join("\n");
  return new Function(src)() as ModeHarness;
}

interface FailHarness { failureSummary: (raw: unknown) => string; }
function failHarness(): FailHarness {
  const src = [
    constLineSource("FAILURE_MESSAGE_FIELDS"),
    constLineSource("FAILURE_SUMMARY_MAX"),
    fnSource("failureSummary"),
    fnSource("pickFailureMessage"),
    "return { failureSummary };",
  ].join("\n");
  return new Function(src)() as FailHarness;
}

interface HeroHarness {
  app: { eventsFor: Record<string, unknown[]> };
  runAttention: (sum: unknown, det: unknown) => { kind: string; head: string } | null;
  overviewTriage: (items: unknown[]) => {
    approvals: unknown[]; reviews: unknown[]; recent: unknown[]; hero: string;
  };
}
function heroHarness(): HeroHarness {
  const src = [
    "const app = { eventsFor: {} };",
    fnSource("reality"),
    constLineSource("LAYERS"),
    fnSource("evidenceOf"),
    fnSource("runFacts"),
    fnSource("specPhase"),
    // WP-3 R5 (R4-E01): leadMode/runLiveness/runAttention consult the admission-refusal helper.
    fnSource("isExecuting"), fnSource("admissionRefusal"), (HTML.match(/const ADMISSION_LAYERS = [^\n]+/) || [""])[0],
    fnSource("runAttention"),
    constLineSource("isSettled"),
    fnSource("attentionBucket"),
    fnSource("overviewTriage"),
    "return { app, runAttention, overviewTriage };",
  ].join("\n");
  return new Function(src)() as HeroHarness;
}

// ─── real projections ────────────────────────────────────────────────────────

/** A run still being clarified: SPEC_* only, no PLAN_CREATED, zero tasks. */
function clarifyingRun() {
  return buildDashboardState([
    ev("SPEC_STARTED", 1, { goal: "Make the checkout faster", trigger_score: 0.82,
      trigger_reason: "The goal names no measurable target, surface or acceptance condition." }),
    ev("SPEC_QUESTION", 2, { round: 1, questions: ["Which checkout surface is in scope?"] }),
    ev("SPEC_REFINED", 3, { round: 1, refined_goal: "Reduce p95 TTFPA on the embedded SDK below 1.5s", open_questions: 1 }),
    ev("SPEC_QUESTION", 4, { round: 2, questions: ["Must the public API stay byte-compatible?"] }),
  ], { executionId: "exec_truth_0001" });
}

/** A genuine approval gate: a real plan exists and awaits a decision. */
function awaitingApprovalRun() {
  return buildDashboardState([
    ev("PLAN_CREATED", 1, { goal: "Split the settlement table", risk_level: "L4", node_count: 3, nodes: ["n1","n2","n3"], approved_by: "human" }),
    ev("POLICY_DECISION", 2, { risk_level: "L4", auto_execute: false, require_execution_approval: true,
      rationale: "n3 performs an irreversible production write." }),
    ev("SCHEDULE_DECISION", 3, { gate: "plan_approval", outcome: "pending", reason: "requireExecutionApproval" }),
  ], { executionId: "exec_truth_0001" });
}

/** A skip-spec run with a real plan waiting for terminal approval. */
function skippedSpecAwaitingApprovalRun() {
  return buildDashboardState([
    ev("SPEC_SKIPPED", 1, { reason: "RunConfig.skipSpec", goal: "Ship the thing" }),
    ev("PLAN_CREATED", 2, { goal: "Ship the thing", risk_level: "L2", node_count: 2, nodes: ["n1", "n2"], approved_by: "human" }),
    ev("POLICY_DECISION", 3, { risk_level: "L2", auto_execute: false, require_execution_approval: true,
      rationale: "The plan requires terminal approval." }),
    ev("SCHEDULE_DECISION", 4, { gate: "plan_approval", outcome: "pending", reason: "requireExecutionApproval" }),
  ], { executionId: "exec_truth_0001" });
}

/**
 * A run whose history holds an unenforced dashboard NODE_PAUSED request.
 * The runtime never paused the node, so the projection must not either
 * (ADR-007 G0).
 */
function pausedRun() {
  return buildDashboardState([
    ev("PLAN_CREATED", 1, { goal: "Assemble dispute evidence", risk_level: "L4", node_count: 2, nodes: ["n1","n2"], approved_by: "auto" }),
    ev("EXECUTION_STARTED", 2, {}),
    ev("NODE_STARTED", 3, { node_id: "n1", node_name: "Assemble", node_type: "code", model: "claude-opus-5" }),
    ev("NODE_PAUSED", 4, { node_id: "n1", source: "dashboard" }),
  ], { executionId: "exec_truth_0001" });
}

/** A run with completed work, a failure, and blocked downstream. */
function incidentRun() {
  return buildDashboardState([
    ev("PLAN_CREATED", 1, { goal: "Fix the rounding error", risk_level: "L3", node_count: 3, nodes: ["n1","n2","n3"], approved_by: "auto" }),
    ev("EXECUTION_STARTED", 2, {}),
    ev("NODE_STARTED", 3, { node_id: "n1", node_name: "Pin it", node_type: "research", model: "m" }),
    ev("NODE_COMPLETED", 4, { node_id: "n1", node_name: "Pin it", status: "success", tokens_used: 10 }),
    ev("NODE_STARTED", 5, { node_id: "n2", node_name: "Rebuild", node_type: "code", model: "m" }),
    ev("NODE_COMPLETED", 6, { node_id: "n2", node_name: "Rebuild", status: "success", tokens_used: 10 }),
    ev("NODE_STARTED", 7, { node_id: "n3", node_name: "Publish", node_type: "deploy", model: "m" }),
    ev("NODE_FAILED", 8, { node_id: "n3", node_name: "Publish", error: "timeout" }),
  ], { executionId: "exec_truth_0001" });
}

/** A completed run whose audit evidence contains a review finding. */
function completedReviewRun() {
  return buildDashboardState([
    ev("PLAN_CREATED", 1, { goal: "Review the release notes", risk_level: "L2", node_count: 1, nodes: ["n1"], approved_by: "auto" }),
    ev("EXECUTION_STARTED", 2, {}),
    ev("NODE_STARTED", 3, { node_id: "n1", node_name: "Draft notes", node_type: "docs", model: "m" }),
    ev("NODE_COMPLETED", 4, { node_id: "n1", node_name: "Draft notes", status: "success", tokens_used: 10 }),
    ev("AUDIT_FAIL", 5, { node_id: "n1", audit_layer: "static", checks_failed: ["no_errors"],
      reason: "The output contains an unresolved issue.", remediation_action: "human_required" }),
    ev("EXECUTION_COMPLETED", 6, { total_tokens: 10, duration_seconds: 1, nodes_completed: 1, nodes_failed: 0 }),
  ], { executionId: "exec_truth_0001" });
}

function summaryFor(st: { executionId: string; plan: { goal: string; riskLevel: string; nodeCount: number } }, status: string) {
  return { executionId: st.executionId, status, goal: st.plan.goal, riskLevel: st.plan.riskLevel,
    nodeCount: st.plan.nodeCount };
}

describe("D0C-HERO — Home maps human attention to truthful wording", () => {
  it("keeps a genuine waiting_for_approval run in the terminal-approval bucket", () => {
    const h = heroHarness();
    const st = awaitingApprovalRun();
    h.app.eventsFor[st.executionId] = [];
    const sum = summaryFor(st, "waiting");
    const attention = h.runAttention(sum, st);
    expect(attention).toMatchObject({ kind: "hum", head: "Awaiting terminal approval" });

    const triage = h.overviewTriage([{ s: sum, d: st, a: attention }]);
    expect(triage.approvals).toHaveLength(1);
    expect(triage.reviews).toHaveLength(0);
    expect(triage.hero).toContain("awaiting terminal approval");
  });

  it("maps skip-spec waiting_for_approval to terminal approval, not clarification", () => {
    const h = heroHarness();
    const st = skippedSpecAwaitingApprovalRun();
    h.app.eventsFor[st.executionId] = [];
    const sum = summaryFor(st, "waiting");
    const attention = h.runAttention(sum, st);

    expect(attention).toMatchObject({ kind: "hum", head: "Awaiting terminal approval" });
    expect(attention).not.toMatchObject({ head: "Clarifying the objective", act: "Answer" });

    const triage = h.overviewTriage([{ s: sum, d: st, a: attention }]);
    expect(triage.approvals).toHaveLength(1);
    expect(triage.reviews).toHaveLength(0);
    expect(triage.hero).toContain("awaiting terminal approval");
  });

  it("keeps genuine active clarification on the clarification surface", () => {
    const h = heroHarness();
    const st = clarifyingRun();
    h.app.eventsFor[st.executionId] = [];
    const sum = summaryFor(st, "waiting");
    const attention = h.runAttention(sum, st);

    expect(attention).toMatchObject({ kind: "hum", head: "Clarifying the objective", act: "Answer" });
  });

  it("keeps a completed review finding settled while removing approval wording", () => {
    const h = heroHarness();
    const st = completedReviewRun();
    const sum = summaryFor(st, "completed");
    const attention = h.runAttention(sum, st);
    expect(attention).toMatchObject({ kind: "hum", head: "A review rejected output" });

    const triage = h.overviewTriage([{ s: sum, d: st, a: attention }]);
    expect(triage.approvals).toHaveLength(0);
    expect(triage.reviews).toHaveLength(1);
    expect(triage.recent).toHaveLength(1);
    expect(triage.hero).toBe("1 review needs attention");
    expect(triage.hero).not.toContain("awaiting terminal approval");
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe("CLARIFY-01 — clarification with zero tasks renders planning, never authorise", () => {
  it("a spec-refining run does not reach the approval surface", () => {
    const h = modeHarness();
    const st = clarifyingRun();
    expect(st.plan.nodeCount).toBe(0);            // zero tasks, as the reviewer saw
    expect(st.phase).toBe("review");              // and non-executing
    expect(st.spec?.confirmed).toBe(false);
    expect(h.leadMode(st)).toBe("clarify");
    expect(h.leadMode(st)).not.toBe("authorise");
  });

  it("a run with no plan at all is planning even without spec state", () => {
    const h = modeHarness();
    const bare = buildDashboardState([], { executionId: "exec_truth_0001" });
    expect(bare.plan.nodeCount).toBe(0);
    expect(h.isPrePlan(bare)).toBe(true);
    expect(h.leadMode(bare)).toBe("clarify");
  });

  it("its presentation state is planning — not held, not executing", () => {
    const h = modeHarness();
    expect(h.runLiveness(clarifyingRun())).toBe("planning");
    expect(h.runIsLive(clarifyingRun())).toBe(false);
  });

  it("clarification and approval are different modes for the same phase", () => {
    const h = modeHarness();
    expect(h.leadMode(clarifyingRun())).not.toBe(h.leadMode(awaitingApprovalRun()));
  });
});

describe("CLARIFY-02 — a real approval still renders authorise", () => {
  it("waiting_for_approval with a canonical plan is unchanged", () => {
    const h = modeHarness();
    const st = awaitingApprovalRun();
    expect(st.phase).toBe("review");
    expect(st.plan.nodeCount).toBe(3);
    expect(h.isPrePlan(st)).toBe(false);
    expect(h.leadMode(st)).toBe("authorise");
    expect(h.runLiveness(st)).toBe("held");
  });

  it("a confirmed spec followed by a real plan is an approval, not clarification", () => {
    const h = modeHarness();
    const st = buildDashboardState([
      ev("SPEC_STARTED", 1, { goal: "g", trigger_score: 0.9 }),
      ev("SPEC_CONFIRMED", 2, { spec_hash: "abc", spec: { scope: "x" } }),
      ev("PLAN_CREATED", 3, { goal: "g refined", risk_level: "L2", node_count: 2, nodes: ["n1","n2"], approved_by: "human" }),
      ev("SCHEDULE_DECISION", 4, { gate: "plan_approval", outcome: "pending", reason: "requireExecutionApproval" }),
    ], { executionId: "exec_truth_0001" });
    expect(st.spec?.confirmed).toBe(true);
    expect(h.leadMode(st)).toBe("authorise");
  });

  it("SPEC_SKIPPED is not an active clarification — that run can still be an approval", () => {
    // SPEC_SKIPPED also lands with confirmed:false, but it means refinement was
    // never engaged. Treating it as "still clarifying" would hide a real
    // approval gate; the existing EXECUTION-STATE-01 case covers exactly this
    // shape, and this pins the reason.
    const h = modeHarness();
    const st = buildDashboardState([
      ev("SPEC_SKIPPED", 1, { reason: "RunConfig.skipSpec" }),
      ev("PLAN_CREATED", 2, { goal: "Ship the thing", risk_level: "L2", node_count: 2, nodes: ["n1", "n2"], approved_by: "human" }),
      ev("POLICY_DECISION", 3, { risk_level: "L2", auto_execute: false, rationale: "two implement nodes at L2" }),
      ev("SCHEDULE_DECISION", 4, { gate: "plan_approval", outcome: "pending" }),
    ], { executionId: "exec_truth_0001" });
    expect(st.spec?.phase).toBe("skipped");
    expect(st.spec?.confirmed).toBe(false);
    expect(h.isPrePlan(st)).toBe(false);
    expect(h.leadMode(st)).toBe("authorise");
  });

  it("an executing run is still supervise, and a terminal run still settles", () => {
    const h = modeHarness();
    const running = buildDashboardState([
      ev("PLAN_CREATED", 1, { goal: "g", risk_level: "L2", node_count: 1, nodes: ["n1"], approved_by: "auto" }),
      ev("EXECUTION_STARTED", 2, {}),
      ev("NODE_STARTED", 3, { node_id: "n1", node_name: "One", node_type: "code", model: "m" }),
    ], { executionId: "exec_truth_0001" });
    expect(h.leadMode(running)).toBe("supervise");
    expect(h.runLiveness(running)).toBe("executing");
    expect(h.runIsLive(running)).toBe(true);
  });
});

describe("PAUSE-01 — an unenforced historical pause request never presents a node as held (ADR-007 G0)", () => {
  it("a historical NODE_PAUSED leaves the node acting", () => {
    const h = modeHarness();
    const r = h.reality(pausedRun());
    expect(r.running).toHaveLength(1);
    expect(r.paused).toHaveLength(0);
    expect(r.acting).toHaveLength(1);
  });

  it("its presentation state stays executing and live", () => {
    const h = modeHarness();
    expect(h.runLiveness(pausedRun())).toBe("executing");
    expect(h.runIsLive(pausedRun())).toBe(true);
  });

  it("a historical pause/resume pair changes nothing either", () => {
    const h = modeHarness();
    const resumed = buildDashboardState([
      ev("PLAN_CREATED", 1, { goal: "g", risk_level: "L2", node_count: 1, nodes: ["n1"], approved_by: "auto" }),
      ev("EXECUTION_STARTED", 2, {}),
      ev("NODE_STARTED", 3, { node_id: "n1", node_name: "One", node_type: "code", model: "m" }),
      ev("NODE_PAUSED", 4, { node_id: "n1", source: "dashboard" }),
      ev("NODE_RESUMED", 5, { node_id: "n1", source: "dashboard" }),
    ], { executionId: "exec_truth_0001" });
    expect(h.runLiveness(resumed)).toBe("executing");
    expect(h.runIsLive(resumed)).toBe(true);
  });

  it("terminal, aborted and stalled runs are each distinct and none is live", () => {
    const h = modeHarness();
    const done = buildDashboardState([
      ev("PLAN_CREATED", 1, { goal: "g", risk_level: "L1", node_count: 1, nodes: ["n1"], approved_by: "auto" }),
      ev("EXECUTION_STARTED", 2, {}),
      ev("NODE_STARTED", 3, { node_id: "n1", node_name: "One", node_type: "code", model: "m" }),
      ev("NODE_COMPLETED", 4, { node_id: "n1", node_name: "One", status: "success", tokens_used: 1 }),
      ev("EXECUTION_COMPLETED", 5, { total_tokens: 1, duration_seconds: 1, nodes_completed: 1, nodes_failed: 0 }),
    ], { executionId: "exec_truth_0001" });
    const aborted = buildDashboardState([
      ev("PLAN_CREATED", 1, { goal: "g", risk_level: "L1", node_count: 1, nodes: ["n1"], approved_by: "auto" }),
      ev("EXECUTION_STARTED", 2, {}),
      ev("NODE_STARTED", 3, { node_id: "n1", node_name: "One", node_type: "code", model: "m" }),
      ev("ABORTED", 4, { reason: "operator stopped it" }),
    ], { executionId: "exec_truth_0001" });

    const states = [h.runLiveness(done), h.runLiveness(aborted), h.runLiveness(incidentRun()),
                    h.runLiveness(awaitingApprovalRun()), h.runLiveness(clarifyingRun())];
    expect(states).toEqual(["settled", "stopped", "stalled", "held", "planning"]);
    expect(new Set(states).size).toBe(5);                       // all semantically distinct
    expect(states.some((x) => x === "executing")).toBe(false);   // none claims machine execution
    for (const st of [done, aborted, incidentRun(), awaitingApprovalRun(), clarifyingRun()]) {
      expect(h.runIsLive(st)).toBe(false);
    }
  });
});

describe("PAUSE-02 — the custody spine does not invent human custody from an unenforced pause (ADR-007 G0)", () => {
  it("a stage whose history holds NODE_PAUSED still reads act", () => {
    const src = [
      "const app = { runId:null, plan:null, planFor:null };",
      fnSource("reality"), constLineSource("LAYERS"), fnSource("evidenceOf"), fnSource("custodyOf"),
      "return { custodyOf };",
    ].join("\n");
    const h = new Function(src)() as { custodyOf: (st: unknown, ids: string[]) => string };
    expect(h.custodyOf(pausedRun(), ["n1"])).toBe("act");
  });
});

describe("INCIDENT-01 — completed count and recovery narrative cannot contradict", () => {
  it("the incident really does have completed work and a failure", () => {
    const h = modeHarness();
    const st = incidentRun();
    const r = h.reality(st) as unknown as { done: unknown[]; failed: unknown[] };
    expect(r.done).toHaveLength(2);
    expect(r.failed).toHaveLength(1);
    expect(h.leadMode(st)).toBe("incident");
  });

  it("the recovery copy is driven by completed work, not by checkpoint absence", () => {
    // impactPanel is a template function; render it with NO checkpoints and a
    // run that DID complete work, which is the exact contradiction reported.
    const src = [
      "const app = { checkpoints: [], checkpointSel: null, runId:'exec_truth_0001', plan:null, planFor:null };",
      "const esc = (s) => s == null ? '' : String(s);",
      "const svg = () => '';",
      "const fmtUsd = (v) => '$' + Number(v||0).toFixed(2);",
      "const hhmm = () => '00:00';",
      fnSource("reality"),
      fnSource("planTasks"),
      fnSource("taskPlanned"),
      fnSource("nameOf"),
      fnSource("ownWords"),
      fnSource("impactPanel"),
      "return { app, impactPanel };",
    ].join("\n");
    const h = new Function(src)() as { app: Record<string, unknown>; impactPanel: (s: unknown) => string };
    const html = h.impactPanel(incidentRun());

    expect(html).toContain("Completed before");
    expect(html).toMatch(/2 tasks completed before the failure/);
    expect(html).not.toMatch(/nothing completed before the failure/i);
    expect(html).toMatch(/no resumable checkpoint/i);          // resumability is still described
  });

  it("with nothing completed, the copy says so", () => {
    const src = [
      "const app = { checkpoints: [], checkpointSel: null, runId:'exec_truth_0001', plan:null, planFor:null };",
      "const esc = (s) => s == null ? '' : String(s);",
      "const svg = () => ''; const fmtUsd = (v) => '$0.00'; const hhmm = () => '00:00';",
      fnSource("reality"), fnSource("planTasks"), fnSource("taskPlanned"),
      fnSource("nameOf"), fnSource("ownWords"), fnSource("impactPanel"),
      "return { impactPanel };",
    ].join("\n");
    const h = new Function(src)() as { impactPanel: (s: unknown) => string };
    const immediateFailure = buildDashboardState([
      ev("PLAN_CREATED", 1, { goal: "g", risk_level: "L2", node_count: 1, nodes: ["n1"], approved_by: "auto" }),
      ev("EXECUTION_STARTED", 2, {}),
      ev("NODE_STARTED", 3, { node_id: "n1", node_name: "One", node_type: "code", model: "m" }),
      ev("NODE_FAILED", 4, { node_id: "n1", node_name: "One", error: "boom" }),
    ], { executionId: "exec_truth_0001" });
    const html = h.impactPanel(immediateFailure);
    expect(html).toMatch(/Nothing completed before the failure/i);
    expect(html).not.toMatch(/tasks? completed before the failure/);
  });
});

describe("INCIDENT-03 — the canonical checkpoint list is adopted when the request yields nothing", () => {
  it("a snapshot carrying checkpoints fills an empty list", () => {
    const src = [
      "const app = { runId:'exec_truth_0001', checkpoints: [] };",
      fnSource("adoptCheckpoints"),
      "return { app, adoptCheckpoints };",
    ].join("\n");
    const h = new Function(src)() as { app: { checkpoints: unknown[] }; adoptCheckpoints: (s: unknown) => void };
    const st = incidentRun();
    expect(st.checkpointList.length).toBeGreaterThan(0);   // the projection really has them
    h.adoptCheckpoints(st);
    expect(h.app.checkpoints).toHaveLength(st.checkpointList.length);
  });

  it("an already-populated list is never overwritten", () => {
    const src = [
      "const app = { runId:'exec_truth_0001', checkpoints: [{ checkpointId:'from-api' }] };",
      fnSource("adoptCheckpoints"),
      "return { app, adoptCheckpoints };",
    ].join("\n");
    const h = new Function(src)() as { app: { checkpoints: { checkpointId: string }[] }; adoptCheckpoints: (s: unknown) => void };
    h.adoptCheckpoints(incidentRun());
    expect(h.app.checkpoints).toHaveLength(1);
    expect(h.app.checkpoints[0]!.checkpointId).toBe("from-api");
  });
});

describe("INCIDENT-02 — a human summary leads; the raw payload stays as technical detail", () => {
  const h = failHarness();

  it("lifts the message out of a real provider JSON payload", () => {
    const providerError = JSON.stringify({
      type: "result", subtype: "error_during_execution", is_error: true,
      session_id: "0b3c2f8a-9d41-4f27-9f0e-3a1b6d5c7e88",
      uuid: "8f2c1d90-4b5a-4c6e-9a7b-2d3e4f5a6b7c",
      duration_ms: 18422, num_turns: 3,
      usage: { input_tokens: 18422, output_tokens: 501, cache_read_input_tokens: 14000,
               server_tool_use: { web_search_requests: 0 } },
      modelUsage: { "claude-sonnet-5": { inputTokens: 18422, costUSD: 0.1842 } },
      permission_denials: [],
      message: "Claude Code process exited with code 1 before producing output.",
    });
    const summary = h.failureSummary(providerError);
    expect(summary).toBe("Claude Code process exited with code 1 before producing output.");
    expect(summary).not.toContain("session_id");
    expect(summary).not.toContain("usage");
    expect(summary).not.toContain("0b3c2f8a");
    expect(summary.length).toBeLessThanOrEqual(240);
  });

  it("reads a nested error.message without inventing a classification", () => {
    expect(h.failureSummary(JSON.stringify({ ok: false, error: { code: 529, message: "Overloaded" } })))
      .toBe("Overloaded");
    // no taxonomy: the code is not turned into a category or severity
    expect(h.failureSummary(JSON.stringify({ error: { code: 529, message: "Overloaded" } })))
      .not.toMatch(/rate.?limit|overload(ed)? error|severity|category/i);
  });

  it("leaves a plain message untouched, so nothing is summarised that need not be", () => {
    const plain = "Snapshot rebuild aborted: statement timeout after 180s.";
    expect(h.failureSummary(plain)).toBe(plain);
  });

  it("bounds a long payload and never returns raw JSON as the lead", () => {
    const noMessage = JSON.stringify({ session_id: "x".repeat(400), usage: { input_tokens: 1 } });
    const out = h.failureSummary(noMessage);
    expect(out.length).toBeLessThanOrEqual(240);
    expect(out.endsWith("…")).toBe(true);
  });

  it("takes the first line of a multi-line non-JSON error", () => {
    expect(h.failureSummary("Fatal: could not connect\n  at foo()\n  at bar()"))
      .toBe("Fatal: could not connect");
  });

  it("the raw payload is still reachable — the summary differs from it", () => {
    const raw = JSON.stringify({ session_id: "abc", message: "Real cause here." });
    expect(h.failureSummary(raw)).toBe("Real cause here.");
    expect(h.failureSummary(raw)).not.toBe(raw);   // which is what triggers Technical detail
  });
});
