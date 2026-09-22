import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { runInNewContext } from "node:vm";

const HTML = readFileSync(new URL("../bin/dashboard.html", import.meta.url), "utf8");

type FakeResponse = { ok: boolean; status: number; body: unknown };

function dashboardHarness() {
  const scripts = [...HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  const source = scripts[1]?.[1];
  if (!source) throw new Error("dashboard application script was not found");

  const elements = new Map<string, Record<string, unknown>>();
  const element = (id: string): Record<string, unknown> => {
    const existing = elements.get(id);
    if (existing) return existing;
    const created: Record<string, unknown> = {
      id,
      innerHTML: "",
      textContent: "",
      classList: { add() {}, remove() {}, contains() { return false; } },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      setAttribute() {},
      focus() {},
    };
    elements.set(id, created);
    return created;
  };
  const document = {
    activeElement: null,
    documentElement: element("document-element"),
    addEventListener() {},
    getElementById(id: string) { return element(id); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  const location = { href: "http://127.0.0.1:4317/" };
  const calls: Array<{ url: string; options: Record<string, unknown> | undefined }> = [];
  const responses: FakeResponse[] = [];
  const context: Record<string, unknown> = {
    console,
    document,
    location,
    navigator: { maxTouchPoints: 0 },
    window: {
      location,
      addEventListener() {},
      matchMedia() { return { matches: false }; },
    },
    URL,
    Date,
    Error,
    JSON,
    Map,
    Set,
    Object,
    Array,
    Math,
    Number,
    String,
    RegExp,
    Promise,
    encodeURIComponent,
    decodeURIComponent,
    isFinite,
    fetch: async (url: string, options?: Record<string, unknown>) => {
      calls.push({ url, options });
      const next = responses.shift() ?? { ok: true, status: 200, body: {} };
      return { ok: next.ok, status: next.status, json: async () => next.body };
    },
    requestAnimationFrame() { return 1; },
    cancelAnimationFrame() {},
    setTimeout,
    clearTimeout,
  };

  const application = source.replace(/\nboot\(\);\s*$/, "\n");
  runInNewContext(`${application}\nthis.__dashboardTest = { app, planGateBlock, viewRun, decisionColumn, decisionBar, requestApproval, cancelRun, governanceStatusBanner, mutationAllowed, mutationPath };`, context);
  // Drive the same browser functions while replacing only network/render side
  // effects that are outside this unit.
  runInNewContext("render = () => {}; scheduleRender = () => {}; loadGovernance = async () => globalThis.__dashboardTest.app.governance;", context);

  return {
    app: (context.__dashboardTest as Record<string, any>).app,
    api: context.__dashboardTest as Record<string, any>,
    calls,
    enqueue(response: FakeResponse) { responses.push(response); },
  };
}

function planBody(executionId = "exec-1") {
  return {
    executionId,
    graph: {
      nodes: [{
        id: "task-1",
        name: "Inspect service",
        description: "Read the service boundary",
        type: "research",
        config: { riskLevel: "L2", estimatedTokens: 100, requiredCapabilities: [] },
      }],
      edges: [],
    },
  };
}

function runState() {
  return {
    executionId: "exec-1",
    phase: "review",
    plan: { goal: "inspect the service", nodeCount: 1, riskLevel: "L2" },
    nodes: {},
    waves: [],
    cost: {},
  };
}

function waitingGovernance() {
  return {
    executionId: "exec-1",
    runId: "run-1",
    state: "waiting_for_approval",
    plan: { planHash: "rendered-hash", decisionId: "rendered-decision", nodeCount: 1, nodes: [], requiredCapabilities: [] },
    controls: {
      approve: { visible: true, enabled: true, reason: "" },
      reject: { visible: true, enabled: true, reason: "" },
      cancel: { visible: false, enabled: false, reason: "" },
    },
  };
}

function approvalTags(markup: string): string[] {
  return [...markup.matchAll(/<button[^>]*data-act="(?:approve|reject)"[^>]*>/g)].map(match => match[0]);
}

function configureApproval(harness: ReturnType<typeof dashboardHarness>, state: "loading" | "error" | "mismatch" | "ready") {
  Object.assign(harness.app, {
    mode: "detail",
    runId: "exec-1",
    planFor: state === "ready" ? "exec-1" : null,
    planState: state,
    plan: state === "mismatch" ? planBody("exec-other") : state === "ready" ? planBody() : null,
    planLoadingFor: null,
    governance: waitingGovernance(),
    governanceMessage: null,
    approvalPending: false,
    events: [],
  });
}

describe("ADR-007 G3 dashboard UI truthfulness", () => {
  it.each(["loading", "mismatch", "error"] as const)("disables both approval controls while the plan is %s", (state) => {
    const harness = dashboardHarness();
    configureApproval(harness, state);
    const markup = harness.api.decisionColumn(runState()) + harness.api.decisionBar(runState());
    const tags = approvalTags(markup);

    expect(tags).toHaveLength(4);
    expect(tags.every(tag => /\sdisabled(?:\s|>)/.test(tag))).toBe(true);
  });

  it("enables approval only after the rendered plan is loaded and attaches its exact binding", () => {
    const harness = dashboardHarness();
    configureApproval(harness, "ready");
    const markup = harness.api.decisionColumn(runState()) + harness.api.decisionBar(runState());
    const tags = approvalTags(markup);

    expect(tags).toHaveLength(4);
    expect(tags.every(tag => !/\sdisabled(?:\s|>)/.test(tag))).toBe(true);
    expect(tags.every(tag => tag.includes('data-plan-hash="rendered-hash"'))).toBe(true);
    expect(tags.every(tag => tag.includes('data-decision-id="rendered-decision"'))).toBe(true);
  });

  it("sends the binding rendered on the control and visibly reports a stale refusal", async () => {
    const harness = dashboardHarness();
    configureApproval(harness, "ready");
    harness.app.governance.plan.planHash = "newer-unseen-hash";
    harness.app.governance.plan.decisionId = "newer-unseen-decision";
    harness.enqueue({ ok: false, status: 409, body: { error: "challenge_stale" } });

    await harness.api.requestApproval("go", { planHash: "rendered-hash", decisionId: "rendered-decision" });

    expect(harness.calls).toHaveLength(1);
    expect(harness.calls[0]?.url).toBe("/challenge");
    expect(JSON.parse(String(harness.calls[0]?.options?.body))).toMatchObject({
      expectedBinding: { planHash: "rendered-hash", decisionId: "rendered-decision" },
    });
    expect(harness.api.governanceStatusBanner()).toContain("challenge_stale");
    expect(harness.api.governanceStatusBanner()).toContain("Mutation refused");
  });

  it("renders 202 cancellation as cancelling and preserves an unconfirmed projection", async () => {
    const harness = dashboardHarness();
    Object.assign(harness.app, {
      mode: "detail",
      runId: "exec-1",
      governance: {
        runId: "run-1",
        state: "running",
        controls: { cancel: { visible: true, enabled: true, reason: "" } },
      },
      governanceMessage: null,
      approvalPending: false,
    });
    harness.enqueue({ ok: true, status: 202, body: { status: "cancelling", outcome: "cancelling" } });

    await harness.api.cancelRun();

    expect(harness.app.governance.state).toBe("cancelling");
    expect(harness.api.governanceStatusBanner()).toContain("cancelling");
    harness.app.governance = { state: "cancellation_unconfirmed" };
    expect(harness.api.governanceStatusBanner()).toContain("cancellation_unconfirmed");
    expect(harness.api.governanceStatusBanner()).toContain("Cancellation not confirmed");
  });

  it("keeps governance failures and mutation errors on the running page", () => {
    const harness = dashboardHarness();
    Object.assign(harness.app, {
      run: runState(),
      route: { name: "run", id: "exec-1" },
      sub: "lead",
      governance: { state: "audit_integrity_failed", auditIntegrityCode: "audit_integrity_failed" },
      governanceMessage: { tone: "bad", code: "already_terminal", text: "This execution is already terminal." },
    });
    let banner = harness.api.governanceStatusBanner();
    expect(banner).toContain("audit_integrity_failed");
    expect(banner).toContain("already_terminal");
    expect(harness.api.viewRun()).toContain("governance-status");

    harness.app.governanceMessage = { tone: "bad", code: "execution_mismatch", text: "The requested execution does not match the run being changed." };
    banner = harness.api.governanceStatusBanner();
    expect(banner).toContain("execution_mismatch");
    expect(banner).toContain("Mutation refused");
  });

  it("enforces the exact C1 browser mutation allowlist", () => {
    const harness = dashboardHarness();
    for (const route of ["/challenge", "/api/execution/exec-1/challenge", "/approve", "/api/run/run-1/cancel"]) {
      expect(harness.api.mutationAllowed(route), route).toBe(true);
    }
    for (const route of ["/api/run", "/api/run/run-1/spec-reply", "/api/run/run-1/spec-confirm", "/api/plan", "/api/execution/exec-1/resume", "/api/settings/providers"]) {
      expect(harness.api.mutationAllowed(route), route).toBe(false);
    }
  });
});
