/**
 * R4-E01 — rendered-browser regression. In the crash window between the
 * pre-approval capability-feasibility AUDIT_FAIL and ABORTED, the run detail
 * header must not claim "Working"/"Live". Real dashboard, real Chrome, DOM only.
 */
import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, spawn } from "child_process";
import { writeSignedAuditFixture } from "./test-audit-fixtures.js";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const HMAC_SECRET = "wp3-r5-header-disposable-secret";
const TOKEN = "wp3-r5-header-token";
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
  const userDataDir = mkdtempSync(join(tmpdir(), "aegis-wp3-r5-profile-"));
  const proc = spawn(CHROME_BIN!, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${userDataDir}`,
    "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--disable-extensions", "about:blank",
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
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-wp3-r5-"));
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
        AEGIS_PROJECT_NAME: "wp3-r5-project",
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
const E_REFUSED = "exec_fr01";
const E_APPROVAL = "exec_fr02";
const E_RUNNING = "exec_fr03";
const E_ABORTED = "exec_fr04";
const E_PLANNING = "exec_fr05";
// R5-01: a refusal followed by a re-plan (or recovered gate) no longer describes the run.
const E_REPLANNED = "exec_fr06";
const E_REPLAN_APPROVED = "exec_fr07";
// R5B-01: the runtime's plan-approval refusal after the gate exists (crash before ABORTED).
const E_PENDING_REFUSED = "exec_fr08";
const E_APPROVED_REFUSED = "exec_fr09";
// R5C-01: two crash windows on one plan — a refusal before the gate, recovery
// records the policy decision and gate, then the gate itself is refused.
const E_DOUBLE_REFUSED = "exec_fr10";
const E_DOUBLE_APPROVED_REFUSED = "exec_fr11";
const gateRefusal = (id: string, reason: string): Ev =>
  ev(id, "AUDIT_FAIL", { node_id: "*", audit_layer: "plan_approval", reason, remediation_action: "human_required" });

type Ev = Record<string, unknown>;
const ev = (execution_id: string, event: string, fields: Ev = {}): Ev => ({ event, execution_id, ...fields });

const refusal = (id: string): Ev[] => [
  ev(id, "ROLE_INVOCATION_DECISION", { role: "plan_agent" }),
  ev(id, "INVOCATION_ADMITTED", { role: "plan_agent", invocation_call_id: "inv_plan" }),
  ev(id, "INVOCATION_SETTLED", { role: "plan_agent", invocation_call_id: "inv_plan", business_outcome: "completed" }),
  ev(id, "AUDIT_FAIL", {
    node_id: "n1", audit_layer: "capability_feasibility", reason: "synthetic refusal",
    policy_deny_code: "CAPABILITY_FEASIBILITY_FAILED", remediation_action: "human_required",
  }),
];
const planCreated = (id: string): Ev =>
  ev(id, "PLAN_CREATED", { goal: "Synthetic goal for header regression", node_count: 1, nodes: ["n1"], plan_hash: "h" });
const approvalOnly = (id: string): Ev[] => [
  planCreated(id),
  ev(id, "SCHEDULE_DECISION", { gate: "plan_approval", outcome: "pending", method: "human", plan_hash: "h", decision_id: "d" }),
  ev(id, "SCHEDULE_DECISION", { gate: "plan_approval", outcome: "approved", method: "human", plan_hash: "h", decision_id: "d", source: "dashboard" }),
];
const running = (id: string): Ev[] => [
  ...approvalOnly(id),
  ev(id, "EXECUTION_STARTED", { node_count: 1 }),
  ev(id, "NODE_STARTED", { node_id: "n1", node_name: "Task", node_type: "implement", model: "claude-sonnet-4-6" }),
];

const FIXTURE: Ev[] = [
  ...refusal(E_REFUSED),
  ...approvalOnly(E_APPROVAL),
  ...running(E_RUNNING),
  ...refusal(E_ABORTED),
  ev(E_ABORTED, "ABORTED", { reason: "pre-approval capability feasibility refused: synthetic refusal" }),
  planCreated(E_PLANNING),
  ...refusal(E_REPLANNED),
  planCreated(E_REPLANNED),
  ev(E_REPLANNED, "POLICY_DECISION", { risk_level: "L2", auto_execute: true, require_execution_approval: false, nodes: {} }),
  ev(E_REPLANNED, "SCHEDULE_DECISION", { gate: "plan_approval", outcome: "pending", method: "human", plan_hash: "h", decision_id: "d" }),
  ...refusal(E_REPLAN_APPROVED),
  ...approvalOnly(E_REPLAN_APPROVED),
  ...approvalOnly(E_PENDING_REFUSED).slice(0, 2),
  gateRefusal(E_PENDING_REFUSED, "pending plan approval gate does not match the current PolicyDecision"),
  ...approvalOnly(E_APPROVED_REFUSED),
  gateRefusal(E_APPROVED_REFUSED, "approved plan approval transition does not match the current PolicyDecision"),
  planCreated(E_DOUBLE_REFUSED),
  ...refusal(E_DOUBLE_REFUSED).slice(3),
  ev(E_DOUBLE_REFUSED, "POLICY_DECISION", { risk_level: "L2", auto_execute: false, require_execution_approval: true, nodes: {} }),
  ...approvalOnly(E_DOUBLE_REFUSED).slice(1, 2),
  gateRefusal(E_DOUBLE_REFUSED, "second refusal: pending gate does not match"),
  planCreated(E_DOUBLE_APPROVED_REFUSED),
  ...refusal(E_DOUBLE_APPROVED_REFUSED).slice(3),
  ev(E_DOUBLE_APPROVED_REFUSED, "POLICY_DECISION", { risk_level: "L2", auto_execute: false, require_execution_approval: true, nodes: {} }),
  ...approvalOnly(E_DOUBLE_APPROVED_REFUSED).slice(1),
  gateRefusal(E_DOUBLE_APPROVED_REFUSED, "second refusal: approved transition does not match"),
];

// ── lifecycle ──────────────────────────────────────────────────────────────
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

interface Rendered { head: string; badge: string; body: string; }
async function render(id: string, width: number, height: number): Promise<Rendered> {
  const { server: s, browser: b } = await ensure();
  const page = await openPage(b, `http://127.0.0.1:${s.port}/#/run/${id}`, width, height);
  try {
    const t0 = Date.now();
    while (Date.now() - t0 < 20_000) {
      if (await page.evaluate<boolean>(`!!document.querySelector('.rhead .side .st .w')`)) break;
      await sleep(150);
    }
    await sleep(1200); // let SSE/detail projection settle
    return await page.evaluate<Rendered>(`(() => ({
      head:  ((document.querySelector('.rhead')||{}).textContent||'').replace(/\\s+/g,' ').trim(),
      badge: ((document.querySelector('.rhead .side .st .w')||{}).textContent||'').replace(/\\s+/g,' ').trim(),
      body:  ((document.body||{}).innerText||'').replace(/\\s+/g,' ').trim(),
    }))()`);
  } finally { await page.close(); }
}

const FORBIDDEN = /\bWorking\b|\bLive\b|\bExecuting\b|running for|Being planned/;
const T = 60_000;

describe.skipIf(!CAN_RUN)("R4-E01 — rendered run header in the admission-refusal crash window", () => {
  for (const [w, h] of [[1440, 900], [390, 844]] as const) {
    it(`negative @${w}x${h}: refusal without ABORTED is not Working/Live`, async () => {
      const r = await render(E_REFUSED, w, h);
      expect(r.head, `header: ${r.head}`).not.toMatch(FORBIDDEN);
      expect(r.badge, `badge: ${r.badge}`).toContain("Admission refused");
      expect(r.body).toContain("Execution never started");
      expect(r.body).toContain("synthetic refusal");
    }, T);
  }

  it("positive (a): approval-only reads 'Approval recorded — not yet executing'", async () => {
    const r = await render(E_APPROVAL, 1440, 900);
    expect(r.badge).toContain("Approval recorded — not yet executing");
  }, T);

  it("positive (b): approval + EXECUTION_STARTED + NODE_STARTED reads Working", async () => {
    const r = await render(E_RUNNING, 1440, 900);
    expect(r.badge).toBe("Working");
  }, T);

  it("positive (c): refusal + ABORTED reads Stopped, never Working", async () => {
    const r = await render(E_ABORTED, 1440, 900);
    expect(r.head, `header: ${r.head}`).not.toMatch(/\bWorking\b/);
    expect(r.badge).toContain("Stopped");
  }, T);

  for (const [w, h] of [[1440, 900], [390, 844]] as const) {
    it(`R5-01 @${w}x${h}: a refusal followed by a re-plan reads as genuinely awaiting approval`, async () => {
      const r = await render(E_REPLANNED, w, h);
      expect(r.badge).toContain("Awaiting terminal approval");
      expect(r.body, `body: ${r.body.slice(0, 300)}`).not.toMatch(/Admission refused|Nothing will run/);
    }, T);
  }

  it("R5-01: a refusal followed by a re-plan and a bound approval reads 'Approval recorded — not yet executing'", async () => {
    const r = await render(E_REPLAN_APPROVED, 1440, 900);
    expect(r.badge).toContain("Approval recorded — not yet executing");
    expect(r.body).not.toMatch(/Admission refused|Nothing will run/);
  }, T);

  for (const [id, label] of [[E_PENDING_REFUSED, "pending"], [E_APPROVED_REFUSED, "approved"]] as const) {
    for (const [w, h] of [[1440, 900], [390, 844]] as const) {
      it(`R5B-01 @${w}x${h}: a ${label}-gate refusal shows the refusal and never re-offers the decision`, async () => {
        const r = await render(id, w, h);
        expect(r.badge).toContain("Admission refused — execution not started; final outcome not established");
        expect(r.body, `body: ${r.body.slice(0, 400)}`).not.toMatch(/\bApprove\b|\bReject\b|Awaiting terminal approval|Approval recorded — not yet executing/);
        expect(r.head).not.toMatch(FORBIDDEN);
      }, T);
    }
  }

  for (const [id, label] of [[E_DOUBLE_REFUSED, "pending"], [E_DOUBLE_APPROVED_REFUSED, "approved"]] as const) {
    for (const [w, h] of [[1440, 900], [390, 844]] as const) {
      it(`R5C-01 @${w}x${h}: a second (${label}-gate) refusal after recovery shows the latest refusal and no decision`, async () => {
        const r = await render(id, w, h);
        expect(r.badge).toContain("Admission refused — execution not started; final outcome not established");
        expect(r.body).toContain("second refusal");
        expect(r.body, `body: ${r.body.slice(0, 400)}`).not.toMatch(/\bApprove\b|\bReject\b|Awaiting terminal approval|Approval recorded — not yet executing/);
        expect(r.head).not.toMatch(FORBIDDEN);
      }, T);
    }
  }

  it("positive (d): genuine planning reads 'Plan created — approval not yet requested'", async () => {
    const r = await render(E_PLANNING, 1440, 900);
    expect(r.badge).toContain("Plan created — approval not yet requested");
    expect(r.head, `header: ${r.head}`).not.toMatch(/\bWorking\b/);
  }, T);
});
