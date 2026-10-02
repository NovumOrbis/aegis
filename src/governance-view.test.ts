import { afterEach, describe, expect, it } from "vitest";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { AuditLog } from "./audit-log.js";
import { CANCELLATION_CONTRACT, TERMINATION_SCOPE } from "./cancellation.js";
import { contextForProject } from "./project-context.js";
import { projectGovernanceView } from "./governance-view.js";
import { automationAttribution, dashboardAttribution, humanAssertedAttribution } from "./operator-attribution.js";
import { recordPlanApproval } from "./plan-approval.js";
import { createRun, getRun, patchRun } from "./run-store.js";
import { planGraphFromDAG } from "./plan-graph.js";
import { startRun } from "./orchestration-runtime.js";
import type { DAGPlan } from "./decomposer.js";
import { boundTestContext } from "./test-support/test-target.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    if (existsSync(root)) rmSync(root, { recursive: true, force: true });
  }
});

function plan(goal = "inspect the service"): DAGPlan {
  return {
    planVersion: 3,
    goal,
    risk_level: "L2",
    nodes: [{
      id: "inspect",
      name: "Inspect service",
      description: "Read the service boundary",
      type: "research",
      depends_on: [],
      risk_level: "L2",
      estimated_tokens: 500,
      required_capabilities: ["fileRead"],
    }, {
      id: "report",
      name: "Report service",
      description: "Summarize the boundary",
      type: "deliver",
      depends_on: ["inspect"],
      risk_level: "L2",
      estimated_tokens: 300,
      required_capabilities: ["fileRead"],
    }],
  } as unknown as DAGPlan;
}

function root(): string {
  const value = mkdtempSync(join(tmpdir(), "aegis-g3-view-"));
  roots.push(value);
  return value;
}

describe("ADR-007 G3 governance projection", () => {
  it("projects an admissible waiting gate with safe exact binding context", async () => {
    const projectRoot = root();
    const ctx = boundTestContext("alpha", projectRoot);
    const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true } as never, "inspect the service");
    await startRun(ctx, run.id, {
      decompose: { apiKey: "fixture", fetcher: async () => ({ ok: true, status: 200, text: async () => "", json: async () => ({ content: [{ type: "text", text: JSON.stringify(plan()) }] }) }) },
    } as never);

    const waiting = getRun(ctx, run.id);
    expect(waiting?.executionId).toEqual(expect.any(String));
    const view = projectGovernanceView(ctx, waiting?.executionId as string);
    expect(view.state).toBe("waiting_for_approval");
    expect(view.controls.approve).toMatchObject({ visible: true, enabled: true });
    expect(view.controls.reject).toMatchObject({ visible: true, enabled: true });
    expect(view.plan.executionId).toBe(waiting?.executionId);
    expect(view.plan.runId).toBe(run.id);
    expect(view.plan.planHash).toEqual(expect.any(String));
    expect(view.plan.decisionId).toEqual(expect.any(String));
    expect(view.plan.requiredCapabilitiesLabel).toBe("requirements_ceiling_not_authority_grant");
    expect(view.plan.requiredCapabilities).toContain("fileRead");
    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain("operator_fingerprint");
    expect(serialized).not.toContain("sessionFingerprint");
  });

  it("disables approval outside the waiting state", () => {
    const projectRoot = root();
    const ctx = boundTestContext("alpha", projectRoot);
    const graph = planGraphFromDAG(plan(), { project: "alpha" });
    const run = createRun(ctx, graph, { autonomy: "guarded", strategy: "intelligent" }, graph.goal);
    patchRun(ctx, run.id, { executionId: "exec_running", status: "running" });
    const log = new AuditLog(ctx.auditLogPath);
    log.append("PLAN_CREATED", "exec_running", { graph_id: graph.id, goal: graph.goal });
    log.append("EXECUTION_STARTED", "exec_running", { graph_id: graph.id });

    const view = projectGovernanceView(ctx, "exec_running");
    expect(view.state).toBe("running");
    expect(view.controls.approve.enabled).toBe(false);
    expect(view.controls.reject.enabled).toBe(false);
    expect(view.controls.cancel).toMatchObject({ visible: true, enabled: true });
  });

  it("distinguishes unconfirmed cancellation from confirmed cancellation", () => {
    const projectRoot = root();
    const ctx = boundTestContext("alpha", projectRoot);
    const graph = planGraphFromDAG(plan(), { project: "alpha" });
    const run = createRun(ctx, graph, { autonomy: "guarded", strategy: "intelligent" }, graph.goal);
    patchRun(ctx, run.id, { executionId: "exec_cancel", status: "running" });
    const log = new AuditLog(ctx.auditLogPath);
    log.append("PLAN_CREATED", "exec_cancel", { graph_id: graph.id, goal: graph.goal });
    log.append("EXECUTION_STARTED", "exec_cancel", { graph_id: graph.id });
    log.append("CANCELLATION_REQUESTED", "exec_cancel", {
      source: "dashboard", cancel_request_id: "cancel_1", cancellation_contract: CANCELLATION_CONTRACT,
      settle_deadline_ms: Date.now() + 30_000, termination_scope: TERMINATION_SCOPE,
    });
    log.append("CANCELLATION_SETTLED", "exec_cancel", {
      cancel_request_id: "cancel_1", cancellation_contract: CANCELLATION_CONTRACT,
      termination_scope: TERMINATION_SCOPE, outcome: "unconfirmed", evidence_digest: "digest-1",
    });

    const unconfirmed = projectGovernanceView(ctx, "exec_cancel");
    expect(unconfirmed.state).toBe("cancellation_unconfirmed");
    expect(unconfirmed.controls.cancel.enabled).toBe(false);
    expect(unconfirmed.controls.cancel.reason).toMatch(/not confirmed/i);
    expect(unconfirmed.cancellation.attribution).toMatchObject({
      actorKind: "unknown",
      display: "Operator not recorded",
    });

    log.append("CANCELLATION_SETTLED", "exec_cancel", {
      cancel_request_id: "cancel_1", cancellation_contract: CANCELLATION_CONTRACT,
      termination_scope: TERMINATION_SCOPE, outcome: "confirmed", evidence_digest: "digest-2",
    });
    const confirmed = projectGovernanceView(ctx, "exec_cancel");
    expect(confirmed.state).toBe("cancelled");
    expect(confirmed.controls.cancel.enabled).toBe(false);
  });

  it("fails closed when the audit chain is broken", () => {
    const projectRoot = root();
    const ctx = boundTestContext("alpha", projectRoot);
    const log = new AuditLog(ctx.auditLogPath);
    log.append("PLAN_CREATED", "exec_broken", { goal: "broken" });
    appendFileSync(ctx.auditLogPath, "{\"event\":\"FORGED\"}\n");
    const view = projectGovernanceView(ctx, "exec_broken");
    expect(view.state).toBe("audit_integrity_failed");
    expect(view.controls.approve.enabled).toBe(false);
    expect(view.controls.reject.enabled).toBe(false);
    expect(view.controls.cancel.visible).toBe(false);
  });

  it("projects attribution safely without turning it into identity or authority", async () => {
    const projectRoot = root();
    const ctx = boundTestContext("alpha", projectRoot);
    const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true } as never, "inspect the service");
    await startRun(ctx, run.id, {
      decompose: { apiKey: "fixture", fetcher: async () => ({ ok: true, status: 200, text: async () => "", json: async () => ({ content: [{ type: "text", text: JSON.stringify(plan()) }] }) }) },
    } as never);

    const waiting = getRun(ctx, run.id);
    const executionId = waiting?.executionId as string;
    const before = projectGovernanceView(ctx, executionId);
    const binding = before.approvalAdmissibility.binding;
    expect(binding).not.toBeNull();
    expect(before.controls.approve.enabled).toBe(true);
    const decidedBy = dashboardAttribution("dashboard_shared_bearer");
    const recorded = recordPlanApproval({
      approvalsDir: ctx.approvalsDir,
      decisionsDir: ctx.decisionsDir,
      auditLogPath: ctx.auditLogPath,
      canonicalRoot: ctx.projectIdentity.canonicalRoot,
    }, {
      executionId,
      decision: "go",
      source: "dashboard",
      ...(binding === null ? {} : { expectedBinding: binding }),
      decidedBy,
    });
    expect(recorded.kind).toBe("recorded");

    const view = projectGovernanceView(ctx, executionId);
    expect(view.approval?.attribution.requestedBy).toMatchObject({
      actorKind: "automation",
      display: "Automated action — orchestration-runtime",
    });
    expect(view.approval?.attribution.decidedBy).toMatchObject({
      actorKind: "unknown",
      evidence: "shared_credential",
      display: "Dashboard credential context",
    });
    const serialized = JSON.stringify({ approval: view.approval, cancellation: view.cancellation });
    expect(serialized).not.toMatch(/dashboard_shared_cookie|dashboard_shared_bearer|token|bearer|cookie|fingerprint/i);
    expect(view.controls.approve.enabled).toBe(false);
  });

  it("prefers verified audit attribution over a modified approval file", async () => {
    const projectRoot = root();
    const ctx = boundTestContext("alpha", projectRoot);
    const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true } as never, "inspect the service");
    await startRun(ctx, run.id, {
      decompose: { apiKey: "fixture", fetcher: async () => ({ ok: true, status: 200, text: async () => "", json: async () => ({ content: [{ type: "text", text: JSON.stringify(plan()) }] }) }) },
    } as never);

    const waiting = getRun(ctx, run.id);
    const executionId = waiting?.executionId as string;
    const before = projectGovernanceView(ctx, executionId);
    const binding = before.approvalAdmissibility.binding;
    expect(binding).not.toBeNull();
    const record = recordPlanApproval({
      approvalsDir: ctx.approvalsDir,
      decisionsDir: ctx.decisionsDir,
      auditLogPath: ctx.auditLogPath,
      canonicalRoot: ctx.projectIdentity.canonicalRoot,
    }, {
      executionId,
      decision: "go",
      source: "dashboard",
      ...(binding === null ? {} : { expectedBinding: binding }),
      decidedBy: dashboardAttribution("dashboard_shared_cookie"),
    });
    expect(record.kind).toBe("recorded");

    const approvalPath = join(ctx.approvalsDir, `${executionId}.json`);
    const modified = JSON.parse(readFileSync(approvalPath, "utf8")) as Record<string, unknown>;
    const modifiedAttribution = modified.attribution as Record<string, unknown>;
    modifiedAttribution.decided_by = humanAssertedAttribution("Forged approval file assertion");
    writeFileSync(approvalPath, JSON.stringify(modified));

    const verifiedAttribution = {
      version: 1 as const,
      requested_by: automationAttribution("orchestration-runtime"),
      decided_by: humanAssertedAttribution("Verified audit assertion"),
    };
    new AuditLog(ctx.auditLogPath).append("SCHEDULE_DECISION", executionId, {
      gate: "plan_approval",
      outcome: "approved",
      method: "human",
      source: "dashboard",
      plan_hash: binding?.planHash,
      decision_id: binding?.decisionId,
      attribution: verifiedAttribution,
    });

    const view = projectGovernanceView(ctx, executionId);
    expect(view.approval?.attribution.decidedBy).toMatchObject({
      actorKind: "human_asserted",
      assertionLabel: "Verified audit assertion",
      display: "Verified audit assertion — self-asserted; identity not verified",
    });
    expect(JSON.stringify(view.approval)).not.toContain("Forged approval file assertion");
  });

  it("fails closed on invalid approval-file attribution even when an audit event exists", async () => {
    const projectRoot = root();
    const ctx = boundTestContext("alpha", projectRoot);
    const run = createRun(ctx, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true } as never, "inspect the service");
    await startRun(ctx, run.id, {
      decompose: { apiKey: "fixture", fetcher: async () => ({ ok: true, status: 200, text: async () => "", json: async () => ({ content: [{ type: "text", text: JSON.stringify(plan()) }] }) }) },
    } as never);

    const waiting = getRun(ctx, run.id);
    const executionId = waiting?.executionId as string;
    const before = projectGovernanceView(ctx, executionId);
    const binding = before.approvalAdmissibility.binding;
    expect(binding).not.toBeNull();
    const record = recordPlanApproval({
      approvalsDir: ctx.approvalsDir,
      decisionsDir: ctx.decisionsDir,
      auditLogPath: ctx.auditLogPath,
      canonicalRoot: ctx.projectIdentity.canonicalRoot,
    }, {
      executionId,
      decision: "go",
      source: "dashboard",
      ...(binding === null ? {} : { expectedBinding: binding }),
      decidedBy: dashboardAttribution("dashboard_shared_bearer"),
    });
    expect(record.kind).toBe("recorded");

    const approvalPath = join(ctx.approvalsDir, `${executionId}.json`);
    const modified = JSON.parse(readFileSync(approvalPath, "utf8")) as Record<string, unknown>;
    modified.attribution = { version: 1, decided_by: { version: 1 } };
    writeFileSync(approvalPath, JSON.stringify(modified));

    const verifiedAttribution = {
      version: 1 as const,
      requested_by: automationAttribution("orchestration-runtime"),
      decided_by: humanAssertedAttribution("Verified despite invalid file"),
    };
    new AuditLog(ctx.auditLogPath).append("SCHEDULE_DECISION", executionId, {
      gate: "plan_approval",
      outcome: "approved",
      method: "human",
      source: "dashboard",
      plan_hash: binding?.planHash,
      decision_id: binding?.decisionId,
      attribution: verifiedAttribution,
    });

    const view = projectGovernanceView(ctx, executionId);
    expect(view.approval).toBeNull();
    expect(JSON.stringify(view)).not.toContain("Verified despite invalid file");
  });
});
