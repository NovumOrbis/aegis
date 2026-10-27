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

import { isEnforcedCodexCatalogEntry, isEnforcedCodexNativeCatalogEntry } from "./codex-model-catalog.js";
import { deepseekRecordProblem, isDeepseekWorkerRecord } from "./deepseek-acp-config.js";
import { isDelegationGrant, delegationNeedsHarness, type DelegationGrant } from "./delegation-grant.js";
import { isProjectCheckList, projectCheckMaterial } from "./project-check.js";
import { createHash } from "crypto";
import { isAbsolute } from "path";
import type { ExecutableDecision, NodePolicy, PolicyDecision, PolicySource } from "./policy-gate.js";
import type { RiskLevel } from "./decomposer.js";
import type { ProjectIdentity } from "./project-context.js";
import { DEFAULT_MODEL_IDS } from "./model-selection.js";
import {
  canonicalExecutorIdentityMaterial,
  validateExecutorIdentity,
} from "./executor-identity.js";
import { APPROVED_RUNTIME_CLASS } from "./assignment/types.js";

/** Why a node's authority was refused. */
export type DenyCode =
  | "node_absent"
  | "node_malformed"
  | "decision_malformed"
  | "execution_mismatch"
  | "plan_mismatch"
  | "decision_stale"
  | "decision_unreadable"
  | "decision_identity_mismatch"
  | "reviewer_assignment_malformed"
  | "project_mismatch"
  | "decision_incomplete"
  | "executor_mismatch"
  | "decision_conflict"
  | "policy_replaced"
  | "policy_outside_project"
  | "policy_malformed"
  | "policy_signature_invalid"
  | "policy_unreadable";

export type NodePolicyResolution =
  | { status: "granted"; policy: NodePolicy }
  | { status: "denied"; policy: NodePolicy; code: DenyCode; reason: string }
  | { status: "unenforced" };

/**
 * The floor a node gets when a decision exists but does not validly cover it.
 * Strictly narrower than any grant PolicyGate can produce.
 * CS-04: includes mandatory harness, provider, modelId fields at most restrictive values.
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
    // CS-04 mandatory fields at their most restrictive values
    harness: "claude",
    provider: null,
    modelId: DEFAULT_MODEL_IDS.sonnet ?? "claude-sonnet-4-6",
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
// CS-04: "auto" is no longer a valid stored value — decisions must be resolved.
const EXECUTORS = new Set(["claude", "omnigent"]);
const PROVENANCE_KEYS = new Set([
  "fileWrite", "shell", "network", "gitOps", "approval", "modelTier",
]);
const PROVENANCE_VALUES = new Set([
  "risk_baseline", "policy_file", "failure_history", "node_type",
  "plan_capability_ceiling", "plan_hint",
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
 *
 * CS-04: `harness` is now REQUIRED (non-empty string); `provider` and `modelId`
 * are new mandatory fields.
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
  // CS-04: harness is now MANDATORY (non-empty string)
  if (typeof v.harness !== "string" || v.harness.length === 0) return false;
  // CS-04: provider is mandatory (string | null)
  if (!("provider" in v) || (v.provider !== null && typeof v.provider !== "string")) return false;
  // CS-04: modelId is mandatory (non-empty string)
  if (typeof v.modelId !== "string" || v.modelId.length === 0) return false;
  // P3-D-R1: present-only carrier validation. Absent = pre-P3-D-R1 record, still valid.
  if ("assignment" in v && v.assignment !== undefined) {
    const a = v.assignment;
    if (typeof a !== "object" || a === null || Array.isArray(a)) return false;
    const aObj = a as Record<string, unknown>;
    if (typeof aObj.engaged !== "boolean") return false;
    if (!Array.isArray(aObj.reasonCodes)) return false;
    if (!(aObj.reasonCodes as unknown[]).every(r => typeof r === "string")) return false;
  }
  // P4-A: present-only governed reviewer authority. Absence preserves
  // compatibility with pre-P4 decisions; explicit undefined/null is invalid.
  if ("reviewerAssignment" in v) {
    const reviewer = v.reviewerAssignment;
    if (!isRecord(reviewer)) return false;
    if (reviewer.role !== "task_reviewer" && reviewer.role !== "audit_judge") return false;
    if (typeof reviewer.modelId !== "string" || reviewer.modelId.length === 0) return false;
    if (typeof reviewer.modelTier !== "string" || !MODEL_TIERS.has(reviewer.modelTier)) return false;
    if (reviewer.runtimeClass !== APPROVED_RUNTIME_CLASS) return false;
    if (typeof reviewer.invocationProfileId !== "string" || reviewer.invocationProfileId.length === 0) return false;
  }
  return isWellFormedProvenance(v.provenance);
}

/** Stable identity of a decision's authoritative content. */
export function computeDecisionId(decision: PolicyDecision): string {
  const record = decision as PolicyDecision & { planHash?: unknown; approvedExecutor?: unknown; approvedCodexExecutor?: unknown; approvedDeepseekExecutor?: unknown };
  const identity = validateExecutorIdentity(record.approvedExecutor);
  const codexIdentity = record.approvedCodexExecutor === undefined ? undefined : validateExecutorIdentity(record.approvedCodexExecutor);
  const deepseekIdentity = record.approvedDeepseekExecutor === undefined ? undefined : validateExecutorIdentity(record.approvedDeepseekExecutor);
  const material = {
    // DeepSeek Harness: integrity-protected like the Codex record; absent from
    // the material (so existing decision ids are unchanged) when not bound.
    ...(deepseekIdentity !== undefined
      ? { approvedDeepseekExecutor: deepseekIdentity.ok ? canonicalExecutorIdentityMaterial(deepseekIdentity.identity) : null }
      : {}),
    ...(decision.deepseekWorker !== undefined ? { deepseekWorker: decision.deepseekWorker } : {}),
    // V1 Slice 2: the delegation grant is authority, so it is integrity-protected;
    // absent from the material (existing decision ids unchanged) when not granted.
    ...(decision.delegation !== undefined ? { delegation: decision.delegation } : {}),
    // V1 Slice 3: the authorized checks and their approved executables are authority.
    ...(decision.projectChecks !== undefined ? { projectChecks: projectCheckMaterial(decision.projectChecks) } : {}),
    // Codex Worker MVP: integrity-protected like approvedExecutor; absent from
    // the material (so existing decision ids are unchanged) when not bound.
    ...(codexIdentity !== undefined
      ? { approvedCodexExecutor: codexIdentity.ok ? canonicalExecutorIdentityMaterial(codexIdentity.identity) : null }
      : {}),
    ...(decision.codexWorker !== undefined ? { codexWorker: decision.codexWorker } : {}),
    // P0-B2 / C3: the approved executor is authority, so it is integrity-protected
    // exactly like the plan, project, policy source and provider endpoints. Only
    // AUTHORITATIVE material participates — the canonical form from the C2
    // substrate, which excludes the diagnostic `requestedCommand` / `resolvedAt`
    // and the non-authoritative `statHint`. The `null` branch is unreachable on a
    // protected path: `validateDecision` rejects an absent or malformed identity
    // before any decision id is compared, and `stampDecision` refuses to produce
    // a record without one.
    approvedExecutor: identity.ok ? canonicalExecutorIdentityMaterial(identity.identity) : null,
    executionId: decision.executionId,
    riskLevel: decision.riskLevel,
    autoExecute: decision.autoExecute,
    requireExecutionApproval: decision.requireExecutionApproval,
    maxConcurrency: decision.maxConcurrency,
    executor: decision.executor,
    decidedAt: decision.decidedAt,
    planHash: record.planHash,
    // CS-03 §5: project identity and policy source are integrity-protected
    projectIdentity: decision.projectIdentity,
    policySource: decision.policySource,
    // CS-04 §4: provider endpoints are integrity-protected
    providerEndpoints: Object.fromEntries(
      Object.entries(decision.providerEndpoints ?? {}).sort(([a], [b]) => a.localeCompare(b))
    ),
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
          n.harness,      // CS-04: mandatory, no ?? null
          n.provider,     // CS-04: new mandatory field (null for anthropic-native)
          n.modelId,      // CS-04: new mandatory field
          Object.fromEntries(Object.entries(n.provenance).sort(([a], [b]) => a.localeCompare(b))),
          // P3-D-R1: assignment evidence participates in integrity. Order of reasonCodes
          // is semantic and must not be sorted. null for pre-P3-D-R1 carrier-less records.
          n.assignment ? [n.assignment.engaged, [...n.assignment.reasonCodes]] : null,
          // P4-A: conditional append preserves byte-identical pre-P4 material
          // when the governed reviewer carrier is absent.
          ...(n.reviewerAssignment
            ? [[
                n.reviewerAssignment.role,
                n.reviewerAssignment.modelId,
                n.reviewerAssignment.modelTier,
                n.reviewerAssignment.runtimeClass,
                n.reviewerAssignment.invocationProfileId,
              ]]
            : []),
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
  /**
   * CS-03 §5: When supplied, the decision's projectIdentity.canonicalRoot must
   * match this value exactly → project_mismatch on divergence.
   */
  canonicalRoot?: string;
}

export type DecisionValidation =
  // C3: a validated decision is an ExecutableDecision — the approved executor
  // identity is proven present and structurally valid by this function, so the
  // guarantee travels with the type rather than being re-checked downstream.
  | { ok: true; decision: ExecutableDecision; decisionId: string }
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

  // CS-03 §5: projectIdentity structural check
  if (!isRecord(raw.projectIdentity) ||
      typeof (raw.projectIdentity as Record<string, unknown>).name !== "string" ||
      (raw.projectIdentity as Record<string, unknown>).name === "" ||
      typeof (raw.projectIdentity as Record<string, unknown>).canonicalRoot !== "string" ||
      (raw.projectIdentity as Record<string, unknown>).canonicalRoot === "") {
    return {
      ok: false,
      code: "decision_malformed",
      reason: "decision is missing a valid projectIdentity (pre-SEC-1B-1 decision?)",
    };
  }

  // CS-03 §5: policySource structural check
  if (!isRecord(raw.policySource)) {
    return {
      ok: false,
      code: "decision_malformed",
      reason: "decision is missing policySource (pre-SEC-1B-1 decision?)",
    };
  }
  const ps = raw.policySource as Record<string, unknown>;
  if (typeof ps.present !== "boolean" ||
      typeof ps.path !== "string" ||
      (ps.signature !== "verified" && ps.signature !== "absent")) {
    return {
      ok: false,
      code: "decision_malformed",
      reason: "decision has malformed policySource",
    };
  }
  if (ps.present === true && (typeof ps.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(ps.sha256 as string))) {
    return {
      ok: false,
      code: "decision_malformed",
      reason: "decision policySource.present=true but sha256 is absent or malformed",
    };
  }
  if (ps.present === false && ps.sha256 !== null) {
    return {
      ok: false,
      code: "decision_malformed",
      reason: "decision policySource.present=false but sha256 is not null",
    };
  }
  // PS-3: policySource.path must be non-empty and absolute
  if (!(ps.path as string) || !isAbsolute(ps.path as string)) {
    return {
      ok: false,
      code: "decision_malformed",
      reason: "decision policySource.path must be a non-empty absolute path (PS-3)",
    };
  }

  // CS-04: providerEndpoints structural check (must be a record or absent)
  if ("providerEndpoints" in raw && !isRecord(raw.providerEndpoints)) {
    return {
      ok: false,
      code: "decision_malformed",
      reason: "decision has malformed providerEndpoints",
    };
  }

  // P0-B2 / C3: approved executor identity is MANDATORY for every decision that
  // can authorize execution. There is no optional, nullable, defaultable or
  // "legacy decision" variant: a record without a structurally valid identity is
  // refused here, before any node policy is resolved and before the decision id
  // is recomputed. A decision predating this contract simply fails closed —
  // decisions expire after MAX_ENFORCEMENT_DECISION_AGE_MS, so a fresh approval
  // is the (only) remedy, and no compatibility path is required or provided.
  if (!("approvedExecutor" in raw) || raw.approvedExecutor === undefined || raw.approvedExecutor === null) {
    return {
      ok: false,
      code: "decision_incomplete",
      reason: "decision carries no approvedExecutor identity — it cannot authorize execution",
    };
  }
  const approvedExecutor = validateExecutorIdentity(raw.approvedExecutor);
  if (!approvedExecutor.ok) {
    return {
      ok: false,
      code: "decision_malformed",
      reason: `decision has a malformed approvedExecutor identity: ${approvedExecutor.reason}`,
    };
  }
  // Codex Worker MVP: a Codex identity exists exactly when a codex node does.
  // V1 Slice 2: a delegation grant must be well formed and name only decision nodes.
  const rawDelegation = (raw as { delegation?: unknown }).delegation;
  if (rawDelegation !== undefined) {
    if (!isDelegationGrant(rawDelegation) ||
        !isRecord(raw.nodes) || !Object.keys(rawDelegation.nodes).every((id) => Object.prototype.hasOwnProperty.call(raw.nodes, id))) {
      return { ok: false, code: "decision_malformed", reason: "decision carries a malformed delegation grant or one naming a node the decision does not have" };
    }
  }
  const grant = rawDelegation as DelegationGrant | undefined;
  const rawChecks = (raw as { projectChecks?: unknown }).projectChecks;
  if (rawChecks !== undefined && !isProjectCheckList(rawChecks, true)) {
    return { ok: false, code: "decision_malformed", reason: "decision carries malformed project checks, or one without its approved executable identity" };
  }
  const codexNodes = (isRecord(raw.nodes)
    ? Object.values(raw.nodes).filter((n) => isRecord(n) && n["harness"] === "codex" && n["provider"] === null).length
    : 0) + (delegationNeedsHarness(grant, "codex") ? 1 : 0);
  const rawCodex = (raw as { approvedCodexExecutor?: unknown }).approvedCodexExecutor;
  if (codexNodes > 0 && (rawCodex === undefined || rawCodex === null)) {
    return { ok: false, code: "decision_incomplete", reason: "decision binds a codex worker but carries no approvedCodexExecutor identity" };
  }
  if (codexNodes === 0 && rawCodex !== undefined) {
    return { ok: false, code: "decision_malformed", reason: "decision carries an approvedCodexExecutor identity but binds no codex worker" };
  }
  if (rawCodex !== undefined) {
    const codex = validateExecutorIdentity(rawCodex);
    if (!codex.ok) {
      return { ok: false, code: "decision_malformed", reason: `decision has a malformed approvedCodexExecutor identity: ${codex.reason}` };
    }
    const worker = (raw as { codexWorker?: { executableSha256?: unknown; catalogEntry?: unknown; nativeCatalogEntries?: unknown } }).codexWorker;
    const models = [
      ...(isRecord(raw.nodes)
        ? Object.values(raw.nodes).filter((n) => isRecord(n) && n["harness"] === "codex" && n["provider"] === null).map((n) => (n as Record<string, unknown>)["modelId"])
        : []),
      ...(delegationNeedsHarness(grant, "codex") ? [grant!.targets["codex"]!.modelId] : []),
    ];
    if (!isRecord(worker) || worker.executableSha256 !== codex.identity.contentSha256 ||
        !models.every((m) => typeof m === "string" && isEnforcedCodexCatalogEntry(worker.catalogEntry, m))) {
      return { ok: false, code: "decision_malformed", reason: "decision codexWorker record is absent, unverified for the approved Codex executable, or not the enforced catalog for the bound model" };
    }
    // Native Profile entries (wired, disabled): when present each must be exactly the enforced entry.
    const natives = worker.nativeCatalogEntries;
    if (natives !== undefined) {
      const keys = isRecord(natives) ? Object.keys(natives) : [];
      if (!isRecord(natives) || keys.length === 0 ||
          !keys.every((k) => (k === "review" || k === "implement") &&
            models.every((m) => typeof m === "string" && isEnforcedCodexNativeCatalogEntry(natives[k], m, k)))) {
        return { ok: false, code: "decision_malformed", reason: "decision codexWorker carries a native catalog entry that is not the enforced entry for its Profile and the bound model" };
      }
    }
  } else if ((raw as { codexWorker?: unknown }).codexWorker !== undefined) {
    return { ok: false, code: "decision_malformed", reason: "decision carries a codexWorker record but binds no codex worker" };
  }
  // DeepSeek Harness: a DeepSeek identity and pin exist exactly when a deepseek node does.
  const deepseekNodes = (isRecord(raw.nodes)
    ? Object.values(raw.nodes).filter((n) => isRecord(n) && n["harness"] === "deepseek-acp" && n["provider"] === null).length
    : 0) + (delegationNeedsHarness(grant, "deepseek-acp") ? 1 : 0);
  const rawDeepseek = (raw as { approvedDeepseekExecutor?: unknown }).approvedDeepseekExecutor;
  if (deepseekNodes > 0 && (rawDeepseek === undefined || rawDeepseek === null)) {
    return { ok: false, code: "decision_incomplete", reason: "decision binds a deepseek worker but carries no approvedDeepseekExecutor identity" };
  }
  if (deepseekNodes === 0 && rawDeepseek !== undefined) {
    return { ok: false, code: "decision_malformed", reason: "decision carries an approvedDeepseekExecutor identity but binds no deepseek worker" };
  }
  if (rawDeepseek !== undefined) {
    const deepseek = validateExecutorIdentity(rawDeepseek);
    if (!deepseek.ok) {
      return { ok: false, code: "decision_malformed", reason: `decision has a malformed approvedDeepseekExecutor identity: ${deepseek.reason}` };
    }
    const worker = (raw as { deepseekWorker?: unknown }).deepseekWorker;
    if (!isDeepseekWorkerRecord(worker) || worker.executableSha256 !== deepseek.identity.contentSha256) {
      return { ok: false, code: "decision_malformed", reason: "decision deepseekWorker record is absent, malformed, or unverified for the approved DeepSeek executable" };
    }
    const toolBoundary = deepseekRecordProblem(worker);
    if (toolBoundary !== null) {
      return { ok: false, code: "decision_malformed", reason: `decision deepseekWorker is not an admissible Text/Consult configuration: ${toolBoundary}` };
    }
  } else if ((raw as { deepseekWorker?: unknown }).deepseekWorker !== undefined) {
    return { ok: false, code: "decision_malformed", reason: "decision carries a deepseekWorker record but binds no deepseek worker" };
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

  // CS-03 §5: project canonicalRoot binding — fail if the decision was made
  // for a different project root than the loading process.
  if (binding.canonicalRoot !== undefined) {
    const decisionRoot = (raw.projectIdentity as Record<string, unknown>).canonicalRoot as string;
    if (decisionRoot !== binding.canonicalRoot) {
      return {
        ok: false,
        code: "project_mismatch",
        reason:
          `decision was made for project root "${decisionRoot}", ` +
          `not "${binding.canonicalRoot}"`,
      };
    }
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

  const decision = raw as unknown as ExecutableDecision;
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
