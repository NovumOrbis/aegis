import { administerPrincipal } from "./operator-principal.js";
import { realpathSync, readFileSync } from "fs";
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

describe("G7 Dashboard normal governance flow", () => {
  let server: ServerHandle | null = null;
  afterEach(() => { if(server){server.child.kill("SIGTERM");rmSync(server.tmpDir,{recursive:true,force:true});server=null;} });
  it.each(["canvas", "detail"] as const)("authenticates and records feedback/owner acknowledgement in %s mode", async mode => {
    server=await spawnDashboard([{id:EXECUTION_ID}],mode);
    const base=server.url.replace(/\/$/, "")+`/api/execution/${EXECUTION_ID}`;
    const root=realpathSync(join(server.tmpDir,".aegis")), registry=join(root,"operator-principals.json");
    const owner=administerPrincipal({action:"create",display_name:"Owner"},registry);
    const nonowner=administerPrincipal({action:"create",display_name:"Pilot"},registry);
    administerPrincipal({action:"grant",principal_id:owner.principal_id,project:JSON.stringify([root,"default",root])},registry);
    const post=(path: string,body: unknown,credential?: string,extra: Record<string,string|undefined>={})=>httpRequest(base+path,{method:"POST",body:JSON.stringify(body),headers:{...(credential?{"X-Aegis-Operator-Credential":credential}:{}),...extra}});
    const view=await httpRequest(base+"/governance");expect(view.status).toBe(200);
    const target=view.json.governance.reviewTargets[0];expect(target.artifact.artifact_digest).toBe(artifactDigest(EXECUTION_ID));
    const ownerInput={kind:"owner_acknowledgement",comment:"Reviewed",review_target:{target_execution:EXECUTION_ID,artifact_id:target.artifact.artifact_id,artifact_digest:target.artifact.artifact_digest,snapshot_digest:target.snapshot.snapshot_digest}};
    expect((await post('/principal',{},owner.credential)).json.principal.principal_id).toBe(owner.principal_id);
    expect((await post('/principal',{},nonowner.credential)).json.ownerEligible).toBe(false);
    expect((await post('/principal',{principal_id:owner.principal_id},nonowner.credential)).status).toBe(400);
    expect((await post('/owner-signoff',ownerInput)).status).toBe(401);
    expect((await post('/owner-signoff',ownerInput,nonowner.credential)).status).toBe(403);
    expect((await post('/feedback',{kind:'pilot',comment:'Pilot report'},nonowner.credential,{'X-Aegis-Request':undefined})).status).toBe(400);
    for(const spoof of ['principal_id','owner','role','project','recorded_at']) expect((await post('/feedback',{kind:'pilot',comment:'Report',[spoof]:true},owner.credential)).status).toBe(400);
    const feedback=await post('/feedback',{kind:'pilot',comment:'Pilot report'},nonowner.credential);expect(feedback.status).toBe(201);expect(feedback.json.recorded.principal.principal_id).toBe(nonowner.principal_id);
    const signed=await post('/owner-signoff',ownerInput,owner.credential);expect(signed.status).toBe(201);expect(signed.json.governance.humanEvidence.ownerAcknowledgements).toHaveLength(1);
    const accepted=await post('/acceptance',{action:'accept',review_target:{target_artifact:{artifact_id:target.artifact.artifact_id,artifact_digest:target.artifact.artifact_digest},target_snapshot:{snapshot_digest:target.snapshot.snapshot_digest}}});expect(accepted.status).toBe(201);expect(accepted.json.governance.acceptance.semantic.status).toBe('accepted_outcome_evaluation');
    administerPrincipal({action:'ungrant',principal_id:owner.principal_id,project:JSON.stringify([root,'default',root])},registry);
    expect((await post('/owner-signoff',ownerInput,owner.credential)).status).toBe(403);
    expect((await httpRequest(base+'/governance')).json.governance.humanEvidence.ownerAcknowledgements).toHaveLength(1);
    administerPrincipal({action:'grant',principal_id:owner.principal_id,project:JSON.stringify([root,'default',root])},registry);
    new AuditLog(server.logPath,HMAC_SECRET).append('EXECUTION_COMPLETED',EXECUTION_ID,{});
    const before=readFileSync(server.logPath,'utf8');const stale=await post('/owner-signoff',ownerInput,owner.credential);expect(stale.status).toBe(409);expect(stale.json.error).toBe('OWNER_TARGET_STALE');expect(readFileSync(server.logPath,'utf8')).toBe(before);
    const rotated=administerPrincipal({action:'rotate',principal_id:owner.principal_id},registry);expect((await post('/principal',{},owner.credential)).status).toBe(401);expect((await post('/principal',{},rotated.credential)).json.principal.principal_id).toBe(owner.principal_id);
    administerPrincipal({action:'revoke',principal_id:owner.principal_id},registry);expect((await post('/feedback',{kind:'operator',comment:'revoked'},rotated.credential)).status).toBe(401);
    expect(readFileSync(server.logPath,'utf8')).not.toContain(owner.credential!);
  });
});
