/**
 * An Audit Judge report that came from an injected test transport (a deterministic stub, no model invoked) must never
 * be presented as a real-model verification, while the persisted record stays as written and real or legacy records
 * keep their existing meaning.
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog, type AuditEvent } from "./audit-log.js";
import { buildDashboardState } from "./dashboard-state.js";
import { scoreExecution } from "./quality-scorer.js";
import {
  INJECTED_REVIEWER_TRANSPORT,
  countAuditEvents,
  isSimulatedReviewEvent,
  VERIFICATION_REASON_CODES,
  applyVerificationCap,
  badgeEligibility,
  deriveNodeVerification,
  type VerificationEvidence,
} from "./verification-state.js";

const required = { requiredLayers: ["static", "llm_judge"] as const, postP4: true };
const staticPass: VerificationEvidence = { event: "AUDIT_PASS", audit_layer: "static", node_id: "n1" };
const pass = (extra: Record<string, unknown>): VerificationEvidence => ({
  event: "AUDIT_PASS", audit_layer: "llm_judge", node_id: "n1", verification_state: "VERIFIED", reason_code: "verified_pass", ...extra,
});
const realProvenance = { reviewer_model_id_attempted: "claude-opus-4-8", reviewer_model_id_invoked: "claude-opus-4-8", reviewer_call_id: "c1" };
const stubProvenance = { reviewer_model_id_attempted: "claude-opus-4-8", reviewer_transport: INJECTED_REVIEWER_TRANSPORT, reviewer_call_id: "c1" };

describe("Judge provenance presentation", () => {
  it("a real model review keeps its meaning: VERIFIED / verified_pass", () => {
    const r = deriveNodeVerification({ nodeId: "n1", ...required, events: [staticPass, pass({ reviewer_model: "claude-opus-4-8", reviewer_provenance: realProvenance })] });
    expect(r.state).toBe("VERIFIED");
    expect(r.reasonCode).toBe("verified_pass");
    expect(badgeEligibility(r.state).allowVerifiedWording).toBe(true);
  });

  it("an explicit injected test transport is UNVERIFIED / reviewer_test_transport, with no verified wording and a capped score", () => {
    const r = deriveNodeVerification({ nodeId: "n1", ...required, events: [staticPass, pass({ reviewer_model: INJECTED_REVIEWER_TRANSPORT, reviewer_provenance: stubProvenance })] });
    expect(r.state).toBe("UNVERIFIED");
    expect(r.reasonCode).toBe("reviewer_test_transport");
    expect(r.complete).toBe(false);
    expect(badgeEligibility(r.state).allowVerifiedWording).toBe(false);
    expect(applyVerificationCap(100, r.state)).toBeLessThan(100);
  });

  it("a stub FAIL is also a simulated report, not a model rejection", () => {
    const r = deriveNodeVerification({ nodeId: "n1", ...required, events: [staticPass, { ...pass({ reviewer_provenance: stubProvenance, reviewer_model: INJECTED_REVIEWER_TRANSPORT }), event: "AUDIT_FAIL", reason_code: "verified_fail" }] });
    expect(r.state).toBe("UNVERIFIED");
    expect(r.reasonCode).toBe("reviewer_test_transport");
  });

  it("a legacy record without reviewer provenance is not re-labelled as simulated", () => {
    const legacy = deriveNodeVerification({ nodeId: "n1", ...required, events: [staticPass, pass({ reviewer_model: "claude-opus-4-8" })] });
    expect(legacy.state).toBe("VERIFIED");
    expect(legacy.reasonCode).toBe("verified_pass");
    const bare = deriveNodeVerification({ nodeId: "n1", ...required, events: [staticPass, pass({})] });
    expect(bare.reasonCode).toBe("verified_pass");
  });

  it("the vocabulary exposes the new read-side code exactly once", () => {
    expect(VERIFICATION_REASON_CODES.filter((c) => c === "reviewer_test_transport")).toHaveLength(1);
  });
});

describe("Judge provenance presentation through the consumers (record untouched)", () => {
  function logWith(extra: Record<string, unknown>, nodeId = "n1") {
    const dir = mkdtempSync(join(tmpdir(), "aegis-jpp-"));
    const file = join(dir, "audit-log.jsonl");
    const log = new AuditLog(file, "jpp-secret");
    const exec = "exec_jpp";
    log.append("PLAN_CREATED", exec, { goal: "t", risk_level: "L2", node_count: 1, nodes: [nodeId] } as never);
    log.append("NODE_COMPLETED", exec, { node_id: nodeId, status: "completed" } as never);
    log.append("AUDIT_PASS", exec, { node_id: nodeId, audit_layer: "static", checks_passed: ["x"], checks_failed: [] } as never);
    log.append("AUDIT_PASS", exec, {
      node_id: nodeId, audit_layer: "llm_judge", overall_score: 95, verification_state: "VERIFIED", reason_code: "verified_pass",
      required_layers: ["static", "llm_judge", "consistency"], layers_run: ["static", "llm_judge"], ...extra,
    } as never);
    log.append("AUDIT_PASS", exec, { node_id: "*", audit_layer: "consistency", issues: [] } as never);
    return { dir, file, log, exec };
  }

  it("dashboard state and quality score treat a stub as UNVERIFIED / reviewer_test_transport; the persisted event and HMAC chain are unchanged", () => {
    const { dir, file, log, exec } = logWith({ reviewer_model: INJECTED_REVIEWER_TRANSPORT, reviewer_provenance: stubProvenance });
    try {
      const events = log.read(exec) as unknown as AuditEvent[];
      const judge = events.find((e) => e.event === "AUDIT_PASS" && (e as Record<string, unknown>)["audit_layer"] === "llm_judge") as Record<string, unknown>;
      expect(judge["verification_state"]).toBe("VERIFIED"); // history is not rewritten
      expect(judge["reviewer_model"]).toBe(INJECTED_REVIEWER_TRANSPORT);
      expect(log.verify().valid).toBe(true);
      const state = buildDashboardState(events as never, { executionId: exec });
      const layer = state.nodes["n1"]!.audit.llm_judge!;
      expect(layer.verificationState).toBe("UNVERIFIED");
      expect(layer.reasonCode).toBe("reviewer_test_transport");
      const score = scoreExecution(exec, log);
      expect(score.verificationState).toBe("UNVERIFIED");
      expect(score.reasonCode).toBe("reviewer_test_transport");
      expect(score.score).toBeLessThan(100);
      expect(readFileSync(file, "utf8")).toContain("injected_test_transport");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("a real-provenance record and a legacy record stay VERIFIED through the same consumers", () => {
    for (const extra of [{ reviewer_model: "claude-opus-4-8", reviewer_provenance: realProvenance }, { reviewer_model: "claude-opus-4-8" }]) {
      const { dir, log, exec } = logWith(extra);
      try {
        const events = log.read(exec) as unknown as AuditEvent[];
        const layer = buildDashboardState(events as never, { executionId: exec }).nodes["n1"]!.audit.llm_judge!;
        expect(layer.reasonCode).toBe("verified_pass");
        expect(layer.verificationState).toBe("VERIFIED");
        const score = scoreExecution(exec, log);
        expect(score.reasonCode).not.toBe("reviewer_test_transport");
        expect(score.verificationState).toBe("VERIFIED");
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  });
});

describe("dashboard copy", () => {
  const html = readFileSync(join(process.cwd(), "bin", "dashboard.html"), "utf8");
  it("says plainly that a stub report is simulated and not a model verification", () => {
    expect(html).toContain("reviewer_test_transport:");
    expect(html).toContain("Simulated review: this report came from an injected test transport");
    expect(html).toContain("does not count as a model verification");
  });
});

// ─── review-quality pass rate: simulated model reviews are excluded from numerator AND denominator ───────────────

describe("auditPassRate and simulated reviews", () => {
  const ev = (event: string, fields: Record<string, unknown>) => ({ event, ...fields });
  const judge = (event: "AUDIT_PASS" | "AUDIT_FAIL", extra: Record<string, unknown>) => ev(event, { audit_layer: "llm_judge", node_id: "n1", ...extra });
  const SIM = { reviewer_model: INJECTED_REVIEWER_TRANSPORT, reviewer_provenance: stubProvenance };
  const REAL = { reviewer_model: "claude-opus-4-8", reviewer_provenance: realProvenance };

  it("recognises only an explicit marker on a model-review pass/fail", () => {
    expect(isSimulatedReviewEvent(judge("AUDIT_PASS", SIM))).toBe(true);
    expect(isSimulatedReviewEvent(judge("AUDIT_FAIL", { reviewer_provenance: stubProvenance }))).toBe(true);
    expect(isSimulatedReviewEvent(judge("AUDIT_PASS", REAL))).toBe(false);
    expect(isSimulatedReviewEvent(judge("AUDIT_PASS", { reviewer_model: "claude-opus-4-8" }))).toBe(false); // legacy
    expect(isSimulatedReviewEvent(judge("AUDIT_PASS", {}))).toBe(false);
    // the marker on another layer or event type is not a simulated model review
    expect(isSimulatedReviewEvent(ev("AUDIT_PASS", { audit_layer: "static", ...SIM }))).toBe(false);
    expect(isSimulatedReviewEvent(ev("AUDIT_UNVERIFIED", { audit_layer: "llm_judge", ...SIM }))).toBe(false);
  });

  it("countAuditEvents keeps the raw counts and drops simulated reviews from the review basis", () => {
    const events = [ev("AUDIT_FAIL", { audit_layer: "static" }), judge("AUDIT_PASS", SIM), ev("AUDIT_PASS", { audit_layer: "consistency" })];
    expect(countAuditEvents(events)).toEqual({ rawPass: 2, rawFail: 1, reviewPass: 1, reviewFail: 1, simulated: 1 });
    expect(countAuditEvents([judge("AUDIT_PASS", REAL), judge("AUDIT_PASS", {})])).toEqual({ rawPass: 2, rawFail: 0, reviewPass: 2, reviewFail: 0, simulated: 0 });
  });

  function scored(judgeExtra: Record<string, unknown>) {
    const dir = mkdtempSync(join(tmpdir(), "aegis-apr-"));
    const log = new AuditLog(join(dir, "audit-log.jsonl"), "apr-secret");
    const exec = "exec_apr";
    try {
      log.append("PLAN_CREATED", exec, { goal: "t", risk_level: "L2", node_count: 1, nodes: ["n1"] } as never);
      log.append("NODE_COMPLETED", exec, { node_id: "n1", status: "completed" } as never);
      log.append("AUDIT_FAIL", exec, { node_id: "n1", audit_layer: "static", checks_passed: [], checks_failed: ["x"] } as never);
      log.append("AUDIT_PASS", exec, { node_id: "n1", audit_layer: "llm_judge", overall_score: 95, verification_state: "VERIFIED", reason_code: "verified_pass",
        required_layers: ["static", "llm_judge", "consistency"], layers_run: ["static", "llm_judge"], ...judgeExtra } as never);
      log.append("AUDIT_PASS", exec, { node_id: "*", audit_layer: "consistency", issues: [] } as never);
      return { score: scoreExecution(exec, log), verifyOk: log.verify().valid };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  it("a simulated pass earns no review-quality credit: 1/2 instead of 2/3, raw rate preserved, HMAC chain valid", () => {
    const { score, verifyOk } = scored(SIM);
    expect(score.auditPassRate).toBeCloseTo(1 / 2, 5);
    expect(score.rawAuditPassRate).toBeCloseTo(2 / 3, 5);
    expect(score.simulatedAuditEvents).toBe(1);
    expect(verifyOk).toBe(true);
  });

  it("a real review and a legacy record count in full (2/3), with nothing excluded", () => {
    for (const extra of [REAL, { reviewer_model: "claude-opus-4-8" }]) {
      const { score } = scored(extra);
      expect(score.auditPassRate).toBeCloseTo(2 / 3, 5);
      expect(score.rawAuditPassRate).toBeCloseTo(2 / 3, 5);
      expect(score.simulatedAuditEvents).toBe(0);
    }
  });

  it("the simulated run scores strictly below the identical real run", () => {
    expect(scored(SIM).score.score).toBeLessThan(scored(REAL).score.score);
  });
});

// ─── dashboard presentation, using the REAL shipped functions lifted out of bin/dashboard.html ─────────────────────

describe("dashboard presentation of a simulated review", () => {
  const HTML = readFileSync(join(process.cwd(), "bin", "dashboard.html"), "utf8");
  const fn = (name: string): string => {
    const start = HTML.indexOf(`function ${name}(`);
    if (start < 0) throw new Error(`function ${name} not found`);
    return HTML.slice(start, HTML.indexOf("\n}\n", start) + 2);
  };
  const cst = (name: string): string => { const a = HTML.indexOf(`\nconst ${name} =`); return HTML.slice(a + 1, HTML.indexOf("];\n", a + 1) + 2); };
  const evidenceOf = new Function([cst("LAYERS"), fn("evidenceOf"), "return evidenceOf;"].join("\n"))() as
    (n: unknown, view: unknown) => { rows: Array<{ key: string; state: string; simulated: boolean }>; standing: string; passedN: number; simulatedN: number; unverifiedN: number };
  const narrate = new Function("esc", "fmtInt", "f5ValidId", "gateActor", "planTasks", "app", [fn("isSimulatedAudit"), fn("narrate"), "return narrate;"].join("\n"))(
    (x: unknown) => String(x), (x: unknown) => String(x), () => false, () => "", () => [], {}) as (e: Record<string, unknown>, st: unknown) => string;
  const taskState = new Function([cst("LAYERS"), fn("evidenceOf"), fn("taskState"), "return taskState;"].join("\n"))() as
    (n: unknown, view: unknown) => { g: string; w: string };
  const node = (judgeLayer: Record<string, unknown>) => ({ nodeId: "n1", status: "COMPLETED", audit: {
    static: { layer: "static", passed: true }, llm_judge: { layer: "llm_judge", ...judgeLayer }, consistency: { layer: "consistency", passed: true } } });
  const sim = { passed: true, verificationState: "UNVERIFIED", reasonCode: "reviewer_test_transport", overallScore: 95 };
  const real = { passed: true, verificationState: "VERIFIED", reasonCode: "verified_pass", overallScore: 95 };

  it("per-node: a simulated review is not a passed model review (state, standing, task wording)", () => {
    const e = evidenceOf(node(sim), {});
    const row = e.rows.find((r) => r.key === "llm_judge")!;
    expect(row.simulated).toBe(true);
    expect(row.state).toBe("unverified");
    expect(e.passedN).toBe(2);              // static + consistency only
    expect(e.simulatedN).toBe(1);
    expect(e.standing).toBe("unverified");  // never "full"
    expect(taskState(node(sim), {}).w).toBe("Done · simulated review (not a model verification)");
  });

  it("per-node: real and legacy reviews are unchanged (pass, full, response verified)", () => {
    for (const lr of [real, { passed: true, verificationState: "VERIFIED", reasonCode: "verified_pass" }, { passed: true }]) {
      const e = evidenceOf(node(lr), {});
      expect(e.rows.find((r) => r.key === "llm_judge")!.simulated).toBe(false);
      expect(e.rows.find((r) => r.key === "llm_judge")!.state).toBe("pass");
      expect(e.standing).toBe("full");
      expect(e.simulatedN).toBe(0);
    }
    expect(taskState(node(real), {}).w).toBe("Done · response verified");
  });

  it("event feed: a simulated pass/fail says so; a real or legacy one reads as before", () => {
    const base = { audit_layer: "llm_judge", node_id: "n1", overall_score: 95 };
    const simPass = narrate({ ...base, event: "AUDIT_PASS", reviewer_model: INJECTED_REVIEWER_TRANSPORT, reviewer_provenance: stubProvenance }, {});
    expect(simPass).toContain("Simulated review (test transport — no model invoked) reported a pass");
    expect(simPass).toContain("not a model verification");
    expect(simPass).not.toMatch(/^Model review passed/);
    expect(narrate({ ...base, event: "AUDIT_FAIL", reviewer_provenance: stubProvenance }, {})).toContain("Simulated review (test transport");
    expect(narrate({ ...base, event: "AUDIT_PASS", reviewer_model: "claude-opus-4-8", reviewer_provenance: realProvenance }, {})).toMatch(/^Model review passed on .*scored 95\/100$/);
    expect(narrate({ ...base, event: "AUDIT_PASS" }, {})).toMatch(/^Model review passed on /); // legacy: no provenance inferred
  });

  it("the feed marker and the amber tone are wired to the helper", () => {
    expect(HTML).toContain("${isSimulatedAudit(e)?'g-check':EVENT_TONE(e.event)}");
  });
});
