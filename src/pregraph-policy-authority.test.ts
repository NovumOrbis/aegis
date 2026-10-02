import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AuditLog } from "./audit-log.js";
import { contextForProject } from "./project-context.js";
import { createRun, getRun } from "./run-store.js";
import {
  buildRoleTaskProfile,
  evaluateRoleInvocation,
  type PolicySource,
} from "./policy-gate.js";
import { GovernedPlanError, invokeGovernedPlan, startRun } from "./orchestration-runtime.js";
import { validateRoleInvocationDecision } from "./agent-invocation.js";
import type { DAGPlan } from "./decomposer.js";
import { boundTestContext } from "./test-support/test-target.js";

const dirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function policySource(root: string): PolicySource {
  return { path: join(root, "policy.json"), present: false, sha256: null, signature: "absent" };
}

function validPlan(goal: string): DAGPlan {
  return {
    planVersion: 3,
    goal,
    risk_level: "L2",
    nodes: [
      { id: "n1", name: "research", description: "collect facts", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100, required_capabilities: ["fileRead"] },
      { id: "n2", name: "implement", description: "apply the change", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 100, required_capabilities: ["fileRead", "fileWrite"], artifacts: ["package.json"] },
    ],
  };
}

describe("Public Alpha-D1 pre-graph PolicyGate authority", () => {
  it("exposes one governed Plan-only boundary without creating a RunRecord or PlanGraph", async () => {
    const root = mkdtempSync(join(tmpdir(), "aegis-d1-plan-only-"));
    dirs.push(root);
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
    const ctx = boundTestContext("alpha", root);
    const goal = "build a governed widget";
    const seen: string[] = [];

    const result = await invokeGovernedPlan(
      ctx,
      { goal, runId: "run_decompose_test", executionId: "exec_decompose_test" },
      {
        roleExecutorCommand: process.execPath,
        testRoleTransport: async ({ authority }) => {
          seen.push(authority.role);
          return JSON.stringify(validPlan(goal));
        },
      },
    );

    expect(result.plan).toEqual(validPlan(goal));
    expect(result.roleDecision.assignment).toMatchObject({ role: "plan_agent", harness_id: "claude" });
    expect(result.invocation.authority).toMatchObject({
      role: "plan_agent",
      harness_id_bound: "claude",
      model_id_bound: "claude-sonnet-4-6",
    });
    expect(seen).toEqual(["plan_agent"]);
    expect(getRun(ctx, "run_decompose_test")).toBeNull();
    expect(existsSync(ctx.auditLogPath)).toBe(false);
    expect(existsSync(ctx.outputsDir)).toBe(false);
  });

  it("fails closed on governed Plan adapter failure and never calls the legacy fetcher", async () => {
    const root = mkdtempSync(join(tmpdir(), "aegis-d1-plan-failure-"));
    dirs.push(root);
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
    const ctx = boundTestContext("alpha", root);
    let fetchCalls = 0;
    const legacyFetcher = (async () => {
      fetchCalls += 1;
      return new Response("legacy transport must not run", { status: 500 });
    }) as unknown as typeof fetch;

    await expect(invokeGovernedPlan(
      ctx,
      { goal: "adapter failure", runId: "run_plan_failure", executionId: "exec_plan_failure" },
      {
        roleExecutorCommand: process.execPath,
        decompose: { fetcher: legacyFetcher },
        testRoleTransport: async () => { throw new Error("governed adapter unavailable"); },
      },
    )).rejects.toMatchObject({
      name: "GovernedPlanError",
      stage: "invocation",
      failureCode: "HARNESS_INVOCATION_FAILED",
    } satisfies Partial<GovernedPlanError>);
    expect(fetchCalls).toBe(0);
  });

  it("uses one Assignment V0 profile for Spec and Plan with the frozen role defaults", () => {
    const root = mkdtempSync(join(tmpdir(), "aegis-d1-profile-"));
    dirs.push(root);
    const project = { name: "alpha", canonicalRoot: root };
    const source = policySource(root);

    const specProfile = buildRoleTaskProfile(
      { role: "spec_agent", runId: "run_profile", executionId: "exec_profile", goal: "clarify the product" },
      {},
      project,
      source,
    );
    const planProfile = buildRoleTaskProfile(
      { role: "plan_agent", runId: "run_profile", executionId: "exec_profile", goal: "clarify the product" },
      {},
      project,
      source,
    );

    expect(specProfile.scope).toBe("pre_graph");
    expect(specProfile.role).toBe("spec_agent");
    expect(specProfile.requiredCapabilities).toEqual([]);
    expect(specProfile.profile_version).toBe("aegis.task-profile.v1");
    expect(planProfile.role).toBe("plan_agent");

    const spec = evaluateRoleInvocation(
      { role: "spec_agent", runId: "run_profile", executionId: "exec_profile", goal: "clarify the product" },
      {},
      source,
      project,
      { executorCommand: process.execPath },
    );
    const plan = evaluateRoleInvocation(
      { role: "plan_agent", runId: "run_profile", executionId: "exec_profile", goal: "clarify the product" },
      {},
      source,
      project,
      { executorCommand: process.execPath },
    );

    expect(spec.assignment.role).toBe("spec_agent");
    expect(spec.assignment.harness_id).toBe("claude");
    expect(spec.model_id_bound).toBe("claude-opus-4-8");
    expect(plan.assignment.role).toBe("plan_agent");
    expect(plan.model_id_bound).toBe("claude-sonnet-4-6");
    expect(spec.call_cardinality).toEqual({
      mode: "bounded_sequence",
      max_calls: 5,
      retry_allowed: false,
      resume_allowed: false,
      call_index: 0,
    });
    expect(plan.call_cardinality).toEqual({
      mode: "single",
      max_calls: 1,
      retry_allowed: false,
      resume_allowed: false,
      call_index: 0,
    });
    expect(validateRoleInvocationDecision(spec, new Date()).ok).toBe(true);
    expect(validateRoleInvocationDecision(plan, new Date()).ok).toBe(true);
  });

  it("reaches plan approval without ANTHROPIC_API_KEY through the adapter boundary", async () => {
    const root = mkdtempSync(join(tmpdir(), "aegis-d1-nokey-"));
    dirs.push(root);
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
    vi.stubEnv("AEGIS_EXECUTOR", process.execPath);
    const ctx = boundTestContext("alpha", root);
    const goal = "build a governed widget";
    const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true }, goal);
    const seen: string[] = [];

    await startRun(ctx, run.id, {
      testRoleTransport: async ({ authority }) => {
        seen.push(authority.role);
        return JSON.stringify(validPlan(goal));
      },
    });

    const pending = getRun(ctx, run.id);
    expect(pending?.status).toBe("waiting_for_approval");
    expect(seen).toEqual(["plan_agent"]);
    const events = new AuditLog(ctx.auditLogPath).read(pending?.executionId);
    const roleEvent = events.find((event) => event.event === "ROLE_INVOCATION_DECISION");
    const planEvent = events.find((event) => event.event === "PLAN_CREATED");
    expect(roleEvent?.["role"]).toBe("plan_agent");
    expect(validateRoleInvocationDecision(roleEvent?.["role_invocation_decision"]).ok).toBe(true);
    expect(planEvent?.["invocation_provenance"]).toMatchObject({
      role: "plan_agent",
      harness_id_bound: "claude",
      model_id_bound: "claude-sonnet-4-6",
      model_id_attempted: "claude-sonnet-4-6",
      outcome: "completed",
    });
    // PA-9: the injected test transport spawns no process and invokes no
    // model; provenance and settlement say so rather than fabricating either.
    expect((planEvent?.["invocation_provenance"] as Record<string, unknown>).model_id_invoked).toBeUndefined();
    expect(events.find((event) => event.event === "INVOCATION_SETTLED")).toMatchObject({
      business_outcome: "completed",
      resource_outcome: "no_process_spawned",
      process_result: { kind: "injected_test_transport", ok: true },
    });
    expect(events.some((event) => event.event === "ABORTED")).toBe(false);
    expect(readFileSync(join(ctx.decisionsDir, `${pending?.executionId}.json`), "utf8")).toContain("claude-sonnet-4-6");
  });

  it("rejects malformed Plan output before PlanGraph or worker PolicyDecision materialization", async () => {
    const root = mkdtempSync(join(tmpdir(), "aegis-d1-bad-plan-"));
    dirs.push(root);
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("AEGIS_EXECUTOR", process.execPath);
    const ctx = boundTestContext("alpha", root);
    const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true }, "reject malformed plan");

    await startRun(ctx, run.id, {
      testRoleTransport: async () => "{ not a DAG",
    });

    const failed = getRun(ctx, run.id);
    expect(failed?.status).toBe("failed");
    const events = new AuditLog(ctx.auditLogPath).read(failed?.executionId);
    expect(events.some((event) => event.event === "PLAN_CREATED")).toBe(false);
    expect(events.some((event) => event.event === "POLICY_DECISION")).toBe(false);
    expect(events.some((event) => event.event === "ROLE_INVOCATION_DECISION")).toBe(true);
    expect(events.find((event) => event.event === "ABORTED")?.["invocation_provenance"]).toMatchObject({
      role: "plan_agent",
      outcome: "invalid_output",
      failure_code: "OUTPUT_CONTRACT_INVALID",
    });
    expect(failed?.graphId).toBeUndefined();
  });
});
