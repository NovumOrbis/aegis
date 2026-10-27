/**
 * Harness-initiated delegation: the authorization record (V1 Slice 2).
 *
 * Authority comes from the operator's policy (`delegation`) and is materialised
 * by PolicyGate into the PolicyDecision a human approves with the plan. Nothing
 * a model or the MCP bridge says can create or widen it: the decision names the
 * parent nodes that may delegate and the harnesses each may delegate to, with
 * the model every target is bound to (never re-derived at execution).
 *
 * First-version limits (adjustable parameters, not a recursion platform):
 * depth 1, at most `maxPerInvocation` delegations per parent invocation (policy,
 * default 2), one in flight at a time. A child is a no-tool text_consult
 * invocation, so it can never hold more than its parent granted and nested
 * Implement is not expressible.
 */
import type { AlphaHarnessId, ModelTier } from "./agent-invocation.js";

export const DELEGATION_MAX_DEPTH = 1;
export const DELEGATION_DEFAULT_MAX_PER_INVOCATION = 2;
export const DELEGATION_MAX_PER_INVOCATION_CEILING = 5;
export const DELEGATION_MAX_CONCURRENT = 1;
export const DELEGATION_DEFAULT_TIMEOUT_MS = 120_000;
export const DELEGATION_MAX_TIMEOUT_MS = 600_000;
/** Bytes of delegated task text a parent may send and of result text it may receive. */
export const DELEGATION_MAX_TASK_BYTES = 16 * 1024;
export const DELEGATION_MAX_RESULT_BYTES = 64 * 1024;

export const DELEGATION_SERVER_NAME = "aegis" as const;
export const DELEGATION_TOOL_NAME = "aegis_delegate" as const;
/** The tool name a Claude-style host exposes for an MCP server's tool. */
export const DELEGATION_CLAUDE_TOOL = `mcp__${DELEGATION_SERVER_NAME}__${DELEGATION_TOOL_NAME}` as const;

/** Harnesses a parent may delegate to. */
export const DELEGATION_TARGET_HARNESSES: readonly AlphaHarnessId[] = ["claude", "codex", "deepseek-acp"];

export interface DelegationTargetBinding {
  readonly modelId: string;
  readonly modelTier: ModelTier;
}

export interface DelegationGrant {
  readonly maxDepth: number;
  readonly maxPerInvocation: number;
  readonly maxConcurrent: number;
  readonly timeoutMs: number;
  /** Parent node id → the harnesses that node's invocations may delegate to. */
  readonly nodes: Readonly<Record<string, readonly string[]>>;
  /** Target harness id → the model that target is bound to. */
  readonly targets: Readonly<Record<string, DelegationTargetBinding>>;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const TIERS: readonly string[] = ["haiku", "sonnet", "opus"];
const MODEL_RE = /^[A-Za-z0-9._:/@-]{1,128}$/;

/** Structural check of a persisted grant; false when it is not exactly well formed. */
export function isDelegationGrant(value: unknown): value is DelegationGrant {
  if (!isObject(value)) return false;
  const int = (v: unknown, min: number, max: number): boolean => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
  if (!int(value["maxDepth"], 1, DELEGATION_MAX_DEPTH) ||
      !int(value["maxPerInvocation"], 1, DELEGATION_MAX_PER_INVOCATION_CEILING) ||
      !int(value["maxConcurrent"], 1, DELEGATION_MAX_CONCURRENT) ||
      !int(value["timeoutMs"], 1000, DELEGATION_MAX_TIMEOUT_MS)) return false;
  const nodes = value["nodes"];
  const targets = value["targets"];
  if (!isObject(nodes) || !isObject(targets) || Object.keys(nodes).length === 0) return false;
  for (const [harness, binding] of Object.entries(targets)) {
    if (!(DELEGATION_TARGET_HARNESSES as readonly string[]).includes(harness) || !isObject(binding)) return false;
    if (typeof binding["modelId"] !== "string" || !MODEL_RE.test(binding["modelId"]) ||
        typeof binding["modelTier"] !== "string" || !TIERS.includes(binding["modelTier"])) return false;
  }
  for (const list of Object.values(nodes)) {
    if (!Array.isArray(list) || list.length === 0 || new Set(list).size !== list.length) return false;
    if (!list.every((t) => typeof t === "string" && Object.prototype.hasOwnProperty.call(targets, t))) return false;
  }
  return true;
}

/** The harnesses `nodeId` may delegate to under this grant (empty when none). */
export function delegationTargetsFor(grant: DelegationGrant | undefined, nodeId: string): readonly string[] {
  if (grant === undefined || !Object.prototype.hasOwnProperty.call(grant.nodes, nodeId)) return [];
  return grant.nodes[nodeId] ?? [];
}

/** True when some granted node can delegate to `harness` (its executable must then be approved). */
export function delegationNeedsHarness(grant: DelegationGrant | undefined, harness: string): boolean {
  return grant !== undefined && Object.values(grant.nodes).some((list) => list.includes(harness));
}

/** Operator policy `delegation` block, as written in policy.json. */
export interface DelegationPolicyConfig {
  readonly nodeTypes: readonly string[];
  readonly targets: readonly string[];
  readonly maxPerInvocation: number;
  readonly timeoutMs: number;
  /** Experimental, absent by default: the tier a Claude delegation target is bound to (default sonnet). */
  readonly claudeTier?: "haiku" | "sonnet";
}

/** Parse the policy block; null when unusable (the policy loader warns and ignores it). */
export function parseDelegationPolicy(value: unknown, governedNodeTypes: readonly string[]): DelegationPolicyConfig | null {
  if (!isObject(value)) return null;
  const nodeTypes = value["nodeTypes"];
  const targets = value["targets"];
  if (!Array.isArray(nodeTypes) || nodeTypes.length === 0 || !nodeTypes.every((t) => typeof t === "string" && governedNodeTypes.includes(t))) return null;
  if (!Array.isArray(targets) || targets.length === 0 ||
      !targets.every((t) => typeof t === "string" && (DELEGATION_TARGET_HARNESSES as readonly string[]).includes(t))) return null;
  const max = value["maxPerInvocation"] ?? DELEGATION_DEFAULT_MAX_PER_INVOCATION;
  const timeout = value["timeoutMs"] ?? DELEGATION_DEFAULT_TIMEOUT_MS;
  if (typeof max !== "number" || !Number.isSafeInteger(max) || max < 1 || max > DELEGATION_MAX_PER_INVOCATION_CEILING) return null;
  if (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout < 1000 || timeout > DELEGATION_MAX_TIMEOUT_MS) return null;
  const tier = value["claudeTier"];
  if (tier !== undefined && tier !== "haiku" && tier !== "sonnet") return null;
  return {
    nodeTypes: [...new Set(nodeTypes as string[])], targets: [...new Set(targets as string[])], maxPerInvocation: max, timeoutMs: timeout,
    ...(tier !== undefined ? { claudeTier: tier } : {}),
  };
}
