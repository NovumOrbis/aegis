/**
 * Aegis Decision Store — persist a PolicyDecision so the execution path can
 * ENFORCE it (security fix C1).
 *
 * PolicyGate is evaluated up front (at `aegis schedule` / `aegis policy-eval`)
 * and shown to the human in the approval gate. Before this module, that decision
 * was thrown away after display: `execute-node` re-derived a model and ran every
 * node with its FULL tool allowlist, so the capability grants the human approved
 * were never applied. Persisting the decision here — keyed by execution id —
 * lets `execute-node` load the exact, approved `PolicyDecision` and hand it to
 * the SubAgentBridge for capability filtering and per-node approval enforcement.
 *
 * Layout mirrors approvals/checkpoints: `<project-root>/decisions/<exec_id>.json`.
 *
 * ## Security work B — what changed
 *
 * A persisted decision is an authority record, so reading one is a trust
 * decision. Previously the only check was "has a `nodes` object", which
 * accepted a decision belonging to a different execution, written against a
 * different plan, or arbitrarily old. Loading now binds identity
 * (`loadBoundDecision`) and every rejection is explicit and typed, so a
 * decision that fails validation can never reach the point where it would
 * authorize work. Writes are atomic and refuse to follow a symlink.
 */

import { join } from "path";
import { createHash } from "crypto";
import type { ExecutableDecision, PolicyDecision } from "./policy-gate.js";
import { delegationNeedsHarness } from "./delegation-grant.js";
import {
  ExecutorIdentityError,
  resolveLocalExecutorIdentity,
  validateExecutorIdentity,
  type ApprovedEnvSpec,
} from "./executor-identity.js";
import { atomicWriteFile } from "./atomic-file.js";
import { assertValidExecutionId } from "./execution-id.js";
import {
  computeDecisionId,
  validateDecision,
  type DecisionBinding,
  type DenyCode,
} from "./policy-decision-guard.js";
import {
  inspectPersistedLeaf,
  PersistedStateContradictionError,
  securePersistedSnapshot,
} from "./persisted-append.js";

/** Path of an execution's persisted PolicyDecision. */
export function decisionPath(decisionsDir: string, executionId: string): string {
  assertValidExecutionId(executionId, "decision path"); // U034: before path use
  return join(decisionsDir, `${executionId}.json`);
}

/** Stable identity of the plan a decision was made against. */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, canonicalize(entry)])
    );
  }
  return value;
}

export function computePlanHash(plan: { nodes: { id: string }[] } | undefined): string | undefined {
  if (!plan) return undefined;
  const normalized = {
    ...plan,
    nodes: [...plan.nodes].sort((a, b) => a.id.localeCompare(b.id)),
  };
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(normalized)))
    .digest("hex");
}

export type PersistedPolicyDecision = ExecutableDecision & {
  planHash: string;
  decisionId: string;
};

/** Maximum lifetime of an execution authority record. */
export const MAX_ENFORCEMENT_DECISION_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * `AEGIS_CODEX_HOME` (absolute path) names an isolated Codex home, with its own login, for the Codex executable
 * only: it becomes that executable's CODEX_HOME and HOME. Unset, nothing changes. The other executables never get it.
 */
export function codexHomeFromEnvironment(env: NodeJS.ProcessEnv = process.env): ApprovedEnvSpec | undefined {
  const home = env["AEGIS_CODEX_HOME"];
  if (home === undefined || home === "") return undefined;
  if (!home.startsWith("/") || home.includes("\0")) throw new ExecutorIdentityError("COMMAND_UNRESOLVABLE", "AEGIS_CODEX_HOME must be an absolute path");
  return { values: { CODEX_HOME: home, HOME: home } };
}

/**
 * Capture the approved executor identity and bind it to a decision (PKG-C3).
 *
 * This is the ONLY way to turn an evaluation result into an `ExecutableDecision`.
 * Identity is captured HERE, at approval time — never deferred to execution,
 * where PATH, environment and filesystem are no longer the approving operator's
 * (design §6 T2/T3).
 *
 * Fails closed rather than producing an unbound executable decision:
 *   · a decision whose approved execution is not local (any node bound to a
 *     provider/harness other than the Anthropic-native CLI) cannot obtain a
 *     mandatory identity under current authority — remote executor identity is
 *     a separate boundary (design §8, ADR-006 §3, HD-B2-2 pending). It is
 *     REFUSED here rather than accepted without identity;
 *   · a command that cannot be resolved and inspected throws
 *     (`ExecutorIdentityError`), so approval fails on the approving machine
 *     instead of the failure surfacing mid-execution.
 */
export function attachApprovedExecutor(
  decision: PolicyDecision,
  options: { command?: string; codexCommand?: string; deepseekCommand?: string; approvedEnv?: ApprovedEnvSpec; codexApprovedEnv?: ApprovedEnvSpec; argv0?: string } = {}
): ExecutableDecision {
  const remoteNode = Object.values(decision.nodes).find(
    node => node.provider !== null || (node.harness !== "claude" && node.harness !== "codex" && node.harness !== "deepseek-acp")
  );
  if (remoteNode) {
    throw new ExecutorIdentityError(
      "COMMAND_UNRESOLVABLE",
      `node "${remoteNode.nodeId}" approves a non-local executor ` +
        `(harness "${remoteNode.harness}", provider ${JSON.stringify(remoteNode.provider)}); ` +
        "remote executor identity is not representable under current authority, so this " +
        "decision cannot be made executable"
    );
  }
  const approvedExecutor = resolveLocalExecutorIdentity({
    command: options.command ?? defaultExecutorCommand(),
    ...(options.approvedEnv ? { approvedEnv: options.approvedEnv } : {}),
    ...(options.argv0 !== undefined ? { argv0: options.argv0 } : {}),
  });
  // Text-only local worker harnesses: a decision with a codex (or deepseek)
  // worker node also binds that executable, captured here at approval time
  // exactly like the Claude one. A decision without such a node carries no
  // identity for it at all.
  const hasWorker = (harness: string): boolean =>
    Object.values(decision.nodes).some(node => node.harness === harness && node.provider === null) ||
    // A harness a granted node may delegate to is also dispatched, so it too needs an approved identity.
    delegationNeedsHarness(decision.delegation, harness);
  let bound: ExecutableDecision = { ...decision, approvedExecutor };
  if (hasWorker("codex")) {
    const codexEnv = options.codexApprovedEnv ?? options.approvedEnv ?? codexHomeFromEnvironment();
    const approvedCodexExecutor = resolveLocalExecutorIdentity({
      command: options.codexCommand ?? defaultCodexExecutorCommand(),
      // Codex alone may need its own home (an isolated login); the other executables keep the shared environment.
      ...(codexEnv !== undefined ? { approvedEnv: codexEnv } : {}),
    });
    // The captured binary must be the one the operator verified the catalog on.
    if (decision.codexWorker === undefined || decision.codexWorker.executableSha256 !== approvedCodexExecutor.contentSha256) {
      throw new ExecutorIdentityError(
        "COMMAND_UNRESOLVABLE",
        "the Codex executable resolved at approval is not the verified Codex executable named by policy codexVerified",
      );
    }
    bound = { ...bound, approvedCodexExecutor };
  }
  if (hasWorker("deepseek-acp")) {
    const approvedDeepseekExecutor = resolveLocalExecutorIdentity({
      command: options.deepseekCommand ?? defaultDeepseekExecutorCommand(),
      ...(options.approvedEnv ? { approvedEnv: options.approvedEnv } : {}),
    });
    // The captured binary must be the one the operator verified the ACP pin on.
    if (decision.deepseekWorker === undefined || decision.deepseekWorker.executableSha256 !== approvedDeepseekExecutor.contentSha256) {
      throw new ExecutorIdentityError(
        "COMMAND_UNRESOLVABLE",
        "the DeepSeek executable resolved at approval is not the verified DeepSeek executable named by policy deepseekVerified",
      );
    }
    bound = { ...bound, approvedDeepseekExecutor };
  }
  // V1 Slice 3: each authorized project check's executable is captured now, at approval,
  // exactly like a harness executable; approval fails here if one cannot be resolved.
  if (decision.projectChecks !== undefined && decision.projectChecks.length > 0) {
    bound = {
      ...bound,
      projectChecks: decision.projectChecks.map((check) => ({
        ...check,
        executor: resolveLocalExecutorIdentity({
          command: check.argv[0]!,
          ...(options.approvedEnv ? { approvedEnv: options.approvedEnv } : {}),
        }),
      })),
    };
  }
  return bound;
}

/**
 * The DeepSeek ACP command an approval resolves. `AEGIS_DEEPSEEK_EXECUTOR` is
 * honored only here, as selection input at capture time, like `AEGIS_EXECUTOR`.
 */
export function defaultDeepseekExecutorCommand(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.AEGIS_DEEPSEEK_EXECUTOR;
  return explicit && explicit.length > 0 ? explicit : "deepseek";
}

/**
 * The Codex command an approval resolves. `AEGIS_CODEX_EXECUTOR` is honored
 * only here, as selection input at capture time, like `AEGIS_EXECUTOR`.
 */
export function defaultCodexExecutorCommand(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.AEGIS_CODEX_EXECUTOR;
  return explicit && explicit.length > 0 ? explicit : "codex";
}

/**
 * The command an approval resolves when the caller names none.
 *
 * `AEGIS_EXECUTOR` is honored ONLY here, as bounded selection input at capture
 * time (design §10 A-S3). Once the identity is captured it is authority, and
 * the variable can no longer influence anything: nothing downstream reads it.
 */
export function defaultExecutorCommand(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.AEGIS_EXECUTOR;
  return explicit && explicit.length > 0 ? explicit : "claude";
}

/**
 * Capture the same approved local executor identity used by worker approval,
 * for a pre-graph Spec/Plan role decision. This is a capture-only helper: it
 * resolves the requested command once and never authorizes or dispatches it.
 */
export function captureApprovedLocalClaudeIdentity(options: {
  command?: string;
  approvedEnv?: ApprovedEnvSpec;
  argv0?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  now?: () => Date;
} = {}): ReturnType<typeof resolveLocalExecutorIdentity> {
  return resolveLocalExecutorIdentity({
    command: options.command ?? defaultExecutorCommand(options.env ?? process.env),
    ...(options.approvedEnv !== undefined ? { approvedEnv: options.approvedEnv } : {}),
    ...(options.argv0 !== undefined ? { argv0: options.argv0 } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
}

/** Stamp all identity fields before a decision crosses an authority boundary. */
export function stampDecision(decision: ExecutableDecision, planHash: string): PersistedPolicyDecision {
  // C3: an executable decision without a structurally valid executor identity
  // is refused here, so no unbound record can ever be stamped or persisted.
  const identity = validateExecutorIdentity((decision as { approvedExecutor?: unknown }).approvedExecutor);
  if (!identity.ok) {
    throw new ExecutorIdentityError(
      "DESCRIPTOR_MALFORMED",
      `decision cannot be stamped without a valid approved executor identity: ${identity.reason}`
    );
  }
  const withPlan = { ...decision, planHash };
  return { ...withPlan, decisionId: computeDecisionId(withPlan) };
}

/**
 * Persist a PolicyDecision (creates the parent dir, mode 0700/0600).
 *
 * The write is atomic (C10) and refuses to follow a symlink at the destination
 * (C2), so a crash cannot leave a half-written authority record and a planted
 * link cannot redirect it.
 */
export function saveDecision(
  path: string,
  decision: ExecutableDecision,
  opts: { planHash: string }
): void {
  const stamped = stampDecision(decision, opts.planHash);
  // Zero-overwrite authority: an authority record already at this path must be
  // accounted for before it can be replaced.
  const leaf = inspectPersistedLeaf(path);
  if (leaf.kind === "contradiction") {
    throw new PersistedStateContradictionError(`decision at ${path}: ${leaf.reason}`, path);
  }
  atomicWriteFile(path, JSON.stringify(stamped, null, 2), 0o600, {
    priorState:
      leaf.kind === "absent"
        ? { kind: "absent" }
        : { kind: "replace", identity: leaf.identity },
  });
}

/**
 * Load a persisted PolicyDecision; returns null when the file is absent or
 * malformed. A decision is only accepted when it carries a `nodes` map (the
 * field execution enforcement actually reads) so a truncated/garbage file is
 * treated as "no decision" rather than a permissive empty grant.
 *
 * NOTE: this unbound form performs no identity checking. Callers that know the
 * execution they are running — which is every enforcement path — should use
 * `loadBoundDecision` so a foreign, stale, or plan-mismatched decision is
 * rejected rather than obeyed.
 */
export function loadDecision(path: string): PolicyDecision | null {
  const leaf = inspectPersistedLeaf(path);
  if (leaf.kind === "absent") return null;
  if (leaf.kind === "contradiction") {
    throw new PersistedStateContradictionError(`decision at ${path}: ${leaf.reason}`, path);
  }
  const snapshot = securePersistedSnapshot(path, "decision-read");
  if (snapshot === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(snapshot.toString("utf8"));
  } catch (err) {
    throw new PersistedStateContradictionError(
      `decision at ${path} is malformed: ${err instanceof Error ? err.message : String(err)}`,
      path
    );
  }
  if (
    parsed &&
    typeof parsed === "object" &&
    typeof (parsed as PolicyDecision).nodes === "object" &&
    (parsed as PolicyDecision).nodes !== null
  ) {
    return parsed as PolicyDecision;
  }
  throw new PersistedStateContradictionError(
    `decision at ${path} carries no node capability map`,
    path
  );
}

export type LoadDecisionResult =
  | { ok: true; decision: PolicyDecision; decisionId: string }
  | {
      ok: false;
      /**
       * `decision_absent` means nothing is there. `decision_contradiction`
       * means something IS there that contradicts what a decision must be — a
       * symlink, a dangling leaf, or an unreadable object. The two must never
       * be reported with the same code.
       */
      code: DenyCode | "decision_absent" | "decision_contradiction";
      reason: string;
    };

/**
 * Load and validate a decision against the identity it must be bound to.
 *
 * Every failure is typed and explicit. Nothing is mutated and no work is
 * authorized on a failure path — validation completes before the decision can
 * reach an executor.
 */
export function loadBoundDecision(path: string, binding: DecisionBinding): LoadDecisionResult {
  // A dangling symlink at the decision leaf used to read as ordinary absence,
  // because `existsSync` follows links. A hostile leaf substitution was
  // therefore indistinguishable from "nothing here". It is now its own code.
  const leaf = inspectPersistedLeaf(path);
  if (leaf.kind === "absent") {
    return { ok: false, code: "decision_absent", reason: `no decision at ${path}` };
  }
  if (leaf.kind === "contradiction") {
    return {
      ok: false,
      code: "decision_contradiction",
      reason: `decision at ${path} contradicts an authority record: ${leaf.reason}`,
    };
  }
  let raw: unknown;
  try {
    const snapshot = securePersistedSnapshot(path, "bound-decision-read");
    if (snapshot === null) {
      return { ok: false, code: "decision_absent", reason: `no decision at ${path}` };
    }
    raw = JSON.parse(snapshot.toString("utf8"));
  } catch (err) {
    return {
      ok: false,
      code: "decision_unreadable",
      reason: `decision at ${path} is unreadable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const validated = validateDecision(raw, { ...binding, requireDecisionId: true });
  if (!validated.ok) return validated;
  return { ok: true, decision: validated.decision, decisionId: validated.decisionId };
}
