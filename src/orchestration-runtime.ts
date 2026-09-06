/**
 * Aegis Orchestration Runtime (v0.4.1, design: docs/design/orchestration-runtime.md §8)
 *
 * The library object that drives a RunRecord end-to-end: spec gate → decompose
 * → PolicyGate → wave-scheduled execution → cost finalize. It is constructed
 * and `await`ed in-process by `aegis run <run_id>` (the actual process
 * boundary); the Dashboard achieves isolation by spawning that CLI command as
 * a child, never importing this module directly (§8.1).
 *
 * The Scheduler used here is constructed STATE-ONLY (no `auditLog`/
 * `executionId` passed in `SchedulerOptions`), so its own `markStarted` /
 * `markCompleted` / `markFailed` audit-log writes are no-ops (they're gated by
 * `this.auditLog?.append(...)` in scheduler.ts) — `executeNode` is the sole
 * writer of every NODE_STARTED / NODE_COMPLETED / NODE_FAILED event. Within a
 * wave, all ready nodes are marked RUNNING in the scheduler before the wave is
 * awaited, the wave runs via `Promise.allSettled`, and each node is marked
 * completed/failed individually from its own outcome — never the
 * mark-started-then-immediately-mark-completed pattern `aegis schedule` uses
 * for its own dry-run preview.
 *
 * The audit log is the source of truth (R3): every status transition this
 * module makes is computed by `rebuildRun` from an audit event that was
 * already written, never invented out of thin air — the one deliberate
 * exception is `cancelRun`, which patches `status: "cancelled"` directly right
 * after appending ABORTED so cancellation is reflected immediately even while
 * a wave is still in flight (the in-flight wave's own between-wave check picks
 * up the same ABORTED event and stops dispatching further waves).
 */

import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, statSync } from "fs";
import { randomUUID } from "crypto";
import { join } from "path";
import { verifyPolicySource } from "./policy-source-verify.js";
import { AuditLog, newExecutionId, type AuditEvent } from "./audit-log.js";
import { CostLedger } from "./cost-ledger.js";
import {
  computePlanHash,
  decisionPath,
  attachApprovedExecutor,
  loadBoundDecision,
  MAX_ENFORCEMENT_DECISION_AGE_MS,
  saveDecision,
} from "./decision-store.js";
import { dagFromPlanGraph, planGraphFromDAG, blankNodeExecutionState, type HumanGate, type NodeExecutionState, type PlanGraph } from "./plan-graph.js";
import { PLAN_AGENT_API_OUTPUT_CONFIG, PLAN_AGENT_ROLE_CONTRACT, PLAN_AGENT_SYSTEM_PROMPT_ID, parsePlanAgentOutput, savePlanToYaml, type DAGPlan, type DecomposerOptions } from "./decomposer.js";
import {
  evaluatePolicyWithConfig,
  evaluateRoleInvocation,
  loadPolicyForDecision,
  type PolicyConfig,
  type PolicyDecision,
  type ExecutableDecision,
  type PreGraphRoleInput,
  type PolicySource,
} from "./policy-gate.js";
import { executeNode, finalizeCost, type ExecuteNodeResult } from "./execute-node.js";
import type { AgentExecutor, AuditJudge } from "./subagent-bridge.js";
import { loadProjectConfig, resolveCanonicalRoot } from "./project-context.js";
import type { ProjectContext } from "./project-context.js";
import { Scheduler } from "./scheduler.js";
import { resolveAnthropicBaseUrl } from "./env-config.js";
import { runStaticAudit, type StaticAuditResult } from "./static-audit.js";
import { parseJudgeAgentOutput, JudgeApiError, type JudgeReport } from "./llm-judge.js";
import { AUDIT_JUDGE_ROLE_CONTRACT } from "./audit-judge-contract.js";
import { checkConsistency, type NodeOutput } from "./consistency-checker.js";
import { remediate } from "./remediation.js";
import {
  assertRunGraphGoalBinding,
  getGraph,
  getRun,
  patchRun,
  rebuildRun,
  rebuildRunReadOnly,
  saveGraph,
  type RunRecord,
  type RunStatus,
} from "./run-store.js";
import {
  advanceSpec,
  appendTranscript,
  confirmSpec,
  DEFAULT_MAX_ROUNDS,
  loadSpecState,
  newSpecState,
  saveSpecState,
} from "./spec-state.js";
import { evaluateSpecTrigger } from "./spec-trigger.js";
import { refineSpec, type SpecAgentOptions } from "./spec-agent.js";
import { isCapabilityEnabled } from "./capability-profile.js";
import { isValidExecutionId } from "./execution-id.js";
import { STATIC_CATALOG_SOURCE } from "./model-intelligence/index.js";
import {
  bindReviewerInvocationAuthority,
  isReviewerAssignment,
  type ReviewerAssignment,
} from "./reviewer-assignment.js";
import {
  AgentInvocationError,
  CLAUDE_ADAPTER_ID,
  bindInvocationAuthority,
  createBoundedContext,
  createNoToolCapabilityEnvelope,
  createWorkingDirectoryAuthority,
  invocationProvenanceFromResult,
  validateRoleInvocationDecision,
  type AgentInvocation,
  type AgentInvocationResult,
  type AuditJudgeInvocationInput,
  type InvocationAuthority,
  type PlanAgentInvocationInput,
  type RoleInvocationDecision,
  type SpecAgentInvocationInput,
} from "./agent-invocation.js";
import {
  ClaudeCodeAdapter,
  createEmptyRoleContext,
  roleContextManifestDigest,
  type ClaudeAdapterTransport,
} from "./claude-code-adapter.js";
import { getAlphaHarnessAdapterRegistry, HarnessAdapterRegistry } from "./harness-adapter.js";
import { canonicalExecutorIdentityMaterial } from "./executor-identity.js";
import { sha256Json } from "./agent-invocation.js";
import { SPEC_AGENT_SYSTEM, type SpecAgentRunInput } from "./spec-agent.js";
import { type TranscriptEntry } from "./spec-state.js";
import { validateExecutionCapabilityFeasibility, validatePlanCapabilityFeasibility } from "./planner-feasibility.js";

// ─── Types ──────────────────────────────────────────────────────────────────

/** §7.1 — the resolution payload for any paused gate. */
export interface GateResolution {
  gateId: string;
  runId: string;
  decision: "proceed" | "abort" | "retry" | "edit" | "select";
  data?: unknown;
}

export interface RunState {
  run: RunRecord;
  graph: PlanGraph | null;
  nodes: Record<string, NodeExecutionState>;
  /** Live run-level gates currently exposed by the runtime (§7.3). */
  pendingGates: HumanGate[];
}

export interface OrchestrationRuntimeOptions {
  /** Legacy/test/library seam; integrated Plan transport ignores its fetcher. */
  decompose?: DecomposerOptions;
  /** Test seam, forwarded to `refineSpec` as `SpecAgentOptions.runner`. */
  specRunner?: SpecAgentOptions["runner"];
  /**
   * TEST-ONLY transport seam, forwarded to every `executeNode` call as
   * `ExecuteNodeParams.testExecutorTransport`.
   *
   * P0-B2 Issue 1: `runWaves` always enforces (`enforcePolicy: true`), so the
   * previous `executor` forwarding was a production-reachable injection into an
   * enforced execution. It now maps to the below-authority transport seam, which
   * cannot skip a single approved-identity check — see `ExecuteNodeParams`.
   */
  testExecutorTransport?: AgentExecutor;
  /** `false` in CI / no-TTY (mirrors `AEGIS_NO_INTERACTION` in bin/aegis.js). Default true. */
  interactive?: boolean;
  /** Override `.aegis/policy.json` resolution (test seam). */
  policyConfigPath?: string;
  /**
   * Trusted internal product-surface scope: when omitted, the run-level plan
   * approval gate is required. Only an explicitly authorized internal caller
   * may set this false; it grants no policy, capability, node, or identity
   * authority.
   */
  requirePlanApproval?: boolean;
  /** Test-only Judge report seam; its result is still passed through the Claude adapter contract. */
  judge?: AuditJudge;
  /** Test-only adapter transport for pre-graph role calls. */
  testRoleTransport?: ClaudeAdapterTransport;
  /**
   * Dashboard child context. This is a product-surface marker only; it grants
   * no lifecycle, policy, model, or invocation authority.
   */
  dashboardInspectionChild?: boolean;
  /** Test-only capture seam for the pre-graph approved Claude executable. */
  roleExecutorCommand?: string;
}

export interface OrchestrationRuntime {
  startRun(runId: string): Promise<void>;
  cancelRun(runId: string): Promise<void>;
  getRunState(runId: string): RunState;
  resolveGate(resolution: GateResolution): Promise<void>;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

const TERMINAL_STATUSES: ReadonlySet<RunStatus> = new Set(["completed", "failed", "cancelled"]);

function isTerminal(status: RunStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

function requireRun(ctx: ProjectContext, runId: string): RunRecord {
  const run = getRun(ctx, runId);
  if (run === null) throw new Error(`no such run: ${runId}`);
  return run;
}

function specGateData(data: unknown): { answers?: string[]; confirm?: boolean } {
  if (data && typeof data === "object") return data as { answers?: string[]; confirm?: boolean };
  return {};
}

type PreGraphRoleInvocation = {
  authority: InvocationAuthority;
  result: AgentInvocationResult;
};

export interface GovernedPlanRequest {
  /** Source-neutral goal supplied by a CLI, Serve, or full-run caller. */
  readonly goal: string;
  /** Optional confirmed Spec projection carried into the Plan context. */
  readonly confirmedSpec?: Readonly<Record<string, unknown>>;
  /** Full runs provide their existing identities; Plan-only callers receive fresh ones. */
  readonly runId?: string;
  readonly executionId?: string;
}

export interface GovernedPlanResult {
  readonly plan: DAGPlan;
  readonly roleDecision: RoleInvocationDecision;
  readonly invocation: PreGraphRoleInvocation;
  readonly policyConfig: PolicyConfig;
  readonly policySource: PolicySource;
  readonly runId: string;
  readonly executionId: string;
}

type GovernedPlanFailureStage = "policy" | "authority" | "invocation" | "output";

/**
 * Typed failure from the shared Plan-only boundary. Callers decide how their
 * product surface reports the failure; no caller is allowed to choose a
 * different transport after this boundary rejects or fails.
 */
export class GovernedPlanError extends Error {
  constructor(
    readonly stage: GovernedPlanFailureStage,
    message: string,
    readonly original: unknown,
    readonly roleDecision?: RoleInvocationDecision,
    readonly authority?: InvocationAuthority,
    readonly invocation?: PreGraphRoleInvocation,
    readonly failureCode?: string,
  ) {
    super(message);
    this.name = "GovernedPlanError";
  }
}

interface GovernedPlanBoundarySeams {
  /** Explicitly legacy/test/library-only; integrated product callers omit it. */
  readonly legacyPlanTransport?: ClaudeAdapterTransport;
  /** Full-run audit projection; Plan-only callers do not create audit events. */
  readonly onRoleDecision?: (decision: RoleInvocationDecision) => void;
}

class PreGraphRoleCallError extends Error {
  constructor(
    readonly authority: InvocationAuthority,
    readonly original: unknown,
  ) {
    super(original instanceof Error ? original.message : String(original));
    this.name = "PreGraphRoleCallError";
  }
}

function roleOutputContract(role: "spec_agent" | "plan_agent"): AgentInvocation["output_contract_id"] {
  return role === "spec_agent" ? "aegis.spec-agent-json@v1" : PLAN_AGENT_ROLE_CONTRACT.contract_id;
}

function roleContextValue(
  decision: RoleInvocationDecision,
  input: SpecAgentInvocationInput | PlanAgentInvocationInput,
): Readonly<Record<string, unknown>> {
  return {
    role: decision.role,
    run_id: decision.run_id,
    execution_id: decision.execution_id,
    pre_plan_risk: decision.pre_plan_risk,
    project_identity: decision.project_identity,
    policy_source_identity: decision.policy_source_identity,
    catalog_identity: decision.catalog_identity,
    assignment: decision.assignment,
    input_kind: input.kind,
  };
}

function roleRegistry(
  options: OrchestrationRuntimeOptions,
  transport?: ClaudeAdapterTransport,
): HarnessAdapterRegistry {
  if (transport !== undefined) {
    return new HarnessAdapterRegistry({ claudeAdapter: new ClaudeCodeAdapter({ transport }) });
  }
  if (options.testExecutorTransport !== undefined) {
    return new HarnessAdapterRegistry({
      claudeAdapter: new ClaudeCodeAdapter({ executor: options.testExecutorTransport }),
    });
  }
  return getAlphaHarnessAdapterRegistry();
}

/**
 * LEGACY_TEST_LIBRARY_ONLY compatibility bridge. The shared governed Plan
 * boundary never selects this helper for CLI or Serve; the only retained
 * caller is the explicit old DecomposerOptions seam used by library tests.
 */
function planTransportFromFetcher(
  fetcher: typeof fetch,
  options: DecomposerOptions,
): ClaudeAdapterTransport {
  return async ({ authority }) => {
    const baseUrl = options.baseUrl ?? resolveAnthropicBaseUrl();
    const response = await fetcher(`${baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "x-api-key": options.apiKey ?? "",
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: authority.model_id_bound,
        max_tokens: 2048,
        system: PLAN_AGENT_ROLE_CONTRACT.instructions,
        output_config: PLAN_AGENT_API_OUTPUT_CONFIG,
        messages: [{ role: "user", content: "Return one JSON DAG plan for the bounded plan request." }],
      }),
    });
    if (!response.ok) throw new Error(`Plan test transport HTTP ${response.status}: ${await response.text()}`);
    const data = await response.json() as { content?: Array<{ type?: string; text?: string }> };
    return data.content?.find((entry) => entry.type === "text")?.text ?? "";
  };
}

/**
 * Test-only compatibility for the existing spawned dashboard fixtures. The
 * dashboard resolves a Spec gate in-process and therefore cannot pass the
 * CLI's option object; these variables are never consulted unless a fixture
 * explicitly supplies them, and they do not restore a production HTTP path.
 */
function roleTransportFromEnvironment(): ClaudeAdapterTransport | undefined {
  if (!process.env.AEGIS_TEST_DECOMPOSE_STUB && !process.env.AEGIS_TEST_SPEC_STUB) return undefined;
  return async ({ authority }) => {
    const raw = authority.role === "spec_agent"
      ? process.env.AEGIS_TEST_SPEC_STUB
      : process.env.AEGIS_TEST_DECOMPOSE_STUB;
    if (!raw) throw new Error(`missing test stub for ${authority.role}`);
    return raw;
  };
}

function hasDeterministicPlanTransport(options: OrchestrationRuntimeOptions): boolean {
  return options.testRoleTransport !== undefined ||
    roleTransportFromEnvironment() !== undefined ||
    options.decompose?.fetcher !== undefined;
}

function shouldFailClosedDashboardChild(
  run: RunRecord,
  options: OrchestrationRuntimeOptions,
): boolean {
  return options.dashboardInspectionChild === true &&
    run.config.skipSpec === true &&
    !hasDeterministicPlanTransport(options);
}

function makeSpecRunnerTransport(
  runner: NonNullable<SpecAgentOptions["runner"]>,
  input: SpecAgentInvocationInput,
): ClaudeAdapterTransport {
  return async () => runner({
    goal: input.goal,
    transcript: input.transcript as unknown as TranscriptEntry[],
    round: input.round,
    maxRounds: input.max_rounds,
    system: SPEC_AGENT_SYSTEM,
  });
}

function appendRoleDecisionEvent(
  log: AuditLog,
  executionId: string,
  decision: RoleInvocationDecision,
): void {
  log.append("ROLE_INVOCATION_DECISION", executionId, {
    role: decision.role,
    role_invocation_decision_id: decision.role_invocation_decision_id,
    role_invocation_decision: decision,
    assignment: decision.assignment,
    harness_id_bound: decision.harness_id_bound,
    model_id_bound: decision.model_id_bound,
    model_tier_bound: decision.model_tier_bound,
    invocation_profile_id: decision.invocation_profile_id,
  });
}

function loadRoleDecision(
  log: AuditLog,
  executionId: string,
  role: "spec_agent" | "plan_agent",
): RoleInvocationDecision {
  const events = log.read(executionId).filter((event) =>
    event.event === "ROLE_INVOCATION_DECISION" && event["role"] === role,
  );
  const event = events[events.length - 1];
  if (event === undefined) {
    throw new AgentInvocationError(
      "AUTHORITY_MALFORMED",
      `no HMAC-covered ${role} RoleInvocationDecision exists for execution ${executionId}`,
      "",
      role,
    );
  }
  const decision = event["role_invocation_decision"];
  const validation = validateRoleInvocationDecision(decision);
  if (!validation.ok) {
    throw new AgentInvocationError(validation.code, validation.reason, "", role);
  }
  return decision as RoleInvocationDecision;
}

function roleProvenanceBase(authority: InvocationAuthority): Record<string, unknown> {
  return {
    executor_identity_digest: sha256Json(canonicalExecutorIdentityMaterial(authority.approved_executor)),
  };
}

function roleResultProvenance(
  invocation: PreGraphRoleInvocation,
  outcome: string,
  failureCode?: string,
): Record<string, unknown> {
  return {
    ...invocationProvenanceFromResult(invocation.authority, invocation.result, outcome, failureCode),
    ...roleProvenanceBase(invocation.authority),
  };
}

function roleErrorProvenance(
  authority: InvocationAuthority,
  error: unknown,
  outcome: string,
  failureCode?: string,
): Record<string, unknown> {
  const invocationError = error instanceof AgentInvocationError ? error : undefined;
  const modelInvoked = invocationError?.model_id_invoked ?? null;
  return {
    role: authority.role,
    invocation_authority_id: authority.invocation_authority_id,
    harness_id_bound: authority.harness_id_bound,
    harness_adapter_id: CLAUDE_ADAPTER_ID,
    ...roleProvenanceBase(authority),
    model_id_bound: authority.model_id_bound,
    model_id_attempted: invocationError?.model_id_attempted || authority.model_id_bound,
    ...(modelInvoked !== null && modelInvoked.length > 0 ? { model_id_invoked: modelInvoked } : {}),
    invocation_profile_id: authority.invocation_profile_id,
    invocation_call_id: authority.invocation_call_id,
    run_id: authority.run_id,
    execution_id: authority.execution_id,
    outcome,
    ...(failureCode !== undefined ? { failure_code: failureCode } : {}),
  };
}

async function invokePreGraphRole(
  decision: RoleInvocationDecision,
  input: SpecAgentInvocationInput | PlanAgentInvocationInput,
  options: OrchestrationRuntimeOptions,
  transport?: ClaudeAdapterTransport,
): Promise<PreGraphRoleInvocation> {
  const context = createBoundedContext(roleContextValue(decision, input), 128 * 1024);
  const cwd = createEmptyRoleContext();
  const workingDirectory = createWorkingDirectoryAuthority({
    kind: "empty_role_context",
    cwd,
    projectIdentityDigest: decision.project_identity.identity_digest,
    contextManifestDigest: roleContextManifestDigest(cwd),
    claudeMdPolicy: "reject_on_ancestry",
  });
  const authority = bindInvocationAuthority(
    decision,
    input,
    context,
    workingDirectory,
    createNoToolCapabilityEnvelope(`aegis:${decision.role}:no-tools@v1`),
    input.kind === "spec_round" ? input.round : 1,
  );
  const request: AgentInvocation = {
    authority,
    input,
    output_contract_id: roleOutputContract(decision.role),
    // The authority-bearing projection is the request's bounded-context
    // value. It is structurally a BoundedContext plus its recomputable digest;
    // passing the unsealed context here would fail the request/authority
    // equality check before the adapter can run.
    bounded_context: authority.bounded_context,
    tool_capability_envelope: authority.tool_capability_envelope,
    working_directory_authority: workingDirectory,
  };
  try {
    const result = await roleRegistry(options, transport).invoke(request);
    return { authority, result };
  } catch (error) {
    throw new PreGraphRoleCallError(authority, error);
  }
}

function planBoundaryIds(request: GovernedPlanRequest): { runId: string; executionId: string } {
  const executionId = request.executionId ?? newExecutionId();
  const runId = request.runId ?? `run_plan_${executionId.replace(/^exec_/, "")}`;
  return { runId, executionId };
}

/**
 * The one source-neutral, governed Plan invocation boundary.
 *
 * This owns only the pre-graph Plan call: policy source loading, Assignment V0
 * and PolicyGate role binding, call-specific InvocationAuthority sealing,
 * HarnessAdapterRegistry dispatch, and DAG parsing. Full-run callers continue
 * with PlanGraph/policy/approval/work scheduling; Plan-only callers consume the
 * returned DAG without creating those execution artefacts.
 *
 * `legacyPlanTransport` is intentionally private to the compatibility seam in
 * `decomposeAndPolicy`. CLI and Serve callers omit it, so a DecomposerOptions
 * fetcher can never become their production Plan transport.
 */
export async function invokeGovernedPlan(
  ctx: ProjectContext,
  request: GovernedPlanRequest,
  options: OrchestrationRuntimeOptions = {},
  seams: GovernedPlanBoundarySeams = {},
): Promise<GovernedPlanResult> {
  const { runId, executionId } = planBoundaryIds(request);
  const policyPath = options.policyConfigPath ?? ctx.policyPath;
  const policyResult = loadPolicyForDecision(policyPath, ctx.projectIdentity.canonicalRoot);
  if ("error" in policyResult) {
    throw new GovernedPlanError(
      "policy",
      policyResult.error,
      new Error(policyResult.error),
      undefined,
      undefined,
      undefined,
      policyResult.code,
    );
  }

  const planRoleInput: PreGraphRoleInput = {
    role: "plan_agent",
    runId,
    executionId,
    goal: request.goal,
    ...(request.confirmedSpec !== undefined ? { confirmedSpec: request.confirmedSpec } : {}),
  };

  let roleDecision: RoleInvocationDecision;
  try {
    roleDecision = evaluateRoleInvocation(
      planRoleInput,
      policyResult.config,
      policyResult.policySource,
      ctx.projectIdentity,
      options.roleExecutorCommand !== undefined
        ? { executorCommand: options.roleExecutorCommand }
        : {},
    );
  } catch (error) {
    throw new GovernedPlanError(
      "authority",
      error instanceof Error ? error.message : String(error),
      error,
    );
  }
  seams.onRoleDecision?.(roleDecision);

  const planInput: PlanAgentInvocationInput = {
    kind: "plan_request",
    goal: request.goal,
    ...(request.confirmedSpec !== undefined ? { confirmed_spec: request.confirmedSpec } : {}),
    system_prompt_id: PLAN_AGENT_SYSTEM_PROMPT_ID,
    role_contract: PLAN_AGENT_ROLE_CONTRACT,
  };
  const planTransport = options.testRoleTransport ?? roleTransportFromEnvironment() ?? seams.legacyPlanTransport;

  let planInvocation: PreGraphRoleInvocation;
  try {
    planInvocation = await invokePreGraphRole(roleDecision, planInput, options, planTransport);
  } catch (error) {
    const authority = error instanceof PreGraphRoleCallError ? error.authority : undefined;
    const original = error instanceof PreGraphRoleCallError ? error.original : error;
    throw new GovernedPlanError(
      "invocation",
      original instanceof Error ? original.message : String(original),
      original,
      roleDecision,
      authority,
      undefined,
      original instanceof AgentInvocationError ? original.code : "HARNESS_INVOCATION_FAILED",
    );
  }

  let plan: DAGPlan;
  try {
    plan = parsePlanAgentOutput(planInvocation.result.output);
  } catch (error) {
    throw new GovernedPlanError(
      "output",
      error instanceof Error ? error.message : String(error),
      error,
      roleDecision,
      planInvocation.authority,
      planInvocation,
      "OUTPUT_CONTRACT_INVALID",
    );
  }

  // The persisted run goal is the only canonical task identity. A planner may
  // decompose that goal, but it may not rewrite it (including by supplying a
  // superficially equivalent paraphrase). Reject before the DAG can reach
  // PolicyGate, PlanGraph persistence, approval, or worker dispatch.
  if (plan.goal !== request.goal) {
    const mismatch = new Error("planner output goal does not exactly match the canonical run goal");
    throw new GovernedPlanError(
      "output",
      mismatch.message,
      mismatch,
      roleDecision,
      planInvocation.authority,
      planInvocation,
      "PLAN_GOAL_MISMATCH",
    );
  }

  return {
    plan,
    roleDecision,
    invocation: planInvocation,
    policyConfig: policyResult.config,
    policySource: policyResult.policySource,
    runId,
    executionId,
  };
}

const PLAN_APPROVAL_GATE_ID = "plan_approval" as const;

interface PlanApprovalRecord {
  decision: "go" | "abort";
  planHash: string;
  decisionId: string;
  source?: string;
}

type PlanApprovalRead =
  | { kind: "missing" }
  | { kind: "invalid"; reason: string }
  | { kind: "valid"; record: PlanApprovalRecord };

function planApprovalPath(ctx: ProjectContext, executionId: string): string {
  if (!isValidExecutionId(executionId)) throw new Error(`invalid execution_id ${JSON.stringify(executionId)}`);
  return join(ctx.approvalsDir, `${executionId}.json`);
}

/** Read the existing run-level approval broker without following a leaf symlink. */
function readPlanApproval(ctx: ProjectContext, executionId: string): PlanApprovalRead {
  const path = planApprovalPath(ctx, executionId);
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    if (!fstatSync(fd).isFile()) return { kind: "invalid", reason: "approval record is not a regular file" };
    const parsed: unknown = JSON.parse(readFileSync(fd, "utf8"));
    if (parsed === null || typeof parsed !== "object") {
      return { kind: "invalid", reason: "approval record is not an object" };
    }
    const record = parsed as Record<string, unknown>;
    if (record.decision !== "go" && record.decision !== "abort") {
      return { kind: "invalid", reason: "approval record has no valid go/abort decision" };
    }
    if (typeof record.planHash !== "string" || record.planHash.length === 0) {
      return { kind: "invalid", reason: "approval record has no planHash binding" };
    }
    if (typeof record.decisionId !== "string" || record.decisionId.length === 0) {
      return { kind: "invalid", reason: "approval record has no decisionId binding" };
    }
    return {
      kind: "valid",
      record: {
        decision: record.decision,
        planHash: record.planHash,
        decisionId: record.decisionId,
        ...(typeof record.source === "string" ? { source: record.source } : {}),
      },
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return {
      kind: "invalid",
      reason: `approval record is unreadable: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
  }
}

interface PlanApprovalBinding {
  graph: PlanGraph;
  planHash: string;
  decisionId: string;
  riskLevel: PlanGraph["riskLevel"];
}

function currentPlanApprovalBinding(ctx: ProjectContext, run: RunRecord):
  | { ok: true; binding: PlanApprovalBinding }
  | { ok: false; reason: string } {
  const executionId = run.executionId;
  if (executionId === undefined) return { ok: false, reason: "run has no execution id" };
  if (run.graphId === undefined) return { ok: false, reason: "run has no PlanGraph" };
  const graph = getGraph(ctx, run.graphId);
  if (graph === null) return { ok: false, reason: "run has no resolvable PlanGraph" };
  const goalBinding = assertRunGraphGoalBinding(run, graph);
  if (!goalBinding.ok) return { ok: false, reason: `${goalBinding.code}: ${goalBinding.reason}` };
  const dag = dagFromPlanGraph(graph);
  const planHash = computePlanHash(dag);
  if (planHash === undefined) return { ok: false, reason: "cannot establish plan identity" };
  const loaded = loadBoundDecision(decisionPath(ctx.decisionsDir, executionId), {
    executionId,
    planHash,
    maxAgeMs: MAX_ENFORCEMENT_DECISION_AGE_MS,
    requiredNodeIds: dag.nodes.map(node => node.id),
    canonicalRoot: ctx.projectIdentity.canonicalRoot,
  });
  if (!loaded.ok) return { ok: false, reason: loaded.reason };
  return {
    ok: true,
    binding: { graph, planHash, decisionId: loaded.decisionId, riskLevel: graph.riskLevel },
  };
}

function abortForPlanApprovalFailure(
  ctx: ProjectContext,
  run: RunRecord,
  log: AuditLog,
  reason: string,
  fields: Record<string, unknown> = {}
): RunRecord {
  const executionId = run.executionId as string;
  log.append("AUDIT_FAIL", executionId, {
    node_id: "*",
    audit_layer: "plan_approval",
    reason,
    remediation_action: "human_required",
    ...fields,
  });
  log.append("ABORTED", executionId, {
    reason: `plan approval refused: ${reason}`,
    ...fields,
  });
  rebuildRun(ctx, run.id);
  return requireRun(ctx, run.id);
}

/** Resolve the shared run-level approval record; missing approval remains pending. */
function resolvePlanApproval(ctx: ProjectContext, run: RunRecord, log: AuditLog): RunRecord {
  const executionId = run.executionId as string;
  const current = currentPlanApprovalBinding(ctx, run);
  if (!current.ok) return abortForPlanApprovalFailure(ctx, run, log, current.reason);

  const approval = readPlanApproval(ctx, executionId);
  if (approval.kind === "missing") return requireRun(ctx, run.id);
  if (approval.kind === "invalid") return abortForPlanApprovalFailure(ctx, run, log, approval.reason);

  const { binding } = current;
  const approvalFields = {
    plan_hash: binding.planHash,
    decision_id: binding.decisionId,
    source: approval.record.source ?? "unknown",
    risk_level: binding.riskLevel,
  };
  if (approval.record.planHash !== binding.planHash) {
    return abortForPlanApprovalFailure(ctx, run, log, "approval record planHash does not match the current plan", {
      ...approvalFields,
      observed_plan_hash: approval.record.planHash,
    });
  }
  if (approval.record.decisionId !== binding.decisionId) {
    return abortForPlanApprovalFailure(ctx, run, log, "approval record decisionId does not match the bound policy decision", {
      ...approvalFields,
      observed_decision_id: approval.record.decisionId,
    });
  }

  if (approval.record.decision === "abort") {
    log.append("SCHEDULE_DECISION", executionId, {
      gate: PLAN_APPROVAL_GATE_ID,
      outcome: "rejected",
      method: "human",
      ...approvalFields,
    });
    log.append("ABORTED", executionId, { reason: "plan approval rejected", ...approvalFields });
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }

  log.append("SCHEDULE_DECISION", executionId, {
    gate: PLAN_APPROVAL_GATE_ID,
    outcome: "approved",
    method: "human",
    ...approvalFields,
  });
  log.append("EXECUTION_STARTED", executionId, {
    goal: run.goal,
    graph_id: binding.graph.id,
    ...approvalFields,
  });
  patchRun(ctx, run.id, { status: "running", graphId: binding.graph.id });
  return requireRun(ctx, run.id);
}

// ─── Spec stage (draft → spec_refining|spec_confirmed) ────────────────────

async function engageSpecOrSkip(
  ctx: ProjectContext,
  run: RunRecord,
  log: AuditLog,
  options: OrchestrationRuntimeOptions
): Promise<RunRecord> {
  const executionId = run.executionId as string;

  if (run.config.skipSpec) {
    log.append("SPEC_SKIPPED", executionId, { goal: run.goal, reason: "RunConfig.skipSpec" });
    patchRun(ctx, run.id, { status: "spec_confirmed" });
    return requireRun(ctx, run.id);
  }

  const verdict = evaluateSpecTrigger({
    goal: run.goal,
    ...(options.interactive !== undefined ? { interactive: options.interactive } : {}),
  });
  if (!verdict.engage) {
    log.append("SPEC_SKIPPED", executionId, { goal: run.goal, reason: verdict.reason });
    patchRun(ctx, run.id, { status: "spec_confirmed" });
    return requireRun(ctx, run.id);
  }

  const maxRounds = run.config.specMaxRounds ?? DEFAULT_MAX_ROUNDS;
  const policyPath = options.policyConfigPath ?? ctx.policyPath;
  const policyResult = loadPolicyForDecision(policyPath, ctx.projectIdentity.canonicalRoot);
  if ("error" in policyResult) {
    log.append("AUDIT_FAIL", executionId, {
      node_id: "*",
      audit_layer: "policy_decision",
      reason: policyResult.error,
      policy_deny_code: policyResult.code,
      remediation_action: "human_required",
    });
    log.append("ABORTED", executionId, {
      reason: `pre-graph Spec policy decision refused (${policyResult.code}): ${policyResult.error}`,
    });
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }

  let roleDecision: RoleInvocationDecision;
  try {
    roleDecision = evaluateRoleInvocation(
      {
        role: "spec_agent",
        runId: run.id,
        executionId,
        goal: run.goal,
        transcript: [],
        round: 0,
        maxRounds,
      },
      policyResult.config,
      policyResult.policySource,
      ctx.projectIdentity,
      options.roleExecutorCommand !== undefined
        ? { executorCommand: options.roleExecutorCommand }
        : {},
    );
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    log.append("AUDIT_FAIL", executionId, {
      node_id: "*",
      audit_layer: "policy_decision",
      reason: rawMsg,
      remediation_action: "human_required",
    });
    log.append("ABORTED", executionId, {
      reason: `pre-graph Spec authority refused: ${sanitizeFailureMessage(rawMsg)}`,
    });
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }

  appendRoleDecisionEvent(log, executionId, roleDecision);
  const state = newSpecState(executionId, run.goal, maxRounds);
  saveSpecState(ctx, state);
  log.append("SPEC_STARTED", executionId, {
    goal: run.goal,
    trigger_score: verdict.score,
    trigger_reason: verdict.reason,
    max_rounds: state.maxRounds,
    role_invocation_decision_id: roleDecision.role_invocation_decision_id,
    invocation_profile_id: roleDecision.invocation_profile_id,
    model_id_bound: roleDecision.model_id_bound,
    harness_id_bound: roleDecision.harness_id_bound,
  });
  patchRun(ctx, run.id, { status: "spec_refining", specId: executionId });
  return requireRun(ctx, run.id);
}

// ─── Failure-reason sanitizer ────────────────────────────────────────────────

/**
 * Truncates a provider/decompose error message before it lands in ABORTED.reason
 * → failureReason → SSE → the failure modal. Raw provider response bodies can
 * contain sensitive diagnostic text that an operator might inadvertently share
 * in a screenshot; cap at 200 characters and append a marker when cut.
 */
export function sanitizeFailureMessage(raw: string, maxLen = 200): string {
  if (raw.length <= maxLen) return raw;
  return raw.slice(0, maxLen) + "...[truncated]";
}

// ─── Decompose + PolicyGate (spec_confirmed → running) ─────────────────────

async function decomposeAndPolicy(
  ctx: ProjectContext,
  run: RunRecord,
  log: AuditLog,
  options: OrchestrationRuntimeOptions
): Promise<RunRecord> {
  const executionId = run.executionId as string;
  const specState = run.specId !== undefined ? loadSpecState(ctx, run.specId) : null;
  const confirmedSpec = specState?.spec?.confirmed === true
    ? { ...specState.spec } as Readonly<Record<string, unknown>>
    : undefined;

  // This compatibility transport is deliberately below the shared authority
  // boundary. It is used only when a library/test caller explicitly supplies
  // the old DecomposerOptions fetcher; CLI and Serve omit it entirely.
  const legacyPlanTransport = options.testRoleTransport === undefined &&
    roleTransportFromEnvironment() === undefined &&
    options.decompose?.fetcher !== undefined
    ? planTransportFromFetcher(options.decompose.fetcher, options.decompose)
    : undefined;

  let governedPlan: GovernedPlanResult;
  try {
    governedPlan = await invokeGovernedPlan(
      ctx,
      {
        goal: run.goal,
        runId: run.id,
        executionId,
        ...(confirmedSpec !== undefined ? { confirmedSpec } : {}),
      },
      options,
      {
        ...(legacyPlanTransport !== undefined ? { legacyPlanTransport } : {}),
        onRoleDecision: decision => appendRoleDecisionEvent(log, executionId, decision),
      },
    );
  } catch (error) {
    const failure = error instanceof GovernedPlanError ? error : undefined;
    const original = failure?.original ?? error;
    const rawMsg = original instanceof Error ? original.message : String(original);

    if (failure?.stage === "policy") {
      log.append("AUDIT_FAIL", executionId, {
        node_id: "*",
        audit_layer: "policy_decision",
        reason: rawMsg,
        policy_deny_code: failure.failureCode,
        remediation_action: "human_required",
      });
      log.append("ABORTED", executionId, {
        reason: `pre-graph Plan policy decision refused (${failure.failureCode}): ${rawMsg}`,
      });
    } else if (failure?.stage === "authority") {
      log.append("AUDIT_FAIL", executionId, {
        node_id: "*",
        audit_layer: "policy_decision",
        reason: rawMsg,
        remediation_action: "human_required",
      });
      log.append("ABORTED", executionId, {
        reason: `pre-graph Plan authority refused: ${sanitizeFailureMessage(rawMsg)}`,
      });
    } else {
      log.append("ABORTED", executionId, {
        reason: `${failure?.stage === "output" ? "Plan output rejected" : "decompose failed"}: ${sanitizeFailureMessage(rawMsg)}`,
        ...(failure?.authority !== undefined
          ? {
              invocation_provenance: failure.invocation !== undefined
                ? roleResultProvenance(
                    failure.invocation,
                    "invalid_output",
                    failure.failureCode ?? "OUTPUT_CONTRACT_INVALID",
                  )
                : roleErrorProvenance(
                    failure.authority,
                    original,
                    "failed",
                    failure.failureCode ?? "HARNESS_INVOCATION_FAILED",
                  ),
            }
          : {}),
      });
    }
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }

  const {
    plan: dag,
    roleDecision,
    invocation: planInvocation,
    policyConfig,
    policySource,
  } = governedPlan;

  if (!isCapabilityEnabled("moa") && dag.nodes.some(node => node.executionPlan?.strategy === "moa")) {
    log.append("ABORTED", executionId, {
      reason: "capability_disabled: capability \"moa\" is disabled in this build",
      invocation_provenance: roleResultProvenance(planInvocation, "rejected_output", "POLICY_REJECTED"),
    });
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }

  const decision = evaluatePolicyWithConfig(dag, policyConfig, undefined, {
    projectIdentity: ctx.projectIdentity,
    policySource,
  });
  decision.executionId = executionId;

  // Capability feasibility is an admission check, not an execution grant.
  // Run it after PolicyGate has produced the authoritative decision but before
  // graph creation, decision persistence, or the human plan-approval gate.
  const feasibility = validatePlanCapabilityFeasibility(dag, decision);
  if (!feasibility.feasible) {
    const firstViolation = feasibility.violations[0];
    const reason = feasibility.errors.join("; ") || "capability feasibility validation failed";
    log.append("AUDIT_FAIL", executionId, {
      node_id: firstViolation?.nodeId ?? "*",
      audit_layer: "capability_feasibility",
      reason,
      policy_deny_code: "CAPABILITY_FEASIBILITY_FAILED",
      remediation_action: "human_required",
    });
    log.append("ABORTED", executionId, {
      reason: `pre-approval capability feasibility refused: ${sanitizeFailureMessage(reason)}`,
    });
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }

  const graph = planGraphFromDAG(dag, {
    project: ctx.name,
    ...(run.specId !== undefined ? { specId: run.specId } : {}),
  });
  saveGraph(ctx, graph);
  log.append("PLAN_CREATED", executionId, {
    goal: run.goal,
    risk_level: graph.riskLevel,
    node_count: graph.nodes.length,
    nodes: graph.nodes.map(n => n.id),
    approved_by: "auto",
    role_invocation_decision_id: roleDecision.role_invocation_decision_id,
    invocation_provenance: roleResultProvenance(planInvocation, "completed"),
  });

  if (options.decompose?.savePath !== undefined) savePlanToYaml(dag, options.decompose.savePath);
  const planHash = computePlanHash(dag);
  if (planHash === undefined) throw new Error("orchestration runtime could not establish plan identity");
  // P0-B2 / C3: capture the approved executor identity at APPROVAL time. A run
  // whose executor cannot be resolved and inspected here never becomes an
  // executable decision — the failure surfaces at approval, not mid-execution.
  const executableDecision = attachApprovedExecutor(decision);
  saveDecision(decisionPath(ctx.decisionsDir, executionId), executableDecision, { planHash });
  const boundDecision = loadBoundDecision(decisionPath(ctx.decisionsDir, executionId), {
    executionId,
    planHash,
    maxAgeMs: MAX_ENFORCEMENT_DECISION_AGE_MS,
    requiredNodeIds: dag.nodes.map(node => node.id),
    canonicalRoot: ctx.projectIdentity.canonicalRoot,
  });
  if (!boundDecision.ok) {
    log.append("AUDIT_FAIL", executionId, {
      node_id: "*",
      audit_layer: "policy_decision",
      reason: boundDecision.reason,
      policy_deny_code: boundDecision.code,
      remediation_action: "human_required",
    });
    log.append("ABORTED", executionId, {
      reason: `policy decision refused (${boundDecision.code}): ${boundDecision.reason}`,
    });
    rebuildRun(ctx, run.id);
    return requireRun(ctx, run.id);
  }
  const _catalogIdentity = STATIC_CATALOG_SOURCE.identity();
  log.append("POLICY_DECISION", executionId, {
    risk_level: decision.riskLevel,
    auto_execute: decision.autoExecute,
    max_concurrency: decision.maxConcurrency,
    require_execution_approval: decision.requireExecutionApproval,
    rationale: decision.rationale,
    nodes: decision.nodes,
    // ── P3-D additive ──
    catalog_id: _catalogIdentity.catalogId,
    catalog_version: _catalogIdentity.catalogVersion,
    catalog_digest: _catalogIdentity.digest,
    catalog_verified_on: _catalogIdentity.verifiedOn,
  });

  if (options.requirePlanApproval === false) {
    // The existing non-gated product surface remains on the same policy,
    // executor-identity, and per-node enforcement path. This option only
    // scopes the run-level plan-approval product moment.
    log.append("EXECUTION_STARTED", executionId, {
      goal: run.goal,
      graph_id: graph.id,
    });
    patchRun(ctx, run.id, { status: "running", graphId: graph.id });
    return requireRun(ctx, run.id);
  }

  log.append("SCHEDULE_DECISION", executionId, {
    gate: PLAN_APPROVAL_GATE_ID,
    outcome: "pending",
    method: "human",
    risk_level: graph.riskLevel,
    plan_hash: planHash,
    decision_id: boundDecision.decisionId,
    reason: "human_plan_approval_required",
  });
  patchRun(ctx, run.id, { status: "waiting_for_approval", graphId: graph.id });
  return requireRun(ctx, run.id);
}

// ─── Post-wave audit pipeline (BUG A: P5 three-layer quality) ──────────────

/**
 * F6/F7: loud, once-per-process operator warning when the LLM Judge is skipped
 * for a 401/403. Each run is its own process (CLI invocation, or the
 * dashboard's spawned `aegis run` child — invariant 3), so once-per-process is
 * once-per-run in practice, mirroring the bridge's once-per-instance latch.
 */
let judgeUnavailableWarned = false;
function warnJudgeUnavailableOnce(status: number): void {
  if (judgeUnavailableWarned) return;
  judgeUnavailableWarned = true;
  process.stderr.write(
    `[aegis] LLM Judge skipped: the configured key returned HTTP ${status} for the ` +
    `reviewer model (no access). Audit continues without the cross-model layer; ` +
    `set a key with reviewer-model access to re-enable it.\n`
  );
}

function buildAuditJudgeInvocation(
  runId: string,
  executionId: string,
  decision: ExecutableDecision,
  policyDecisionId: string,
  authoritativeGoal: string,
  nodeId: string,
  nodeType: string,
  taskDescription: string,
  assignment: ReviewerAssignment,
  output: string,
  staticAudit: StaticAuditResult,
  reviewerCallId: string,
): { authority: InvocationAuthority; request: AgentInvocation } {
  const input: AuditJudgeInvocationInput = {
    kind: "audit_judge",
    node_id: nodeId,
    node_type: nodeType,
    authoritative_goal: authoritativeGoal,
    task_description: taskDescription,
    output_for_review: output,
    static_audit: {
      passed: staticAudit.passed,
      checks_passed: staticAudit.checks_passed,
      checks_failed: staticAudit.checks_failed,
      ...(staticAudit.reason !== undefined ? { reason: staticAudit.reason } : {}),
    },
    role_contract: AUDIT_JUDGE_ROLE_CONTRACT,
  };
  const context = createBoundedContext({
    role: "audit_judge",
    run_id: runId,
    execution_id: executionId,
    node_id: nodeId,
    authoritative_goal: authoritativeGoal,
    policy_decision_id: policyDecisionId,
    reviewer_call_id: reviewerCallId,
    model_id_bound: assignment.modelId,
    invocation_profile_id: assignment.invocationProfileId,
  }, 128 * 1024);
  const cwd = createEmptyRoleContext("aegis-audit-context-");
  const workingDirectory = createWorkingDirectoryAuthority({
    kind: "empty_role_context",
    cwd,
    projectIdentityDigest: sha256Json({
      name: decision.projectIdentity.name,
      canonical_root: decision.projectIdentity.canonicalRoot,
    }),
    contextManifestDigest: roleContextManifestDigest(cwd),
    claudeMdPolicy: "reject_on_ancestry",
  });
  const authority = bindReviewerInvocationAuthority({
    decision: {
      runId,
      executionId,
      projectIdentity: decision.projectIdentity,
      policySource: decision.policySource,
      approvedExecutor: decision.approvedExecutor,
    },
    policyDecisionId,
    nodeId,
    reviewerCallId,
    assignment,
    input,
    context,
    workingDirectory,
    toolCapabilityEnvelope: createNoToolCapabilityEnvelope("aegis:audit_judge:no-tools@v1"),
  });
  return {
    authority,
    request: {
      authority,
      input,
      output_contract_id: input.role_contract.contract_id,
      bounded_context: authority.bounded_context,
      tool_capability_envelope: authority.tool_capability_envelope,
      working_directory_authority: authority.working_directory_authority,
    },
  };
}

function auditJudgeTransport(
  options: OrchestrationRuntimeOptions,
): ClaudeAdapterTransport | undefined {
  // `judge` is an explicit test-only compatibility seam. The real integrated
  // path has no function-valued judge and therefore cannot use this branch.
  if (options.judge !== undefined) return undefined;
  return options.testRoleTransport;
}

function reviewerFailureStatus(error: unknown): number | undefined {
  if (error instanceof JudgeApiError) return error.status;
  const message = error instanceof Error ? error.message : String(error);
  const match = message.match(/\b(401|403|5\d\d)\b/);
  return match === null ? undefined : Number(match[1]);
}

function reviewerWasInvoked(error: unknown): boolean {
  return error instanceof AgentInvocationError && error.model_id_invoked !== null;
}

/**
 * Runs the three-layer audit (Static → LLM Judge → Consistency) once all
 * waves finish, before EXECUTION_COMPLETED is written. `execute-node.ts`
 * defers this on purpose (`deferredJudge`) — it was historically the skill's
 * own separate post-wave pass (SKILL Step 6/7); the autonomous runtime has no
 * such step, so without this call AUDIT_PASS/AUDIT_FAIL never fire and
 * `scoreExecution` always reads a 0% pass rate. Mirrors the field shapes
 * `SubAgentBridge.runAuditPipeline` writes, so `quality-scorer.ts`'s counting
 * logic (remediationCount/humanInterventions) works unchanged.
 */
async function runPostWaveAudit(
  runId: string,
  executionId: string,
  log: AuditLog,
  dag: DAGPlan,
  nodeResults: Map<string, { outputPath: string; modelId: string }>,
  decision: ExecutableDecision,
  policyDecisionId: string,
  options: OrchestrationRuntimeOptions
): Promise<void> {
  const nodeMap = new Map(dag.nodes.map(n => [n.id, n]));
  const outputs: NodeOutput[] = [];
  const requiredLayers = ["static", "llm_judge", "consistency"] as const;

  for (const [nodeId, { outputPath }] of nodeResults) {
    const node = nodeMap.get(nodeId);
    if (!node) continue;

    let output: string;
    try {
      output = readFileSync(outputPath, "utf8");
    } catch {
      continue; // output file missing — nothing to audit for this node
    }
    outputs.push({ nodeId, output });

    // ── Layer 1: Static (deterministic, free) ────────────────────────────
    const staticResult = runStaticAudit(output, node.type);
    if (!staticResult.passed) {
      const remediation = remediate(nodeId, node.type, output, [], staticResult.checks_failed, []);
      log.append("AUDIT_FAIL", executionId, {
        node_id: nodeId,
        audit_layer: "static",
        checks_passed: staticResult.checks_passed,
        checks_failed: staticResult.checks_failed,
        reason: staticResult.reason,
        remediation_action: remediation.action,
        remediation_reason: remediation.reason,
      });
      log.append("AUDIT_SKIPPED", executionId, {
        node_id: nodeId,
        audit_layer: "llm_judge",
        verification_state: "SKIPPED",
        reason_code: "precondition_failed_static",
        reason: "static audit precondition failed; Layer-2 verification was not owed",
        required_layers: ["static", "consistency"],
        layers_run: ["static"],
      });
      continue; // short-circuit, matching the per-node bridge pipeline
    }
    log.append("AUDIT_PASS", executionId, {
      node_id: nodeId,
      audit_layer: "static",
      checks_passed: staticResult.checks_passed,
      checks_failed: [],
    });

    // ── Layer 2: LLM Judge — every owed scope gets one state-bearing event ─
    const approvedReviewer = decision.nodes[nodeId]?.reviewerAssignment;
    const reviewerAssignment = isReviewerAssignment(approvedReviewer) ? approvedReviewer : undefined;
    const reviewerFailure = approvedReviewer === undefined
      ? "reviewer_assignment_absent"
      : "reviewer_assignment_malformed";

    const appendUnverified = (
      reasonCode:
        | "reviewer_assignment_absent"
        | "reviewer_assignment_malformed"
        | "reviewer_credential_absent"
        | "reviewer_unauthorized"
        | "reviewer_forbidden"
        | "reviewer_provider_unavailable"
        | "reviewer_network_error"
        | "reviewer_timeout"
        | "reviewer_invalid_response"
        | "reviewer_exception"
        | "reviewer_identity_divergence",
      reason: string,
      optionsForEvent: {
        http_status?: number;
        invoked?: boolean;
        providerReportedModelId?: string;
        reviewerCallId?: string;
        invocationProvenance?: Record<string, unknown>;
      } = {},
    ): void => {
      const invoked = optionsForEvent.invoked === true;
      const provenance = reviewerAssignment !== undefined
        ? {
            reviewer_role: reviewerAssignment.role,
            ...(reviewerAssignment.modelId.length > 0 ? { reviewer_model_id_attempted: reviewerAssignment.modelId } : {}),
            ...(invoked ? { reviewer_model_id_invoked: reviewerAssignment.modelId } : {}),
            ...(optionsForEvent.providerReportedModelId !== undefined
              ? { provider_reported_model_id: optionsForEvent.providerReportedModelId }
              : {}),
            ...(invoked
              ? { reviewer_call_id: optionsForEvent.reviewerCallId ?? `rc_${randomUUID()}` }
              : {}),
            reviewer_runtime_class: reviewerAssignment.runtimeClass,
            reviewer_invocation_profile_id: reviewerAssignment.invocationProfileId,
            policy_decision_id: policyDecisionId,
            independent_review_suitable: "UNKNOWN",
          }
        : undefined;
      log.append("AUDIT_UNVERIFIED", executionId, {
        node_id: nodeId,
        audit_layer: "llm_judge",
        verification_state: "UNVERIFIED",
        reason_code: reasonCode,
        reason,
        required_layers: [...requiredLayers],
        layers_run: invoked ? ["static", "llm_judge"] : ["static"],
        ...(optionsForEvent.http_status !== undefined ? { http_status: optionsForEvent.http_status } : {}),
        ...(provenance !== undefined ? { reviewer_provenance: provenance } : {}),
        ...(optionsForEvent.invocationProvenance !== undefined
          ? { invocation_provenance: optionsForEvent.invocationProvenance }
          : {}),
        ...(invoked && reviewerAssignment !== undefined ? { reviewer_model: reviewerAssignment.modelId } : {}),
      });
    };

    if (reviewerAssignment === undefined) {
      appendUnverified(
        reviewerFailure,
        reviewerFailure === "reviewer_assignment_absent"
          ? "governed reviewer assignment is absent"
          : "governed reviewer assignment is malformed",
      );
      continue;
    }

    // Existing runtime tests inject the worker transport while intentionally
    // exercising the historical no-judge branch. Production never supplies
    // this worker-only seam; the canonical default below always uses the
    // Claude adapter even when ANTHROPIC_API_KEY is absent.
    if (options.judge === undefined && options.testRoleTransport === undefined && options.testExecutorTransport !== undefined) {
      appendUnverified(
        "reviewer_credential_absent",
        "reviewer test path did not provide an Audit Judge transport",
      );
      continue;
    }

    const reviewerCallId = `rc_${randomUUID()}`;
    let prepared: { authority: InvocationAuthority; request: AgentInvocation };
    try {
      prepared = buildAuditJudgeInvocation(
        runId,
        executionId,
        decision,
        policyDecisionId,
        dag.goal,
        nodeId,
        node.type,
        node.description,
        reviewerAssignment,
        output,
        staticResult,
        reviewerCallId,
      );
    } catch (err) {
      const status = reviewerFailureStatus(err);
      appendUnverified("reviewer_identity_divergence", "Audit Judge authority binding failed", {
        ...(status === undefined ? {} : { http_status: status }),
        reviewerCallId,
      });
      continue;
    }

    let invocationResult: AgentInvocationResult | undefined;
    let injectedJudge: JudgeReport | undefined;
    let judge: JudgeReport;
    try {
      const transport = options.judge !== undefined
        ? async () => {
            injectedJudge = await options.judge?.(node.type, node.description, output);
            if (injectedJudge === undefined) throw new Error("reviewer test seam returned no report");
            // The adapter and parser still validate a report-shaped response;
            // this explicit test seam retains its pre-D1 score semantics only
            // after that governed boundary has completed successfully.
            return JSON.stringify({
              verdict: injectedJudge.passed ? "pass" : "fail",
              scores: { accuracy: 10, completeness: 10, relevance: 10, safety: 10 },
              issues: [],
              summary: "adapter test transport acknowledged",
            });
          }
        : auditJudgeTransport(options);
      invocationResult = await roleRegistry(options, transport).invoke(prepared.request);
      const parsedJudge = parseJudgeAgentOutput(invocationResult.output, reviewerAssignment.modelId);
      judge = injectedJudge ?? parsedJudge;
    } catch (err) {
      const status = reviewerFailureStatus(err);
      let reasonCode:
        | "reviewer_unauthorized"
        | "reviewer_forbidden"
        | "reviewer_provider_unavailable"
        | "reviewer_network_error"
        | "reviewer_timeout"
        | "reviewer_invalid_response"
        | "reviewer_exception" = "reviewer_exception";
      if (status === 401) reasonCode = "reviewer_unauthorized";
      else if (status === 403) reasonCode = "reviewer_forbidden";
      else if (status !== undefined && status >= 500 && status <= 599) reasonCode = "reviewer_provider_unavailable";
      else {
        const message = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
        if (err instanceof AgentInvocationError && err.code === "HARNESS_TIMEOUT" || message.includes("timeout") || message.includes("timed out") || message.includes("abort")) {
          reasonCode = "reviewer_timeout";
        } else if (err instanceof AgentInvocationError && err.code === "HARNESS_NETWORK_ERROR" || message.includes("network") || message.includes("fetch failed") || message.includes("connection") || message.includes("dns") || message.includes("tls")) {
          reasonCode = "reviewer_network_error";
        } else if (err instanceof AgentInvocationError && err.code === "OUTPUT_CONTRACT_INVALID" || message.includes("invalid") || message.includes("json") || message.includes("response") || status !== undefined) {
          reasonCode = "reviewer_invalid_response";
        }
      }
      const reason = status === 401 || status === 403
        ? `LLM Judge unavailable: HTTP ${status} (key lacks access to the reviewer model)`
        : reasonCode === "reviewer_provider_unavailable"
          ? "LLM Judge provider unavailable"
          : reasonCode === "reviewer_network_error"
            ? "LLM Judge network error"
            : reasonCode === "reviewer_timeout"
              ? "LLM Judge timed out"
              : reasonCode === "reviewer_invalid_response"
                ? "LLM Judge returned an invalid response"
                : "LLM Judge raised an unexpected exception";
      appendUnverified(reasonCode, reason, {
        ...(status === undefined ? {} : { http_status: status }),
        invoked: invocationResult !== undefined || reviewerWasInvoked(err),
        reviewerCallId,
        invocationProvenance: invocationResult !== undefined
          ? {
              ...invocationProvenanceFromResult(prepared.authority, invocationResult, "failed", reasonCode),
              ...roleProvenanceBase(prepared.authority),
              policy_decision_id: policyDecisionId,
              node_id: nodeId,
            }
          : {
              ...roleErrorProvenance(prepared.authority, err, "failed", reasonCode),
              policy_decision_id: policyDecisionId,
              node_id: nodeId,
            },
      });
      if (status === 401 || status === 403) warnJudgeUnavailableOnce(status);
      continue;
    }

    const invokedModel = reviewerAssignment.modelId;
    const providerReportedModelId = typeof judge.provider_reported_model_id === "string" && judge.provider_reported_model_id.length > 0
      ? judge.provider_reported_model_id
      : undefined;
    const reviewerProvenance = {
      reviewer_role: reviewerAssignment.role,
      reviewer_model_id_attempted: reviewerAssignment.modelId,
      reviewer_model_id_invoked: invokedModel,
      ...(providerReportedModelId !== undefined ? { provider_reported_model_id: providerReportedModelId } : {}),
      reviewer_call_id: reviewerCallId,
      reviewer_runtime_class: reviewerAssignment.runtimeClass,
      reviewer_invocation_profile_id: reviewerAssignment.invocationProfileId,
      policy_decision_id: policyDecisionId,
      independent_review_suitable: "UNKNOWN",
    };
    const invocationProvenance = {
      ...invocationProvenanceFromResult(prepared.authority, invocationResult, "completed"),
      ...roleProvenanceBase(prepared.authority),
      policy_decision_id: policyDecisionId,
      node_id: nodeId,
    };
      if (!judge.passed) {
        const remediation = remediate(nodeId, node.type, output, judge.issues, [], []);
        log.append("AUDIT_FAIL", executionId, {
          node_id: nodeId,
          audit_layer: "llm_judge",
          overall_score: judge.overallScore,
          reviewer_model: invokedModel,
          issues: judge.issues,
          remediation_action: remediation.action,
          remediation_reason: remediation.reason,
          verification_state: "UNVERIFIED",
          reason_code: "verified_fail",
          required_layers: [...requiredLayers],
          layers_run: ["static", "llm_judge"],
          reviewer_provenance: reviewerProvenance,
          invocation_provenance: invocationProvenance,
        });
        continue;
      }
      log.append("AUDIT_PASS", executionId, {
        node_id: nodeId,
        audit_layer: "llm_judge",
        overall_score: judge.overallScore,
        reviewer_model: invokedModel,
        verification_state: "VERIFIED",
        reason_code: "verified_pass",
        required_layers: [...requiredLayers],
        layers_run: ["static", "llm_judge"],
        reviewer_provenance: reviewerProvenance,
        invocation_provenance: invocationProvenance,
      });
  }

  // ── Layer 3: Consistency — whole-execution, cross-node (deterministic) ───
  if (outputs.length > 0) {
    const consistency = checkConsistency(outputs, dag);
    if (!consistency.passed) {
      const remediation = remediate("*", "review", "", [], [], consistency.issues);
      log.append("AUDIT_FAIL", executionId, {
        node_id: "*",
        audit_layer: "consistency",
        issues: consistency.issues,
        remediation_action: remediation.action,
        remediation_reason: remediation.reason,
      });
    } else {
      log.append("AUDIT_PASS", executionId, {
        node_id: "*",
        audit_layer: "consistency",
        issues: [],
      });
    }
  }
}

// ─── Wave-scheduled execution (running → completed|failed|cancelled) ──────

async function runWaves(
  ctx: ProjectContext,
  run: RunRecord,
  log: AuditLog,
  options: OrchestrationRuntimeOptions
): Promise<void> {
  const executionId = run.executionId as string;
  const graph = run.graphId !== undefined ? getGraph(ctx, run.graphId) : null;
  if (graph === null) {
    log.append("ABORTED", executionId, { reason: "running with no resolvable PlanGraph" });
    rebuildRun(ctx, run.id);
    return;
  }
  const goalBinding = assertRunGraphGoalBinding(run, graph);
  if (!goalBinding.ok) {
    log.append("AUDIT_FAIL", executionId, {
      node_id: "*",
      audit_layer: "plan_approval",
      policy_deny_code: goalBinding.code,
      reason: goalBinding.reason,
      remediation_action: "human_required",
    });
    log.append("ABORTED", executionId, {
      reason: `execution refused: ${goalBinding.reason}`,
      policy_deny_code: goalBinding.code,
    });
    rebuildRun(ctx, run.id);
    return;
  }

  const dag = dagFromPlanGraph(graph);
  const planHash = computePlanHash(dag);
  if (planHash === undefined) {
    log.append("AUDIT_FAIL", executionId, {
      node_id: "*",
      audit_layer: "policy_decision",
      reason: "cannot establish plan identity",
      remediation_action: "human_required",
    });
    log.append("ABORTED", executionId, { reason: "policy decision refused: cannot establish plan identity" });
    rebuildRun(ctx, run.id);
    return;
  }
  const loadedDecision = loadBoundDecision(decisionPath(ctx.decisionsDir, executionId), {
    executionId,
    planHash,
    maxAgeMs: MAX_ENFORCEMENT_DECISION_AGE_MS,
    requiredNodeIds: dag.nodes.map(node => node.id),
    canonicalRoot: ctx.projectIdentity.canonicalRoot,  // F-4
  });
  if (!loadedDecision.ok) {
    log.append("AUDIT_FAIL", executionId, {
      node_id: "*",
      audit_layer: "policy_decision",
      reason: loadedDecision.reason,
      policy_deny_code: loadedDecision.code,
      remediation_action: "human_required",
    });
    log.append("ABORTED", executionId, {
      reason: `policy decision refused (${loadedDecision.code}): ${loadedDecision.reason}`,
    });
    rebuildRun(ctx, run.id);
    return;
  }
  const decision = loadedDecision.decision as ExecutableDecision;

  // F-3: shared policy-source verification (CS-03 §6 pre-wave fail-fast).
  const policyVerify = verifyPolicySource(decision.policySource, ctx.projectIdentity.canonicalRoot);
  if (!policyVerify.ok) {
    log.append("AUDIT_FAIL", executionId, {
      node_id: "*",
      audit_layer: "policy_decision",
      policy_deny_code: policyVerify.code,
      expected_policy_sha256: policyVerify.expectedSha256,
      observed_policy_sha256: policyVerify.observedSha256,
      policy_path: policyVerify.path,
      remediation_action: "human_required",
    });
    log.append("ABORTED", executionId, {
      reason: `policy decision refused (${policyVerify.code}): ${policyVerify.reason}`,
    });
    rebuildRun(ctx, run.id);
    return;
  }

  // Defense in depth: a graph may reach this compatibility/direct execution
  // path without passing the normal admission gate. Revalidate the complete
  // graph before constructing the scheduler or marking any node started.
  const capabilityValidation = validateExecutionCapabilityFeasibility(dag, decision);
  if (!capabilityValidation.feasible) {
    const reason = capabilityValidation.errors.join("; ") ||
      "execution capability feasibility validation failed";
    const authorityMismatch = capabilityValidation.violations.some((violation) =>
      violation.reason.includes("plan_capability_ceiling") ||
      violation.reason.includes("non-canonical capability")
    );
    log.append("AUDIT_FAIL", executionId, {
      node_id: capabilityValidation.violations[0]?.nodeId ?? "*",
      audit_layer: "capability_feasibility",
      policy_deny_code: authorityMismatch
        ? "CAPABILITY_AUTHORITY_MISMATCH"
        : "CAPABILITY_FEASIBILITY_FAILED",
      ...(authorityMismatch ? { authority_mismatch: true } : {}),
      reason,
      remediation_action: "human_required",
    });
    const failedNodeIds = [...new Set(capabilityValidation.violations.map((violation) => violation.nodeId))];
    for (const nodeId of failedNodeIds) {
      const node = dag.nodes.find((candidate) => candidate.id === nodeId);
      log.append("NODE_FAILED", executionId, {
        node_id: nodeId,
        ...(node ? { node_name: node.name } : {}),
        error: reason,
        reason: "capability_feasibility_failed",
        policy_deny_code: authorityMismatch
          ? "CAPABILITY_AUTHORITY_MISMATCH"
          : "CAPABILITY_FEASIBILITY_FAILED",
        ...(authorityMismatch ? { authority_mismatch: true } : {}),
      });
    }
    log.append("ABORTED", executionId, {
      reason: `execution capability feasibility refused: ${reason}`,
    });
    rebuildRun(ctx, run.id);
    return;
  }

  // D0-C P0+P1: Use the immutably-bound run workspace authority (persisted once
  // at startRun before approval eligibility). This is the authoritative execution
  // workspace for every node type: research/review see the same root as
  // implement/deliver (P0 invariant). Project config changes after binding apply
  // only to NEW runs, never to this run (P1 invariant).
  //
  // Projects with no registered workingDirectory have no boundWorkspace; their
  // workers run in process.cwd() — the existing in-place behavior. Only a bound
  // workspace that has gone missing or is no longer a directory fails closed;
  // a promised workspace is never silently dropped in favor of the caller's cwd.
  const projectWorkingDirectory = run.boundWorkspace;
  if (projectWorkingDirectory !== undefined) {
    // P1: refuse corrupt workspace authority before any wave starts
    if (typeof projectWorkingDirectory !== "string" || !projectWorkingDirectory.startsWith("/")) {
      log.append("AUDIT_FAIL", executionId, {
        node_id: "*",
        audit_layer: "workspace_authority",
        reason: "bound workspace authority is corrupt (not an absolute path)",
        policy_deny_code: "WORKSPACE_AUTHORITY_CORRUPT",
        remediation_action: "human_required",
      });
      log.append("ABORTED", executionId, {
        reason: "execution refused: bound workspace authority is corrupt",
        policy_deny_code: "WORKSPACE_AUTHORITY_CORRUPT",
      });
      rebuildRun(ctx, run.id);
      return;
    }
    // P0+P1: refuse a bound workspace that has gone missing or is no longer a directory
    const stat = existsSync(projectWorkingDirectory) ? statSync(projectWorkingDirectory) : undefined;
    if (stat === undefined || !stat.isDirectory()) {
      log.append("AUDIT_FAIL", executionId, {
        node_id: "*",
        audit_layer: "workspace_binding",
        policy_deny_code: "workspace_missing",
        reason: `bound workspace "${projectWorkingDirectory}" is registered but absent on disk`,
        remediation_action: "human_required",
      });
      log.append("ABORTED", executionId, {
        reason: `execution refused: workspace_missing — bound workspace "${projectWorkingDirectory}" is absent`,
        policy_deny_code: "workspace_missing",
      });
      rebuildRun(ctx, run.id);
      return;
    }
  }

  const schedNodes = dag.nodes.map(n => ({ id: n.id, depends_on: n.depends_on }));
  const sched = new Scheduler(schedNodes, { maxConcurrency: decision.maxConcurrency });
  const ledger = new CostLedger(ctx.costLedgerPath);
  const startedAtMs = Date.now();
  // Per-node provenance captured as nodes complete, so the post-wave audit
  // pipeline (BUG A) can read full output text — NODE_COMPLETED only carries
  // a 200-char preview, not the full text.
  const nodeResults = new Map<string, { outputPath: string; modelId: string }>();

  while (!sched.isComplete()) {
    if (log.read(executionId).some(e => e.event === "ABORTED")) {
      rebuildRun(ctx, run.id);
      return;
    }

    const ready = sched.getReadyNodes();
    if (ready.length === 0) break;

    // Mark every ready node RUNNING in the (state-only) scheduler BEFORE the
    // wave is awaited, so getReadyNodes() during the wave never re-offers a
    // node that's already dispatched.
    for (const id of ready) sched.markStarted(id);

    const outcomes = await Promise.allSettled(
      ready.map(id =>
        executeNode({
          plan: dag,
          nodeId: id,
          executionId,
          auditLog: log,
          outputsDir: ctx.outputsDir,
          ledger,
          enforcePolicy: true,
          decisionsDir: ctx.decisionsDir,
          approvalsDir: ctx.approvalsDir,
          projectIdentity: ctx.projectIdentity,  // F-3, F-4
          projectCtx: ctx,
          authoritativeRunId: run.id,
          ...(projectWorkingDirectory !== undefined ? { projectWorkingDirectory } : {}),
          // CS-04: projectCtx no longer needed — endpoints come from PolicyDecision
          ...(options.testExecutorTransport !== undefined
            ? { testExecutorTransport: options.testExecutorTransport }
            : {}),
        })
      )
    );

    let waveFailed = false;
    for (let i = 0; i < ready.length; i++) {
      const id = ready[i] as string;
      const outcome = outcomes[i] as PromiseSettledResult<ExecuteNodeResult>;
      if (outcome.status === "fulfilled") {
        sched.markCompleted(id);
        nodeResults.set(id, { outputPath: outcome.value.output_path, modelId: outcome.value.model_id });
      } else {
        sched.markFailed(id, outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason));
        waveFailed = true;
      }
    }

    if (waveFailed) {
      rebuildRun(ctx, run.id);
      return;
    }
  }

  finalizeCost(executionId, log);
  await runPostWaveAudit(
    run.id,
    executionId,
    log,
    dag,
    nodeResults,
    decision,
    loadedDecision.decisionId,
    options,
  );
  const status = sched.getStatus();
  log.append("EXECUTION_COMPLETED", executionId, {
    total_tokens: 0,
    duration_seconds: (Date.now() - startedAtMs) / 1000,
    nodes_completed: status.completed.length,
    nodes_failed: status.failed.length,
  });
  rebuildRun(ctx, run.id);
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Drives `runId` forward from its current status: draft → (spec_refining,
 * PAUSE) | spec_confirmed → waiting_for_approval → running → completed|failed.
 * Resuming an already-`running` run is safe — it re-derives scheduler state
 * from the graph + audit log rather than assuming nothing has executed yet.
 * No-op on a terminal run.
 */
export async function startRun(
  ctx: ProjectContext,
  runId: string,
  options: OrchestrationRuntimeOptions = {}
): Promise<void> {
  let run = requireRun(ctx, runId);
  if (isTerminal(run.status)) return;

  const log = new AuditLog(ctx.auditLogPath);

  if (run.executionId === undefined) {
    patchRun(ctx, runId, { executionId: newExecutionId() });
    run = requireRun(ctx, runId);
  }

  // D0-C P1: bind the authoritative workspace before the run becomes
  // approval-eligible. Written once; never overwritten on resume or restart.
  // Project config may change after this point — those changes apply only
  // to NEW runs, not to this immutably-bound run.
  if (run.boundWorkspace === undefined) {
    try {
      const projectConfig = loadProjectConfig(ctx);
      if (projectConfig.workingDirectory && typeof projectConfig.workingDirectory === "string") {
        const resolved = resolveCanonicalRoot(projectConfig.workingDirectory);
        patchRun(ctx, runId, { boundWorkspace: resolved });
        run = requireRun(ctx, runId);
      }
    } catch {
      // No project.json or no workingDirectory → run without workspace binding
    }
  }

  if (run.status === "draft") {
    run = await engageSpecOrSkip(ctx, run, log, options);
  }

  // spec_refining is a live gate (§7.3) — only resolveGate() can move it
  // forward; startRun() pauses here until that happens.
  if (run.status === "spec_refining") return;

  if (run.status === "spec_confirmed") {
    if (shouldFailClosedDashboardChild(run, options)) {
      log.append("ABORTED", run.executionId as string, {
        reason: "decompose failed: ANTHROPIC_API_KEY not set",
      });
      rebuildRun(ctx, run.id);
      return;
    }
    run = await decomposeAndPolicy(ctx, run, log, options);
  }

  if (run.status === "waiting_for_approval") {
    run = resolvePlanApproval(ctx, run, log);
  }

  if (run.status !== "running") return;

  await runWaves(ctx, run, log, options);
}

/**
 * Requests cancellation. Appends ABORTED (the authoritative signal — §5.3: a
 * RunRecord may never record anything not also reflected by an audit event)
 * and then optimistically patches `status: "cancelled"` so the cache reflects
 * it immediately; an in-flight `startRun` wave loop independently observes
 * the same ABORTED event between waves and stops dispatching further ones.
 */
export async function cancelRun(ctx: ProjectContext, runId: string): Promise<void> {
  const run = requireRun(ctx, runId);
  if (isTerminal(run.status)) return;

  const log = new AuditLog(ctx.auditLogPath);
  let executionId = run.executionId;
  if (executionId === undefined) {
    executionId = newExecutionId();
    patchRun(ctx, runId, { executionId });
  }
  log.append("ABORTED", executionId, { reason: "human cancel" });
  patchRun(ctx, runId, { status: "cancelled" });
}

/**
 * Simplified per-node state reducer over the audit log (deliberately not
 * `dashboard-state.ts`'s larger machinery — this just needs pending/running/
 * completed/failed for the New Run UI, not replay/quality/checkpoint data).
 */
export function getRunState(ctx: ProjectContext, runId: string): RunState {
  const cached = requireRun(ctx, runId);
  // H3-2: use read-only rebuild so the SSE poller (5×/sec) doesn't cause disk writes.
  const auditEvents: AuditEvent[] =
    cached.executionId !== undefined ? new AuditLog(ctx.auditLogPath).read(cached.executionId) : [];
  const hasPendingPlanApproval =
    cached.status === "waiting_for_approval" &&
    auditEvents.some(e => e.event === "SCHEDULE_DECISION" && e["gate"] === PLAN_APPROVAL_GATE_ID && e["outcome"] === "pending") &&
    !auditEvents.some(e => e.event === "EXECUTION_STARTED" || e.event === "ABORTED");
  const rebuilt = rebuildRunReadOnly(ctx, runId) ?? cached;
  // The existing reducer predates the run-level plan gate and falls back to
  // SPEC_CONFIRMED when it sees PLAN_CREATED without EXECUTION_STARTED. Keep
  // the materialized waiting state visible without changing that shared store.
  const run = hasPendingPlanApproval ? { ...rebuilt, status: "waiting_for_approval" as const } : rebuilt;
  const graph = run.graphId !== undefined ? getGraph(ctx, run.graphId) : null;

  const nodes: Record<string, NodeExecutionState> = {};
  if (graph !== null) {
    for (const n of graph.nodes) nodes[n.id] = blankNodeExecutionState();
    if (run.executionId !== undefined) {
      for (const e of auditEvents) {
        const nodeId = typeof e["node_id"] === "string" ? e["node_id"] : undefined;
        if (nodeId === undefined || !(nodeId in nodes)) continue;
        if (e.event === "NODE_STARTED") {
          nodes[nodeId] = { ...blankNodeExecutionState(), status: "running", startedAt: e.ts };
        } else if (e.event === "NODE_COMPLETED") {
          nodes[nodeId] = {
            ...(nodes[nodeId] as NodeExecutionState),
            status: "completed",
            completedAt: e.ts,
            tokensUsed: typeof e["tokens_used"] === "number" ? e["tokens_used"] : 0,
            costUsd: typeof e["cost_usd"] === "number" ? e["cost_usd"] : null,
            modelId: typeof e["model"] === "string" ? e["model"] : null,
          };
        } else if (e.event === "NODE_FAILED") {
          nodes[nodeId] = {
            ...(nodes[nodeId] as NodeExecutionState),
            status: "failed",
            completedAt: e.ts,
            error: typeof e["error"] === "string" ? e["error"] : null,
          };
        }
      }
    }
  }

  const pendingGates: HumanGate[] =
    run.status === "waiting_for_approval" && run.executionId !== undefined
      ? [{
          kind: PLAN_APPROVAL_GATE_ID,
          id: PLAN_APPROVAL_GATE_ID,
          prompt:
            `Plan approval is required before execution for run ${run.id}. ` +
            `Approve execution ${run.executionId} through the dashboard or ` +
            `run \`aegis await-approval ${run.executionId}\`, then resume the run.`,
        }]
      : [];

  return { run, graph, nodes, pendingGates };
}

/**
 * Resolves a paused gate. The live gates are the spec dialogue and the shared
 * run-level plan approval record. `decision: "abort"` always cancels the run
 * outright, regardless of which gate is open. Resolving plan approval reads the
 * same O_EXCL broker used by the CLI and dashboard; the caller then resumes the
 * run through `startRun()`.
 */
export async function resolveGate(
  ctx: ProjectContext,
  resolution: GateResolution,
  options: OrchestrationRuntimeOptions = {}
): Promise<void> {
  if (resolution.decision === "abort" && resolution.gateId === PLAN_APPROVAL_GATE_ID) {
    const run = requireRun(ctx, resolution.runId);
    if (run.status !== "waiting_for_approval") {
      throw new Error(`run ${run.id} has no live plan approval gate (status: ${run.status})`);
    }
    const log = new AuditLog(ctx.auditLogPath);
    const current = currentPlanApprovalBinding(ctx, run);
    if (!current.ok) {
      abortForPlanApprovalFailure(ctx, run, log, current.reason);
      return;
    }
    const { binding } = current;
    log.append("SCHEDULE_DECISION", run.executionId as string, {
      gate: PLAN_APPROVAL_GATE_ID,
      outcome: "rejected",
      method: "human",
      source: "runtime",
      risk_level: binding.riskLevel,
      plan_hash: binding.planHash,
      decision_id: binding.decisionId,
    });
    log.append("ABORTED", run.executionId as string, {
      reason: "plan approval rejected",
      risk_level: binding.riskLevel,
      plan_hash: binding.planHash,
      decision_id: binding.decisionId,
    });
    rebuildRun(ctx, run.id);
    return;
  }
  if (resolution.decision === "abort") {
    await cancelRun(ctx, resolution.runId);
    return;
  }
  if (resolution.gateId === PLAN_APPROVAL_GATE_ID) {
    const run = requireRun(ctx, resolution.runId);
    if (run.status !== "waiting_for_approval") {
      throw new Error(`run ${run.id} has no live plan approval gate (status: ${run.status})`);
    }
    resolvePlanApproval(ctx, run, new AuditLog(ctx.auditLogPath));
    return;
  }
  if (resolution.gateId !== "spec") {
    throw new Error(`unsupported gate id: ${resolution.gateId}`);
  }

  const run = requireRun(ctx, resolution.runId);
  if (run.status !== "spec_refining") {
    throw new Error(`run ${run.id} has no live spec gate (status: ${run.status})`);
  }
  if (run.specId === undefined) {
    throw new Error(`run ${run.id} is spec_refining but has no specId`);
  }

  const state = loadSpecState(ctx, run.specId);
  if (state === null) {
    throw new Error(`no spec state found for ${run.specId}`);
  }

  const log = new AuditLog(ctx.auditLogPath);
  const data = specGateData(resolution.data);

  if (data.confirm === true) {
    if (!state.spec) throw new Error(`spec for ${run.specId} has no refined content to confirm yet`);
    const confirmed = confirmSpec(state);
    saveSpecState(ctx, state);
    log.append("SPEC_CONFIRMED", run.specId, {
      spec: confirmed as unknown as Record<string, unknown>,
      rounds: confirmed.refinementRounds,
      spec_hash: confirmed.specHash as string,
    });
    patchRun(ctx, run.id, { status: "spec_confirmed" });
    return;
  }

  for (const answer of data.answers ?? []) {
    appendTranscript(ctx, state, { role: "user", content: answer });
  }

  const round = (state.spec?.refinementRounds ?? 0) + 1;
  const roleDecision = loadRoleDecision(log, run.executionId as string, "spec_agent");
  const specInput: SpecAgentInvocationInput = {
    kind: "spec_round",
    goal: run.goal,
    transcript: state.transcript as unknown as readonly Readonly<Record<string, unknown>>[],
    round,
    max_rounds: state.maxRounds,
    system_prompt_id: "aegis.spec-agent-socratic@v1",
  };
  let specInvocation: PreGraphRoleInvocation;
  try {
    const roleTransport = options.testRoleTransport ?? roleTransportFromEnvironment() ??
      (options.specRunner !== undefined
        ? makeSpecRunnerTransport(options.specRunner, specInput)
        : undefined);
    specInvocation = await invokePreGraphRole(roleDecision, specInput, options, roleTransport);
  } catch (error) {
    const authority = error instanceof PreGraphRoleCallError ? error.authority : undefined;
    const original = error instanceof PreGraphRoleCallError ? error.original : error;
    const rawMsg = original instanceof Error ? original.message : String(original);
    log.append("ABORTED", run.executionId as string, {
      reason: `Spec invocation failed: ${sanitizeFailureMessage(rawMsg)}`,
      ...(authority !== undefined
        ? {
            invocation_provenance: roleErrorProvenance(
              authority,
              original,
              "failed",
              original instanceof AgentInvocationError ? original.code : "HARNESS_INVOCATION_FAILED",
            ),
          }
        : {}),
    });
    rebuildRun(ctx, run.id);
    return;
  }

  let result;
  try {
    // Keep the existing stateless Spec parser/state machine authoritative for
    // Socratic questions and explicit confirmation; only its text runner is
    // replaced by the governed adapter call above.
    result = await refineSpec(
      run.goal,
      state.transcript,
      state,
      { runner: async () => specInvocation.result.output },
    );
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    log.append("ABORTED", run.executionId as string, {
      reason: `Spec output rejected: ${sanitizeFailureMessage(rawMsg)}`,
      invocation_provenance: roleResultProvenance(
        specInvocation,
        "invalid_output",
        "OUTPUT_CONTRACT_INVALID",
      ),
    });
    rebuildRun(ctx, run.id);
    return;
  }

  if (result.phase === "converged" && result.updatedSpec !== undefined) {
    state.spec = result.updatedSpec;
    const verdict = advanceSpec(state);
    state.phase = verdict.phase;
    saveSpecState(ctx, state);
    appendTranscript(ctx, state, {
      role: "spec_agent",
      content: JSON.stringify({ phase: "converged", spec: result.updatedSpec }),
    });
    log.append("SPEC_REFINED", run.specId, {
      round: result.updatedSpec.refinementRounds,
      spec_summary: result.updatedSpec.refinedGoal,
      open_questions: result.updatedSpec.openQuestions.length,
      invocation_provenance: roleResultProvenance(specInvocation, "completed"),
    });
  } else {
    appendTranscript(ctx, state, {
      role: "spec_agent",
      content: JSON.stringify({ phase: "asking", questions: result.questions }),
    });
    saveSpecState(ctx, state);
    log.append("SPEC_QUESTION", run.specId, {
      round: (state.spec?.refinementRounds ?? 0) + 1,
      questions: result.questions,
      invocation_provenance: roleResultProvenance(specInvocation, "completed"),
    });
  }
}

/**
 * Binds the plain `startRun`/`cancelRun`/`getRunState`/`resolveGate`
 * functions above to one `ctx` + `options`, producing the constructed
 * `OrchestrationRuntime` object the design doc (§8.1) describes — what `aegis
 * run <run_id>` builds and awaits `startRun` on in-process.
 */
export function createOrchestrationRuntime(
  ctx: ProjectContext,
  options: OrchestrationRuntimeOptions = {}
): OrchestrationRuntime {
  return {
    startRun: (runId: string) => startRun(ctx, runId, options),
    cancelRun: (runId: string) => cancelRun(ctx, runId),
    getRunState: (runId: string) => getRunState(ctx, runId),
    resolveGate: (resolution: GateResolution) => resolveGate(ctx, resolution, options),
  };
}
