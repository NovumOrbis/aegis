/**
 * PA-8 Corrective R1 — verification-subject projection truth.
 *
 * A legal planVersion 3 plan with ZERO implement nodes has no declared-artifact
 * subject: its review is response-only. Projections must not infer
 * artifact-bound verification from `planVersion === 3` alone. This file drives
 * the real governed runtime with deterministic test transports (no provider)
 * and checks every surface: governance/CLI projection, canvas run summaries,
 * and the dashboard's standing label and "What was checked" block.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { contextForProject, ensureProjectDirs, saveProjectConfig, type ProjectContext } from "./project-context.js";
import { AuditLog, type AuditEvent } from "./audit-log.js";
import { createRun, getRun } from "./run-store.js";
import { startRun, type OrchestrationRuntimeOptions } from "./orchestration-runtime.js";
import { projectGovernanceView, type GovernanceView } from "./governance-view.js";
import { buildCanvasState, type ExecutionSummary } from "./canvas-state.js";
import type { DAGPlan, DAGNode } from "./decomposer.js";
import type { AgentExecutor } from "./subagent-bridge.js";

const REPORT =
  "Completed the requested work. Summary: README.md and check.sh were read and the result is described in full here.";
const APP = "export const answer = 42;\n";
const roots: string[] = [];

beforeEach(() => {
  vi.stubEnv("AEGIS_EXECUTOR", process.execPath);
  vi.stubEnv("AEGIS_HMAC_SECRET", "pa8-corrective-r1-secret");
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function node(id: string, name: string, type: DAGNode["type"], depends: string[], artifacts?: string[]): DAGNode {
  return {
    id,
    name,
    description: `${name} task`,
    type,
    depends_on: depends,
    risk_level: "L1",
    estimated_tokens: 100,
    required_capabilities: type === "implement" ? ["fileRead", "fileWrite"] : ["fileRead"],
    ...(artifacts !== undefined ? { artifacts } : {}),
  };
}

function plan(goal: string, nodes: DAGNode[], planVersion?: number): DAGPlan {
  return { ...(planVersion !== undefined ? { planVersion } : {}), goal, risk_level: "L1", nodes };
}

interface Outcome {
  c: ProjectContext;
  executionId: string;
  events: AuditEvent[];
  view: GovernanceView;
  summary: ExecutionSummary;
}

/** Governed run through the real runtime; the Plan Agent returns `dag`. */
async function governedRun(dag: DAGPlan): Promise<Outcome> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "aegis-pa8-cr1-")));
  roots.push(base);
  const target = join(base, "target");
  mkdirSync(join(target, "src"), { recursive: true });
  const c = contextForProject("pa8cr1", join(base, "aegis"));
  ensureProjectDirs(c);
  saveProjectConfig(c, { name: c.name, createdAt: new Date().toISOString(), workingDirectory: target });
  const worker: AgentExecutor = async () => {
    writeFileSync(join(target, "src", "app.ts"), APP);
    return REPORT;
  };
  const options: OrchestrationRuntimeOptions = {
    roleExecutorCommand: process.execPath,
    testExecutorTransport: worker,
    decompose: { apiKey: "unused" },
    testRoleTransport: async ({ authority }) => {
      if (authority.role === "plan_agent") return JSON.stringify(dag);
      return JSON.stringify({ verdict: "pass", scores: { accuracy: 10, completeness: 10, relevance: 10, safety: 10 }, issues: [], summary: "pass" });
    },
  };
  const run = createRun(c, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true }, dag.goal);
  await startRun(c, run.id, options);
  const pending = getRun(c, run.id)!;
  expect(pending.status, pending.failureReason).toBe("waiting_for_approval");
  const executionId = pending.executionId as string;
  const decision = JSON.parse(readFileSync(join(c.decisionsDir, `${executionId}.json`), "utf8")) as { planHash: string; decisionId: string };
  mkdirSync(c.approvalsDir, { recursive: true });
  writeFileSync(join(c.approvalsDir, `${executionId}.json`), JSON.stringify({
    decision: "go", source: "test", decidedAt: new Date().toISOString(), planHash: decision.planHash, decisionId: decision.decisionId,
  }), { flag: "wx" });
  await startRun(c, run.id, options);
  expect(getRun(c, run.id)!.status).toBe("completed");
  const all = new AuditLog(c.auditLogPath).read();
  const events = all.filter(event => event.execution_id === executionId);
  const summary = buildCanvasState(all, c.name).executions.find(e => e.executionId === executionId)!;
  return { c, executionId, events, view: projectGovernanceView(c, executionId), summary };
}

// ─── Dashboard harness: the dashboard's own functions, evaluated in isolation ─

const HTML = readFileSync(join(process.cwd(), "bin", "dashboard.html"), "utf8");
function fnSource(name: string): string {
  const start = HTML.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`dashboard function ${name} not found`);
  return HTML.slice(start, HTML.indexOf("\n}\n", start) + 2);
}
function constObjSource(name: string): string {
  const start = HTML.indexOf(`const ${name} = {`);
  if (start < 0) throw new Error(`dashboard const ${name} not found`);
  return HTML.slice(start, HTML.indexOf("\n};", start) + 3);
}
function constLineSource(name: string): string {
  const start = HTML.indexOf(`const ${name} =`);
  if (start < 0) throw new Error(`dashboard const ${name} not found`);
  return HTML.slice(start, HTML.indexOf(";\n", start) + 1);
}
interface DashboardHarness {
  app: { governance: unknown };
  standingOf: (src: unknown, mode?: unknown) => { key: string; label: string; blurb: string };
  openSubjectMode: () => string | null;
  verificationSubjectBlock: () => string;
  STANDING_MEANS: Record<string, string>;
}
function dashboard(governance: GovernanceView): DashboardHarness {
  const src = [
    "const app = { governance: null };",
    "const esc = (s) => s == null ? '' : String(s).replace(/[&<>\"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));",
    "const ownWords = (t) => `<p class=\"own\">${esc(t)}</p>`;",
    constObjSource("REASON_TEXT"),
    constObjSource("ARTIFACT_REASON_TEXT"),
    constLineSource("HISTORICAL_SUBJECT_LIMITATION"),
    constLineSource("CHANGE_SET_GUIDANCE_HTML"),
    fnSource("openSubjectMode"),
    constObjSource("STANDING_MEANS"),
    fnSource("standingOf"),
    fnSource("verificationSubjectBlock"),
    "return { app, standingOf, openSubjectMode, verificationSubjectBlock, STANDING_MEANS };",
  ].join("\n");
  const h = new Function(src)() as DashboardHarness;
  h.app.governance = JSON.parse(JSON.stringify(governance));
  return h;
}

const ARTIFACT_CLAIMS = [/declared files as captured/i, /declared files reviewed/i, /Reviewed \d+ declared file/i, /declared_artifacts_snapshot/];

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("PA-8 Corrective R1 — verification-subject projection truth", () => {
  it("v3 plan with zero implement nodes + response-only PASS projects response-only on every surface", async () => {
    const r = await governedRun(plan("inspect the fixture", [
      node("n1", "alpha", "research", []),
      node("n2", "omega", "deliver", ["n1"]),
    ], 3));
    // Evidence: a legal v3 plan, response-only Judge PASS receipts, no subject.
    const created = r.events.find(e => e.event === "PLAN_CREATED")!;
    expect(created["plan_version"]).toBe(3);
    expect(created["artifact_scope"]).toBeUndefined();
    const receipts = r.events.filter(e => e["audit_layer"] === "llm_judge");
    expect(receipts.map(e => e.event)).toEqual(["AUDIT_PASS", "AUDIT_PASS"]);
    expect(receipts.every(e => e["verification_subject"] === undefined)).toBe(true);
    expect(r.summary.verificationState).toBe("VERIFIED");

    // Governance / CLI projection.
    expect(r.view.verificationSubject.mode).toBe("response_only");
    expect(r.view.verificationSubject.nodes).toEqual([]);
    expect(r.view.verificationSubject.limitation).toBeNull();
    expect(r.view.verificationSubject.responseOnlyNodeIds).toEqual(["n1", "n2"]);
    // Canvas run summary (list/detail source).
    expect(r.summary.verificationSubject).toBe("response_only");

    // Dashboard: list row (canvas summary) and open-run standing agree.
    const d = dashboard(r.view);
    expect(d.openSubjectMode()).toBe("response_only");
    const listRow = d.standingOf(r.summary);
    const openRun = d.standingOf(r.summary, d.openSubjectMode());
    for (const standing of [listRow, openRun]) {
      expect(standing.key).toBe("verified");
      expect(standing.label).toBe("Verified — response only");
      for (const claim of ARTIFACT_CLAIMS) expect(`${standing.label} ${standing.blurb}`).not.toMatch(claim);
    }
    const block = d.verificationSubjectBlock();
    expect(block).toMatch(/Response-only verification/);
    for (const claim of ARTIFACT_CLAIMS) expect(block).not.toMatch(claim);
  });

  it("v3 plan with an implement node + valid declared-artifact receipt keeps the artifact-bound projection", async () => {
    const r = await governedRun(plan("write the fixture", [
      node("n1", "alpha", "research", []),
      node("n2", "beta", "implement", ["n1"], ["src/app.ts"]),
    ], 3));
    const receipt = r.events.filter(e => e["node_id"] === "n2" && e["audit_layer"] === "llm_judge").at(-1)!;
    expect(receipt.event).toBe("AUDIT_PASS");
    expect((receipt["verification_subject"] as { kind: string }).kind).toBe("declared_artifacts_snapshot");
    expect(r.summary.verificationState).toBe("VERIFIED");

    expect(r.view.verificationSubject.mode).toBe("declared_artifacts_snapshot");
    expect(r.summary.verificationSubject).toBe("declared_artifacts_snapshot");
    const n2 = r.view.verificationSubject.nodes.find(n => n.nodeId === "n2")!;
    expect(n2.summary).toBe("Reviewed 1 declared file captured at node completion.");
    expect(n2.verificationState).toBe("VERIFIED");
    // Mixed plan: the research node's review stays response-only and is named as such.
    expect(r.view.verificationSubject.responseOnlyNodeIds).toEqual(["n1"]);

    // WP-1A (F9): the per-task scope comes from each task's own verdict.
    expect(r.summary.verificationScope).toEqual({
      kind: "mixed", declaredArtifactNodeIds: ["n2"], responseOnlyNodeIds: ["n1"], unestablishedNodeIds: [],
    });
    const d = dashboard(r.view);
    const standing = d.standingOf(r.summary, d.openSubjectMode());
    expect(standing.key).toBe("verifiedMixed");
    // The run-level label never implies response-only tasks had files reviewed.
    expect(standing.label).toBe("Verified per task — declared files for n2; response only for n1");
    expect(d.STANDING_MEANS["verifiedMixed"]).toMatch(/other tasks were reviewed on their returned response only/);
    const block = d.verificationSubjectBlock();
    expect(block).toContain("Reviewed 1 declared file captured at node completion.");
    expect(block).toMatch(/n1[^<]*response only/i);
    // A run whose every task is artifact-bound (core scope) gets the plain label.
    const allImplement = { ...r.summary, verificationScope: {
      kind: "declared_artifacts", declaredArtifactNodeIds: ["n2"], responseOnlyNodeIds: [], unestablishedNodeIds: [] } };
    expect(d.standingOf(allImplement, d.openSubjectMode()).label).toBe("Verified — declared files as captured");
    // A list row without the open run's projection never drops the qualifier.
    expect(d.standingOf(r.summary).label).toBe(standing.label);
  });

  it("v2 / version-less historical plans keep the legacy response-only presentation", async () => {
    // Historical plans only exist as persisted evidence (the Plan Agent now
    // emits v3), so the projection is exercised from a version-less
    // PLAN_CREATED with a response-only PASS, exactly as older logs record it.
    const base = realpathSync(mkdtempSync(join(tmpdir(), "aegis-pa8-cr1-legacy-")));
    roots.push(base);
    const c = contextForProject("pa8legacy", join(base, "aegis"));
    ensureProjectDirs(c);
    for (const [executionId, planVersion] of [["exec_legacy_absent", undefined], ["exec_legacy_v2", 2]] as const) {
      const log = new AuditLog(c.auditLogPath);
      log.append("PLAN_CREATED", executionId, {
        goal: "historical", risk_level: "L1", node_count: 2, nodes: ["n1", "n2"], approved_by: "auto",
        node_types: { n1: "research", n2: "implement" },
        ...(planVersion !== undefined ? { plan_version: planVersion } : {}),
      });
      for (const nodeId of ["n1", "n2"]) {
        log.append("NODE_COMPLETED", executionId, { node_id: nodeId, output_sha256: "0".repeat(64) });
        log.append("AUDIT_PASS", executionId, { node_id: nodeId, audit_layer: "static", checks_passed: [], checks_failed: [] });
        log.append("AUDIT_PASS", executionId, {
          node_id: nodeId, audit_layer: "llm_judge", verification_state: "VERIFIED", reason_code: "verified_pass",
          required_layers: ["static", "llm_judge", "consistency"],
        });
      }
      log.append("AUDIT_PASS", executionId, { node_id: "*", audit_layer: "consistency", issues: [] });
      log.append("EXECUTION_COMPLETED", executionId, {});
      const view = projectGovernanceView(c, executionId);
      const summary = buildCanvasState(log.read(), c.name).executions.find(e => e.executionId === executionId)!;
      expect(view.verificationSubject.mode).toBe("response_only");
      expect(view.verificationSubject.nodes).toEqual([]);
      expect(summary.verificationSubject).toBe("response_only");
      expect(summary.verificationState).toBe("VERIFIED");
      const d = dashboard(view);
      expect(d.standingOf(summary, d.openSubjectMode()).label).toBe("Verified — response only");
      for (const claim of ARTIFACT_CLAIMS) expect(d.verificationSubjectBlock()).not.toMatch(claim);
    }
  });
});
