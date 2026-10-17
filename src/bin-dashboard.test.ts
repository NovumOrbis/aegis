/**
 * Integration tests for bin/aegis-dashboard.js
 *
 * Each test spawns the dashboard server on an ephemeral port against a
 * temporary audit-log fixture and exercises the HTTP endpoints. The server
 * exits when the test calls kill() on the child process.
 *
 * All tests run in a fresh temp directory so they can't share audit-log state.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync, writeFileSync, mkdirSync, existsSync, readFileSync, realpathSync, rmSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, spawn } from "child_process";
import { writeSignedAuditFixture } from "./test-audit-fixtures.js";
import { stampDecision } from "./decision-store.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";

// ── Test helpers ─────────────────────────────────────────────────────────────

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const TEST_EXEC_ID = "exec_dash_test";
const STARTUP_TIMEOUT_MS = 8000;
const BASE_PORT = 7700; // well away from 7432 to avoid collisions
const TEST_DASHBOARD_TOKEN = "test-dashboard-token-bin-dashboard";

let portOffset = 0;

interface ServerHandle {
  child: ChildProcess;
  url: string;
  port: number;
  tmpDir: string;
}

/**
 * Spawn the dashboard server with an isolated .aegis directory.
 * Returns a handle including the server URL once the startup JSON line is emitted.
 */
function spawnServer(
  execId: string,
  logLines: object[],
  extraEnv: Record<string, string> = {},
  approvalFixture = false,
): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-dash-test-"));
    const aegisDir = join(tmpDir, ".aegis");
    mkdirSync(aegisDir, { recursive: true });

    // Write a minimal audit log
    const logPath = join(aegisDir, "audit-log.jsonl");
    const hmacSecret = "test-secret-for-dashboard-tests";
    const approvalRecord = approvalFixture ? makeDecisionRecord(tmpDir, execId) : null;
    const auditLines: object[] = logLines.map((l) => ({ ...l, execution_id: execId }));
    if (approvalRecord) {
      auditLines.push({
        execution_id: execId,
        event: "SCHEDULE_DECISION",
        gate: "plan_approval",
        outcome: "pending",
        plan_hash: approvalRecord.planHash,
        decision_id: approvalRecord.decisionId,
      });
    }
    writeSignedAuditFixture(logPath, auditLines, hmacSecret);

    // Write a minimal plan YAML
    const planYaml = `goal: "Test plan"\nrisk_level: L1\nnodes:\n  - id: n1\n    name: "Step one"\n    description: "do something"\n    type: research\n    depends_on: []\n    risk_level: L1\n    estimated_tokens: 100\n  - id: n2\n    name: "Step two"\n    description: "do more"\n    type: implement\n    depends_on: [n1]\n    risk_level: L1\n    estimated_tokens: 200\n`;
    writeFileSync(join(aegisDir, "current-plan.yml"), planYaml);

    // Write a keyfile so AuditLog doesn't create one
    writeFileSync(join(aegisDir, "keyfile"), hmacSecret, { mode: 0o600 });

    const port = BASE_PORT + portOffset++;
    const child = spawn(
      process.execPath,
      ["--experimental-vm-modules", SERVER_BIN, "--exec", execId, "--no-open"],
      {
        cwd: tmpDir,
        env: {
          ...process.env,
          AEGIS_AUDIT_LOG: logPath,
          AEGIS_APPROVALS_DIR: join(aegisDir, "approvals"),
          AEGIS_HMAC_SECRET: hmacSecret,
          AEGIS_DASHBOARD_TOKEN: TEST_DASHBOARD_TOKEN,
          PORT_OVERRIDE: String(port),
          ...extraEnv,
        },
        stdio: ["pipe", "pipe", "pipe"],
      }
    );

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Server startup timed out after ${STARTUP_TIMEOUT_MS}ms`));
    }, STARTUP_TIMEOUT_MS);

    let stdout = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      const lines = stdout.split("\n");
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const info = JSON.parse(line);
          if (info.url && info.port) {
            clearTimeout(timer);
            resolve({ child, url: info.url, port: info.port, tmpDir });
            return;
          }
        } catch { /* skip non-JSON lines */ }
      }
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code !== 0 && code !== null) {
        reject(new Error(`Server exited with code ${code} before starting`));
      }
    });
  });
}

/**
 * Make an HTTP request to the test server (no external deps — uses http module).
 */
async function httpRequest(
  url: string,
  options: { method?: string; body?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; body: string; json: unknown }> {
  const { createConnection } = await import("net");
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const http = require("http") as typeof import("http");
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: parsed.pathname + parsed.search,
        method: options.method ?? "GET",
        headers: {
          "Content-Type": "application/json",
          // Include auth headers by default for all requests; tests that
          // explicitly test auth failures will override these via options.headers.
          "Authorization": `Bearer ${TEST_DASHBOARD_TOKEN}`,
          "X-Aegis-Request": "1",
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => {
          let json: unknown = null;
          try { json = JSON.parse(body); } catch { /* non-JSON */ }
          resolve({ status: res.statusCode ?? 0, body, json });
        });
      }
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

/** Write a minimal decision record so POST /challenge can proceed (CS-07). */
function writeDecisionRecord(tmpDir: string, execId: string): void {
  const decisionsDir = join(tmpDir, ".aegis", "decisions");
  mkdirSync(decisionsDir, { recursive: true });
  writeFileSync(join(decisionsDir, `${execId}.json`), JSON.stringify(makeDecisionRecord(tmpDir, execId)));
}

function makeDecisionRecord(tmpDir: string, execId: string) {
  const canonicalRoot = realpathSync(join(tmpDir, ".aegis"));
  return stampDecision({
    executionId: execId,
    riskLevel: "L1" as const,
    autoExecute: false,
    maxConcurrency: 1,
    nodes: {
      n1: {
        nodeId: "n1", nodeType: "research", effectiveRisk: "L1" as const,
        allowFileWrite: false, allowShell: false, allowNetwork: false, allowGitOps: false,
        requireHumanApproval: true, modelTier: "sonnet" as const,
        harness: "claude", provider: null, modelId: "claude-sonnet-4-6", provenance: {},
      },
      n2: {
        nodeId: "n2", nodeType: "implement", effectiveRisk: "L1" as const,
        allowFileWrite: false, allowShell: false, allowNetwork: false, allowGitOps: false,
        requireHumanApproval: true, modelTier: "sonnet" as const,
        harness: "claude", provider: null, modelId: "claude-sonnet-4-6", provenance: {},
      },
    },
    requireExecutionApproval: true,
    executor: "claude" as const,
    approvedExecutor: resolveLocalExecutorIdentity({ command: process.execPath }),
    projectIdentity: { name: "default", canonicalRoot },
    policySource: {
      path: join(canonicalRoot, "policy.json"), present: false, sha256: null, signature: "absent" as const,
    },
    providerEndpoints: {},
    rationale: "dashboard approval fixture",
    decidedAt: "2026-01-01T00:00:00Z",
  }, "test-plan-hash");
}

/** Obtain a one-time challenge token from the detail-mode dashboard (CS-07). */
async function obtainChallenge(serverUrl: string, action: "go" | "abort"): Promise<string> {
  const resp = await httpRequest(`${serverUrl}/challenge`, {
    method: "POST",
    body: JSON.stringify({ action }),
  });
  return (resp.json as { challengeId: string }).challengeId;
}

const PLAN_CREATED_EVENT = { event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", goal: "Test plan", risk_level: "L1", node_count: 2, nodes: ["n1", "n2"] };

// ── Test suite ────────────────────────────────────────────────────────────────

describe("aegis-dashboard server", () => {
  let server: ServerHandle | null = null;

  afterEach(() => {
    if (server) {
      try { server.child.kill("SIGTERM"); } catch { /* ignore */ }
      try { rmSync(server.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      server = null;
    }
  });

  // ── 1. Server starts and emits startup JSON ──────────────────────────────
  it("emits startup JSON on stdout with url and port", async () => {
    server = await spawnServer(TEST_EXEC_ID, []);
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(server.port).toBeGreaterThan(1023);
  });

  // ── 2. GET / returns dashboard HTML ─────────────────────────────────────
  it("GET / returns HTML with 200", async () => {
    server = await spawnServer(TEST_EXEC_ID, []);
    const resp = await httpRequest(server.url + "/");
    expect(resp.status).toBe(200);
    expect(resp.body).toContain("<html");
    expect(resp.body).toContain("Aegis");
  });

  // ── 3. GET /healthz returns ok + phase ───────────────────────────────────
  it("GET /healthz returns {ok:true, phase:'review'}", async () => {
    server = await spawnServer(TEST_EXEC_ID, []);
    const resp = await httpRequest(server.url + "/healthz");
    expect(resp.status).toBe(200);
    const json = resp.json as Record<string, unknown>;
    expect(json.ok).toBe(true);
    expect(json.phase).toBe("review");
  });

  // ── 4. GET /state returns DashboardState JSON ────────────────────────────
  it("GET /state returns DashboardState with executionId", async () => {
    server = await spawnServer(TEST_EXEC_ID, [
      { event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", goal: "Test plan", risk_level: "L1", node_count: 2, nodes: ["n1","n2"] },
    ]);
    const resp = await httpRequest(server.url + "/state");
    expect(resp.status).toBe(200);
    const json = resp.json as Record<string, unknown>;
    expect(json.executionId).toBe(TEST_EXEC_ID);
    expect(typeof json.phase).toBe("string");
  });

  // ── 5. GET /state includes plan info from PLAN_CREATED ───────────────────
  it("GET /state reflects PLAN_CREATED goal", async () => {
    server = await spawnServer(TEST_EXEC_ID, [
      { event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", goal: "Deploy search service", risk_level: "L2", node_count: 2, nodes: ["n1","n2"] },
    ]);
    const resp = await httpRequest(server.url + "/state");
    const json = resp.json as Record<string, unknown>;
    const plan = json.plan as Record<string, unknown>;
    expect(plan?.goal).toBe("Deploy search service");
  });

  it("GET /state keeps a completed owed-L2 node visibly UNVERIFIED", async () => {
    server = await spawnServer(TEST_EXEC_ID, [
      { event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", goal: "Truthful audit", risk_level: "L2", node_count: 2, nodes: ["n1", "n2"] },
      { event: "NODE_STARTED", seq: 2, ts: "2026-01-01T00:00:01Z", node_id: "n1", node_name: "Step one", node_type: "implement", model: "claude-sonnet-4-6" },
      { event: "NODE_COMPLETED", seq: 3, ts: "2026-01-01T00:00:02Z", node_id: "n1", status: "success", tokens_used: 100 },
      { event: "AUDIT_PASS", seq: 4, ts: "2026-01-01T00:00:03Z", node_id: "n1", audit_layer: "static", required_layers: ["static", "llm_judge"] },
      { event: "AUDIT_UNVERIFIED", seq: 5, ts: "2026-01-01T00:00:04Z", node_id: "n1", audit_layer: "llm_judge", verification_state: "UNVERIFIED", reason_code: "reviewer_credential_absent", required_layers: ["static", "llm_judge"], layers_run: ["static", "llm_judge"] },
      { event: "EXECUTION_COMPLETED", seq: 6, ts: "2026-01-01T00:00:05Z", nodes_completed: 1, nodes_failed: 0 },
    ]);
    const resp = await httpRequest(server.url + "/state");
    const json = resp.json as Record<string, any>;
    expect(json.nodes.n1.status).toBe("COMPLETED");
    expect(json.nodes.n1.audit.llm_judge.verificationState).toBe("UNVERIFIED");
    expect(json.nodes.n1.audit.llm_judge.reasonCode).toBe("reviewer_credential_absent");
  });

  it("GET /state keeps an intentional Layer-2 skip distinct", async () => {
    const executionId = "exec_dash_skip";
    server = await spawnServer(executionId, [
      { event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", goal: "Skipped audit", risk_level: "L2", node_count: 2, nodes: ["n1", "n2"] },
      { event: "NODE_STARTED", seq: 2, ts: "2026-01-01T00:00:01Z", node_id: "n1", node_name: "Step one", node_type: "implement", model: "claude-sonnet-4-6" },
      { event: "NODE_COMPLETED", seq: 3, ts: "2026-01-01T00:00:02Z", node_id: "n1", status: "success", tokens_used: 100 },
      { event: "AUDIT_PASS", seq: 4, ts: "2026-01-01T00:00:03Z", node_id: "n1", audit_layer: "static", required_layers: ["static", "llm_judge"] },
      { event: "AUDIT_SKIPPED", seq: 5, ts: "2026-01-01T00:00:04Z", node_id: "n1", audit_layer: "llm_judge", verification_state: "SKIPPED", reason_code: "policy_layer2_not_required", required_layers: ["static", "llm_judge"], layers_run: ["static", "llm_judge"] },
      { event: "EXECUTION_COMPLETED", seq: 6, ts: "2026-01-01T00:00:05Z", nodes_completed: 1, nodes_failed: 0 },
    ]);
    const resp = await httpRequest(server.url + "/state");
    const json = resp.json as Record<string, any>;
    expect(json.nodes.n1.audit.llm_judge.verificationState).toBe("SKIPPED");
    expect(json.nodes.n1.audit.llm_judge.reasonCode).toBe("policy_layer2_not_required");
  });

  // ── 6. POST /approve returns 400 for wrong executionId ───────────────────
  it("POST /approve returns 400 for wrong executionId", async () => {
    server = await spawnServer(TEST_EXEC_ID, []);
    const resp = await httpRequest(server.url + "/approve", {
      method: "POST",
      body: JSON.stringify({ executionId: "wrong_exec", decision: "go" }),
    });
    expect(resp.status).toBe(400);
    const json = resp.json as Record<string, unknown>;
    expect(json.error).toBe("wrong_execution_id");
  });

  // ── 7. POST /approve returns 400 for invalid decision ────────────────────
  it("POST /approve returns 400 for invalid decision value", async () => {
    server = await spawnServer(TEST_EXEC_ID, []);
    const resp = await httpRequest(server.url + "/approve", {
      method: "POST",
      body: JSON.stringify({ executionId: TEST_EXEC_ID, decision: "maybe" }),
    });
    expect(resp.status).toBe(400);
  });

  // ── 8. POST /approve writes O_EXCL approval file on "go" ─────────────────
  it("POST /approve 'go' creates the approval file", async () => {
    server = await spawnServer(TEST_EXEC_ID, [PLAN_CREATED_EVENT], {}, true);
    writeDecisionRecord(server.tmpDir, TEST_EXEC_ID);
    const challengeId = await obtainChallenge(server.url, "go");
    const resp = await httpRequest(server.url + "/approve", {
      method: "POST",
      body: JSON.stringify({ executionId: TEST_EXEC_ID, decision: "go", challengeId }),
    });
    expect(resp.status).toBe(200);
    const json = resp.json as Record<string, unknown>;
    expect(json.accepted).toBe(true);
    expect(json.decision).toBe("go");

    // Verify file was created
    const appFile = join(server.tmpDir, ".aegis", "approvals", `${TEST_EXEC_ID}.json`);
    expect(existsSync(appFile)).toBe(true);
    const record = JSON.parse(readFileSync(appFile, "utf8")) as Record<string, unknown>;
    expect(record.decision).toBe("go");
    expect(record.source).toBe("dashboard");
  });

  // ── 9. POST /approve returns 409 if phase is no longer review ───────────
  it("POST /approve returns 409 on second call (already decided)", async () => {
    server = await spawnServer(TEST_EXEC_ID, [PLAN_CREATED_EVENT], {}, true);
    writeDecisionRecord(server.tmpDir, TEST_EXEC_ID);
    // First call: go through challenge flow → 200 (phase transitions to executing).
    const challengeId = await obtainChallenge(server.url, "go");
    await httpRequest(server.url + "/approve", {
      method: "POST",
      body: JSON.stringify({ executionId: TEST_EXEC_ID, decision: "go", challengeId }),
    });
    // Second call: a decision is recorded; the core gate refuses on finality → 409.
    const resp = await httpRequest(server.url + "/approve", {
      method: "POST",
      body: JSON.stringify({ executionId: TEST_EXEC_ID, decision: "abort" }),
    });
    expect(resp.status).toBe(409);
    const json = resp.json as Record<string, unknown>;
    expect(json.error).toBe("already_decided");
  });

  // ── 10. POST /approve "abort" also writes approval file ───────────────────
  it("POST /approve 'abort' creates the approval file with abort decision", async () => {
    server = await spawnServer(TEST_EXEC_ID, [PLAN_CREATED_EVENT], {}, true);
    writeDecisionRecord(server.tmpDir, TEST_EXEC_ID);
    const challengeId = await obtainChallenge(server.url, "abort");
    const resp = await httpRequest(server.url + "/approve", {
      method: "POST",
      body: JSON.stringify({ executionId: TEST_EXEC_ID, decision: "abort", challengeId }),
    });
    expect(resp.status).toBe(200);
    const appFile = join(server.tmpDir, ".aegis", "approvals", `${TEST_EXEC_ID}.json`);
    const record = JSON.parse(readFileSync(appFile, "utf8")) as Record<string, unknown>;
    expect(record.decision).toBe("abort");
  });

  // ── 11. GET /state reflects node states from NODE_STARTED ─────────────────
  it("GET /state shows RUNNING node after NODE_STARTED event", async () => {
    server = await spawnServer(TEST_EXEC_ID, [
      { event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", goal: "Test plan", risk_level: "L1", node_count: 2, nodes: ["n1","n2"] },
      { event: "NODE_STARTED", seq: 2, ts: "2026-01-01T00:00:01Z", node_id: "n1", node_name: "Step one", node_type: "research", model: "claude-sonnet-4-6", model_source: "default" },
    ]);
    const resp = await httpRequest(server.url + "/state");
    const json = resp.json as Record<string, unknown>;
    const nodes = json.nodes as Record<string, Record<string, unknown>>;
    // n1 should be RUNNING if the reducer processed the event
    if (nodes?.n1) {
      expect(nodes.n1.status).toBe("RUNNING");
    }
    // Governance Contract Corrective: a run whose node has STARTED is executing,
    // not awaiting a plan decision. `phase` previously derived from the presence
    // of an approval FILE, so this asserted "review" for a run that was already
    // running — the same defect that let a failed+blocked run render an approval
    // gate. It now derives from the runtime's own audit events (EXECUTION_STARTED
    // / SCHEDULE_DECISION), with "a node left PENDING" as the pre-EXECUTION_STARTED
    // fallback. See src/governance-contract-corrective.test.ts (STATUS-01).
    //
    // This also tightens the CS-07 approval guard rather than loosening it:
    // /challenge and /approve both refuse unless phase === "review".
    expect(json.phase).toBe("executing");
  });

  // ── 12. GET /state shows phase "executing" after "go" approval ────────────
  // WP-3 (F3): an approval decision with no execution evidence is "approved",
  // not "executing". Before WP-3 this asserted "executing".
  it("POST /approve go transitions state.phase to approved (not executing)", async () => {
    server = await spawnServer(TEST_EXEC_ID, [
      { event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", goal: "Test plan", risk_level: "L1", node_count: 2, nodes: ["n1","n2"] },
    ], {}, true);
    writeDecisionRecord(server.tmpDir, TEST_EXEC_ID);
    const challengeId = await obtainChallenge(server.url, "go");
    await httpRequest(server.url + "/approve", {
      method: "POST",
      body: JSON.stringify({ executionId: TEST_EXEC_ID, decision: "go", challengeId }),
    });
    const resp = await httpRequest(server.url + "/state");
    const json = resp.json as Record<string, unknown>;
    expect(json.phase).toBe("approved");
    expect(json.lifecycle).not.toBe("running");
  });

  // ── 13. GET /events returns text/event-stream content-type ────────────────
  it("GET /events returns SSE content-type header", async () => {
    server = await spawnServer(TEST_EXEC_ID, []);
    // Use a raw TCP request to check headers without consuming the stream
    const http = require("http") as typeof import("http");
    const parsed = new URL(server.url + "/events");
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          hostname: parsed.hostname,
          port: Number(parsed.port),
          path: "/events",
          method: "GET",
        },
        (res) => {
          expect(res.statusCode).toBe(200);
          expect(res.headers["content-type"]).toContain("text/event-stream");
          req.destroy();
          resolve();
        }
      );
      req.on("error", (err: Error) => {
        if ((err as NodeJS.ErrnoException).code === "ECONNRESET") resolve();
        else reject(err);
      });
      req.end();
    });
  });

  // ── 14. GET /events sends a snapshot message ──────────────────────────────
  it("GET /events sends snapshot SSE frame on connect", async () => {
    server = await spawnServer(TEST_EXEC_ID, []);
    const http = require("http") as typeof import("http");
    const parsed = new URL(server.url + "/events");
    const frame = await new Promise<string>((resolve, reject) => {
      const req = http.request(
        { hostname: parsed.hostname, port: Number(parsed.port), path: "/events", method: "GET" },
        (res) => {
          let data = "";
          res.on("data", (chunk: Buffer) => {
            data += chunk.toString();
            // Look for a complete SSE frame
            if (data.includes("data:") && data.includes("\n\n")) {
              req.destroy();
              resolve(data);
            }
          });
          res.on("error", () => resolve(data));
        }
      );
      req.on("error", (err: Error) => {
        if ((err as NodeJS.ErrnoException).code === "ECONNRESET") resolve("");
        else reject(err);
      });
      setTimeout(() => { req.destroy(); resolve(""); }, 2000);
      req.end();
    });
    expect(frame).toContain("data:");
    // Should contain snapshot or event type
    expect(frame.toLowerCase()).toMatch(/snapshot|message/);
  });

  // ── 15. Unknown endpoint returns 404 ─────────────────────────────────────
  it("unknown endpoint returns 404", async () => {
    server = await spawnServer(TEST_EXEC_ID, []);
    const resp = await httpRequest(server.url + "/nonexistent");
    expect(resp.status).toBe(404);
  });

  // ── 16. Server handles POST /approve with malformed JSON ─────────────────
  it("POST /approve returns 400 for malformed JSON body", async () => {
    server = await spawnServer(TEST_EXEC_ID, []);
    const resp = await httpRequest(server.url + "/approve", {
      method: "POST",
      body: "not json at all",
    });
    expect(resp.status).toBe(400);
    const json = resp.json as Record<string, unknown>;
    expect(json.error).toBe("invalid_json");
  });

  // ── 17. CSRF/DNS-rebinding guard (security fix H1) ───────────────────────
  it("POST /approve returns 403 on a cross-origin Origin header", async () => {
    server = await spawnServer(TEST_EXEC_ID, []);
    const resp = await httpRequest(server.url + "/approve", {
      method: "POST",
      headers: { Origin: "http://evil.example.com" },
      body: JSON.stringify({ executionId: TEST_EXEC_ID, decision: "go" }),
    });
    expect(resp.status).toBe(403);
    const json = resp.json as Record<string, unknown>;
    expect(json.error).toBe("forbidden_cross_origin");
    expect(json.reason).toBe("cross-origin request");
  });

  it("POST /approve returns 403 on a non-loopback Host header", async () => {
    server = await spawnServer(TEST_EXEC_ID, []);
    const resp = await httpRequest(server.url + "/approve", {
      method: "POST",
      headers: { Host: "attacker.example.com" },
      body: JSON.stringify({ executionId: TEST_EXEC_ID, decision: "go" }),
    });
    expect(resp.status).toBe(403);
    expect((resp.json as Record<string, unknown>).reason).toBe("invalid Host header");
  });

  it("POST /approve succeeds with a same-origin loopback Origin header", async () => {
    server = await spawnServer(TEST_EXEC_ID, [PLAN_CREATED_EVENT], {}, true);
    writeDecisionRecord(server.tmpDir, TEST_EXEC_ID);
    const challengeId = await obtainChallenge(server.url, "go");
    const resp = await httpRequest(server.url + "/approve", {
      method: "POST",
      headers: { Origin: `http://localhost:${server.port}` },
      body: JSON.stringify({ executionId: TEST_EXEC_ID, decision: "go", challengeId }),
    });
    expect(resp.status).toBe(200);
    expect((resp.json as Record<string, unknown>).accepted).toBe(true);
  });

  it("POST /approve still works for a CLI caller that sends no Origin", async () => {
    server = await spawnServer(TEST_EXEC_ID, [PLAN_CREATED_EVENT], {}, true);
    writeDecisionRecord(server.tmpDir, TEST_EXEC_ID);
    const challengeId = await obtainChallenge(server.url, "go");
    const resp = await httpRequest(server.url + "/approve", {
      method: "POST",
      body: JSON.stringify({ executionId: TEST_EXEC_ID, decision: "go", challengeId }),
    });
    expect(resp.status).toBe(200);
    expect((resp.json as Record<string, unknown>).accepted).toBe(true);
  });
});
