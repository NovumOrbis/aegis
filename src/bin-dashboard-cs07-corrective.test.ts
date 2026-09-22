/**
 * CS-07 corrective tests: one-time approval challenge mechanism and phase-state
 * binding gaps closed by the SEC-1A corrective pass.
 *
 * Covers:
 *   Challenge issuance (canvas mode)  — /api/execution/:id/challenge
 *   Approval with challenge (canvas)  — /approve with challengeId
 *   Detail mode phase check           — /approve in non-review state → 409
 *   Detail mode challenge requirement — /approve without challengeId → 400
 */

import { describe, it, expect, afterEach } from "vitest";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  realpathSync,
  rmSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, spawn } from "child_process";
import http from "http";
import { writeSignedAuditFixture } from "./test-audit-fixtures.js";
import { stampDecision } from "./decision-store.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";
import { dashboardAttribution, unknownAttribution } from "./operator-attribution.js";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const STARTUP_TIMEOUT_MS = 8000;
const HMAC_SECRET = "cs07-corrective-hmac-secret";
const GOOD_TOKEN = "cs07-corrective-good-token";

interface ServerHandle {
  child: ChildProcess;
  url: string;
  tmpDir: string;
}

// ─── spawn helpers ─────────────────────────────────────────────────────────────

function spawnCanvas(
  logLines: object[] = [],
  extraEnv: Record<string, string> = {},
  approvalFixture?: { execId: string },
): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-cs07-corr-"));
    const aegisDir = join(tmpDir, ".aegis");
    mkdirSync(aegisDir, { recursive: true });
    const logPath = join(aegisDir, "audit-log.jsonl");
    const decisionRecord = approvalFixture
      ? makeDecisionRecord(tmpDir, approvalFixture.execId)
      : null;
    const lines = logLines.map((line) =>
      decisionRecord && (line as Record<string, unknown>).execution_id === approvalFixture?.execId &&
        (line as Record<string, unknown>).event === "SCHEDULE_DECISION"
        ? { ...line, plan_hash: decisionRecord.planHash, decision_id: decisionRecord.decisionId }
        : line
    );
    if (decisionRecord) {
      lines.push({
        execution_id: approvalFixture!.execId,
        event: "SCHEDULE_DECISION",
        gate: "plan_approval",
        outcome: "pending",
        plan_hash: decisionRecord.planHash,
        decision_id: decisionRecord.decisionId,
      });
    }
    writeSignedAuditFixture(logPath, lines, HMAC_SECRET);
    writeFileSync(join(aegisDir, "keyfile"), HMAC_SECRET, { mode: 0o600 });
    if (decisionRecord) {
      const decisionsDir = join(aegisDir, "decisions");
      mkdirSync(decisionsDir, { recursive: true });
      writeFileSync(join(decisionsDir, `${approvalFixture!.execId}.json`), JSON.stringify(decisionRecord));
    }

    const child = spawn(process.execPath, [SERVER_BIN, "--canvas", "--no-open"], {
      cwd: tmpDir,
      env: {
        ...process.env,
        AEGIS_AUDIT_LOG: logPath,
        AEGIS_HMAC_SECRET: HMAC_SECRET,
        AEGIS_DASHBOARD_TOKEN: GOOD_TOKEN,
        PATH: process.env.PATH ?? "",
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("canvas startup timed out"));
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
            resolve({ child, url: info.url, tmpDir });
            return;
          }
        } catch { /* non-JSON */ }
      }
    });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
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
    },
    requireExecutionApproval: true,
    executor: "claude" as const,
    approvedExecutor: resolveLocalExecutorIdentity({ command: process.execPath }),
    projectIdentity: { name: "default", canonicalRoot },
    policySource: {
      path: join(canonicalRoot, "policy.json"), present: false, sha256: null, signature: "absent" as const,
    },
    providerEndpoints: {},
    rationale: "canvas approval fixture",
    decidedAt: "2026-01-01T00:00:00Z",
  }, `hash_${execId}`);
}

function spawnDetail(
  execId: string,
  extraEnv: Record<string, string> = {}
): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-cs07-detail-"));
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
        PATH: process.env.PATH ?? "",
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("detail startup timed out"));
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
            resolve({ child, url: info.url, tmpDir });
            return;
          }
        } catch { /* non-JSON */ }
      }
    });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

// ─── HTTP helpers ──────────────────────────────────────────────────────────────

function httpPost(
  base: string,
  urlPath: string,
  body: string,
  extraHeaders: Record<string, string> = {}
): Promise<{ status: number; json: unknown }> {
  const parsed = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: urlPath,
        method: "POST",
        headers: { "Content-Type": "application/json", ...extraHeaders },
      },
      (res) => {
        let buf = "";
        res.on("data", (c) => { buf += c; });
        res.on("end", () => {
          let json: unknown = null;
          try { json = JSON.parse(buf); } catch { /* non-JSON */ }
          resolve({ status: res.statusCode ?? 0, json });
        });
      }
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

function httpGet(
  base: string,
  urlPath: string,
  extraHeaders: Record<string, string> = {}
): Promise<{ status: number; json: unknown }> {
  const parsed = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: urlPath,
        method: "GET",
        headers: extraHeaders,
      },
      (res) => {
        let buf = "";
        res.on("data", (c) => { buf += c; });
        res.on("end", () => {
          let json: unknown = null;
          try { json = JSON.parse(buf); } catch { /* non-JSON */ }
          resolve({ status: res.statusCode ?? 0, json });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

function goodHeaders(): Record<string, string> {
  return {
    "Authorization": `Bearer ${GOOD_TOKEN}`,
    "X-Aegis-Request": "1",
  };
}

async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 30,
  gapMs = 100
): Promise<T> {
  let last = await fn();
  for (let i = 0; i < tries && !ok(last); i++) {
    await new Promise((r) => setTimeout(r, gapMs));
    last = await fn();
  }
  return last;
}

// ─── Canvas challenge route tests ──────────────────────────────────────────────

describe("CS-07 corrective: canvas challenge issuance", () => {
  let server: ServerHandle | null = null;

  afterEach(() => {
    if (server) {
      try { server.child.kill("SIGTERM"); } catch { /* ignore */ }
      try { rmSync(server.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      server = null;
    }
  });

  it("CS-07-CH1: POST /api/execution/:id/challenge without auth → 401", async () => {
    server = await spawnCanvas([
      { execution_id: "exec_ch1", event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", goal: "g", risk_level: "L1", nodes: [] },
    ]);
    const { status, json } = await httpPost(
      server.url,
      "/api/execution/exec_ch1/challenge",
      JSON.stringify({ action: "go" }),
      { "X-Aegis-Request": "1" }
    );
    expect(status).toBe(401);
    expect((json as Record<string, unknown>).error).toBe("unauthorized");
  });

  it("CS-07-CH2: POST /api/execution/:id/challenge for unknown execution → 404", async () => {
    server = await spawnCanvas();
    const { status, json } = await httpPost(
      server.url,
      "/api/execution/exec_never_seen/challenge",
      JSON.stringify({ action: "go" }),
      goodHeaders()
    );
    expect(status).toBe(404);
    expect((json as Record<string, unknown>).error).toBe("execution_not_found");
  });

  it("CS-07-CH3: POST /api/execution/:id/challenge for executing phase → 409", async () => {
    server = await spawnCanvas([
      { execution_id: "exec_running", event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", goal: "g", risk_level: "L1", nodes: [] },
      { execution_id: "exec_running", event: "NODE_STARTED", seq: 2, ts: "2026-01-01T00:00:01Z", node_id: "n1", node_name: "Step", node_type: "research", model: "claude-sonnet-4-6" },
    ]);
    await poll(
      () => httpGet(server!.url, "/api/canvas", goodHeaders()),
      (r) => !!(r.json as Record<string, unknown> | null)?.executions
    );
    const { status, json } = await httpPost(
      server.url,
      "/api/execution/exec_running/challenge",
      JSON.stringify({ action: "go" }),
      goodHeaders()
    );
    expect(status).toBe(409);
    expect((json as Record<string, unknown>).error).toBe("not_waiting_for_approval");
  });

  it("CS-07-CH4: POST /api/execution/:id/challenge with invalid action → 400", async () => {
    server = await spawnCanvas([
      { execution_id: "exec_ch4", event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", goal: "g", risk_level: "L1", nodes: ["n1"] },
    ], {}, { execId: "exec_ch4" });
    await poll(
      () => httpGet(server!.url, "/api/canvas", goodHeaders()),
      (r) => !!(r.json as Record<string, unknown> | null)?.executions
    );
    const { status, json } = await httpPost(
      server.url,
      "/api/execution/exec_ch4/challenge",
      JSON.stringify({ action: "maybe" }),
      goodHeaders()
    );
    expect(status).toBe(400);
    expect((json as Record<string, unknown>).error).toBe("invalid_action");
  });

  it("CS-07-CH5: POST /api/execution/:id/challenge with decision record → 200 returns challengeId", async () => {
    server = await spawnCanvas([
      { execution_id: "exec_ch5", event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", goal: "g", risk_level: "L1", nodes: ["n1"] },
    ], {}, { execId: "exec_ch5" });
    await poll(
      () => httpGet(server!.url, "/api/canvas", goodHeaders()),
      (r) => !!(r.json as Record<string, unknown> | null)?.executions
    );
    const { status, json } = await httpPost(
      server.url,
      "/api/execution/exec_ch5/challenge",
      JSON.stringify({ action: "go" }),
      goodHeaders()
    );
    expect(status).toBe(200);
    const { challengeId } = json as Record<string, unknown>;
    expect(typeof challengeId).toBe("string");
    expect((challengeId as string).length).toBe(64);
    expect(/^[0-9a-f]{64}$/.test(challengeId as string)).toBe(true);
  });
});

// ─── Canvas approval challenge verification tests ──────────────────────────────

describe("CS-07 corrective: canvas approval requires challenge", () => {
  let server: ServerHandle | null = null;

  afterEach(() => {
    if (server) {
      try { server.child.kill("SIGTERM"); } catch { /* ignore */ }
      try { rmSync(server.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      server = null;
    }
  });

  async function spawnReviewCanvas(execId: string) {
    const s = await spawnCanvas([
      { execution_id: execId, event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", goal: "g", risk_level: "L1", nodes: ["n1"] },
    ], {}, { execId });
    await poll(
      () => httpPost(s.url, "/api/canvas", "{}", goodHeaders()),
      (r) => !!(r.json as Record<string, unknown> | null)?.executions
    );
    return s;
  }

  it("CS-07-A1: POST /approve without challengeId → 400 missing_challenge", async () => {
    server = await spawnReviewCanvas("exec_a1");
    const { status, json } = await httpPost(
      server.url,
      "/approve",
      JSON.stringify({ executionId: "exec_a1", decision: "go" }),
      goodHeaders()
    );
    expect(status).toBe(400);
    expect((json as Record<string, unknown>).error).toBe("missing_challenge");
  });

  it("CS-07-A2: POST /approve with malformed challengeId → 400 missing_challenge", async () => {
    server = await spawnReviewCanvas("exec_a2");
    const { status, json } = await httpPost(
      server.url,
      "/approve",
      JSON.stringify({ executionId: "exec_a2", decision: "go", challengeId: "not-hex" }),
      goodHeaders()
    );
    expect(status).toBe(400);
    expect((json as Record<string, unknown>).error).toBe("missing_challenge");
  });

  it("CS-07-A3: POST /approve with unknown challengeId → 409 challenge_not_found", async () => {
    server = await spawnReviewCanvas("exec_a3");
    const fakeId = "a".repeat(64);
    const { status, json } = await httpPost(
      server.url,
      "/approve",
      JSON.stringify({ executionId: "exec_a3", decision: "go", challengeId: fakeId }),
      goodHeaders()
    );
    expect(status).toBe(409);
    expect((json as Record<string, unknown>).error).toBe("challenge_not_found");
  });

  it("CS-07-A4: POST /approve with wrong-action challenge → 409 challenge_action_mismatch", async () => {
    server = await spawnReviewCanvas("exec_a4");
    // Issue challenge for "abort" but approve with "go".
    const chResp = await httpPost(
      server.url,
      "/api/execution/exec_a4/challenge",
      JSON.stringify({ action: "abort" }),
      goodHeaders()
    );
    expect(chResp.status).toBe(200);
    const { challengeId } = chResp.json as Record<string, unknown>;

    const { status, json } = await httpPost(
      server.url,
      "/approve",
      JSON.stringify({ executionId: "exec_a4", decision: "go", challengeId }),
      goodHeaders()
    );
    expect(status).toBe(409);
    expect((json as Record<string, unknown>).error).toBe("challenge_action_mismatch");
  });

  it("CS-07-A5: POST /approve replaying a used challenge → 409, challenge consumed", async () => {
    server = await spawnReviewCanvas("exec_a5");
    // Issue a challenge.
    const chResp = await httpPost(
      server.url,
      "/api/execution/exec_a5/challenge",
      JSON.stringify({ action: "go" }),
      goodHeaders()
    );
    expect(chResp.status).toBe(200);
    const { challengeId } = chResp.json as Record<string, unknown>;

    // Use it once (succeeds).
    const first = await httpPost(
      server.url,
      "/approve",
      JSON.stringify({ executionId: "exec_a5", decision: "go", challengeId }),
      goodHeaders()
    );
    expect(first.status).toBe(200);

    expect(existsSync(join(server.tmpDir, ".aegis", "challenges", `${challengeId}.used`))).toBe(true);

    // Second use. The core approval gate (ADR-007 G1) refuses on finality
    // before the challenge-used check is reached.
    const second = await httpPost(
      server.url,
      "/approve",
      JSON.stringify({ executionId: "exec_a5", decision: "go", challengeId }),
      goodHeaders()
    );
    expect(second.status).toBe(409);
    expect((second.json as Record<string, unknown>).error).toBe("already_decided");
  });

  it("CS-07-A6: challenge → approve happy path → 200 accepted", async () => {
    server = await spawnReviewCanvas("exec_a6");
    const chResp = await httpPost(
      server.url,
      "/api/execution/exec_a6/challenge",
      JSON.stringify({ action: "go" }),
      goodHeaders()
    );
    expect(chResp.status).toBe(200);
    const { challengeId } = chResp.json as Record<string, unknown>;

    const { status, json } = await httpPost(
      server.url,
      "/approve",
      JSON.stringify({ executionId: "exec_a6", decision: "go", challengeId }),
      goodHeaders()
    );
    expect(status).toBe(200);
    expect((json as Record<string, unknown>).accepted).toBe(true);
  });

  it("G4-R2: already-decided denial projects approval attribution without secrets", async () => {
    const execId = "exec_g4_denial_projection";
    server = await spawnCanvas([
      { execution_id: execId, event: "PLAN_CREATED", seq: 1, ts: "2026-01-01T00:00:00Z", goal: "g", risk_level: "L1", nodes: ["n1"] },
    ], {}, { execId });
    await poll(
      () => httpGet(server!.url, "/api/canvas", goodHeaders()),
      (r) => !!(r.json as Record<string, unknown> | null)?.executions
    );

    const decision = makeDecisionRecord(server.tmpDir, execId);
    const approvalsDir = join(server.tmpDir, ".aegis", "approvals");
    mkdirSync(approvalsDir, { recursive: true });
    writeFileSync(join(approvalsDir, `${execId}.json`), JSON.stringify({
      decision: "go",
      source: "dashboard",
      decidedAt: "2026-01-01T00:00:00.000Z",
      planHash: decision.planHash,
      decisionId: decision.decisionId,
      operator_fingerprint: "fp-secret-should-not-leak",
      sessionFingerprint: "session-secret-should-not-leak",
      attribution: {
        version: 1,
        requested_by: unknownAttribution(),
        decided_by: dashboardAttribution("dashboard_shared_bearer"),
      },
    }));

    const response = await httpPost(
      server.url,
      "/approve",
      JSON.stringify({ executionId: execId, decision: "go" }),
      goodHeaders(),
    );
    expect(response.status).toBe(409);
    const serialized = JSON.stringify(response.json);
    expect((response.json as Record<string, unknown>).error).toBe("already_decided");
    expect(serialized).not.toMatch(/operator_fingerprint|sessionFingerprint|fp-secret|session-secret|dashboard_shared_bearer|bearer|cookie|token/i);
    expect((response.json as Record<string, any>).existing?.attribution?.decidedBy).toMatchObject({
      actorKind: "unknown",
      evidence: "shared_credential",
      display: "Dashboard credential context",
    });
    expect(readFileSync(join(approvalsDir, `${execId}.json`), "utf8")).toContain("fp-secret-should-not-leak");
  });
});

// ─── Detail mode tests ─────────────────────────────────────────────────────────

describe("CS-07 corrective: detail mode phase check and challenge requirement", () => {
  let server: ServerHandle | null = null;

  afterEach(() => {
    if (server) {
      try { server.child.kill("SIGTERM"); } catch { /* ignore */ }
      try { rmSync(server.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      server = null;
    }
  });

  it("CS-07-D1: detail mode POST /approve with empty audit log → 409 no_execution_evidence", async () => {
    // CS-07 Final Corrective: positive-evidence check fires before the challenge
    // format check, so an empty audit log is rejected at the evidence gate.
    server = await spawnDetail("exec_d1");
    const { status, json } = await httpPost(
      server.url,
      "/approve",
      JSON.stringify({ executionId: "exec_d1", decision: "go" }),
      goodHeaders()
    );
    expect(status).toBe(409);
    expect((json as Record<string, unknown>).error).toBe("no_execution_evidence");
  });

  it("CS-07-D2: detail mode POST /challenge with empty audit log → 409 no_execution_evidence", async () => {
    // CS-07 Final Corrective: positive-evidence check fires before the decision-record
    // check, so an empty audit log is rejected at the evidence gate.
    server = await spawnDetail("exec_d2");
    const { status, json } = await httpPost(
      server.url,
      "/challenge",
      JSON.stringify({ action: "go" }),
      goodHeaders()
    );
    expect(status).toBe(409);
    expect((json as Record<string, unknown>).error).toBe("no_execution_evidence");
  });
});
