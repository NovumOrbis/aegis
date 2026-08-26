/**
 * BROWSER-CKPT — canonical checkpoint truth must reach the already-open
 * Recovery UI without a reload.
 *
 * The previously confirmed P2: the server emits { type:"checkpoints",
 * checkpoints:[...] } on every NODE_COMPLETED event, but handleRunMessage()
 * had no corresponding branch. An already-open page therefore kept
 * app.checkpoints from the initial snapshot (usually []) while canonical
 * state had moved on.
 *
 * When the run later failed, the Recovery (Impact) panel rendered using the
 * stale empty list and claimed "no resumable checkpoint was recorded" — a
 * false positive operator assertion. A reload corrected it.
 *
 * These tests drive a REAL browser and assert on the DOM. The full chain:
 *
 *   external child process → canonical audit log → dashboard LogTailer →
 *   projection → SSE → browser EventSource → handleRunMessage →
 *   app.checkpoints → scheduleRender → DOM
 *
 * DOM note: the Recovery section with `.ckpt` buttons is inside
 * impactPanel(), which only renders when mode === 'incident' (run failed).
 * Tests that assert on `.ckpt` buttons must first trigger a failure so that
 * the panel is present. The key invariant is that `app.checkpoints` is
 * populated via live SSE BEFORE the failure, so the impact panel shows
 * the correct checkpoint when it first renders.
 */

import { describe, it, expect, afterAll, afterEach } from "vitest";
import {
  mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync, readFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, spawn, spawnSync } from "child_process";

const SERVER_BIN  = join(__dirname, "../bin/aegis-dashboard.js");
const HMAC_SECRET = "ckpt-freshness-test-secret";
const TOKEN       = "ckpt-freshness-token";
const STARTUP_TIMEOUT_MS = 15_000;
const CONVERGE_BUDGET_MS = 10_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ── Chrome discovery ────────────────────────────────────────────────────────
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

// ── minimal CDP client ──────────────────────────────────────────────────────
interface Browser {
  proc: ChildProcess;
  endpoint: string;
  userDataDir: string;
  frontTargetId: string;
}

async function launchChrome(): Promise<Browser> {
  const userDataDir = mkdtempSync(join(tmpdir(), "aegis-ckpt-profile-"));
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
      if (port?.trim()) {
        try {
          const v = await fetch(`http://127.0.0.1:${port.trim()}/json/version`);
          if (v.ok) {
            const endpoint = `http://127.0.0.1:${port.trim()}`;
            const front = await (
              await fetch(`${endpoint}/json/new?about:blank`, { method: "PUT" })
            ).json() as { id: string };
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
  navigations(): number;
  markSettled(): void;
  targetId: string;
  close(): Promise<void>;
}

async function openPage(browser: Browser, url: string): Promise<Page> {
  const target = await (
    await fetch(`${browser.endpoint}/json/new?about:blank`, { method: "PUT" })
  ).json() as { id: string; webSocketDebuggerUrl: string };
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map<
    number,
    (m: { error?: { message: string }; result?: Record<string, unknown> }) => void
  >();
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
      pending.set(id, (m) =>
        m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result ?? {}));
      ws.send(JSON.stringify({ id, method, params }));
    });

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride",
    { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url });

  const page: Page = {
    send,
    async evaluate<T>(expression: string): Promise<T> {
      const r = await send("Runtime.evaluate",
        { expression, returnByValue: true, awaitPromise: true });
      const res = r.result as { value?: T; subtype?: string; description?: string };
      if (res?.subtype === "error") throw new Error(String(res.description));
      return res?.value as T;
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

async function sendToBackground(browser: Browser, page: Page): Promise<void> {
  const t0 = Date.now();
  let seen = "";
  while (Date.now() - t0 < 8_000) {
    await fetch(`${browser.endpoint}/json/activate/${page.targetId}`).catch(() => undefined);
    await sleep(100);
    await fetch(`${browser.endpoint}/json/activate/${browser.frontTargetId}`).catch(() => undefined);
    await sleep(200);
    seen = await page.evaluate<string>(`document.visibilityState`);
    if (seen === "hidden") return;
  }
  throw new Error(`could not background page (visibilityState stayed "${seen}")`);
}

/** Read checkpoint-relevant DOM state. */
interface CkptSurface {
  ckptButtons: number;
  recoveryText: string;
  badge: string;
  incident: boolean;
}

const READ_CKPT = `(() => ({
  ckptButtons: document.querySelectorAll('.ckpt').length,
  recoveryText: (() => {
    const el = document.querySelector('.ctx');
    return el ? el.textContent.replace(/\\s+/g,' ').trim().slice(0,300) : '';
  })(),
  badge:    (document.querySelector('.rhead .side .w')||{}).textContent || '',
  incident: !!document.querySelector('.chain'),
}))()`;

async function waitForWhere<T>(
  page: Page,
  read: () => Promise<T>,
  pred: (s: T) => boolean,
  budgetMs = CONVERGE_BUDGET_MS,
): Promise<{ ok: boolean; ms: number; surface: T }> {
  const t0 = Date.now();
  let last = await read();
  while (Date.now() - t0 < budgetMs) {
    last = await read();
    if (pred(last)) return { ok: true, ms: Date.now() - t0, surface: last };
    await sleep(100);
  }
  return { ok: false, ms: Date.now() - t0, surface: last };
}

// ── dashboard server factory ───────────────────────────────────────────────
interface ServerHandle {
  child: ChildProcess;
  port: number;
  tmpDir: string;
  logPath: string;
  aegisDir: string;
}

function spawnCanvas(extraEnv: Record<string, string> = {}): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-ckpt-fresh-"));
    const aegisDir = join(tmpDir, ".aegis");
    mkdirSync(aegisDir, { recursive: true });
    const logPath = join(aegisDir, "audit-log.jsonl");
    writeFileSync(join(aegisDir, "keyfile"), HMAC_SECRET, { mode: 0o600 });

    const child = spawn(process.execPath, [SERVER_BIN, "--canvas", "--no-open"], {
      cwd: tmpDir,
      env: {
        ...process.env,
        AEGIS_ROOT: aegisDir,
        AEGIS_AUDIT_LOG: logPath,
        AEGIS_APPROVALS_DIR: join(aegisDir, "approvals"),
        AEGIS_HMAC_SECRET: HMAC_SECRET,
        AEGIS_PROJECT_NAME: "ckpt-freshness-project",
        AEGIS_DASHBOARD_TOKEN: TOKEN,
        AEGIS_TAILER_RECONCILE_MS: "150",
        AEGIS_BROWSER_IDLE_GRACE_MS: "600000",
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("server startup timed out"));
    }, STARTUP_TIMEOUT_MS);
    let stdout = "";
    child.stdout?.on("data", (c: Buffer) => {
      stdout += c.toString();
      for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        try {
          const info = JSON.parse(line);
          if (info.url && info.port) {
            clearTimeout(timer);
            resolve({ child, port: info.port, tmpDir, logPath, aegisDir });
            return;
          }
        } catch { /* not banner */ }
      }
    });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

function appendExternally(
  logPath: string,
  executionId: string,
  events: [string, Record<string, unknown>][],
): void {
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

// ── canonical event sequences ──────────────────────────────────────────────
function RUNNING_SEED(nodes: string[]): [string, Record<string, unknown>][] {
  return [
    ["PLAN_CREATED", {
      goal: "Compile the quarterly ledger reconciliation report.",
      risk_level: "L2", node_count: nodes.length, nodes, approved_by: "auto",
    }],
    ["EXECUTION_STARTED", { node_count: nodes.length }],
    ["NODE_STARTED", {
      node_id: nodes[0], node_name: "Extract source data",
      node_type: "code", model: "claude-opus-5", model_tier: "opus",
      harness: "claude-code", estimated_tokens: 20000,
    }],
  ];
}

/** NODE_COMPLETED triggers {type:"checkpoints"} emission from the server. */
function COMPLETE(nodeId: string, nodeName = "Extract source data"): [string, Record<string, unknown>][] {
  return [["NODE_COMPLETED", {
    node_id: nodeId, node_name: nodeName,
    tokens_used: 18500, input_tokens: 14000, output_tokens: 4500,
    cost_usd: 0.17, model: "claude-opus-5",
  }]];
}

function FAIL(failedId: string, blockedId: string, failedName = "Cross-validate totals"): [string, Record<string, unknown>][] {
  return [
    ["NODE_FAILED", {
      node_id: failedId, node_name: failedName,
      error: "Constraint violation: row count mismatch.",
    }],
    ["NODE_BLOCKED", {
      node_id: blockedId, node_name: "Publish to mart",
      reason: "upstream_failed", blocked_by: failedId,
    }],
  ];
}

// ── lifecycle ──────────────────────────────────────────────────────────────
const browsers: Browser[] = [];
const servers: ServerHandle[] = [];
const pages: Page[] = [];

async function withServer(extraEnv: Record<string, string> = {}) {
  const s = await spawnCanvas(extraEnv);
  servers.push(s);
  return s;
}

async function withBrowser() {
  const b = await launchChrome();
  browsers.push(b);
  return b;
}

async function withPage(b: Browser, url: string) {
  const p = await openPage(b, url);
  pages.push(p);
  return p;
}

/** Open the run page, wait for the header, then background it. */
async function openAndBackground(b: Browser, url: string): Promise<Page> {
  const p = await withPage(b, url);
  const t0 = Date.now();
  while (Date.now() - t0 < 20_000) {
    if (await p.evaluate<boolean>(`!!document.querySelector('.rhead')`)) { await sleep(300); break; }
    await sleep(150);
  }
  await sendToBackground(b, p);
  return p;
}

afterEach(async () => {
  for (const p of pages.splice(0)) { try { await p.close(); } catch { /* gone */ } }
  for (const b of browsers.splice(0)) {
    try { b.proc.kill(); } catch { /* gone */ }
    try { rmSync(b.userDataDir, { recursive: true, force: true }); } catch { /* profile debris */ }
  }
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
});

// ── tests ──────────────────────────────────────────────────────────────────
describe.skipIf(!CAN_RUN)(
  "BROWSER-CKPT — checkpoint truth reaches the DOM without reload",
  () => {

    /**
     * BROWSER-CKPT-01
     *
     * Core fix verification: open page has zero checkpoints in app state.
     * External NODE_COMPLETED arrives → live {type:"checkpoints"} message
     * → app.checkpoints populates without reload.
     *
     * This tests the app-state tier (T6→T7) which the original bug blocked.
     * DOM assertion follows: subsequent failure → Recovery panel shows the
     * checkpoint that already lived in app state. Zero navigations throughout.
     *
     * Chain: external append → LogTailer reconcile → SSE → EventSource
     *        → handleRunMessage({type:"checkpoints"}) → app.checkpoints
     *        → scheduleRender → DOM (after failure triggers incident mode)
     */
    it("BROWSER-CKPT-01: live checkpoints message populates app state; Recovery panel shows checkpoint without reload", async () => {
      const server = await withServer({ AEGIS_TAILER_DISABLE_WATCH: "1" });
      const exec = "c1111111-1111-4111-8111-111111111111";
      appendExternally(server.logPath, exec, RUNNING_SEED(["n1", "n2", "n3"]));
      await sleep(600);

      const b = await withBrowser();
      const page = await openAndBackground(b, `http://127.0.0.1:${server.port}/#/run/${exec}`);
      expect(await page.evaluate<string>(`document.visibilityState`)).toBe("hidden");

      // App state starts with zero checkpoints (no node has completed).
      const before = await page.evaluate<number>(
        `typeof app !== 'undefined' ? app.checkpoints.length : -1`,
      );
      expect(before).toBe(0);
      page.markSettled();

      // External NODE_COMPLETED → server emits {type:"checkpoints",[ckpt_n1]}.
      appendExternally(server.logPath, exec, COMPLETE("n1"));

      // T6→T7: wait for app.checkpoints to be populated via the live message.
      const appUpdated = await waitForWhere<number>(
        page,
        () => page.evaluate<number>(`typeof app !== 'undefined' ? app.checkpoints.length : 0`),
        (n) => n > 0,
      );
      expect(
        appUpdated.ok,
        `app.checkpoints never populated within ${CONVERGE_BUDGET_MS}ms (fix not active or SSE not delivered)`,
      ).toBe(true);
      expect(appUpdated.surface).toBeGreaterThanOrEqual(1);

      // The incident mode then renders the Recovery panel using the live list.
      // Append the failure to trigger incident mode.
      appendExternally(server.logPath, exec, [
        ["NODE_STARTED", {
          node_id: "n2", node_name: "Cross-validate totals",
          node_type: "code", model: "claude-opus-5", model_tier: "opus",
          harness: "claude-code", estimated_tokens: 8000,
        }],
        ...FAIL("n2", "n3"),
      ]);

      // The badge must go to Failed and the Recovery panel must show the checkpoint.
      const readSurface = () => page.evaluate<CkptSurface>(READ_CKPT);
      const failed = await waitForWhere<CkptSurface>(
        page,
        readSurface,
        (s) => /fail/i.test(s.badge),
      );
      expect(failed.ok, `Badge never showed Failed; last: ${JSON.stringify(failed.surface)}`).toBe(true);
      expect(failed.surface.ckptButtons).toBeGreaterThanOrEqual(1);
      expect(page.navigations()).toBe(0);
    }, 120_000);

    /**
     * BROWSER-CKPT-02
     *
     * Completed work + live checkpoint + later failure → Recovery panel must
     * show the checkpoint and must NOT claim "no resumable checkpoint was
     * recorded."
     *
     * This is the canonical operator scenario: a long run completes several
     * nodes, then one fails. The already-open page must show the recovery
     * option without requiring a reload.
     */
    it("BROWSER-CKPT-02: completed work + live checkpoint + failure → Recovery panel shows checkpoint, not 'no checkpoint'", async () => {
      const server = await withServer({ AEGIS_TAILER_DISABLE_WATCH: "1" });
      const exec = "c2222222-2222-4222-8222-222222222222";
      appendExternally(server.logPath, exec, RUNNING_SEED(["n1", "n2", "n3"]));
      await sleep(600);

      const b = await withBrowser();
      const page = await openAndBackground(b, `http://127.0.0.1:${server.port}/#/run/${exec}`);
      page.markSettled();

      // n1 completes — checkpoint created and delivered live.
      appendExternally(server.logPath, exec, COMPLETE("n1"));
      await sleep(600);

      // n2 then fails (while app.checkpoints already has ckpt_n1 from the live message).
      appendExternally(server.logPath, exec, [
        ["NODE_STARTED", {
          node_id: "n2", node_name: "Cross-validate totals",
          node_type: "code", model: "claude-opus-5", model_tier: "opus",
          harness: "claude-code", estimated_tokens: 8000,
        }],
        ...FAIL("n2", "n3"),
      ]);

      const readSurface = () => page.evaluate<CkptSurface>(READ_CKPT);
      const failed = await waitForWhere<CkptSurface>(
        page,
        readSurface,
        (s) => /fail/i.test(s.badge),
      );
      expect(failed.ok, `Badge never showed Failed; last: ${JSON.stringify(failed.surface)}`).toBe(true);

      // The checkpoint must be visible.
      expect(failed.surface.ckptButtons).toBeGreaterThanOrEqual(1);
      // The recovery text must NOT falsely claim there is no checkpoint.
      expect(failed.surface.recoveryText).not.toMatch(/no resumable checkpoint/i);

      expect(page.navigations()).toBe(0);
    }, 120_000);

    /**
     * BROWSER-CKPT-03
     *
     * A run that fails without any node completing has zero checkpoints.
     * The Recovery panel must not invent a Resume option.
     *
     * Canonical checkpoint absent == UI does not invent Resume.
     */
    it("BROWSER-CKPT-03: no NODE_COMPLETED → failure → Recovery panel does not invent checkpoint", async () => {
      const server = await withServer({ AEGIS_TAILER_DISABLE_WATCH: "1" });
      const exec = "c3333333-3333-4333-8333-333333333333";
      appendExternally(server.logPath, exec, RUNNING_SEED(["n1", "n2", "n3"]));
      await sleep(600);

      const b = await withBrowser();
      const page = await openAndBackground(b, `http://127.0.0.1:${server.port}/#/run/${exec}`);
      page.markSettled();

      // Direct failure without any completion — no checkpoint emitted.
      appendExternally(server.logPath, exec, [
        ["NODE_FAILED", {
          node_id: "n1", node_name: "Extract source data",
          error: "Network timeout during data extraction.",
        }],
        ["NODE_BLOCKED", { node_id: "n2", node_name: "Cross-validate totals", reason: "upstream_failed", blocked_by: "n1" }],
        ["NODE_BLOCKED", { node_id: "n3", node_name: "Publish to mart", reason: "upstream_failed", blocked_by: "n1" }],
      ]);

      const readSurface = () => page.evaluate<CkptSurface>(READ_CKPT);
      const failed = await waitForWhere<CkptSurface>(
        page,
        readSurface,
        (s) => /fail/i.test(s.badge),
      );
      expect(failed.ok, `Badge never showed Failed; last: ${JSON.stringify(failed.surface)}`).toBe(true);

      expect(failed.surface.ckptButtons).toBe(0);

      // Let any delayed messages settle.
      await sleep(800);
      const settled = await page.evaluate<CkptSurface>(READ_CKPT);
      expect(settled.ckptButtons).toBe(0);

      expect(page.navigations()).toBe(0);
    }, 120_000);

    /**
     * BROWSER-CKPT-04
     *
     * Two completed nodes each emit {type:"checkpoints"} (carrying the
     * full list, not a delta). Receiving both must not duplicate checkpoint
     * buttons — the second message replaces, not appends.
     */
    it("BROWSER-CKPT-04: duplicate checkpoint delivery produces exactly the right number of buttons, not doubled", async () => {
      const server = await withServer({ AEGIS_TAILER_DISABLE_WATCH: "1" });
      const exec = "c4444444-4444-4444-8444-444444444444";
      appendExternally(server.logPath, exec, RUNNING_SEED(["n1", "n2", "n3"]));
      await sleep(600);

      const b = await withBrowser();
      const page = await openAndBackground(b, `http://127.0.0.1:${server.port}/#/run/${exec}`);
      page.markSettled();

      // n1 completes → checkpoints: [ckpt_n1]
      appendExternally(server.logPath, exec, COMPLETE("n1"));

      // Wait for app.checkpoints to update to length 1.
      const one = await waitForWhere<number>(
        page,
        () => page.evaluate<number>(`typeof app !== 'undefined' ? app.checkpoints.length : 0`),
        (n) => n >= 1,
      );
      expect(one.ok, `app.checkpoints never reached 1; surface: ${JSON.stringify(one.surface)}`).toBe(true);

      // n2 starts and also completes → checkpoints: [ckpt_n1, ckpt_n2]
      appendExternally(server.logPath, exec, [
        ["NODE_STARTED", {
          node_id: "n2", node_name: "Cross-validate totals",
          node_type: "code", model: "claude-opus-5", model_tier: "opus",
          harness: "claude-code", estimated_tokens: 6000,
        }],
        ...COMPLETE("n2", "Cross-validate totals"),
      ]);

      // Wait for app.checkpoints to update to length 2.
      const two = await waitForWhere<number>(
        page,
        () => page.evaluate<number>(`typeof app !== 'undefined' ? app.checkpoints.length : 0`),
        (n) => n >= 2,
      );
      expect(two.ok, `app.checkpoints never reached 2; surface: ${JSON.stringify(two.surface)}`).toBe(true);

      // Now trigger failure to see the DOM.
      appendExternally(server.logPath, exec, FAIL("n3", "n3", "Publish to mart"));

      const readSurface = () => page.evaluate<CkptSurface>(READ_CKPT);
      const failed = await waitForWhere<CkptSurface>(
        page,
        readSurface,
        (s) => /fail/i.test(s.badge),
      );
      expect(failed.ok, `Badge never showed Failed; last: ${JSON.stringify(failed.surface)}`).toBe(true);

      // Let any delayed messages fully settle.
      await sleep(800);
      const final = await page.evaluate<CkptSurface>(READ_CKPT);

      // Exactly 2 buttons, not 4 (handler replaces the list, does not append).
      expect(final.ckptButtons).toBe(2);

      expect(page.navigations()).toBe(0);
    }, 120_000);

    /**
     * BROWSER-CKPT-05
     *
     * The SSE stream is scoped to one execution id. Completing a node in a
     * different execution must not cause a checkpoint button to appear in the
     * currently-viewed run's Recovery panel.
     *
     * Chain boundary: server filters SSE by execution; a foreign-execution
     * {type:"checkpoints"} message is never delivered to run A's subscriber.
     */
    it("BROWSER-CKPT-05: a foreign execution's NODE_COMPLETED does not contaminate the current run's checkpoint display", async () => {
      const server = await withServer({ AEGIS_TAILER_DISABLE_WATCH: "1" });
      const execA = "c5aaaaa5-5555-4555-8555-aaaaaaaaaaaa";
      const execB = "c5bbbbb5-5555-4555-8555-bbbbbbbbbbbb";

      // Seed both runs: A is the one the browser will open.
      appendExternally(server.logPath, execA, RUNNING_SEED(["a1", "a2"]));
      appendExternally(server.logPath, execB, RUNNING_SEED(["b1", "b2"]));
      await sleep(600);

      const b = await withBrowser();
      // Open run A.
      const page = await openAndBackground(b, `http://127.0.0.1:${server.port}/#/run/${execA}`);
      page.markSettled();

      // Complete a node in run B — the SSE stream for run A must never see it.
      appendExternally(server.logPath, execB, COMPLETE("b1"));
      await sleep(1200);

      // app.checkpoints for run A must remain 0 (run B's checkpoint must not leak).
      const aCheckpoints = await page.evaluate<number>(
        `typeof app !== 'undefined' ? app.checkpoints.length : 0`,
      );
      expect(aCheckpoints).toBe(0);

      // Now fail run A without completing any node (no checkpoint for run A).
      appendExternally(server.logPath, execA, FAIL("a1", "a2"));

      const readSurface = () => page.evaluate<CkptSurface>(READ_CKPT);
      const failed = await waitForWhere<CkptSurface>(
        page,
        readSurface,
        (s) => /fail/i.test(s.badge),
      );
      expect(failed.ok, `Badge never showed Failed; last: ${JSON.stringify(failed.surface)}`).toBe(true);

      // Run A's Recovery panel must not show any checkpoint (only run B had one).
      expect(failed.surface.ckptButtons).toBe(0);

      expect(page.navigations()).toBe(0);
    }, 120_000);

  },
);
