import { describe, it, expect, afterEach } from "vitest";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { createHash } from "crypto";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, spawn } from "child_process";
import { AuditLog } from "./audit-log.js";
import { recordAcceptance } from "./acceptance-record.js";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const HMAC_SECRET = "g7-a-dashboard-acceptance-secret";
const DASHBOARD_TOKEN = "g7-a-dashboard-token";
const EXECUTION_ID = "exec_g7_a_acceptance";
const STARTUP_TIMEOUT_MS = 8_000;

interface ServerHandle {
  child: ChildProcess;
  url: string;
  tmpDir: string;
  logPath: string;
}

type DashboardMode = "canvas" | "detail";

interface HttpOptions {
  method?: string;
  body?: string;
  headers?: Record<string, string | undefined>;
}

function artifactDigest(label: string): string {
  return createHash("sha256").update(label, "utf8").digest("hex");
}

function writeExecutionFixture(
  tmpDir: string,
  executions: Array<{ id: string; verified?: boolean; completed?: boolean }>,
): string {
  const aegisDir = join(tmpDir, ".aegis");
  mkdirSync(aegisDir, { recursive: true });
  const logPath = join(aegisDir, "audit-log.jsonl");
  const log = new AuditLog(logPath, HMAC_SECRET);
  for (const execution of executions) {
    const digest = artifactDigest(execution.id);
    log.append("PLAN_CREATED", execution.id, {
      goal: "G7-A server adapter fixture",
      risk_level: "L1",
      node_count: 1,
      nodes: ["node_1"],
      approved_by: "auto",
    });
    log.append("NODE_COMPLETED", execution.id, {
      node_id: "node_1",
      output_path: join(tmpDir, "outputs", `${execution.id}.txt`),
      output_sha256: digest,
      output_bytes: 16,
    });
    if (execution.verified !== false) {
      log.append("AUDIT_PASS", execution.id, {
        node_id: "node_1",
        audit_layer: "llm_judge",
        required_layers: ["llm_judge"],
        verification_state: "VERIFIED",
        reason_code: "verified_pass",
      });
    }
    if (execution.completed !== false) log.append("EXECUTION_COMPLETED", execution.id, {});
  }
  writeFileSync(join(aegisDir, "keyfile"), HMAC_SECRET, { mode: 0o600 });
  return logPath;
}

function currentReviewTarget(logPath: string, executionId: string, tmpDir: string) {
  const copyPath = join(tmpDir, `${executionId}-target-copy.jsonl`);
  copyFileSync(logPath, copyPath);
  try {
    const copy = new AuditLog(copyPath, HMAC_SECRET);
    const record = recordAcceptance(copy, {
      target_execution: executionId,
      target_artifact: { node_id: "node_1" },
      evaluation_kind: "diagnostic",
      evaluation_result: "acknowledged",
    }).record;
    return {
      target_artifact: {
        artifact_id: record.target_artifact.artifact_id,
        artifact_digest: record.target_artifact.artifact_digest,
      },
      target_snapshot: { snapshot_digest: record.target_snapshot.snapshot_digest },
    };
  } finally {
    rmSync(copyPath, { force: true });
  }
}

function bodyFor(action: "accept" | "reject", target: ReturnType<typeof currentReviewTarget>) {
  return JSON.stringify({ action, review_target: target });
}

function spawnDashboard(
  executions: Array<{ id: string; verified?: boolean; completed?: boolean }>,
  mode: DashboardMode = "canvas",
  detailExecutionId = EXECUTION_ID,
): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir = join(tmpdir(), `aegis-g7-a-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    mkdirSync(tmpDir, { recursive: true });
    const logPath = writeExecutionFixture(tmpDir, executions);
    const aegisRoot = join(tmpDir, ".aegis");
    const child = spawn(process.execPath, [SERVER_BIN, ...(mode === "canvas" ? ["--canvas"] : ["--exec", detailExecutionId]), "--no-open"], {
      cwd: tmpDir,
      env: {
        ...process.env,
        AEGIS_ROOT: aegisRoot,
        AEGIS_AUDIT_LOG: logPath,
        AEGIS_HMAC_SECRET: HMAC_SECRET,
        AEGIS_DASHBOARD_TOKEN: DASHBOARD_TOKEN,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`server startup timed out after ${STARTUP_TIMEOUT_MS}ms`));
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
            resolve({ child, url: info.url, tmpDir, logPath });
            return;
          }
        } catch {
          // Startup diagnostics are not JSON.
        }
      }
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("exit", (code) => {
      if (code !== 0 && code !== null) {
        clearTimeout(timer);
        reject(new Error(`server exited with code ${code} before starting`));
      }
    });
  });
}

async function httpRequest(url: string, options: HttpOptions = {}): Promise<{ status: number; json: any }> {
  const parsed = new URL(url);
  const http = await import("http");
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${DASHBOARD_TOKEN}`,
      "X-Aegis-Request": "1",
    };
    for (const [key, value] of Object.entries(options.headers ?? {})) {
      if (value === undefined) delete headers[key];
      else headers[key] = value;
    }
    const req = http.request({
      hostname: parsed.hostname,
      port: Number(parsed.port),
      path: parsed.pathname + parsed.search,
      method: options.method ?? "GET",
      headers,
    }, (res) => {
      let body = "";
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        let json: any = null;
        try { json = JSON.parse(body); } catch { /* non-JSON response */ }
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function auditAcceptanceEvents(logPath: string, executionId: string): any[] {
  return new AuditLog(logPath, HMAC_SECRET).read(executionId)
    .filter((event) => event.event === "ACCEPTANCE_RECORDED");
}

describe("ADR-007 G7-A Dashboard acceptance adapter", () => {
  let server: ServerHandle | null = null;

  afterEach(() => {
    if (!server) return;
    try { server.child.kill("SIGTERM"); } catch { /* already stopped */ }
    try { rmSync(server.tmpDir, { recursive: true, force: true }); } catch { /* test temp cleanup */ }
    server = null;
  });

  it("writes fixed outcome mappings through the canonical writer and returns G6 semantics", async () => {
    const rejectId = "exec_g7_a_reject";
    const mixedId = "exec_g7_a_mixed";
    server = await spawnDashboard([{ id: EXECUTION_ID }, { id: rejectId }, { id: mixedId }]);

    const acceptTarget = currentReviewTarget(server.logPath, EXECUTION_ID, server.tmpDir);
    const accepted = await httpRequest(`${server.url}/api/execution/${EXECUTION_ID}/acceptance`, {
      method: "POST",
      body: bodyFor("accept", acceptTarget),
    });
    expect(accepted.status).toBe(201);
    expect(accepted.json.recorded.evaluationKind).toBe("outcome");
    expect(accepted.json.recorded.evaluationResult).toBe("accepted_by_evaluator");
    expect(accepted.json.governance.acceptance.semantic.status).toBe("accepted_outcome_evaluation");
    expect(accepted.json.governance.acceptance.winner).toBeNull();
    expect(accepted.json.governance.acceptance.records[0].evaluationResult).toBe("accepted_by_evaluator");
    expect(accepted.json.recorded.attribution).toMatchObject({ sourceContext: "dashboard", evidence: "shared_credential" });
    expect(auditAcceptanceEvents(server.logPath, EXECUTION_ID)).toHaveLength(1);

    const rejectTarget = currentReviewTarget(server.logPath, rejectId, server.tmpDir);
    const rejected = await httpRequest(`${server.url}/api/execution/${rejectId}/acceptance`, {
      method: "POST",
      body: bodyFor("reject", rejectTarget),
    });
    expect(rejected.status).toBe(201);
    expect(rejected.json.recorded.evaluationKind).toBe("outcome");
    expect(rejected.json.recorded.evaluationResult).toBe("rejected_by_evaluator");
    expect(rejected.json.governance.acceptance.semantic.status).toBe("rejected_evaluation");

    const mixedTarget = currentReviewTarget(server.logPath, mixedId, server.tmpDir);
    expect((await httpRequest(`${server.url}/api/execution/${mixedId}/acceptance`, {
      method: "POST", body: bodyFor("accept", mixedTarget),
    })).status).toBe(201);
    const mixed = await httpRequest(`${server.url}/api/execution/${mixedId}/acceptance`, {
      method: "POST", body: bodyFor("reject", mixedTarget),
    });
    expect(mixed.status).toBe(201);
    expect(mixed.json.governance.acceptance.semantic.status).toBe("mixed_evaluation");
    expect(mixed.json.governance.acceptance.winner).toBeNull();
    expect(mixed.json.governance.acceptance.records.map((record: any) => record.evaluationResult))
      .toEqual(["accepted_by_evaluator", "rejected_by_evaluator"]);
  });

  it("reuses the mutation boundary and rejects forbidden client authority fields", async () => {
    server = await spawnDashboard([{ id: EXECUTION_ID }]);
    const target = currentReviewTarget(server.logPath, EXECUTION_ID, server.tmpDir);
    const route = `${server.url}/api/execution/${EXECUTION_ID}/acceptance`;

    expect((await httpRequest(route, {
      method: "POST", body: bodyFor("accept", target), headers: { Authorization: undefined },
    })).status).toBe(401);
    expect((await httpRequest(route, {
      method: "POST", body: bodyFor("accept", target), headers: { Origin: "https://evil.example" },
    })).status).toBe(403);
    expect((await httpRequest(route, {
      method: "POST", body: bodyFor("accept", target), headers: { "Content-Type": "text/plain" },
    })).status).toBe(415);
    expect((await httpRequest(route, {
      method: "POST", body: bodyFor("accept", target), headers: { "X-Aegis-Request": undefined },
    })).status).toBe(400);

    const forbidden = JSON.parse(bodyFor("accept", target));
    forbidden.attribution = { actor_kind: "owner" };
    expect((await httpRequest(route, { method: "POST", body: JSON.stringify(forbidden) })).status).toBe(400);
    forbidden.attribution = undefined;
    forbidden.principal = { role: "owner" };
    expect((await httpRequest(route, { method: "POST", body: JSON.stringify(forbidden) })).status).toBe(400);
    forbidden.principal = undefined;
    forbidden.target_audit_seq = 1;
    expect((await httpRequest(route, { method: "POST", body: JSON.stringify(forbidden) })).status).toBe(400);
    forbidden.target_audit_seq = undefined;
    forbidden.evaluation_result = "accepted_by_evaluator";
    expect((await httpRequest(route, { method: "POST", body: JSON.stringify(forbidden) })).status).toBe(400);
    expect(auditAcceptanceEvents(server.logPath, EXECUTION_ID)).toHaveLength(0);
  });

  it("pins the current target and rejects stale, wrong, and unverified assertions without appending", async () => {
    const unverifiedId = "exec_g7_a_unverified";
    const staleId = "exec_g7_a_stale";
    server = await spawnDashboard([{ id: EXECUTION_ID }, { id: unverifiedId, verified: false }, { id: staleId }]);

    const exact = currentReviewTarget(server.logPath, EXECUTION_ID, server.tmpDir);
    const route = `${server.url}/api/execution/${EXECUTION_ID}/acceptance`;
    const wrongArtifact = JSON.parse(bodyFor("accept", exact));
    wrongArtifact.review_target.target_artifact.artifact_id = "artifact:wrong:target";
    expect((await httpRequest(route, { method: "POST", body: JSON.stringify(wrongArtifact) })).status).toBe(409);
    expect(auditAcceptanceEvents(server.logPath, EXECUTION_ID)).toHaveLength(0);

    const wrongDigest = JSON.parse(bodyFor("accept", exact));
    wrongDigest.review_target.target_artifact.artifact_digest = "f".repeat(64);
    expect((await httpRequest(route, { method: "POST", body: JSON.stringify(wrongDigest) })).status).toBe(409);
    expect(auditAcceptanceEvents(server.logPath, EXECUTION_ID)).toHaveLength(0);

    const staleTarget = currentReviewTarget(server.logPath, staleId, server.tmpDir);
    new AuditLog(server.logPath, HMAC_SECRET).append("SPEC_REFINED", staleId, { round: 2 });
    const stale = await httpRequest(`${server.url}/api/execution/${staleId}/acceptance`, {
      method: "POST", body: bodyFor("accept", staleTarget),
    });
    expect(stale.status).toBe(409);
    expect(stale.json.error).toBe("ACCEPTANCE_TARGET_STALE");
    expect(auditAcceptanceEvents(server.logPath, staleId)).toHaveLength(0);

    const unverifiedTarget = currentReviewTarget(server.logPath, unverifiedId, server.tmpDir);
    const unverified = await httpRequest(`${server.url}/api/execution/${unverifiedId}/acceptance`, {
      method: "POST", body: bodyFor("accept", unverifiedTarget),
    });
    expect(unverified.status).toBe(409);
    expect(unverified.json.error).toBe("INVALID_ACCEPTANCE_RECORD");
    expect(auditAcceptanceEvents(server.logPath, unverifiedId)).toHaveLength(0);
  });

  it("leaves canonical finality to the domain writer", async () => {
    server = await spawnDashboard([{ id: EXECUTION_ID }]);
    const target = currentReviewTarget(server.logPath, EXECUTION_ID, server.tmpDir);
    const route = `${server.url}/api/execution/${EXECUTION_ID}/acceptance`;

    expect((await httpRequest(route, { method: "POST", body: bodyFor("reject", target) })).status).toBe(201);
    const acceptedAfterTerminalReject = await httpRequest(route, {
      method: "POST", body: bodyFor("accept", target),
    });
    expect(acceptedAfterTerminalReject.status).toBe(409);
    expect(acceptedAfterTerminalReject.json.error).toBe("ACCEPTANCE_FINALITY_VIOLATION");

    const rejectedAfterTerminalReject = await httpRequest(route, {
      method: "POST", body: bodyFor("reject", target),
    });
    expect(rejectedAfterTerminalReject.status).toBe(409);
    expect(rejectedAfterTerminalReject.json.error).toBe("ACCEPTANCE_FINALITY_VIOLATION");
    expect(auditAcceptanceEvents(server.logPath, EXECUTION_ID)).toHaveLength(1);
  });

  it("returns deterministic 400 for malformed percent-encoded execution IDs", async () => {
    server = await spawnDashboard([{ id: EXECUTION_ID }]);
    const malformed = await httpRequest(`${server.url}/api/execution/%E0%A4%A/acceptance`, {
      method: "POST",
      body: "{}",
    });
    expect(malformed.status).toBe(400);
    expect(malformed.json).toEqual({ error: "invalid_execution_id" });
    expect(auditAcceptanceEvents(server.logPath, EXECUTION_ID)).toHaveLength(0);
  });

  it("keeps detail-mode acceptance scoped to its bound execution", async () => {
    const otherId = "exec_g7_a_other_detail";
    server = await spawnDashboard([{ id: EXECUTION_ID }, { id: otherId }], "detail", EXECUTION_ID);
    const target = currentReviewTarget(server.logPath, otherId, server.tmpDir);
    const response = await httpRequest(`${server.url}/api/execution/${otherId}/acceptance`, {
      method: "POST",
      body: bodyFor("accept", target),
    });
    expect(response.status).toBe(404);
    expect(response.json).toEqual({ error: "execution_not_found" });
    expect(auditAcceptanceEvents(server.logPath, otherId)).toHaveLength(0);
  });
});
