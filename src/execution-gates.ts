/**
 * Gated tasks — the single source for "which tasks of this plan need explicit
 * human authorization beyond ordinary plan approval, and why" (PA-2, HD-1
 * Option A).
 *
 * A task is gated when the execution gate would refuse it without an explicit
 * approval:
 *
 *   - `hard_floor`   — a compiled-in hard-floor operation (`HARD_FLOOR_OPS`) is
 *                      evident in the task's name/description (`deriveOperations`);
 *   - `l4_destructive` — an L4 task whose text evidences `file_delete`;
 *   - `policy_requires_approval` — the bound PolicyDecision marks the node
 *                      `requireHumanApproval` (risk baseline, policy file,
 *                      failure history), or does not validly cover it.
 *
 * `gatedTaskFor` is what the execution gate enforces per node; `gatedTasks`
 * maps the same function over a plan for the approval primitive, the
 * governance projection, and the CLI. There is no second rule set: what the
 * human is shown and confirms is exactly what execution enforces.
 *
 * The set is a deterministic function of (plan, decision). Because the plan
 * approval binding pins both — `planHash` hashes the full plan and
 * `decisionId` hashes the full decision — a confirmation recorded under a
 * binding is meaningful only for that exact binding and derivation.
 */

import { sha256Json } from "./agent-invocation.js";
import { deriveOperations, HARD_FLOOR_OPS, type OperationType } from "./autonomy.js";
import type { DAGNode, DAGPlan } from "./decomposer.js";
import { effectiveNodePolicy, resolveNodePolicy } from "./policy-decision-guard.js";
import type { PolicyDecision } from "./policy-gate.js";

export const GATED_TASK_SET_CONTRACT = "aegis.gated-task-set.v1" as const;

/** Provenance prefix for a node the bound decision does not validly cover. */
export const DECISION_DENIED_PROVENANCE_PREFIX = "decision_denied:" as const;

export type GatedTaskReason =
  | { readonly kind: "hard_floor"; readonly op: OperationType }
  | { readonly kind: "l4_destructive" }
  | { readonly kind: "policy_requires_approval"; readonly provenance: string };

export interface GatedTask {
  readonly nodeId: string;
  readonly reasons: readonly GatedTaskReason[];
}

export interface GatedTaskSet {
  readonly contract: typeof GATED_TASK_SET_CONTRACT;
  /** Sorted by node id; each node at most once; reasons in canonical order. */
  readonly tasks: readonly GatedTask[];
  /** `sha256Json({ contract, tasks })` — structural content only, no display text. */
  readonly digest: string;
}

export type GateNode = Pick<DAGNode, "id" | "type" | "name" | "description" | "risk_level">;

/**
 * The gating requirement of one node under the bound decision, or `null` when
 * ordinary plan approval is sufficient. This is the function the execution
 * gate enforces.
 */
export function gatedTaskFor(node: GateNode, decision: PolicyDecision | undefined | null): GatedTask | null {
  const reasons: GatedTaskReason[] = [];
  const ops = deriveOperations(node);
  for (const op of HARD_FLOOR_OPS) {
    if (ops.includes(op)) reasons.push({ kind: "hard_floor", op });
  }
  if (node.risk_level === "L4" && ops.includes("file_delete")) reasons.push({ kind: "l4_destructive" });

  const resolution = resolveNodePolicy(decision, node.id, node.type);
  const policy = effectiveNodePolicy(resolution);
  if (policy?.requireHumanApproval === true) {
    const provenance = resolution.status === "denied"
      ? `${DECISION_DENIED_PROVENANCE_PREFIX}${resolution.code}`
      : typeof policy.provenance?.approval === "string" && policy.provenance.approval.length > 0
        ? policy.provenance.approval
        : "unspecified";
    reasons.push({ kind: "policy_requires_approval", provenance });
  }
  return reasons.length === 0 ? null : { nodeId: node.id, reasons };
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Structural content of a set, the only material its digest covers. */
function digestMaterial(tasks: readonly GatedTask[]): unknown {
  return {
    contract: GATED_TASK_SET_CONTRACT,
    tasks: tasks.map(task => ({
      nodeId: task.nodeId,
      reasons: task.reasons.map(reason => ({ ...reason })),
    })),
  };
}

export function gatedTaskSetDigest(tasks: readonly GatedTask[]): string {
  return sha256Json(digestMaterial(tasks));
}

/** The complete gated-task set of a plan under its bound decision. */
export function gatedTasks(plan: Pick<DAGPlan, "nodes">, decision: PolicyDecision | undefined | null): GatedTaskSet {
  const seen = new Set<string>();
  for (const node of plan.nodes) {
    if (seen.has(node.id)) throw new Error(`plan node id "${node.id}" occurs more than once`);
    seen.add(node.id);
  }
  const tasks = plan.nodes
    .map(node => gatedTaskFor(node, decision))
    .filter((task): task is GatedTask => task !== null)
    .sort((a, b) => compareIds(a.nodeId, b.nodeId));
  return { contract: GATED_TASK_SET_CONTRACT, tasks, digest: gatedTaskSetDigest(tasks) };
}

/**
 * A set can be confirmed by plan approval only when the bound decision validly
 * covers every gated node. A DENY_ALL resolution is never made runnable by a
 * human confirmation.
 */
export function unconfirmableGatedTasks(set: GatedTaskSet): string[] {
  return set.tasks
    .filter(task => task.reasons.some(reason =>
      reason.kind === "policy_requires_approval" &&
      reason.provenance.startsWith(DECISION_DENIED_PROVENANCE_PREFIX)))
    .map(task => task.nodeId);
}

export type GatedIdComparison =
  | { equal: true }
  | { equal: false; missing: string[]; extra: string[]; duplicate: string[] };

/**
 * Exact set equality between the authoritative set and ids echoed by a
 * surface. Order is irrelevant; duplicates are refused as tampering.
 */
export function compareGatedTaskIds(set: GatedTaskSet, ids: readonly string[]): GatedIdComparison {
  const expected = new Set(set.tasks.map(task => task.nodeId));
  const supplied = new Set<string>();
  const duplicate: string[] = [];
  for (const id of ids) {
    if (supplied.has(id)) duplicate.push(id);
    supplied.add(id);
  }
  const missing = [...expected].filter(id => !supplied.has(id)).sort(compareIds);
  const extra = [...supplied].filter(id => !expected.has(id)).sort(compareIds);
  if (missing.length === 0 && extra.length === 0 && duplicate.length === 0) return { equal: true };
  return { equal: false, missing, extra, duplicate: [...new Set(duplicate)].sort(compareIds) };
}

// ─── Persisted-form validation ───────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function reasonOrder(reason: GatedTaskReason): string {
  switch (reason.kind) {
    case "hard_floor": return `0:${HARD_FLOOR_OPS.indexOf(reason.op)}`;
    case "l4_destructive": return "1:";
    case "policy_requires_approval": return `2:${reason.provenance}`;
  }
}

function parseReason(value: unknown): GatedTaskReason {
  if (!isRecord(value)) throw new Error("gated-task reason must be an object");
  const keys = Object.keys(value).sort();
  if (value.kind === "hard_floor") {
    if (keys.join(",") !== "kind,op") throw new Error("hard_floor reason must carry exactly kind and op");
    if (typeof value.op !== "string" || !(HARD_FLOOR_OPS as readonly string[]).includes(value.op)) {
      throw new Error("hard_floor reason names an operation outside the hard floor");
    }
    return { kind: "hard_floor", op: value.op as OperationType };
  }
  if (value.kind === "l4_destructive") {
    if (keys.join(",") !== "kind") throw new Error("l4_destructive reason must carry only kind");
    return { kind: "l4_destructive" };
  }
  if (value.kind === "policy_requires_approval") {
    if (keys.join(",") !== "kind,provenance") throw new Error("policy reason must carry exactly kind and provenance");
    if (typeof value.provenance !== "string" || value.provenance.length === 0) {
      throw new Error("policy reason provenance must be a non-empty string");
    }
    return { kind: "policy_requires_approval", provenance: value.provenance };
  }
  throw new Error("gated-task reason kind is unknown");
}

/**
 * Validate a persisted gated-task set: exact shape, canonical ordering, unique
 * nodes, and a digest that recomputes. Throws on any deviation.
 */
export function parseGatedTaskSet(value: unknown): GatedTaskSet {
  if (!isRecord(value)) throw new Error("gated-task set must be an object");
  if (Object.keys(value).sort().join(",") !== "contract,digest,tasks") {
    throw new Error("gated-task set must carry exactly contract, tasks and digest");
  }
  if (value.contract !== GATED_TASK_SET_CONTRACT) throw new Error("gated-task set contract is unknown");
  if (!Array.isArray(value.tasks)) throw new Error("gated-task set tasks must be an array");
  if (typeof value.digest !== "string" || !/^[0-9a-f]{64}$/.test(value.digest)) {
    throw new Error("gated-task set digest is malformed");
  }
  const tasks: GatedTask[] = [];
  let previous: string | undefined;
  for (const raw of value.tasks) {
    if (!isRecord(raw) || Object.keys(raw).sort().join(",") !== "nodeId,reasons") {
      throw new Error("gated task must carry exactly nodeId and reasons");
    }
    if (typeof raw.nodeId !== "string" || raw.nodeId.length === 0) throw new Error("gated task nodeId is malformed");
    if (previous !== undefined && compareIds(previous, raw.nodeId) >= 0) {
      throw new Error("gated tasks are not in strictly ascending node order");
    }
    previous = raw.nodeId;
    if (!Array.isArray(raw.reasons) || raw.reasons.length === 0) throw new Error("gated task has no reasons");
    const reasons = raw.reasons.map(parseReason);
    for (let i = 1; i < reasons.length; i++) {
      if (reasonOrder(reasons[i - 1]!) >= reasonOrder(reasons[i]!)) {
        throw new Error("gated-task reasons are not in canonical order");
      }
    }
    tasks.push({ nodeId: raw.nodeId, reasons });
  }
  const digest = gatedTaskSetDigest(tasks);
  if (digest !== value.digest) throw new Error("gated-task set digest does not recompute");
  return { contract: GATED_TASK_SET_CONTRACT, tasks, digest };
}

// ─── Human-readable explanation (projection only; never authority) ───────────

export function describeGatedTaskReason(reason: GatedTaskReason): string {
  switch (reason.kind) {
    case "hard_floor":
      return reason.op === "credential_access"
        ? "The task text mentions credentials or secrets (hard floor: credential_access)."
        : reason.op === "production_deploy"
          ? "The task text mentions deploying, publishing, or releasing (hard floor: production_deploy)."
          : `Hard-floor operation: ${reason.op}.`;
    case "l4_destructive":
      return "An L4 task whose text mentions deleting files or data (hard floor: L4 destructive).";
    case "policy_requires_approval":
      if (reason.provenance.startsWith(DECISION_DENIED_PROVENANCE_PREFIX)) {
        return "The policy decision does not validly cover this task, so it cannot be authorized.";
      }
      switch (reason.provenance) {
        case "risk_baseline": return "Policy requires explicit approval for this task's risk level.";
        case "policy_file": return "The project policy requires explicit approval for this task.";
        case "failure_history": return "Earlier failures of similar work require explicit approval for this task.";
        default: return "Policy requires explicit approval for this task.";
      }
  }
}
