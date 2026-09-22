/**
 * ADR-007 G1 / R7 — CLI and Dashboard plan approval are one governance path.
 *
 * Two byte-identical projects are driven by the REAL runtime to the plan
 * approval gate. One is decided through `aegis await-approval` (terminal), the
 * other through the dashboard's challenge → `/approve` (browser). The persisted
 * approval record and the authoritative audit path the runtime emits must be
 * identical, except for the fields that legitimately differ: `source`, time,
 * dashboard session attribution, and per-run identities (execution, decision,
 * graph ids).
 *
 * The dashboard is started with a nonexistent executor so a runner it spawns
 * after Go fails closed without invoking any model. The comparison window ends
 * at EXECUTION_STARTED / ABORTED, before any runner activity.
 */
import { afterEach, describe, expect, it } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { DAGPlan } from "./decomposer.js";
import { startRun } from "./orchestration-runtime.js";
import { contextForProject } from "./project-context.js";
import { createRun, getRun } from "./run-store.js";

const CLI_BIN = join(__dirname, "../bin/aegis.js");
const SERVER_BIN = join(__dirname, "../bin/aegis-dashboard.js");
const HMAC = "plan-approval-parity-secret";
const TOKEN = "plan-approval-parity-token";
const PROJECT = "default";
const GOAL = "Parity objective";
const NODE_IDS = ["p1", "p2"];

// The runtime (this process), the CLI, and the dashboard all verify one chain.
process.env.AEGIS_HMAC_SECRET = HMAC;

const MUT = { "Content-Type": "application/json", "X-Aegis-Request": "1", Authorization: `Bearer ${TOKEN}` };

type Event = Record<string, unknown>;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) {
    try { fn(); } catch { /* best effort */ }
  }
});

function plan(): DAGPlan {
  return {
    goal: GOAL, risk_level: "L2",
    nodes: NODE_IDS.map((id, i) => ({
      id, name: `${GOAL} ${id}`, description: `desc ${id}`, type: "implement",
      depends_on: i === 0 ? [] : [NODE_IDS[i - 1] as string], risk_level: "L2",
      estimated_tokens: 1000 + i, required_capabilities: ["fileRead", "fileWrite"],
    })),
  } as unknown as DAGPlan;
}

async function gatedProject(label: string): Promise<{ dir: string; root: string; executionId: string }> {
  const dir = mkdtempSync(join(tmpdir(), `aegis-parity-${label}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, ".aegis");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "keyfile"), HMAC, { mode: 0o600 });
  const ctx = contextForProject(PROJECT, root);
  const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true } as never, GOAL);
  const fetcher = async () => ({
    ok: true, status: 200, json: async () => ({ content: [{ type: "text", text: JSON.stringify(plan()) }] }),
  });
  await startRun(ctx, run.id, { decompose: { apiKey: "k", fetcher } } as never);
  const gated = getRun(ctx, run.id);
  if (gated?.status !== "waiting_for_approval" || !gated.executionId) {
    throw new Error(`run did not reach the plan gate (status: ${gated?.status})`);
  }
  return { dir, root, executionId: gated.executionId };
}

const projectDir = (root: string) => join(root, "projects", PROJECT);

function eventsFor(root: string, executionId: string): Event[] {
  const path = join(projectDir(root), "audit-log.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as Event)
    .filter((e) => e["execution_id"] === executionId);
}

/** Events the approval produced: after the pending gate, through the runtime's terminal answer. */
function approvalPath(events: Event[]): Event[] {
  const pending = events.findIndex((e) => e["event"] === "SCHEDULE_DECISION" && e["outcome"] === "pending");
  const end = events.findIndex((e, i) => i > pending && (e["event"] === "EXECUTION_STARTED" || e["event"] === "ABORTED"));
  return pending >= 0 && end > pending ? events.slice(pending + 1, end + 1) : [];
}

const PER_RUN = ["ts", "seq", "hmac", "execution_id", "decision_id", "graph_id", "source", "attribution"];
function normalizeEvent(e: Event): Event {
  return Object.fromEntries(Object.entries(e).filter(([k]) => !PER_RUN.includes(k)));
}

const PER_SURFACE = ["source", "decidedAt", "decisionId", "operator_fingerprint", "attribution"];
function normalizeRecord(r: Event): Event {
  return Object.fromEntries(Object.entries(r).filter(([k]) => !PER_SURFACE.includes(k)));
}

function readJson(path: string): Event {
  return JSON.parse(readFileSync(path, "utf8")) as Event;
}

function decideViaTerminal(p: { dir: string; root: string; executionId: string }, decision: "go" | "abort"): Event {
  const stdout = execFileSync(process.execPath, [CLI_BIN, "await-approval", p.executionId], {
    cwd: p.dir,
    env: { ...process.env, AEGIS_ROOT: p.root, AEGIS_PROJECT: PROJECT, AEGIS_HMAC_SECRET: HMAC, AEGIS_AWAIT_STDIN: "1" },
    input: `${decision}\n`,
    encoding: "utf8",
    timeout: 30000,
  });
  return JSON.parse(stdout) as Event;
}

function serve(p: { dir: string; root: string }): Promise<{ child: ChildProcess; url: string }> {
  const dir = projectDir(p.root);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_BIN, "--canvas", "--no-open"], {
      cwd: p.dir,
      env: {
        ...process.env,
        AEGIS_ROOT: p.root, AEGIS_HMAC_SECRET: HMAC, AEGIS_DASHBOARD_TOKEN: TOKEN,
        AEGIS_PROJECT_NAME: PROJECT,
        AEGIS_AUDIT_LOG: join(dir, "audit-log.jsonl"),
        AEGIS_APPROVALS_DIR: join(dir, "approvals"),
        AEGIS_DECISIONS_DIR: join(dir, "decisions"),
        AEGIS_EXECUTOR: join(p.dir, "no-such-executor"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    cleanups.push(() => child.kill("SIGKILL"));
    const timer = setTimeout(() => { child.kill(); reject(new Error("dashboard startup timeout")); }, 10000);
    let buf = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      for (const line of buf.split("\n")) {
        try {
          const info = JSON.parse(line) as { url?: string };
          if (info.url) { clearTimeout(timer); resolve({ child, url: info.url }); return; }
        } catch { /* not the startup line */ }
      }
    });
    child.on("error", reject);
  });
}

async function decideViaDashboard(p: { dir: string; root: string; executionId: string }, decision: "go" | "abort"): Promise<Event> {
  const { url } = await serve(p);
  const q = `?project=${PROJECT}`;
  const viewResponse = await fetch(`${url}/api/execution/${p.executionId}/governance${q}`, { headers: MUT });
  const view = await viewResponse.json() as {
    governance?: { plan?: { planHash?: string | null; decisionId?: string | null } };
  };
  const binding = view.governance?.plan;
  const expectedBinding = { planHash: binding?.planHash, decisionId: binding?.decisionId };
  expect(viewResponse.status).toBe(200);
  expect(expectedBinding.planHash).toEqual(expect.any(String));
  expect(expectedBinding.decisionId).toEqual(expect.any(String));
  const challenge = await fetch(`${url}/api/execution/${p.executionId}/challenge${q}`, {
    method: "POST", headers: MUT, body: JSON.stringify({ action: decision, expectedBinding }),
  });
  expect(challenge.status).toBe(200);
  const { challengeId } = await challenge.json() as { challengeId: string };
  const approve = await fetch(`${url}/approve${q}`, {
    method: "POST", headers: MUT,
    body: JSON.stringify({ executionId: p.executionId, decision, challengeId, expectedBinding }),
  });
  expect(approve.status).toBe(200);
  return await approve.json() as Event;
}

describe("R7 — CLI and Dashboard plan approval parity (ADR-007 G1)", () => {
  for (const decision of ["go", "abort"] as const) {
    it(`${decision}: same persisted record and same runtime audit path from both surfaces`, async () => {
      const terminal = await gatedProject(`cli-${decision}`);
      const browser = await gatedProject(`dash-${decision}`);

      const cliOut = decideViaTerminal(terminal, decision);
      const dashOut = await decideViaDashboard(browser, decision);

      // Both surfaces handed the decision to the same runtime path, which consumed it.
      const expectedStatus = decision === "go" ? "running" : "failed";
      expect(cliOut["runtime"]).toMatchObject({ resumed: true, status: expectedStatus });
      expect(dashOut["runtime"]).toMatchObject({ resumed: true, status: expectedStatus });

      // ── Persisted approval record ──
      const cliRecord = readJson(join(projectDir(terminal.root), "approvals", `${terminal.executionId}.json`));
      const dashRecord = readJson(join(projectDir(browser.root), "approvals", `${browser.executionId}.json`));
      expect(normalizeRecord(cliRecord)).toEqual(normalizeRecord(dashRecord));
      expect(Object.keys(cliRecord).sort()).toEqual(["attribution", "decidedAt", "decision", "decisionId", "planHash", "source"]);
      expect(Object.keys(dashRecord).sort())
        .toEqual(["attribution", "decidedAt", "decision", "decisionId", "planHash", "source"]);
      expect(cliRecord["source"]).toBe("terminal");
      expect(dashRecord["source"]).toBe("dashboard");
      for (const [p, record] of [[terminal, cliRecord], [browser, dashRecord]] as const) {
        const persisted = readJson(join(projectDir(p.root), "decisions", `${p.executionId}.json`));
        expect(record["planHash"]).toBe(persisted["planHash"]);
        expect(record["decisionId"]).toBe(persisted["decisionId"]);
      }
      // The CLI prints exactly what it persisted.
      const { runtime: _runtime, ...cliPrinted } = cliOut;
      expect(cliPrinted).toEqual(cliRecord);

      // ── Authoritative audit path ──
      const cliPath = approvalPath(eventsFor(terminal.root, terminal.executionId));
      const dashPath = approvalPath(eventsFor(browser.root, browser.executionId));
      const expectedEvents = decision === "go"
        ? ["SCHEDULE_DECISION", "EXECUTION_STARTED"]
        : ["SCHEDULE_DECISION", "ABORTED"];
      expect(cliPath.map((e) => e["event"])).toEqual(expectedEvents);
      expect(cliPath.map(normalizeEvent)).toEqual(dashPath.map(normalizeEvent));
      expect(cliPath[0]).toMatchObject({ gate: "plan_approval", method: "human", source: "terminal" });
      expect(dashPath[0]).toMatchObject({ gate: "plan_approval", method: "human", source: "dashboard" });
      expect(cliPath[0]?.["outcome"]).toBe(decision === "go" ? "approved" : "rejected");
    }, 90000);
  }

  it("a decision recorded on one surface is final on the other", async () => {
    const p = await gatedProject("finality");
    decideViaTerminal(p, "abort");
    const recordBytes = readFileSync(join(projectDir(p.root), "approvals", `${p.executionId}.json`), "utf8");

    const { url } = await serve(p);
    const challenge = await fetch(`${url}/api/execution/${p.executionId}/challenge?project=${PROJECT}`, {
      method: "POST", headers: MUT, body: JSON.stringify({ action: "go" }),
    });
    expect(challenge.status).toBe(409);
    expect((await challenge.json() as Event)["error"]).toBe("not_waiting_for_approval");
    expect(readFileSync(join(projectDir(p.root), "approvals", `${p.executionId}.json`), "utf8")).toBe(recordBytes);

    // The terminal reports the recorded decision rather than asking again.
    const again = decideViaTerminal(p, "go");
    expect(again["decision"]).toBe("abort");
    expect(again["runtime"]).toMatchObject({ resumed: false, reason: "gate_not_live" });
  }, 90000);
});
