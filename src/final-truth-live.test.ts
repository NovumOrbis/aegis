/**
 * FINAL TRUTH CORRECTIVE — P1-A live-transport convergence.
 *
 * These tests cross the REAL transport boundary. Each spawns the actual
 * dashboard process, opens a real SSE channel, and then has a SEPARATE CHILD
 * PROCESS append canonical events to the audit log on disk — the same shape as
 * an external orchestrator run. Nothing is stubbed and no source text is
 * asserted on.
 *
 * The defect: `LogTailer.start()` only fell back to polling when `fs.watch`
 * THREW. A watcher that established and then stayed silent (sandboxed process,
 * several network/virtualised filesystems, some container bind mounts) left the
 * tailer with no liveness mechanism, so canonical runtime transitions never
 * reached an already-open browser until a manual reload.
 *
 * `AEGIS_TAILER_DISABLE_WATCH=1` reproduces exactly that condition — the
 * watcher is never installed, so only reconciliation can carry the events.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, appendFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, spawn, spawnSync } from "child_process";
import * as http from "http";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const STARTUP_TIMEOUT_MS = 10_000;
const HMAC_SECRET = "final-truth-live-test-secret";
const TOKEN = "final-truth-live-token";

interface ServerHandle { child: ChildProcess; port: number; tmpDir: string; logPath: string; }

/**
 * Spawn a real canvas dashboard over an isolated audit log.
 *
 * The seed is written through the REAL AuditLog so the HMAC chain is genuine —
 * the later external appends extend that same chain, and `AuditLog.append`
 * rightly refuses to extend an invalid one.
 */
function spawnCanvas(seedEvents: [string, string, Record<string, unknown>][], extraEnv: Record<string, string> = {}): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-truth-live-"));
    const aegisDir = join(tmpDir, ".aegis");
    mkdirSync(aegisDir, { recursive: true });
    const logPath = join(aegisDir, "audit-log.jsonl");
    writeFileSync(join(aegisDir, "keyfile"), HMAC_SECRET, { mode: 0o600 });
    for (const [name, execId, fields] of seedEvents) appendExternally(logPath, execId, [[name, fields]]);

    const child = spawn(process.execPath, [SERVER_BIN, "--canvas", "--no-open"], {
      cwd: tmpDir,
      env: {
        ...process.env,
        AEGIS_AUDIT_LOG: logPath,
        AEGIS_APPROVALS_DIR: join(aegisDir, "approvals"),
        AEGIS_HMAC_SECRET: HMAC_SECRET,
        AEGIS_PROJECT_NAME: "truth-live-project",
        AEGIS_DASHBOARD_TOKEN: TOKEN,
        // Fast reconciliation so the tests do not wait a full production second.
        AEGIS_TAILER_RECONCILE_MS: "150",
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
          if (info.url && info.port) { clearTimeout(timer); resolve({ child, port: info.port, tmpDir, logPath }); return; }
        } catch { /* not the banner line */ }
      }
    });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

interface Frame { at: number; type: string; summary?: { executionId: string; status: string; nodeCount: number }; }

/**
 * A real streaming SSE client. Raw `http` on purpose: undici buffers enough of a
 * streaming body to make arrival timing meaningless, and arrival timing is what
 * these tests measure.
 */
function openCanvasStream(port: number): { frames: Frame[]; close: () => void } {
  const frames: Frame[] = [];
  const t0 = Date.now();
  const req = http.get(
    { host: "127.0.0.1", port, path: "/events", headers: { Accept: "text/event-stream" } },
    (res) => {
      res.setEncoding("utf8");
      let buf = "";
      res.on("data", (chunk: string) => {
        buf += chunk;
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, i); buf = buf.slice(i + 2);
          const line = frame.split("\n").find((l) => l.startsWith("data:"));
          if (!line) continue;
          try { frames.push({ at: Date.now() - t0, ...JSON.parse(line.slice(5).trim()) }); } catch { /* keepalive */ }
        }
      });
    },
  );
  req.on("error", () => { /* closed with the server */ });
  return { frames, close: () => req.destroy() };
}

/**
 * Append through the REAL AuditLog from a SEPARATE PROCESS — the whole point of
 * the defect is that the dashboard did not observe out-of-process appends.
 */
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait for the OPEN CHANNEL (not a refetch) to show a state. No reload happens. */
async function waitForFrame(frames: Frame[], execId: string, pred: (s: NonNullable<Frame["summary"]>) => boolean, budgetMs = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < budgetMs) {
    const match = frames.filter((f) => f.summary && f.summary.executionId === execId).find((f) => pred(f.summary!));
    if (match) return { ok: true, ms: Date.now() - t0, frame: match };
    await sleep(40);
  }
  return { ok: false, ms: Date.now() - t0, frame: undefined };
}

/**
 * The DETAIL channel emits one `{type:"event"}` frame per audit event, so it is
 * a direct duplicate detector: if the watcher and the reconciliation timer both
 * consumed the same appended bytes, a seq would appear twice here.
 */
function openDetailStream(port: number, execId: string): { seqs: number[]; frames: string[]; close: () => void } {
  const seqs: number[] = []; const frames: string[] = [];
  const req = http.get(
    { host: "127.0.0.1", port, path: `/events?exec=${encodeURIComponent(execId)}`, headers: { Accept: "text/event-stream" } },
    (res) => {
      res.setEncoding("utf8");
      let buf = "";
      res.on("data", (chunk: string) => {
        buf += chunk;
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const f = buf.slice(0, i); buf = buf.slice(i + 2);
          const line = f.split("\n").find((l) => l.startsWith("data:"));
          if (!line) continue;
          try {
            const msg = JSON.parse(line.slice(5).trim());
            frames.push(msg.type);
            if (msg.type === "event" && typeof msg.event?.seq === "number") seqs.push(msg.event.seq);
          } catch { /* keepalive */ }
        }
      });
    },
  );
  req.on("error", () => { /* closed with the server */ });
  return { seqs, frames, close: () => req.destroy() };
}

async function getJson(port: number, path: string): Promise<any> {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path, headers: { "X-Aegis-Request": "1" } }, (res) => {
      let b = ""; res.setEncoding("utf8");
      res.on("data", (c) => { b += c; });
      res.on("end", () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    }).on("error", reject);
  });
}

const EXEC = "11111111-2222-4333-8444-555555555555";
const SEED_EXEC = "00000000-0000-4000-8000-000000000000";
const SEED: [string, string, Record<string, unknown>][] = [
  ["PLAN_CREATED", SEED_EXEC, { goal: "seed", risk_level: "L1", node_count: 1, nodes: ["n1"], approved_by: "auto" }],
];

let servers: ServerHandle[] = [];
afterEach(() => {
  for (const s of servers) { try { s.child.kill(); } catch { /* already gone */ } try { rmSync(s.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } }
  servers = [];
});

// ═════════════════════════════════════════════════════════════════════════════
describe("TRUTH-LIVE-01 — an already-open channel converges on external appends without reload", () => {
  it("delivers a run that appears entirely after the watcher was established", async () => {
    const s = await spawnCanvas(SEED, { AEGIS_TAILER_DISABLE_WATCH: "1" });
    servers.push(s);
    const stream = openCanvasStream(s.port);
    await sleep(500);
    const opening = stream.frames.length;
    expect(opening).toBeGreaterThan(0);                    // the channel really is open
    expect(stream.frames.some((f) => f.type === "canvas-snapshot")).toBe(true);

    // the watcher is installed (well, deliberately NOT installed) before this:
    appendExternally(s.logPath, EXEC, [
      ["PLAN_CREATED", { goal: "external run", risk_level: "L2", node_count: 3, nodes: ["n1", "n2", "n3"], approved_by: "auto" }],
      ["EXECUTION_STARTED", { node_count: 3 }],
    ]);

    // WP-3 (F3): a lone PLAN_CREATED is no longer projected as running, so the
    // run is first delivered (added) as not started and then updated to
    // running once EXECUTION_STARTED is read. Before WP-3 the added frame
    // itself already claimed "running".
    const added = await waitForFrame(stream.frames, EXEC, () => true);
    const got = await waitForFrame(stream.frames, EXEC, (x) => x.status === "running");
    stream.close();
    expect(added.ok, `no frame for ${EXEC} within ${added.ms}ms; frames: ${stream.frames.map((f) => f.type).join(",")}`).toBe(true);
    expect(added.frame!.type).toBe("execution-added");
    expect(got.ok, `no running frame for ${EXEC} within ${got.ms}ms; frames: ${stream.frames.map((f) => f.type).join(",")}`).toBe(true);
  }, 30_000);

  it("the dashboard's own projection converges too, not just the stream", async () => {
    const s = await spawnCanvas(SEED, { AEGIS_TAILER_DISABLE_WATCH: "1" });
    servers.push(s);
    const before = await getJson(s.port, "/api/canvas");
    expect(before.executions.some((e: any) => e.executionId === EXEC)).toBe(false);

    appendExternally(s.logPath, EXEC, [
      ["PLAN_CREATED", { goal: "external run", risk_level: "L2", node_count: 1, nodes: ["n1"], approved_by: "auto" }],
      ["EXECUTION_STARTED", { node_count: 1 }],
      ["NODE_STARTED", { node_id: "n1", node_name: "First", node_type: "code", model: "claude-sonnet-5" }],
    ]);
    await sleep(900);                                       // ~6 reconcile ticks
    const after = await getJson(s.port, `/api/execution/${EXEC}`);
    expect(after.error).toBeUndefined();
    expect(after.phase).toBe("executing");
    expect(Object.keys(after.nodes)).toEqual(["n1"]);
    expect(after.nodes.n1.status).toBe("RUNNING");
  }, 30_000);
});

describe("TRUTH-LIVE-02 — NODE_STARTED then NODE_FAILED cannot leave the surface stale", () => {
  it("carries both transitions and the terminal state to the open channel", async () => {
    const s = await spawnCanvas(SEED, { AEGIS_TAILER_DISABLE_WATCH: "1" });
    servers.push(s);
    const stream = openCanvasStream(s.port);
    await sleep(500);

    appendExternally(s.logPath, EXEC, [
      ["PLAN_CREATED", { goal: "external run", risk_level: "L2", node_count: 1, nodes: ["n1"], approved_by: "auto" }],
      ["EXECUTION_STARTED", { node_count: 1 }],
      ["NODE_STARTED", { node_id: "n1", node_name: "First", node_type: "code", model: "claude-sonnet-5" }],
    ]);
    const started = await waitForFrame(stream.frames, EXEC, (x) => x.status === "running");
    expect(started.ok, "NODE_STARTED never reached the open channel").toBe(true);

    appendExternally(s.logPath, EXEC, [["NODE_FAILED", { node_id: "n1", node_name: "First", error: "boom" }]]);
    const failed = await waitForFrame(stream.frames, EXEC, (x) => x.status === "failed");
    expect(failed.ok, "NODE_FAILED never reached the open channel — the surface would still say Working").toBe(true);

    appendExternally(s.logPath, EXEC, [["EXECUTION_COMPLETED", { total_tokens: 10, duration_seconds: 1, nodes_completed: 0, nodes_failed: 1 }]]);
    const terminal = await waitForFrame(stream.frames, EXEC, (x) => x.status === "completed");
    stream.close();
    expect(terminal.ok, "the terminal transition never reached the open channel").toBe(true);

    // and the projection agrees with the stream
    const api = await getJson(s.port, `/api/execution/${EXEC}`);
    expect(api.phase).toBe("complete");
    expect(api.nodes.n1.status).toBe("FAILED");
  }, 40_000);
});

describe("TRUTH-LIVE-03 — watcher and reconciliation observing the same append does not duplicate", () => {
  it("emits each canonical event once when BOTH mechanisms are live", async () => {
    // watch ENABLED (default) plus an aggressive reconcile interval, so both
    // entry points race over the same appended bytes.
    const s = await spawnCanvas(SEED, { AEGIS_TAILER_RECONCILE_MS: "20" });
    servers.push(s);
    const stream = openCanvasStream(s.port);
    const detail = openDetailStream(s.port, EXEC);
    await sleep(500);

    appendExternally(s.logPath, EXEC, [
      ["PLAN_CREATED", { goal: "external run", risk_level: "L2", node_count: 2, nodes: ["n1", "n2"], approved_by: "auto" }],
      ["EXECUTION_STARTED", { node_count: 2 }],
      ["NODE_STARTED", { node_id: "n1", node_name: "First", node_type: "code", model: "m" }],
      ["NODE_COMPLETED", { node_id: "n1", node_name: "First", status: "success", tokens_used: 100, input_tokens: 60, output_tokens: 40, tokens_estimated: false, model: "m", cost_usd: 0.01 }],
      ["NODE_STARTED", { node_id: "n2", node_name: "Second", node_type: "code", model: "m" }],
      ["NODE_COMPLETED", { node_id: "n2", node_name: "Second", status: "success", tokens_used: 100, input_tokens: 60, output_tokens: 40, tokens_estimated: false, model: "m", cost_usd: 0.01 }],
      ["EXECUTION_COMPLETED", { total_tokens: 200, duration_seconds: 2, nodes_completed: 2, nodes_failed: 0 }],
    ]);
    await sleep(1500);
    stream.close(); detail.close();

    // The detail channel carries one frame per audit event: a duplicated read
    // would put the same seq on the wire twice.
    const dupes = detail.seqs.filter((v, i) => detail.seqs.indexOf(v) !== i);
    expect(dupes, `duplicate seqs on the detail channel: ${dupes.join(",")}`).toEqual([]);
    expect(detail.seqs).toEqual([...detail.seqs].sort((a, b) => a - b));   // and in order

    const api = await getJson(s.port, `/api/execution/${EXEC}`);
    // Canonical state is exact, not doubled.
    expect(Object.keys(api.nodes).sort()).toEqual(["n1", "n2"]);
    expect(api.nodes.n1.tokensUsed).toBe(100);
    expect(api.nodes.n2.tokensUsed).toBe(100);
    expect(api.cost.totalTokens).toBe(200);
    // seq 1 is the seeded execution; this run appended 7 more.
    expect(api.lastSeq).toBe(8);

    const canvas = await getJson(s.port, "/api/canvas");
    const mine = canvas.executions.filter((e: any) => e.executionId === EXEC);
    expect(mine).toHaveLength(1);
    expect(mine[0].nodeCount).toBe(2);
    expect(mine[0].totalTokens).toBe(200);

    // exactly one execution-added announcement, never two
    const added = stream.frames.filter((f) => f.type === "execution-added" && f.summary?.executionId === EXEC);
    expect(added).toHaveLength(1);
  }, 40_000);
});

describe("TRUTH-LIVE-04 — normal startup and shutdown behaviour is unchanged", () => {
  it("serves the seeded project on startup with the watcher healthy", async () => {
    const s = await spawnCanvas([
      ...SEED,
      ["EXECUTION_STARTED", SEED_EXEC, { node_count: 1 }],
    ]);
    servers.push(s);
    const canvas = await getJson(s.port, "/api/canvas");
    expect(canvas.projectName).toBe("truth-live-project");
    expect(canvas.executions.length).toBeGreaterThan(0);
    const health = await getJson(s.port, "/healthz");
    expect(health.ok).toBe(true);
    expect(health.mode).toBe("canvas");
  }, 30_000);

  it("a switched (non-startup) project still reads canonical state from disk", async () => {
    const s = await spawnCanvas(SEED);
    servers.push(s);
    // A second project that the startup tailer does not follow at all.
    const other = join(s.tmpDir, ".aegis", "projects", "other-project");
    mkdirSync(other, { recursive: true });
    appendExternally(join(other, "audit-log.jsonl"), "99999999-0000-4000-8000-000000000000",
      [["PLAN_CREATED", { goal: "other project run", risk_level: "L1", node_count: 1, nodes: ["n1"], approved_by: "auto" }]]);
    const canvas = await getJson(s.port, "/api/canvas?project=other-project");
    expect(canvas.projectName).toBe("other-project");
    expect(canvas.executions.some((e: any) => e.goal === "other project run")).toBe(true);
  }, 30_000);

  it("shuts down cleanly with the reconciliation timer running", async () => {
    const s = await spawnCanvas(SEED, { AEGIS_TAILER_RECONCILE_MS: "20" });
    servers.push(s);
    await sleep(300);
    const exited = new Promise<number | null>((resolve) => s.child.once("exit", (code) => resolve(code)));
    s.child.kill("SIGTERM");
    const code = await Promise.race([exited, sleep(6000).then(() => "TIMEOUT" as const)]);
    expect(code, "the reconciliation interval must not hold the process open").not.toBe("TIMEOUT");
  }, 20_000);
});
