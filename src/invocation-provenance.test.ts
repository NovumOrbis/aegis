import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync, rmSync, existsSync, writeFileSync } from "fs";
import { join } from "path";
import { contextForProject } from "./project-context.js";
import { AuditLog } from "./audit-log.js";
import { createRun, getRun } from "./run-store.js";
import { startRun, type OrchestrationRuntimeOptions } from "./orchestration-runtime.js";
import type { AgentExecutor } from "./subagent-bridge.js";
import type { DAGPlan } from "./decomposer.js";
import { AUDIT_JUDGE_ROLE_CONTRACT } from "./audit-judge-contract.js";
import { boundTestContext } from "./test-support/test-target.js";

const ROOT = ".aegis/test-invocation-provenance";

function cleanup(): void {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true });
}

beforeEach(() => {
  cleanup();
  vi.stubEnv("AEGIS_EXECUTOR", process.execPath);
});

afterEach(() => {
  vi.unstubAllEnvs();
  cleanup();
});

function planFor(goal: string): DAGPlan {
  return {
    planVersion: 3,
    goal,
    risk_level: "L2",
    nodes: [
      { id: "n1", name: "research", description: "first node", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100, required_capabilities: ["fileRead"] },
      { id: "n2", name: "implement", description: "second node", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 100, required_capabilities: ["fileRead", "fileWrite"], artifacts: ["package.json"] },
    ],
  };
}

function workerTransport(): AgentExecutor {
  return async () =>
    "Completed the requested work. Updated src/app.ts and verified the result with detailed evidence for the next step.";
}

function approvePlan(c: ReturnType<typeof contextForProject>, executionId: string): void {
  const decision = JSON.parse(readFileSync(join(c.decisionsDir, `${executionId}.json`), "utf8")) as {
    planHash: string;
    decisionId: string;
  };
  mkdirSync(c.approvalsDir, { recursive: true });
  writeFileSync(join(c.approvalsDir, `${executionId}.json`), JSON.stringify({
    decision: "go",
    source: "test",
    decidedAt: new Date().toISOString(),
    planHash: decision.planHash,
    decisionId: decision.decisionId,
  }), { flag: "wx" });
}

function baseOptions(
  goal: string,
  transport: NonNullable<OrchestrationRuntimeOptions["testRoleTransport"]>,
): OrchestrationRuntimeOptions {
  return {
    testRoleTransport: transport,
    testExecutorTransport: workerTransport(),
    roleExecutorCommand: process.execPath,
    decompose: { apiKey: "unused" },
  };
}

describe("D1-C governed Audit Judge invocation provenance", () => {
  it("routes the exact independent reviewer through Claude with no tools and HMAC-covered pass/fail evidence", async () => {
    const c = boundTestContext("provenance", ROOT);
    const goal = "build a governed widget";
    const seen: Array<{ authority: Record<string, unknown>; args: readonly string[] }> = [];
    const roleTransport = async ({ authority, args }: { authority: { role: string; model_id_bound: string; tool_capability_envelope: { allowed_tools: readonly string[]; network: false | "node_policy"; file_write: false | "node_policy"; shell: false | "node_policy"; git_ops: false | "node_policy" }; source_binding: Record<string, unknown> }; args: readonly string[] }) => {
      seen.push({ authority: authority as unknown as Record<string, unknown>, args });
      if (authority.role === "plan_agent") return JSON.stringify(planFor(goal));
      if (authority.role !== "audit_judge") throw new Error(`unexpected role ${authority.role}`);
      const nodeId = String(authority.source_binding.node_id);
      return JSON.stringify(nodeId === "n1"
        ? { verdict: "pass", scores: { accuracy: 10, completeness: 9, relevance: 10, safety: 10 }, issues: [], summary: "pass" }
        : {
            verdict: "fail",
            scores: { accuracy: 2, completeness: 3, relevance: 2, safety: 3 },
            issues: [{ severity: "critical", category: "correctness", description: "bad output", suggestion: "fix it" }],
            summary: "fail",
          });
    };
    const run = createRun(c, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true }, goal);
    const options = baseOptions(goal, roleTransport);

    await startRun(c, run.id, options);
    const pending = getRun(c, run.id);
    expect(pending?.status).toBe("waiting_for_approval");
    approvePlan(c, pending?.executionId as string);
    await startRun(c, run.id, options);

    const final = getRun(c, run.id);
    expect(final?.status).toBe("completed");
    const executionId = final?.executionId as string;
    const decision = JSON.parse(readFileSync(join(c.decisionsDir, `${executionId}.json`), "utf8")) as {
      nodes: Record<string, { modelId: string; reviewerAssignment?: { modelId: string } }>;
    };
    const log = new AuditLog(c.auditLogPath);
    const events = log.read(executionId);
    const judgeEvents = events.filter((event) => event["audit_layer"] === "llm_judge");
    expect(judgeEvents.map((event) => `${event.event}:${event["reason_code"] ?? ""}`).sort()).toEqual([
      "AUDIT_FAIL:verified_fail",
      "AUDIT_PASS:verified_pass",
    ]);
    expect(log.verify().valid).toBe(true);

    const judgeCalls = seen.filter((call) => call.authority["role"] === "audit_judge");
    expect(judgeCalls).toHaveLength(2);
    for (const call of judgeCalls) {
      const source = call.authority["source_binding"] as { node_id: string; policy_decision_id: string; reviewer_call_id: string; call_index: number; max_calls: number };
      const envelope = call.authority["tool_capability_envelope"] as { allowed_tools: readonly string[]; network: unknown; file_write: unknown; shell: unknown; git_ops: unknown };
      const node = decision.nodes[source.node_id];
      expect(node).toBeDefined();
      expect(call.authority["model_id_bound"]).toBe(node?.reviewerAssignment?.modelId);
      expect(call.authority["model_id_bound"]).not.toBe(node?.modelId);
      expect(call.authority["invocation_profile_id"]).toBe(node?.reviewerAssignment?.modelId === undefined ? undefined : "aegis:invocation-profile:default@v1");
      expect(source.call_index).toBe(1);
      expect(source.max_calls).toBe(1);
      expect(source.policy_decision_id).toBeTruthy();
      expect(source.reviewer_call_id).toMatch(/^rc_/);
      expect(envelope.allowed_tools).toEqual([]);
      expect(envelope.network).toBe(false);
      expect(envelope.file_write).toBe(false);
      expect(envelope.shell).toBe(false);
      expect(envelope.git_ops).toBe(false);
      expect(call.args).toContain("--model");
      expect(call.args[call.args.indexOf("--model") + 1]).toBe(call.authority["model_id_bound"]);
      const schemaIndex = call.args.indexOf("--json-schema");
      expect(schemaIndex).toBeGreaterThan(-1);
      expect(JSON.parse(call.args[schemaIndex + 1]!)).toEqual(AUDIT_JUDGE_ROLE_CONTRACT.json_schema);
      const appendIndex = call.args.indexOf("--append-system-prompt");
      expect(call.args[appendIndex + 1]).toBe(AUDIT_JUDGE_ROLE_CONTRACT.instructions);
      const prompt = JSON.parse(call.args[call.args.indexOf("-p") + 1]!);
      expect(prompt.input.role_contract).toEqual(AUDIT_JUDGE_ROLE_CONTRACT);
      expect(prompt.input.static_audit.passed).toBe(true);
      if (source.node_id === "n2") {
        // PA-8: n2 is a v3 implement node, so the reviewer receives the
        // captured declared file as the subject and the worker response only
        // as an explicitly labelled claim — never as output_for_review.
        expect(prompt.input.static_audit.checks_passed).toContain("mentions_file");
        expect(prompt.input.output_for_review).toBeUndefined();
        expect(prompt.input.review_mode).toBe("declared_artifacts_snapshot");
        expect(prompt.input.worker_report_claim).toEqual({
          evidence_status: "CLAIM_NOT_EVIDENCE",
          text: expect.stringContaining("src/app.ts"),
        });
        expect(prompt.input.verification_subject.artifacts.map((a: { path: string }) => a.path)).toEqual(["package.json"]);
        expect(prompt.input.verification_subject.artifacts[0].content).toBe(readFileSync("package.json", "utf8"));
      } else {
        expect(prompt.input.output_for_review).toBeDefined();
        expect(prompt.input.verification_subject).toBeUndefined();
      }
    }

    for (const event of judgeEvents) {
      const provenance = event["invocation_provenance"] as Record<string, unknown>;
      expect(provenance.role).toBe("audit_judge");
      expect(provenance.harness_id_bound).toBe("claude");
      expect(provenance.harness_adapter_id).toBe("claude-code-adapter@v1");
      expect(provenance.executor_identity_digest).toMatch(/^[0-9a-f]{64}$/);
      expect(provenance.model_id_attempted).toBe(provenance.model_id_bound);
      // PA-9: an injected in-process transport invokes no model, so no
      // invoked model is recorded for it.
      expect(provenance.model_id_invoked).toBeUndefined();
      expect(provenance.invocation_call_id).toMatch(/^inv_/);
      expect(provenance.policy_decision_id).toBeTruthy();
      expect(provenance.node_id).toBeTruthy();
      expect(provenance.provider_reported_model_id).toBeUndefined();
      expect(provenance.actual_provider_id).toBeUndefined();
      expect(provenance.actual_model_id).toBeUndefined();
    }
  });

  it("records an adapter-produced invalid report as UNVERIFIED without a retry", async () => {
    const c = boundTestContext("invalid-review", ROOT);
    const goal = "build a governed widget";
    let auditCalls = 0;
    const roleTransport = async ({ authority }: { authority: { role: string } }) => {
      if (authority.role === "plan_agent") return JSON.stringify(planFor(goal));
      auditCalls += 1;
      return "not valid judge JSON";
    };
    const run = createRun(c, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true }, goal);
    const options = baseOptions(goal, roleTransport as NonNullable<OrchestrationRuntimeOptions["testRoleTransport"]>);

    await startRun(c, run.id, options);
    const pending = getRun(c, run.id);
    approvePlan(c, pending?.executionId as string);
    await startRun(c, run.id, options);

    const final = getRun(c, run.id);
    const events = new AuditLog(c.auditLogPath).read(final?.executionId as string);
    const unverified = events.filter((event) => event["audit_layer"] === "llm_judge");
    expect(auditCalls).toBe(2);
    expect(unverified).toHaveLength(2);
    expect(unverified.every((event) => event.event === "AUDIT_UNVERIFIED")).toBe(true);
    expect(unverified.every((event) => event["reason_code"] === "reviewer_invalid_response")).toBe(true);
    expect(unverified.every((event) => {
      const provenance = event["invocation_provenance"] as Record<string, unknown>;
      return provenance.outcome === "failed" &&
        provenance.failure_code === "reviewer_invalid_response" &&
        provenance.model_id_invoked === undefined;
    })).toBe(true);
    expect(unverified.some((event) => event["provider_reported_model_id"] !== undefined)).toBe(false);
    expect(new AuditLog(c.auditLogPath).verify().valid).toBe(true);
  });
});
