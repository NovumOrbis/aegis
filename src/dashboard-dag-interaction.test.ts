/**
 * WP-2 — interactive dependency graph and task detail (frontend semantics).
 *
 * Like final-product-experience.test.ts, these lift the REAL shipped functions
 * out of `bin/dashboard.html` and execute them, so what is asserted is what the
 * browser runs. The graph is a read-only projection of the canonical, run-scoped
 * PlanGraph: it selects (through the page's one `data-task` delegation) and
 * never authorises, edits or writes.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";

const HTML = readFileSync(new URL("../bin/dashboard.html", import.meta.url), "utf8");

function fnSource(name: string): string {
  const start = HTML.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found in dashboard.html`);
  const end = HTML.indexOf("\n}\n", start);
  if (end < 0) throw new Error(`could not find the end of ${name}`);
  return HTML.slice(start, end + 2);
}
/** A top-level `const NAME = …;` declaration (possibly multi-line, ends at the first `;\n`). */
function constSource(name: string): string {
  const at = HTML.indexOf(`\nconst ${name} =`);
  if (at < 0) throw new Error(`const ${name} not found in dashboard.html`);
  const start = at + 1;
  return HTML.slice(start, HTML.indexOf(";\n", start) + 1);
}
/** A one-line `function NAME(){ … }`. */
function lineFnSource(name: string): string {
  const start = HTML.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found in dashboard.html`);
  return HTML.slice(start, HTML.indexOf("\n", start));
}
/** `function tierOf` closes on its own last line, not on a bare `}` line. */
function tierOfSource(): string {
  const start = HTML.indexOf("function tierOf(");
  const marker = "return ''; }";
  return HTML.slice(start, HTML.indexOf(marker, start) + marker.length);
}

// ── canonical PlanGraph fixture: n1 → (n2 ∥ n3) → n4, plus a not-started n5 after n4 ──
const PLAN = {
  executionId: "exec-1",
  graph: {
    nodes: [
      { id: "n1", name: "Survey", type: "research", config: { riskLevel: "L1", estimatedTokens: 9000 } },
      { id: "n2", name: "Quarantine", type: "implement", config: { riskLevel: "L2" } },
      { id: "n3", name: "Pin image", type: "implement", config: { riskLevel: "L2" } },
      { id: "n4", name: "Report", type: "test", config: { riskLevel: "L1" } },
      { id: "n5", name: "Publish", type: "deliver", config: { riskLevel: "L1" } },
    ],
    edges: [
      { from: "n1", to: "n2", kind: "depends_on" },
      { from: "n1", to: "n3", kind: "depends_on" },
      { from: "n2", to: "n4", kind: "depends_on" },
      { from: "n3", to: "n4", kind: "depends_on" },
      { from: "n4", to: "n5", kind: "depends_on" },
    ],
  },
};
const pass = (layer: string) => ({ layer, passed: true, verificationState: layer === "llm_judge" ? "VERIFIED" : undefined });
const RUN_NODES: Record<string, Record<string, unknown>> = {
  n1: { nodeId: "n1", status: "COMPLETED", model: "claude-sonnet-5",
        audit: { static: pass("static"), llm_judge: pass("llm_judge"), consistency: pass("consistency") } },
  n2: { nodeId: "n2", status: "COMPLETED", model: "claude-sonnet-5",
        audit: { static: pass("static"), llm_judge: { layer: "llm_judge", passed: null, verificationState: "UNVERIFIED", reasonCode: "reviewer_credential_absent" } } },
  n3: { nodeId: "n3", status: "FAILED", error: "image digest lookup timed out" },
  n4: { nodeId: "n4", status: "BLOCKED" },
  // n5 has no runtime node: planned, never started — it must still be drawn.
};

interface DagHarness {
  app: Record<string, unknown>;
  planTasks: (b: unknown) => Array<{ id: string; depends_on: string[] }>;
  dagLayout: (nodes: unknown[]) => { pos: Record<string, { x: number; y: number }>; edges: Array<{ from: string; to: string }>; width: number; height: number };
  dagMarkup: (nodes: unknown[], runNodes: unknown, selected: string | null) => { width: number; height: number; svg: string };
}
function dagHarness(): DagHarness {
  const src = [
    "const app = { run:null, runId:null, plan:null, planFor:null, selected:null, governance:null };",
    constSource("esc"),
    constSource("st"),
    tierOfSource(),
    constSource("LAYERS"),
    fnSource("evidenceOf"),
    fnSource("taskState"),
    fnSource("planTasks"),
    constSource("DAG_W"),
    constSource("DAG_TONE"),
    constSource("dagCardId"),
    constSource("TASK_DETAIL_ID"),
    fnSource("dagLayout"),
    fnSource("dagMarkup"),
    "return { app, planTasks, dagLayout, dagMarkup };",
  ].join("\n");
  return new Function(src)() as DagHarness;
}

/** Parse the markup with a real DOM-free reading: attributes per card and per edge. */
function cards(svg: string) {
  return [...svg.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map((m) => {
    const attrs = Object.fromEntries([...(m[1] ?? "").matchAll(/([\w-]+)="([^"]*)"/g)].map((a) => [a[1], a[2]]));
    return { attrs: attrs as Record<string, string>, inner: m[2] ?? "" };
  });
}
function edges(svg: string) {
  return [...svg.matchAll(/<path class="([^"]*)" data-from="([^"]*)" data-to="([^"]*)"/g)]
    .map((m) => ({ cls: (m[1] ?? "").split(" "), from: m[2] ?? "", to: m[3] ?? "" }));
}

describe("WP-2 DAG — canonical PlanGraph projection", () => {
  const h = dagHarness();
  const nodes = h.planTasks(PLAN);

  it("reads every planned node and every depends_on edge, in the right direction", () => {
    expect(nodes.map((n) => n.id)).toEqual(["n1", "n2", "n3", "n4", "n5"]);
    const m = h.dagMarkup(nodes, RUN_NODES, null);
    expect(cards(m.svg)).toHaveLength(5);
    expect(edges(m.svg).map((e) => `${e.from}→${e.to}`).sort())
      .toEqual(["n1→n2", "n1→n3", "n2→n4", "n3→n4", "n4→n5"]);
  });

  it("puts parallel siblings in one column and dependants to the right of what they wait on", () => {
    const L = h.dagLayout(nodes);
    const P = (id: string) => L.pos[id]!;
    expect(P("n2").x).toBe(P("n3").x);                 // n2 ∥ n3
    expect(P("n2").y).not.toBe(P("n3").y);
    expect(P("n1").x).toBeLessThan(P("n2").x);
    expect(P("n4").x).toBeGreaterThan(P("n3").x);
    expect(P("n5").x).toBeGreaterThan(P("n4").x);
    for (const p of Object.values(L.pos)) {                // the svg is large enough for every card
      expect(p.x + 210).toBeLessThanOrEqual(L.width);
      expect(p.y + 84).toBeLessThanOrEqual(L.height);
    }
  });

  it("keeps a never-started task visible as Planned rather than dropping it", () => {
    const n5 = cards(h.dagMarkup(nodes, RUN_NODES, null).svg).find((c) => c.attrs["data-task"] === "n5")!;
    expect(n5).toBeDefined();
    expect(n5.inner).toContain("Planned");
    expect(n5.inner).toContain("g-plan");
  });

  it("does not recurse forever on a malformed cyclic graph", () => {
    const cyclic = [{ id: "a", depends_on: ["b"] }, { id: "b", depends_on: ["a"] }];
    expect(() => h.dagLayout(cyclic)).not.toThrow();
  });
});

describe("WP-2 DAG — interactive cards", () => {
  const h = dagHarness();
  const nodes = h.planTasks(PLAN);

  it("renders each task as a focusable button wired to the page's data-task delegation", () => {
    for (const c of cards(h.dagMarkup(nodes, RUN_NODES, null).svg)) {
      expect(c.attrs.type).toBe("button");
      expect(c.attrs["data-task"]).toMatch(/^n\d$/);
      expect(c.attrs.id).toBe(`dag-n-${c.attrs["data-task"]}`);
      // not a toggle: an unselected card carries no pressed/current/controls state
      for (const a of ["aria-pressed", "aria-current", "aria-controls"]) expect(c.attrs[a]).toBeUndefined();
      expect(c.attrs["aria-label"]).toContain(" — ");
    }
    // The page's single click delegation routes [data-task] to selectTask, and
    // a <button> activates on Enter/Space natively — no extra key handler.
    const delegation = HTML.slice(HTML.indexOf("const task = hit('[data-task]');"));
    expect(delegation.startsWith("const task = hit('[data-task]');\n  if(task){ selectTask(task.dataset.task); return; }")).toBe(true);
  });

  it("states each task's real status in words and as a tone, from taskState()", () => {
    const byId = Object.fromEntries(cards(h.dagMarkup(nodes, RUN_NODES, null).svg).map((c) => [c.attrs["data-task"], c]));
    expect(byId.n1.inner).toContain("Done · response verified");
    expect(byId.n1.attrs["data-tone"]).toBe("ok");
    expect(byId.n2.inner).toContain("verification incomplete");   // UNVERIFIED stays unverified
    expect(byId.n2.attrs["data-tone"]).toBe("unk");
    expect(byId.n3.inner).toContain("Failed");
    expect(byId.n3.attrs["data-tone"]).toBe("bad");
    expect(byId.n4.inner).toContain("Blocked");
    expect(byId.n4.attrs["data-tone"]).toBe("bad");
    expect(byId.n5.attrs["data-tone"]).toBe("none");
  });

  it("marks the selected card and lights only its direct links (in: solid, out: dashed)", () => {
    const m = h.dagMarkup(nodes, RUN_NODES, "n2");
    const sel = cards(m.svg).filter((c) => (c.attrs.class ?? "").includes("selected"));
    expect(sel.map((c) => c.attrs["data-task"])).toEqual(["n2"]);
    expect(sel[0]!.attrs["aria-current"]).toBe("true");
    expect(sel[0]!.attrs["aria-controls"]).toBe("task-detail");     // the task detail's own id
    expect(sel[0]!.attrs["aria-pressed"]).toBeUndefined();
    const on = edges(m.svg).filter((e) => e.cls.includes("on"));
    expect(on.map((e) => `${e.from}→${e.to}:${e.cls.includes("up") ? "up" : "down"}`).sort())
      .toEqual(["n1→n2:up", "n2→n4:down"]);
    expect(edges(h.dagMarkup(nodes, RUN_NODES, null).svg).some((e) => e.cls.includes("on"))).toBe(false);
  });

  it("escapes task names and ids", () => {
    const evil = h.planTasks({ graph: { nodes: [{ id: "x\"><img>", name: "<script>alert(1)</script>" }], edges: [] } });
    const svg = h.dagMarkup(evil, {}, null).svg;
    expect(svg).not.toContain("<script>");
    expect(svg).not.toContain("<img>");
  });

  it("adds no authority: no governance, mutation or editing hooks in the graph", () => {
    const svg = h.dagMarkup(nodes, RUN_NODES, "n2").svg;
    for (const hook of ["data-act", "data-human", "data-op", "contenteditable", "draggable"]) expect(svg).not.toContain(hook);
    for (const fn of ["dagLayout", "dagMarkup", "drawDag", "recordedOutputSection", "taskActionsSection", "issueRow",
      "plannedActionsSection", "closeTaskDetail", "captureDag", "restoreDag", "syncDagOverflow", "dagOverflow"]) {
      expect(fnSource(fn)).not.toMatch(/postMutation|deleteMutation|jsonRequest|method\s*:/);
    }
  });
});

describe("WP-2 DAG — drawing guards", () => {
  it("never draws one run's plan into another run's page, and says when the plan is still loading", () => {
    const src = fnSource("drawDag");
    expect(src).toMatch(/const runId = app\.runId;[\s\S]*await loadRunPlan\(\);[\s\S]*if\(app\.runId!==runId/);
    expect(src).toContain("app.planState==='loading'");
  });

  it("captures the graph before the whole-shell re-render and restores it after drawing", () => {
    const render = fnSource("render");
    expect(render).toContain("captureDag(root.querySelector('#dagwrap'), focusKey);");
    expect(render.indexOf("captureDag(")).toBeLessThan(render.indexOf("root.innerHTML = shell()"));
    expect(fnSource("drawDag")).toContain("restoreDag(wrap, runId);");
    // behaviour of captureDag/restoreDag: see "WP3-B N3" below
  });
});

// ── node output stream lifecycle ─────────────────────────────────────────────
class FakeES {
  static all: FakeES[] = [];
  closed = false;
  onmessage: ((m: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) { FakeES.all.push(this); }
  close() { this.closed = true; }
  emit(d: unknown) { this.onmessage?.({ data: JSON.stringify(d) }); }
}
interface OutputHarness {
  app: Record<string, unknown>;
  selectTask: (id: string) => void;
  handlePatch: (id: string, node: Record<string, unknown>) => void;
  disconnectOutput: () => void;
  open: () => FakeES | null;
}
function outputHarness(nodes: Record<string, unknown>): OutputHarness {
  FakeES.all = [];
  const src = [
    "const app = { mode:'canvas', runId:'exec-1', run:{ nodes }, selected:null, ctxOpen:false, output:'', outputFor:null };",
    "let outES = null; const render = () => {}; const scheduleRender = () => {};",
    "let dagFocus = null; const detailIsSheet = () => false;   // side-panel layout; the sheet case is tested separately",
    constSource("OUTPUT_ERROR_PREFIX"),
    constSource("outputModeFor"),
    // connectOutput scopes its URL to the selected project.
    fnSource("projParam"),
    fnSource("withProject"),
    fnSource("connectOutput"),
    lineFnSource("closeOutputStream"),
    fnSource("disconnectOutput"),
    fnSource("syncOutputFor"),
    fnSource("selectTask"),
    // the exact patch-branch lines of handleRunMessage
    "function handlePatch(id, node){ app.run.nodes[id] = Object.assign({}, app.run.nodes[id]||{}, node);",
    "  if(id && id===app.outputFor && app.outputMode==='live' && app.run.nodes[id].status!=='RUNNING') syncOutputFor(id); }",
    "return { app, selectTask, handlePatch, disconnectOutput, open: () => outES };",
  ].join("\n");
  return new Function("nodes", "EventSource", src)(nodes, FakeES) as OutputHarness;
}

describe("WP-2 task output — recorded excerpt and stream lifecycle", () => {
  it("handleRunMessage's patch branch is the code the harness exercises", () => {
    expect(fnSource("handleRunMessage")).toContain(
      "if(id && id===app.outputFor && app.outputMode==='live' && app.run.nodes[id].status!=='RUNNING') syncOutputFor(id);");
  });

  it("replays a completed task's recorded output once, then closes the stream", () => {
    const h = outputHarness({ n1: { nodeId: "n1", status: "COMPLETED" } });
    h.selectTask("n1");
    const es = FakeES.all[0]!;
    expect(es.url).toBe("/api/node/n1/output?exec=exec-1");
    es.emit({ type: "node-output", nodeId: "n1", chunk: "Grouped 412 failures." });
    expect(h.app.output).toBe("Grouped 412 failures.");
    expect(es.closed).toBe(false);
    es.emit({ type: "node-status", nodeId: "n1", status: "COMPLETED" });
    expect(es.closed).toBe(true);
    expect(h.open()).toBeNull();
    expect(h.app.outputDone).toBe(true);
    expect(h.app.output).toBe("Grouped 412 failures.");     // the excerpt stays readable
  });

  it("never shows NODE_FAILED error text as task output, and opens no stream for failed, blocked or planned tasks", () => {
    const h = outputHarness({ n1: { nodeId: "n1", status: "COMPLETED" }, n3: { nodeId: "n3", status: "FAILED" }, n4: { nodeId: "n4", status: "BLOCKED" } });
    h.selectTask("n1");
    FakeES.all[0]!.emit({ type: "node-output", chunk: "[error] boom" });
    expect(h.app.output).toBe("");
    for (const id of ["n3", "n4", "n5"]) {
      h.selectTask(id);
      expect(h.open()).toBeNull();
      expect(h.app.outputFor).toBeNull();
    }
    expect(FakeES.all).toHaveLength(1);
    expect(FakeES.all[0]!.closed).toBe(true);                 // switching task closed the old stream
  });

  it("keeps a running task's stream live, and on completion swaps it for one complete replay", () => {
    const h = outputHarness({ n2: { nodeId: "n2", status: "RUNNING" } });
    h.selectTask("n2");
    const live = FakeES.all[0]!;
    live.emit({ type: "node-status", status: "RUNNING" });
    expect(live.closed).toBe(false);
    live.emit({ type: "node-output", chunk: "partial " });
    h.handlePatch("n2", { status: "COMPLETED" });
    expect(live.closed).toBe(true);
    expect(FakeES.all).toHaveLength(2);
    const replay = FakeES.all[1]!;
    expect(h.app.output).toBe("");                           // re-read from the log, not appended twice
    replay.emit({ type: "node-output", chunk: "full recorded excerpt" });
    replay.emit({ type: "node-status", status: "COMPLETED" });
    expect(replay.closed).toBe(true);
    expect(h.app.output).toBe("full recorded excerpt");
    live.emit({ type: "node-output", chunk: "late" });       // a replaced stream cannot write
    expect(h.app.output).toBe("full recorded excerpt");
  });

  it("says the output is unavailable — not absent — when the server cannot read it", () => {
    const h = outputHarness({ n1: { nodeId: "n1", status: "COMPLETED" }, n2: { nodeId: "n2", status: "COMPLETED" } });
    h.selectTask("n1");
    FakeES.all[0]!.emit({ type: "node-status", nodeId: "n1", status: "UNKNOWN" });
    expect(h.app.outputDone).toBe(true);
    expect(h.app.outputUnavailable).toBe(true);
    h.selectTask("n2");
    expect(h.app.outputUnavailable).toBe(false);             // reset for the next task
    FakeES.all[1]!.onerror?.();
    expect(h.app.outputUnavailable).toBe(true);
    expect(FakeES.all[1]!.closed).toBe(true);
  });

  it("closes a running task's stream when it fails, without a replay", () => {
    const h = outputHarness({ n2: { nodeId: "n2", status: "RUNNING" } });
    h.selectTask("n2");
    h.handlePatch("n2", { status: "FAILED" });
    expect(FakeES.all[0]!.closed).toBe(true);
    expect(FakeES.all).toHaveLength(1);
  });

  it("labels the recorded output as a possibly truncated excerpt, never as complete", () => {
    const src = [
      "const app = { outputFor:'n1', output:'abc', outputDone:true };",
      constSource("esc"),
      fnSource("recordedOutputSection"),
      "return { app, recordedOutputSection };",
    ].join("\n");
    const h = new Function(src)() as { app: Record<string, unknown>; recordedOutputSection: (n: unknown) => string };
    const html = h.recordedOutputSection({ nodeId: "n1" });
    expect(html).toContain("Recorded output");
    expect(html).toContain("abc");
    expect(html).toMatch(/may be truncated/);
    expect(html).not.toMatch(/full output|complete output/i);
    h.app.output = "";
    expect(h.recordedOutputSection({ nodeId: "n1" })).toContain("No output text was recorded");
    h.app.outputUnavailable = true;
    const unavailable = h.recordedOutputSection({ nodeId: "n1" });
    expect(unavailable).toContain("could not read the recorded output");
    expect(unavailable).not.toContain("No output text was recorded");
    h.app.outputUnavailable = false;
    h.app.outputDone = false;
    expect(h.recordedOutputSection({ nodeId: "n1" })).toContain("Loading the recorded output");
  });
});

describe("WP-2 reviewer issues — current and historical shapes", () => {
  const src = [constSource("esc"), fnSource("issueRow"), "return issueRow;"].join("\n");
  const issueRow = new Function(src)() as (is: unknown) => string;

  it("renders the Judge contract's description and suggestion", () => {
    const html = issueRow({ severity: "major", category: "correctness", description: "Fork PRs bypass the quarantine.", suggestion: "Filter the fork workflow too." });
    expect(html).toContain("Fork PRs bypass the quarantine.");
    expect(html).toContain("Suggested: Filter the fork workflow too.");
    expect(html).toContain("correctness");
    expect(html).not.toContain("{&quot;");
  });

  it("still renders historical `detail` issues", () => {
    expect(issueRow({ severity: "high", detail: "Lower tier applied to the whole volume." }))
      .toContain("Lower tier applied to the whole volume.");
  });

  it("never dumps an issue's raw JSON", () => {
    const html = issueRow({ severity: "minor", unexpected: { nested: true } });
    expect(html).toContain("without a description");
    expect(html).not.toMatch(/nested|\{&quot;|\{"/);
    expect(issueRow(null)).toContain("without a description");
  });

  it("evidenceBlock delegates issue rendering to issueRow (through verdictDetail)", () => {
    expect(fnSource("verdictDetail")).toContain("lr.issues.map(issueRow)");
    expect(fnSource("evidenceBlock")).toContain("verdictDetail(lr)");
  });
});

// ── WP3-A: truthful task duration ────────────────────────────────────────────
describe("WP3-A task duration — only from recorded timestamps", () => {
  const fmtDurSrc = HTML.slice(HTML.indexOf("function fmtDur("), HTML.indexOf("function fmtAgo("));
  const taskDuration = new Function(
    [fmtDurSrc, fnSource("taskDuration"), "return taskDuration;"].join("\n"),
  )() as (n: unknown, now: number) => { label: string; value: string };
  const T0 = Date.parse("2026-10-12T10:00:00Z");
  const iso = (ms: number) => new Date(ms).toISOString();

  it("a running task says how long it has been running, not how long it took", () => {
    expect(taskDuration({ status: "RUNNING", startedAt: iso(T0) }, T0 + 95_000)).toEqual({ label: "Running for", value: "1m 35s" });
    expect(taskDuration({ status: "RUNNING", startedAt: null }, T0)).toEqual({ label: "Running for", value: "start not recorded" });
  });

  it("a completed task is measured from its start to its recorded completion", () => {
    const n = { status: "COMPLETED", startedAt: iso(T0), completedAt: iso(T0 + 64_000) };
    expect(taskDuration(n, T0 + 9_999_999)).toEqual({ label: "Took", value: "1m 04s" });
    expect(taskDuration({ ...n, completedAt: iso(T0 + 200) }, T0).value).toBe("under 1s");
  });

  it("a completed task with a missing or impossible timestamp says the duration was not recorded", () => {
    expect(taskDuration({ status: "COMPLETED", startedAt: iso(T0), completedAt: null }, T0 + 60_000).value).toBe("not recorded");
    expect(taskDuration({ status: "COMPLETED", startedAt: null, completedAt: iso(T0) }, T0).value).toBe("not recorded");
    expect(taskDuration({ status: "COMPLETED", startedAt: iso(T0), completedAt: iso(T0 - 1_000) }, T0).value).toBe("not recorded");
    expect(taskDuration({ status: "COMPLETED", startedAt: "garbage", completedAt: iso(T0) }, T0).value).toBe("not recorded");
  });

  it("a failed or timed-out task never measures to 'now', so its duration cannot grow after it stopped", () => {
    for (const status of ["FAILED", "TIMED_OUT"]) {
      const n = { status, startedAt: iso(T0), completedAt: null };
      const soon = taskDuration(n, T0 + 60_000), later = taskDuration(n, T0 + 3 * 3_600_000);
      expect(soon).toEqual({ label: "Duration", value: "not recorded" });
      expect(later).toEqual(soon);
    }
  });

  it("blocked and pending tasks show no running time", () => {
    expect(taskDuration({ status: "BLOCKED", startedAt: null }, T0)).toEqual({ label: "Duration", value: "did not run" });
    expect(taskDuration({ status: "PENDING", startedAt: null }, T0)).toEqual({ label: "Duration", value: "not started" });
  });

  it("the task detail renders taskDuration, not a clock measured to now", () => {
    const panel = fnSource("ctxPanel");
    expect(panel).toContain("const dur = taskDuration(n, Date.now());");
    expect(panel).not.toMatch(/completedAt\?new Date\(n\.completedAt\):new Date\(\)/);
  });
});

// ── WP3-A: a recorded review failure is never shown as "not owed" ─────────────
interface EvidenceHarness {
  app: Record<string, unknown>;
  evidenceOf: (n: unknown, v?: unknown) => {
    rows: Array<{ key: string; state: string; conflict: boolean; reasonCode: string | null }>;
    failedN: number; conflictN: number; standing: string;
  };
  taskState: (n: unknown, v?: unknown) => { g: string; w: string };
  evidenceBlock: (n: unknown, v?: unknown) => string;
}
function evidenceHarness(): EvidenceHarness {
  const src = [
    "const app = { run:null, governance:null };",
    constSource("esc"),
    constSource("LAYERS"),
    fnSource("evidenceOf"),
    constSource("STANDING_TEXT"),
    constSource("REASON_TEXT"),
    constSource("SEAL_WORD"),
    fnSource("taskState"),
    fnSource("evSeg"),
    fnSource("provLine"),
    fnSource("issueRow"),
    fnSource("verdictDetail"),
    // F5 A0: evidenceBlock appends the recorded reviewer identity lines for llm_judge rows.
    HTML.slice(HTML.indexOf("// ═══ F5 A0 — MODEL IDENTITY"), HTML.indexOf("/** Where a layer result came from, so a verdict is always attributable. */")),
    fnSource("evidenceBlock"),
    "return { app, evidenceOf, taskState, evidenceBlock };",
  ].join("\n");
  return new Function(src)() as EvidenceHarness;
}

describe("WP3-A review evidence — recorded verdict versus authority classification", () => {
  const h = evidenceHarness();
  const staticPass = { layer: "static", passed: true };
  const done = (llm_judge?: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    ({ nodeId: "n2", status: "COMPLETED", audit: { static: staticPass, ...(llm_judge ? { llm_judge } : {}), ...extra } });
  const judge = (e: unknown) => h.evidenceOf(e).rows.find((r) => r.key === "llm_judge")!;

  it("VERIFIED / verified_pass stays a pass", () => {
    const n = done({ layer: "llm_judge", passed: true, verificationState: "VERIFIED", reasonCode: "verified_pass" });
    expect(judge(n)).toMatchObject({ state: "pass", conflict: false });
    expect(h.evidenceOf(n).failedN).toBe(0);
    expect(h.evidenceBlock(n)).not.toContain("inconsistent");
  });

  it("UNVERIFIED / verified_fail is a consistent rejection", () => {
    const n = done({ layer: "llm_judge", passed: false, verificationState: "UNVERIFIED", reasonCode: "verified_fail" });
    expect(judge(n)).toMatchObject({ state: "fail", conflict: false });
    expect(h.evidenceOf(n).standing).toBe("rejected");
    expect(h.taskState(n).w).toBe("Rejected in review");
    const html = h.evidenceBlock(n);
    expect(html).toContain("AUDIT_FAIL · llm_judge · UNVERIFIED · verified_fail");
    expect(html).not.toContain("inconsistent");
  });

  it("a legitimate policy SKIPPED stays 'not owed' and is never shown as a failure", () => {
    const n = done({ layer: "llm_judge", passed: null, verificationState: "SKIPPED", reasonCode: "policy_layer2_not_required" });
    expect(judge(n)).toMatchObject({ state: "waived", conflict: false });
    expect(h.evidenceOf(n)).toMatchObject({ failedN: 0, conflictN: 0, standing: "waived" });
    expect(h.taskState(n).w).toBe("Done · review not owed");
    const html = h.evidenceBlock(n);
    expect(html).toContain("not owed");
    expect(html).toContain("AUDIT_SKIPPED · llm_judge · SKIPPED · policy_layer2_not_required");
    expect(html).not.toMatch(/rejected|inconsistent/);
  });

  it("a static precondition SKIPPED keeps its meaning; the static failure is what rejects", () => {
    const n = { nodeId: "n2", status: "COMPLETED", audit: {
      static: { layer: "static", passed: false },
      llm_judge: { layer: "llm_judge", passed: null, verificationState: "SKIPPED", reasonCode: "precondition_failed_static" } } };
    expect(judge(n)).toMatchObject({ state: "waived", conflict: false });
    expect(h.evidenceOf(n)).toMatchObject({ failedN: 1, conflictN: 0, standing: "rejected" });
  });

  it("a recorded AUDIT_FAIL that the authority classifies SKIPPED is shown as a recorded failure with an inconsistent classification", () => {
    const lr = { layer: "llm_judge", passed: false, verificationState: "SKIPPED", reasonCode: "policy_layer2_not_required",
      reason: "Independent reviewer rejected the output.", issues: [{ severity: "high", detail: "Lower tier applied to the whole volume." }] };
    const n = done(lr);
    const before = JSON.stringify(n);
    expect(judge(n)).toMatchObject({ state: "fail", conflict: true, reasonCode: "policy_layer2_not_required" });
    expect(h.evidenceOf(n)).toMatchObject({ failedN: 1, conflictN: 1, standing: "conflict" });
    expect(h.taskState(n)).toEqual({ g: "g-bad", w: "Rejected in review · record inconsistent" });
    const html = h.evidenceBlock(n);
    expect(html).toContain("Review failure recorded — verification classification is inconsistent");
    expect(html).toContain("rejected · inconsistent");
    // the actual provenance and the authority's own reason code are kept, verbatim
    expect(html).toContain("AUDIT_FAIL · llm_judge · SKIPPED · policy_layer2_not_required");
    expect(html).toContain("Lower tier applied to the whole volume.");
    // WP-1A (F10): the layer is labelled "Model review" (independence not established).
    expect(html.indexOf("Model review</span>")).toBeGreaterThan(-1);
    const judgeRow = html.slice(html.indexOf("Model review</span>"), html.indexOf("Cross-task consistency</span>"));
    expect(judgeRow).not.toMatch(/chip waive|chip ok|so none was owed/);    // never "not owed", never "passed"
    // the UI restates nothing: the projected record is untouched
    expect(JSON.stringify(n)).toBe(before);
  });

  it("a recorded failure with no authority fields (legacy) is a rejection, not a conflict", () => {
    for (const extra of [{}, { verificationState: "UNKNOWN_LEGACY", reasonCode: "legacy_no_evidence" }]) {
      const n = done({ layer: "llm_judge", passed: false, ...extra });
      expect(judge(n)).toMatchObject({ state: "fail", conflict: false });
      expect(h.evidenceOf(n).standing).toBe("rejected");
    }
  });

  it("an unconcluded review is unavailable, never a pass; no evidence is never a pass", () => {
    const unv = done({ layer: "llm_judge", passed: null, verificationState: "UNVERIFIED", reasonCode: "reviewer_timeout" });
    expect(judge(unv)).toMatchObject({ state: "unverified", conflict: false });
    expect(h.evidenceBlock(unv)).toContain("not a verdict");
    const none = { nodeId: "n9", status: "COMPLETED", audit: {} };
    expect(h.evidenceOf(none).standing).toBe("none");
    expect(h.taskState(none).w).toBe("Done · nothing checked it");
    expect(h.evidenceBlock(none)).not.toContain(">passed<");
  });
});

// ── WP3-B: overflow discoverability (N1) ─────────────────────────────────────
describe("WP3-B N1 — the graph says when it continues beyond an edge", () => {
  const hintSrc = HTML.slice(HTML.indexOf("const dagHintText ="), HTML.indexOf("\n};\n", HTML.indexOf("const dagHintText =")) + 3);
  const src = [constSource("DAG_W"), fnSource("dagOverflow"), hintSrc, fnSource("syncDagOverflow"),
    "let dagXs = [];", "return { dagOverflow, dagHintText, syncDagOverflow, setXs: (x) => { dagXs = x; } };"].join("\n");
  type O = { left: number; right: number };
  interface Fake { attrs: Set<string>; toggleAttribute: (n: string, on: boolean) => void }
  const frame = (): Fake => { const attrs = new Set<string>(); return { attrs, toggleAttribute: (n, on) => { on ? attrs.add(n) : attrs.delete(n); } }; };
  const make = (doc: Record<string, unknown>) => new Function("document", src)({ getElementById: (id: string) => doc[id] ?? null }) as {
    dagOverflow: (xs: number[], left: number, width: number) => O; dagHintText: (o: O) => string;
    syncDagOverflow: () => void; setXs: (x: number[]) => void };
  // five columns at x = 20, 320, 620, 920, 1220 (DAG_W 210, gap 90) — the 'running' fixture's shape
  const XS = [20, 320, 620, 620, 920, 1220];

  it("counts the cards a viewport does not fully show, on each side", () => {
    const h = make({});
    expect(h.dagOverflow(XS, 0, 2000)).toEqual({ left: 0, right: 0 });          // everything fits
    expect(h.dagOverflow(XS, 0, 762)).toEqual({ left: 0, right: 4 });            // 1440 desktop, scrolled to start
    expect(h.dagOverflow(XS, 300, 762)).toEqual({ left: 1, right: 2 });          // middle
    expect(h.dagOverflow(XS, 708, 762)).toEqual({ left: 4, right: 0 });          // far right: the last column is whole; columns 1–3 (four cards) are not
  });

  it("words the count briefly and says nothing when the whole graph is visible", () => {
    const h = make({});
    expect(h.dagHintText({ left: 0, right: 0 })).toBe("");
    expect(h.dagHintText({ left: 0, right: 1 })).toBe("1 more task →");
    expect(h.dagHintText({ left: 0, right: 4 })).toBe("4 more tasks →");
    expect(h.dagHintText({ left: 2, right: 0 })).toBe("← 2 more tasks");
    expect(h.dagHintText({ left: 1, right: 2 })).toBe("← 1 more · 2 more →");
  });

  it("flips the edge cues as the real scroll position reaches each edge", () => {
    const wrap = { scrollLeft: 0, clientWidth: 762 }, fr = frame(), hint = { textContent: "" };
    const h = make({ dagwrap: wrap, "dag-frame": fr, "dag-hint": hint });
    h.setXs(XS);
    h.syncDagOverflow();
    expect([...fr.attrs]).toEqual(["data-more-right"]); expect(hint.textContent).toBe("4 more tasks →");
    wrap.scrollLeft = 300; h.syncDagOverflow();
    expect([...fr.attrs].sort()).toEqual(["data-more-left", "data-more-right"]); expect(hint.textContent).toBe("← 1 more · 2 more →");
    wrap.scrollLeft = 708; h.syncDagOverflow();
    expect([...fr.attrs]).toEqual(["data-more-left"]); expect(hint.textContent).toBe("← 4 more tasks");
    wrap.clientWidth = 2000; wrap.scrollLeft = 0; h.syncDagOverflow();
    expect([...fr.attrs]).toEqual([]); expect(hint.textContent).toBe("");
  });

  it("measures on scroll at most once per frame, with one observer for resizes — no per-render global listeners", () => {
    expect(fnSource("onDagScroll")).toContain("requestAnimationFrame");
    const draw = fnSource("drawDag");
    expect(draw).toContain("wrap.addEventListener('scroll', onDagScroll, { passive:true });");   // on the freshly drawn element only
    expect(draw).toContain("dagResize.disconnect(); dagResize.observe(wrap);");
    expect(draw).not.toMatch(/window\.addEventListener|document\.addEventListener/);
  });

  it("the cue is decoration only: it takes no pointer input and fades with the motion tokens", () => {
    const css = HTML.slice(HTML.indexOf(".dag-frame::before,.dag-frame::after{"), HTML.indexOf(".dag-hint{"));
    expect(css).toContain("pointer-events:none");
    expect(css).toContain("transition:opacity var(--m2) var(--ease)");
    // reduced motion collapses --m2, so the cue switches instantly
    expect(HTML).toMatch(/@media \(prefers-reduced-motion: reduce\)\{\s*:root\{ --m1:1ms; --m2:1ms;/);
  });
});

// ── WP3-B: scroll and focus belong to the run that was drawn (N3) ────────────
describe("WP3-B N3 — graph scroll and focus never cross runs", () => {
  interface El { dataset: Record<string, string>; scrollLeft: number; scrollTop: number }
  // `app` is what the page is about to show; captureDag runs before that re-render.
  const make = (ids: Record<string, { focus: (o?: unknown) => void }>, app = { route: { name: "run" }, sub: "deps", runId: "run-A" }) =>
    new Function("document", "app", [
    "let dagView = { runId:null, left:0, top:0 }; let dagFocus = null;",
    fnSource("captureDag"), fnSource("restoreDag"),
    "return { captureDag, restoreDag, state: () => ({ dagView, dagFocus }) };",
  ].join("\n"))({ getElementById: (id: string) => ids[id] ?? null }, app) as {
    captureDag: (dw: El | null, focusKey: string | null) => void; restoreDag: (w: El, runId: string) => void;
    state: () => { dagView: { runId: string | null; left: number }; dagFocus: unknown } };
  const wrap = (run?: string, left = 0): El => ({ dataset: run ? { run } : {}, scrollLeft: left, scrollTop: 0 });
  const focusSpy = () => { const calls: unknown[] = []; return { calls, focus: (o?: unknown) => { calls.push(o); } }; };

  it("restores scroll and focus when the same run is redrawn (an SSE patch or a selection)", () => {
    const card = focusSpy(); const h = make({ "dag-n-n4": card });
    h.captureDag(wrap("run-A", 200), "dag-n-n4");
    const next = wrap(); h.restoreDag(next, "run-A");
    expect(next.scrollLeft).toBe(200);
    expect(next.dataset.run).toBe("run-A");
    expect(card.calls).toEqual([{ preventScroll: true }]);
    expect(h.state().dagFocus).toBeNull();
  });

  it("does not hand one run's scroll or focused card to another run's graph", () => {
    const card = focusSpy(); const h = make({ "dag-n-n4": card });   // run B also has an n4
    h.captureDag(wrap("run-A", 708), "dag-n-n4");
    const b = wrap(); h.restoreDag(b, "run-B");
    expect(b.scrollLeft).toBe(0);
    expect(card.calls).toEqual([]);
  });

  it("a focused card is not carried out of the graph: leaving the tab or the run captures no focus", () => {
    for (const app of [{ route: { name: "run" }, sub: "plan", runId: "run-A" },      // switched tab
                       { route: { name: "run" }, sub: "lead", runId: "run-B" },      // opened another run
                       { route: { name: "overview" }, sub: "deps", runId: "run-A" }]) {
      const card = focusSpy(); const h = make({ "dag-n-n4": card }, app);
      h.captureDag(wrap("run-A", 120), "dag-n-n4");
      expect(h.state().dagFocus).toBeNull();
      expect(h.state().dagView).toMatchObject({ runId: "run-A", left: 120 });     // the run's own position is kept for it
      h.restoreDag(wrap(), "run-A");                                              // a later visit to run A
      expect(card.calls).toEqual([]);
    }
  });

  it("an undrawn wrapper (plan still loading) never overwrites the captured position", () => {
    const h = make({});
    h.captureDag(wrap("run-A", 300), null);
    h.captureDag(wrap(undefined, 0), null);           // empty pre-draw wrapper
    expect(h.state().dagView).toMatchObject({ runId: "run-A", left: 300 });
  });

  it("when the focused card no longer exists, focus falls back to the graph's tab", () => {
    const tab = focusSpy(); const h = make({ "run-sub-deps": tab });
    h.captureDag(wrap("run-A"), "dag-n-gone");
    h.restoreDag(wrap(), "run-A");
    expect(tab.calls).toEqual([{ preventScroll: true }]);
  });
});

// ── WP3-B: focus returns to what opened the detail (N5) ─────────────────────
describe("WP3-B N5 — closing the task detail returns focus to its task", () => {
  const make = (sub: string, found: Record<string, { focus: (o?: unknown) => void }>, sheet = false) => {
    const log: string[] = [];
    const doc = {
      querySelector: (q: string) => found[q] ?? null,
      getElementById: (id: string) => found[`#${id}`] ?? null,
    };
    const h = new Function("document", "log", "sheet", [
      `const app = { route:{name:'run'}, runId:'run-A', sub:${JSON.stringify(sub)}, selected:'n2', ctxOpen:true, decisionOpen:false };`,
      "let dagFocus = null;",
      "const render = () => log.push('render'); const disconnectOutput = () => log.push('disconnect');",
      "const connectOutput = () => {}; const outputModeFor = () => null; const detailIsSheet = () => sheet;",
      constSource("dagCardId"), constSource("cssEsc"),
      fnSource("closeTaskDetail"), fnSource("selectTask"),
      "return { app, closeTaskDetail, selectTask, state: () => ({ dagFocus }) };",
    ].join("\n"))(doc, log, sheet) as {
      app: Record<string, unknown>; closeTaskDetail: () => void; selectTask: (id: string) => void; state: () => { dagFocus: unknown } };
    return { h, log };
  };
  const spy = () => { const calls: unknown[] = []; return { calls, focus: (o?: unknown) => { calls.push(o); } }; };

  it("on the graph, the card is focused once it is redrawn (not the element the re-render discarded)", () => {
    const { h, log } = make("deps", {});
    h.closeTaskDetail();
    expect(h.app).toMatchObject({ selected: null, ctxOpen: false });
    expect(log).toEqual(["disconnect", "render"]);
    expect(h.state().dagFocus).toEqual({ runId: "run-A", id: "dag-n-n2" });   // applied by restoreDag after drawing
  });

  it("in a task list, the task's row is focused; if it is gone, the current tab is", () => {
    const row = spy(), tab = spy();
    make("plan", { '.lead [data-task="n2"]': row, "#run-sub-plan": tab }).h.closeTaskDetail();
    expect(row.calls).toEqual([{ preventScroll: true }]); expect(tab.calls).toEqual([]);
    make("plan", { "#run-sub-plan": tab }).h.closeTaskDetail();
    expect(tab.calls).toEqual([{ preventScroll: true }]);
  });

  it("Back and Escape both close through closeTaskDetail", () => {
    expect(HTML).toContain("else if(a==='closectx') closeTaskDetail();");
    expect(HTML).toContain("if(e.key==='Escape' && app.selected){ closeTaskDetail(); return; }");
  });

  it("on a narrow screen the sheet takes focus (its Back button), and no card focus is replayed behind it", () => {
    const back = spy();
    const { h } = make("deps", { "#task-detail-back": back }, true);
    h.selectTask("n3");
    expect(h.app).toMatchObject({ selected: "n3", ctxOpen: true });
    expect(back.calls).toEqual([{ preventScroll: true }]);
    expect(h.state().dagFocus).toBeNull();
  });

  it("a closed sheet is hidden from Tab and assistive technology, and still slides out", () => {
    const narrow = HTML.slice(HTML.indexOf("@media(max-width:820px){"), HTML.indexOf(".ctx-back{display:none}"));
    expect(narrow).toContain("transform:translateX(100%);visibility:hidden;");
    expect(narrow).toContain("visibility 0s linear var(--f3)");
    expect(narrow).toContain(".ctx.on{transform:translateX(0);visibility:visible;");
  });

  it("every task-detail variant carries the id the selected card controls, and a focusable Back", () => {
    const panel = fnSource("ctxPanel");
    expect(panel.match(/id="\$\{TASK_DETAIL_ID\}"/g)).toHaveLength(3);
    expect(panel.match(/id="task-detail-back"/g)).toHaveLength(3);
  });
});

// ── WP3-B: planned tasks point to the run's existing approval (N2) ───────────
describe("WP3-B N2 — a planned task explains what happens next without adding a control", () => {
  const make = (mode: string, gated: boolean) => new Function([
    "const esc = " + constSource("esc").replace(/^const esc = /, "").replace(/;$/, "") + ";",
    `const leadMode = () => ${JSON.stringify(mode)}; const isGatedTask = () => ${gated};`,
    fnSource("plannedActionsSection"), "return plannedActionsSection;"].join("\n"))() as (id: string, s: unknown) => string;

  it("while the plan awaits approval it points to the plan approval; the only action navigates there", () => {
    const html = make("authorise", false)("n3", {});
    expect(html).toContain("starts only after the plan is approved");
    expect(html.match(/data-act="([^"]+)"/g)).toEqual(['data-act="openapproval"']);
    expect(make("authorise", true)("n3", {})).toContain("gated set");
  });

  it("outside approval it states that nothing here starts, approves or skips the task", () => {
    const html = make("supervise", false)("n5", {});
    expect(html).toContain("Nothing on this panel starts, approves or skips it.");
    expect(html).not.toContain("data-act");
  });

  it("'Open plan approval' only navigates: it closes the detail and shows the Overview", () => {
    const at = HTML.indexOf("else if(a==='openapproval'){");
    const handler = HTML.slice(at, HTML.indexOf("\n", HTML.indexOf("\n", at) + 1));
    expect(handler).toContain("app.sub = 'lead'");
    expect(handler).not.toMatch(/postMutation|requestApproval|approve/);
  });
});

// ── WP3-B: on a phone the run page scrolls as one page ───────────────────────
describe("WP3-B mobile — the graph is not squeezed below a fixed header", () => {
  const narrow = HTML.slice(HTML.indexOf("@media(max-width:820px){"), HTML.indexOf(".ctx-back{display:none}"));

  it("only at phone width: the main column scrolls and the run split takes its natural height", () => {
    expect(narrow).toContain(".main{overflow-y:auto}");
    expect(narrow).toContain(".split{flex:none;overflow:visible}");
    expect(narrow).toContain(".split>.lead{overflow:visible}");
    // the desktop shell is unchanged: a fixed header above an internally scrolling split
    expect(HTML).toContain(".main{min-width:0;display:flex;flex-direction:column;overflow:hidden}");
    expect(HTML).toContain(".split{flex:1;min-height:0;display:grid;");
  });

  it("a whole-shell re-render keeps the phone's page position", () => {
    const scrollers = constSource("SCROLLERS");
    expect(scrollers).toContain("'#main'");
    expect(scrollers).toContain("'.lead'");            // the desktop scroller is still restored
  });

  it("the graph header keeps one line on a phone; the caption below still explains the lines", () => {
    expect(narrow).toContain(".dag-sub{display:none}");
    expect(fnSource("depsView")).toContain("lines run from a task to the tasks that wait on it");
  });
});
