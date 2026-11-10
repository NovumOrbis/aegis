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
 * Endpoints (both modes, spec refinement — shared with `aegis spec-reply`):
 *   GET  /api/execution/:id/spec          → SpecRefinementView (read-only)
 *   POST /api/execution/:id/spec-reply    → submitSpecReply({ turn_id, answer? })
 *   POST /api/execution/:id/spec-confirm  → confirmSpecForExecution({ turn_id }),
 *                                            then the `aegis run` continuation
 *
 * Endpoints (canvas mode only):
 *   GET  /api/canvas         → CanvasState JSON (all executions + aggregates)
 *   GET  /api/execution/:id  → DashboardState JSON for one execution
 *   GET  /events             → canvas SSE channel (CanvasSseMessage protocol)
 *   GET  /events?exec=:id    → detail SSE channel, scoped to one execution
 *                               (same v3.1 SseMessage protocol as detail mode)
 *   POST /api/runs           → New run { goal, submission_id }: createRun with
 *                               server-owned defaults, then the `aegis run` child
 */

import http from "http";
import fs from "fs";
import { fileURLToPath } from "url";
import path from "path";
import { execFile, spawn } from "child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "crypto";

// ─── ESM __dirname equivalent ────────────────────────────────────────────────
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ─── Defense-in-depth: never let one bad request kill the whole dashboard ────
// Every request handler that touches attacker-controlled input is expected to
// catch its own errors and return a 500 (the primary defense — see the graph
// API's handleValidateGraph/handleCreateGraph/handlePutGraph). This is the
// backstop: if something still throws asynchronously outside a handler's own
// try/catch, log it and keep the process (and every other client's
// connection) alive instead of exiting.
process.on("uncaughtException", (err) => {
  process.stderr.write(`[aegis-dashboard] uncaughtException (server kept alive): ${err?.stack ?? err}\n`);
});
process.on("unhandledRejection", (reason) => {
  process.stderr.write(`[aegis-dashboard] unhandledRejection (server kept alive): ${reason instanceof Error ? reason.stack : String(reason)}\n`);
});

// ─── Configuration ────────────────────────────────────────────────────────────
const DEFAULT_PORT = 7432;
const MAX_PORT_ATTEMPTS = 10;
const LINGER_MS = 5_000;
// Test-only override (not a documented CLI/user-facing knob): lets tests use a
// short grace period instead of waiting out the real 30s.
const BROWSER_IDLE_GRACE_MS = (() => {
  const raw = process.env.AEGIS_BROWSER_IDLE_GRACE_MS;
  if (raw === undefined) return 30_000;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 30_000;
})();
const HEARTBEAT_INTERVAL_MS = 30_000;
/**
 * How often the LogTailer reconciles its consumed byte offset against the file
 * size, independently of the filesystem watcher.
 *
 * `fs.watch` can establish successfully and then never fire — under a sandboxed
 * process, several network/virtualised filesystems, and some container bind
 * mounts. The existing try/catch only falls back when `fs.watch` THROWS, so a
 * silent watcher left the tailer with no liveness mechanism at all and every
 * downstream consumer frozen until the dashboard was restarted. Reconciliation
 * compares the only two facts that matter (consumed offset vs file size), so it
 * converges on exactly the canonical bytes the watcher missed and on nothing
 * else. Test-only override, not a documented CLI knob.
 */
const TAILER_RECONCILE_MS = (() => {
  const raw = process.env.AEGIS_TAILER_RECONCILE_MS;
  if (raw === undefined) return 1_000;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 1_000;
})();
/**
 * Test-only: skip `fs.watch` entirely, so the reconciliation path can be
 * exercised across the real transport boundary rather than asserted on source
 * text. Mirrors the AEGIS_BROWSER_IDLE_GRACE_MS convention above.
 */
const TAILER_DISABLE_WATCH = process.env.AEGIS_TAILER_DISABLE_WATCH === "1";

const AUDIT_LOG_PATH = process.env.AEGIS_AUDIT_LOG ?? ".aegis/audit-log.jsonl";

// F8 (X2-01): the log-wide invocation index the tool-ledger projection needs
// to prove a worker call id is unique across executions. Cached per log file
// by size and mtime; an unreadable log yields no index, which makes every
// ledger read "transcript not available", never "recorded".
const invocationIndexCache = new Map();
function invocationIndexForLog(engine, logPath) {
  let st;
  try { st = fs.statSync(logPath); } catch { return undefined; }
  const hit = invocationIndexCache.get(logPath);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.index;
  let index;
  try { index = engine.buildInvocationIndex(new engine.AuditLog(logPath).read()); } catch { return undefined; }
  invocationIndexCache.set(logPath, { size: st.size, mtimeMs: st.mtimeMs, index });
  return index;
}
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
// APPROVAL surface (approve/abort a plan, cancel a run), an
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

/**
 * N-DASH-02: decodeURIComponent throws on a malformed escape ("%E0"); outside a
 * try that left the request unanswered. Returns null instead, which each route's
 * existing id validation then rejects.
 */
function decodePathSegment(segment) {
  try { return decodeURIComponent(segment); } catch { return null; }
}

const VALID_GRAPH_ID_RE = /^graph_[A-Za-z0-9_-]+$/;
function isValidGraphId(id) {
  return typeof id === "string" && VALID_GRAPH_ID_RE.test(id);
}

function containsMoaStrategy(value) {
  const nodes = value && Array.isArray(value.nodes) ? value.nodes : [];
  return nodes.some((node) => (
    node?.config?.executionPlan?.strategy === "moa" ||
    node?.executionPlan?.strategy === "moa"
  ));
}

function sendCapabilityDisabled(res, capability, site) {
  res.writeHead(501, { "Content-Type": "application/json" });
  res.end(JSON.stringify({
    error: "capability_disabled",
    capability,
    message: `Capability "${capability}" is disabled at ${site}`,
  }));
}

/** Returns a rejection reason string when a request is cross-origin, else null. */
function crossOriginRejection(req) {
  const host = req.headers["host"] ?? "";
  if (!LOOPBACK_HOST_RE.test(host)) return "invalid Host header";
  const origin = req.headers["origin"];
  // "null" is sent by sandboxed iframes and is never a safe loopback origin.
  if (origin && !LOOPBACK_ORIGIN_RE.test(origin)) return "cross-origin request";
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

// ─── Session authentication (CS-05) ──────────────────────────────────────────
// One shared secret per process lifetime. AEGIS_DASHBOARD_TOKEN supplies it;
// when absent a random secret is generated and printed once to stderr so the
// operator can bootstrap. The same value is issued as a SameSite=Strict session
// cookie when the dashboard HTML is served, allowing browser clients to
// authenticate without exposing the raw secret in JavaScript.
const _suppliedDashboardToken = process.env["AEGIS_DASHBOARD_TOKEN"] || undefined;
const SESSION_TOKEN = _suppliedDashboardToken ?? randomBytes(32).toString("hex");
if (!_suppliedDashboardToken) {
  process.stderr.write(
    `[aegis-dashboard] session token (printed once — set AEGIS_DASHBOARD_TOKEN to avoid): ${SESSION_TOKEN}\n`
  );
}

// Fingerprint: a short non-secret identifier recorded in audit events so the
// operator can trace which session wrote a control event without the log
// containing the raw secret.
const SESSION_FINGERPRINT = createHash("sha256").update(SESSION_TOKEN).digest("hex").slice(0, 16);

function _timingSafeStringEqual(a, b) {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function bearerMatches(authHeader) {
  if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) return false;
  return _timingSafeStringEqual(authHeader.slice(7), SESSION_TOKEN);
}

function cookieMatches(cookieHeader) {
  if (typeof cookieHeader !== "string") return false;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith("aegis_session=")) {
      return _timingSafeStringEqual(trimmed.slice("aegis_session=".length), SESSION_TOKEN);
    }
  }
  return false;
}

function isAuthenticated(req) {
  return bearerMatches(req.headers["authorization"]) || cookieMatches(req.headers["cookie"]);
}

/** Record only which shared dashboard credential channel authenticated a request. */
function dashboardAuthenticationMethod(req) {
  return typeof req.headers["authorization"] === "string" && req.headers["authorization"].startsWith("Bearer ")
    ? "dashboard_shared_bearer"
    : "dashboard_shared_cookie";
}

/** Keep browser approval payloads display-only, including attribution. */
function browserApprovalRecord(record, safeProjection) {
  const browserRecord = {
    decision: record.decision,
    source: record.source,
    decidedAt: record.decidedAt ?? null,
  };
  const attribution = record?.attribution;
  if (attribution && typeof safeProjection === "function") {
    const requestedBy = attribution.requested_by;
    const decidedBy = attribution.decided_by;
    browserRecord.attribution = {
      requestedBy: safeProjection(requestedBy),
      decidedBy: safeProjection(decidedBy),
    };
  }
  return browserRecord;
}

function denyIfNotAuthenticated(req, res) {
  if (!isAuthenticated(req)) {
    res.writeHead(401, { "Content-Type": "application/json", "WWW-Authenticate": "Bearer" });
    res.end(JSON.stringify({ error: "unauthorized", message: "authentication required" }));
    return true;
  }
  return false;
}

function denyIfWrongContentType(req, res) {
  const ct = req.headers["content-type"] ?? "";
  if (!ct.startsWith("application/json")) {
    res.writeHead(415, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "unsupported_media_type", message: "Content-Type must be application/json" }));
    return true;
  }
  return false;
}

function denyIfMissingCustomHeader(req, res) {
  if (!req.headers["x-aegis-request"]) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "missing_custom_header", message: "X-Aegis-Request header required" }));
    return true;
  }
  return false;
}

// Centralized mutation boundary: every state-changing browser request must pass
// all four checks — origin, auth, content-type, custom header — before any
// execution authority is read or mutated (authorization requirement, CS-05).
function denyIfMutationBoundaryFails(req, res) {
  return (
    denyIfCrossOrigin(req, res) ||
    denyIfNotAuthenticated(req, res) ||
    denyIfWrongContentType(req, res) ||
    denyIfMissingCustomHeader(req, res)
  );
}

// ─── PA-9: unsupported hidden mutation surfaces ──────────────────────────────
// These legacy write routes are not part of the supported Public Pre-Alpha
// surface: New run is `POST /api/runs`, and plan approval, cancellation, Spec
// reply/confirm, acceptance and the other governance writes go through their
// canonical core writers. Each route below is refused with HTTP 410 before the
// request body is read and before any file write, graph or plan save, runner
// spawn, provider probe or network activity. No credential, header, or
// environment setting re-enables them.
const UNSUPPORTED_SURFACE_ROUTES = [
  { method: "POST", pattern: /^\/api\/run$/ },
  { method: "POST", pattern: /^\/api\/graphs$/ },
  { method: "PUT", pattern: /^\/api\/graphs\/[^/]+$/ },
  { method: "POST", pattern: /^\/api\/graphs\/[^/]+\/validate$/ },
  { method: "POST", pattern: /^\/api\/plan$/ },
  { method: "POST", pattern: /^\/api\/plan\/validate$/ },
  { method: "PUT", pattern: /^\/api\/settings\/providers\/[^/]+$/ },
  { method: "POST", pattern: /^\/api\/settings\/providers\/[^/]+\/probe$/ },
];

function denyIfUnsupportedSurface(res, method, pathname) {
  if (!UNSUPPORTED_SURFACE_ROUTES.some((route) => route.method === method && route.pattern.test(pathname))) {
    return false;
  }
  res.writeHead(410, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({
    error: "unsupported_surface",
    reason: "unsupported_surface",
    message: `${method} ${pathname} is not part of the supported Aegis surface`,
  }));
  return true;
}

function denyIfInvalidMutationHeader(req, res) {
  if (req.headers["x-aegis-request"] === "1") return false;
  res.writeHead(400, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ error: "invalid_custom_header" }));
  return true;
}

// ─── Decision binding (CS-07) ─────────────────────────────────────────────────
const DECISIONS_DIR = process.env["AEGIS_DECISIONS_DIR"] ?? ".aegis/decisions";

/**
 * ADR-007 G1: approval preconditions (gate liveness, persisted decision
 * binding, finality) are decided by the core primitive in
 * `src/plan-approval.ts`, shared with `aegis await-approval`. The dashboard
 * adds only transport guards (loopback boundary, X-Aegis-Request, one-time
 * challenge) and maps a core denial onto its HTTP contract.
 */
function sendPlanApprovalDenial(res, denial, extra = {}, safeProjection) {
  const status = denial.code === "invalid_execution_id" || denial.code === "invalid_decision" ? 400 : 409;
  // The only binding a dashboard request carries is the one its challenge captured.
  const error = denial.code === "binding_stale" ? "challenge_stale" : denial.code;
  const body = { error, ...extra };
  if (denial.code === "already_decided") {
    body.existing = denial.existing?.kind === "valid"
      ? browserApprovalRecord(denial.existing.record, safeProjection)
      : null;
  }
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function parseExpectedBinding(value) {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      typeof value.planHash !== "string" || value.planHash.length === 0 ||
      typeof value.decisionId !== "string" || value.decisionId.length === 0) {
    return null;
  }
  return { planHash: value.planHash, decisionId: value.decisionId };
}

function sameApprovalBinding(a, b) {
  return a?.planHash === b?.planHash && a?.decisionId === b?.decisionId;
}

/**
 * PA-2: the gated task ids the operator confirmed are transport data only —
 * the core recomputes the gated set and requires exact equality. Here we only
 * refuse a shape that cannot be an id list. `undefined` = nothing confirmed.
 */
function parseConfirmedGatedTaskIds(value) {
  if (value === undefined) return { ok: true, ids: undefined };
  if (!Array.isArray(value) || value.length > 1000 ||
      value.some((id) => typeof id !== "string" || id.length === 0 || id.length > 256)) {
    return { ok: false };
  }
  return { ok: true, ids: value };
}

// ─── One-time approval challenge (CS-07) ──────────────────────────────────────
const CHALLENGES_DIR = process.env["AEGIS_CHALLENGES_DIR"] ?? ".aegis/challenges";
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

function isValidChallengeId(id) {
  return typeof id === "string" && /^[0-9a-f]{64}$/.test(id);
}

/**
 * `project` (R2 P1-B): an execution id is unique within a project, not across
 * them, so the governance object this challenge authorises is
 * (project, execId, planHash, decisionId). The challenge STORE stays global —
 * ids are 32 random bytes, so co-location is not a collision or leak risk — but
 * the record must name its project so a challenge issued while viewing Beta can
 * never be redeemed against Alpha.
 */
function issueApprovalChallenge(execId, planHash, decisionId, action, project) {
  assertValidDashboardExecutionId(execId, "issueApprovalChallenge");
  fs.mkdirSync(CHALLENGES_DIR, { recursive: true });
  const challengeId = randomBytes(32).toString("hex");
  const record = {
    challengeId, execId,
    project: project ?? PROJECT_NAME,
    nodeId: "plan_review_gate",
    planHash, decisionId,
    sessionFingerprint: SESSION_FINGERPRINT,
    action, issuedAt: new Date().toISOString(),
  };
  fs.writeFileSync(
    path.join(CHALLENGES_DIR, `${challengeId}.json`),
    JSON.stringify(record),
    { flag: "wx" }
  );
  return record;
}

function loadChallenge(challengeId) {
  if (!isValidChallengeId(challengeId)) return null;
  const filePath = path.join(CHALLENGES_DIR, `${challengeId}.json`);
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch { return null; }
  try { return JSON.parse(fs.readFileSync(fd, "utf8")); }
  catch { return null; }
  finally { try { fs.closeSync(fd); } catch { /* ignore */ } }
}

function isChallengeUsed(challengeId) {
  if (!isValidChallengeId(challengeId)) return true;
  return fs.existsSync(path.join(CHALLENGES_DIR, `${challengeId}.used`));
}

function markChallengeUsed(challengeId) {
  if (!isValidChallengeId(challengeId)) throw new Error("invalid challengeId");
  fs.mkdirSync(CHALLENGES_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(CHALLENGES_DIR, `${challengeId}.used`),
    "",
    { flag: "wx" }
  );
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
// Auto-open is opt-in: pass --open to open a browser tab. --no-open is kept as
// a no-op for backward compatibility (the default is now no-open).
const noOpen = !rawArgs.includes("--open");
// --stay-open: keep the server alive after execution completion and when all
// browser clients disconnect. The process only exits on explicit signal.
const stayOpen = rawArgs.includes("--stay-open");
const args = rawArgs.filter((a) => a !== "--no-open" && a !== "--open" && a !== "--stay-open");
const canvasMode = args.includes("--canvas");
// ─── Execution-identifier validation (U063, U064) ────────────────────────────
/**
 * The dashboard runs before `loadEngine()` resolves (argv parsing, route
 * setup), so it carries its own copy of the canonical allowlist from
 * `src/execution-id.ts`. `src/bin-dashboard-execution-id.test.ts` asserts the
 * two agree over a shared corpus, so this copy cannot drift.
 */
const DASHBOARD_EXECUTION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function isValidDashboardExecutionId(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 64 &&
    DASHBOARD_EXECUTION_ID_RE.test(value) &&
    !value.startsWith("-")
  );
}

function assertValidDashboardExecutionId(value, context) {
  if (!isValidDashboardExecutionId(value)) {
    throw new Error(
      `aegis-dashboard: invalid execution id ${JSON.stringify(String(value))} at ${context}`
    );
  }
}

const execIdx = args.indexOf("--exec");
const executionId = execIdx >= 0 ? args[execIdx + 1] : canvasMode ? undefined : args[0];
// U063: detail mode builds approval and state paths from this id, so it is
// validated at the argv boundary before anything is created.
if (!canvasMode && !isValidDashboardExecutionId(executionId)) {
  process.stderr.write(
    `aegis-dashboard: invalid execution id ${JSON.stringify(String(executionId))}\n`
  );
  process.exit(2);
}

if (!canvasMode && !executionId) {
  process.stderr.write(
    "usage: aegis-dashboard.js --exec <execution_id> [--no-open] [--stay-open]\n" +
      "       aegis-dashboard.js --canvas [--no-open] [--stay-open]\n" +
      "\n" +
      "  --stay-open    Keep the dashboard server alive until explicitly stopped\n"
  );
  process.exit(1);
}

// ─── Engine loader ────────────────────────────────────────────────────────────
let browserSpecProjection = (value) => value;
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
      keyedMutexMod,
      executionIdMod,
      capabilityMod,
      feasibilityMod,
      planApprovalMod,
      cancellationMod,
      acceptanceRecordMod,
      governanceViewMod,
      operatorAttributionMod,
      humanGovernanceMod,
      principalMod,
      specReplyMod,
      runAdmissionMod,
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
      import("../dist/keyed-mutex.js"),
      import("../dist/execution-id.js"),
      import("../dist/capability-profile.js"),
      import("../dist/planner-feasibility.js"),
      import("../dist/plan-approval.js"),
      import("../dist/cancellation.js"),
      import("../dist/acceptance-record.js"),
      import("../dist/governance-view.js"),
      import("../dist/operator-attribution.js"),
      import("../dist/human-governance.js"),
      import("../dist/operator-principal.js"),
      import("../dist/spec-reply.js"),
      import("../dist/run-admission.js"),
    ]);
    browserSpecProjection = specReplyMod.redactSpecDiagnostics;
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
      ...keyedMutexMod,
      ...executionIdMod,
      ...capabilityMod,
      ...feasibilityMod,
      ...planApprovalMod,
      ...cancellationMod,
      ...acceptanceRecordMod,
      ...governanceViewMod,
      ...operatorAttributionMod,
      ...humanGovernanceMod,
      ...principalMod,
      ...specReplyMod,
      ...runAdmissionMod,
      getRunState: (...args) => browserSpecProjection(orchestrationMod.getRunState(...args)),
      getRun: (...args) => browserSpecProjection(runStoreMod.getRun(...args)),
      listRuns: (...args) => browserSpecProjection(runStoreMod.listRuns(...args)),
      buildDashboardState: (...args) => browserSpecProjection(dashState.buildDashboardState(...args)),
      buildCanvasState: (...args) => browserSpecProjection(canvasMod.buildCanvasState(...args)),
    };
  } catch (err) {
    process.stderr.write(
      `aegis-dashboard: engine not built — run \`npm run build\` first.\n${err?.message ?? err}\n`
    );
    process.exit(2);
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
    this.reconcileTimer = null;
    /** Re-entrancy guard — see _readFromOffset. */
    this._reading = false;
  }

  start() {
    // Initial full read
    this._readFromOffset(0, true);

    // Watch for changes
    if (!TAILER_DISABLE_WATCH) {
      try {
        this.watcher = fs.watch(this.filePath, () => this._scheduleRead());
      } catch {
        // Fallback to polling (e.g., some Linux filesystems or WSL)
        this.watcher = fs.watchFile(this.filePath, { interval: 200 }, () => this._scheduleRead());
        this._usingWatchFile = true;
      }
    }

    // RECONCILIATION — runs whether or not the watcher is healthy.
    //
    // A watcher that establishes and then stays silent used to leave the whole
    // downstream chain (executions map → projection → SSE → open browser)
    // frozen until the dashboard was restarted. This re-enters the same
    // offset-vs-size comparison the watcher would have triggered, so canonical
    // runtime truth converges on its own without a manual reload. When the
    // watcher IS healthy this finds `fileSize <= byteOffset` and returns having
    // emitted nothing.
    this.reconcileTimer = setInterval(() => {
      this._readFromOffset(this.byteOffset, false);
    }, TAILER_RECONCILE_MS);
    // Never hold the process open for reconciliation alone.
    if (typeof this.reconcileTimer.unref === "function") this.reconcileTimer.unref();
  }

  stop() {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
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
    // The watcher and the reconciliation timer are two entry points into the
    // same read. The body is fully synchronous and advances `byteOffset` before
    // it calls `onEvents`, so Node cannot interleave them and duplicates are
    // already impossible; this guard makes that invariant explicit and keeps it
    // true if `onEvents` ever becomes asynchronous.
    if (this._reading) return;
    this._reading = true;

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
    } finally {
      this._reading = false;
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
      execFile("/usr/bin/open", [url], { shell: false }, () => {});
    } else if (process.platform === "linux") {
      execFile("/usr/bin/xdg-open", [url], { shell: false }, () => {});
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
function browserSafeSseMessage(msg) {
  if (msg?.type !== "event" || msg.event === null || typeof msg.event !== "object") return msg;
  const event = { ...msg.event };
  // Attribution is available through the safe governance projection. Audit
  // timeline messages must not forward authentication or legacy fingerprint
  // fields directly to the browser.
  delete event.attribution;
  delete event.requested_by;
  delete event.operator_fingerprint;
  return { ...msg, event };
}

function formatSseMessage(msg, id) {
  const data = JSON.stringify(browserSpecProjection(browserSafeSseMessage(msg)));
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
function serveHtml(req, res) {
  // N-DASH-01: this response carries the session cookie. Under DNS rebinding the
  // browser sends a foreign Host and would store (and later replay) the cookie
  // for the attacker's host, so the loopback Host/Origin check applies here too.
  if (denyIfCrossOrigin(req, res)) return;
  const htmlPath = path.join(__dirname, "dashboard.html");
  if (!fs.existsSync(htmlPath)) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("dashboard.html not found — expected at bin/dashboard.html");
    return;
  }
  try {
    const html = fs.readFileSync(htmlPath, "utf8");
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Set-Cookie": `aegis_session=${SESSION_TOKEN}; SameSite=Strict; Path=/; HttpOnly`,
    });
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
// Node-execution itself stays out-of-process (§8.1): `POST /api/runs` and a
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
    tryLoadProjectConfig,
    describeTargetDirectory,
    validateProjectName,
    cancelRun,
    reconcileCancellation,
    getRunState,
    rebuildRun,
    resolveGate,
    confirmSpecForExecution,
    SpecReplyError,
    resolvePlanApprovalForExecution,
    appendRunTerminal,
    loadSpecState,
    AuditLog,
    dashboardAttribution,
    admitGoalRun,
    RunAdmissionError,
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

  /**
   * Hand a persisted plan-approval decision back to the orchestration runtime
   * (R2 P1-A).
   *
   * Writing the approval broker file is NOT the same as resuming the runtime.
   * `startRun` reads the broker exactly once and then RETURNS at the gate
   * (`orchestration-runtime.ts:864` → `if (run.status !== "running") return;`),
   * so the `aegis run` child the dashboard spawned has already exited by the
   * time the operator decides. Nothing polls the broker afterwards.
   *
   * The resume path is not new. `handleSpecConfirm` below already uses it for
   * the other human gate: resolve the gate through the runtime, then let a
   * fresh child pick the run back up. This is the same two steps.
   *
   * `decision: "proceed"` means "resolve this gate from its persisted record",
   * NOT "approve" — `resolveGate` routes it to `resolvePlanApproval`, which
   * re-reads the broker and re-validates planHash + decisionId against the
   * run's current PlanGraph before emitting either SCHEDULE_DECISION approved +
   * EXECUTION_STARTED or SCHEDULE_DECISION rejected + ABORTED. So GO and
   * DECLINE take one identical path and the RUNTIME, not the dashboard, decides
   * which. The dashboard never emits a governance event itself.
   *
   * Returns a truthful report; it never claims a resume it did not observe.
   */
  async function resumePlanGate(projectName, executionId) {
    if (projectName !== undefined) {
      const validation = validateProjectName(projectName);
      if (!validation.valid) return { resumed: false, reason: "invalid_project" };
    }
    let ctx;
    let spawnProject;
    try {
      const legacyDefault = projectName === "default" && isLegacyLayout(getAegisRoot());
      ctx = projectName === undefined || legacyDefault
        ? resolveProject({})
        : resolveProject({ project: projectName });
      spawnProject = legacyDefault ? undefined : projectName;
    } catch (err) {
      return { resumed: false, reason: "project_unresolvable", message: err?.message ?? String(err) };
    }

    // ADR-007 G1: the gate hand-back is the shared runtime path that
    // `aegis await-approval` uses too. Only spawning the worker is dashboard-side.
    let handBack;
    try {
      handBack = await resolvePlanApprovalForExecution(ctx, executionId);
    } catch (err) {
      return { resumed: false, reason: "run_lookup_failed", project: ctx.name, message: err?.message ?? String(err) };
    }
    if (!handBack.resumed) return { ...handBack, project: ctx.name };
    // Only an APPROVED gate reaches "running"; a rejection is already terminal
    // and needs no executor.
    if (handBack.status === "running") spawnRunner(ctx, handBack.runId, spawnProject);
    return { resumed: true, project: ctx.name, runId: handBack.runId, status: handBack.status };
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
      // PA-4: the target working directory comes from project.json — the same
      // configuration a run binds from at start — never from the request.
      let configured;
      try { configured = tryLoadProjectConfig(ctx)?.workingDirectory; } catch { configured = undefined; }
      const target = describeTargetDirectory(configured);
      return {
        name,
        active: name === active.name,
        legacy,
        projectParam: legacy ? null : name,
        storage: legacy ? "legacy-flat" : "project",
        root: ctx.root,
        workingDirectory: target.path,
        workingDirectoryStatus: target.status,
        editsInPlace: true,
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
    // F-2: forward the already-resolved AEGIS_ROOT to the spawned child so
    // getAegisRoot() in the child process reads an absolute, canonical path
    // and does not re-derive it from cwd (which may differ in the child).
    // R-6/F-2: forward the .aegis state root (not the project's canonicalRoot) so the
    // spawned child's getAegisRoot() is the same as the parent's. The child already
    // receives --project <name> and re-derives the project root from it.
    const childEnv = { ...process.env, AEGIS_ROOT: getAegisRoot() };
    const child = spawn(process.execPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnv,
    });
    child.stdout.on("data", (chunk) => process.stderr.write(`[run ${runId}] ${chunk}`));
    child.stderr.on("data", (chunk) => process.stderr.write(`[run ${runId}] ${chunk}`));
    spawnedProcesses.set(runId, child);
    // H3-5/G2: if the child exits uncleanly while the run is still non-terminal,
    // publish the failure through the same guarded audit terminal path. A
    // cancellation request wins the audit race and leaves the run in its
    // cancellation evidence state; it is never converted into a failure here.
    child.on("exit", (code, signal) => {
      spawnedProcesses.delete(runId);
      if (code !== 0 || signal) {
        const run = getRunState(ctx, runId)?.run ?? getRun(ctx, runId);
        const terminal = run && (run.status === "completed" || run.status === "failed" || run.status === "cancelled");
        if (run && !terminal && run.executionId) {
          const log = new AuditLog(ctx.auditLogPath);
          const appended = appendRunTerminal(log, "ABORTED", run.executionId, {
            reason: `runner exited unexpectedly: code=${code ?? "null"} signal=${signal ?? "null"}`,
          });
          if (appended !== null) rebuildRun(ctx, runId);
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

  /**
   * Legacy `POST /api/run` handler. PA-9: the route is disabled
   * (`denyIfUnsupportedSurface` answers 410 before any routing), so this
   * handler is unreachable; New run is `handleDashboardCreateRun`.
   */
  function handleCreateRun(req, res) {
    if (denyIfMutationBoundaryFails(req, res)) return;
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

  // ── Dashboard New run: goal-only admission (canvas mode) ──────────────────
  //
  // The browser supplies the goal and a one-time `submission_id`; nothing
  // else. The project is the dashboard's server-side selection. Admission is
  // `admitGoalRun`: it creates the run through `createRun` with
  // `defaultRunConfig()` (exactly what `aegis run --goal` records without
  // flags), a server-generated execution id and a durable, non-authoritative
  // admission receipt — or, for a submission this project already admitted,
  // answers with that same run (or refuses a different goal). The answer comes
  // from the run records on disk, never from process memory, so a lost
  // response, a dashboard restart, or a failure after the write is retried
  // safely. Advanced run options (autonomy, strategy, skip-spec, round cap,
  // provider strategy) stay CLI flags; the broader legacy `POST /api/run` is
  // disabled (PA-9).
  const RUN_SUBMISSION_ID_RE = /^[0-9a-f]{32}$/;
  const ADMISSION_STATUS = {
    RUN_SUBMISSION_INVALID: 400,
    RUN_SUBMISSION_CONFLICT: 409,
    RUN_SUBMISSION_BUSY: 409,
    RUN_ADMISSION_INVALID: 409,
    AUDIT_CHAIN_INVALID: 409,
    RUN_GOAL_INVALID: 400,
    RUN_GOAL_EMPTY: 400,
    RUN_GOAL_TOO_LARGE: 413,
  };

  function sendRunJson(res, status, body) {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  }

  function parseNewRunBody(body) {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      return { error: "invalid_json" };
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: "invalid_run_create_request" };
    }
    const keys = Object.keys(parsed);
    if (keys.length !== 2 || !keys.includes("goal") || !keys.includes("submission_id") ||
        typeof parsed.submission_id !== "string" || !RUN_SUBMISSION_ID_RE.test(parsed.submission_id)) {
      return { error: "invalid_run_create_request" };
    }
    return { goal: parsed.goal, submissionId: parsed.submission_id };
  }

  /** A run may only be created in a project the dashboard already lists. */
  function isListedProject(selection) {
    if (selection.projectParam === undefined) return true;
    const aegisRoot = getAegisRoot();
    if (selection.projectParam === "default" && isLegacyLayout(aegisRoot)) return true;
    if (selection.projectParam === resolveProject({}).name) return true;
    return Object.prototype.hasOwnProperty.call(loadGlobalConfig(aegisRoot).projects ?? {}, selection.projectParam);
  }

  function handleDashboardCreateRun(req, res, selectProject) {
    if (denyIfMutationBoundaryFails(req, res)) return;
    readBodyCapped(req, res, async (body) => {
      const request = parseNewRunBody(body);
      if (request.error) {
        sendRunJson(res, 400, { error: request.error });
        return;
      }
      const selection = selectProject();
      if (!selection) return;
      if (!isListedProject(selection)) {
        sendRunJson(res, 404, { error: "project_not_found" });
        return;
      }
      let admitted;
      try {
        admitted = await admitGoalRun(selection.ctx, { goal: request.goal, submissionId: request.submissionId });
      } catch (err) {
        const code = typeof err?.code === "string" && Object.prototype.hasOwnProperty.call(ADMISSION_STATUS, err.code) ? err.code : null;
        if (code === null) process.stderr.write(`[aegis-dashboard] run admission failed: ${err?.message ?? err}\n`);
        sendRunJson(res, code === null ? 500 : ADMISSION_STATUS[code], { error: code ?? "run_create_failed" });
        return;
      }
      const { run } = admitted;
      // Run creation is settled above; starting its runtime is separate. A
      // draft whose runner this process is not already running gets the same
      // `aegis run <run_id>` child every dashboard continuation uses (the
      // runtime serializes owners under the run's lifecycle lock, so a
      // retry after a restart cannot drive it twice). A run already past
      // draft needs nothing.
      let runner = "already_started";
      if (run.status === "draft" && run.executionId !== undefined && !spawnedProcesses.has(run.id)) {
        runner = "not_started";
        try {
          spawnRunner(selection.ctx, run.id, selection.projectParam);
          runner = "started";
        } catch (err) {
          process.stderr.write(`[aegis-dashboard] runner spawn failed for ${run.id}: ${err?.message ?? err}\n`);
        }
      } else if (run.status === "draft" && run.executionId === undefined) {
        runner = "not_started";
      }
      const current = getRun(selection.ctx, run.id) ?? run;
      sendRunJson(res, admitted.created ? 201 : 200, {
        created: admitted.created,
        project: selection.ctx.name,
        // The exact `--project` value a terminal recovery needs; null when the
        // dashboard follows the active (or legacy default) project.
        projectParam: selection.projectParam ?? null,
        runId: current.id,
        executionId: current.executionId ?? null,
        status: current.status,
        runner,
      });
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
    if (denyIfMutationBoundaryFails(req, res)) return;
    readBodyCapped(req, res, async (body) => {
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_json" }));
        return;
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_json", message: "cancellation request body must be a JSON object" }));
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
      if (Object.prototype.hasOwnProperty.call(parsed, "executionId") && parsed.executionId !== run.executionId) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "execution_mismatch", run_id: runId }));
        return;
      }
      let current;
      try {
        current = getRunState(ctx, runId).run;
      } catch (err) {
        if (err?.code === "AUDIT_CHAIN_INVALID" || err?.name === "AuditIntegrityError") {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "audit_integrity_failed" }));
          return;
        }
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "cancel_failed" }));
        return;
      }
      if (current.status === "completed" || current.status === "failed" || current.status === "cancelled") {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "already_terminal", run_id: runId, project: ctx.name, status: current.status }));
        return;
      }
      let cancellation;
      try {
        cancellation = await cancelRun(ctx, runId, "dashboard", dashboardAttribution(dashboardAuthenticationMethod(req)));
      } catch (err) {
        if (err?.code === "AUDIT_CHAIN_INVALID" || err?.name === "AuditIntegrityError") {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "audit_integrity_failed" }));
          return;
        }
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "cancel_failed" }));
        return;
      }
      const httpStatus = cancellation.outcome === "already_terminal"
        ? 409
        : cancellation.status === "cancelled" ? 200 : 202;
      res.writeHead(httpStatus, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        run_id: runId,
        project: ctx.name,
        status: cancellation.status,
        outcome: cancellation.outcome,
        cancel_request_id: cancellation.cancelRequestId ?? null,
      }));
    });
  }

  /**
   * Confirm a converged spec, then hand the run back to the orchestration
   * runtime — the one implementation behind both confirmation routes
   * (`POST /api/run/:id/spec-confirm` and the Dashboard's execution-scoped
   * `POST /api/execution/:id/spec-confirm`).
   *
   * `confirmSpecForExecution` is the only confirmation writer (shared with
   * `aegis spec-confirm`); it re-derives readiness, the run/execution binding
   * and, when `expectedTurnId` is given, the exact converged spec under the
   * run's lifecycle lock. It only advances status → spec_confirmed; the
   * continuation is the same fresh `aegis run <run_id>` child `resumePlanGate`
   * spawns, so the runtime — not the dashboard — decides what happens next
   * (decomposition, then the separate plan-approval gate). Domain errors
   * propagate unchanged for the caller to map.
   */
  async function confirmSpecAndContinue(ctx, spawnProject, executionId, expectedRunId, writerOptions = {}) {
    await confirmSpecForExecution(ctx, executionId, expectedRunId, writerOptions);
    const run = getRun(ctx, expectedRunId);
    let continuation = "not_started";
    try {
      spawnRunner(ctx, expectedRunId, spawnProject);
      continuation = "started";
    } catch (err) {
      process.stderr.write(`[aegis-dashboard] continuation spawn failed for ${expectedRunId}: ${err?.message ?? err}\n`);
    }
    const confirmedSpec = run?.specId ? loadSpecState(ctx, run.specId) : null;
    return {
      runId: expectedRunId,
      status: run?.status ?? null,
      specHash: confirmedSpec?.specHash ?? null,
      continuation,
    };
  }

  function handleSpecConfirm(req, res, runId, parsedUrl) {
    if (denyIfMutationBoundaryFails(req, res)) return;
    readBodyCapped(req, res, async (body) => {
      // Strict body: nothing but an optional `turn_id` binding (the converged
      // spec the caller reviewed). The server derives everything else.
      let parsed;
      try {
        parsed = body && body.trim() ? JSON.parse(body) : {};
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_json" }));
        return;
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) ||
          !Object.keys(parsed).every((k) => k === "turn_id")) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_spec_confirm_request" }));
        return;
      }
      const resolved = ctxForRequest(parsedUrl, res);
      if (!resolved) return;
      const { ctx, spawnProject } = resolved;
      const run = getRun(ctx, runId);
      if (!run || !runBelongsToContext(run, ctx)) {
        notFoundRun(res, runId, ctx.name);
        return;
      }
      let confirmed;
      try {
        confirmed = await confirmSpecAndContinue(ctx, spawnProject, run.executionId, runId,
          Object.prototype.hasOwnProperty.call(parsed, "turn_id") ? { expectedTurnId: parsed.turn_id } : {});
      } catch (err) {
        const code = err?.code === "AUDIT_CHAIN_INVALID" ? "AUDIT_CHAIN_INVALID"
          : err instanceof SpecReplyError ? err.code : "spec_confirm_failed";
        const status = code === "spec_confirm_failed" ? 500 : code === "SPEC_TURN_INVALID" ? 400 : 409;
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: code }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        run_id: runId,
        project: ctx.name,
        status: confirmed.status,
        specHash: confirmed.specHash,
        continuation: confirmed.continuation,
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

  /**
   * GET /api/execution/:executionId/plan
   *
   * The canonical, run-scoped plan for one execution.
   *
   * `GET /api/plan` reads `.aegis/current-plan.yml`, a single PROCESS-GLOBAL file
   * with no run identity — two executions share it and the last writer wins. Any
   * run-specific surface (Plan, Dependencies, Approval) that reads it can show
   * another run's tasks. This endpoint instead resolves the plan the way the
   * orchestration runtime does: run.graphId → the run's own PlanGraph.
   */
  function handleExecutionPlan(req, res, executionId, parsedUrl) {
    if (denyIfCrossOrigin(req, res)) return;
    const resolved = ctxForRequest(parsedUrl, res);
    if (!resolved) return;
    const { ctx } = resolved;

    const run = listRuns(ctx).find((r) => r.executionId === executionId);
    if (!run) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        error: "no_run_for_execution",
        executionId,
        message: "No run in this project owns that execution id, so it has no run-scoped plan.",
      }));
      return;
    }
    if (run.graphId === undefined) {
      // Legitimate: the run has not been decomposed yet (draft / spec_refining).
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        executionId, runId: run.id, runStatus: run.status, graph: null, plan: null,
        reason: "plan_not_created_yet",
      }));
      return;
    }
    let graph = null;
    try {
      graph = getRunState(ctx, run.id).graph;
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "plan_read_failed", message: err?.message ?? String(err) }));
      return;
    }
    if (!graph) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        executionId, runId: run.id, runStatus: run.status, graph: null, plan: null,
        reason: "plan_graph_unresolvable",
      }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      executionId,
      runId: run.id,
      runStatus: run.status,
      graphId: graph.id,
      graph,
    }));
  }

  return {
    handleListProjects,
    handleCreateRun,
    handleDashboardCreateRun,
    handleListRuns,
    handleGetRun,
    handleCancelRun,
    handleSpecConfirm,
    handleRunStream,
    handleExecutionPlan,
    resumePlanGate,
    confirmSpecAndContinue,
  };
}

/**
 * Dispatches every `/api/run...` route to the shared `runApi` handlers.
 * Returns true if the request was handled (caller must stop), else false so
 * the caller's own route chain continues to its 404 fallthrough.
 */
function dispatchRunApi(runApi, req, res, method, pathname, parsedUrl) {
  const execPlanMatch = pathname.match(/^\/api\/execution\/([^/]+)\/plan$/);
  if (execPlanMatch && method === "GET") {
    const rawExecId = decodePathSegment(execPlanMatch[1]);
    if (!isValidDashboardExecutionId(rawExecId)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_execution_id" }));
      return true;
    }
    runApi.handleExecutionPlan(req, res, rawExecId, parsedUrl);
    return true;
  }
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
  const runIdMatch = pathname.match(/^\/api\/run\/([^/]+)(?:\/(cancel|spec-confirm|stream))?$/);
  if (runIdMatch) {
    // H3-1: validate runId before any filesystem lookup.
    const rawRunId = decodePathSegment(runIdMatch[1]);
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

// ─── Spec reply API (server-only adapter) ────────────────────────────────────
// The Dashboard transports only the operator's answer and the exact turn id it
// displayed. `projectSpecRefinement` (read) and `submitSpecReply` (write) are
// the same domain functions `aegis spec-reply` calls; this adapter derives no
// spec state, question identity, or convergence of its own.
//
// Confirmation (`POST /api/execution/:id/spec-confirm`) transports only the
// `confirmTurnId` of the converged spec the operator reviewed. The run, its
// readiness and the continuation are derived server-side by
// `runApi.confirmSpecAndContinue` → `confirmSpecForExecution`, the same writer
// `aegis spec-confirm` calls.
function createSpecReplyApi(engine, runApi) {
  const { AuditIntegrityError, SpecReplyError, projectSpecRefinement, submitSpecReply } = engine;
  const turnIdPattern = /^[0-9a-f]{64}$/;

  function sendJson(res, status, body) {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  }

  const statusByCode = {
    INVALID_EXECUTION_ID: 400,
    SPEC_TURN_INVALID: 400,
    SPEC_ANSWER_REQUIRED: 400,
    SPEC_ANSWER_NOT_EXPECTED: 400,
    SPEC_ANSWER_INVALID: 400,
    SPEC_ANSWER_EMPTY: 400,
    SPEC_ANSWER_TOO_LARGE: 413,
    EXECUTION_NOT_FOUND: 404,
    SPEC_NOT_REFINING: 409,
    SPEC_NO_QUESTION_PENDING: 409,
    SPEC_TURN_STALE: 409,
    SPEC_STATE_INVALID: 409,
    SPEC_BUSY: 409,
    SPEC_BUDGET_EXHAUSTED: 409,
    SPEC_CONFIRM_NOT_READY: 409,
  };

  // Domain codes are stable identifiers; messages and stacks never leave the server.
  function sendDomainFailure(res, error, fallback) {
    if (error instanceof AuditIntegrityError || error?.code === "AUDIT_CHAIN_INVALID") {
      sendJson(res, 409, { error: "AUDIT_CHAIN_INVALID" });
      return;
    }
    if (error instanceof SpecReplyError && statusByCode[error.code] !== undefined) {
      sendJson(res, statusByCode[error.code], { error: error.code });
      return;
    }
    sendJson(res, 500, { error: fallback });
  }

  function parseReplyBody(body) {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      return { error: "invalid_json" };
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: "invalid_spec_reply_request" };
    }
    const keys = Object.keys(parsed);
    const allowed = keys.every((k) => k === "turn_id" || k === "answer");
    if (!allowed || !keys.includes("turn_id") || typeof parsed.turn_id !== "string" || !turnIdPattern.test(parsed.turn_id)) {
      return { error: "invalid_spec_reply_request" };
    }
    if (keys.includes("answer") && typeof parsed.answer !== "string") {
      return { error: "invalid_spec_reply_request" };
    }
    return { turnId: parsed.turn_id, ...(keys.includes("answer") ? { answer: parsed.answer } : {}) };
  }

  function parseConfirmBody(body) {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      return { error: "invalid_json" };
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: "invalid_spec_confirm_request" };
    }
    const keys = Object.keys(parsed);
    if (keys.length !== 1 || keys[0] !== "turn_id" || typeof parsed.turn_id !== "string" || !turnIdPattern.test(parsed.turn_id)) {
      return { error: "invalid_spec_confirm_request" };
    }
    return { turnId: parsed.turn_id };
  }

  function handleGetSpec(req, res, executionId, resolveSelection) {
    if (denyIfCrossOrigin(req, res)) return;
    if (!isValidDashboardExecutionId(executionId)) {
      sendJson(res, 400, { error: "invalid_execution_id" });
      return;
    }
    const selection = resolveSelection();
    if (!selection) return;
    try {
      sendJson(res, 200, { project: selection.name, spec: projectSpecRefinement(selection.ctx, executionId) });
    } catch (error) {
      sendDomainFailure(res, error, "spec_projection_failed");
    }
  }

  function handleSpecReply(req, res, executionId, resolveSelection) {
    if (denyIfMutationBoundaryFails(req, res)) return;
    if (!isValidDashboardExecutionId(executionId)) {
      sendJson(res, 400, { error: "invalid_execution_id" });
      return;
    }
    readBodyCapped(req, res, async (body) => {
      const request = parseReplyBody(body);
      if (request.error) {
        sendJson(res, 400, { error: request.error });
        return;
      }
      const selection = resolveSelection();
      if (!selection) return;
      let outcome;
      try {
        outcome = await submitSpecReply(selection.ctx, { executionId, ...request });
      } catch (error) {
        sendDomainFailure(res, error, "spec_reply_failed");
        return;
      }
      sendJson(res, 200, {
        project: selection.name,
        executionId,
        accepted: outcome.accepted,
        spec: outcome.view,
        failure: outcome.view.failure ?? null,
      });
    });
  }

  function handleSpecConfirm(req, res, executionId, resolveSelection) {
    if (denyIfMutationBoundaryFails(req, res)) return;
    if (!isValidDashboardExecutionId(executionId)) {
      sendJson(res, 400, { error: "invalid_execution_id" });
      return;
    }
    readBodyCapped(req, res, async (body) => {
      const request = parseConfirmBody(body);
      if (request.error) {
        sendJson(res, 400, { error: request.error });
        return;
      }
      const selection = resolveSelection();
      if (!selection) return;
      let confirmed;
      try {
        // Selection only: the writer repeats the run binding, readiness and
        // turn checks under the lifecycle lock.
        const { runId } = projectSpecRefinement(selection.ctx, executionId);
        confirmed = await runApi.confirmSpecAndContinue(
          selection.ctx, selection.projectParam, executionId, runId, { expectedTurnId: request.turnId });
      } catch (error) {
        sendDomainFailure(res, error, "spec_confirm_failed");
        return;
      }
      let spec = null;
      try { spec = projectSpecRefinement(selection.ctx, executionId); } catch { /* reported on the next read */ }
      sendJson(res, 200, {
        project: selection.name,
        executionId,
        runId: confirmed.runId,
        status: confirmed.status,
        specHash: confirmed.specHash,
        continuation: confirmed.continuation,
        spec,
      });
    });
  }

  return { handleGetSpec, handleSpecReply, handleSpecConfirm };
}

// ─── Ephemeral operator session binding (ADR-007 G7, server-only adapter) ────
// The operator registry remains the only identity authority. This process-local
// store keeps a provisioned credential briefly so the canonical verifier can
// re-check revocation and project eligibility on every protected write.
const OPERATOR_BINDING_COOKIE = "aegis_operator_binding";
const OPERATOR_IDLE_TTL_MS = 8 * 60 * 60 * 1000;
const OPERATOR_ABSOLUTE_TTL_MS = 24 * 60 * 60 * 1000;
const OPERATOR_BINDING_CAPACITY = 256;

function readOperatorBindingCookie(req) {
  const header = req.headers["cookie"];
  if (typeof header !== "string") return { state: "missing" };
  const values = [];
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${OPERATOR_BINDING_COOKIE}=`)) {
      values.push(trimmed.slice(OPERATOR_BINDING_COOKIE.length + 1));
    }
  }
  if (values.length === 0) return { state: "missing" };
  if (values.length !== 1 || !/^[0-9a-f]{64}$/.test(values[0])) return { state: "malformed" };
  return { state: "present", handle: values[0] };
}

function setOperatorBindingCookie(res, handle) {
  res.setHeader("Set-Cookie", `${OPERATOR_BINDING_COOKIE}=${handle}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400`);
}

function expireOperatorBindingCookie(res) {
  res.setHeader("Set-Cookie", `${OPERATOR_BINDING_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
}

function operatorBindingCookieDigest(handle) {
  return createHash("sha256").update(handle, "utf8").digest("hex");
}

function createOperatorBindingStore(engine) {
  const bindings = new Map();

  function isExpired(binding, now) {
    return now - binding.last_seen_at_ms >= OPERATOR_IDLE_TTL_MS || now >= binding.absolute_expires_at_ms;
  }

  function pruneExpired(now = Date.now()) {
    for (const [digest, binding] of bindings) {
      if (isExpired(binding, now)) bindings.delete(digest);
    }
  }

  function invalidateRequestBinding(req) {
    const cookie = readOperatorBindingCookie(req);
    if (cookie.state === "present") bindings.delete(operatorBindingCookieDigest(cookie.handle));
  }

  function resolve(req, project) {
    const now = Date.now();
    pruneExpired(now);
    const cookie = readOperatorBindingCookie(req);
    if (cookie.state === "missing") return { state: "missing" };
    if (cookie.state !== "present") return { state: "expired", clearCookie: true };

    const handleDigest = operatorBindingCookieDigest(cookie.handle);
    const binding = bindings.get(handleDigest);
    if (!binding) return { state: "expired", clearCookie: true };
    try {
      const verified = engine.withAuthenticatedPrincipal(
        binding.credential,
        engine.governanceProjectBinding(project),
        false,
        (principal, eligibility) => ({ principal, ownerEligible: eligibility !== null }),
      );
      return {
        state: "connected",
        binding,
        principal: verified.principal,
        ownerEligible: verified.ownerEligible,
        expiresAt: new Date(binding.absolute_expires_at_ms).toISOString(),
      };
    } catch (error) {
      const code = error?.code;
      if (code === "PRINCIPAL_CONFIG_BUSY") return { state: "unavailable", status: 409, error: "principal_registry_busy" };
      if (code === "PRINCIPAL_CONFIG_MISSING" || code === "PRINCIPAL_CONFIG_INVALID") {
        return { state: "unavailable", status: 503, error: "identity_authority_unavailable" };
      }
      if (code === "PRINCIPAL_AUTH_REQUIRED") {
        bindings.delete(handleDigest);
        return { state: "expired", clearCookie: true };
      }
      return { state: "unavailable", status: 503, error: "identity_authority_unavailable" };
    }
  }

  function connect(credential, project, req) {
    if (readOperatorBindingCookie(req).state === "malformed") {
      return { state: "error", status: 400, error: "invalid_operator_session_request" };
    }
    let verified;
    try {
      verified = engine.withAuthenticatedPrincipal(
        credential,
        engine.governanceProjectBinding(project),
        false,
        (principal, eligibility) => ({ principal, ownerEligible: eligibility !== null }),
      );
    } catch (error) {
      const code = error?.code;
      if (code === "PRINCIPAL_AUTH_REQUIRED") return { state: "error", status: 401, error: "invalid_operator_credential" };
      if (code === "PRINCIPAL_CONFIG_BUSY") return { state: "error", status: 409, error: "principal_registry_busy" };
      if (code === "PRINCIPAL_CONFIG_MISSING" || code === "PRINCIPAL_CONFIG_INVALID") {
        return { state: "error", status: 503, error: "identity_authority_unavailable" };
      }
      return { state: "error", status: 503, error: "identity_authority_unavailable" };
    }

    const now = Date.now();
    pruneExpired(now);
    const currentCookie = readOperatorBindingCookie(req);
    const previousDigest = currentCookie.state === "present"
      ? operatorBindingCookieDigest(currentCookie.handle)
      : null;
    const replacesLiveBinding = previousDigest !== null && bindings.has(previousDigest);
    if (bindings.size - (replacesLiveBinding ? 1 : 0) >= OPERATOR_BINDING_CAPACITY) {
      return { state: "error", status: 503, error: "operator_session_capacity" };
    }

    let handle;
    let handleDigest;
    do {
      handle = randomBytes(32).toString("hex");
      handleDigest = operatorBindingCookieDigest(handle);
    } while (bindings.has(handleDigest));

    if (replacesLiveBinding) bindings.delete(previousDigest);
    const binding = {
      handle_digest: handleDigest,
      credential,
      principal: { ...verified.principal },
      issued_at_ms: now,
      last_seen_at_ms: now,
      absolute_expires_at_ms: now + OPERATOR_ABSOLUTE_TTL_MS,
    };
    bindings.set(handleDigest, binding);
    return {
      state: "connected",
      handle,
      principal: verified.principal,
      ownerEligible: verified.ownerEligible,
      expiresAt: new Date(binding.absolute_expires_at_ms).toISOString(),
    };
  }

  function touch(req, binding) {
    const cookie = readOperatorBindingCookie(req);
    if (cookie.state !== "present") return;
    const handleDigest = operatorBindingCookieDigest(cookie.handle);
    if (bindings.get(handleDigest) === binding && !isExpired(binding, Date.now())) {
      binding.last_seen_at_ms = Date.now();
    }
  }

  return { resolve, connect, touch, invalidateRequestBinding };
}

function createOperatorSessionApi(bindingStore) {
  function sendJson(res, status, body) {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  }

  function rejectCredentialHeader(req, res) {
    if (req.headers["x-aegis-operator-credential"] === undefined) return false;
    sendJson(res, 400, { error: "operator_credential_header_retired" });
    return true;
  }

  function select(resolveSelection, res) {
    try {
      return resolveSelection();
    } catch {
      sendJson(res, 404, { error: "project_not_found" });
      return null;
    }
  }

  function handleGet(req, res, resolveSelection) {
    if (denyIfCrossOrigin(req, res) || denyIfNotAuthenticated(req, res) || rejectCredentialHeader(req, res)) return;
    readBodyCapped(req, res, (body) => {
      if (body !== "") { sendJson(res, 400, { error: "invalid_operator_session_request" }); return; }
      const selection = select(resolveSelection, res);
      if (!selection) return;
      const resolved = bindingStore.resolve(req, selection.ctx);
      if (resolved.state === "missing") { sendJson(res, 200, { state: "missing" }); return; }
      if (resolved.state === "expired") {
        expireOperatorBindingCookie(res);
        sendJson(res, 200, { state: "expired" });
        return;
      }
      if (resolved.state === "unavailable") { sendJson(res, resolved.status, { error: resolved.error }); return; }
      bindingStore.touch(req, resolved.binding);
      sendJson(res, 200, {
        state: "connected",
        principal: resolved.principal,
        ownerEligible: resolved.ownerEligible,
        expiresAt: resolved.expiresAt,
      });
    });
  }

  function handlePost(req, res, resolveSelection) {
    if (denyIfMutationBoundaryFails(req, res) || denyIfInvalidMutationHeader(req, res) || rejectCredentialHeader(req, res)) return;
    readBodyCapped(req, res, (body) => {
      let input;
      try { input = JSON.parse(body); }
      catch { sendJson(res, 400, { error: "invalid_operator_session_request" }); return; }
      if (!input || typeof input !== "object" || Array.isArray(input) ||
          Object.keys(input).length !== 1 || Object.keys(input)[0] !== "credential" ||
          typeof input.credential !== "string" || !/^op_[0-9a-f]{64}$/.test(input.credential)) {
        sendJson(res, 400, { error: "invalid_operator_session_request" });
        return;
      }
      const selection = select(resolveSelection, res);
      if (!selection) return;
      const result = bindingStore.connect(input.credential, selection.ctx, req);
      if (result.state === "error") { sendJson(res, result.status, { error: result.error }); return; }
      setOperatorBindingCookie(res, result.handle);
      sendJson(res, 200, {
        state: "connected",
        principal: result.principal,
        ownerEligible: result.ownerEligible,
        expiresAt: result.expiresAt,
      });
    });
  }

  function handleDelete(req, res) {
    if (denyIfMutationBoundaryFails(req, res) || denyIfInvalidMutationHeader(req, res) || rejectCredentialHeader(req, res)) return;
    readBodyCapped(req, res, (body) => {
      if (body !== "") { sendJson(res, 400, { error: "invalid_operator_session_request" }); return; }
      bindingStore.invalidateRequestBinding(req);
      res.writeHead(204, {
        "Cache-Control": "no-store",
        "Set-Cookie": `${OPERATOR_BINDING_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
      });
      res.end();
    });
  }

  function handle(req, res, method, resolveSelection) {
    res.setHeader("Cache-Control", "no-store");
    if (method === "GET") handleGet(req, res, resolveSelection);
    else if (method === "POST") handlePost(req, res, resolveSelection);
    else if (method === "DELETE") handleDelete(req, res);
    else return false;
    return true;
  }

  return { handle };
}

function preflightGovernanceAudit(engine, selection, executionId) {
  let events;
  try {
    events = new engine.AuditLog(selection.auditLogPath).read(executionId);
    if (events.length === 0) {
      return { status: 404, error: "execution_not_found", executionId, project: selection.name };
    }
    const governance = engine.projectGovernanceView(selection.ctx, executionId);
    if (governance.auditIntegrity !== "verified") return { status: 409, error: "audit_integrity_failed" };
    return { events, governance };
  } catch {
    return { status: 409, error: "audit_integrity_failed" };
  }
}

function requireLiveOperatorBinding(bindingStore, req, res, project, send) {
  const identity = bindingStore.resolve(req, project);
  if (identity.state === "missing") {
    send(401, { error: "operator_identity_required" });
    return null;
  }
  if (identity.state === "expired") {
    expireOperatorBindingCookie(res);
    send(401, { error: "operator_session_expired" });
    return null;
  }
  if (identity.state === "unavailable") {
    send(identity.status, { error: identity.error });
    return null;
  }
  return identity;
}

// ─── Acceptance API (ADR-007 G7-A, server-only adapter) ─────────────────────
// The Dashboard transports only the evaluator's action and the exact target
// assertion it received from the read projection. The acceptance domain owns
// target derivation, verification admission, finality, and the append.
function createAcceptanceApi(engine, operatorBindingStore) {
  const {
    AuditLog,
    AuditIntegrityError,
    AcceptanceBindingError,
    AcceptanceFinalityError,
    AcceptanceRecordValidationError,
    AcceptanceTargetStaleError,
    recordAcceptance,
    projectGovernanceView,
    dashboardAttribution,
    safeAttributionProjection,
  } = engine;

  const selectorToken = /^[A-Za-z0-9_.:@+-]{1,256}$/;
  const digest = /^[0-9a-f]{64}$/;

  function sendJson(res, status, body) {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  }

  function parseRequestBody(body) {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      return { error: "invalid_json" };
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: "invalid_acceptance_request" };
    }
    const topKeys = Object.keys(parsed);
    if (topKeys.length !== 2 || !topKeys.includes("action") || !topKeys.includes("review_target")) {
      return { error: "invalid_acceptance_request" };
    }
    if (parsed.action !== "accept" && parsed.action !== "reject") {
      return { error: "invalid_acceptance_action" };
    }

    const target = parsed.review_target;
    if (target === null || typeof target !== "object" || Array.isArray(target)) {
      return { error: "invalid_review_target" };
    }
    const targetKeys = Object.keys(target);
    if (targetKeys.length !== 2 || !targetKeys.includes("target_artifact") || !targetKeys.includes("target_snapshot")) {
      return { error: "invalid_review_target" };
    }

    const artifact = target.target_artifact;
    if (artifact === null || typeof artifact !== "object" || Array.isArray(artifact)) {
      return { error: "invalid_review_target" };
    }
    const artifactKeys = Object.keys(artifact);
    if (artifactKeys.length !== 2 || !artifactKeys.includes("artifact_id") || !artifactKeys.includes("artifact_digest")) {
      return { error: "invalid_review_target" };
    }
    if (!selectorToken.test(artifact.artifact_id) || !digest.test(artifact.artifact_digest)) {
      return { error: "invalid_review_target" };
    }

    const snapshot = target.target_snapshot;
    if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
      return { error: "invalid_review_target" };
    }
    const snapshotKeys = Object.keys(snapshot);
    if (snapshotKeys.length !== 1 || snapshotKeys[0] !== "snapshot_digest" || !digest.test(snapshot.snapshot_digest)) {
      return { error: "invalid_review_target" };
    }

    return {
      action: parsed.action,
      artifactId: artifact.artifact_id,
      artifactDigest: artifact.artifact_digest,
      snapshotDigest: snapshot.snapshot_digest,
    };
  }

  function sendDomainFailure(res, error) {
    if (error instanceof AuditIntegrityError || error?.code === "AUDIT_CHAIN_INVALID") {
      sendJson(res, 409, { error: "audit_integrity_failed" });
      return;
    }
    if (
      error instanceof AcceptanceBindingError ||
      error instanceof AcceptanceFinalityError ||
      error instanceof AcceptanceRecordValidationError ||
      error instanceof AcceptanceTargetStaleError ||
      error?.code === "ACCEPTANCE_TARGET_BINDING_FAILED" ||
      error?.code === "ACCEPTANCE_FINALITY_VIOLATION" ||
      error?.code === "ACCEPTANCE_TARGET_STALE" ||
      error?.code === "INVALID_ACCEPTANCE_RECORD"
    ) {
      sendJson(res, 409, { error: error.code ?? "acceptance_conflict" });
      return;
    }
    sendJson(res, 500, { error: "acceptance_write_failed" });
  }

  function handleRecordAcceptance(req, res, executionId, resolveSelection) {
    res.setHeader("Cache-Control", "no-store");
    if (denyIfMutationBoundaryFails(req, res) || denyIfInvalidMutationHeader(req, res)) return;
    if (!isValidDashboardExecutionId(executionId)) {
      sendJson(res, 400, { error: "invalid_execution_id" });
      return;
    }

    readBodyCapped(req, res, async (body) => {
      const request = parseRequestBody(body);
      if (request.error) {
        sendJson(res, 400, { error: request.error });
        return;
      }

      let selection;
      try {
        selection = resolveSelection();
      } catch {
        sendJson(res, 404, { error: "project_not_found" });
        return;
      }
      if (!selection) return;

      if (req.headers["x-aegis-operator-credential"] !== undefined) {
        sendJson(res, 400, { error: "operator_credential_header_retired" });
        return;
      }

      const audit = preflightGovernanceAudit(engine, selection, executionId);
      if (audit.error) {
        const { status, ...body } = audit;
        sendJson(res, status, body);
        return;
      }
      const identity = requireLiveOperatorBinding(operatorBindingStore, req, res, selection.ctx,
        (status, body) => sendJson(res, status, body));
      if (!identity) return;

      const evaluationResult = request.action === "accept"
        ? "accepted_by_evaluator"
        : "rejected_by_evaluator";
      let written;
      try {
        written = recordAcceptance(new AuditLog(selection.auditLogPath), {
          target_execution: executionId,
          target_artifact: {
            artifact_id: request.artifactId,
            artifact_digest: request.artifactDigest,
          },
          target_snapshot: { snapshot_digest: request.snapshotDigest },
          evaluation_kind: "outcome",
          evaluation_result: evaluationResult,
          attribution: dashboardAttribution(dashboardAuthenticationMethod(req)),
        }, undefined, {
          expectedReviewTarget: {
            target_execution: executionId,
            artifact_id: request.artifactId,
            artifact_digest: request.artifactDigest,
            snapshot_digest: request.snapshotDigest,
          },
        });
      } catch (error) {
        if (error?.code === "PRINCIPAL_AUTH_REQUIRED") {
          operatorBindingStore.invalidateRequestBinding(req);
          expireOperatorBindingCookie(res);
          sendJson(res, 401, { error: "operator_session_expired" });
          return;
        }
        if (error?.code === "PRINCIPAL_CONFIG_BUSY") { sendJson(res, 409, { error: "principal_registry_busy" }); return; }
        if (["PRINCIPAL_CONFIG_MISSING", "PRINCIPAL_CONFIG_INVALID"].includes(error?.code)) {
          sendJson(res, 503, { error: "identity_authority_unavailable" });
          return;
        }
        sendDomainFailure(res, error);
        return;
      }

      operatorBindingStore.touch(req, identity.binding);

      let governance;
      try {
        governance = projectGovernanceView(selection.ctx, executionId);
      } catch {
        sendJson(res, 500, { error: "acceptance_projection_failed" });
        return;
      }
      if (governance.auditIntegrity !== "verified") {
        sendJson(res, 500, { error: "acceptance_projection_failed" });
        return;
      }

      sendJson(res, 201, {
        project: selection.name,
        executionId,
        recorded: {
          acceptanceId: written.record.acceptance_id,
          targetExecution: written.record.target_execution,
          evaluationKind: written.record.evaluation_kind,
          evaluationResult: written.record.evaluation_result,
          targetArtifact: {
            artifactId: written.record.target_artifact.artifact_id,
            artifactDigest: written.record.target_artifact.artifact_digest,
          },
          targetSnapshot: { snapshotDigest: written.record.target_snapshot.snapshot_digest },
          recordedAt: written.record.recorded_at,
          attribution: safeAttributionProjection(written.record.attribution),
        },
        governance,
      });
    });
  }

  return { handleRecordAcceptance };
}

// G7: both Dashboard modes share one server-authenticated domain adapter.
function handleHumanGovernance(engine, bindingStore, req, res, executionId, operation, resolveSelection) {
  res.setHeader("Cache-Control", "no-store");
  if (denyIfMutationBoundaryFails(req, res) || denyIfInvalidMutationHeader(req, res)) return;
  const send = (status, body) => { res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(body)); };
  if (!isValidDashboardExecutionId(executionId)) { send(400, { error: "invalid_execution_id" }); return; }
  if (req.headers["x-aegis-operator-credential"] !== undefined) {
    send(400, { error: "operator_credential_header_retired" });
    return;
  }
  readBodyCapped(req, res, body => {
    let input;
    try {
      input = JSON.parse(body);
    } catch (error) {
      send(400, { error: "INVALID_HUMAN_REQUEST" });
      return;
    }

    const keys = input && typeof input === "object" && !Array.isArray(input) ? Object.keys(input).sort() : [];
    const ownerRequest = operation === "owner-signoff";
    const expectedKeys = ownerRequest ? ["comment", "kind", "review_target"] : ["comment", "kind"];
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        keys.join() !== expectedKeys.join() || typeof input.comment !== "string" ||
        !input.comment.trim() || input.comment.length > 4000 ||
        (ownerRequest ? input.kind !== "owner_acknowledgement" : !["operator", "pilot"].includes(input.kind))) {
      send(400, { error: "INVALID_HUMAN_REQUEST" });
      return;
    }
    if (ownerRequest) {
      try { engine.parseReviewAssertion(input.review_target, executionId); }
      catch { send(400, { error: "INVALID_REVIEW_TARGET" }); return; }
    }

    let selection;
    try { selection = resolveSelection(); }
    catch { send(404, { error: "project_not_found" }); return; }
    if (!selection) return;

    const audit = preflightGovernanceAudit(engine, selection, executionId);
    if (audit.error) { send(audit.status, { error: audit.error, ...(audit.status === 404 ? { executionId, project: selection.name } : {}) }); return; }
    const identity = requireLiveOperatorBinding(bindingStore, req, res, selection.ctx, send);
    if (!identity) return;

    try {
      const recorded = engine.recordHumanEvidence(selection.ctx, executionId, identity.binding.credential, input);
      bindingStore.touch(req, identity.binding);
      send(201, { recorded, governance: engine.projectGovernanceView(selection.ctx, executionId) });
    } catch (error) {
      const code = error?.code;
      if (code === "PRINCIPAL_AUTH_REQUIRED") {
        bindingStore.invalidateRequestBinding(req);
        expireOperatorBindingCookie(res);
        send(401, { error: "operator_session_expired" });
      } else if (code === "PRINCIPAL_CONFIG_BUSY") send(409, { error: "principal_registry_busy" });
      else if (["PRINCIPAL_CONFIG_MISSING", "PRINCIPAL_CONFIG_INVALID"].includes(code)) send(503, { error: "identity_authority_unavailable" });
      else if (code === "OWNER_INELIGIBLE") send(403, { error: code });
      else if (code === "EXECUTION_NOT_FOUND") send(404, { error: code });
      else if (code === "OWNER_TARGET_STALE") send(409, { error: code });
      else if (code === "AUDIT_CHAIN_INVALID") send(409, { error: "audit_integrity_failed" });
      else if (["INVALID_HUMAN_REQUEST", "INVALID_REVIEW_TARGET"].includes(code)) send(400, { error: code });
      else if (["HUMAN_EVIDENCE_INVALID", "HUMAN_EVIDENCE_APPEND_BOUNDARY"].includes(code)) send(409, { error: "human_evidence_integrity_failed" });
      else send(500, { error: "human_evidence_failed" });
    }
  });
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
    createKeyedMutex,
  } = engine;

  const providerIds = new Set(DASHBOARD_PROVIDER_IDS);

  /** In-process per-filePath mutex for provider settings writes. */
  const settingsMutex = createKeyedMutex();
  const withSettingsLock = (filePath, fn) => settingsMutex.withLock(filePath, fn);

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
    if (denyIfMutationBoundaryFails(req, res)) return;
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
      withSettingsLock(targetPath, () => new Promise((resolve) => {
        try {
          const current = readDashboardSettings(targetPath);
          const updated = updateProviderPreference(current, providerId, sanitized.preference);
          writeDashboardSettings(targetPath, updated);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            ok: true,
            project: selection.ctx.name,
            providerId,
            scope: targetScope === "global" || !selection.projectPath ? "global" : "project",
            legacyDefault: selection.legacyDefault,
            status: loadStatus(selection).providers.find((p) => p.id === providerId) ?? null,
          }, null, 2));
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "settings_write_failed", message: err?.message ?? String(err) }));
        }
        resolve();
      })).catch(() => {});
    });
  }

  function handleProbeProvider(req, res, providerId, parsedUrl) {
    if (denyIfMutationBoundaryFails(req, res)) return;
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
  const providerId = decodePathSegment(match[1]);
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

// ─── Graph API (Dashboard Productization PR 3) ───────────────────────────────

const ACTIVE_RUN_STATUSES = new Set(["running", "spec_refining", "spec_confirmed", "waiting_for_approval", "waiting_for_human_edit"]);

function createGraphApi(engine) {
  const {
    resolveProject,
    validateProjectName,
    isLegacyLayout,
    getAegisRoot,
    getGraph,
    saveGraph,
    listRuns,
    validatePlanGraph,
    evaluatePolicy,
    PatternStore,
    validatePlanCapabilityFeasibility,
    createKeyedMutex,
    isCapabilityEnabled,
  } = engine;
  const POLICY_CONFIG_PATH = process.env.AEGIS_POLICY_CONFIG ?? ".aegis/policy.json";
  const PATTERN_STORE_PATH = process.env.AEGIS_PATTERN_STORE ?? ".aegis/patterns.jsonl";

  /** In-process per-graphId mutex (Promise-chain tail pattern). */
  const graphMutex = createKeyedMutex();
  const withGraphLock = (graphId, fn) => graphMutex.withLock(graphId, fn);

  function capabilityFeasibilityForDag(dag) {
    const patternStore = new PatternStore(PATTERN_STORE_PATH);
    const policyDecision = evaluatePolicy(dag, patternStore, POLICY_CONFIG_PATH);
    return validatePlanCapabilityFeasibility(dag, policyDecision);
  }

  function rejectInfeasiblePlan(res, feasibility) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      error: "capability_infeasible",
      details: feasibility.errors,
      violations: feasibility.violations,
    }));
    return true;
  }

  function resolveGraphProject(parsedUrl, res) {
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
    return (projectName === undefined || legacyDefault)
      ? resolveProject({})
      : resolveProject({ project: projectName });
  }

  /** GET /api/graphs → list graphs referenced by runs in this project. */
  function handleListGraphs(req, res, parsedUrl) {
    if (denyIfCrossOrigin(req, res)) return;
    const ctx = resolveGraphProject(parsedUrl, res);
    if (!ctx) return;
    const runs = listRuns(ctx);
    const seen = new Set();
    const graphs = [];
    for (const run of runs) {
      if (!run.graphId || seen.has(run.graphId)) continue;
      seen.add(run.graphId);
      let graph;
      try {
        graph = getGraph(ctx, run.graphId);
      } catch {
        // Invalid graphId on a persisted run — skip rather than 500 the list.
        continue;
      }
      // Defense-in-depth: skip a malformed graph file (e.g. missing/invalid
      // metadata) instead of crashing the whole list on a bad dereference.
      if (
        !graph ||
        typeof graph.metadata !== "object" ||
        graph.metadata === null ||
        !Array.isArray(graph.nodes) ||
        !Array.isArray(graph.edges)
      ) {
        continue;
      }
      graphs.push({
        id: graph.id,
        goal: graph.goal,
        riskLevel: graph.riskLevel,
        nodeCount: graph.nodes.length,
        edgeCount: graph.edges.length,
        version: graph.metadata.version,
        source: graph.metadata.source,
        createdAt: graph.metadata.createdAt,
        project: graph.metadata.project,
      });
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ project: ctx.name, graphs }, null, 2));
  }

  /** GET /api/graphs/:graphId → get one PlanGraph. */
  function handleGetGraph(req, res, graphId, parsedUrl) {
    if (denyIfCrossOrigin(req, res)) return;
    const ctx = resolveGraphProject(parsedUrl, res);
    if (!ctx) return;
    const graph = getGraph(ctx, graphId);
    if (!graph) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "graph_not_found", graphId }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(graph, null, 2));
  }

  /** POST /api/graphs/:graphId/validate → validate without saving. */
  function handleValidateGraph(req, res, graphId, parsedUrl) {
    if (denyIfMutationBoundaryFails(req, res)) return;
    const ctx = resolveGraphProject(parsedUrl, res);
    if (!ctx) return;
    readBodyCapped(req, res, (body) => {
      let parsed;
      try {
        parsed = JSON.parse(body || "{}");
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_json" }));
        return;
      }
      try {
        // Use body as the graph if supplied, otherwise load from disk.
        const graphCandidate = (parsed && typeof parsed === "object" && parsed.nodes) ? parsed : getGraph(ctx, graphId);
        if (!graphCandidate) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "graph_not_found", graphId }));
          return;
        }
        if (graphCandidate.id && graphCandidate.id !== graphId) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "graph_id_mismatch", expected: graphId, got: graphCandidate.id }));
          return;
        }
        if (containsMoaStrategy(graphCandidate) && !isCapabilityEnabled("moa")) {
          sendCapabilityDisabled(res, "moa", "dashboard graph validation");
          return;
        }
        const result = validatePlanGraph({ ...graphCandidate, id: graphId });
        if (!result.ok) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: result.error, ...(result.code ? { code: result.code } : {}) }));
          return;
        }
        const feasibility = capabilityFeasibilityForDag(result.dag);
        if (!feasibility.feasible) {
          rejectInfeasiblePlan(res, feasibility);
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, graphId, nodeCount: graphCandidate.nodes?.length ?? 0 }));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "internal_error", message: err?.message ?? String(err) }));
      }
    });
  }

  /** PUT /api/graphs/:graphId → update graph (version CAS + active-run lock + mutex). */
  function handlePutGraph(req, res, graphId, parsedUrl) {
    if (denyIfMutationBoundaryFails(req, res)) return;
    const ctx = resolveGraphProject(parsedUrl, res);
    if (!ctx) return;
    readBodyCapped(req, res, (body) => {
      let parsed;
      try {
        parsed = JSON.parse(body || "{}");
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_json" }));
        return;
      }
      try {
      if (typeof parsed !== "object" || parsed === null) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_body", hint: "body must be a JSON object" }));
        return;
      }
      if (typeof parsed.expectedVersion !== "number") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "missing_expected_version", hint: "supply expectedVersion matching the graph's current metadata.version" }));
        return;
      }
      const expectedVersion = parsed.expectedVersion;
      const graphPatch = parsed.graph ?? parsed;
      if (containsMoaStrategy(graphPatch) && !isCapabilityEnabled("moa")) {
        sendCapabilityDisabled(res, "moa", "dashboard graph update");
        return;
      }

      withGraphLock(graphId, () => new Promise((resolve) => {
        try {
          // Active-run check inside the lock (§4.3).
          const runs = listRuns(ctx);
          const hasActiveRun = runs.some((r) => r.graphId === graphId && ACTIVE_RUN_STATUSES.has(r.status));
          if (hasActiveRun) {
            res.writeHead(423, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "graph_locked_active_run", hint: "the graph is in use by an active run; save as a copy via POST /api/graphs" }));
            resolve();
            return;
          }
          // CAS: verify expected version matches current.
          const current = getGraph(ctx, graphId);
          if (!current) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "graph_not_found", graphId }));
            resolve();
            return;
          }
          if (current.metadata.version !== expectedVersion) {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "version_conflict", currentVersion: current.metadata.version, expectedVersion }));
            resolve();
            return;
          }
          // Merge patch onto the current graph.
          const updated = {
            ...current,
            ...graphPatch,
            id: graphId,
            metadata: {
              ...current.metadata,
              ...(graphPatch.metadata ?? {}),
              version: current.metadata.version,
            },
          };
          if (containsMoaStrategy(updated) && !isCapabilityEnabled("moa")) {
            sendCapabilityDisabled(res, "moa", "dashboard graph update");
            resolve();
            return;
          }
          // Validate before saving.
          const validationResult = validatePlanGraph(updated);
          if (!validationResult.ok) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: validationResult.code ?? "validation_failed", message: validationResult.error }));
            resolve();
            return;
          }
          const feasibility = capabilityFeasibilityForDag(validationResult.dag);
          if (!feasibility.feasible) {
            rejectInfeasiblePlan(res, feasibility);
            resolve();
            return;
          }
          saveGraph(ctx, updated);
          const saved = getGraph(ctx, graphId);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, graph: saved }, null, 2));
          resolve();
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "save_failed", message: err?.message ?? String(err) }));
          resolve();
        }
      })).catch(() => {});
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_request", message: err?.message ?? String(err) }));
      }
    });
  }

  /**
   * POST /api/graphs → create a new PlanGraph. Always creates: this endpoint
   * never touches an existing graph file, so it can never bypass the
   * withGraphLock + expectedVersion CAS + active-run 423 protections that
   * guard PUT /api/graphs/:graphId (§4.3 of the design doc). A server-side
   * id is minted regardless of any `id` the client supplies, either as a
   * fresh graph (`{ graph }`) or as a save-as-copy of an existing graph
   * (`{ fromGraphId }`).
   */
  function handleCreateGraph(req, res, parsedUrl) {
    if (denyIfMutationBoundaryFails(req, res)) return;
    const ctx = resolveGraphProject(parsedUrl, res);
    if (!ctx) return;
    readBodyCapped(req, res, (body) => {
      let parsed;
      try {
        parsed = JSON.parse(body || "{}");
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_json" }));
        return;
      }
      try {
        let graph;
        if (typeof parsed.fromGraphId === "string") {
          if (!isValidGraphId(parsed.fromGraphId)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_graph_id", field: "fromGraphId" }));
            return;
          }
          const source = getGraph(ctx, parsed.fromGraphId);
          if (!source) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "source_graph_not_found", graphId: parsed.fromGraphId }));
            return;
          }
          graph = { ...source, id: `graph_${randomUUID()}`, metadata: { ...source.metadata, version: 1 } };
        } else {
          const bodyGraph = parsed.graph ?? (parsed.nodes ? parsed : null);
          if (!bodyGraph || typeof bodyGraph !== "object") {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "missing_graph", hint: "supply { graph: <PlanGraph> } or { fromGraphId } to create a graph" }));
            return;
          }
          // Server-side id always wins: never trust a client-supplied id for
          // the primary graphId, otherwise POST could overwrite an existing
          // (possibly active-run-locked) graph file (H1 audit finding).
          graph = {
            ...bodyGraph,
            id: `graph_${randomUUID()}`,
            metadata: {
              ...(bodyGraph.metadata && typeof bodyGraph.metadata === "object" ? bodyGraph.metadata : {}),
              version: 1,
              project: ctx.name,
              source: "dashboard",
            },
          };
        }
        if (containsMoaStrategy(graph) && !isCapabilityEnabled("moa")) {
          sendCapabilityDisabled(res, "moa", "dashboard graph creation");
          return;
        }
        // Defense-in-depth: a fresh randomUUID() colliding with an existing
        // graph file is not expected to happen, but if it ever did, refuse
        // rather than silently overwrite.
        if (getGraph(ctx, graph.id)) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "graph_id_collision", graphId: graph.id }));
          return;
        }
        const validationResult = validatePlanGraph(graph);
        if (!validationResult.ok) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: validationResult.code ?? "validation_failed", message: validationResult.error }));
          return;
        }
        const feasibility = capabilityFeasibilityForDag(validationResult.dag);
        if (!feasibility.feasible) {
          rejectInfeasiblePlan(res, feasibility);
          return;
        }
        saveGraph(ctx, graph);
        const saved = getGraph(ctx, graph.id);
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, graphId: graph.id, graph: saved }, null, 2));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "internal_error", message: err?.message ?? String(err) }));
      }
    });
  }

  return {
    handleListGraphs,
    handleGetGraph,
    handleValidateGraph,
    handlePutGraph,
    handleCreateGraph,
  };
}

function dispatchGraphApi(graphApi, req, res, method, pathname, parsedUrl) {
  if (pathname === "/api/graphs" && method === "GET") {
    graphApi.handleListGraphs(req, res, parsedUrl);
    return true;
  }
  if (pathname === "/api/graphs" && method === "POST") {
    graphApi.handleCreateGraph(req, res, parsedUrl);
    return true;
  }
  const graphMatch = pathname.match(/^\/api\/graphs\/([^/]+)(?:\/(validate))?$/);
  if (!graphMatch) return false;
  const rawGraphId = decodePathSegment(graphMatch[1]);
  if (!isValidGraphId(rawGraphId)) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "invalid_graph_id" }));
    return true;
  }
  const graphId = rawGraphId;
  const sub = graphMatch[2];
  if (!sub && method === "GET") {
    graphApi.handleGetGraph(req, res, graphId, parsedUrl);
    return true;
  }
  if (!sub && method === "PUT") {
    graphApi.handlePutGraph(req, res, graphId, parsedUrl);
    return true;
  }
  if (sub === "validate" && method === "POST") {
    graphApi.handleValidateGraph(req, res, graphId, parsedUrl);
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
    validatePlanCapabilityFeasibility,
    assessPlanApprovalGate,
    checkPlanApprovalAdmission,
    checkPlanApprovalGatedConfirmation,
    resolvePlanApprovalBinding,
    recordPlanApproval,
    projectGovernanceView,
    dashboardAttribution,
    safeAttributionProjection,
    resolveProject,
  } = engine;
  /** ADR-007 G1: the stores the shared approval primitive reads and writes in detail mode. */
  const detailProject = resolveProject({});
  const PLAN_APPROVAL_STORES = {
    approvalsDir: APPROVALS_DIR,
    decisionsDir: DECISIONS_DIR,
    auditLogPath: AUDIT_LOG_PATH,
    canonicalRoot: detailProject.projectIdentity.canonicalRoot,
    // PA-2: the core derives the gated tasks from this project's run plan.
    projectContext: detailProject,
  };
  const POLICY_CONFIG_PATH = process.env.AEGIS_POLICY_CONFIG ?? ".aegis/policy.json";
  const PATTERN_STORE_PATH = process.env.AEGIS_PATTERN_STORE ?? ".aegis/patterns.jsonl";
  const runApi = createRunApi(engine);
  const operatorBindingStore = createOperatorBindingStore(engine);
  const operatorSessionApi = createOperatorSessionApi(operatorBindingStore);
  const acceptanceApi = createAcceptanceApi(engine, operatorBindingStore);
  const specReplyApi = createSpecReplyApi(engine, runApi);
  const settingsApi = createProviderSettingsApi(engine);
  const graphApi = createGraphApi(engine);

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

  function currentGovernance() {
    return projectGovernanceView(detailProject, executionId);
  }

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


  // ── Rebuild state from current events array ──
  function rebuildState() {
    state = buildDashboardState(events, {
      invocationIndex: invocationIndexForLog(engine, AUDIT_LOG_PATH),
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
  // --no-open signals headless/programmatic driving (no browser will ever
  // connect), so the caller owns lifecycle in that mode: never arm the timer.
  // --stay-open suppresses idle shutdown so the process lives until explicit
  // termination regardless of whether any browser client is connected.
  function checkBrowserIdle() {
    if (noOpen) return;
    if (stayOpen) return;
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
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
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
          rawAuditPassRate: qualityScore.rawAuditPassRate,
          simulatedAuditEvents: qualityScore.simulatedAuditEvents,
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
    // --stay-open suppresses both the shutdown SSE and the linger timer so
    // the operator can inspect the completed run until explicit termination.
    if (!replayMode && !stayOpen) {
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

      // Produce SSE messages for this event.
      // With --stay-open the server is not actually terminating on completion,
      // so suppress the state-machine's shutdown message — the client must not
      // receive a server-termination event for a server that is staying alive.
      let sseMessages = toSseMessages(event, prevState, state);
      if (stayOpen) sseMessages = sseMessages.filter((m) => m.type !== "shutdown");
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
        if (!replayMode && !stayOpen) {
          lingerTimer = setTimeout(() => shutdown("aborted"), LINGER_MS);
        }
      }
    }
    checkBrowserIdle();
  }

  // ── v4.6: GET/POST handlers for execution-level checkpoint listing + resume.
  // Resume appends EXECUTION_RESUMED via a *fresh* AuditLog instance, which
  // re-reads seq/prevHash from disk so the dashboard-initiated write correctly
  // continues the orchestrator's HMAC chain.
  function handleExecutionCheckpointApi(req, res, method, id, sub) {
    if (method === "POST") {
      if (denyIfMutationBoundaryFails(req, res)) return;
    } else {
      if (denyIfCrossOrigin(req, res)) return;
    }
    const decodedId = decodePathSegment(id);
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
      readBodyCapped(req, res, (body) => {
        if (!engine.isCapabilityEnabled("executionResume")) {
          sendCapabilityDisabled(res, "executionResume", "dashboard execution resume");
          return;
        }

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

  // ── v4.9: GET /api/plan (internal diagnostic). PA-9: POST /api/plan and
  // POST /api/plan/validate are refused by denyIfUnsupportedSurface first, so
  // the POST branches below are unreachable. ──
  // The interactive DAG editor's server-side surface. The mtime of the plan
  // file doubles as an optimistic-concurrency version token (no separate
  // version store needed) and `phase !== 'review'` is the authoritative lock
  // (P1) — a hand-crafted request can't bypass it even if a stale client UI
  // still shows the edit form.
  function handlePlanApi(req, res, method, sub) {
    if (method === "GET" && !sub) {
      if (denyIfCrossOrigin(req, res)) return;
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
      if (denyIfMutationBoundaryFails(req, res)) return;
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
        const errors = [...result.errors];
        if (result.valid) {
          try {
            const patternStore = new PatternStore(PATTERN_STORE_PATH);
            const policyDecision = evaluatePolicy(parsed.plan, patternStore, POLICY_CONFIG_PATH);
            const feasibility = validatePlanCapabilityFeasibility(parsed.plan, policyDecision);
            errors.push(...feasibility.errors);
          } catch (err) {
            errors.push(`capability feasibility evaluation failed: ${err?.message ?? String(err)}`);
          }
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ valid: result.valid && errors.length === 0, errors }));
      });
      return;
    }

    if (method === "POST" && !sub) {
      if (denyIfMutationBoundaryFails(req, res)) return;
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

        const feasibility = validatePlanCapabilityFeasibility(parsed.plan, policyDecision);
        if (!feasibility.feasible) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            error: "capability_infeasible",
            details: feasibility.errors,
            violations: feasibility.violations,
          }));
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

    // PA-9: refuse unsupported hidden write routes before any other handling.
    if (denyIfUnsupportedSurface(res, method, pathname)) return;

    if (pathname === "/api/operator-session") {
      const selectDetail = () => ({ name: detailProject.name, ctx: detailProject, auditLogPath: AUDIT_LOG_PATH });
      if (operatorSessionApi.handle(req, res, method, selectDetail)) return;
    }

    // ── GET / → serve dashboard.html ──
    if (method === "GET" && pathname === "/") {
      serveHtml(req, res);
      return;
    }

    // ── GET /api/capabilities → frozen demo capability profile ──
    if (method === "GET" && pathname === "/api/capabilities") {
      if (denyIfCrossOrigin(req, res)) return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ capabilities: engine.capabilityReport() }));
      return;
    }

    // ── GET /events → SSE stream ──
    if (method === "GET" && pathname === "/events") {
      if (denyIfCrossOrigin(req, res)) return;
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
              invocationIndex: invocationIndexForLog(engine, AUDIT_LOG_PATH),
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
        res.write(formatSseMessage({ type: "snapshot", state: { ...state, governance: currentGovernance() } }, undefined));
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
      if (denyIfCrossOrigin(req, res)) return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ...state, governance: currentGovernance() }, null, 2));
      return;
    }

    // ── GET /api/execution/:id/governance → read-only G3 control projection ──
    const governanceMatch = pathname.match(/^\/api\/execution\/([^/]+)\/governance$/);
    if (method === "GET" && governanceMatch) {
      if (denyIfCrossOrigin(req, res)) return;
      const requested = decodePathSegment(governanceMatch[1]);
      if (!isValidDashboardExecutionId(requested) || requested !== executionId) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "execution_not_found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ governance: currentGovernance() }));
      return;
    }

    // ── GET /api/execution/:id/spec, POST /api/execution/:id/(spec-reply|spec-confirm) ──
    const specRouteMatch = pathname.match(/^\/api\/execution\/([^/]+)\/(spec|spec-reply|spec-confirm)$/);
    if (specRouteMatch && (specRouteMatch[2] === "spec" ? method === "GET" : method === "POST")) {
      let requested;
      try { requested = decodeURIComponent(specRouteMatch[1]); }
      catch { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "invalid_execution_id" })); return; }
      if (requested !== executionId) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "execution_not_found" }));
        return;
      }
      const selectDetail = () => ({ name: detailProject.name, ctx: detailProject, auditLogPath: AUDIT_LOG_PATH });
      if (specRouteMatch[2] === "spec") specReplyApi.handleGetSpec(req, res, requested, selectDetail);
      else if (specRouteMatch[2] === "spec-confirm") specReplyApi.handleSpecConfirm(req, res, requested, selectDetail);
      else specReplyApi.handleSpecReply(req, res, requested, selectDetail);
      return;
    }

    const humanRoute = pathname.match(/^\/api\/execution\/([^/]+)\/(feedback|owner-signoff)$/);
    if (method === "POST" && humanRoute) {
      let requested;
      try { requested = decodeURIComponent(humanRoute[1]); }
      catch { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "invalid_execution_id" })); return; }
      if (requested !== executionId) { res.writeHead(404); res.end(); return; }
      handleHumanGovernance(engine, operatorBindingStore, req, res, requested, humanRoute[2], () => ({ name: detailProject.name, ctx: detailProject, auditLogPath: AUDIT_LOG_PATH }));
      return;
    }

    // ── G7-A: POST /api/execution/:id/acceptance ──
    // The route carries only evaluator intent plus the exact reviewed-target
    // assertion. The domain writer derives and verifies all authoritative
    // acceptance fields before appending anything.
    const acceptanceRouteMatch = pathname.match(/^\/api\/execution\/([^/]+)\/acceptance$/);
    if (method === "POST" && acceptanceRouteMatch) {
      let requested;
      try {
        requested = decodeURIComponent(acceptanceRouteMatch[1]);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_execution_id" }));
        return;
      }
      if (requested !== executionId) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "execution_not_found" }));
        return;
      }
      acceptanceApi.handleRecordAcceptance(req, res, requested, () => ({
        name: detailProject.name,
        ctx: detailProject,
        auditLogPath: AUDIT_LOG_PATH,
      }));
      return;
    }

    // ── v4.6: GET /api/execution/:id/checkpoints, POST /api/execution/:id/resume ──
    const execApiMatch = pathname.match(/^\/api\/execution\/([^/]+)\/(checkpoints|resume)$/);
    if (execApiMatch) {
      handleExecutionCheckpointApi(req, res, method, execApiMatch[1], execApiMatch[2]);
      return;
    }

    // ── GET /api/execution/:id/plan → the run-scoped canonical plan ──
    // Declared before the generic /api/execution/:id route below, which would
    // otherwise consume "<id>/plan" as an execution id.
    if (method === "GET" && /^\/api\/execution\/[^/]+\/plan$/.test(pathname)) {
      if (dispatchRunApi(runApi, req, res, method, pathname, parsedUrl)) return;
    }

    // ── v4.9: GET /api/plan (POST routes disabled by PA-9, refused above) ──
    const planApiMatch = pathname.match(/^\/api\/plan(?:\/(validate))?$/);
    if (planApiMatch) {
      handlePlanApi(req, res, method, planApiMatch[1]);
      return;
    }

    // ── Dashboard Productization PR 2: provider settings (GET only; PUT and
    // probe are disabled by PA-9 and refused above) ──
    if (dispatchProviderSettingsApi(settingsApi, req, res, method, pathname, parsedUrl)) return;

    // ── Dashboard Productization PR 3: graph API (GET only; writes are
    // disabled by PA-9 and refused above) ──
    if (dispatchGraphApi(graphApi, req, res, method, pathname, parsedUrl)) return;

    // ── POST /api/runs → New run is a canvas-mode surface; a detail-mode
    // server is bound to one execution and cannot open another ──
    if (method === "POST" && pathname === "/api/runs") {
      if (denyIfMutationBoundaryFails(req, res)) return;
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "run_creation_requires_canvas_mode" }));
      return;
    }

    // ── Phase 4 (v0.4.1): /api/run... run-lifecycle endpoints ──
    if (dispatchRunApi(runApi, req, res, method, pathname, parsedUrl)) return;

    // ── GET /healthz → health check ──
    if (method === "GET" && pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, mode: "detail", phase: state.phase, clients: clients.size }));
      return;
    }

    // ── CS-07: POST /challenge → issue one-time approval challenge ──
    if (method === "POST" && pathname === "/challenge") {
      if (denyIfMutationBoundaryFails(req, res)) return;
      readBodyCapped(req, res, (body) => {
        let parsed;
        try { parsed = JSON.parse(body); } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_json" }));
          return;
        }
        const { action } = parsed;
        const expectedBinding = parseExpectedBinding(parsed.expectedBinding);
        if (expectedBinding === null) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_expected_binding" }));
          return;
        }
        if (action !== "go" && action !== "abort") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_action", allowed: ["go", "abort"] }));
          return;
        }
        // ADR-007 G1: the challenge captures the binding the core primitive admits.
        const admission = checkPlanApprovalAdmission(PLAN_APPROVAL_STORES, executionId, expectedBinding);
        if (!admission.ok) {
          sendPlanApprovalDenial(res, admission, { phase: state.phase }, safeAttributionProjection);
          return;
        }
        let challenge;
        try {
          challenge = issueApprovalChallenge(
            executionId, admission.binding.planHash, admission.binding.decisionId, action, PROJECT_NAME
          );
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "challenge_issuance_failed", message: err?.message ?? String(err) }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ challengeId: challenge.challengeId }));
      });
      return;
    }

    // ── POST /approve → record approval (CS-07 challenge; ADR-007 G1 core primitive) ──
    if (method === "POST" && pathname === "/approve") {
      if (denyIfMutationBoundaryFails(req, res)) return;
      readBodyCapped(req, res, (body) => {
        let parsed;
        try {
          parsed = JSON.parse(body);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_json" }));
          return;
        }

        const { executionId: reqExecId, decision, challengeId } = parsed;
        const expectedBinding = parseExpectedBinding(parsed.expectedBinding);
        if (expectedBinding === null) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_expected_binding" }));
          return;
        }
        const confirmedGated = parseConfirmedGatedTaskIds(parsed.confirmedGatedTaskIds);
        if (!confirmedGated.ok) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_gated_task_confirmation" }));
          return;
        }

        // Validate executionId: must match the execution this dashboard instance owns.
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

        // Gate liveness + finality come from the core primitive, not the projection.
        const gate = assessPlanApprovalGate(PLAN_APPROVAL_STORES, executionId);
        if (!gate.ok) {
          sendPlanApprovalDenial(res, gate, { phase: state.phase }, safeAttributionProjection);
          return;
        }

        // CS-07: require a valid challenge token.
        if (!isValidChallengeId(challengeId)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "missing_challenge", hint: "obtain a challengeId via POST /challenge first" }));
          return;
        }

        const challenge = loadChallenge(challengeId);
        if (!challenge) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "challenge_not_found" }));
          return;
        }

        if (challenge.sessionFingerprint !== SESSION_FINGERPRINT) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "challenge_session_mismatch" }));
          return;
        }

        if (challenge.action !== decision) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "challenge_action_mismatch" }));
          return;
        }

        if (challenge.execId !== executionId) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "challenge_exec_mismatch" }));
          return;
        }

        if (expectedBinding !== undefined && !sameApprovalBinding(expectedBinding, challenge)) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "challenge_stale" }));
          return;
        }

        if (Date.now() - new Date(challenge.issuedAt).getTime() > CHALLENGE_TTL_MS) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "challenge_expired" }));
          return;
        }

        if (isChallengeUsed(challengeId)) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "challenge_already_used" }));
          return;
        }

        const challengeBinding = { planHash: challenge.planHash, decisionId: challenge.decisionId };
        const binding = checkPlanApprovalAdmission(PLAN_APPROVAL_STORES, executionId, challengeBinding);
        if (!binding.ok) {
          sendPlanApprovalDenial(res, binding, {}, safeAttributionProjection);
          return;
        }
        // PA-2: check the gated-task confirmation BEFORE the one-time challenge
        // is consumed, so a refused confirmation changes nothing.
        if (decision === "go") {
          const gatedCheck = checkPlanApprovalGatedConfirmation(
            PLAN_APPROVAL_STORES, executionId, challengeBinding, confirmedGated.ids,
          );
          if (!gatedCheck.ok) {
            sendPlanApprovalDenial(res, gatedCheck, {}, safeAttributionProjection);
            return;
          }
        }

        markChallengeUsed(challengeId);

        let result;
        try {
          result = recordPlanApproval(PLAN_APPROVAL_STORES, {
            executionId, decision, source: "dashboard", expectedBinding: challengeBinding,
            decidedBy: dashboardAttribution(dashboardAuthenticationMethod(req)),
            ...(confirmedGated.ids !== undefined ? { confirmedGatedTaskIds: confirmedGated.ids } : {}),
          });
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "write_failed", message: err?.message ?? String(err) }));
          return;
        }

        if (result.kind === "denied") {
          sendPlanApprovalDenial(res, result.denial, { phase: state.phase }, safeAttributionProjection);
          return;
        }
        const browserApproval = browserApprovalRecord(result.record, safeAttributionProjection);

        // R2 P1-A: same runtime hand-back as canvas mode and `aegis await-approval`.
        // An execution with no RunRecord (CLI or fixture driven) reports
        // `no_run_for_execution` — it does not claim a resume that did not occur.
        runApi.resumePlanGate(undefined, executionId).then((resume) => {
          approval = browserApproval;
          rebuildState();
          broadcastRaw({ type: "approval", approval: browserApproval });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            accepted: true, decision: result.record.decision,
            source: result.record.source, runtime: resume,
          }));
        }).catch((err) => {
          approval = browserApproval;
          rebuildState();
          broadcastRaw({ type: "approval", approval: browserApproval });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            accepted: true, decision: result.record.decision, source: result.record.source,
            runtime: { resumed: false, reason: "resume_threw", message: err?.message ?? String(err) },
          }));
        });
      });
      return;
    }

    // ── GET /api/node/:id/output → per-node output SSE stream (v4.5) ──
    if (method === "GET" && pathname.startsWith("/api/node/") && pathname.endsWith("/output")) {
      if (denyIfCrossOrigin(req, res)) return;
      const nodeId = decodePathSegment(pathname.slice("/api/node/".length, -"/output".length));
      if (nodeId === null) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_node_id" }));
        return;
      }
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

    // ADR-007 G0: there is no node pause/resume route. The former v4.5 control
    // appended NODE_PAUSED/NODE_RESUMED that no runtime path consumed, so it
    // claimed a pause that never happened. It falls through to 404.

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
    validatePlanCapabilityFeasibility,
    resolveProject,
    validateProjectName,
    isLegacyLayout,
    getAegisRoot,
    assessPlanApprovalGate,
    checkPlanApprovalAdmission,
    checkPlanApprovalGatedConfirmation,
    resolvePlanApprovalBinding,
    recordPlanApproval,
    projectGovernanceView,
    dashboardAttribution,
    safeAttributionProjection,
  } = engine;
  const POLICY_CONFIG_PATH = process.env.AEGIS_POLICY_CONFIG ?? ".aegis/policy.json";
  const PATTERN_STORE_PATH = process.env.AEGIS_PATTERN_STORE ?? ".aegis/patterns.jsonl";
  const runApi = createRunApi(engine);
  const operatorBindingStore = createOperatorBindingStore(engine);
  const operatorSessionApi = createOperatorSessionApi(operatorBindingStore);
  const acceptanceApi = createAcceptanceApi(engine, operatorBindingStore);
  const specReplyApi = createSpecReplyApi(engine, runApi);
  const settingsApi = createProviderSettingsApi(engine);
  const graphApi = createGraphApi(engine);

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
  // v4.5: per-node output subscribers, keyed by `${execId}\0${nodeId}`.
  /** @type {Map<string, Set<http.ServerResponse>>} */
  const nodeOutputClients = new Map();

  const outKey = (execId, nodeId) => `${execId}\0${nodeId}`;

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

  /** Display-only phase for a denial body. Never an authority input (ADR-007 R2). */
  function displayPhase(selection, execId, execEvents) {
    const ds = selection.active
      ? detailState.get(execId) ?? buildDashboardState(execEvents, { executionId: execId })
      : buildDashboardState(execEvents, { executionId: execId });
    return ds ? ds.phase : "unknown";
  }

  function broadcastNodeOutput(execId, nodeId, msg) {
    const set = nodeOutputClients.get(outKey(execId, nodeId));
    if (!set || set.size === 0) return;
    const frame = formatSseMessage(msg, undefined);
    for (const client of set) {
      try { client.write(frame); } catch { set.delete(client); }
    }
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

  // --no-open signals headless/programmatic driving (no browser will ever
  // connect), so the caller owns lifecycle in that mode: never arm the timer.
  // --stay-open suppresses idle shutdown so the process lives until explicit
  // termination regardless of whether any browser client is connected.
  function checkBrowserIdle() {
    if (noOpen) return;
    if (stayOpen) return;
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

  /**
   * Do two paths name the same audit log?
   *
   * `path.resolve` is lexical, so it calls one file two different things
   * whenever a symlinked ancestor is involved — `/var/...` vs `/private/var/...`
   * on macOS, and any deployment whose root is reached through a link. That
   * answer decides `selection.active`, and an inactive selection is never added
   * to `detailClients`: the browser gets its opening snapshot and then never
   * another frame, while the header still says "Live". Comparing the real paths
   * when both exist makes identity a property of the file rather than of the
   * spelling. `path.resolve` remains the answer when a path does not exist yet.
   */
  function samePath(a, b) {
    const canonical = (p) => {
      const resolved = path.resolve(p);
      try { return fs.realpathSync(resolved); } catch { return resolved; }
    };
    return canonical(a) === canonical(b);
  }

  /**
   * The project a request is acting on.
   *
   * R2 P1-B: this now also carries `approvalsDir` / `decisionsDir`, because the
   * governance MUTATION surfaces (challenge, approve) must resolve their
   * objects from the request's project — not from the process's startup
   * configuration. Read surfaces already resolved per-request; mutation did
   * not, which is why selecting Beta in the UI produced Beta reads and Alpha
   * writes.
   *
   * When the request names the project this server was started on (`active`),
   * the startup directories are kept, so an explicitly configured deployment
   * (AEGIS_APPROVALS_DIR / AEGIS_DECISIONS_DIR) keeps working exactly as
   * before. `aegis dashboard` sets those from the startup project's own
   * context, so the two agree in the shipped product.
   */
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
      const ctx = resolveProject({});
      return {
        name: PROJECT_NAME,
        ctx,
        auditLogPath: AUDIT_LOG_PATH,
        approvalsDir: APPROVALS_DIR,
        decisionsDir: DECISIONS_DIR,
        canonicalRoot: ctx.projectIdentity.canonicalRoot,
        projectParam: undefined,
        active: true,
      };
    }
    const legacyDefault = projectName === "default" && isLegacyLayout(getAegisRoot());
    const ctx = legacyDefault ? resolveProject({}) : resolveProject({ project: projectName });
    const active = samePath(ctx.auditLogPath, AUDIT_LOG_PATH);
    return {
      name: ctx.name,
      ctx,
      auditLogPath: active ? AUDIT_LOG_PATH : ctx.auditLogPath,
      approvalsDir: active ? APPROVALS_DIR : ctx.approvalsDir,
      decisionsDir: active ? DECISIONS_DIR : ctx.decisionsDir,
      canonicalRoot: ctx.projectIdentity.canonicalRoot,
      projectParam: legacyDefault ? undefined : projectName,
      active,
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
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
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
        const nextDetail = buildDashboardState(executionsMap.get(execId), { executionId: execId, invocationIndex: invocationIndexForLog(engine, AUDIT_LOG_PATH) });
        detailState.set(execId, nextDetail);
        // `shutdown` is DETAIL mode's "this server is going away after the
        // linger" notice. Canvas mode serves every execution and never shuts
        // down when one of them completes, so forwarding it told an open page
        // it had gone Offline at the exact moment the run reached its terminal
        // state — a false claim about a stream that is still attached and
        // still delivering. Canvas mode reports the run's state and says
        // nothing about a shutdown that is not happening.
        const msgs = toSseMessages(event, prevDetail, nextDetail).filter((m) => m.type !== "shutdown");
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
        detailState.set(execId, buildDashboardState(executionsMap.get(execId), { executionId: execId, invocationIndex: invocationIndexForLog(engine, AUDIT_LOG_PATH) }));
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
        // WP-2 D1: the same project cost figures /api/canvas returns. The
        // client replaces its aggregates with this object, so omitting a
        // field here would erase it (a recorded subtotal became "$0.00").
        state: {
          totalTokens: canvas.totalTokens,
          totalCost: canvas.totalCost,
          recordedCost: canvas.recordedCost,
          recordedTokens: canvas.recordedTokens,
          knownTotalCost: canvas.knownTotalCost,
          costSemantics: canvas.costSemantics,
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
  // there is no implicit execution id).
  function handleExecutionCheckpointApi(req, res, method, id, sub) {
    if (method === "POST") {
      if (denyIfMutationBoundaryFails(req, res)) return;
    } else {
      if (denyIfCrossOrigin(req, res)) return;
    }
    const execId = decodePathSegment(id);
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
      readBodyCapped(req, res, (body) => {
        if (!engine.isCapabilityEnabled("executionResume")) {
          sendCapabilityDisabled(res, "executionResume", "dashboard execution resume");
          return;
        }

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

    // PA-9: refuse unsupported hidden write routes before any other handling.
    if (denyIfUnsupportedSurface(res, method, pathname)) return;

    if (pathname === "/api/operator-session") {
      const selectCanvas = () => resolveCanvasProject(parsedUrl, res);
      if (operatorSessionApi.handle(req, res, method, selectCanvas)) return;
    }

    // ── GET / → serve dashboard.html ──
    if (method === "GET" && pathname === "/") {
      serveHtml(req, res);
      return;
    }

    // ── GET /api/capabilities → frozen demo capability profile ──
    if (method === "GET" && pathname === "/api/capabilities") {
      if (denyIfCrossOrigin(req, res)) return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ capabilities: engine.capabilityReport() }));
      return;
    }

    // ── GET /api/canvas → CanvasState JSON ──
    if (method === "GET" && pathname === "/api/canvas") {
      if (denyIfCrossOrigin(req, res)) return;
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
      if (denyIfCrossOrigin(req, res)) return;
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

    // ── POST /api/plan/validate — unreachable: disabled by PA-9 (410 above) ──
    if (method === "POST" && pathname === "/api/plan/validate") {
      if (denyIfMutationBoundaryFails(req, res)) return;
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

        if (containsMoaStrategy(plan) && !engine.isCapabilityEnabled("moa")) {
          sendCapabilityDisabled(res, "moa", "dashboard plan validation");
          return;
        }

        const result = validateDAG(plan);
        const errors = [...result.errors];
        if (result.valid) {
          try {
            const patternStore = new PatternStore(PATTERN_STORE_PATH);
            const policyDecision = evaluatePolicy(plan, patternStore, POLICY_CONFIG_PATH);
            const feasibility = validatePlanCapabilityFeasibility(plan, policyDecision);
            errors.push(...feasibility.errors);
          } catch (err) {
            errors.push(`capability feasibility evaluation failed: ${err?.message ?? String(err)}`);
          }
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ valid: result.valid && errors.length === 0, errors }));
      });
      return;
    }

    // ── POST /api/plan — unreachable: disabled by PA-9 (410 above) ──
    if (method === "POST" && pathname === "/api/plan") {
      if (denyIfMutationBoundaryFails(req, res)) return;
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

        if (containsMoaStrategy(plan) && !engine.isCapabilityEnabled("moa")) {
          sendCapabilityDisabled(res, "moa", "dashboard plan save");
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
          // WP-3: lock on any unsettled run (waiting, not started, unknown and
          // cancelling included), not only one the projection calls running.
          if (summary.status !== "completed" && summary.status !== "aborted" && summary.status !== "failed") {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "execution in progress" }));
            return;
          }
        }

        // Evaluate policy and feasibility before persistence. An infeasible
        // plan must not become the dashboard's current executable plan.
        let policyDecision;
        try {
          const patternStore = new PatternStore(PATTERN_STORE_PATH);
          policyDecision = evaluatePolicy(plan, patternStore, POLICY_CONFIG_PATH);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "policy_evaluation_failed", message: err?.message ?? String(err) }));
          return;
        }

        const feasibility = validatePlanCapabilityFeasibility(plan, policyDecision);
        if (!feasibility.feasible) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            error: "capability_infeasible",
            details: feasibility.errors,
            violations: feasibility.violations,
          }));
          return;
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

    // ── GET /api/execution/:id/plan → the run-scoped canonical plan ──
    // Declared before the generic /api/execution/:id route below, which would
    // otherwise consume "<id>/plan" as an execution id.
    if (method === "GET" && /^\/api\/execution\/[^/]+\/plan$/.test(pathname)) {
      if (dispatchRunApi(runApi, req, res, method, pathname, parsedUrl)) return;
    }

    // ── GET /api/execution/:id/governance → read-only G3 control projection ──
    // This must precede the generic execution route below, which otherwise
    // treats the suffix as part of the execution id.
    const governanceRouteMatch = pathname.match(/^\/api\/execution\/([^/]+)\/governance$/);
    if (method === "GET" && governanceRouteMatch) {
      if (denyIfCrossOrigin(req, res)) return;
      const execId = decodePathSegment(governanceRouteMatch[1]);
      if (!isValidDashboardExecutionId(execId)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_execution_id" }));
        return;
      }
      const selection = resolveCanvasProject(parsedUrl, res);
      if (!selection) return;
      const group = executionEventsForProject(selection, execId);
      if (group.length === 0) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "execution_not_found", executionId: execId, project: selection.name }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ governance: projectGovernanceView(selection.ctx, execId) }));
      return;
    }

    // ── GET /api/execution/:id/spec, POST /api/execution/:id/(spec-reply|spec-confirm) ──
    const specRouteMatch = pathname.match(/^\/api\/execution\/([^/]+)\/(spec|spec-reply|spec-confirm)$/);
    if (specRouteMatch && (specRouteMatch[2] === "spec" ? method === "GET" : method === "POST")) {
      let requested;
      try { requested = decodeURIComponent(specRouteMatch[1]); }
      catch { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "invalid_execution_id" })); return; }
      const selectCanvas = () => resolveCanvasProject(parsedUrl, res);
      if (specRouteMatch[2] === "spec") specReplyApi.handleGetSpec(req, res, requested, selectCanvas);
      else if (specRouteMatch[2] === "spec-confirm") specReplyApi.handleSpecConfirm(req, res, requested, selectCanvas);
      else specReplyApi.handleSpecReply(req, res, requested, selectCanvas);
      return;
    }

    const humanRoute = pathname.match(/^\/api\/execution\/([^/]+)\/(feedback|owner-signoff)$/);
    if (method === "POST" && humanRoute) {
      let requested;
      try { requested = decodeURIComponent(humanRoute[1]); }
      catch { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "invalid_execution_id" })); return; }

      handleHumanGovernance(engine, operatorBindingStore, req, res, requested, humanRoute[2], () => resolveCanvasProject(parsedUrl, res));
      return;
    }

    // ── G7-A: POST /api/execution/:id/acceptance ──
    const acceptanceRouteMatch = pathname.match(/^\/api\/execution\/([^/]+)\/acceptance$/);
    if (method === "POST" && acceptanceRouteMatch) {
      let requested;
      try {
        requested = decodeURIComponent(acceptanceRouteMatch[1]);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_execution_id" }));
        return;
      }
      acceptanceApi.handleRecordAcceptance(req, res, requested, () => {
        const selection = resolveCanvasProject(parsedUrl, res);
        if (!selection) return null;
        return selection;
      });
      return;
    }

    // ── GET /api/execution/:id → DashboardState JSON for one execution ──
    if (method === "GET" && pathname.startsWith("/api/execution/")) {
      if (denyIfCrossOrigin(req, res)) return;
      const id = decodePathSegment(pathname.slice("/api/execution/".length));
      if (id === null) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_execution_id" }));
        return;
      }
      const selection = resolveCanvasProject(parsedUrl, res);
      if (!selection) return;
      const group = executionEventsForProject(selection, id);
      if (group.length === 0) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "execution_not_found", executionId: id, project: selection.name }));
        return;
      }
      const ds = buildDashboardState(group, { executionId: id, invocationIndex: invocationIndexForLog(engine, selection.auditLogPath ?? AUDIT_LOG_PATH) });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ project: selection.name, ...ds, governance: projectGovernanceView(selection.ctx, id) }, null, 2));
      return;
    }

    // ── GET /events[?exec=<id>] → canvas or detail SSE channel ──
    if (method === "GET" && pathname === "/events") {
      if (denyIfCrossOrigin(req, res)) return;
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
          ? detailState.get(execParam) ?? buildDashboardState(group, { executionId: execParam, invocationIndex: invocationIndexForLog(engine, AUDIT_LOG_PATH) })
          : buildDashboardState(group, { executionId: execParam, invocationIndex: invocationIndexForLog(engine, selection.auditLogPath ?? AUDIT_LOG_PATH) });
        let set;
        if (selection.active) {
          set = detailClients.get(execParam);
          if (!set) {
            set = new Set();
            detailClients.set(execParam, set);
          }
          set.add(res);
        }
        const onClose = () => {
          if (set) set.delete(res);
          checkBrowserIdle();
        };
        req.on("close", onClose);
        res.on("close", onClose);

        res.write(formatSseMessage({
          type: "snapshot",
          project: selection.name,
          state: { ...ds, governance: projectGovernanceView(selection.ctx, execParam) },
        }, undefined));
        for (const event of group) {
          res.write(formatSseMessage({ type: "event", project: selection.name, event }, event.seq));
        }
        checkBrowserIdle();
      } else {
        // Canvas channel, project-wide.
        const canvas = selection.active
          ? buildCanvas()
          : buildCanvasState(new AuditLog(selection.auditLogPath).read(), selection.name);
        if (selection.active) canvasClients.add(res);
        const onClose = () => {
          canvasClients.delete(res);
          checkBrowserIdle();
        };
        req.on("close", onClose);
        res.on("close", onClose);

        res.write(formatSseMessage({ type: "canvas-snapshot", project: canvas.projectName, state: canvas }, undefined));
        checkBrowserIdle();
      }
      return;
    }

    // ── Dashboard Productization PR 2: provider settings (GET only; PUT and
    // probe are disabled by PA-9 and refused above) ──
    if (dispatchProviderSettingsApi(settingsApi, req, res, method, pathname, parsedUrl)) return;

    // ── Dashboard Productization PR 3: graph API (GET only; writes are
    // disabled by PA-9 and refused above) ──
    if (dispatchGraphApi(graphApi, req, res, method, pathname, parsedUrl)) return;

    // ── POST /api/runs → Dashboard New run { goal, submission_id } ──
    if (method === "POST" && pathname === "/api/runs") {
      runApi.handleDashboardCreateRun(req, res, () => resolveCanvasProject(parsedUrl, res));
      return;
    }

    // ── Phase 4 (v0.4.1): /api/run... run-lifecycle endpoints ──
    if (dispatchRunApi(runApi, req, res, method, pathname, parsedUrl)) return;

    // ── GET /healthz → health check ──
    if (method === "GET" && pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, mode: "canvas", executions: executionsMap.size, clients: totalClientCount() }));
      return;
    }

    // ── CS-07: POST /api/execution/:id/challenge → issue one-time approval challenge ──
    const challengeRouteMatch = pathname.match(/^\/api\/execution\/([^/]+)\/challenge$/);
    if (method === "POST" && challengeRouteMatch) {
      if (denyIfMutationBoundaryFails(req, res)) return;
      const execId = challengeRouteMatch[1];
      if (!isValidDashboardExecutionId(execId)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_execution_id" }));
        return;
      }
      // R2 P1-B: resolve the execution in the project the operator is VIEWING.
      // `executionsMap` only ever holds the startup project's executions, so it
      // answered 404 for every other project the UI can select.
      const chSel = resolveCanvasProject(parsedUrl, res);
      if (!chSel) return;
      const chExecEvents = executionEventsForProject(chSel, execId);
      if (chExecEvents.length === 0) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "execution_not_found", executionId: execId, project: chSel.name }));
        return;
      }
      // ADR-007 G1: gate liveness + finality come from the core primitive.
      const chStores = {
        approvalsDir: chSel.approvalsDir,
        decisionsDir: chSel.decisionsDir,
        auditLogPath: chSel.auditLogPath,
        canonicalRoot: chSel.canonicalRoot,
        projectContext: chSel.ctx,
      };
      const chGate = assessPlanApprovalGate(chStores, execId);
      if (!chGate.ok) {
        sendPlanApprovalDenial(res, chGate, { phase: displayPhase(chSel, execId, chExecEvents) }, safeAttributionProjection);
        return;
      }
      readBodyCapped(req, res, (body) => {
        let parsed;
        try { parsed = JSON.parse(body); } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_json" }));
          return;
        }
        const { action } = parsed;
        const expectedBinding = parseExpectedBinding(parsed.expectedBinding);
        if (expectedBinding === null) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_expected_binding" }));
          return;
        }
        if (action !== "go" && action !== "abort") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_action", allowed: ["go", "abort"] }));
          return;
        }
        const chBinding = checkPlanApprovalAdmission(chStores, execId, expectedBinding);
        if (!chBinding.ok) {
          sendPlanApprovalDenial(res, chBinding, { executionId: execId, project: chSel.name }, safeAttributionProjection);
          return;
        }
        let challenge;
        try {
          challenge = issueApprovalChallenge(
            execId, chBinding.binding.planHash, chBinding.binding.decisionId, action, chSel.name
          );
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "challenge_issuance_failed", message: err?.message ?? String(err) }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ challengeId: challenge.challengeId }));
      });
      return;
    }

    // ── POST /approve → write approval for a given executionId (CS-07: requires challenge) ──
    if (method === "POST" && pathname === "/approve") {
      if (denyIfMutationBoundaryFails(req, res)) return;
      readBodyCapped(req, res, (body) => {
        let parsed;
        try {
          parsed = JSON.parse(body);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_json" }));
          return;
        }

        const { executionId: reqExecId, decision, challengeId } = parsed;
        const expectedBinding = parseExpectedBinding(parsed.expectedBinding);
        if (expectedBinding === null) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_expected_binding" }));
          return;
        }
        const confirmedGated = parseConfirmedGatedTaskIds(parsed.confirmedGatedTaskIds);
        if (!confirmedGated.ok) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_gated_task_confirmation" }));
          return;
        }

        if (typeof reqExecId !== "string" || reqExecId.length === 0) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "missing_execution_id" }));
          return;
        }

        if (!isValidDashboardExecutionId(reqExecId)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_execution_id" }));
          return;
        }

        // R2 P1-B: the approval acts on the project the operator is VIEWING.
        const apSel = resolveCanvasProject(parsedUrl, res);
        if (!apSel) return;

        // CS-07: execution must exist — in that project.
        const execEvents = executionEventsForProject(apSel, reqExecId);
        if (execEvents.length === 0) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "execution_not_found", executionId: reqExecId, project: apSel.name }));
          return;
        }

        // ADR-007 G1: gate liveness + finality come from the core primitive.
        const apStores = {
          approvalsDir: apSel.approvalsDir,
          decisionsDir: apSel.decisionsDir,
          auditLogPath: apSel.auditLogPath,
          canonicalRoot: apSel.canonicalRoot,
          projectContext: apSel.ctx,
        };
        const apGate = assessPlanApprovalGate(apStores, reqExecId);
        if (!apGate.ok) {
          sendPlanApprovalDenial(res, apGate, { phase: displayPhase(apSel, reqExecId, execEvents) }, safeAttributionProjection);
          return;
        }

        if (decision !== "go" && decision !== "abort") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_decision", allowed: ["go", "abort"] }));
          return;
        }

        // CS-07: require a valid challenge token.
        if (!isValidChallengeId(challengeId)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "missing_challenge", hint: "obtain a challengeId via POST /api/execution/:id/challenge first" }));
          return;
        }

        const challenge = loadChallenge(challengeId);
        if (!challenge) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "challenge_not_found" }));
          return;
        }

        if (challenge.sessionFingerprint !== SESSION_FINGERPRINT) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "challenge_session_mismatch" }));
          return;
        }

        if (challenge.action !== decision) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "challenge_action_mismatch" }));
          return;
        }

        if (challenge.execId !== reqExecId) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "challenge_exec_mismatch" }));
          return;
        }

        if (expectedBinding !== undefined && !sameApprovalBinding(expectedBinding, challenge)) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "challenge_stale" }));
          return;
        }

        // R2 P1-B: an execution id is unique within a project, not across them.
        // A challenge issued while viewing one project may never be redeemed
        // against another, even when both carry the same execution id.
        if ((challenge.project ?? PROJECT_NAME) !== apSel.name) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "challenge_project_mismatch" }));
          return;
        }

        if (Date.now() - new Date(challenge.issuedAt).getTime() > CHALLENGE_TTL_MS) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "challenge_expired" }));
          return;
        }

        if (isChallengeUsed(challengeId)) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "challenge_already_used" }));
          return;
        }

        const challengeBinding = { planHash: challenge.planHash, decisionId: challenge.decisionId };
        const apBinding = checkPlanApprovalAdmission(apStores, reqExecId, challengeBinding);
        if (!apBinding.ok) {
          sendPlanApprovalDenial(res, apBinding, { executionId: reqExecId, project: apSel.name }, safeAttributionProjection);
          return;
        }
        // PA-2: check the gated-task confirmation BEFORE the one-time challenge
        // is consumed, so a refused confirmation changes nothing.
        if (decision === "go") {
          const gatedCheck = checkPlanApprovalGatedConfirmation(
            apStores, reqExecId, challengeBinding, confirmedGated.ids,
          );
          if (!gatedCheck.ok) {
            sendPlanApprovalDenial(res, gatedCheck, { executionId: reqExecId, project: apSel.name }, safeAttributionProjection);
            return;
          }
        }

        markChallengeUsed(challengeId);

        let result;
        try {
          result = recordPlanApproval(apStores, {
            executionId: reqExecId, decision, source: "dashboard", expectedBinding: challengeBinding,
            decidedBy: dashboardAttribution(dashboardAuthenticationMethod(req)),
            ...(confirmedGated.ids !== undefined ? { confirmedGatedTaskIds: confirmedGated.ids } : {}),
          });
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "write_failed", message: err?.message ?? String(err) }));
          return;
        }

        if (result.kind === "denied") {
          sendPlanApprovalDenial(res, result.denial, { project: apSel.name }, safeAttributionProjection);
          return;
        }
        const browserApproval = browserApprovalRecord(result.record, safeAttributionProjection);

        // R2 P1-A: writing the broker file is not resuming the runtime. Hand
        // the decision back to the orchestration runtime, which re-validates
        // the binding and emits the authoritative SCHEDULE_DECISION /
        // EXECUTION_STARTED. Both GO and DECLINE go through here.
        runApi.resumePlanGate(apSel.projectParam, reqExecId).then((resume) => {
          broadcastDetail(reqExecId, [{ type: "approval", approval: browserApproval }], undefined);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            accepted: true,
            decision: result.record.decision,
            source: result.record.source,
            project: apSel.name,
            runtime: resume,
          }));
        }).catch((err) => {
          broadcastDetail(reqExecId, [{ type: "approval", approval: browserApproval }], undefined);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            accepted: true,
            decision: result.record.decision,
            source: result.record.source,
            project: apSel.name,
            runtime: { resumed: false, reason: "resume_threw", message: err?.message ?? String(err) },
          }));
        });
      });
      return;
    }

    // ── GET /api/node/:id/output?exec=<id> → per-node output SSE (v4.5) ──
    if (method === "GET" && pathname.startsWith("/api/node/") && pathname.endsWith("/output")) {
      if (denyIfCrossOrigin(req, res)) return;
      const nodeId = decodePathSegment(pathname.slice("/api/node/".length, -"/output".length));
      if (nodeId === null) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_node_id" }));
        return;
      }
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

    // ADR-007 G0: there is no node pause/resume route. The former v4.5 control
    // appended NODE_PAUSED/NODE_RESUMED that no runtime path consumed, so it
    // claimed a pause that never happened. It falls through to 404.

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
