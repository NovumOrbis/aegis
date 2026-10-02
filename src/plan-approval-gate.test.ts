import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from "vitest";
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { contextForProject } from "./project-context.js";
import { AuditLog } from "./audit-log.js";
import { createRun, getRun, type RunConfig } from "./run-store.js";
import { getRunState, resolveGate, startRun, type OrchestrationRuntimeOptions } from "./orchestration-runtime.js";
import type { AgentExecutor } from "./subagent-bridge.js";
import type { DAGPlan } from "./decomposer.js";
import { boundTestContext } from "./test-support/test-target.js";

const ROOT = ".aegis/test-plan-approval-gate";
const BIN = join(process.cwd(), "bin", "aegis.js");

function cleanup() {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
}
beforeAll(() => {
  execFileSync("npm", ["run", "build"], { cwd: process.cwd(), stdio: "ignore" });
}, 120000);
beforeEach(cleanup);
afterEach(cleanup);

function ctx() {
  return boundTestContext("widget", ROOT);
}

function config(overrides: Partial<RunConfig> = {}): RunConfig {
  return { autonomy: "guarded", strategy: "intelligent", skipSpec: true, ...overrides };
}

function plan(goal: string, firstDescription = "first node alpha"): DAGPlan {
  return {
    planVersion: 3,
    goal,
    risk_level: "L2",
    nodes: [
      { id: "n1", name: "alpha", description: firstDescription, type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100, required_capabilities: ["fileRead"] },
      { id: "n2", name: "beta", description: "second node beta", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 100, required_capabilities: ["fileRead", "fileWrite"], artifacts: ["package.json"] },
    ],
  };
}

function fetcherFor(value: DAGPlan): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(value) }] }), { status: 200 })) as unknown as typeof fetch;
}

function optionsFor(goal: string, value = plan(goal), executor?: AgentExecutor): OrchestrationRuntimeOptions {
  return {
    decompose: { apiKey: "test-key", fetcher: fetcherFor(value) },
    testExecutorTransport: executor ?? (async () => "stub output"),
  };
}

function approvalPath(c: ReturnType<typeof ctx>, executionId: string): string {
  return join(c.approvalsDir, `${executionId}.json`);
}

function writeApproval(
  c: ReturnType<typeof ctx>,
  run: NonNullable<ReturnType<typeof getRun>>,
  decision: "go" | "abort" = "go",
  binding: Partial<{ planHash: string; decisionId: string }> = {}
): void {
  const executionId = run.executionId as string;
  const persisted = JSON.parse(readFileSync(join(c.decisionsDir, `${executionId}.json`), "utf8")) as {
    planHash: string;
    decisionId: string;
  };
  mkdirSync(c.approvalsDir, { recursive: true });
  writeFileSync(
    approvalPath(c, executionId),
    JSON.stringify({
      decision,
      source: "test",
      decidedAt: new Date().toISOString(),
      planHash: binding.planHash ?? persisted.planHash,
      decisionId: binding.decisionId ?? persisted.decisionId,
    }),
    { flag: "wx" }
  );
}

function eventsFor(c: ReturnType<typeof ctx>, run: NonNullable<ReturnType<typeof getRun>>) {
  return new AuditLog(c.auditLogPath).read(run.executionId as string);
}

describe("Track-A P1 run-level plan approval gate", () => {
  it("holds before execution with no executor call and exposes one pending gate", async () => {
    const c = ctx();
    const executor = vi.fn(async () => "must not run") as unknown as AgentExecutor;
    const run = createRun(c, null, config(), "Build a REST API");

    await startRun(c, run.id, optionsFor(run.goal, plan(run.goal), executor));

    const pending = getRun(c, run.id) as NonNullable<ReturnType<typeof getRun>>;
    const state = getRunState(c, run.id);
    const events = eventsFor(c, pending).map(event => event.event);
    expect(pending.status).toBe("waiting_for_approval");
    expect(state.run.status).toBe("waiting_for_approval");
    expect(state.pendingGates).toHaveLength(1);
    expect(state.pendingGates[0]?.kind).toBe("plan_approval");
    expect(executor).not.toHaveBeenCalled();
    expect(events).toContain("PLAN_CREATED");
    expect(events).toContain("POLICY_DECISION");
    expect(events).toContain("SCHEDULE_DECISION");
    expect(events).not.toContain("EXECUTION_STARTED");
    expect(events).not.toContain("NODE_STARTED");
  });

  it("advances only after a matching approval and preserves audit ordering", async () => {
    const c = ctx();
    const executor = vi.fn(async () => "stub output") as unknown as AgentExecutor;
    const run = createRun(c, null, config(), "Build a REST API");
    await startRun(c, run.id, optionsFor(run.goal, plan(run.goal), executor));
    const pending = getRun(c, run.id) as NonNullable<ReturnType<typeof getRun>>;
    writeApproval(c, pending);

    await resolveGate(c, { gateId: "plan_approval", runId: run.id, decision: "proceed" });
    expect(getRun(c, run.id)?.status).toBe("running");
    await startRun(c, run.id, optionsFor(run.goal, plan(run.goal), executor));

    const final = getRun(c, run.id) as NonNullable<ReturnType<typeof getRun>>;
    const events = eventsFor(c, final);
    const pendingIndex = events.findIndex(e => e.event === "SCHEDULE_DECISION" && e["outcome"] === "pending");
    const approvedIndex = events.findIndex(e => e.event === "SCHEDULE_DECISION" && e["outcome"] === "approved");
    const startedIndex = events.findIndex(e => e.event === "EXECUTION_STARTED");
    const nodeIndex = events.findIndex(e => e.event === "NODE_STARTED");
    expect(final.status).toBe("completed");
    expect(executor).toHaveBeenCalled();
    expect(pendingIndex).toBeGreaterThanOrEqual(0);
    expect(approvedIndex).toBeGreaterThan(pendingIndex);
    expect(startedIndex).toBeGreaterThan(approvedIndex);
    expect(nodeIndex).toBeGreaterThan(startedIndex);
  });

  it("treats an explicit abort as terminal and never executes", async () => {
    const c = ctx();
    const executor = vi.fn(async () => "must not run") as unknown as AgentExecutor;
    const run = createRun(c, null, config(), "Build a REST API");
    await startRun(c, run.id, optionsFor(run.goal, plan(run.goal), executor));
    writeApproval(c, getRun(c, run.id) as NonNullable<ReturnType<typeof getRun>>, "abort");

    await startRun(c, run.id, optionsFor(run.goal, plan(run.goal), executor));

    const final = getRun(c, run.id) as NonNullable<ReturnType<typeof getRun>>;
    const events = eventsFor(c, final);
    expect(final.status).toBe("failed");
    expect(events.some(e => e.event === "SCHEDULE_DECISION" && e["gate"] === "plan_approval" && e["outcome"] === "rejected")).toBe(true);
    expect(events).not.toContain("EXECUTION_STARTED");
    expect(events).not.toContain("NODE_STARTED");
    expect(executor).not.toHaveBeenCalled();
  });

  it("keeps missing approval pending across retries", async () => {
    const c = ctx();
    const executor = vi.fn(async () => "must not run") as unknown as AgentExecutor;
    const run = createRun(c, null, config(), "Build a REST API");
    await startRun(c, run.id, optionsFor(run.goal, plan(run.goal), executor));
    await startRun(c, run.id, optionsFor(run.goal, plan(run.goal), executor));

    const pending = getRun(c, run.id) as NonNullable<ReturnType<typeof getRun>>;
    const events = eventsFor(c, pending).map(event => event.event);
    expect(pending.status).toBe("waiting_for_approval");
    expect(events).not.toContain("EXECUTION_STARTED");
    expect(events).not.toContain("NODE_STARTED");
    expect(executor).not.toHaveBeenCalled();
  });

  it.each([
    ["planHash", { planHash: "wrong-plan" }],
    ["decisionId", { decisionId: "wrong-decision" }],
  ])("fails closed for a mismatched %s approval binding", async (_label, binding) => {
    const c = ctx();
    const executor = vi.fn(async () => "must not run") as unknown as AgentExecutor;
    const run = createRun(c, null, config(), "Build a REST API");
    await startRun(c, run.id, optionsFor(run.goal, plan(run.goal), executor));
    writeApproval(c, getRun(c, run.id) as NonNullable<ReturnType<typeof getRun>>, "go", binding);

    await startRun(c, run.id, optionsFor(run.goal, plan(run.goal), executor));

    const final = getRun(c, run.id) as NonNullable<ReturnType<typeof getRun>>;
    const events = eventsFor(c, final).map(event => event.event);
    expect(final.status).toBe("failed");
    expect(events).toContain("AUDIT_FAIL");
    expect(events).toContain("ABORTED");
    expect(events).not.toContain("EXECUTION_STARTED");
    expect(events).not.toContain("NODE_STARTED");
    expect(executor).not.toHaveBeenCalled();
  });

  it("rejects an approval record copied from a different run", async () => {
    const c = ctx();
    const first = createRun(c, null, config(), "Build the first API");
    const second = createRun(c, null, config(), "Build the second API");
    const firstExecutor = vi.fn(async () => "must not run") as unknown as AgentExecutor;
    const secondExecutor = vi.fn(async () => "must not run") as unknown as AgentExecutor;
    await startRun(c, first.id, optionsFor(first.goal, plan(first.goal), firstExecutor));
    await startRun(c, second.id, optionsFor(second.goal, plan(second.goal), secondExecutor));
    const firstPending = getRun(c, first.id) as NonNullable<ReturnType<typeof getRun>>;
    const secondPending = getRun(c, second.id) as NonNullable<ReturnType<typeof getRun>>;
    writeApproval(c, firstPending);
    mkdirSync(c.approvalsDir, { recursive: true });
    writeFileSync(
      approvalPath(c, secondPending.executionId as string),
      readFileSync(approvalPath(c, firstPending.executionId as string)),
      { flag: "wx" }
    );

    await startRun(c, second.id, optionsFor(second.goal, plan(second.goal), secondExecutor));

    const final = getRun(c, second.id) as NonNullable<ReturnType<typeof getRun>>;
    expect(final.status).toBe("failed");
    expect(eventsFor(c, final).map(event => event.event)).not.toContain("NODE_STARTED");
    expect(firstExecutor).not.toHaveBeenCalled();
    expect(secondExecutor).not.toHaveBeenCalled();
  });

  it("does not let full autonomy bypass the required human plan gate", async () => {
    const c = ctx();
    const executor = vi.fn(async () => "must not run") as unknown as AgentExecutor;
    const run = createRun(c, null, config({ autonomy: "full" }), "Build a REST API");

    await startRun(c, run.id, optionsFor(run.goal, plan(run.goal), executor));

    expect(getRun(c, run.id)?.status).toBe("waiting_for_approval");
    expect(executor).not.toHaveBeenCalled();
  });

  it("keeps hard-floor node approval independent after plan approval", async () => {
    const c = ctx();
    const executor = vi.fn(async () => "must not run") as unknown as AgentExecutor;
    const hardFloorPlan = plan(runGoal(), "read credentials from .env and use them");
    const run = createRun(c, null, config(), hardFloorPlan.goal);
    await startRun(c, run.id, optionsFor(run.goal, hardFloorPlan, executor));
    writeApproval(c, getRun(c, run.id) as NonNullable<ReturnType<typeof getRun>>);

    await startRun(c, run.id, optionsFor(run.goal, hardFloorPlan, executor));

    const final = getRun(c, run.id) as NonNullable<ReturnType<typeof getRun>>;
    const failed = eventsFor(c, final).find(e => e.event === "NODE_FAILED");
    expect(final.status).toBe("failed");
    expect(failed?.["error"]).toMatch(/hard.?floor|credential_access|approval/i);
    expect(executor).not.toHaveBeenCalled();
  });

  it("records a direct runtime rejection through the same gate", async () => {
    const c = ctx();
    const run = createRun(c, null, config(), "Build a REST API");
    await startRun(c, run.id, optionsFor(run.goal));

    await resolveGate(c, { gateId: "plan_approval", runId: run.id, decision: "abort" });

    const final = getRun(c, run.id) as NonNullable<ReturnType<typeof getRun>>;
    const events = eventsFor(c, final);
    expect(final.status).toBe("failed");
    expect(events.some(e => e.event === "SCHEDULE_DECISION" && e["gate"] === "plan_approval" && e["outcome"] === "rejected")).toBe(true);
    expect(events).not.toContain("EXECUTION_STARTED");
    expect(events).not.toContain("NODE_STARTED");
  });

  it("uses the same bound approval record when written by the CLI", async () => {
    const c = ctx();
    const executor = vi.fn(async () => "stub output") as unknown as AgentExecutor;
    const run = createRun(c, null, config(), "Build a REST API");
    await startRun(c, run.id, optionsFor(run.goal, plan(run.goal), executor));
    const pending = getRun(c, run.id) as NonNullable<ReturnType<typeof getRun>>;
    const executionId = pending.executionId as string;
    const stdout = execFileSync("node", [BIN, "await-approval", executionId], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        AEGIS_ROOT: ROOT,
        AEGIS_PROJECT: "widget",
        AEGIS_APPROVALS_DIR: c.approvalsDir,
        AEGIS_DECISIONS_DIR: c.decisionsDir,
        // ADR-007 G1: the CLI verifies the same audit chain the runtime signed,
        // so it must resolve the same key (the project keyfile), not a stray secret.
        AEGIS_AWAIT_STDIN: "1",
      },
      input: "go\n",
      encoding: "utf8",
      timeout: 30000,
    });
    const cliRecord = JSON.parse(stdout) as { decision: string; planHash: string; decisionId: string };
    const persisted = JSON.parse(readFileSync(join(c.decisionsDir, `${executionId}.json`), "utf8")) as {
      planHash: string;
      decisionId: string;
    };
    expect(cliRecord.decision).toBe("go");
    expect(cliRecord.planHash).toBe(persisted.planHash);
    expect(cliRecord.decisionId).toBe(persisted.decisionId);

    await startRun(c, run.id, optionsFor(run.goal, plan(run.goal), executor));
    expect(getRun(c, run.id)?.status).toBe("completed");
    expect(executor).toHaveBeenCalled();
  }, 40000);
});

function runGoal(): string {
  return "Build a credential-aware REST API";
}
