/**
 * CS-07 Detail-mode Final Corrective — 14 deterministic production-path tests.
 *
 * Each test exercises the positive-evidence gate that guards /challenge and
 * /approve in Detail mode (since ADR-007 G1, the shared core primitive
 * `assessPlanApprovalGate` in src/plan-approval.ts), ensuring that an empty or
 * evidence-free audit log can never supply approval authority regardless of
 * whether a decision record or challenge file has been planted.
 *
 * Tests 1-10: issuance/consumption rejected in various no-evidence scenarios.
 * Tests 11-12: state changes between issuance and consumption → approval rejected.
 * Tests 13-14: positive evidence present → challenge issues and approval succeeds once.
 *
 * Rejection side-effects verified throughout:
 *   - no challenge file created when issuance fails;
 *   - no approval file created when approval fails.
 */

import { describe, it, expect, afterEach } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
  appendFileSync,
  realpathSync,
  rmSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, spawn } from "child_process";
import http from "http";
import { writeSignedAuditFixture } from "./test-audit-fixtures.js";
import { AuditLog } from "./audit-log.js";
import { stampDecision } from "./decision-store.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const STARTUP_TIMEOUT_MS = 10_000;
const HMAC_SECRET = "cs07-final-corrective-hmac-secret";
const GOOD_TOKEN  = "cs07-final-corrective-good-token";

interface ServerHandle {
  child: ChildProcess;
  url: string;
  tmpDir: string;
  aegisDir: string;
}

// ─── Spawn helpers ────────────────────────────────────────────────────────────

interface SpawnOpts {
  logLines?: object[];
  decision?: { decisionId: string; planHash: string; decidedAt: string };
  extraEnv?: Record<string, string>;
}

function spawnDetailWith(execId: string, opts: SpawnOpts = {}): Promise<ServerHandle> {
  return new Promise((resolve, reject) => {
    const tmpDir  = mkdtempSync(join(tmpdir(), "aegis-cs07-final-"));
    const aegisDir = join(tmpDir, ".aegis");
    mkdirSync(aegisDir, { recursive: true });

    // Audit log
    const logPath = join(aegisDir, "audit-log.jsonl");
    const canonicalRoot = realpathSync(aegisDir);
    const decisionRecord = opts.decision
      ? makeDecisionRecord(execId, canonicalRoot, opts.decision)
      : null;
    const lines = (opts.logLines ?? []).map((line) =>
      decisionRecord && (line as Record<string, unknown>).event === "SCHEDULE_DECISION"
        ? {
            ...line,
            plan_hash: decisionRecord.planHash,
            decision_id: decisionRecord.decisionId,
          }
        : line
    );
    writeSignedAuditFixture(logPath, lines, HMAC_SECRET, execId);
    writeFileSync(join(aegisDir, "keyfile"), HMAC_SECRET, { mode: 0o600 });

    // Decision record (optional)
    if (opts.decision) {
      const decisionsDir = join(aegisDir, "decisions");
      mkdirSync(decisionsDir, { recursive: true });
      writeFileSync(
        join(decisionsDir, `${execId}.json`),
        JSON.stringify(decisionRecord)
      );
    }

    const child = spawn(
      process.execPath,
      [SERVER_BIN, "--exec", execId, "--no-open"],
      {
        cwd: tmpDir,
        env: {
          ...process.env,
          AEGIS_AUDIT_LOG:     logPath,
          AEGIS_APPROVALS_DIR: join(aegisDir, "approvals"),
          AEGIS_DECISIONS_DIR: join(aegisDir, "decisions"),
          AEGIS_CHALLENGES_DIR: join(aegisDir, "challenges"),
          AEGIS_HMAC_SECRET:   HMAC_SECRET,
          AEGIS_DASHBOARD_TOKEN: GOOD_TOKEN,
          PATH: process.env.PATH ?? "",
          ...(opts.extraEnv ?? {}),
        },
        stdio: ["pipe", "pipe", "pipe"],
      }
    );

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`detail startup timed out for ${execId}`));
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
            resolve({ child, url: info.url, tmpDir, aegisDir });
            return;
          }
        } catch { /* non-JSON */ }
      }
    });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

// ─── HTTP helpers ─────────────────────────────────────────────────────────────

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
          try { json = JSON.parse(buf); } catch { /* ignore */ }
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
          try { json = JSON.parse(buf); } catch { /* ignore */ }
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
  tries = 40,
  gapMs = 150
): Promise<T> {
  let last = await fn();
  for (let i = 0; i < tries && !ok(last); i++) {
    await new Promise((r) => setTimeout(r, gapMs));
    last = await fn();
  }
  return last;
}

// ─── Shared decision record fixture ──────────────────────────────────────────

const GOOD_DECISION = {
  decisionId: "dec_cs07_final",
  planHash:   "hash_cs07_final_v1",
  decidedAt:  "2026-01-01T00:00:00Z",
};

function makeDecisionRecord(
  execId: string,
  canonicalRoot: string,
  binding: { decisionId: string; planHash: string; decidedAt: string },
) {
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
    rationale: "dashboard approval fixture",
    decidedAt: binding.decidedAt,
  };
  const stamped = stampDecision(decision, binding.planHash);
  // The caller-supplied id is the historical fixture binding only. The
  // strict admission path authorizes the recomputed identity from the record.
  return { ...stamped, decisionId: stamped.decisionId };
}

// ─── Shared PLAN_CREATED event fixture (one node) ────────────────────────────

function planCreatedEvent(execId: string) {
  return {
    execution_id: execId,
    event: "PLAN_CREATED",
    seq: 1,
    ts: "2026-01-01T00:00:00Z",
    goal: "test goal",
    risk_level: "L1",
    nodes: [{ id: "n1", name: "Step", type: "research" }],
  };
}

function pendingPlanApprovalEvent(execId: string, seq = 2) {
  return {
    execution_id: execId,
    event: "SCHEDULE_DECISION",
    seq,
    ts: "2026-01-01T00:00:00Z",
    gate: "plan_approval",
    outcome: "pending",
    plan_hash: GOOD_DECISION.planHash,
    decision_id: GOOD_DECISION.decisionId,
  };
}

// ─── Cleanup helper ───────────────────────────────────────────────────────────

let serverUnderTest: ServerHandle | null = null;

afterEach(() => {
  if (serverUnderTest) {
    try { serverUnderTest.child.kill("SIGTERM"); } catch { /* ignore */ }
    try { rmSync(serverUnderTest.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    serverUnderTest = null;
  }
});

// ─── Tests 1–2: empty audit log ───────────────────────────────────────────────

describe("CS-07 Final Corrective: empty audit log + planted decision", () => {
  it("T1: POST /challenge → 409 no_execution_evidence; no challenge file created", async () => {
    serverUnderTest = await spawnDetailWith("exec_f01", { decision: GOOD_DECISION });
    const { status, json } = await httpPost(
      serverUnderTest.url,
      "/challenge",
      JSON.stringify({ action: "go" }),
      goodHeaders()
    );
    expect(status).toBe(409);
    expect((json as Record<string, unknown>).error).toBe("no_execution_evidence");
    // No challenge directory should have been created.
    const challengesDir = join(serverUnderTest.aegisDir, "challenges");
    expect(existsSync(challengesDir)).toBe(false);
  });

  it("T2: POST /approve → 409 no_execution_evidence; no approval file created", async () => {
    serverUnderTest = await spawnDetailWith("exec_f02", { decision: GOOD_DECISION });
    const fakeChallenge = "a".repeat(64);
    const { status, json } = await httpPost(
      serverUnderTest.url,
      "/approve",
      JSON.stringify({ executionId: "exec_f02", decision: "go", challengeId: fakeChallenge }),
      goodHeaders()
    );
    expect(status).toBe(409);
    expect((json as Record<string, unknown>).error).toBe("no_execution_evidence");
    // No approval directory should have been created.
    const approvalsDir = join(serverUnderTest.aegisDir, "approvals");
    expect(existsSync(approvalsDir)).toBe(false);
  });
});

// ─── Tests 3–4: unrelated / malformed events ──────────────────────────────────

describe("CS-07 Final Corrective: unrelated or malformed events + planted decision", () => {
  it("T3: log has PLAN_CREATED for different execution → 409 no_execution_evidence", async () => {
    // LogTailer filters by executionId, so the foreign PLAN_CREATED is invisible.
    serverUnderTest = await spawnDetailWith("exec_f03", {
      logLines: [planCreatedEvent("exec_OTHER")],
      decision: GOOD_DECISION,
    });
    const { status, json } = await httpPost(
      serverUnderTest.url,
      "/challenge",
      JSON.stringify({ action: "go" }),
      goodHeaders()
    );
    expect(status).toBe(409);
    expect((json as Record<string, unknown>).error).toBe("no_execution_evidence");
    expect(existsSync(join(serverUnderTest.aegisDir, "challenges"))).toBe(false);
  });

  it("T4: log has only malformed JSON lines → 409 audit_integrity_failed (fail closed, ADR-007 G1)", async () => {
    // Malformed lines are silently skipped by the tailer; events[] stays empty.
    serverUnderTest = await spawnDetailWith("exec_f04", { decision: GOOD_DECISION });
    // Append malformed lines directly to the log (bypassing spawnDetailWith to
    // control exact bytes).
    const logPath = join(serverUnderTest.aegisDir, "audit-log.jsonl");
    appendFileSync(logPath,
      `{"execution_id":"exec_f04","event":"PLAN_CREATED" INVALID\n` +
      `not json at all\n`
    );
    // Brief pause for the tailer to process (it will skip both lines).
    await new Promise((r) => setTimeout(r, 300));
    const { status, json } = await httpPost(
      serverUnderTest.url,
      "/challenge",
      JSON.stringify({ action: "go" }),
      goodHeaders()
    );
    expect(status).toBe(409);
    // Approval admission reads the verified audit log; an unverifiable chain is
    // refused as such rather than being read as "no evidence".
    expect((json as Record<string, unknown>).error).toBe("audit_integrity_failed");
    expect(existsSync(join(serverUnderTest.aegisDir, "challenges"))).toBe(false);
  });
});

// ─── Test 5: events exist but no PLAN_CREATED ─────────────────────────────────

describe("CS-07 Final Corrective: events without PLAN_CREATED", () => {
  it("T5: log has NODE_STARTED but no PLAN_CREATED → 409 no_execution_evidence", async () => {
    serverUnderTest = await spawnDetailWith("exec_f05", {
      logLines: [
        {
          execution_id: "exec_f05",
          event: "NODE_STARTED",
          seq: 1,
          ts: "2026-01-01T00:00:01Z",
          node_id: "n1",
          node_name: "Step",
          node_type: "research",
          model: "claude-sonnet-4-6",
        },
      ],
      decision: GOOD_DECISION,
    });
    const { status, json } = await httpPost(
      serverUnderTest.url,
      "/challenge",
      JSON.stringify({ action: "go" }),
      goodHeaders()
    );
    expect(status).toBe(409);
    expect((json as Record<string, unknown>).error).toBe("no_execution_evidence");
    expect(existsSync(join(serverUnderTest.aegisDir, "challenges"))).toBe(false);
  });
});

// ─── Test 6: PLAN_CREATED for wrong execution ────────────────────────────────

describe("CS-07 Final Corrective: PLAN_CREATED for wrong execution", () => {
  it("T6: PLAN_CREATED for exec_OTHER → 409 no_execution_evidence for exec_f06", async () => {
    serverUnderTest = await spawnDetailWith("exec_f06", {
      logLines: [
        planCreatedEvent("exec_WRONG"),
        // Also add a non-PLAN_CREATED event for the right exec (still no positive
        // evidence for exec_f06 because no PLAN_CREATED).
        {
          execution_id: "exec_f06",
          event: "AUDIT_PASS",
          seq: 2,
          ts: "2026-01-01T00:00:01Z",
        },
      ],
      decision: GOOD_DECISION,
    });
    // Wait for the tailer to ingest (only exec_f06 AUDIT_PASS is visible to it).
    await new Promise((r) => setTimeout(r, 300));
    const { status, json } = await httpPost(
      serverUnderTest.url,
      "/challenge",
      JSON.stringify({ action: "go" }),
      goodHeaders()
    );
    expect(status).toBe(409);
    expect((json as Record<string, unknown>).error).toBe("no_execution_evidence");
    expect(existsSync(join(serverUnderTest.aegisDir, "challenges"))).toBe(false);
  });
});

// ─── Test 7: decision record absent (plan auth missing) ──────────────────────

describe("CS-07 Final Corrective: decision record absent", () => {
  it("T7: live pending gate exists but no decision record → 409 decision_record_not_found", async () => {
    // Positive evidence passes the evidence gate; decision-record gate is the
    // next check and must reject when the authorisation file is absent.
    serverUnderTest = await spawnDetailWith("exec_f07", {
      logLines: [planCreatedEvent("exec_f07"), pendingPlanApprovalEvent("exec_f07")],
      // No decision record planted.
    });
    const { status, json } = await httpPost(
      serverUnderTest.url,
      "/challenge",
      JSON.stringify({ action: "go" }),
      goodHeaders()
    );
    expect(status).toBe(409);
    expect((json as Record<string, unknown>).error).toBe("decision_record_not_found");
    expect(existsSync(join(serverUnderTest.aegisDir, "challenges"))).toBe(false);
  });
});

// ─── Tests 8–10: contradictory terminal/started events ───────────────────────

describe("CS-07 Final Corrective: contradictory state events", () => {
  it("T8: PLAN_CREATED + NODE_STARTED → 409 not_waiting_for_approval", async () => {
    serverUnderTest = await spawnDetailWith("exec_f08", {
      logLines: [
        planCreatedEvent("exec_f08"),
        {
          execution_id: "exec_f08",
          event: "NODE_STARTED",
          seq: 2,
          ts: "2026-01-01T00:00:01Z",
          node_id: "n1",
          node_name: "Step",
          node_type: "research",
          model: "claude-sonnet-4-6",
        },
      ],
      decision: GOOD_DECISION,
    });
    const { status, json } = await httpPost(
      serverUnderTest.url,
      "/challenge",
      JSON.stringify({ action: "go" }),
      goodHeaders()
    );
    expect(status).toBe(409);
    expect((json as Record<string, unknown>).error).toBe("not_waiting_for_approval");
    expect(existsSync(join(serverUnderTest.aegisDir, "challenges"))).toBe(false);
  });

  it("T9: PLAN_CREATED + NODE_STARTED + EXECUTION_COMPLETED → 409 not_waiting_for_approval", async () => {
    serverUnderTest = await spawnDetailWith("exec_f09", {
      logLines: [
        planCreatedEvent("exec_f09"),
        {
          execution_id: "exec_f09",
          event: "NODE_STARTED",
          seq: 2,
          ts: "2026-01-01T00:00:01Z",
          node_id: "n1",
          node_name: "Step",
          node_type: "research",
          model: "claude-sonnet-4-6",
        },
        {
          execution_id: "exec_f09",
          event: "EXECUTION_COMPLETED",
          seq: 3,
          ts: "2026-01-01T00:01:00Z",
        },
      ],
      decision: GOOD_DECISION,
    });
    const { status, json } = await httpPost(
      serverUnderTest.url,
      "/challenge",
      JSON.stringify({ action: "go" }),
      goodHeaders()
    );
    expect(status).toBe(409);
    expect((json as Record<string, unknown>).error).toBe("not_waiting_for_approval");
    expect(existsSync(join(serverUnderTest.aegisDir, "challenges"))).toBe(false);
  });

  it("T10: PLAN_CREATED + NODE_STARTED + ABORTED → 409 not_waiting_for_approval", async () => {
    serverUnderTest = await spawnDetailWith("exec_f10", {
      logLines: [
        planCreatedEvent("exec_f10"),
        {
          execution_id: "exec_f10",
          event: "NODE_STARTED",
          seq: 2,
          ts: "2026-01-01T00:00:01Z",
          node_id: "n1",
          node_name: "Step",
          node_type: "research",
          model: "claude-sonnet-4-6",
        },
        {
          execution_id: "exec_f10",
          event: "ABORTED",
          seq: 3,
          ts: "2026-01-01T00:00:10Z",
          reason: "operator abort",
        },
      ],
      decision: GOOD_DECISION,
    });
    const { status, json } = await httpPost(
      serverUnderTest.url,
      "/challenge",
      JSON.stringify({ action: "go" }),
      goodHeaders()
    );
    expect(status).toBe(409);
    expect((json as Record<string, unknown>).error).toBe("not_waiting_for_approval");
    expect(existsSync(join(serverUnderTest.aegisDir, "challenges"))).toBe(false);
  });
});

// ─── Test 11: node starts between challenge issuance and approval ─────────────

describe("CS-07 Final Corrective: state change between issuance and consumption", () => {
  it("T11: challenge issued in review; node starts before approval → 409 not_waiting_for_approval", { timeout: 20_000 }, async () => {
    const execId = "exec_f11";
    serverUnderTest = await spawnDetailWith(execId, {
      logLines: [planCreatedEvent(execId), pendingPlanApprovalEvent(execId)],
      decision: GOOD_DECISION,
    });

    // Issue a valid challenge while the execution is in review state.
    const chResp = await httpPost(
      serverUnderTest.url,
      "/challenge",
      JSON.stringify({ action: "go" }),
      goodHeaders()
    );
    expect(chResp.status).toBe(200);
    const { challengeId } = chResp.json as Record<string, unknown>;
    expect(typeof challengeId).toBe("string");

    // Append a signed NODE_STARTED event: approval admission reads the
    // verified audit log (ADR-007 G1), exactly like the orchestrator does.
    const logPath = join(serverUnderTest.aegisDir, "audit-log.jsonl");
    new AuditLog(logPath, HMAC_SECRET).append("NODE_STARTED", execId, {
      node_id: "n1",
      node_name: "Step",
      node_type: "research",
      model: "claude-sonnet-4-6",
    });

    // Wait for the tailer to pick up NODE_STARTED and update node status.
    // Note: buildDashboardState keeps phase="review" after NODE_STARTED
    // (executing phase requires an approval record), so we poll /state for
    // node status "RUNNING" instead of a phase change.
    await poll(
      () => httpGet(serverUnderTest!.url, "/state", {}),
      (r) => {
        const j = r.json as Record<string, unknown> | null;
        const nodes = j?.nodes as Record<string, Record<string, unknown>> | null;
        return nodes != null && Object.values(nodes).some((n) => n.status === "RUNNING");
      }
    );

    // Approval must now be rejected.
    const { status, json } = await httpPost(
      serverUnderTest.url,
      "/approve",
      JSON.stringify({ executionId: execId, decision: "go", challengeId }),
      goodHeaders()
    );
    expect(status).toBe(409);
    expect((json as Record<string, unknown>).error).toBe("not_waiting_for_approval");
    // No approval file must exist.
    const approvalsDir = join(serverUnderTest.aegisDir, "approvals");
    expect(existsSync(approvalsDir)).toBe(false);
  });

  it("T12: challenge issued in review; decision record replaced before approval → 409 challenge_stale", async () => {
    const execId = "exec_f12";
    serverUnderTest = await spawnDetailWith(execId, {
      logLines: [planCreatedEvent(execId), pendingPlanApprovalEvent(execId)],
      decision: { decisionId: "dec_v1", planHash: "hash_v1", decidedAt: "2026-01-01T00:00:00Z" },
    });

    // Issue challenge bound to hash_v1.
    const chResp = await httpPost(
      serverUnderTest.url,
      "/challenge",
      JSON.stringify({ action: "go" }),
      goodHeaders()
    );
    expect(chResp.status).toBe(200);
    const { challengeId } = chResp.json as Record<string, unknown>;

    // Replace the decision record with a different planHash.
    const decisionsDir = join(serverUnderTest.aegisDir, "decisions");
    mkdirSync(decisionsDir, { recursive: true });
    writeFileSync(
      join(decisionsDir, `${execId}.json`),
      JSON.stringify(makeDecisionRecord(
        execId,
        realpathSync(serverUnderTest.aegisDir),
        { decisionId: "dec_v2", planHash: "hash_v2", decidedAt: "2026-01-01T00:01:00Z" },
      ))
    );

    // Approval must be rejected because challenge.planHash !== new decision.planHash.
    const { status, json } = await httpPost(
      serverUnderTest.url,
      "/approve",
      JSON.stringify({ executionId: execId, decision: "go", challengeId }),
      goodHeaders()
    );
    expect(status).toBe(409);
    expect((json as Record<string, unknown>).error).toBe("challenge_stale");
    // No approval file must exist.
    const approvalsDir = join(serverUnderTest.aegisDir, "approvals");
    expect(existsSync(approvalsDir)).toBe(false);
  });
});

// ─── Tests 13–14: happy path ──────────────────────────────────────────────────

describe("CS-07 Final Corrective: positive evidence — challenge issues and approval succeeds once", () => {
  it("T13: valid PLAN_CREATED + decision record → challenge issued (200)", async () => {
    const execId = "exec_f13";
    serverUnderTest = await spawnDetailWith(execId, {
      logLines: [planCreatedEvent(execId), pendingPlanApprovalEvent(execId)],
      decision: GOOD_DECISION,
    });
    const { status, json } = await httpPost(
      serverUnderTest.url,
      "/challenge",
      JSON.stringify({ action: "go" }),
      goodHeaders()
    );
    expect(status).toBe(200);
    const { challengeId } = json as Record<string, unknown>;
    expect(typeof challengeId).toBe("string");
    expect(/^[0-9a-f]{64}$/.test(challengeId as string)).toBe(true);
    // Exactly one challenge file must exist.
    const challengesDir = join(serverUnderTest.aegisDir, "challenges");
    const challengeFiles = readdirSync(challengesDir).filter((f) => f.endsWith(".json"));
    expect(challengeFiles.length).toBe(1);
  });

  it("T14: valid challenge with unchanged review state → approval succeeds once; second use rejected", async () => {
    const execId = "exec_f14";
    serverUnderTest = await spawnDetailWith(execId, {
      logLines: [planCreatedEvent(execId), pendingPlanApprovalEvent(execId)],
      decision: GOOD_DECISION,
    });

    // Obtain challenge.
    const chResp = await httpPost(
      serverUnderTest.url,
      "/challenge",
      JSON.stringify({ action: "go" }),
      goodHeaders()
    );
    expect(chResp.status).toBe(200);
    const { challengeId } = chResp.json as Record<string, unknown>;

    // First approval → accepted.
    const first = await httpPost(
      serverUnderTest.url,
      "/approve",
      JSON.stringify({ executionId: execId, decision: "go", challengeId }),
      goodHeaders()
    );
    expect(first.status).toBe(200);
    expect((first.json as Record<string, unknown>).accepted).toBe(true);

    // Approval file must now exist.
    const approvalsDir = join(serverUnderTest.aegisDir, "approvals");
    expect(existsSync(approvalsDir)).toBe(true);

    // Second approval with the same challengeId → rejected. The core approval
    // gate (ADR-007 G1) sees the recorded decision before the challenge-used
    // check, so the error is the finality code "already_decided".
    const second = await httpPost(
      serverUnderTest.url,
      "/approve",
      JSON.stringify({ executionId: execId, decision: "go", challengeId }),
      goodHeaders()
    );
    expect(second.status).toBe(409);
    expect((second.json as Record<string, unknown>).error).toBe("already_decided");
  });
});
