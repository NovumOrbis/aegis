/**
 * CVC-1 — Core Verification Coverage corrective.
 *
 * Defect: a plan holds n1 and n2; n1 completes and is validly verified; n2
 * never runs. The execution authority (`deriveExecutionVerification`) only
 * owed the node ids it OBSERVED in events, so n2 was never owed and the run
 * read VERIFIED / Platinum 100 / learnable. Every task of a trusted
 * PLAN_CREATED inventory is now owed; one that never completed is UNVERIFIED
 * (`planned_task_not_completed`), and a contradictory inventory is UNVERIFIED
 * (`planned_task_binding_invalid`). Legacy evidence without an inventory keeps
 * its existing compatibility contract.
 *
 * Fixtures are synthetic and C1-R1-shaped (planVersion 3: implement n1 with a
 * captured, receipt-bound artifact subject; review n2, response-only). Signed
 * logs are written to disposable temp directories only.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  deriveExecutionVerification,
  deriveNodeVerification,
  deriveRunVerificationScope,
  deriveVerificationScope,
  isLearningEligible,
  MAX_UNVERIFIED_SCORE,
  type VerificationEvidence,
} from "./verification-state.js";
import { ARTIFACT_SUBJECT_KIND, ARTIFACT_SUBJECT_VERSION } from "./artifact-scope.js";
import { manifestDigest, sha256Hex } from "./artifact-subject.js";
import { reviewerInvocationCallId } from "./agent-invocation.js";
import { AuditLog, type AuditEvent, type EventType } from "./audit-log.js";
import { buildCanvasState } from "./canvas-state.js";
import { buildDashboardState } from "./dashboard-state.js";
import { scoreExecution } from "./quality-scorer.js";
import { isPatternExtractionEligible } from "./pattern-extractor.js";
import { extractMemoryFromExecution } from "./memory-agent.js";
import { PatternStore } from "./pattern-store.js";
import { SubAgentBridge } from "./subagent-bridge.js";
import { contextForProject, ensureProjectDirs, saveProjectConfig } from "./project-context.js";
import { createRun, patchRun, rebuildRun, rebuildRunReadOnly } from "./run-store.js";
import type { DAGPlan } from "./decomposer.js";

// ─── Synthetic C1-R1-shaped evidence ─────────────────────────────────────────

const EXEC = "exec_cvc1000000001";
const OTHER = "exec_cvc1000000002";
const SECRET = "cvc1-synthetic-secret";
const PLAN_HASH = "a".repeat(64);
const DECISION = "b".repeat(64);
const SCOPE = ["range.js", "test/range.test.js"];
const N1_RESPONSE = "Added clamp(n, min, max) to range.js and three test cases to test/range.test.js.";
const N2_RESPONSE = "Review result: PASS.";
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
const LAYERS3 = ["static", "llm_judge", "consistency"];
const REVIEWER = (callId: string) => ({
  reviewer_role: "audit_judge", reviewer_model_id_attempted: "claude-opus-4-8",
  reviewer_model_id_invoked: "claude-opus-4-8", reviewer_call_id: callId,
  reviewer_runtime_class: "claude", policy_decision_id: DECISION, independent_review_suitable: "UNKNOWN",
});

type Raw = Record<string, unknown> & { event: string; seq: number };

interface Shape {
  /** v3 = artifact-bound implement n1 (C1-R1); v2 = historical response-only plan. */
  version?: "v3" | "v2";
  /** What happened to n2. */
  n2?: "completed" | "missing" | "started" | "failed";
  /** Append EXECUTION_COMPLETED. */
  terminal?: boolean;
}

function plan(version: "v3" | "v2"): Raw {
  return version === "v3"
    ? { event: "PLAN_CREATED", seq: 6, goal: "Add clamp", risk_level: "L2", node_count: 2, nodes: ["n1", "n2"],
        plan_hash: PLAN_HASH, plan_version: 3, node_types: { n1: "implement", n2: "review" }, artifact_scope: { n1: SCOPE } }
    : { event: "PLAN_CREATED", seq: 6, goal: "Add clamp", risk_level: "L2", node_count: 2, nodes: ["n1", "n2"],
        plan_hash: PLAN_HASH, node_types: { n1: "implement", n2: "review" } };
}

function c1r1(shape: Shape = {}): Raw[] {
  const { version = "v3", n2 = "completed", terminal = true } = shape;
  const n1Call = "rc_n1";
  const raw: Raw[] = [
    plan(version),
    // WP-3 R4 (EXT-01): runtime-realistic gate — the runtime writes the bound request before the decision.
    { event: "SCHEDULE_DECISION", seq: 7, gate: "plan_approval", outcome: "pending", method: "human", plan_hash: PLAN_HASH, decision_id: DECISION },
    { event: "SCHEDULE_DECISION", seq: 8, gate: "plan_approval", outcome: "approved", method: "human", plan_hash: PLAN_HASH, decision_id: DECISION },
    { event: "EXECUTION_STARTED", seq: 10, plan_hash: PLAN_HASH, decision_id: DECISION },
    { event: "NODE_STARTED", seq: 13, node_id: "n1", node_name: "Implement clamp", node_type: "implement" },
    { event: "NODE_COMPLETED", seq: 15, node_id: "n1", node_name: "Implement clamp", status: "completed", tokens_used: 916,
      output_preview: N1_RESPONSE, output_sha256: sha256Hex(N1_RESPONSE),
      ...(version === "v3" ? { artifact_capture: CAPTURE } : {}) },
    { event: "AUDIT_PASS", seq: 21, node_id: "n1", audit_layer: "static", checks_passed: ["non_empty"], checks_failed: [] },
    { event: "AUDIT_PASS", seq: 24, node_id: "n1", audit_layer: "llm_judge", overall_score: 100,
      verification_state: "VERIFIED", reason_code: "verified_pass", required_layers: LAYERS3, layers_run: ["static", "llm_judge"],
      reviewer_provenance: REVIEWER(n1Call),
      ...(version === "v3" ? {
        node_completed_seq: 15, reviewer_input_digest: INPUT_DIGEST,
        invocation_provenance: {
          input_digest: INPUT_DIGEST,
          invocation_call_id: reviewerInvocationCallId({ policy_decision_id: DECISION, node_id: "n1", reviewer_call_id: n1Call }, INPUT_DIGEST),
        },
        verification_subject: {
          kind: ARTIFACT_SUBJECT_KIND, version: ARTIFACT_SUBJECT_VERSION, files: FILES,
          manifest_sha256: MANIFEST_SHA, response_sha256: sha256Hex(N1_RESPONSE),
        },
      } : {}) },
  ];
  if (n2 !== "missing") {
    raw.push({ event: "NODE_STARTED", seq: 25, node_id: "n2", node_name: "Review clamp", node_type: "review" });
  }
  if (n2 === "failed") raw.push({ event: "NODE_FAILED", seq: 26, node_id: "n2", error: "worker exited 1" });
  if (n2 === "completed") {
    raw.push(
      { event: "NODE_COMPLETED", seq: 26, node_id: "n2", node_name: "Review clamp", status: "completed", tokens_used: 511,
        output_preview: N2_RESPONSE, output_sha256: sha256Hex(N2_RESPONSE) },
      { event: "AUDIT_PASS", seq: 27, node_id: "n2", audit_layer: "static", checks_passed: ["non_empty"], checks_failed: [] },
      { event: "AUDIT_PASS", seq: 28, node_id: "n2", audit_layer: "llm_judge", overall_score: 95,
        verification_state: "VERIFIED", reason_code: "verified_pass", required_layers: LAYERS3, layers_run: ["static", "llm_judge"],
        reviewer_provenance: REVIEWER("rc_n2") },
    );
  }
  raw.push({ event: "AUDIT_PASS", seq: 29, node_id: "*", audit_layer: "consistency", issues: [] });
  if (terminal) {
    raw.push({ event: "EXECUTION_COMPLETED", seq: 30, total_tokens: 0, duration_seconds: 70,
      nodes_completed: n2 === "completed" ? 2 : 1, nodes_failed: n2 === "failed" ? 1 : 0 });
  }
  return raw;
}

const withEvents = (raw: Raw[], extra: Raw[]): Raw[] => [...raw, ...extra].sort((a, b) => a.seq - b.seq);

function toEvents(raw: Raw[], executionId = EXEC): AuditEvent[] {
  return raw.map(r => ({
    ts: new Date(1790000000000 + r.seq * 1000).toISOString(), execution_id: executionId, hmac: `h${r.seq}`, ...r,
  } as unknown as AuditEvent));
}
const ev = (raw: Raw[]) => toEvents(raw) as unknown as VerificationEvidence[];

// ─── Disposable signed logs ──────────────────────────────────────────────────

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "aegis-cvc1-"));
  roots.push(root);
  return root;
}

/** Sign `batches` into one HMAC-chained log, remapping node_completed_seq to the new seqs. */
function signInto(log: AuditLog, batches: Array<{ raw: Raw[]; as: string }>): void {
  for (const batch of batches) {
    const seqMap = new Map<number, number>();
    for (const { event, seq, ...fields } of batch.raw) {
      const linked = typeof fields["node_completed_seq"] === "number"
        ? { node_completed_seq: seqMap.get(fields["node_completed_seq"] as number) } : {};
      seqMap.set(seq, log.append(event as EventType, batch.as, { ...fields, ...linked }).seq as number);
    }
  }
}
function signedLog(batches: Array<{ raw: Raw[]; as: string }>): AuditLog {
  const log = new AuditLog(join(tempRoot(), "audit-log.jsonl"), SECRET);
  signInto(log, batches);
  expect(log.verify().valid).toBe(true);
  return log;
}

const DAG: DAGPlan = {
  goal: "Add clamp",
  risk_level: "L2",
  nodes: [
    { id: "n1", name: "Implement clamp", description: "Implement clamp", type: "implement", depends_on: [], risk_level: "L2", estimated_tokens: 1000 },
    { id: "n2", name: "Review clamp", description: "Review clamp", type: "review", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 500 },
  ],
};

// ═════════════════════════════════════════════════════════════════════════════
// Negative — an incomplete planned execution never reads as verified
// ═════════════════════════════════════════════════════════════════════════════

describe("CVC-1 · core — a planned task that never completed is owed and unearned", () => {
  it("N1. n1 completed, n2 never started, terminal event present → UNVERIFIED / planned_task_not_completed", () => {
    const events = ev(c1r1({ n2: "missing" }));
    const result = deriveExecutionVerification({ events });
    expect(result.state).toBe("UNVERIFIED");
    expect(result.reasonCode).toBe("planned_task_not_completed");
    expect(result.complete).toBe(false);
    expect(result.nodeResults.map(n => n.nodeId)).toEqual(["n1", "n2"]);
    expect(result.nodeResults.find(n => n.nodeId === "n2")).toMatchObject({ state: "UNVERIFIED", reasonCode: "planned_task_not_completed" });
    expect(isLearningEligible(result.state)).toBe(false);
  });

  it("N1. the cap and badge follow: never Platinum, never 100", () => {
    const summary = buildCanvasState(toEvents(c1r1({ n2: "missing" })), "cvc1").executions[0]!;
    expect(summary.status).toBe("completed");
    expect(summary.verificationState).toBe("UNVERIFIED");
    expect(summary.reasonCode).toBe("planned_task_not_completed");
    expect(summary.qualityScore).toBeLessThanOrEqual(MAX_UNVERIFIED_SCORE);
    expect(summary.badge).not.toBe("Platinum");
    const score = scoreExecution(EXEC, signedLog([{ raw: c1r1({ n2: "missing" }), as: EXEC }]));
    expect(score).toMatchObject({ verificationState: "UNVERIFIED", reasonCode: "planned_task_not_completed" });
    expect(score.score).toBeLessThanOrEqual(MAX_UNVERIFIED_SCORE);
    expect(score.badge).not.toBe("Platinum");
    expect(isPatternExtractionEligible(score)).toBe(false);
  });

  it("N1. no terminal event (still in flight) is not verified either", () => {
    expect(deriveExecutionVerification({ events: ev(c1r1({ n2: "missing", terminal: false })) }))
      .toMatchObject({ state: "UNVERIFIED", reasonCode: "planned_task_not_completed" });
  });

  it("N2. n2 started but never completed", () => {
    const result = deriveExecutionVerification({ events: ev(c1r1({ n2: "started" })) });
    expect(result).toMatchObject({ state: "UNVERIFIED", reasonCode: "planned_task_not_completed" });
  });

  it("N3. n2 failed (and a completion followed by a later failure)", () => {
    expect(deriveExecutionVerification({ events: ev(c1r1({ n2: "failed" })) }))
      .toMatchObject({ state: "UNVERIFIED", reasonCode: "planned_task_not_completed" });
    const failedLater = withEvents(c1r1(), [{ event: "NODE_FAILED", seq: 29.5, node_id: "n2", error: "late" }]);
    expect(deriveExecutionVerification({ events: ev(failedLater) }))
      .toMatchObject({ state: "UNVERIFIED", reasonCode: "planned_task_not_completed" });
    // One seq carrying two different outcomes for n2 establishes nothing.
    const twoOutcomes = withEvents(c1r1(), [{ event: "NODE_FAILED", seq: 26, node_id: "n2", error: "x" }]);
    expect(deriveExecutionVerification({ events: ev(twoOutcomes) }).state).toBe("UNVERIFIED");
  });

  it("N4. a '*' completion cannot satisfy the missing n2", () => {
    const raw = withEvents(c1r1({ n2: "missing" }), [
      { event: "NODE_COMPLETED", seq: 26, node_id: "*", status: "completed", tokens_used: 0 },
      { event: "AUDIT_PASS", seq: 28, node_id: "*", audit_layer: "llm_judge", verification_state: "VERIFIED",
        reason_code: "verified_pass", required_layers: LAYERS3 },
    ]);
    expect(deriveExecutionVerification({ events: ev(raw) }))
      .toMatchObject({ state: "UNVERIFIED", reasonCode: "planned_task_not_completed" });
  });

  it("N5. an unplanned node's verified completion cannot satisfy the missing n2", () => {
    const raw = withEvents(c1r1({ n2: "missing" }), [
      { event: "NODE_STARTED", seq: 25, node_id: "n9", node_type: "review" },
      { event: "NODE_COMPLETED", seq: 26, node_id: "n9", status: "completed", tokens_used: 1 },
      { event: "AUDIT_PASS", seq: 28, node_id: "n9", audit_layer: "llm_judge", verification_state: "VERIFIED",
        reason_code: "verified_pass", required_layers: LAYERS3 },
    ]);
    const result = deriveExecutionVerification({ events: ev(raw) });
    expect(result).toMatchObject({ state: "UNVERIFIED", reasonCode: "planned_task_not_completed" });
    expect(result.nodeResults.find(n => n.nodeId === "n9")?.state).toBe("VERIFIED");
  });

  it("N6. duplicate n1 completions cannot substitute for n2", () => {
    const n1Done = c1r1().find(e => e.event === "NODE_COMPLETED" && e["node_id"] === "n1")!;
    const raw = withEvents(c1r1({ n2: "missing" }), [{ ...n1Done }, { ...n1Done, seq: 26 }]);
    expect(deriveExecutionVerification({ events: ev(raw) }))
      .toMatchObject({ state: "UNVERIFIED", reasonCode: "planned_task_not_completed" });
  });

  it("N7. conflicting or malformed PLAN_CREATED evidence never produces VERIFIED", () => {
    const full = c1r1();
    const conflicting = withEvents(full, [{ ...plan("v3"), seq: 7, nodes: ["n1"], node_count: 1 }]);
    expect(deriveExecutionVerification({ events: ev(conflicting) }))
      .toMatchObject({ state: "UNVERIFIED", reasonCode: "planned_task_binding_invalid" });
    const otherHash = withEvents(full, [{ ...plan("v3"), seq: 7, plan_hash: "e".repeat(64) }]);
    expect(deriveExecutionVerification({ events: ev(otherHash) }))
      .toMatchObject({ state: "UNVERIFIED", reasonCode: "planned_task_binding_invalid" });
    const withoutList = withEvents(full, [{ ...plan("v3"), seq: 7, nodes: undefined }]);
    expect(deriveExecutionVerification({ events: ev(withoutList) }).state).toBe("UNVERIFIED");
    for (const nodes of [["n1", "n1"], ["n1", "*"], [], ["n1", 2], "n1,n2"]) {
      const malformed = full.map(e => e.event === "PLAN_CREATED" ? { ...e, nodes } : e);
      expect(deriveExecutionVerification({ events: ev(malformed) }))
        .toMatchObject({ state: "UNVERIFIED", reasonCode: "planned_task_binding_invalid" });
    }
    const countMismatch = full.map(e => e.event === "PLAN_CREATED" ? { ...e, node_count: 3 } : e);
    expect(deriveExecutionVerification({ events: ev(countMismatch) }))
      .toMatchObject({ state: "UNVERIFIED", reasonCode: "planned_task_binding_invalid" });
    // An identical replayed PLAN_CREATED is one binding, not a contradiction.
    const replayed = withEvents(full, [{ ...plan("v3"), seq: 7 }]);
    expect(deriveExecutionVerification({ events: ev(replayed) }).state).toBe("VERIFIED");
  });

  it("N7. a caller-supplied requiredNodeIds list cannot drop a planned task", () => {
    expect(deriveExecutionVerification({ events: ev(c1r1({ n2: "missing" })), requiredNodeIds: ["n1"] }))
      .toMatchObject({ state: "UNVERIFIED", reasonCode: "planned_task_not_completed" });
  });

  it("N8. an incomplete planned execution is never learned (memory, bridge, canvas)", async () => {
    const log = signedLog([{ raw: c1r1({ n2: "missing", terminal: false }), as: EXEC }]);
    const root = tempRoot();
    const memory = await extractMemoryFromExecution(EXEC, log, DAG, contextForProject("cvc1", root));
    expect(memory.projectCandidates.successPatterns).toEqual([]);

    const store = new PatternStore(join(root, "patterns.jsonl"));
    const bridge = new SubAgentBridge(EXEC, {
      outputDir: join(root, "outputs"), executor: async () => "unused", auditLog: log, patternStore: store, plan: DAG,
    });
    const result = await bridge.completeExecution(EXEC);
    expect(result.learned).toBe(false);
    expect(result.score.verificationState).toBe("UNVERIFIED");
    expect(store.getLearnedPatterns()).toHaveLength(0);

    expect(buildCanvasState(toEvents(c1r1({ n2: "missing" })), "cvc1").patternsLearned).toBe(0);
  });

  it("N9. run-store, canvas and dashboard projections never upgrade the core UNVERIFIED verdict", () => {
    vi.stubEnv("AEGIS_HMAC_SECRET", SECRET);
    const root = tempRoot();
    const c = contextForProject("cvc1", join(root, "aegis"));
    ensureProjectDirs(c);
    mkdirSync(join(root, "target"));
    saveProjectConfig(c, { name: "cvc1", createdAt: new Date().toISOString(), workingDirectory: join(root, "target") });
    const run = createRun(c, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true }, "cvc1");
    patchRun(c, run.id, { executionId: EXEC, status: "running" });
    signInto(new AuditLog(c.auditLogPath, SECRET), [{ raw: c1r1({ n2: "missing" }), as: EXEC }]);

    for (const quality of [rebuildRunReadOnly(c, run.id)?.quality, rebuildRun(c, run.id)?.quality]) {
      expect(quality).toMatchObject({ verificationState: "UNVERIFIED", reasonCode: "planned_task_not_completed" });
      expect(quality!.badge).not.toBe("Platinum");
      expect(quality!.score).toBeLessThanOrEqual(MAX_UNVERIFIED_SCORE);
      expect(quality!.verificationScope).toMatchObject({ kind: "not_established", allPlannedTasksCompleted: false, everyPlannedTaskVerified: false });
    }

    const events = toEvents(c1r1({ n2: "missing" }));
    const canvas = buildCanvasState(events, "cvc1").executions[0]!;
    expect(canvas.verificationState).toBe("UNVERIFIED");
    expect(canvas.verificationScope.kind).toBe("not_established");
    const dashboard = buildDashboardState(events, {
      executionId: EXEC,
      badge: { score: 100, badge: "Platinum", verificationState: "VERIFIED", reasonCode: "verified_pass" } as never,
    }) as unknown as { badge: { score: number; badge: string; verificationState: string; reasonCode: string } };
    expect(dashboard.badge).toMatchObject({ verificationState: "UNVERIFIED", reasonCode: "planned_task_not_completed" });
    expect(dashboard.badge.badge).not.toBe("Platinum");
    expect(dashboard.badge.score).toBeLessThanOrEqual(MAX_UNVERIFIED_SCORE);
  });

  it("N10. n1's real verification evidence is kept; the verdict is not 'no evidence at all'", () => {
    const result = deriveExecutionVerification({ events: ev(c1r1({ n2: "missing" })) });
    expect(result.state).not.toBe("UNKNOWN_LEGACY");
    expect(result.reasonCode).not.toBe("legacy_no_evidence");
    expect(result.nodeResults.find(n => n.nodeId === "n1")).toMatchObject({ state: "VERIFIED", reasonCode: "verified_pass", complete: true });
    expect(result.layersRun).toEqual(expect.arrayContaining(["static", "llm_judge", "consistency"]));
    // The per-task fact is still visible to scope projections.
    const scope = deriveVerificationScope(ev(c1r1({ n2: "missing" })));
    expect(scope).toEqual({ kind: "not_established", declaredArtifactNodeIds: ["n1"], responseOnlyNodeIds: [], unestablishedNodeIds: ["n2"] });
    // Standalone node authority agrees with the execution authority.
    expect(deriveNodeVerification("n2", ev(c1r1({ n2: "missing" }))))
      .toMatchObject({ state: "UNVERIFIED", reasonCode: "planned_task_not_completed", complete: false });
  });

  it("a substantive negative verdict keeps its own reason", () => {
    const raw = withEvents(c1r1({ n2: "failed" }), [
      { event: "AUDIT_FAIL", seq: 27, node_id: "n2", audit_layer: "llm_judge", verification_state: "UNVERIFIED",
        reason_code: "verified_fail", required_layers: LAYERS3 },
    ]);
    expect(deriveExecutionVerification({ events: ev(raw) })).toMatchObject({ state: "UNVERIFIED", reasonCode: "verified_fail" });
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Positive — legitimate complete runs and legacy evidence keep their semantics
// ═════════════════════════════════════════════════════════════════════════════

describe("CVC-1 · positive — complete runs and legacy evidence are unchanged", () => {
  it("P1/P4. C1-R1-shaped evidence with both tasks completed stays VERIFIED / Platinum 100", () => {
    const result = deriveExecutionVerification({ events: ev(c1r1()) });
    expect(result).toMatchObject({ state: "VERIFIED", reasonCode: "verified_pass", complete: true });
    const summary = buildCanvasState(toEvents(c1r1()), "cvc1").executions[0]!;
    expect(summary).toMatchObject({ status: "completed", verificationState: "VERIFIED", badge: "Platinum", qualityScore: 100 });
    const score = scoreExecution(EXEC, signedLog([{ raw: c1r1(), as: EXEC }]));
    expect(score).toMatchObject({ verificationState: "VERIFIED", reasonCode: "verified_pass", badge: "Platinum", score: 100 });
  });

  it("P2/P3. n1 stays file-verified over its captured subject; n2 stays response-scoped", () => {
    const events = ev(c1r1());
    expect(deriveNodeVerification("n1", events)).toMatchObject({ state: "VERIFIED", reasonCode: "verified_pass" });
    expect(deriveNodeVerification("n2", events)).toMatchObject({ state: "VERIFIED", reasonCode: "verified_pass" });
    expect(deriveVerificationScope(events)).toEqual({
      kind: "mixed", declaredArtifactNodeIds: ["n1"], responseOnlyNodeIds: ["n2"], unestablishedNodeIds: [],
    });
    const run = deriveRunVerificationScope(EXEC, toEvents(c1r1()) as unknown as VerificationEvidence[]);
    expect(run).toMatchObject({ kind: "mixed", allPlannedTasksCompleted: true, everyPlannedTaskVerified: true });
  });

  it("P2. a tampered n1 receipt still fails closed on its own artifact reason", () => {
    const raw = c1r1().map(e => e.event === "AUDIT_PASS" && e["node_id"] === "n1" && e["audit_layer"] === "llm_judge"
      ? { ...e, verification_subject: { ...(e["verification_subject"] as object), manifest_sha256: "d".repeat(64) } } : e);
    const result = deriveExecutionVerification({ events: ev(raw) });
    expect(result.state).toBe("UNVERIFIED");
    expect(result.nodeResults.find(n => n.nodeId === "n1")?.reasonCode).toMatch(/^artifact_subject_/);
  });

  it("P5. a completed v2 (historical, response-only) plan keeps VERIFIED; a v2 plan missing n2 does not", () => {
    expect(deriveExecutionVerification({ events: ev(c1r1({ version: "v2" })) }))
      .toMatchObject({ state: "VERIFIED", reasonCode: "verified_pass" });
    expect(deriveVerificationScope(ev(c1r1({ version: "v2" }))).kind).toBe("response_only");
    expect(deriveExecutionVerification({ events: ev(c1r1({ version: "v2", n2: "missing" })) }))
      .toMatchObject({ state: "UNVERIFIED", reasonCode: "planned_task_not_completed" });
  });

  it("P6. legacy logs without a PLAN_CREATED node list keep their compatibility verdicts", () => {
    const strip = (raw: Raw[]) => raw.map(e => {
      if (e.event !== "PLAN_CREATED") return e;
      const { nodes: _nodes, plan_version: _v, artifact_scope: _a, ...rest } = e;
      return rest as Raw;
    });
    // No inventory: n2 is not owed, as before — the observed evidence decides.
    expect(deriveExecutionVerification({ events: ev(strip(c1r1({ n2: "missing" }))) }))
      .toMatchObject({ state: "VERIFIED", reasonCode: "verified_pass" });
    // A legacy layer-2 record without state/reason stays UNKNOWN_LEGACY.
    const legacyJudge: VerificationEvidence[] = [
      { event: "PLAN_CREATED", seq: 1, node_count: 1 },
      { event: "AUDIT_PASS", seq: 2, node_id: "n1", audit_layer: "static" },
      { event: "AUDIT_PASS", seq: 3, node_id: "n1", audit_layer: "llm_judge", reviewer_model: "legacy" },
    ];
    expect(deriveExecutionVerification({ events: legacyJudge }))
      .toMatchObject({ state: "UNKNOWN_LEGACY", reasonCode: "legacy_no_evidence" });
    // No PLAN_CREATED at all and no evidence at all.
    expect(deriveExecutionVerification({ events: [] }))
      .toMatchObject({ state: "UNKNOWN_LEGACY", reasonCode: "legacy_no_evidence" });
    // Pre-derived node results are interpreted exactly as before.
    expect(deriveExecutionVerification([
      { state: "VERIFIED", reasonCode: "verified_pass", requiredLayers: [], layersRun: [], nodeId: "n1", complete: true },
    ])).toMatchObject({ state: "VERIFIED", reasonCode: "verified_pass" });
  });

  it("P7. a genuinely successful execution stays learnable (memory, bridge)", async () => {
    const log = signedLog([{ raw: c1r1({ terminal: false }), as: EXEC }]);
    const root = tempRoot();
    const memory = await extractMemoryFromExecution(EXEC, log, DAG, contextForProject("cvc1", root));
    expect(memory.projectCandidates.successPatterns).toHaveLength(1);
    const store = new PatternStore(join(root, "patterns.jsonl"));
    const bridge = new SubAgentBridge(EXEC, {
      outputDir: join(root, "outputs"), executor: async () => "unused", auditLog: log, patternStore: store, plan: DAG,
    });
    const result = await bridge.completeExecution(EXEC);
    expect(result.score.verificationState).toBe("VERIFIED");
    expect(result.learned).toBe(true);
    expect(store.getLearnedPatterns()).toHaveLength(1);
  });

  it("P8. an unrelated execution in the same log never changes the target's verdict", () => {
    const log = signedLog([
      { raw: c1r1(), as: EXEC },
      { raw: c1r1({ n2: "missing" }), as: OTHER },
    ]);
    expect(scoreExecution(EXEC, log)).toMatchObject({ verificationState: "VERIFIED", badge: "Platinum", score: 100 });
    expect(scoreExecution(OTHER, log)).toMatchObject({ verificationState: "UNVERIFIED", reasonCode: "planned_task_not_completed" });
    const canvas = buildCanvasState([...toEvents(c1r1()), ...toEvents(c1r1({ n2: "missing" }), OTHER)], "cvc1");
    expect(canvas.executions.find(e => e.executionId === EXEC)).toMatchObject({ verificationState: "VERIFIED", badge: "Platinum" });
    expect(canvas.executions.find(e => e.executionId === OTHER)).toMatchObject({ verificationState: "UNVERIFIED" });
    expect(canvas.patternsLearned).toBe(1);
    // OTHER's completed n2 cannot complete EXEC's missing n2 either.
    const reverse = signedLog([
      { raw: c1r1({ n2: "missing" }), as: EXEC },
      { raw: c1r1(), as: OTHER },
    ]);
    expect(scoreExecution(EXEC, reverse)).toMatchObject({ verificationState: "UNVERIFIED", reasonCode: "planned_task_not_completed" });
  });
});
