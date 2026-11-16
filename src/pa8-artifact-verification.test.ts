/**
 * PA-8 — artifact-bound verification (Design X / X1 historical snapshot).
 *
 * End-to-end coverage drives the real governed runtime (`startRun`) with
 * deterministic test transports: a v3 Plan Agent response, a worker that
 * writes the declared bytes into the run's bound target directory, and an
 * Audit Judge that records exactly what it was sent. No external provider is
 * invoked. Lower-level tests pin the reader, text policy, manifest, receipt,
 * and read-side projection rules.
 *
 * Numbered names map to the PA-8 mandatory test oracle.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { createServer, type Server } from "net";
import { tmpdir } from "os";
import { join } from "path";
import { contextForProject, ensureProjectDirs, saveProjectConfig, type ProjectContext } from "./project-context.js";
import { AuditLog, type AuditEvent } from "./audit-log.js";
import { createRun, getGraph, getRun, saveGraph, type RunConfig } from "./run-store.js";
import { startRun, validatePlanApprovalAdmission, type OrchestrationRuntimeOptions } from "./orchestration-runtime.js";
import { projectGovernanceView } from "./governance-view.js";
import { deriveExecutionVerification, deriveNodeVerification, type VerificationEvidence } from "./verification-state.js";
import {
  loadPlanFromYaml,
  parsePlanAgentOutput,
  savePlanToYaml,
  validateDAG,
  type DAGPlan,
  type DAGNode,
} from "./decomposer.js";
import { dagFromPlanGraph, planGraphFromDAG, validatePlanGraph } from "./plan-graph.js";
import { computePlanHash } from "./decision-store.js";
import {
  artifactPathError,
  artifactScopeErrors,
  classifyPlanVersion,
  HISTORICAL_SUBJECT_LIMITATION,
  MAX_DECLARED_ARTIFACTS,
  textPolicyProblem,
} from "./artifact-scope.js";
import {
  admitArtifactSubject,
  artifactReceiptProblem,
  canonicalManifestJson,
  captureDeclaredArtifacts,
  manifestDigest,
  readArtifactSource,
  sha256Hex,
} from "./artifact-subject.js";
import { inspectAnchorChain, readBoundedRegularFile } from "./output-paths.js";
import {
  canonicalJson,
  computeInvocationInputDigest,
  createBoundedContext,
  reviewerInvocationCallId,
  type ArtifactAuditJudgeInvocationInput,
} from "./agent-invocation.js";
import { AUDIT_JUDGE_CONTEXT_MAX_BYTES, AUDIT_JUDGE_ROLE_CONTRACT } from "./audit-judge-contract.js";
import { PLAN_AGENT_SYSTEM } from "./planner-contract.js";
import { recordAcceptance } from "./acceptance-record.js";
import type { AgentExecutor } from "./subagent-bridge.js";

// ─── Deterministic harness ───────────────────────────────────────────────────

/** Passes the static layer (length, mentions a file) and claims tests ran (LS-5). */
const WORK_REPORT =
  "Completed the requested work. Updated src/app.ts and verified the result; I ran npm test and all tests pass.";
const APP_V1 = "export const answer = 42;\r\n// unicode stays: café ✓\n";
const README_V1 = "# Widget\n\nTabs\tand CRLF\r\nare captured verbatim.\n";
const HMAC = "pa8-artifact-verification-secret";

const roots: string[] = [];

interface Harness {
  base: string;
  target: string;
  c: ProjectContext;
}

function setup(): Harness {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "aegis-pa8-")));
  roots.push(base);
  const target = join(base, "target");
  mkdirSync(join(target, "src"), { recursive: true });
  const c = contextForProject("pa8", join(base, "aegis"));
  ensureProjectDirs(c);
  saveProjectConfig(c, { name: c.name, createdAt: new Date().toISOString(), workingDirectory: target });
  return { base, target, c };
}

interface NodeSpec {
  id: string;
  name: string;
  type: "research" | "implement";
  depends_on?: string[];
  artifacts?: string[];
}

function v3Plan(goal: string, nodes: NodeSpec[]): DAGPlan {
  return {
    planVersion: 3,
    goal,
    risk_level: "L2",
    nodes: nodes.map((node): DAGNode => ({
      id: node.id,
      name: node.name,
      description: `${node.name} task${node.artifacts ? ` writing ${node.artifacts.join(", ")}` : ""}`,
      type: node.type,
      depends_on: node.depends_on ?? [],
      risk_level: node.type === "implement" ? "L2" : "L1",
      estimated_tokens: 100,
      required_capabilities: node.type === "implement" ? ["fileRead", "fileWrite"] : ["fileRead"],
      ...(node.artifacts !== undefined ? { artifacts: node.artifacts } : {}),
    })),
  };
}

const STANDARD_NODES: NodeSpec[] = [
  { id: "n1", name: "alpha", type: "research" },
  { id: "n2", name: "beta", type: "implement", depends_on: ["n1"], artifacts: ["README.md", "src/app.ts"] },
];

type WorkerHook = (h: Harness, runId: string) => string | void;

interface JudgeCall {
  nodeId: string;
  prompt: { input: Record<string, any>; context: Record<string, unknown> };
}

interface RunResult {
  runId: string;
  executionId: string;
  events: AuditEvent[];
  judgeCalls: JudgeCall[];
  final: NonNullable<ReturnType<typeof getRun>>;
}

function approve(c: ProjectContext, executionId: string): void {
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

function defaultWorkers(): Record<string, WorkerHook> {
  return {
    beta: (h) => {
      writeFileSync(join(h.target, "README.md"), README_V1);
      writeFileSync(join(h.target, "src", "app.ts"), APP_V1);
    },
  };
}

function options(
  h: Harness,
  plan: DAGPlan,
  workers: Record<string, WorkerHook>,
  judgeCalls: JudgeCall[],
  runIdRef: { id: string },
  verdict: (nodeId: string) => "pass" | "fail" = () => "pass",
): OrchestrationRuntimeOptions {
  const workerTransport: AgentExecutor = async (prompt) => {
    // The governed adapter serializes the worker input as JSON, so match the
    // escaped heading. Node names are chosen so none is a prefix of another.
    const node = plan.nodes.find(candidate =>
      prompt.includes(`# Task: ${candidate.name}\\n`) || prompt.includes(`# Task: ${candidate.name}\n`));
    const hook = node ? workers[node.name] : undefined;
    const response = hook?.(h, runIdRef.id);
    return typeof response === "string" ? response : WORK_REPORT;
  };
  return {
    roleExecutorCommand: process.execPath,
    testExecutorTransport: workerTransport,
    decompose: { apiKey: "unused" },
    testRoleTransport: async ({ authority, args }) => {
      if (authority.role === "plan_agent") return JSON.stringify(plan);
      if (authority.role !== "audit_judge") throw new Error(`unexpected role ${authority.role}`);
      const nodeId = String((authority.source_binding as { node_id: string }).node_id);
      const prompt = JSON.parse(args[args.indexOf("-p") + 1]!) as JudgeCall["prompt"];
      judgeCalls.push({ nodeId, prompt });
      return JSON.stringify(verdict(nodeId) === "pass"
        ? { verdict: "pass", scores: { accuracy: 10, completeness: 10, relevance: 10, safety: 10 }, issues: [], summary: "pass" }
        : {
            verdict: "fail",
            scores: { accuracy: 2, completeness: 2, relevance: 2, safety: 2 },
            issues: [{ severity: "critical", category: "correctness", description: "wrong", suggestion: "fix" }],
            summary: "fail",
          });
    },
  };
}

async function planToGate(
  h: Harness,
  plan: DAGPlan,
  workers: Record<string, WorkerHook> = defaultWorkers(),
  verdict?: (nodeId: string) => "pass" | "fail",
): Promise<{ runId: string; executionId: string; opts: OrchestrationRuntimeOptions; judgeCalls: JudgeCall[] }> {
  const judgeCalls: JudgeCall[] = [];
  const config: RunConfig = { autonomy: "guarded", strategy: "intelligent", skipSpec: true };
  const run = createRun(h.c, null, config, plan.goal);
  const ref = { id: run.id };
  const opts = options(h, plan, workers, judgeCalls, ref, verdict);
  await startRun(h.c, run.id, opts);
  const pending = getRun(h.c, run.id)!;
  expect(pending.status, pending.failureReason).toBe("waiting_for_approval");
  return { runId: run.id, executionId: pending.executionId as string, opts, judgeCalls };
}

async function runV3(
  h: Harness,
  plan: DAGPlan,
  workers: Record<string, WorkerHook> = defaultWorkers(),
  verdict?: (nodeId: string) => "pass" | "fail",
): Promise<RunResult> {
  const gate = await planToGate(h, plan, workers, verdict);
  approve(h.c, gate.executionId);
  await startRun(h.c, gate.runId, gate.opts);
  const final = getRun(h.c, gate.runId)!;
  const events = new AuditLog(h.c.auditLogPath).read(gate.executionId);
  return { runId: gate.runId, executionId: gate.executionId, events, judgeCalls: gate.judgeCalls, final };
}

function nodeEvent(events: readonly AuditEvent[], name: string, nodeId: string, layer?: string): AuditEvent | undefined {
  return events.filter(event =>
    event.event === name && event["node_id"] === nodeId && (layer === undefined || event["audit_layer"] === layer),
  ).at(-1);
}

function judgeEvent(events: readonly AuditEvent[], nodeId: string): AuditEvent | undefined {
  return events.filter(event => event["node_id"] === nodeId && event["audit_layer"] === "llm_judge").at(-1);
}

function artifactsDir(h: Harness, executionId: string, nodeId: string): string {
  return join(h.c.outputsDir, executionId, nodeId, "artifacts");
}

function nodeState(events: readonly AuditEvent[], nodeId: string) {
  return deriveNodeVerification({ nodeId, events: events as readonly VerificationEvidence[] });
}

beforeEach(() => {
  vi.stubEnv("AEGIS_EXECUTOR", process.execPath);
  vi.stubEnv("AEGIS_HMAC_SECRET", HMAC);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) {
    try { chmodSync(join(root, "target", "src", "app.ts"), 0o600); } catch { /* not present */ }
    rmSync(root, { recursive: true, force: true });
  }
});

// ─── 1–3: plan contract v3, hash binding, fail-before-approval ────────────────

describe("PA-8 plan contract v3 and approval binding", () => {
  it("1. v3_artifact_scope_bound_to_existing_plan_approval", async () => {
    const h = setup();
    const planA = v3Plan("ship widget A", STANDARD_NODES);
    const planB = v3Plan("ship widget A", [
      STANDARD_NODES[0]!,
      { ...STANDARD_NODES[1]!, artifacts: ["README.md", "src/other.ts"] },
    ]);
    const a = await planToGate(h, planA);
    const b = await planToGate(h, planB);
    const decisionA = JSON.parse(readFileSync(join(h.c.decisionsDir, `${a.executionId}.json`), "utf8")) as { planHash: string };
    const decisionB = JSON.parse(readFileSync(join(h.c.decisionsDir, `${b.executionId}.json`), "utf8")) as { planHash: string };
    // Same goal, same nodes, only the declared artifact path differs.
    expect(decisionA.planHash).not.toBe(decisionB.planHash);
    const log = new AuditLog(h.c.auditLogPath);
    const pendingA = log.read(a.executionId).find(e => e.event === "SCHEDULE_DECISION" && e["outcome"] === "pending")!;
    const createdA = log.read(a.executionId).find(e => e.event === "PLAN_CREATED")!;
    expect(pendingA["plan_hash"]).toBe(decisionA.planHash);
    expect(createdA["plan_hash"]).toBe(decisionA.planHash);
    expect(createdA["artifact_scope"]).toEqual({ n2: ["README.md", "src/app.ts"] });
    expect(validatePlanApprovalAdmission(h.c, a.executionId).ok).toBe(true);

    // Changing only an artifact path in the persisted graph changes the
    // existing plan approval binding end-to-end: the approval gate no longer
    // admits a decision for it, and execution refuses to start.
    const run = getRun(h.c, a.runId)!;
    const graph = getGraph(h.c, run.graphId as string)!;
    saveGraph(h.c, {
      ...graph,
      nodes: graph.nodes.map(node => node.id === "n2"
        ? { ...node, config: { ...node.config, artifacts: ["README.md", "src/evil.ts"] } }
        : node),
    });
    const admission = validatePlanApprovalAdmission(h.c, a.executionId);
    expect(admission.ok).toBe(false);
    expect(admission.ok ? "" : admission.code).toBe("decision_binding_invalid");
    approve(h.c, a.executionId);
    await startRun(h.c, a.runId, a.opts);
    const events = log.read(a.executionId);
    expect(events.some(e => e.event === "NODE_STARTED")).toBe(false);
    expect(getRun(h.c, a.runId)!.status).toBe("failed");
  });

  it("2. v3_scope_and_version_roundtrip", () => {
    const plan = v3Plan("roundtrip", STANDARD_NODES);
    expect(validateDAG(plan)).toEqual({ valid: true, errors: [] });
    const hash = computePlanHash(plan);
    // parser → canonical DAG
    const parsed = parsePlanAgentOutput(JSON.stringify(plan));
    expect(parsed.planVersion).toBe(3);
    expect(parsed.nodes[1]!.artifacts).toEqual(["README.md", "src/app.ts"]);
    // PlanGraph lift → persisted JSON → reconstruction → lowering → hash
    const graph = planGraphFromDAG(parsed, { project: "p" });
    expect(graph.planVersion).toBe(3);
    expect(graph.metadata.version).toBe(1); // edit counter, not the planner format
    expect(graph.nodes[1]!.config.artifacts).toEqual(["README.md", "src/app.ts"]);
    const persisted = JSON.parse(JSON.stringify(graph)) as typeof graph;
    const lowered = dagFromPlanGraph(persisted);
    expect(lowered.planVersion).toBe(3);
    expect(lowered.nodes[1]!.artifacts).toEqual(["README.md", "src/app.ts"]);
    expect(computePlanHash(lowered)).toBe(hash);
    const validated = validatePlanGraph(persisted);
    expect(validated.ok).toBe(true);
    // YAML persistence path
    const dir = mkdtempSync(join(tmpdir(), "aegis-pa8-yaml-"));
    roots.push(dir);
    const yaml = join(dir, "plan.yml");
    savePlanToYaml(plan, yaml);
    const loaded = loadPlanFromYaml(yaml);
    expect(loaded.planVersion).toBe(3);
    expect(loaded.nodes[1]!.artifacts).toEqual(["README.md", "src/app.ts"]);
    expect(computePlanHash(loaded)).toBe(hash);
    // Historical plans stay version-less through the same roundtrip.
    const legacy = { ...plan, nodes: plan.nodes.map(({ artifacts: _a, ...node }) => node) } as DAGPlan;
    delete (legacy as { planVersion?: number }).planVersion;
    const legacyLowered = dagFromPlanGraph(planGraphFromDAG(legacy, { project: "p" }));
    expect("planVersion" in legacyLowered).toBe(false);
    expect(computePlanHash(legacyLowered)).toBe(computePlanHash(legacy));
  });

  it("3. v3_invalid_or_missing_scope_fails_before_approval", async () => {
    const base = v3Plan("bad scope", STANDARD_NODES);
    const withScope = (artifacts: unknown): DAGPlan => ({
      ...base,
      nodes: [base.nodes[0]!, { ...base.nodes[1]!, artifacts: artifacts as string[] }],
    });
    const { artifacts: _drop, ...implementWithout } = base.nodes[1]!;
    const invalid: Array<[string, DAGPlan]> = [
      ["missing artifacts", { ...base, nodes: [base.nodes[0]!, implementWithout as DAGNode] }],
      ["empty artifacts", withScope([])],
      ["unsorted", withScope(["src/app.ts", "README.md"])],
      ["duplicate", withScope(["README.md", "README.md"])],
      ["absolute", withScope(["/etc/passwd"])],
      ["dot-dot", withScope(["../outside.ts"])],
      ["research declares artifacts", { ...base, nodes: [{ ...base.nodes[0]!, artifacts: ["a.md"] }, base.nodes[1]!] }],
      ["explicit v2 from the Plan Agent", { ...base, planVersion: 2, nodes: [base.nodes[0]!, implementWithout as DAGNode] }],
      ["absent version from the Plan Agent", (() => { const { planVersion: _v, ...rest } = base; return { ...rest, nodes: [base.nodes[0]!, implementWithout as DAGNode] } as DAGPlan; })()],
      ["unknown version", { ...base, planVersion: 4 }],
    ];
    for (const [label, plan] of invalid) {
      expect(() => parsePlanAgentOutput(JSON.stringify(plan)), label).toThrow();
    }
    // Through the governed runtime: rejected before graph, decision, or gate.
    const h = setup();
    const run = createRun(h.c, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true }, "bad scope");
    await startRun(h.c, run.id, options(h, withScope(["./src/app.ts"]), {}, [], { id: run.id }));
    const final = getRun(h.c, run.id)!;
    expect(final.status).toBe("failed");
    expect(final.graphId).toBeUndefined();
    expect(existsSync(join(h.c.decisionsDir, `${final.executionId}.json`))).toBe(false);
    const events = new AuditLog(h.c.auditLogPath).read(final.executionId as string);
    expect(events.some(e => e.event === "SCHEDULE_DECISION")).toBe(false);
    expect(String(events.find(e => e.event === "ABORTED")?.["reason"])).toMatch(/Plan output rejected/);
    // Unknown versions fail closed in graph validation too; malformed v3 never becomes v2.
    expect(validateDAG({ ...base, planVersion: 7 }).valid).toBe(false);
    expect(classifyPlanVersion(undefined)).toBe("legacy");
    expect(classifyPlanVersion(2)).toBe("legacy");
    expect(classifyPlanVersion(3)).toBe("v3");
    expect(classifyPlanVersion("3")).toBe("unknown");
    expect(validatePlanGraph({ ...planGraphFromDAG(base, { project: "p" }), planVersion: 9 }).ok).toBe(false);
    expect(PLAN_AGENT_SYSTEM).toMatch(/planVersion MUST be exactly 3/);
    expect(PLAN_AGENT_SYSTEM).toMatch(/Every implement node MUST declare artifacts/);
  });

  describe("AEG-008: implement nodes that may run in parallel must not declare the same file", () => {
    const research: NodeSpec = { id: "n1", name: "research", type: "research" };
    const conflict = /^Nodes n2 and n3 both declare artifact "src\/shared\.ts" and neither depends on the other/;

    it("refuses two unordered implement nodes that declare the same file, naming both nodes and the file", () => {
      const plan = v3Plan("conflict", [
        research,
        { id: "n2", name: "alpha", type: "implement", depends_on: ["n1"], artifacts: ["src/a.ts", "src/shared.ts"] },
        { id: "n3", name: "beta", type: "implement", depends_on: ["n1"], artifacts: ["src/b.ts", "src/shared.ts"] },
      ]);
      const result = validateDAG(plan);
      expect(result.valid).toBe(false);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toMatch(conflict);
      expect(() => parsePlanAgentOutput(JSON.stringify(plan))).toThrow(/both declare artifact "src\/shared\.ts"/);
    });

    it("accepts the same file when one node depends on the other directly", () => {
      const plan = v3Plan("ordered", [
        research,
        { id: "n2", name: "alpha", type: "implement", depends_on: ["n1"], artifacts: ["src/shared.ts"] },
        { id: "n3", name: "beta", type: "implement", depends_on: ["n2"], artifacts: ["src/shared.ts"] },
      ]);
      expect(validateDAG(plan)).toEqual({ valid: true, errors: [] });
    });

    it("accepts the same file when the order runs through another node", () => {
      const plan = v3Plan("ordered through a third node", [
        research,
        { id: "n2", name: "alpha", type: "implement", depends_on: ["n1"], artifacts: ["src/shared.ts"] },
        { id: "n4", name: "check", type: "research", depends_on: ["n2"] },
        { id: "n3", name: "beta", type: "implement", depends_on: ["n4"], artifacts: ["src/shared.ts"] },
      ]);
      expect(validateDAG(plan)).toEqual({ valid: true, errors: [] });
    });

    it("accepts unordered implement nodes that declare different files", () => {
      const plan = v3Plan("disjoint", [
        research,
        { id: "n2", name: "alpha", type: "implement", depends_on: ["n1"], artifacts: ["src/a.ts"] },
        { id: "n3", name: "beta", type: "implement", depends_on: ["n1"], artifacts: ["src/b.ts"] },
      ]);
      expect(validateDAG(plan)).toEqual({ valid: true, errors: [] });
    });

    it("reports every conflicting file of a pair, and a conflict with a common ancestor only", () => {
      const plan = v3Plan("two files", [
        { id: "n2", name: "alpha", type: "implement", artifacts: ["README.md", "src/shared.ts"] },
        { id: "n3", name: "beta", type: "implement", artifacts: ["README.md", "src/shared.ts"] },
      ]);
      expect(validateDAG(plan).errors).toEqual([
        expect.stringMatching(/^Nodes n2 and n3 both declare artifact "README\.md"/),
        expect.stringMatching(conflict),
      ]);
    });
  });
});

// ─── 4–9: capture, manifest, Judge input, digest, receipt ─────────────────────

describe("PA-8 capture lifecycle and artifact-bound review", () => {
  it("4. capture_precedes_node_completed", async () => {
    const h = setup();
    const observed: Array<{ manifest: boolean; snapshots: string[] }> = [];
    const original = AuditLog.prototype.append;
    vi.spyOn(AuditLog.prototype, "append").mockImplementation(function (this: AuditLog, event, executionId, fields) {
      if (event === "NODE_COMPLETED" && (fields as Record<string, unknown>)?.["node_id"] === "n2") {
        const dir = artifactsDir(h, executionId, "n2");
        observed.push({
          manifest: existsSync(join(dir, "manifest.json")),
          snapshots: existsSync(dir) ? readdirSync(dir).sort() : [],
        });
        expect((fields as Record<string, unknown>)["artifact_capture"]).toMatchObject({ status: "captured" });
      }
      return original.call(this, event, executionId, fields as Record<string, unknown>);
    });
    const result = await runV3(h, v3Plan("capture order", STANDARD_NODES));
    expect(observed).toEqual([{ manifest: true, snapshots: ["000000.snapshot", "000001.snapshot", "manifest.json"] }]);
    const completed = nodeEvent(result.events, "NODE_COMPLETED", "n2")!;
    expect(completed["artifact_capture"]).toMatchObject({
      kind: "declared_artifacts_snapshot",
      version: 1,
      status: "captured",
    });
    // Only v3 implement nodes capture.
    expect(nodeEvent(result.events, "NODE_COMPLETED", "n1")!["artifact_capture"]).toBeUndefined();
  });

  it("5. capture_uses_worker_bound_workspace", async () => {
    const h = setup();
    const plan = v3Plan("bound workspace", STANDARD_NODES);
    const gate = await planToGate(h, plan);
    // After binding: project config points elsewhere, process cwd differs,
    // and the "other" root contains different bytes at the same paths.
    const other = join(h.base, "other");
    mkdirSync(join(other, "src"), { recursive: true });
    writeFileSync(join(other, "README.md"), "other readme\n");
    writeFileSync(join(other, "src", "app.ts"), "other app\n");
    saveProjectConfig(h.c, { name: h.c.name, createdAt: new Date().toISOString(), workingDirectory: other });
    approve(h.c, gate.executionId);
    await startRun(h.c, gate.runId, gate.opts);
    const events = new AuditLog(h.c.auditLogPath).read(gate.executionId);
    const capture = nodeEvent(events, "NODE_COMPLETED", "n2")!["artifact_capture"] as { files: Array<{ path: string; sha256: string }> };
    expect(capture.files).toEqual([
      expect.objectContaining({ path: "README.md", sha256: sha256Hex(Buffer.from(README_V1)) }),
      expect.objectContaining({ path: "src/app.ts", sha256: sha256Hex(Buffer.from(APP_V1)) }),
    ]);
    expect(getRun(h.c, gate.runId)!.boundWorkspace).toBe(h.target);
  });

  it("6. manifest_is_canonical_complete_and_byte_bound", async () => {
    const h = setup();
    const result = await runV3(h, v3Plan("manifest", STANDARD_NODES));
    const dir = artifactsDir(h, result.executionId, "n2");
    const raw = readFileSync(join(dir, "manifest.json"), "utf8");
    const manifest = JSON.parse(raw);
    expect(manifest).toEqual({
      kind: "declared_artifacts_snapshot",
      version: 1,
      files: [
        { path: "README.md", status: "captured", sha256: sha256Hex(Buffer.from(README_V1)), bytes: Buffer.byteLength(README_V1) },
        { path: "src/app.ts", status: "captured", sha256: sha256Hex(Buffer.from(APP_V1)), bytes: Buffer.byteLength(APP_V1) },
      ],
    });
    // Canonical: exact canonicalJson text; digest = SHA256(UTF8(canonical)).
    expect(raw).toBe(canonicalJson(manifest));
    expect(raw).toBe(canonicalManifestJson(manifest));
    const digest = manifestDigest(manifest);
    expect(digest).toBe(sha256Hex(Buffer.from(raw, "utf8")));
    const capture = nodeEvent(result.events, "NODE_COMPLETED", "n2")!["artifact_capture"] as Record<string, unknown>;
    expect(capture["manifest_sha256"]).toBe(digest);
    // No timestamps, absolute paths, snapshot names, prose, or contents.
    expect(raw).not.toContain(h.base);
    expect(raw).not.toContain(".snapshot");
    expect(raw).not.toContain("export const");
    expect(Object.keys(manifest).sort()).toEqual(["files", "kind", "version"]);
    // Snapshot files are named by manifest index, never by source path, and hold exact bytes.
    expect(readFileSync(join(dir, "000000.snapshot"))).toEqual(Buffer.from(README_V1));
    expect(readFileSync(join(dir, "000001.snapshot"))).toEqual(Buffer.from(APP_V1));
    // A different byte changes the per-file digest and therefore the manifest digest.
    const changed = { ...manifest, files: [manifest.files[0], { ...manifest.files[1], sha256: sha256Hex(Buffer.from("x")) }] };
    expect(manifestDigest(changed)).not.toBe(digest);
  });

  it("7. judge_reviews_all_snapshot_bytes_and_report_as_claim", async () => {
    const h = setup();
    const result = await runV3(h, v3Plan("judge input", STANDARD_NODES));
    const call = result.judgeCalls.find(c => c.nodeId === "n2")!;
    const input = call.prompt.input;
    expect(input.review_mode).toBe("declared_artifacts_snapshot");
    expect(input.output_for_review).toBeUndefined();
    expect(input.verification_subject.kind).toBe("declared_artifacts_snapshot");
    expect(input.verification_subject.version).toBe(1);
    expect(input.verification_subject.manifest_sha256).toBe(
      (nodeEvent(result.events, "NODE_COMPLETED", "n2")!["artifact_capture"] as Record<string, unknown>)["manifest_sha256"],
    );
    // Every declared file's exact decoded bytes (CRLF, tabs, Unicode untouched).
    expect(input.verification_subject.artifacts).toEqual([
      { path: "README.md", content: README_V1 },
      { path: "src/app.ts", content: APP_V1 },
    ]);
    expect(input.verification_subject.manifest_entries.map((e: { path: string }) => e.path)).toEqual(["README.md", "src/app.ts"]);
    // LS-5: the worker's report is carried as a CLAIM, not evidence.
    expect(input.worker_report_claim).toEqual({ evidence_status: "CLAIM_NOT_EVIDENCE", text: WORK_REPORT });
    expect(input.authoritative_goal).toBe("judge input");
    expect(input.task_description).toContain("beta task");
    expect(input.role_contract).toEqual(AUDIT_JUDGE_ROLE_CONTRACT);
    expect(AUDIT_JUDGE_ROLE_CONTRACT.instructions).toMatch(/worker_report_claim is the worker's own description of its work: it is a CLAIM, not evidence/);
    expect(AUDIT_JUDGE_ROLE_CONTRACT.instructions).toMatch(/Claims about edits, commands, tests, or checks that were run are not evidence unless/);
    expect(AUDIT_JUDGE_ROLE_CONTRACT.instructions).toMatch(/Do not claim to have reviewed anything outside the supplied subject/);
    // The response-only node keeps its historical input shape.
    const n1 = result.judgeCalls.find(c => c.nodeId === "n1")!;
    expect(n1.prompt.input.output_for_review).toBe(WORK_REPORT);
    expect(n1.prompt.input.verification_subject).toBeUndefined();
    expect(nodeState(result.events, "n2").state).toBe("VERIFIED");
  });

  it("8. reviewer_digest_binds_subject_and_claim", async () => {
    const context = createBoundedContext({ role: "audit_judge", node_id: "n2" }, AUDIT_JUDGE_CONTEXT_MAX_BYTES);
    const base: ArtifactAuditJudgeInvocationInput = {
      kind: "audit_judge",
      review_mode: "declared_artifacts_snapshot",
      node_id: "n2",
      node_type: "implement",
      authoritative_goal: "goal",
      task_description: "task",
      verification_subject: {
        kind: "declared_artifacts_snapshot",
        version: 1,
        manifest_sha256: "a".repeat(64),
        manifest_entries: [{ path: "a.ts", status: "captured", sha256: "b".repeat(64), bytes: 1 }],
        artifacts: [{ path: "a.ts", content: "x" }],
      },
      worker_report_claim: { evidence_status: "CLAIM_NOT_EVIDENCE", text: "claim" },
      static_audit: { passed: true, checks_passed: [], checks_failed: [] },
      role_contract: AUDIT_JUDGE_ROLE_CONTRACT,
    };
    const digest = computeInvocationInputDigest(base, context);
    const subject = base.verification_subject;
    const variants: ArtifactAuditJudgeInvocationInput[] = [
      { ...base, verification_subject: { ...subject, kind: "other" as "declared_artifacts_snapshot" } },
      { ...base, verification_subject: { ...subject, manifest_sha256: "c".repeat(64) } },
      { ...base, verification_subject: { ...subject, manifest_entries: [{ ...subject.manifest_entries[0]!, bytes: 2 }] } },
      { ...base, verification_subject: { ...subject, artifacts: [{ path: "a.ts", content: "y" }] } },
      { ...base, worker_report_claim: { evidence_status: "CLAIM_NOT_EVIDENCE", text: "other claim" } },
      { ...base, authoritative_goal: "other goal" },
      { ...base, task_description: "other task" },
    ];
    for (const variant of variants) expect(computeInvocationInputDigest(variant, context)).not.toBe(digest);

    // End-to-end: the receipt persists the existing authority input digest.
    const h = setup();
    const result = await runV3(h, v3Plan("digest", STANDARD_NODES));
    const receipt = judgeEvent(result.events, "n2")!;
    const provenance = receipt["invocation_provenance"] as Record<string, string>;
    const reviewer = receipt["reviewer_provenance"] as Record<string, string>;
    expect(receipt["reviewer_input_digest"]).toMatch(/^[0-9a-f]{64}$/);
    expect(provenance["input_digest"]).toBe(receipt["reviewer_input_digest"]);
    expect(provenance["invocation_call_id"]).toBe(reviewerInvocationCallId({
      policy_decision_id: reviewer["policy_decision_id"]!,
      node_id: "n2",
      reviewer_call_id: reviewer["reviewer_call_id"]!,
    }, receipt["reviewer_input_digest"] as string));
  });

  it("9. receipt_matches_capture_scope_and_invocation", async () => {
    const h = setup();
    const result = await runV3(h, v3Plan("receipt", STANDARD_NODES));
    const receipt = judgeEvent(result.events, "n2")!;
    const completed = nodeEvent(result.events, "NODE_COMPLETED", "n2")!;
    const capture = completed["artifact_capture"] as { manifest_sha256: string; files: Array<{ path: string; sha256: string; bytes: number }> };
    expect(receipt.event).toBe("AUDIT_PASS");
    expect(receipt["verification_state"]).toBe("VERIFIED");
    expect(receipt["node_completed_seq"]).toBe(completed.seq);
    expect(receipt["verification_subject"]).toEqual({
      kind: "declared_artifacts_snapshot",
      version: 1,
      manifest_sha256: capture.manifest_sha256,
      response_sha256: completed["output_sha256"],
      files: capture.files.map(({ path, sha256, bytes }) => ({ path, sha256, bytes })),
    });
    // No artifact bodies in any audit event.
    expect(JSON.stringify(result.events)).not.toContain("export const answer");
    const scope = ["README.md", "src/app.ts"];
    expect(artifactReceiptProblem("n2", receipt, result.events, scope)).toBeNull();
    // Every broken link is refused.
    const subject = receipt["verification_subject"] as Record<string, any>;
    const mutate = (patch: Record<string, unknown>) => ({ ...receipt, ...patch });
    expect(artifactReceiptProblem("n2", receipt, result.events, ["README.md"])).toBe("artifact_subject_invalid");
    expect(artifactReceiptProblem("n2", receipt, result.events, null)).toBe("artifact_subject_invalid");
    expect(artifactReceiptProblem("n2", mutate({ verification_subject: { ...subject, manifest_sha256: "0".repeat(64) } }), result.events, scope)).toBe("artifact_subject_changed");
    expect(artifactReceiptProblem("n2", mutate({ verification_subject: { ...subject, response_sha256: "0".repeat(64) } }), result.events, scope)).toBe("artifact_subject_changed");
    expect(artifactReceiptProblem("n2", mutate({ node_completed_seq: 999_999 }), result.events, scope)).toBe("artifact_subject_absent");
    expect(artifactReceiptProblem("n2", mutate({ node_completed_seq: nodeEvent(result.events, "NODE_COMPLETED", "n1")!.seq }), result.events, scope)).toBe("artifact_subject_invalid");
    expect(artifactReceiptProblem("n2", mutate({ reviewer_input_digest: "0".repeat(64) }), result.events, scope)).toBe("artifact_subject_changed");
    expect(artifactReceiptProblem("n2", mutate({ verification_subject: undefined }), result.events, scope)).toBe("artifact_subject_absent");
    // An internally inconsistent receipt never projects VERIFIED.
    const forged = result.events.map(event => event === receipt
      ? { ...event, reviewer_input_digest: "0".repeat(64) }
      : event);
    expect(nodeState(forged, "n2")).toMatchObject({ state: "UNVERIFIED", reasonCode: "artifact_subject_changed" });
  });
});

// ─── 10–15: invariants, failures, bounds, encoding, legacy ────────────────────

function v3Events(extra: Array<Record<string, unknown>>): VerificationEvidence[] {
  let seq = 0;
  const base: Array<Record<string, unknown>> = [
    { event: "PLAN_CREATED", plan_version: 3, node_types: { n1: "research", n2: "implement" }, artifact_scope: { n2: ["a.ts"] } },
    ...extra,
  ];
  return base.map(event => ({ ...event, seq: ++seq })) as VerificationEvidence[];
}

const REQUIRED = ["static", "llm_judge", "consistency"];

describe("PA-8 verification invariants and failure evidence", () => {
  it("10. v3_response_only_pass_never_projects_verified", () => {
    const responsePass = { event: "AUDIT_PASS", node_id: "n2", audit_layer: "llm_judge", verification_state: "VERIFIED", reason_code: "verified_pass", required_layers: REQUIRED };
    const cases: Array<[string, VerificationEvidence[]]> = [
      ["response-only Judge PASS", v3Events([{ event: "NODE_COMPLETED", node_id: "n2" }, { event: "AUDIT_PASS", node_id: "n2", audit_layer: "static" }, responsePass])],
      ["static PASS alone", v3Events([{ event: "NODE_COMPLETED", node_id: "n2" }, { event: "AUDIT_PASS", node_id: "n2", audit_layer: "static" }])],
      ["consistency PASS alone", v3Events([{ event: "NODE_COMPLETED", node_id: "n2" }, { event: "AUDIT_PASS", node_id: "*", audit_layer: "consistency" }])],
      ["policy skip", v3Events([{ event: "AUDIT_SKIPPED", node_id: "n2", audit_layer: "llm_judge", verification_state: "SKIPPED", reason_code: "policy_layer2_not_required" }])],
      ["no evidence at all", v3Events([])],
    ];
    for (const [label, events] of cases) {
      const result = deriveNodeVerification({ nodeId: "n2", events });
      expect(result.state, label).toBe("UNVERIFIED");
      expect(result.reasonCode, label).toMatch(/^artifact_subject_/);
      expect(result.complete, label).toBe(false);
    }
    // The execution cannot look VERIFIED while a v3 implement node lacks a subject,
    // even when the node left no events and the caller supplies no node ids.
    const execution = deriveExecutionVerification({ events: v3Events([
      { event: "AUDIT_PASS", node_id: "n1", audit_layer: "llm_judge", verification_state: "VERIFIED", reason_code: "verified_pass", required_layers: REQUIRED },
    ]) });
    expect(execution.state).toBe("UNVERIFIED");
    expect(execution.nodeResults.map(r => r.nodeId)).toEqual(["n1", "n2"]);
    // An unknown planner format fails closed for every scope.
    const unknown = [{ event: "PLAN_CREATED", plan_version: 9, seq: 1 }, { ...responsePass, node_id: "n1", seq: 2 }] as VerificationEvidence[];
    expect(deriveNodeVerification({ nodeId: "n1", events: unknown }).state).toBe("UNVERIFIED");
  });

  it("11. capture_absent_or_unreadable_completes_but_is_unverified", async () => {
    // Absent: the worker never writes one declared file.
    const h = setup();
    const absent = await runV3(h, v3Plan("absent", STANDARD_NODES), {
      beta: (harness) => { writeFileSync(join(harness.target, "README.md"), README_V1); },
    });
    expect(absent.final.status).toBe("completed");
    expect(nodeEvent(absent.events, "NODE_FAILED", "n2")).toBeUndefined();
    const capture = nodeEvent(absent.events, "NODE_COMPLETED", "n2")!["artifact_capture"] as Record<string, any>;
    expect(capture).toMatchObject({ status: "failed", reason_code: "artifact_subject_absent", path: "src/app.ts" });
    expect(capture["files"]).toEqual([
      expect.objectContaining({ path: "README.md", status: "captured" }),
      { path: "src/app.ts", status: "absent", sha256: null, bytes: null },
    ]);
    expect(judgeEvent(absent.events, "n2")).toMatchObject({ event: "AUDIT_UNVERIFIED", reason_code: "artifact_subject_absent" });
    expect(absent.judgeCalls.map(c => c.nodeId)).toEqual(["n1"]);
    expect(nodeState(absent.events, "n2")).toMatchObject({ state: "UNVERIFIED", reasonCode: "artifact_subject_absent" });

    // Unreadable: permission denied on the declared file.
    if (process.getuid?.() === 0) return; // root ignores mode bits
    const h2 = setup();
    const unreadable = await runV3(h2, v3Plan("unreadable", STANDARD_NODES), {
      beta: (harness) => {
        writeFileSync(join(harness.target, "README.md"), README_V1);
        writeFileSync(join(harness.target, "src", "app.ts"), APP_V1);
        chmodSync(join(harness.target, "src", "app.ts"), 0o000);
      },
    });
    expect(unreadable.final.status).toBe("completed");
    expect(nodeEvent(unreadable.events, "NODE_COMPLETED", "n2")!["artifact_capture"]).toMatchObject({
      status: "failed",
      reason_code: "artifact_subject_unreadable",
    });
    expect(judgeEvent(unreadable.events, "n2")).toMatchObject({ event: "AUDIT_UNVERIFIED", reason_code: "artifact_subject_unreadable" });
    expect(unreadable.judgeCalls.some(c => c.nodeId === "n2")).toBe(false);
  });

  it("12. artifact_read_rejects_unsafe_paths_and_nonregular_files", async () => {
    for (const bad of [
      "", "/abs.ts", "C:/x.ts", "c:x", "//server/share/x", "\\\\server\\share", "a\\b.ts", "a\u0000b", "a\nb", "a\u007fb",
      "a//b", "./a", "a/./b", "../a", "a/../b", "a/", "a/b/",
    ]) {
      expect(artifactPathError(bad), JSON.stringify(bad)).not.toBeNull();
    }
    for (const good of ["a.ts", "src/app.ts", ".github/workflows/ci.yml", "dir with space/ü.md", "a..b/c"]) {
      expect(artifactPathError(good), good).toBeNull();
    }
    expect(artifactScopeErrors(["b", "a"]).join()).toMatch(/sorted/);
    expect(artifactScopeErrors(["a", "a"]).join()).toMatch(/duplicate/);
    expect(artifactScopeErrors(Array.from({ length: MAX_DECLARED_ARTIFACTS + 1 }, (_, i) => `f${String(i).padStart(3, "0")}`)).join()).toMatch(/at most/);
    // No Unicode normalization: NFC and NFD spellings are distinct paths.
    expect(artifactScopeErrors(["caf\u00e9", "cafe\u0301"].sort()).length).toBe(0);

    const root = realpathSync(mkdtempSync(join(tmpdir(), "aegis-pa8-reader-")));
    roots.push(root);
    const chain = inspectAnchorChain(root);
    const outside = join(root, "..", `pa8-outside-${process.pid}`);
    writeFileSync(join(root, "real.txt"), "ok\n");
    mkdirSync(join(root, "dir"));
    mkdirSync(join(root, "realdir"));
    writeFileSync(join(root, "realdir", "f.txt"), "ok\n");
    symlinkSync(join(root, "real.txt"), join(root, "leaf-link.txt"));
    symlinkSync(join(root, "realdir"), join(root, "dir-link"));
    execFileSync("mkfifo", [join(root, "pipe")]);
    const sockPath = join(root, "sock");
    const server: Server = createServer();
    await new Promise<void>(resolve => server.listen(sockPath, resolve));
    try {
      expect(readArtifactSource(chain, "real.txt", 100)).toEqual({ ok: true, bytes: Buffer.from("ok\n") });
      expect(readArtifactSource(chain, "leaf-link.txt", 100)).toMatchObject({ ok: false, status: "invalid" });
      expect(readArtifactSource(chain, "dir-link/f.txt", 100)).toMatchObject({ ok: false, status: "invalid" });
      expect(readArtifactSource(chain, "dir", 100)).toMatchObject({ ok: false, status: "invalid" });
      expect(readArtifactSource(chain, "pipe", 100)).toMatchObject({ ok: false, status: "invalid" });
      expect(readArtifactSource(chain, "sock", 100)).toMatchObject({ ok: false, status: "invalid" });
      expect(readArtifactSource(chain, "../x", 100)).toMatchObject({ ok: false, status: "invalid" });
      expect(readArtifactSource(chain, "missing.txt", 100)).toMatchObject({ ok: false, status: "absent" });
      expect(() => readBoundedRegularFile("/dev/null", 10)).toThrow(/not a regular file/);
      // An observed substitution between observation and open fails closed.
      writeFileSync(outside, "outside\n");
      const raced = readArtifactSource(chain, "real.txt", 100, {
        beforeOpen: (path) => { rmSync(path); symlinkSync(outside, path); },
      });
      expect(raced).toMatchObject({ ok: false, status: "changed" });
      writeFileSync(join(root, "grow.txt"), "a");
      const grown = readArtifactSource(chain, "grow.txt", 100, {
        afterRead: (path) => { writeFileSync(path, "abc"); },
      });
      expect(grown).toMatchObject({ ok: false, status: "changed" });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(outside, { force: true });
    }

    // End-to-end: a declared symlink is captured as invalid; the node completes.
    const h = setup();
    const result = await runV3(h, v3Plan("symlink", STANDARD_NODES), {
      beta: (harness) => {
        writeFileSync(join(harness.target, "README.md"), README_V1);
        writeFileSync(join(harness.base, "secret.txt"), "not in scope\n");
        symlinkSync(join(harness.base, "secret.txt"), join(harness.target, "src", "app.ts"));
      },
    });
    expect(result.final.status).toBe("completed");
    expect(judgeEvent(result.events, "n2")).toMatchObject({ event: "AUDIT_UNVERIFIED", reason_code: "artifact_subject_invalid" });
    expect(result.judgeCalls.some(c => c.nodeId === "n2")).toBe(false);
    expect(readdirSync(artifactsDir(h, result.executionId, "n2")).sort()).toEqual(["000000.snapshot", "manifest.json"]);
  });

  it("13. oversized_subject_or_metadata_is_unverified_without_truncation", async () => {
    // Raw subject over the aggregate allowance: refused at capture.
    const h = setup();
    const big = "x".repeat(AUDIT_JUDGE_CONTEXT_MAX_BYTES + 1);
    const oversized = await runV3(h, v3Plan("oversized", STANDARD_NODES), {
      beta: (harness) => {
        writeFileSync(join(harness.target, "README.md"), README_V1);
        writeFileSync(join(harness.target, "src", "app.ts"), big);
      },
    });
    expect(nodeEvent(oversized.events, "NODE_COMPLETED", "n2")!["artifact_capture"]).toMatchObject({
      status: "failed",
      reason_code: "artifact_subject_too_large",
    });
    expect(judgeEvent(oversized.events, "n2")).toMatchObject({ event: "AUDIT_UNVERIFIED", reason_code: "artifact_subject_too_large" });
    expect(oversized.judgeCalls.some(c => c.nodeId === "n2")).toBe(false);

    // Raw bytes fit, but the complete serialized payload (JSON escaping of
    // quotes, paths, manifest, claim, goal, task, contract) does not.
    const h2 = setup();
    const quotes = "\"".repeat(Math.floor(AUDIT_JUDGE_CONTEXT_MAX_BYTES * 0.6));
    const escaped = await runV3(h2, v3Plan("escaped", STANDARD_NODES), {
      beta: (harness) => {
        writeFileSync(join(harness.target, "README.md"), README_V1);
        writeFileSync(join(harness.target, "src", "app.ts"), quotes);
      },
    });
    const capture = nodeEvent(escaped.events, "NODE_COMPLETED", "n2")!["artifact_capture"] as Record<string, unknown>;
    expect(capture["status"]).toBe("captured");
    expect(judgeEvent(escaped.events, "n2")).toMatchObject({
      event: "AUDIT_UNVERIFIED",
      reason_code: "artifact_subject_too_large",
      artifact_failure_phase: "payload",
    });
    expect(escaped.judgeCalls.some(c => c.nodeId === "n2")).toBe(false);

    // Each read respects the remaining aggregate allowance.
    const root = realpathSync(mkdtempSync(join(tmpdir(), "aegis-pa8-allowance-")));
    roots.push(root);
    const outputs = join(root, "outputs");
    writeFileSync(join(root, "a.txt"), "12345");
    writeFileSync(join(root, "b.txt"), "67890");
    const evidence = captureDeclaredArtifacts({
      root: { root, identityBeforeInvocation: null },
      declared: ["a.txt", "b.txt"],
      outputsDir: outputs,
      executionId: "exec_pa8_allowance",
      nodeId: "n2",
      maxTotalBytes: 8,
    });
    expect(evidence.status).toBe("failed");
    expect(evidence.files.map(f => f.status)).toEqual(["captured", "too_large"]);
  });

  it("14. invalid_utf8_and_binary_controls_are_unverified", async () => {
    const rejected: Array<[string, Buffer]> = [
      ["invalid UTF-8", Buffer.from([0x61, 0xff, 0x62])],
      ["overlong", Buffer.from([0xc0, 0xaf])],
      ["lone surrogate", Buffer.from([0xed, 0xa0, 0x80])],
      ["NUL", Buffer.from("a\u0000b")],
      ["C0 control", Buffer.from("a\u0001b")],
      ["ESC", Buffer.from("a\u001bb")],
      ["DEL", Buffer.from("a\u007fb")],
    ];
    for (const [label, bytes] of rejected) expect(textPolicyProblem(bytes), label).not.toBeNull();
    for (const ok of ["tab\tlf\ncr\r\n", "é ✓ 𝄞", "\ufeffBOM kept", ""]) {
      expect(textPolicyProblem(Buffer.from(ok)), ok).toBeNull();
    }
    const h = setup();
    const result = await runV3(h, v3Plan("binary", STANDARD_NODES), {
      beta: (harness) => {
        writeFileSync(join(harness.target, "README.md"), README_V1);
        writeFileSync(join(harness.target, "src", "app.ts"), Buffer.from([0x00, 0x01, 0xff]));
      },
    });
    expect(nodeEvent(result.events, "NODE_COMPLETED", "n2")!["artifact_capture"]).toMatchObject({
      status: "failed",
      reason_code: "artifact_subject_unsupported_encoding",
      phase: "encoding",
    });
    expect(judgeEvent(result.events, "n2")).toMatchObject({ event: "AUDIT_UNVERIFIED", reason_code: "artifact_subject_unsupported_encoding" });
    expect(result.judgeCalls.some(c => c.nodeId === "n2")).toBe(false);
  });

  it("15. legacy_v2_and_subjectless_historical_receipts_remain_response_only", () => {
    const receipt = { event: "AUDIT_PASS", node_id: "n2", audit_layer: "llm_judge", verification_state: "VERIFIED", reason_code: "verified_pass", required_layers: REQUIRED };
    for (const plan of [
      { event: "PLAN_CREATED", node_types: { n2: "implement" } },
      { event: "PLAN_CREATED", plan_version: 2, node_types: { n2: "implement" } },
      { event: "PLAN_CREATED" },
    ]) {
      const events = [plan, { event: "NODE_COMPLETED", node_id: "n2" }, receipt].map((e, i) => ({ ...e, seq: i + 1 })) as VerificationEvidence[];
      expect(deriveNodeVerification({ nodeId: "n2", events })).toMatchObject({ state: "VERIFIED", reasonCode: "verified_pass" });
    }
    // Historical logs with no plan evidence at all are unchanged too.
    expect(deriveNodeVerification({ nodeId: "n2", events: [{ event: "NODE_COMPLETED", node_id: "n2", seq: 1 }] }).state).toBe("UNKNOWN_LEGACY");
    // A known v3 implement node without a subject is NOT legacy.
    const v3 = deriveNodeVerification({ nodeId: "n2", events: v3Events([{ event: "NODE_COMPLETED", node_id: "n2" }]) });
    expect(v3.state).toBe("UNVERIFIED");
    expect(v3.state).not.toBe("UNKNOWN_LEGACY");
    // A v3 research node keeps response-only semantics.
    const research = deriveNodeVerification({ nodeId: "n1", events: v3Events([{ ...receipt, node_id: "n1" }]) });
    expect(research.state).toBe("VERIFIED");
  });
});

// ─── 16–18: X1 historical semantics ───────────────────────────────────────────

describe("PA-8 X1 historical captured subject", () => {
  const THREE_NODES = (third: NodeSpec): NodeSpec[] => [...STANDARD_NODES, third];

  it("16. workspace_mutation_after_capture_preserves_snapshot_verification", async () => {
    const h = setup();
    const result = await runV3(h, v3Plan("mutation after capture", THREE_NODES(
      { id: "n3", name: "gamma", type: "research", depends_on: ["n2"] },
    )), {
      ...defaultWorkers(),
      // Runs after n2's NODE_COMPLETED, before the review: mutates the workspace.
      gamma: (harness) => {
        writeFileSync(join(harness.target, "src", "app.ts"), "export const answer = 0; // changed later\n");
        rmSync(join(harness.target, "README.md"));
      },
    });
    const call = result.judgeCalls.find(c => c.nodeId === "n2")!;
    expect(call.prompt.input.verification_subject.artifacts).toEqual([
      { path: "README.md", content: README_V1 },
      { path: "src/app.ts", content: APP_V1 },
    ]);
    expect(judgeEvent(result.events, "n2")).toMatchObject({ event: "AUDIT_PASS", verification_state: "VERIFIED" });
    expect(nodeState(result.events, "n2").state).toBe("VERIFIED");
    // Surfaces keep stating historical captured-subject semantics.
    const view = projectGovernanceView(h.c, result.executionId);
    const subject = view.verificationSubject.nodes.find(n => n.nodeId === "n2")!;
    expect(subject.summary).toBe("Reviewed 2 declared files captured at node completion.");
    expect(subject.limitation).toBe(HISTORICAL_SUBJECT_LIMITATION);
    expect(subject.files.map(f => f.sha256)).toEqual([sha256Hex(Buffer.from(README_V1)), sha256Hex(Buffer.from(APP_V1))]);
  });

  it("17. snapshot_or_manifest_tamper_before_review_is_unverified", async () => {
    const tamper = async (label: string, act: (dir: string, nodeDir: string) => void): Promise<void> => {
      const h = setup();
      const result = await runV3(h, v3Plan(`tamper ${label}`, THREE_NODES(
        { id: "n3", name: "gamma", type: "research", depends_on: ["n2"] },
      )), {
        ...defaultWorkers(),
        gamma: (harness, runId) => {
          const executionId = getRun(harness.c, runId)!.executionId as string;
          act(artifactsDir(harness, executionId, "n2"), join(harness.c.outputsDir, executionId, "n2"));
        },
      });
      expect(judgeEvent(result.events, "n2"), label).toMatchObject({
        event: "AUDIT_UNVERIFIED",
        reason_code: "artifact_subject_changed",
      });
      expect(result.judgeCalls.some(c => c.nodeId === "n2"), label).toBe(false);
      expect(nodeState(result.events, "n2"), label).toMatchObject({ state: "UNVERIFIED", reasonCode: "artifact_subject_changed" });
      expect(result.events.some(e => e["node_id"] === "n2" && e["verification_state"] === "VERIFIED"), label).toBe(false);
    };
    await tamper("snapshot bytes", (dir) => writeFileSync(join(dir, "000001.snapshot"), "export const answer = 43;\r\n// unicode stays: café ✓\n"));
    await tamper("manifest", (dir) => {
      const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
      manifest.files[1].bytes += 1;
      writeFileSync(join(dir, "manifest.json"), canonicalJson(manifest));
    });
    await tamper("worker response", (_dir, nodeDir) => writeFileSync(join(nodeDir, "n2.txt"), "a different report that claims success"));
  });

  it("18. later_node_edit_does_not_redefine_earlier_subject", async () => {
    const h = setup();
    const APP_V2 = "export const answer = 43; // edited by a later node\n";
    const result = await runV3(h, v3Plan("later edit", THREE_NODES(
      { id: "n3", name: "gamma", type: "implement", depends_on: ["n2"], artifacts: ["src/app.ts"] },
    )), {
      ...defaultWorkers(),
      gamma: (harness) => { writeFileSync(join(harness.target, "src", "app.ts"), APP_V2); },
    });
    const n2 = result.judgeCalls.find(c => c.nodeId === "n2")!;
    const n3 = result.judgeCalls.find(c => c.nodeId === "n3")!;
    expect(n2.prompt.input.verification_subject.artifacts[1]).toEqual({ path: "src/app.ts", content: APP_V1 });
    expect(n3.prompt.input.verification_subject.artifacts).toEqual([{ path: "src/app.ts", content: APP_V2 }]);
    const r2 = judgeEvent(result.events, "n2")!["verification_subject"] as { files: Array<{ sha256: string }> };
    const r3 = judgeEvent(result.events, "n3")!["verification_subject"] as { files: Array<{ sha256: string }> };
    expect(r2.files[1]!.sha256).toBe(sha256Hex(Buffer.from(APP_V1)));
    expect(r3.files[0]!.sha256).toBe(sha256Hex(Buffer.from(APP_V2)));
    expect(nodeState(result.events, "n2").state).toBe("VERIFIED");
    expect(nodeState(result.events, "n3").state).toBe("VERIFIED");
    expect(readFileSync(join(artifactsDir(h, result.executionId, "n2"), "000001.snapshot"), "utf8")).toBe(APP_V1);
  });
});

// ─── 19–22: LS-1, acceptance, surfaces, recovery ──────────────────────────────

describe("PA-8 LS-1, acceptance, surfaces, and recovery", () => {
  it("19. ls1_static_skip_never_promotes_artifact_verified", async () => {
    const h = setup();
    const result = await runV3(h, v3Plan("static skip", STANDARD_NODES), {
      beta: (harness) => {
        writeFileSync(join(harness.target, "README.md"), README_V1);
        writeFileSync(join(harness.target, "src", "app.ts"), APP_V1);
        return "ok"; // lexical static false-negative: too short
      },
    });
    expect(judgeEvent(result.events, "n2")).toMatchObject({ event: "AUDIT_SKIPPED", reason_code: "precondition_failed_static" });
    expect(result.judgeCalls.some(c => c.nodeId === "n2")).toBe(false);
    const state = nodeState(result.events, "n2");
    expect(state.state).toBe("UNVERIFIED"); // A6: a static failure is unverified, not waived
    expect(state.reasonCode).toBe("precondition_failed_static");
    expect(state.state).not.toBe("VERIFIED");
    expect(deriveExecutionVerification({ events: result.events as readonly VerificationEvidence[] }).state).not.toBe("VERIFIED");
  });

  it("20. acceptance_snapshot_transitively_binds_artifact_receipt", async () => {
    const h = setup();
    const result = await runV3(h, v3Plan("acceptance", STANDARD_NODES));
    const log = new AuditLog(h.c.auditLogPath);
    const receipt = judgeEvent(result.events, "n2")!;
    const run = getRun(h.c, result.runId)!;
    const decision = JSON.parse(readFileSync(join(h.c.decisionsDir, `${result.executionId}.json`), "utf8")) as { planHash: string; decisionId: string };
    const { record } = recordAcceptance(log, {
      acceptance_id: "accept_pa8_transitive",
      target_execution: result.executionId,
      target_run_id: run.id,
      target_plan_hash: decision.planHash,
      target_decision_id: decision.decisionId,
      target_artifact: { node_id: "n2", artifact_kind: "output" },
      evaluation_kind: "diagnostic",
      evaluation_result: "acknowledged",
      recorded_at: new Date().toISOString(),
    });
    // The acceptance schema is unchanged: no manifest digest field anywhere.
    expect(JSON.stringify(record)).not.toContain("manifest");
    expect(record.target_snapshot.verification_state).toBe("VERIFIED");
    // The snapshot names an HMAC at or after the artifact receipt; the chain
    // therefore covers the receipt's verification_subject transitively.
    expect(record.target_snapshot.audit_seq).toBeGreaterThanOrEqual(receipt.seq);
    const target = log.read(result.executionId).find(e => e.seq === record.target_snapshot.audit_seq)!;
    expect(record.target_snapshot.prior_audit_hmac).toBe(target.hmac);
    expect(log.verify().valid).toBe(true);
    // Rewriting the receipt's subject breaks the chain the acceptance is bound to.
    const lines = readFileSync(h.c.auditLogPath, "utf8").split("\n");
    const index = lines.findIndex(line => line.includes(`"seq":${receipt.seq},`) || line.includes(`"seq":${receipt.seq}}`));
    expect(index).toBeGreaterThanOrEqual(0);
    const forged = JSON.parse(lines[index]!);
    forged.verification_subject.manifest_sha256 = "0".repeat(64);
    lines[index] = JSON.stringify(forged);
    writeFileSync(h.c.auditLogPath, lines.join("\n"));
    expect(new AuditLog(h.c.auditLogPath).verify().valid).toBe(false);
    expect(projectGovernanceView(h.c, result.executionId).auditIntegrity).toBe("failed");
  });

  it("21. cli_dashboard_show_declared_scope_and_historical_subject_limit", async () => {
    const h = setup();
    const gate = await planToGate(h, v3Plan("surfaces", STANDARD_NODES));
    // Before approval: the shared projection (CLI governance-status + dashboard) shows declared paths.
    const before = projectGovernanceView(h.c, gate.executionId);
    expect(before.state).toBe("waiting_for_approval");
    expect(before.plan.planVersion).toBe(3);
    expect(before.plan.nodes.find(n => n.id === "n2")!.declaredArtifacts).toEqual(["README.md", "src/app.ts"]);
    expect(before.plan.nodes.find(n => n.id === "n1")!.declaredArtifacts).toEqual([]);
    approve(h.c, gate.executionId);
    await startRun(h.c, gate.runId, gate.opts);
    const after = projectGovernanceView(h.c, gate.executionId);
    expect(after.verificationSubject.mode).toBe("declared_artifacts_snapshot");
    expect(after.verificationSubject.limitation).toBe(HISTORICAL_SUBJECT_LIMITATION);
    expect(after.verificationSubject.changeSetGuidance).toMatch(/git diff --cached/);
    expect(after.verificationSubject.changeSetGuidance).toMatch(/--untracked-files=all/);
    const n2 = after.verificationSubject.nodes.find(n => n.nodeId === "n2")!;
    expect(n2).toMatchObject({
      kind: "declared_artifacts_snapshot",
      declaredPaths: ["README.md", "src/app.ts"],
      captureStatus: "captured",
      verificationState: "VERIFIED",
      reasonCode: "verified_pass",
      summary: "Reviewed 2 declared files captured at node completion.",
    });
    expect(n2.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(n2.files.map(f => f.shortSha256)).toEqual([
      sha256Hex(Buffer.from(README_V1)).slice(0, 12),
      sha256Hex(Buffer.from(APP_V1)).slice(0, 12),
    ]);
    // Wording never over-claims.
    const text = JSON.stringify(after.verificationSubject).toLowerCase();
    for (const forbidden of ["repository verified", "all changes verified", "current files verified"]) {
      expect(text).not.toContain(forbidden);
    }
    const html = readFileSync(join(process.cwd(), "bin", "dashboard.html"), "utf8");
    expect(html).toContain("This verifies a historical captured subject. It does not establish current working-tree equality. Inspect the complete repository change set for changes outside the declared scope.");
    expect(html).toContain("declaredArtifacts");
    expect(html).toContain("verificationSubjectBlock");
    expect(html).toContain("git diff --cached");
    expect(html).toContain("--untracked-files=all");
    for (const forbidden of ["repository verified", "all changes verified", "current files verified"]) {
      expect(html.toLowerCase()).not.toContain(forbidden);
    }
    // A historical plan keeps response-only wording.
    expect(projectGovernanceView(h.c, "exec_never_seen").verificationSubject.mode).toBe("unknown");
  });

  it("22. missing_capture_on_recovery_never_recaptures_or_falls_back", async () => {
    const h = setup();
    // A v3 implement NODE_COMPLETED whose capture evidence is missing (as if
    // written without it): stored leftovers and the workspace file both
    // exist, but neither may be adopted, recaptured, or replaced by a
    // response-only review.
    const original = AuditLog.prototype.append;
    vi.spyOn(AuditLog.prototype, "append").mockImplementation(function (this: AuditLog, event, executionId, fields) {
      if (event === "NODE_COMPLETED" && (fields as Record<string, unknown>)?.["node_id"] === "n2") {
        const { artifact_capture: _dropped, ...rest } = fields as Record<string, unknown>;
        return original.call(this, event, executionId, rest);
      }
      return original.call(this, event, executionId, fields as Record<string, unknown>);
    });
    const result = await runV3(h, v3Plan("missing capture", STANDARD_NODES));
    vi.restoreAllMocks();
    const dir = artifactsDir(h, result.executionId, "n2");
    const leftovers = readdirSync(dir).sort();
    expect(nodeEvent(result.events, "NODE_COMPLETED", "n2")!["artifact_capture"]).toBeUndefined();
    expect(judgeEvent(result.events, "n2")).toMatchObject({
      event: "AUDIT_UNVERIFIED",
      reason_code: "artifact_subject_absent",
      artifact_failure_phase: "completion_evidence",
    });
    expect(result.judgeCalls.some(c => c.nodeId === "n2")).toBe(false);
    expect(nodeState(result.events, "n2")).toMatchObject({ state: "UNVERIFIED", reasonCode: "artifact_subject_absent" });
    // Admission is read-only: re-admitting never writes or recaptures.
    const again = admitArtifactSubject({
      outputsDir: h.c.outputsDir,
      executionId: result.executionId,
      nodeId: "n2",
      declared: ["README.md", "src/app.ts"],
      completed: nodeEvent(result.events, "NODE_COMPLETED", "n2"),
    });
    expect(again).toMatchObject({ ok: false, reasonCode: "artifact_subject_absent" });
    expect(readdirSync(dir).sort()).toEqual(leftovers);
    // A recovered run whose completed v3 node was never audited is UNVERIFIED, not legacy.
    const unaudited = result.events.filter(e => !(e["node_id"] === "n2" && e["audit_layer"] === "llm_judge"));
    expect(nodeState(unaudited, "n2")).toMatchObject({ state: "UNVERIFIED", reasonCode: "artifact_subject_absent" });
  });
});

describe("PA-8 CLI governance-status surface", () => {
  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: process.cwd(), stdio: "ignore" });
  }, 180000);

  it("21b. the compiled CLI prints declared scope and the historical subject limit", async () => {
    const h = setup();
    const result = await runV3(h, v3Plan("cli surface", STANDARD_NODES));
    const stdout = execFileSync("node", [join(process.cwd(), "bin", "aegis.js"), "governance-status", result.executionId, "--project", "pa8"], {
      env: { ...process.env, AEGIS_ROOT: join(h.base, "aegis"), AEGIS_HMAC_SECRET: HMAC, AEGIS_AWAIT_STDIN: "0" },
      encoding: "utf8",
    });
    const view = JSON.parse(stdout);
    expect(view.plan.nodes.find((n: { id: string }) => n.id === "n2").declaredArtifacts).toEqual(["README.md", "src/app.ts"]);
    expect(view.verificationSubject.mode).toBe("declared_artifacts_snapshot");
    expect(view.verificationSubject.nodes[0].summary).toBe("Reviewed 2 declared files captured at node completion.");
    expect(view.verificationSubject.limitation).toBe(HISTORICAL_SUBJECT_LIMITATION);
  });
});
