/**
 * PLAN-01 / PLAN-03 — run-scoped plan identity, end to end.
 *
 * These drive the REAL orchestration runtime to the plan-approval gate (via the
 * injectable decompose seam) and then read the plan back through the dashboard's
 * HTTP surface, so they prove the binding the product depends on rather than the
 * shape of a fixture.
 */
import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ChildProcess, spawn } from "child_process";
import { contextForProject } from "./project-context.js";
import { createRun, getRun } from "./run-store.js";
import { startRun } from "./orchestration-runtime.js";
import type { DAGPlan } from "./decomposer.js";
import { boundTestContext } from "./test-support/test-target.js";

const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const HMAC = "plan-scope-test-secret";
const TOKEN = "plan-scope-test-token";

// The runs below are written by THIS process and read back by the spawned
// dashboard. Both must sign the audit chain with the same secret, or the
// server's read fails closed and the plan endpoint 500s.
process.env.AEGIS_HMAC_SECRET = HMAC;

function planFor(goal: string, ids: string[]): DAGPlan {
  return {
    planVersion: 3,
    goal, risk_level: "L2",
    nodes: ids.map((id, i) => ({
      id, name: `${goal} task ${id}`, description: `desc ${id}`,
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

async function gatedRun(root: string, project: string, goal: string, ids: string[]) {
  const ctx = boundTestContext(project, root);
  const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true } as never, goal);
  await startRun(ctx, run.id, { decompose: { apiKey: "k", fetcher: stub(planFor(goal, ids)) } } as never);
  return getRun(ctx, run.id)!;
}

function serve(tmpDir: string, project: string): Promise<{ child: ChildProcess; url: string }> {
  const root = join(tmpDir, ".aegis");
  const p = join(root, "projects", project);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_BIN, "--canvas", "--no-open"], {
      cwd: tmpDir,
      env: { ...process.env, AEGIS_ROOT: root, AEGIS_HMAC_SECRET: HMAC, AEGIS_DASHBOARD_TOKEN: TOKEN,
             AEGIS_AUDIT_LOG: join(p, "audit-log.jsonl"),
             AEGIS_APPROVALS_DIR: join(p, "approvals"),
             AEGIS_DECISIONS_DIR: join(p, "decisions") },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const t = setTimeout(() => { child.kill(); reject(new Error("startup timeout")); }, 10000);
    let buf = "";
    child.stdout?.on("data", (c: Buffer) => {
      buf += c.toString();
      for (const line of buf.split("\n")) {
        if (!line.trim()) continue;
        try { const i = JSON.parse(line); if (i.url) { clearTimeout(t); resolve({ child, url: i.url }); return; } }
        catch { /* not json */ }
      }
    });
    child.on("error", reject);
  });
}

let handle: { child: ChildProcess; url: string } | null = null;
let dir: string | null = null;
afterEach(() => {
  if (handle) { try { handle.child.kill("SIGKILL"); } catch { /* gone */ } handle = null; }
  if (dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } dir = null; }
});

describe("PLAN-01 — a run can never be shown another run's plan", () => {
  it("each execution resolves only its own tasks", async () => {
    dir = mkdtempSync(join(tmpdir(), "aegis-planscope-"));
    const root = join(dir, ".aegis");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "keyfile"), HMAC, { mode: 0o600 });

    const a = await gatedRun(root, "default", "Alpha objective", ["a1", "a2"]);
    const b = await gatedRun(root, "default", "Beta objective", ["b1", "b2", "b3"]);
    expect(a.status).toBe("waiting_for_approval");
    expect(b.status).toBe("waiting_for_approval");
    expect(a.graphId).not.toBe(b.graphId);

    // A global current-plan.yml exists and describes NEITHER run. Before the
    // corrective this file was what the plan surface rendered.
    mkdirSync(join(root, "projects", "default"), { recursive: true });
    writeFileSync(join(root, "projects", "default", "current-plan.yml"),
      'goal: "unrelated"\nrisk_level: L1\nnodes:\n  - id: zz\n    name: "Unrelated task"\n' +
      '    description: "d"\n    type: implement\n    depends_on: []\n    risk_level: L1\n    estimated_tokens: 1\n');

    handle = await serve(dir, "default");
    const get = async (execId: string) => {
      const r = await fetch(`${handle!.url}/api/execution/${execId}/plan?project=default`);
      const body = await r.json() as Record<string, unknown>;
      if (r.status !== 200) console.error("plan endpoint said", r.status, body);
      return { status: r.status, body };
    };

    const ra = await get(a.executionId as string);
    const rb = await get(b.executionId as string);
    expect(ra.status).toBe(200);
    expect(rb.status).toBe(200);

    const idsOf = (body: Record<string, unknown>) =>
      (((body.graph as Record<string, unknown>)?.nodes as Array<{ id: string }>) ?? []).map((n) => n.id).sort();

    expect(idsOf(ra.body)).toEqual(["a1", "a2"]);
    expect(idsOf(rb.body)).toEqual(["b1", "b2", "b3"]);
    // and neither leaks the other's tasks, nor the unrelated global plan
    expect(idsOf(ra.body)).not.toContain("b1");
    expect(idsOf(rb.body)).not.toContain("a1");
    expect(idsOf(ra.body)).not.toContain("zz");
    expect(idsOf(rb.body)).not.toContain("zz");
    expect(ra.body.runId).toBe(a.id);
    expect(rb.body.runId).toBe(b.id);
  }, 40000);

  it("an execution with no owning run is refused, not defaulted", async () => {
    dir = mkdtempSync(join(tmpdir(), "aegis-planscope2-"));
    const root = join(dir, ".aegis");
    mkdirSync(join(root, "projects", "default"), { recursive: true });
    writeFileSync(join(root, "keyfile"), HMAC, { mode: 0o600 });
    await gatedRun(root, "default", "Only run", ["x1"]);

    handle = await serve(dir, "default");
    const r = await fetch(`${handle.url}/api/execution/exec_deadbeefdead/plan?project=default`);
    expect(r.status).toBe(404);
    expect((await r.json() as { error: string }).error).toBe("no_run_for_execution");
  }, 40000);
});

describe("PLAN-03 — the approved plan is the executed plan", () => {
  it("the gate records a plan_hash that matches the persisted decision", async () => {
    dir = mkdtempSync(join(tmpdir(), "aegis-planhash-"));
    const root = join(dir, ".aegis");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "keyfile"), HMAC, { mode: 0o600 });

    const run = await gatedRun(root, "default", "Bound objective", ["h1", "h2"]);
    const execId = run.executionId as string;
    const p = join(root, "projects", "default");

    const decision = JSON.parse(readFileSync(join(p, "decisions", `${execId}.json`), "utf8")) as
      { planHash: string; decisionId: string };
    const events = readFileSync(join(p, "audit-log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const gate = events.find((e) => e.event === "SCHEDULE_DECISION" && e.gate === "plan_approval");

    expect(gate).toBeTruthy();
    expect(gate.outcome).toBe("pending");
    expect(gate.plan_hash).toBe(decision.planHash);
    expect(gate.decision_id).toBe(decision.decisionId);

    // and nothing effectful has happened yet
    expect(events.some((e) => e.event === "EXECUTION_STARTED")).toBe(false);
    expect(events.some((e) => e.event === "NODE_STARTED")).toBe(false);
  }, 40000);
});
