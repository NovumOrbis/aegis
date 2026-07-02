#!/usr/bin/env node
/**
 * Aegis Dashboard Server
 *
 * HTTP server that tails an audit log and serves a real-time dashboard via
 * SSE + a static HTML page. Two modes:
 *
 *   --exec <execution_id>   DETAIL mode (v3.1) — one execution, full detail.
 *   --canvas                CANVAS mode (v4.1) — every execution in the
 *                            project's audit log, as a wall of summary cards,
 *                            with a zoom-in to the same detail view per id.
 *
 * Usage:
 *   node bin/aegis-dashboard.js --exec <execution_id>
 *   node bin/aegis-dashboard.js --canvas
 *
 * Endpoints (both modes):
 *   GET  /            → dashboard.html (single SPA, hash-routed)
 *   POST /approve     → write approval file (O_EXCL atomic)
 *   GET  /healthz     → health check
 *
 * Endpoints (detail mode only):
 *   GET  /state       → current DashboardState as JSON
 *   GET  /events      → SSE stream (v3.1 SseMessage protocol)
 *
 * Endpoints (canvas mode only):
 *   GET  /api/canvas         → CanvasState JSON (all executions + aggregates)
 *   GET  /api/execution/:id  → DashboardState JSON for one execution
 *   GET  /events             → canvas SSE channel (CanvasSseMessage protocol)
 *   GET  /events?exec=:id    → detail SSE channel, scoped to one execution
 *                               (same v3.1 SseMessage protocol as detail mode)
 */

import http from "http";
import fs from "fs";
import { fileURLToPath } from "url";
import path from "path";
import { exec, spawn } from "child_process";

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
// Display-only (v4.0): the resolved project's name, forwarded by `aegis dashboard`
// alongside the project-scoped AEGIS_AUDIT_LOG/AEGIS_APPROVALS_DIR above — this
// constant never drives path resolution itself, so a legacy flat .aegis/ run
// (where there is no "project" at all) is unaffected.
const PROJECT_NAME = process.env.AEGIS_PROJECT_NAME ?? "default";

// ─── CSRF / DNS-rebinding guard (security fix H1) ─────────────────────────────
//
// The server binds to 127.0.0.1, but a localhost bind alone does NOT stop a web
// page the user is visiting from POSTing to it (DNS rebinding makes the page's
// own origin resolve to 127.0.0.1; the browser then sends the request with the
// attacker's Host/Origin). Because the dashboard's POST endpoints are the human
// APPROVAL surface (approve/abort a plan, resume an execution, pause a node), an
// unguarded POST lets a malicious site approve work on the user's behalf.
//
// Defense: every state-changing POST must carry a loopback Host header, and any
// Origin present must itself be loopback. Same-origin dashboard fetches and
// CLI/curl callers (no Origin) pass; cross-site browser POSTs are rejected 403.
const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;

/**
 * H3-1: validate run ids from URL path segments. Only the canonical format
 * produced by createRun is accepted; path-traversal payloads (..%2f etc.) are
 * rejected before any filesystem lookup.
 */
const VALID_RUN_ID_RE = /^run_[A-Za-z0-9_-]+$/;
function isValidRunId(id) {
  return typeof id === "string" && VALID_RUN_ID_RE.test(id);
}

/** Returns a rejection reason string when a request is cross-origin, else null. */
function crossOriginRejection(req) {
  const host = req.headers["host"] ?? "";
  if (!LOOPBACK_HOST_RE.test(host)) return "invalid Host header";
  const origin = req.headers["origin"];
  if (origin && origin !== "null" && !LOOPBACK_ORIGIN_RE.test(origin)) return "cross-origin request";
  return null;
}

/**
 * Guard a state-changing request. When the request is cross-origin, writes a 403
 * JSON body and returns true (caller must stop). Otherwise returns false.
 */
function denyIfCrossOrigin(req, res) {
  const reason = crossOriginRejection(req);
  if (reason) {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "forbidden_cross_origin", reason }));
    return true;
  }
  return false;
}

/** Body size cap for POST handlers (fix M5) — rejects oversized requests with 413. */
const MAX_BODY = 1_048_576;

/**
 * Accumulate a request body up to MAX_BODY bytes, then invoke `onBody` with the
 * collected string. Writes 413 and stops if the cap is exceeded, instead of
 * buffering an unbounded amount of attacker-controlled data in memory.
 */
function readBodyCapped(req, res, onBody) {
  let body = "";
  let tooLarge = false;
  req.on("data", (chunk) => {
    if (tooLarge) return;
    body += chunk;
    if (body.length > MAX_BODY) {
      tooLarge = true;
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "payload_too_large", maxBytes: MAX_BODY }));
      req.destroy();
    }
  });
  req.on("end", () => {
    if (tooLarge) return;
    onBody(body);
  });
}

// ─── CLI argument parsing ─────────────────────────────────────────────────────
const rawArgs = process.argv.slice(2);
const noOpen = rawArgs.includes("--no-open");
const args = rawArgs.filter((a) => a !== "--no-open");
const canvasMode = args.includes("--canvas");
const execIdx = args.indexOf("--exec");
const executionId = execIdx >= 0 ? args[execIdx + 1] : canvasMode ? undefined : args[0];

if (!canvasMode && !executionId) {
  process.stderr.write(
    "usage: aegis-dashboard.js --exec <execution_id> [--no-open]\n" +
      "       aegis-dashboard.js --canvas [--no-open]\n"
  );
  process.exit(1);
}

// ─── Engine loader ────────────────────────────────────────────────────────────
async function loadEngine() {
  try {
    const [
      dashState,
      auditLogMod,
      qualityMod,
      decomposerMod,
      canvasMod,
      policyMod,
      patternMod,
      orchestrationMod,
      runStoreMod,
      planGraphMod,
      projectContextMod,
      specStateMod,
      providerSettingsMod,
    ] = await Promise.all([
      import("../dist/dashboard-state.js"),
      import("../dist/audit-log.js"),
      import("../dist/quality-scorer.js"),
      import("../dist/decomposer.js"),
      import("../dist/canvas-state.js"),
      import("../dist/policy-gate.js"),
      import("../dist/pattern-store.js"),
      import("../dist/orchestration-runtime.js"),
      import("../dist/run-store.js"),
      import("../dist/plan-graph.js"),
      import("../dist/project-context.js"),
      import("../dist/spec-state.js"),
      import("../dist/dashboard-provider-settings.js"),
    ]);
    return {
      ...dashState,
      ...auditLogMod,
      ...qualityMod,
      ...decomposerMod,
      ...canvasMod,
      ...policyMod,
      ...patternMod,
      ...orchestrationMod,
      ...runStoreMod,
      ...planGraphMod,
      ...projectContextMod,
      ...specStateMod,
      ...providerSettingsMod,
    };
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
 * Incrementally tails a JSONL file, emitting parsed event objects for new
 * lines. When `targetExecId` is given, only events for that execution are
 * emitted (detail mode, v3.1). When omitted, every parsed event is emitted
 * regardless of execution_id (canvas mode, v4.1) — the caller buckets them.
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

      // Parse and filter by executionId (when a target is set)
      const parsed = [];
      for (const line of complete) {
        try {
          const obj = JSON.parse(line);
          if (!this.targetExecId || obj.execution_id === this.targetExecId) {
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

// ─── Replay-mode detection (detail mode only) ────────────────────────────────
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

function invalidProjectResponse(res, reason) {
  res.writeHead(400, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "invalid_project", message: reason }));
}

function projectQueryValue(parsedUrl) {
  return parsedUrl.searchParams.has("project") ? parsedUrl.searchParams.get("project") : undefined;
}

/** Serve bin/dashboard.html, the single SPA hosting both canvas and detail views. */
function serveHtml(res) {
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
}

// ─── Run API (Phase 4, v0.4.1) ───────────────────────────────────────────────
// Shared by both detail and canvas mode (`createRunApi(engine)` is called once
// per mode, from each mode's own closure). Unlike the checkpoint/plan APIs
// above, the run-lifecycle API has no per-mode state dependency — every
// handler resolves its own ProjectContext per request — so one implementation
// serves both route-dispatch chains instead of duplicating it per mode.
//
// Node-execution itself stays out-of-process (§8.1): `POST /api/run` and a
// converged `POST /api/run/:id/spec-confirm` each spawn exactly one
// `node bin/aegis.js run <run_id> --project <project>` child via `spawn`,
// never importing `startRun` directly. The lightweight gate functions
// (`cancelRun`, `getRunState`, `resolveGate`) are bounded, single-audit-write
// operations and are called in-process, mirroring how the v4.3 CLI already
// drives them synchronously.
const BIN_PATH = path.join(__dirname, "aegis.js");

function createRunApi(engine) {
  const {
    createRun,
    getRun,
    listRuns,
    patchRun,
    resolveProject,
    loadGlobalConfig,
    getAegisRoot,
    isLegacyLayout,
    validateProjectName,
    cancelRun,
    getRunState,
    resolveGate,
    loadSpecState,
    AuditLog,
  } = engine;

  /** @type {Map<string, import('child_process').ChildProcess>} runId → spawned `aegis run` child. */
  const spawnedProcesses = new Map();

  function resolveProjectRequest(projectName, res) {
    if (projectName !== undefined) {
      const validation = validateProjectName(projectName);
      if (!validation.valid) {
        invalidProjectResponse(res, validation.reason);
        return null;
      }
    }
    const legacyDefault = projectName === "default" && isLegacyLayout(getAegisRoot());
    return {
      ctx: projectName === undefined || legacyDefault ? resolveProject({}) : resolveProject({ project: projectName }),
      spawnProject: legacyDefault ? undefined : projectName,
      legacyDefault,
    };
  }

  function ctxForRequest(parsedUrl, res) {
    return resolveProjectRequest(projectQueryValue(parsedUrl), res);
  }

  function runBelongsToContext(run, ctx) {
    return !run || !run.project || run.project === ctx.name;
  }

  function notFoundRun(res, runId, project) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "run_not_found", run_id: runId, project }));
  }

  function handleListProjects(req, res) {
    if (denyIfCrossOrigin(req, res)) return;
    const aegisRoot = getAegisRoot();
    const config = loadGlobalConfig(aegisRoot);
    const active = resolveProject({});
    const names = new Set(Object.keys(config.projects ?? {}));
    names.add(active.name);
    if (isLegacyLayout(aegisRoot)) names.add("default");

    const projects = Array.from(names).sort().map((name) => {
      const legacy = name === "default" && isLegacyLayout(aegisRoot);
      const ctx = legacy ? resolveProject({}) : resolveProject({ project: name });
      let runCount = 0;
      try { runCount = listRuns(ctx).length; } catch { runCount = 0; }
      return {
        name,
        active: name === active.name,
        legacy,
        projectParam: legacy ? null : name,
        storage: legacy ? "legacy-flat" : "project",
        root: ctx.root,
        workingDirectory: (config.projects ?? {})[name]?.workingDirectory ?? null,
        runCount,
      };
    });

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ activeProject: active.name, projects }));
  }

  /**
   * `projectName` is the *raw* incoming project value (possibly `undefined`),
   * not `ctx.name` — passing the resolved name would always force the
   * spawned child onto the explicit `projects/<name>/` layout even when the
   * original request relied on implicit (legacy-flat) resolution, making the
   * child look in a different `runsDir` than the one the run was created in.
   */
  function spawnRunner(ctx, runId, projectName) {
    const args = [BIN_PATH, "run", runId];
    if (projectName) args.push("--project", projectName);
    const child = spawn(process.execPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (chunk) => process.stderr.write(`[run ${runId}] ${chunk}`));
    child.stderr.on("data", (chunk) => process.stderr.write(`[run ${runId}] ${chunk}`));
    spawnedProcesses.set(runId, child);
    // H3-5: if the child exits uncleanly while the run is still non-terminal,
    // append ABORTED so deriveStatus resolves to "failed" instead of "running".
    child.on("exit", (code, signal) => {
      spawnedProcesses.delete(runId);
      if (code !== 0 || signal) {
        const run = getRun(ctx, runId);
        const terminal = run && (run.status === "completed" || run.status === "failed" || run.status === "cancelled");
        if (run && !terminal && run.executionId) {
          const log = new AuditLog(ctx.auditLogPath);
          log.append("ABORTED", run.executionId, {
            reason: `runner exited unexpectedly: code=${code ?? "null"} signal=${signal ?? "null"}`,
          });
          patchRun(ctx, runId, { status: "failed" });
        }
      }
    });
    patchRun(ctx, runId, { processInfo: { pid: child.pid, executorType: "spawned" } });
    return child;
  }

  const VALID_AUTONOMY = new Set(["full", "guarded", "manual"]);
  const VALID_STRATEGY = new Set(["intelligent", "cost-optimized", "quality-first", "fixed"]);
  const VALID_PROVIDER_STRATEGY = new Set(["cost-optimized", "quality-first", "local-first"]);

  function parseRunConfig(parsed) {
    // H3-7: validate / clamp all config fields so NaN/invalid values can't reach the runtime.
    const cfg = parsed.config && typeof parsed.config === "object" ? parsed.config : {};
    const rawAutonomy = parsed.autonomy ?? cfg.autonomy;
    const rawStrategy = parsed.strategy ?? cfg.strategy;
    const config = {
      autonomy: VALID_AUTONOMY.has(rawAutonomy) ? rawAutonomy : "guarded",
      strategy: VALID_STRATEGY.has(rawStrategy) ? rawStrategy : "intelligent",
    };
    const skipSpec = parsed.skipSpec ?? cfg.skipSpec;
    if (skipSpec !== undefined) config.skipSpec = !!skipSpec;
    const rawProviderStrategy = parsed.providerStrategy ?? cfg.providerStrategy;
    if (rawProviderStrategy !== undefined && VALID_PROVIDER_STRATEGY.has(rawProviderStrategy)) {
      config.providerStrategy = rawProviderStrategy;
    }
    const rawMaxRounds = parsed.specMaxRounds ?? cfg.specMaxRounds;
    if (rawMaxRounds !== undefined) {
      const n = Number(rawMaxRounds);
      config.specMaxRounds = Number.isFinite(n) && n >= 1 && n <= 10 ? Math.round(n) : 5;
    }
    return config;
  }

  function specSnapshot(ctx, run) {
    const state = run.specId ? loadSpecState(ctx, run.specId) : null;
    const phase = state?.phase ?? "asking";
    let questions = state?.spec?.openQuestions ?? [];
    let round = state?.spec?.refinementRounds ?? 0;
    const refinedGoal = state?.spec?.refinedGoal ?? "";
    if (phase === "asking" && run.specId) {
      const log = new AuditLog(ctx.auditLogPath);
      const events = log.read(run.specId);
      const lastQuestion = [...events].reverse().find((e) => e.event === "SPEC_QUESTION");
      if (lastQuestion) {
        questions = lastQuestion.questions ?? [];
        round = lastQuestion.round ?? round;
      }
    }
    return {
      phase,
      round,
      questions,
      openQuestions: questions.length,
      refinedGoal,
    };
  }

  function handleCreateRun(req, res) {
    if (denyIfCrossOrigin(req, res)) return;
    readBodyCapped(req, res, (body) => {
      let parsed;
      try {
        parsed = JSON.parse(body || "{}");
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_json" }));
        return;
      }
      if (typeof parsed.goal !== "string" || !parsed.goal.trim()) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "missing_goal" }));
        return;
      }

      const hasProject = Object.prototype.hasOwnProperty.call(parsed, "project");
      if (hasProject && parsed.project !== undefined && typeof parsed.project !== "string") {
        invalidProjectResponse(res, "project name must be a string");
        return;
      }
      const rawProject = hasProject ? parsed.project : undefined;
      const resolved = resolveProjectRequest(rawProject, res);
      if (!resolved) return;
      const { ctx, spawnProject } = resolved;
      const config = parseRunConfig(parsed);
      const run = createRun(ctx, null, config, parsed.goal);
      spawnRunner(ctx, run.id, spawnProject);

      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        run_id: run.id,
        status: run.status,
        project: ctx.name,
        stream: `/api/run/${run.id}/stream${spawnProject ? `?project=${encodeURIComponent(spawnProject)}` : ""}`,
      }));
    });
  }

  function handleListRuns(req, res, parsedUrl) {
    // H3-2: GET endpoints can read sensitive run data; guard against DNS-rebinding too.
    if (denyIfCrossOrigin(req, res)) return;
    const resolved = ctxForRequest(parsedUrl, res);
    if (!resolved) return;
    const { ctx } = resolved;
    const runs = listRuns(ctx).map((r) => ({
      id: r.id,
      project: r.project ?? ctx.name,
      status: r.status,
      goal: r.goal,
      createdAt: r.createdAt,
      cost: r.cost ?? null,
    }));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ project: ctx.name, runs }));
  }

  function handleGetRun(req, res, runId, parsedUrl) {
    // H3-2: guard GET endpoints against DNS-rebinding cross-origin reads.
    if (denyIfCrossOrigin(req, res)) return;
    const resolved = ctxForRequest(parsedUrl, res);
    if (!resolved) return;
    const { ctx } = resolved;
    const run = getRun(ctx, runId);
    if (!run || !runBelongsToContext(run, ctx)) {
      // A bare 404 here is ambiguous when no `?project=` was given: it can't
      // tell the caller whether the run truly doesn't exist, or exists under
      // a different (explicitly-named) project than whatever this request's
      // implicit default resolved to. Only surface the hint when the param
      // was actually omitted — a request that did pass `?project=` and still
      // missed is a plain not-found.
      if (parsedUrl.searchParams.get("project") === null) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: "missing_project_param",
          message: "Provide ?project=<name> — the run may exist under a different project.",
        }));
        return;
      }
      notFoundRun(res, runId, ctx.name);
      return;
    }
    const runState = getRunState(ctx, runId);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      run: runState.run,
      project: ctx.name,
      graph: runState.graph,
      nodes: runState.nodes,
      pendingGates: runState.pendingGates,
    }));
  }

  function handleCancelRun(req, res, runId, parsedUrl) {
    if (denyIfCrossOrigin(req, res)) return;
    readBodyCapped(req, res, async () => {
      const resolved = ctxForRequest(parsedUrl, res);
      if (!resolved) return;
      const { ctx } = resolved;
      const run = getRun(ctx, runId);
      if (!run || !runBelongsToContext(run, ctx)) {
        notFoundRun(res, runId, ctx.name);
        return;
      }
      try {
        await cancelRun(ctx, runId);
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "cancel_failed", message: err?.message ?? String(err) }));
        return;
      }
      const proc = spawnedProcesses.get(runId);
      if (proc) {
        try { proc.kill("SIGTERM"); } catch { /* already exited */ }
        spawnedProcesses.delete(runId);
      } else if (run.processInfo?.pid) {
        // H3-6: fall back to pid from RunRecord when the Map doesn't have this
        // child (e.g. after a dashboard restart — orphaned children survive restarts).
        try { process.kill(run.processInfo.pid, "SIGTERM"); } catch { /* already gone */ }
      }
      const updated = getRun(ctx, runId);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ run_id: runId, project: ctx.name, status: updated?.status ?? "cancelled" }));
    });
  }

  function handleSpecReply(req, res, runId, parsedUrl) {
    if (denyIfCrossOrigin(req, res)) return;
    readBodyCapped(req, res, async (body) => {
      let parsed;
      try {
        parsed = JSON.parse(body || "{}");
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_json" }));
        return;
      }
      const resolved = ctxForRequest(parsedUrl, res);
      if (!resolved) return;
      const { ctx } = resolved;
      const run = getRun(ctx, runId);
      if (!run || !runBelongsToContext(run, ctx)) {
        notFoundRun(res, runId, ctx.name);
        return;
      }
      if (run.status !== "spec_refining") {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not_spec_refining", status: run.status }));
        return;
      }

      const answers = Array.isArray(parsed.answers) ? parsed.answers.filter((a) => typeof a === "string") : [];
      try {
        await resolveGate(ctx, { gateId: "spec", runId, decision: "proceed", data: { answers } });
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "spec_reply_failed", message: err?.message ?? String(err) }));
        return;
      }

      const updated = getRun(ctx, runId);
      const snapshot = specSnapshot(ctx, updated);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        run_id: runId,
        project: ctx.name,
        status: updated.status,
        phase: snapshot.phase,
        round: snapshot.round,
        openQuestions: snapshot.openQuestions,
        questions: snapshot.questions,
        refinedGoal: snapshot.refinedGoal,
      }));
    });
  }

  function handleSpecConfirm(req, res, runId, parsedUrl) {
    if (denyIfCrossOrigin(req, res)) return;
    readBodyCapped(req, res, async () => {
      const resolved = ctxForRequest(parsedUrl, res);
      if (!resolved) return;
      const { ctx, spawnProject } = resolved;
      const run = getRun(ctx, runId);
      if (!run || !runBelongsToContext(run, ctx)) {
        notFoundRun(res, runId, ctx.name);
        return;
      }
      if (run.status !== "spec_refining") {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not_spec_refining", status: run.status }));
        return;
      }
      const specState = run.specId ? loadSpecState(ctx, run.specId) : null;
      // Never auto-confirm on convergence (S5) — this endpoint is the only path
      // that may call resolveGate with `confirm:true`, and only once converged.
      if (!specState || specState.phase !== "refining") {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "spec_not_converged", phase: specState?.phase ?? "asking" }));
        return;
      }

      try {
        await resolveGate(ctx, { gateId: "spec", runId, decision: "proceed", data: { confirm: true } });
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "spec_confirm_failed", message: err?.message ?? String(err) }));
        return;
      }

      // resolveGate only advances status → spec_confirmed; it never itself
      // continues into decompose, so a fresh child picks the run back up.
      spawnRunner(ctx, runId, spawnProject);

      const updated = getRun(ctx, runId);
      const confirmedSpec = updated.specId ? loadSpecState(ctx, updated.specId) : null;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        run_id: runId,
        project: ctx.name,
        status: updated.status,
        specHash: confirmedSpec?.specHash ?? null,
      }));
    });
  }

  function handleRunStream(req, res, runId, parsedUrl) {
    // H3-2: SSE streams carry live run data; guard against DNS-rebinding.
    if (denyIfCrossOrigin(req, res)) return;
    const resolved = ctxForRequest(parsedUrl, res);
    if (!resolved) return;
    const { ctx } = resolved;
    const run = getRun(ctx, runId);
    if (!run || !runBelongsToContext(run, ctx)) {
      notFoundRun(res, runId, ctx.name);
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();

    let lastStatus = null;
    let lastSpecKey = null;
    let lastNodesJson = null;
    let stopped = false;

    function poll() {
      if (stopped) return;
      let state;
      try {
        state = getRunState(ctx, runId);
      } catch {
        return;
      }

      if (state.run.status !== lastStatus) {
        lastStatus = state.run.status;
        res.write(formatSseMessage({
          type: "run_status",
          project: ctx.name,
          runId,
          status: lastStatus,
          failureReason: state.run.failureReason ?? null,
        }, undefined));
      }

      if (lastStatus === "spec_refining") {
        const snapshot = specSnapshot(ctx, state.run);
        const specKey = JSON.stringify(snapshot);
        if (specKey !== lastSpecKey) {
          lastSpecKey = specKey;
          res.write(formatSseMessage({ type: "spec", project: ctx.name, runId, ...snapshot }, undefined));
        }
      }

      const nodesJson = JSON.stringify(state.nodes);
      if (nodesJson !== lastNodesJson) {
        lastNodesJson = nodesJson;
        for (const [nodeId, node] of Object.entries(state.nodes)) {
          res.write(formatSseMessage({ type: "patch", project: ctx.name, runId, nodeId, node, cost: state.run.cost ?? null }, undefined));
        }
      }

      if (lastStatus === "completed" || lastStatus === "failed" || lastStatus === "cancelled") {
        res.write(formatSseMessage({ type: "shutdown", project: ctx.name, runId, reason: lastStatus }, undefined));
        stopped = true;
        if (interval !== undefined) clearInterval(interval);
        try { res.end(); } catch { /* already closed */ }
      }
    }

    let interval;
    poll();
    if (!stopped) {
      interval = setInterval(poll, 200);
    }
    req.on("close", () => {
      stopped = true;
      if (interval !== undefined) clearInterval(interval);
    });
  }

  return {
    handleListProjects,
    handleCreateRun,
    handleListRuns,
    handleGetRun,
    handleCancelRun,
    handleSpecReply,
    handleSpecConfirm,
    handleRunStream,
  };
}

/**
 * Dispatches every `/api/run...` route to the shared `runApi` handlers.
 * Returns true if the request was handled (caller must stop), else false so
 * the caller's own route chain continues to its 404 fallthrough.
 */
function dispatchRunApi(runApi, req, res, method, pathname, parsedUrl) {
  if (pathname === "/api/projects" && method === "GET") {
    runApi.handleListProjects(req, res);
    return true;
  }
  if (pathname === "/api/run" && method === "POST") {
    runApi.handleCreateRun(req, res);
    return true;
  }
  if (pathname === "/api/runs" && method === "GET") {
    runApi.handleListRuns(req, res, parsedUrl);
    return true;
  }
  const runIdMatch = pathname.match(/^\/api\/run\/([^/]+)(?:\/(cancel|spec-reply|spec-confirm|stream))?$/);
  if (runIdMatch) {
    // H3-1: validate runId before any filesystem lookup.
    const rawRunId = decodeURIComponent(runIdMatch[1]);
    if (!isValidRunId(rawRunId)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_run_id" }));
      return true;
    }
    const runId = rawRunId;
    const sub = runIdMatch[2];
    if (!sub && method === "GET") {
      runApi.handleGetRun(req, res, runId, parsedUrl);
      return true;
    }
    if (sub === "cancel" && method === "POST") {
      runApi.handleCancelRun(req, res, runId, parsedUrl);
      return true;
    }
    if (sub === "spec-reply" && method === "POST") {
      runApi.handleSpecReply(req, res, runId, parsedUrl);
      return true;
    }
    if (sub === "spec-confirm" && method === "POST") {
      runApi.handleSpecConfirm(req, res, runId, parsedUrl);
      return true;
    }
    if (sub === "stream" && method === "GET") {
      runApi.handleRunStream(req, res, runId, parsedUrl);
      return true;
    }
  }
  return false;
}

// ─── Provider Settings API (Dashboard Productization PR 2) ───────────────────
function createProviderSettingsApi(engine) {
  const {
    resolveProject,
    validateProjectName,
    isLegacyLayout,
    getAegisRoot,
    DASHBOARD_PROVIDER_IDS,
    globalDashboardSettingsPath,
    projectDashboardSettingsPath,
    readDashboardSettings,
    writeDashboardSettings,
    emptyDashboardSettings,
    findSecretLikeField,
    isSafeProviderBaseUrl,
    sanitizeProviderPreference,
    updateProviderPreference,
    buildProviderSettingsStatus,
    probeProvider,
  } = engine;

  const providerIds = new Set(DASHBOARD_PROVIDER_IDS);

  function invalidProvider(res, providerId) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "provider_not_found", providerId }));
  }

  function resolveSettingsProject(parsedUrl, res) {
    const projectName = projectQueryValue(parsedUrl);
    if (projectName !== undefined) {
      const validation = validateProjectName(projectName);
      if (!validation.valid) {
        invalidProjectResponse(res, validation.reason);
        return null;
      }
    }
    const aegisRoot = getAegisRoot();
    const legacyDefault = projectName === "default" && isLegacyLayout(aegisRoot);
    const ctx = projectName === undefined || legacyDefault ? resolveProject({}) : resolveProject({ project: projectName });
    const isLegacyFlatDefault =
      ctx.name === "default" &&
      isLegacyLayout(aegisRoot) &&
      path.resolve(ctx.root) === path.resolve(aegisRoot);
    return {
      ctx,
      globalPath: globalDashboardSettingsPath(aegisRoot),
      projectPath: isLegacyFlatDefault ? null : projectDashboardSettingsPath(ctx.root),
      legacyDefault: isLegacyFlatDefault,
    };
  }

  function loadStatus(selection) {
    const globalSettings = readDashboardSettings(selection.globalPath);
    const projectSettings = selection.projectPath ? readDashboardSettings(selection.projectPath) : emptyDashboardSettings();
    return buildProviderSettingsStatus({
      projectName: selection.ctx.name,
      globalSettings,
      projectSettings,
      globalPath: selection.globalPath,
      projectPath: selection.projectPath,
      env: process.env,
    });
  }

  function handleListProviders(req, res, parsedUrl) {
    if (denyIfCrossOrigin(req, res)) return;
    const selection = resolveSettingsProject(parsedUrl, res);
    if (!selection) return;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(loadStatus(selection), null, 2));
  }

  function parseJsonBody(body, res) {
    try {
      return JSON.parse(body || "{}");
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_json" }));
      return null;
    }
  }

  function rejectSecretsIfPresent(parsed, res) {
    const secretPath = findSecretLikeField(parsed);
    if (!secretPath) return false;
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      error: "secret_field_rejected",
      message: `Secret-like settings field is not allowed (${secretPath}). Values are redacted and were not persisted.`,
    }));
    return true;
  }

  function handlePutProvider(req, res, providerId, parsedUrl) {
    if (denyIfCrossOrigin(req, res)) return;
    if (!providerIds.has(providerId)) {
      invalidProvider(res, providerId);
      return;
    }
    readBodyCapped(req, res, (body) => {
      const parsed = parseJsonBody(body, res);
      if (!parsed) return;
      if (rejectSecretsIfPresent(parsed, res)) return;
      const { scope, ...rawPreference } = parsed;
      const targetScope = parsedUrl.searchParams.get("scope") ?? scope ?? "project";
      if (targetScope !== "global" && targetScope !== "project") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_scope", allowed: ["global", "project"] }));
        return;
      }
      const sanitized = sanitizeProviderPreference(providerId, rawPreference);
      if (!sanitized.ok) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: sanitized.code ?? "invalid_provider_settings", message: sanitized.error }));
        return;
      }
      const selection = resolveSettingsProject(parsedUrl, res);
      if (!selection) return;
      const targetPath = targetScope === "global" || !selection.projectPath ? selection.globalPath : selection.projectPath;
      const current = readDashboardSettings(targetPath);
      const updated = updateProviderPreference(current, providerId, sanitized.preference);
      try {
        writeDashboardSettings(targetPath, updated);
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "settings_write_failed", message: err?.message ?? String(err) }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        project: selection.ctx.name,
        providerId,
        scope: targetScope === "global" || !selection.projectPath ? "global" : "project",
        legacyDefault: selection.legacyDefault,
        status: loadStatus(selection).providers.find((p) => p.id === providerId) ?? null,
      }, null, 2));
    });
  }

  function handleProbeProvider(req, res, providerId, parsedUrl) {
    if (denyIfCrossOrigin(req, res)) return;
    if (!providerIds.has(providerId)) {
      invalidProvider(res, providerId);
      return;
    }
    readBodyCapped(req, res, async (body) => {
      const parsed = parseJsonBody(body, res);
      if (!parsed) return;
      if (rejectSecretsIfPresent(parsed, res)) return;
      const selection = resolveSettingsProject(parsedUrl, res);
      if (!selection) return;
      const status = loadStatus(selection);
      const row = status.providers.find((p) => p.id === providerId);
      const baseUrl = typeof parsed.baseUrl === "string" ? parsed.baseUrl : row?.baseUrl;
      if (!baseUrl) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "missing_base_url" }));
        return;
      }
      if (!isSafeProviderBaseUrl(baseUrl)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: "invalid_base_url",
          message: "baseUrl must be a clean origin URL with no username, password, path, query string, or fragment",
        }));
        return;
      }
      const result = await probeProvider({ providerId, baseUrl, timeoutMs: 700 });
      if (providerId !== "ollama") {
        res.writeHead(400, { "Content-Type": "application/json" });
      } else if (!result.ok && /loopback/.test(result.message)) {
        res.writeHead(400, { "Content-Type": "application/json" });
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
      }
      res.end(JSON.stringify(result));
    });
  }

  return {
    handleListProviders,
    handlePutProvider,
    handleProbeProvider,
  };
}

function dispatchProviderSettingsApi(settingsApi, req, res, method, pathname, parsedUrl) {
  if (pathname === "/api/settings/providers" && method === "GET") {
    settingsApi.handleListProviders(req, res, parsedUrl);
    return true;
  }
  const match = pathname.match(/^\/api\/settings\/providers\/([^/]+)(?:\/(probe))?$/);
  if (!match) return false;
  const providerId = decodeURIComponent(match[1]);
  const sub = match[2];
  if (!sub && method === "PUT") {
    settingsApi.handlePutProvider(req, res, providerId, parsedUrl);
    return true;
  }
  if (sub === "probe" && method === "POST") {
    settingsApi.handleProbeProvider(req, res, providerId, parsedUrl);
    return true;
  }
  return false;
}

// ─── DETAIL mode (v3.1, unchanged behaviour) ─────────────────────────────────
async function runDetailMode(engine) {
  const {
    buildDashboardState,
    toSseMessages,
    AuditLog,
    scoreExecution,
    loadPlanFromYaml,
    validateDAG,
    savePlanToYaml,
    evaluatePolicy,
    PatternStore,
  } = engine;
  const POLICY_CONFIG_PATH = process.env.AEGIS_POLICY_CONFIG ?? ".aegis/policy.json";
  const PATTERN_STORE_PATH = process.env.AEGIS_PATTERN_STORE ?? ".aegis/patterns.jsonl";
  const runApi = createRunApi(engine);
  const settingsApi = createProviderSettingsApi(engine);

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
  /** @type {number|null} The plan file's mtime — the DAG editor's optimistic-lock token */
  let planVersion = null;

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
        planVersion = fs.statSync(PLAN_PATH).mtimeMs;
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
  // v4.5: per-node output stream subscribers, keyed by node_id (GET /api/node/:id/output).
  /** @type {Map<string, Set<http.ServerResponse>>} */
  const nodeOutputClients = new Map();
  let browserIdleTimer = null;
  let lingerTimer = null;
  let isShuttingDown = false;

  // ── v4.5 real-time node control + output helpers ──

  /**
   * Collect a node's output chunks from the events seen so far. Output text is
   * carried by `output` (full) or `output_preview` (first 200 chars) fields, and
   * a NODE_FAILED event contributes its error as a terminal chunk.
   */
  function collectNodeOutput(nodeId) {
    const chunks = [];
    for (const ev of events) {
      if (ev.node_id !== nodeId) continue;
      const text = typeof ev.output === "string" && ev.output
        ? ev.output
        : (typeof ev.output_preview === "string" ? ev.output_preview : "");
      if (text) chunks.push(text);
      if (ev.event === "NODE_FAILED" && typeof ev.error === "string" && ev.error) {
        chunks.push(`[error] ${ev.error}`);
      }
    }
    return chunks;
  }

  /** The output text contributed by a single new event (for live streaming). */
  function eventOutputChunk(ev) {
    if (typeof ev.output === "string" && ev.output) return ev.output;
    if (typeof ev.output_preview === "string" && ev.output_preview) return ev.output_preview;
    if (ev.event === "NODE_FAILED" && typeof ev.error === "string" && ev.error) return `[error] ${ev.error}`;
    return "";
  }

  function broadcastNodeOutput(nodeId, msg) {
    const set = nodeOutputClients.get(nodeId);
    if (!set || set.size === 0) return;
    const frame = formatSseMessage(msg, undefined);
    for (const client of set) {
      try { client.write(frame); } catch { set.delete(client); }
    }
  }

  /**
   * Append a NODE_PAUSED/NODE_RESUMED control event to the audit log. A fresh
   * AuditLog re-reads seq + prevHash from disk so the HMAC chain (P4) stays
   * intact even though the orchestrator is the usual writer. The tailer then
   * picks the new line up and propagates the state change to every SSE client.
   */
  function appendNodeControl(nodeId, paused) {
    const log = new AuditLog(AUDIT_LOG_PATH);
    return log.append(paused ? "NODE_PAUSED" : "NODE_RESUMED", executionId, {
      node_id: nodeId,
      source: "dashboard",
    });
  }

  // ── Rebuild state from current events array ──
  function rebuildState() {
    state = buildDashboardState(events, {
      plan: plan ?? undefined,
      policy: policy ?? undefined,
      approval: approval ?? undefined,
      waves: waves ?? undefined,
      badge: badge ?? undefined,
      executionId,
      planVersion: planVersion ?? undefined,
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
    for (const set of nodeOutputClients.values()) {
      for (const client of set) { try { client.end(); } catch { /* ignore */ } }
      set.clear();
    }
    nodeOutputClients.clear();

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

      // v4.5: fan new output out to any per-node stream subscribers.
      if (event.node_id && nodeOutputClients.has(event.node_id)) {
        const chunk = eventOutputChunk(event);
        const node = state.nodes[event.node_id];
        broadcastNodeOutput(event.node_id, {
          type: "node-output",
          nodeId: event.node_id,
          event: event.event,
          chunk,
          status: node ? node.status : "UNKNOWN",
          paused: node ? node.paused : false,
        });
      }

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

  // ── v4.6: GET/POST handlers for execution-level checkpoint listing + resume.
  // Resume appends EXECUTION_RESUMED via a *fresh* AuditLog instance, mirroring
  // how v4.5's node pause/resume re-reads seq/prevHash from disk so the
  // dashboard-initiated write correctly continues the orchestrator's HMAC chain.
  function handleExecutionCheckpointApi(req, res, method, id, sub) {
    const decodedId = decodeURIComponent(id);
    if (decodedId !== executionId) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "execution_not_found" }));
      return;
    }

    if (method === "GET" && sub === "checkpoints") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ executionId, checkpoints: state.checkpointList }));
      return;
    }

    if (method === "POST" && sub === "resume") {
      if (denyIfCrossOrigin(req, res)) return;
      readBodyCapped(req, res, (body) => {
        let parsed;
        try {
          parsed = JSON.parse(body || "{}");
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_json" }));
          return;
        }

        const checkpointId = parsed.checkpoint_id;
        const cp = state.checkpointList.find((c) => c.checkpointId === checkpointId);
        if (!cp) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "checkpoint_not_found" }));
          return;
        }

        let fresh;
        try {
          fresh = new AuditLog(AUDIT_LOG_PATH);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "audit_log_unavailable", message: err?.message ?? String(err) }));
          return;
        }

        // Idempotency (fix M4): a double-click (or a retried request) must not
        // append a second EXECUTION_RESUMED for the same checkpoint.
        const alreadyResumed = fresh
          .read(executionId)
          .some((e) => e.event === "EXECUTION_RESUMED" && e["checkpoint_id"] === cp.checkpointId);
        if (alreadyResumed) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "already_resumed", checkpointId: cp.checkpointId }));
          return;
        }

        const appended = fresh.append("EXECUTION_RESUMED", executionId, {
          checkpoint_id: cp.checkpointId,
          nodes_completed: cp.nodesCompleted,
          source: "dashboard",
        });

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          executionId,
          checkpointId: cp.checkpointId,
          nodesCompleted: cp.nodesCompleted,
          seq: appended.seq,
        }));
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  }

  // ── v4.9: GET /api/plan, POST /api/plan, POST /api/plan/validate ──
  // The interactive DAG editor's server-side surface. The mtime of the plan
  // file doubles as an optimistic-concurrency version token (no separate
  // version store needed) and `phase !== 'review'` is the authoritative lock
  // (P1) — a hand-crafted request can't bypass it even if a stale client UI
  // still shows the edit form.
  function handlePlanApi(req, res, method, sub) {
    if (method === "GET" && !sub) {
      if (!fs.existsSync(PLAN_PATH)) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "plan_not_found" }));
        return;
      }
      let dagPlan;
      try {
        dagPlan = loadPlanFromYaml(PLAN_PATH);
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "plan_load_failed", message: err?.message ?? String(err) }));
        return;
      }
      const version = fs.statSync(PLAN_PATH).mtimeMs;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ plan: dagPlan, version }));
      return;
    }

    if (method === "POST" && sub === "validate") {
      if (denyIfCrossOrigin(req, res)) return;
      readBodyCapped(req, res, (body) => {
        let parsed;
        try {
          parsed = JSON.parse(body);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_json" }));
          return;
        }
        const result = validateDAG(parsed.plan);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ valid: result.valid, errors: result.errors }));
      });
      return;
    }

    if (method === "POST" && !sub) {
      if (denyIfCrossOrigin(req, res)) return;
      readBodyCapped(req, res, (body) => {
        let parsed;
        try {
          parsed = JSON.parse(body);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_json" }));
          return;
        }

        if (state.phase !== "review") {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "execution in progress" }));
          return;
        }

        const liveVersion = fs.existsSync(PLAN_PATH) ? fs.statSync(PLAN_PATH).mtimeMs : null;
        if (liveVersion !== parsed.version) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "plan changed" }));
          return;
        }

        const result = validateDAG(parsed.plan);
        if (!result.valid) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_plan", details: result.errors }));
          return;
        }

        let policyDecision;
        try {
          const patternStore = new PatternStore(PATTERN_STORE_PATH);
          policyDecision = evaluatePolicy(parsed.plan, patternStore, POLICY_CONFIG_PATH);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "policy_eval_failed", message: err?.message ?? String(err) }));
          return;
        }

        try {
          savePlanToYaml(parsed.plan, PLAN_PATH);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "save_failed", message: err?.message ?? String(err) }));
          return;
        }

        tryLoadPlan();
        policy = policyDecision;
        rebuildState();

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: true, policyDecision }));
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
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
      serveHtml(res);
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

    // ── v4.6: GET /api/execution/:id/checkpoints, POST /api/execution/:id/resume ──
    const execApiMatch = pathname.match(/^\/api\/execution\/([^/]+)\/(checkpoints|resume)$/);
    if (execApiMatch) {
      handleExecutionCheckpointApi(req, res, method, execApiMatch[1], execApiMatch[2]);
      return;
    }

    // ── v4.9: GET /api/plan, POST /api/plan, POST /api/plan/validate ──
    const planApiMatch = pathname.match(/^\/api\/plan(?:\/(validate))?$/);
    if (planApiMatch) {
      handlePlanApi(req, res, method, planApiMatch[1]);
      return;
    }

    // ── Dashboard Productization PR 2: provider settings endpoints ──
    if (dispatchProviderSettingsApi(settingsApi, req, res, method, pathname, parsedUrl)) return;

    // ── Phase 4 (v0.4.1): /api/run... run-lifecycle endpoints ──
    if (dispatchRunApi(runApi, req, res, method, pathname, parsedUrl)) return;

    // ── GET /healthz → health check ──
    if (method === "GET" && pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, mode: "detail", phase: state.phase, clients: clients.size }));
      return;
    }

    // ── POST /approve → write approval ──
    if (method === "POST" && pathname === "/approve") {
      if (denyIfCrossOrigin(req, res)) return;
      readBodyCapped(req, res, (body) => {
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

    // ── GET /api/node/:id/output → per-node output SSE stream (v4.5) ──
    if (method === "GET" && pathname.startsWith("/api/node/") && pathname.endsWith("/output")) {
      const nodeId = decodeURIComponent(pathname.slice("/api/node/".length, -"/output".length));
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders?.();

      // Replay buffered output, then a status frame, then keep the stream open.
      const node = state.nodes[nodeId];
      for (const chunk of collectNodeOutput(nodeId)) {
        res.write(formatSseMessage({ type: "node-output", nodeId, chunk }, undefined));
      }
      res.write(formatSseMessage({
        type: "node-status",
        nodeId,
        status: node ? node.status : "UNKNOWN",
        paused: node ? node.paused : false,
      }, undefined));

      let set = nodeOutputClients.get(nodeId);
      if (!set) { set = new Set(); nodeOutputClients.set(nodeId, set); }
      set.add(res);

      req.on("close", () => {
        const s = nodeOutputClients.get(nodeId);
        if (s) { s.delete(res); if (s.size === 0) nodeOutputClients.delete(nodeId); }
      });
      return;
    }

    // ── POST /api/node/:id/pause | /resume → control a node (v4.5) ──
    if (
      method === "POST" &&
      pathname.startsWith("/api/node/") &&
      (pathname.endsWith("/pause") || pathname.endsWith("/resume"))
    ) {
      if (denyIfCrossOrigin(req, res)) return;
      const isPause = pathname.endsWith("/pause");
      const suffix = isPause ? "/pause" : "/resume";
      const nodeId = decodeURIComponent(pathname.slice("/api/node/".length, -suffix.length));

      if (!state.nodes[nodeId]) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "node_not_found", nodeId }));
        return;
      }

      let ev;
      try {
        ev = appendNodeControl(nodeId, isPause);
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "control_write_failed", message: err?.message ?? String(err) }));
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, nodeId, state: isPause ? "paused" : "running", seq: ev.seq }));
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
  const startupInfo = { url, port, executionId, mode: "detail" };
  process.stdout.write(JSON.stringify(startupInfo) + "\n");

  const modeLine = replayMode
    ? `Mode: replay (execution ${state.phase === "aborted" ? "aborted" : "completed"})`
    : "Mode: live";
  process.stdout.write(
    [
      `🚀 Aegis Dashboard running at ${displayUrl}`,
      `   Project: ${PROJECT_NAME}`,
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

// ─── CANVAS mode (v4.1) ───────────────────────────────────────────────────────
async function runCanvasMode(engine) {
  const {
    buildDashboardState,
    toSseMessages,
    buildCanvasState,
    AuditLog,
    loadPlanFromYaml,
    validateDAG,
    savePlanToYaml,
    evaluatePolicy,
    PatternStore,
    resolveProject,
    validateProjectName,
    isLegacyLayout,
    getAegisRoot,
  } = engine;
  const POLICY_CONFIG_PATH = process.env.AEGIS_POLICY_CONFIG ?? ".aegis/policy.json";
  const PATTERN_STORE_PATH = process.env.AEGIS_PATTERN_STORE ?? ".aegis/patterns.jsonl";
  const runApi = createRunApi(engine);
  const settingsApi = createProviderSettingsApi(engine);

  /** @type {Map<string, object[]>} execution_id → that execution's events, in arrival order. */
  const executionsMap = new Map();
  /** @type {Set<string>} execution_ids the canvas has already announced via "execution-added". */
  const knownExecIds = new Set();
  /** @type {Map<string, object>} execution_id → last built DashboardState (detail channel diffing). */
  const detailState = new Map();

  /** @type {Set<http.ServerResponse>} clients on the canvas channel (GET /events, no ?exec=). */
  const canvasClients = new Set();
  /** @type {Map<string, Set<http.ServerResponse>>} clients on the detail channel, keyed by execution_id. */
  const detailClients = new Map();
  // v4.5: per-node output subscribers, keyed by `${execId} ${nodeId}`.
  /** @type {Map<string, Set<http.ServerResponse>>} */
  const nodeOutputClients = new Map();

  const outKey = (execId, nodeId) => `${execId} ${nodeId}`;

  function collectNodeOutput(execId, nodeId) {
    const chunks = [];
    for (const ev of executionsMap.get(execId) ?? []) {
      if (ev.node_id !== nodeId) continue;
      const text = typeof ev.output === "string" && ev.output
        ? ev.output
        : (typeof ev.output_preview === "string" ? ev.output_preview : "");
      if (text) chunks.push(text);
      if (ev.event === "NODE_FAILED" && typeof ev.error === "string" && ev.error) {
        chunks.push(`[error] ${ev.error}`);
      }
    }
    return chunks;
  }

  function eventOutputChunk(ev) {
    if (typeof ev.output === "string" && ev.output) return ev.output;
    if (typeof ev.output_preview === "string" && ev.output_preview) return ev.output_preview;
    if (ev.event === "NODE_FAILED" && typeof ev.error === "string" && ev.error) return `[error] ${ev.error}`;
    return "";
  }

  function broadcastNodeOutput(execId, nodeId, msg) {
    const set = nodeOutputClients.get(outKey(execId, nodeId));
    if (!set || set.size === 0) return;
    const frame = formatSseMessage(msg, undefined);
    for (const client of set) {
      try { client.write(frame); } catch { set.delete(client); }
    }
  }

  function appendNodeControl(execId, nodeId, paused) {
    const log = new AuditLog(AUDIT_LOG_PATH);
    return log.append(paused ? "NODE_PAUSED" : "NODE_RESUMED", execId, {
      node_id: nodeId,
      source: "dashboard",
    });
  }

  let browserIdleTimer = null;
  let isShuttingDown = false;

  function totalClientCount() {
    let n = canvasClients.size;
    for (const set of detailClients.values()) n += set.size;
    return n;
  }

  function buildCanvas() {
    const allEvents = [];
    for (const evs of executionsMap.values()) allEvents.push(...evs);
    return buildCanvasState(allEvents, PROJECT_NAME);
  }

  function broadcastCanvas(msg) {
    if (canvasClients.size === 0) return;
    const frame = formatSseMessage({ project: PROJECT_NAME, ...msg }, undefined);
    for (const client of canvasClients) {
      try {
        client.write(frame);
      } catch {
        canvasClients.delete(client);
      }
    }
  }

  function broadcastDetail(execId, messages, seq) {
    const set = detailClients.get(execId);
    if (!set || set.size === 0) return;
    for (const msg of messages) {
      const frame = formatSseMessage({ project: PROJECT_NAME, ...msg }, seq);
      for (const client of set) {
        try {
          client.write(frame);
        } catch {
          set.delete(client);
        }
      }
    }
  }

  function checkBrowserIdle() {
    if (totalClientCount() === 0) {
      if (!browserIdleTimer) {
        browserIdleTimer = setTimeout(() => {
          process.stderr.write("[aegis-dashboard] No browser clients; shutting down after idle grace.\n");
          shutdown("signal");
        }, BROWSER_IDLE_GRACE_MS);
      }
    } else if (browserIdleTimer) {
      clearTimeout(browserIdleTimer);
      browserIdleTimer = null;
    }
  }

  function samePath(a, b) {
    return path.resolve(a) === path.resolve(b);
  }

  function resolveCanvasProject(parsedUrl, res) {
    const projectName = projectQueryValue(parsedUrl);
    if (projectName !== undefined) {
      const validation = validateProjectName(projectName);
      if (!validation.valid) {
        if (res) invalidProjectResponse(res, validation.reason);
        return null;
      }
    }
    if (projectName === undefined) {
      return { name: PROJECT_NAME, auditLogPath: AUDIT_LOG_PATH, active: true };
    }
    const legacyDefault = projectName === "default" && isLegacyLayout(getAegisRoot());
    const ctx = legacyDefault ? resolveProject({}) : resolveProject({ project: projectName });
    return {
      name: ctx.name,
      auditLogPath: ctx.auditLogPath,
      active: samePath(ctx.auditLogPath, AUDIT_LOG_PATH),
    };
  }

  function executionEventsForProject(selection, execId) {
    if (selection.active) return executionsMap.get(execId) ?? [];
    return new AuditLog(selection.auditLogPath).read(execId);
  }

  function shutdown(reason) {
    if (isShuttingDown) return;
    isShuttingDown = true;

    for (const client of canvasClients) {
      try { client.end(); } catch { /* ignore */ }
    }
    canvasClients.clear();
    for (const set of detailClients.values()) {
      for (const client of set) {
        try { client.end(); } catch { /* ignore */ }
      }
      set.clear();
    }
    for (const set of nodeOutputClients.values()) {
      for (const client of set) { try { client.end(); } catch { /* ignore */ } }
      set.clear();
    }
    nodeOutputClients.clear();

    if (browserIdleTimer) { clearTimeout(browserIdleTimer); browserIdleTimer = null; }
    if (heartbeatTimer) clearInterval(heartbeatTimer);

    tailer.stop();
    server.close(() => process.exit(0));
    void reason;
  }

  // ── Process incoming event batches from the (unfiltered) LogTailer ──
  function onNewEvents(newEvents) {
    for (const event of newEvents) {
      const execId = event.execution_id;
      if (!execId) continue;

      const isNewExecution = !knownExecIds.has(execId);
      knownExecIds.add(execId);

      const group = executionsMap.get(execId);
      if (group) {
        group.push(event);
      } else {
        executionsMap.set(execId, [event]);
      }

      // ── Detail channel: scoped DashboardState diffing for this execId ──
      if (detailClients.has(execId)) {
        const prevDetail = detailState.get(execId) ?? buildDashboardState([], { executionId: execId });
        const nextDetail = buildDashboardState(executionsMap.get(execId), { executionId: execId });
        detailState.set(execId, nextDetail);
        const msgs = toSseMessages(event, prevDetail, nextDetail);
        broadcastDetail(execId, msgs, event.seq);
        // v4.5: fan node output out to per-node subscribers for this execution.
        if (event.node_id && nodeOutputClients.has(outKey(execId, event.node_id))) {
          const node = nextDetail.nodes[event.node_id];
          broadcastNodeOutput(execId, event.node_id, {
            type: "node-output",
            nodeId: event.node_id,
            event: event.event,
            chunk: eventOutputChunk(event),
            status: node ? node.status : "UNKNOWN",
            paused: node ? node.paused : false,
          });
        }
      } else {
        // Keep detailState fresh even with no subscribers yet, so the first
        // subscriber's snapshot is immediately consistent.
        detailState.set(execId, buildDashboardState(executionsMap.get(execId), { executionId: execId }));
      }

      // ── Canvas channel: rebuild and announce the affected card ──
      const canvas = buildCanvas();
      const summary = canvas.executions.find((e) => e.executionId === execId);
      if (summary) {
        broadcastCanvas({
          type: isNewExecution ? "execution-added" : "execution-updated",
          summary,
        });
      }
      broadcastCanvas({
        type: "aggregates",
        state: {
          totalTokens: canvas.totalTokens,
          totalCost: canvas.totalCost,
          avgQuality: canvas.avgQuality,
          bestQuality: canvas.executions.reduce((m, e) => Math.max(m, e.qualityScore), 0),
          patternsLearned: canvas.patternsLearned,
          activeExecutionId: canvas.activeExecutionId,
        },
      });
    }
    checkBrowserIdle();
  }

  // ── v4.6: GET/POST handlers for execution-level checkpoint listing + resume,
  // scoped by the :id path segment (canvas mode serves many executions, so
  // there is no implicit ?exec= the way node pause/resume needs one).
  function handleExecutionCheckpointApi(req, res, method, id, sub) {
    const execId = decodeURIComponent(id);
    const group = executionsMap.get(execId);
    if (!group) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "execution_not_found", executionId: execId }));
      return;
    }

    if (method === "GET" && sub === "checkpoints") {
      const ds = detailState.get(execId) ?? buildDashboardState(group, { executionId: execId });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ executionId: execId, checkpoints: ds.checkpointList }));
      return;
    }

    if (method === "POST" && sub === "resume") {
      if (denyIfCrossOrigin(req, res)) return;
      readBodyCapped(req, res, (body) => {
        let parsed;
        try {
          parsed = JSON.parse(body || "{}");
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_json" }));
          return;
        }

        const ds = detailState.get(execId) ?? buildDashboardState(group, { executionId: execId });
        const cp = ds.checkpointList.find((c) => c.checkpointId === parsed.checkpoint_id);
        if (!cp) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "checkpoint_not_found" }));
          return;
        }

        let fresh;
        try {
          fresh = new AuditLog(AUDIT_LOG_PATH);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "audit_log_unavailable", message: err?.message ?? String(err) }));
          return;
        }

        // Idempotency (fix M4): a double-click (or a retried request) must not
        // append a second EXECUTION_RESUMED for the same checkpoint.
        const alreadyResumed = fresh
          .read(execId)
          .some((e) => e.event === "EXECUTION_RESUMED" && e["checkpoint_id"] === cp.checkpointId);
        if (alreadyResumed) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "already_resumed", checkpointId: cp.checkpointId }));
          return;
        }

        const appended = fresh.append("EXECUTION_RESUMED", execId, {
          checkpoint_id: cp.checkpointId,
          nodes_completed: cp.nodesCompleted,
          source: "dashboard",
        });

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          executionId: execId,
          checkpointId: cp.checkpointId,
          nodesCompleted: cp.nodesCompleted,
          seq: appended.seq,
        }));
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  }

  const tailer = new LogTailer(AUDIT_LOG_PATH, undefined, onNewEvents);
  tailer.start();

  const heartbeatTimer = setInterval(() => {
    for (const client of canvasClients) {
      try { client.write(": keepalive\n\n"); } catch { canvasClients.delete(client); }
    }
    for (const set of detailClients.values()) {
      for (const client of set) {
        try { client.write(": keepalive\n\n"); } catch { set.delete(client); }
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
      serveHtml(res);
      return;
    }

    // ── GET /api/canvas → CanvasState JSON ──
    if (method === "GET" && pathname === "/api/canvas") {
      const selection = resolveCanvasProject(parsedUrl, res);
      if (!selection) return;
      res.writeHead(200, { "Content-Type": "application/json" });
      if (selection.active) {
        res.end(JSON.stringify(buildCanvas(), null, 2));
      } else {
        const events = new AuditLog(selection.auditLogPath).read();
        res.end(JSON.stringify(buildCanvasState(events, selection.name), null, 2));
      }
      return;
    }

    // ── GET /api/plan → returns { plan, version } or 404 ──
    if (method === "GET" && pathname === "/api/plan") {
      if (!fs.existsSync(PLAN_PATH)) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "plan_not_found" }));
        return;
      }
      try {
        const plan = loadPlanFromYaml(PLAN_PATH);
        const stat = fs.statSync(PLAN_PATH);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ plan, version: stat.mtimeMs }));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "plan_parse_failed", message: err?.message ?? String(err) }));
      }
      return;
    }

    // ── POST /api/plan/validate → returns { valid, errors } ──
    if (method === "POST" && pathname === "/api/plan/validate") {
      if (denyIfCrossOrigin(req, res)) return;
      readBodyCapped(req, res, (body) => {
        let parsed;
        try {
          parsed = JSON.parse(body);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_json" }));
          return;
        }

        const { plan } = parsed;
        if (!plan || typeof plan !== "object") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "missing_plan" }));
          return;
        }

        const result = validateDAG(plan);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ valid: result.valid, errors: result.errors || [] }));
      });
      return;
    }

    // ── POST /api/plan → save plan and return policyDecision ──
    if (method === "POST" && pathname === "/api/plan") {
      if (denyIfCrossOrigin(req, res)) return;
      readBodyCapped(req, res, (body) => {
        let parsed;
        try {
          parsed = JSON.parse(body);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_json" }));
          return;
        }

        const { plan, version } = parsed;
        if (!plan || typeof plan !== "object") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "missing_plan" }));
          return;
        }

        // Validate the plan
        const validation = validateDAG(plan);
        if (!validation.valid) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_plan", details: validation.errors || [] }));
          return;
        }

        // Check version mismatch (optimistic locking)
        if (fs.existsSync(PLAN_PATH)) {
          const stat = fs.statSync(PLAN_PATH);
          if (stat.mtimeMs !== version) {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "plan changed" }));
            return;
          }
        }

        // Check if any tracked execution is still running — PLAN_PATH is
        // shared across every execution on this canvas, so any one of them
        // mid-flight locks edits. detailState's phase can't be used here: it
        // only reaches "executing" once an approval record says "go", which
        // canvas mode never loads per-execution, so it would never trip.
        // buildCanvas()'s per-execution status is derived purely from node
        // started/completed/failed events instead, so it catches in-flight
        // runs even before any approval is recorded.
        for (const summary of buildCanvas().executions) {
          if (summary.status === "running") {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "execution in progress" }));
            return;
          }
        }

        // Save the plan
        try {
          fs.mkdirSync(path.dirname(PLAN_PATH), { recursive: true });
          savePlanToYaml(plan, PLAN_PATH);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "save_failed", message: err?.message ?? String(err) }));
          return;
        }

        // Evaluate policy for the saved plan
        let policyDecision;
        try {
          const patternStore = new PatternStore(PATTERN_STORE_PATH);
          policyDecision = evaluatePolicy(plan, patternStore, POLICY_CONFIG_PATH);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "policy_evaluation_failed", message: err?.message ?? String(err) }));
          return;
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: true, policyDecision }));
      });
      return;
    }

    // ── v4.6: GET /api/execution/:id/checkpoints, POST /api/execution/:id/resume ──
    const execApiMatch = pathname.match(/^\/api\/execution\/([^/]+)\/(checkpoints|resume)$/);
    if (execApiMatch) {
      handleExecutionCheckpointApi(req, res, method, execApiMatch[1], execApiMatch[2]);
      return;
    }

    // ── GET /api/execution/:id → DashboardState JSON for one execution ──
    if (method === "GET" && pathname.startsWith("/api/execution/")) {
      const id = decodeURIComponent(pathname.slice("/api/execution/".length));
      const selection = resolveCanvasProject(parsedUrl, res);
      if (!selection) return;
      const group = executionEventsForProject(selection, id);
      if (group.length === 0) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "execution_not_found", executionId: id, project: selection.name }));
        return;
      }
      const ds = buildDashboardState(group, { executionId: id });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ project: selection.name, ...ds }, null, 2));
      return;
    }

    // ── GET /events[?exec=<id>] → canvas or detail SSE channel ──
    if (method === "GET" && pathname === "/events") {
      const execParam = parsedUrl.searchParams.get("exec");
      const selection = resolveCanvasProject(parsedUrl, res);
      if (!selection) return;
      if (execParam) {
        const group = executionEventsForProject(selection, execParam);
        if (group.length === 0) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "execution_not_found", executionId: execParam, project: selection.name }));
          return;
        }
      }

      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders?.();

      if (execParam) {
        // Detail channel, scoped to one execution.
        const group = executionEventsForProject(selection, execParam);
        const ds = selection.active
          ? detailState.get(execParam) ?? buildDashboardState(group, { executionId: execParam })
          : buildDashboardState(group, { executionId: execParam });
        res.write(formatSseMessage({ type: "snapshot", project: selection.name, state: ds }, undefined));
        for (const event of group) {
          res.write(formatSseMessage({ type: "event", project: selection.name, event }, event.seq));
        }

        let set;
        if (selection.active) {
          set = detailClients.get(execParam);
          if (!set) {
            set = new Set();
            detailClients.set(execParam, set);
          }
          set.add(res);
        }
        checkBrowserIdle();

        req.on("close", () => {
          if (set) set.delete(res);
          checkBrowserIdle();
        });
      } else {
        // Canvas channel, project-wide.
        const canvas = selection.active
          ? buildCanvas()
          : buildCanvasState(new AuditLog(selection.auditLogPath).read(), selection.name);
        res.write(formatSseMessage({ type: "canvas-snapshot", project: canvas.projectName, state: canvas }, undefined));
        if (selection.active) canvasClients.add(res);
        checkBrowserIdle();

        req.on("close", () => {
          canvasClients.delete(res);
          checkBrowserIdle();
        });
      }
      return;
    }

    // ── Dashboard Productization PR 2: provider settings endpoints ──
    if (dispatchProviderSettingsApi(settingsApi, req, res, method, pathname, parsedUrl)) return;

    // ── Phase 4 (v0.4.1): /api/run... run-lifecycle endpoints ──
    if (dispatchRunApi(runApi, req, res, method, pathname, parsedUrl)) return;

    // ── GET /healthz → health check ──
    if (method === "GET" && pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, mode: "canvas", executions: executionsMap.size, clients: totalClientCount() }));
      return;
    }

    // ── POST /approve → write approval for a given executionId ──
    if (method === "POST" && pathname === "/approve") {
      if (denyIfCrossOrigin(req, res)) return;
      readBodyCapped(req, res, (body) => {
        let parsed;
        try {
          parsed = JSON.parse(body);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_json" }));
          return;
        }

        const { executionId: reqExecId, decision } = parsed;

        if (typeof reqExecId !== "string" || !reqExecId) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "missing_execution_id" }));
          return;
        }

        if (decision !== "go" && decision !== "abort") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_decision", allowed: ["go", "abort"] }));
          return;
        }

        let result;
        try {
          result = writeApproval(APPROVALS_DIR, reqExecId, decision, "dashboard");
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "write_failed", message: err?.message ?? String(err) }));
          return;
        }

        if (result.accepted) {
          broadcastDetail(reqExecId, [{ type: "approval", approval: result.record }], undefined);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ accepted: true, decision: result.record.decision, source: result.record.source }));
        } else {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "already_decided", existing: result.record }));
        }
      });
      return;
    }

    // ── GET /api/node/:id/output?exec=<id> → per-node output SSE (v4.5) ──
    if (method === "GET" && pathname.startsWith("/api/node/") && pathname.endsWith("/output")) {
      const nodeId = decodeURIComponent(pathname.slice("/api/node/".length, -"/output".length));
      const execId = parsedUrl.searchParams.get("exec");
      if (!execId) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "missing_exec", hint: "append ?exec=<execution_id>" }));
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders?.();

      const ds = detailState.get(execId);
      const node = ds ? ds.nodes[nodeId] : undefined;
      for (const chunk of collectNodeOutput(execId, nodeId)) {
        res.write(formatSseMessage({ type: "node-output", nodeId, chunk }, undefined));
      }
      res.write(formatSseMessage({
        type: "node-status",
        nodeId,
        status: node ? node.status : "UNKNOWN",
        paused: node ? node.paused : false,
      }, undefined));

      const key = outKey(execId, nodeId);
      let set = nodeOutputClients.get(key);
      if (!set) { set = new Set(); nodeOutputClients.set(key, set); }
      set.add(res);

      req.on("close", () => {
        const s = nodeOutputClients.get(key);
        if (s) { s.delete(res); if (s.size === 0) nodeOutputClients.delete(key); }
      });
      return;
    }

    // ── POST /api/node/:id/pause | /resume?exec=<id> → control a node (v4.5) ──
    if (
      method === "POST" &&
      pathname.startsWith("/api/node/") &&
      (pathname.endsWith("/pause") || pathname.endsWith("/resume"))
    ) {
      if (denyIfCrossOrigin(req, res)) return;
      const isPause = pathname.endsWith("/pause");
      const suffix = isPause ? "/pause" : "/resume";
      const nodeId = decodeURIComponent(pathname.slice("/api/node/".length, -suffix.length));
      const execId = parsedUrl.searchParams.get("exec");
      if (!execId) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "missing_exec", hint: "append ?exec=<execution_id>" }));
        return;
      }
      const ds = detailState.get(execId);
      if (!ds || !ds.nodes[nodeId]) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "node_not_found", execId, nodeId }));
        return;
      }
      let ev;
      try {
        ev = appendNodeControl(execId, nodeId, isPause);
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "control_write_failed", message: err?.message ?? String(err) }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, nodeId, state: isPause ? "paused" : "running", seq: ev.seq }));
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
  const startupInfo = { url, port, project: PROJECT_NAME, mode: "canvas" };
  process.stdout.write(JSON.stringify(startupInfo) + "\n");

  process.stdout.write(
    [
      `🚀 Aegis Dashboard running at ${displayUrl}`,
      `   Project: ${PROJECT_NAME}`,
      `   Mode: canvas (${executionsMap.size} execution${executionsMap.size === 1 ? "" : "s"})`,
      `   Press Ctrl+C to stop`,
      "",
    ].join("\n")
  );

  if (!noOpen) {
    openBrowser(displayUrl);
  }

  try {
    const aegisDir = path.dirname(URL_FILE_PATH);
    fs.mkdirSync(aegisDir, { recursive: true });
    fs.writeFileSync(URL_FILE_PATH, JSON.stringify(startupInfo) + "\n", "utf8");
  } catch (err) {
    process.stderr.write(`[aegis-dashboard] Could not write URL file: ${err?.message ?? err}\n`);
  }

  function onSignal() {
    process.stderr.write("\n[aegis-dashboard] Received shutdown signal.\n");
    shutdown("signal");
  }
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
}

// ─── Bootstrap ────────────────────────────────────────────────────────────────
async function main() {
  const engine = await loadEngine();
  if (canvasMode) {
    await runCanvasMode(engine);
  } else {
    await runDetailMode(engine);
  }
}

main().catch((err) => {
  process.stderr.write(`aegis-dashboard: fatal error: ${err?.message ?? err}\n${err?.stack ?? ""}\n`);
  process.exit(1);
});
