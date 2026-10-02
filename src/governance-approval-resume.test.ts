/**
 * Aegis Governance Contract Corrective R2 — approval must resume the runtime.
 *
 * APPROVAL-RESUME-01, APPROVAL-DECLINE-01, PROJECT-01, PROJECT-02.
 *
 * R1's tests proved `POST /approve` answered 200. That is exactly the gap Codex
 * found: a 200 says a FILE was written, not that the orchestration runtime ever
 * consumed it. Every test here therefore crosses all four layers —
 * HTTP → persistence → runtime → audit — and asserts on the audit log, which is
 * the only authority for what actually happened.
 *
 * Nothing below calls `resolveGate`, `startRun` or any runtime function to make
 * the assertion pass. The only inputs are HTTP requests a browser could make.
 */
import { describe, it, expect, afterEach } from "vitest";
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, readdirSync, realpathSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, spawn, spawnSync } from "child_process";
import { contextForProject } from "./project-context.js";
import { createRun, getRun } from "./run-store.js";
import { startRun } from "./orchestration-runtime.js";
import type { DAGPlan } from "./decomposer.js";
import { boundTestContext } from "./test-support/test-target.js";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const HMAC = "governance-resume-test-secret";
const TOKEN = "governance-resume-test-token";

// Runs are created by THIS process and read back by the spawned dashboard;
// both must sign the chain with the same secret or the server's read fails closed.
process.env.AEGIS_HMAC_SECRET = HMAC;

// The four checks every mutating dashboard request must pass (origin, auth,
// content-type, custom header). `X-Aegis-Request` is presence-only by design —
// it exists to force a CORS preflight, not as a shared secret.
const MUT = {
  "Content-Type": "application/json",
  "X-Aegis-Request": "1",
  "Authorization": `Bearer ${TOKEN}`,
};

function planFor(goal: string, ids: string[]): DAGPlan {
  return {
    planVersion: 3,
    goal, risk_level: "L2",
    nodes: ids.map((id, i) => ({
      id, name: `${goal} ${id}`, description: `desc ${id}`,
      type: "implement", depends_on: i === 0 ? [] : [ids[i - 1] as string],
      risk_level: "L2", estimated_tokens: 1000 + i, required_capabilities: ["fileRead", "fileWrite"],
      artifacts: ["package.json"],
    })),
  } as unknown as DAGPlan;
}
const stub = (plan: DAGPlan) => async () => ({
  ok: true, status: 200,
  json: async () => ({ content: [{ type: "text", text: JSON.stringify(plan) }] }),
});

/** Drive the REAL runtime to the plan-approval gate and stop there. */
async function gatedRun(root: string, project: string, goal: string, ids: string[]) {
  const ctx = boundTestContext(project, root);
  const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true } as never, goal);
  const executor = safeTestExecutor();
  const previousExecutor = process.env.AEGIS_EXECUTOR;
  // startRun creates and persists the PolicyDecision. Pin the deterministic
  // native test executable for that entire capture boundary, then restore the
  // caller's environment; a dashboard-side value cannot repair a late capture.
  process.env.AEGIS_EXECUTOR = executor;
  try {
    await startRun(ctx, run.id, { decompose: { apiKey: "k", fetcher: stub(planFor(goal, ids)) } } as never);
  } finally {
    if (previousExecutor === undefined) delete process.env.AEGIS_EXECUTOR;
    else process.env.AEGIS_EXECUTOR = previousExecutor;
  }
  const after = getRun(ctx, run.id);
  if (!after || after.status !== "waiting_for_approval") {
    throw new Error(`run did not reach the plan gate (status: ${after?.status})`);
  }
  const persisted = JSON.parse(
    readFileSync(join(ctx.decisionsDir, `${after.executionId}.json`), "utf8")
  ) as { approvedExecutor?: { resolvedPath?: string } };
  expect(persisted.approvedExecutor?.resolvedPath).toBe(realpathSync(executor));
  expect(persisted.approvedExecutor?.resolvedPath).not.toMatch(/(?:^|[\\/])(?:claude|claude\.exe|codex|codex\.exe)$/i);
  return after;
}

/** A native, deterministic CLI-shaped executor whose invocation is observable. */
function safeTestExecutor(): string {
  const testDir = dir;
  if (!testDir) throw new Error("test temp directory has not been created");
  const executable = join(testDir, "safe-test-executor");
  if (existsSync(executable)) return executable;
  const source = join(testDir, "safe-test-executor.c");
  const marker = join(testDir, "safe-test-executor-invoked.txt");
  writeFileSync(source, `#include <stdio.h>
int main(void) {
  FILE *marker = fopen(${JSON.stringify(marker)}, "a");
  if (marker != NULL) { fputs("invoked\\n", marker); fclose(marker); }
  puts("{\\"result\\":\\"stub node output\\",\\"usage\\":{\\"input_tokens\\":11,\\"output_tokens\\":7}}");
  return 0;
}
`);
  const compiled = spawnSync("cc", ["-O0", "-o", executable, source], { encoding: "utf8" });
  if (compiled.status !== 0) {
    throw new Error(`could not build safe native test executor: ${compiled.stderr ?? compiled.error}`);
  }
  rmSync(source, { force: true });
  chmodSync(executable, 0o700);
  return executable;
}

/** Canvas dashboard started ON `startupProject`, exactly as `aegis dashboard` does. */
function serve(tmpDir: string, root: string, startupProject: string): Promise<{ child: ChildProcess; url: string }> {
  const p = join(root, "projects", startupProject);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_BIN, "--canvas", "--no-open"], {
      cwd: tmpDir,
      env: {
        ...process.env,
        AEGIS_ROOT: root, AEGIS_HMAC_SECRET: HMAC, AEGIS_DASHBOARD_TOKEN: TOKEN,
        // Deliberately hostile late override: the continuation must consume
        // the identity already persisted in the PolicyDecision.
        AEGIS_EXECUTOR: "claude",
        AEGIS_PROJECT_NAME: startupProject,
        AEGIS_AUDIT_LOG: join(p, "audit-log.jsonl"),
        AEGIS_APPROVALS_DIR: join(p, "approvals"),
        AEGIS_DECISIONS_DIR: join(p, "decisions"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const t = setTimeout(() => { child.kill(); reject(new Error("startup timeout")); }, 10000);
    let buf = "";
    child.stdout?.on("data", (c: Buffer) => {
      buf += c.toString();
      for (const line of buf.split("\n")) {
        if (!line.trim()) continue;
        try { const i = JSON.parse(line) as { url?: string };
          if (i.url) { clearTimeout(t); resolve({ child, url: i.url }); return; } }
        catch { /* not json */ }
      }
    });
    child.on("error", reject);
  });
}

function events(root: string, project: string, execId: string): Record<string, unknown>[] {
  const p = join(root, "projects", project, "audit-log.jsonl");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").trim().split("\n").filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((e) => e["execution_id"] === execId);
}

const gateOutcomes = (evs: Record<string, unknown>[]) =>
  evs.filter((e) => e["event"] === "SCHEDULE_DECISION" && e["gate"] === "plan_approval")
     .map((e) => e["outcome"]);

/** The browser's two-step: obtain a challenge, then post the decision. */
async function decideViaBrowser(url: string, execId: string, project: string | null, decision: "go" | "abort") {
  const q = project ? `?project=${encodeURIComponent(project)}` : "";
  const viewResponse = await fetch(`${url}/api/execution/${execId}/governance${q}`, {
    headers: MUT,
  });
  const view = await viewResponse.json() as {
    plan?: { planHash?: string | null; decisionId?: string | null };
    governance?: { plan?: { planHash?: string | null; decisionId?: string | null } };
  };
  const plan = view.governance?.plan ?? view.plan;
  const expectedBinding = { planHash: plan?.planHash, decisionId: plan?.decisionId };
  if (!viewResponse.ok || typeof expectedBinding.planHash !== "string" || typeof expectedBinding.decisionId !== "string") {
    throw new Error(`governance projection did not expose an approval binding: ${JSON.stringify(view)}`);
  }
  const cr = await fetch(`${url}/api/execution/${execId}/challenge${q}`, {
    method: "POST", headers: MUT,
    body: JSON.stringify({ executionId: execId, action: decision, expectedBinding }),
  });
  const cb = await cr.json() as { challengeId?: string; error?: string };
  if (!cr.ok) return { challengeStatus: cr.status, challenge: cb, approveStatus: 0, approve: {} as Record<string, unknown> };
  const ar = await fetch(`${url}/approve${q}`, {
    method: "POST", headers: MUT,
    body: JSON.stringify({ executionId: execId, decision, challengeId: cb.challengeId, expectedBinding }),
  });
  return {
    challengeStatus: cr.status, challenge: cb,
    approveStatus: ar.status, approve: await ar.json() as Record<string, unknown>,
  };
}

async function waitFor(fn: () => boolean, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 120));
  }
  return false;
}

let handle: { child: ChildProcess; url: string } | null = null;
let dir: string | null = null;
afterEach(() => {
  if (handle) { try { handle.child.kill("SIGKILL"); } catch { /* gone */ } handle = null; }
  if (dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } dir = null; }
});

function freshRoot(prefix: string) {
  dir = mkdtempSync(join(tmpdir(), prefix));
  const root = join(dir, ".aegis");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "keyfile"), HMAC, { mode: 0o600 });
  return root;
}

// ─── APPROVAL-RESUME-01 ──────────────────────────────────────────────────────

describe("APPROVAL-RESUME-01 — browser Authorise resumes the runtime", () => {
  it("closes pending → approved → EXECUTION_STARTED with no manual intervention", async () => {
    const root = freshRoot("aegis-resume-go-");
    const run = await gatedRun(root, "default", "Resume objective", ["r1", "r2"]);
    const execId = run.executionId as string;

    // Precondition: the gate is open and NOTHING effectful has happened.
    expect(gateOutcomes(events(root, "default", execId))).toEqual(["pending"]);
    expect(events(root, "default", execId).some((e) => e["event"] === "EXECUTION_STARTED")).toBe(false);

    handle = await serve(dir as string, root, "default");
    const r = await decideViaBrowser(handle.url, execId, "default", "go");

    expect(r.challengeStatus).toBe(200);
    expect(r.approveStatus).toBe(200);
    expect(r.approve["accepted"]).toBe(true);

    // THE ACTUAL ACCEPTANCE, asserted BEFORE anything about the response shape:
    // the audit log must close the gate and start execution on its own.
    const ok = await waitFor(() => {
      const e = events(root, "default", execId);
      return gateOutcomes(e).includes("approved") && e.some((x) => x["event"] === "EXECUTION_STARTED");
    });
    const after = events(root, "default", execId);
    expect(ok, `outcomes=${JSON.stringify(gateOutcomes(after))}`).toBe(true);
    const safeExecutorInvoked = await waitFor(() =>
      existsSync(join(dir as string, "safe-test-executor-invoked.txt"))
    );
    expect(safeExecutorInvoked, "dashboard continuation must invoke the persisted safe executor before cleanup").toBe(true);

    // Ordering: pending strictly before approved, approved strictly before start.
    const seqOf = (pred: (e: Record<string, unknown>) => boolean) =>
      after.findIndex(pred);
    const pending = seqOf((e) => e["event"] === "SCHEDULE_DECISION" && e["outcome"] === "pending");
    const approved = seqOf((e) => e["event"] === "SCHEDULE_DECISION" && e["outcome"] === "approved");
    const started = seqOf((e) => e["event"] === "EXECUTION_STARTED");
    expect(pending).toBeGreaterThanOrEqual(0);
    expect(approved).toBeGreaterThan(pending);
    expect(started).toBeGreaterThan(approved);

    // And the approval the runtime consumed is bound to the reviewed plan.
    const decision = JSON.parse(
      readFileSync(join(root, "projects", "default", "decisions", `${execId}.json`), "utf8")
    ) as { planHash: string; decisionId: string };
    const approvedEv = after[approved] as Record<string, unknown>;
    expect(approvedEv["plan_hash"]).toBe(decision.planHash);
    expect(approvedEv["decision_id"]).toBe(decision.decisionId);

    // Only now: the response must have reported the resume it really performed,
    // so the UI is never told "authorised" while the runtime sits pending.
    const runtime = r.approve["runtime"] as { resumed: boolean; runId: string; status: string };
    expect(runtime.resumed).toBe(true);
    expect(runtime.runId).toBe(run.id);
  }, 60000);
});

// ─── APPROVAL-DECLINE-01 ─────────────────────────────────────────────────────

describe("APPROVAL-DECLINE-01 — browser Decline resolves the runtime too", () => {
  it("closes pending → rejected and never starts execution", async () => {
    const root = freshRoot("aegis-resume-no-");
    const run = await gatedRun(root, "default", "Declined objective", ["d1", "d2"]);
    const execId = run.executionId as string;

    handle = await serve(dir as string, root, "default");
    const r = await decideViaBrowser(handle.url, execId, "default", "abort");
    expect(r.approveStatus).toBe(200);

    const ok = await waitFor(() => gateOutcomes(events(root, "default", execId)).includes("rejected"));
    const after = events(root, "default", execId);
    expect(ok, `outcomes=${JSON.stringify(gateOutcomes(after))}`).toBe(true);

    expect(gateOutcomes(after)).toEqual(["pending", "rejected"]);
    expect(after.some((e) => e["event"] === "EXECUTION_STARTED")).toBe(false);
    expect(after.some((e) => e["event"] === "NODE_STARTED")).toBe(false);
    expect(after.some((e) => e["event"] === "ABORTED")).toBe(true);

    // Give any (incorrectly) spawned runner a chance to appear, then re-assert.
    await new Promise((r2) => setTimeout(r2, 1200));
    expect(events(root, "default", execId).some((e) => e["event"] === "EXECUTION_STARTED")).toBe(false);

    expect((r.approve["runtime"] as { resumed: boolean }).resumed).toBe(true);
  }, 60000);
});

// ─── PROJECT-01 ──────────────────────────────────────────────────────────────

describe("PROJECT-01 — approval acts on the project the operator is viewing", () => {
  it("a dashboard started on alpha can authorise beta, and beta's runtime resumes", async () => {
    const root = freshRoot("aegis-proj-01-");
    const alpha = await gatedRun(root, "alpha", "Alpha objective", ["a1", "a2"]);
    const beta = await gatedRun(root, "beta", "Beta objective", ["b1", "b2"]);
    const betaExec = beta.executionId as string;

    // Started on ALPHA — the defect condition.
    handle = await serve(dir as string, root, "alpha");

    const r = await decideViaBrowser(handle.url, betaExec, "beta", "go");
    expect(r.challengeStatus, `challenge said ${JSON.stringify(r.challenge)}`).toBe(200);
    expect(r.approveStatus).toBe(200);
    expect((r.approve["project"] as string)).toBe("beta");

    const ok = await waitFor(() => {
      const e = events(root, "beta", betaExec);
      return gateOutcomes(e).includes("approved") && e.some((x) => x["event"] === "EXECUTION_STARTED");
    });
    expect(ok, `beta outcomes=${JSON.stringify(gateOutcomes(events(root, "beta", betaExec)))}`).toBe(true);

    // Beta's approval landed in BETA's approvals directory, and only there.
    expect(existsSync(join(root, "projects", "beta", "approvals", `${betaExec}.json`))).toBe(true);
    const alphaApprovals = existsSync(join(root, "projects", "alpha", "approvals"))
      ? readdirSync(join(root, "projects", "alpha", "approvals")) : [];
    expect(alphaApprovals).toEqual([]);

    // Alpha is exactly as it was: still pending, never started.
    const alphaEvents = events(root, "alpha", alpha.executionId as string);
    expect(gateOutcomes(alphaEvents)).toEqual(["pending"]);
    expect(alphaEvents.some((e) => e["event"] === "EXECUTION_STARTED")).toBe(false);

    const runtime = r.approve["runtime"] as { resumed: boolean; runId: string };
    expect(runtime.resumed).toBe(true);
    expect(runtime.runId).toBe(beta.id);
  }, 60000);
});

// ─── PROJECT-02 ──────────────────────────────────────────────────────────────

describe("PROJECT-02 — project identity is part of governance object resolution", () => {
  it("a beta decision cannot touch an alpha run that shares its execution id", async () => {
    const root = freshRoot("aegis-proj-02-");
    const alpha = await gatedRun(root, "alpha", "Alpha same-id", ["a1", "a2"]);
    const beta = await gatedRun(root, "beta", "Beta same-id", ["b1", "b2"]);

    // Force the collision the defect assumed could not happen: give alpha's run
    // beta's execution id, so `executionId` alone no longer identifies a run.
    const alphaCtx = boundTestContext("alpha", root);
    const betaExec = beta.executionId as string;
    const alphaRunPath = join(alphaCtx.runsDir, `${alpha.id}.json`);
    const alphaRun = JSON.parse(readFileSync(alphaRunPath, "utf8")) as Record<string, unknown>;
    const alphaOriginalExec = alphaRun["executionId"] as string;
    alphaRun["executionId"] = betaExec;
    writeFileSync(alphaRunPath, JSON.stringify(alphaRun));

    handle = await serve(dir as string, root, "alpha");

    const r = await decideViaBrowser(handle.url, betaExec, "beta", "go");
    expect(r.approveStatus).toBe(200);

    await waitFor(() => gateOutcomes(events(root, "beta", betaExec)).includes("approved"));

    // BETA advanced.
    expect(gateOutcomes(events(root, "beta", betaExec))).toContain("approved");
    // ALPHA did not — no approval file, no gate movement, on either id.
    const alphaApprovals = existsSync(join(root, "projects", "alpha", "approvals"))
      ? readdirSync(join(root, "projects", "alpha", "approvals")) : [];
    expect(alphaApprovals).toEqual([]);
    expect(gateOutcomes(events(root, "alpha", alphaOriginalExec))).toEqual(["pending"]);
    expect(events(root, "alpha", betaExec)).toEqual([]);

    // And a challenge issued for beta may not be redeemed against alpha.
    const cr = await fetch(`${handle.url}/api/execution/${alphaOriginalExec}/challenge?project=alpha`, {
      method: "POST", headers: MUT, body: JSON.stringify({ executionId: alphaOriginalExec, action: "go" }),
    });
    const cb = await cr.json() as { challengeId?: string };
    expect(cr.status).toBe(200);
    const cross = await fetch(`${handle.url}/approve?project=beta`, {
      method: "POST", headers: MUT,
      body: JSON.stringify({ executionId: alphaOriginalExec, decision: "go", challengeId: cb.challengeId }),
    });
    // Beta does not own that execution at all, so it is refused before any write.
    expect([404, 409]).toContain(cross.status);
  }, 60000);
});
