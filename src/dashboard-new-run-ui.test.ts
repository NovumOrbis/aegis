/**
 * Dashboard New run, exercised through the page's real application script
 * with only network and rendering side effects replaced. The server side of
 * the same flow is covered by bin-dashboard-run-create.test.ts.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- the page script's state is read untyped. */
import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { runInNewContext } from "node:vm";

const HTML = readFileSync(new URL("../bin/dashboard.html", import.meta.url), "utf8");

type FakeResponse = { ok: boolean; status: number; body: unknown };

function harness() {
  const source = [...HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)][1]?.[1];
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
  const location = { href: "http://127.0.0.1:4317/", hash: "#/new" };
  const calls: Array<{ url: string; options: Record<string, any> | undefined }> = [];
  const responses: FakeResponse[] = [];
  const toasts: string[] = [];
  const context: Record<string, unknown> = {
    console, document, location, toasts,
    navigator: { maxTouchPoints: 0 },
    window: { location, addEventListener() {}, matchMedia() { return { matches: false }; } },
    URL, Date, Error, JSON, Map, Set, Object, Array, Math, Number, String, RegExp, Promise, Uint8Array,
    crypto: globalThis.crypto,
    encodeURIComponent, decodeURIComponent, isFinite,
    fetch: async (url: string, options?: Record<string, unknown>) => {
      calls.push({ url, options });
      const next = responses.shift() ?? { ok: true, status: 200, body: {} };
      return { ok: next.ok, status: next.status, json: async () => next.body };
    },
    requestAnimationFrame() { return 1; }, cancelAnimationFrame() {}, setTimeout, clearTimeout,
  };
  const application = source.replace(/\nboot\(\);\s*$/, "\n");
  runInNewContext(`${application}\nthis.__t = { app, viewNewRun, viewRuns, viewFirstRun, createRunFromGoal, newRunForm, mutationAllowed, applyRoute };`, context);
  runInNewContext("render = () => {}; scheduleRender = () => {}; toast = (m) => { toasts.push(m); };", context);
  const api = context.__t as Record<string, any>;
  const posts = () => calls.filter((c) => c.options?.method === "POST");
  return { api, app: api.app, calls, posts, listeners, location, toasts, enqueue: (r: FakeResponse) => responses.push(r) };
}

const SUB = "0123456789abcdef0123456789abcdef";

function openForm(h: ReturnType<typeof harness>, goal = "build a todo api", mode: "canvas" | "detail" = "canvas") {
  Object.assign(h.app, { mode, project: "alpha", legacy: false, route: { name: "new" } });
  h.app.newRun = { goal, submissionId: SUB, busy: false, message: null };
}

const created = (over: Record<string, unknown> = {}) => ({
  ok: true, status: 201,
  body: { created: true, project: "alpha", projectParam: "alpha", runId: "run_1", executionId: "exec_000000000001", status: "draft", runner: "started", ...over },
});

describe("dashboard New run form", () => {
  it("asks for the goal only — no run configuration, identity or project control", () => {
    const h = harness();
    openForm(h, "<b>x</b>");
    const markup = h.api.viewNewRun();
    expect(markup).toContain('id="new-run-goal"');
    expect(markup).toContain('maxlength="4000"');
    expect(markup).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(markup).toMatch(/<button class="b b-agt b-sm" data-act="createrun"\s*>Create run<\/button>/);
    expect(markup).not.toMatch(/<(input|select)\b/);
    expect(markup).toContain("Creating a run approves nothing");
    expect(markup).toContain("project <strong>alpha</strong>");
    // Advanced options are named only as terminal flags, never as controls.
    expect(markup).toContain("<details>");
    expect(markup).toContain("--autonomy");
  });

  it("is reachable from the Runs page and the first-run page in canvas mode only", () => {
    const h = harness();
    Object.assign(h.app, { mode: "canvas", project: "alpha", runs: [] });
    expect(h.api.viewRuns()).toContain('data-go="new"');
    expect(h.api.viewFirstRun()).toContain('data-go="new"');
    h.app.mode = "detail";
    expect(h.api.viewRuns()).not.toContain('data-go="new"');
    expect(h.api.viewFirstRun()).not.toContain('data-go="new"');
    h.location.hash = "#/new";
    h.api.applyRoute();
    expect(h.app.route.name).toBe("new");
  });

  it("generates a 128-bit hex submission id per form", () => {
    const h = harness();
    const a = h.api.newRunForm(), b = h.api.newRunForm();
    expect(a.submissionId).toMatch(/^[0-9a-f]{32}$/);
    expect(a.submissionId).not.toBe(b.submissionId);
    expect(a).toMatchObject({ goal: "", busy: false, message: null });
  });

  it("sends exactly the goal and its submission id through the mutation helper, then opens the new run", async () => {
    const h = harness();
    openForm(h, "  build a todo api\nwith tests ");
    h.enqueue(created());
    await h.api.createRunFromGoal();
    const post = h.posts();
    expect(post).toHaveLength(1);
    expect(post[0]!.url).toBe("/api/runs?project=alpha");
    expect(post[0]!.options?.headers).toMatchObject({ "Content-Type": "application/json", "X-Aegis-Request": "1" });
    expect(post[0]!.options?.headers).not.toHaveProperty("X-Aegis-Operator-Credential");
    // The goal as typed (the server applies the shared rule) and nothing else.
    expect(JSON.parse(post[0]!.options?.body)).toEqual({ goal: "  build a todo api\nwith tests ", submission_id: SUB });
    expect(h.location.hash).toBe("#/run/exec_000000000001");
    expect(h.app.newRun).toBeNull();
    expect(h.toasts).toEqual(["Run created. Aegis is clarifying the objective."]);
  });

  it("opens the same run when the server answers a repeated submission", async () => {
    const h = harness();
    openForm(h);
    h.enqueue({ ...created({ created: false }), status: 200 });
    await h.api.createRunFromGoal();
    expect(h.location.hash).toBe("#/run/exec_000000000001");
  });

  it("a double click sends one request", async () => {
    const h = harness();
    openForm(h);
    h.enqueue(created());
    await Promise.all([h.api.createRunFromGoal(), h.api.createRunFromGoal()]);
    expect(h.posts()).toHaveLength(1);
  });

  it("shows the in-flight state and disables the form while creating", async () => {
    const h = harness();
    openForm(h);
    h.enqueue(created());
    const pending = h.api.createRunFromGoal();
    const markup = h.api.viewNewRun();
    expect(markup).toContain("Creating the run…");
    expect(markup).toMatch(/data-act="createrun"\s*disabled/);
    expect(markup).toMatch(/<textarea id="new-run-goal"[^>]*disabled/);
    await pending;
  });

  it("does not send an empty goal", async () => {
    const h = harness();
    openForm(h, "  \n ");
    await h.api.createRunFromGoal();
    expect(h.posts()).toHaveLength(0);
    expect(h.app.newRun.message).toMatchObject({ code: "RUN_GOAL_EMPTY" });
  });

  it("never creates from a bound (detail-mode) dashboard", async () => {
    const h = harness();
    openForm(h, "build a todo api", "detail");
    await h.api.createRunFromGoal();
    expect(h.posts()).toHaveLength(0);
    expect(h.api.viewNewRun()).toContain("aegis dashboard --canvas");
    expect(h.api.viewNewRun()).not.toContain('data-act="createrun"');
  });

  it("explains refusals without claiming success, keeping the id for a retry and replacing it after a conflict", async () => {
    for (const [code, status, text] of [
      ["RUN_GOAL_TOO_LARGE", 413, "longer than 4000"],
      ["RUN_GOAL_INVALID", 400, "plain text"],
      ["project_not_found", 404, "not available"],
      ["AUDIT_CHAIN_INVALID", 409, "audit chain"],
      ["unauthorized", 401, "security boundary"],
      ["RUN_SUBMISSION_CONFLICT", 409, "already used for a different goal"],
    ] as const) {
      const h = harness();
      openForm(h);
      h.enqueue({ ok: false, status, body: { error: code } });
      await h.api.createRunFromGoal();
      expect(h.app.newRun.message.code, code).toBe(code);
      expect(h.app.newRun.message.text, code).toContain(text);
      expect(h.location.hash, code).toBe("#/new");
      if (code === "RUN_SUBMISSION_CONFLICT") expect(h.app.newRun.submissionId).not.toBe(SUB);
      else expect(h.app.newRun.submissionId, code).toBe(SUB);
    }
    // A lost response may have created the run: the retry reuses the same id.
    const h = harness();
    openForm(h);
    h.enqueue({ ok: false, status: 0, body: null });
    await h.api.createRunFromGoal();
    expect(h.app.newRun.message.text).toContain("never creates a second run");
    h.enqueue(created({ created: false }));
    await h.api.createRunFromGoal();
    expect(JSON.parse(h.posts()[1]!.options?.body).submission_id).toBe(SUB);
    expect(h.location.hash).toBe("#/run/exec_000000000001");
  });

  it("renders only a known refusal category, never raw response detail", async () => {
    const h = harness();
    openForm(h);
    const secret = "/Users/private/secret sk-test-secret\n at private(stack:1)";
    h.enqueue({ ok: false, status: 500, body: { error: "run_create_failed", message: secret, stack: secret } });
    await h.api.createRunFromGoal();
    const markup = h.api.viewNewRun();
    expect(markup).toContain("run_create_failed");
    for (const value of ["/Users/private", "sk-test-secret", "private(stack"]) expect(markup).not.toContain(value);
  });

  it("says so when the run was created but its runtime did not start, with the project-bound command", async () => {
    const h = harness();
    openForm(h);
    h.enqueue(created({ runner: "not_started", project: "beta", projectParam: "beta" }));
    await h.api.createRunFromGoal();
    expect(h.toasts[0]).toContain("Run created, but it could not be started");
    expect(h.toasts[0]).toContain("aegis run run_1 --project beta");
    expect(h.location.hash).toBe("#/run/exec_000000000001");
  });

  it("omits --project only when the server follows the active project, and never renders an unsafe command", async () => {
    const active = harness();
    openForm(active);
    active.enqueue(created({ runner: "not_started", projectParam: null }));
    await active.api.createRunFromGoal();
    expect(active.toasts[0]).toMatch(/aegis run run_1$/);

    for (const over of [{ projectParam: "../evil" }, { projectParam: "beta; rm -rf /" }, { runId: "run_1; rm -rf /" }, { runId: 7 }]) {
      const h = harness();
      openForm(h);
      h.enqueue(created({ runner: "not_started", ...over }));
      await h.api.createRunFromGoal();
      expect(h.toasts.join(" "), JSON.stringify(over)).not.toMatch(/rm -rf|\.\.\/evil|aegis run/);
    }
  });

  it("an already-running retry opens the run normally", async () => {
    const h = harness();
    openForm(h);
    h.enqueue({ ...created({ created: false, runner: "already_started" }), status: 200 });
    await h.api.createRunFromGoal();
    expect(h.toasts).toEqual(["Run created. Aegis is clarifying the objective."]);
    expect(h.location.hash).toBe("#/run/exec_000000000001");
  });

  it("says the run exists, with its recovery command, when it has no execution to open", async () => {
    const h = harness();
    openForm(h);
    h.enqueue(created({ executionId: null, runner: "not_started", projectParam: "beta" }));
    await h.api.createRunFromGoal();
    expect(h.location.hash).toBe("#/new");
    expect(h.app.newRun.message.text).toContain("The run was created");
    expect(h.app.newRun.message.text).toContain("aegis run run_1 --project beta");
    expect(h.api.viewNewRun()).not.toContain("was not created");
  });

  it("never renders an unknown server error string", async () => {
    const leaks = [
      "/Users/private/secret", "C:\\Users\\private\\secret", "sk-test-secret", "Bearer abc123",
      "ANTHROPIC_API_KEY=sentinel", "The upstream provider said the model is overloaded",
      "Error: boom\n    at createRun (/src/run-store.ts:1:1)", "RunGoalError",
    ];
    for (const leak of leaks) {
      for (const status of [400, 409, 500]) {
        const h = harness();
        openForm(h);
        h.enqueue({ ok: false, status, body: { error: leak, message: leak } });
        await h.api.createRunFromGoal();
        const markup = h.api.viewNewRun();
        expect(h.app.newRun.message.code, leak).toBeNull();
        expect(markup, leak).not.toContain(leak);
        for (const fragment of ["/Users/private", "private\\secret", "sk-test", "Bearer", "ANTHROPIC_API_KEY", "provider", "createRun", "RunGoalError"]) {
          expect(markup, `${leak} → ${fragment}`).not.toContain(fragment);
        }
        expect(markup).toContain("server error");
      }
    }
  });

  it("makes an edited goal a new submission", () => {
    const h = harness();
    openForm(h);
    for (const fn of h.listeners.input ?? []) fn({ target: { id: "new-run-goal", value: "build a todo api with auth" } });
    expect(h.app.newRun.goal).toBe("build a todo api with auth");
    expect(h.app.newRun.submissionId).toMatch(/^[0-9a-f]{32}$/);
    expect(h.app.newRun.submissionId).not.toBe(SUB);
  });

  it("ignores a response that arrives after the project changed", async () => {
    const h = harness();
    openForm(h);
    h.enqueue(created());
    const pending = h.api.createRunFromGoal();
    h.app.projectEpoch++;
    await pending;
    expect(h.location.hash).toBe("#/new");
    expect(h.toasts).toEqual([]);
  });

  it("allows exactly the goal-only create route, not the broad run API", () => {
    const h = harness();
    expect(h.api.mutationAllowed("/api/runs")).toBe(true);
    for (const route of ["/api/run", "/api/runs/run-1", "/api/run/run-1/spec-confirm", "/api/runs/"]) {
      expect(h.api.mutationAllowed(route), route).toBe(false);
    }
  });
});
