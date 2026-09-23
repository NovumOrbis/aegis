import { administerPrincipal, governanceProjectBinding } from "./operator-principal.js";
import { contextForProject, ensureProjectDirs } from "./project-context.js";
import { realpathSync, readFileSync, readdirSync, lstatSync } from "fs";
import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { createHash } from "crypto";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, spawn } from "child_process";
import { AuditLog } from "./audit-log.js";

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
  mode: DashboardMode;
  detailExecutionId: string;
  stdout: string[];
  stderr: string[];
  clockPath?: string;
  clockShimPath?: string;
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

function launchDashboard(
  tmpDir: string,
  logPath: string,
  mode: DashboardMode,
  detailExecutionId: string,
  clockPath?: string,
  clockShimPath?: string,
): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const aegisRoot = join(tmpDir, ".aegis");
    const stdoutLog: string[] = [];
    const stderrLog: string[] = [];
    const childArgs = [...(clockShimPath ? ["--require", clockShimPath] : []), SERVER_BIN,
      ...(mode === "canvas" ? ["--canvas"] : ["--exec", detailExecutionId]), "--no-open"];
    const child = spawn(process.execPath, childArgs, {
      cwd: tmpDir,
      env: {
        ...process.env,
        AEGIS_ROOT: aegisRoot,
        AEGIS_AUDIT_LOG: logPath,
        AEGIS_HMAC_SECRET: HMAC_SECRET,
        AEGIS_DASHBOARD_TOKEN: DASHBOARD_TOKEN,
        ...(clockPath ? { AEGIS_TEST_CLOCK_FILE: clockPath } : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`server startup timed out after ${STARTUP_TIMEOUT_MS}ms`));
    }, STARTUP_TIMEOUT_MS);
    let startupOutput = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stdoutLog.push(text);
      startupOutput += text;
      for (const line of startupOutput.split("\n")) {
        if (!line.trim()) continue;
        try {
          const info = JSON.parse(line);
          if (info.url && info.port) {
            clearTimeout(timer);
            resolve({
              child, url: info.url, tmpDir, logPath, mode, detailExecutionId, stdout: stdoutLog, stderr: stderrLog,
              ...(clockPath ? { clockPath } : {}),
              ...(clockShimPath ? { clockShimPath } : {}),
            });
            return;
          }
        } catch {
          // Startup diagnostics are not JSON.
        }
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => stderrLog.push(chunk.toString()));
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

function spawnDashboard(
  executions: Array<{ id: string; verified?: boolean; completed?: boolean }>,
  mode: DashboardMode = "canvas",
  detailExecutionId = EXECUTION_ID,
  fakeClockStart?: number,
): Promise<ServerHandle> {
  const tmpDir = join(tmpdir(), `aegis-g7-a-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(tmpDir, { recursive: true });
  const logPath = writeExecutionFixture(tmpDir, executions);
  let clockPath: string | undefined;
  let clockShimPath: string | undefined;
  if (fakeClockStart !== undefined) {
    clockPath = join(tmpDir, "test-clock.txt");
    clockShimPath = join(tmpDir, "test-clock.cjs");
    writeFileSync(clockPath, String(fakeClockStart));
    writeFileSync(clockShimPath, [
      'const fs = require("fs");',
      'const NativeDate = global.Date;',
      'class TestDate extends NativeDate {',
      '  constructor(...args) { super(...(args.length ? args : [Number(fs.readFileSync(process.env.AEGIS_TEST_CLOCK_FILE, "utf8"))])); }',
      '  static now() { return Number(fs.readFileSync(process.env.AEGIS_TEST_CLOCK_FILE, "utf8")); }',
      '}',
      'global.Date = TestDate;',
    ].join("\n"));
  }
  return launchDashboard(tmpDir, logPath, mode, detailExecutionId, clockPath, clockShimPath);
}

async function stopDashboard(server: ServerHandle): Promise<void> {
  if (server.child.exitCode !== null || server.child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timeout = setTimeout(() => { server.child.kill("SIGKILL"); resolve(); }, 2_000);
    server.child.once("exit", () => { clearTimeout(timeout); resolve(); });
    server.child.kill("SIGTERM");
  });
}

async function restartDashboard(server: ServerHandle): Promise<ServerHandle> {
  await stopDashboard(server);
  return launchDashboard(server.tmpDir, server.logPath, server.mode, server.detailExecutionId, server.clockPath, server.clockShimPath);
}

function operatorCookie(response: { headers: import("http").IncomingHttpHeaders }): string | null {
  const setCookie = response.headers["set-cookie"];
  const lines = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const match = lines.map((line) => line.match(/^aegis_operator_binding=([^;]*)/)).find(Boolean);
  return match?.[1] || null;
}

async function connectOperator(server: ServerHandle, credential: string, existingCookie?: string) {
  const response = await httpRequest(`${server.url}/api/operator-session`, {
    method: "POST",
    body: JSON.stringify({ credential }),
    headers: { ...(existingCookie ? { Cookie: `aegis_operator_binding=${existingCookie}` } : {}) },
  });
  return { response, cookie: operatorCookie(response) };
}

function sessionCookie(cookie: string | undefined): Record<string, string> {
  return cookie ? { Cookie: `aegis_operator_binding=${cookie}` } : {};
}

async function httpRequest(url: string, options: HttpOptions = {}): Promise<{ status: number; json: any; text: string; headers: import("http").IncomingHttpHeaders }> {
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
        resolve({ status: res.statusCode ?? 0, json, text: body, headers: res.headers });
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

function allProjectFileText(root: string): string {
  const chunks: string[] = [];
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) chunks.push(allProjectFileText(path));
    else if (stat.isFile()) chunks.push(readFileSync(path).toString("utf8"));
  }
  return chunks.join("\n");
}

function setupPrincipals(server: ServerHandle) {
  const root = realpathSync(join(server.tmpDir, ".aegis"));
  const registry = join(root, "operator-principals.json");
  const owner = administerPrincipal({ action: "create", display_name: "Owner" }, registry);
  const pilot = administerPrincipal({ action: "create", display_name: "Pilot" }, registry);
  const project = JSON.stringify([root, "default", root]);
  administerPrincipal({ action: "grant", principal_id: owner.principal_id, project }, registry);
  return { root, registry, project, owner, pilot };
}

function humanApi(server: ServerHandle, executionId = EXECUTION_ID): string {
  return `${server.url.replace(/\/$/, "")}/api/execution/${executionId}`;
}

function ownerRequest(target: any) {
  return {
    kind: "owner_acknowledgement",
    comment: "Reviewed",
    review_target: {
      target_execution: EXECUTION_ID,
      artifact_id: target.artifact.artifact_id,
      artifact_digest: target.artifact.artifact_digest,
      snapshot_digest: target.snapshot.snapshot_digest,
    },
  };
}

function acceptanceRequest(target: any) {
  return {
    action: "accept",
    review_target: {
      target_artifact: {
        artifact_id: target.artifact.artifact_id,
        artifact_digest: target.artifact.artifact_digest,
      },
      target_snapshot: { snapshot_digest: target.snapshot.snapshot_digest },
    },
  };
}

describe("G7 Dashboard operator identity and governance adapter", () => {
  let server: ServerHandle | null = null;
  afterEach(async () => {
    if (!server) return;
    await stopDashboard(server);
    rmSync(server.tmpDir, { recursive: true, force: true });
    server = null;
  });

  it.each(["canvas", "detail"] as const)("binds current canonical identity and preserves governance writers in %s mode", async (mode) => {
    server = await spawnDashboard([{ id: EXECUTION_ID }], mode);
    const api = humanApi(server);
    const { registry, project, owner, pilot } = setupPrincipals(server);
    const initialAudit = readFileSync(server.logPath, "utf8");
    const view = await httpRequest(`${api}/governance`);
    expect(view.status).toBe(200);
    const target = view.json.governance.reviewTargets[0];
    expect(target.artifact.artifact_digest).toBe(artifactDigest(EXECUTION_ID));
    const feedbackInput = { kind: "pilot", comment: "Pilot report" };
    const ownerInput = ownerRequest(target);
    const acceptInput = acceptanceRequest(target);

    const missingStatus = await httpRequest(`${server.url}/api/operator-session`);
    expect(missingStatus.status).toBe(200);
    expect(missingStatus.json).toEqual({ state: "missing" });
    expect(missingStatus.headers["cache-control"]).toBe("no-store");

    const noIdentityFeedback = await httpRequest(`${api}/feedback`, { method: "POST", body: JSON.stringify(feedbackInput) });
    const noIdentityAcceptance = await httpRequest(`${api}/acceptance`, { method: "POST", body: JSON.stringify(acceptInput) });
    expect(noIdentityFeedback.status).toBe(401);
    expect(noIdentityFeedback.json.error).toBe("operator_identity_required");
    expect(noIdentityAcceptance.status).toBe(401);
    expect(noIdentityAcceptance.json.error).toBe("operator_identity_required");
    expect(readFileSync(server.logPath, "utf8")).toBe(initialAudit);

    const malformed = await httpRequest(`${server.url}/api/operator-session`, {
      method: "POST", body: JSON.stringify({ credential: owner.credential, principal_id: owner.principal_id }),
    });
    const invalidMutationHeader = await httpRequest(`${server.url}/api/operator-session`, {
      method: "POST", body: JSON.stringify({ credential: owner.credential }), headers: { "X-Aegis-Request": "not-one" },
    });
    const unknown = await connectOperator(server, `op_${"0".repeat(64)}`);
    expect(malformed.status).toBe(400);
    expect(operatorCookie(malformed)).toBeNull();
    expect(invalidMutationHeader.status).toBe(400);
    expect(invalidMutationHeader.json.error).toBe("invalid_custom_header");
    expect(invalidMutationHeader.headers["cache-control"]).toBe("no-store");
    expect(operatorCookie(invalidMutationHeader)).toBeNull();
    expect(unknown.response.status).toBe(401);
    expect(unknown.response.json.error).toBe("invalid_operator_credential");
    expect(unknown.cookie).toBeNull();
    expect(readFileSync(registry, "utf8")).not.toContain(`op_${"0".repeat(64)}`);
    expect(readFileSync(server.logPath, "utf8")).toBe(initialAudit);

    const ownerConnect = await connectOperator(server, owner.credential!);
    const pilotConnect = await connectOperator(server, pilot.credential!);
    expect(ownerConnect.response.status).toBe(200);
    expect(ownerConnect.response.json.state).toBe("connected");
    expect(ownerConnect.response.json.principal).toEqual({ principal_id: owner.principal_id, display_name: "Owner" });
    expect(ownerConnect.response.json.ownerEligible).toBe(true);
    expect(Object.keys(ownerConnect.response.json).sort()).toEqual(["expiresAt", "ownerEligible", "principal", "state"]);
    expect(ownerConnect.response.headers["cache-control"]).toBe("no-store");
    expect(ownerConnect.cookie).toMatch(/^[0-9a-f]{64}$/);
    expect(ownerConnect.cookie).not.toBe(owner.credential);
    expect(ownerConnect.response.headers["set-cookie"]?.[0]).toMatch(/HttpOnly/);
    expect(ownerConnect.response.headers["set-cookie"]?.[0]).toMatch(/SameSite=Strict/);
    expect(ownerConnect.response.headers["set-cookie"]?.[0]).toMatch(/Path=\//);
    expect(ownerConnect.response.headers["set-cookie"]?.[0]).toMatch(/Max-Age=86400/);
    expect(ownerConnect.response.headers["set-cookie"]?.[0]).not.toMatch(/Secure/);
    expect(pilotConnect.response.json.ownerEligible).toBe(false);
    expect(pilotConnect.cookie).toMatch(/^[0-9a-f]{64}$/);

    const firstOwnerCookie = ownerConnect.cookie!;
    const ownerReconnect = await connectOperator(server, owner.credential!, firstOwnerCookie);
    expect(ownerReconnect.response.status).toBe(200);
    expect(ownerReconnect.cookie).not.toBe(firstOwnerCookie);
    const staleHandle = await httpRequest(`${server.url}/api/operator-session`, { headers: sessionCookie(firstOwnerCookie) });
    expect(staleHandle.json.state).toBe("expired");
    expect(staleHandle.headers["set-cookie"]?.[0]).toMatch(/Max-Age=0/);
    const ownerCookie = ownerReconnect.cookie!;
    const pilotCookie = pilotConnect.cookie!;
    const status = await httpRequest(`${server.url}/api/operator-session`, { headers: sessionCookie(ownerCookie) });
    expect(status.status).toBe(200);
    expect(status.json.state).toBe("connected");
    expect(status.json.principal.principal_id).toBe(owner.principal_id);
    expect(status.json.ownerEligible).toBe(true);
    expect(JSON.stringify(status.json)).not.toContain(owner.credential!);
    const operatorCookieAlone = await httpRequest(`${server.url}/api/operator-session`, {
      headers: { ...sessionCookie(ownerCookie), Authorization: undefined },
    });
    expect(operatorCookieAlone.status).toBe(401);

    const forgedCookie = await httpRequest(`${api}/feedback`, {
      method: "POST", body: JSON.stringify(feedbackInput), headers: { Cookie: `aegis_operator_binding=${"a".repeat(64)}` },
    });
    expect(forgedCookie.status).toBe(401);
    expect(forgedCookie.json.error).toBe("operator_session_expired");
    expect(forgedCookie.headers["set-cookie"]?.[0]).toMatch(/Max-Age=0/);

    const retiredRoute = await httpRequest(`${api}/principal`, { method: "POST", body: "{}" });
    expect(retiredRoute.status).toBe(404);
    const legacyHeader = await httpRequest(`${api}/feedback`, {
      method: "POST", body: JSON.stringify(feedbackInput),
      headers: { ...sessionCookie(ownerCookie), "X-Aegis-Operator-Credential": owner.credential! },
    });
    expect(legacyHeader.status).toBe(400);
    expect(legacyHeader.json.error).toBe("operator_credential_header_retired");

    const forgedResponses = [];
    for (const key of ["principal_id", "owner", "ownerEligible", "role", "project", "attribution", "recorded_at", "registry_revision"]) {
      forgedResponses.push(await httpRequest(`${api}/feedback`, {
        method: "POST", body: JSON.stringify({ ...feedbackInput, [key]: true }), headers: sessionCookie(ownerCookie),
      }));
    }
    const missingHeader = await httpRequest(`${api}/feedback`, {
      method: "POST", body: JSON.stringify(feedbackInput), headers: { ...sessionCookie(ownerCookie), "X-Aegis-Request": undefined },
    });
    expect(forgedResponses.every((response) => response.status === 400)).toBe(true);
    expect(missingHeader.status).toBe(400);
    expect(missingHeader.headers["cache-control"]).toBe("no-store");
    expect(readFileSync(server.logPath, "utf8")).toBe(initialAudit);

    const ownerlessSignoff = await httpRequest(`${api}/owner-signoff`, {
      method: "POST", body: JSON.stringify(ownerInput), headers: sessionCookie(pilotCookie),
    });
    expect(ownerlessSignoff.status).toBe(403);
    expect(ownerlessSignoff.json.error).toBe("OWNER_INELIGIBLE");

    const feedback = await httpRequest(`${api}/feedback`, {
      method: "POST", body: JSON.stringify(feedbackInput), headers: sessionCookie(pilotCookie),
    });
    expect(feedback.status).toBe(201);
    expect(feedback.json.recorded.principal.principal_id).toBe(pilot.principal_id);
    expect(feedback.json.recorded.authorityEffect).toBeUndefined();

    const signed = await httpRequest(`${api}/owner-signoff`, {
      method: "POST", body: JSON.stringify(ownerInput), headers: sessionCookie(ownerCookie),
    });
    expect(signed.status).toBe(201);
    expect(signed.json.recorded.principal.principal_id).toBe(owner.principal_id);
    expect(signed.json.governance.humanEvidence.ownerAcknowledgements).toHaveLength(1);
    expect(signed.json.governance.humanEvidence.authorityEffect).toBe("none");

    const accepted = await httpRequest(`${api}/acceptance`, {
      method: "POST", body: JSON.stringify(acceptInput), headers: sessionCookie(pilotCookie),
    });
    expect(accepted.status).toBe(201);
    expect(accepted.json.governance.acceptance.semantic.status).toBe("accepted_outcome_evaluation");
    expect(accepted.json.recorded.attribution.actorKind).toBe("unknown");
    expect(accepted.json.recorded.attribution.evidence).toBe("shared_credential");
    expect(accepted.json.recorded.attribution.sourceContext).toBe("dashboard");
    expect(auditAcceptanceEvents(server.logPath, EXECUTION_ID)).toHaveLength(1);

    administerPrincipal({ action: "ungrant", principal_id: owner.principal_id, project }, registry);
    const revokedGrant = await httpRequest(`${api}/owner-signoff`, {
      method: "POST", body: JSON.stringify(ownerInput), headers: sessionCookie(ownerCookie),
    });
    expect(revokedGrant.status).toBe(403);
    expect((await httpRequest(`${api}/governance`)).json.governance.humanEvidence.ownerAcknowledgements).toHaveLength(1);
    administerPrincipal({ action: "grant", principal_id: owner.principal_id, project }, registry);
    new AuditLog(server.logPath, HMAC_SECRET).append("EXECUTION_COMPLETED", EXECUTION_ID, {});
    const beforeStale = readFileSync(server.logPath, "utf8");
    const stale = await httpRequest(`${api}/owner-signoff`, {
      method: "POST", body: JSON.stringify(ownerInput), headers: sessionCookie(ownerCookie),
    });
    expect(stale.status).toBe(409);
    expect(stale.json.error).toBe("OWNER_TARGET_STALE");
    expect(readFileSync(server.logPath, "utf8")).toBe(beforeStale);

    const rotated = administerPrincipal({ action: "rotate", principal_id: owner.principal_id }, registry);
    const oldStatus = await httpRequest(`${server.url}/api/operator-session`, { headers: sessionCookie(ownerCookie) });
    expect(oldStatus.status).toBe(200);
    expect(oldStatus.json.state).toBe("expired");
    expect(oldStatus.headers["set-cookie"]?.[0]).toMatch(/Max-Age=0/);
    const oldWrite = await httpRequest(`${api}/feedback`, {
      method: "POST", body: JSON.stringify({ kind: "operator", comment: "old credential" }), headers: sessionCookie(ownerCookie),
    });
    expect(oldWrite.status).toBe(401);
    expect(oldWrite.json.error).toBe("operator_session_expired");
    const rotatedConnect = await connectOperator(server, rotated.credential!);
    expect(rotatedConnect.response.status).toBe(200);
    expect(rotatedConnect.cookie).not.toBe(ownerCookie);
    administerPrincipal({ action: "revoke", principal_id: owner.principal_id }, registry);
    const revokedStatus = await httpRequest(`${server.url}/api/operator-session`, { headers: sessionCookie(rotatedConnect.cookie!) });
    expect(revokedStatus.json.state).toBe("expired");

    const publicRunProjection = await httpRequest(`${server.url}/api/execution/${EXECUTION_ID}`);
    const html = await httpRequest(server.url);
    const persistedText = allProjectFileText(server.tmpDir);
    const responseText = JSON.stringify([
      ownerConnect.response.json, ownerReconnect.response.json, pilotConnect.response.json, status.json, feedback.json,
      signed.json, accepted.json, oldStatus.json, revokedStatus.json, publicRunProjection.text, html.text,
    ]);
    for (const secret of [owner.credential!, pilot.credential!, rotated.credential!]) {
      expect(persistedText).not.toContain(secret);
      expect(responseText).not.toContain(secret);
      expect(server.stdout.join("\n")).not.toContain(secret);
      expect(server.stderr.join("\n")).not.toContain(secret);
    }
    expect(readFileSync(server.logPath, "utf8")).not.toContain(owner.credential!);
  });

  it.each(["canvas", "detail"] as const)("rejects governance writes before identity admission when audit integrity fails in %s mode", async (mode) => {
    server = await spawnDashboard([{ id: EXECUTION_ID }], mode);
    const api = humanApi(server);
    const { owner } = setupPrincipals(server);
    const connected = await connectOperator(server, owner.credential!);
    const target = (await httpRequest(`${api}/governance`)).json.governance.reviewTargets[0];
    const ownerInput = ownerRequest(target);
    const acceptInput = acceptanceRequest(target);
    const validBytes = readFileSync(server.logPath, "utf8");
    const tamperedBytes = validBytes.replace('"goal":"G7-A server adapter fixture"', '"goal":"tampered fixture"');
    expect(tamperedBytes).not.toBe(validBytes);
    writeFileSync(server.logPath, tamperedBytes);

    const connectedFeedback = await httpRequest(`${api}/feedback`, {
      method: "POST", body: JSON.stringify({ kind: "operator", comment: "connected" }), headers: sessionCookie(connected.cookie!),
    });
    const missingFeedback = await httpRequest(`${api}/feedback`, {
      method: "POST", body: JSON.stringify({ kind: "operator", comment: "missing" }),
    });
    const connectedOwner = await httpRequest(`${api}/owner-signoff`, {
      method: "POST", body: JSON.stringify(ownerInput), headers: sessionCookie(connected.cookie!),
    });
    const missingAcceptance = await httpRequest(`${api}/acceptance`, { method: "POST", body: JSON.stringify(acceptInput) });
    const connectedAcceptance = await httpRequest(`${api}/acceptance`, {
      method: "POST", body: JSON.stringify(acceptInput), headers: sessionCookie(connected.cookie!),
    });
    for (const response of [connectedFeedback, missingFeedback, connectedOwner, missingAcceptance, connectedAcceptance]) {
      expect(response.status).toBe(409);
      expect(response.json.error).toBe("audit_integrity_failed");
      expect(response.headers["cache-control"]).toBe("no-store");
    }
    expect(readFileSync(server.logPath, "utf8")).toBe(tamperedBytes);
    const failedProjection = await httpRequest(`${api}/governance`);
    expect(failedProjection.json.governance.auditIntegrity).toBe("failed");
  });

  it("reuses the binding across canvas projects and rechecks owner eligibility per project", async () => {
    server = await spawnDashboard([{ id: EXECUTION_ID }], "canvas");
    const { root, registry, owner } = setupPrincipals(server);
    const connected = await connectOperator(server, owner.credential!);
    const betaContext = contextForProject("beta", root);
    ensureProjectDirs(betaContext);
    writeFileSync(join(betaContext.root, "keyfile"), HMAC_SECRET, { mode: 0o600 });
    const betaLog = new AuditLog(betaContext.auditLogPath, HMAC_SECRET);
    const digest = artifactDigest(EXECUTION_ID);
    betaLog.append("PLAN_CREATED", EXECUTION_ID, {
      goal: "Beta project identity fixture",
      risk_level: "L1",
      node_count: 1,
      nodes: ["node_1"],
      approved_by: "auto",
    });
    betaLog.append("NODE_COMPLETED", EXECUTION_ID, {
      node_id: "node_1",
      output_path: join(server.tmpDir, "outputs", `${EXECUTION_ID}-beta.txt`),
      output_sha256: digest,
      output_bytes: 16,
    });
    betaLog.append("AUDIT_PASS", EXECUTION_ID, {
      node_id: "node_1",
      audit_layer: "llm_judge",
      required_layers: ["llm_judge"],
      verification_state: "VERIFIED",
      reason_code: "verified_pass",
    });
    betaLog.append("EXECUTION_COMPLETED", EXECUTION_ID, {});

    const betaStatusUrl = `${server.url}/api/operator-session?project=beta`;
    const betaStatus = await httpRequest(betaStatusUrl, { headers: sessionCookie(connected.cookie!) });
    expect(betaStatus.json.state).toBe("connected");
    expect(betaStatus.json.principal.principal_id).toBe(owner.principal_id);
    expect(betaStatus.json.ownerEligible).toBe(false);

    const betaApi = `${server.url}/api/execution/${EXECUTION_ID}`;
    const betaGovernance = await httpRequest(`${betaApi}/governance?project=beta`);
    expect(betaGovernance.json.governance.auditIntegrity).toBe("verified");
    const target = betaGovernance.json.governance.reviewTargets[0];
    const ownerInput = ownerRequest(target);
    const beforeSignoff = readFileSync(betaContext.auditLogPath, "utf8");
    const forgedEligibility = await httpRequest(`${betaApi}/owner-signoff?project=beta`, {
      method: "POST", body: JSON.stringify({ ...ownerInput, ownerEligible: true }), headers: sessionCookie(connected.cookie!),
    });
    const wrongProjectGrant = await httpRequest(`${betaApi}/owner-signoff?project=beta`, {
      method: "POST", body: JSON.stringify(ownerInput), headers: sessionCookie(connected.cookie!),
    });
    expect(forgedEligibility.status).toBe(400);
    expect(wrongProjectGrant.status).toBe(403);
    expect(readFileSync(betaContext.auditLogPath, "utf8")).toBe(beforeSignoff);

    administerPrincipal({
      action: "grant",
      principal_id: owner.principal_id,
      project: governanceProjectBinding(betaContext),
    }, registry);
    const eligibleAfterGrant = await httpRequest(betaStatusUrl, { headers: sessionCookie(connected.cookie!) });
    expect(eligibleAfterGrant.json.ownerEligible).toBe(true);
    const signed = await httpRequest(`${betaApi}/owner-signoff?project=beta`, {
      method: "POST", body: JSON.stringify(ownerInput), headers: sessionCookie(connected.cookie!),
    });
    expect(signed.status).toBe(201);
    expect(signed.json.recorded.project).toBe(governanceProjectBinding(betaContext));
    expect((await httpRequest(`${server.url}/api/operator-session`, { headers: sessionCookie(connected.cookie!) })).json.ownerEligible).toBe(false);
  });

  it("expires idle and absolute bindings at their clock boundaries", async () => {
    const baseTime = 1_800_000_000_000;
    server = await spawnDashboard([{ id: EXECUTION_ID }], "detail", EXECUTION_ID, baseTime);
    const { owner } = setupPrincipals(server);
    let connection = await connectOperator(server, owner.credential!);
    expect(connection.response.status).toBe(200);
    expect(connection.response.json.expiresAt).toBe(new Date(baseTime + 24 * 60 * 60 * 1000).toISOString());

    for (const hour of [7, 14, 21]) {
      writeFileSync(server.clockPath!, String(baseTime + hour * 60 * 60 * 1000));
      const active = await httpRequest(`${server.url}/api/operator-session`, { headers: sessionCookie(connection.cookie!) });
      expect(active.json.state).toBe("connected");
    }
    writeFileSync(server.clockPath!, String(baseTime + 24 * 60 * 60 * 1000));
    const absoluteExpired = await httpRequest(`${server.url}/api/operator-session`, { headers: sessionCookie(connection.cookie!) });
    expect(absoluteExpired.json.state).toBe("expired");
    expect(absoluteExpired.headers["set-cookie"]?.[0]).toMatch(/Max-Age=0/);

    connection = await connectOperator(server, owner.credential!);
    writeFileSync(server.clockPath!, String(baseTime + 32 * 60 * 60 * 1000));
    const idleExpired = await httpRequest(`${server.url}/api/operator-session`, { headers: sessionCookie(connection.cookie!) });
    expect(idleExpired.json.state).toBe("expired");
    expect(idleExpired.headers["set-cookie"]?.[0]).toMatch(/Max-Age=0/);
  });

  it("disconnects idempotently, loses bindings on restart, and retains bindings on transient registry errors", async () => {
    server = await spawnDashboard([{ id: EXECUTION_ID }], "canvas");
    const api = humanApi(server);
    const { registry, owner } = setupPrincipals(server);
    let connection = await connectOperator(server, owner.credential!);
    const initialAudit = readFileSync(server.logPath, "utf8");

    const busyLock = `${registry}.lock`;
    writeFileSync(busyLock, "held", { mode: 0o600 });
    const busyStatus = await httpRequest(`${server.url}/api/operator-session`, { headers: sessionCookie(connection.cookie!) });
    const busyWrite = await httpRequest(`${api}/feedback`, {
      method: "POST", body: JSON.stringify({ kind: "operator", comment: "busy" }), headers: sessionCookie(connection.cookie!),
    });
    expect(busyStatus.status).toBe(409);
    expect(busyStatus.json.error).toBe("principal_registry_busy");
    expect(operatorCookie(busyStatus)).toBeNull();
    expect(busyWrite.status).toBe(409);
    expect(busyWrite.json.error).toBe("principal_registry_busy");
    rmSync(busyLock, { force: true });

    const registryBytes = readFileSync(registry, "utf8");
    writeFileSync(registry, "malformed registry");
    const unavailable = await httpRequest(`${server.url}/api/operator-session`, { headers: sessionCookie(connection.cookie!) });
    expect(unavailable.status).toBe(503);
    expect(unavailable.json.error).toBe("identity_authority_unavailable");
    expect(operatorCookie(unavailable)).toBeNull();
    writeFileSync(registry, registryBytes, { mode: 0o600 });
    const recovered = await httpRequest(`${server.url}/api/operator-session`, { headers: sessionCookie(connection.cookie!) });
    expect(recovered.json.state).toBe("connected");

    const csrf = await httpRequest(`${server.url}/api/operator-session`, {
      method: "POST", body: JSON.stringify({ credential: owner.credential }), headers: { Origin: "https://attacker.invalid" },
    });
    expect(csrf.status).toBe(403);
    const noAuth = await httpRequest(`${server.url}/api/operator-session`, {
      method: "POST", body: JSON.stringify({ credential: owner.credential }), headers: { Authorization: undefined },
    });
    expect(noAuth.status).toBe(401);

    const restarted = await restartDashboard(server);
    server = restarted;
    const afterRestart = await httpRequest(`${server.url}/api/operator-session`, { headers: sessionCookie(connection.cookie!) });
    expect(afterRestart.status).toBe(200);
    expect(afterRestart.json.state).toBe("expired");
    expect(afterRestart.headers["set-cookie"]?.[0]).toMatch(/Max-Age=0/);
    const nextConnection = await connectOperator(server, owner.credential!);
    expect(nextConnection.response.status).toBe(200);

    const disconnect = await httpRequest(`${server.url}/api/operator-session`, {
      method: "DELETE", headers: sessionCookie(nextConnection.cookie!),
    });
    expect(disconnect.status).toBe(204);
    expect(disconnect.headers["cache-control"]).toBe("no-store");
    expect(disconnect.headers["set-cookie"]?.[0]).toMatch(/HttpOnly/);
    expect(disconnect.headers["set-cookie"]?.[0]).toMatch(/SameSite=Strict/);
    expect(disconnect.headers["set-cookie"]?.[0]).toMatch(/Max-Age=0/);
    const disconnected = await httpRequest(`${server.url}/api/operator-session`, { headers: sessionCookie(nextConnection.cookie!) });
    expect(disconnected.json.state).toBe("expired");
    const repeatDisconnect = await httpRequest(`${server.url}/api/operator-session`, {
      method: "DELETE", headers: sessionCookie(nextConnection.cookie!),
    });
    expect(repeatDisconnect.status).toBe(204);
    expect(readFileSync(server.logPath, "utf8")).toBe(initialAudit);
  });

  it("caps live bindings at 256 and prunes expired bindings before creation", async () => {
    const baseTime = 1_800_000_000_000;
    server = await spawnDashboard([{ id: EXECUTION_ID }], "detail", EXECUTION_ID, baseTime);
    const { owner } = setupPrincipals(server);
    for (let index = 0; index < 256; index += 1) {
      const connection = await connectOperator(server, owner.credential!);
      expect(connection.response.status).toBe(200);
      expect(connection.cookie).toMatch(/^[0-9a-f]{64}$/);
    }
    const full = await connectOperator(server, owner.credential!);
    expect(full.response.status).toBe(503);
    expect(full.response.json.error).toBe("operator_session_capacity");
    expect(full.cookie).toBeNull();

    writeFileSync(server.clockPath!, String(baseTime + 24 * 60 * 60 * 1000));
    const afterExpiry = await connectOperator(server, owner.credential!);
    expect(afterExpiry.response.status).toBe(200);
    expect(afterExpiry.cookie).toMatch(/^[0-9a-f]{64}$/);
  });
});
