import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { buildDashboardState } from "./dashboard-state.js";
import type { AuditEvent } from "./audit-log.js";

/**
 * Governance Contract Corrective — regression cases.
 *
 * These assert BEHAVIOUR (state transitions and projection truth), not wording.
 * The previous create-flow tests could pass by finding two marketing strings in
 * the HTML while proving nothing about when a plan exists.
 */

let seq = 0;
const ev = (event: string, fields: Record<string, unknown> = {}): AuditEvent =>
  ({ seq: ++seq, ts: new Date(Date.UTC(2026, 0, 1, 0, seq)).toISOString(),
     event, execution_id: "exec_test", hmac: "x", ...fields }) as unknown as AuditEvent;

const build = (events: AuditEvent[], approval?: { decision: "go" | "abort" }) =>
  buildDashboardState(events, {
    executionId: "exec_test",
    ...(approval ? { approval: { ...approval, source: "dashboard" as const, decidedAt: "2026-01-01T00:00:00Z" } } : {}),
  });

describe("STATUS-01 — failed/blocked must never present as an approval flow", () => {
  it("a run with a failed task and blocked downstream is not 'review'", () => {
    seq = 0;
    const s = build([
      ev("PLAN_CREATED", { goal: "g", risk_level: "L2", node_count: 4 }),
      ev("EXECUTION_STARTED", { graph_id: "graph_1" }),
      ev("NODE_STARTED", { node_id: "p1", node_name: "Probe" }),
      ev("NODE_FAILED", { node_id: "p1", error: "ECONNREFUSED" }),
      ev("NODE_BLOCKED", { node_id: "p2", reason: "upstream failed" }),
    ]);
    expect(s.phase).not.toBe("review");
    expect(s.phase).toBe("executing");
    expect(s.nodes.p1?.status).toBe("FAILED");
    expect(s.nodes.p2?.status).toBe("BLOCKED");
  });

  it("holds even with NO approval record on disk (canvas-mode detail)", () => {
    seq = 0;
    const s = build([
      ev("PLAN_CREATED", { goal: "g", risk_level: "L2", node_count: 2 }),
      ev("NODE_STARTED", { node_id: "p1" }),
      ev("NODE_FAILED", { node_id: "p1", error: "boom" }),
    ]); // no approval passed at all — this is the exact baseline defect
    expect(s.phase).not.toBe("review");
  });

  it("a plan-gated run that has not started IS still awaiting a decision", () => {
    seq = 0;
    const s = build([
      ev("PLAN_CREATED", { goal: "g", risk_level: "L4", node_count: 5 }),
      ev("SCHEDULE_DECISION", { gate: "plan_approval", outcome: "pending", plan_hash: "h", decision_id: "d" }),
    ]);
    expect(s.phase).toBe("review");
    expect(Object.keys(s.nodes)).toHaveLength(0);
  });

  it("an approved plan gate moves the run out of review even before a node starts", () => {
    seq = 0;
    const s = build([
      ev("PLAN_CREATED", { goal: "g", risk_level: "L4", node_count: 5, plan_hash: "h" }), // WP-3 R4 (R4B-02): the runtime's PLAN_CREATED names the plan hash
      // WP-3 (R1-03): a decision binds only by repeating the request's ids, as
      // the runtime always writes them; the fixture previously omitted them on
      // the request, which now projects "unknown".
      ev("SCHEDULE_DECISION", { gate: "plan_approval", outcome: "pending", plan_hash: "h", decision_id: "d" }),
      ev("SCHEDULE_DECISION", { gate: "plan_approval", outcome: "approved", plan_hash: "h", decision_id: "d" }),
      ev("EXECUTION_STARTED", { graph_id: "graph_1", plan_hash: "h" }),
    ]);
    expect(s.phase).toBe("executing");
  });

  it("a rejected plan gate is aborted, not review", () => {
    seq = 0;
    const s = build([
      ev("PLAN_CREATED", { goal: "g", risk_level: "L4", node_count: 5, plan_hash: "h" }), // WP-3 R4 (R4B-02): the runtime's PLAN_CREATED names the plan hash
      // WP-3 R4 (EXT-01): runtime-realistic gate — the runtime writes the bound request before the decision.
      ev("SCHEDULE_DECISION", { gate: "plan_approval", outcome: "pending", plan_hash: "h", decision_id: "d" }),
      ev("SCHEDULE_DECISION", { gate: "plan_approval", outcome: "rejected", plan_hash: "h", decision_id: "d" }),
    ]);
    expect(s.phase).toBe("aborted");
  });

  it("a gate on some other subject does not move the phase", () => {
    seq = 0;
    const s = build([
      ev("PLAN_CREATED", { goal: "g", risk_level: "L1", node_count: 1 }),
      ev("SCHEDULE_DECISION", { gate: "some_other_gate", outcome: "approved" }),
    ]);
    expect(s.phase).toBe("review");
  });
});

describe("PLAN-02 — the frontend never resolves a plan from a global file", () => {
  const html = readFileSync(new URL("../bin/dashboard.html", import.meta.url), "utf8");

  it("no run surface reads the unscoped GET /api/plan", () => {
    // `.aegis/current-plan.yml` is process-global and has no run identity; a run
    // surface reading it can render another run's tasks (the baseline defect).
    expect(html).not.toMatch(/fetch\(\s*['"`]\/api\/plan['"`]/);
    expect(html).not.toMatch(/fetch\(\s*withProject\(\s*['"`]\/api\/plan['"`]/);
  });

  it("the plan is resolved per execution", () => {
    // R2: the identifier is captured into a local before the await so a run
    // switch mid-flight cannot cross-bind (see loadRunPlan). Assert the SHAPE of
    // the URL, not the variable that fills it. The end-to-end proof that this
    // resolves per-run lives in plan-run-scoping.test.ts (PLAN-01/PLAN-03),
    // which drives the real runtime and the real HTTP server.
    expect(html).toMatch(/\/api\/execution\/\$\{encodeURIComponent\([A-Za-z.]+\)\}\/plan/);
  });

  it("a zero-task run cannot fall back to any other run's graph", () => {
    // The guard must not depend on comparing against this run's task ids: in the
    // pre-authorisation state there are none, which is exactly when the baseline
    // guard was vacuously satisfied.
    const fn = html.slice(html.indexOf("function planTasks("));
    const body = fn.slice(0, fn.indexOf("\n}\n") + 2);
    expect(body).toContain("planBody && planBody.graph");
    expect(body).not.toContain("current-plan");
  });
});

describe("APPROVAL-01 — the decision is bound and inspectable", () => {
  const html = readFileSync(new URL("../bin/dashboard.html", import.meta.url), "utf8");

  it("exposes only the shared challenge/approval mutator with the displayed binding", () => {
    expect(html).not.toContain("async function sendDecision(");
    expect(html).toContain("requestApproval");
    expect(html).toContain("expectedBinding:binding");
    expect(html).toContain("withProject('/approve')");
    expect(html).not.toContain("resolveGate({decision:");
  });

  it("mutating requests carry the header the server requires", () => {
    expect(html).toContain("'X-Aegis-Request'");
    // and no mutating call sends a bare content-type only
    expect(html).not.toMatch(/method:\s*'POST'[^}]*headers:\s*\{\s*'Content-Type'/);
  });

  it("a stale or changed plan remains an inspection concern", () => {
    expect(html).toContain("The plan changed since this page was loaded");
  });
});

describe("CREATE-01 — the create wording matches runtime behaviour", () => {
  const html = readFileSync(new URL("../bin/dashboard.html", import.meta.url), "utf8");

  it("does not claim nothing runs, since POST /api/run spawns a runner", () => {
    // The runner process starts immediately; what is gated is effectful task
    // execution, not the run itself. The old copy promised the wrong thing.
    expect(html).not.toContain("Nothing runs yet");
  });

  it("states that New run takes only a goal and approves nothing", () => {
    expect(html).toContain("New run takes only a goal; advanced run options stay in");
    expect(html).toContain("Creating a run approves nothing: the spec and the plan each need your separate confirmation.");
    expect(html).not.toContain("Public Alpha does not create or start runs from this dashboard");
  });

  it("the dashboard describes the read-only machine boundary", () => {
    expect(html).toContain("Read-only in Public Alpha");
  });
});
