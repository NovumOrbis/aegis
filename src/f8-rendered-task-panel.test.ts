/**
 * F8 — rendered task panel. A completed task whose worker and review model
 * claim to have run commands and tests must show those words as claims, its
 * static checks as text patterns, and its tool use as not recorded. A running
 * task's live output carries the same framing. Real dashboard, real Chrome.
 */
import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, spawn } from "child_process";
import { writeSignedAuditFixture } from "./test-audit-fixtures.js";
import { AuditLog } from "./audit-log.js";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const HMAC_SECRET = "f8-rendered-disposable-secret";
const TOKEN = "f8-rendered-token";
const STARTUP_TIMEOUT_MS = 15_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter((p): p is string => typeof p === "string" && p.length > 0);
const CHROME_BIN = CHROME_CANDIDATES.find((p) => existsSync(p));
const HAS_WS = typeof (globalThis as { WebSocket?: unknown }).WebSocket === "function";
const CAN_RUN = Boolean(CHROME_BIN) && HAS_WS;

interface Browser { proc: ChildProcess; endpoint: string; userDataDir: string; }

async function launchChrome(): Promise<Browser> {
  const userDataDir = mkdtempSync(join(tmpdir(), "aegis-f8-profile-"));
  const proc = spawn(CHROME_BIN!, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${userDataDir}`,
    "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--disable-extensions",
    "--disable-background-networking", "--disable-component-update", "--no-pings", "--disable-sync", "--disable-domain-reliability",
    "about:blank",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  const portFile = join(userDataDir, "DevToolsActivePort");
  const t0 = Date.now();
  while (Date.now() - t0 < STARTUP_TIMEOUT_MS) {
    if (existsSync(portFile)) {
      const [port] = readFileSync(portFile, "utf8").split("\n");
      if (port && port.trim()) {
        try {
          const v = await fetch(`http://127.0.0.1:${port.trim()}/json/version`);
          if (v.ok) return { proc, endpoint: `http://127.0.0.1:${port.trim()}`, userDataDir };
        } catch { /* not up yet */ }
      }
    }
    await sleep(120);
  }
  proc.kill();
  throw new Error("chrome did not expose a devtools endpoint in time");
}

interface Page {
  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  evaluate<T>(expression: string): Promise<T>;
  close(): Promise<void>;
}

async function openPage(browser: Browser, url: string, width: number, height: number): Promise<Page> {
  const target = await (await fetch(`${browser.endpoint}/json/new?about:blank`, { method: "PUT" })).json() as { id: string; webSocketDebuggerUrl: string };
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map<number, (m: { error?: { message: string }; result?: Record<string, unknown> }) => void>();
  ws.addEventListener("message", (e: MessageEvent) => {
    const m = JSON.parse(String(e.data));
    if (m.id && pending.has(m.id)) { pending.get(m.id)!(m); pending.delete(m.id); }
  });
  await new Promise<void>((r) => ws.addEventListener("open", () => r()));
  const send = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = ++seq;
      pending.set(id, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result ?? {})));
      ws.send(JSON.stringify({ id, method, params }));
    });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 768 });
  await send("Page.navigate", { url });
  return {
    send,
    async evaluate<T>(expression: string): Promise<T> {
      const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      const res = r.result as { value?: T; subtype?: string; description?: string };
      if (res?.subtype === "error") throw new Error(String(res.description));
      return res?.value as T;
    },
    async close() {
      try { ws.close(); } catch { /* gone */ }
      try { await fetch(`${browser.endpoint}/json/close/${target.id}`); } catch { /* gone */ }
    },
  };
}

interface ServerHandle { child: ChildProcess; port: number; tmpDir: string; }

function spawnCanvas(lines: object[]): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-f8-"));
    const aegisDir = join(tmpDir, ".aegis");
    mkdirSync(aegisDir, { recursive: true });
    const logPath = join(aegisDir, "audit-log.jsonl");
    writeFileSync(join(aegisDir, "keyfile"), HMAC_SECRET, { mode: 0o600 });
    writeSignedAuditFixture(logPath, lines, HMAC_SECRET);
    const child = spawn(process.execPath, [SERVER_BIN, "--canvas", "--no-open"], {
      cwd: tmpDir,
      env: {
        ...process.env,
        AEGIS_ROOT: aegisDir,
        AEGIS_AUDIT_LOG: logPath,
        AEGIS_APPROVALS_DIR: join(aegisDir, "approvals"),
        AEGIS_HMAC_SECRET: HMAC_SECRET,
        AEGIS_PROJECT_NAME: "f8-project",
        AEGIS_DASHBOARD_TOKEN: TOKEN,
        AEGIS_TAILER_RECONCILE_MS: "150",
        AEGIS_BROWSER_IDLE_GRACE_MS: "600000",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const timer = setTimeout(() => { child.kill(); reject(new Error("server startup timed out")); }, STARTUP_TIMEOUT_MS);
    let stdout = "";
    child.stdout?.on("data", (c: Buffer) => {
      stdout += c.toString();
      for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        try {
          const info = JSON.parse(line);
          if (info.url && info.port) { clearTimeout(timer); resolve({ child, port: info.port, tmpDir }); return; }
        } catch { /* not the banner */ }
      }
    });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

// ── fixtures ───────────────────────────────────────────────────────────────
type Ev = Record<string, unknown>;
const ev = (execution_id: string, event: string, fields: Ev = {}): Ev => ({ event, execution_id, ...fields });
const E_DONE = "exec_f8_done";
const E_LIVE = "exec_f8_live";
const E_NOPOL = "exec_f8_nopolicy";
const E_LEDGER = "exec_f8_ledger";
const E_LIVE_LEDGER = "exec_f8_live_ledger";
const E_XA = "exec_f8_shared_a";
const E_XB = "exec_f8_shared_b";
const LEDGER_ENV = { allowed_tools: ["Read", "WebSearch"], disallowed_tools: ["Bash", "Write", "Edit"] };
// F8-EXT-01: a ledger is reconciled against its attempt's admission, settlement and provenance.
const anchor = (x: string): Ev => ev(x, "INVOCATION_COVERAGE_ESTABLISHED", { coverage_contract: "aegis.invocation-coverage.v1", coverage_anchor: "execution_start", run_id: "run_" + x });
const admit = (x: string, node: string, id: string): Ev[] => [ev(x, "INVOCATION_ADMITTED", { invocation_call_id: id, role: "task_executor", node_id: node, run_id: "run_" + x })];
const settle = (x: string, node: string, id: string, outcome = "completed"): Ev =>
  ev(x, "INVOCATION_SETTLED", { invocation_call_id: id, role: "task_executor", node_id: node, run_id: "run_" + x, business_outcome: outcome,
    resource_outcome: outcome === "completed" ? "exited_and_closed" : "unknown", observed_by: "worker_harness_adapter",
    process_result: outcome === "completed" ? { kind: "adapter_returned", ok: true } : { kind: "adapter_error", message: "x" } });
const ledger = (invocations: unknown[]) => ({ contract: "aegis.tool-activity.v1", source: "claude_cli_stream_json_transcript", observed_by: "worker_harness_adapter", invocations });
const AUTO = "Auto-fixed 1 static check(s) and 0 minor LLM issue(s).";
const WORKER_CLAIM = "Ran npm test: 12 passed. Only range.js touched per git status";
const JUDGE_CLAIM = "The worker ran the test suite and all tests passed";

const approved = (id: string, nodes: string[], types: Record<string, string>): Ev[] => [
  ev(id, "PLAN_CREATED", { goal: "F8 rendered fixture", node_count: nodes.length, nodes, node_types: types, plan_hash: "h" }),
  ev(id, "POLICY_DECISION", { risk_level: "L2", auto_execute: false, require_execution_approval: true, nodes: Object.fromEntries(nodes.map(n => [n, {
    nodeId: n, nodeType: types[n], effectiveRisk: "L1", allowFileWrite: false, allowShell: false, allowNetwork: false, allowGitOps: false }])) }),
  ev(id, "SCHEDULE_DECISION", { gate: "plan_approval", outcome: "pending", method: "human", plan_hash: "h", decision_id: "d" }),
  ev(id, "SCHEDULE_DECISION", { gate: "plan_approval", outcome: "approved", method: "human", plan_hash: "h", decision_id: "d", source: "dashboard" }),
  ev(id, "EXECUTION_STARTED", { node_count: nodes.length, plan_hash: "h", decision_id: "d" }),
];

const FIXTURE: Ev[] = [
  ...approved(E_DONE, ["t1", "t2"], { t1: "test", t2: "deliver" }),
  ev(E_DONE, "NODE_STARTED", { node_id: "t1", node_name: "Run the tests", node_type: "test", model: "claude-sonnet-4-6" }),
  ev(E_DONE, "NODE_COMPLETED", { node_id: "t1", node_name: "Run the tests", status: "completed", tokens_used: 100, model: "claude-sonnet-4-6", output_preview: WORKER_CLAIM }),
  ev(E_DONE, "AUDIT_PASS", { node_id: "t1", audit_layer: "static", checks_passed: ["non_empty", "min_length", "no_errors", "has_result"], checks_failed: [] }),
  ev(E_DONE, "AUDIT_FAIL", { node_id: "t1", audit_layer: "llm_judge", reviewer_model: "claude-opus-4-8", overall_score: 40, reason: JUDGE_CLAIM,
    issues: [{ severity: "minor", category: "evidence", description: JUDGE_CLAIM, suggestion: "none" }], remediation_action: "human_required" }),
  ev(E_DONE, "NODE_STARTED", { node_id: "t2", node_name: "Deliver the summary", node_type: "deliver", model: "claude-sonnet-4-6" }),
  ev(E_DONE, "NODE_COMPLETED", { node_id: "t2", node_name: "Deliver the summary", status: "completed", tokens_used: 50, model: "claude-sonnet-4-6", output_preview: "Delivered." }),
  ev(E_DONE, "AUDIT_FAIL", { node_id: "t2", audit_layer: "static", checks_passed: ["non_empty"], checks_failed: ["has_summary"],
    remediation_action: "auto_fix", remediation_reason: AUTO }),
  ...approved(E_LIVE, ["w1"], { w1: "implement" }),
  ev(E_LIVE, "NODE_STARTED", { node_id: "w1", node_name: "Write the change", node_type: "implement", model: "claude-sonnet-4-6" }),
  // F8 ledger: a recorded transcript with a call outside the envelope, and a failed call with none.
  ...approved(E_LEDGER, ["l1", "l2"], { l1: "research", l2: "research" }),
  anchor(E_LEDGER),
  ...admit(E_LEDGER, "l1", "inv_l1"),
  ev(E_LEDGER, "NODE_STARTED", { node_id: "l1", node_name: "Look things up", node_type: "research", model: "claude-sonnet-4-6" }),
  settle(E_LEDGER, "l1", "inv_l1"),
  ev(E_LEDGER, "NODE_COMPLETED", { node_id: "l1", node_name: "Look things up", status: "completed", tokens_used: 40, model: "claude-sonnet-4-6",
    invocation_call_id: "inv_l1", invocation_provenance: { invocation_call_id: "inv_l1", execution_id: E_LEDGER, node_id: "l1", role: "task_executor", run_id: "run_" + E_LEDGER },
    output_preview: "Ran the tests: all passed.",
    tool_activity: ledger([{ invocation_call_id: "inv_l1", status: "recorded", envelope: LEDGER_ENV, call_count: 2, calls: [
      { ordinal: 1, tool: "Read", input_sha256: "a".repeat(64), result: "ok" },
      { ordinal: 2, tool: "Bash", input_sha256: "b".repeat(64), result: "error" }] }]) }),
  ...admit(E_LEDGER, "l2", "inv_l2"),
  ev(E_LEDGER, "NODE_STARTED", { node_id: "l2", node_name: "Summarise", node_type: "research", model: "claude-sonnet-4-6" }),
  settle(E_LEDGER, "l2", "inv_l2", "failed"),
  ev(E_LEDGER, "NODE_FAILED", { node_id: "l2", node_name: "Summarise", error: "claude CLI timed out",
    tool_activity: ledger([{ invocation_call_id: "inv_l2", status: "unavailable", reason: "timeout", envelope: LEDGER_ENV }]) }),
  // L1-03: a running task whose ledger arrives live over SSE.
  ...approved(E_LIVE_LEDGER, ["v1"], { v1: "implement" }),
  anchor(E_LIVE_LEDGER),
  ...admit(E_LIVE_LEDGER, "v1", "inv_v1"),
  ev(E_LIVE_LEDGER, "NODE_STARTED", { node_id: "v1", node_name: "Write the change", node_type: "implement", model: "claude-sonnet-4-6" }),
  settle(E_LIVE_LEDGER, "v1", "inv_v1"),
  // X2-01: one invocation id admitted in two executions; each run's own
  // (execution-scoped) history looks complete, so only a log-wide check sees it.
  ...[E_XA, E_XB].flatMap((x) => [
    ...approved(x, ["x1"], { x1: "research" }),
    anchor(x),
    ...admit(x, "x1", "inv_shared_x"),
    ev(x, "NODE_STARTED", { node_id: "x1", node_name: "Shared id", node_type: "research", model: "claude-sonnet-4-6" }),
    settle(x, "x1", "inv_shared_x"),
    ev(x, "NODE_COMPLETED", { node_id: "x1", node_name: "Shared id", status: "completed", tokens_used: 5, model: "claude-sonnet-4-6",
      invocation_call_id: "inv_shared_x", invocation_provenance: { invocation_call_id: "inv_shared_x", execution_id: x, node_id: "x1", role: "task_executor", run_id: "run_" + x },
      output_preview: "Looked it up.",
      tool_activity: ledger([{ invocation_call_id: "inv_shared_x", status: "recorded", envelope: LEDGER_ENV, call_count: 1, calls: [
        { ordinal: 1, tool: "Read", input_sha256: "c".repeat(64), result: "ok" }] }]) }),
  ]),
  // A run with no POLICY_DECISION: no permission is shown or defaulted.
  ev(E_NOPOL, "PLAN_CREATED", { goal: "F8 no-policy fixture", node_count: 1, nodes: ["p1"], node_types: { p1: "implement" }, plan_hash: "h" }),
  ev(E_NOPOL, "SCHEDULE_DECISION", { gate: "plan_approval", outcome: "pending", method: "human", plan_hash: "h", decision_id: "d" }),
  ev(E_NOPOL, "SCHEDULE_DECISION", { gate: "plan_approval", outcome: "approved", method: "human", plan_hash: "h", decision_id: "d", source: "dashboard" }),
  ev(E_NOPOL, "EXECUTION_STARTED", { node_count: 1, plan_hash: "h", decision_id: "d" }),
  ev(E_NOPOL, "NODE_STARTED", { node_id: "p1", node_name: "Unpoliced task", node_type: "implement", model: "claude-sonnet-4-6" }),
  ev(E_NOPOL, "NODE_COMPLETED", { node_id: "p1", node_name: "Unpoliced task", status: "completed", tokens_used: 10, model: "claude-sonnet-4-6", output_preview: "Edited a.ts" }),
];

let browser: Browser | null = null;
let server: ServerHandle | null = null;
async function ensure() {
  if (!server) server = await spawnCanvas(FIXTURE);
  if (!browser) browser = await launchChrome();
  return { server, browser };
}
afterAll(() => {
  try { browser?.proc.kill(); } catch { /* gone */ }
  if (browser) { try { rmSync(browser.userDataDir, { recursive: true, force: true }); } catch { /* debris */ } }
  try { server?.child.kill(); } catch { /* gone */ }
  if (server) { try { rmSync(server.tmpDir, { recursive: true, force: true }); } catch { /* gone */ } }
});

/** Open a run, select one task through the page's own data-task control, return the task panel's text. */
async function taskPanel(id: string, task: string, width: number, height: number): Promise<string> {
  return (await taskPanelWithLayout(id, task, width, height)).text;
}
async function taskPanelWithLayout(id: string, task: string, width: number, height: number): Promise<{ text: string; overflow: boolean; clipped: string[] }> {
  const { server: s, browser: b } = await ensure();
  const page = await openPage(b, `http://127.0.0.1:${s.port}/#/run/${id}`, width, height);
  try {
    const t0 = Date.now();
    while (Date.now() - t0 < 20_000) {
      if (await page.evaluate<boolean>(`!!document.querySelector('[data-task="${task}"]')`)) break;
      await sleep(150);
    }
    await page.evaluate(`document.querySelector('[data-task="${task}"]').click()`);
    const t1 = Date.now();
    let txt = "";
    while (Date.now() - t1 < 20_000) {
      txt = await page.evaluate<string>(`((document.getElementById('task-detail')||document.querySelector('.ctx'))||{}).textContent||''`);
      if (/Tool use/.test(txt) && !/Loading the recorded output/.test(txt)) break;
      await sleep(200);
    }
    const overflow = await page.evaluate<boolean>(`document.documentElement.scrollWidth > document.documentElement.clientWidth`);
    const clipped = await page.evaluate<string[]>(`[...document.querySelectorAll('#task-detail .chip')].filter(c => c.scrollWidth > c.clientWidth + 1).map(c => c.textContent.trim())`);
    return { text: txt.replace(/\s+/g, " "), overflow, clipped };
  } finally { await page.close(); }
}

const T = 60_000;
describe.skipIf(!CAN_RUN)("F8 — rendered task panel keeps claims, checks and tool use honest", () => {
  for (const [w, h] of [[1440, 900], [390, 844]] as const) {
    it(`completed task @${w}x${h}`, async () => {
      const { text: t, overflow } = await taskPanelWithLayout(E_DONE, "t1", w, h);
      expect(overflow, "no horizontal page scroll").toBe(false);
      expect(t).toContain("file write no · shell no · network no · git no");
      // The projection-level policy sentence never contradicts the event-read flags.
      if (/Per-task policy was not recorded in this run's projection/.test(t)) expect(t).toMatch(/capability flags below are read from the run\S+s POLICY_DECISION event/);
      expect(t).toContain("Aegis records no tool call, shell command or tool result for this task.");
      expect(t).toContain("file read is not among them. When a transcript was recorded, each call under Tool use is checked against the exact tool lists the CLI was given");
      expect(t).not.toMatch(/permitted to use/);
      expect(t).toContain(WORKER_CLAIM);
      expect(t).toMatch(/Recorded output — the worker\S+s own report/);
      expect(t).toContain("is a claim, not execution evidence");
      expect(t).toMatch(/Tool use\s*not recorded/);
      expect(t).toContain("has_result (the response contains a word such as pass, fail, ok or error, or ✓/✗)");
      expect(t).toContain("Text patterns in the returned response only");
      expect(t).toContain(JUDGE_CLAIM);
      expect(t).not.toContain("execution remains bounded by the recorded policy");
      expect(t).toContain("restricted tool configuration");
    expect(t).toContain("CLI tool surface has not been confirmed to be empty");
    expect(t).toContain("no-tools envelope label is not a security guarantee");
    expect(t).toContain("P0 #3 remains unresolved");
    expect(t).not.toContain("runs without tools");
    }, T);
  }
  it("auto_fix remediation @1440x900 is a recorded recommendation, not an applied fix", async () => {
    const t = await taskPanel(E_DONE, "t2", 1440, 900);
    expect(t).toContain(`recorded note: “${AUTO}”`);
    expect(t).toContain("no applied fix is recorded");
  }, T);
  it("no POLICY_DECISION @1440x900: permissions are not recorded, never defaulted", async () => {
    const t = await taskPanel(E_NOPOL, "p1", 1440, 900);
    expect(t).toContain("not recorded for this task");
    expect(t).not.toMatch(/file write (yes|no)/);
    expect(t).toMatch(/Tool use\s*not recorded/);
  }, T);
  for (const [w, h] of [[1440, 900], [390, 844]] as const) {
    it(`ledger recorded @${w}x${h}: CLI-transcript calls, the outside-envelope flag, not an OS trace`, async () => {
      const { text: t, overflow, clipped } = await taskPanelWithLayout(E_LEDGER, "l1", w, h);
      expect(overflow, "no horizontal page scroll").toBe(false);
      expect(clipped, "no ledger chip is clipped").toEqual([]);
      expect(t).toContain("2 tool calls in the CLI transcript");
      expect(t).toContain("1 explicitly denied by the envelope the CLI was given");
      expect(t).toContain("Read · returned");
      expect(t).toContain("Bash · returned an error · explicitly denied");
      expect(t).toContain("not an OS trace");
      expect(t).toContain("Ran the tests: all passed.");
      expect(t).toContain("is a claim, not execution evidence");
    }, T);
  }
  it("ledger unavailable on a failed task @1440x900: never zero calls", async () => {
    const t = await taskPanel(E_LEDGER, "l2", 1440, 900);
    expect(t).toContain("transcript not available");
    expect(t).toContain("the worker call timed out — this is not zero tool calls.");
    expect(t).not.toMatch(/0 tool calls/);
  }, T);
  it("L1-03 live @1440x900: a ledger that arrives over SSE replaces 'not recorded' without a reload", async () => {
    const { server: s, browser: b } = await ensure();
    const page = await openPage(b, `http://127.0.0.1:${s.port}/#/run/${E_LIVE_LEDGER}`, 1440, 900);
    try {
      const t0 = Date.now();
      while (Date.now() - t0 < 20_000) {
        if (await page.evaluate<boolean>(`!!document.querySelector('[data-task="v1"]')`)) break;
        await sleep(150);
      }
      await page.evaluate(`document.querySelector('[data-task="v1"]').click()`);
      await sleep(800);
      const before = await page.evaluate<string>(`(document.getElementById('task-detail')||{}).textContent||''`);
      expect(before).toContain("Aegis records no tool call");
      new AuditLog(join(s.tmpDir, ".aegis", "audit-log.jsonl"), HMAC_SECRET).append("NODE_COMPLETED", E_LIVE_LEDGER, {
        node_id: "v1", node_name: "Write the change", status: "completed", tokens_used: 5, model: "claude-sonnet-4-6", output_preview: "Wrote it.",
        invocation_call_id: "inv_v1", invocation_provenance: { invocation_call_id: "inv_v1", execution_id: E_LIVE_LEDGER, node_id: "v1", role: "task_executor", run_id: "run_" + E_LIVE_LEDGER },
        tool_activity: ledger([{ invocation_call_id: "inv_v1", status: "recorded", envelope: LEDGER_ENV, call_count: 1,
          calls: [{ ordinal: 1, tool: "Read", input_sha256: "c".repeat(64), result: "ok" }] }]),
      });
      let after = "";
      const t1 = Date.now();
      while (Date.now() - t1 < 15_000) {
        after = await page.evaluate<string>(`(document.getElementById('task-detail')||{}).textContent||''`);
        if (/1 tool call in the CLI transcript/.test(after)) break;
        await sleep(200);
      }
      expect(after).toContain("1 tool call in the CLI transcript");
      expect(after).not.toContain("Aegis records no tool call");
    } finally { await page.close(); }
  }, T);
  it("running task @1440x900: live output is the worker's words and tool use is not recorded", async () => {
    const t = await taskPanel(E_LIVE, "w1", 1440, 900);
    expect(t).toContain("Live output");
    expect(t).toContain("Tool calls, where recorded, appear in the Tool use row once the task finishes.");
    expect(t).toMatch(/Tool use\s*not recorded/);
  }, T);
});

describe("X2-01 — the dashboard server checks invocation uniqueness across the whole log (REST)", () => {
  it("a recorded ledger whose invocation id is also admitted in another execution is not recorded; a sibling ledger stays recorded", async () => {
    if (!server) server = await spawnCanvas(FIXTURE);
    const get = async (id: string) => {
      const r = await fetch(`http://127.0.0.1:${server!.port}/api/execution/${id}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      expect(r.status).toBe(200);
      return (await r.json()) as { nodes: Record<string, { toolActivity?: { state: string; reasons?: string[]; callCount: number } }> };
    };
    for (const x of [E_XA, E_XB]) {
      const ta = (await get(x)).nodes["x1"]!.toolActivity!;
      expect(ta.state).toBe("unavailable");
      expect(ta.reasons).toEqual(expect.arrayContaining(["foreign_invocation", "duplicate_admission"]));
      expect(ta.callCount).toBe(0);
    }
    expect((await get(E_LEDGER)).nodes["l1"]!.toolActivity).toMatchObject({ state: "recorded", callCount: 2 });
  }, T);
});
