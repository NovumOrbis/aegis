/**
 * WP-1A — trust truthfulness corrective (F9, F10, C1-RJ2; F8 boundary).
 *
 * Shape of the C1-R1 run, rebuilt synthetically (no runtime record copied):
 * a planVersion 3 plan with an implement node n1 (declared files range.js,
 * test/range.test.js) and a review node n2 with no declared files. n1's model
 * review is bound to its captured files through an authenticated receipt; n2's
 * is response-only, and n2's response claims checks "per git status" although
 * it held no Bash capability. The run is VERIFIED / Platinum 100.
 *
 * Core: `deriveVerificationScope` and the canvas summary. Dashboard: the REAL
 * shipped functions lifted out of `bin/dashboard.html`, over projections built
 * by `buildDashboardState` / `projectVerificationSubject`.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from "vitest";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "fs";
import { execFileSync } from "child_process";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { buildDashboardState } from "./dashboard-state.js";
import { buildCanvasState, type ExecutionSummary } from "./canvas-state.js";
import { projectVerificationSubject } from "./governance-view.js";
import { deriveNodeVerification, deriveVerificationScope, type VerificationEvidence } from "./verification-state.js";
import { ARTIFACT_SUBJECT_KIND, ARTIFACT_SUBJECT_VERSION } from "./artifact-scope.js";
import { manifestDigest, sha256Hex } from "./artifact-subject.js";
import { reviewerInvocationCallId } from "./agent-invocation.js";
import { AuditLog, type AuditEvent, type EventType } from "./audit-log.js";
import { spawn, type ChildProcess } from "child_process";
import { request as httpGet } from "http";
import { contextForProject, ensureProjectDirs, saveProjectConfig, type ProjectContext } from "./project-context.js";
import { createRun, getRun, patchRun, rebuildRun, rebuildRunReadOnly, type RunRecord } from "./run-store.js";
import { getRunState } from "./orchestration-runtime.js";
import { deriveRunVerificationScope } from "./verification-state.js";

const HTML = readFileSync(new URL("../bin/dashboard.html", import.meta.url), "utf8");

function fnSource(name: string): string {
  const start = HTML.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found in dashboard.html`);
  return HTML.slice(start, HTML.indexOf("\n}\n", start) + 2);
}
function constObjSource(name: string): string {
  const start = HTML.indexOf(`const ${name} = {`);
  if (start < 0) throw new Error(`const ${name} not found in dashboard.html`);
  return HTML.slice(start, HTML.indexOf("\n};", start) + 3);
}
function constLineSource(name: string): string {
  const start = HTML.indexOf(`const ${name} =`);
  if (start < 0) throw new Error(`const ${name} not found in dashboard.html`);
  return HTML.slice(start, HTML.indexOf(";\n", start) + 1);
}

// ─── Synthetic C1-R1-shaped evidence ─────────────────────────────────────────

const EXEC = "exec_wp1a00000001";
const PLAN_HASH = "a".repeat(64);
const DECISION = "b".repeat(64);
const SCOPE = ["range.js", "test/range.test.js"];
const N1_RESPONSE = "Added clamp(n, min, max) to range.js and three test cases to test/range.test.js.";
const N2_RESPONSE = "Review result: PASS. No other files were touched (per git status); no dependencies were added.";

type Raw = Record<string, unknown> & { event: string; seq: number };
const toEvents = (raw: Raw[]): AuditEvent[] => raw.map(r => ({
  ts: new Date(1790000000000 + r.seq * 1000).toISOString(), execution_id: EXEC, ...r,
} as unknown as AuditEvent));

const FILES = SCOPE.map((path, i) => ({ path, sha256: sha256Hex(`content ${i}`), bytes: 10 + i }));
const MANIFEST_SHA = manifestDigest({
  kind: ARTIFACT_SUBJECT_KIND, version: ARTIFACT_SUBJECT_VERSION,
  files: FILES.map(f => ({ ...f, status: "captured" as const })),
});
const CAPTURE = {
  kind: ARTIFACT_SUBJECT_KIND, version: ARTIFACT_SUBJECT_VERSION, status: "captured",
  files: FILES.map(f => ({ path: f.path, status: "captured", sha256: f.sha256, bytes: f.bytes })),
  manifest_sha256: MANIFEST_SHA,
};
const INPUT_DIGEST = "c".repeat(64);
const REVIEWER = (callId: string) => ({
  reviewer_role: "audit_judge", reviewer_model_id_attempted: "claude-opus-4-8",
  reviewer_model_id_invoked: "claude-opus-4-8", reviewer_call_id: callId,
  reviewer_runtime_class: "claude", policy_decision_id: DECISION, independent_review_suitable: "UNKNOWN",
});
const LAYERS3 = ["static", "llm_judge", "consistency"];

interface Shape {
  n1Capture?: boolean;          // NODE_COMPLETED(n1) carries the captured subject
  tamperManifest?: boolean;     // the receipt's manifest digest does not recompute
  n2Judge?: "pass" | "timeout"; // n2's model review outcome
  end?: "completed" | "aborted_after_n1" | "completed_missing_n2";
}

function c1r1(shape: Shape = {}): Raw[] {
  const { n1Capture = true, tamperManifest = false, n2Judge = "pass", end = "completed" } = shape;
  const raw: Raw[] = [
    { event: "PLAN_CREATED", seq: 6, goal: "Add clamp", risk_level: "L2", node_count: 2, nodes: ["n1", "n2"],
      plan_hash: PLAN_HASH, plan_version: 3, node_types: { n1: "implement", n2: "review" }, artifact_scope: { n1: SCOPE } },
    // WP-3 R4 (EXT-01): runtime-realistic gate — the runtime writes the bound request before the decision.
    { event: "SCHEDULE_DECISION", seq: 7, gate: "plan_approval", outcome: "pending", method: "human", plan_hash: PLAN_HASH, decision_id: DECISION },
    { event: "SCHEDULE_DECISION", seq: 8, gate: "plan_approval", outcome: "approved", method: "human", plan_hash: PLAN_HASH, decision_id: DECISION },
    { event: "EXECUTION_STARTED", seq: 10, plan_hash: PLAN_HASH, decision_id: DECISION },
    { event: "NODE_STARTED", seq: 13, node_id: "n1", node_name: "Implement clamp and tests", node_type: "implement", model: "claude-sonnet-4-6" },
    { event: "NODE_COMPLETED", seq: 15, node_id: "n1", node_name: "Implement clamp and tests", status: "completed", tokens_used: 916,
      model: "claude-sonnet-4-6", output_preview: N1_RESPONSE, output_sha256: sha256Hex(N1_RESPONSE),
      ...(n1Capture ? { artifact_capture: CAPTURE } : {}) },
  ];
  if (end === "aborted_after_n1") {
    raw.push(
      { event: "NODE_STARTED", seq: 17, node_id: "n2", node_name: "Review clamp implementation and tests", node_type: "review", model: "claude-sonnet-4-6" },
      { event: "ABORTED", seq: 18, reason: "operator cancelled", plan_hash: PLAN_HASH, decision_id: DECISION },
    );
    return raw;
  }
  if (end !== "completed_missing_n2") {
    raw.push(
      { event: "NODE_STARTED", seq: 17, node_id: "n2", node_name: "Review clamp implementation and tests", node_type: "review", model: "claude-sonnet-4-6" },
      { event: "NODE_COMPLETED", seq: 19, node_id: "n2", node_name: "Review clamp implementation and tests", status: "completed", tokens_used: 511,
        model: "claude-sonnet-4-6", output_preview: N2_RESPONSE, output_sha256: sha256Hex(N2_RESPONSE) },
    );
  }
  const n1Call = "rc_n1";
  raw.push(
    { event: "AUDIT_PASS", seq: 21, node_id: "n1", audit_layer: "static", checks_passed: ["non_empty"], checks_failed: [] },
    { event: "AUDIT_PASS", seq: 24, node_id: "n1", audit_layer: "llm_judge", overall_score: 100, reviewer_model: "claude-opus-4-8",
      verification_state: "VERIFIED", reason_code: "verified_pass", required_layers: LAYERS3, layers_run: ["static", "llm_judge"],
      reviewer_provenance: REVIEWER(n1Call), node_completed_seq: 15, reviewer_input_digest: INPUT_DIGEST,
      invocation_provenance: {
        input_digest: INPUT_DIGEST,
        invocation_call_id: reviewerInvocationCallId({ policy_decision_id: DECISION, node_id: "n1", reviewer_call_id: n1Call }, INPUT_DIGEST),
      },
      verification_subject: {
        kind: ARTIFACT_SUBJECT_KIND, version: ARTIFACT_SUBJECT_VERSION, files: FILES,
        manifest_sha256: tamperManifest ? "d".repeat(64) : MANIFEST_SHA, response_sha256: sha256Hex(N1_RESPONSE),
      } },
  );
  if (end !== "completed_missing_n2") {
    raw.push({ event: "AUDIT_PASS", seq: 25, node_id: "n2", audit_layer: "static", checks_passed: ["non_empty"], checks_failed: [] });
    raw.push(n2Judge === "pass"
      ? { event: "AUDIT_PASS", seq: 28, node_id: "n2", audit_layer: "llm_judge", overall_score: 95, reviewer_model: "claude-opus-4-8",
          verification_state: "VERIFIED", reason_code: "verified_pass", required_layers: LAYERS3, layers_run: ["static", "llm_judge"],
          reviewer_provenance: REVIEWER("rc_n2") }
      : { event: "AUDIT_UNVERIFIED", seq: 28, node_id: "n2", audit_layer: "llm_judge", verification_state: "UNVERIFIED",
          reason_code: "reviewer_timeout", reason: "timed out", required_layers: LAYERS3, layers_run: ["static"],
          reviewer_provenance: REVIEWER("rc_n2") });
  }
  raw.push(
    { event: "AUDIT_PASS", seq: 29, node_id: "*", audit_layer: "consistency", issues: [] },
    { event: "EXECUTION_COMPLETED", seq: 30, total_tokens: 0, duration_seconds: 70, nodes_completed: end === "completed_missing_n2" ? 1 : 2, nodes_failed: 0 },
  );
  return raw;
}

// ─── Dashboard harness ───────────────────────────────────────────────────────

interface Standing { key: string; label: string; tone: string; state: string | null; blurb: string; scope: unknown }
interface Harness {
  app: Record<string, unknown>;
  standingOf: (src: unknown, mode?: unknown) => Standing;
  openSubjectMode: () => string | null;
  trustPanel: (s: unknown) => string;
  companionFor: (s: unknown, mode: string) => string;
  standingColumn: (items: unknown[]) => string;
  verificationSubjectBlock: () => string;
  taskState: (n: unknown, view?: unknown) => { g: string; w: string };
  LAYERS: string[][];
  REASON_TEXT: Record<string, string>;
  plannedCompletion: (s: unknown) => { known: boolean; why?: string; planned: string[] | null; completed: string[] };
  runStanding: (s: unknown) => unknown;
  leadOutcome: (s: unknown, r: unknown) => string;
  leadStopped: (s: unknown, r: unknown) => string;
  reality: (s: unknown) => unknown;
  trustCaveat: (stand: unknown, mode: string) => string;
}
function harness(): Harness {
  const src = [
    "const app = { runs:[], runId:null, events:[], governance:null, sub:'lead', plan:null, planFor:null, selected:null, agg:null };",
    "const esc = (s) => s == null ? '' : String(s).replace(/[&<>\"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));",
    "const svg = () => '';",
    "const stagesOf = () => [];",
    "const fact = (k, v) => `<span class=\"f\">${k}: ${v}</span>`;",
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
    fnSource("companionFor"),
    fnSource("standingColumn"),
    fnSource("runEvidence"),
    constLineSource("standGlyph"),
    fnSource("leadOutcome"),
    fnSource("leadStopped"),
    fnSource("trustCaveat"),
    "return { trustCaveat, app, standingOf, openSubjectMode, trustPanel, companionFor, standingColumn, verificationSubjectBlock, taskState, LAYERS, REASON_TEXT, plannedCompletion, runStanding, leadOutcome, leadStopped, reality };",
  ].join("\n");
  return new Function(src)() as Harness;
}

interface Opened { h: Harness; s: Record<string, unknown> & { nodes: Record<string, unknown> }; summary: ExecutionSummary; events: AuditEvent[] }
/** Open a run as the page holds it: replayed events, the canvas summary, the governance subject. */
function open(raw: Raw[]): Opened {
  const h = harness();
  const events = toEvents(raw);
  const s = buildDashboardState(events, { executionId: EXEC }) as unknown as Opened["s"];
  const summary = buildCanvasState(events, "wp1a").executions[0]!;
  h.app.runId = EXEC;
  h.app.events = events;
  h.app.runs = [summary];
  h.app.governance = { executionId: EXEC, verificationSubject: projectVerificationSubject(events) };
  return { h, s, summary, events };
}
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#39;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");

// ═════════════════════════════════════════════════════════════════════════════

describe("WP-1A · F9 — verification scope comes from per-task evidence", () => {
  it("A. a valid artifact-bound n1 keeps VERIFIED over its declared files", () => {
    const events = toEvents(c1r1()) as unknown as VerificationEvidence[];
    expect(deriveNodeVerification("n1", events)).toMatchObject({ state: "VERIFIED", reasonCode: "verified_pass" });
    expect(deriveVerificationScope(events).declaredArtifactNodeIds).toEqual(["n1"]);
    const sub = projectVerificationSubject(toEvents(c1r1())).nodes.find(n => n.nodeId === "n1")!;
    expect(sub).toMatchObject({ verificationState: "VERIFIED", reasonCode: "verified_pass" });
  });

  it("B. a valid response-only n2 is scoped to its response", () => {
    const events = toEvents(c1r1()) as unknown as VerificationEvidence[];
    expect(deriveNodeVerification("n2", events)).toMatchObject({ state: "VERIFIED", reasonCode: "verified_pass" });
    expect(deriveVerificationScope(events).responseOnlyNodeIds).toEqual(["n2"]);
    const { h, s } = open(c1r1());
    expect(h.taskState((s.nodes as Record<string, unknown>)["n2"], s).w).not.toMatch(/declared files/);
    expect(text(h.verificationSubjectBlock())).toMatch(/n2: response only — reviewed on the returned response, no files were captured for this task\./);
  });

  it("C. a mixed n1/n2 run never claims whole-run artifact verification, even at Platinum 100", () => {
    const { h, s, summary } = open(c1r1());
    expect(summary).toMatchObject({ status: "completed", verificationState: "VERIFIED", badge: "Platinum", qualityScore: 100 });
    expect(summary.verificationScope).toEqual({
      kind: "mixed", declaredArtifactNodeIds: ["n1"], responseOnlyNodeIds: ["n2"], unestablishedNodeIds: [],
    });
    for (const st of [h.standingOf(summary), h.standingOf(summary, h.openSubjectMode())]) {
      expect(st.key).toBe("verifiedMixed");
      expect(st.label).toBe("Verified per task — declared files for n1; response only for n2");
      expect(st.label).not.toBe("Verified — declared files as captured");
    }
    const panel = text(h.trustPanel(s));
    expect(panel).toContain("Verified per task — declared files for n1; response only for n2");
    expect(panel).toContain("Platinum");
    expect(panel).toContain("They do not mean every task was verified against files: n2 was reviewed on the returned response only.");
    expect(panel).not.toMatch(/every file the approved plan declared for each task/);
    // No run-level reason sentence reads as "all files" or "all response".
    expect(panel).not.toMatch(/examined the declared files exactly as captured when the task completed|The repository files were not inspected/);
    // The overview column counts it as mixed, not as fully file-verified.
    const col = text(h.standingColumn([{ s: summary, d: s }]));
    expect(col).toContain("Verified, scope differs by task 1");
    expect(col).not.toContain("Declared files verified");
  });

  it("D. missing or broken verification-subject evidence is never upgraded", () => {
    for (const shape of [{ n1Capture: false }, { tamperManifest: true }] as Shape[]) {
      const events = toEvents(c1r1(shape)) as unknown as VerificationEvidence[];
      expect(deriveNodeVerification("n1", events).state).toBe("UNVERIFIED");
      const scope = deriveVerificationScope(events);
      expect(scope).toMatchObject({ kind: "not_established", declaredArtifactNodeIds: [], unestablishedNodeIds: ["n1"] });
      const { h, s, summary } = open(c1r1(shape));
      expect(summary.verificationState).toBe("UNVERIFIED");
      expect(summary.badge).not.toBe("Platinum");
      const panel = text(h.trustPanel(s));
      expect(panel).not.toMatch(/declared files as captured, and accepted|Verified per task|Verified — declared/);
    }
    const h = harness();
    // A VERIFIED summary whose scope evidence is absent, malformed, or another run's: no scope is claimed.
    const bare = { executionId: EXEC, verificationState: "VERIFIED", reasonCode: "verified_pass", qualityScore: 100, badge: "Platinum",
      verificationSubject: "declared_artifacts_snapshot" };
    expect(h.standingOf(bare)).toMatchObject({ key: "verifiedUnscoped", tone: "unk", label: "Verified verdict recorded — scope not established" });
    expect(h.standingOf({ ...bare, verificationScope: { kind: "declared_artifacts" } }).key).toBe("verifiedUnscoped");
    h.app.governance = { executionId: "exec_other", verificationSubject: projectVerificationSubject(toEvents(c1r1())) };
    expect(h.standingOf(bare, "declared_artifacts_snapshot").key).toBe("verifiedUnscoped");
    // An aggregate VERIFIED that per-task evidence contradicts stays unscoped.
    const contradicted = { ...bare, verificationScope: { kind: "not_established", declaredArtifactNodeIds: [], responseOnlyNodeIds: ["n2"], unestablishedNodeIds: ["n1"] } };
    expect(h.standingOf(contradicted).key).toBe("verifiedUnscoped");
    expect(HTML).not.toContain("const STANDING_MEANS"); // F5 A0 C-RL-STANDING removed the run-level standing sentence (externally accepted)
  });

  it("historical audit records are read, not rewritten", () => {
    const events = toEvents(c1r1());
    const before = JSON.stringify(events);
    deriveVerificationScope(events as unknown as VerificationEvidence[]);
    buildCanvasState(events, "wp1a");
    open(c1r1()).h.trustPanel(buildDashboardState(events, { executionId: EXEC }));
    expect(JSON.stringify(events)).toBe(before);
  });
});

describe("WP-1A · F10 — reviewer independence is not established", () => {
  it("E. UNKNOWN independence never renders as an independent or qualified reviewer", () => {
    const { h, s } = open(c1r1());
    const html = h.trustPanel(s);
    const panel = text(html);
    expect(panel).toContain("claude-opus-4-8");
    expect(html).toContain("independence not established");
    // F5 A0 accepted copy (Reviewer trust-panel sentence)
    expect(panel).toContain("the review model’s independence from the worker has not been established (recorded independence field: UNKNOWN).");
    expect(panel).not.toMatch(/independent review(er)?\b(?! model)/i);
    expect(panel).not.toMatch(/independently qualified|SUITABLE/);
    expect(h.LAYERS.find(l => l[0] === "llm_judge")![1]).toBe("Model review");
    expect(h.LAYERS.find(l => l[0] === "llm_judge")![2]).toMatch(/independence from the worker has not been established/);
    for (const t of Object.values(h.REASON_TEXT)) expect(t).not.toMatch(/independent/i);
    expect(HTML).not.toContain("const STANDING_MEANS"); // F5 A0 C-RL-STANDING removed the run-level standing sentence (externally accepted)
    // No record at all: still not established, and nothing recorded is invented.
    const bare = open(c1r1());
    bare.h.app.events = [];
    expect(text(bare.h.trustPanel(bare.s))).toContain("the review model’s independence from the worker has not been established.");
  });

  it("the shipped page carries no independence claim anywhere", () => {
    expect(HTML).not.toMatch(/independent review|independent reviewer|Independent review/);
  });
});

describe("WP-1A · C1-RJ2 — completion wording follows lifecycle evidence", () => {
  it("F. a complete, verified run keeps truthful success wording", () => {
    const { h, s } = open(c1r1());
    expect(s.phase).toBe("complete");
    const panel = text(h.trustPanel(s));
    expect(panel).toContain("All 2 planned tasks completed.");
    expect(panel).not.toContain("The work completed");
  });

  it("G. a complete but UNVERIFIED run states completion and the verification limitation", () => {
    const { h, s, summary } = open(c1r1({ n2Judge: "timeout" }));
    expect(summary.verificationState).toBe("UNVERIFIED");
    const panel = text(h.trustPanel(s));
    expect(panel).toContain("All 2 planned tasks completed.");
    expect(HTML).not.toContain("const STANDING_MEANS"); // F5 A0 C-RL-STANDING removed the run-level standing sentence (externally accepted)
    expect(HTML).not.toContain("capped below the top band"); // F5 A0 C-RL-4777 removed the run-level cap sentence (externally accepted)
    expect(panel).not.toContain("The work completed");
  });

  it("H. partial execution then abort never claims the work completed", () => {
    const { h, s } = open(c1r1({ end: "aborted_after_n1" }));
    expect(s.phase).toBe("aborted");
    const html = h.companionFor(s, "stopped");
    const panel = text(html);
    expect(html).not.toContain("data-pre-execution");
    expect(panel).toContain("This run was stopped after 1 of 2 planned tasks completed; the rest did not complete.");
    expect(panel).not.toMatch(/The work completed|All 2 planned tasks completed/);
  });

  it("H'. a completion event without every task completed does not establish completion", () => {
    const { h, s } = open(c1r1({ end: "completed_missing_n2" }));
    expect(s.phase).toBe("complete");
    const panel = text(h.trustPanel(s));
    expect(panel).toContain("The recorded events do not establish that every planned task completed (1 of 2 planned tasks recorded as completed).");
    expect(panel).not.toMatch(/The work completed|All 2 planned tasks completed/);
  });

  it("I. a pre-execution rejection keeps the RJ1 panel", () => {
    const raw: Raw[] = [
      c1r1()[0]!,
      { event: "SCHEDULE_DECISION", seq: 8, gate: "plan_approval", outcome: "pending", method: "human", plan_hash: PLAN_HASH, decision_id: DECISION },
      { event: "SCHEDULE_DECISION", seq: 9, gate: "plan_approval", outcome: "rejected", method: "human", plan_hash: PLAN_HASH, decision_id: DECISION, source: "dashboard" },
      { event: "ABORTED", seq: 10, reason: "plan approval rejected", plan_hash: PLAN_HASH, decision_id: DECISION },
    ];
    const { h, s } = open(raw);
    const html = h.companionFor(s, "stopped");
    expect(html).toContain('data-pre-execution="rejection_recorded"');
    expect(text(html)).toContain("Plan approval rejection recorded");
    expect(text(html)).toContain("The available event evidence does not fully establish whether task execution or model review occurred.");
    expect(text(html)).not.toMatch(/The work completed|planned tasks? completed|Verified/);
  });
});

describe("WP-1A · F8 boundary — response-only claims are not execution evidence", () => {
  it("J. n2's claimed 'per git status' check is never reported as a proven tool action", () => {
    const { h, s, summary } = open(c1r1());
    // The claim exists only inside n2's response; nothing upgrades it.
    expect(summary.verificationScope.declaredArtifactNodeIds).not.toContain("n2");
    expect(summary.verificationScope.responseOnlyNodeIds).toEqual(["n2"]);
    const block = text(h.verificationSubjectBlock());
    expect(block).toContain("Any command, check or file action its response reports is a claim, not execution evidence.");
    const panel = text(h.trustPanel(s));
    expect(HTML).not.toContain("const STANDING_MEANS"); // F5 A0 C-RL-STANDING removed the run-level standing sentence (externally accepted)
    expect(panel).not.toMatch(/git status (was|has been) (run|executed|verified)|tool action(s)? verified|verified tool/i);
    // A wholly response-only run says the same.
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// WP-1A R1 — independent-review corrective (C1–C4)
// ═════════════════════════════════════════════════════════════════════════════

/** Insert extra raw events, keeping seq order. */
const withEvents = (raw: Raw[], extra: Raw[]): Raw[] => [...raw, ...extra].sort((a, b) => a.seq - b.seq);
const NOT_ALL = /All 2 planned tasks completed|2 of 2 planned tasks completed/;

describe("WP-1A R1 · C1 — completion is matched to the bound plan by exact task id", () => {
  it("A. n1 completed + a '*' completion + n2 missing is NOT all completed", () => {
    const raw = withEvents(c1r1({ end: "completed_missing_n2" }), [
      { event: "NODE_COMPLETED", seq: 20, node_id: "*", status: "completed", tokens_used: 0 },
    ]);
    const { h, s } = open(raw);
    expect(Object.values(s.nodes).filter(n => (n as { status: string }).status === "COMPLETED")).toHaveLength(2); // the raw count the defect used
    expect(h.plannedCompletion(s)).toMatchObject({ known: false });
    const panel = text(h.trustPanel(s));
    expect(panel).toContain("The recorded events do not establish which planned tasks completed.");
    expect(panel).not.toMatch(NOT_ALL);
    expect(text(h.leadOutcome(s, h.reality(s)))).toContain("Completion of the planned tasks is not established");
  });

  it("B. n1 completed + an unplanned node's completion + n2 missing is NOT all completed", () => {
    const raw = withEvents(c1r1({ end: "completed_missing_n2" }), [
      { event: "NODE_STARTED", seq: 16, node_id: "n9", node_name: "Stray", node_type: "review", model: "m" },
      { event: "NODE_COMPLETED", seq: 20, node_id: "n9", node_name: "Stray", status: "completed", tokens_used: 1 },
    ]);
    const { h, s } = open(raw);
    expect(h.plannedCompletion(s)).toMatchObject({ known: false });
    expect(text(h.trustPanel(s))).not.toMatch(NOT_ALL);
    expect(text(h.leadOutcome(s, h.reality(s)))).not.toMatch(NOT_ALL);
  });

  it("C. valid n1/n2 completion is complete", () => {
    const { h, s } = open(c1r1());
    expect(h.plannedCompletion(s)).toEqual({ known: true, planned: ["n1", "n2"], completed: ["n1", "n2"] });
    expect(text(h.trustPanel(s))).toContain("All 2 planned tasks completed.");
    expect(text(h.leadOutcome(s, h.reality(s)))).toContain("2 of 2 planned tasks completed");
  });

  it("D. duplicate NODE_COMPLETED records cannot stand in for a missing planned task", () => {
    const n1Done = c1r1().find(e => e.event === "NODE_COMPLETED" && e["node_id"] === "n1")!;
    const raw = withEvents(c1r1({ end: "completed_missing_n2" }), [
      { ...n1Done },                       // identical replay
      { ...n1Done, seq: 20 },              // a second record for the same task
    ]);
    const { h, s } = open(raw);
    expect(h.plannedCompletion(s)).toEqual({ known: true, planned: ["n1", "n2"], completed: ["n1"] });
    const panel = text(h.trustPanel(s));
    expect(panel).toContain("(1 of 2 planned tasks recorded as completed)");
    expect(panel).not.toMatch(NOT_ALL);
  });

  it("E. conflicting terminal evidence for a task never establishes full completion", () => {
    // n2 completed, then failed later: its latest terminal outcome is a failure.
    const failedLater = withEvents(c1r1(), [{ event: "NODE_FAILED", seq: 20, node_id: "n2", error: "late failure" }]);
    let o = open(failedLater);
    expect(o.h.plannedCompletion(o.s)).toMatchObject({ known: true, completed: ["n1"] });
    expect(text(o.h.trustPanel(o.s))).not.toMatch(NOT_ALL);
    // One seq carrying two different outcomes for the same task.
    const twoOutcomes = withEvents(c1r1(), [{ event: "NODE_FAILED", seq: 19, node_id: "n2", error: "x" }]);
    o = open(twoOutcomes);
    expect(o.h.plannedCompletion(o.s)).toMatchObject({ known: false });
    expect(text(o.h.trustPanel(o.s))).not.toMatch(NOT_ALL);
    // A completion record the projection does not agree with (the task restarted).
    const restarted = withEvents(c1r1(), [{ event: "NODE_STARTED", seq: 20, node_id: "n2", node_name: "again", node_type: "review", model: "m" }]);
    o = open(restarted);
    expect(o.h.plannedCompletion(o.s)).toMatchObject({ known: false });
    expect(text(o.h.trustPanel(o.s))).not.toMatch(NOT_ALL);
  });

  it("F. a missing or invalid plan binding never establishes completion", () => {
    const cases: Array<[string, (o: Opened) => void]> = [
      ["no PLAN_CREATED held", o => { o.h.app.events = (o.h.app.events as Raw[]).filter(e => e.event !== "PLAN_CREATED"); o.h.app.governance = null; }],
      ["'*' in the plan", o => { o.h.app.events = (o.h.app.events as Raw[]).map(e => e.event === "PLAN_CREATED" ? { ...e, nodes: ["n1", "*"] } : e); }],
      ["duplicate plan ids", o => { o.h.app.events = (o.h.app.events as Raw[]).map(e => e.event === "PLAN_CREATED" ? { ...e, nodes: ["n1", "n1"] } : e); }],
      ["node_count disagrees", o => { o.h.app.events = (o.h.app.events as Raw[]).map(e => e.event === "PLAN_CREATED" ? { ...e, node_count: 3 } : e); }],
      ["two different plans", o => { o.h.app.events = [...(o.h.app.events as Raw[]), { ...(o.h.app.events as Raw[])[0]!, seq: 31, nodes: ["n1"], node_count: 1 }]; }],
      ["bound plan disagrees", o => { o.h.app.governance = { executionId: EXEC, plan: { planHash: PLAN_HASH, nodes: [{ id: "n1" }, { id: "n3" }] } }; }],
      ["bound plan hash disagrees", o => { o.h.app.governance = { executionId: EXEC, plan: { planHash: "e".repeat(64), nodes: [{ id: "n1" }, { id: "n2" }] } }; }],
      ["no execution id", o => { delete (o.s as Record<string, unknown>)["executionId"]; }],
    ];
    for (const [name, mutate] of cases) {
      const o = open(c1r1());
      mutate(o);
      expect(o.h.plannedCompletion(o.s), name).toMatchObject({ known: false });
      expect(text(o.h.trustPanel(o.s)), name).not.toMatch(NOT_ALL);
    }
    // R2 (found in the live dashboard): a governance view with NO projected plan
    // graph (plan.nodes = []) is an absence, not a conflict — PLAN_CREATED decides.
    const noGraph = open(c1r1());
    noGraph.h.app.governance = { executionId: EXEC, plan: { planHash: null, nodes: [] } };
    expect(noGraph.h.plannedCompletion(noGraph.s)).toEqual({ known: true, planned: ["n1", "n2"], completed: ["n1", "n2"] });
    expect(text(noGraph.h.trustPanel(noGraph.s))).toContain("All 2 planned tasks completed.");
    // …but with no PLAN_CREATED held either, nothing is established.
    noGraph.h.app.events = (noGraph.h.app.events as Raw[]).filter(e => e.event !== "PLAN_CREATED");
    expect(noGraph.h.plannedCompletion(noGraph.s)).toMatchObject({ known: false });
    // A matching bound plan from the same execution keeps the valid result.
    const ok = open(c1r1());
    ok.h.app.governance = { executionId: EXEC, plan: { planHash: PLAN_HASH, nodes: [{ id: "n1" }, { id: "n2" }] } };
    expect(ok.h.plannedCompletion(ok.s)).toMatchObject({ known: true, completed: ["n1", "n2"] });
  });
});

describe("WP-1A R1 · C3 — run-specific governance needs a matching execution id", () => {
  it("G. a source without an execution id cannot consume another execution's governance evidence", () => {
    const h = harness();
    h.app.governance = { executionId: EXEC, verificationSubject: projectVerificationSubject(toEvents(c1r1())) };
    const anonymous = { verificationState: "VERIFIED", reasonCode: "verified_pass", qualityScore: 100, badge: "Platinum",
      verificationSubject: "declared_artifacts_snapshot" };
    expect(h.standingOf(anonymous, "declared_artifacts_snapshot")).toMatchObject({ key: "verifiedUnscoped", tone: "unk" });
    // Nor can a governance projection that carries no execution id.
    h.app.governance = { verificationSubject: projectVerificationSubject(toEvents(c1r1())) };
    expect(h.standingOf({ ...anonymous, executionId: EXEC }, "declared_artifacts_snapshot").key).toBe("verifiedUnscoped");
    // Matching ids on both sides keep the valid open-run projection.
    h.app.governance = { executionId: EXEC, verificationSubject: projectVerificationSubject(toEvents(c1r1())) };
    expect(h.standingOf({ ...anonymous, executionId: EXEC }, "declared_artifacts_snapshot").key).toBe("verifiedMixed");
    // runStanding never borrows identity from presentation state (app.runId).
    const { summary } = open(c1r1());
    h.app.runId = EXEC; h.app.runs = [summary];
    expect(h.runStanding({ nodes: {} })).toBeNull();
    expect(h.runStanding({ executionId: EXEC, nodes: {} })).toBe(summary);
    // The open run's own badge is tagged with the open run's id.
    expect(h.runStanding({ executionId: EXEC, badge: { badge: "Platinum", score: 100, verificationState: "VERIFIED" } }))
      .toMatchObject({ executionId: EXEC, badge: "Platinum" });
  });
});

describe("WP-1A R1 · C4 — the exported scope never contradicts the execution authority", () => {
  const n2Fail = (seq: number): Raw => ({ event: "AUDIT_FAIL", seq, node_id: "n2", audit_layer: "llm_judge", overall_score: 20,
    verification_state: "UNVERIFIED", reason_code: "verified_fail", required_layers: LAYERS3, layers_run: ["static", "llm_judge"],
    reviewer_provenance: REVIEWER("rc_n2_fail") });
  const n1Fail: Raw = { event: "AUDIT_FAIL", seq: 22, node_id: "n1", audit_layer: "llm_judge", overall_score: 10,
    verification_state: "UNVERIFIED", reason_code: "verified_fail", required_layers: LAYERS3, layers_run: ["static", "llm_judge"],
    reviewer_provenance: REVIEWER("rc_n1_fail") };

  it("H. FAIL then PASS (and PASS then FAIL) cannot export a positive scope", () => {
    // FAIL (27) before n2's PASS (28); PASS (28) before FAIL (28.5); n1 FAIL before its valid receipt.
    for (const raw of [withEvents(c1r1(), [n2Fail(27)]), withEvents(c1r1(), [n2Fail(28.5)]), withEvents(c1r1(), [n1Fail])]) {
      const events = toEvents(raw) as unknown as VerificationEvidence[];
      const scope = deriveVerificationScope(events);
      const summary = buildCanvasState(toEvents(raw), "wp1a").executions[0]!;
      expect(summary.verificationState).toBe("UNVERIFIED");
      expect(scope.kind).toBe("not_established");
      expect(summary.verificationScope.kind).toBe("not_established");
      expect(summary.badge).not.toBe("Platinum");
    }
    // The failed task itself is never listed as verified, in either order.
    const failThenPass = deriveVerificationScope(toEvents(withEvents(c1r1(), [n2Fail(27)])) as unknown as VerificationEvidence[]);
    expect(failThenPass.responseOnlyNodeIds).not.toContain("n2");
    expect(failThenPass.unestablishedNodeIds).toContain("n2");
    const artifactFailThenPass = deriveVerificationScope(toEvents(withEvents(c1r1(), [n1Fail])) as unknown as VerificationEvidence[]);
    expect(artifactFailThenPass.declaredArtifactNodeIds).not.toContain("n1");
    // A consistency failure is execution-wide negative evidence too.
    const consistencyFail = c1r1().map(e => e.audit_layer === "consistency" ? { ...e, event: "AUDIT_FAIL", issues: ["x"] } : e);
    expect(deriveVerificationScope(toEvents(consistencyFail) as unknown as VerificationEvidence[]).kind).toBe("not_established");
    // Valid success cases are preserved.
    expect(deriveVerificationScope(toEvents(c1r1()) as unknown as VerificationEvidence[]).kind).toBe("mixed");
  });
});

// ─── CLI (quality-score) — spawns bin/aegis.js over a synthetic signed log ────

const ROOT = join(dirname(new URL(import.meta.url).pathname), "..");
const CLI_SECRET = "wp1a-r1-cli-secret";
const cliDirs: string[] = [];
afterEach(() => { for (const d of cliDirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/**
 * WP-1A R2 (R2-D): the CLI and dashboard binaries run from a DISPOSABLE build —
 * `tsc --outDir <tmp>/dist` plus a copy of bin/ — so this file never rebuilds
 * the shared dist/ that other test files and spawned servers are reading.
 */
let isoRoot: string | null = null;
function isolatedBuild(): string {
  if (isoRoot !== null) return isoRoot;
  const dir = mkdtempSync(join(tmpdir(), "aegis-wp1a-iso-"));
  try {
    execFileSync(process.execPath, [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", join(ROOT, "tsconfig.json"),
      "--outDir", join(dir, "dist"), "--declaration", "false", "--declarationMap", "false", "--sourceMap", "false"], { stdio: "ignore" });
    cpSync(join(ROOT, "bin"), join(dir, "bin"), { recursive: true });
    copyFileSync(join(ROOT, "package.json"), join(dir, "package.json"));
    symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"), "dir");
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  isoRoot = dir;
  return dir;
}
afterAll(() => { if (isoRoot !== null) rmSync(isoRoot, { recursive: true, force: true }); isoRoot = null; });

/** Sign `raw` into a fresh log (seq re-assigned; receipt seq links re-mapped) and run quality-score. */
function qualityScore(raw: Raw[], executionId = EXEC): Record<string, unknown> {
  const dir = mkdtempSync(join(tmpdir(), "aegis-wp1a-r1-cli-"));
  cliDirs.push(dir);
  const logPath = join(dir, "audit-log.jsonl");
  const log = new AuditLog(logPath, CLI_SECRET);
  const seqMap = new Map<number, number>();
  for (const { event, seq, ...fields } of raw) {
    const linked = typeof fields["node_completed_seq"] === "number"
      ? { node_completed_seq: seqMap.get(fields["node_completed_seq"] as number) } : {};
    const written = log.append(event as EventType, EXEC, { ...fields, ...linked });
    seqMap.set(seq, written.seq as number);
  }
  const stdout = execFileSync(process.execPath, [join(isolatedBuild(), "bin", "aegis.js"), "quality-score", executionId], {
    env: { ...process.env, AEGIS_ROOT: dir, AEGIS_AUDIT_LOG: logPath, AEGIS_HMAC_SECRET: CLI_SECRET }, encoding: "utf8",
  });
  return JSON.parse(stdout) as Record<string, unknown>;
}

describe("WP-1A R1 · C2 — quality-score CLI qualifies its verification scope", () => {
  beforeAll(() => { isolatedBuild(); }, 180000);

  it("I. a mixed run keeps Platinum/100/VERIFIED but says MIXED VERIFICATION SCOPE", () => {
    const json = qualityScore(c1r1());
    expect(json).toMatchObject({ badge: "Platinum", score: 100, verification_state: "VERIFIED" });
    const scope = json["verification_scope"] as Record<string, unknown>;
    expect(scope).toMatchObject({
      kind: "mixed", label: "MIXED VERIFICATION SCOPE",
      declared_artifact_node_ids: ["n1"], response_only_node_ids: ["n2"], unestablished_node_ids: [],
    });
    expect(scope["note"]).toMatch(/do not mean the whole run was verified against files/);
    expect(scope["note"]).toMatch(/claim, not execution evidence/);
    expect(json["summary"]).toBe("🏆 Platinum — 100/100 · MIXED VERIFICATION SCOPE");
  });

  it("J. missing or insufficient scope evidence never overclaims", () => {
    // Unknown execution id: no events at all.
    let json = qualityScore(c1r1(), "exec_wp1a_absent");
    expect((json["verification_scope"] as Record<string, unknown>)).toMatchObject({
      kind: "not_established", label: "VERIFICATION SCOPE NOT ESTABLISHED", declared_artifact_node_ids: [], response_only_node_ids: [] });
    // n1's captured subject is missing: not verified, no scope.
    json = qualityScore(c1r1({ n1Capture: false }));
    expect(json["verification_state"]).toBe("UNVERIFIED");
    expect(json["badge"]).not.toBe("Platinum");
    expect((json["verification_scope"] as Record<string, unknown>)["kind"]).toBe("not_established");
    expect(json["summary"]).toMatch(/VERIFICATION SCOPE NOT ESTABLISHED$/);
    // FAIL then PASS: no positive scope.
    json = qualityScore(withEvents(c1r1(), [{ event: "AUDIT_FAIL", seq: 27, node_id: "n2", audit_layer: "llm_judge",
      verification_state: "UNVERIFIED", reason_code: "verified_fail", required_layers: LAYERS3, layers_run: ["static", "llm_judge"] }]));
    expect((json["verification_scope"] as Record<string, unknown>)).toMatchObject({ kind: "not_established", declared_artifact_node_ids: [], response_only_node_ids: [] });
    // A response-only plan is never described as file verification.
    const responseOnly = c1r1().filter(e => !(e.event === "AUDIT_PASS" && e["node_id"] === "n1" && e["audit_layer"] === "llm_judge"))
      .map(e => e.event === "PLAN_CREATED" ? { ...e, plan_version: 2, artifact_scope: undefined } : e)
      .concat([{ event: "AUDIT_PASS", seq: 24, node_id: "n1", audit_layer: "llm_judge", verification_state: "VERIFIED",
        reason_code: "verified_pass", required_layers: LAYERS3, layers_run: ["static", "llm_judge"] }])
      .sort((a, b) => a.seq - b.seq);
    json = qualityScore(responseOnly);
    expect(json["verification_state"]).toBe("VERIFIED");
    expect((json["verification_scope"] as Record<string, unknown>)).toMatchObject({
      kind: "response_only", label: "RESPONSE-ONLY VERIFICATION SCOPE", declared_artifact_node_ids: [] });
    expect((json["verification_scope"] as Record<string, unknown>)["note"]).toMatch(/No file was verified/);
  });
});

// ─── K: the preserved C1-R1 audit log, through a READ-ONLY copy ──────────────
// Set AEGIS_WP1A_C1R1_AUDIT_COPY to a read-only copy of the C1-R1 audit log.
// Only event-only projections run (no HMAC key is needed or copied).
const C1R1_COPY = process.env["AEGIS_WP1A_C1R1_AUDIT_COPY"];
describe("WP-1A R1 · K — the real C1-R1 evidence", () => {
  it.skipIf(!C1R1_COPY || !existsSync(C1R1_COPY))("K. projects n1 artifact-bound, n2 response-only: MIXED, never whole-run file verification", () => {
    const path = C1R1_COPY as string;
    const before = readFileSync(path);
    const all = before.toString("utf8").trim().split("\n").map(l => JSON.parse(l) as AuditEvent);
    const exec = "exec_e696d2eff645";
    const events = all.filter(e => e.execution_id === exec);
    const scope = deriveVerificationScope(events as unknown as VerificationEvidence[]);
    expect(scope).toEqual({ kind: "mixed", declaredArtifactNodeIds: ["n1"], responseOnlyNodeIds: ["n2"], unestablishedNodeIds: [] });
    const summary = buildCanvasState(all, "c1-r1-qual").executions.find(e => e.executionId === exec)!;
    expect(summary).toMatchObject({ status: "completed", verificationState: "VERIFIED", badge: "Platinum", qualityScore: 100 });
    expect(summary.verificationScope.kind).toBe("mixed");
    const h = harness();
    const s = buildDashboardState(events, { executionId: exec });
    h.app.runId = exec; h.app.events = events; h.app.runs = [summary];
    h.app.governance = { executionId: exec, verificationSubject: projectVerificationSubject(events) };
    expect(h.standingOf(summary, h.openSubjectMode()).label).toBe("Verified per task — declared files for n1; response only for n2");
    expect(h.plannedCompletion(s)).toEqual({ known: true, planned: ["n1", "n2"], completed: ["n1", "n2"] });
    const panel = text(h.trustPanel(s));
    expect(panel).toContain("All 2 planned tasks completed.");
    expect(panel).toContain("recorded independence field: UNKNOWN");
    expect(panel).not.toMatch(/Verified — declared files as captured/);
    expect(readFileSync(path).equals(before)).toBe(true);
    // The copy stays read-only.
    expect(() => chmodSync(path, 0o444)).not.toThrow();
  });
});

describe("WP-1A R1 · L — accepted RJ1 rejection wording", () => {
  it("L. the pre-execution rejection panel and lead still state only what is recorded", () => {
    const raw: Raw[] = [
      c1r1()[0]!,
      { event: "SCHEDULE_DECISION", seq: 8, gate: "plan_approval", outcome: "pending", method: "human", plan_hash: PLAN_HASH, decision_id: DECISION },
      { event: "SCHEDULE_DECISION", seq: 9, gate: "plan_approval", outcome: "rejected", method: "human", plan_hash: PLAN_HASH, decision_id: DECISION, source: "dashboard" },
      { event: "ABORTED", seq: 10, reason: "plan approval rejected", plan_hash: PLAN_HASH, decision_id: DECISION },
    ];
    const { h, s } = open(raw);
    const panel = text(h.companionFor(s, "stopped"));
    expect(panel).toContain("Plan approval rejection recorded");
    // WP-3 (F6): wording no longer asserts a human decided (was "recorded a human rejection").
    expect(panel).toContain("The plan approval gate recorded a rejection decision for this plan (approver identity not established), and the run was aborted on that decision.");
    expect(panel).toContain("The available event evidence does not fully establish whether task execution or model review occurred.");
    const lead = text(h.leadStopped(s, h.reality(s)));
    expect(lead).toContain("Plan approval rejection recorded.");
    expect(lead).not.toMatch(/planned tasks? completed|The work completed|All \d+ planned/);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// WP-1A R2 — run-store quality scope (R2-A/R2-B), read through every consumer
// ═════════════════════════════════════════════════════════════════════════════

const R2_SECRET = "wp1a-r2-run-store-secret";
const PROJECT = "wp1a";
type Quality = NonNullable<RunRecord["quality"]>;

interface RunCase { root: string; c: ProjectContext; runId: string }
const r2Roots: string[] = [];
afterEach(() => { for (const d of r2Roots.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A project + run bound to `bindTo`, with `raw` signed into the project audit log under `logAs`. */
function runCase(raw: Raw[], opts: { bindTo?: string | null; logAs?: string; extra?: Array<{ raw: Raw[]; as: string }> } = {}): RunCase {
  const root = mkdtempSync(join(tmpdir(), "aegis-wp1a-r2-"));
  r2Roots.push(root);
  const c = contextForProject(PROJECT, join(root, "aegis"));
  ensureProjectDirs(c);
  mkdirSync(join(root, "target"));
  saveProjectConfig(c, { name: PROJECT, createdAt: new Date().toISOString(), workingDirectory: join(root, "target") });
  const run = createRun(c, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true }, "wp1a r2");
  const bindTo = opts.bindTo === undefined ? EXEC : opts.bindTo;
  patchRun(c, run.id, { ...(bindTo !== null ? { executionId: bindTo } : {}), status: "running" });
  const log = new AuditLog(c.auditLogPath, R2_SECRET);
  for (const batch of [...(opts.extra ?? []), { raw, as: opts.logAs ?? EXEC }]) {
    const seqMap = new Map<number, number>();
    for (const { event, seq, ...fields } of batch.raw) {
      const linked = typeof fields["node_completed_seq"] === "number"
        ? { node_completed_seq: seqMap.get(fields["node_completed_seq"] as number) } : {};
      seqMap.set(seq, log.append(event as EventType, batch.as, { ...fields, ...linked }).seq as number);
    }
  }
  return { root, c, runId: run.id };
}

/** Every in-process run-store path: persisted rebuild, read-only rebuild, getRunState (= --status / GET /api/run). */
function qualities(rc: RunCase): { persisted: Quality | undefined; onDisk: Quality | undefined; readOnly: Quality | undefined; runState: Quality | undefined } {
  const readOnly = rebuildRunReadOnly(rc.c, rc.runId)?.quality;
  const runState = getRunState(rc.c, rc.runId).run.quality;
  const persisted = rebuildRun(rc.c, rc.runId)?.quality;
  const onDisk = getRun(rc.c, rc.runId)?.quality;
  return { persisted, onDisk, readOnly, runState };
}
function sameEverywhere(q: ReturnType<typeof qualities>): Quality | undefined {
  expect(q.readOnly).toEqual(q.persisted);
  expect(q.runState).toEqual(q.persisted);
  expect(q.onDisk).toEqual(q.persisted);
  return q.persisted;
}

const RESPONSE_ONLY_RUN = (): Raw[] => c1r1()
  .filter(e => !(e.event === "AUDIT_PASS" && e["node_id"] === "n1" && e["audit_layer"] === "llm_judge"))
  .map(e => e.event === "PLAN_CREATED" ? { ...e, plan_version: 2, artifact_scope: undefined } : e)
  .concat([{ event: "AUDIT_PASS", seq: 24, node_id: "n1", audit_layer: "llm_judge", verification_state: "VERIFIED",
    reason_code: "verified_pass", required_layers: LAYERS3, layers_run: ["static", "llm_judge"] }])
  .sort((a, b) => a.seq - b.seq);

describe("WP-1A R2 · run-store quality carries an execution-bound scope", () => {
  beforeEach(() => { vi.stubEnv("AEGIS_HMAC_SECRET", R2_SECRET); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("1/8. C1-R1 shape (n1 artifact PASS, n2 response PASS): MIXED, every planned task verified; score/badge/verdict unchanged", () => {
    const q = sameEverywhere(qualities(runCase(c1r1())))!;
    expect(q).toMatchObject({ score: 100, badge: "Platinum", verificationState: "VERIFIED", reasonCode: "verified_pass" });
    expect(q.verificationScope).toMatchObject({
      executionId: EXEC, kind: "mixed", label: "MIXED VERIFICATION SCOPE",
      declaredArtifactNodeIds: ["n1"], responseOnlyNodeIds: ["n2"], unestablishedNodeIds: [],
      plannedNodeIds: ["n1", "n2"], completedPlannedNodeIds: ["n1", "n2"],
      allPlannedTasksCompleted: true, everyPlannedTaskVerified: true,
    });
    expect(q.verificationScope!.limitation).toMatch(/do not mean the whole run was verified against files/);
  });

  it("2. n1 completed, n2 never ran, EXECUTION_COMPLETED recorded: scope NOT ESTABLISHED, not every planned task verified", () => {
    const q = sameEverywhere(qualities(runCase(c1r1({ end: "completed_missing_n2" }))))!;
    // The recorded verdict over the audit results present is reported as recorded (see report: core scoring
    // derives VERIFIED from observed tasks); the scope projection is what refuses the whole-run claim.
    expect(q.verificationScope).toMatchObject({
      kind: "not_established", label: "VERIFICATION SCOPE NOT ESTABLISHED",
      plannedNodeIds: ["n1", "n2"], completedPlannedNodeIds: ["n1"],
      allPlannedTasksCompleted: false, everyPlannedTaskVerified: false,
    });
    expect(q.verificationScope!.unestablishedNodeIds).toContain("n2");
    expect(q.verificationScope!.limitation).toContain("it does not certify the whole run");
    expect(q.verificationScope!.limitation).toContain("Planned tasks not completed: n2.");
    // n2 pending with no completion event: no quality claim at all.
    const pending = qualities(runCase(c1r1({ end: "completed_missing_n2" }).filter(e => e.event !== "EXECUTION_COMPLETED")));
    expect(pending.persisted).toBeUndefined();
    expect(pending.runState).toBeUndefined();
  });

  it("3. a response-only run is never artifact verification", () => {
    const q = sameEverywhere(qualities(runCase(RESPONSE_ONLY_RUN())))!;
    expect(q.verificationState).toBe("VERIFIED");
    expect(q.verificationScope).toMatchObject({ kind: "response_only", declaredArtifactNodeIds: [], responseOnlyNodeIds: ["n1", "n2"] });
    expect(q.verificationScope!.limitation).toMatch(/No file was verified/);
  });

  it("4. a missing receipt is not artifact VERIFIED", () => {
    const q = sameEverywhere(qualities(runCase(c1r1({ n1Capture: false }))))!;
    expect(q.verificationState).toBe("UNVERIFIED");
    expect(q.badge).not.toBe("Platinum");
    expect(q.verificationScope).toMatchObject({ kind: "not_established", everyPlannedTaskVerified: false });
    expect(q.verificationScope!.declaredArtifactNodeIds).not.toContain("n1");
  });

  it("5. contradictory audit evidence fails closed", () => {
    const failThenPass = withEvents(c1r1(), [{ event: "AUDIT_FAIL", seq: 27, node_id: "n2", audit_layer: "llm_judge",
      verification_state: "UNVERIFIED", reason_code: "verified_fail", required_layers: LAYERS3, layers_run: ["static", "llm_judge"] }]);
    const twoOutcomes = withEvents(c1r1(), [{ event: "NODE_FAILED", seq: 19, node_id: "n2", error: "x" }]);
    const strayCompletion = withEvents(c1r1(), [{ event: "NODE_COMPLETED", seq: 20, node_id: "*", status: "completed", tokens_used: 0 }]);
    for (const raw of [failThenPass, twoOutcomes, strayCompletion]) {
      const q = sameEverywhere(qualities(runCase(raw)))!;
      expect(q.verificationScope).toMatchObject({ kind: "not_established", everyPlannedTaskVerified: false });
    }
  });

  it("6. missing execution identity establishes nothing", () => {
    const q = qualities(runCase(c1r1(), { bindTo: null }));
    expect(q.persisted).toBeUndefined();
    expect(q.runState).toBeUndefined();
    const direct = deriveRunVerificationScope(undefined, toEvents(c1r1()) as unknown as VerificationEvidence[]);
    expect(direct).toMatchObject({ executionId: null, kind: "not_established", everyPlannedTaskVerified: false, plannedNodeIds: [] });
  });

  it("7. unrelated execution evidence is never borrowed", () => {
    const OTHER = "exec_wp1a_other0001";
    // The run is bound to OTHER, whose own record holds only a plan and a completion event;
    // a fully verified execution (EXEC) sits in the same log.
    const thin: Raw[] = [c1r1()[0]!, { event: "EXECUTION_COMPLETED", seq: 30, nodes_completed: 2, nodes_failed: 0 }];
    const rc = runCase(thin, { bindTo: OTHER, logAs: OTHER, extra: [{ raw: c1r1(), as: EXEC }] });
    const q = sameEverywhere(qualities(rc))!;
    expect(q.verificationScope).toMatchObject({ executionId: OTHER, kind: "not_established", everyPlannedTaskVerified: false,
      declaredArtifactNodeIds: [], responseOnlyNodeIds: [], completedPlannedNodeIds: [] });
    // Direct: the projection reads only the named execution.
    const mixedLog = [...toEvents(c1r1()), ...toEvents(thin).map(e => ({ ...e, execution_id: OTHER }))];
    expect(deriveRunVerificationScope(OTHER, mixedLog as unknown as VerificationEvidence[]).kind).toBe("not_established");
    expect(deriveRunVerificationScope(EXEC, mixedLog as unknown as VerificationEvidence[]).kind).toBe("mixed");
  });

  it("historical audit events are not rewritten by any rebuild", () => {
    const rc = runCase(c1r1());
    const before = readFileSync(rc.c.auditLogPath);
    qualities(rc);
    expect(readFileSync(rc.c.auditLogPath).equals(before)).toBe(true);
  });
});

// ─── Live consumers: `aegis run <id> --status`, GET /api/run/:id, `aegis quality-score` ──

function cliJson(rc: RunCase, args: string[]): Record<string, unknown> {
  const stdout = execFileSync(process.execPath, [join(isolatedBuild(), "bin", "aegis.js"), ...args], {
    cwd: rc.root,
    env: { ...process.env, AEGIS_ROOT: join(rc.root, "aegis"), AEGIS_HMAC_SECRET: R2_SECRET, AEGIS_AUDIT_LOG: rc.c.auditLogPath },
    encoding: "utf8",
  });
  return JSON.parse(stdout) as Record<string, unknown>;
}

function getJson(url: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const req = httpGet(url, { headers: { Origin: new URL(url).origin } }, res => {
      let body = "";
      res.on("data", (c: Buffer) => { body += c.toString(); });
      res.on("end", () => { try { resolve(JSON.parse(body) as Record<string, unknown>); } catch (e) { reject(e); } });
    });
    req.on("error", reject);
    req.end();
  });
}

/** Start the isolated dashboard (canvas mode) over `rc`, GET /api/run/:id, stop it. */
async function apiRun(rc: RunCase): Promise<Quality> {
  const child: ChildProcess = spawn(process.execPath, [join(isolatedBuild(), "bin", "aegis-dashboard.js"), "--canvas", "--no-open"], {
    cwd: rc.root,
    env: { ...process.env, AEGIS_ROOT: join(rc.root, "aegis"), AEGIS_HMAC_SECRET: R2_SECRET },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const url = await new Promise<string>((resolve, reject) => {
      let out = "";
      const timer = setTimeout(() => reject(new Error(`dashboard did not report its url: ${out}`)), 15000);
      child.stdout!.on("data", (chunk: Buffer) => {
        out += chunk.toString();
        for (const line of out.split("\n")) {
          try { const info = JSON.parse(line) as { url?: string }; if (info.url) { clearTimeout(timer); resolve(info.url); } } catch { /* not JSON */ }
        }
      });
      child.on("exit", code => { clearTimeout(timer); reject(new Error(`dashboard exited ${code}: ${out}`)); });
    });
    const body = await getJson(`${url.replace(/\/$/, "")}/api/run/${rc.runId}?project=${PROJECT}`);
    return (body["run"] as { quality: Quality }).quality;
  } finally {
    child.kill();
  }
}

describe("WP-1A R2 · consumers return the scoped quality object", () => {
  beforeAll(() => { isolatedBuild(); }, 180000);
  beforeEach(() => { vi.stubEnv("AEGIS_HMAC_SECRET", R2_SECRET); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("A/B/D. `aegis run <id> --status` returns the same scoped quality as the rebuild; quality-score agrees", () => {
    for (const [raw, kind, every] of [
      [c1r1(), "mixed", true],
      [c1r1({ end: "completed_missing_n2" }), "not_established", false],
      [RESPONSE_ONLY_RUN(), "response_only", true],
      [c1r1({ n1Capture: false }), "not_established", false],
    ] as const) {
      const rc = runCase([...raw]);
      const status = cliJson(rc, ["run", rc.runId, "--status", "--project", PROJECT]);
      const q = (status["run"] as { quality: Quality }).quality;
      expect(q.verificationScope).toMatchObject({ kind, everyPlannedTaskVerified: every });
      expect(q).toEqual(JSON.parse(JSON.stringify(rebuildRunReadOnly(rc.c, rc.runId)!.quality)));
      // Parity: the CLI score report states the same scope for the same execution.
      const score = cliJson(rc, ["quality-score", EXEC]);
      expect(score["verification_scope"]).toMatchObject({ kind, every_planned_task_verified: every });
      expect(score["score"]).toBe(q.score);
      expect(score["badge"]).toBe(q.badge);
      expect(score["verification_state"]).toBe(q.verificationState);
    }
  });

  it("C. GET /api/run/:id returns the scoped quality object", async () => {
    const mixed = runCase(c1r1());
    const q = await apiRun(mixed);
    expect(q).toMatchObject({ score: 100, badge: "Platinum", verificationState: "VERIFIED" });
    expect(q.verificationScope).toMatchObject({ kind: "mixed", label: "MIXED VERIFICATION SCOPE",
      declaredArtifactNodeIds: ["n1"], responseOnlyNodeIds: ["n2"], everyPlannedTaskVerified: true });
    const partial = runCase(c1r1({ end: "completed_missing_n2" }));
    const q2 = await apiRun(partial);
    expect(q2.verificationScope).toMatchObject({ kind: "not_established",
      allPlannedTasksCompleted: false, everyPlannedTaskVerified: false });
  }, 60000);
});

describe("WP-1A R2 · R2-C — the scope qualifier stays readable on a phone", () => {
  it("the trust qualifier may wrap (never clipped) and the response-only caveat is in the header on narrow screens", () => {
    // CSS: only the trust fact wraps; the caveat line is narrow-screen only, so the 1440px layout is unchanged.
    expect(HTML).toContain(".rhead .facts .f.f-trust .v{white-space:normal;overflow-wrap:anywhere;min-width:0}");
    expect(HTML).toContain(".rhead .trust-caveat{display:none}");
    expect(HTML).toContain("@media(max-width:900px){.rhead .trust-caveat{display:block;");
    expect(fnSource("trustFact")).toContain('class="f f-trust"');
    expect(fnSource("runHeader")).toContain("${trustCaveat(stand, mode)}");
    const { h, summary } = open(c1r1());
    const mixed = h.standingOf(summary, h.openSubjectMode());
    expect(text(h.trustCaveat(mixed, "outcome")).trim()).toBe(
      "Response only for n2: anything that response says was done or checked is a claim, not execution evidence. No review covers the whole repository.");
    expect(text(h.trustCaveat(h.standingOf({ ...summary, verificationScope: { kind: "response_only", declaredArtifactNodeIds: [],
      responseOnlyNodeIds: ["n1", "n2"], unestablishedNodeIds: [] } }), "outcome")).trim()).toMatch(/^Response only: no file was verified/);
    expect(text(h.trustCaveat(h.standingOf({ executionId: EXEC, verificationState: "VERIFIED", reasonCode: "verified_pass" }), "outcome")))
      .toMatch(/not established/);
    // Nothing for a run that is not settled-and-verified.
    expect(h.trustCaveat(mixed, "supervise")).toBe("");
    expect(h.trustCaveat(h.standingOf({ ...summary, verificationState: "UNVERIFIED" }), "outcome")).toBe("");
  });
});
