/**
 * Aegis Governance Contract Corrective R2 — PLAN-VISIBILITY-01/02/03 and
 * EXECUTION-STATE-01.
 *
 * These do NOT grep the source. They lift the REAL shipped decision functions
 * out of `bin/dashboard.html` and execute them, so what is asserted is the
 * behaviour the browser gets. The state fed to them comes from
 * `buildDashboardState` over real audit events, not from a hand-written shape.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { buildDashboardState } from "./dashboard-state.js";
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
/** Slice one top-level `const NAME = ...;` declaration out of the page. */
function constSource(name: string): string {
  const start = HTML.indexOf(`const ${name} =`);
  if (start < 0) throw new Error(`const ${name} not found in dashboard.html`);
  const end = HTML.indexOf("\n};", start) >= 0 && HTML.indexOf("\n};", start) < HTML.indexOf(";\n", start)
    ? HTML.indexOf("\n};", start) + 3
    : HTML.indexOf(";\n", start) + 1;
  return HTML.slice(start, end);
}

interface Harness {
  app: Record<string, unknown>;
  planGateBlock: () => string | null;
  canDecide: (st: unknown) => boolean;
  leadMode: (st: unknown) => string;
  PLAN_BLOCK_TEXT: Record<string, string>;
}

/**
 * A sandbox holding ONLY the lead-surface chooser, so EXECUTION-STATE-01 asserts
 * that behaviour directly rather than failing on the presence of the plan-gate
 * machinery this corrective also introduces.
 */
function leadHarness(): { leadMode: (st: unknown) => string } {
  // HARNESS COMPOSITION ONLY (final-truth-corrective): `leadMode` now consults
  // `isPrePlan` so a run with no plan cannot fall through to the approval
  // surface. The sandbox must therefore lift it too. No assertion below is
  // changed — `reviewState()` carries a real PLAN_CREATED with node_count 2, so
  // it is still an authorise state and still asserted as one.
  // WP-3 R5 (R4-E01): leadMode consults the admission-refusal helper.
  const src = [fnSource("reality"), fnSource("isPrePlan"), fnSource("isExecuting"), fnSource("admissionRefusal"), (HTML.match(/const ADMISSION_LAYERS = [^\n]+/) || [""])[0], fnSource("leadMode"), "return { leadMode };"].join("\n");
  return new Function(src)() as { leadMode: (st: unknown) => string };
}

/** Build a live sandbox holding the page's own approval-gate logic. */
function harness(): Harness {
  const src = [
    "const app = { runId:null, plan:null, planFor:null, planLoadingFor:null, planState:'idle', governance:null };",
    fnSource("planTasks"),
    fnSource("planGateBlock"),
    constSource("PLAN_BLOCK_TEXT"),
    constSource("canDecide"),
    fnSource("reality"),
    // WP-3 R5 (R4-E01): leadMode/runLiveness/runAttention consult the admission-refusal helper.
    fnSource("isExecuting"), fnSource("admissionRefusal"), (HTML.match(/const ADMISSION_LAYERS = [^\n]+/) || [""])[0],
    fnSource("leadMode"),
    "return { app, planGateBlock, canDecide, leadMode, PLAN_BLOCK_TEXT };",
  ].join("\n");
  return new Function(src)() as Harness;
}

const ev = (event: string, seq: number, extra: Record<string, unknown> = {}): AuditEvent => ({
  ts: new Date(1770000000000 + seq * 1000).toISOString(),
  event, execution_id: "exec_vis_0001", seq, ...extra,
} as unknown as AuditEvent);

/** A real projection of a run sitting at the plan-approval gate. */
function reviewState() {
  return buildDashboardState([
    ev("SPEC_SKIPPED", 1, { reason: "RunConfig.skipSpec" }),
    ev("PLAN_CREATED", 2, { goal: "Ship the thing", risk_level: "L2", node_count: 2, nodes: ["n1", "n2"] }),
    ev("POLICY_DECISION", 3, { risk_level: "L2", auto_execute: false, rationale: "two implement nodes at L2" }),
    ev("SCHEDULE_DECISION", 4, { gate: "plan_approval", outcome: "pending", plan_hash: "ph", decision_id: "dv" }),
  ], { executionId: "exec_vis_0001" });
}

const GOOD_PLAN = {
  executionId: "exec_vis_0001",
  runId: "run_x",
  graph: {
    id: "graph_x",
    nodes: [
      { id: "n1", name: "First", description: "d1", type: "implement", config: { riskLevel: "L2", estimatedTokens: 100 } },
      { id: "n2", name: "Second", description: "d2", type: "review", config: { riskLevel: "L2", estimatedTokens: 200 } },
    ],
    edges: [{ id: "e1", from: "n1", to: "n2", kind: "depends_on" }],
  },
};

describe("PLAN-VISIBILITY-01 — a plan still loading holds the decision closed", () => {
  it("Authorise is unavailable while the canonical plan is in flight", () => {
    const h = harness();
    const st = reviewState();
    expect(st.phase).toBe("review");           // the run really is awaiting a decision

    h.app.runId = "exec_vis_0001";
    h.app.planState = "loading";
    h.app.planLoadingFor = "exec_vis_0001";
    h.app.plan = null;

    expect(h.planGateBlock()).toBe("loading");
    expect(h.canDecide(st)).toBe(false);
    expect(h.PLAN_BLOCK_TEXT["loading"]).toMatch(/loading the plan/i);
  });

  it("and while nothing has been requested at all", () => {
    const h = harness();
    h.app.runId = "exec_vis_0001";
    h.app.planState = "idle";
    expect(h.planGateBlock()).toBe("loading");
    expect(h.canDecide(reviewState())).toBe(false);
  });
});

describe("PLAN-VISIBILITY-02 — a failed plan fetch holds the decision closed", () => {
  it("Authorise is unavailable and the operator is told why", () => {
    const h = harness();
    const st = reviewState();
    h.app.runId = "exec_vis_0001";
    h.app.planState = "error";
    h.app.planFor = "exec_vis_0001";
    h.app.plan = { executionId: "exec_vis_0001", graph: null, reason: "plan_request_failed" };

    expect(h.planGateBlock()).toBe("error");
    expect(h.canDecide(st)).toBe(false);
    // The failure must read as a failure, never as "no plan yet".
    expect(h.PLAN_BLOCK_TEXT["error"]).toMatch(/could not be loaded/i);
    expect(h.PLAN_BLOCK_TEXT["error"]).not.toBe(h.PLAN_BLOCK_TEXT["not_created"]);
  });

  it("a plan belonging to a different execution is a mismatch, not a plan", () => {
    const h = harness();
    h.app.runId = "exec_vis_0001";
    h.app.planState = "ready";
    h.app.planFor = "exec_vis_0001";
    h.app.plan = { ...GOOD_PLAN, executionId: "exec_some_other" };

    expect(h.planGateBlock()).toBe("mismatch");
    expect(h.canDecide(reviewState())).toBe(false);
  });

  it("a run with no plan yet is distinguished from a broken fetch", () => {
    const h = harness();
    h.app.runId = "exec_vis_0001";
    h.app.planState = "ready";
    h.app.planFor = "exec_vis_0001";
    h.app.plan = { executionId: "exec_vis_0001", graph: null, reason: "plan_not_created_yet" };

    expect(h.planGateBlock()).toBe("not_created");
    expect(h.canDecide(reviewState())).toBe(false);
  });
});

describe("PLAN-VISIBILITY-03 — the correct canonical plan unlocks the decision", () => {
  it("Authorise becomes available only with a loaded, execution-bound plan", () => {
    const h = harness();
    const st = reviewState();
    h.app.runId = "exec_vis_0001";
    h.app.planState = "ready";
    h.app.planFor = "exec_vis_0001";
    h.app.plan = GOOD_PLAN;
    // G3 keeps the plan gate as presentation context, while authoritative
    // enablement comes from the server-owned governance projection.
    h.app.governance = {
      state: "waiting_for_approval",
      controls: { approve: { enabled: true }, reject: { enabled: true } },
    };

    expect(h.planGateBlock()).toBe(null);
    expect(h.canDecide(st)).toBe(true);
  });

  it("but never for a run the projection says is not awaiting a decision", () => {
    const h = harness();
    h.app.runId = "exec_vis_0001";
    h.app.planState = "ready";
    h.app.planFor = "exec_vis_0001";
    h.app.plan = GOOD_PLAN;

    const executing = buildDashboardState([
      ev("PLAN_CREATED", 1, { goal: "g", node_count: 2, nodes: ["n1", "n2"], plan_hash: "ph" }),
      ev("SCHEDULE_DECISION", 2, { gate: "plan_approval", outcome: "pending", plan_hash: "ph", decision_id: "dv" }),
      ev("SCHEDULE_DECISION", 3, { gate: "plan_approval", outcome: "approved", plan_hash: "ph", decision_id: "dv" }),
      ev("EXECUTION_STARTED", 4, { goal: "g", graph_id: "graph_x" }),
    ], { executionId: "exec_vis_0001" });

    expect(executing.phase).toBe("executing");
    expect(h.canDecide(executing)).toBe(false);
  });

  it("an empty graph is not an authorisable plan", () => {
    const h = harness();
    h.app.runId = "exec_vis_0001";
    h.app.planState = "ready";
    h.app.planFor = "exec_vis_0001";
    h.app.plan = { executionId: "exec_vis_0001", graph: { id: "g", nodes: [], edges: [] } };

    expect(h.planGateBlock()).toBe("empty");
    expect(h.canDecide(reviewState())).toBe(false);
  });
});

describe("EXECUTION-STATE-01 — EXECUTION_STARTED outranks the node-count heuristic", () => {
  const started = () => buildDashboardState([
    ev("SPEC_SKIPPED", 1, {}),
    ev("PLAN_CREATED", 2, { goal: "g", risk_level: "L2", node_count: 2, nodes: ["n1", "n2"], plan_hash: "ph" }),
    ev("POLICY_DECISION", 3, { risk_level: "L2" }),
    ev("SCHEDULE_DECISION", 4, { gate: "plan_approval", outcome: "pending", plan_hash: "ph", decision_id: "dv" }),
    ev("SCHEDULE_DECISION", 5, { gate: "plan_approval", outcome: "approved", plan_hash: "ph", decision_id: "dv" }),
    ev("EXECUTION_STARTED", 6, { goal: "g", graph_id: "graph_x" }),
  ], { executionId: "exec_vis_0001" });

  it("the projection reports executing before any node starts", () => {
    const st = started();
    expect(st.phase).toBe("executing");
    expect(Object.values(st.nodes).some((n) => n.status !== "PENDING")).toBe(false);
  });

  it("the workspace supervises rather than re-asking for a decision", () => {
    const { leadMode } = leadHarness();
    const st = started();
    expect(leadMode(st)).toBe("supervise");
    expect(leadMode(st)).not.toBe("authorise");
  });

  it("and still leads with authorise while the gate is genuinely open", () => {
    const { leadMode } = leadHarness();
    expect(leadMode(reviewState())).toBe("authorise");
  });

  it("the decision surface is closed once execution has started", () => {
    const h = harness();
    h.app.runId = "exec_vis_0001";
    h.app.planState = "ready";
    h.app.planFor = "exec_vis_0001";
    h.app.plan = GOOD_PLAN;
    expect(h.canDecide(started())).toBe(false);
  });
});

// ─── EXECUTION-STATE-01 (transport) ──────────────────────────────────────────

/**
 * The projection being right is not enough — it has to reach the browser. These
 * cover the two links that were broken between `buildDashboardState` and the
 * page: phase transitions were never transmitted at all, and node patches were
 * read from the wrong field.
 */
describe("EXECUTION-STATE-01 — the projection reaches the page", () => {
  const state = (evs: AuditEvent[]) => buildDashboardState(evs, { executionId: "exec_vis_0001" });

  it("a phase transition is transmitted, not only carried in the opening snapshot", async () => {
    const { toSseMessages } = await import("./dashboard-state.js");
    // WP-3 (F3): the runtime always records the approval decision before
    // EXECUTION_STARTED; execution after a still-pending gate is contradictory
    // and now projects "unknown", so the fixture records the decision.
    const before = [
      ev("PLAN_CREATED", 1, { goal: "g", node_count: 2, nodes: ["n1", "n2"], plan_hash: "ph" }),
      ev("SCHEDULE_DECISION", 2, { gate: "plan_approval", outcome: "pending", plan_hash: "ph", decision_id: "dv" }),
      ev("SCHEDULE_DECISION", 3, { gate: "plan_approval", outcome: "approved", plan_hash: "ph", decision_id: "dv" }),
    ];
    const startEv = ev("EXECUTION_STARTED", 4, { goal: "g", graph_id: "graph_x" });
    const prev = state(before);
    const next = state([...before, startEv]);

    expect(prev.phase).toBe("approved");
    expect(next.phase).toBe("executing");

    const msgs = toSseMessages(startEv, prev, next);
    const phaseMsg = msgs.find((m) => m.type === "phase") as { type: "phase"; phase: string } | undefined;
    expect(phaseMsg, "EXECUTION_STARTED must transmit the new phase").toBeTruthy();
    expect(phaseMsg?.phase).toBe("executing");
  });

  it("an unchanged phase transmits nothing extra", async () => {
    const { toSseMessages } = await import("./dashboard-state.js");
    // WP-3 (F3): the gate request itself changes the lifecycle (planning →
    // waiting_for_approval), which is transmitted; an event that changes
    // neither phase nor lifecycle transmits nothing extra.
    const before = [
      ev("PLAN_CREATED", 1, { goal: "g", node_count: 2, nodes: ["n1", "n2"], plan_hash: "ph" }),
      ev("SCHEDULE_DECISION", 2, { gate: "plan_approval", outcome: "pending", plan_hash: "ph", decision_id: "dv" }),
    ];
    const otherEv = ev("SPEC_SKIPPED", 3, { goal: "g", reason: "RunConfig.skipSpec" });
    const prev = state(before);
    const next = state([...before, otherEv]);
    expect(prev.phase).toBe(next.phase);
    expect(prev.lifecycle).toBe(next.lifecycle);
    expect(toSseMessages(otherEv, prev, next).some((m) => m.type === "phase")).toBe(false);

    const gateStep = toSseMessages(before[1]!, state(before.slice(0, 1)), prev);
    expect(gateStep.find((m) => m.type === "phase")).toMatchObject({ type: "phase", phase: "review", lifecycle: "waiting_for_approval" });
  });

  it("the page applies node patches from the field the server actually sends", async () => {
    const { toSseMessages } = await import("./dashboard-state.js");
    const before = [
      ev("PLAN_CREATED", 1, { goal: "g", node_count: 2, nodes: ["n1", "n2"], plan_hash: "ph" }),
      ev("EXECUTION_STARTED", 2, { goal: "g", graph_id: "graph_x" }),
    ];
    const startEv = ev("NODE_STARTED", 3, { node_id: "n1" });
    const msgs = toSseMessages(startEv, state(before), state([...before, startEv]));
    const patch = msgs.find((m) => m.type === "patch") as { nodeId: string; node: { status?: string } };
    expect(patch).toBeTruthy();
    expect(patch.node.status).toBe("RUNNING");

    // Run the page's own handler over that exact message.
    const src = [
      "const app = { run: { phase:'executing', nodes:{ n1:{ status:'PENDING' } }, cost:{} }, events: [] };",
      "const scheduleRender = () => {};",
      fnSource("handleRunMessage"),
      "return { app, handleRunMessage };",
    ].join("\n");
    const h = new Function(src)() as {
      app: { run: { nodes: Record<string, { status: string }>; phase: string } };
      handleRunMessage: (m: unknown) => void;
    };
    h.handleRunMessage(patch);
    expect(h.app.run.nodes["n1"]?.status, "a live node update must reach the page").toBe("RUNNING");

    h.handleRunMessage({ type: "phase", phase: "complete" });
    expect(h.app.run.phase).toBe("complete");
  });
});
