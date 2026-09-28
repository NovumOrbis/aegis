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
  const clickListeners: Array<(event: unknown) => void> = [];
  const document = {
    activeElement: null,
    documentElement: element("document-element"),
    addEventListener(type: string, listener: (event: unknown) => void) {
      if (type === "click") clickListeners.push(listener);
    },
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
  runInNewContext(`${application}\nthis.__dashboardTest = { app, planGateBlock, viewRun, decisionColumn, decisionBar, leadAuthorise, requestApproval, cancelRun, governanceStatusBanner, mutationAllowed, mutationPath };`, context);
  // Drive the same browser functions while replacing only network/render side
  // effects that are outside this unit.
  runInNewContext("render = () => {}; scheduleRender = () => {}; loadGovernance = async () => globalThis.__dashboardTest.app.governance;", context);

  return {
    app: (context.__dashboardTest as Record<string, any>).app,
    api: context.__dashboardTest as Record<string, any>,
    calls,
    enqueue(response: FakeResponse) { responses.push(response); },
    /** Deliver a click to the dashboard's real document click handlers. */
    click(target: Record<string, unknown>) {
      for (const listener of clickListeners) listener({ target, preventDefault() {} });
    },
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

// ─── PA-2 (HD-1 Option A): gated tasks confirmed with the plan approval ─────

const GATED_EXPLANATION = "The task text mentions credentials or secrets (hard floor: credential_access).";

function gatedGovernance(tasks: unknown[] = [{
  nodeId: "task-1",
  name: "Inspect service",
  reasons: [{ kind: "hard_floor", op: "credential_access", explanation: GATED_EXPLANATION }],
}], status: "derived" | "unavailable" = "derived") {
  const governance = waitingGovernance();
  Object.assign(governance.plan, {
    gatedTasks: tasks,
    gatedTaskSet: status === "derived"
      ? { status, digest: "a".repeat(64), code: null, reason: null }
      : { status, digest: null, code: "gated_tasks_unverifiable", reason: "the authoritative plan could not be loaded" },
  });
  return governance;
}

function configureGated(harness: ReturnType<typeof dashboardHarness>, governance = gatedGovernance()) {
  configureApproval(harness, "ready");
  harness.app.governance = governance;
}

function decisionMarkup(harness: ReturnType<typeof dashboardHarness>): string {
  return harness.api.decisionColumn(runState()) + harness.api.decisionBar(runState());
}

function tagsFor(markup: string, act: "approve" | "reject"): string[] {
  return [...markup.matchAll(new RegExp(`<button[^>]*data-act="${act}"[^>]*>`, "g"))].map(match => match[0]);
}

const isDisabled = (tag: string) => /\sdisabled(?:\s|>)/.test(tag);

function confirmGated(harness: ReturnType<typeof dashboardHarness>, markup: string, checked = true): string {
  const match = /data-act="confirmgated" data-confirm-key="([^"]*)"/.exec(markup);
  if (!match) throw new Error("gated-task confirmation control was not rendered");
  const input: Record<string, unknown> = { dataset: { act: "confirmgated", confirmKey: match[1] }, checked };
  input["closest"] = (selector: string) => (selector === "[data-act]" ? input : null);
  harness.click(input);
  return match[1]!;
}

function postedBody(harness: ReturnType<typeof dashboardHarness>, url: string): Record<string, unknown> {
  const call = harness.calls.find(entry => entry.url === url);
  if (!call) throw new Error(`no request to ${url}`);
  return JSON.parse(String(call.options?.body)) as Record<string, unknown>;
}

describe("PA-2 dashboard gated-task confirmation", () => {
  it("lists the server-derived gated tasks with reasons and keeps Approve disabled until explicit confirmation", () => {
    const harness = dashboardHarness();
    configureGated(harness);

    let markup = decisionMarkup(harness);
    expect(markup).toContain("Inspect service");
    expect(markup).toContain(GATED_EXPLANATION);
    expect(markup).toContain("I understand that approving this plan also authorizes the gated task listed above.");
    expect(markup).toContain("there is no later per-task approval");
    expect(markup).toContain("1 gated task — confirm to approve");
    expect(markup).toContain('data-act="opendecision"');
    expect(tagsFor(markup, "approve").every(isDisabled)).toBe(true);
    expect(tagsFor(markup, "reject").some(isDisabled)).toBe(false);

    const lead = harness.api.leadAuthorise(runState());
    expect(lead).toContain("Gated tasks — authorized only with this approval");
    expect(lead).toContain(GATED_EXPLANATION);

    const key = confirmGated(harness, markup);
    expect(harness.app.gatedConfirm).toBe(key);
    markup = decisionMarkup(harness);
    expect(tagsFor(markup, "approve")).toHaveLength(2);
    expect(tagsFor(markup, "approve").some(isDisabled)).toBe(false);
    expect(markup).toMatch(/data-act="confirmgated"[^>]* checked/);
    expect(markup).not.toContain('data-act="opendecision"');

    confirmGated(harness, markup, false);
    expect(harness.app.gatedConfirm).toBeNull();
    expect(tagsFor(decisionMarkup(harness), "approve").every(isDisabled)).toBe(true);
  });

  it("sends exactly the projected gated ids with Go, never with Reject, and never without confirmation", async () => {
    const unconfirmed = dashboardHarness();
    configureGated(unconfirmed);
    await unconfirmed.api.requestApproval("go", { planHash: "rendered-hash", decisionId: "rendered-decision" });
    expect(unconfirmed.calls).toHaveLength(0);

    const harness = dashboardHarness();
    configureGated(harness);
    confirmGated(harness, decisionMarkup(harness));
    harness.enqueue({ ok: true, status: 200, body: { challengeId: "challenge-1" } });
    harness.enqueue({ ok: true, status: 200, body: { decision: "go" } });
    await harness.api.requestApproval("go", { planHash: "rendered-hash", decisionId: "rendered-decision" });
    expect(harness.calls.map(call => call.url)).toEqual(["/challenge", "/approve"]);
    expect(postedBody(harness, "/approve")).toMatchObject({
      decision: "go",
      challengeId: "challenge-1",
      expectedBinding: { planHash: "rendered-hash", decisionId: "rendered-decision" },
      confirmedGatedTaskIds: ["task-1"],
    });

    const reject = dashboardHarness();
    configureGated(reject);
    reject.enqueue({ ok: true, status: 200, body: { challengeId: "challenge-2" } });
    reject.enqueue({ ok: true, status: 200, body: { decision: "abort" } });
    await reject.api.requestApproval("abort", { planHash: "rendered-hash", decisionId: "rendered-decision" });
    expect(postedBody(reject, "/approve")).not.toHaveProperty("confirmedGatedTaskIds");
  });

  it("voids the confirmation when the binding or gated set changes, and after any refusal", async () => {
    const harness = dashboardHarness();
    configureGated(harness);
    confirmGated(harness, decisionMarkup(harness));
    expect(tagsFor(decisionMarkup(harness), "approve").some(isDisabled)).toBe(false);

    harness.app.governance.plan.planHash = "newer-hash";
    expect(tagsFor(decisionMarkup(harness), "approve").every(isDisabled)).toBe(true);
    harness.app.governance.plan.planHash = "rendered-hash";
    harness.app.governance.plan.decisionId = "newer-decision";
    expect(tagsFor(decisionMarkup(harness), "approve").every(isDisabled)).toBe(true);
    harness.app.governance.plan.decisionId = "rendered-decision";
    harness.app.governance.plan.gatedTaskSet.digest = "b".repeat(64);
    expect(tagsFor(decisionMarkup(harness), "approve").every(isDisabled)).toBe(true);
    harness.app.governance.plan.gatedTaskSet.digest = "a".repeat(64);
    expect(tagsFor(decisionMarkup(harness), "approve").some(isDisabled)).toBe(false);

    harness.enqueue({ ok: true, status: 200, body: { challengeId: "challenge-1" } });
    harness.enqueue({ ok: false, status: 409, body: { error: "gated_tasks_unconfirmed" } });
    await harness.api.requestApproval("go", { planHash: "rendered-hash", decisionId: "rendered-decision" });
    expect(harness.app.gatedConfirm).toBeNull();
    expect(harness.app.governanceMessage.text).toContain("confirm them again");
    expect(tagsFor(decisionMarkup(harness), "approve").every(isDisabled)).toBe(true);

    confirmGated(harness, decisionMarkup(harness));
    harness.enqueue({ ok: false, status: 409, body: { error: "challenge_stale" } });
    await harness.api.requestApproval("go", { planHash: "rendered-hash", decisionId: "rendered-decision" });
    expect(harness.app.gatedConfirm).toBeNull();
  });

  it("shows no confirmation control for a plan without gated tasks and approves as before", async () => {
    const harness = dashboardHarness();
    configureGated(harness, gatedGovernance([]));
    const markup = decisionMarkup(harness);
    expect(markup).not.toContain("confirmgated");
    expect(markup).not.toContain("gated task");
    expect(tagsFor(markup, "approve").some(isDisabled)).toBe(false);
    harness.enqueue({ ok: true, status: 200, body: { challengeId: "challenge-1" } });
    harness.enqueue({ ok: true, status: 200, body: { decision: "go" } });
    await harness.api.requestApproval("go", { planHash: "rendered-hash", decisionId: "rendered-decision" });
    expect(postedBody(harness, "/approve")).not.toHaveProperty("confirmedGatedTaskIds");
  });

  it("keeps Approve unavailable but Reject available when the gated set could not be derived", () => {
    const harness = dashboardHarness();
    configureGated(harness, gatedGovernance([], "unavailable"));
    const markup = decisionMarkup(harness);
    expect(markup).toContain("gated tasks could not be derived");
    expect(markup).toContain("Reject remains available");
    expect(markup).not.toContain('data-act="confirmgated"');
    expect(tagsFor(markup, "approve").every(isDisabled)).toBe(true);
    expect(tagsFor(markup, "reject").some(isDisabled)).toBe(false);

    // When the server also closes Reject (e.g. the binding itself went stale),
    // the note must not claim Reject is still available.
    harness.app.governance.controls.reject.enabled = false;
    expect(decisionMarkup(harness)).not.toContain("Reject remains available");
  });

  it("no longer promises a later per-task stop anywhere in the dashboard", () => {
    for (const phrase of [
      "Where the run will stop for you again",
      "Stops again at",
      "No further stops planned",
      "needs you first",
      "Needs approval",
    ]) {
      expect(HTML, phrase).not.toContain(phrase);
    }
  });
});
