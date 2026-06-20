#!/usr/bin/env node
/**
 * Aegis Dashboard Server
 *
 * HTTP server that tails the audit log, reduces events into DashboardState,
 * and serves a real-time dashboard via SSE + a static HTML page.
 *
 * Usage:
 *   node bin/aegis-dashboard.js --exec <execution_id>
 *
 * Endpoints:
 *   GET  /          → dashboard.html
 *   GET  /events    → Server-Sent Events stream
 *   GET  /state     → current DashboardState as JSON
 *   POST /approve   → write approval file (O_EXCL atomic)
 *   GET  /healthz   → health check
 */

import http from "http";
import fs from "fs";
import { fileURLToPath } from "url";
import path from "path";
import crypto from "crypto";
import os from "os";
import { exec } from "child_process";

// ─── ESM __dirname equivalent ────────────────────────────────────────────────
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ─── Configuration ────────────────────────────────────────────────────────────
const DEFAULT_PORT = 7432;
const MAX_PORT_ATTEMPTS = 10;
const LINGER_MS = 5_000;
const BROWSER_IDLE_GRACE_MS = 30_000;
const HEARTBEAT_INTERVAL_MS = 30_000;

const AUDIT_LOG_PATH = process.env.AEGIS_AUDIT_LOG ?? ".aegis/audit-log.jsonl";
const APPROVALS_DIR = process.env.AEGIS_APPROVALS_DIR ?? ".aegis/approvals";
const PLAN_PATH = ".aegis/current-plan.yml";
const URL_FILE_PATH = ".aegis/dashboard.url";

// ─── CLI argument parsing ─────────────────────────────────────────────────────
const rawArgs = process.argv.slice(2);
const noOpen = rawArgs.includes("--no-open");
const args = rawArgs.filter((a) => a !== "--no-open");
const execIdx = args.indexOf("--exec");
const executionId = execIdx >= 0 ? args[execIdx + 1] : args[0];

if (!executionId) {
  process.stderr.write("usage: aegis-dashboard.js --exec <execution_id> [--no-open]\n");
  process.exit(1);
}

// ─── Engine loader ────────────────────────────────────────────────────────────
async function loadEngine() {
  try {
    const [dashState, auditLogMod, qualityMod, decomposerMod] = await Promise.all([
      import("../dist/dashboard-state.js"),
      import("../dist/audit-log.js"),
      import("../dist/quality-scorer.js"),
      import("../dist/decomposer.js"),
    ]);
    return { ...dashState, ...auditLogMod, ...qualityMod, ...decomposerMod };
  } catch (err) {
    process.stderr.write(
      `aegis-dashboard: engine not built — run \`npm run build\` first.\n${err?.message ?? err}\n`
    );
    process.exit(2);
  }
}

// ─── ApprovalBroker ──────────────────────────────────────────────────────────
/**
 * Write an approval record atomically (O_EXCL). Returns { accepted, record }.
 * If a decision already exists, returns { accepted: false, record: <existing> }.
 */
function writeApproval(approvalsDir, execId, decision, source) {
  fs.mkdirSync(approvalsDir, { recursive: true });
  const filePath = path.join(approvalsDir, `${execId}.json`);
  const record = {
    decision,
    source,
    decidedAt: new Date().toISOString(),
  };
  try {
    fs.writeFileSync(filePath, JSON.stringify(record), { flag: "wx" }); // O_EXCL
    return { accepted: true, record };
  } catch (err) {
    if (err.code === "EEXIST") {
      const existing = JSON.parse(fs.readFileSync(filePath, "utf8"));
      return { accepted: false, record: existing };
    }
    throw err;
  }
}

// ─── LogTailer ───────────────────────────────────────────────────────────────
/**
 * Incrementally tails a JSONL file, emitting parsed event objects for lines
 * that match the target executionId.
 */
class LogTailer {
  constructor(filePath, targetExecId, onEvents) {
    this.filePath = filePath;
    this.targetExecId = targetExecId;
    this.onEvents = onEvents;
    this.byteOffset = 0;
    this.debounceTimer = null;
    this.watcher = null;
  }

  start() {
    // Initial full read
    this._readFromOffset(0, true);

    // Watch for changes
    try {
      this.watcher = fs.watch(this.filePath, () => this._scheduleRead());
    } catch {
      // Fallback to polling (e.g., some Linux filesystems or WSL)
      this.watcher = fs.watchFile(this.filePath, { interval: 200 }, () => this._scheduleRead());
      this._usingWatchFile = true;
    }
  }

  stop() {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.watcher) {
      if (this._usingWatchFile) {
        fs.unwatchFile(this.filePath, this._scheduleRead.bind(this));
      } else {
        this.watcher.close();
      }
      this.watcher = null;
    }
  }

  _scheduleRead() {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this._readFromOffset(this.byteOffset, false);
    }, 50);
  }

  _readFromOffset(offset, isInitial) {
    if (!fs.existsSync(this.filePath)) return;

    try {
      const stat = fs.statSync(this.filePath);
      const fileSize = stat.size;

      // Truncation guard: reset to beginning
      if (fileSize < this.byteOffset) {
        this.byteOffset = 0;
        offset = 0;
      }

      if (fileSize <= offset) return;

      const toRead = fileSize - offset;
      const buf = Buffer.allocUnsafe(toRead);
      const fd = fs.openSync(this.filePath, "r");
      let bytesRead = 0;
      try {
        bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
      } finally {
        fs.closeSync(fd);
      }

      if (bytesRead === 0) return;

      const chunk = buf.slice(0, bytesRead).toString("utf8");
      const lines = chunk.split("\n");

      // The last element may be a partial line (no trailing newline yet).
      // Only process lines 0..n-2; advance byteOffset only by bytes of complete lines.
      let completeBytes = 0;
      const complete = [];
      for (let i = 0; i < lines.length - 1; i++) {
        const line = lines[i];
        // +1 for the '\n'
        completeBytes += Buffer.byteLength(line, "utf8") + 1;
        if (line.trim()) complete.push(line);
      }

      // Advance offset by the complete lines consumed
      this.byteOffset = offset + completeBytes;

      // Parse and filter by executionId
      const parsed = [];
      for (const line of complete) {
        try {
          const obj = JSON.parse(line);
          if (obj.execution_id === this.targetExecId) {
            parsed.push(obj);
          }
        } catch {
          // Skip malformed lines
        }
      }

      if (parsed.length > 0) {
        this.onEvents(parsed);
      }
    } catch (err) {
      process.stderr.write(`[aegis-dashboard] LogTailer error: ${err?.message ?? err}\n`);
    }
  }
}

// ─── Replay-mode detection ────────────────────────────────────────────────────
/**
 * Scan the audit log once, synchronously, for a terminal event (EXECUTION_COMPLETED
 * or ABORTED) belonging to targetExecId. If found, the dashboard is being started
 * against an execution that already finished — "replay" mode — rather than one
 * still in progress ("live" mode).
 */
function detectReplayMode(filePath, targetExecId) {
  if (!fs.existsSync(filePath)) return false;
  let content;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    return false;
  }
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (
        obj.execution_id === targetExecId &&
        (obj.event === "EXECUTION_COMPLETED" || obj.event === "ABORTED")
      ) {
        return true;
      }
    } catch {
      // Skip malformed lines
    }
  }
  return false;
}

// ─── Browser auto-open ────────────────────────────────────────────────────────
/** Best-effort browser launch. Never throws — a failure here must not crash the server. */
function openBrowser(url) {
  try {
    if (process.platform === "darwin") {
      exec(`open ${url}`, () => {});
    } else if (process.platform === "linux") {
      exec(`xdg-open ${url}`, () => {});
    }
  } catch {
    // Best-effort only; ignore failures.
  }
}

// ─── Port selection ───────────────────────────────────────────────────────────
async function startServer(server, port, maxAttempts = MAX_PORT_ATTEMPTS) {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      await new Promise((resolve, reject) => {
        server.listen(port + i, "127.0.0.1", resolve);
        server.once("error", reject);
      });
      return port + i;
    } catch (err) {
      if (err.code !== "EADDRINUSE" || i === maxAttempts - 1) throw err;
      // Remove the one-time error listener before retrying
      server.removeAllListeners("error");
    }
  }
}

// ─── SSE formatting ───────────────────────────────────────────────────────────
function formatSseMessage(msg, id) {
  const data = JSON.stringify(msg);
  let frame = "";
  if (id !== undefined) frame += `id: ${id}\n`;
  frame += `event: message\n`;
  frame += `data: ${data}\n\n`;
  return frame;
}

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  const engine = await loadEngine();
  const { buildDashboardState, toSseMessages, AuditLog, scoreExecution, loadPlanFromYaml } = engine;

  // ── State ──
  /** @type {import('../dist/dashboard-state.js').DashboardState} */
  let state = buildDashboardState([], { executionId });
  /** @type {Array<object>} All events seen for this execution */
  let events = [];
  /** @type {import('../dist/dashboard-state.js').ApprovalRecord|null} */
  let approval = null;
  /** @type {import('../dist/dashboard-state.js').PlanSummary|null} */
  let plan = null;
  /** @type {object|null} Policy decision */
  let policy = null;
  /** @type {string[][]|null} Computed execution waves */
  let waves = null;
  /** @type {import('../dist/dashboard-state.js').QualityBadgeState|null} */
  let badge = null;

  // Try to load the plan upfront (may not exist yet)
  function tryLoadPlan() {
    if (fs.existsSync(PLAN_PATH)) {
      try {
        const dagPlan = loadPlanFromYaml(PLAN_PATH);
        // Convert DAGPlan → PlanSummary
        plan = {
          goal: dagPlan.goal,
          riskLevel: dagPlan.risk_level ?? "L1",
          nodeCount: dagPlan.nodes.length,
          nodes: dagPlan.nodes.map((n) => ({
            id: n.id,
            name: n.name,
            description: n.description,
            type: n.type,
            dependsOn: n.depends_on,
            riskLevel: n.risk_level,
            estimatedTokens: n.estimated_tokens,
          })),
        };
      } catch (err) {
        process.stderr.write(`[aegis-dashboard] Could not load plan: ${err?.message ?? err}\n`);
      }
    }
  }
  tryLoadPlan();

  // ── AuditLog instance (for scoreExecution) ──
  let auditLog = null;
  try {
    auditLog = new AuditLog(AUDIT_LOG_PATH);
  } catch {
    // May fail if keyfile creation fails; non-fatal for read-only scoring
  }

  // ── Replay vs. live mode (B1) ──
  // Detected once, up front: was this execution already terminal before we
  // started tailing? If so this is a replay session and must not auto-shut-down
  // on a linger timer the way a live monitoring session does.
  let replayMode = detectReplayMode(AUDIT_LOG_PATH, executionId);

  // ── SSE clients ──
  /** @type {Set<http.ServerResponse>} */
  const clients = new Set();
  let browserIdleTimer = null;
  let lingerTimer = null;
  let isShuttingDown = false;

  // ── Rebuild state from current events array ──
  function rebuildState() {
    state = buildDashboardState(events, {
      plan: plan ?? undefined,
      policy: policy ?? undefined,
      approval: approval ?? undefined,
      waves: waves ?? undefined,
      badge: badge ?? undefined,
      executionId,
    });
  }

  // ── Broadcast a list of SseMessages to all SSE clients ──
  function broadcast(messages, seq) {
    if (clients.size === 0) return;
    for (const msg of messages) {
      const frame = formatSseMessage(msg, seq);
      for (const client of clients) {
        try {
          client.write(frame);
        } catch {
          clients.delete(client);
        }
      }
    }
  }

  // ── Broadcast a single arbitrary message (no seq id) ──
  function broadcastRaw(msg) {
    broadcast([msg], undefined);
  }

  // ── Handle browser-idle grace period ──
  function checkBrowserIdle() {
    if (clients.size === 0 && (state.phase === "review" || state.phase === "complete")) {
      if (!browserIdleTimer) {
        browserIdleTimer = setTimeout(() => {
          process.stderr.write("[aegis-dashboard] No browser clients; shutting down after idle grace.\n");
          shutdown("signal");
        }, BROWSER_IDLE_GRACE_MS);
      }
    } else {
      if (browserIdleTimer) {
        clearTimeout(browserIdleTimer);
        browserIdleTimer = null;
      }
    }
  }

  // ── Graceful shutdown ──
  function shutdown(reason) {
    if (isShuttingDown) return;
    isShuttingDown = true;

    // Notify all SSE clients
    broadcastRaw({ type: "shutdown", reason });
    for (const client of clients) {
      try { client.end(); } catch { /* ignore */ }
    }
    clients.clear();

    if (browserIdleTimer) { clearTimeout(browserIdleTimer); browserIdleTimer = null; }
    if (lingerTimer) { clearTimeout(lingerTimer); lingerTimer = null; }
    if (heartbeatTimer) { clearInterval(heartbeatTimer); }

    tailer.stop();
    server.close(() => process.exit(0));
  }

  // ── Handle EXECUTION_COMPLETED ──
  async function handleExecutionCompleted() {
    // Score the execution
    if (auditLog) {
      try {
        const qualityScore = scoreExecution(executionId, auditLog);
        badge = {
          badge: qualityScore.badge,
          score: qualityScore.score,
          auditPassRate: qualityScore.auditPassRate,
          remediationCount: qualityScore.remediationCount,
          humanInterventions: qualityScore.humanInterventions,
          costVariance: qualityScore.costVariance,
        };
        rebuildState();
        broadcastRaw({ type: "quality", badge });
      } catch (err) {
        process.stderr.write(`[aegis-dashboard] scoreExecution error: ${err?.message ?? err}\n`);
      }
    }
    // Live sessions linger briefly after the execution wraps up, then exit.
    // Replay sessions were started specifically to view a finished execution,
    // so they stay up (governed by the browser-idle grace period) instead.
    if (!replayMode) {
      broadcastRaw({ type: "shutdown", reason: "completed" });
      lingerTimer = setTimeout(() => shutdown("completed"), LINGER_MS);
    }
  }

  // ── Process incoming event batches from LogTailer ──
  function onNewEvents(newEvents) {
    for (const event of newEvents) {
      const prevState = state;

      // Extract policy from POLICY_DECISION event
      if (event.event === "POLICY_DECISION") {
        try {
          if (typeof event.policy === "string") {
            policy = JSON.parse(event.policy);
          } else if (event.policy && typeof event.policy === "object") {
            policy = event.policy;
          }
        } catch { /* ignore parse errors */ }
      }

      events.push(event);
      rebuildState();

      // Produce SSE messages for this event
      const sseMessages = toSseMessages(event, prevState, state);
      broadcast(sseMessages, event.seq);

      // Handle terminal states
      if (event.event === "EXECUTION_COMPLETED") {
        handleExecutionCompleted();
      } else if (event.event === "ABORTED") {
        if (!replayMode) {
          lingerTimer = setTimeout(() => shutdown("aborted"), LINGER_MS);
        }
      }
    }
    checkBrowserIdle();
  }

  // ── Log tailer ──
  const tailer = new LogTailer(AUDIT_LOG_PATH, executionId, onNewEvents);
  tailer.start();

  // ── Heartbeat to keep SSE connections alive through proxies ──
  const heartbeatTimer = setInterval(() => {
    for (const client of clients) {
      try {
        client.write(": keepalive\n\n");
      } catch {
        clients.delete(client);
      }
    }
  }, HEARTBEAT_INTERVAL_MS);

  // ─── HTTP request handler ─────────────────────────────────────────────────
  const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url, `http://127.0.0.1`);
    const pathname = parsedUrl.pathname;
    const method = req.method?.toUpperCase() ?? "GET";

    // ── GET / → serve dashboard.html ──
    if (method === "GET" && pathname === "/") {
      const htmlPath = path.join(__dirname, "dashboard.html");
      if (!fs.existsSync(htmlPath)) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("dashboard.html not found — expected at bin/dashboard.html");
        return;
      }
      try {
        const html = fs.readFileSync(htmlPath, "utf8");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
      } catch (err) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end(`Error reading dashboard.html: ${err?.message ?? err}`);
      }
      return;
    }

    // ── GET /events → SSE stream ──
    if (method === "GET" && pathname === "/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders?.();

      // Handle Last-Event-ID for reconnect replay
      const lastEventIdHeader = req.headers["last-event-id"];
      const lastEventId = lastEventIdHeader ? parseInt(lastEventIdHeader, 10) : -1;

      if (!isNaN(lastEventId) && lastEventId >= 0) {
        // Replay events with seq > lastEventId
        const toReplay = events.filter((e) => e.seq > lastEventId);
        if (toReplay.length > 0) {
          let replayState = buildDashboardState([], { executionId });
          for (const event of toReplay) {
            const prevReplay = replayState;
            const allSoFar = events.slice(0, events.indexOf(event) + 1);
            replayState = buildDashboardState(allSoFar, {
              plan: plan ?? undefined,
              policy: policy ?? undefined,
              approval: approval ?? undefined,
              waves: waves ?? undefined,
              badge: badge ?? undefined,
              executionId,
            });
            const msgs = toSseMessages(event, prevReplay, replayState);
            for (const msg of msgs) {
              res.write(formatSseMessage(msg, event.seq));
            }
          }
        }
      } else {
        // New client: send snapshot of current state, then replay the full
        // event history as `event` messages so the timeline is populated even
        // in replay mode (where no live events will ever stream in).
        res.write(formatSseMessage({ type: "snapshot", state }, undefined));
        for (const event of events) {
          res.write(formatSseMessage({ type: "event", event }, event.seq));
        }
      }

      clients.add(res);
      checkBrowserIdle();

      req.on("close", () => {
        clients.delete(res);
        checkBrowserIdle();
      });
      return;
    }

    // ── GET /state → current state as JSON ──
    if (method === "GET" && pathname === "/state") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(state, null, 2));
      return;
    }

    // ── GET /healthz → health check ──
    if (method === "GET" && pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, phase: state.phase, clients: clients.size }));
      return;
    }

    // ── POST /approve → write approval ──
    if (method === "POST" && pathname === "/approve") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        let parsed;
        try {
          parsed = JSON.parse(body);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_json" }));
          return;
        }

        const { executionId: reqExecId, decision } = parsed;

        // Validate executionId
        if (reqExecId !== executionId) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "wrong_execution_id", expected: executionId }));
          return;
        }

        // Validate decision
        if (decision !== "go" && decision !== "abort") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_decision", allowed: ["go", "abort"] }));
          return;
        }

        let result;
        try {
          result = writeApproval(APPROVALS_DIR, executionId, decision, "dashboard");
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "write_failed", message: err?.message ?? String(err) }));
          return;
        }

        if (result.accepted) {
          // Update in-memory approval and rebuild state
          approval = result.record;
          rebuildState();
          // Broadcast approval event to SSE clients
          broadcastRaw({ type: "approval", approval: result.record });

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ accepted: true, decision: result.record.decision, source: result.record.source }));
        } else {
          // Already decided
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "already_decided", existing: result.record }));
        }
      });
      return;
    }

    // ── 404 fallthrough ──
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  });

  // ─── Start listening ──────────────────────────────────────────────────────
  let port;
  try {
    port = await startServer(server, DEFAULT_PORT);
  } catch (err) {
    process.stderr.write(`aegis-dashboard: could not bind to any port in range ${DEFAULT_PORT}–${DEFAULT_PORT + MAX_PORT_ATTEMPTS - 1}: ${err?.message ?? err}\n`);
    process.exit(1);
  }

  // ─── Announce startup ─────────────────────────────────────────────────────
  const url = `http://127.0.0.1:${port}`;
  const displayUrl = `http://localhost:${port}`;
  const startupInfo = { url, port, executionId };
  process.stdout.write(JSON.stringify(startupInfo) + "\n");

  const modeLine = replayMode
    ? `Mode: replay (execution ${state.phase === "aborted" ? "aborted" : "completed"})`
    : "Mode: live";
  process.stdout.write(
    [
      `🚀 Aegis Dashboard running at ${displayUrl}`,
      `   Execution: ${executionId}`,
      `   ${modeLine}`,
      `   Press Ctrl+C to stop`,
      "",
    ].join("\n")
  );

  if (!noOpen) {
    openBrowser(displayUrl);
  }

  // Write URL file for other processes to discover the dashboard
  try {
    const aegisDir = path.dirname(URL_FILE_PATH);
    fs.mkdirSync(aegisDir, { recursive: true });
    fs.writeFileSync(URL_FILE_PATH, JSON.stringify(startupInfo) + "\n", "utf8");
  } catch (err) {
    process.stderr.write(`[aegis-dashboard] Could not write URL file: ${err?.message ?? err}\n`);
  }

  // ─── Signal handling ──────────────────────────────────────────────────────
  function onSignal() {
    process.stderr.write("\n[aegis-dashboard] Received shutdown signal.\n");
    shutdown("signal");
  }
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
}

// ─── Bootstrap ────────────────────────────────────────────────────────────────
main().catch((err) => {
  process.stderr.write(`aegis-dashboard: fatal error: ${err?.message ?? err}\n${err?.stack ?? ""}\n`);
  process.exit(1);
});
