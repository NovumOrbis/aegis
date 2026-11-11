/**
 * Dashboard spec-refinement answer panel, exercised through the page's real
 * application script with only network and rendering side effects replaced.
 * The server side of the same flow is covered by
 * bin-dashboard-spec-reply.test.ts.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { runInNewContext } from "node:vm";

const HTML = readFileSync(new URL("../bin/dashboard.html", import.meta.url), "utf8");

type FakeResponse = { ok: boolean; status: number; body: unknown };

function harness() {
  const source = [...HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)][0]?.[1];
  if (!source) throw new Error("dashboard application script was not found");
  const element = (id: string): Record<string, unknown> => ({
    id, innerHTML: "", textContent: "",
    classList: { add() {}, remove() {}, contains() { return false; } },
    querySelector() { return null; }, querySelectorAll() { return []; }, setAttribute() {}, focus() {},
  });
  const listeners: Record<string, Array<(e: unknown) => void>> = {};
  const document = {
    activeElement: null,
    documentElement: element("document-element"),
    addEventListener(kind: string, fn: (e: unknown) => void) { (listeners[kind] ??= []).push(fn); },
    getElementById(id: string) { return element(id); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  const location = { href: "http://127.0.0.1:4317/" };
  const calls: Array<{ url: string; options: Record<string, any> | undefined }> = [];
  const responses: FakeResponse[] = [];
  const context: Record<string, unknown> = {
    console, document, location,
    navigator: { maxTouchPoints: 0 },
    window: { location, addEventListener() {}, matchMedia() { return { matches: false }; } },
    URL, Date, Error, JSON, Map, Set, Object, Array, Math, Number, String, RegExp, Promise,
    encodeURIComponent, decodeURIComponent, isFinite,
    fetch: async (url: string, options?: Record<string, unknown>) => {
      calls.push({ url, options });
      const next = responses.shift() ?? { ok: true, status: 200, body: {} };
      return { ok: next.ok, status: next.status, json: async () => next.body };
    },
    requestAnimationFrame() { return 1; }, cancelAnimationFrame() {}, setTimeout, clearTimeout,
  };
  const application = source.replace(/\nboot\(\);\s*$/, "\n");
  runInNewContext(`${application}\nthis.__t = { app, specRefinementPanel, submitSpecReply, confirmSpec, loadSpec, viewRun, mutationAllowed, handleRunMessage,
    setDraft: (v) => { specDraft = { text:v, turnId:app.spec.turnId }; }, draft: () => specDraft.text, draftTurn: () => specDraft.turnId };`, context);
  runInNewContext("render = () => {}; scheduleRender = () => {};", context);
  const api = context.__t as Record<string, any>;
  return { api, app: api.app, calls, listeners, enqueue: (r: FakeResponse) => responses.push(r) };
}

const T1 = "a".repeat(64);
const T2 = "b".repeat(64);

function pending(turnId = T1, questions = ["Who is the target user?"]) {
  return {
    executionId: "exec-1", runId: "run-1", runStatus: "spec_refining", state: "question_pending",
    turnId, round: 0, questionNumber: 2, maxRounds: 5, questions, refinedSpec: null, forced: false,
    canAnswer: true, canRequestFirstQuestion: false,
  };
}

function openRun(h: ReturnType<typeof harness>, spec: unknown, mode: "canvas" | "detail" = "canvas") {
  Object.assign(h.app, { mode, project: "alpha", legacy: false, runId: "exec-1", spec, specMessage: null, specBusy: false });
}

describe("dashboard spec answer panel", () => {
  it("renders model-authored questions escaped and binds the submit control to the displayed turn", () => {
    const h = harness();
    openRun(h, pending(T1, ["<img src=x onerror=alert(1)>", "Which storage?"]));
    const markup = h.api.specRefinementPanel();
    expect(markup).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(markup).not.toContain("<img src=x");
    expect(markup).toContain(`data-spec="answer" data-turn="${T1}"`);
    expect(markup).toContain('maxlength="4000"');
    expect(markup).toContain("Question 2");
    expect(h.api.viewRun()).toBeDefined();
  });

  it("submits only the answer and the displayed turn id through the existing mutation helper", async () => {
    const h = harness();
    openRun(h, pending(T1));
    h.api.setDraft("Busy professionals.");
    h.enqueue({ ok: true, status: 200, body: { accepted: { turnId: T1, kind: "answer", round: 0 }, spec: pending(T2, ["Next?"]) } });

    await h.api.submitSpecReply({ dataset: { spec: "answer", turn: T1 }, disabled: false });

    expect(h.calls).toHaveLength(1);
    const call = h.calls[0]!;
    expect(call.url).toBe("/api/execution/exec-1/spec-reply?project=alpha");
    expect(call.options?.method).toBe("POST");
    expect(call.options?.headers).toMatchObject({ "Content-Type": "application/json", "X-Aegis-Request": "1" });
    expect(call.options?.headers).not.toHaveProperty("X-Aegis-Operator-Credential");
    // The browser supplies intent + the exact turn it showed, nothing authoritative.
    expect(JSON.parse(call.options?.body)).toEqual({ turn_id: T1, answer: "Busy professionals." });
    expect(h.app.spec.turnId).toBe(T2);
    expect(h.api.draft()).toBe("");
    expect(h.app.specMessage.text).toContain("follow-up question");
  });

  it("uses the unscoped route in detail mode", async () => {
    const h = harness();
    openRun(h, pending(T1), "detail");
    h.api.setDraft("x");
    h.enqueue({ ok: true, status: 200, body: { spec: pending(T2) } });
    await h.api.submitSpecReply({ dataset: { spec: "answer", turn: T1 } });
    expect(h.calls[0]!.url).toBe("/api/execution/exec-1/spec-reply");
  });

  it("asks for the first question with the turn id alone", async () => {
    const h = harness();
    openRun(h, { ...pending(T1, []), state: "awaiting_first_question", canAnswer: false, canRequestFirstQuestion: true });
    const markup = h.api.specRefinementPanel();
    expect(markup).toContain(`data-spec="first" data-turn="${T1}"`);
    expect(markup).not.toContain('id="spec-answer"');
    h.enqueue({ ok: true, status: 200, body: { spec: pending(T2) } });
    await h.api.submitSpecReply({ dataset: { spec: "first", turn: T1 } });
    expect(JSON.parse(h.calls[0]!.options?.body)).toEqual({ turn_id: T1 });
    expect(h.app.spec.state).toBe("question_pending");
  });

  it("on a stale refusal clears the old draft and reloads the server's state", async () => {
    const h = harness();
    openRun(h, pending(T1));
    h.api.setDraft("meant for Q1");
    h.enqueue({ ok: false, status: 409, body: { error: "SPEC_TURN_STALE" } });
    h.enqueue({ ok: true, status: 200, body: { spec: pending(T2, ["Changed question?"]) } });

    await h.api.submitSpecReply({ dataset: { spec: "answer", turn: T1 } });

    expect(h.calls.map((c) => c.url)).toEqual([
      "/api/execution/exec-1/spec-reply?project=alpha",
      "/api/execution/exec-1/spec?project=alpha",
    ]);
    expect(h.app.specMessage).toMatchObject({ tone: "bad", code: "SPEC_TURN_STALE" });
    expect(h.app.specMessage.text).toContain("Nothing was recorded");
    expect(h.api.draft()).toBe("");
    expect(h.app.spec.turnId).toBe(T2);
    expect(h.api.specRefinementPanel()).toContain(`data-turn="${T2}"`);
  });

  it("clears Q1 text on Q2 refresh, never adopts it implicitly, and accepts newly typed Q2 text", async () => {
    const h = harness(); openRun(h, pending(T1));
    h.api.setDraft("written for Q1");
    for (let i = 0; i < 2; i++) {
      h.enqueue({ ok: true, status: 200, body: { spec: pending(T2) } });
      await h.api.loadSpec("exec-1");
      expect(h.api.draft()).toBe("");
    }
    await h.api.submitSpecReply({ dataset: { spec: "answer", turn: T2 } });
    expect(h.calls.filter(c => c.options?.method === "POST")).toHaveLength(0);
    // An input event from a Q1 DOM node that survived until the next render retains Q1 identity.
    for (const listener of h.listeners.input ?? []) listener({ target: { id: "spec-answer", value: "late Q1 input", dataset: { turn: T1 } } });
    await h.api.submitSpecReply({ dataset: { spec: "answer", turn: T2 } });
    expect(h.calls.filter(c => c.options?.method === "POST")).toHaveLength(0);
    for (const listener of h.listeners.input ?? []) listener({ target: { id: "spec-answer", value: "new Q2 answer", dataset: { turn: T2 } } });
    h.enqueue({ ok: true, status: 200, body: { spec: pending("c".repeat(64)) } });
    await h.api.submitSpecReply({ dataset: { spec: "answer", turn: T2 } });
    expect(JSON.parse(h.calls.at(-1)!.options?.body)).toEqual({ turn_id: T2, answer: "new Q2 answer" });
  });

  it("clears an old draft on an error reload, preserving same-turn and empty drafts correctly", async () => {
    const h = harness(); openRun(h, pending(T1)); h.api.setDraft("Q1");
    h.enqueue({ ok: true, status: 200, body: { spec: pending(T1) } }); await h.api.loadSpec("exec-1");
    expect(h.api.draft()).toBe("Q1");
    h.enqueue({ ok: false, status: 409, body: { error: "SPEC_BUSY" } });
    h.enqueue({ ok: true, status: 200, body: { spec: pending(T2) } });
    await h.api.submitSpecReply({ dataset: { spec: "answer", turn: T1 } });
    expect(h.api.draft()).toBe("");
    h.enqueue({ ok: true, status: 200, body: { spec: pending(T2) } }); await h.api.loadSpec("exec-1");
    expect(h.api.draft()).toBe("");
  });

  it("renders only a known safe failure category, ignoring raw response detail", async () => {
    const h = harness(); openRun(h, pending(T1)); h.api.setDraft("SQLite");
    const secret = "/Users/private/secret C:\\Users\\private\\secret sk-test-secret Bearer abc123 ANTHROPIC_API_KEY=sentinel\n at private(stack:1)";
    h.enqueue({ ok: true, status: 200, body: { failure: { code: "SPEC_OUTPUT_REJECTED", summary: secret }, failureReason: secret, spec: { ...pending(T1), state: "not_refining" } } });
    await h.api.submitSpecReply({ dataset: { spec: "answer", turn: T1 } });
    expect(h.api.specRefinementPanel()).not.toContain(secret);
    expect(h.app.specMessage.text).toContain("invalid structured output");
    for (const value of ["/Users/private", "sk-test-secret", "Bearer abc123", "ANTHROPIC_API_KEY"]) expect(h.api.specRefinementPanel()).not.toContain(value);
  });

  it("does not submit an empty answer", async () => {
    const h = harness();
    openRun(h, pending(T1));
    h.api.setDraft("   ");
    await h.api.submitSpecReply({ dataset: { spec: "answer", turn: T1 } });
    expect(h.calls).toHaveLength(0);
    expect(h.app.specMessage.text).toContain("Write an answer");
  });

  it("shows a converged spec with a confirm control bound to it, the terminal as an alternative, and no answer or approval controls", () => {
    const h = harness();
    openRun(h, {
      ...pending(T1, []), state: "confirmation_ready", turnId: null, confirmTurnId: T2, canAnswer: false, round: 1,
      refinedSpec: { refinedGoal: "Todo <b>API</b>", acceptanceCriteria: ["CRUD works"], scope: { included: [], excluded: [] }, constraints: [], edgeCases: [], assumptions: [], openQuestions: [] },
    });
    const markup = h.api.specRefinementPanel();
    expect(markup).toContain("Todo &lt;b&gt;API&lt;/b&gt;");
    expect(markup).toContain(`data-spec="confirm" data-turn="${T2}"`);
    expect(markup).toContain("aegis spec-confirm exec-1");
    expect(markup).toContain("aegis run run-1");
    expect(markup).toContain("does not approve the plan");
    expect(markup).not.toContain('data-spec="answer"');
    expect(markup).not.toContain('data-spec="first"');
    expect(markup).not.toMatch(/data-act="(approve|reject)"/);
  });

  it("shows exhausted calls without implying convergence or offering confirmation", () => {
    const h = harness();
    openRun(h, { ...pending(T1), state: "budget_exhausted", turnId: null, canAnswer: false, callsUsed: 5, maxCalls: 5 });
    const markup = h.api.specRefinementPanel();
    expect(markup).toContain("5 / 5 calls");
    expect(markup).toContain("Refinement has not converged");
    expect(markup).not.toContain("data-spec=");
    expect(markup).not.toContain("aegis spec-confirm");
  });

  it("renders nothing for a run with no live spec gate", () => {
    const h = harness();
    openRun(h, { ...pending(T1, []), state: "not_refining", turnId: null });
    expect(h.api.specRefinementPanel()).toBe("");
    openRun(h, pending(T1));
    h.app.runId = "exec-2"; // a view for another execution is never shown
    expect(h.api.specRefinementPanel()).toBe("");
  });

  it("allows exactly the execution-scoped spec-reply and spec-confirm mutations", () => {
    const h = harness();
    expect(h.api.mutationAllowed("/api/execution/exec-1/spec-reply")).toBe(true);
    expect(h.api.mutationAllowed("/api/execution/exec-1/spec-confirm")).toBe(true);
    for (const route of ["/api/run/run-1/spec-reply", "/api/run/run-1/spec-confirm", "/api/execution/exec-1/spec", "/api/run"]) {
      expect(h.api.mutationAllowed(route), route).toBe(false);
    }
  });
});

// ─── Spec confirmation (Dashboard) ─────────────────────────────────────────

const C1 = "c".repeat(64);
const C2 = "d".repeat(64);

function ready(confirmTurnId: string | null = C1, goal = "Todo API") {
  return {
    ...pending(T1, []), state: "confirmation_ready", turnId: null, confirmTurnId, canAnswer: false, round: 1, questionNumber: 0,
    refinedSpec: {
      refinedGoal: goal, acceptanceCriteria: ["CRUD works"], scope: { included: ["REST endpoints"], excluded: ["auth"] },
      constraints: ["SQLite"], edgeCases: ["empty title"], assumptions: ["single user"], openQuestions: [],
    },
  };
}
const confirmed = () => ({ ...pending(T1, []), runStatus: "spec_confirmed", state: "not_refining", turnId: null, confirmTurnId: null, canAnswer: false });
const button = (turn: string) => ({ dataset: { spec: "confirm", turn }, disabled: false });

describe("dashboard spec confirmation", () => {
  it("shows the full converged spec with one enabled primary action bound to its identity", () => {
    const h = harness();
    openRun(h, ready(C1));
    const markup = h.api.specRefinementPanel();
    for (const text of ["REST endpoints", "CRUD works", "SQLite", "empty title", "single user", "auth"]) expect(markup).toContain(text);
    expect(markup).toMatch(new RegExp(`<button class="b b-agt b-sm" data-spec="confirm" data-turn="${C1}"\\s*>Confirm spec and start planning</button>`));
    expect(markup).toContain("nothing runs until you approve it");
    expect(markup).toContain("<summary");
  });

  it("disables the control while busy and when the server supplied no spec identity", () => {
    const h = harness();
    openRun(h, ready(null));
    expect(h.api.specRefinementPanel()).toMatch(/data-spec="confirm" data-turn=""\s*disabled/);
    openRun(h, ready(C1));
    h.app.specBusy = "confirm";
    const busy = h.api.specRefinementPanel();
    expect(busy).toMatch(/data-spec="confirm" data-turn="[0-9a-f]{64}"\s*disabled/);
    expect(busy).toContain("Confirming the spec");
    expect(busy).not.toContain("Waiting for the Spec Agent");
  });

  it("sends only the displayed spec identity through the mutation helper and shows the next step", async () => {
    const h = harness();
    openRun(h, ready(C1));
    h.enqueue({ ok: true, status: 200, body: { executionId: "exec-1", runId: "run-1", status: "spec_confirmed", continuation: "started", spec: confirmed() } });

    await h.api.confirmSpec(button(C1));

    const post = h.calls.filter((c) => c.options?.method === "POST");
    expect(post).toHaveLength(1);
    expect(post[0]!.url).toBe("/api/execution/exec-1/spec-confirm?project=alpha");
    expect(post[0]!.options?.headers).toMatchObject({ "Content-Type": "application/json", "X-Aegis-Request": "1" });
    expect(post[0]!.options?.headers).not.toHaveProperty("X-Aegis-Operator-Credential");
    // Intent + the exact spec it showed; no run, phase, status, hash or project.
    expect(JSON.parse(post[0]!.options?.body)).toEqual({ turn_id: C1 });
    expect(h.app.spec.state).toBe("not_refining");
    expect(h.app.specBusy).toBe(false);
    const markup = h.api.specRefinementPanel();
    expect(markup).toContain("Spec confirmed. Aegis is planning the work");
    expect(markup).toContain("separate approval");
    expect(markup).not.toContain('data-spec="confirm"');
    // The governance projection is re-read from the server afterwards.
    expect(h.calls.map((c) => c.url)).toContain("/api/execution/exec-1/governance?project=alpha");
  });

  it("uses the execution-pinned route in detail mode", async () => {
    const h = harness();
    openRun(h, ready(C1), "detail");
    h.enqueue({ ok: true, status: 200, body: { continuation: "started", spec: confirmed() } });
    await h.api.confirmSpec(button(C1));
    expect(h.calls[0]!.url).toBe("/api/execution/exec-1/spec-confirm");
  });

  it("a double click sends one confirmation", async () => {
    const h = harness();
    openRun(h, ready(C1));
    h.enqueue({ ok: true, status: 200, body: { continuation: "started", spec: confirmed() } });
    await Promise.all([h.api.confirmSpec(button(C1)), h.api.confirmSpec(button(C1))]);
    expect(h.calls.filter((c) => c.options?.method === "POST")).toHaveLength(1);
  });

  it("never sends a control from an earlier render; it reloads the current spec instead", async () => {
    const h = harness();
    openRun(h, ready(C2, "Todo API with sync"));
    h.enqueue({ ok: true, status: 200, body: { spec: ready(C2, "Todo API with sync") } });
    await h.api.confirmSpec(button(C1));
    expect(h.calls.filter((c) => c.options?.method === "POST")).toHaveLength(0);
    expect(h.calls.map((c) => c.url)).toEqual(["/api/execution/exec-1/spec?project=alpha"]);
    expect(h.app.specMessage).toMatchObject({ tone: "bad", code: "SPEC_TURN_STALE" });
    expect(h.api.specRefinementPanel()).toContain(`data-turn="${C2}"`);
  });

  it("does not confirm when the displayed state is not confirmation-ready", async () => {
    const h = harness();
    for (const spec of [pending(T1), { ...pending(T1, []), state: "budget_exhausted", turnId: null }, confirmed()]) {
      openRun(h, spec);
      h.enqueue({ ok: true, status: 200, body: { spec } });
      await h.api.confirmSpec(button(T1));
    }
    expect(h.calls.filter((c) => c.options?.method === "POST")).toHaveLength(0);
    const h2 = harness();
    openRun(h2, ready(C1));
    h2.app.runId = "exec-2"; // a view for another execution is never confirmed
    await h2.api.confirmSpec(button(C1));
    expect(h2.calls.filter((c) => c.options?.method === "POST")).toHaveLength(0);
  });

  it("on a server stale refusal says nothing was confirmed and shows the server's current spec", async () => {
    const h = harness();
    openRun(h, ready(C1));
    h.enqueue({ ok: false, status: 409, body: { error: "SPEC_TURN_STALE" } });
    h.enqueue({ ok: true, status: 200, body: { spec: ready(C2, "Todo API with sync") } });
    await h.api.confirmSpec(button(C1));
    expect(h.calls.slice(0, 2).map((c) => c.url)).toEqual([
      "/api/execution/exec-1/spec-confirm?project=alpha",
      "/api/execution/exec-1/spec?project=alpha",
    ]);
    expect(h.app.specMessage).toMatchObject({ tone: "bad", code: "SPEC_TURN_STALE" });
    expect(h.app.specMessage.text).toContain("Nothing was confirmed");
    const markup = h.api.specRefinementPanel();
    expect(markup).toContain("Todo API with sync");
    expect(markup).toContain(`data-spec="confirm" data-turn="${C2}"`);
  });

  it("explains a spec confirmed elsewhere, busy, not ready and integrity refusals without claiming success", async () => {
    for (const [code, text] of [
      ["SPEC_NOT_REFINING", "already have been confirmed elsewhere"],
      ["SPEC_BUSY", "try again shortly"],
      ["SPEC_CONFIRM_NOT_READY", "not ready for confirmation"],
      ["AUDIT_CHAIN_INVALID", "audit chain could not be verified"],
      ["unauthorized", "security boundary"],
    ] as const) {
      const h = harness();
      openRun(h, ready(C1));
      h.enqueue({ ok: false, status: code === "unauthorized" ? 401 : 409, body: { error: code } });
      h.enqueue({ ok: true, status: 200, body: { spec: code === "SPEC_NOT_REFINING" ? confirmed() : ready(C1) } });
      await h.api.confirmSpec(button(C1));
      expect(h.app.specMessage.code, code).toBe(code);
      expect(h.app.specMessage.text, code).toContain(text);
      expect(h.api.specRefinementPanel(), code).not.toContain("Spec confirmed.");
    }
  });

  it("renders only a known refusal category, never raw response detail", async () => {
    const h = harness();
    openRun(h, ready(C1));
    const secret = "/Users/private/secret sk-test-secret Bearer abc123\n at private(stack:1)";
    h.enqueue({ ok: false, status: 500, body: { error: "spec_confirm_failed", message: secret, stack: secret } });
    h.enqueue({ ok: true, status: 200, body: { spec: ready(C1) } });
    await h.api.confirmSpec(button(C1));
    const markup = h.api.specRefinementPanel();
    expect(markup).toContain("spec_confirm_failed");
    for (const value of ["/Users/private", "sk-test-secret", "Bearer abc123"]) expect(markup).not.toContain(value);
  });

  it("reports honestly when the confirmation landed but planning did not start", async () => {
    const h = harness();
    openRun(h, ready(C1));
    h.enqueue({ ok: true, status: 200, body: { runId: "run-1", continuation: "not_started", spec: confirmed() } });
    await h.api.confirmSpec(button(C1));
    expect(h.app.specMessage).toMatchObject({ tone: "bad", code: "continuation_not_started" });
    expect(h.app.specMessage.text).toContain("aegis run run-1");
  });

  it("ignores a response that arrives after the operator switched runs", async () => {
    const h = harness();
    openRun(h, ready(C1));
    h.enqueue({ ok: true, status: 200, body: { continuation: "started", spec: confirmed() } });
    const pendingConfirm = h.api.confirmSpec(button(C1));
    h.app.runId = "exec-2";
    await pendingConfirm;
    expect(h.app.spec.state).toBe("confirmation_ready");
    expect(h.app.specMessage).toBeNull();
  });
});

// ─── Continuation: the page follows the runtime to plan review ─────────────

describe("dashboard continuation after spec confirmation", () => {
  const projection = (executionId = "exec-1", lastSeq = 20) => ({
    executionId, phase: "review", lastSeq, plan: { goal: "build a todo api", nodeCount: 2, riskLevel: "L2" },
    nodes: {}, spec: { phase: "confirmed", confirmed: true }, governance: { state: "waiting_for_approval" },
  });
  function following(mode: "canvas" | "detail" = "canvas") {
    const h = harness();
    openRun(h, confirmed(), mode);
    h.app.run = { executionId: "exec-1", phase: "review", lastSeq: 10, plan: { nodeCount: 0 }, nodes: {}, spec: { phase: "refining", confirmed: false } };
    h.app.events = [];
    return h;
  }
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it("re-reads the server-owned projection when a live plan event arrives", async () => {
    const h = following();
    h.enqueue({ ok: true, status: 200, body: projection() });
    h.enqueue({ ok: true, status: 200, body: { executionId: "exec-1", graph: { nodes: [{ id: "n1" }, { id: "n2" }] } } });
    h.api.handleRunMessage({ type: "event", event: { event: "PLAN_CREATED", seq: 11, execution_id: "exec-1" } });
    await settle(); await settle();
    expect(h.calls.map((c) => c.url)).toEqual([
      "/api/execution/exec-1?project=alpha",
      "/api/execution/exec-1/plan?project=alpha",
    ]);
    expect(h.calls.every((c) => c.options?.method === undefined)).toBe(true);
    expect(h.app.run.plan.nodeCount).toBe(2);
    expect(h.app.governance.state).toBe("waiting_for_approval");
    expect(h.app.planState).toBe("ready");
  });

  it("uses the detail-mode projection endpoint", async () => {
    const h = following("detail");
    h.enqueue({ ok: true, status: 200, body: { spec: confirmed() } });
    h.enqueue({ ok: true, status: 200, body: projection() });
    h.api.handleRunMessage({ type: "event", event: { event: "SPEC_CONFIRMED", seq: 11 } });
    await settle();
    // The existing spec reload, then the unscoped detail projection.
    expect(h.calls.map((c) => c.url).slice(0, 2)).toEqual(["/api/execution/exec-1/spec", "/state"]);
  });

  it("ignores replayed history and unrelated events", async () => {
    const h = following();
    h.api.handleRunMessage({ type: "event", event: { event: "PLAN_CREATED", seq: 9 } });
    h.api.handleRunMessage({ type: "event", event: { event: "SCHEDULE_DECISION", seq: 10 } });
    h.api.handleRunMessage({ type: "event", event: { event: "NODE_STARTED", seq: 12 } });
    h.api.handleRunMessage({ type: "event", event: { event: "PLAN_CREATED" } });
    await settle();
    expect(h.calls.filter((c) => !c.url.includes("/spec"))).toEqual([]);
  });

  it("coalesces a burst of lifecycle events and re-reads once more for the tail", async () => {
    const h = following();
    for (let i = 0; i < 4; i++) h.enqueue({ ok: true, status: 200, body: projection("exec-1", 13) });
    for (const [event, seq] of [["PLAN_CREATED", 11], ["POLICY_DECISION", 12], ["SCHEDULE_DECISION", 13]] as const) {
      h.api.handleRunMessage({ type: "event", event: { event, seq } });
    }
    for (let i = 0; i < 6; i++) await settle();
    const projectionReads = h.calls.filter((c) => c.url === "/api/execution/exec-1?project=alpha");
    expect(projectionReads.length).toBe(2);
  });

  it("never adopts a projection for another execution or after the operator moved on", async () => {
    const h = following();
    h.enqueue({ ok: true, status: 200, body: projection("exec-2") });
    h.api.handleRunMessage({ type: "event", event: { event: "PLAN_CREATED", seq: 11 } });
    await settle();
    expect(h.app.run.plan.nodeCount).toBe(0);

    const h2 = following();
    h2.enqueue({ ok: true, status: 200, body: projection() });
    h2.api.handleRunMessage({ type: "event", event: { event: "PLAN_CREATED", seq: 11 } });
    h2.app.runId = "exec-2";
    await settle();
    expect(h2.app.run.plan.nodeCount).toBe(0);
  });
});
