/**
 * ADR-007 G1 Corrective R2 — independent A–T evidence.
 *
 * These cases exercise the reconstructed candidate's lifecycle locks,
 * audit-derived recovery, strict PolicyDecision admission, and positive live
 * gate requirement.  The child-process cases intentionally cross the real OS
 * process boundary.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile, type ChildProcess } from "child_process";
import { promisify } from "util";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { tmpdir } from "os";
import { AuditLog, type AuditEvent } from "./audit-log.js";
import { createRun, getRun, type RunConfig } from "./run-store.js";
import {
  getRunState,
  resolveGate,
  startRun,
  validatePlanApprovalAdmission,
  type OrchestrationRuntimeOptions,
} from "./orchestration-runtime.js";
import { contextForProject } from "./project-context.js";
import type { AgentExecutor } from "./subagent-bridge.js";
import type { DAGPlan } from "./decomposer.js";
import { boundTestContext } from "./test-support/test-target.js";

const rootDirs: string[] = [];
const HMAC = "adr007-r2-corrective-test-secret";
const PROJECT = "r2-corrective";
const execFileAsync = promisify(execFile);
const CHILD_SOURCE = `
  const { contextForProject } = await import(${JSON.stringify(resolve("dist/project-context.js"))});
  const runtime = await import(${JSON.stringify(resolve("dist/orchestration-runtime.js"))});
  const c = contextForProject(process.env.R2_PROJECT, process.env.R2_ROOT);
  if (process.env.R2_ACTION === "resolve") {
    await runtime.resolveGate(c, { gateId: "plan_approval", runId: process.env.R2_RUN_ID, decision: "proceed" });
  } else {
    await runtime.startRun(c, process.env.R2_RUN_ID, { testExecutorTransport: async () => "child output" });
  }
`;

beforeEach(() => {
  process.env.AEGIS_HMAC_SECRET = HMAC;
});

afterEach(() => {
  for (const root of rootDirs.splice(0)) rmSync(root, { recursive: true, force: true });
});

function context() {
  const root = mkdtempSync(join(tmpdir(), "aegis-r2-corrective-"));
  rootDirs.push(root);
  return boundTestContext(PROJECT, join(root, ".aegis"));
}

function config(): RunConfig {
  return { autonomy: "guarded", strategy: "intelligent", skipSpec: true };
}

function plan(goal: string, chain = true): DAGPlan {
  const first = {
    id: "r2n1",
    name: "first",
    description: "read bounded context",
    type: "research" as const,
    depends_on: [] as string[],
    risk_level: "L1" as const,
    estimated_tokens: 100,
    required_capabilities: ["fileRead"] as const,
  };
  const nodes = chain
    ? [first, {
        id: "r2n2",
        name: "second",
        description: "summarize bounded context",
        type: "research" as const,
        depends_on: ["r2n1"],
        risk_level: "L1" as const,
        estimated_tokens: 100,
        required_capabilities: ["fileRead"] as const,
      }]
    : [first];
  return { planVersion: 3, goal, risk_level: "L1", nodes } as DAGPlan;
}

function fetcher(value: DAGPlan): typeof fetch {
  return (async () => new Response(
    JSON.stringify({ content: [{ type: "text", text: JSON.stringify(value) }] }),
    { status: 200 },
  )) as unknown as typeof fetch;
}

function options(goal: string, value = plan(goal), executor?: AgentExecutor): OrchestrationRuntimeOptions {
  return {
    decompose: { apiKey: "r2-test-key", fetcher: fetcher(value) },
    testExecutorTransport: executor ?? (async () => "test output"),
  };
}

function events(ctx: ReturnType<typeof context>, executionId: string): AuditEvent[] {
  return new AuditLog(ctx.auditLogPath).read(executionId);
}

function count(ctx: ReturnType<typeof context>, executionId: string, event: AuditEvent["event"]): number {
  return events(ctx, executionId).filter(candidate => candidate.event === event).length;
}

async function pendingRun(ctx: ReturnType<typeof context>, goal = "R2 corrective run") {
  const run = createRun(ctx, null, config(), goal);
  await startRun(ctx, run.id, options(goal, plan(goal, true)));
  const current = getRun(ctx, run.id);
  if (!current?.executionId) throw new Error(`run did not reach approval gate: ${current?.status}`);
  return current;
}

function binding(ctx: ReturnType<typeof context>, executionId: string): { planHash: string; decisionId: string } {
  const record = JSON.parse(readFileSync(join(ctx.decisionsDir, `${executionId}.json`), "utf8")) as Record<string, unknown>;
  return { planHash: record.planHash as string, decisionId: record.decisionId as string };
}

function writeApproval(ctx: ReturnType<typeof context>, executionId: string, decision: "go" | "abort" = "go"): void {
  mkdirSync(ctx.approvalsDir, { recursive: true });
  writeFileSync(join(ctx.approvalsDir, `${executionId}.json`), JSON.stringify({
    decision,
    source: "r2-test",
    decidedAt: new Date().toISOString(),
    ...binding(ctx, executionId),
  }), { flag: "wx" });
}

function appendApproved(ctx: ReturnType<typeof context>, executionId: string): void {
  const ids = binding(ctx, executionId);
  new AuditLog(ctx.auditLogPath).append("SCHEDULE_DECISION", executionId, {
    gate: "plan_approval", outcome: "approved", method: "human", ...{
      plan_hash: ids.planHash, decision_id: ids.decisionId,
    },
  });
}

async function child(ctx: ReturnType<typeof context>, runId: string, action: "start" | "resolve"): Promise<void> {
  await execFileAsync(process.execPath, ["--input-type=module", "-e", CHILD_SOURCE], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      AEGIS_HMAC_SECRET: HMAC,
      R2_PROJECT: PROJECT,
    // contextForProject expects the Aegis root, while ctx.root is the nested
    // project storage directory.
    R2_ROOT: resolve(ctx.root, "../.."),
      R2_RUN_ID: runId,
      R2_ACTION: action,
    },
    maxBuffer: 1024 * 1024,
  });
}

describe("ADR-007 G1 Corrective R2 — A–E cross-process lifecycle", () => {
  it("A: CLI hand-back and Dashboard resume consume one gate", async () => {
    const ctx = context();
    const run = await pendingRun(ctx);
    writeApproval(ctx, run.executionId as string);
    await Promise.all([child(ctx, run.id, "resolve"), child(ctx, run.id, "start")]);
    expect(count(ctx, run.executionId as string, "SCHEDULE_DECISION")).toBe(2);
    expect(count(ctx, run.executionId as string, "EXECUTION_STARTED")).toBe(1);
    expect(count(ctx, run.executionId as string, "EXECUTION_DISPATCH_CLAIMED")).toBe(1);
    expect(count(ctx, run.executionId as string, "EXECUTION_COMPLETED")).toBe(1);
  }, 60000);

  it("B: two aegis run processes share one dispatch owner", async () => {
    const ctx = context();
    const run = await pendingRun(ctx);
    writeApproval(ctx, run.executionId as string);
    await Promise.all([child(ctx, run.id, "start"), child(ctx, run.id, "start")]);
    expect(count(ctx, run.executionId as string, "EXECUTION_STARTED")).toBe(1);
    expect(count(ctx, run.executionId as string, "EXECUTION_DISPATCH_CLAIMED")).toBe(1);
    expect(count(ctx, run.executionId as string, "NODE_STARTED")).toBe(2);
  }, 60000);

  it("C: Dashboard and CLI consumers do not duplicate dispatch", async () => {
    const ctx = context();
    const run = await pendingRun(ctx);
    writeApproval(ctx, run.executionId as string);
    await Promise.all([child(ctx, run.id, "resolve"), child(ctx, run.id, "start")]);
    expect(count(ctx, run.executionId as string, "EXECUTION_DISPATCH_CLAIMED")).toBe(1);
    expect(count(ctx, run.executionId as string, "NODE_STARTED")).toBe(2);
  }, 60000);

  it("D: two Dashboard resume requests are idempotent across processes", async () => {
    const ctx = context();
    const run = await pendingRun(ctx);
    writeApproval(ctx, run.executionId as string);
    await Promise.all([child(ctx, run.id, "resolve"), child(ctx, run.id, "resolve")]);
    expect(count(ctx, run.executionId as string, "SCHEDULE_DECISION")).toBe(2);
    expect(count(ctx, run.executionId as string, "EXECUTION_STARTED")).toBe(1);
  }, 60000);

  it("E: duplicate Abort requests produce one rejection and one ABORTED", async () => {
    const ctx = context();
    const run = await pendingRun(ctx);
    await Promise.all([
      resolveGate(ctx, { gateId: "plan_approval", runId: run.id, decision: "abort" }),
      resolveGate(ctx, { gateId: "plan_approval", runId: run.id, decision: "abort" }),
    ]);
    expect(count(ctx, run.executionId as string, "SCHEDULE_DECISION")).toBe(2);
    expect(count(ctx, run.executionId as string, "ABORTED")).toBe(1);
    expect(getRun(ctx, run.id)?.status).toBe("failed");
  });
});

describe("ADR-007 G1 Corrective R2 — F–I crash recovery", () => {
  it("F: recovery before SCHEDULE_DECISION rebuilds the pending phase", async () => {
    const ctx = context();
    const run = await pendingRun(ctx, "F pre-schedule crash");
    const current = events(ctx, run.executionId as string);
    const withoutGate = current.filter(event => !(event.event === "SCHEDULE_DECISION" && event["gate"] === "plan_approval"));
    unlinkSync(ctx.auditLogPath);
    for (const event of withoutGate) {
      // Rebuild only the durable pre-gate evidence in a fresh verified chain.
      new AuditLog(ctx.auditLogPath).append(event.event, run.executionId as string, Object.fromEntries(Object.entries(event).filter(([key]) =>
        !["ts", "event", "execution_id", "seq", "canon_v", "hmac"].includes(key)
      )));
    }
    await startRun(ctx, run.id, options(run.goal));
    expect(count(ctx, run.executionId as string, "SCHEDULE_DECISION")).toBe(1);
    expect(getRun(ctx, run.id)?.status).toBe("waiting_for_approval");
  }, 60000);

  it("G: recovery after an approved schedule decision appends one start", async () => {
    const ctx = context();
    const run = await pendingRun(ctx, "G post-schedule crash");
    appendApproved(ctx, run.executionId as string);
    await startRun(ctx, run.id, options(run.goal));
    expect(count(ctx, run.executionId as string, "SCHEDULE_DECISION")).toBe(2);
    expect(count(ctx, run.executionId as string, "EXECUTION_STARTED")).toBe(1);
  }, 60000);

  it("H: recovery after EXECUTION_STARTED claims dispatch once", async () => {
    const ctx = context();
    const run = await pendingRun(ctx, "H pre-dispatch crash");
    appendApproved(ctx, run.executionId as string);
    new AuditLog(ctx.auditLogPath).append("EXECUTION_STARTED", run.executionId as string, {
      goal: run.goal, graph_id: run.graphId,
    });
    await startRun(ctx, run.id, options(run.goal));
    expect(count(ctx, run.executionId as string, "EXECUTION_STARTED")).toBe(1);
    expect(count(ctx, run.executionId as string, "EXECUTION_DISPATCH_CLAIMED")).toBe(1);
    expect(count(ctx, run.executionId as string, "EXECUTION_COMPLETED")).toBe(1);
  }, 60000);

  it("I: recovery after a completed node starts only the next node", async () => {
    const ctx = context();
    const run = await pendingRun(ctx, "I between-waves crash");
    appendApproved(ctx, run.executionId as string);
    const log = new AuditLog(ctx.auditLogPath);
    log.append("EXECUTION_STARTED", run.executionId as string, { goal: run.goal, graph_id: run.graphId });
    log.append("NODE_STARTED", run.executionId as string, { node_id: "r2n1" });
    log.append("NODE_COMPLETED", run.executionId as string, { node_id: "r2n1", output_preview: "done" });
    // A completed node always has its output on disk (it is written before NODE_COMPLETED), and the next node reads it.
    mkdirSync(join(ctx.outputsDir, run.executionId as string, "r2n1"), { recursive: true });
    writeFileSync(join(ctx.outputsDir, run.executionId as string, ".aegis-execution"), run.executionId as string, { mode: 0o600 });
    writeFileSync(join(ctx.outputsDir, run.executionId as string, "r2n1", "r2n1.txt"), "done", "utf8");
    await startRun(ctx, run.id, options(run.goal));
    const starts = events(ctx, run.executionId as string)
      .filter(event => event.event === "NODE_STARTED")
      .map(event => event["node_id"]);
    expect(starts).toEqual(["r2n1", "r2n2"]);
    expect(getRun(ctx, run.id)?.status).toBe("completed");
  }, 60000);
});

describe("ADR-007 G1 Corrective R2 — J–P exact PolicyDecision admission", () => {
  const mutations: Array<[string, (record: Record<string, unknown>) => void]> = [
    ["J wrong executionId", record => { record.executionId = "exec_foreign"; }],
    ["K wrong planHash", record => { record.planHash = "0".repeat(64); }],
    ["L wrong decisionId/content", record => { record.decisionId = "0".repeat(64); }],
    ["M wrong canonicalRoot", record => { (record.projectIdentity as Record<string, unknown>).canonicalRoot = "/foreign"; }],
    ["N missing required node", record => { delete (record.nodes as Record<string, unknown>).r2n2; }],
    ["O widened capability map", record => { ((record.nodes as Record<string, unknown>).r2n1 as Record<string, unknown>).allowNetwork = true; }],
    ["P malformed node map and missing executor", record => { record.nodes = []; delete record.approvedExecutor; }],
  ];

  it.each(mutations)("%s refuses corruption before approval creation", async (_label, mutate) => {
    const ctx = context();
    const run = await pendingRun(ctx, `corruption ${_label}`);
    const path = join(ctx.decisionsDir, `${run.executionId}.json`);
    const record = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    mutate(record);
    writeFileSync(path, JSON.stringify(record));
    const admission = validatePlanApprovalAdmission(ctx, run.executionId as string);
    expect(admission.ok).toBe(false);
    expect(existsSync(join(ctx.approvalsDir, `${run.executionId}.json`))).toBe(false);
  }, 60000);
});

describe("ADR-007 G1 Corrective R2 — Q–T positive live-gate validation", () => {
  it("Q: absent gate evidence is denied", async () => {
    const ctx = context();
    const run = await pendingRun(ctx, "Q absent gate");
    unlinkSync(ctx.auditLogPath);
    expect(validatePlanApprovalAdmission(ctx, run.executionId as string).ok).toBe(false);
  });

  it("R: PLAN_CREATED alone is insufficient", async () => {
    const ctx = context();
    const run = await pendingRun(ctx, "R plan only");
    unlinkSync(ctx.auditLogPath);
    new AuditLog(ctx.auditLogPath).append("PLAN_CREATED", run.executionId as string, {
      goal: run.goal, risk_level: "L1", nodes: ["r2n1", "r2n2"],
    });
    expect(validatePlanApprovalAdmission(ctx, run.executionId as string).ok).toBe(false);
  });

  it("S: incomplete pending binding is denied", async () => {
    const ctx = context();
    const run = await pendingRun(ctx, "S incomplete gate");
    new AuditLog(ctx.auditLogPath).append("SCHEDULE_DECISION", run.executionId as string, {
      gate: "plan_approval", outcome: "pending", plan_hash: binding(ctx, run.executionId as string).planHash,
    });
    expect(validatePlanApprovalAdmission(ctx, run.executionId as string).ok).toBe(false);
  });

  it("T: stale plan_hash or unverifiable binding is denied", async () => {
    const ctx = context();
    const run = await pendingRun(ctx, "T stale binding");
    const ids = binding(ctx, run.executionId as string);
    new AuditLog(ctx.auditLogPath).append("SCHEDULE_DECISION", run.executionId as string, {
      gate: "plan_approval", outcome: "pending", plan_hash: "f".repeat(64), decision_id: ids.decisionId,
    });
    expect(validatePlanApprovalAdmission(ctx, run.executionId as string).ok).toBe(false);
  });
});
