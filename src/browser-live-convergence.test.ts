/**
 * BROWSER-LIVE — canonical truth must reach the RENDERED DOM of an
 * already-open browser, with no reload and no navigation.
 *
 * The previous round's transport tests (`final-truth-live.test.ts`) stop at the
 * raw SSE/API boundary. They passed while the product still failed, because the
 * defect was downstream of the wire: `scheduleRender()` deferred every state
 * change to `requestAnimationFrame` alone, and rAF does not run while a page is
 * not producing frames. The canonical projection converged, the SSE frame was
 * delivered, the client handler accepted it and `app.run` became FAILED — and
 * the DOM kept saying "Working / Live" until a manual reload.
 *
 * So these tests drive a REAL browser over the DevTools protocol and assert on
 * the DOM. Every stage of the chain is real:
 *
 *   external child process → canonical audit log → dashboard LogTailer →
 *   projection → SSE → the browser's own EventSource → app state → DOM
 *
 * Nothing is stubbed, no source text is asserted on, and the acceptance
 * assertion is never made against a raw HTTP SSE reader.
 */

import { describe, it, expect, afterAll, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, spawn, spawnSync } from "child_process";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const HMAC_SECRET = "browser-live-test-secret";
const TOKEN = "browser-live-token";
const STARTUP_TIMEOUT_MS = 15_000;

/**
 * Convergence budget.
 *
 * Derived from the mechanism, not from an observation: reconciliation
 * (`AEGIS_TAILER_RECONCILE_MS`, set to 150 ms below) + the render deadline +
 * generous slack for a cold headless browser. The builder's 153 ms measurement
 * is deliberately NOT encoded as a threshold.
 */
const CONVERGE_BUDGET_MS = 8_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── Chrome discovery ───────────────────────────────────────────────────────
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
/**
 * These tests need a real browser. When one is genuinely unavailable they are
 * skipped rather than silently downgraded to a raw SSE reader — a raw reader
 * is exactly the thing that failed to catch this defect.
 */
const CAN_RUN = Boolean(CHROME_BIN) && HAS_WS;

// ── a minimal DevTools-protocol client ─────────────────────────────────────
interface Browser {
  proc: ChildProcess;
  endpoint: string;
  userDataDir: string;
  /** A tab kept in front for the whole session, so run pages can be backgrounded. */
  frontTargetId: string;
}

async function launchChrome(): Promise<Browser> {
  const userDataDir = mkdtempSync(join(tmpdir(), "aegis-browser-live-profile-"));
  const proc = spawn(CHROME_BIN!, [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--disable-extensions",
    "about:blank",
  ], { stdio: ["ignore", "pipe", "pipe"] });

  const portFile = join(userDataDir, "DevToolsActivePort");
  const t0 = Date.now();
  while (Date.now() - t0 < STARTUP_TIMEOUT_MS) {
    if (existsSync(portFile)) {
      const [port] = readFileSync(portFile, "utf8").split("\n");
      if (port && port.trim()) {
        // The file appears before the port is accepting; confirm with /json/version.
        try {
          const v = await fetch(`http://127.0.0.1:${port.trim()}/json/version`);
          if (v.ok) {
            const endpoint = `http://127.0.0.1:${port.trim()}`;
            const front = await (await fetch(`${endpoint}/json/new?about:blank`, { method: "PUT" })).json() as { id: string };
            return { proc, endpoint, userDataDir, frontTargetId: String(front.id) };
          }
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
  screenshot(): Promise<Buffer>;
  /** Full-document navigations (a reload is one of these) since the page settled. */
  navigations(): number;
  markSettled(): void;
  targetId: string;
  close(): Promise<void>;
}

async function openPage(browser: Browser, url: string): Promise<Page> {
  const target = await (await fetch(`${browser.endpoint}/json/new?about:blank`, { method: "PUT" })).json() as { id: string; webSocketDebuggerUrl: string };
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map<number, (m: { error?: { message: string }; result?: Record<string, unknown> }) => void>();
  let navCount = 0;
  let settledAt = 0;

  ws.addEventListener("message", (e: MessageEvent) => {
    const m = JSON.parse(String(e.data));
    if (m.id && pending.has(m.id)) { pending.get(m.id)!(m); pending.delete(m.id); }
    if (m.method === "Page.frameNavigated" && !m.params?.frame?.parentId) navCount++;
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
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url });

  const page: Page = {
    send,
    async evaluate<T>(expression: string): Promise<T> {
      const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      const res = r.result as { value?: T; subtype?: string; description?: string };
      if (res?.subtype === "error") throw new Error(String(res.description));
      return res?.value as T;
    },
    async screenshot() {
      const r = await send("Page.captureScreenshot", { format: "png" });
      return Buffer.from(String(r.data), "base64");
    },
    navigations: () => navCount - settledAt,
    markSettled: () => { settledAt = navCount; },
    targetId: String(target.id),
    async close() {
      try { ws.close(); } catch { /* already gone */ }
      try { await fetch(`${browser.endpoint}/json/close/${target.id}`); } catch { /* already gone */ }
    },
  };
  return page;
}

/**
 * Put the run page in the background — the ordinary condition of an operator
 * who has the dashboard open in one tab and is working in another.
 *
 * This is the condition the defect needed, and the reason the previous round's
 * transport tests could not see it: a hidden page stops producing frames, so
 * `requestAnimationFrame` never runs. Everything else about the page is
 * unchanged — its EventSource stays open, its timers still fire, and no reload
 * or navigation happens. Chrome's own visibility state is the gate, not a stub.
 */
async function sendToBackground(browser: Browser, page: Page): Promise<void> {
  const t0 = Date.now();
  let seen = "";
  while (Date.now() - t0 < 8_000) {
    // Bring the run page forward first, so the following activation is a real
    // change of the front tab rather than a no-op on one Chrome already
    // considers active.
    await fetch(`${browser.endpoint}/json/activate/${page.targetId}`).catch(() => undefined);
    await sleep(100);
    await fetch(`${browser.endpoint}/json/activate/${browser.frontTargetId}`).catch(() => undefined);
    await sleep(200);
    seen = await page.evaluate<string>(`document.visibilityState`);
    if (seen === "hidden") return;
  }
  throw new Error(`could not background the run page (visibilityState stayed "${seen}")`);
}

/** Proof that this page is in the state the defect needs: no frames, so no rAF. */
async function rafIsSuspended(page: Page): Promise<boolean> {
  return page.evaluate<boolean>(
    `new Promise(r=>{let fired=false;requestAnimationFrame(()=>{fired=true;r(false)});setTimeout(()=>{if(!fired)r(true)},1500)})`,
  );
}

/** Wait until the Home (canvas) surface has rendered at all. */
async function waitForHome(page: Page, budgetMs = 20_000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < budgetMs) {
    if (await page.evaluate<boolean>(`!!document.querySelector('.ov-hd .t-hero')`)) { await sleep(400); return; }
    await sleep(150);
  }
  throw new Error("home surface never rendered");
}

/**
 * What the OPERATOR can see on Home. Read from the DOM only — Home is the
 * "canvas" the first-demo presenter leaves open, and its triage answer is
 * built from each run's cached DETAIL projection, not from its summary alone.
 */
interface Home { hero: string; lead: string; sections: string[]; cards: string[]; }
const READ_HOME = `(() => ({
  hero:     (document.querySelector('.ov-hd .t-hero')||{}).textContent || '',
  lead:     (document.querySelector('.ov-hd .t-lead')||{}).textContent || '',
  sections: [...document.querySelectorAll('.ov .sec-hd .t-cap')].map(e=>e.textContent.trim()),
  cards:    [...document.querySelectorAll('.ov .attn, .ov .live, .ov .stack')].map(e=>e.textContent.replace(/\\s+/g,' ').trim()),
}))()`;
const readHome = (page: Page) => page.evaluate<Home>(READ_HOME);

async function waitForHomeWhere(page: Page, pred: (h: Home) => boolean, budgetMs = CONVERGE_BUDGET_MS) {
  const t0 = Date.now();
  let last = await readHome(page);
  while (Date.now() - t0 < budgetMs) {
    last = await readHome(page);
    if (pred(last)) return { ok: true, ms: Date.now() - t0, home: last };
    await sleep(100);
  }
  return { ok: false, ms: Date.now() - t0, home: last };
}

/** Wait until the run surface has rendered at all. */
async function waitForSurface(page: Page, budgetMs = 20_000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < budgetMs) {
    if (await page.evaluate<boolean>(`!!document.querySelector('.rhead')`)) { await sleep(400); return; }
    await sleep(150);
  }
  throw new Error("run surface never rendered");
}

/**
 * What the OPERATOR can see. Read from the DOM only — deliberately not from
 * `app`, because the whole defect was app state being right while the DOM was
 * wrong.
 */
interface Surface {
  badge: string;
  freshness: string;
  facts: string[];
  incident: boolean;
  taskRows: string[];
  title: string;
}
const READ_SURFACE = `(() => ({
  badge:     (document.querySelector('.rhead .side .w')||{}).textContent || '',
  freshness: [...document.querySelectorAll('.rhead .facts .st .w')].pop()?.textContent || '',
  facts:     [...document.querySelectorAll('.rhead .facts .f')].map(f=>f.textContent.trim().replace(/\\s+/g,' ')),
  incident:  !!document.querySelector('.chain'),
  taskRows:  [...document.querySelectorAll('.task')].map(e=>e.getAttribute('data-task')||''),
  title:     (document.querySelector('.rhead h1.goal')||{}).textContent || '',
}))()`;
const readSurface = (page: Page) => page.evaluate<Surface>(READ_SURFACE);

async function waitForSurfaceWhere(page: Page, pred: (s: Surface) => boolean, budgetMs = CONVERGE_BUDGET_MS) {
  const t0 = Date.now();
  let last = await readSurface(page);
  while (Date.now() - t0 < budgetMs) {
    last = await readSurface(page);
    if (pred(last)) return { ok: true, ms: Date.now() - t0, surface: last };
    await sleep(100);
  }
  return { ok: false, ms: Date.now() - t0, surface: last };
}

// ── the real dashboard, over a real audit log ──────────────────────────────
interface ServerHandle { child: ChildProcess; port: number; tmpDir: string; logPath: string; aegisDir: string; }

function appendExternally(logPath: string, executionId: string, events: [string, Record<string, unknown>][]): void {
  const dist = join(__dirname, "../dist/audit-log.js");
  const script = `
    const { AuditLog } = await import(${JSON.stringify(dist)});
    const log = new AuditLog(${JSON.stringify(logPath)}, ${JSON.stringify(HMAC_SECRET)});
    for (const [name, fields] of ${JSON.stringify(events)}) log.append(name, ${JSON.stringify(executionId)}, fields);
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8", env: { ...process.env, AEGIS_HMAC_SECRET: HMAC_SECRET },
  });
  if (r.status !== 0) throw new Error(`external append failed: ${r.stderr}`);
}

function spawnCanvas(extraEnv: Record<string, string> = {}, projectName = "browser-live-project", multiProject = false): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-browser-live-"));
    const aegisDir = join(tmpDir, ".aegis");
    mkdirSync(aegisDir, { recursive: true });
    // A multi-project root uses the projects/<name>/ layout for EVERY project,
    // including the one the dashboard is started on — a half-migrated root
    // (a legacy top-level log plus a projects/ dir) is not a shape the product
    // ever produces, and resolving one is not what this test is about.
    const logDir = multiProject ? join(aegisDir, "projects", projectName) : aegisDir;
    if (multiProject) mkdirSync(logDir, { recursive: true });
    const logPath = join(logDir, "audit-log.jsonl");
    writeFileSync(join(aegisDir, "keyfile"), HMAC_SECRET, { mode: 0o600 });

    const child = spawn(process.execPath, [SERVER_BIN, "--canvas", "--no-open"], {
      cwd: tmpDir,
      env: {
        ...process.env,
        AEGIS_ROOT: aegisDir,
        AEGIS_AUDIT_LOG: logPath,
        AEGIS_APPROVALS_DIR: join(aegisDir, "approvals"),
        AEGIS_HMAC_SECRET: HMAC_SECRET,
        AEGIS_PROJECT_NAME: projectName,
        // A projects/<name>/ root must also name the ACTIVE project, or the
        // projects API reports "default" and the UI asks for a log that is not
        // the one this server is streaming.
        ...(multiProject ? { AEGIS_PROJECT: projectName } : {}),
        AEGIS_DASHBOARD_TOKEN: TOKEN,
        AEGIS_TAILER_RECONCILE_MS: "150",
        // A browser IS connected in these tests; the idle shutdown must not
        // race a deliberate pause between assertions.
        AEGIS_BROWSER_IDLE_GRACE_MS: "600000",
        ...extraEnv,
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
          if (info.url && info.port) { clearTimeout(timer); resolve({ child, port: info.port, tmpDir, logPath, aegisDir }); return; }
        } catch { /* not the banner line */ }
      }
    });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

const RUNNING_SEED = (nodes: string[]): [string, Record<string, unknown>][] => [
  ["PLAN_CREATED", { goal: "Publish the corrected month-end close to the finance data mart.",
    risk_level: "L3", node_count: nodes.length, nodes, approved_by: "auto" }],
  ["EXECUTION_STARTED", { node_count: nodes.length }],
  ["NODE_STARTED", { node_id: nodes[0], node_name: "Rebuild the reconciliation snapshot", node_type: "code",
    model: "claude-opus-5", model_tier: "opus", harness: "claude-code", estimated_tokens: 33000 }],
];

const FAILURE = (nodeId: string, blockedId: string): [string, Record<string, unknown>][] => [
  ["NODE_FAILED", { node_id: nodeId, node_name: "Rebuild the reconciliation snapshot",
    error: "Snapshot rebuild aborted: statement timeout while holding a lock on fee_line." }],
  ["NODE_BLOCKED", { node_id: blockedId, node_name: "Re-run reconciliation", reason: "upstream_failed", blocked_by: nodeId }],
];

// ── lifecycle ──────────────────────────────────────────────────────────────
/**
 * A FRESH browser per scenario.
 *
 * Backgrounding is done through Chrome's own tab activation, and re-activating
 * targets in a long-lived headless browser is not reliable once tabs have been
 * closed and reopened — the second scenario's page simply stays visible, which
 * would silently stop exercising the defect. A browser per scenario costs about
 * a second and makes the precondition deterministic; the tests assert it
 * explicitly either way.
 */
let browser: Browser | null = null;
const browsers: Browser[] = [];
const servers: ServerHandle[] = [];
const pages: Page[] = [];

async function withServer(extraEnv: Record<string, string> = {}, projectName?: string, multiProject?: boolean) {
  const s = await spawnCanvas(extraEnv, projectName, multiProject);
  servers.push(s);
  return s;
}
async function withPage(url: string) {
  browser = await launchChrome();
  browsers.push(browser);
  const p = await openPage(browser, url);
  pages.push(p);
  return p;
}

/** Open the run page, let it settle, then leave it open in a background tab. */
async function withBackgroundedRunPage(url: string) {
  const page = await withPage(url);
  await waitForSurface(page);
  await sendToBackground(browser!, page);
  return page;
}

afterEach(async () => {
  for (const p of pages.splice(0)) { try { await p.close(); } catch { /* gone */ } }
  for (const b of browsers.splice(0)) {
    try { b.proc.kill(); } catch { /* gone */ }
    try { rmSync(b.userDataDir, { recursive: true, force: true }); } catch { /* profile debris */ }
  }
  browser = null;
  for (const s of servers.splice(0)) {
    try { s.child.kill(); } catch { /* gone */ }
    try { rmSync(s.tmpDir, { recursive: true, force: true }); } catch { /* gone */ }
  }
});

afterAll(async () => {
  for (const b of browsers.splice(0)) {
    try { b.proc.kill(); } catch { /* gone */ }
    try { rmSync(b.userDataDir, { recursive: true, force: true }); } catch { /* profile debris */ }
  }
  browser = null;
});

describe.skipIf(!CAN_RUN)("BROWSER-LIVE — rendered DOM converges on canonical truth", () => {
  it("BROWSER-LIVE-01: an open browser shows Failed / Not running after an external failure, with no reload and no navigation", async () => {
    // The fs.watch fast path is silenced, so ONLY server reconciliation can
    // carry the events — the bounded liveness mechanism an earlier fix added.
    const server = await withServer({ AEGIS_TAILER_DISABLE_WATCH: "1" });
    const exec = "11111111-1111-4111-8111-111111111111";
    appendExternally(server.logPath, exec, RUNNING_SEED(["n1", "n2", "n3"]));
    await sleep(600);

    const page = await withBackgroundedRunPage(`http://127.0.0.1:${server.port}/#/run/${exec}`);
    // PRECONDITION — the page is not producing frames. This is the exact
    // condition under which the baseline froze while claiming to be Live.
    expect(await page.evaluate<string>(`document.visibilityState`)).toBe("hidden");
    expect(await rafIsSuspended(page), "rAF still runs here; this run is not exercising the defect").toBe(true);

    const before = await readSurface(page);
    expect(before.badge).toMatch(/Working/i);
    expect(before.freshness).toMatch(/Live/i);
    expect(before.incident).toBe(false);

    // From this point on, nothing may navigate or reload the page.
    page.markSettled();

    appendExternally(server.logPath, exec, FAILURE("n1", "n2"));

    const converged = await waitForSurfaceWhere(page, (s) => s.incident || /fail/i.test(s.badge));
    expect(converged.ok, `DOM never converged within ${CONVERGE_BUDGET_MS}ms; last surface: ${JSON.stringify(converged.surface)}`).toBe(true);

    const after = converged.surface;
    expect(after.badge).toMatch(/Fail/i);
    expect(after.freshness).toMatch(/Not running/i);
    expect(after.incident).toBe(true);
    expect(after.facts.join(" ")).toMatch(/failed/i);
    expect(after.facts.join(" ")).toMatch(/blocked/i);

    // navigation count = 0, reload count = 0
    expect(page.navigations()).toBe(0);
  }, 90_000);

  it("BROWSER-LIVE-02: a positive external transition updates running state, and a terminal one converges to incident — both without reload", async () => {
    const server = await withServer({ AEGIS_TAILER_DISABLE_WATCH: "1" });
    const exec = "22222222-2222-4222-8222-222222222222";
    appendExternally(server.logPath, exec, RUNNING_SEED(["n1", "n2", "n3"]));
    await sleep(600);

    const page = await withBackgroundedRunPage(`http://127.0.0.1:${server.port}/#/run/${exec}`);
    const before = await readSurface(page);
    expect(before.facts.join(" ")).toMatch(/working\s*1|working1/i);
    page.markSettled();

    // POSITIVE: a second task starts. The working count must rise on its own.
    appendExternally(server.logPath, exec, [["NODE_STARTED", { node_id: "n2", node_name: "Re-run reconciliation",
      node_type: "code", model: "claude-sonnet-5", model_tier: "sonnet", harness: "claude-code", estimated_tokens: 12000 }]]);

    const running = await waitForSurfaceWhere(page, (s) => /working\s*2|working2/i.test(s.facts.join(" ")));
    expect(running.ok, `running state never updated; last: ${JSON.stringify(running.surface)}`).toBe(true);
    expect(running.surface.badge).toMatch(/Working/i);
    expect(running.surface.freshness).toMatch(/Live/i);

    // TERMINAL: the run then fails.
    appendExternally(server.logPath, exec, FAILURE("n1", "n3"));
    const failed = await waitForSurfaceWhere(page, (s) => s.incident || /fail/i.test(s.badge));
    expect(failed.ok, `incident never appeared; last: ${JSON.stringify(failed.surface)}`).toBe(true);
    expect(failed.surface.incident).toBe(true);
    expect(failed.surface.freshness).toMatch(/Not running/i);

    expect(page.navigations()).toBe(0);
  }, 90_000);

  it("BROWSER-LIVE-03: with a healthy fs.watch AND reconciliation, the DOM converges exactly once — no duplicate rows, no double-counted facts", async () => {
    // No AEGIS_TAILER_DISABLE_WATCH: both liveness mechanisms are live at once.
    const server = await withServer();
    const exec = "33333333-3333-4333-8333-333333333333";
    appendExternally(server.logPath, exec, RUNNING_SEED(["n1", "n2", "n3"]));
    await sleep(600);

    const page = await withBackgroundedRunPage(`http://127.0.0.1:${server.port}/#/run/${exec}`);
    page.markSettled();

    appendExternally(server.logPath, exec, FAILURE("n1", "n2"));
    const converged = await waitForSurfaceWhere(page, (s) => s.incident || /fail/i.test(s.badge));
    expect(converged.ok, `DOM never converged; last: ${JSON.stringify(converged.surface)}`).toBe(true);

    // Let both mechanisms have several more chances to double-apply.
    await sleep(1500);
    const after = await readSurface(page);

    // Counters remain correct: exactly one failed, exactly one blocked.
    const facts = after.facts.join(" ");
    expect(facts).toMatch(/failed\s*1|failed1/i);
    expect(facts).toMatch(/blocked\s*1|blocked1/i);
    expect(facts).not.toMatch(/failed\s*2|failed2/i);

    // No duplicate task rendering: each node id appears at most once.
    const ids = after.taskRows.filter((r) => r.length > 0);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeLessThanOrEqual(3);

    // The canonical projection and the DOM agree.
    const canonical = await (await fetch(`http://127.0.0.1:${server.port}/api/execution/${exec}`)).json() as { nodes: Record<string, { status: string }> };
    expect(canonical.nodes.n1?.status).toBe("FAILED");
    expect(canonical.nodes.n2?.status).toBe("BLOCKED");

    expect(page.navigations()).toBe(0);
  }, 90_000);

  it("BROWSER-LIVE-04: another project's canonical events cannot mutate this project's open screen, and this project's own events are still accepted", async () => {
    const server = await withServer({ AEGIS_TAILER_DISABLE_WATCH: "1" }, "browser-live-project", true);
    // A SECOND project under the same AEGIS_ROOT — real canonical events, a
    // different log. The dashboard streams the project it was started on; this
    // asserts the boundary, and does not extend it.
    const otherDir = join(server.aegisDir, "projects", "other-project");
    mkdirSync(otherDir, { recursive: true });
    const otherLog = join(otherDir, "audit-log.jsonl");

    const mine = "44444444-4444-4444-8444-444444444444";
    const theirs = "55555555-5555-4555-8555-555555555555";
    appendExternally(server.logPath, mine, RUNNING_SEED(["n1", "n2", "n3"]));
    appendExternally(otherLog, theirs, RUNNING_SEED(["x1", "x2"]));
    await sleep(600);

    const page = await withBackgroundedRunPage(`http://127.0.0.1:${server.port}/#/run/${mine}`);
    const before = await readSurface(page);
    expect(before.badge).toMatch(/Working/i);
    page.markSettled();

    // The OTHER project fails. This screen must not move.
    appendExternally(otherLog, theirs, FAILURE("x1", "x2"));
    await sleep(2000);
    const untouched = await readSurface(page);
    expect(untouched.incident).toBe(false);
    expect(untouched.badge).toMatch(/Working/i);
    expect(untouched.facts).toEqual(before.facts);

    // A valid event for THIS project is not discarded by the same guard.
    appendExternally(server.logPath, mine, FAILURE("n1", "n2"));
    const converged = await waitForSurfaceWhere(page, (s) => s.incident || /fail/i.test(s.badge));
    expect(converged.ok, `own-project event was discarded; last: ${JSON.stringify(converged.surface)}`).toBe(true);
    expect(converged.surface.incident).toBe(true);

    expect(page.navigations()).toBe(0);
  }, 90_000);

  it("BROWSER-LIVE-05: after switching runs, a late frame for the previous run leaves the screen alone, and the current run still updates", async () => {
    const server = await withServer({ AEGIS_TAILER_DISABLE_WATCH: "1" });
    const runA = "66666666-6666-4666-8666-666666666666";
    const runB = "77777777-7777-4777-8777-777777777777";
    appendExternally(server.logPath, runA, RUNNING_SEED(["a1", "a2", "a3"]));
    appendExternally(server.logPath, runB, RUNNING_SEED(["b1", "b2", "b3"]));
    await sleep(600);

    const page = await withBackgroundedRunPage(`http://127.0.0.1:${server.port}/#/run/${runA}`);
    page.markSettled();

    // Switch to run B in-app — a hash route change, not a document navigation.
    await page.evaluate(`location.hash = '#/run/${runB}'`);
    await sleep(1200);
    const onB = await readSurface(page);
    expect(onB.badge).toMatch(/Working/i);
    expect(onB.incident).toBe(false);
    expect(await page.evaluate<string>(`app.runId`)).toBe(runB);

    // Run A fails. Run B's screen must be untouched.
    appendExternally(server.logPath, runA, FAILURE("a1", "a2"));
    await sleep(2000);
    const stillB = await readSurface(page);
    expect(stillB.incident).toBe(false);
    expect(stillB.badge).toMatch(/Working/i);
    expect(await page.evaluate<string>(`app.runId`)).toBe(runB);

    // Run B's own transition still lands.
    appendExternally(server.logPath, runB, FAILURE("b1", "b2"));
    const converged = await waitForSurfaceWhere(page, (s) => s.incident || /fail/i.test(s.badge));
    expect(converged.ok, `current run's event was discarded; last: ${JSON.stringify(converged.surface)}`).toBe(true);
    expect(converged.surface.incident).toBe(true);

    // A hash route change is not a document navigation: still zero reloads.
    expect(page.navigations()).toBe(0);
  }, 90_000);
});

/**
 * The plan gate seed: a run that exists, has a plan, and is waiting for a
 * TERMINAL decision. Nothing has started — exactly the state the first-demo
 * dashboard is opened on.
 */
const AWAITING_SEED = (nodes: string[]): [string, Record<string, unknown>][] => [
  ["PLAN_CREATED", { goal: "Harden parsePort so it accepts only integers from 1 through 65535.",
    risk_level: "L2", node_count: nodes.length, nodes, plan_hash: "ph" }],
  // WP-3 R4 (EXT-01): runtime-realistic gate — the runtime writes the bound request before the decision.
  ["SCHEDULE_DECISION", { gate: "plan_approval", outcome: "pending", plan_hash: "ph", decision_id: "dv" }],
];

/**
 * What the terminal approval + `aegis run` actually append. The dashboard is
 * an observer here: it never approves, and this test never posts to it.
 */
const TERMINAL_APPROVAL_AND_START = (nodes: string[]): [string, Record<string, unknown>][] => [
  // WP-3 R4 (EXT-01): runtime-realistic gate — the runtime writes the bound request before the decision.
  ["SCHEDULE_DECISION", { gate: "plan_approval", outcome: "approved", source: "terminal", plan_hash: "ph", decision_id: "dv" }],
  ["EXECUTION_STARTED", { node_count: nodes.length, plan_hash: "ph", decision_id: "dv" }],
  ["NODE_STARTED", { node_id: nodes[0], node_name: "Harden parsePort", node_type: "code",
    model: "claude-haiku-4-5-20251001", model_tier: "haiku", harness: "claude-code", estimated_tokens: 4000 }],
];

const COMPLETION = (nodes: string[]): [string, Record<string, unknown>][] => [
  ...nodes.slice(1).flatMap((id, i): [string, Record<string, unknown>][] => [
    ["NODE_COMPLETED", { node_id: nodes[i], node_name: `Task ${i + 1}`, status: "completed",
      tokens_used: 1200, input_tokens: 30, output_tokens: 1170, tokens_estimated: false,
      model: "claude-haiku-4-5-20251001", model_tier: "haiku", harness: "claude",
      cost_usd: 0.0048, duration_seconds: 18, output_preview: `Task ${i + 1} output.` }],
    ["NODE_STARTED", { node_id: id, node_name: `Task ${i + 2}`, node_type: "code",
      model: "claude-haiku-4-5-20251001", model_tier: "haiku", harness: "claude", estimated_tokens: 4000 }],
  ]),
  ["NODE_COMPLETED", { node_id: nodes[nodes.length - 1], node_name: `Task ${nodes.length}`, status: "completed",
    tokens_used: 1234, input_tokens: 18, output_tokens: 1216, tokens_estimated: false,
    model: "claude-haiku-4-5-20251001", model_tier: "haiku", harness: "claude",
    cost_usd: 0.0048, duration_seconds: 17, output_preview: "Delivery summary." }],
  ["COST_SUMMARY", { total_input_tokens: 170, total_output_tokens: 7554, total_cost_usd: 0.030352,
    by_model: { "claude-haiku-4-5-20251001": { tokens: 7724, cost: 0.030352, node_count: nodes.length } },
    by_harness: { claude: { tokens: 7724, cost: 0.030352, node_count: nodes.length } },
    by_provider: {}, estimated_fraction: 0 }],
  // The demo's real audit tail: every node's static layer failed, so Layer 2
  // was never owed, and the consistency layer reported an execution-wide
  // finding against the synthetic node id "*".
  ...nodes.flatMap((id): [string, Record<string, unknown>][] => [
    ["AUDIT_FAIL", { node_id: id, audit_layer: "static", checks_passed: ["non_empty", "min_length"],
      checks_failed: ["no_errors"], reason: "Output contains a raw error string",
      remediation_action: "human_required", remediation_reason: "Major quality issues found that require human judgment." }],
    ["AUDIT_SKIPPED", { node_id: id, audit_layer: "llm_judge", verification_state: "SKIPPED",
      reason_code: "precondition_failed_static", reason: "static audit precondition failed; Layer-2 verification was not owed",
      required_layers: ["static", "consistency"], layers_run: ["static"] }],
  ]),
  ["AUDIT_FAIL", { node_id: "*", audit_layer: "consistency",
    issues: [{ type: "contradiction", nodeIds: [nodes[1], nodes[3] ?? nodes[0]], description: "Potential contradiction between two outputs." }],
    remediation_action: "auto_fix", remediation_reason: "Auto-fixed 0 static check(s) and 0 minor LLM issue(s)." }],
  ["EXECUTION_COMPLETED", { total_tokens: 0, duration_seconds: 116.762, nodes_completed: nodes.length, nodes_failed: 0 }],
];
/**
 * D0-C: the first-demo transition, end to end, on ONE already-open page.
 *
 * The demo blocker was not a failure path — those are covered above. It was the
 * SUCCESS path: a dashboard opened at the plan gate, left open across a
 * terminal approval and a real execution, that never left its pre-approval /
 * running projection until the dashboard was restarted.
 *
 * Every state change here is external and authoritative (an append to the
 * canonical audit log by a separate process), exactly as terminal approval and
 * `aegis run` produce it. The dashboard is never asked to approve anything.
 */
describe.skipIf(!CAN_RUN)("BROWSER-LIVE — the first-demo lifecycle converges on one open page", () => {
  it("BROWSER-LIVE-06: waiting → running → completed on an already-open page, with no reload and no restart", async () => {
    const server = await withServer({ AEGIS_TAILER_DISABLE_WATCH: "1" }, "first-demo-project", true);
    const exec = "88888888-8888-4888-8888-888888888888";
    const nodes = ["n1", "n2", "n3", "n4", "n5"];
    appendExternally(server.logPath, exec, AWAITING_SEED(nodes));
    await sleep(600);

    const page = await withBackgroundedRunPage(`http://127.0.0.1:${server.port}/#/run/${exec}`);
    expect(await page.evaluate<string>(`document.visibilityState`)).toBe("hidden");

    // WAITING — the state the presenter opens the dashboard on.
    const waiting = await readSurface(page);
    expect(waiting.badge).toMatch(/Awaiting terminal approval/i);

    // From here on nothing may navigate, reload, or restart anything.
    page.markSettled();

    // RUNNING — a terminal approval happened elsewhere and execution began.
    appendExternally(server.logPath, exec, TERMINAL_APPROVAL_AND_START(nodes));
    const running = await waitForSurfaceWhere(page, (s) => /Working/i.test(s.badge));
    expect(running.ok, `never reached running; last: ${JSON.stringify(running.surface)}`).toBe(true);
    expect(running.surface.freshness).toMatch(/Live/i);

    // COMPLETED — the real workers finished and the run reached its terminal state.
    appendExternally(server.logPath, exec, COMPLETION(nodes));
    const done = await waitForSurfaceWhere(page, (s) => /Finished/i.test(s.badge));
    expect(done.ok, `never reached completed; last: ${JSON.stringify(done.surface)}`).toBe(true);
    expect(done.surface.freshness).toMatch(/Settled/i);
    expect(done.surface.facts.join(" ")).toMatch(/done\s*5|done5/i);

    // The canonical projection agrees — the DOM is not ahead of or behind it.
    const canonical = await (await fetch(`http://127.0.0.1:${server.port}/api/execution/${exec}`)).json() as { phase: string };
    expect(canonical.phase).toBe("complete");

    // No reload, no navigation. (The dashboard process was never restarted:
    // `server` is the same child throughout.)
    expect(page.navigations()).toBe(0);
  }, 120_000);
});

/**
 * D0-C: the SAME blocker, on the surface the demo actually leaves open.
 *
 * Home classifies every run from its cached DETAIL projection
 * (`app.runDetail[executionId]`). The canvas stream refreshed the SUMMARY on
 * every push but only ever fetched a detail that was MISSING, so a run whose
 * detail was cached at the plan gate kept its pre-approval projection for the
 * life of the page: Home went on saying "awaiting terminal approval" through
 * the whole execution and after it completed, and only a restart or a reload
 * corrected it.
 */
describe.skipIf(!CAN_RUN)("BROWSER-LIVE — Home converges on the run's canonical state", () => {
  it("BROWSER-LIVE-07: an open Home leaves the approval queue and shows the run settled, with no reload and no restart", async () => {
    const server = await withServer({ AEGIS_TAILER_DISABLE_WATCH: "1" }, "first-demo-project", true);
    const exec = "99999999-9999-4999-8999-999999999999";
    const nodes = ["n1", "n2", "n3", "n4", "n5"];
    appendExternally(server.logPath, exec, AWAITING_SEED(nodes));
    await sleep(600);

    const page = await withPage(`http://127.0.0.1:${server.port}/#/`);
    await waitForHome(page);
    await sendToBackground(browser!, page);

    const waitingH = await waitForHomeWhere(page, (h) => /awaiting terminal approval/i.test(h.hero));
    expect(waitingH.ok, `Home never showed the plan gate; last: ${JSON.stringify(waitingH.home)} detail: ${await page.evaluate<string>("JSON.stringify(Object.keys(app.runDetail||{}))")} runs: ${await page.evaluate<string>("JSON.stringify((app.runs||[]).map(r=>[r.executionId,r.status]))")}`).toBe(true);
    const waiting = waitingH.home;
    expect(waiting.sections.join(" | ")).toMatch(/Awaiting terminal approval/i);

    page.markSettled();

    // Terminal approval + real execution, appended externally.
    appendExternally(server.logPath, exec, TERMINAL_APPROVAL_AND_START(nodes));
    const running = await waitForHomeWhere(page, (h) => !/awaiting terminal approval/i.test(h.hero));
    expect(running.ok, `Home stayed in the approval queue; last: ${JSON.stringify(running.home)}`).toBe(true);
    expect(running.home.hero).toMatch(/in progress/i);

    // Completion.
    appendExternally(server.logPath, exec, COMPLETION(nodes));
    const done = await waitForHomeWhere(page, (h) => /Recently settled/i.test(h.sections.join(" | ")));
    expect(done.ok, `Home never showed the run settled; last: ${JSON.stringify(done.home)}`).toBe(true);
    // The plan gate is gone from Home: no card still offers the pre-approval
    // "Review plan" action, and the run is listed among the settled ones.
    expect(done.home.cards.join(" | ")).not.toMatch(/Review plan/i);
    expect(done.home.cards.join(" | ")).not.toMatch(/tasks planned/i);

    expect(page.navigations()).toBe(0);
  }, 120_000);
});
