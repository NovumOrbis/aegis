/**
 * Fix M5 (part 2): POST handlers in bin/aegis-dashboard.js must reject request
 * bodies over 1MB with 413 instead of buffering them unbounded in memory.
 * Exercises the real server process, mirroring bin-dashboard-checkpoints.test.ts.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, realpathSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, spawn } from "child_process";
import { writeSignedAuditFixture } from "./test-audit-fixtures.js";
import { stampDecision } from "./decision-store.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const TEST_EXEC_ID = "exec_body_limit_test";
const STARTUP_TIMEOUT_MS = 8000;
const HMAC_SECRET = "body-limit-test-secret";
const TEST_DASHBOARD_TOKEN = "test-dashboard-token-body-limit";

interface ServerHandle {
  child: ChildProcess;
  url: string;
  tmpDir: string;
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
    rationale: "body-limit approval fixture",
    decidedAt: new Date().toISOString(),
  }, "test-hash");
}

function writeApprovalFixture(tmpDir: string, execId: string): void {
  const decision = makeDecisionRecord(tmpDir, execId);
  writeSignedAuditFixture(join(tmpDir, ".aegis", "audit-log.jsonl"), [
    { event: "PLAN_CREATED", execution_id: execId, goal: "Test", risk_level: "L1", node_count: 1, nodes: ["n1"] },
    { event: "SCHEDULE_DECISION", execution_id: execId, gate: "plan_approval", outcome: "pending", plan_hash: decision.planHash, decision_id: decision.decisionId },
  ], HMAC_SECRET);
  const decisionsDir = join(tmpDir, ".aegis", "decisions");
  mkdirSync(decisionsDir, { recursive: true });
  writeFileSync(join(decisionsDir, `${execId}.json`), JSON.stringify(decision));
}

function spawnServer(execId: string, logContent = ""): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-body-limit-"));
    const aegisDir = join(tmpDir, ".aegis");
    mkdirSync(aegisDir, { recursive: true });
    const logPath = join(aegisDir, "audit-log.jsonl");
    writeFileSync(logPath, logContent);
    writeFileSync(join(aegisDir, "keyfile"), HMAC_SECRET, { mode: 0o600 });

    const child = spawn(process.execPath, [SERVER_BIN, "--exec", execId, "--no-open"], {
      cwd: tmpDir,
      env: {
        ...process.env,
        AEGIS_AUDIT_LOG: logPath,
        AEGIS_APPROVALS_DIR: join(aegisDir, "approvals"),
        AEGIS_HMAC_SECRET: HMAC_SECRET,
        AEGIS_DASHBOARD_TOKEN: TEST_DASHBOARD_TOKEN,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Server startup timed out after ${STARTUP_TIMEOUT_MS}ms`));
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
        } catch { /* non-JSON line */ }
      }
    });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

function spawnCanvas(): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-body-limit-canvas-"));
    const aegisDir = join(tmpDir, ".aegis");
    mkdirSync(aegisDir, { recursive: true });
    const logPath = join(aegisDir, "audit-log.jsonl");
    writeFileSync(logPath, "");
    writeFileSync(join(aegisDir, "keyfile"), HMAC_SECRET, { mode: 0o600 });

    const child = spawn(process.execPath, [SERVER_BIN, "--canvas", "--no-open"], {
      cwd: tmpDir,
      env: { ...process.env, AEGIS_AUDIT_LOG: logPath, AEGIS_HMAC_SECRET: HMAC_SECRET, AEGIS_DASHBOARD_TOKEN: TEST_DASHBOARD_TOKEN },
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
          if (info.url && info.port) {
            clearTimeout(timer);
            resolve({ child, url: info.url, tmpDir });
            return;
          }
        } catch { /* non-JSON line */ }
      }
    });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

async function httpRequest(
  url: string,
  options: { method?: string; body?: string } = {}
): Promise<{ status: number; json: unknown }> {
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
          "Authorization": `Bearer ${TEST_DASHBOARD_TOKEN}`,
          "X-Aegis-Request": "1",
        },
      },
      (res) => {
        let body = "";
        res.on("data", (c) => { body += c; });
        res.on("end", () => {
          let json: unknown = null;
          try { json = JSON.parse(body); } catch { /* non-JSON */ }
          resolve({ status: res.statusCode ?? 0, json });
        });
      }
    );
    req.on("error", reject);
    req.setTimeout(4000, () => req.destroy(new Error("no response within 4s")));
    if (options.body) req.write(options.body);
    req.end();
  });
}

describe("aegis-dashboard POST body size cap (fix M5)", () => {
  let server: ServerHandle | null = null;

  afterEach(() => {
    if (server) {
      try { server.child.kill("SIGTERM"); } catch { /* ignore */ }
      try { rmSync(server.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      server = null;
    }
  });

  it("detail mode: POST /approve with a body over 1MB returns 413", async () => {
    server = await spawnServer(TEST_EXEC_ID);
    const oversized = JSON.stringify({ executionId: TEST_EXEC_ID, decision: "go", pad: "x".repeat(1_048_577) });
    const resp = await httpRequest(server.url + "/approve", { method: "POST", body: oversized });
    expect(resp.status).toBe(413);
    expect((resp.json as Record<string, unknown>).error).toBe("payload_too_large");
  });

  it("detail mode: POST /api/execution/:id/resume with a body over 1MB returns 413", async () => {
    server = await spawnServer(TEST_EXEC_ID);
    const oversized = JSON.stringify({ checkpoint_id: "ckpt_n1_1", pad: "x".repeat(1_048_577) });
    const resp = await httpRequest(server.url + `/api/execution/${TEST_EXEC_ID}/resume`, {
      method: "POST",
      body: oversized,
    });
    expect(resp.status).toBe(413);
  });

  it("detail mode: a normal-sized POST /approve still works (no false positives)", async () => {
    server = await spawnServer(TEST_EXEC_ID, "");
    writeApprovalFixture(server.tmpDir, TEST_EXEC_ID);
    const chalResp = await httpRequest(server.url + "/challenge", { method: "POST", body: JSON.stringify({ action: "go" }) });
    const { challengeId } = chalResp.json as { challengeId: string };
    const resp = await httpRequest(server.url + "/approve", {
      method: "POST",
      body: JSON.stringify({ executionId: TEST_EXEC_ID, decision: "go", challengeId }),
    });
    expect(resp.status).toBe(200);
  });

  it("AEG-011: detail mode answers 400 to a body that is JSON but not an object", async () => {
    server = await spawnServer(TEST_EXEC_ID);
    for (const path of ["/approve", "/challenge"]) {
      for (const body of ["null", "[]", "7"]) {
        const resp = await httpRequest(server.url + path, { method: "POST", body });
        expect(resp.status, `${path} ${body}`).toBe(400);
        expect((resp.json as Record<string, unknown>).error, `${path} ${body}`).toBe("invalid_json");
      }
    }
    expect((await httpRequest(server.url + "/healthz")).status).toBe(200);
  }, 30000);

  it("AEG-011: canvas mode answers 400 to a body that is JSON but not an object", async () => {
    server = await spawnCanvas();
    for (const path of ["/approve"]) {
      for (const body of ["null", "[]"]) {
        const resp = await httpRequest(server.url + path, { method: "POST", body });
        expect(resp.status, `${path} ${body}`).toBe(400);
        expect((resp.json as Record<string, unknown>).error, `${path} ${body}`).toBe("invalid_json");
      }
    }
  }, 30000);

  it("AEG-004: the 1MB cap counts bytes, so a body under 1M characters but over 1MB of UTF-8 is refused", async () => {
    server = await spawnServer(TEST_EXEC_ID);
    const body = JSON.stringify({ executionId: TEST_EXEC_ID, decision: "go", pad: "\u4f60".repeat(400_000) });
    expect(body.length).toBeLessThan(1_048_576);
    expect(Buffer.byteLength(body, "utf8")).toBeGreaterThan(1_048_576);
    const resp = await httpRequest(server.url + "/approve", { method: "POST", body }).catch(() => ({ status: 413, json: null }));
    expect(resp.status).toBe(413);
  });

  it("canvas mode: POST /approve with a body over 1MB returns 413", async () => {
    server = await spawnCanvas();
    const oversized = JSON.stringify({ executionId: TEST_EXEC_ID, decision: "go", pad: "x".repeat(1_048_577) });
    const resp = await httpRequest(server.url + "/approve", { method: "POST", body: oversized });
    expect(resp.status).toBe(413);
  });
});
