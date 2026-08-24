/**
 * `aegis serve` — OpenAI-compatible API server (ROADMAP v5.4, W2.1).
 *
 * A third THIN CALLER of OrchestrationRuntime (design rule R1: CLI, Dashboard,
 * and serve all drive the same runtime; this module never re-implements
 * spec→plan→execute→audit). One endpoint, Chat Completions shape:
 *
 *   POST /v1/chat/completions            — sync, streaming (SSE), or async
 *   GET  /aegis/v1/runs/:run_id          — poll route for async mode
 *
 * v1 scope decision (EXECUTION_PLAN W2.1): Chat Completions only; the
 * ROADMAP's "Responses endpoint compatibility" is deferred to a post-audit
 * sibling route.
 *
 * Runs execute IN-PROCESS (`processInfo.executorType: "in_process"`,
 * constraint 3 — serve never spawns `aegis run` children; the leaf-node
 * executors the runtime dispatches are not aegis processes). Every request
 * creates an independent RunRecord (R3 isolation), so concurrent requests
 * share no mutable serve-level run state; run state is always read back
 * through the store/log (constraint 4).
 */

import { createHash, randomBytes, timingSafeEqual } from "crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "http";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { AuditLog, newExecutionId } from "./audit-log.js";
import { computeCostSummary } from "./cost-summary.js";
import { loadVerifiedAuditSnapshot, resolveDeliverable } from "./deliverable-authority.js";
import { executionScopedOutputsDir } from "./output-paths.js";
import { scoreExecution } from "./quality-scorer.js";
import {
  getRunState,
  sanitizeFailureMessage,
  startRun,
  type OrchestrationRuntimeOptions,
  type RunState,
} from "./orchestration-runtime.js";
import { createRun, getRun, isValidRunId, patchRun, type RunConfig, type RunRecord } from "./run-store.js";
import type { ProjectContext } from "./project-context.js";
import type { DecomposerOptions } from "./decomposer.js";
import { capabilityReport } from "./capability-profile.js";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ServeOptions extends OrchestrationRuntimeOptions {
  /** Bearer token override; defaults to AEGIS_SERVE_TOKEN (presence-only). */
  token?: string;
  /** Test seam: streaming poll interval (default 500 ms per the plan). */
  streamPollMs?: number;
  /** Request deadline override; defaults to AEGIS_SERVE_TIMEOUT_MS or 300s. */
  timeoutMs?: number;
}

interface OpenAiError {
  error: { message: string; type: string; code: string };
}

// Terminal statuses — mirrors the runtime's private TERMINAL_STATUSES
// (src/orchestration-runtime.ts ~:119); re-declared because that helper is
// deliberately not exported.
const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const DEFAULT_SERVE_TIMEOUT_MS = 300_000;
const SERVE_TIMEOUT_CODE = "timeout";
const SERVE_TIMEOUT_MESSAGE = "request exceeded serve timeout";

/** Preset table (constraint 10 — deterministic; EXECUTION_PLAN W2.1 req 2). */
const MODEL_PRESETS: Record<string, RunConfig> = {
  "aegis": { autonomy: "guarded", strategy: "intelligent", skipSpec: true },
  "aegis-full": { autonomy: "full", strategy: "intelligent", skipSpec: true },
  "aegis-careful": { autonomy: "manual", strategy: "intelligent", skipSpec: true },
};

// ─── Origin / Host guard ──────────────────────────────────────────────────────
// Copied verbatim from bin/aegis-dashboard.js (crossOriginRejection + the
// loopback regexes) per the W2.1 plan decision: copying keeps the dashboard
// file out of this PR's audit surface. Only the rejection RESPONSE differs —
// serve answers in the OpenAI error envelope (E5).

const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;

/** Returns a rejection reason string when a request is cross-origin, else null. */
function crossOriginRejection(req: IncomingMessage): string | null {
  const host = req.headers["host"] ?? "";
  if (!LOOPBACK_HOST_RE.test(String(host))) return "invalid Host header";
  const origin = req.headers["origin"];
  // "null" is sent by sandboxed iframes and is never a safe loopback origin.
  if (origin && !LOOPBACK_ORIGIN_RE.test(String(origin))) return "cross-origin request";
  return null;
}

// ─── Body reading (cap copied from the dashboard's readBodyCapped / MAX_BODY) ─

const MAX_BODY = 1_048_576;

function readBodyCapped(req: IncomingMessage, res: ServerResponse, onBody: (body: string) => void): void {
  let body = "";
  let tooLarge = false;
  req.on("data", (chunk: Buffer) => {
    if (tooLarge) return;
    body += chunk;
    if (body.length > MAX_BODY) {
      tooLarge = true;
      sendError(res, 413, "invalid_request_error", "payload_too_large", `request body exceeds ${MAX_BODY} bytes`); // E4
      req.destroy();
    }
  });
  req.on("end", () => {
    if (tooLarge) return;
    onBody(body);
  });
}

// ─── Error envelope (E1–E9 table, EXECUTION_PLAN W2.1 req 3) ─────────────────

function sendError(res: ServerResponse, status: number, type: string, code: string, message: string): void {
  if (res.headersSent) return;
  const payload: OpenAiError = { error: { message, type, code } };
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

function resolveServeTimeoutMs(options: ServeOptions): number {
  const raw = options.timeoutMs ?? Number(process.env["AEGIS_SERVE_TIMEOUT_MS"]);
  if (Number.isFinite(raw) && raw > 0) return Math.trunc(raw);
  return DEFAULT_SERVE_TIMEOUT_MS;
}

function timeoutErrorPayload(): OpenAiError {
  return { error: { message: SERVE_TIMEOUT_MESSAGE, type: "server_error", code: SERVE_TIMEOUT_CODE } };
}

// ─── Auth (E6; constraint 8: presence-only, never logged/echoed) ─────────────

/**
 * Constant-time bearer comparison: sha256 both sides so the buffers always
 * have equal length (timingSafeEqual throws on length mismatch, and a naive
 * length check would itself leak length).
 */
function bearerMatches(header: string | undefined, token: string): boolean {
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const presented = header.slice("Bearer ".length);
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(token).digest();
  return timingSafeEqual(a, b);
}

// ─── Orchestration-token telemetry (async mode) ──────────────────────────────
// JUDGMENT CALL (documented for audit): the decompose-call token count is
// measured per request by the counting fetcher below. For ASYNC runs the
// poll route needs it later, in a different request. This map is EPHEMERAL
// TELEMETRY, not run state — run status/results still derive exclusively
// from the store/log (constraint 4). If the entry was evicted or the process
// restarted, the completion reports orchestration_tokens: 0 — and a restarted
// process could not have a live async run anyway (runs are in-process).
// FIFO-capped so an abusive client cannot grow it unboundedly.
const ORCH_TOKENS_CAP = 1000;

class OrchTokenTelemetry {
  private readonly map = new Map<string, number>();
  set(runId: string, tokens: number): void {
    if (this.map.size >= ORCH_TOKENS_CAP && !this.map.has(runId)) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(runId, tokens);
  }
  get(runId: string): number {
    return this.map.get(runId) ?? 0;
  }
}

/**
 * Wrap whichever fetcher the decomposer would otherwise use so the response's
 * `usage` tokens are counted without consuming the body twice: the facade
 * exposes exactly the members decomposeTask touches (ok, status, text, json)
 * and records usage inside json(). Works for both the real fetch Response and
 * minimal test-injected fetchers (which may lack clone()).
 */
function countingFetcher(base: typeof fetch, counter: { tokens: number }): typeof fetch {
  const wrapped = async (input: unknown, init?: unknown) => {
    const resp = await (base as (i: unknown, o?: unknown) => Promise<Response>)(input, init);
    const facade = {
      ok: resp.ok,
      status: resp.status,
      text: () => resp.text(),
      json: async () => {
        const data = (await resp.json()) as { usage?: { input_tokens?: number; output_tokens?: number } };
        if (data !== null && typeof data === "object" && data.usage) {
          counter.tokens += (data.usage.input_tokens ?? 0) + (data.usage.output_tokens ?? 0);
        }
        return data;
      },
    };
    return facade as unknown as Response;
  };
  return wrapped as typeof fetch;
}

// ─── Deliverable extraction ───────────────────────────────────────────────────

/**
 * The deliverable text for a terminal run (EXECUTION_PLAN W2.1 req 4).
 *
 * Authority comes from THIS execution's audit evidence, never from a filename
 * convention. Previously this joined `<outputsDir>/<nodeId>.txt` and served
 * whatever existed there — so a stale artifact from an earlier run, a file a
 * concurrent execution wrote to the same shared directory, or a planted object
 * was served as the run's deliverable (ADR-004 B2-006, which has no residual
 * component and must be corrected in full).
 *
 * A file now qualifies only when a NODE_COMPLETED event in this execution's
 * chain names it AND carries a matching digest, the path is physically
 * contained in the output root, and the bytes hash to exactly what was
 * recorded. The node is chosen from the plan graph, not from the filename.
 *
 * When nothing authenticates, the `output_preview` concatenation is used as an
 * explicitly-labelled, non-authoritative summary. That fallback reads only
 * from the audit chain — it never touches the filesystem — so it cannot
 * re-introduce filename inference.
 */
export function extractDeliverable(
  ctx: ProjectContext,
  state: RunState,
  log: AuditLog,
  executionId: string
): string {
  const verified = loadVerifiedAuditSnapshot(log, executionId);
  if (verified.status === "invalid") {
    process.stderr.write(`[aegis] serve: ${verified.reason}\n`);
    return `[aegis] no authoritative deliverable: ${verified.reason}`;
  }
  const resolution = resolveDeliverable({
    snapshot: verified.snapshot,
    outputRoot: executionScopedOutputsDir(ctx.outputsDir, executionId),
    preferredNodeTypes: ["deliver"],
    nodeTypeOf: (nodeId: string) => state.graph?.nodes.find((n) => n.id === nodeId)?.type ?? "",
  });

  if (resolution.status === "authoritative") return resolution.content;

  process.stderr.write(
    `[aegis] serve: no authoritative deliverable for execution ${executionId}: ` +
      `${resolution.reason}\n`
  );
  const previews = verified.snapshot.events
    .filter((e) => e.event === "NODE_COMPLETED" && typeof e["output_preview"] === "string")
    .map((e) => e["output_preview"] as string)
    .join("\n");
  return previews.length > 0
    ? `[aegis] non-authoritative output preview:\n${previews}`
    : "[aegis] no authoritative deliverable was produced";
}

// ─── Completion payload ───────────────────────────────────────────────────────

function buildCompletionPayload(
  ctx: ProjectContext,
  run: RunRecord,
  state: RunState,
  orchestrationTokens: number
): Record<string, unknown> {
  const executionId = run.executionId ?? "";
  const log = new AuditLog(ctx.auditLogPath);
  const events = log.read(executionId);
  const cost = computeCostSummary(events, executionId);
  const quality = scoreExecution(executionId, log);
  const content = extractDeliverable(ctx, state, log, executionId);
  const workTokens = cost.total_input_tokens + cost.total_output_tokens;
  return {
    id: `chatcmpl-${run.id}`,
    object: "chat.completion",
    created: Math.floor(Date.parse(run.createdAt) / 1000),
    model: modelForConfig(run.config),
    system_fingerprint: "aegis-skipspec",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
    usage: {
      prompt_tokens: cost.total_input_tokens,
      completion_tokens: cost.total_output_tokens,
      total_tokens: workTokens,
      aegis: {
        orchestration_tokens: orchestrationTokens,
        work_tokens: workTokens,
        cost_usd: cost.total_cost_usd,
        quality_score: quality.score,
        verification_state: quality.verificationState,
        reason_code: quality.reasonCode,
        execution_id: executionId,
      },
    },
  };
}

/** Reverse the preset table for payload echo (deterministic). */
function modelForConfig(config: RunConfig): string {
  for (const [model, preset] of Object.entries(MODEL_PRESETS)) {
    if (preset.autonomy === config.autonomy) return model;
  }
  return "aegis";
}

// ─── Request-body validation (E2/E3/E1) ──────────────────────────────────────

interface ParsedChatRequest {
  goal: string;
  preset: RunConfig;
  stream: boolean;
}

function parseChatRequest(body: string): { ok: true; req: ParsedChatRequest } | { ok: false; e: [number, string, string, string] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body || "");
  } catch {
    return { ok: false, e: [400, "invalid_request_error", "invalid_json", "request body is not valid JSON"] }; // E2
  }
  // Constraint 9's exact null-check: JSON.parse("null") returns null, which
  // passes a naive undefined-check and then throws on property access.
  if (typeof parsed !== "object" || parsed === null) {
    return { ok: false, e: [400, "invalid_request_error", "invalid_json", "request body must be a JSON object"] }; // E2
  }
  const obj = parsed as Record<string, unknown>;

  const model = obj["model"];
  const preset = typeof model === "string" ? MODEL_PRESETS[model] : undefined;
  if (!preset) {
    return { ok: false, e: [404, "invalid_request_error", "model_not_found", `unknown model — expected one of: ${Object.keys(MODEL_PRESETS).join(", ")}`] }; // E1
  }

  const messages = obj["messages"];
  let goal = "";
  if (Array.isArray(messages)) {
    for (const m of messages) {
      if (m !== null && typeof m === "object" && (m as Record<string, unknown>)["role"] === "user") {
        const content = (m as Record<string, unknown>)["content"];
        goal = typeof content === "string" ? content : ""; // array content → invalid (E3)
      }
    }
  }
  if (goal.trim().length === 0) {
    return { ok: false, e: [400, "invalid_request_error", "invalid_messages", "the last user message must have non-empty string content"] }; // E3
  }

  return { ok: true, req: { goal, preset: { ...preset }, stream: obj["stream"] === true } };
}

// ─── The handler factory ─────────────────────────────────────────────────────

export function createServeHandler(
  ctx: ProjectContext,
  options: ServeOptions = {}
): (req: IncomingMessage, res: ServerResponse) => void {
  // Token resolved once at construction. Authentication is always required;
  // callers must supply a token via options.token or AEGIS_SERVE_TOKEN. When
  // neither is provided the handler rejects every mutation request with 401.
  const token: string | undefined = options.token ?? (process.env["AEGIS_SERVE_TOKEN"] || undefined);
  const streamPollMs = options.streamPollMs ?? 500;
  const timeoutMs = resolveServeTimeoutMs(options);
  const orchTelemetry = new OrchTokenTelemetry();
  // F-9: resolve policy config path once at construction, not per request.
  const constructionPolicyConfigPath = options.policyConfigPath ?? process.env["AEGIS_POLICY_CONFIG"];

  /** Per-request runtime options with the counting decompose fetcher. */
  function runOptions(counter: { tokens: number }): OrchestrationRuntimeOptions {
    const baseFetch = options.decompose?.fetcher ?? (fetch as typeof fetch);
    const decompose: DecomposerOptions = {
      ...(options.decompose ?? {}),
      fetcher: countingFetcher(baseFetch, counter),
    };
    // F-9: use construction-time path, never per-request env read.
    return {
      ...options,
      decompose,
      interactive: false,
      // Serve is a trusted existing product surface whose contract predates
      // the governed Alpha plan-approval moment. Keep the runtime's safe
      // default everywhere else; this explicit internal boundary scopes only
      // the run-level plan gate and leaves all policy/node enforcement intact.
      requirePlanApproval: false,
      ...(constructionPolicyConfigPath ? { policyConfigPath: constructionPolicyConfigPath } : {}),
    };
  }

  /** Create the run record for one request (in-process marker + executionId). */
  function createServeRun(goal: string, preset: RunConfig): RunRecord {
    const run = createRun(ctx, null, preset, goal);
    // executionId is normally assigned inside startRun; async mode must
    // return it BEFORE startRun runs, and startRun keeps a pre-assigned id.
    patchRun(ctx, run.id, {
      executionId: newExecutionId(),
      processInfo: { pid: process.pid, executorType: "in_process" },
    });
    return getRun(ctx, run.id) as RunRecord;
  }

  function handleSyncCompletion(res: ServerResponse, goal: string, preset: RunConfig): void {
    const counter = { tokens: 0 };
    const run = createServeRun(goal, preset);
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      sendError(res, 504, "server_error", SERVE_TIMEOUT_CODE, SERVE_TIMEOUT_MESSAGE);
    }, timeoutMs);

    const completeOnce = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      fn();
    };

    startRun(ctx, run.id, runOptions(counter))
      .then(() => {
        completeOnce(() => {
          const state = getRunState(ctx, run.id);
          const status = state.run.status;
          if (status === "completed") {
            orchTelemetry.set(run.id, counter.tokens);
            sendJson(res, 200, buildCompletionPayload(ctx, state.run, state, counter.tokens));
            return;
          }
          // E7 — terminal failed; JUDGMENT CALL: terminal "cancelled" and any
          // non-terminal residue (no live gate driver exists over a chat API)
          // map to the same run_failed code with fixed messages, keeping the
          // error table closed.
          const message =
            status === "failed"
              ? sanitizeFailureMessage(state.run.failureReason ?? "run failed")
              : status === "cancelled"
                ? "run cancelled"
                : `run did not reach a terminal state (status: ${status})`;
          sendError(res, 500, "server_error", "run_failed", message);
        });
      })
      .catch((err: unknown) => {
        completeOnce(() => {
          const msg = err instanceof Error ? err.message : String(err);
          sendError(res, 500, "server_error", "run_failed", sanitizeFailureMessage(msg)); // E7
        });
      });
  }

  function handleStreamingCompletion(res: ServerResponse, goal: string, preset: RunConfig): void {
    const counter = { tokens: 0 };
    const run = createServeRun(goal, preset);
    const id = `chatcmpl-${run.id}`;
    const created = Math.floor(Date.now() / 1000);
    const model = modelForConfig(preset);

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
    });

    const chunk = (delta: Record<string, unknown>, finishReason: string | null): string =>
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        system_fingerprint: "aegis-skipspec",
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`;

    const errorEvent = (): string =>
      `event: error\ndata: ${JSON.stringify(timeoutErrorPayload())}\n\n`;

    // JUDGMENT CALL: emit the OpenAI-conventional role-first chunk before any
    // content deltas (protocol fidelity for standard clients; the plan's
    // chunk rules start at node deltas and are unaffected).
    res.write(chunk({ role: "assistant" }, null));

    const lastStatus = new Map<string, string>();
    let finished = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    let timeout: ReturnType<typeof setTimeout> | null = null;

    const stopTimer = (): void => {
      if (timer !== null) { clearInterval(timer); timer = null; }
      if (timeout !== null) { clearTimeout(timeout); timeout = null; }
    };

    const finish = (finalContent: string): void => {
      if (finished) return;
      finished = true;
      stopTimer();
      if (!res.writableEnded) {
        if (finalContent.length > 0) res.write(chunk({ content: finalContent }, null));
        res.write(chunk({}, "stop"));
        res.write("data: [DONE]\n\n");
        res.end();
      }
    };

    const finishTimeout = (): void => {
      if (finished) return;
      finished = true;
      stopTimer();
      if (!res.writableEnded) {
        res.write(errorEvent());
        res.write("data: [DONE]\n\n");
        res.end();
      }
    };

    // JUDGMENT CALL: a client disconnect stops the poll/emission loop but
    // does NOT cancel the run — identical semantics to async mode (a started
    // run is an independent RunRecord; the caller can find it via the store).
    res.on("close", () => {
      finished = true;
      stopTimer();
    });

    const emitNodeChanges = (state: RunState): void => {
      for (const [nodeId, node] of Object.entries(state.nodes)) {
        const prev = lastStatus.get(nodeId) ?? "pending";
        if (node.status !== prev) {
          lastStatus.set(nodeId, node.status);
          if (!res.writableEnded && !finished) {
            res.write(chunk({ content: `[aegis] node ${nodeId} ${node.status}\n` }, null));
          }
        }
      }
    };

    const runPromise = startRun(ctx, run.id, runOptions(counter));

    timeout = setTimeout(finishTimeout, timeoutMs);

    timer = setInterval(() => {
      if (finished) { stopTimer(); return; }
      try {
        const state = getRunState(ctx, run.id);
        emitNodeChanges(state);
        if (TERMINAL.has(state.run.status)) {
          if (state.run.status === "completed") {
            orchTelemetry.set(run.id, counter.tokens);
            const executionId = state.run.executionId ?? "";
            const log = new AuditLog(ctx.auditLogPath);
            finish(extractDeliverable(ctx, state, log, executionId));
          } else {
            const reason =
              state.run.status === "failed"
                ? sanitizeFailureMessage(state.run.failureReason ?? "run failed")
                : "run cancelled";
            finish(`[aegis] run failed: ${reason}\n`); // JUDGMENT CALL: no
            // mid-stream HTTP error exists once 200 was sent; a fixed
            // failure delta + normal stream termination is the deterministic
            // closure.
          }
        }
      } catch {
        // getRunState throwing mid-poll (e.g. transient store read) is not a
        // stream-fatal condition; the next tick retries. startRun's own
        // rejection below is the fatal path.
      }
    }, streamPollMs);

    runPromise.catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      finish(`[aegis] run failed: ${sanitizeFailureMessage(msg)}\n`);
    });
  }

  function handleAsyncCompletion(res: ServerResponse, goal: string, preset: RunConfig): void {
    const counter = { tokens: 0 };
    const run = createServeRun(goal, preset);
    // Detached: never awaited. The .catch records the failure through the run
    // store only (no unhandled rejection, no private failure map). A decompose
    // failure inside startRun already patches status itself; this catch covers
    // unexpected throws.
    startRun(ctx, run.id, runOptions(counter))
      .then(() => {
        orchTelemetry.set(run.id, counter.tokens);
      })
      .catch((err: unknown) => {
        try {
          const msg = err instanceof Error ? err.message : String(err);
          patchRun(ctx, run.id, { status: "failed", failureReason: sanitizeFailureMessage(msg) });
        } catch {
          /* record-only path; nothing further to do */
        }
      });
    sendJson(res, 202, { execution_id: run.executionId, run_id: run.id });
  }

  function handlePoll(res: ServerResponse, rawRunId: string): void {
    // Constraint 6: validate BEFORE any store access.
    const runId = decodeURIComponent(rawRunId);
    if (!isValidRunId(runId)) {
      sendError(res, 400, "invalid_request_error", "invalid_run_id", "run_id must match run_[A-Za-z0-9_-]+"); // E8
      return;
    }
    const run = getRun(ctx, runId);
    if (run === null) {
      sendError(res, 404, "invalid_request_error", "run_not_found", `no run ${runId}`); // E9
      return;
    }
    const state = getRunState(ctx, runId); // rebuild-backed (constraint 4)
    const terminal = TERMINAL.has(state.run.status);
    const completion =
      state.run.status === "completed"
        ? buildCompletionPayload(ctx, state.run, state, orchTelemetry.get(runId))
        : null;
    sendJson(res, 200, { run: state.run, terminal, completion });
  }

  // ── The handler ─────────────────────────────────────────────────────────
  return (req, res) => {
    // Order (composition decision, documented): origin (E5) → auth (E6) →
    // route → body cap (E4) → parse (E2/E3/E1). Origin first because it is
    // the cheapest check and involves no secret material; auth before any
    // body handling so unauthenticated callers cannot make the server buffer
    // payloads.
    const rejection = crossOriginRejection(req);
    if (rejection) {
      sendError(res, 403, "invalid_request_error", "forbidden_origin", rejection); // E5
      return;
    }
    // Authentication is always required regardless of whether a token was
    // explicitly configured. When no token is set, every request is rejected
    // with 401 so mutation routes are never reachable without auth.
    if (!token || !bearerMatches(req.headers["authorization"], token)) {
      sendError(res, 401, "invalid_request_error", "invalid_api_key", "missing or invalid bearer token"); // E6
      return;
    }

    const url = req.url ?? "";
    const pathname = url.split("?")[0] ?? "";

    if (req.method === "GET" && pathname === "/api/capabilities") {
      sendJson(res, 200, { capabilities: capabilityReport() });
      return;
    }

    if (req.method === "POST" && pathname === "/v1/chat/completions") {
      // Content-Type must be application/json. Accepting text/plain would allow
      // a browser no-cors simple request to reach the JSON parser without a
      // CORS preflight and without triggering the custom-header requirement.
      const ct = req.headers["content-type"] ?? "";
      if (!ct.startsWith("application/json")) {
        sendError(res, 415, "invalid_request_error", "unsupported_media_type",
          "Content-Type must be application/json"); // E10
        return;
      }
      readBodyCapped(req, res, (body) => {
        try {
          const parsed = parseChatRequest(body);
          if (!parsed.ok) {
            const [status, type, code, message] = parsed.e;
            sendError(res, status, type, code, message);
            return;
          }
          const { goal, preset, stream } = parsed.req;
          if (req.headers["x-aegis-async"] === "true") {
            handleAsyncCompletion(res, goal, preset);
          } else if (stream) {
            handleStreamingCompletion(res, goal, preset);
          } else {
            handleSyncCompletion(res, goal, preset);
          }
        } catch (err) {
          // Constraint 9: answer the in-flight request from the catch — never
          // leave the client hanging on an uncaughtException handler.
          const msg = err instanceof Error ? err.message : String(err);
          sendError(res, 500, "server_error", "run_failed", sanitizeFailureMessage(msg));
        }
      });
      return;
    }

    const pollMatch = pathname.match(/^\/aegis\/v1\/runs\/([^/]+)$/);
    if (req.method === "GET" && pollMatch !== null && pollMatch[1] !== undefined) {
      try {
        handlePoll(res, pollMatch[1]);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        sendError(res, 500, "server_error", "run_failed", sanitizeFailureMessage(msg));
      }
      return;
    }

    sendError(res, 404, "invalid_request_error", "not_found", `no route for ${req.method} ${pathname}`);
  };
}

// ─── Boot helper (shared by `aegis serve` and bin/aegis-serve.js) ────────────

export interface ServeBootInfo {
  server: Server;
  url: string;
  port: number;
  /** The effective bearer token (ephemeral or from options/env). */
  token: string;
}

export function startServeServer(
  ctx: ProjectContext,
  port: number,
  options: ServeOptions = {}
): Promise<ServeBootInfo> {
  // Resolve or generate the bearer token before binding so the caller can
  // log the token AFTER the bind succeeds (binding can fail; no point
  // printing a token for a server that never started).
  const suppliedToken = options.token ?? (process.env["AEGIS_SERVE_TOKEN"] || undefined);
  const effectiveToken = suppliedToken ?? randomBytes(32).toString("hex");
  const handlerOptions: ServeOptions = { ...options, token: effectiveToken };

  return new Promise((resolve, reject) => {
    const server = createServer(createServeHandler(ctx, handlerOptions));
    server.on("error", reject);
    // Loopback only (W2.1 req 1): a literal host argument, never 0.0.0.0.
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr !== null ? addr.port : port;
      if (!suppliedToken) {
        // Print ephemeral token to stderr once for bootstrap. Not stdout — that
        // carries machine-readable JSON for orchestration callers.
        process.stderr.write(
          `[aegis] serve: ephemeral bearer token (printed once — set AEGIS_SERVE_TOKEN to avoid): ` +
          `${effectiveToken}\n`
        );
      }
      resolve({ server, url: `http://127.0.0.1:${boundPort}`, port: boundPort, token: effectiveToken });
    });
  });
}
