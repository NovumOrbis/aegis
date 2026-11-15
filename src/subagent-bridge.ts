/**
 * Aegis Sub-agent Bridge — P1
 *
 * Manages sub-agent execution: prepares output directories, spawns agents
 * via the `claude -p` CLI, collects output, and writes audit events.
 *
 * The executor function is injectable so tests can replace it without
 * spawning real Claude processes.
 */

import { StreamTranscriptCollector, resultFieldsWellTyped, type ParsedStreamTranscript, type ToolActivityObservation } from "./tool-activity.js";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { basename, join, resolve } from "path";
import { OutputScope, executionScopedOutputsDir } from "./output-paths.js";
import { assertValidExecutionId } from "./execution-id.js";
import { execFile, spawn } from "child_process";
import {
  ExecutorIdentityError,
  isForbiddenExecutionAuthorityEnvName,
  resolveApprovedEnv,
  verifyLocalExecutorIdentity,
  type ApprovedEnvBinding,
  type LocalExecutorIdentity,
} from "./executor-identity.js";
import { markTermination } from "./harness-invoke-options.js";
import { createHash, randomUUID } from "crypto";
import { promisify } from "util";
import { AuditLog } from "./audit-log.js";
import { runStaticAudit, type StaticAuditResult } from "./static-audit.js";
import { runAdversarialReview, JudgeApiError, type JudgeReport } from "./llm-judge.js";
import {
  checkConsistency,
  type ConsistencyResult,
  type NodeOutput,
} from "./consistency-checker.js";
import { remediate, type RemediationDecision } from "./remediation.js";
import { CostLedger } from "./cost-ledger.js";
import { loadAuthoritativeWorkerSource } from "./worker-authority-source.js";
import { scoreExecution, BADGE_THRESHOLDS, type QualityScore } from "./quality-scorer.js";
import { extractPattern, isPatternExtractionEligible } from "./pattern-extractor.js";
import { PatternStore, extractKeywords, type SaveResult, type SplitPattern } from "./pattern-store.js";
import { isLearningEligible } from "./verification-state.js";
import { scoreAlignment } from "./alignment-scorer.js";
import { adaptStrategy, applyAdaptedStrategy, type AdaptedStrategy } from "./strategy-adapter.js";
import { assertCapabilityEnabled, isCapabilityEnabled } from "./capability-profile.js";
import type { NodeType, DAGPlan, DAGNode } from "./decomposer.js";
import type { PolicyDecision, NodePolicy } from "./policy-gate.js";
import {
  CLAUDE_EXPLICIT_DENIAL_TOOLS,
  CLAUDE_READ_ONLY_BUILTIN_TOOLS,
  DELEGATION_SURFACE_TOOLS,
  GOVERNED_NODE_TYPES,
  isGovernedNodeType,
  staticToolsForNodeType,
} from "./node-capability-authority.js";
import { isReviewerAssignment, type GovernedReviewerAuthority } from "./reviewer-assignment.js";
import {
  effectiveNodePolicy,
  filterToolsByResolution,
  resolveNodePolicy,
  type NodePolicyResolution,
} from "./policy-decision-guard.js";
import { capabilityEnvelopeForNode, validateExecutionCapabilityFeasibility } from "./planner-feasibility.js";
import { resolveModel } from "./model-selection.js";
import {
  type NodeExecutionPlan,
  type SubTaskSpec,
  type SubAgentRole,
  type RoundHandoff,
  buildNodeExecutionPlan,
} from "./node-execution-plan.js";
import { verifyDisjointScopes } from "./scope-validator.js";
import { mergeOutputs, type SubAgentOutput, type CandidateScorer } from "./merge-agent.js";
import {
  CheckpointStore,
  type NodeCheckpoint,
  type CheckpointCompletedRound,
} from "./checkpoint-store.js";
import type { ProjectContext } from "./project-context.js";
import {
  CancellationAdmissionBlockedError,
  appendInvocationAdmission,
  appendInvocationSettlement,
  appendRunTerminal,
  ensureCoverageAnchor,
} from "./cancellation.js";

function supportsG2Audit(log: AuditLog | undefined): log is AuditLog {
  if (log === undefined) return false;
  const candidate = log as unknown as { appendGuarded?: unknown; read?: unknown };
  return typeof candidate.appendGuarded === "function" && typeof candidate.read === "function";
}

// ─── Types ──────────────────────────────────────────────────────────────────

export interface SubAgentSpec {
  nodeId: string;
  nodeName: string;
  nodeType: NodeType;
  /** Cold-start presentation built from the authoritative goal and node. */
  contextPrompt?: string;
  description: string;
  model?: string;
  /**
   * NEW (§15.5): which harness backs this sub-agent — "claude" | "codex" | "pi"
   * | "custom" | string. Default "claude" (today's path). Advisory like `model`;
   * NodePolicy.harness (PolicyGate) is the final authority. Only consulted when
   * an Omnigent backend is active.
   */
  harness?: string;
}

/**
 * Richer executor return value that carries token usage alongside text output.
 * Executors that cannot surface token counts may omit them; the bridge will
 * fall back to the character-count estimator (P3 — OBS-1).
 */
export interface ExecutorResult {
  output: string;
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  /** Concrete model id that actually ran (v4.7 — non-Claude executors report it). */
  model?: string | undefined;
  /**
   * F8: the worker CLI's own tool transcript, reduced to a ledger. Present only
   * when the invocation asked for one (`toolTranscript`). Record-and-display
   * only — nothing in the runtime reads it.
   */
  toolActivity?: ToolActivityObservation | undefined;
}

/** Estimate token count from character length: Math.ceil(chars / 4). */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

/** Which quality layer ran, in execution order (P5 — three-layer quality). */
export type AuditLayer = "static" | "llm_judge" | "consistency";

/** Full result of the post-node audit pipeline. */
export interface AuditPipelineResult {
  passed: boolean;
  /** The first layer that failed, if any. */
  failedLayer?: AuditLayer | undefined;
  /** Which layers actually executed (gated/short-circuited layers are absent). */
  layersRun: AuditLayer[];
  static: StaticAuditResult;
  judge?: JudgeReport | undefined;
  consistency?: ConsistencyResult | undefined;
  /** Remediation decision, present only when a layer failed. */
  remediation?: RemediationDecision | undefined;
}

export interface SubAgentResult {
  nodeId: string;
  output: string;
  durationMs: number;
  outputPath: string;
  auditPassed: boolean;
  auditFailures: string[];
  /** Prompt/input token count (0 when estimated). */
  inputTokens: number;
  /** Completion/output token count (equals tokensUsed when estimated). */
  outputTokens: number;
  /** Total tokens consumed (inputTokens + outputTokens). */
  tokensUsed: number;
  /** True when token counts came from the character-count estimator, not the executor. */
  tokensEstimated: boolean;
  /** Full three-layer audit breakdown for this node. */
  audit: AuditPipelineResult;
  /** Convenience alias for audit.remediation. */
  remediation?: RemediationDecision | undefined;
}

export interface ClaudeCliInvocationOptions {
  /** A machine-enforced JSON Schema for roles with structured output. */
  readonly jsonSchema?: Readonly<Record<string, unknown>>;
  /** Additional role instructions that preserve Claude Code's base system context. */
  readonly appendSystemPrompt?: string;
  /**
   * F8: ask the CLI for its stream-json transcript (`--output-format
   * stream-json --verbose`) so the harness can record the tool calls the CLI
   * reports. Worker invocations only. The final `result` line is assumed to
   * carry the same envelope fields as `--output-format json`; this is not
   * verified against the real CLI.
   */
  readonly toolTranscript?: boolean;
  /**
   * V1 Slice 2: JSON for `--mcp-config`, naming the one Aegis delegation MCP
   * server. `--strict-mcp-config` stays on, so it is the only server loaded.
   * The tool it exposes is granted separately, through the allowed-tools list.
   */
  readonly mcpConfig?: string;
  /**
   * `--tools ""`: remove every built-in tool, leaving only MCP tools. Used for a delegating parent that has no built-in
   * grant, so the model's tool set is the one Aegis delegation tool and nothing else (`--allowedTools` only pre-approves).
   */
  readonly noBuiltinTools?: boolean;
  /**
   * I-03: also name the built-in read-only tools (`CLAUDE_READ_ONLY_BUILTIN_TOOLS`) as explicit `--disallowedTools`
   * denials. Set for the no-tool roles (Spec, Plan, Audit Judge); never for a worker, whose Read grant is its own.
   */
  readonly denyReadOnlyBuiltins?: boolean;
  /** Upper bound on agent turns (`--max-turns`) for this call; absent leaves the CLI default. */
  readonly maxTurns?: number;
  /** V1 Slice 2: the host asks the call to stop (delegation timeout / cancellation). */
  readonly signal?: AbortSignal;
}

export type AgentExecutor = (
  prompt: string,
  allowedTools: string[],
  model: string,
  options?: ClaudeCliInvocationOptions,
) => Promise<string | ExecutorResult>;

/**
 * The semantic quality layer (P5 layer 2). Injectable so tests can substitute a
 * deterministic stub for the real cross-model LLM Judge.
 */
export type AuditJudge = (
  nodeType: NodeType,
  taskDescription: string,
  output: string
) => Promise<JudgeReport>;

export interface BridgeOptions {
  outputDir?: string;
  model?: string;
  executor?: AgentExecutor;
  auditLog?: AuditLog;
  /**
   * Semantic quality reviewer. When omitted, a real cross-model LLM Judge is
   * used iff ANTHROPIC_API_KEY is set; otherwise the LLM Judge layer is skipped.
   */
  judge?: AuditJudge;
  /**
   * Plan used by the consistency layer (P5 layer 3). When omitted, the
   * consistency layer is skipped — there are no cross-node relationships to
   * check.
   */
  plan?: DAGPlan;
  /**
   * Cost ledger for recording per-node token usage. When omitted, token counts
   * are still tracked on SubAgentResult but not persisted to a ledger.
   */
  ledger?: CostLedger;
  /**
   * Pattern store for the P4 learning loop. When provided alongside a `plan`,
   * completeExecution() distils and saves a reusable pattern from Gold-or-better
   * runs. When omitted, no learning occurs.
   */
  patternStore?: PatternStore;
  /**
   * PolicyGate decision for this execution. When present, execute() filters
   * TOOL_ALLOWLIST per node grants and resolves the model from the persisted
   * authority path. When omitted, the bridge remains usable for output-only
   * library tests but supplies no worker action tools.
   */
  decision?: PolicyDecision;
  /** Persisted run/PlanGraph source required for any governed worker dispatch. */
  authoritativeProjectContext?: ProjectContext;
  /** Persisted RunRecord identity required for any governed worker dispatch. */
  authoritativeRunId?: string;
  /**
   * Checkpoint store for v3.2.x budget-exhaustion checkpoint/resume (design §14).
   * When omitted, a default store rooted at `.aegis/checkpoints` is used.
   */
  checkpointStore?: CheckpointStore;
  /**
   * Optional Omnigent backend (design §15). When set and `executorMode` permits,
   * sub-agents dispatch through this executor instead of `claudeCliExecutor`.
   * It satisfies the identical AgentExecutor signature, so nothing above the
   * executor seam changes.
   */
  omnigentExecutor?: AgentExecutor;
  /**
   * Which executor backend to prefer (§15.7/§15.9). Default "auto":
   *   "claude"   → always claudeCliExecutor (Omnigent ignored even if present)
   *   "omnigent" → use the Omnigent backend (when one is configured)
   *   "auto"     → use Omnigent when configured, else claudeCliExecutor
   */
  executorMode?: "claude" | "omnigent" | "auto";
}

/** Outcome of resuming a checkpointed node (§14). */
export interface ResumeResult {
  nodeId: string;
  executionId: string;
  output: string;
  tokensUsed: number;
  /** False when the additional budget still wasn't enough — a new checkpoint was saved. */
  completed: boolean;
  /** Present only when `completed` is false. */
  checkpointPath?: string | undefined;
}

/** Result of finalising an execution and (optionally) learning from it. */
export interface CompleteExecutionResult {
  executionId: string;
  score: QualityScore;
  /** True when a pattern was extracted and saved (run was Gold-or-better). */
  learned: boolean;
  /** How the pattern store handled the save, when learning occurred. */
  action?: SaveResult["action"] | undefined;
  /** True when a sub-Gold run reset a matching pattern's adaptation streak (P4 guard). */
  adaptationReset?: boolean;
}

/**
 * Union of every node type's static allowlist. A resumed checkpoint has no
 * stored node type (§14's NodeCheckpoint schema is type-agnostic), so resume
 * falls back to this superset — PolicyGate's `filterTools` still narrows it to
 * exactly what the node's grant allows (P1: never widens beyond policy).
 */
const ALL_TOOLS: string[] = Array.from(new Set(GOVERNED_NODE_TYPES.flatMap(staticToolsForNodeType)));

const execFileAsync = promisify(execFile);

const WHICH_CMD = process.platform === "win32" ? "where" : "which";

/**
 * Preflight check (robustness): does the `claude` binary actually exist on
 * PATH? execute-node calls this before spawning so a missing CLI fails fast
 * with an actionable error instead of a deep, opaque ENOENT from execFileAsync.
 */
export async function isExecutorAvailable(bin = "claude"): Promise<boolean> {
  try {
    await execFileAsync(WHICH_CMD, [bin]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Look up a node type's static tool allowlist (fix M3). An unrecognized type
 * (e.g. a hand-edited plan file bypassing `validateDAG`) must not crash here
 * with `undefined` — warn and fall back to an empty allowlist (P1: fail
 * closed, never grant unscoped tools to an unrecognized node type).
 */
function resolveAllowlist(nodeType: NodeType): string[] {
  if (isGovernedNodeType(nodeType)) return staticToolsForNodeType(nodeType);
  process.stderr.write(
    `[aegis] subagent-bridge: unknown node type "${String(nodeType)}" — granting no tools (fail closed)\n`
  );
  return [];
}

// Tool filtering now goes through `filterToolsByResolution`
// (policy-decision-guard.ts). The previous local `filterTools` passed the FULL
// allowlist through whenever the node's policy was absent, so a node missing
// from an otherwise valid decision got Write/Edit/Bash back by omission. The
// resolver distinguishes "no decision configured" from "this decision does not
// cover this node", and denies all capability-gated tools for the latter.

// ─── Default executor (real `claude -p`) ─────────────────────────────────────

const CLAUDE_CLI_TIMEOUT_MS = 5 * 60 * 1000;
const CLAUDE_CLI_MAX_BUFFER_BYTES = 1024 * 1024; // mirrors child_process's execFile default
/** A5: how long the child gets after SIGTERM (and again after SIGKILL). */
const CLAUDE_CLI_KILL_GRACE_MS = 5 * 1000;
/** A5: stated on every forced termination — only the direct child is signalled. */
const CLAUDE_CLI_UNTRACKED_DESCENDANTS = "descendant processes are not tracked";

/**
 * Runs `claude -p ...` via `spawn` (not `execFile`/`execFileAsync`): `execFile`
 * leaves the child's stdin open as a pipe even when nothing is ever written to
 * it, and `claude -p` blocks reading stdin before it gives up and proceeds —
 * `execFile`'s `stdio` option is silently ignored, so passing
 * `stdio: ["ignore", ...]` to it does NOT close stdin (verified empirically:
 * `child.stdin` is still a live Socket). `spawn` honors `stdio` faithfully —
 * `stdio: ["ignore", "pipe", "pipe"]` gives the child `stdin === null`, so
 * `claude -p` sees EOF immediately instead of hanging ~3s per node.
 */
/**
 * Environment variables that carry EXECUTOR AUTHORITY and must never reach the
 * child by inheritance (P0-B2 A-S4, design §10).
 *
 * Binding the executable image does not bind the authority that image
 * exercises: the `claude` CLI honors endpoint, credential and backend variables
 * from its own environment, so an unapproved `ANTHROPIC_BASE_URL` would redirect
 * a fully verified binary to an arbitrary host. Anything matching these
 * patterns is dropped unless the decision approved it explicitly — by value
 * (`approvedEnv.values`) or by name (`approvedEnv.secretNames`).
 *
 * This is an authority boundary, not a full environment minimization: variables
 * that carry no executor authority (HOME, TMPDIR, LANG, TERM, …) are inherited
 * so the child keeps working. See CHILD-ENVIRONMENT-BOUNDARY.md for the
 * category classification and the residual.
 *
 * These patterns are the COMPETING_AUTHORITY class: dropped from inheritance,
 * but a decision may legitimately re-admit one (an API key is precisely what
 * `approvedEnv.secretNames` exists for). The separate
 * FORBIDDEN_EXECUTION_AUTHORITY class in `executor-identity.ts` — dynamic
 * loader, runtime option injection, interpreter and shell-init variables — is
 * categorically forbidden and cannot be re-admitted by any approval (C9 §11).
 */
const FORBIDDEN_CHILD_ENV_PATTERNS: readonly RegExp[] = [
  /^AEGIS_/i,          // AEGIS_EXECUTOR, AEGIS_ANTHROPIC_BASE_URL, AEGIS_DECISIONS_DIR, …
  /^ANTHROPIC_/i,      // endpoint + credentials
  /^OMNIGENT_/i,       // alternate execution backend
  /^OPENAI_/i,
  /_API_KEY$/i,
  /_AUTH_TOKEN$/i,
  /^.*_TOKEN$/i,
  /^.*_SECRET$/i,
  /_PROXY$/i,          // HTTP_PROXY / HTTPS_PROXY / ALL_PROXY redirect network authority
  /^NO_PROXY$/i,
];

/**
 * Does this variable name carry COMPETING executor authority (provider,
 * endpoint, credential, transport)?
 *
 * This is one of the two classes the child boundary filters, not the whole
 * test: `isForbiddenExecutionAuthorityEnvName` covers the categorically
 * forbidden execution-authority class. "Will this reach a protected child?" is
 * answered by `buildApprovedChildEnv`, which applies both.
 */
export function isForbiddenChildEnvName(name: string): boolean {
  return FORBIDDEN_CHILD_ENV_PATTERNS.some(re => re.test(name));
}

/**
 * Build the child environment for an approved executor.
 *
 * APPROVED_AUTHORITY          — `binding.values`, exactly as approved.
 * SECRET_BY_NAME              — `binding.secretNames`, resolved from `source` at
 *                               spawn time; a missing one fails closed and no
 *                               value is ever recorded.
 * FORBIDDEN_EXECUTION_AUTHORITY — dropped from inheritance AND unapprovable;
 *                               a binding naming one fails closed (C9 §16).
 * FORBIDDEN_COMPETING_AUTHORITY — dropped from the inherited environment.
 * REQUIRED_RUNTIME_NON_AUTHORITY — everything else, inherited unchanged.
 */
export function buildApprovedChildEnv(
  binding: ApprovedEnvBinding,
  source: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  // C9 §16: refuse BEFORE building. `captureApprovedEnv` and
  // `validateExecutorIdentity` both already reject this class, so reaching here
  // means the binding was constructed out of band — the spawn fails closed
  // rather than quietly stripping a variable the decision still claims to
  // authorize.
  for (const name of [...Object.keys(binding.values), ...binding.secretNames]) {
    if (isForbiddenExecutionAuthorityEnvName(name)) {
      throw new ExecutorIdentityError(
        "ENVIRONMENT_INVALID",
        `approved environment binds execution-authority variable "${name}", which ` +
          "cannot be admitted to a protected child process"
      );
    }
  }

  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    // C9 §13/§14: an ambient loader- or runtime-injection variable is stripped
    // here by Aegis. Platform behaviour (macOS hardened runtime discarding
    // `DYLD_*`, ld.so ignoring `LD_PRELOAD` for setuid images) is NOT relied on
    // as the guarantee — where Aegis can remove the authority, it removes it.
    if (isForbiddenExecutionAuthorityEnvName(name)) continue;
    if (isForbiddenChildEnvName(name)) continue;
    env[name] = value;
  }
  // The approved overlay wins over anything inherited, and re-admits exactly
  // the authority-bearing variables the decision approved. It can never
  // re-admit the execution-authority class — that was refused above.
  Object.assign(env, resolveApprovedEnv(binding, source));
  return env;
}

function runClaudeCli(
  args: string[],
  opts: {
    cwd?: string;
    bin?: string;
    /**
     * When present the spawn is ENFORCED: the approved identity is revalidated
     * immediately before `spawn`, and the target is the approved canonical
     * absolute path — never `opts.bin`, never a bare command name.
     */
    approvedExecutor?: LocalExecutorIdentity;
    /** The decision's approved environment, proven equal to the descriptor's. */
    expectedEnv?: ApprovedEnvBinding;
    /**
     * F8 transcript mode: stdout is reduced line by line as it streams. Only
     * what `--output-format json` would have buffered (the result line, or
     * plain text) counts against the output cap, and stdout is never copied
     * into an error message (it would carry tool inputs and outputs).
     */
    transcript?: StreamTranscriptCollector;
    /** The host asks the call to stop: kill the child and say whether it was seen to exit. */
    signal?: AbortSignal;
    /** Test seams for the time-out path only; they change timing, never argv, env or identity. */
    timeoutMs?: number;
    killGraceMs?: number;
  }
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (opts.signal?.aborted === true) {
      rejectPromise(markTermination(new Error("claude CLI was stopped by Aegis before it started"), "confirmed"));
      return;
    }
    // ── P0-B2 C4: immediate pre-spawn revalidation ─────────────────────────
    // Nothing may sit between this verification and the `spawn` below. It runs
    // per spawn (not per node), so a multi-agent node revalidates for every
    // child it starts.
    //
    // It proves the object inspected HERE has the approved path, content, size
    // and platform identity. It does NOT prove the bytes the kernel executes:
    // Node exposes no `fexecve`, so `spawn` re-resolves the pathname after this
    // returns. That bounded interval is residual R4-LOCAL — still
    // HUMAN_RATIFICATION_PENDING under candidate ADR-006, not closed here.
    let command = opts.bin ?? "claude";
    let childEnv: Record<string, string> | undefined;
    let childArgv0: string | undefined;
    if (opts.approvedExecutor) {
      const verification = verifyLocalExecutorIdentity(opts.approvedExecutor, {
        ...(opts.expectedEnv ? { expectedEnv: opts.expectedEnv } : {}),
      });
      if (!verification.ok) {
        rejectPromise(
          new ExecutorIdentityError(
            verification.code,
            `approved executor failed pre-spawn revalidation: ${verification.reason}`
          )
        );
        return;
      }
      // The approved canonical absolute path — never a PATH lookup, never the
      // logical command, never a caller-supplied `bin`.
      command = opts.approvedExecutor.resolvedPath;
      try {
        childEnv = buildApprovedChildEnv(opts.approvedExecutor.approvedEnv);
      } catch (err) {
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      childArgv0 = opts.approvedExecutor.approvedArgv0;
    }

    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(childEnv ? { env: childEnv } : {}),
      ...(childArgv0 !== undefined ? { argv0: childArgv0 } : {}),
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let overflowed = false;
    const timeoutMs = opts.timeoutMs ?? CLAUDE_CLI_TIMEOUT_MS;
    const killGraceMs = opts.killGraceMs ?? CLAUDE_CLI_KILL_GRACE_MS;

    // A5 (2026-11-15 remediation): a time-out or overflow terminates the
    // direct child (SIGTERM, wait, SIGKILL, wait) BEFORE the failure is
    // reported, and says whether its exit was seen. Only that child is
    // signalled; processes it started are not tracked.
    let childExited = false;
    const exitWaiters: Array<() => void> = [];
    child.on("exit", () => {
      childExited = true;
      for (const wake of exitWaiters.splice(0)) wake();
    });
    const waitForExit = (ms: number): Promise<boolean> =>
      childExited
        ? Promise.resolve(true)
        : new Promise((res) => {
            const t = setTimeout(() => res(childExited), ms);
            exitWaiters.push(() => { clearTimeout(t); res(true); });
          });
    const terminateChild = async (): Promise<{ outcome: string; exited: boolean }> => {
      if (childExited) return { outcome: "child had already exited", exited: true };
      child.kill("SIGTERM");
      if (await waitForExit(killGraceMs)) return { outcome: "child exited after SIGTERM", exited: true };
      child.kill("SIGKILL");
      if (await waitForExit(killGraceMs)) return { outcome: "child exited after SIGKILL", exited: true };
      return { outcome: `child pid ${String(child.pid)} did not exit after SIGKILL; termination unconfirmed`, exited: false };
    };
    const rejectAfterTermination = (reason: string): void => {
      void terminateChild().then(({ outcome, exited }) => {
        rejectPromise(markTermination(
          new Error(`${reason}; ${outcome}; ${CLAUDE_CLI_UNTRACKED_DESCENDANTS}`),
          exited ? "confirmed" : "unknown",
        ));
      });
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectAfterTermination(`claude CLI timed out after ${timeoutMs}ms`);
    }, timeoutMs);

    if (opts.signal !== undefined) {
      opts.signal.addEventListener("abort", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.kill();
        const escalate = setTimeout(() => child.kill("SIGKILL"), 1000);
        const unconfirmed = setTimeout(() => {
          clearTimeout(escalate);
          rejectPromise(markTermination(new Error("claude CLI was stopped by Aegis request; its exit was not confirmed"), "unknown"));
        }, 3000);
        child.once("close", () => {
          clearTimeout(escalate);
          clearTimeout(unconfirmed);
          rejectPromise(markTermination(new Error("claude CLI was stopped by Aegis request"), "confirmed"));
        });
      }, { once: true });
    }

    const transcript = opts.transcript;
    const checkOverflow = (): void => {
      if (overflowed || settled) return;
      const held = transcript ? transcript.retainedBytes() : stdout.length;
      if (held + stderr.length <= CLAUDE_CLI_MAX_BUFFER_BYTES) return;
      overflowed = true;
      settled = true;
      clearTimeout(timer);
      rejectAfterTermination("claude CLI output exceeded maxBuffer");
    };

    // L2-03 / A17: both streams are decoded as one UTF-8 stream in every mode,
    // so a multi-byte character split across chunks is never corrupted.
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    // Diagnostics, off unless a file is named: the raw stream-json the CLI wrote, to learn a format the
    // ledger parser does not read. It holds the prompt and the reply, never credentials.
    const rawCapture = process.env["AEGIS_CLAUDE_STDOUT_TRACE_FILE"];
    // Once settled (time-out, overflow or abort), further output is discarded
    // so a flooding child cannot grow memory during the termination window.
    child.stdout?.on("data", (chunk: string) => {
      if (settled) return;
      if (rawCapture !== undefined && rawCapture !== "") { try { appendFileSync(rawCapture, chunk); } catch { /* diagnostics only */ } }
      if (transcript) transcript.push(chunk);
      else stdout += chunk;
      checkOverflow();
    });
    child.stderr?.on("data", (chunk: string) => {
      if (settled) return;
      stderr += chunk;
      checkOverflow();
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      // F8 (L3-01): settle the last unterminated transcript line and apply the
      // cap to it exactly as the JSON mode's buffer would have.
      if (transcript) {
        transcript.settle();
        if (transcript.retainedBytes() + stderr.length > CLAUDE_CLI_MAX_BUFFER_BYTES) {
          settled = true;
          clearTimeout(timer);
          rejectPromise(new Error("claude CLI output exceeded maxBuffer"));
          return;
        }
      }
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        // F8 stream corrective: transcript mode never copies stdout or stderr
        // (with --verbose either may carry tool data); it reports a fixed
        // phrase and a classification hint only.
        const detail = transcript
          // S2-02: no numbers in the message — a size such as 1401 would trip the
          // classifiers' "401" test.
          ? "output withheld" + redactedFailureHint(stderr.trim() || transcript.jsonEquivalent().trim())
          : (stderr.trim() || stdout.trim());
        rejectPromise(new Error(`claude CLI exited with code ${code}: ${detail}`));
        return;
      }
      resolvePromise({ stdout, stderr });
    });
  });
}

/**
 * Tools whose availability is a capability decision, so their absence must be
 * stated EXPLICITLY on the command line rather than merely left off the
 * allowlist (ADR-003 U025).
 *
 * An allowlist alone says "make these available". It does not say "and refuse
 * these", which matters because the CLI can also acquire tools from user
 * settings and MCP/extension configuration. Naming the denials closes the gap
 * between "not granted" and "denied".
 */
export const CLAUDE_SECURITY_TOOLS = [
  ...CLAUDE_EXPLICIT_DENIAL_TOOLS,
] as const;

/**
 * The exact argv for one `claude -p` invocation (U025).
 *
 * Three separate surfaces are controlled:
 *
 *  1. **Availability** — `--allowedTools` for each granted tool.
 *  2. **Explicit denies** — `--disallowedTools` for every capability and
 *     delegation surface NOT granted, so a denial is stated rather than
 *     implied by omission. This includes `Task`, `Agent`, and `ToolSearch`.
 *  3. **Settings and extension surfaces** — `--settings {}` and
 *     `--strict-mcp-config`, so user settings files and MCP/extension config
 *     cannot reintroduce a capability the policy withheld.
 *
 * HONEST BOUNDARY: this constrains what Aegis ASKS the third-party CLI to do.
 * Aegis does not implement that CLI and cannot prove its internal enforcement;
 * that assumption is documented, not claimed as an Aegis control. See
 * the Harnesses section of README.md.
 */
export function buildClaudeCliArgs(
  prompt: string,
  allowedTools: string[],
  model: string,
  options: ClaudeCliInvocationOptions = {},
): string[] {
  // Delegation surfaces are never valid worker grants, even if a caller hands
  // this low-level argv builder an over-broad list. Parent authority cannot be
  // widened by Task/Agent/ToolSearch.
  const safeAllowedTools = allowedTools.filter(tool =>
    !(DELEGATION_SURFACE_TOOLS as readonly string[]).includes(tool)
  );
  const granted = new Set(safeAllowedTools);
  const allow = safeAllowedTools.flatMap(t => ["--allowedTools", t]);
  const denied: readonly string[] = [
    ...CLAUDE_SECURITY_TOOLS,
    ...(options.denyReadOnlyBuiltins === true ? CLAUDE_READ_ONLY_BUILTIN_TOOLS : []),
  ];
  const deny = denied.filter(t => !granted.has(t)).flatMap(t => [
    "--disallowedTools",
    t,
  ]);
  return [
    "-p", prompt,
    "--model", model,
    ...(options.noBuiltinTools === true ? ["--tools", ""] : []),
    ...allow,
    ...deny,
    // Disable the settings and extension surfaces (U025). `--settings {}` only adds a settings layer: the target
    // repository's own .claude/settings*.json (including hooks) would still load, and a hook runs whatever the
    // tool grant is. Only the operator's user-level settings are read.
    "--settings", "{}",
    "--setting-sources", "user",
    "--strict-mcp-config",
    ...(options.mcpConfig !== undefined ? ["--mcp-config", options.mcpConfig] : []),
    ...(options.maxTurns !== undefined ? ["--max-turns", String(options.maxTurns)] : []),
    ...(options.toolTranscript === true
      ? ["--output-format", "stream-json", "--verbose"]
      : ["--output-format", "json"]),
    ...(options.jsonSchema !== undefined
      ? ["--json-schema", JSON.stringify(options.jsonSchema)]
      : []),
    ...(options.appendSystemPrompt !== undefined
      ? ["--append-system-prompt", options.appendSystemPrompt]
      : []),
  ];
}

/**
 * F8: the exact allow/deny tool lists `buildClaudeCliArgs` puts on the argv
 * for a grant — what the CLI is actually given. Derived from the built argv so
 * it can never drift from it.
 */
export function claudeCliToolEnvelope(allowedTools: readonly string[]): { allowed_tools: string[]; disallowed_tools: string[] } {
  const args = buildClaudeCliArgs("", [...allowedTools], "", { toolTranscript: true });
  const allowed: string[] = [];
  const disallowed: string[] = [];
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === "--allowedTools") allowed.push(args[i + 1]!);
    else if (args[i] === "--disallowedTools") disallowed.push(args[i + 1]!);
  }
  return { allowed_tools: allowed, disallowed_tools: disallowed };
}

/**
 * Build a `claude -p` executor, optionally bound to a working directory.
 *
 * The `cwd` seam is what lets execute-node run a file-writing node inside an
 * isolated workspace so the spawned worker writes its files there instead of
 * polluting Aegis's own source tree.
 *
 * The `bin` seam (U027) permits a deterministic spawned executable so tests can
 * assert the exact argv at the real spawn boundary. It CANNOT widen production
 * authority: the argv is computed by `buildClaudeCliArgs` before `bin` is
 * consulted and does not depend on it, so a test binary receives byte-identical
 * arguments to the real one. That property is asserted directly.
 */
export function makeClaudeCliExecutor(
  opts: {
    cwd?: string;
    bin?: string;
    /** Approved identity (C3 decision). Present ⇒ enforced, revalidated spawn. */
    approvedExecutor?: LocalExecutorIdentity;
    /** The decision's approved environment, compared to the descriptor's. */
    expectedEnv?: ApprovedEnvBinding;
    /** Test seams for the time-out path only; they change timing, never argv, env or identity. */
    timeoutMs?: number;
    killGraceMs?: number;
  } = {}
): AgentExecutor {
  return async (prompt, allowedTools, model, options): Promise<ExecutorResult> => {
    const args = buildClaudeCliArgs(prompt, allowedTools, model, options);
    const collector = options?.toolTranscript === true
      ? new StreamTranscriptCollector(CLAUDE_CLI_MAX_BUFFER_BYTES)
      : undefined;
    const { stdout } = await runClaudeCli(args, {
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.bin ? { bin: opts.bin } : {}),
      ...(opts.approvedExecutor ? { approvedExecutor: opts.approvedExecutor } : {}),
      ...(opts.expectedEnv ? { expectedEnv: opts.expectedEnv } : {}),
      ...(collector ? { transcript: collector } : {}),
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.killGraceMs !== undefined ? { killGraceMs: opts.killGraceMs } : {}),
    });
    const expectsStructuredOutput = options?.jsonSchema !== undefined;
    let data: {
      result?: string;
      content?: string;
      structured_output?: unknown;
      is_error?: boolean;
      subtype?: string;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    // F8 stream corrective: transcript mode accepts only the supported Claude
    // CLI stream-json form (or a lone JSON-mode envelope) and fails closed
    // otherwise, with messages that carry codes, never stream content.
    if (collector) return transcriptResult(collector.end(), expectsStructuredOutput);
    try {
      data = JSON.parse(stdout.trim()) as typeof data;
    } catch {
      if (expectsStructuredOutput) {
        throw new Error("Claude structured-output envelope was not valid JSON");
      }
      // JSON parse failed — treat stdout as plain text output, tokens estimated by caller.
      return { output: stdout.trim() };
    }

    if (data.is_error === true) {
      const suffix = typeof data.subtype === "string" ? ` (${data.subtype})` : "";
      throw new Error(`Claude CLI returned an error envelope${suffix}`);
    }

    if (expectsStructuredOutput) {
      if (data.structured_output === undefined) {
        throw new Error("Claude structured-output envelope is missing structured_output");
      }
      const output = JSON.stringify(data.structured_output);
      if (output === undefined) {
        throw new Error("Claude structured-output envelope contains an unserializable structured_output");
      }
      return {
        output,
        inputTokens: data.usage?.input_tokens,
        outputTokens: data.usage?.output_tokens,
      };
    }

    return {
      output: (data.result ?? data.content ?? stdout).trim(),
      inputTokens: data.usage?.input_tokens,
      outputTokens: data.usage?.output_tokens,
    };
  };
}

/**
 * F8 stream corrective: the executor result for a transcript-mode call. The
 * supported form is JSON lines with `type` first, closed by exactly one final
 * `result` line, or a lone JSON-mode envelope. Anything else — plain text included —
 * and any result without text — fails closed. Every thrown message is fixed
 * text plus codes (no stream content), and carries the ledger observation
 * (L3-04), which is never `recorded` for an unsupported stream.
 */
function transcriptResult(parsed: ParsedStreamTranscript, expectsStructuredOutput: boolean): ExecutorResult {
  const toolActivity = parsed.activity;
  const fail = (message: string): Error => Object.assign(new Error(message), { toolActivity });
  if (parsed.overflow) throw new Error("claude CLI output exceeded maxBuffer");
  if (parsed.unsupported !== null) {
    throw fail(`Claude CLI stream-json transcript is in an unsupported form (${parsed.unsupported})`);
  }
  if (parsed.envelope !== null) {
    // A JSON-mode envelope instead of a transcript: read its result text only.
    return envelopeResult(parsed.envelope, expectsStructuredOutput, toolActivity, fail);
  }
  if (!parsed.jsonSeen) {
    // Unreachable: the collector marks plain or empty stdout unsupported (S1-01).
    throw fail("Claude CLI stream-json transcript is in an unsupported form (plain_text_only)");
  }
  if (parsed.final === null || parsed.resultNotLast) {
    const why = toolActivity.status === "unavailable" ? toolActivity.reason : "no_result_line";
    throw fail(`Claude CLI stream-json transcript has no single final result line (${why})`);
  }
  return envelopeResult(parsed.final, expectsStructuredOutput, toolActivity, fail);
}

/** Read a result envelope (the final transcript line, or a lone JSON-mode envelope). Fails closed. */
function envelopeResult(
  envelope: Record<string, unknown>,
  expectsStructuredOutput: boolean,
  toolActivity: ToolActivityObservation,
  fail: (message: string) => Error,
): ExecutorResult {
  const data = envelope as {
    result?: unknown; content?: unknown; structured_output?: unknown; is_error?: unknown; subtype?: unknown; usage?: unknown;
  };
  // F8-EXT-02: a result flag of the wrong type (e.g. is_error "true") is
  // ambiguous about success, so the call fails closed rather than guess.
  if (!resultFieldsWellTyped(envelope)) throw fail("Claude CLI stream-json transcript is in an unsupported form (malformed_result_flag)");
  if (data.is_error === true) {
    // S2-04: only the CLI's known result subtypes are echoed; anything else is
    // a fixed word, so no stream text reaches the message.
    const KNOWN_SUBTYPES = new Set(["success", "error_max_turns", "error_during_execution", "error_max_budget_usd"]);
    const subtype = typeof data.subtype === "string" ? (KNOWN_SUBTYPES.has(data.subtype) ? ` (${data.subtype})` : " (other)") : "";
    throw fail(`Claude CLI returned an error envelope${subtype}`);
  }
  // S1-03: token counts are accepted only as non-negative safe integers;
  // anything else is treated as absent (the estimator applies).
  const rawUsage = typeof data.usage === "object" && data.usage !== null && !Array.isArray(data.usage)
    ? data.usage as Record<string, unknown> : {};
  const count = (v: unknown): number | undefined => (Number.isSafeInteger(v) && (v as number) >= 0 ? v as number : undefined);
  const usage = { input_tokens: count(rawUsage["input_tokens"]), output_tokens: count(rawUsage["output_tokens"]) };
  if (expectsStructuredOutput) {
    if (data.structured_output === undefined) throw fail("Claude structured-output envelope is missing structured_output");
    const output = JSON.stringify(data.structured_output);
    if (output === undefined) throw fail("Claude structured-output envelope contains an unserializable structured_output");
    return { output, inputTokens: usage?.input_tokens, outputTokens: usage?.output_tokens, toolActivity };
  }
  const text = typeof data.result === "string" ? data.result : typeof data.content === "string" ? data.content : undefined;
  // Never fall back to the envelope itself: it can carry tool input (e.g.
  // permission denials).
  if (text === undefined) throw fail("Claude CLI stream-json result line has no result text");
  return { output: text.trim(), inputTokens: usage?.input_tokens, outputTokens: usage?.output_tokens, toolActivity };
}

/**
 * F8 stream corrective: a redacted classification hint for a failed
 * transcript-mode call. It names a failure class with the words the error
 * classifiers already match, and never copies stdout or stderr text.
 */
export function redactedFailureHint(text: string): string {
  // S1-05: the same order and substring tests as the adapter's transportError
  // and harness-adapter's classifyTransportError, so the code is unchanged.
  const t = text.toLowerCase();
  if (t.includes("timeout") || t.includes("timed out")) return "; indicates timed out";
  if (t.includes("401") || t.includes("403") || t.includes("unauthorized") || t.includes("forbidden")) return "; indicates unauthorized (401/403)";
  if (t.includes("network") || t.includes("connection") || t.includes("fetch failed") || t.includes("dns") || t.includes("tls")) return "; indicates network error";
  if (t.includes("provider") || t.includes("api")) return "; indicates provider api error";
  return "";
}

const claudeCliExecutor: AgentExecutor = makeClaudeCliExecutor();

// ─── Token resolution ────────────────────────────────────────────────────────

interface ResolvedTokens {
  output: string;
  inputTokens: number;
  outputTokens: number;
  tokensUsed: number;
  tokensEstimated: boolean;
}

/**
 * Normalise what an executor returned into concrete token counts.
 * When the executor didn't supply usage data, fall back to the character-count
 * estimator and treat the whole estimate as output tokens (P3 — OBS-1).
 */
function resolveTokens(raw: string | ExecutorResult): ResolvedTokens {
  const result: ExecutorResult = typeof raw === "string" ? { output: raw } : raw;
  const { output, inputTokens: inp, outputTokens: out } = result;

  if (inp !== undefined && out !== undefined) {
    return { output, inputTokens: inp, outputTokens: out, tokensUsed: inp + out, tokensEstimated: false };
  }

  // Fallback: estimate from output character count.
  const estimated = estimateTokens(output.length);
  return { output, inputTokens: 0, outputTokens: estimated, tokensUsed: estimated, tokensEstimated: true };
}

// ─── MoA tier helpers (v5.7) ─────────────────────────────────────────────────

/** Ordered tiers, highest first — defines aggregator precedence. */
const MODEL_TIERS: ReadonlyArray<"opus" | "sonnet" | "haiku"> = ["opus", "sonnet", "haiku"];

/** Map a concrete model id to its abstract tier name. */
function tierOf(model: string): "opus" | "sonnet" | "haiku" {
  if (model.includes("opus"))   return "opus";
  if (model.includes("haiku"))  return "haiku";
  return "sonnet";
}

/**
 * Resolve the concrete model for one MoA proposer (deterministic, P2).
 * model_hint wins (floored/clamped by existing resolveModel/policy path);
 * otherwise rotate ["sonnet","haiku"][index%2].
 */
function resolveProposerModel(
  sub: SubTaskSpec,
  index: number,
  nodePolicy: NodePolicy | undefined,
  bridgeModel: string
): string {
  if (sub.model_hint !== undefined) {
    const { model } = resolveModel({ preferredModel: sub.model_hint }, nodePolicy, bridgeModel);
    return model;
  }
  const rotation = index % 2 === 0 ? "claude-sonnet-4-6" : "claude-haiku-4-5-20251001";
  return rotation;
}

/**
 * Pick the aggregator model for MoA (P6: aggregator tier ∉ proposer tiers).
 * Returns the first tier in ["opus","sonnet","haiku"] not present in proposerModels.
 * Throws when all tiers are covered — plan validation should have caught this first.
 */
function resolveAggregatorModel(
  proposerModels: string[],
  tierMap?: Partial<Record<"opus" | "sonnet" | "haiku", string>>
): string {
  const usedTiers = new Set(proposerModels.map(tierOf));
  const defaults: Record<"opus" | "sonnet" | "haiku", string> = {
    opus:   "claude-opus-4-8",
    sonnet: "claude-sonnet-4-6",
    haiku:  "claude-haiku-4-5-20251001",
  };
  for (const tier of MODEL_TIERS) {
    if (!usedTiers.has(tier)) {
      return tierMap?.[tier] ?? defaults[tier];
    }
  }
  // Defense-in-depth: plan validation already rejects this case at build time.
  throw new Error("moa: no P6-clean aggregator tier — proposers span all model tiers");
}

/** One intra-node sub-agent's result (a slice or a round) before merging. */
interface SubAgentRunOutput {
  subId: string;
  role: SubAgentRole;
  output: string;
  inputTokens: number;
  outputTokens: number;
  tokensUsed: number;
  tokensEstimated: boolean;
}

// ─── Bridge ──────────────────────────────────────────────────────────────────

export class SubAgentBridge {
  private readonly executionId: string;
  private readonly outputDir: string;
  private readonly outputScope: OutputScope;
  private readonly model: string;
  private readonly executor: AgentExecutor;
  private readonly auditLog: AuditLog | undefined;
  private readonly judge: AuditJudge | undefined;
  private plan: DAGPlan | undefined;
  private readonly ledger: CostLedger | undefined;
  private readonly patternStore: PatternStore | undefined;
  private decision: PolicyDecision | undefined;
  private readonly authoritativeProjectContext: ProjectContext | undefined;
  private readonly authoritativeRunId: string | undefined;
  private readonly checkpointStore: CheckpointStore;
  private readonly omnigentExecutor: AgentExecutor | undefined;
  private readonly executorMode: "claude" | "omnigent" | "auto";
  /** Outputs of nodes that have already completed — fed to the consistency layer. */
  private readonly completedOutputs: NodeOutput[] = [];

  constructor(executionId: string, options: BridgeOptions = {}) {
    // U028: reuse the central validator rather than a local regex, so this
    // boundary cannot drift from every other execution-id boundary.
    assertValidExecutionId(executionId, "SubAgentBridge constructor");
    this.executionId = executionId;
    const configuredOutputs = options.outputDir ?? join(".aegis", "outputs");
    // A caller may provide either the outputs domain or the already-scoped
    // execution directory. Both forms produce the one supported layout; no
    // public option can restore shared-root authority.
    this.outputDir = basename(resolve(configuredOutputs)) === executionId
      ? configuredOutputs
      : executionScopedOutputsDir(configuredOutputs, executionId);
    this.model = options.model ?? "claude-sonnet-4-6";
    this.executor = options.executor ?? claudeCliExecutor;
    this.auditLog = options.auditLog;
    this.plan = options.plan;
    this.ledger = options.ledger;
    this.patternStore = options.patternStore;
    this.decision = options.decision;
    this.authoritativeProjectContext = options.authoritativeProjectContext;
    this.authoritativeRunId = options.authoritativeRunId;
    this.checkpointStore = options.checkpointStore ?? new CheckpointStore();
    this.omnigentExecutor = options.omnigentExecutor;
    this.executorMode = options.executorMode ?? "auto";
    this.judge = options.judge ?? this.buildDefaultJudge();
    // Establishes physical containment and binds the root to this execution
    // BEFORE any output authority is accepted (C1-C5).
    this.outputScope = OutputScope.open(this.outputDir, executionId);
  }

  private bridgeRunId(): string {
    return this.authoritativeRunId ?? `legacy_${this.executionId}`;
  }

  private g2AuditEnabled(): boolean {
    // A direct library bridge without persisted run authority is a legacy
    // compatibility surface, not a G2-native execution. Governed workers are
    // admitted by execute-node; an explicitly authority-bound bridge may also
    // opt into the same evidence path.
    return this.authoritativeRunId !== undefined &&
      this.authoritativeProjectContext !== undefined &&
      supportsG2Audit(this.auditLog);
  }

  /** Establish G2 coverage and admit one direct bridge call, when audited. */
  private admitInvocation(executionId: string, nodeId: string, role = "task_executor"): string | undefined {
    // A few legacy unit seams provide an append-only event spy rather than a
    // real AuditLog.  Those spies cannot establish a verified coverage
    // snapshot and therefore remain on the pre-G2 observation path; every
    // production AuditLog takes the guarded path below.
    const auditLog = this.auditLog;
    if (!this.g2AuditEnabled() || auditLog === undefined) return undefined;
    const callId = `inv_bridge_${randomUUID().replace(/-/g, "")}`;
    ensureCoverageAnchor(auditLog, executionId, {
      run_id: this.bridgeRunId(),
      role,
      node_id: nodeId,
    });
    const admitted = appendInvocationAdmission(auditLog, {
      execution_id: executionId,
      invocation_call_id: callId,
      role,
      run_id: this.bridgeRunId(),
      node_id: nodeId,
    });
    if (admitted === null) throw new CancellationAdmissionBlockedError(executionId, callId);
    return callId;
  }

  private settleInvocation(
    executionId: string,
    callId: string | undefined,
    nodeId: string,
    businessOutcome: "completed" | "failed" | "skipped",
    resourceOutcome: "spawn_failed" | "exited_and_closed" | "unknown",
    processResult: Record<string, unknown>,
    role = "task_executor",
  ): void {
    if (this.auditLog === undefined || callId === undefined) return;
    appendInvocationSettlement(this.auditLog, {
      execution_id: executionId,
      invocation_call_id: callId,
      role,
      run_id: this.bridgeRunId(),
      node_id: nodeId,
      business_outcome: businessOutcome,
      resource_outcome: resourceOutcome,
      observed_by: "subagent_bridge",
      process_result: processResult,
    });
  }

  /**
   * Resolve a node's authority from the configured decision, failing closed.
   *
   * A node the decision does not validly cover gets the DENY_ALL floor rather
   * than the unfiltered allowlist. The denial is surfaced on stderr so a
   * fail-closed run is never silent — an operator seeing a node lose its tools
   * needs to know the decision, not the code, is why.
   */
  private resolvePolicy(nodeId: string, nodeType: string): NodePolicyResolution {
    const resolution = resolveNodePolicy(this.decision, nodeId, nodeType);
    if (resolution.status === "denied") {
      process.stderr.write(
        `[aegis] subagent-bridge: ${resolution.reason} [${resolution.code}]\n`
      );
    }
    return resolution;
  }

  /**
   * Bind a decision-bearing bridge call to the authoritative persisted plan.
   * A bridge that has a PolicyDecision but no graph cannot know which exact
   * required_capabilities were approved, so it must not execute. The caller's
   * spec is only an invocation label; it cannot replace the graph node.
   */
  private authoritativeWorkerNode(nodeId: string, nodeType: string): DAGNode | undefined {
    if (!this.decision) return undefined;
    if (!this.plan) {
      this.rejectWorkerAuthority(
        nodeId,
        "decision-bearing worker execution has no authoritative plan graph",
      );
    }
    if (!this.authoritativeProjectContext || !this.authoritativeRunId) {
      this.rejectWorkerAuthority(
        nodeId,
        "decision-bearing worker execution has no persisted run/PlanGraph source binding",
      );
    }
    const expectedPlan = this.plan;
    const source = loadAuthoritativeWorkerSource(
      { projectContext: this.authoritativeProjectContext, runId: this.authoritativeRunId },
      this.executionId,
      expectedPlan,
    );
    if (!source.ok) {
      this.rejectWorkerAuthority(
        nodeId,
        `persisted worker authority refused (${source.code}): ${source.reason}`,
      );
    }
    this.plan = source.source.plan;
    this.decision = source.source.decision;
    const authoritativePlan = this.plan;
    const node = authoritativePlan.nodes.find(candidate => candidate.id === nodeId);
    if (!node) {
      this.rejectWorkerAuthority(nodeId, `node "${nodeId}" is absent from the authoritative plan graph`);
    }
    if (node.type !== nodeType) {
      this.rejectWorkerAuthority(
        nodeId,
        `caller node type "${nodeType}" differs from authoritative graph type "${node.type}"`,
      );
    }
    const validation = validateExecutionCapabilityFeasibility(authoritativePlan, this.decision);
    if (!validation.feasible) {
      const reason = validation.violations
        .filter(violation => violation.nodeId === nodeId)
        .map(violation => violation.reason)
        .join("; ") || validation.errors.join("; ");
      this.rejectWorkerAuthority(
        nodeId,
        reason || "authoritative worker capability validation failed",
      );
    }
    return node;
  }

  private rejectWorkerAuthority(nodeId: string, reason: string): never {
    this.auditLog?.append("AUDIT_FAIL", this.executionIdForAudit(), {
      node_id: nodeId,
      audit_layer: "capability_feasibility",
      policy_deny_code: "CAPABILITY_AUTHORITY_MISMATCH",
      reason,
      remediation_action: "human_required",
    });
    throw new Error(`worker capability authority refused: ${reason}`);
  }

  private executionIdForAudit(): string {
    // The bridge is constructed with the execution id and all callers use the
    // same id for audit events. Keep the helper local to the fail-closed path.
    return this.executionId;
  }

  /**
   * Resolve the concrete model for a node (F-5).
   *
   * When a PolicyDecision is present:
   *   1. Node absent or malformed → DENY_ALL floor (tools already restricted);
   *      fall back to the bridge default model so execution is not blocked.
   *   2. np.model (tier override) is set → "policy" source, tier→id via resolveModel.
   *   3. Hint provided (spec.model) → "hint" source, use the hint directly.
   *   4. Otherwise → "decision" source, consume np.modelId directly (F-5).
   *
   * Without a decision (unenforced library path): delegate to resolveModel as before.
   */
  private resolveNodeModel(
    nodeId: string,
    nodeType: string,
    hint: string | undefined
  ): { model: string; source: string } {
    if (this.decision) {
      const res = resolveNodePolicy(this.decision, nodeId, nodeType);
      if (res.status !== "granted") {
        // DENY_ALL floor: node absent or malformed in decision.
        // Tool restrictions are already applied by filterToolsByResolution.
        // Fall back to the bridge's default model so execution proceeds.
        return resolveModel({ preferredModel: hint }, undefined, this.model);
      }
      const np = res.policy;
      // R-1/F-5: np.modelId is the sole execution-time model authority on the enforced path.
      // Tier re-resolution (np.model → resolveModel) and hint override are prohibited after
      // approval. The approved concrete id is consumed directly; no re-derivation occurs.
      if (!np.modelId) {
        throw new Error("decision_incomplete: approved modelId absent in NodePolicy");
      }
      return { model: np.modelId, source: "decision" };
    }
    return resolveModel({ preferredModel: hint }, effectiveNodePolicy(this.resolvePolicy(nodeId, nodeType)), this.model);
  }

  /**
   * Prove this node may write its output BEFORE any process is spawned
   * (pre-I/O enforcement).
   *
   * Containment used to be checked only inside `saveOutput`, i.e. after the
   * sub-agent had already run. A node whose output path could never be
   * authorized still burned a full model invocation, and any side effects that
   * invocation had were already real by the time the authority check failed.
   * Failing here costs nothing and fails closed before the spawn.
   */
  private assertOutputAuthority(nodeId: string): void {
    this.outputScope.leafPath(nodeId); // throws OutputAuthorityError on refusal
    this.outputScope.revalidate();
  }

  async execute(spec: SubAgentSpec, executionId: string): Promise<SubAgentResult> {
    const authoritativeNode = this.authoritativeWorkerNode(spec.nodeId, spec.nodeType);
    const effectiveSpec: SubAgentSpec = authoritativeNode && this.decision
      ? {
          ...spec,
          nodeName: authoritativeNode.name,
          nodeType: authoritativeNode.type,
          description: authoritativeNode.description,
          ...(spec.contextPrompt !== undefined ? { contextPrompt: spec.contextPrompt } : {}),
          ...(authoritativeNode.preferredModel !== undefined ? { model: authoritativeNode.preferredModel } : {}),
        }
      : spec;
    const authoritativeNodeType = effectiveSpec.nodeType;
    if (!this.decision && !isGovernedNodeType(authoritativeNodeType)) {
      // Preserve the existing diagnostic for malformed direct/library input;
      // the returned envelope remains empty regardless of node type.
      resolveAllowlist(authoritativeNodeType);
    }
    const resolution = this.resolvePolicy(effectiveSpec.nodeId, authoritativeNodeType);
    const nodePolicy = effectiveNodePolicy(resolution);
    const tools = authoritativeNode && this.decision
      ? [...capabilityEnvelopeForNode(authoritativeNode, this.decision).allowedTools]
      : this.decision
        ? filterToolsByResolution(resolveAllowlist(authoritativeNodeType), resolution)
        : [];
    const { model, source: modelSource } = this.resolveNodeModel(effectiveSpec.nodeId, authoritativeNodeType, effectiveSpec.model);
    const executor = this.resolveExecutor(nodePolicy);

    // R-5/F-6: assert model identity on the single-node path before any executor invocation.
    // After R-1, resolveNodeModel already returns np.modelId; this assertion is a
    // fail-closed defence-in-depth boundary at the last point before the provider call.
    if (this.decision) {
      const assertRes = resolveNodePolicy(this.decision, effectiveSpec.nodeId, effectiveSpec.nodeType);
      if (assertRes.status === "granted" && assertRes.policy.modelId && model !== assertRes.policy.modelId) {
        throw new Error(
          `model_identity_mismatch: approved "${assertRes.policy.modelId}", invoked "${model}"` +
          ` — single-node execute path`
        );
      }
    }

    // Authority before I/O: containment and execution binding are proven
    // before the sub-agent process starts, not after its output exists.
    this.assertOutputAuthority(effectiveSpec.nodeId);
    const invocationCallId = this.admitInvocation(executionId, effectiveSpec.nodeId);

    const startMs = Date.now();

    this.auditLog?.append("NODE_STARTED", executionId, {
      node_id: effectiveSpec.nodeId,
      ...(invocationCallId !== undefined ? { invocation_call_id: invocationCallId } : {}),
      node_name: effectiveSpec.nodeName,
      node_type: effectiveSpec.nodeType,
      model,
      model_source: modelSource,
      executor_type: this.executorTypeOf(executor),
    });

    let raw: string | ExecutorResult;
    try {
      raw = await executor(effectiveSpec.contextPrompt ?? effectiveSpec.description, tools, model);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      if (!(err instanceof CancellationAdmissionBlockedError)) {
        this.settleInvocation(
          executionId,
          invocationCallId,
          effectiveSpec.nodeId,
          "failed",
          "spawn_failed",
          { kind: "executor_error", message: error },
        );
      }
      this.auditLog?.append("NODE_FAILED", executionId, {
        node_id: effectiveSpec.nodeId,
        node_name: effectiveSpec.nodeName,
        error,
        ...(invocationCallId !== undefined ? { invocation_call_id: invocationCallId } : {}),
      });
      throw new Error(`Node ${effectiveSpec.nodeId} failed: ${error}`);
    }

    this.settleInvocation(
      executionId,
      invocationCallId,
      effectiveSpec.nodeId,
      "completed",
      "exited_and_closed",
      { kind: "executor_returned", ok: true },
    );

    const { output, inputTokens, outputTokens, tokensUsed, tokensEstimated } =
      resolveTokens(raw);

    const durationMs = Date.now() - startMs;
    const outputPath = this.saveOutput(effectiveSpec.nodeId, output);

    this.auditLog?.append("NODE_COMPLETED", executionId, {
      node_id: effectiveSpec.nodeId,
      ...(invocationCallId !== undefined ? { invocation_call_id: invocationCallId } : {}),
      node_name: effectiveSpec.nodeName,
      tokens_used: tokensUsed,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      tokens_estimated: tokensEstimated,
      duration_seconds: Math.round(durationMs / 1000),
      output_preview: output.slice(0, 200),
      // Artifact evidence (C16, C18). Without these an event is STATE-ONLY and
      // may never be treated as naming an authoritative artifact. The digest
      // binds the event to the exact bytes, so a substituted file is detected.
      output_path: outputPath,
      output_sha256: createHash("sha256").update(output, "utf8").digest("hex"),
      output_bytes: Buffer.byteLength(output, "utf8"),
    });

    this.ledger?.record({
      nodeId: effectiveSpec.nodeId,
      nodeType: effectiveSpec.nodeType,
      tokensUsed,
      durationMs,
      timestamp: new Date().toISOString(),
    });

    const audit = await this.runAuditPipeline(effectiveSpec, output, executionId);

    // Record this node's output so later nodes can be checked against it.
    this.completedOutputs.push({ nodeId: effectiveSpec.nodeId, output });

    return {
      nodeId: effectiveSpec.nodeId,
      output,
      durationMs,
      outputPath,
      auditPassed: audit.passed,
      auditFailures: audit.static.checks_failed,
      inputTokens,
      outputTokens,
      tokensUsed,
      tokensEstimated,
      audit,
      remediation: audit.remediation,
    };
  }

  /**
   * v3.2 multi-agent entry point: run a node per its NodeExecutionPlan, merge the
   * sub-agent outputs into ONE output, then run the EXISTING three-layer audit
   * pipeline on the merged result (intermediate rounds/slices are never audited).
   *
   * For `strategy: "single"` this delegates straight to execute(), so the v3.1
   * path and its tests are completely unaffected (backward compatible).
   */
  async executePlan(node: DAGNode, plan: NodeExecutionPlan, executionId: string): Promise<SubAgentResult> {
    const authoritativeNode = this.authoritativeWorkerNode(node.id, node.type);
    const effectiveNode = authoritativeNode ?? node;
    if (this.decision && effectiveNode.executionPlan?.strategy === "moa") {
      throw new Error("decision_incomplete: MoA strategy cannot execute under policy enforcement — no approved per-sub-task model identity");
    }
    // A governed multi-agent call is rebuilt from the persisted graph node.
    // The caller's plan is only an expected-value carrier at this boundary.
    const effectivePlan = authoritativeNode && this.decision
      ? buildNodeExecutionPlan(authoritativeNode)
      : plan;

    // F-5: MoA has no per-sub-task approved model — reject with authority error.
    if (this.decision && effectivePlan.strategy === "moa") {
      throw new Error("decision_incomplete: MoA strategy cannot execute under policy enforcement — no approved per-sub-task model identity");
    }

    const authoritativeNodeType = effectiveNode.type;

    // SEC-1B-2: preserve the accepted F-5 authority rejection above, then
    // refuse direct-library MoA calls before any plan-dependent work or I/O.
    if (effectivePlan.strategy === "moa") {
      assertCapabilityEnabled("moa", "SubAgentBridge.executePlan");
    }

    // A1 (2026-11-15 remediation): the approved decision authorizes exactly
    // one worker process per node. Any other strategy would start workers the
    // approval never named, so a governed dispatch of one is refused here,
    // before any spawn or I/O. Independent DAG nodes are unaffected: they still
    // run in parallel waves up to the decision's concurrency ceiling.
    if (this.decision && effectivePlan.strategy !== "single") {
      throw new Error(
        `decision_incomplete: strategy "${effectivePlan.strategy}" cannot execute under policy enforcement — ` +
          "the approved decision authorizes exactly one worker per node"
      );
    }

    // CS-04 §5: when a PolicyDecision is present, the decision's pinned modelId
    // is the authority — do not let node.preferredModel compete with it.
    const spec: SubAgentSpec = {
      nodeId: effectiveNode.id,
      nodeName: effectiveNode.name,
      nodeType: authoritativeNodeType,
      contextPrompt: node.description,
      description: effectiveNode.description,
      ...(effectiveNode.preferredModel !== undefined && !this.decision ? { model: effectiveNode.preferredModel } : {}),
    };

    // Single strategy is exactly today's behavior.
    if (effectivePlan.strategy === "single") {
      return this.execute(spec, executionId);
    }

    // Grant inheritance (§1.6): every sub-agent of this node shares the node's
    // PolicyGate-filtered tools and resolved model — no sub-agent can widen them.
    const resolution = this.resolvePolicy(node.id, authoritativeNodeType);
    const nodePolicy = effectiveNodePolicy(resolution);
    const tools = authoritativeNode && this.decision
      ? [...capabilityEnvelopeForNode(authoritativeNode, this.decision).allowedTools]
      : this.decision
        ? filterToolsByResolution(resolveAllowlist(authoritativeNodeType), resolution)
        : [];
    const { model } = this.resolveNodeModel(node.id, authoritativeNodeType, spec.model);
    const executor = this.resolveExecutor(nodePolicy);

    // Authority before I/O — same rule as the single-node path, and it matters
    // more here because a multi-agent node spawns several sub-agents.
    this.assertOutputAuthority(node.id);
    const g2AuditLog = this.g2AuditEnabled() ? this.auditLog : undefined;
    if (g2AuditLog !== undefined) {
      ensureCoverageAnchor(g2AuditLog, executionId, {
        run_id: this.bridgeRunId(),
        role: "task_executor",
        node_id: node.id,
      });
    }

    const startMs = Date.now();

    let outputs: SubAgentRunOutput[];
    try {
      switch (effectivePlan.strategy) {
        case "parallel-split":
          outputs = await this.runParallelSplit(effectiveNode, effectivePlan, tools, model, executor, executionId);
          break;
        case "sequential-pipeline":
          outputs = await this.runSequentialPipeline(effectiveNode, effectivePlan, tools, model, executor, executionId);
          break;
        case "debate":
          outputs = await this.runDebate(effectiveNode, effectivePlan, tools, model, executor, executionId);
          break;
        case "moa":
          outputs = await this.runMoA(effectiveNode, effectivePlan, tools, model, executor, executionId);
          break;
        default: {
          // Exhaustiveness guard — unreachable for a valid strategy.
          const never: never = effectivePlan.strategy;
          throw new Error(`Unknown intra-node strategy: ${String(never)}`);
        }
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      // runMoA already appended NODE_FAILED with quorum details; avoid double-append.
      if (!(err instanceof Error && err.message.includes("moa quorum not met"))) {
        this.auditLog?.append("NODE_FAILED", executionId, {
          node_id: effectiveNode.id,
          node_name: effectiveNode.name,
          error,
        });
      }
      throw new Error(`Node ${effectiveNode.id} failed: ${error}`);
    }

    // For MoA, resolve the aggregator model (P6: ∉ proposer tiers).
    const aggregatorModel = effectivePlan.strategy === "moa"
      ? resolveAggregatorModel(outputs.map(o => {
          // Look up the proposer model from the subTask's resolved model; fall back to bridge model.
          const subIdx = effectivePlan.subTasks.findIndex(s => s.subId === o.subId);
          const nodePolicy = effectiveNodePolicy(this.resolvePolicy(effectiveNode.id, effectiveNode.type));
          return subIdx >= 0
            ? resolveProposerModel(effectivePlan.subTasks[subIdx]!, subIdx, nodePolicy, this.model)
            : this.model;
          }))
      : undefined;

    // Merge the sub-agent outputs into the node's single output.
    const merged = await this.mergeNodeOutputs(outputs, effectivePlan, spec, tools, model, executor, aggregatorModel);

    // Token accounting: sum of all sub-agent rounds/slices.
    const inputTokens = outputs.reduce((s, o) => s + o.inputTokens, 0);
    const outputTokens = outputs.reduce((s, o) => s + o.outputTokens, 0);
    const tokensUsed = outputs.reduce((s, o) => s + o.tokensUsed, 0);
    const tokensEstimated = outputs.some(o => o.tokensEstimated);

    const durationMs = Date.now() - startMs;
    const outputPath = this.saveOutput(effectiveNode.id, merged);

    this.auditLog?.append("NODE_COMPLETED", executionId, {
      node_id: effectiveNode.id,
      node_name: effectiveNode.name,
      tokens_used: tokensUsed,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      tokens_estimated: tokensEstimated,
      duration_seconds: Math.round(durationMs / 1000),
      // Artifact evidence (C16, C18) — see the single-node path above.
      output_path: outputPath,
      output_sha256: createHash("sha256").update(merged, "utf8").digest("hex"),
      output_bytes: Buffer.byteLength(merged, "utf8"),
      output_preview: merged.slice(0, 200),
      strategy: effectivePlan.strategy,
      sub_agent_count: outputs.length,
      ...(effectivePlan.strategy === "moa" ? {
        proposer_count: effectivePlan.subTasks.length,
        proposers_succeeded: outputs.length,
        aggregator_model: aggregatorModel,
      } : {}),
    });

    this.ledger?.record({
      nodeId: effectiveNode.id,
      nodeType: effectiveNode.type,
      tokensUsed,
      durationMs,
      timestamp: new Date().toISOString(),
    });

    // The three-layer audit runs ONCE, on the merged output (unchanged pipeline).
    const audit = await this.runAuditPipeline(spec, merged, executionId);
    this.completedOutputs.push({ nodeId: effectiveNode.id, output: merged });

    if (effectivePlan.strategy === "parallel-split" && audit.passed) {
      this.maybeSaveSplitPattern(effectiveNode, effectivePlan, outputs, executionId);
    }

    return {
      nodeId: effectiveNode.id,
      output: merged,
      durationMs,
      outputPath,
      auditPassed: audit.passed,
      auditFailures: audit.static.checks_failed,
      inputTokens,
      outputTokens,
      tokensUsed,
      tokensEstimated,
      audit,
      remediation: audit.remediation,
    };
  }

  // ── Intra-node strategy runners (v3.2) ──────────────────────────────────────

  /**
   * parallel-split: N disjoint-scope sub-agents run concurrently (bounded by
   * plan.maxConcurrency). Scopes are verified non-overlapping BEFORE dispatch
   * (P1) so two agents never write the same file under a shared write grant.
   */
  private async runParallelSplit(
    node: DAGNode,
    plan: NodeExecutionPlan,
    tools: string[],
    model: string,
    executor: AgentExecutor,
    executionId: string
  ): Promise<SubAgentRunOutput[]> {
    const scopeCheck = verifyDisjointScopes(plan.subTasks);
    if (!scopeCheck.valid) {
      throw new Error(`parallel-split scopes overlap: ${scopeCheck.conflicts.join("; ")}`);
    }

    const subs = plan.subTasks;
    const total = subs.length;
    const limit = Math.max(1, Math.min(plan.maxConcurrency, total));
    const results: SubAgentRunOutput[] = new Array(total);
    let next = 0;

    const worker = async (): Promise<void> => {
      for (;;) {
        const i = next++;
        if (i >= total) break;
        const sub = subs[i]!;
        results[i] = await this.dispatchRound(
          node.id, node.type, sub, i + 1, total, sub.description, tools, model, executor, executionId
        );
      }
    };

    await Promise.all(Array.from({ length: limit }, () => worker()));
    return results;
  }

  /**
   * sequential-pipeline: each round refines the previous via a RoundHandoff.
   * Before every round the cumulative token usage is checked against the plan's
   * budget; on overrun the loop stops and the completed rounds are merged (§12).
   */
  private async runSequentialPipeline(
    node: DAGNode,
    plan: NodeExecutionPlan,
    tools: string[],
    model: string,
    executor: AgentExecutor,
    executionId: string
  ): Promise<SubAgentRunOutput[]> {
    const outputs: SubAgentRunOutput[] = [];
    let usedTokens = 0;

    for (let r = 1; r <= plan.rounds; r++) {
      if (this.budgetExceeded(node, plan, usedTokens, outputs.length, executionId)) {
        this.checkpointOnBudgetExceeded(node, plan, outputs, usedTokens, executionId, (rr) =>
          this.sequentialRoundSpec(node, plan, rr)
        );
        break;
      }

      const sub = this.sequentialRoundSpec(node, plan, r);
      const prev = outputs[outputs.length - 1];
      const prompt = prev
        ? `${this.buildHandoff(prev, plan.handoff)}\n\nNow, as the ${sub.role}: ${sub.description}`
        : sub.description;

      const out = await this.dispatchRound(node.id, node.type, sub, r, plan.rounds, prompt, tools, model, executor, executionId);
      usedTokens += out.tokensUsed;
      outputs.push(out);
    }

    return outputs;
  }

  /** The sub-task for sequential-pipeline round `r` — explicit annotation, or a drafter/reviser default. */
  private sequentialRoundSpec(node: DAGNode, plan: NodeExecutionPlan, r: number): SubTaskSpec {
    return plan.subTasks[r - 1] ?? {
      subId: `${node.id}.r${r}`,
      scope: [],
      role: (r === 1 ? "drafter" : "reviser") as SubAgentRole,
      description: node.description,
    };
  }

  /**
   * debate: adversarial rounds (propose → critique → defend). The critic is a
   * distinct declarative role; its executable model is the node model already
   * resolved by the governing path. The terminal synthesizer is the merge step
   * (mergeStrategy), not a round.
   */
  private async runDebate(
    node: DAGNode,
    plan: NodeExecutionPlan,
    tools: string[],
    model: string,
    executor: AgentExecutor,
    executionId: string
  ): Promise<SubAgentRunOutput[]> {
    const outputs: SubAgentRunOutput[] = [];
    let usedTokens = 0;

    for (let r = 1; r <= plan.rounds; r++) {
      if (this.budgetExceeded(node, plan, usedTokens, outputs.length, executionId)) {
        this.checkpointOnBudgetExceeded(node, plan, outputs, usedTokens, executionId, (rr) =>
          this.debateRoundSpec(node, plan, rr)
        );
        break;
      }

      const sub = this.debateRoundSpec(node, plan, r);
      const prev = outputs[outputs.length - 1];
      const prompt = prev
        ? `${this.buildHandoff(prev, plan.handoff)}\n\nAs the ${sub.role}: ${sub.description}`
        : sub.description;

      // P6's independent-critic preference is a declarative plan signal only.
      // The executable identity remains the model already resolved for this
      // node. A critic must never derive a second model after PolicyGate.
      const roundModel = model;

      const out = await this.dispatchRound(node.id, node.type, sub, r, plan.rounds, prompt, tools, roundModel, executor, executionId);
      usedTokens += out.tokensUsed;
      outputs.push(out);
    }

    return outputs;
  }

  /** The sub-task for debate round `r` — explicit annotation, or a defender/critic default. */
  private debateRoundSpec(node: DAGNode, plan: NodeExecutionPlan, r: number): SubTaskSpec {
    return plan.subTasks[r - 1] ?? {
      subId: `${node.id}.r${r}`,
      scope: [],
      role: (r % 2 === 0 ? "critic" : "defender") as SubAgentRole,
      description: node.description,
    };
  }

  /**
   * moa: N proposers run the SAME task on DIFFERENT models concurrently.
   * Quorum: ≥2 of N must succeed; below quorum → NODE_FAILED (reason "moa_quorum").
   * P6 (writer≠reviewer): each proposer gets a distinct model via rotation;
   * the aggregator model is resolved separately in executePlan via resolveAggregatorModel.
   */
  private async runMoA(
    node: DAGNode,
    plan: NodeExecutionPlan,
    tools: string[],
    _model: string,
    executor: AgentExecutor,
    executionId: string
  ): Promise<SubAgentRunOutput[]> {
    const nodePolicy = effectiveNodePolicy(this.resolvePolicy(node.id, node.type));
    const total = plan.subTasks.length;

    // Resolve per-proposer models (deterministic, P2).
    const proposerModels = plan.subTasks.map((sub, i) =>
      resolveProposerModel(sub, i, nodePolicy, this.model)
    );

    // Dispatch all proposers concurrently; use allSettled so one failure doesn't abort the rest.
    const settled = await Promise.allSettled(
      plan.subTasks.map((sub, i) =>
        this.dispatchRound(
          node.id,
          node.type,
          sub,
          i + 1,
          total,
          sub.description,
          tools,
          proposerModels[i]!,
          executor,
          executionId,
          proposerModels[i]
        )
      )
    );

    const fulfilled = settled
      .filter((r): r is PromiseFulfilledResult<SubAgentRunOutput> => r.status === "fulfilled")
      .map(r => r.value);

    if (fulfilled.length < 2) {
      this.auditLog?.append("NODE_FAILED", executionId, {
        node_id: node.id,
        node_name: node.name,
        error: `moa quorum not met (${fulfilled.length} of ${total} proposers succeeded)`,
        reason: "moa_quorum",
        proposers_succeeded: fulfilled.length,
        proposer_count: total,
      });
      throw new Error(`Node ${node.id} failed: moa quorum not met (${fulfilled.length}/${total})`);
    }

    return fulfilled;
  }

  // ── Intra-node helpers (v3.2) ───────────────────────────────────────────────

  /**
   * Dispatch one round/slice through the injectable executor, bracketed by
   * NODE_ROUND_STARTED / NODE_ROUND_COMPLETED audit events.
   */
  private async dispatchRound(
    nodeId: string,
    nodeType: string,
    sub: SubTaskSpec,
    round: number,
    totalRounds: number,
    prompt: string,
    tools: string[],
    model: string,
    executor: AgentExecutor,
    executionId: string,
    proposerModel?: string
  ): Promise<SubAgentRunOutput> {
    // R-5/F-6: assert model identity before dispatch using the real nodeType.
    if (this.decision) {
      const res = resolveNodePolicy(this.decision, nodeId, nodeType);
      if (res.status === "granted" && res.policy.modelId && model !== res.policy.modelId) {
        throw new Error(`model_identity_mismatch: approved "${res.policy.modelId}", invoked "${model}" in NODE_ROUND_STARTED`);
      }
    }

    const invocationCallId = this.admitInvocation(executionId, nodeId, "task_executor");
    this.auditLog?.append("NODE_ROUND_STARTED", executionId, {
      node_id: nodeId,
      ...(invocationCallId !== undefined ? { invocation_call_id: invocationCallId } : {}),
      round,
      total_rounds: totalRounds,
      role: sub.role,
      executor_type: this.executorTypeOf(executor),
      ...(proposerModel !== undefined ? { proposer_model: proposerModel } : {}),
      // F-6: add decision_id and approved_model_id
      ...(this.decision ? {
        decision_id: (this.decision as PolicyDecision & { decisionId?: string }).decisionId,
        approved_model_id: (() => {
          const res = resolveNodePolicy(this.decision!, nodeId, nodeType);
          return res.status === "granted" ? res.policy.modelId : model;
        })(),
      } : {}),
    });

    let raw: string | ExecutorResult;
    try {
      raw = await executor(prompt, tools, model);
    } catch (error) {
      if (!(error instanceof CancellationAdmissionBlockedError)) {
        this.settleInvocation(
          executionId,
          invocationCallId,
          nodeId,
          "failed",
          "spawn_failed",
          { kind: "executor_error", message: error instanceof Error ? error.message : String(error) },
        );
      }
      throw error;
    }
    const t = resolveTokens(raw);
    this.settleInvocation(
      executionId,
      invocationCallId,
      nodeId,
      "completed",
      "exited_and_closed",
      { kind: "executor_returned", ok: true },
    );

    this.auditLog?.append("NODE_ROUND_COMPLETED", executionId, {
      node_id: nodeId,
      ...(invocationCallId !== undefined ? { invocation_call_id: invocationCallId } : {}),
      round,
      output_size: t.output.length,
      tokens_used: t.tokensUsed,
    });

    return {
      subId: sub.subId,
      role: sub.role,
      output: t.output,
      inputTokens: t.inputTokens,
      outputTokens: t.outputTokens,
      tokensUsed: t.tokensUsed,
      tokensEstimated: t.tokensEstimated,
    };
  }

  /**
   * Budget guard (§12): when cumulative usage has reached the plan's tokenBudget
   * and at least one round has completed, write BUDGET_EXCEEDED and signal the
   * caller to stop adding rounds and merge what completed. Never an immediate
   * fail — the completed rounds still merge and get audited.
   */
  private budgetExceeded(
    node: DAGNode,
    plan: NodeExecutionPlan,
    usedTokens: number,
    completedRounds: number,
    executionId: string
  ): boolean {
    if (plan.tokenBudget <= 0) return false;
    if (usedTokens < plan.tokenBudget) return false;
    if (completedRounds === 0) return false; // always run at least one round
    this.auditLog?.append("BUDGET_EXCEEDED", executionId, {
      node_id: node.id,
      budget_tokens: plan.tokenBudget,
      used_tokens: usedTokens,
      completed_rounds: completedRounds,
      planned_rounds: plan.rounds,
      action: "merge_and_continue",
    });
    return true;
  }

  /**
   * Checkpoint & resume (§14): in addition to the unchanged §12 merge-and-continue
   * behavior, persist the completed rounds and the remaining round specs so a
   * future session can pick up exactly where this one stopped.
   */
  private checkpointOnBudgetExceeded(
    node: DAGNode,
    plan: NodeExecutionPlan,
    outputs: SubAgentRunOutput[],
    usedTokens: number,
    executionId: string,
    roundSpec: (round: number) => SubTaskSpec
  ): void {
    const completedRounds: CheckpointCompletedRound[] = outputs.map((o, i) => ({
      round: i + 1,
      role: o.role,
      output: o.output,
      tokensUsed: o.tokensUsed,
      completedAt: new Date().toISOString(),
    }));
    const pendingSubAgents: SubTaskSpec[] = [];
    for (let r = outputs.length + 1; r <= plan.rounds; r++) {
      pendingSubAgents.push(roundSpec(r));
    }

    const checkpoint: NodeCheckpoint = {
      version: 1,
      nodeId: node.id,
      executionId,
      strategy: plan.strategy,
      completedRounds,
      completedSubAgents: [],
      nextRound: outputs.length + 1,
      pendingSubAgents,
      tokensBudget: plan.tokenBudget,
      tokensUsed: usedTokens,
      savedAt: new Date().toISOString(),
      reason: "budget_exhausted",
    };
    this.checkpointStore.saveCheckpoint(checkpoint);
    const checkpointPath = this.checkpointStore.pathFor(executionId, node.id);

    this.auditLog?.append("CHECKPOINT_SAVED", executionId, {
      node_id: node.id,
      execution_id: executionId,
      reason: "budget_exhausted",
      completed_rounds: completedRounds.length,
      pending_rounds: pendingSubAgents.length,
      checkpoint_path: checkpointPath,
    });
  }

  /**
   * Resume a checkpointed node (§14): replay its completed rounds, then dispatch
   * the remaining round specs against `checkpoint.tokensBudget + additionalBudget`.
   * Completed rounds are reused as-is — P3 ("fresh reviewer on re-audit") applies
   * to retries, not to resuming already-approved planned work. If the additional
   * budget still isn't enough to finish, a new checkpoint is saved (same as the
   * original §12 behavior) rather than failing.
   */
  async resumeFromCheckpoint(checkpoint: NodeCheckpoint, additionalBudget: number): Promise<ResumeResult> {
    assertCapabilityEnabled("checkpointResume", "SubAgentBridge.resumeFromCheckpoint");

    const { nodeId, executionId } = checkpoint;
    if (executionId !== this.executionId) {
      throw new Error(
        `checkpoint resume authority refused: checkpoint execution "${executionId}" differs from bridge execution "${this.executionId}"`,
      );
    }
    if (!this.authoritativeProjectContext || !this.authoritativeRunId) {
      throw new Error(
        "checkpoint resume requires a persisted RunRecord/PlanGraph authority source",
      );
    }
    const source = loadAuthoritativeWorkerSource(
      { projectContext: this.authoritativeProjectContext, runId: this.authoritativeRunId },
      executionId,
    );
    if (!source.ok) {
      throw new Error(
        `checkpoint resume authority refused (${source.code}): ${source.reason}`,
      );
    }
    if (!source.source.plan.nodes.some(node => node.id === nodeId)) {
      throw new Error(
        `checkpoint resume authority refused: node "${nodeId}" is absent from the authoritative PlanGraph`,
      );
    }
    this.plan = source.source.plan;
    this.decision = source.source.decision;

    this.auditLog?.append("CHECKPOINT_RESUMED", executionId, {
      node_id: nodeId,
      execution_id: executionId,
      resumed_from_round: checkpoint.nextRound,
      previous_tokens_used: checkpoint.tokensUsed,
      additional_budget: additionalBudget,
    });

    // NodeCheckpoint carries no node type; "unknown" only shapes the DENY_ALL
    // floor's metadata, never a grant.
    const resolution = this.resolvePolicy(nodeId, "unknown");
    const nodePolicy = effectiveNodePolicy(resolution);
    const tools = filterToolsByResolution(ALL_TOOLS, resolution);
    const { model } = this.resolveNodeModel(nodeId, "unknown", undefined);
    const executor = this.resolveExecutor(nodePolicy);
    const newBudget = checkpoint.tokensBudget + additionalBudget;

    const outputs: SubAgentRunOutput[] = checkpoint.completedRounds.map((r) => ({
      subId: `${nodeId}.r${r.round}`,
      role: r.role,
      output: r.output,
      inputTokens: 0,
      outputTokens: r.tokensUsed,
      tokensUsed: r.tokensUsed,
      tokensEstimated: false,
    }));
    let usedTokens = checkpoint.tokensUsed;

    const remaining = [...checkpoint.pendingSubAgents];
    const totalRounds = checkpoint.nextRound - 1 + remaining.length;
    let stillPending: SubTaskSpec[] = [];

    for (let i = 0; i < remaining.length; i++) {
      if (usedTokens >= newBudget && outputs.length > 0) {
        stillPending = remaining.slice(i);
        break;
      }
      const sub = remaining[i]!;
      const round = checkpoint.nextRound + i;
      const prev = outputs[outputs.length - 1];
      const prompt = prev
        ? `${this.buildHandoff(prev, "structured_summary")}\n\nNow, as the ${sub.role}: ${sub.description}`
        : sub.description;

      // NodeCheckpoint carries no node type; "unknown" is safe here — resolveNodePolicy
      // uses nodeId as the lookup key; nodeType only shapes DENY_ALL-floor metadata.
      const out = await this.dispatchRound(nodeId, "unknown", sub, round, totalRounds, prompt, tools, model, executor, executionId);
      usedTokens += out.tokensUsed;
      outputs.push(out);
    }

    const merged = outputs.length > 0 ? outputs[outputs.length - 1]!.output : "";

    if (stillPending.length > 0) {
      const completedRounds: CheckpointCompletedRound[] = outputs.map((o, i) => ({
        round: i + 1,
        role: o.role,
        output: o.output,
        tokensUsed: o.tokensUsed,
        completedAt: new Date().toISOString(),
      }));
      const reCheckpoint: NodeCheckpoint = {
        version: 1,
        nodeId,
        executionId,
        strategy: checkpoint.strategy,
        completedRounds,
        completedSubAgents: [],
        nextRound: outputs.length + 1,
        pendingSubAgents: stillPending,
        tokensBudget: newBudget,
        tokensUsed: usedTokens,
        savedAt: new Date().toISOString(),
        reason: "budget_exhausted",
      };
      this.checkpointStore.saveCheckpoint(reCheckpoint);
      const checkpointPath = this.checkpointStore.pathFor(executionId, nodeId);

      this.auditLog?.append("CHECKPOINT_SAVED", executionId, {
        node_id: nodeId,
        execution_id: executionId,
        reason: "budget_exhausted",
        completed_rounds: completedRounds.length,
        pending_rounds: stillPending.length,
        checkpoint_path: checkpointPath,
      });

      return { nodeId, executionId, output: merged, tokensUsed: usedTokens, completed: false, checkpointPath };
    }

    this.checkpointStore.deleteCheckpoint(executionId, nodeId);
    return { nodeId, executionId, output: merged, tokensUsed: usedTokens, completed: true };
  }

  /** Compose the context a round hands to the next, per the plan's handoff mode. */
  private buildHandoff(prev: SubAgentRunOutput, handoff: RoundHandoff): string {
    const body = handoff === "structured_summary" ? this.summarize(prev.output) : prev.output;
    return `Previous round (${prev.role}) produced:\n${body}`;
  }

  /** Compact a long prior output so a handoff survives the context budget. */
  private summarize(text: string): string {
    const MAX = 1200;
    return text.length <= MAX ? text : `${text.slice(0, MAX)}\n…[summarized: ${text.length} chars total]`;
  }

  /**
   * Pick the executor backing a sub-agent call (design §15.6). When an Omnigent
   * backend is configured and `executorMode` permits ("omnigent" or "auto"), it
   * wins; otherwise the default `claudeCliExecutor` path runs — exactly today's
   * behavior. Runs per sub-agent, so mixed-mode (some nodes via Omnigent, some
   * direct) falls out for free. `nodePolicy` is reserved for future per-node
   * harness routing (§15.5) and does not yet alter the claude-vs-omnigent choice.
   */
  private resolveExecutor(_nodePolicy?: NodePolicy): AgentExecutor {
    if (this.omnigentExecutor && this.executorMode !== "claude") {
      return this.omnigentExecutor;
    }
    return this.executor;
  }

  /** Audit tag for which backend an executor is (§15 — logged on NODE_STARTED). */
  private executorTypeOf(executor: AgentExecutor): "claude" | "omnigent" {
    return executor === this.omnigentExecutor ? "omnigent" : "claude";
  }

  /**
   * Merge sub-agent outputs into one node output. For a sequential-pipeline with
   * `concat`, the final round IS the output (§1.3); otherwise delegate to the
   * merge-agent (concat / synthesize / vote).
   */
  private async mergeNodeOutputs(
    outputs: SubAgentRunOutput[],
    plan: NodeExecutionPlan,
    spec: SubAgentSpec,
    tools: string[],
    model: string,
    executor: AgentExecutor,
    aggregatorModel?: string
  ): Promise<string> {
    if (outputs.length === 0) return "";
    if (outputs.length === 1) return outputs[0]!.output;

    if (plan.strategy === "sequential-pipeline" && plan.mergeStrategy === "concat") {
      return outputs[outputs.length - 1]!.output;
    }

    const inputs: SubAgentOutput[] = outputs.map(o => ({
      subId: o.subId,
      output: o.output,
      role: o.role,
      tokensUsed: o.tokensUsed,
    }));

    // MoA (P6): use the aggregator model (∉ proposer tiers); otherwise the node model.
    const mergeModel = plan.strategy === "moa" && aggregatorModel !== undefined
      ? aggregatorModel
      : model;

    const scorer = this.buildVoteScorer(spec);
    return mergeOutputs(inputs, plan.mergeStrategy, {
      executor,
      ...(scorer !== undefined ? { scorer } : {}),
      nodeType: spec.nodeType,
      taskDescription: spec.description,
      model: mergeModel,
      tools,
    });
  }

  /**
   * The audit judge is not a candidate selector. No implicit adapter is
   * allowed: vote therefore receives no scorer unless an authorized scorer is
   * supplied through the merge contract itself, and merge-agent fails closed.
   */
  private buildVoteScorer(_spec: SubAgentSpec): CandidateScorer | undefined {
    return undefined;
  }

  /**
   * SplitPattern learning (design §13.3): after a `parallel-split` node passes
   * its audit, check whether the split was both well-aligned (§13.2) and
   * high-quality (Gold-or-better, reusing the same BADGE_THRESHOLDS.Gold gate as
   * the whole-DAG P4 learner). Only then is the partition worth remembering —
   * a Gold run with misaligned parts, or a well-aligned but sub-Gold run, never
   * pollutes the pattern store.
   */
  private maybeSaveSplitPattern(
    node: DAGNode,
    plan: NodeExecutionPlan,
    outputs: SubAgentRunOutput[],
    executionId: string
  ): void {
    if (!this.patternStore || !this.auditLog) return;

    const subAgentOutputs: SubAgentOutput[] = outputs.map(o => ({
      subId: o.subId,
      output: o.output,
      role: o.role,
      tokensUsed: o.tokensUsed,
    }));
    const alignment = scoreAlignment(subAgentOutputs);
    const quality = scoreExecution(executionId, this.auditLog);

    if (
      alignment.score < 80 ||
      quality.score < BADGE_THRESHOLDS.Gold ||
      !isLearningEligible(quality.verificationState)
    ) return;

    const pattern: SplitPattern = {
      type: "split_pattern",
      id: `split_${executionId}_${node.id}`,
      taskType: node.type,
      goalFingerprint: extractKeywords(node.description),
      splitStrategy: plan.subTasks.map(t => ({
        subId: t.subId,
        scope: t.scope,
        role: t.role,
        description: t.description,
      })),
      alignmentScore: alignment.score,
      qualityScore: quality.score,
      tokenCost: outputs.reduce((s, o) => s + o.tokensUsed, 0),
      reuseCount: 0,
      extractedAt: new Date().toISOString(),
      executionId,
    };

    this.patternStore.saveSplitPattern(pattern);
    this.auditLog.append("SPLIT_PATTERN_SAVED", executionId, {
      pattern_id: pattern.id,
      alignment_score: pattern.alignmentScore,
      quality_score: pattern.qualityScore,
      task_type: pattern.taskType,
      sub_agent_count: outputs.length,
      execution_id: executionId,
    });
  }

  /**
   * Prepare an execution (P4 strategy adaptation). Before any node runs, look up
   * the best matching learned pattern; if it is trusted enough, apply its
   * adapted strategy to the plan in place (downgrade approval levels, set agent
   * hints) and log STRATEGY_ADAPTED. Returns the applied strategy, or null when
   * no adaptation applies (no plan/store, no match, or insufficient reuse).
   */
  async startExecution(executionId: string): Promise<AdaptedStrategy | null> {
    if (!isCapabilityEnabled("learnedPatternReuse")) return null;
    if (!this.plan || !this.patternStore) return null;

    const strategy = adaptStrategy(this.plan.goal, this.plan, this.patternStore);
    if (!strategy) return null;

    applyAdaptedStrategy(this.plan, strategy);

    this.auditLog?.append("STRATEGY_ADAPTED", executionId, {
      pattern_id: strategy.patternId,
      similarity: strategy.similarity,
      reuse_count: strategy.reuseCount,
      quality_score: strategy.qualityScore,
      approval_overrides: strategy.approvalOverrides,
      agent_preferences: strategy.agentPreferences,
      reason: strategy.reason,
    });

    return strategy;
  }

  /**
   * Finalise an execution: write EXECUTION_COMPLETED, then run the P4 learning
   * loop. If the run scores Gold or better (≥ BADGE_THRESHOLDS.Gold) and a plan
   * and pattern store are configured, distil a reusable pattern and save it
   * (dedup keeps a single entry per similar task). Below Gold, the store is
   * left untouched so low-quality runs don't pollute it.
   */
  async completeExecution(executionId: string): Promise<CompleteExecutionResult> {
    const log = this.auditLog;
    if (!log) {
      throw new Error("completeExecution requires an audit log");
    }

    // Aggregate totals from the per-node events for the EXECUTION_COMPLETED record.
    const events = log.read(executionId);
    let totalTokens = 0;
    let nodesCompleted = 0;
    let nodesFailed = 0;
    for (const event of events) {
      if (event.event === "NODE_COMPLETED") {
        nodesCompleted++;
        totalTokens += (event as typeof event & { tokens_used?: number }).tokens_used ?? 0;
      } else if (event.event === "NODE_FAILED") {
        nodesFailed++;
      }
    }
    const durationSeconds = events.length > 0
      ? Math.round((new Date(events[events.length - 1]!.ts).getTime() - new Date(events[0]!.ts).getTime()) / 1000)
      : 0;

    const terminal = appendRunTerminal(log, "EXECUTION_COMPLETED", executionId, {
      total_tokens: totalTokens,
      duration_seconds: durationSeconds,
      nodes_completed: nodesCompleted,
      nodes_failed: nodesFailed,
    });

    const score = scoreExecution(executionId, log);
    if (terminal === null) return { executionId, score, learned: false };

    // P4: learn from Gold-or-better runs only.
    if (
      isPatternExtractionEligible(score) &&
      this.plan &&
      this.patternStore
    ) {
      const pattern = extractPattern(executionId, log, this.plan);
      const result = this.patternStore.save(pattern);
      return { executionId, score, learned: true, action: result.action };
    }

    // Convergence guard: a sub-Gold run on a matching task resets its adaptation
    // streak so any previously-applied approval downgrade reverts (P4).
    let adaptationReset = false;
    if (this.plan && this.patternStore) {
      const existing = this.patternStore.findLearnedPattern(this.plan.goal);
      if (existing && existing.pattern.reuseCount > 0) {
        adaptationReset = this.patternStore.resetAdaptation(this.plan.goal);
      }
    }

    return { executionId, score, learned: false, adaptationReset };
  }

  /**
   * Three-layer post-node audit (P5): Static → LLM Judge → Consistency.
   * Each layer gates the next; the first failure writes AUDIT_FAIL and resolves
   * a remediation decision. Passing layers write AUDIT_PASS tagged by layer.
   */
  private async runAuditPipeline(
    spec: SubAgentSpec,
    output: string,
    executionId: string
  ): Promise<AuditPipelineResult> {
    const layersRun: AuditLayer[] = [];

    // ── Layer 1: Static (deterministic, free) ──────────────────────────────
    layersRun.push("static");
    const staticResult = runStaticAudit(output, spec.nodeType);
    if (!staticResult.passed) {
      const remediation = remediate(
        spec.nodeId, spec.nodeType, output, [], staticResult.checks_failed, [],
      );
      this.auditLog?.append("AUDIT_FAIL", executionId, {
        node_id: spec.nodeId,
        audit_layer: "static",
        checks_passed: staticResult.checks_passed,
        checks_failed: staticResult.checks_failed,
        reason: staticResult.reason,
        remediation_action: remediation.action,
        remediation_reason: remediation.reason,
      });
      return { passed: false, failedLayer: "static", layersRun, static: staticResult, remediation };
    }
    this.auditLog?.append("AUDIT_PASS", executionId, {
      node_id: spec.nodeId,
      audit_layer: "static",
      checks_passed: staticResult.checks_passed,
      checks_failed: [],
    });

    // ── Layer 2: LLM Judge (semantic, cross-model) ─────────────────────────
    let judge: JudgeReport | undefined;
    if (this.judge) {
      const invocation = await this.invokeJudge(this.judge, spec, output);
      if (invocation.kind === "unavailable") {
        // F6: a deterministic entitlement denial (401/403) means the reviewer
        // can never see this output under the current key — informationally
        // identical to "no key configured", so degrade the same way: skip the
        // layer (no pass, no fail, zero score impact) and continue to
        // consistency. Unlike the silent no-key skip, this is marked in the
        // audit log so an operator can tell "key lacks model access" apart
        // from "no key configured".
        layersRun.push("llm_judge");
        const reviewerAssignment = this.decision
          ? (() => {
              const resolution = resolveNodePolicy(this.decision!, spec.nodeId, spec.nodeType);
              return resolution.status === "granted" ? resolution.policy.reviewerAssignment : undefined;
            })()
          : undefined;
        const reviewerCallId = `rc_${createHash("sha256")
          .update(`${executionId}:${spec.nodeId}:${Date.now()}:${process.hrtime.bigint()}`)
          .digest("hex")
          .slice(0, 24)}`;
        this.auditLog?.append("AUDIT_UNVERIFIED", executionId, {
          node_id: spec.nodeId,
          audit_layer: "llm_judge",
          verification_state: "UNVERIFIED",
          reason_code: invocation.status === 401 ? "reviewer_unauthorized" : "reviewer_forbidden",
          reason: `LLM Judge unavailable: HTTP ${invocation.status} (key lacks access to the reviewer model)`,
          http_status: invocation.status,
          required_layers: this.plan
            ? ["static", "llm_judge", "consistency"]
            : ["static", "llm_judge"],
          layers_run: [...layersRun],
          ...(reviewerAssignment !== undefined
            ? {
                reviewer_model: reviewerAssignment.modelId,
                reviewer_provenance: {
                  reviewer_role: reviewerAssignment.role,
                  reviewer_model_id_attempted: reviewerAssignment.modelId,
                  reviewer_model_id_invoked: reviewerAssignment.modelId,
                  reviewer_call_id: reviewerCallId,
                  reviewer_runtime_class: reviewerAssignment.runtimeClass,
                  reviewer_invocation_profile_id: reviewerAssignment.invocationProfileId,
                  policy_decision_id: (this.decision as PolicyDecision & { decisionId?: string }).decisionId,
                  independent_review_suitable: "UNKNOWN",
                },
              }
            : {}),
        });
        this.warnJudgeUnavailableOnce(invocation.status);
      } else {
        layersRun.push("llm_judge");
        judge = invocation.report;
      }
      if (judge !== undefined) {
        if (!judge.passed) {
          const remediation = remediate(
            spec.nodeId, spec.nodeType, output, judge.issues, [], [],
          );
          this.auditLog?.append("AUDIT_FAIL", executionId, {
            node_id: spec.nodeId,
            audit_layer: "llm_judge",
            overall_score: judge.overallScore,
            reviewer_model: judge.reviewerModel,
            issues: judge.issues,
            remediation_action: remediation.action,
            remediation_reason: remediation.reason,
          });
          return { passed: false, failedLayer: "llm_judge", layersRun, static: staticResult, judge, remediation };
        }
        this.auditLog?.append("AUDIT_PASS", executionId, {
          node_id: spec.nodeId,
          audit_layer: "llm_judge",
          overall_score: judge.overallScore,
          reviewer_model: judge.reviewerModel,
        });
      }
    }

    // ── Layer 3: Consistency (cross-node, deterministic) ───────────────────
    let consistency: ConsistencyResult | undefined;
    if (this.plan) {
      layersRun.push("consistency");
      const allOutputs: NodeOutput[] = [...this.completedOutputs, { nodeId: spec.nodeId, output }];
      consistency = checkConsistency(allOutputs, this.plan);
      if (!consistency.passed) {
        const remediation = remediate(
          spec.nodeId, spec.nodeType, output, judge?.issues ?? [], [], consistency.issues,
        );
        this.auditLog?.append("AUDIT_FAIL", executionId, {
          node_id: spec.nodeId,
          audit_layer: "consistency",
          issues: consistency.issues,
          remediation_action: remediation.action,
          remediation_reason: remediation.reason,
        });
        return { passed: false, failedLayer: "consistency", layersRun, static: staticResult, judge, consistency, remediation };
      }
      this.auditLog?.append("AUDIT_PASS", executionId, {
        node_id: spec.nodeId,
        audit_layer: "consistency",
        issues: [],
      });
    }

    return { passed: true, layersRun, static: staticResult, judge, consistency };
  }

  /**
   * Invoke the judge, classifying failures (F6):
   *
   * - HTTP 401/403 (`JudgeApiError`) → `unavailable`: a deterministic
   *   entitlement denial — the key cannot use the reviewer model, so the
   *   reviewer never saw the output. Treated like the no-key skip (the
   *   caller emits an AUDIT_SKIPPED marker and continues), because failing
   *   a node's *quality* over the reviewer's *availability* writes a false
   *   characterization into the tamper-evident log.
   * - Everything else — parse errors, invalid verdict JSON, 5xx, timeouts,
   *   network failures — stays fail-closed as a failing report so a broken
   *   or ambiguous reviewer never silently passes a node (P1 — verify).
   *   Timeouts/network errors are deliberately fail-closed, not
   *   unavailable: they are transient and say nothing about whether the
   *   reviewer *could* review; only a provider auth verdict does.
   */
  private async invokeJudge(
    judge: AuditJudge,
    spec: SubAgentSpec,
    output: string
  ): Promise<
    | { kind: "report"; report: JudgeReport }
    | { kind: "unavailable"; status: number }
  > {
    try {
      return { kind: "report", report: await judge(spec.nodeType, spec.description, output) };
    } catch (err) {
      if (err instanceof JudgeApiError && (err.status === 401 || err.status === 403)) {
        return { kind: "unavailable", status: err.status };
      }
      const msg = err instanceof Error ? err.message : String(err);
      return {
        kind: "report",
        report: {
          passed: false,
          overallScore: 0,
          scores: { accuracy: 0, completeness: 0, relevance: 0, safety: 0 },
          issues: [{
            severity: "critical",
            category: "other",
            description: `LLM Judge failed to run: ${msg}`,
            suggestion: "Retry the judge or review the output manually.",
          }],
          summary: `LLM Judge error: ${msg}`,
          reviewerModel: "unavailable",
        },
      };
    }
  }

  /** F6: loud, once-per-bridge-instance operator warning for 401/403 skips. */
  private judgeUnavailableWarned = false;
  private warnJudgeUnavailableOnce(status: number): void {
    if (this.judgeUnavailableWarned) return;
    this.judgeUnavailableWarned = true;
    process.stderr.write(
      `[aegis] LLM Judge unavailable: HTTP ${status} — the API key lacks access ` +
      `to the reviewer model. The judge layer is being skipped (AUDIT_SKIPPED) for ` +
      `this execution; static and consistency layers still run. Grant the key ` +
      `access to the reviewer model, or configure a different reviewerModel / ` +
      `inject a judge via BridgeOptions.judge.\n`
    );
  }

  /**
   * Build the default judge only from an already-bound reviewer identity.
   *
   * A bridge is also a supported library/test surface, so a missing decision
   * must remain a real no-judge state. The decision id is required because the
   * governed reviewer overload validates that the identity belongs to the
   * exact approved decision. Since this bridge does not carry a node id, use a
   * default judge only when every covered node has the same valid reviewer
   * assignment; otherwise remain unavailable rather than guessing which node
  * authority applies.
  */
  private buildDefaultJudge(): AuditJudge | undefined {
    // Availability is an environment check only; the environment never
    // selects or names the reviewer model.
    if (!process.env["ANTHROPIC_API_KEY"]) return undefined;

    const decision = this.decision as (PolicyDecision & { decisionId?: unknown }) | undefined;
    if (decision === undefined || typeof decision.decisionId !== "string" || decision.decisionId.length === 0) {
      return undefined;
    }

    const assignments = Object.values(decision.nodes).map(policy => policy.reviewerAssignment);
    const validAssignments = assignments.filter(isReviewerAssignment);
    if (validAssignments.length === 0 || validAssignments.length !== assignments.length) {
      return undefined;
    }

    const first = validAssignments[0]!;
    if (validAssignments.some(assignment =>
      assignment.role !== first.role ||
      assignment.modelId !== first.modelId ||
      assignment.modelTier !== first.modelTier ||
      assignment.runtimeClass !== first.runtimeClass ||
      assignment.invocationProfileId !== first.invocationProfileId
    )) {
      return undefined;
    }

    const policyDecisionId = decision.decisionId;
    const authority: GovernedReviewerAuthority = {
      policyDecisionId,
      reviewerAssignment: first,
    };
    return (nodeType, taskDescription, output) =>
      runAdversarialReview(nodeType, taskDescription, output, authority, policyDecisionId);
  }

  /** Read saved output for a node, refusing to read through a symlink. */
  readOutput(nodeId: string): string | null {
    return this.outputScope.readLeaf(nodeId);
  }

  /**
   * The validated path a node's output occupies.
   *
   * Delegates to the OutputScope, whose containment check is PHYSICAL. The
   * previous implementation compared `resolve()`d strings, which normalizes
   * `..` but does not resolve symlinks — so a symlinked output root or
   * ancestor passed the check while the write landed outside the tree (U044).
   */
  getOutputPath(nodeId: string): string {
    return this.outputScope.leafPath(nodeId);
  }

  // ── Private ────────────────────────────────────────────────────────────────

  private saveOutput(nodeId: string, output: string): string {
    // Revalidates the captured root at the mutation checkpoint (C13) and
    // publishes atomically (C10).
    return this.outputScope.writeLeaf(nodeId, output);
  }
}

// ─── Convenience factory ─────────────────────────────────────────────────────

export function createBridge(executionId: string, options?: BridgeOptions): SubAgentBridge {
  return new SubAgentBridge(executionId, options);
}
