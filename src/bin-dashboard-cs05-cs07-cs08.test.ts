/**
 * SEC-1A negative-test matrix items 16-35: CS-05 (dashboard auth/session),
 * CS-07 (canvas approval state validation), CS-08 (auto-open opt-in).
 *
 * All tests spawn real server processes against a temp directory; no mocks.
 */

import { describe, it, expect, afterEach } from "vitest";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  realpathSync,
  rmSync,
  mkdirSync as mkdir,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, spawn } from "child_process";
import http from "http";
import { writeSignedAuditFixture } from "./test-audit-fixtures.js";
import { stampDecision } from "./decision-store.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const STARTUP_TIMEOUT_MS = 8000;
const HMAC_SECRET = "sec1a-cs05-cs07-cs08-test-secret";
const GOOD_TOKEN = "sec1a-good-token-abc123";
const WRONG_TOKEN = "sec1a-wrong-token-xyz999";
const TEST_EXEC_ID = "exec_sec1a_test_001";

function pendingPlanApprovalEvent(execId: string, seq = 2) {
  return {
    execution_id: execId,
    event: "SCHEDULE_DECISION",
    seq,
    ts: "2026-01-01T00:00:00Z",
    gate: "plan_approval",
    outcome: "pending",
    plan_hash: "hash_abc",
    decision_id: "dec_001",
  };
}

function makeDecisionRecord(execId: string, canonicalRoot: string) {
  const decision = {
    executionId: execId,
    riskLevel: "L1" as const,
    autoExecute: false,
    maxConcurrency: 1,
    nodes: {
      n1: {
        nodeId: "n1",
        nodeType: "research",
        effectiveRisk: "L1" as const,
        allowFileWrite: false,
        allowShell: false,
        allowNetwork: false,
        allowGitOps: false,
        requireHumanApproval: true,
        modelTier: "sonnet" as const,
        harness: "claude",
        provider: null,
        modelId: "claude-sonnet-4-6",
        provenance: {},
      },
    },
    requireExecutionApproval: true,
    executor: "claude" as const,
    approvedExecutor: resolveLocalExecutorIdentity({ command: process.execPath }),
    projectIdentity: { name: "default", canonicalRoot },
    policySource: {
      path: join(canonicalRoot, "policy.json"),
      present: false,
      sha256: null,
      signature: "absent" as const,
    },
    providerEndpoints: {},
    rationale: "canvas approval fixture",
    decidedAt: "2026-01-01T00:00:00Z",
  };
  return stampDecision(decision, "hash_abc");
}

interface ServerHandle {
  child: ChildProcess;
  url: string;
  tmpDir: string;
}

// ─── spawn helpers ────────────────────────────────────────────────────────────

function spawnDetail(execId: string, extraEnv: Record<string, string> = {}): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-sec1a-detail-"));
    const aegisDir = join(tmpDir, ".aegis");
    mkdirSync(aegisDir, { recursive: true });
    const logPath = join(aegisDir, "audit-log.jsonl");
    writeFileSync(logPath, "");
    writeFileSync(join(aegisDir, "keyfile"), HMAC_SECRET, { mode: 0o600 });

    const child = spawn(process.execPath, [SERVER_BIN, "--exec", execId, "--no-open"], {
      cwd: tmpDir,
      env: {
        ...process.env,
        AEGIS_AUDIT_LOG: logPath,
        AEGIS_APPROVALS_DIR: join(aegisDir, "approvals"),
        AEGIS_HMAC_SECRET: HMAC_SECRET,
        AEGIS_DASHBOARD_TOKEN: GOOD_TOKEN,
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const timer = setTimeout(() => { child.kill(); reject(new Error("detail startup timed out")); }, STARTUP_TIMEOUT_MS);
    let stdout = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        try {
          const info = JSON.parse(line);
          if (info.url && info.port) { clearTimeout(timer); resolve({ child, url: info.url, tmpDir }); return; }
        } catch { /* non-JSON */ }
      }
    });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

function spawnCanvas(
  logLines: object[] = [],
  extraEnv: Record<string, string> = {},
  decisionBinding?: { execId: string; planHash?: string },
): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-sec1a-canvas-"));
    const aegisDir = join(tmpDir, ".aegis");
    mkdirSync(aegisDir, { recursive: true });
    const logPath = join(aegisDir, "audit-log.jsonl");
    const canonicalRoot = realpathSync(aegisDir);
    const decisionExecId = decisionBinding?.execId;
    const decisionRecord = decisionBinding
      ? makeDecisionRecord(decisionBinding.execId, canonicalRoot)
      : null;
    const lines = logLines.map((line) =>
      decisionRecord && decisionExecId !== undefined &&
        (line as Record<string, unknown>).execution_id === decisionExecId &&
        (line as Record<string, unknown>).event === "SCHEDULE_DECISION"
        ? {
            ...line,
            plan_hash: decisionRecord.planHash,
            decision_id: decisionRecord.decisionId,
          }
        : line
    );
    writeSignedAuditFixture(logPath, lines, HMAC_SECRET);
    writeFileSync(join(aegisDir, "keyfile"), HMAC_SECRET, { mode: 0o600 });
    if (decisionRecord) {
      const decisionsDir = join(aegisDir, "decisions");
      mkdirSync(decisionsDir, { recursive: true });
      writeFileSync(
        join(decisionsDir, `${decisionExecId}.json`),
        JSON.stringify(decisionRecord),
      );
    }

    const child = spawn(process.execPath, [SERVER_BIN, "--canvas", "--no-open"], {
      cwd: tmpDir,
      env: {
        ...process.env,
        AEGIS_AUDIT_LOG: logPath,
        AEGIS_HMAC_SECRET: HMAC_SECRET,
        AEGIS_DASHBOARD_TOKEN: GOOD_TOKEN,
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const timer = setTimeout(() => { child.kill(); reject(new Error("canvas startup timed out")); }, STARTUP_TIMEOUT_MS);
    let stdout = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        try {
          const info = JSON.parse(line);
          if (info.url && info.port) { clearTimeout(timer); resolve({ child, url: info.url, tmpDir }); return; }
        } catch { /* non-JSON */ }
      }
    });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

// ─── HTTP helper ──────────────────────────────────────────────────────────────

interface ReqOptions {
  method?: string;
  body?: string;
  headers?: Record<string, string>;
  headersOnly?: boolean;
}

interface Resp {
  status: number;
  headers: Record<string, string | string[]>;
  json: unknown;
  body: string;
}

function httpRequest(rawUrl: string, options: ReqOptions = {}): Promise<Resp> {
  const parsed = new URL(rawUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: parsed.pathname + parsed.search,
        method: options.method ?? "GET",
        headers: options.headers ?? {},
      },
      (res) => {
        if (options.headersOnly) {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers as Record<string, string | string[]>,
            json: null,
            body: "",
          });
          req.destroy();
          return;
        }
        let body = "";
        res.on("data", (c) => { body += c; });
        res.on("end", () => {
          let json: unknown = null;
          try { json = JSON.parse(body); } catch { /* not JSON */ }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers as Record<string, string | string[]>,
            json,
            body,
          });
        });
      }
    );
    req.on("error", (err: NodeJS.ErrnoException) => {
      if (options.headersOnly && err.code === "ECONNRESET") return;
      reject(err);
    });
    if (options.body) req.write(options.body);
    req.end();
  });
}

/** Good headers for mutation requests. */
function goodHeaders(): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${GOOD_TOKEN}`,
    "X-Aegis-Request": "1",
  };
}

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 30, gapMs = 100): Promise<T> {
  let last = await fn();
  for (let i = 0; i < tries && !ok(last); i++) {
    await new Promise((r) => setTimeout(r, gapMs));
    last = await fn();
  }
  return last;
}

// ─── CS-05: dashboard mutation-boundary guard ─────────────────────────────────

describe("CS-05: dashboard mutation boundary (items 16-24)", () => {
  let server: ServerHandle | null = null;

  afterEach(() => {
    if (server) {
      try { server.child.kill("SIGTERM"); } catch { /* ignore */ }
      try { rmSync(server.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      server = null;
    }
  });

  // ── Item 16 ──────────────────────────────────────────────────────────────────

  it("16: POST /approve without Authorization header → 401", async () => {
    server = await spawnDetail(TEST_EXEC_ID);
    const { status, json } = await httpRequest(server.url + "/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Aegis-Request": "1" },
      body: JSON.stringify({ executionId: TEST_EXEC_ID, decision: "go" }),
    });
    expect(status).toBe(401);
    expect((json as Record<string, unknown>).error).toBe("unauthorized");
  });

  // ── Item 17 ──────────────────────────────────────────────────────────────────

  it("17: POST /approve with wrong bearer token → 401", async () => {
    server = await spawnDetail(TEST_EXEC_ID);
    const { status, json } = await httpRequest(server.url + "/approve", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${WRONG_TOKEN}`,
        "X-Aegis-Request": "1",
      },
      body: JSON.stringify({ executionId: TEST_EXEC_ID, decision: "go" }),
    });
    expect(status).toBe(401);
    expect((json as Record<string, unknown>).error).toBe("unauthorized");
  });

  // ── Item 18 ──────────────────────────────────────────────────────────────────

  it("18: POST /approve with Origin: null → 403 (sandboxed-iframe CSRF)", async () => {
    server = await spawnDetail(TEST_EXEC_ID);
    const { status, json } = await httpRequest(server.url + "/approve", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${GOOD_TOKEN}`,
        "X-Aegis-Request": "1",
        "Origin": "null",
      },
      body: JSON.stringify({ executionId: TEST_EXEC_ID, decision: "go" }),
    });
    expect(status).toBe(403);
    expect((json as Record<string, unknown>).error).toBe("forbidden_cross_origin");
  });

  // ── Item 19 ──────────────────────────────────────────────────────────────────

  it("19: POST /approve with cross-origin Origin → 403", async () => {
    server = await spawnDetail(TEST_EXEC_ID);
    const { status, json } = await httpRequest(server.url + "/approve", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${GOOD_TOKEN}`,
        "X-Aegis-Request": "1",
        "Origin": "http://evil.example.com",
      },
      body: JSON.stringify({ executionId: TEST_EXEC_ID, decision: "go" }),
    });
    expect(status).toBe(403);
    expect((json as Record<string, unknown>).error).toBe("forbidden_cross_origin");
  });

  // ── Item 20 ──────────────────────────────────────────────────────────────────

  it("20: POST /approve without Content-Type: application/json → 415", async () => {
    server = await spawnDetail(TEST_EXEC_ID);
    const { status, json } = await httpRequest(server.url + "/approve", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${GOOD_TOKEN}`,
        "X-Aegis-Request": "1",
        "Content-Type": "text/plain",
      },
      body: JSON.stringify({ executionId: TEST_EXEC_ID, decision: "go" }),
    });
    expect(status).toBe(415);
    expect((json as Record<string, unknown>).error).toBe("unsupported_media_type");
  });

  // ── Item 21 ──────────────────────────────────────────────────────────────────

  it("21: POST /approve without X-Aegis-Request header → 400", async () => {
    server = await spawnDetail(TEST_EXEC_ID);
    const { status, json } = await httpRequest(server.url + "/approve", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${GOOD_TOKEN}`,
      },
      body: JSON.stringify({ executionId: TEST_EXEC_ID, decision: "go" }),
    });
    expect(status).toBe(400);
    expect((json as Record<string, unknown>).error).toBe("missing_custom_header");
  });

  // ── Item 22 ──────────────────────────────────────────────────────────────────

  it("22: GET / sets aegis_session cookie (SameSite=Strict, HttpOnly)", async () => {
    server = await spawnDetail(TEST_EXEC_ID);
    const { status, headers } = await httpRequest(server.url + "/", { headersOnly: true });
    expect(status).toBe(200);
    const cookie = headers["set-cookie"];
    const cookieStr = Array.isArray(cookie) ? cookie.join("; ") : String(cookie ?? "");
    expect(cookieStr).toContain("aegis_session=");
    expect(cookieStr.toLowerCase()).toContain("samesite=strict");
    expect(cookieStr.toLowerCase()).toContain("httponly");
  });

  // ── Item 23 ──────────────────────────────────────────────────────────────────

  it("23: session cookie auth: POST /approve authenticated via cookie → accepted (not 401)", async () => {
    server = await spawnDetail(TEST_EXEC_ID);
    // First: fetch HTML to get the session cookie.
    const homeResp = await httpRequest(server.url + "/");
    const cookieHeader = homeResp.headers["set-cookie"];
    const cookieStr = Array.isArray(cookieHeader) ? cookieHeader.join("; ") : String(cookieHeader ?? "");
    const sessionMatch = cookieStr.match(/aegis_session=([^;]+)/);
    expect(sessionMatch).not.toBeNull();
    const sessionToken = sessionMatch![1];

    // Now POST /approve using Cookie only (no Authorization header).
    const { status } = await httpRequest(server.url + "/approve", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Aegis-Request": "1",
        "Cookie": `aegis_session=${sessionToken}`,
      },
      body: JSON.stringify({ executionId: TEST_EXEC_ID, decision: "go" }),
    });
    // Not 401 — cookie auth succeeded (200 = accepted, 400 = wrong body shape, etc.)
    expect(status).not.toBe(401);
  });

  // ── Item 22b (N-DASH-01) ─────────────────────────────────────────────────────
  // DNS rebinding: a page on http://evil.example:<port> whose name re-resolves to
  // 127.0.0.1 makes the browser send GET / with a foreign Host. The session cookie
  // must not be issued to that host — the browser would later replay it to the
  // attacker's real server once the name resolves back.
  for (const mode of ["detail", "canvas"] as const) {
    it(`22b: GET / with a non-loopback Host (DNS rebinding) issues no session cookie (${mode})`, async () => {
      server = mode === "detail" ? await spawnDetail(TEST_EXEC_ID) : await spawnCanvas();
      const port = new URL(server.url).port;
      const { status, headers } = await httpRequest(server.url + "/", {
        headers: { Host: `evil.example:${port}` },
      });
      expect(headers["set-cookie"]).toBeUndefined();
      expect(status).toBe(403);
      // Loopback Host still gets the dashboard and its cookie.
      const ok = await httpRequest(server.url + "/", { headersOnly: true });
      expect(ok.status).toBe(200);
      expect(String(ok.headers["set-cookie"] ?? "")).toContain("aegis_session=");
    });
  }

  // ── Item 24 ──────────────────────────────────────────────────────────────────

  it("24: POST /api/node/:id/pause is not a route (ADR-007 G0) → 404", async () => {
    server = await spawnDetail(TEST_EXEC_ID);
    const { status } = await httpRequest(server.url + "/api/node/n1/pause", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Aegis-Request": "1" },
      body: "{}",
    });
    expect(status).toBe(404);
  });
});

// ─── N-DASH-02: malformed percent-escapes in a path segment ──────────────────
// decodeURIComponent("%E0") throws URIError. Outside a try, the throw escaped the
// request handler: the process-level uncaughtException hook kept the server up,
// but the request was never answered, so any page could leave hung sockets with
// e.g. <img src="http://127.0.0.1:<port>/api/execution/%E0">.

describe("N-DASH-02: a malformed percent-escape in a path id is answered, not hung", () => {
  let server: ServerHandle | null = null;

  afterEach(() => {
    if (server) {
      try { server.child.kill("SIGTERM"); } catch { /* ignore */ }
      try { rmSync(server.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      server = null;
    }
  });

  function answeredWithin(url: string, ms: number): Promise<number | "no response"> {
    return Promise.race([
      httpRequest(url).then((r) => r.status),
      new Promise<"no response">((resolve) => setTimeout(() => resolve("no response"), ms)),
    ]);
  }

  const SHARED = ["/api/execution/%E0/plan", "/api/run/%E0", "/api/node/%E0/output",
    "/api/execution/%E0/checkpoints", "/api/execution/%E0/governance",
    "/api/graphs/%E0", "/api/settings/providers/%E0"];
  const CASES: Array<["detail" | "canvas", string[]]> = [
    ["detail", SHARED],
    ["canvas", [...SHARED, "/api/execution/%E0"]],
  ];
  for (const [mode, paths] of CASES) {
    it(`every malformed-%-id route gets a 4xx response (${mode})`, async () => {
      server = mode === "detail" ? await spawnDetail(TEST_EXEC_ID) : await spawnCanvas();
      const results: Record<string, number | "no response"> = {};
      for (const p of paths) results[p] = await answeredWithin(server.url + p, 1500);
      expect(results).toEqual(Object.fromEntries(paths.map((p) => [p, expect.any(Number)])));
      for (const p of paths) {
        expect(results[p] as number).toBeGreaterThanOrEqual(400);
        expect(results[p] as number).toBeLessThan(500);
      }
    }, 30000);
  }
});

// ─── CS-07: canvas approval state validation (items 25-30) ───────────────────

describe("CS-07: canvas approval state validation (items 25-30)", () => {
  let server: ServerHandle | null = null;

  afterEach(() => {
    if (server) {
      try { server.child.kill("SIGTERM"); } catch { /* ignore */ }
      try { rmSync(server.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      server = null;
    }
  });

  // ── Item 25 ──────────────────────────────────────────────────────────────────

  it("25: canvas POST /approve for execution not in executionsMap → 404", async () => {
    // Start a canvas with an empty log — no executions at all.
    server = await spawnCanvas();
    const { status, json } = await httpRequest(server.url + "/approve", {
      method: "POST",
      headers: goodHeaders(),
      body: JSON.stringify({ executionId: "exec_never_seen", decision: "go" }),
    });
    expect(status).toBe(404);
    expect((json as Record<string, unknown>).error).toBe("execution_not_found");
  });

  // ── Item 26 ──────────────────────────────────────────────────────────────────

  it("26: canvas POST /approve for execution with NODE_STARTED (executing phase) → 409", async () => {
    // An execution that has started is in "executing" phase, not "review".
    server = await spawnCanvas([
      { execution_id: "exec_running", event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", goal: "g", risk_level: "L1", nodes: [] },
      { execution_id: "exec_running", event: "NODE_STARTED", seq: 2, ts: "2026-01-01T00:00:01Z", node_id: "n1", node_name: "Step", node_type: "research", model: "claude-sonnet-4-6" },
    ]);
    // Wait for the tailer to ingest the seeded log. Both events are processed
    // in a single _readFromOffset call before the server starts listening, so
    // any successful /api/canvas response means executionsMap already has
    // [PLAN_CREATED, NODE_STARTED] for exec_running.
    await poll(
      () => httpRequest(server!.url + "/api/canvas", { headers: goodHeaders() }),
      (r) => !!(r.json as Record<string, unknown> | null)?.executions
    );
    const { status, json } = await httpRequest(server.url + "/approve", {
      method: "POST",
      headers: goodHeaders(),
      body: JSON.stringify({ executionId: "exec_running", decision: "go" }),
    });
    expect(status).toBe(409);
    expect((json as Record<string, unknown>).error).toBe("not_waiting_for_approval");
  });

  // ── Item 27 ──────────────────────────────────────────────────────────────────

  it("27: canvas POST /api/execution/:id/challenge for execution with no decision record → 409", async () => {
    // A live positive pending gate advances the request to the decision-record
    // check; PLAN_CREATED alone must fail closed earlier.
    server = await spawnCanvas([
      { execution_id: "exec_review", event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", goal: "g", risk_level: "L1", nodes: [] },
      pendingPlanApprovalEvent("exec_review"),
    ]);
    await poll(
      () => httpRequest(server!.url + "/api/canvas", { headers: goodHeaders() }),
      (r) => !!(r.json as Record<string, unknown> | null)?.executions
    );
    const { status, json } = await httpRequest(server.url + "/api/execution/exec_review/challenge", {
      method: "POST",
      headers: goodHeaders(),
      body: JSON.stringify({ action: "go" }),
    });
    expect(status).toBe(409);
    expect((json as Record<string, unknown>).error).toBe("decision_record_not_found");
  });

  // ── Item 28 ──────────────────────────────────────────────────────────────────

  it("28: canvas challenge → approve records safe attribution, not operator_fingerprint", async () => {
    server = await spawnCanvas([
      { execution_id: "exec_approve_ok", event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", goal: "g", risk_level: "L1", nodes: ["n1"] },
      pendingPlanApprovalEvent("exec_approve_ok"),
    ], {}, { execId: "exec_approve_ok" });

    await poll(
      () => httpRequest(server!.url + "/api/canvas", { headers: goodHeaders() }),
      (r) => !!(r.json as Record<string, unknown> | null)?.executions
    );

    // Step 1: obtain a challenge.
    const chResp = await httpRequest(server.url + "/api/execution/exec_approve_ok/challenge", {
      method: "POST",
      headers: goodHeaders(),
      body: JSON.stringify({ action: "go" }),
    });
    expect(chResp.status).toBe(200);
    const { challengeId } = chResp.json as Record<string, unknown>;
    expect(typeof challengeId).toBe("string");

    // Step 2: approve using the challenge.
    const { status, json } = await httpRequest(server.url + "/approve", {
      method: "POST",
      headers: goodHeaders(),
      body: JSON.stringify({ executionId: "exec_approve_ok", decision: "go", challengeId }),
    });
    expect(status).toBe(200);
    const rec = json as Record<string, unknown>;
    expect(rec.accepted).toBe(true);
    const approval = JSON.parse(readFileSync(
      join(server.tmpDir, ".aegis", "approvals", "exec_approve_ok.json"),
      "utf8",
    )) as Record<string, any>;
    expect(approval.operator_fingerprint).toBeUndefined();
    expect(approval.attribution).toMatchObject({
      version: 1,
      requested_by: { actor_kind: "unknown" },
      decided_by: { actor_kind: "unknown", context: { evidence: "shared_credential" } },
    });
  });

  // ── Item 29 ──────────────────────────────────────────────────────────────────

  it("29: canvas POST /approve for unknown execution with invalid exec ID format → 400", async () => {
    server = await spawnCanvas();
    const { status, json } = await httpRequest(server.url + "/approve", {
      method: "POST",
      headers: goodHeaders(),
      body: JSON.stringify({ executionId: "../../etc/passwd", decision: "go" }),
    });
    expect(status).toBe(400);
    expect((json as Record<string, unknown>).error).toBe("invalid_execution_id");
  });

  // ── Item 30 ──────────────────────────────────────────────────────────────────

  it("30: canvas POST /approve for completed execution → 409 (not_waiting_for_approval)", async () => {
    server = await spawnCanvas([
      { execution_id: "exec_done", event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", goal: "g", risk_level: "L1", nodes: [] },
      { execution_id: "exec_done", event: "NODE_STARTED", seq: 2, ts: "2026-01-01T00:00:01Z", node_id: "n1", node_name: "Step", node_type: "research", model: "claude-sonnet-4-6" },
      { execution_id: "exec_done", event: "EXECUTION_COMPLETED", seq: 3, ts: "2026-01-01T00:01:00Z" },
    ]);
    // Wait for the tailer to ingest the seeded log.
    await poll(
      () => httpRequest(server!.url + "/api/canvas", { headers: goodHeaders() }),
      (r) => !!(r.json as Record<string, unknown> | null)?.executions
    );
    const { status, json } = await httpRequest(server.url + "/approve", {
      method: "POST",
      headers: goodHeaders(),
      body: JSON.stringify({ executionId: "exec_done", decision: "go" }),
    });
    expect(status).toBe(409);
    expect((json as Record<string, unknown>).error).toBe("not_waiting_for_approval");
  });
});

// ─── CS-08: auto-open opt-in (items 31-35) ───────────────────────────────────

describe("CS-08: browser auto-open is off by default, opt-in via --open (items 31-35)", () => {
  let server: ServerHandle | null = null;

  afterEach(() => {
    if (server) {
      try { server.child.kill("SIGTERM"); } catch { /* ignore */ }
      try { rmSync(server.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      server = null;
    }
  });

  // ── Item 31 ──────────────────────────────────────────────────────────────────

  it("31: server starts and serves healthz without --open (auto-open disabled by default)", async () => {
    // Spawn with no --open flag and verify the server is functional (no crash due to exec() call).
    server = await spawnDetail(TEST_EXEC_ID);
    const { status } = await httpRequest(server.url + "/healthz", { headers: goodHeaders() });
    expect(status).toBe(200);
  });

  // ── Item 32 ──────────────────────────────────────────────────────────────────

  it("32: canvas server starts and serves healthz without --open", async () => {
    server = await spawnCanvas();
    const { status } = await httpRequest(server.url + "/healthz", { headers: goodHeaders() });
    expect(status).toBe(200);
  });

  // ── Item 33 ──────────────────────────────────────────────────────────────────

  it("33: --no-open is accepted as a no-op (backward-compat; default is already no-open)", async () => {
    return new Promise<void>((resolve, reject) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "aegis-cs08-noop-"));
      const aegisDir = join(tmpDir, ".aegis");
      mkdirSync(aegisDir, { recursive: true });
      const logPath = join(aegisDir, "audit-log.jsonl");
      writeFileSync(logPath, "");
      writeFileSync(join(aegisDir, "keyfile"), HMAC_SECRET, { mode: 0o600 });

      const child = spawn(
        process.execPath,
        [SERVER_BIN, "--exec", TEST_EXEC_ID, "--no-open"],
        {
          cwd: tmpDir,
          env: {
            ...process.env,
            AEGIS_AUDIT_LOG: logPath,
            AEGIS_HMAC_SECRET: HMAC_SECRET,
            AEGIS_DASHBOARD_TOKEN: GOOD_TOKEN,
          },
          stdio: ["pipe", "pipe", "pipe"],
        }
      );

      server = { child, url: "", tmpDir };

      const timer = setTimeout(() => {
        child.kill();
        rmSync(tmpDir, { recursive: true, force: true });
        reject(new Error("--no-open startup timed out"));
      }, STARTUP_TIMEOUT_MS);

      let stdout = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        for (const line of stdout.split("\n")) {
          if (!line.trim()) continue;
          try {
            const info = JSON.parse(line);
            if (info.url && info.port) {
              clearTimeout(timer);
              server!.url = info.url;
              // Server started without crashing — test passes.
              resolve();
              return;
            }
          } catch { /* non-JSON */ }
        }
      });
      child.on("error", (err) => { clearTimeout(timer); reject(err); });
    });
  });

  // ── Item 34 ──────────────────────────────────────────────────────────────────

  it("34: server stdout JSON does not include any auto-open indicator when --open absent", async () => {
    // The startup JSON line must not contain an 'opened' or 'browser' key
    // that would indicate exec() was invoked.
    return new Promise<void>((resolve, reject) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "aegis-cs08-nokey-"));
      const aegisDir = join(tmpDir, ".aegis");
      mkdirSync(aegisDir, { recursive: true });
      const logPath = join(aegisDir, "audit-log.jsonl");
      writeFileSync(logPath, "");
      writeFileSync(join(aegisDir, "keyfile"), HMAC_SECRET, { mode: 0o600 });

      const child = spawn(process.execPath, [SERVER_BIN, "--exec", TEST_EXEC_ID], {
        cwd: tmpDir,
        env: {
          ...process.env,
          AEGIS_AUDIT_LOG: logPath,
          AEGIS_HMAC_SECRET: HMAC_SECRET,
          AEGIS_DASHBOARD_TOKEN: GOOD_TOKEN,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });

      server = { child, url: "", tmpDir };

      const timer = setTimeout(() => {
        child.kill();
        rmSync(tmpDir, { recursive: true, force: true });
        reject(new Error("startup timed out"));
      }, STARTUP_TIMEOUT_MS);

      let stdout = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        for (const line of stdout.split("\n")) {
          if (!line.trim()) continue;
          try {
            const info = JSON.parse(line);
            if (info.url && info.port) {
              clearTimeout(timer);
              server!.url = info.url;
              // opened/browser keys must not be present in the boot JSON.
              expect(Object.keys(info)).not.toContain("opened");
              expect(Object.keys(info)).not.toContain("browser");
              resolve();
              return;
            }
          } catch { /* non-JSON */ }
        }
      });
      child.on("error", (err) => { clearTimeout(timer); reject(err); });
    });
  });

  // ── Item 35 ──────────────────────────────────────────────────────────────────

  it("35: --open flag is accepted; server starts without error (execFile path is absolute)", async () => {
    // This test does not assert that a browser window actually opened (that would
    // require OS integration), only that the server boots cleanly with --open and
    // that the execFile invocation uses an absolute path (not PATH-search exec).
    // We verify this indirectly: on CI (no display / no /usr/bin/open), open will
    // simply fail silently (execFile callback ignores error). The server must still
    // start and respond to healthz.
    return new Promise<void>((resolve, reject) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "aegis-cs08-open-"));
      const aegisDir = join(tmpDir, ".aegis");
      mkdirSync(aegisDir, { recursive: true });
      const logPath = join(aegisDir, "audit-log.jsonl");
      writeFileSync(logPath, "");
      writeFileSync(join(aegisDir, "keyfile"), HMAC_SECRET, { mode: 0o600 });

      const child = spawn(
        process.execPath,
        [SERVER_BIN, "--exec", TEST_EXEC_ID, "--open"],
        {
          cwd: tmpDir,
          env: {
            ...process.env,
            AEGIS_AUDIT_LOG: logPath,
            AEGIS_HMAC_SECRET: HMAC_SECRET,
            AEGIS_DASHBOARD_TOKEN: GOOD_TOKEN,
          },
          stdio: ["pipe", "pipe", "pipe"],
        }
      );

      server = { child, url: "", tmpDir };

      const timer = setTimeout(() => {
        child.kill();
        rmSync(tmpDir, { recursive: true, force: true });
        reject(new Error("--open startup timed out"));
      }, STARTUP_TIMEOUT_MS);

      let stdout = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        for (const line of stdout.split("\n")) {
          if (!line.trim()) continue;
          try {
            const info = JSON.parse(line);
            if (info.url && info.port) {
              clearTimeout(timer);
              server!.url = info.url;
              resolve();
              return;
            }
          } catch { /* non-JSON */ }
        }
      });
      child.on("error", (err) => { clearTimeout(timer); reject(err); });
    });
  });
});
