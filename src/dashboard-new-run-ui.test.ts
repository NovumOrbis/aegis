import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import vm from "vm";

interface FakeElement {
  id: string;
  style: Record<string, string>;
  disabled: boolean;
  value: string;
  textContent: string;
  href: string;
  title: string;
  dataset: Record<string, string>;
  className: string;
  _innerHTML: string;
  classList: {
    add: (name: string) => void;
    remove: (name: string) => void;
    contains: (name: string) => boolean;
  };
  innerHTML: string;
  removeAttribute: (name: string) => void;
}

function makeHarness() {
  const html = readFileSync(new URL("../bin/dashboard.html", import.meta.url), "utf8");
  const start = html.indexOf("// ── New Run modal");
  const end = html.indexOf("// ── Routing", start);
  if (start < 0 || end < 0) throw new Error("New Run script block not found");

  const elements = new Map<string, FakeElement>();
  let questionTextareas: Array<{ value: string }> = [];

  function el(id: string): FakeElement {
    const existing = elements.get(id);
    if (existing) return existing;
    const classes = new Set<string>();
    const element: FakeElement = {
      id,
      style: {},
      disabled: false,
      value: "",
      textContent: "",
      href: "",
      title: "",
      dataset: {},
      className: "",
      _innerHTML: "",
      classList: {
        add: (name: string) => classes.add(name),
        remove: (name: string) => classes.delete(name),
        contains: (name: string) => classes.has(name),
      },
      get innerHTML() {
        return this._innerHTML;
      },
      set innerHTML(value: string) {
        this._innerHTML = value;
        if (id === "nr-spec-questions") {
          const count = (value.match(/<textarea/g) || []).length;
          questionTextareas = Array.from({ length: count }, () => ({ value: "" }));
        }
      },
      removeAttribute: (name: string) => {
        if (name === "title") element.title = "";
      },
    };
    elements.set(id, element);
    return element;
  }

  const document = {
    getElementById: (id: string) => el(id),
    querySelectorAll: (selector: string) => selector === "#nr-spec-questions textarea" ? questionTextareas : [],
  };

  for (const id of [
    "new-run-overlay", "nr-error", "nr-form", "spec-panel", "run-state-panel", "nr-goal",
    "canvas-project-name", "nr-project", "nr-start-btn", "nr-spec-phase", "nr-spec-asking",
    "nr-spec-converged", "nr-spec-questions", "nr-spec-reply-btn", "nr-spec-refined",
    "spec-confirm-btn", "nr-spec-converged-message", "run-status-badge", "nr-progress",
    "run-cancel-btn", "run-close-btn", "nr-completion", "nr-quality-badge", "nr-cost",
    "nr-failure-reason", "nr-dashboard-link",
  ]) el(id);

  const context = vm.createContext({
    document,
    EventSource: function EventSource() {},
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    BADGE_ICON: {},
    esc: (s: unknown) => String(s ?? ""),
    console,
  });

  const source = html.slice(start, end) + `
globalThis.__api = {
  handleNewRunMessage,
  renderSpecPanel,
  renderRunStatePanel,
  sendSpecReply,
  sendSpecConfirm,
  cancelNewRun,
  updateSpecReplyButton,
  getState: () => newRunState,
  setState: (value) => { newRunState = value; },
};`;
  vm.runInContext(source, context);

  const api = (context as unknown as { __api: Record<string, any> }).__api;
  return { api, el, getQuestionTextareas: () => questionTextareas, context };
}

function baseState(overrides: Record<string, unknown> = {}) {
  return {
    runId: "run_test",
    project: "widget",
    status: "spec_refining",
    es: null,
    nodes: {},
    spec: { phase: "asking", round: 1, openQuestions: 0, questions: [], refinedGoal: "" },
    cost: null,
    quality: null,
    failureReason: null,
    specKickedOff: true,
    ...overrides,
  };
}

describe("Dashboard New Run modal frontend state", () => {
  it("preserves refinedGoal from SSE/spec snapshots and makes confirm reachable after convergence", () => {
    const h = makeHarness();
    h.api.setState(baseState());

    h.api.handleNewRunMessage({
      type: "spec",
      phase: "refining",
      round: 2,
      openQuestions: 0,
      questions: [],
      refinedGoal: "Ship a polished dashboard New Run flow.",
    });

    expect(h.api.getState().spec.refinedGoal).toBe("Ship a polished dashboard New Run flow.");
    expect(h.el("nr-spec-converged").style.display).toBe("");
    expect(h.el("nr-spec-asking").style.display).toBe("none");
    expect(h.el("nr-spec-refined").textContent).toBe("Ship a polished dashboard New Run flow.");
    expect(h.el("spec-confirm-btn").disabled).toBe(false);
  });

  it("hides confirm while asking, waits for questions, and disables empty answers", () => {
    const h = makeHarness();
    h.api.setState(baseState({
      spec: { phase: "asking", round: 0, openQuestions: 0, questions: [], refinedGoal: "" },
    }));

    h.api.renderSpecPanel();
    expect(h.el("nr-spec-questions").innerHTML).toContain("Waiting for Spec Agent questions...");
    expect(h.el("nr-spec-reply-btn").style.display).toBe("none");
    expect(h.el("nr-spec-reply-btn").disabled).toBe(true);
    expect(h.el("nr-spec-converged").style.display).toBe("none");

    h.api.setState(baseState({
      spec: { phase: "asking", round: 1, openQuestions: 1, questions: ["What should ship?"], refinedGoal: "" },
    }));
    h.api.renderSpecPanel();
    expect(h.el("nr-spec-questions").innerHTML).toContain("What should ship?");
    expect(h.el("nr-spec-reply-btn").style.display).toBe("");
    expect(h.el("nr-spec-reply-btn").disabled).toBe(true);
    h.getQuestionTextareas()[0]!.value = "The dashboard flow.";
    h.api.updateSpecReplyButton();
    expect(h.el("nr-spec-reply-btn").disabled).toBe(false);
    expect(h.el("nr-spec-converged").style.display).toBe("none");
  });

  it("shows spec-reply, spec-confirm, and cancel errors in the modal", async () => {
    const h = makeHarness();
    h.api.setState(baseState({
      spec: { phase: "asking", round: 1, openQuestions: 1, questions: ["Question?"], refinedGoal: "" },
    }));
    h.api.renderSpecPanel();
    h.getQuestionTextareas()[0]!.value = "Answer";
    h.context.fetch = async () => ({ ok: false, status: 500, json: async () => ({ error: "spec_reply_failed" }) });
    await h.api.sendSpecReply();
    expect(h.el("nr-error").textContent).toBe("spec_reply_failed");
    expect(h.el("nr-error").classList.contains("visible")).toBe(true);

    h.api.setState(baseState({
      spec: { phase: "refining", round: 2, openQuestions: 0, questions: [], refinedGoal: "Refined goal" },
    }));
    h.api.renderSpecPanel();
    h.context.fetch = async () => ({ ok: false, status: 409, json: async () => ({ error: "spec_not_converged" }) });
    await h.api.sendSpecConfirm();
    expect(h.el("nr-error").textContent).toBe("spec_not_converged");

    h.context.fetch = async () => ({ ok: false, status: 500, json: async () => ({ message: "cancel failed loudly" }) });
    await h.api.cancelNewRun();
    expect(h.el("nr-error").textContent).toBe("cancel failed loudly");
  });

  it("shows Close for completed terminal state and hides spec controls", () => {
    const h = makeHarness();
    h.api.setState(baseState({ status: "completed" }));
    h.api.renderRunStatePanel();
    expect(h.el("run-close-btn").style.display).toBe("");
    expect(h.el("spec-panel").style.display).toBe("none");
  });

  it("shows failed terminal reason and Close without spec controls", () => {
    const h = makeHarness();
    h.api.setState(baseState({
      status: "failed",
      failureReason: "decompose failed: ANTHROPIC_API_KEY not set",
    }));
    h.api.renderRunStatePanel();
    expect(h.el("run-status-badge").textContent).toBe("failed");
    expect(h.el("run-close-btn").style.display).toBe("");
    expect(h.el("nr-failure-reason").textContent).toBe("decompose failed: ANTHROPIC_API_KEY not set");
    expect(h.el("spec-panel").style.display).toBe("none");
  });

  it("shows cancelled terminal state with Close and no failure reason", () => {
    const h = makeHarness();
    h.api.setState(baseState({ status: "cancelled", failureReason: null }));
    h.api.renderRunStatePanel();
    expect(h.el("run-status-badge").textContent).toBe("cancelled");
    expect(h.el("run-close-btn").style.display).toBe("");
    expect(h.el("nr-completion").style.display).toBe("none");
    expect(h.el("spec-panel").style.display).toBe("none");
  });

  it("keeps legacy command wording non-contradictory", () => {
    const html = readFileSync(new URL("../bin/dashboard.html", import.meta.url), "utf8");
    expect(html).toContain("+ Legacy Command");
    expect(html).toContain("Legacy command flow - copy an /aegis:orchestrate command for an external agent session.");
    expect(html).not.toContain("Aegis can't start a run from the dashboard");
  });
});
