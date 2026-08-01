/**
 * PolicyDecision completeness and fail-closed resolution (Security work B).
 *
 * ## The defects this closes
 *
 * A persisted `PolicyDecision` is the record of what a human approved. The
 * execution path read it with optional chaining and treated "absent" as
 * "unconstrained", so **omission granted authority**:
 *
 *  1. **Capabilities reappeared through omission.** `filterTools` documented
 *     its own behavior as "when `policy` is absent, the full allowlist passes
 *     through unchanged". A node missing from an otherwise valid decision
 *     therefore ran with its complete allowlist — `Write`, `Edit` and `Bash`
 *     included — even though the human had approved no grants for it. One
 *     call site passed `ALL_TOOLS` as the allowlist, widening this further.
 *  2. **Approval was bypassed through omission.** The gate read
 *     `np?.requireHumanApproval && !approved`. With `np` undefined the
 *     left side is `undefined`, so the whole condition is false and a node
 *     that should have required human approval ran unattended.
 *  3. **No identity binding.** A decision file for a different execution, or
 *     one written against a different plan, or an arbitrarily old one, was
 *     accepted as authoritative.
 *
 * In every case a *partial* decision granted **broader** authority than a
 * valid complete one — the inversion this module removes.
 *
 * ## The contract
 *
 * Resolution is total and explicit. There are exactly three outcomes, and the
 * caller must handle all three:
 *
 *  - `granted`    — the decision covers this node; use its grants.
 *  - `denied`     — the decision exists but does not validly cover this node.
 *                   The returned policy is `DENY_ALL`: no write, no shell, no
 *                   network, no git, and approval required. Omission now
 *                   grants strictly *less* than any real decision.
 *  - `unenforced` — no decision was configured at all. This is the library
 *                   path (a bridge constructed without a decision), it is
 *                   reported rather than inferred, and callers that require
 *                   enforcement treat it as an error.
 *
 * `unenforced` is deliberately not folded into `granted`: silently disabling
 * enforcement when no decision is present is exactly the compatibility shim
 * the requirement forbids. Making it a distinct, named outcome forces each
 * caller to state what it does about it.
 */

import { createHash } from "crypto";
import type { NodePolicy, PolicyDecision } from "./policy-gate.js";
import type { RiskLevel } from "./decomposer.js";

/** Why a node's authority was refused. */
export type DenyCode =
  | "node_absent"
  | "node_malformed"
  | "decision_malformed"
  | "execution_mismatch"
  | "plan_mismatch"
  | "decision_stale"
  | "decision_unreadable"
  | "decision_identity_mismatch";

export type NodePolicyResolution =
  | { status: "granted"; policy: NodePolicy }
  | { status: "denied"; policy: NodePolicy; code: DenyCode; reason: string }
  | { status: "unenforced" };

/**
 * The floor a node gets when a decision exists but does not validly cover it.
 * Strictly narrower than any grant PolicyGate can produce.
 */
export function denyAllPolicy(nodeId: string, nodeType: string, effectiveRisk: RiskLevel = "L4"): NodePolicy {
  return {
    nodeId,
    nodeType,
    effectiveRisk,
    allowFileWrite: false,
    allowShell: false,
    allowNetwork: false,
    allowGitOps: false,
    // A node the human never approved must not run unattended.
    requireHumanApproval: true,
    modelTier: "sonnet",
    provenance: {},
  };
}

/** Tools that must never reappear through omission. */
export const CAPABILITY_GATED_TOOLS = [
  "Write", "Edit", "NotebookEdit", "Bash", "WebSearch", "WebFetch",
] as const;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const RISK_LEVELS = new Set(["L1", "L2", "L3", "L4"]);
const MODEL_TIERS = new Set(["haiku", "sonnet", "opus"]);
const EXECUTORS = new Set(["claude", "omnigent", "auto"]);
const PROVENANCE_KEYS = new Set([
  "fileWrite", "shell", "network", "gitOps", "approval", "modelTier",
]);
const PROVENANCE_VALUES = new Set([
  "risk_baseline", "policy_file", "failure_history", "node_type", "plan_hint",
]);

function isWellFormedProvenance(v: unknown): boolean {
  if (!isRecord(v)) return false;
  return Object.entries(v).every(([key, value]) =>
    PROVENANCE_KEYS.has(key) && typeof value === "string" && PROVENANCE_VALUES.has(value)
  );
}

/**
 * A node entry is only usable if every capability flag it governs is present
 * and boolean. A half-written entry must not be read as "false where absent"
 * (which would be lenient in the approval field) nor as "true where absent".
 */
export function isWellFormedNodePolicy(v: unknown): v is NodePolicy {
  if (!isRecord(v)) return false;
  for (const k of [
    "allowFileWrite",
    "allowShell",
    "allowNetwork",
    "allowGitOps",
    "requireHumanApproval",
  ]) {
    if (typeof v[k] !== "boolean") return false;
  }
  if (typeof v.nodeId !== "string" || v.nodeId.length === 0) return false;
  if (typeof v.nodeType !== "string" || v.nodeType.length === 0) return false;
  if (typeof v.effectiveRisk !== "string" || !RISK_LEVELS.has(v.effectiveRisk)) return false;
  if (typeof v.modelTier !== "string" || !MODEL_TIERS.has(v.modelTier)) return false;
  if (v.model !== undefined && (typeof v.model !== "string" || !MODEL_TIERS.has(v.model))) {
    return false;
  }
  if (v.harness !== undefined && (typeof v.harness !== "string" || v.harness.length === 0)) {
    return false;
  }
  return isWellFormedProvenance(v.provenance);
}

/** Stable identity of a decision's authoritative content. */
export function computeDecisionId(decision: PolicyDecision): string {
  const record = decision as PolicyDecision & { planHash?: unknown };
  const material = {
    executionId: decision.executionId,
    riskLevel: decision.riskLevel,
    autoExecute: decision.autoExecute,
    requireExecutionApproval: decision.requireExecutionApproval,
    maxConcurrency: decision.maxConcurrency,
    executor: decision.executor,
    decidedAt: decision.decidedAt,
    planHash: record.planHash,
    nodes: Object.keys(decision.nodes)
      .sort()
      .map(id => {
        const n = decision.nodes[id]!;
        return [
          id,
          n.nodeId,
          n.nodeType,
          n.effectiveRisk,
          n.allowFileWrite,
          n.allowShell,
          n.allowNetwork,
          n.allowGitOps,
          n.requireHumanApproval,
          n.modelTier,
          n.model ?? null,
          n.harness ?? null,
          Object.fromEntries(Object.entries(n.provenance).sort(([a], [b]) => a.localeCompare(b))),
        ];
      }),
  };
  return createHash("sha256").update(JSON.stringify(material)).digest("hex");
}

export interface DecisionBinding {
  /** The execution this decision must belong to. */
  executionId: string;
  /**
   * Plan identity. When supplied, the decision MUST carry a matching
   * `planHash`; a decision with no `planHash` fails closed rather than being
   * accepted as "unbound".
   */
  planHash?: string;
  /** Reject decisions older than this. Omit to skip the age check. */
  maxAgeMs?: number;
  /** Tolerance for a `decidedAt` in the future (clock skew). Default 60s. */
  futureSkewMs?: number;
  /** Injectable clock for tests. */
  now?: number;
  /** Require the persisted decisionId to match all authoritative content. */
  requireDecisionId?: boolean;
  /** Exact node inventory the decision must cover when enforcing a plan. */
  requiredNodeIds?: readonly string[];
}

export type DecisionValidation =
  | { ok: true; decision: PolicyDecision; decisionId: string }
  | { ok: false; code: DenyCode; reason: string };

/**
 * Validate a parsed decision against the identity it must be bound to.
 *
 * Runs before any execution or filesystem mutation: a decision that fails here
 * must never reach the point where it could authorize work.
 */
export function validateDecision(raw: unknown, binding: DecisionBinding): DecisionValidation {
  if (!isRecord(raw)) {
    return { ok: false, code: "decision_malformed", reason: "decision is not an object" };
  }
  if (!isRecord(raw.nodes)) {
    return { ok: false, code: "decision_malformed", reason: "decision has no nodes map" };
  }
  if (typeof raw.executionId !== "string" || raw.executionId.length === 0) {
    return { ok: false, code: "decision_malformed", reason: "decision has no executionId" };
  }
  if (typeof raw.riskLevel !== "string" || !RISK_LEVELS.has(raw.riskLevel) ||
      typeof raw.autoExecute !== "boolean" ||
      typeof raw.requireExecutionApproval !== "boolean" ||
      typeof raw.maxConcurrency !== "number" || !Number.isInteger(raw.maxConcurrency) ||
      raw.maxConcurrency < 1 ||
      typeof raw.executor !== "string" || !EXECUTORS.has(raw.executor) ||
      typeof raw.rationale !== "string") {
    return {
      ok: false,
      code: "decision_malformed",
      reason: "decision execution-level authority fields are incomplete or malformed",
    };
  }

  // ── identity binding ────────────────────────────────────────────────────
  if (raw.executionId !== binding.executionId) {
    return {
      ok: false,
      code: "execution_mismatch",
      reason:
        `decision belongs to execution ${raw.executionId}, ` +
        `not ${binding.executionId}`,
    };
  }

  for (const [nodeId, policy] of Object.entries(raw.nodes)) {
    if (!isWellFormedNodePolicy(policy) || policy.nodeId !== nodeId) {
      return {
        ok: false,
        code: "decision_malformed",
        reason: `decision contains a malformed policy for node ${nodeId}`,
      };
    }
  }
  if (binding.requiredNodeIds !== undefined) {
    const expected = [...binding.requiredNodeIds].sort();
    const actual = Object.keys(raw.nodes).sort();
    if (expected.length !== actual.length || expected.some((id, index) => id !== actual[index])) {
      return {
        ok: false,
        code: "decision_malformed",
        reason: `decision node inventory does not match the bound plan`,
      };
    }
  }

  if (binding.planHash !== undefined) {
    if (typeof raw.planHash !== "string" || raw.planHash.length === 0) {
      return {
        ok: false,
        code: "plan_mismatch",
        reason: "decision carries no planHash but the caller requires one",
      };
    }
    if (raw.planHash !== binding.planHash) {
      return {
        ok: false,
        code: "plan_mismatch",
        reason: `decision was made against plan ${raw.planHash}, not ${binding.planHash}`,
      };
    }
  }

  // ── staleness ───────────────────────────────────────────────────────────
  const now = binding.now ?? Date.now();
  const skew = binding.futureSkewMs ?? 60_000;
  if (typeof raw.decidedAt !== "string") {
    return { ok: false, code: "decision_malformed", reason: "decision has no decidedAt" };
  }
  const decidedAt = Date.parse(raw.decidedAt);
  if (!Number.isFinite(decidedAt)) {
    return { ok: false, code: "decision_malformed", reason: `unparseable decidedAt "${raw.decidedAt}"` };
  }
  if (decidedAt > now + skew) {
    return {
      ok: false,
      code: "decision_stale",
      reason: `decision is dated in the future (${raw.decidedAt})`,
    };
  }
  if (binding.maxAgeMs !== undefined && now - decidedAt > binding.maxAgeMs) {
    return {
      ok: false,
      code: "decision_stale",
      reason:
        `decision is ${Math.round((now - decidedAt) / 1000)}s old, ` +
        `older than the ${Math.round(binding.maxAgeMs / 1000)}s limit`,
    };
  }

  const decision = raw as unknown as PolicyDecision;
  const computedDecisionId = computeDecisionId(decision);
  if (binding.requireDecisionId &&
      (typeof raw.decisionId !== "string" || raw.decisionId !== computedDecisionId)) {
    return {
      ok: false,
      code: "decision_identity_mismatch",
      reason: "decisionId is absent or does not match the authoritative decision content",
    };
  }
  return { ok: true, decision, decisionId: computedDecisionId };
}

/**
 * Resolve one node's authority from a decision. Never returns a wider grant
 * for a less complete decision.
 */
export function resolveNodePolicy(
  decision: PolicyDecision | undefined | null,
  nodeId: string,
  nodeType: string
): NodePolicyResolution {
  if (decision === undefined || decision === null) {
    return { status: "unenforced" };
  }
  if (!isRecord(decision.nodes)) {
    return {
      status: "denied",
      policy: denyAllPolicy(nodeId, nodeType),
      code: "decision_malformed",
      reason: "decision has no nodes map",
    };
  }

  const entry = (decision.nodes as Record<string, unknown>)[nodeId];
  if (entry === undefined) {
    return {
      status: "denied",
      policy: denyAllPolicy(nodeId, nodeType),
      code: "node_absent",
      reason:
        `node "${nodeId}" is not covered by the approved decision for execution ` +
        `${decision.executionId}; denying all capabilities and requiring approval`,
    };
  }
  if (!isWellFormedNodePolicy(entry)) {
    return {
      status: "denied",
      policy: denyAllPolicy(nodeId, nodeType),
      code: "node_malformed",
      reason: `node "${nodeId}" has a malformed policy entry`,
    };
  }

  return { status: "granted", policy: entry };
}

/**
 * The policy a caller should enforce, plus whether enforcement was configured.
 *
 * `unenforced` yields `undefined`, preserving the documented library path where
 * no decision is configured; `denied` yields the DENY_ALL floor. The two are
 * kept distinguishable so callers that must not run unenforced can detect it.
 */
export function effectiveNodePolicy(
  resolution: NodePolicyResolution
): NodePolicy | undefined {
  return resolution.status === "unenforced" ? undefined : resolution.policy;
}

/**
 * Filter a tool allowlist by resolved authority.
 *
 * Unlike the previous `filterTools`, a `denied` resolution does not fall
 * through to the unfiltered allowlist: every capability-gated tool is removed.
 */
export function filterToolsByResolution(
  allowlist: string[],
  resolution: NodePolicyResolution
): string[] {
  if (resolution.status === "unenforced") return allowlist;
  const policy = resolution.policy;
  return allowlist.filter(tool => {
    if ((tool === "Write" || tool === "Edit" || tool === "NotebookEdit") &&
        !policy.allowFileWrite) return false;
    if (tool === "Bash" && !grantsShell(policy)) return false;
    if ((tool === "WebSearch" || tool === "WebFetch") && !policy.allowNetwork) return false;
    return true;
  });
}

/**
 * Whether `Bash` may be granted (ADR-003 U026 — transitive capability closure).
 *
 * `Bash` is not one capability, it is a superset of several. A shell can write
 * files (`>`, `tee`, `cp`), reach the network (`curl`, `wget`), and run git.
 * Gating it on `allowShell` alone therefore left a bypass with real teeth: a
 * node granted shell but denied file-write had `Write`/`Edit` stripped and
 * `Bash` retained, so it could do exactly what the denial forbade by writing
 * through the shell instead.
 *
 * Bash is granted only when shell AND every capability reachable through a
 * shell is granted. Denying any one of them denies Bash, because there is no
 * way to hand out a shell that respects a narrower grant.
 */
export function grantsShell(policy: NodePolicy): boolean {
  return (
    policy.allowShell &&
    policy.allowFileWrite &&
    policy.allowNetwork &&
    policy.allowGitOps
  );
}
