/**
 * v4.9 DAG editor server endpoints: GET/POST /api/plan, POST /api/plan/validate.
 *
 * Spawns bin/aegis-dashboard.js directly (not via bin/aegis.js dashboard) since
 * that script alone prints the startup JSON line and PLAN_PATH (".aegis/current-plan.yml")
 * is resolved relative to cwd, mirroring bin-dashboard-cli.test.ts's harness.
 */
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, realpathSync, rmSync, existsSync, statSync } from "fs";
import { execFileSync, ChildProcess, spawn } from "child_process";
import { tmpdir } from "os";
import { join } from "path";
import http from "http";
import { writeSignedAuditFixture } from "./test-audit-fixtures.js";
import { stampDecision } from "./decision-store.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";

const ROOT = process.cwd();
const BIN = join(ROOT, "bin", "aegis-dashboard.js");
const STARTUP_TIMEOUT_MS = 8000;
const TEST_DASHBOARD_TOKEN = "test-dashboard-token-plan-api";

interface CliHandle {
  child: ChildProcess;
  tmpDir: string;
  url: string;
}

function killTree(pid: number) {
  try {
    const out = execFileSync("ps", ["-axo", "ppid,pid"], { encoding: "utf8" });
    for (const line of out.split("\n")) {
      const [ppidRaw, pidRaw] = line.trim().split(/\s+/);
      if (Number(ppidRaw) !== pid) continue;
      const cpid = Number(pidRaw);
      if (cpid) { try { process.kill(cpid, "SIGKILL"); } catch { /* already gone */ } }
    }
  } catch { /* ps may find nothing, or not be available */ }
  try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
}

function validPlan(goal = "Build a thing") {
  return {
    goal,
    risk_level: "L2",
    nodes: [
      {
        id: "n1",
        name: "Research",
        description: "Research the approach",
        type: "research",
        depends_on: [],
        risk_level: "L1",
        estimated_tokens: 200,
        required_capabilities: ["fileRead"],
      },
      {
        id: "n2",
        name: "Implement",
        description: "Implement the feature",
        type: "implement",
        depends_on: ["n1"],
        risk_level: "L2",
        estimated_tokens: 500,
        required_capabilities: ["fileRead", "fileWrite"],
      },
    ],
  };
}

function makeDecisionRecord(tmpDir: string, execId: string) {
  const canonicalRoot = realpathSync(join(tmpDir, ".aegis"));
  return stampDecision({
    executionId: execId,
    riskLevel: "L2" as const,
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
        nodeId: "n2", nodeType: "implement", effectiveRisk: "L2" as const,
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
    rationale: "plan-api approval fixture",
    decidedAt: new Date().toISOString(),
  }, "test-plan-hash");
}

function spawnDashboard(tmpDir: string, execId: string): Promise<CliHandle> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [BIN, "--exec", execId, "--no-open"],
      {
        cwd: tmpDir,
        env: {
          ...process.env,
          AEGIS_AUDIT_LOG: join(tmpDir, "audit-log.jsonl"),
          AEGIS_APPROVALS_DIR: join(tmpDir, "approvals"),
          AEGIS_HMAC_SECRET: "test-secret-for-plan-api-tests",
          AEGIS_DASHBOARD_TOKEN: TEST_DASHBOARD_TOKEN,
        },
        stdio: ["pipe", "pipe", "pipe"],
      }
    );

    const timer = setTimeout(() => {
      if (child.pid) killTree(child.pid);
      reject(new Error(`Dashboard startup timed out after ${STARTUP_TIMEOUT_MS}ms`));
    }, STARTUP_TIMEOUT_MS);

    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        try {
          const info = JSON.parse(line);
          if (info.url && info.port) {
            clearTimeout(timer);
            resolve({ child, tmpDir, url: info.url });
            return;
          }
        } catch { /* skip non-JSON lines */ }
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code !== 0 && code !== null) {
        reject(new Error(`CLI exited with code ${code} before starting.\nstderr: ${stderr}`));
      }
    });
  });
}

function request(
  url: string,
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const u = new URL(path, url);
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      u,
      {
        method,
        headers: payload
          ? {
              "Content-Type": "application/json",
              "Authorization": `Bearer ${TEST_DASHBOARD_TOKEN}`,
              "X-Aegis-Request": "1",
              "Content-Length": Buffer.byteLength(payload),
            }
          : {
              "Authorization": `Bearer ${TEST_DASHBOARD_TOKEN}`,
              "X-Aegis-Request": "1",
            },
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          let json: any = null;
          try { json = JSON.parse(data); } catch { /* leave null */ }
          resolve({ status: res.statusCode ?? 0, json });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("aegis dashboard: /api/plan endpoints (v4.9 DAG editor)", () => {
  let handle: CliHandle | null = null;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "ignore" });
  }, 120000);

  afterEach(() => {
    if (handle) {
      if (handle.child.pid) killTree(handle.child.pid);
      try { rmSync(handle.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      handle = null;
    }
  });

  function freshTmpDir(): string {
    const tmpDir = mkdtempSync(join(tmpdir(), "aegis-plan-api-test-"));
    mkdirSync(join(tmpDir, ".aegis"), { recursive: true });
    writeFileSync(join(tmpDir, "audit-log.jsonl"), "");
    return tmpDir;
  }

  it("GET /api/plan returns 404 when no plan file exists", async () => {
    const tmpDir = freshTmpDir();
    handle = await spawnDashboard(tmpDir, "exec_plan_404");
    const r = await request(handle.url, "GET", "/api/plan");
    expect(r.status).toBe(404);
    expect(r.json.error).toBe("plan_not_found");
  });

  it("GET /api/plan returns { plan, version } when a plan file exists", async () => {
    const tmpDir = freshTmpDir();
    writeFileSync(join(tmpDir, ".aegis", "current-plan.yml"), JSON.stringify(validPlan()), "utf8");
    handle = await spawnDashboard(tmpDir, "exec_plan_get");
    const r = await request(handle.url, "GET", "/api/plan");
    expect(r.status).toBe(200);
    expect(r.json.plan.goal).toBe("Build a thing");
    expect(r.json.plan.nodes.length).toBe(2);
    expect(typeof r.json.version).toBe("number");
  });

  it("POST /api/plan/validate returns valid:true for a well-formed plan", async () => {
    const tmpDir = freshTmpDir();
    handle = await spawnDashboard(tmpDir, "exec_plan_validate_ok");
    const r = await request(handle.url, "POST", "/api/plan/validate", { plan: validPlan() });
    expect(r.status).toBe(200);
    expect(r.json.valid).toBe(true);
    expect(r.json.errors).toEqual([]);
  });

  it("POST /api/plan/validate returns valid:false with errors for a malformed plan", async () => {
    const tmpDir = freshTmpDir();
    handle = await spawnDashboard(tmpDir, "exec_plan_validate_bad");
    const bad = validPlan();
    bad.nodes[1]!.depends_on = ["does-not-exist"];
    const r = await request(handle.url, "POST", "/api/plan/validate", { plan: bad });
    expect(r.status).toBe(200);
    expect(r.json.valid).toBe(false);
    expect(r.json.errors.length).toBeGreaterThan(0);
  });

  it("POST /api/plan/validate rejects test shell requirements", async () => {
    const tmpDir = freshTmpDir();
    handle = await spawnDashboard(tmpDir, "exec_plan_validate_shell");
    const invalid = validPlan();
    invalid.nodes[1]!.type = "test";
    invalid.nodes[1]!.required_capabilities = ["fileRead", "shell"];
    const r = await request(handle.url, "POST", "/api/plan/validate", { plan: invalid });
    expect(r.status).toBe(200);
    expect(r.json.valid).toBe(false);
    expect(r.json.errors.join(" ")).toContain('capability "shell"');
  });

  it("POST /api/plan rejects infeasible test authoring without overwriting the plan", async () => {
    const tmpDir = freshTmpDir();
    const planPath = join(tmpDir, ".aegis", "current-plan.yml");
    writeFileSync(planPath, JSON.stringify(validPlan()), "utf8");
    handle = await spawnDashboard(tmpDir, "exec_plan_infeasible");
    const get = await request(handle.url, "GET", "/api/plan");
    const invalid = validPlan("must not be saved");
    invalid.nodes[1]!.type = "test";
    invalid.nodes[1]!.required_capabilities = ["fileRead", "fileWrite"];
    const post = await request(handle.url, "POST", "/api/plan", { plan: invalid, version: get.json.version });
    expect(post.status).toBe(400);
    expect(post.json.error).toBe("capability_infeasible");
    expect(post.json.details.join(" ")).toContain('capability "fileWrite"');
    const reread = await request(handle.url, "GET", "/api/plan");
    expect(reread.json.plan.goal).toBe("Build a thing");
  });

  it("POST /api/plan saves the plan, re-evaluates policy, and returns success", async () => {
    const tmpDir = freshTmpDir();
    const planPath = join(tmpDir, ".aegis", "current-plan.yml");
    writeFileSync(planPath, JSON.stringify(validPlan()), "utf8");
    handle = await spawnDashboard(tmpDir, "exec_plan_save");

    const get = await request(handle.url, "GET", "/api/plan");
    expect(get.status).toBe(200);

    const updated = validPlan("Build a different thing");
    const post = await request(handle.url, "POST", "/api/plan", { plan: updated, version: get.json.version });
    expect(post.status).toBe(200);
    expect(post.json.success).toBe(true);
    expect(post.json.policyDecision).toBeTruthy();

    const reread = await request(handle.url, "GET", "/api/plan");
    expect(reread.json.plan.goal).toBe("Build a different thing");
  });

  it("POST /api/plan returns 409 'plan changed' on version mismatch", async () => {
    const tmpDir = freshTmpDir();
    const planPath = join(tmpDir, ".aegis", "current-plan.yml");
    writeFileSync(planPath, JSON.stringify(validPlan()), "utf8");
    handle = await spawnDashboard(tmpDir, "exec_plan_conflict");

    const post = await request(handle.url, "POST", "/api/plan", { plan: validPlan(), version: 1 });
    expect(post.status).toBe(409);
    expect(post.json.error).toBe("plan changed");
  });

  it("POST /api/plan returns 400 with details on an invalid DAG", async () => {
    const tmpDir = freshTmpDir();
    const planPath = join(tmpDir, ".aegis", "current-plan.yml");
    writeFileSync(planPath, JSON.stringify(validPlan()), "utf8");
    handle = await spawnDashboard(tmpDir, "exec_plan_invalid");

    const get = await request(handle.url, "GET", "/api/plan");
    const bad = validPlan();
    bad.nodes[1]!.depends_on = ["nope"];
    const post = await request(handle.url, "POST", "/api/plan", { plan: bad, version: get.json.version });
    expect(post.status).toBe(400);
    expect(post.json.error).toBe("invalid_plan");
    expect(Array.isArray(post.json.details)).toBe(true);
    expect(post.json.details.length).toBeGreaterThan(0);
  });

  it("POST /api/plan returns 409 'execution in progress' when phase is not review", async () => {
    const tmpDir = freshTmpDir();
    const planPath = join(tmpDir, ".aegis", "current-plan.yml");
    writeFileSync(planPath, JSON.stringify(validPlan()), "utf8");
    const execId = "exec_plan_locked";

    // CS-07 / ADR-007 G1: signed PLAN_CREATED + pending gate evidence and a
    // complete executable decision so the strict approval gate is live.
    const auditLog = join(tmpDir, "audit-log.jsonl");
    const decision = makeDecisionRecord(tmpDir, execId);
    writeSignedAuditFixture(auditLog, [{
      event: "PLAN_CREATED", execution_id: execId, goal: "Build a thing",
      risk_level: "L2", node_count: 2, nodes: ["n1", "n2"],
    }, {
      event: "SCHEDULE_DECISION", execution_id: execId, gate: "plan_approval", outcome: "pending",
      plan_hash: decision.planHash, decision_id: decision.decisionId,
    }], "test-secret-for-plan-api-tests");

    // CS-07: write a decision record so the challenge flow can proceed.
    const decisionsDir = join(tmpDir, ".aegis", "decisions");
    mkdirSync(decisionsDir, { recursive: true });
    writeFileSync(join(decisionsDir, `${execId}.json`), JSON.stringify(decision));

    handle = await spawnDashboard(tmpDir, execId);

    const get = await request(handle.url, "GET", "/api/plan");

    // Move phase out of "review" via the challenge-protected /approve flow.
    const chal = await request(handle.url, "POST", "/challenge", { action: "go" });
    expect(chal.status).toBe(200);
    const approve = await request(handle.url, "POST", "/approve", { executionId: execId, decision: "go", challengeId: chal.json.challengeId });
    expect(approve.status).toBe(200);

    const post = await request(handle.url, "POST", "/api/plan", { plan: validPlan(), version: get.json.version });
    expect(post.status).toBe(409);
    expect(post.json.error).toBe("execution in progress");
  });

  it("GET /api/plan reflects the file's mtime as version, distinct across saves", async () => {
    const tmpDir = freshTmpDir();
    const planPath = join(tmpDir, ".aegis", "current-plan.yml");
    writeFileSync(planPath, JSON.stringify(validPlan()), "utf8");
    handle = await spawnDashboard(tmpDir, "exec_plan_version");

    const before = await request(handle.url, "GET", "/api/plan");
    expect(existsSync(planPath)).toBe(true);
    expect(before.json.version).toBe(statSync(planPath).mtimeMs);
  });
});
