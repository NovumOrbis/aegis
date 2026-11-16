/**
 * Aegis Final Product Experience — frontend semantics.
 *
 * These do NOT grep the source. They lift the REAL shipped functions out of
 * `bin/dashboard.html` and execute them against projections built by
 * `buildDashboardState` over real audit events, so what is asserted is the
 * behaviour the browser gets.
 *
 * The contract under test is the core handoff's frontend contract:
 * (a private core-runtime handoff record, not part of this repository)
 *   - persisted verification states VERIFIED / UNVERIFIED / SKIPPED, read-side
 *     UNKNOWN_LEGACY, and their reason codes
 *   - no evidence is NOT perfect evidence
 *   - SKIPPED stays distinguishable from VERIFIED and UNVERIFIED
 *   - a machine-resolved gate is not a human authorisation
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { buildDashboardState } from "./dashboard-state.js";
import { VERIFICATION_REASON_CODES } from "./verification-state.js";
import type { AuditEvent } from "./audit-log.js";

const HTML = readFileSync(new URL("../bin/dashboard.html", import.meta.url), "utf8");

/** Slice one top-level `function NAME(...) { ... }` out of the page. */
function fnSource(name: string): string {
  const start = HTML.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found in dashboard.html`);
  const end = HTML.indexOf("\n}\n", start);
  if (end < 0) throw new Error(`could not find the end of ${name}`);
  return HTML.slice(start, end + 2);
}
/** Slice one top-level `const NAME = {...};` object declaration out of the page. */
function constObjSource(name: string): string {
  const start = HTML.indexOf(`const ${name} = {`);
  if (start < 0) throw new Error(`const ${name} not found in dashboard.html`);
  const end = HTML.indexOf("\n};", start);
  if (end < 0) throw new Error(`could not find the end of ${name}`);
  return HTML.slice(start, end + 3);
}
/** Slice one top-level single-line `const NAME = ...;` declaration. */
function constLineSource(name: string): string {
  const start = HTML.indexOf(`const ${name} =`);
  if (start < 0) throw new Error(`const ${name} not found in dashboard.html`);
  const end = HTML.indexOf(";\n", start);
  return HTML.slice(start, end + 1);
}

const ev = (event: string, seq: number, extra: Record<string, unknown> = {}): AuditEvent => ({
  ts: new Date(1770000000000 + seq * 1000).toISOString(),
  event, execution_id: "exec_fpx_0001", seq, ...extra,
} as unknown as AuditEvent);

// ─── harnesses ───────────────────────────────────────────────────────────────

interface VerificationHarness {
  app: Record<string, unknown>;
  standingOf: (src: unknown) => {
    key: string; state: string | null; reason: string | null; label: string;
    tone: string; score: number | null; badge: string | null; capped: boolean; blurb: string;
  };
  evidenceOf: (n: unknown, view?: unknown) => {
    rows: Array<{ key: string; state: string; reasonCode: string | null }>;
    standing: string; recorded: number; failedN: number; unverifiedN: number; waivedN: number;
  };
  runEvidence: (st: unknown) => { kind: string; label: string };
  taskState: (n: unknown, view?: unknown) => { g: string; w: string };
  REASON_TEXT: Record<string, string>;
}

function verificationHarness(): VerificationHarness {
  const src = [
    "const app = { run:null, runId:null, plan:null, planFor:null, selected:null };",
    constObjSource("REASON_TEXT"),
    // PA-8 subject-aware standing: artifact-bound wording and the limitation.
    constObjSource("ARTIFACT_REASON_TEXT"),
    constLineSource("HISTORICAL_SUBJECT_LIMITATION"),
    fnSource("openSubjectMode"),
    // F5 A0: STANDING_MEANS was removed by C-RL-STANDING.
    fnSource("standingOf"),
    constLineSource("LAYERS"),
    fnSource("evidenceOf"),
    constObjSource("STANDING_TEXT"),
    fnSource("reality"),
    fnSource("runEvidence"),
    fnSource("taskState"),
    "return { app, standingOf, evidenceOf, runEvidence, taskState, REASON_TEXT };",
  ].join("\n");
  return new Function(src)() as VerificationHarness;
}

interface ActorHarness {
  gateActor: (e: unknown, st: unknown) => { who: string; src: string };
  actorLane: (e: unknown, st: unknown) => string;
}
function actorHarness(): ActorHarness {
  const src = [
    fnSource("gateActor"),
    fnSource("actorLane"),
    "return { gateActor, actorLane };",
  ].join("\n");
  return new Function(src)() as ActorHarness;
}

interface StageHarness {
  app: Record<string, unknown>;
  stagesFromPlan: (planBody: unknown, st: unknown) => Array<{ idx: number; ids: string[]; name: string }> | null;
  custodyOf: (st: unknown, ids: string[]) => string;
  planTasks: (planBody: unknown) => Array<Record<string, unknown>>;
}
function stageHarness(): StageHarness {
  const src = [
    "const app = { run:null, runId:null, plan:null, planFor:null };",
    fnSource("planTasks"),
    fnSource("stageName"),
    fnSource("stagesFromPlan"),
    constLineSource("LAYERS"),
    fnSource("evidenceOf"),
    fnSource("custodyOf"),
    "return { app, stagesFromPlan, custodyOf, planTasks };",
  ].join("\n");
  return new Function(src)() as StageHarness;
}

interface FreshnessHarness {
  app: Record<string, unknown>;
  freshness: () => { key: string; word: string; tone: string; hint?: string };
  runIsLive: (st: unknown) => boolean;
}
function freshnessHarness(): FreshnessHarness {
  // HARNESS COMPOSITION ONLY (final-truth-corrective): `runIsLive` now delegates
  // to `runLiveness`, which consults `isPrePlan`. The sandbox lifts both. Every
  // assertion below keeps its original meaning and its original expected value.
  const src = [
    "const app = { conn:'connected', project:null, projectStreamed:null };",
    fnSource("reality"),
    fnSource("isPrePlan"),
    fnSource("freshness"),
    // WP-3 R5 (R4-E01): leadMode/runLiveness/runAttention consult the admission-refusal helper.
    fnSource("isExecuting"), fnSource("admissionRefusal"), (HTML.match(/const ADMISSION_LAYERS = [^\n]+/) || [""])[0],
    fnSource("runLiveness"),
    fnSource("runIsLive"),
    "return { app, freshness, runIsLive };",
  ].join("\n");
  return new Function(src)() as FreshnessHarness;
}

// ─── projections built from real audit events ────────────────────────────────

/** A run whose single task completed with all three layers passing. */
function verifiedRun() {
  return buildDashboardState([
    ev("PLAN_CREATED", 1, { goal: "g", risk_level: "L2", node_count: 1, nodes: ["n1"] }),
    ev("EXECUTION_STARTED", 2, {}),
    ev("NODE_STARTED", 3, { node_id: "n1", node_name: "One", node_type: "code", model: "claude-sonnet-5" }),
    ev("NODE_COMPLETED", 4, { node_id: "n1", node_name: "One", status: "success", tokens_used: 100 }),
    ev("AUDIT_PASS", 5, { node_id: "n1", audit_layer: "static", checks_passed: ["a"] }),
    ev("AUDIT_PASS", 6, { node_id: "n1", audit_layer: "llm_judge", overall_score: 91, reviewer_model: "gpt-5-preview" }),
    ev("AUDIT_PASS", 7, { node_id: "n1", audit_layer: "consistency" }),
    ev("EXECUTION_COMPLETED", 8, { total_tokens: 100, duration_seconds: 1, nodes_completed: 1, nodes_failed: 0 }),
  ], { executionId: "exec_fpx_0001" });
}

/** The same run, but the independent review never concluded. */
function unverifiedRun() {
  return buildDashboardState([
    ev("PLAN_CREATED", 1, { goal: "g", risk_level: "L2", node_count: 1, nodes: ["n1"] }),
    ev("EXECUTION_STARTED", 2, {}),
    ev("NODE_STARTED", 3, { node_id: "n1", node_name: "One", node_type: "code", model: "claude-sonnet-5" }),
    ev("NODE_COMPLETED", 4, { node_id: "n1", node_name: "One", status: "success", tokens_used: 100 }),
    ev("AUDIT_PASS", 5, { node_id: "n1", audit_layer: "static" }),
    ev("AUDIT_UNVERIFIED", 6, { node_id: "n1", audit_layer: "llm_judge",
      verification_state: "UNVERIFIED", reason_code: "reviewer_credential_absent" }),
    ev("AUDIT_PASS", 7, { node_id: "n1", audit_layer: "consistency" }),
    ev("EXECUTION_COMPLETED", 8, { total_tokens: 100, duration_seconds: 1, nodes_completed: 1, nodes_failed: 0 }),
  ], { executionId: "exec_fpx_0001" });
}

/** The same run, but policy did not owe an independent review at all. */
function skippedRun() {
  return buildDashboardState([
    ev("PLAN_CREATED", 1, { goal: "g", risk_level: "L1", node_count: 1, nodes: ["n1"] }),
    ev("EXECUTION_STARTED", 2, {}),
    ev("NODE_STARTED", 3, { node_id: "n1", node_name: "One", node_type: "docs", model: "claude-haiku-4-5" }),
    ev("NODE_COMPLETED", 4, { node_id: "n1", node_name: "One", status: "success", tokens_used: 100 }),
    ev("AUDIT_PASS", 5, { node_id: "n1", audit_layer: "static" }),
    ev("AUDIT_SKIPPED", 6, { node_id: "n1", audit_layer: "llm_judge",
      verification_state: "SKIPPED", reason_code: "policy_layer2_not_required" }),
    ev("AUDIT_PASS", 7, { node_id: "n1", audit_layer: "consistency" }),
    ev("EXECUTION_COMPLETED", 8, { total_tokens: 100, duration_seconds: 1, nodes_completed: 1, nodes_failed: 0 }),
  ], { executionId: "exec_fpx_0001" });
}

/** A run that completed with no verification evidence at all. */
function noEvidenceRun() {
  return buildDashboardState([
    ev("PLAN_CREATED", 1, { goal: "g", risk_level: "L1", node_count: 1, nodes: ["n1"] }),
    ev("EXECUTION_STARTED", 2, {}),
    ev("NODE_STARTED", 3, { node_id: "n1", node_name: "One", node_type: "docs", model: "claude-haiku-4-5" }),
    ev("NODE_COMPLETED", 4, { node_id: "n1", node_name: "One", status: "success", tokens_used: 100 }),
    ev("EXECUTION_COMPLETED", 5, { total_tokens: 100, duration_seconds: 1, nodes_completed: 1, nodes_failed: 0 }),
  ], { executionId: "exec_fpx_0001" });
}

// ═════════════════════════════════════════════════════════════════════════════
describe("FPX-VERIFY-01 — every persisted verification state is distinguishable", () => {
  it("VERIFIED, UNVERIFIED, SKIPPED and UNKNOWN_LEGACY map to four different standings", () => {
    const h = verificationHarness();
    const keys = ["VERIFIED", "UNVERIFIED", "SKIPPED", "UNKNOWN_LEGACY"].map(
      // WP-1A: canvas summaries always carry their subject; a VERIFIED source
      // with no scope evidence at all is deliberately "verifiedUnscoped".
      (s) => h.standingOf({ verificationState: s, reasonCode: "verified_pass", verificationSubject: "response_only" }).key);
    expect(new Set(keys).size).toBe(4);
    expect(keys).toEqual(["verified", "unverified", "skipped", "unchecked"]);
  });

  it("their operator-facing labels are all different too", () => {
    const h = verificationHarness();
    const labels = ["VERIFIED", "UNVERIFIED", "SKIPPED", "UNKNOWN_LEGACY"].map(
      (s) => h.standingOf({ verificationState: s }).label);
    expect(new Set(labels).size).toBe(4);
  });

  it("SKIPPED is never described with the same words as UNVERIFIED", () => {
    const h = verificationHarness();
    const skipped = h.standingOf({ verificationState: "SKIPPED", reasonCode: "policy_layer2_not_required" });
    const unver = h.standingOf({ verificationState: "UNVERIFIED", reasonCode: "reviewer_credential_absent" });
    expect(skipped.label).not.toBe(unver.label);
    expect(skipped.tone).not.toBe(unver.tone);
    expect(HTML).not.toContain("const STANDING_MEANS"); // F5 A0 C-RL-STANDING removed the run-level standing sentence (externally accepted)
    // and neither is described as a pass
    expect(skipped.key).not.toBe("verified");
    expect(unver.key).not.toBe("verified");
  });
});

describe("FPX-VERIFY-02 — no evidence is not perfect evidence", () => {
  it("a completed run with zero audit events is 'unchecked', never a success tone", () => {
    const h = verificationHarness();
    const st = noEvidenceRun();
    const node = (st.nodes as Record<string, unknown>)["n1"];
    expect(h.evidenceOf(node, st).standing).toBe("none");
    expect(h.evidenceOf(node, st).recorded).toBe(0);
    expect(h.taskState(node, st).g).toBe("g-none");
    expect(h.runEvidence(st).kind).not.toBe("ok");
    const stand = h.standingOf({ verificationState: "UNKNOWN_LEGACY", reasonCode: "legacy_no_evidence" });
    expect(stand.tone).not.toBe("ok");
    expect(HTML).not.toContain("const STANDING_MEANS"); // F5 A0 C-RL-STANDING removed the run-level standing sentence (externally accepted)
  });

  it("an UNVERIFIED execution is capped and says so", () => {
    const h = verificationHarness();
    const stand = h.standingOf({
      verificationState: "UNVERIFIED", reasonCode: "reviewer_credential_absent",
      qualityScore: 89, badge: "Gold",
    });
    expect(stand.capped).toBe(true);
    expect(stand.score).toBe(89);
    expect(stand.badge).toBe("Gold");
    expect(stand.tone).toBe("unk");
  });

  it("a SKIPPED execution is NOT presented as capped — nothing is missing", () => {
    const h = verificationHarness();
    const stand = h.standingOf({
      verificationState: "SKIPPED", reasonCode: "policy_layer2_not_required",
      qualityScore: 99, badge: "Platinum",
    });
    expect(stand.capped).toBe(false);
    expect(stand.key).toBe("skipped");
  });
});

describe("FPX-VERIFY-03 — per-layer states follow the core, from real projections", () => {
  it("a verified run's judge layer reads 'pass'", () => {
    const h = verificationHarness();
    const st = verifiedRun();
    const e = h.evidenceOf((st.nodes as Record<string, unknown>)["n1"], st);
    expect(e.rows.find((r) => r.key === "llm_judge")!.state).toBe("pass");
    expect(e.standing).toBe("full");
    expect(h.taskState((st.nodes as Record<string, unknown>)["n1"], st).w).toMatch(/verified/i);
  });

  it("an AUDIT_UNVERIFIED judge layer reads 'unverified', not 'pass' and not 'fail'", () => {
    const h = verificationHarness();
    const st = unverifiedRun();
    const e = h.evidenceOf((st.nodes as Record<string, unknown>)["n1"], st);
    const judge = e.rows.find((r) => r.key === "llm_judge")!;
    expect(judge.state).toBe("unverified");
    expect(judge.reasonCode).toBe("reviewer_credential_absent");
    expect(e.standing).toBe("unverified");
    expect(e.failedN).toBe(0);            // an absence is not a rejection
  });

  it("an AUDIT_SKIPPED judge layer reads 'waived', which is neither of the above", () => {
    const h = verificationHarness();
    const st = skippedRun();
    const e = h.evidenceOf((st.nodes as Record<string, unknown>)["n1"], st);
    const judge = e.rows.find((r) => r.key === "llm_judge")!;
    expect(judge.state).toBe("waived");
    expect(judge.reasonCode).toBe("policy_layer2_not_required");
    expect(e.standing).toBe("waived");
    expect(e.unverifiedN).toBe(0);
    expect(e.waivedN).toBe(1);
  });

  // AEG-013: the judge layer keeps the raw AUDIT_PASS (passed:true) next to the
  // core's verification state. The page must follow the state, not the raw pass.
  const passRecord = (flags: { identityDivergent?: boolean; declaredArtifacts?: boolean } = {}) =>
    buildDashboardState([
      ev("PLAN_CREATED", 1, { plan_hash: "a".repeat(64), nodes: ["n1"], node_count: 1,
        plan_version: flags.declaredArtifacts ? 3 : 2,
        ...(flags.declaredArtifacts ? { node_types: { n1: "implement" }, artifact_scope: { n1: ["src/example.ts"] } } : {}) }),
      ev("NODE_STARTED", 2, { node_id: "n1" }),
      ev("NODE_COMPLETED", 3, { node_id: "n1", output: "Completed response", tokens_used: 10 }),
      ev("AUDIT_PASS", 4, { node_id: "n1", audit_layer: "static" }),
      ev("AUDIT_PASS", 5, { node_id: "n1", audit_layer: "llm_judge",
        required_layers: ["static", "llm_judge", "consistency"],
        verification_state: "VERIFIED", verification_reason_code: "verified_pass",
        reviewer_model: "claude-opus-4-8",
        ...(flags.identityDivergent ? { identity_divergence: true } : {}) }),
      ev("AUDIT_PASS", 6, { node_id: "n1", audit_layer: "consistency" }),
      ev("EXECUTION_COMPLETED", 7, {}),
    ], { executionId: "exec_fpx_0001", badge: { score: 100, badge: "Platinum", dimensions: {} } as never });

  it("a recorded pass the core holds VERIFIED still reads 'response verified'", () => {
    const h = verificationHarness();
    const st = passRecord();
    const n1 = (st.nodes as Record<string, { audit: Record<string, { passed: boolean; verificationState: string }> }>)["n1"]!;
    expect(n1.audit["llm_judge"]!.verificationState).toBe("VERIFIED");
    expect(h.taskState(n1, st).w).toBe("Done · response verified");
    expect(h.runEvidence(st).label).toBe("Every task checked and accepted");
  });

  for (const [name, flags] of [
    ["reviewer identity divergence", { identityDivergent: true }],
    ["a planVersion 3 implement node with no artifact subject", { declaredArtifacts: true }],
  ] as const) {
    it(`a recorded pass the core holds UNVERIFIED (${name}) is never shown as verified`, () => {
      const h = verificationHarness();
      const st = passRecord(flags);
      const n1 = (st.nodes as Record<string, { audit: Record<string, { passed: boolean; verificationState: string }> }>)["n1"]!;
      // The contradictory record the page receives: raw pass, core UNVERIFIED.
      expect(n1.audit["llm_judge"]!.passed).toBe(true);
      expect(n1.audit["llm_judge"]!.verificationState).toBe("UNVERIFIED");
      const e = h.evidenceOf(n1, st);
      expect(e.rows.find((r) => r.key === "llm_judge")!.state).toBe("unverified");
      expect(e.standing).toBe("unverified");
      expect(e.failedN).toBe(0);
      expect(h.taskState(n1, st).w).toBe("Done · verification incomplete");
      expect(h.runEvidence(st).label).not.toBe("Every task checked and accepted");
    });
  }

  it("the two runs never produce the same task-level wording", () => {
    const h = verificationHarness();
    const u = h.taskState((unverifiedRun().nodes as Record<string, unknown>)["n1"], unverifiedRun());
    const s = h.taskState((skippedRun().nodes as Record<string, unknown>)["n1"], skippedRun());
    expect(u.w).not.toBe(s.w);
    expect(u.g).not.toBe(s.g);
  });
});

describe("FPX-VERIFY-04 — every reason code the core can emit has operator text", () => {
  it("REASON_TEXT covers the full VERIFICATION_REASON_CODES set", () => {
    const h = verificationHarness();
    for (const code of VERIFICATION_REASON_CODES) {
      expect(h.REASON_TEXT[code], `missing operator text for ${code}`).toBeTruthy();
    }
  });
});

describe("FPX-EVIDENCE-01 — a run that failed does not report itself as fully checked", () => {
  it("the checks summary counts the tasks that never finished", () => {
    const h = verificationHarness();
    const st = buildDashboardState([
      ev("PLAN_CREATED", 1, { goal: "g", risk_level: "L3", node_count: 3, nodes: ["n1", "n2", "n3"] }),
      ev("EXECUTION_STARTED", 2, {}),
      ev("NODE_STARTED", 3, { node_id: "n1", node_name: "One", node_type: "code", model: "m" }),
      ev("NODE_COMPLETED", 4, { node_id: "n1", node_name: "One", status: "success", tokens_used: 1 }),
      ev("AUDIT_PASS", 5, { node_id: "n1", audit_layer: "static" }),
      ev("AUDIT_PASS", 6, { node_id: "n1", audit_layer: "llm_judge", overall_score: 90 }),
      ev("AUDIT_PASS", 7, { node_id: "n1", audit_layer: "consistency" }),
      ev("NODE_STARTED", 8, { node_id: "n2", node_name: "Two", node_type: "code", model: "m" }),
      ev("NODE_FAILED", 9, { node_id: "n2", node_name: "Two", error: "boom" }),
      ev("NODE_BLOCKED", 10, { node_id: "n3", node_name: "Three", reason: "upstream_failed", blocked_by: "n2" }),
    ], { executionId: "exec_fpx_0001" });
    const summary = h.runEvidence(st);
    expect(summary.kind).not.toBe("ok");
    expect(summary.label).toMatch(/never finished/i);
  });
});

describe("FPX-ACTOR-01 — a machine-resolved gate is not a human authorisation", () => {
  it("SCHEDULE_DECISION approved with reason autoExecute is attributed to policy", () => {
    // WP-3 R4 (R4C-05): the legacy policy row is written with method "auto"; the
    // narration recognises exactly the shape the projection binds.
    const h = actorHarness();
    const who = h.gateActor({ event: "SCHEDULE_DECISION", outcome: "approved", method: "auto", reason: "autoExecute" },
      { approval: null });
    expect(who.who).toBe("policy");
    expect(h.actorLane({ event: "SCHEDULE_DECISION", outcome: "approved", method: "auto", reason: "autoExecute" },
      { approval: null })).toBe("policy");
  });

  // WP-3 (F6): before WP-3 this asserted who === "human". An ApprovalRecord
  // establishes that an operator decision was recorded and its channel — not
  // who decided; a Dashboard decision's attribution is actor_kind "unknown".
  it("the same event is an operator decision, identity not established, when an ApprovalRecord exists", () => {
    const h = actorHarness();
    const st = { approval: { decision: "go", source: "dashboard", decidedAt: "2026-01-01T00:00:00Z",
      attribution: { decidedBy: { actorKind: "unknown", evidence: "shared_credential" } } } };
    const who = h.gateActor({ event: "SCHEDULE_DECISION", outcome: "approved", reason: "requireExecutionApproval" }, st);
    expect(who.who).toBe("operator");
    expect(who.src).toBe("dashboard");
    expect((who as { identity?: string }).identity).toBe("approver identity not established");
    expect(h.actorLane({ event: "SCHEDULE_DECISION", outcome: "approved" }, st)).toBe("human");
  });

  it("actions only a person can take stay in the operator lane; a runtime abort does not", () => {
    const h = actorHarness();
    for (const e of ["NODE_PAUSED", "NODE_RESUMED", "EXECUTION_RESUMED"]) {
      expect(h.actorLane({ event: e }, { approval: null })).toBe("human");
    }
    expect(h.actorLane({ event: "ABORTED", human_cancelled: true }, { approval: null })).toBe("human");
    expect(h.actorLane({ event: "ABORTED", reason: "plan approval rejected" }, { approval: null })).toBe("break");
  });

  it("verification and failure get their own lanes, distinct from agent activity", () => {
    const h = actorHarness();
    expect(h.actorLane({ event: "AUDIT_PASS" }, {})).toBe("check");
    expect(h.actorLane({ event: "AUDIT_UNVERIFIED" }, {})).toBe("check");
    expect(h.actorLane({ event: "NODE_FAILED" }, {})).toBe("break");
    expect(h.actorLane({ event: "NODE_BLOCKED" }, {})).toBe("break");
    expect(h.actorLane({ event: "NODE_STARTED" }, {})).toBe("machine");
  });
});

describe("FPX-STAGE-01 — stages come from the canonical plan, not from replay timing", () => {
  const PLAN = {
    executionId: "exec_fpx_0001", runId: "run_x", graphId: "graph_x",
    graph: {
      id: "graph_x",
      nodes: [
        { id: "n1", name: "Survey", description: "d", type: "research", config: { riskLevel: "L1", estimatedTokens: 10 } },
        { id: "n2", name: "Build A", description: "d", type: "code", config: { riskLevel: "L2", estimatedTokens: 20 } },
        { id: "n3", name: "Build B", description: "d", type: "code", config: { riskLevel: "L2", estimatedTokens: 20 } },
        { id: "n4", name: "Verify", description: "d", type: "test", config: { riskLevel: "L1", estimatedTokens: 10 } },
      ],
      edges: [
        { id: "e1", from: "n1", to: "n2", kind: "depends_on" },
        { id: "e2", from: "n1", to: "n3", kind: "depends_on" },
        { id: "e3", from: "n2", to: "n4", kind: "depends_on" },
        { id: "e4", from: "n3", to: "n4", kind: "depends_on" },
      ],
    },
  };

  it("parallel siblings share one stage even when they started seconds apart", () => {
    const h = stageHarness();
    const stages = h.stagesFromPlan(PLAN, { nodes: {} })!;
    expect(stages.map((s) => s.ids)).toEqual([["n1"], ["n2", "n3"], ["n4"]]);
  });

  it("every planned task appears, including ones that never started", () => {
    const h = stageHarness();
    const st = buildDashboardState([
      ev("PLAN_CREATED", 1, { goal: "g", risk_level: "L2", node_count: 4, nodes: ["n1", "n2", "n3", "n4"] }),
      ev("EXECUTION_STARTED", 2, {}),
      ev("NODE_STARTED", 3, { node_id: "n1", node_name: "Survey", node_type: "research", model: "m" }),
      ev("NODE_COMPLETED", 4, { node_id: "n1", node_name: "Survey", status: "success", tokens_used: 1 }),
    ], { executionId: "exec_fpx_0001" });
    const ids = h.stagesFromPlan(PLAN, st)!.flatMap((s) => s.ids);
    expect(ids.sort()).toEqual(["n1", "n2", "n3", "n4"]);
    // the projection alone only knows about n1
    expect(Object.keys(st.nodes)).toEqual(["n1"]);
  });

  it("a cyclic graph does not hang the derivation", () => {
    const h = stageHarness();
    const cyclic = {
      graph: {
        id: "g", nodes: [{ id: "a", name: "A", type: "code", config: {} }, { id: "b", name: "B", type: "code", config: {} }],
        edges: [{ id: "e1", from: "a", to: "b", kind: "depends_on" }, { id: "e2", from: "b", to: "a", kind: "depends_on" }],
      },
    };
    const stages = h.stagesFromPlan(cyclic, { nodes: {} });
    expect(stages).not.toBeNull();
    expect(stages!.flatMap((s) => s.ids).sort()).toEqual(["a", "b"]);
  });

  it("returns null when there is no canonical plan, so callers can fall back honestly", () => {
    const h = stageHarness();
    expect(h.stagesFromPlan(null, { nodes: {} })).toBeNull();
    expect(h.stagesFromPlan({ graph: null }, { nodes: {} })).toBeNull();
  });
});

describe("FPX-STAGE-02 — custody reports the worst thing that happened in a stage", () => {
  const st = buildDashboardState([
    ev("PLAN_CREATED", 1, { goal: "g", risk_level: "L2", node_count: 4, nodes: ["n1", "n2", "n3", "n4"] }),
    ev("EXECUTION_STARTED", 2, {}),
    ev("NODE_STARTED", 3, { node_id: "n1", node_name: "A", node_type: "code", model: "m" }),
    ev("NODE_COMPLETED", 4, { node_id: "n1", node_name: "A", status: "success", tokens_used: 1 }),
    ev("AUDIT_PASS", 5, { node_id: "n1", audit_layer: "static" }),
    ev("AUDIT_PASS", 6, { node_id: "n1", audit_layer: "llm_judge", overall_score: 90 }),
    ev("AUDIT_PASS", 7, { node_id: "n1", audit_layer: "consistency" }),
    ev("NODE_STARTED", 8, { node_id: "n2", node_name: "B", node_type: "code", model: "m" }),
    ev("NODE_FAILED", 9, { node_id: "n2", node_name: "B", error: "boom" }),
    ev("NODE_BLOCKED", 10, { node_id: "n3", node_name: "C", reason: "upstream_failed", blocked_by: "n2" }),
    ev("NODE_STARTED", 11, { node_id: "n4", node_name: "D", node_type: "code", model: "m" }),
  ], { executionId: "exec_fpx_0001" });

  it("a verified stage is ok, a failure is bad, a block is blk, work in flight is act", () => {
    const h = stageHarness();
    expect(h.custodyOf(st, ["n1"])).toBe("ok");
    expect(h.custodyOf(st, ["n2"])).toBe("bad");
    expect(h.custodyOf(st, ["n3"])).toBe("blk");
    expect(h.custodyOf(st, ["n4"])).toBe("act");
  });

  it("a stage containing one failure never reads as done", () => {
    const h = stageHarness();
    expect(h.custodyOf(st, ["n1", "n2"])).toBe("bad");
  });

  it("a stage nothing has reached is idle", () => {
    const h = stageHarness();
    expect(h.custodyOf(st, ["nX"])).toBe("idle");
  });

  it("a completed-but-unverified stage is uncertain, not ok", () => {
    const h = stageHarness();
    expect(h.custodyOf(unverifiedRun(), ["n1"])).toBe("unk");
    expect(h.custodyOf(noEvidenceRun(), ["n1"])).toBe("unk");
  });
});

describe("FPX-LIVE-01 — 'Live' is only claimed when it is true", () => {
  it("a project the stream does not follow is reported as refreshed, not live", () => {
    const h = freshnessHarness();
    h.app.conn = "connected";
    h.app.project = "sentinel-platform";
    h.app.projectStreamed = "atlas-payments";
    const f = h.freshness();
    expect(f.key).toBe("refreshed");
    expect(f.word).not.toMatch(/live/i);
    expect(f.hint).toMatch(/canonical/i);
  });

  it("the startup project is live", () => {
    const h = freshnessHarness();
    h.app.conn = "connected";
    h.app.project = "atlas-payments";
    h.app.projectStreamed = "atlas-payments";
    expect(h.freshness().key).toBe("live");
  });

  it("a disconnected socket is never live", () => {
    const h = freshnessHarness();
    h.app.conn = "disconnected";
    expect(h.freshness().key).toBe("offline");
  });

  it("a completed or aborted run is not a live run, whatever the socket says", () => {
    const h = freshnessHarness();
    expect(h.runIsLive(verifiedRun())).toBe(false);
    expect(h.runIsLive({ phase: "aborted", nodes: { n1: { status: "RUNNING" } } })).toBe(false);
    expect(h.runIsLive({ phase: "executing", nodes: { n1: { status: "RUNNING" } } })).toBe(true);
    expect(h.runIsLive({ phase: "review", nodes: {} })).toBe(false);
  });

  it("a run between two tasks is still live", () => {
    const h = freshnessHarness();
    expect(h.runIsLive({ phase: "executing", nodes: { n1: { status: "COMPLETED" }, n2: { status: "PENDING" } } })).toBe(true);
  });

  it("a run stalled behind a failure is NOT live, even though the phase never leaves executing", () => {
    const h = freshnessHarness();
    expect(h.runIsLive({ phase: "executing",
      nodes: { n1: { status: "COMPLETED" }, n2: { status: "FAILED" }, n3: { status: "BLOCKED" } } })).toBe(false);
    expect(h.runIsLive({ phase: "executing",
      nodes: { n1: { status: "COMPLETED" }, n2: { status: "BLOCKED" } } })).toBe(false);
  });
});

describe("FPX-NAME-01 — a task is never shown as a bare node id when the plan names it", () => {
  const PLAN = {
    executionId: "exec_fpx_0001", runId: "run_x", graphId: "graph_x",
    graph: {
      id: "graph_x",
      nodes: [
        { id: "n1", name: "Survey the surface", description: "d", type: "research", config: { riskLevel: "L1" } },
        { id: "n2", name: "Rebuild the snapshot", description: "d", type: "code", config: { riskLevel: "L3" } },
      ],
      edges: [{ id: "e1", from: "n1", to: "n2", kind: "depends_on" }],
    },
  };
  interface NameHarness {
    app: Record<string, unknown>;
    nameOf: (id: string, st: unknown) => string;
  }
  function nameHarness(): NameHarness {
    const src = [
      "const app = { runId:'exec_fpx_0001', plan:null, planFor:'exec_fpx_0001' };",
      fnSource("planTasks"),
      fnSource("taskPlanned"),
      fnSource("nameOf"),
      "return { app, nameOf };",
    ].join("\n");
    return new Function(src)() as NameHarness;
  }

  it("falls back to the canonical plan when the projection carries no name", () => {
    const h = nameHarness();
    h.app.plan = PLAN;
    // a node the scheduler blocked: present in the projection, but unnamed
    expect(h.nameOf("n2", { nodes: { n2: { nodeId: "n2", name: "", status: "BLOCKED" } } }))
      .toBe("Rebuild the snapshot");
  });

  it("prefers the projection's own name when it has one", () => {
    const h = nameHarness();
    h.app.plan = PLAN;
    expect(h.nameOf("n1", { nodes: { n1: { nodeId: "n1", name: "Live name" } } })).toBe("Live name");
  });

  it("falls back to the id only when nothing names the task", () => {
    const h = nameHarness();
    h.app.plan = null;
    expect(h.nameOf("n9", { nodes: {} })).toBe("n9");
  });

  it("does not read a plan belonging to a different run", () => {
    const h = nameHarness();
    h.app.plan = PLAN;
    h.app.planFor = "some_other_execution";
    expect(h.nameOf("n2", { nodes: {} })).toBe("n2");
  });
});

describe("FPX-TRUST-01 — a run-level verdict is only claimed for a settled run", () => {
  interface PanelHarness {
    app: Record<string, unknown>;
    trustPanel: (s: unknown) => string;
  }
  function panelHarness(): PanelHarness {
    const src = [
      "const app = { runs:[], runId:'exec_fpx_0001', plan:null, planFor:null, selected:null };",
      "const esc = (s) => s == null ? '' : String(s).replace(/[&<>\"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));",
      "const svg = () => '';",
      "const fmtUsd = (v) => '$' + Number(v||0).toFixed(2);",
      "const fmtInt = (v) => String(v||0);",
      fnSource("planTasks"),
      fnSource("taskPlanned"),
      fnSource("nameOf"),
      constObjSource("REASON_TEXT"),
      // PA-8 subject-aware standing and the "What was checked" block.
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
      constObjSource("SEAL_WORD").replace("const SEAL_WORD", "const SEAL_WORD"),
      fnSource("evSeg"),
      fnSource("runStanding"),
      fnSource("layerVerdict"),
      fnSource("plannedCompletion"),
      fnSource("trustPanel"),
      "return { app, trustPanel };",
    ].join("\n");
    return new Function(src)() as PanelHarness;
  }

  it("a completed VERIFIED run reports its standing and score", () => {
    const h = panelHarness();
    const st = verifiedRun();
    h.app.runs = [{ executionId: st.executionId, verificationState: "VERIFIED", reasonCode: "verified_pass", qualityScore: 99, badge: "Platinum" }];
    h.app.runId = st.executionId;
    const html = h.trustPanel(st);
    expect(html).toContain("Verified");
    expect(html).toContain("99");
    expect(html).toContain("Platinum");
  });

  it("a run that failed reports no run-level verdict at all", () => {
    const h = panelHarness();
    const st = buildDashboardState([
      ev("PLAN_CREATED", 1, { goal: "g", risk_level: "L3", node_count: 2, nodes: ["n1", "n2"] }),
      ev("EXECUTION_STARTED", 2, {}),
      ev("NODE_STARTED", 3, { node_id: "n1", node_name: "One", node_type: "code", model: "m" }),
      ev("NODE_COMPLETED", 4, { node_id: "n1", node_name: "One", status: "success", tokens_used: 1 }),
      ev("NODE_STARTED", 5, { node_id: "n2", node_name: "Two", node_type: "code", model: "m" }),
      ev("NODE_FAILED", 6, { node_id: "n2", node_name: "Two", error: "boom" }),
    ], { executionId: "exec_fpx_0001" });
    h.app.runs = [{ executionId: "exec_fpx_0001", verificationState: "UNKNOWN_LEGACY", reasonCode: "legacy_no_evidence", qualityScore: 0, badge: "" }];
    const html = h.trustPanel(st);
    expect(st.phase).not.toBe("complete");
    expect(html).toContain("Not established yet");
    expect(html).not.toContain("RECORDED SCORE");
    expect(html).not.toContain("Recorded score");
  });
});
