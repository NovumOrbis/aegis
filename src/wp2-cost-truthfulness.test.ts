/**
 * WP-2 — cost and token truthfulness (F2, F7) and Corrective R1 (D1–D5).
 *
 * F2: a sum of recorded worker usage was shown as the execution's total cost
 *     ("Measured: 100%") although Plan and Audit Judge invocations carry no
 *     usage in the log.
 * F7: EXECUTION_COMPLETED.total_tokens was a literal 0 while worker usage
 *     records held 1,427 tokens.
 * D1: the canvas `aggregates` SSE dropped the project cost fields.
 * D2: a running execution claimed a final total.
 * D3: invalid numeric usage counted as measured.
 * D4: usage was accepted without a matching worker invocation.
 * D5: machine-readable `total_*` fields read as execution totals.
 *
 * Synthetic audit evidence only (in-memory or freshly signed disposable logs);
 * no provider requests are made.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import http from "http";
import { AuditLog, type AuditEvent, type EventType } from "./audit-log.js";
import { computeCostCoverage, computeCostSummary } from "./cost-summary.js";
import { buildCanvasState } from "./canvas-state.js";
import { buildDashboardState, toSseMessages } from "./dashboard-state.js";
import { INVOCATION_COVERAGE_CONTRACT, CANCELLATION_CONTRACT, TERMINATION_SCOPE } from "./cancellation.js";
import { createRun, getRun, type RunConfig } from "./run-store.js";
import { startRun, type OrchestrationRuntimeOptions } from "./orchestration-runtime.js";
import type { DAGPlan } from "./decomposer.js";
import { boundTestContext } from "./test-support/test-target.js";
import { writeSignedAuditFixture } from "./test-audit-fixtures.js";

const EXEC = "exec_wp2cost";

// ─── Synthetic evidence builder ──────────────────────────────────────────────

type Raw = [EventType, Record<string, unknown>];

function events(raw: Raw[], executionId = EXEC): AuditEvent[] {
  return raw.map(([event, fields], i) => ({
    ts: `2026-10-14T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
    event, execution_id: executionId, seq: i + 1, hmac: "h", ...fields,
  }));
}

const anchor = (): Raw => ["INVOCATION_COVERAGE_ESTABLISHED", {
  coverage_contract: INVOCATION_COVERAGE_CONTRACT, coverage_anchor: "execution_start",
}];
const admit = (id: string, role: string, nodeId?: string): Raw => ["INVOCATION_ADMITTED", {
  invocation_call_id: id, role, run_id: "run_wp2", admission_contract: INVOCATION_COVERAGE_CONTRACT,
  ...(nodeId !== undefined ? { node_id: nodeId } : {}),
}];
const settle = (
  id: string, role: string, nodeId?: string,
  business = "completed", resource = "exited_and_closed",
): Raw => ["INVOCATION_SETTLED", {
  invocation_call_id: id, role, run_id: "run_wp2", business_outcome: business, resource_outcome: resource,
  observed_by: "harness_adapter", process_result: { kind: "adapter_returned", ok: business === "completed" },
  settlement_contract: INVOCATION_COVERAGE_CONTRACT, ...(nodeId !== undefined ? { node_id: nodeId } : {}),
}];
const started = (nodeId: string, callId: string): Raw => ["NODE_STARTED", {
  node_id: nodeId, invocation_call_id: callId, node_name: nodeId, harness: "claude", model: "claude-sonnet-4-6",
}];
const completed = (nodeId: string, callId: string, input: unknown, output: unknown, cost: unknown,
  extra: Record<string, unknown> = {}): Raw => ["NODE_COMPLETED", {
  node_id: nodeId, invocation_call_id: callId, node_name: nodeId, status: "completed",
  tokens_used: typeof input === "number" && typeof output === "number" ? input + output : 0,
  input_tokens: input, output_tokens: output, tokens_estimated: false,
  model: "claude-sonnet-4-6", harness: "claude",
  ...(cost !== undefined ? { cost_usd: cost } : {}), ...extra,
}];
/** A worker invocation that completed with adapter-reported usage. */
const worker = (nodeId: string, callId: string, input: unknown, output: unknown, cost: unknown,
  extra: Record<string, unknown> = {}): Raw[] => [
  admit(callId, "task_executor", nodeId), started(nodeId, callId),
  settle(callId, "task_executor", nodeId), completed(nodeId, callId, input, output, cost, extra),
];
const plan = (id = "inv_plan"): Raw[] => [admit(id, "plan_agent"), settle(id, "plan_agent"), ["PLAN_CREATED", {
  goal: "g", risk_level: "L1", node_count: 2, invocation_provenance: { invocation_call_id: id },
}]];
const judge = (id: string, nodeId: string): Raw[] => [
  admit(id, "audit_judge", nodeId), settle(id, "audit_judge", nodeId),
];
const done = (totalTokens: unknown = 0): Raw => ["EXECUTION_COMPLETED", {
  total_tokens: totalTokens, duration_seconds: 70, nodes_completed: 2, nodes_failed: 0,
}];
const aborted = (): Raw => ["ABORTED", { reason: "node failed" }];
const legacySummary = (): Raw => ["COST_SUMMARY", {
  execution_id: EXEC, total_input_tokens: 11, total_output_tokens: 1416, total_cost_usd: 0.021273,
  by_model: { "claude-sonnet-4-6": { tokens: 1427, cost: 0.021273, node_count: 2 } },
  by_harness: { claude: { tokens: 1427, cost: 0.021273, node_count: 2 } }, by_provider: {}, estimated_fraction: 0,
}];

/**
 * The C1-R1 shape: plan ×1, two measured workers (916 + 511 = 1,427 tokens,
 * $0.013656 + $0.007617 = $0.021273), a historical COST_SUMMARY written before
 * the two Audit Judge calls, and the historical EXECUTION_COMPLETED.total_tokens = 0.
 */
function c1r1Raw(): Raw[] {
  return [
    anchor(),
    ...plan(),
    ...worker("n1", "inv_w1", 7, 909, 0.013656),
    ...worker("n2", "inv_w2", 4, 507, 0.007617),
    legacySummary(),
    ...judge("inv_j1", "n1"),
    ["AUDIT_PASS", { node_id: "n1", audit_layer: "llm_judge", invocation_provenance: { invocation_call_id: "inv_j1" } }],
    ...judge("inv_j2", "n2"),
    ["AUDIT_PASS", { node_id: "n2", audit_layer: "llm_judge", invocation_provenance: { invocation_call_id: "inv_j2" } }],
    done(0),
  ];
}

/** A finished execution whose only invocations are measured workers. */
function completeRaw(): Raw[] {
  return [anchor(), ...worker("n1", "inv_w1", 100, 200, 0.01), ...worker("n2", "inv_w2", 50, 50, 0.002), done(400)];
}

const cov = (raw: Raw[], executionId = EXEC) => computeCostCoverage(events(raw, executionId), executionId);

// ─── F2: coverage semantics ──────────────────────────────────────────────────

describe("WP-2 F2 — cost coverage", () => {
  it("1/A. C1-R1: five known, two measured, three unknown → partial, total UNKNOWN, subtotal preserved", () => {
    const c = cov(c1r1Raw());
    expect(c.scope).toBe("terminal");
    expect(c.status).toBe("partial");
    expect(c.invocations_known).toBe(5);
    expect(c.invocations_measured).toBe(2);
    expect(c.invocations_missing).toBe(3);
    expect(c.unmeasured_by_role).toEqual({ plan_agent: 1, audit_judge: 2 });
    expect(c.recorded_tokens).toBe(1427);
    expect(c.recorded_cost_usd).toBeCloseTo(0.021273, 9);
    expect(c.execution_total_cost_usd).toBeNull();
    expect(c.execution_total_tokens).toBeNull();
    for (const i of c.invocations.filter(x => x.role !== "task_executor")) {
      expect(i).toMatchObject({ usage: "missing", reason: "usage_not_recorded_for_role" });
    }
  });

  it("7/B. terminal and every invocation measured → complete, total equals the recorded sum", () => {
    const c = cov(completeRaw());
    expect(c).toMatchObject({ scope: "terminal", terminal_event: "EXECUTION_COMPLETED", status: "complete" });
    expect(c.invocations_known).toBe(2);
    expect(c.execution_total_tokens).toBe(400);
    expect(c.execution_total_cost_usd).toBeCloseTo(0.012, 9);
  });

  it("C. invocations occurred but none has usage → none, total UNKNOWN", () => {
    const c = cov([anchor(), ...plan(), ...judge("inv_j1", "n1"), done()]);
    expect(c.status).toBe("none");
    expect(c.invocations_known).toBe(2);
    expect(c.invocations_missing).toBe(2);
    expect(c.recorded_tokens).toBe(0);
    expect(c.execution_total_tokens).toBeNull();
    expect(c.execution_total_cost_usd).toBeNull();
  });

  it("D. terminal with no model invocations → no_invocations, a known zero total", () => {
    const c = cov([anchor(), ["SPEC_SKIPPED", { reason: "x" }], done()]);
    expect(c).toMatchObject({ scope: "terminal", status: "no_invocations", invocations_known: 0 });
    expect(c.execution_total_tokens).toBe(0);
    expect(c.execution_total_cost_usd).toBe(0);
  });

  it("E. missing cache-token fields: input/output measured, cache usage stated as not recorded, nothing invented", () => {
    const c = cov([anchor(), ...worker("n1", "inv_w1", 10, 20, 0.001), done()]);
    expect(c.status).toBe("complete");
    expect(c.cache_usage).toBe("not_recorded");
    expect(Object.keys(c).filter(k => k.includes("cache_read") || k.includes("cache_creation"))).toEqual([]);
    expect(c.cost_basis).toBe("aegis_price_table");
  });

  it("10/F. a legitimately measured zero is measured; absent usage fields are missing", () => {
    const zero = cov([anchor(), ...worker("n1", "inv_w1", 0, 0, 0), done()]);
    expect(zero.status).toBe("complete");
    expect(zero.execution_total_tokens).toBe(0);
    expect(zero.execution_total_cost_usd).toBe(0);

    const absentRaw = worker("n1", "inv_w1", 0, 0, 0);
    const doneFields = absentRaw[3]![1];
    delete doneFields["input_tokens"];
    delete doneFields["output_tokens"];
    const absent = cov([anchor(), ...absentRaw, done()]);
    expect(absent.status).toBe("none");
    expect(absent.invocations[0]).toMatchObject({ usage: "missing", reason: "usage_fields_incomplete" });
    expect(absent.execution_total_tokens).toBeNull();

    const noCost = cov([anchor(), ...worker("n1", "inv_w1", 5, 5, undefined), done()]);
    expect(noCost.invocations[0]).toMatchObject({ usage: "missing", reason: "cost_not_recorded" });
    expect(noCost.execution_total_cost_usd).toBeNull();

    const estimated = cov([anchor(), ...worker("n1", "inv_w1", 0, 40, 0.0001, { tokens_estimated: true }), done()]);
    expect(estimated.status).toBe("partial");
    expect(estimated.invocations_estimated).toBe(1);
    expect(estimated.execution_total_tokens).toBeNull();
  });

  it("G. an unsettled admission and a failed invocation are missing, never zero", () => {
    const c = cov([
      anchor(),
      ...worker("n1", "inv_w1", 10, 10, 0.001),
      admit("inv_w2", "task_executor", "n2"), started("n2", "inv_w2"),
      settle("inv_w2", "task_executor", "n2", "failed", "unknown"),
      ["NODE_FAILED", { node_id: "n2", invocation_call_id: "inv_w2", node_name: "n2", error: "boom" }],
      admit("inv_j1", "audit_judge", "n1"),
      done(),
    ]);
    expect(c.status).toBe("partial");
    const byId = new Map(c.invocations.map(i => [i.invocation_call_id, i]));
    expect(byId.get("inv_w2")).toMatchObject({ usage: "missing", reason: "failed_usage_unknown" });
    expect(byId.get("inv_j1")).toMatchObject({ usage: "missing", reason: "invocation_unsettled" });
    expect(c.execution_total_tokens).toBeNull();
  });

  it("legacy log without an invocation anchor → incomputable, total UNKNOWN, recorded subtotal kept", () => {
    const c = cov([
      ["NODE_STARTED", { node_id: "n1", harness: "claude" }],
      ["NODE_COMPLETED", { node_id: "n1", tokens_used: 30, input_tokens: 10, output_tokens: 20,
        tokens_estimated: false, model: "m", cost_usd: 0.5 }],
      done(),
    ]);
    expect(c.status).toBe("incomputable");
    expect(c.invocation_set).toBe("admission_set_incomputable");
    expect(c.invocations_known).toBeNull();
    expect(c.recorded_tokens).toBe(30);
    expect(c.recorded_cost_usd).toBe(0.5);
    expect(c.execution_total_cost_usd).toBeNull();
  });
});

// ─── D2: provisional vs terminal ─────────────────────────────────────────────

describe("WP-2 R1 D2 — a nonterminal execution never claims a final total", () => {
  it("4/C. a pending run with no invocations is provisional and does not claim a $0 final cost", () => {
    const c = cov([anchor(), ["SPEC_SKIPPED", { reason: "x" }]]);
    expect(c).toMatchObject({ scope: "provisional", status: "no_invocations" });
    expect(c.terminal_event).toBeUndefined();
    expect(c.execution_total_tokens).toBeNull();
    expect(c.execution_total_cost_usd).toBeNull();
  });

  it("5/A/B. executing with every admitted call measured: 100% so far, no confirmed total", () => {
    const c = cov([anchor(), ...worker("n1", "inv_w1", 10, 30, 0.004)]);
    expect(c).toMatchObject({ scope: "provisional", status: "complete", invocations_measured: 1, invocations_known: 1 });
    expect(c.recorded_cost_usd).toBeCloseTo(0.004, 9);
    expect(c.execution_total_cost_usd).toBeNull();
    expect(c.execution_total_tokens).toBeNull();
  });

  it("6. executing Worker followed by a newly admitted Judge: coverage drops, still provisional", () => {
    const before = cov([anchor(), ...worker("n1", "inv_w1", 10, 30, 0.004)]);
    const after = cov([anchor(), ...worker("n1", "inv_w1", 10, 30, 0.004), admit("inv_j1", "audit_judge", "n1")]);
    expect(before.status).toBe("complete");
    expect(after).toMatchObject({ scope: "provisional", status: "partial", invocations_known: 2 });
    expect(after.invocations.find(i => i.invocation_call_id === "inv_j1")).toMatchObject({ reason: "invocation_unsettled" });
  });

  it("8/E. a terminal partially measured execution keeps UNKNOWN totals", () => {
    const c = cov([anchor(), ...plan(), ...worker("n1", "inv_w1", 10, 30, 0.004), done()]);
    expect(c).toMatchObject({ scope: "terminal", status: "partial" });
    expect(c.execution_total_cost_usd).toBeNull();
  });

  it("9/I. failed (ABORTED) and confirmed-cancelled runs with an unresolved invocation keep UNKNOWN totals", () => {
    const failed = cov([anchor(), ...worker("n1", "inv_w1", 10, 30, 0.004), admit("inv_w2", "task_executor", "n2"), aborted()]);
    expect(failed).toMatchObject({ scope: "terminal", terminal_event: "ABORTED", status: "partial" });
    expect(failed.invocations.find(i => i.invocation_call_id === "inv_w2")).toMatchObject({
      usage: "missing", reason: "invocation_unsettled",
    });
    expect(failed.execution_total_cost_usd).toBeNull();

    const request: Raw = ["CANCELLATION_REQUESTED", {
      cancellation_contract: CANCELLATION_CONTRACT, source: "terminal", cancel_request_id: "c1", settle_deadline_ms: 1000,
    }];
    const settled = (outcome: string): Raw => ["CANCELLATION_SETTLED", {
      cancellation_contract: CANCELLATION_CONTRACT, termination_scope: TERMINATION_SCOPE, cancel_request_id: "c1",
      evidence_digest: "d", outcome,
    }];
    const base: Raw[] = [anchor(), ...worker("n1", "inv_w1", 10, 30, 0.004), admit("inv_w2", "task_executor", "n2"), request];
    const confirmed = cov([...base, settled("confirmed")]);
    expect(confirmed).toMatchObject({ scope: "terminal", terminal_event: "CANCELLATION_SETTLED" });
    expect(confirmed.execution_total_cost_usd).toBeNull();
    // An unconfirmed cancellation is not a trustworthy boundary: fail closed.
    expect(cov([...base, settled("unconfirmed")]).scope).toBe("provisional");
    // Even an ABORTED beside an unsettled cancellation request stays provisional.
    expect(cov([...base, aborted()]).scope).toBe("provisional");
  });

  it("F. an unsettled worker cannot count as measured even with a usage record", () => {
    const c = cov([anchor(), admit("inv_w1", "task_executor", "n1"), started("n1", "inv_w1"),
      completed("n1", "inv_w1", 10, 10, 0.001), done()]);
    expect(c.invocations[0]).toMatchObject({ usage: "missing", reason: "invocation_unsettled" });
    expect(c.execution_total_cost_usd).toBeNull();
  });

  it("14/G. a COST_SUMMARY written before post-wave Judge activity does not establish final coverage", () => {
    const raw = events(c1r1Raw());
    const atSummary = raw.slice(0, raw.findIndex(e => e.event === "COST_SUMMARY"));
    const snapshot = computeCostCoverage(atSummary, EXEC);
    expect(snapshot.scope).toBe("provisional");
    expect(snapshot.invocations_known).toBe(3);
    expect(snapshot.execution_total_cost_usd).toBeNull();
    // A forward COST_SUMMARY (the runtime's finalizeCost) records the same snapshot semantics.
    const forward = computeCostSummary(atSummary, EXEC);
    expect(forward.cost_scope).toBe("provisional");
    expect(forward.execution_total_cost_usd).toBeNull();
    const full = computeCostCoverage(raw, EXEC);
    expect(full.invocations_known).toBe(5);
    expect(full.evaluated_through_seq).toBe(raw[raw.length - 1]!.seq);
  });
});

// ─── D3: numeric validation ──────────────────────────────────────────────────

describe("WP-2 R1 D3 — only valid numbers are measurements", () => {
  const cases: Array<[string, unknown, unknown, unknown]> = [
    ["negative tokens", -5, 10, 0.001],
    ["negative cost", 5, 10, -0.001],
    ["fractional tokens", 5.5, 10, 0.001],
    ["NaN tokens", Number.NaN, 10, 0.001],
    ["Infinity tokens", Number.POSITIVE_INFINITY, 10, 0.001],
    ["Infinity cost", 5, 10, Number.POSITIVE_INFINITY],
    ["NaN cost", 5, 10, Number.NaN],
    ["unsafe-integer tokens", Number.MAX_SAFE_INTEGER + 2, 10, 0.001],
    ["string tokens", "5", 10, 0.001],
    ["null cost", 5, 10, null],
  ];
  for (const [label, input, output, cost] of cases) {
    it(`11. ${label} is not measured and never yields a complete total`, () => {
      const c = cov([anchor(), ...worker("n1", "inv_w1", input, output, cost), done()]);
      expect(c.invocations_measured).toBe(0);
      expect(c.status).not.toBe("complete");
      expect(c.invalid_usage_records).toBe(1);
      expect(c.invocations[0]).toMatchObject({ usage: "missing", reason: "usage_invalid" });
      expect(c.execution_total_tokens).toBeNull();
      expect(c.execution_total_cost_usd).toBeNull();
      // Not coerced into the subtotal.
      expect(c.recorded_tokens).toBe(0);
      expect(c.recorded_cost_usd).toBe(0);
      // JSON round-trip cannot turn an Infinity into a "complete" null.
      expect(JSON.parse(JSON.stringify(c)).status).toBe(c.status);
    });
  }

  it("11. individually valid values whose sum overflows → incomputable, no total", () => {
    const big = Number.MAX_SAFE_INTEGER - 1;
    const c = cov([anchor(), ...worker("n1", "inv_w1", big, 0, 0.001), ...worker("n2", "inv_w2", big, 0, 0.001), done()]);
    expect(c.status).toBe("incomputable");
    expect(c.invocation_set).toBe("recorded_usage_unrepresentable");
    expect(c.recorded_tokens).toBeNull();
    expect(c.execution_total_tokens).toBeNull();
    expect(c.execution_total_cost_usd).toBeNull();
  });
});

// ─── D4: invocation provenance ───────────────────────────────────────────────

describe("WP-2 R1 D4 — measured usage needs a matching executed worker invocation", () => {
  it("12. a NODE_COMPLETED bound to an audit_judge admission is not measured", () => {
    const c = cov([anchor(), admit("inv_j", "audit_judge", "n1"), settle("inv_j", "audit_judge", "n1"),
      completed("n1", "inv_j", 10, 10, 0.001), done()]);
    expect(c.invocations[0]).toMatchObject({ role: "audit_judge", usage: "missing", reason: "usage_record_role_mismatch" });
    expect(c.execution_total_cost_usd).toBeNull();
  });

  it("12. a wrong node id is not measured", () => {
    const c = cov([anchor(), admit("inv_w", "task_executor", "n1"), started("n1", "inv_w"),
      settle("inv_w", "task_executor", "n1"), completed("n2", "inv_w", 10, 10, 0.001), done()]);
    expect(c.invocations[0]).toMatchObject({ usage: "missing", reason: "node_identity_mismatch" });
  });

  it("wrong execution id: a usage record from another execution is not this execution's measurement", () => {
    const own = events([anchor(), admit("inv_w", "task_executor", "n1"), settle("inv_w", "task_executor", "n1"), done()]);
    const foreign = events([completed("n1", "inv_w", 10, 10, 0.001)], "exec_other");
    const c = computeCostCoverage([...own, ...foreign], EXEC);
    expect(c.invocations[0]).toMatchObject({ usage: "missing" });
    expect(c.recorded_tokens).toBe(0);
    expect(c.execution_total_cost_usd).toBeNull();
  });

  it("duplicate settlement and conflicting records make the inventory incomputable or the call missing", () => {
    const dupSettle = cov([anchor(), ...worker("n1", "inv_w", 10, 10, 0.001), settle("inv_w", "task_executor", "n1"), done()]);
    expect(dupSettle.status).toBe("incomputable");
    expect(dupSettle.execution_total_cost_usd).toBeNull();

    const dupRecords = cov([anchor(), ...worker("n1", "inv_w", 10, 10, 0.001), completed("n1", "inv_w", 1, 1, 0.0001), done()]);
    expect(dupRecords.invocations[0]).toMatchObject({ usage: "missing", reason: "duplicate_usage_records" });

    const conflicting = cov([anchor(), admit("inv_w", "task_executor", "n1"), started("n1", "inv_w"),
      settle("inv_w", "task_executor", "n1", "failed", "exited_and_closed"), completed("n1", "inv_w", 10, 10, 0.001), done()]);
    expect(conflicting.status).toBe("incomputable");
  });

  it("13. no_process_spawned is never measured usage; without a record it is no model call", () => {
    const withRecord = cov([anchor(), admit("inv_w", "task_executor", "n1"), started("n1", "inv_w"),
      settle("inv_w", "task_executor", "n1", "completed", "no_process_spawned"), completed("n1", "inv_w", 10, 10, 0.001), done()]);
    expect(withRecord.invocations[0]).toMatchObject({ usage: "missing", reason: "settlement_not_executed" });
    expect(withRecord.execution_total_cost_usd).toBeNull();

    const noRecord = cov([anchor(), admit("inv_p", "plan_agent"), settle("inv_p", "plan_agent", undefined, "completed", "no_process_spawned"), done()]);
    expect(noRecord).toMatchObject({ status: "no_invocations", invocations_without_model_call: 1 });
  });

  it("13. spawn_failed is usage-unknown, not zero", () => {
    const c = cov([
      anchor(), admit("inv_w", "task_executor", "n1"), started("n1", "inv_w"),
      settle("inv_w", "task_executor", "n1", "failed", "spawn_failed"),
      ["NODE_FAILED", { node_id: "n1", invocation_call_id: "inv_w", node_name: "n1", error: "boom" }],
      aborted(),
    ]);
    expect(c.status).toBe("none");
    expect(c.invocations[0]).toMatchObject({ usage: "missing", reason: "failed_usage_unknown" });
    expect(c.execution_total_cost_usd).toBeNull();
  });

  it("a measured worker with valid provenance is measured; Plan/Judge stay unknown", () => {
    const c = cov(c1r1Raw());
    const usage = Object.fromEntries(c.invocations.map(i => [i.invocation_call_id, i.usage]));
    expect(usage).toEqual({ inv_plan: "missing", inv_w1: "measured", inv_w2: "measured", inv_j1: "missing", inv_j2: "missing" });
  });
});

// ─── H: historical C1-R1-style evidence ──────────────────────────────────────

describe("WP-2 H — historical C1-R1-style evidence projects truthfully without rewriting", () => {
  it("$0.021273 stays a recorded subtotal; the execution total is UNKNOWN", () => {
    const raw = events(c1r1Raw());
    const before = JSON.stringify(raw);
    const summary = computeCostSummary(raw, EXEC);
    // Legacy-named fields keep their exact historical arithmetic …
    expect(summary.total_cost_usd).toBeCloseTo(0.021273, 9);
    expect(summary.total_input_tokens + summary.total_output_tokens).toBe(1427);
    // … and are explicitly marked, beside the explicit contract (D5).
    expect(summary.total_semantics).toBe("recorded_subtotal");
    expect(summary.recorded_cost_usd).toBeCloseTo(0.021273, 9);
    expect(summary.execution_total_cost_usd).toBeNull();
    expect(summary.execution_total_tokens).toBeNull();
    expect(summary.coverage_status).toBe("partial");
    expect(summary.cost_scope).toBe("terminal");
    expect(JSON.stringify(raw)).toBe(before);
  });

  it("I. the historical total_tokens = 0 is not projected as a measurement on any surface", () => {
    const raw = events(c1r1Raw());
    const canvas = buildCanvasState(raw, "p").executions[0]!;
    expect(canvas.totalTokens).toBe(1427);
    expect(canvas.executionTotalTokens).toBeNull();
    const dash = buildDashboardState(raw, { executionId: EXEC });
    expect(dash.cost.totalTokens).toBe(1427);
    expect(dash.cost.coverage?.execution_total_tokens).toBeNull();
  });
});

// ─── J / D5: consistent interpretation and explicit semantics ───────────────

describe("WP-2 J/D5 — Canvas, Dashboard and API carry one reading with explicit semantics", () => {
  it("Canvas and Dashboard carry the producer's coverage and classify every legacy figure", () => {
    const raw = events(c1r1Raw());
    const producer = computeCostCoverage(raw, EXEC);
    const canvasState = buildCanvasState(raw, "p");
    const canvas = canvasState.executions[0]!;
    expect(canvas.costCoverage).toEqual(producer);
    expect(canvas.totalCostUsd).toBeNull();
    expect(canvas.costSemantics).toMatchObject({
      totalTokens: "recorded_subtotal", costUsd: "recorded_subtotal", estimatedCost: "heuristic_estimate",
    });
    expect(canvasState.costSemantics).toMatchObject({ totalCost: "heuristic_estimate", totalTokens: "recorded_subtotal" });
    expect(canvasState.knownTotalCost).toBeNull();
    expect(canvasState.recordedCost).toBeCloseTo(0.021273, 9);
    expect(canvasState.recordedTokens).toBe(1427);
    const dash = buildDashboardState(raw, { executionId: EXEC });
    expect(dash.cost.coverage).toEqual(producer);
    expect(dash.cost.costSemantics?.estimatedCostUsd).toBe("recorded_subtotal_or_heuristic_estimate");
  });

  it("16/H. one known and one unknown execution total → project total unknown; two known → summed", () => {
    const known = events(completeRaw(), "exec_known");
    const unknown = events(c1r1Raw());
    const running = events([anchor(), ...worker("n1", "inv_w1", 10, 30, 0.004)], "exec_running");
    expect(buildCanvasState(known, "p").knownTotalCost).toBeCloseTo(0.012, 9);
    const mixed = buildCanvasState([...known, ...unknown], "p");
    expect(mixed.knownTotalCost).toBeNull();
    expect(mixed.recordedCost).toBeCloseTo(0.033273, 9);
    // A provisional execution also keeps the project total unknown.
    expect(buildCanvasState([...known, ...running], "p").knownTotalCost).toBeNull();
  });

  it("a Plan or Judge admission changes coverage and reaches a watching dashboard", () => {
    const base: Raw[] = [anchor(), ...worker("n1", "inv_w1", 10, 10, 0.001)];
    const prev = buildDashboardState(events(base), { executionId: EXEC });
    const nextEvents = events([...base, admit("inv_j1", "audit_judge", "n1")]);
    const next = buildDashboardState(nextEvents, { executionId: EXEC });
    expect(prev.cost.coverage?.status).toBe("complete");
    expect(next.cost.coverage?.status).toBe("partial");
    const cost = toSseMessages(nextEvents.at(-1)!, prev, next).find(m => m.type === "cost");
    expect(cost).toBeDefined();
    expect(cost && "cost" in cost ? cost.cost.coverage?.scope : undefined).toBe("provisional");
  });
});

// ─── Dashboard UI helpers (extracted from the shipped HTML) ─────────────────

describe("WP-2 Dashboard UI — never shows a subtotal or a provisional figure as spent", () => {
  const html = readFileSync(join(process.cwd(), "bin", "dashboard.html"), "utf8");
  const fn = (name: string) => {
    const start = html.indexOf(`function ${name}(`);
    return html.slice(start, html.indexOf("\nfunction ", start + 1));
  };
  const ui = new Function([
    "const esc = (s) => s == null ? '' : String(s);",
    "const fmtUsd = (v) => '$' + (typeof v==='number'&&isFinite(v)?v:0).toFixed(4);",
    "const fmtInt = (v) => String(typeof v==='number'?v:0);",
    "const fact = (k, v) => `${k}=${v};`;",
    html.match(/const COST_ROLE = [^\n]*/)![0],
    ...["costTotalKnown", "costSoFar", "costSpentLabel", "costRecordedLabel", "costRecordedKey", "costTokensLabel",
      "costTokensKey", "costRowLabel", "costCoverageText", "costCoverageFact", "spendFacts", "spendRows"].map(fn),
    "return { costSpentLabel, costRowLabel, costCoverageText, costCoverageFact, spendFacts, spendRows };",
  ].join("\n"))() as Record<string, (...a: unknown[]) => string>;

  it("no legacy figure is rendered as spend", () => {
    expect(html).not.toMatch(/fmtUsd\(\s*[a-z.&]*estimatedCostUsd/);
    expect(html).not.toMatch(/fmtUsd\(app\.agg\.totalCost\)/);
    expect(html).not.toMatch(/fact\('measured'/);
    expect(html).not.toMatch(/fmtUsd\(app\.agg\.recordedCost\)\)/);
  });

  it("terminal partial (C1-R1): spent unknown, recorded subtotal, partial qualifiers", () => {
    const c = cov(c1r1Raw());
    expect(ui.costSpentLabel!(c)).toBe("unknown");
    expect(ui.spendFacts!(c, 1427)).toBe("spent=unknown;recorded=$0.0213;tokens recorded=1427;");
    expect(ui.costRowLabel!(c)).toBe("$0.0213 partial");
    expect(ui.costCoverageText!(c)).toContain("2 of 5 model invocations");
    expect(ui.costCoverageText!(c)).toContain("Plan ×1, Audit Judge ×2");
    expect(ui.costCoverageFact!(c)).toBe("2 of 5 measured");
  });

  it("provisional 100%: labelled so far, no spent figure", () => {
    const c = cov([anchor(), ...worker("n1", "inv_w1", 10, 30, 0.004)]);
    expect(ui.costSpentLabel!(c)).toBe("unknown");
    expect(ui.spendFacts!(c, 40)).toBe("spent=unknown;recorded so far=$0.0040;tokens so far=40;");
    expect(ui.costRowLabel!(c)).toBe("$0.0040 so far");
    expect(ui.costCoverageText!(c)).toContain("all 1 model invocations so far");
    expect(ui.costCoverageText!(c)).toContain("no final total exists yet");
    expect(ui.costCoverageFact!(c)).toBe("1 of 1 measured so far");
  });

  it("terminal complete shows the measured total; none and incomputable are not called partial", () => {
    const complete = cov(completeRaw());
    expect(ui.costSpentLabel!(complete)).toBe("$0.0120");
    expect(ui.costRowLabel!(complete)).toBe("$0.0120");
    const none = cov([anchor(), ...plan(), done()]);
    expect(ui.costRowLabel!(none)).toBe("unknown");
    expect(ui.costCoverageText!(none)).toMatch(/^None of the 1 model invocations has measured usage/);
    const incomputable = cov([["NODE_COMPLETED", { node_id: "n1", input_tokens: 1, output_tokens: 1, tokens_estimated: false, cost_usd: 0.5 }], done()]);
    expect(ui.costRowLabel!(incomputable)).toBe("$0.5000 recorded");
    expect(ui.costCoverageText!(incomputable)).toContain("cannot be enumerated");
    expect(ui.costSpentLabel!(undefined)).toBe("unknown");
  });

  it("unrepresentable recorded usage is unknown, never $0", () => {
    const big = Number.MAX_SAFE_INTEGER - 1;
    const c = cov([anchor(), ...worker("n1", "inv_w1", big, 0, 0.001), ...worker("n2", "inv_w2", big, 0, 0.001), done()]);
    expect(ui.spendFacts!(c, 0)).toBe("spent=unknown;recorded=unknown;tokens recorded=unknown;");
    expect(ui.costRowLabel!(c)).toBe("unknown");
  });
});

// ─── CLI (compiled dist; no provider calls) ─────────────────────────────────

describe("WP-2 CLI — cost-summary and replay", () => {
  const BIN = join(process.cwd(), "bin", "aegis.js");
  const SECRET = "wp2-cost-test-secret";
  let dir: string;
  let logPath: string;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: process.cwd(), stdio: "ignore" });
  }, 120000);
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-wp2-cli-"));
    logPath = join(dir, "audit-log.jsonl");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function seed(raw: Raw[]): void {
    const log = new AuditLog(logPath, SECRET);
    for (const [event, fields] of raw) log.append(event, EXEC, fields);
  }
  function cli(args: string[]): string {
    return execFileSync("node", [BIN, ...args], {
      env: { ...process.env, AEGIS_AUDIT_LOG: logPath, AEGIS_HMAC_SECRET: SECRET }, encoding: "utf8",
    });
  }

  it("C1-R1 shape: no 'Measured: 100%', total UNKNOWN, $0.021273 as a recorded subtotal", () => {
    seed(c1r1Raw());
    const out = cli(["cost-summary", EXEC]);
    expect(out).not.toContain("Measured: 100%");
    expect(out).not.toMatch(/^Total:/m);
    expect(out).toContain("Execution total: UNKNOWN (usage not measured for every model invocation)");
    expect(out).toContain("Recorded subtotal: 1,427 tokens · $0.0213 (partial)");
    expect(out).toContain("Coverage: PARTIAL — 2 of 5 model invocations measured; without measured usage: plan_agent ×1, audit_judge ×2");
    expect(out).toContain("not a provider bill; cache tokens not recorded");
  });

  it("15. cost-summary JSON states the distinction without UI text", () => {
    seed(c1r1Raw());
    const json = JSON.parse(cli(["cost-summary", EXEC, "--json"])) as Record<string, unknown>;
    expect(json).toMatchObject({
      total_cost_usd: 0.021273,
      total_semantics: "recorded_subtotal",
      recorded_tokens: 1427,
      execution_total_tokens: null,
      execution_total_cost_usd: null,
      cost_scope: "terminal",
      coverage_status: "partial",
    });
    expect(json["recorded_cost_usd"]).toBeCloseTo(0.021273, 9);
  });

  it("15. replay JSON qualifies total_tokens and separates recorded from execution total", () => {
    seed(c1r1Raw());
    const json = JSON.parse(cli(["replay", EXEC])) as Record<string, unknown>;
    expect(json).toMatchObject({
      total_tokens: 1427,
      total_tokens_semantics: "recorded_subtotal",
      recorded_tokens: 1427,
      execution_total_tokens: null,
      token_coverage: "partial",
      cost_scope: "terminal",
    });
  });

  it("provisional run: totals not final, coverage labelled so far", () => {
    seed([anchor(), ...worker("n1", "inv_w1", 10, 30, 0.004)]);
    const out = cli(["cost-summary", EXEC]);
    expect(out).toContain("Execution total: UNKNOWN (run not finished — no final total yet)");
    expect(out).toContain("Recorded subtotal: 40 tokens · $0.0040 (so far)");
    expect(out).toContain("Coverage: PROVISIONAL COMPLETE — 1 of 1 model invocations measured so far");
    const json = JSON.parse(cli(["cost-summary", EXEC, "--json"])) as Record<string, unknown>;
    expect(json).toMatchObject({ cost_scope: "provisional", execution_total_cost_usd: null });
  });

  it("terminal complete coverage prints the execution total", () => {
    seed(completeRaw());
    const out = cli(["cost-summary", EXEC]);
    expect(out).toContain("Execution total: 400 tokens · $0.0120");
    expect(out).toContain("Coverage: COMPLETE — 2 of 2 model invocations measured");
    expect(out).not.toContain("Recorded subtotal");
  });
});

// ─── D1: dashboard server canvas SSE (spawned server, signed disposable log) ─

describe("WP-2 R1 D1 — canvas aggregates SSE carries the project cost figures", () => {
  const SERVER_BIN = join(process.cwd(), "bin", "aegis-dashboard.js");
  const SECRET = "wp2-sse-test-secret";
  const TOKEN = "wp2-sse-test-token";
  const AUTH = { Authorization: `Bearer ${TOKEN}`, "X-Aegis-Request": "1" };
  let child: ChildProcess | null = null;
  let tmp = "";
  const streams: Array<() => void> = [];

  afterEach(() => {
    for (const close of streams.splice(0)) close();
    if (child) { try { child.kill("SIGTERM"); } catch { /* ignore */ } child = null; }
    if (tmp) { rmSync(tmp, { recursive: true, force: true }); tmp = ""; }
  });

  function withExec(raw: Raw[], executionId: string): object[] {
    return raw.map(([event, fields]) => ({ event, execution_id: executionId, ...fields }));
  }

  async function start(lines: object[]): Promise<{ url: string; logPath: string }> {
    tmp = mkdtempSync(join(tmpdir(), "aegis-wp2-sse-"));
    const aegisDir = join(tmp, ".aegis");
    mkdirSync(aegisDir, { recursive: true });
    const logPath = join(aegisDir, "audit-log.jsonl");
    writeSignedAuditFixture(logPath, lines, SECRET);
    writeFileSync(join(aegisDir, "keyfile"), SECRET, { mode: 0o600 });
    const proc = spawn(process.execPath, [SERVER_BIN, "--canvas", "--no-open"], {
      cwd: tmp,
      env: {
        ...process.env, AEGIS_AUDIT_LOG: logPath, AEGIS_APPROVALS_DIR: join(aegisDir, "approvals"),
        AEGIS_HMAC_SECRET: SECRET, AEGIS_PROJECT_NAME: "wp2-sse", AEGIS_DASHBOARD_TOKEN: TOKEN,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child = proc;
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("dashboard startup timed out")), 8000);
      let out = "";
      proc.stdout?.on("data", (chunk: Buffer) => {
        out += chunk.toString();
        for (const line of out.split("\n")) {
          try {
            const info = JSON.parse(line) as { url?: string };
            if (info.url) { clearTimeout(timer); resolve(info.url); return; }
          } catch { /* not JSON */ }
        }
      });
      proc.on("exit", code => { clearTimeout(timer); reject(new Error(`dashboard exited ${code}`)); });
    });
    return { url, logPath };
  }

  function getJson(url: string): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const u = new URL(url);
      http.get({ hostname: u.hostname, port: Number(u.port), path: u.pathname + u.search, headers: AUTH }, res => {
        let body = "";
        res.on("data", c => { body += c; });
        res.on("end", () => { try { resolve(JSON.parse(body) as Record<string, unknown>); } catch (e) { reject(e); } });
      }).on("error", reject);
    });
  }

  /** Collect every SSE `data:` frame of a stream as parsed JSON. */
  function openStream(url: string): { frames: Array<Record<string, unknown>> } {
    const frames: Array<Record<string, unknown>> = [];
    const u = new URL(url);
    let buf = "";
    const req = http.get({ hostname: u.hostname, port: Number(u.port), path: u.pathname + u.search, headers: AUTH }, res => {
      res.on("data", (chunk: Buffer) => {
        buf += chunk.toString();
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of block.split("\n")) {
            if (line.startsWith("data:")) {
              try { frames.push(JSON.parse(line.slice(5).trim()) as Record<string, unknown>); } catch { /* ignore */ }
            }
          }
        }
      });
      res.on("error", () => { /* closed */ });
    });
    req.on("error", () => { /* closed */ });
    streams.push(() => req.destroy());
    return { frames };
  }

  async function waitFor<T>(probe: () => T | undefined, ms = 8000): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
      const v = probe();
      if (v !== undefined) return v;
      if (Date.now() > deadline) throw new Error("timed out waiting for SSE frame");
      await new Promise(r => setTimeout(r, 50));
    }
  }

  it("2/16. the initial /api/canvas aggregate equals the live SSE aggregate after an update", async () => {
    const { url, logPath } = await start([
      ...withExec(c1r1Raw(), "exec_partial"),
      ...withExec(completeRaw(), "exec_known"),
    ]);
    const initial = await getJson(`${url}/api/canvas`);
    expect(initial["recordedCost"]).toBeCloseTo(0.033273, 9);
    expect(initial["knownTotalCost"]).toBeNull();
    expect(initial["recordedTokens"]).toBe(1827);

    const stream = openStream(`${url}/events`);
    await waitFor(() => stream.frames.find(f => f["type"] === "canvas-snapshot"));
    // A cost-neutral live event on one execution triggers an aggregates push.
    new AuditLog(logPath, SECRET).append("AUDIT_PASS", "exec_known", { node_id: "n1", audit_layer: "static" });
    const agg = await waitFor(() => stream.frames.find(f => f["type"] === "aggregates"));
    const state = agg["state"] as Record<string, unknown>;
    expect(state).toHaveProperty("recordedCost");
    expect(state).toHaveProperty("knownTotalCost");
    expect(state["recordedCost"]).toBeCloseTo(initial["recordedCost"] as number, 12);
    expect(state["recordedTokens"]).toBe(initial["recordedTokens"]);
    expect(state["knownTotalCost"]).toBe(initial["knownTotalCost"]);
    expect(state["costSemantics"]).toEqual(initial["costSemantics"]);
    expect(state["totalTokens"]).toBe(initial["totalTokens"]);
  }, 30000);

  it("3. an unrelated execution's update never reaches the selected execution's stream", async () => {
    const { url, logPath } = await start([
      ...withExec(completeRaw(), "exec_selected"),
      ...withExec([anchor(), ...worker("n1", "inv_w1", 10, 30, 0.004)], "exec_other"),
    ]);
    const selected = openStream(`${url}/events?exec=exec_selected`);
    const other = openStream(`${url}/events?exec=exec_other`);
    await waitFor(() => selected.frames.find(f => f["type"] === "snapshot"));
    await waitFor(() => other.frames.find(f => f["type"] === "snapshot"));
    const selectedBefore = selected.frames.length;
    // A Judge admission on the other execution changes ITS coverage.
    new AuditLog(logPath, SECRET).append("INVOCATION_ADMITTED", "exec_other", {
      invocation_call_id: "inv_j9", role: "audit_judge", run_id: "run_wp2", node_id: "n1",
      admission_contract: INVOCATION_COVERAGE_CONTRACT,
    });
    const costMsg = await waitFor(() => other.frames.find(f => f["type"] === "cost"));
    expect(((costMsg["cost"] as Record<string, unknown>)["coverage"] as Record<string, unknown>)["status"]).toBe("partial");
    await new Promise(r => setTimeout(r, 500));
    const leaked = selected.frames.slice(selectedBefore);
    expect(leaked.filter(f => f["type"] === "cost" || f["type"] === "patch" || f["type"] === "event")).toEqual([]);
    const snap = selected.frames.find(f => f["type"] === "snapshot")!;
    const selCov = ((snap["state"] as Record<string, unknown>)["cost"] as Record<string, unknown>)["coverage"] as Record<string, unknown>;
    expect(selCov["status"]).toBe("complete");
    expect(selCov["scope"]).toBe("terminal");
  }, 30000);
});

// ─── F7: the governed runtime's terminal event ───────────────────────────────

describe("WP-2 F7 — EXECUTION_COMPLETED.total_tokens", () => {
  const ROOT = ".aegis/test-wp2-cost-truthfulness";
  const cleanup = () => { if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true }); };
  beforeEach(cleanup);
  afterEach(cleanup);

  function samplePlan(goal: string): DAGPlan {
    return {
      planVersion: 3, goal, risk_level: "L2",
      nodes: [
        { id: "n1", name: "alpha", description: "first node alpha", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100, required_capabilities: ["fileRead"] },
        { id: "n2", name: "beta", description: "second node beta", type: "research", depends_on: ["n1"], risk_level: "L1", estimated_tokens: 100, required_capabilities: ["fileRead"] },
      ],
    };
  }

  /** Drive a synthetic governed run (injected Plan and worker transports; no provider requests). */
  async function runToCompletion(executor: NonNullable<OrchestrationRuntimeOptions["testExecutorTransport"]>) {
    const c = boundTestContext("wp2", ROOT);
    const config: RunConfig = { autonomy: "guarded", strategy: "intelligent", skipSpec: true };
    const run = createRun(c, null, config, "Summarise the widget");
    const options: OrchestrationRuntimeOptions = {
      decompose: {
        apiKey: "test-key",
        fetcher: (async () => new Response(
          JSON.stringify({ content: [{ type: "text", text: JSON.stringify(samplePlan(run.goal)) }] }),
          { status: 200 },
        )) as unknown as typeof fetch,
      },
      testExecutorTransport: executor,
    };
    await startRun(c, run.id, options);
    const pending = getRun(c, run.id)!;
    if (pending.status === "waiting_for_approval") {
      const executionId = pending.executionId as string;
      const persisted = JSON.parse(readFileSync(join(c.decisionsDir, `${executionId}.json`), "utf8")) as {
        planHash: string; decisionId: string;
      };
      mkdirSync(c.approvalsDir, { recursive: true });
      writeFileSync(join(c.approvalsDir, `${executionId}.json`), JSON.stringify({
        decision: "go", source: "test", decidedAt: new Date().toISOString(),
        planHash: persisted.planHash, decisionId: persisted.decisionId,
      }), { flag: "wx" });
      await startRun(c, run.id, options);
    }
    const final = getRun(c, run.id)!;
    expect(final.failureReason).toBeUndefined();
    expect(final.status).toBe("completed");
    const log = new AuditLog(c.auditLogPath).read(final.executionId as string);
    return {
      final,
      log,
      terminal: log.find(e => e.event === "EXECUTION_COMPLETED")!,
      coverage: computeCostCoverage(log, final.executionId as string),
    };
  }

  it("B/I. every invocation measured → total_tokens is the measured total", async () => {
    const { final, log, terminal, coverage } = await runToCompletion(
      async () => ({ output: "stub output", inputTokens: 12, outputTokens: 30 }),
    );
    // The injected Plan transport spawned no process; both workers were measured.
    expect(coverage).toMatchObject({ scope: "terminal", status: "complete", invocations_without_model_call: 1 });
    expect(terminal["total_tokens"]).toBe(84);
    expect(terminal["recorded_tokens"]).toBe(84);
    expect(terminal["token_coverage"]).toBe("complete");
    expect(final.cost?.execution_total_cost_usd).toBe(coverage.execution_total_cost_usd);
    expect(final.cost?.total_semantics).toBe("recorded_subtotal");
    // The forward COST_SUMMARY is a pre-terminal snapshot: it claims no total.
    const summary = log.find(e => e.event === "COST_SUMMARY")!;
    expect(summary["cost_scope"]).toBe("provisional");
    expect(summary["execution_total_cost_usd"]).toBeNull();
  }, 60000);

  it("I. unmeasured usage → total_tokens is null (unknown), never 0, beside a nonzero recorded subtotal", async () => {
    // A plain-string worker response carries no adapter usage: tokens are estimated.
    const { final, terminal, coverage } = await runToCompletion(async () => "stub output without usage");
    expect(coverage.status).toBe("partial");
    expect(coverage.recorded_tokens).toBeGreaterThan(0);
    expect(terminal["total_tokens"]).toBeNull();
    expect(terminal["total_tokens"]).not.toBe(0);
    expect(terminal["recorded_tokens"]).toBe(coverage.recorded_tokens);
    expect(terminal["token_coverage"]).toBe("partial");
    expect(final.cost?.cost_coverage?.status).toBe("partial");
    expect(final.cost?.execution_total_cost_usd).toBeNull();
  }, 60000);
});
