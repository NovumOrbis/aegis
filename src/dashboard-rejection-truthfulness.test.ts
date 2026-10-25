/**
 * C1-RJ1 — a plan rejected before execution is shown as exactly that.
 *
 * The C1-P1 real run: a real Plan Agent produced a five-node plan, a human
 * rejected it in the Dashboard, the runtime wrote SCHEDULE_DECISION(rejected)
 * and ABORTED, and nothing executed. The review companion still said "The work
 * completed, but the independent review never reached a verdict" and described
 * the never-run response-only tasks as "reviewed on the returned response".
 *
 * C1-RJ1-R2: the page cannot prove it holds every event of an execution (the
 * audit seq is global to the project log), so the fix never claims that no
 * task ran or was reviewed. A strictly bound human rejection is shown as
 * "Plan approval rejection recorded" with an explicit evidence limitation;
 * anything weaker or contradictory is "Not established".
 *
 * These lift the REAL shipped functions out of `bin/dashboard.html` and run
 * them over projections built by `buildDashboardState` from audit events.
 * `C1P1_EVENTS` is the path-free shape of the redacted C1-P1 evidence
 * (wp3c1-bounded-e2e-20261012T214026Z/reject1/audit-log.jsonl, sha256
 * 2ecc38fb759aec9dcfde9935bd045c2b059654c1e9a94dda1cb9cb30ad229f5f): event
 * names, seqs, gate, outcome, plan hash and decision id are kept verbatim.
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
function constObjSource(name: string): string {
  const start = HTML.indexOf(`const ${name} = {`);
  if (start < 0) throw new Error(`const ${name} not found in dashboard.html`);
  const end = HTML.indexOf("\n};", start);
  if (end < 0) throw new Error(`could not find the end of ${name}`);
  return HTML.slice(start, end + 3);
}
function constLineSource(name: string): string {
  const start = HTML.indexOf(`const ${name} =`);
  if (start < 0) throw new Error(`const ${name} not found in dashboard.html`);
  const end = HTML.indexOf(";\n", start);
  return HTML.slice(start, end + 1);
}

const EXEC = "exec_9ef3bfff0c99";
const PLAN_HASH = "f04869ce0e7a8db009d3caee3d91dcabf99436074b7e7d65d2f6e94078976eb8";
const DECISION = "9fc0d31594bcbc07c928593bfc982ce8ed53eaa6d8509a6ab9cdad3243a33f8d";
const GOAL = "Add a clamp(n, min, max) function to range.js and add tests covering lower bound, upper bound and values within the interval.";

type Raw = Record<string, unknown> & { event: string; seq: number };
const toEvents = (raw: Raw[], exec = EXEC): AuditEvent[] => raw.map(r => ({
  ts: new Date(1770000000000 + r.seq * 1000).toISOString(), execution_id: exec, ...r,
} as unknown as AuditEvent));

const C1P1_EVENTS: Raw[] = [
  { event: "INVOCATION_COVERAGE_ESTABLISHED", seq: 1, source: "terminal" },
  { event: "SPEC_SKIPPED", seq: 2, goal: GOAL, reason: "skip (score 35: creation verb, multi-component, no acceptance criteria, names a specific artifact)" },
  { event: "ROLE_INVOCATION_DECISION", seq: 3, role: "plan_agent" },
  { event: "INVOCATION_ADMITTED", seq: 4, role: "plan_agent" },
  { event: "INVOCATION_SETTLED", seq: 5, role: "plan_agent" },
  { event: "PLAN_CREATED", seq: 6, goal: GOAL, risk_level: "L2", node_count: 5, nodes: ["n1", "n2", "n3", "n4", "n5"], plan_hash: PLAN_HASH,
    node_types: { n1: "research", n2: "implement", n3: "implement", n4: "review", n5: "deliver" }, plan_version: 3,
    artifact_scope: { n2: ["range.js"], n3: ["range.test.js"] } },
  { event: "POLICY_DECISION", seq: 7, risk_level: "L2" },
  { event: "SCHEDULE_DECISION", seq: 8, gate: "plan_approval", outcome: "pending", method: "human", risk_level: "L2", plan_hash: PLAN_HASH, decision_id: DECISION, reason: "human_plan_approval_required" },
  { event: "SCHEDULE_DECISION", seq: 9, gate: "plan_approval", outcome: "rejected", method: "human", plan_hash: PLAN_HASH, decision_id: DECISION, source: "dashboard", risk_level: "L2" },
  { event: "ABORTED", seq: 10, reason: "plan approval rejected", plan_hash: PLAN_HASH, decision_id: DECISION, source: "dashboard", risk_level: "L2" },
];

/** The verification subject the real governance projection carried for this run. */
const C1P1_SUBJECT = {
  mode: "declared_artifacts_snapshot",
  nodes: [
    { nodeId: "n2", declaredPaths: ["range.js"], captureStatus: "not_recorded", files: [], verificationState: "UNVERIFIED", reasonCode: "artifact_subject_absent" },
    { nodeId: "n3", declaredPaths: ["range.test.js"], captureStatus: "not_recorded", files: [], verificationState: "UNVERIFIED", reasonCode: "artifact_subject_absent" },
  ],
  responseOnlyNodeIds: ["n1", "n4", "n5"],
};
const C1P1_STANDING = { executionId: EXEC, verificationState: "UNVERIFIED", reasonCode: "artifact_subject_absent", qualityScore: 0, badge: "" };

// The claims the defect made, none of which may appear for a run that never executed.
const FALSE_CLAIMS = [
  "No tasks were executed",
  "Plan rejected before execution",
  "The work completed",
  "reviewed on the returned response",
  "response only",
  "Recorded score",
  "did not conclude",
  "completed before it was stopped",
];

interface Harness {
  app: Record<string, unknown>;
  preExecutionEnd: (s: unknown, events: unknown, state?: unknown) => string | null;
  companionFor: (s: unknown, mode: string) => string;
  trustPanel: (s: unknown) => string;
  leadStopped: (s: unknown, r: unknown) => string;
  reality: (s: unknown) => unknown;
}
function harness(): Harness {
  const src = [
    "const app = { runs:[], runId:null, events:[], governance:null, sub:'lead', plan:null, planFor:null, selected:null };",
    "const esc = (s) => s == null ? '' : String(s).replace(/[&<>\"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));",
    "const svg = () => '';",
    "const fmtUsd = (v) => '$' + Number(v||0).toFixed(2);",
    "const fmtInt = (v) => String(v||0);",
    fnSource("planTasks"),
    fnSource("taskPlanned"),
    fnSource("nameOf"),
    constObjSource("REASON_TEXT"),
    constObjSource("ARTIFACT_REASON_TEXT"),
    constLineSource("HISTORICAL_SUBJECT_LIMITATION"),
    constLineSource("CHANGE_SET_GUIDANCE_HTML"),
    fnSource("openSubjectMode"),
    fnSource("verificationSubjectBlock"),
    // F5 A0: STANDING_MEANS was removed by C-RL-STANDING.
    fnSource("standingOf"),
    constLineSource("LAYERS"),
    fnSource("evidenceOf"),
    constObjSource("STANDING_TEXT"),
    fnSource("reality"),
    fnSource("taskState"),
    fnSource("record"),
    fnSource("ownWords"),
    constObjSource("SEAL_WORD"),
    fnSource("evSeg"),
    fnSource("runStanding"),
    fnSource("layerVerdict"),
    fnSource("plannedCompletion"),
    fnSource("trustPanel"),
    fnSource("preExecutionEnd"),
    fnSource("canonicalEvent"),
    fnSource("preExecutionPanel"),
    fnSource("leadStopped"),
    fnSource("companionFor"),
    "return { app, preExecutionEnd, companionFor, trustPanel, leadStopped, reality };",
  ].join("\n");
  return new Function(src)() as Harness;
}

/** Open the real rejected run as the page holds it after a full replay. */
function openRejected(h: Harness, raw: Raw[] = C1P1_EVENTS) {
  const events = toEvents(raw);
  const s = buildDashboardState(events, { executionId: EXEC });
  h.app.runId = EXEC;
  h.app.events = events;
  h.app.runs = [C1P1_STANDING];
  h.app.governance = { verificationSubject: C1P1_SUBJECT };
  return s;
}

function expectNoFalseClaims(html: string) {
  for (const claim of FALSE_CLAIMS) expect(html).not.toContain(claim);
}

// ─── 1. the real C1-P1 shape ───────────────────────────────────────────────

// WP-1A (F10): the limitation names the step "model review" — reviewer
// independence is not established, so the copy no longer asserts it.
const LIMITATION = "The available event evidence does not fully establish whether task execution or model review occurred.";

describe("C1-RJ1 · the real C1-P1 rejection: plan rejected, zero workers", () => {
  it("the projection is the one the page received: aborted, five planned tasks, no node state", () => {
    const s = buildDashboardState(toEvents(C1P1_EVENTS), { executionId: EXEC });
    expect(s.phase).toBe("aborted");
    expect(s.lastSeq).toBe(10);
    expect(Object.keys(s.nodes)).toHaveLength(0);
    expect(s.plan.nodeCount).toBe(5);
  });

  it("documents the defect: the unchanged review panel claimed reviewed work (completion claim removed by WP-1A)", () => {
    const h = harness();
    const s = openRejected(h);
    const old = h.trustPanel(s);
    // C1-RJ2: the generic panel no longer claims completion for an aborted run;
    // the response-only subject wording is why the RJ1 routing still matters.
    expect(old).not.toContain("The work completed");
    expect(old).toContain("This run was stopped. No task is recorded as completed.");
    expect(old).toContain("reviewed on the returned response");
  });

  it("is classified as a recorded rejection — never as proof that nothing ran", () => {
    const h = harness();
    const s = openRejected(h);
    expect(h.preExecutionEnd(s, h.app.events, "UNVERIFIED")).toBe("rejection_recorded");
  });

  it("the review companion states the recorded rejection and its evidence limit", () => {
    const h = harness();
    const s = openRejected(h);
    const html = h.companionFor(s, "stopped");
    expect(html).toContain("Plan approval rejection recorded");
    // WP-3 (F6): method "human" means a human decision was required, not that
    // a verified human made it. Before WP-3 this pinned "recorded a human rejection".
    expect(html).toContain("recorded a rejection decision for this plan (approver identity not established)");
    expect(html).not.toContain("human rejection");
    expect(html).toContain(LIMITATION);
    expect(html).toContain("SCHEDULE_DECISION · seq 9 → ABORTED · seq 10");
    expectNoFalseClaims(html);
    // n2/n3 are not described as reviewed-but-missing-evidence tasks
    expect(html).not.toContain("range.test.js");
    expect(html).not.toMatch(/n2 ·|n3 ·/);
  });

  it("keeps the recorded verification fields readable, labelled as recorded values", () => {
    const h = harness();
    const s = openRejected(h);
    const html = h.companionFor(s, "stopped");
    expect(html).toContain("UNVERIFIED");
    expect(html).toContain("artifact_subject_absent");
    expect(html).toContain("not as the outcome of a review");
  });

  it("every other run tab's companion tells the same truth", () => {
    const h = harness();
    const s = openRejected(h);
    for (const sub of ["plan", "activity", "cost", "deps"]) {
      h.app.sub = sub;
      const html = h.companionFor(s, "stopped");
      expect(html).toContain("Plan approval rejection recorded");
      expect(html).toContain(LIMITATION);
      expectNoFalseClaims(html);
    }
  });

  it("the Overview lead (the surface a phone shows) states it too", () => {
    const h = harness();
    const s = openRejected(h);
    const html = h.leadStopped(s, h.reality(s));
    expect(html).toContain("Plan approval rejection recorded.");
    expect(html).toContain(LIMITATION);
    expect(html).toContain("plan approval rejected");
    expectNoFalseClaims(html);
  });
});

// ─── 2. a run that executed and was reviewed ───────────────────────────────

const VERIFIED_RUN: Raw[] = [
  { event: "PLAN_CREATED", seq: 1, goal: "g", risk_level: "L2", node_count: 1, nodes: ["n1"], plan_hash: "h1" },
  // WP-3 R4 (EXT-01): runtime-realistic gate — the runtime writes the bound request before the decision.
  { event: "SCHEDULE_DECISION", seq: 1.5, gate: "plan_approval", outcome: "pending", method: "human", plan_hash: "h1", decision_id: "d1" },
  { event: "SCHEDULE_DECISION", seq: 2, gate: "plan_approval", outcome: "approved", method: "human", plan_hash: "h1", decision_id: "d1" },
  { event: "EXECUTION_STARTED", seq: 3 },
  { event: "NODE_STARTED", seq: 4, node_id: "n1", node_name: "One", node_type: "code", model: "m" },
  { event: "NODE_COMPLETED", seq: 5, node_id: "n1", node_name: "One", status: "success", tokens_used: 10 },
  { event: "AUDIT_PASS", seq: 6, node_id: "n1", audit_layer: "static", checks_passed: ["a"] },
  { event: "AUDIT_PASS", seq: 7, node_id: "n1", audit_layer: "llm_judge", overall_score: 91, reviewer_model: "claude-opus-4-8" },
  { event: "AUDIT_PASS", seq: 8, node_id: "n1", audit_layer: "consistency" },
  { event: "EXECUTION_COMPLETED", seq: 9, total_tokens: 10, duration_seconds: 1, nodes_completed: 1, nodes_failed: 0 },
];

describe("C1-RJ1 · completed runs keep their verification copy", () => {
  it("a completed, judged run is untouched: the companion is the existing review panel", () => {
    const h = harness();
    const events = toEvents(VERIFIED_RUN, "exec_done_0001");
    const s = buildDashboardState(events, { executionId: "exec_done_0001" });
    h.app.runId = "exec_done_0001"; h.app.events = events;
    h.app.runs = [{ executionId: "exec_done_0001", verificationState: "VERIFIED", reasonCode: "verified_pass", qualityScore: 99, badge: "Platinum" }];
    expect(h.preExecutionEnd(s, events, "VERIFIED")).toBeNull();
    const html = h.companionFor(s, "outcome");
    expect(html).toBe(h.trustPanel(s));
    expect(html).toContain("Verified");
    expect(html).toContain("Platinum");
    expect(html).toContain("claude-opus-4-8");
    expect(html).not.toContain("Plan approval rejection recorded");
  });
});

// ─── 3. aborted after execution started ────────────────────────────────────

describe("C1-RJ1 · a run aborted after execution started keeps its real evidence", () => {
  const partial: Raw[] = [
    ...VERIFIED_RUN.slice(0, 8),
    { event: "NODE_STARTED", seq: 9, node_id: "n2", node_name: "Two", node_type: "code", model: "m" },
    { event: "ABORTED", seq: 10, reason: "operator cancelled" },
  ];

  it("is not a pre-execution end, and the existing panel shows the completed, reviewed task", () => {
    const h = harness();
    const events = toEvents(partial, "exec_part_0001");
    const s = buildDashboardState(events, { executionId: "exec_part_0001" });
    h.app.runId = "exec_part_0001"; h.app.events = events;
    h.app.runs = [{ executionId: "exec_part_0001", verificationState: "UNVERIFIED", reasonCode: "x", qualityScore: 40, badge: "" }];
    expect(s.phase).toBe("aborted");
    expect(h.preExecutionEnd(s, events, "UNVERIFIED")).toBeNull();
    const html = h.companionFor(s, "stopped");
    expect(html).toBe(h.trustPanel(s));
    expect(html).toContain('data-task="n1"');
    expect(html).toContain("claude-opus-4-8");
    expect(html).not.toContain("No tasks were executed");
  });

  it("an execution start alone, with no node yet, still counts as execution", () => {
    const h = harness();
    const raw: Raw[] = [...C1P1_EVENTS.slice(0, 8),
      { event: "SCHEDULE_DECISION", seq: 9, gate: "plan_approval", outcome: "approved", method: "human", plan_hash: PLAN_HASH, decision_id: DECISION },
      { event: "EXECUTION_STARTED", seq: 10 },
      { event: "ABORTED", seq: 11, reason: "runner exited unexpectedly" }];
    const s = openRejected(h, raw);
    expect(h.preExecutionEnd(s, h.app.events, "UNVERIFIED")).toBeNull();
  });

  it("a rejection record next to a worker admission is never reported as a pre-execution rejection", () => {
    const h = harness();
    const raw: Raw[] = [...C1P1_EVENTS.slice(0, 9),
      { event: "INVOCATION_ADMITTED", seq: 10, role: "worker" },
      { event: "ABORTED", seq: 11, reason: "plan approval rejected", plan_hash: PLAN_HASH, decision_id: DECISION }];
    const s = openRejected(h, raw);
    expect(h.preExecutionEnd(s, h.app.events, "UNVERIFIED")).toBeNull();
    expect(h.companionFor(s, "stopped")).not.toContain("Plan approval rejection recorded");
  });
});

// ─── 4. aborted before execution for another reason ────────────────────────

describe("C1-RJ1 · an abort without a bound human rejection is not called a rejection", () => {
  it("a Plan Agent failure abort is 'Not established', never a rejection or a no-execution claim", () => {
    const h = harness();
    const raw: Raw[] = [...C1P1_EVENTS.slice(0, 4),
      { event: "ABORTED", seq: 5, reason: "Plan invocation failed: timeout" }];
    const s = openRejected(h, raw);
    expect(h.preExecutionEnd(s, h.app.events, "UNVERIFIED")).toBe("uncertain");
    const html = h.companionFor(s, "stopped");
    expect(html).toContain("Not established");
    expect(html).toContain("Plan invocation failed: timeout");
    expect(html).toContain(LIMITATION);
    expect(html).not.toContain("rejection recorded");
    expectNoFalseClaims(html);
    const lead = h.leadStopped(s, h.reality(s));
    expect(lead).not.toContain("rejection recorded");
    expect(lead).toContain("Not established.");
    expect(lead).toContain(LIMITATION);
  });

  it("a rejection whose plan hash differs from this run's plan is not trusted", () => {
    const h = harness();
    const raw = C1P1_EVENTS.map(e => e.seq === 9 || e.seq === 10 ? { ...e, plan_hash: "0".repeat(64) } : e);
    const s = openRejected(h, raw);
    expect(h.preExecutionEnd(s, h.app.events, "UNVERIFIED")).toBe("uncertain");
  });

  it("an ABORTED that closed a different decision is not the rejection's terminal", () => {
    const h = harness();
    const raw = C1P1_EVENTS.map(e => e.seq === 10 ? { ...e, decision_id: "f".repeat(64) } : e);
    const s = openRejected(h, raw);
    expect(h.preExecutionEnd(s, h.app.events, "UNVERIFIED")).toBe("uncertain");
  });
});

// ─── 5. first load, refresh and replay ─────────────────────────────────────

describe("C1-RJ1 · SSE first load, refresh and replay", () => {
  it("the snapshot before any replayed event concludes nothing", () => {
    const h = harness();
    const s = openRejected(h);
    h.app.events = [];
    expect(h.preExecutionEnd(s, h.app.events, "UNVERIFIED")).toBe("uncertain");
    const html = h.companionFor(s, "stopped");
    expect(html).toContain("Not established");
    expect(html).not.toContain("rejection recorded");
    expectNoFalseClaims(html);
  });

  it("a replay that has not reached the abort concludes nothing", () => {
    const h = harness();
    const s = openRejected(h);
    h.app.events = toEvents(C1P1_EVENTS.slice(0, 9));
    expect(h.preExecutionEnd(s, h.app.events, "UNVERIFIED")).toBe("uncertain");
  });

  it("the full replay (refresh) shows the recorded rejection with its limitation", () => {
    const h = harness();
    const s = openRejected(h);
    expect(h.preExecutionEnd(s, h.app.events, "UNVERIFIED")).toBe("rejection_recorded");
  });

  it("the live path: a snapshot at the pending gate, then the rejection and abort arrive live", () => {
    const h = harness();
    const snap = buildDashboardState(toEvents(C1P1_EVENTS.slice(0, 8)), { executionId: EXEC });
    expect(h.preExecutionEnd(snap, toEvents(C1P1_EVENTS.slice(0, 8)), null)).toBeNull();
    const live = { ...snap, phase: "aborted" };
    expect(h.preExecutionEnd(live, toEvents(C1P1_EVENTS), null)).toBe("rejection_recorded");
  });

  it("an identical duplicated replay collapses and does not change the answer", () => {
    const h = harness();
    const s = openRejected(h);
    h.app.events = [...toEvents(C1P1_EVENTS), ...toEvents(C1P1_EVENTS)];
    expect(h.preExecutionEnd(s, h.app.events, "UNVERIFIED")).toBe("rejection_recorded");
  });

  it("a duplicate with the same content but a different key order still collapses", () => {
    const h = harness();
    const s = openRejected(h);
    const reordered = toEvents(C1P1_EVENTS).map(e => Object.fromEntries(Object.entries(e).reverse()) as unknown as AuditEvent);
    h.app.events = [...toEvents(C1P1_EVENTS), ...reordered];
    expect(h.preExecutionEnd(s, h.app.events, "UNVERIFIED")).toBe("rejection_recorded");
  });
});

// ─── 6. missing or inconsistent verification state ─────────────────────────

describe("C1-RJ1 · missing or inconsistent verification state", () => {
  it("with no recorded verification state the rejection still reads as recorded, with no fields section", () => {
    const h = harness();
    const s = openRejected(h);
    h.app.runs = [];
    expect(h.preExecutionEnd(s, h.app.events, undefined)).toBe("rejection_recorded");
    const html = h.companionFor(s, "stopped");
    expect(html).toContain("Plan approval rejection recorded");
    expect(html).not.toContain("Recorded verification fields");
  });

  it("a VERIFIED verdict with no execution evidence is a contradiction: nothing is concluded", () => {
    const h = harness();
    const s = openRejected(h);
    h.app.runs = [{ ...C1P1_STANDING, verificationState: "VERIFIED", reasonCode: "verified_pass" }];
    expect(h.preExecutionEnd(s, h.app.events, "VERIFIED")).toBe("uncertain");
    const html = h.companionFor(s, "stopped");
    expect(html).toContain("Not established");
    expect(html).not.toContain("rejection recorded");
  });

  it("lastSeq is not used as completeness evidence: removing it changes nothing", () => {
    const h = harness();
    const s = openRejected(h) as unknown as Record<string, unknown>;
    const withSeq = h.preExecutionEnd(s, h.app.events, "UNVERIFIED");
    delete s.lastSeq;
    expect(h.preExecutionEnd(s, h.app.events, "UNVERIFIED")).toBe(withSeq);
  });
});

// ─── 7. C1-RJ1-R2 mandatory negatives (fail closed) ────────────────────────

const pick = (...seqs: number[]) => C1P1_EVENTS.filter(e => seqs.includes(e.seq));

/** Render every surface for these events and assert no exclusive no-execution claim. */
function surfaces(h: Harness, raw: Raw[] | AuditEvent[], opts: { events?: AuditEvent[] } = {}) {
  const s = openRejected(h, C1P1_EVENTS);
  h.app.events = opts.events ?? toEvents(raw as Raw[]);
  const kind = h.preExecutionEnd(s, h.app.events, "UNVERIFIED");
  const html = h.companionFor(s, "stopped") + h.leadStopped(s, h.reality(s));
  expectNoFalseClaims(html);
  return { kind, html };
}

describe("C1-RJ1-R2 · mandatory negatives", () => {
  it("N1: only seq 6, 9, 10 held while lastSeq is 10 — a recorded rejection, never 'no execution'", () => {
    const h = harness();
    const { kind, html } = surfaces(h, pick(6, 9, 10));
    expect(kind).toBe("rejection_recorded");
    expect(html).toContain(LIMITATION);
  });

  it("N2: EXECUTION_STARTED missing from the middle of an approved run", () => {
    const h = harness();
    const raw: Raw[] = [...pick(6),
      { event: "SCHEDULE_DECISION", seq: 9, gate: "plan_approval", outcome: "approved", method: "human", plan_hash: PLAN_HASH, decision_id: DECISION },
      { event: "ABORTED", seq: 14, reason: "runner exited unexpectedly" }];
    const { kind, html } = surfaces(h, raw);
    expect(kind).toBe("uncertain");
    expect(html).toContain(LIMITATION);
  });

  it("N3: a worker INVOCATION_ADMITTED missing from the middle: the copy still makes no exclusive claim", () => {
    const h = harness();
    // What the page holds is rejection-shaped; whatever it is missing, it never says nothing ran.
    const { kind, html } = surfaces(h, pick(6, 8, 9, 10));
    expect(kind).toBe("rejection_recorded");
    expect(html).toContain(LIMITATION);
  });

  it("N4: decision_id missing on both the rejection and the abort", () => {
    const h = harness();
    const raw = C1P1_EVENTS.map(e => e.seq >= 8 ? { ...e, decision_id: undefined } : e);
    expect(surfaces(h, raw).kind).toBe("uncertain");
    const empty = C1P1_EVENTS.map(e => e.seq >= 8 ? { ...e, decision_id: "" } : e);
    expect(surfaces(harness(), empty).kind).toBe("uncertain");
  });

  it("N5: plan_hash missing (or empty) everywhere", () => {
    const h = harness();
    const raw = C1P1_EVENTS.map(e => e.seq >= 6 ? { ...e, plan_hash: undefined } : e);
    expect(surfaces(h, raw).kind).toBe("uncertain");
    const empty = C1P1_EVENTS.map(e => e.seq >= 6 ? { ...e, plan_hash: "" } : e);
    expect(surfaces(harness(), empty).kind).toBe("uncertain");
    const malformed = C1P1_EVENTS.map(e => e.seq >= 6 ? { ...e, plan_hash: "h1" } : e);
    expect(surfaces(harness(), malformed).kind).toBe("uncertain");
  });

  it("N6: PLAN_CREATED later than the rejection", () => {
    const h = harness();
    const raw = C1P1_EVENTS.map(e => e.event === "PLAN_CREATED" ? { ...e, seq: 11 } : e);
    expect(surfaces(h, raw).kind).toBe("uncertain");
  });

  it("N6b: ABORTED earlier than the rejection", () => {
    const h = harness();
    // seq 7 is freed (POLICY_DECISION dropped) so the abort lands before the rejection at seq 9
    const raw = C1P1_EVENTS.filter(e => e.event !== "POLICY_DECISION")
      .map(e => e.event === "ABORTED" ? { ...e, seq: 7 } : e);
    expect(surfaces(h, raw).kind).toBe("uncertain");
  });

  it("N7: a rejection with method=auto", () => {
    const h = harness();
    const raw = C1P1_EVENTS.map(e => e.seq === 9 ? { ...e, method: "auto" } : e);
    expect(surfaces(h, raw).kind).toBe("uncertain");
  });

  it("N8: the same seq carrying two different records", () => {
    const h = harness();
    const forged: Raw = { event: "EXECUTION_COMPLETED", seq: 7 };
    const events = [...toEvents(C1P1_EVENTS), ...toEvents([forged])];
    expect(surfaces(h, [], { events }).kind).toBe("uncertain");
    const altered: Raw = { ...C1P1_EVENTS[8]!, source: "cli" };
    const events2 = [...toEvents(C1P1_EVENTS), ...toEvents([altered])];
    expect(surfaces(harness(), [], { events: events2 }).kind).toBe("uncertain");
  });

  it("N9: contradictory plan-approval decisions on the same execution", () => {
    const h = harness();
    const raw: Raw[] = [...C1P1_EVENTS.slice(0, 9),
      { event: "SCHEDULE_DECISION", seq: 10, gate: "plan_approval", outcome: "approved", method: "human", plan_hash: PLAN_HASH, decision_id: DECISION },
      { ...C1P1_EVENTS[9]!, seq: 11 }];
    expect(surfaces(h, raw).kind).toBe("uncertain");
    const twoRejections: Raw[] = [...C1P1_EVENTS.slice(0, 9),
      { ...C1P1_EVENTS[8]!, seq: 10, decision_id: "e".repeat(64) },
      { ...C1P1_EVENTS[9]!, seq: 11 }];
    expect(surfaces(harness(), twoRejections).kind).toBe("uncertain");
    const twoAborts: Raw[] = [...C1P1_EVENTS, { event: "ABORTED", seq: 11, reason: "runner exited unexpectedly" }];
    expect(surfaces(harness(), twoAborts).kind).toBe("uncertain");
  });

  it("N10: another execution's events mixed into this run's", () => {
    const h = harness();
    const events = [...toEvents(C1P1_EVENTS), ...toEvents([{ event: "NOTE", seq: 42 }], "exec_other_0001")];
    expect(surfaces(h, [], { events }).kind).toBe("uncertain");
    // the rejection itself recorded under another execution id
    const events2 = [...toEvents(C1P1_EVENTS.filter(e => e.seq !== 9)), ...toEvents(pick(9), "exec_other_0001")];
    expect(surfaces(harness(), [], { events: events2 }).kind).toBe("uncertain");
  });

  it("N11: a complete snapshot with a partial SSE replay", () => {
    const h = harness();
    for (const upTo of [0, 5, 8, 9]) {
      const { kind } = surfaces(h, C1P1_EVENTS.slice(0, upTo));
      expect(kind).toBe("uncertain");
    }
  });

  it("N12: legitimately non-contiguous execution-scoped seqs (other executions interleave in the log)", () => {
    const h = harness();
    const spaced = C1P1_EVENTS.map(e => ({ ...e, seq: e.seq * 7 + 3 }));
    const { kind, html } = surfaces(h, spaced);
    expect(kind).toBe("rejection_recorded");
    expect(html).toContain(LIMITATION);
    expect(html).toContain("SCHEDULE_DECISION · seq 66 → ABORTED · seq 73");
  });
});

// ─── 8. C1-RJ1-R3 · the Overview card (the only review surface on a phone) ──

describe("C1-RJ1-R3 · leadStopped states only what is recorded", () => {
  const lead = (h: Harness, s: unknown) => h.leadStopped(s, h.reality(s));

  it("rejection_recorded: the recorded rejection, its evidence and the evidence limit", () => {
    const h = harness();
    const s = openRejected(h);
    const html = lead(h, s);
    expect(html).toContain("Plan approval rejection recorded.");
    expect(html).toContain(LIMITATION);
    expect(html).toContain("plan approval rejected");
    expect(html).toContain("ABORTED · seq 10");
    expectNoFalseClaims(html);
  });

  it("uncertain: no '0 tasks completed before it was stopped'", () => {
    const h = harness();
    const s = openRejected(h, [...C1P1_EVENTS.slice(0, 4), { event: "ABORTED", seq: 5, reason: "Plan invocation failed: timeout" }]);
    expect(h.preExecutionEnd(s, h.app.events, "UNVERIFIED")).toBe("uncertain");
    const html = lead(h, s);
    expect(html).toContain("Not established.");
    expect(html).toContain(LIMITATION);
    expect(html).not.toMatch(/\d+ tasks? completed/);
    expectNoFalseClaims(html);
  });

  it("snapshot only: nothing is concluded", () => {
    const h = harness();
    const s = openRejected(h);
    h.app.events = [];
    const html = lead(h, s);
    expect(html).toContain("Not established.");
    expect(html).toContain(LIMITATION);
    expect(html).not.toMatch(/\d+ tasks? completed/);
    expectNoFalseClaims(html);
  });

  it("a middle event missing: nothing is concluded", () => {
    const h = harness();
    const s = openRejected(h);
    for (const drop of [6, 9]) {
      h.app.events = toEvents(C1P1_EVENTS.filter(e => e.seq !== drop));
      const html = lead(h, s);
      expect(html).toContain("Not established.");
      expect(html).not.toMatch(/\d+ tasks? completed/);
      expectNoFalseClaims(html);
    }
  });

  it("a wrong approval binding: nothing is concluded", () => {
    const h = harness();
    const s = openRejected(h, C1P1_EVENTS.map(e => e.seq === 10 ? { ...e, decision_id: "f".repeat(64) } : e));
    const html = lead(h, s);
    expect(html).toContain("Not established.");
    expect(html).not.toContain("Plan approval rejection recorded.");
    expect(html).not.toMatch(/\d+ tasks? completed/);
    expectNoFalseClaims(html);
  });

  it("null with real execution events: the original progress line and stage list are kept", () => {
    const raw: Raw[] = [
      ...VERIFIED_RUN.slice(0, 8),
      { event: "NODE_STARTED", seq: 9, node_id: "n2", node_name: "Two", node_type: "code", model: "m" },
      { event: "ABORTED", seq: 10, reason: "operator cancelled" },
    ];
    const events = toEvents(raw, "exec_part_0002");
    const s = buildDashboardState(events, { executionId: "exec_part_0002" });
    // leadStopped and its direct helpers, shipped; the unchanged stage list is a marker here.
    const lh = new Function([
      "const app = { runs:[], runId:null, events:[], governance:null };",
      "const esc = (s) => s == null ? '' : String(s).replace(/[&<>\"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));",
      "const stageList = () => '<!--stageList-->';",
      fnSource("reality"), fnSource("record"), fnSource("runStanding"),
      fnSource("preExecutionEnd"), fnSource("canonicalEvent"), fnSource("plannedCompletion"), fnSource("leadStopped"),
      "return { app, leadStopped, preExecutionEnd, reality };",
    ].join("\n"))() as Pick<Harness, "app" | "leadStopped" | "preExecutionEnd" | "reality">;
    lh.app.runId = "exec_part_0002"; lh.app.events = events;
    lh.app.runs = [{ executionId: "exec_part_0002", verificationState: "UNVERIFIED", reasonCode: "x", qualityScore: 40, badge: "" }];
    expect(lh.preExecutionEnd(s, events, "UNVERIFIED")).toBeNull();
    const html = lh.leadStopped(s, lh.reality(s));
    expect(html).toContain("This run was stopped before it finished.");
    // WP-1A R1: the count is of planned tasks, matched by exact id.
    expect(html).toContain("1 planned task completed before it was stopped.");
    expect(html).toContain("operator cancelled");
    expect(html).toContain("<!--stageList-->");
    expect(html).not.toContain("Not established.");
    expect(html).not.toContain(LIMITATION);
  });
});
