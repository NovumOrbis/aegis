/**
 * P1 regression: detail boot must preserve the authoritative execution
 * identity while loading the run-scoped plan.
 *
 * This lifts the shipped browser functions out of dashboard.html and runs
 * their real detail boot path in a small deterministic browser harness. It is
 * intentionally narrower than a D0 visual run: the assertion is on the same
 * app state and plan gate that render() consumes, with no source-only string
 * expectation and no latest-run fallback.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";

const HTML = readFileSync(new URL("../bin/dashboard.html", import.meta.url), "utf8");

/** Extract one shipped function while respecting nested braces and strings. */
function fnSource(name: string, asyncFn = false): string {
  const marker = `${asyncFn ? "async " : ""}function ${name}(`;
  const start = HTML.indexOf(marker);
  if (start < 0) throw new Error(`function ${name} not found in dashboard.html`);
  const open = HTML.indexOf("{", start);
  if (open < 0) throw new Error(`function ${name} has no body`);

  let depth = 0;
  let quote = "";
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let i = open; i < HTML.length; i += 1) {
    const ch = HTML[i];
    const next = HTML[i + 1];

    if (lineComment) {
      if (ch === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (ch === "*" && next === "/") { blockComment = false; i += 1; }
      continue;
    }
    if (quote) {
      if (escaped) { escaped = false; continue; }
      if (ch === "\\") { escaped = true; continue; }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "/" && next === "/") { lineComment = true; i += 1; continue; }
    if (ch === "/" && next === "*") { blockComment = true; i += 1; continue; }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
    if (ch === "{") depth += 1;
    if (ch === "}" && --depth === 0) return HTML.slice(start, i + 1);
  }
  throw new Error(`function ${name} is unterminated`);
}

interface FixtureState {
  executionId: string;
  projectId: string;
  phase: string;
  approval: { status: string };
  nodes: Record<string, { status: string; requireHumanApproval: boolean }>;
}

interface FixturePlan {
  executionId: string;
  runId: string;
  graphId: string;
  graph: {
    id: string;
    nodes: Array<{ id: string; name: string; type: string; config: Record<string, unknown> }>;
    edges: Array<{ from: string; to: string; kind: string }>;
  };
}

interface Harness {
  app: {
    mode: string;
    run: FixtureState | null;
    runId: string | null;
    plan: FixturePlan | null;
    planFor: string | null;
    planState: string;
    planLoadingFor: string | null;
    route: { name: string; id: string | null };
  };
  boot: () => Promise<void>;
  planGateBlock: () => string | null;
  requests: string[];
  checkpointArgs: Array<string | null>;
}

function makeHarness(state: FixtureState | null, plan: FixturePlan | null): Harness {
  const source = [
    `const app = {
      mode: 'detail', run: null, runId: null, events: [], selected: null,
      output: '', outputFor: null, plan: null, planFor: null,
      planLoadingFor: null, planState: 'idle', decisionError: null,
      conn: 'disconnected', route: { name: 'overview', id: null },
    };`,
    "const requests = [];",
    "const checkpointArgs = [];",
    "const render = () => {};",
    "const loadProjects = async () => {};",
    // G3 governance is loaded alongside the run-scoped plan in the shipped
    // boot path. This harness isolates plan/run binding, so keep that read
    // deterministic without weakening the production call site.
    "const loadGovernance = async () => {};",
    // The spec-refinement panel loads its own server projection on connect;
    // it is covered by dashboard-spec-reply-ui.test.ts, not this harness.
    "const loadSpec = async () => {};",
    "let specDraft = { text:'', turnId:null };",
    "const disconnectOutput = () => {};",
    "let detailES = null, detailRetry = null;",
    "const withProject = (url) => url;",
    "const fetch = async () => ({ json: async () => ({ mode: 'detail' }) });",
    `const jget = async (url) => {
      requests.push(url);
      if (url === '/state') return ${JSON.stringify(state)};
      if (url === '/api/execution/exec_detail_binding/plan') return ${JSON.stringify(plan)};
      throw new Error('unexpected request: ' + url);
    };`,
    `const loadCheckpoints = (execId) => checkpointArgs.push(execId);`,
    `class EventSource {
      constructor(url) { this.url = url; this.onopen = null; this.onerror = null; this.onmessage = null; }
      close() {}
    }`,
    fnSource("disconnectRun"),
    fnSource("connectRun"),
    fnSource("loadRunPlan", true),
    fnSource("planTasks"),
    fnSource("planGateBlock"),
    fnSource("boot", true),
    "return { app, boot, planGateBlock, requests, checkpointArgs };",
  ].join("\n");

  return new Function("state", "plan", source)(state, plan) as Harness;
}

const EXECUTION_ID = "exec_detail_binding";
const RUN_ID = "run_detail_binding";
const GRAPH_ID = "graph_detail_binding";

function waitingFixture(): { state: FixtureState; plan: FixturePlan } {
  return {
    state: {
      executionId: EXECUTION_ID,
      projectId: "project_detail_binding",
      phase: "review",
      approval: { status: "pending" },
      nodes: {
        pending_a: { status: "PENDING", requireHumanApproval: true },
        pending_b: { status: "PENDING", requireHumanApproval: false },
      },
    },
    plan: {
      executionId: EXECUTION_ID,
      runId: RUN_ID,
      graphId: GRAPH_ID,
      graph: {
        id: GRAPH_ID,
        nodes: [
          { id: "pending_a", name: "Inspect source", type: "research", config: { riskLevel: "L1" } },
          { id: "pending_b", name: "Apply change", type: "implementation", config: { riskLevel: "L1" } },
        ],
        edges: [{ from: "pending_a", to: "pending_b", kind: "depends_on" }],
      },
    },
  };
}

describe("dashboard detail run binding", () => {
  it("preserves the --exec run through plan loading and the waiting approval gate", async () => {
    const fixture = waitingFixture();
    const harness = makeHarness(fixture.state, fixture.plan);

    await harness.boot();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(harness.app.runId).toBe(EXECUTION_ID);
    expect(harness.app.run?.executionId).toBe(EXECUTION_ID);
    expect(harness.app.run?.phase).toBe("review");
    expect(harness.app.run?.approval.status).toBe("pending");
    expect(harness.app.planFor).toBe(EXECUTION_ID);
    expect(harness.app.plan?.executionId).toBe(EXECUTION_ID);
    expect(harness.app.plan?.runId).toBe(RUN_ID);
    expect(harness.app.plan?.graphId).toBe(GRAPH_ID);
    expect(harness.app.plan?.graph.nodes.map((node) => node.id)).toEqual(["pending_a", "pending_b"]);
    expect(harness.app.run?.nodes.pending_a?.status).toBe("PENDING");
    expect(harness.app.run?.nodes.pending_b?.status).toBe("PENDING");
    expect(harness.checkpointArgs).toEqual([EXECUTION_ID]);
    expect(harness.requests).toContain(`/api/execution/${EXECUTION_ID}/plan`);
    expect(harness.planGateBlock()).not.toBe("no_run");
    expect(harness.planGateBlock()).toBeNull();
  });

  it("fails closed when detail state has no authoritative execution", async () => {
    const harness = makeHarness(null, null);

    await harness.boot();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(harness.app.runId).toBeNull();
    expect(harness.app.plan).toBeNull();
    expect(harness.app.planFor).toBeNull();
    expect(harness.app.planState).toBe("idle");
    expect(harness.planGateBlock()).toBe("no_run");
    expect(harness.requests).toEqual(["/state"]);
    expect(harness.checkpointArgs).toEqual([null]);
  });
});
