/**
 * Aegis PolicyGate — v3.0.0
 *
 * Deterministic gate (P1/P2) that sits between plan production and the
 * Scheduler/SubAgentBridge. It authorizes per-node capabilities, concurrency,
 * and model tier from three sources, most-restrictive-wins:
 *
 *   baseline (risk_level)  →  intersect .aegis/policy.json  →  tighten from
 *   PatternStore failure history
 *
 * A loaded policy file or failure history can only TIGHTEN the baseline,
 * never loosen it.
 */

import { existsSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "crypto";
import { dirname, join } from "path";
import type { DAGPlan, DAGNode, RiskLevel } from "./decomposer.js";
import type { PatternStore } from "./pattern-store.js";
import { resolveHmacSecret } from "./audit-log.js";
import { type ModelStrategy } from "./model-tiering.js";
import { resolveHarnessWithFallback, DEFAULT_HARNESS } from "./harness-registry.js";
import { type AutonomyConfig, sanitizeAutonomyConfig, shouldPause } from "./autonomy.js";
import { getProvider, getProviderForHarness, detectAvailableProviders, resolveModelForProvider, type ModelTier as ProviderModelTier } from "./provider-registry.js";
import { omnigentConfigFromEnv } from "./omnigent-executor.js";
import type { LocalExecutorIdentity } from "./executor-identity.js";
import { assertWithinProject, resolveCanonicalRoot, getAegisRoot, type ProjectIdentity, ProjectBoundaryError } from "./project-context.js";
import { DEFAULT_MODEL_IDS } from "./model-selection.js";
import { CANONICAL_MODEL_RANK, STATIC_CATALOG_SOURCE } from "./model-intelligence/index.js";
import {
  APPROVED_RUNTIME_CLASS,
  type AssignmentReasonCode,
} from "./assignment/index.js";
// P3-C: Assignment V0 binding. Import only — the semantics live in the three
// authorized regions below (modelTierMap validation, the selectionEngaged
// block, and the concrete modelId resolution).
// P3-D-R1: type-only import for evidence carrier.
import {
  assign,
  enumerateCandidates,
  isApprovedCatalogModelId,
  isAssignmentFailure,
  type AssignmentResult,
  type AssignmentPolicyConfig,
} from "./assignment/index.js";
import { bindReviewerAssignment, type ReviewerAssignment } from "./reviewer-assignment.js";
import { enforcedCodexCatalogEntry, enforcedCodexNativeCatalogEntry, parseCodexVerified, type CodexVerifiedRecord } from "./codex-model-catalog.js";
import { deepseekProfileProblem, deepseekTextProfileProblem, deepseekWorkerFromVerified, parseDeepseekVerified, type DeepseekProfileName, type DeepseekVerifiedRecord } from "./deepseek-acp-config.js";
import { admitHarnessGrant, grantForRequiredCapabilities } from "./execution-profile.js";
import {
  DELEGATION_MAX_CONCURRENT,
  DELEGATION_MAX_DEPTH,
  delegationNeedsHarness,
  parseDelegationPolicy,
  type DelegationGrant,
  type DelegationPolicyConfig,
  type DelegationTargetBinding,
} from "./delegation-grant.js";
import { GOVERNED_NODE_TYPES } from "./node-capability-authority.js";
import { parseProjectChecks, type ProjectCheckGrant } from "./project-check.js";
import {
  CLAUDE_HARNESS_ID,
  CODEX_HARNESS_ID,
  DEEPSEEK_HARNESS_ID,
  isCodexModelId,
  isDeepseekModelId,
  isTextOnlyWorkerHarness,
  DEFAULT_INVOCATION_PROFILE_ID,
  catalogIdentityBinding,
  sealRoleInvocationDecision,
  sha256Bytes,
  sha256Json,
  validateRoleInvocationDecision,
  type AssignmentBinding,
  type RoleInvocationDecision,
} from "./agent-invocation.js";
import { captureApprovedLocalClaudeIdentity } from "./decision-store.js";
import type { ApprovedEnvSpec } from "./executor-identity.js";
import { policyCapabilitiesForNodeType, type PolicyCapability } from "./node-capability-authority.js";

// ─── Shared types ────────────────────────────────────────────────────────────

export type ModelTier = "haiku" | "sonnet" | "opus";
export type ModelSource = "policy" | "learned" | "hint" | "default";
/** PolicyGate's capability vocabulary is owned by the canonical node profile. */
export type Capability = PolicyCapability;

// ─── PolicyConfig ────────────────────────────────────────────────────────────

export interface PolicyConfig {
  /** Worker ceiling. Adaptive cap is min(maxConcurrency, riskCap). Default 3. */
  maxConcurrency?: number;
  /** Model tier pinned for L4 nodes. Default "opus"; set "sonnet" to relax. */
  l4ModelFloor?: Extract<ModelTier, "opus" | "sonnet">;
  /** Recorded failures of a tightening kind required before PolicyGate tightens. Default 2. */
  failureThreshold?: 1 | 2 | 3;
  /** Caps may only REMOVE grants relative to the risk baseline, never add. */
  capabilities?: Partial<Record<Capability, boolean>>;
  /** Force human approval for these node types regardless of risk. */
  requireApprovalForTypes?: string[];
  /** tier → concrete model id. */
  modelTierMap?: Partial<Record<ModelTier, string>>;
  /** Optional hard tier per risk level (L1-L3). l4ModelFloor is the dedicated lever for L4. */
  modelTierByRisk?: Partial<Record<"L1" | "L2" | "L3", ModelTier>>;
  /**
   * NEW (§15.7): which executor backend to use. Default "auto".
   *   "claude"   → always claudeCliExecutor (Omnigent ignored even if present)
   *   "omnigent" → require Omnigent (hard error if unset/unreachable)
   *   "auto"     → use Omnigent if available, else fall back to claudeCliExecutor
   */
  executor?: "claude" | "omnigent" | "auto";
  /**
   * NEW (§15.7): explicit harness override applied to every node, e.g. "codex".
   * When set it wins over the per-risk default (including the L4 → "claude"
   * default). When unset, L4 nodes default to "claude" (most-trusted harness).
   */
  harness?: string;
  /**
   * Codex Worker MVP: the exact Codex model id a `harness: "codex"` worker is
   * bound to (passed as `codex exec -m`). Required for the codex harness; it is
   * not a Claude catalog identity and carries no Aegis price.
   */
  codexModel?: string;
  /**
   * Codex Worker MVP: the operator's verification record — the SHA-256 of the
   * Codex executable whose catalog behaviour they verified, and that version's
   * full ModelInfo for `codexModel`. Without it no codex worker is admitted.
   */
  codexVerified?: CodexVerifiedRecord;
  /**
   * DeepSeek Harness (V1 Slice 1): the exact DeepSeek model id a `deepseek`
   * worker is bound to. Required for the deepseek harness; it is not a Claude
   * catalog identity and carries no Aegis price.
   */
  deepseekModel?: string;
  /**
   * DeepSeek Harness: the operator's verification record — the SHA-256 of the
   * DeepSeek ACP executable, the pinned ACP protocol version and the argv that
   * starts it in ACP stdio mode. Without it no deepseek worker is admitted.
   */
  deepseekVerified?: DeepseekVerifiedRecord;
  /**
   * V1 Slice 2: which worker nodes may delegate a bounded text task to another
   * harness, and to which. Absent ⇒ no delegation exists. This is the only
   * authority for it; it is materialised into the decision a human approves.
   */
  delegation?: DelegationPolicyConfig;
  /**
   * V1 Slice 3: explicitly authorized project checks Aegis runs itself after the
   * plan's work finishes. Absent ⇒ none exist. Each is an exact argv (no shell).
   */
  projectChecks?: ProjectCheckGrant[];
  // ── v4.2 intelligent model & harness selection (design §D.5) ──
  /**
   * How models are chosen. "intelligent" (default) respects the Plan Agent's
   * per-node model_hint; "fixed" uses modelOverrides only; "cost-optimized" /
   * "quality-first" bias the node-type fallback. Always floored by risk.
   */
  modelStrategy?: ModelStrategy;
  /** Per-node-type model pin (nodeType → tier), still floored by risk. */
  modelOverrides?: Record<string, string>;
  /** Domain/default → harness preference map (a "default" key applies globally). */
  harnessPreferences?: Record<string, string>;
  /** Hard allow-list of models; a resolved model outside it is clamped to the nearest allowed. */
  allowedModels?: string[];
  /**
   * Hard allow-list of harnesses, checked against the final harness of every
   * node. A hint-derived harness outside it falls back to "claude"; an explicit
   * `harness` outside it is a conflict and the policy evaluation is refused.
   * Absent means no list.
   */
  allowedHarnesses?: string[];
  /**
   * NEW (v4.4): the autonomy dial. When present, shouldPause() re-derives each
   * node's pause decision (it can REMOVE an L3/L4 risk-baseline pause under
   * "full", but never a deliberately-raised failure-history/approval-type
   * tightening). Absent → exactly today's behavior (the layer is opt-in).
   */
  autonomy?: AutonomyConfig;
  /**
   * NEW (v4.7 — design: private multi-provider design document §2): per-provider
   * config (enable + credential/endpoint override), keyed by provider id
   * ("openai" | "deepseek" | "ollama" | "custom"). `anthropic` is implicit
   * and always present, exactly as `claude` is always available in
   * HARNESS_REGISTRY — it needs no entry here.
   */
  providers?: Record<string, ProviderConfigEntry>;
  /**
   * NEW (v4.7): tie-break rule across providers at the same model tier, used
   * only when no explicit `harness`/hint/harnessPreferences resolves the node
   * (§5 of the design doc). Never overrides an L4 node's "claude" default.
   */
  providerStrategy?: ProviderStrategy;
  /** Conservative pre-graph floor for Spec/Plan; defaults to L2 and may only raise. */
  prePlanRiskFloor?: Extract<RiskLevel, "L2" | "L3" | "L4">;
}

export interface ProviderConfigEntry {
  enabled?: boolean;
  baseUrl?: string;
  apiKeyEnv?: string;
}

export type ProviderStrategy = "cost-optimized" | "quality-first" | "local-first";

/** Input owned by the orchestration runtime for one logical pre-graph role. */
export interface PreGraphRoleInput {
  readonly role: "spec_agent" | "plan_agent";
  readonly runId: string;
  readonly executionId: string;
  readonly goal: string;
  readonly transcript?: readonly Readonly<Record<string, unknown>>[];
  readonly confirmedSpec?: Readonly<Record<string, unknown>>;
  readonly round?: number;
  readonly maxRounds?: number;
}

/** Capture-time seams for deterministic authority tests; production leaves them absent. */
export interface RoleInvocationOptions {
  readonly executorCommand?: string;
  readonly approvedEnv?: ApprovedEnvSpec;
  readonly argv0?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly now?: () => Date;
}

/** Typed failure for a role decision that cannot become complete authority. */
export class RoleInvocationPolicyError extends Error {
  constructor(readonly code: "ASSIGNMENT_FAILED" | "NO_APPROVED_RUNTIME" | "AUTHORITY_MALFORMED", message: string) {
    super(`policy-gate: ${code}: ${message}`);
    this.name = "RoleInvocationPolicyError";
  }
}

export const POLICY_DEFAULTS = {
  maxConcurrency: 3,
  l4ModelFloor: "opus",
  failureThreshold: 2,
} as const;

// ─── PolicySource ─────────────────────────────────────────────────────────────

/**
 * Authority record of the exact policy artefact that produced a decision.
 * Recorded in PolicyDecision and inside computeDecisionId material. CS-03 §4/§5.
 */
export interface PolicySource {
  /** Absolute, realpath'd, boundary-checked path. Always present even when the file is not. */
  path: string;
  /** Whether a policy file existed at decision time. */
  present: boolean;
  /** sha256 of the exact bytes read. null iff present === false. */
  sha256: string | null;
  /** Signature disposition observed at decision time. */
  signature: "verified" | "absent";
}

// ─── PolicyDecision / NodePolicy ─────────────────────────────────────────────

export type PolicyProvenance =
  | "risk_baseline"
  | "policy_file"
  | "failure_history"
  | "node_type"
  | "plan_capability_ceiling"
  | "plan_hint";

/**
 * P3-D-R1: Assignment V0 evidence carried from the authoritative PolicyGate
 * decision to the audit layer.
 *
 * DESCRIPTIVE PROVENANCE ONLY — never read back as model-selection authority,
 * tier input, capability input, approval input, routing input, or executor
 * identity input. Immutable after the policy decision.
 */
export interface NodeAssignmentEvidence {
  /** Exact live `selectionEngaged` value at the authoritative decision. */
  readonly engaged: boolean;
  /** Exact ordered `AssignmentResult.reasonCodes`; `[]` when not engaged. */
  readonly reasonCodes: readonly AssignmentReasonCode[];
}

export interface NodePolicy {
  nodeId: string;
  nodeType: string;
  /** Effective risk level (post-StrategyAdapter, pre-PolicyGate). */
  effectiveRisk: RiskLevel;
  allowFileWrite: boolean;
  allowShell: boolean;
  allowNetwork: boolean;
  allowGitOps: boolean;
  /** When true, this node must pass the ApprovalGate regardless of risk. */
  requireHumanApproval: boolean;
  /** Baseline/advisory tier (sonnet for L1-L3, the L4 floor for L4). */
  modelTier: ModelTier;
  /** Hard tier override (set only when policy forces a tier); absent = advisory only. */
  model?: ModelTier | undefined;
  /**
   * Resolved harness for this node. MANDATORY (CS-04): always set to a concrete
   * harness at decision time; execution path reads this, not hints or cfg.harness.
   */
  harness: string;
  /**
   * Backing provider id (CS-04). null = anthropic-native ("claude" harness).
   * Non-null = the provider id whose endpoint will be invoked.
   */
  provider: string | null;
  /**
   * Concrete model id resolved at decision time (CS-04). This is the exact id
   * that will be passed to the executor — never re-derived at execution time.
   */
  modelId: string;
  provenance: Partial<Record<Capability | "approval" | "modelTier", PolicyProvenance>>;
  /**
   * P3-D-R1 assignment evidence — optional only for backward compatibility with
   * pre-P3-D-R1 persisted decisions. Every NodePolicy produced by evaluateNode
   * at or after P3-D-R1 includes this carrier. Never read as authority.
   */
  assignment?: NodeAssignmentEvidence;
  /**
   * Governed reviewer authority resolved by PolicyGate. Optional only for
   * backward compatibility with persisted pre-P4 decisions.
   */
  reviewerAssignment?: ReviewerAssignment;
}

export interface PolicyDecision {
  executionId: string;
  riskLevel: RiskLevel;
  /** Execution-wide: may every node run without human confirmation? */
  autoExecute: boolean;
  /** Computed worker ceiling for this execution. */
  maxConcurrency: number;
  /** Per-node grants + tier, keyed by nodeId. */
  nodes: Record<string, NodePolicy>;
  /** True if a per-execution human approval is required up front (e.g. any L4). */
  requireExecutionApproval: boolean;
  /**
   * Resolved executor backend for this execution. CS-04: "auto" is NEVER stored;
   * it is resolved to "claude" or "omnigent" at decision time.
   */
  executor: "claude" | "omnigent";
  rationale: string;
  decidedAt: string; // ISO-8601
  /** Project this decision was made for. CS-03 §5. */
  projectIdentity: ProjectIdentity;
  /** Exact policy artefact that produced this decision. CS-03 §5. */
  policySource: PolicySource;
  /** Per-provider endpoint config captured at decision time. CS-04 §4. */
  providerEndpoints: Record<string, { baseUrl: string; apiKeyEnv: string }>;
  /**
   * Codex Worker MVP: present exactly when a node binds the codex worker. The
   * executable digest the operator verified, and the enforced single-entry
   * startup catalog (every tool-granting ModelInfo field off) for the bound model.
   */
  codexWorker?: {
    executableSha256: string;
    catalogEntry: Record<string, unknown>;
    /**
     * Wired, currently unreachable (V1 Slice 3): the enforced catalog entry per native Profile a
     * Codex node asks for. Absent from every decision while native Profiles are disabled.
     */
    nativeCatalogEntries?: Record<string, Record<string, unknown>>;
  };
  /**
   * DeepSeek Harness (V1 Slice 1): present exactly when a node binds the
   * deepseek worker. The operator-verified executable digest, pinned ACP
   * protocol version and launch argv.
   */
  deepseekWorker?: DeepseekVerifiedRecord;
  /**
   * V1 Slice 2: present exactly when some node may delegate. Integrity-protected
   * in the decision id; never widened by a model or the MCP bridge.
   */
  delegation?: DelegationGrant;
  /** V1 Slice 3: the approved project checks; approval adds each one's executable identity. */
  projectChecks?: ProjectCheckGrant[];
}

/**
 * A decision that may AUTHORIZE EXECUTION (P0-B2 / PKG-C3).
 *
 * `PolicyDecision` is the result of *evaluating* policy; evaluation is not
 * authority and cannot reach a spawn. The moment a decision is persisted,
 * stamped, or enforced it must name the exact executor it approves, so the
 * identity is REQUIRED here — never optional, nullable, or defaultable. There
 * is no legacy or compatibility variant: a decision without a valid
 * `approvedExecutor` cannot be stamped (`stampDecision`), cannot be persisted
 * (`saveDecision`), and cannot be validated for execution (`validateDecision`).
 *
 * `approvedExecutor` binds the executor identity captured at approval time
 * (`resolveLocalExecutorIdentity`, PKG-C2). It says WHICH executable was
 * approved; it does NOT prove which bytes are later executed — pre-spawn
 * revalidation is PKG-C4 and residual R4-LOCAL remains open (ADR-006).
 */
export type ExecutableDecision = PolicyDecision & {
  approvedExecutor: LocalExecutorIdentity;
  /** Present exactly when some node is bound to the codex worker harness. */
  approvedCodexExecutor?: LocalExecutorIdentity;
  /** Present exactly when some node is bound to the deepseek worker harness. */
  approvedDeepseekExecutor?: LocalExecutorIdentity;
};

// ─── Baseline-by-risk ────────────────────────────────────────────────────────

interface RiskBaseline {
  autoExecute: boolean;
  requireHumanApproval: boolean;
  allowFileWrite: boolean;
  allowShell: boolean;
  allowNetwork: boolean;
  allowGitOps: boolean;
  modelTier: ModelTier;
}

function riskBaseline(level: RiskLevel, l4ModelFloor: ModelTier): RiskBaseline {
  switch (level) {
    case "L1":
    case "L2":
      return { autoExecute: true, requireHumanApproval: false, allowFileWrite: true, allowShell: true, allowNetwork: true, allowGitOps: false, modelTier: "sonnet" };
    case "L3":
      return { autoExecute: true, requireHumanApproval: false, allowFileWrite: true, allowShell: true, allowNetwork: true, allowGitOps: false, modelTier: "sonnet" };
    case "L4":
      return { autoExecute: false, requireHumanApproval: true, allowFileWrite: true, allowShell: true, allowNetwork: true, allowGitOps: true, modelTier: l4ModelFloor };
    default:
      // F05: fail closed — an unrecognized risk level gets the L4 baseline,
      // never a permissive one.
      return { autoExecute: false, requireHumanApproval: true, allowFileWrite: true, allowShell: true, allowNetwork: true, allowGitOps: true, modelTier: l4ModelFloor };
  }
}

/** Safety cap: L4 → 1, L3 → 2, else the configured maxConcurrency. Non-configurable. */
export function riskCap(level: RiskLevel, maxConcurrency: number): number {
  if (level === "L4") return Math.min(1, maxConcurrency);
  if (level === "L3") return Math.min(2, maxConcurrency);
  return maxConcurrency;
}

// ─── Node-type masking ───────────────────────────────────────────────────────

function nodeTypeAllows(nodeType: string, capability: Capability): boolean {
  return policyCapabilitiesForNodeType(nodeType).includes(capability);
}

// ─── Policy file loading ─────────────────────────────────────────────────────
//
// F01/F03/F04: the policy file is untrusted input (it can be edited by anyone
// with filesystem access, or shipped by a compromised dependency/CI step), so
// every field is validated by type, range, and enum membership before it is
// trusted. A field that fails validation is dropped (its built-in default
// applies downstream) — one malformed field never discards an otherwise-valid
// config, and a malformed file never crashes the process.
//
// F06: if `${configPath}.sig` exists, the file's content is verified against
// it (HMAC-SHA256, using the same keyfile the audit log signs with) before
// it is parsed at all. A present-but-invalid signature rejects the whole file
// (fail closed); a missing signature is accepted for backward compatibility.

const HARNESS_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const VALID_MODEL_TIERS: ModelTier[] = ["haiku", "sonnet", "opus"];
const VALID_RISKS_FOR_TIER_MAP = ["L1", "L2", "L3"] as const;
const POLICY_CAPABILITY_KEYS = ["fileWrite", "shell", "network", "gitOps"] as const satisfies readonly Capability[];

function warnInvalid(reason: string): void {
  process.stderr.write(`[aegis] policy: ignoring invalid config — ${reason}, using defaults\n`);
}

/**
 * An explicitly supplied security constraint that is malformed rejects the
 * whole policy file. Dropping it would leave the permissive default in force
 * while the operator believes the constraint applies. `field` is the path of
 * the offending value inside the policy document.
 */
function rejectSecurityField(field: string, requirement: string, got: unknown): never {
  throw new PolicyIntegrityError(
    "policy_malformed",
    `policy_malformed: invalid security field ${field} — ${requirement} (got ${JSON.stringify(got)}); the policy file is rejected`,
  );
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const PRIVATE_OR_LINK_LOCAL_HOST_RE =
  /^(127\.|10\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0|\[::1\]|\[fe80:|\[fc|\[fd)/i;

/**
 * Fix M-1: providers.<id>.baseUrl is attacker-editable (policy.json) and feeds
 * straight into the OpenAI-compat executor's `fetch`, carrying a Bearer token
 * read from apiKeyEnv (src/harness-registry.ts). Require https (TLS, so the
 * token can't be sniffed in transit) except for explicit localhost/loopback
 * (legitimate local gateways like Ollama), and reject private/link-local IP
 * literals outright — those would let policy.json redirect API calls (and the
 * attached secret) to an internal network host even under https.
 */
function isSafeProviderBaseUrl(raw: string): boolean {
  if (raw.length === 0) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  const isLoopbackName = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  if (url.protocol === "https:") {
    return !PRIVATE_OR_LINK_LOCAL_HOST_RE.test(host) || isLoopbackName;
  }
  if (url.protocol === "http:") {
    return isLoopbackName;
  }
  return false;
}

/**
 * Thrown by `loadPolicyConfig` and `evaluatePolicy` when a policy file is
 * unreadable, has a bad signature, contains malformed JSON, or carries an invalid security constraint. Callers on
 * the enforcement path must never silently discard or override this error.
 */
export class PolicyIntegrityError extends Error {
  readonly code: "policy_malformed" | "policy_signature_invalid" | "policy_unreadable";
  constructor(code: "policy_malformed" | "policy_signature_invalid" | "policy_unreadable", message: string) {
    super(message);
    this.code = code;
    this.name = "PolicyIntegrityError";
  }
}

/** Path of the detached signature file for a policy config (F06). */
export function policySignaturePath(configPath: string): string {
  return `${configPath}.sig`;
}

/**
 * Compute the HMAC-SHA256 signature (hex) of policy file content.
 * Key is derived from `canonicalRoot` (the project's canonical root), NOT
 * from dirname(configPath) — CS-03 §4 key-derivation correction.
 */
export function signPolicyContent(content: string, canonicalRoot: string): string {
  const secret = resolveHmacSecret(canonicalRoot);
  return createHmac("sha256", secret).update(content).digest("hex");
}

/**
 * Sign a policy file in place, writing `${configPath}.sig`.
 * Derives the key from the project's canonical root (not the file's dir).
 * Used by the `policy-sign` CLI command.
 * @param configPath - path to the policy file
 * @param canonicalRoot - project canonical root (for key derivation and containment)
 */
export function signPolicyFile(configPath: string, canonicalRoot: string): string {
  const content = readFileSync(configPath, "utf8");
  // F-7: canonicalRoot is required — no dirname fallback.
  const keyDir = canonicalRoot;
  const signature = signPolicyContent(content, keyDir);
  const sigPath = policySignaturePath(configPath);
  writeFileSync(sigPath, signature, { encoding: "utf8", mode: 0o600 });
  return sigPath;
}

/** Constant-time comparison of two hex digests (avoids leaking match length via timing). */
function hexEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function verifyPolicySignature(configPath: string, content: string, canonicalRoot: string): boolean {
  const sigPath = policySignaturePath(configPath);
  let stored: string;
  try {
    stored = readFileSync(sigPath, "utf8").trim();
  } catch {
    return false;
  }
  // F-7: canonicalRoot is required — no dirname fallback.
  const keyDir = canonicalRoot;
  const expected = signPolicyContent(content, keyDir);
  return hexEquals(stored, expected);
}

/**
 * Load and verify a policy file, throwing `PolicyIntegrityError` on any integrity
 * failure. F-13: signature failure is now a hard reject, not a warn-and-default.
 */
export function loadPolicyConfig(configPath: string, canonicalRoot: string): PolicyConfig {
  if (!existsSync(configPath)) return {};

  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new PolicyIntegrityError("policy_unreadable", `cannot read ${configPath}: ${reason}`);
  }

  const sigPath = policySignaturePath(configPath);
  if (existsSync(sigPath)) {
    let verified = false;
    try {
      verified = verifyPolicySignature(configPath, raw, canonicalRoot);
    } catch {
      verified = false;
    }
    if (!verified) {
      throw new PolicyIntegrityError("policy_signature_invalid", `policy_signature_invalid: signature verification failed for ${configPath}`);
    }
  } else {
    process.stderr.write(`[aegis] policy: no signature file found for ${configPath} — accepting unsigned config\n`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new PolicyIntegrityError("policy_malformed", `policy_malformed: malformed JSON in ${configPath}: ${reason}`);
  }

  return sanitizePolicyConfig(parsed);
}

// ─── Decision-time policy loading (CS-03 §4) ──────────────────────────────────

/**
 * Typed rejection returned by `loadPolicyForDecision`.
 */
export type PolicyLoadRejection =
  | { error: string; code: "policy_outside_project" }
  | { error: string; code: "policy_malformed" }
  | { error: string; code: "policy_signature_invalid" }
  | { error: string; code: "policy_unreadable" };

/**
 * The single decision-time policy entry point (CS-03 §4).
 *
 * Steps:
 *  1. Canonicalize the path (realpath if exists, else resolveCanonicalRoot)
 *  2. Containment check: must lie inside canonicalRoot → policy_outside_project
 *  3. File absent → present:false, sha256:null, proceed with {} config
 *  4. Read bytes → compute sha256 before any parse
 *  5. If .sig present: verify → policy_signature_invalid on failure
 *  6. Parse JSON → policy_malformed on failure
 *  7. Sanitize → policy_malformed on an invalid security constraint; otherwise
 *     return { config, policySource }
 *
 * Returns `{ config, policySource }` on success, or a typed rejection.
 */
export function loadPolicyForDecision(
  policyPath: string,
  canonicalRoot: string
): { config: PolicyConfig; policySource: PolicySource } | PolicyLoadRejection {
  // 1. Canonicalize the path
  let resolvedPath: string;
  if (existsSync(policyPath)) {
    try {
      resolvedPath = realpathSync(policyPath);
    } catch {
      resolvedPath = policyPath;
    }
  } else {
    resolvedPath = resolveCanonicalRoot(policyPath);
  }

  // 2. Containment check (CS-03 §3)
  try {
    assertWithinProject(resolvedPath, canonicalRoot);
  } catch (err) {
    if (err instanceof ProjectBoundaryError) {
      return { error: err.message, code: "policy_outside_project" };
    }
    return { error: String(err), code: "policy_outside_project" };
  }

  // 3. File absent → proceed with empty config, record absence
  if (!existsSync(resolvedPath)) {
    return {
      config: {},
      policySource: {
        path: resolvedPath,
        present: false,
        sha256: null,
        signature: "absent",
      },
    };
  }

  // 4. Read bytes + sha256
  let rawBytes: Buffer;
  let rawStr: string;
  try {
    rawBytes = readFileSync(resolvedPath);
    rawStr = rawBytes.toString("utf8");
  } catch (err) {
    // ENOENT after existsSync passes = race; treat as unreadable
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return {
        config: {},
        policySource: { path: resolvedPath, present: false, sha256: null, signature: "absent" },
      };
    }
    const reason = err instanceof Error ? err.message : String(err);
    return { error: `cannot read policy file: ${reason}`, code: "policy_unreadable" };
  }
  const sha256 = createHash("sha256").update(rawBytes).digest("hex");

  // 5. Signature check
  const sigPath = policySignaturePath(resolvedPath);
  let signature: "verified" | "absent" = "absent";
  if (existsSync(sigPath)) {
    let verified = false;
    try {
      verified = verifyPolicySignature(resolvedPath, rawStr, canonicalRoot);
    } catch {
      verified = false;
    }
    if (!verified) {
      return {
        error: `signature verification failed for ${resolvedPath}`,
        code: "policy_signature_invalid",
      };
    }
    signature = "verified";
  } else {
    // No sig file — accepted (signature: "absent"), emit notice
    process.stderr.write(`[aegis] policy: no signature file found for ${resolvedPath} — accepting unsigned config\n`);
  }

  // 6. Parse JSON → fail closed (not warn-and-continue)
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawStr);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      error: `malformed JSON in policy file ${resolvedPath}: ${reason}`,
      code: "policy_malformed",
    };
  }

  // 7. Sanitize. Ordinary fields are dropped with a warning; a malformed
  //    security constraint rejects the file (fail closed).
  let config: PolicyConfig;
  try {
    config = sanitizePolicyConfig(parsed);
  } catch (err) {
    if (err instanceof PolicyIntegrityError && err.code === "policy_malformed") {
      return { error: `${err.message.replace(/^policy_malformed: /, "")} in policy file ${resolvedPath}`, code: "policy_malformed" };
    }
    throw err;
  }

  return {
    config,
    policySource: {
      path: resolvedPath,
      present: true,
      sha256,
      signature,
    },
  };
}

/**
 * Validate and coerce a parsed policy document into a PolicyConfig. An invalid
 * ordinary field is dropped with a warning. A root value that is not an object,
 * or an invalid security constraint
 * (capabilities, allowedHarnesses, allowedModels, requireApprovalForTypes,
 * prePlanRiskFloor or its alias) throws `PolicyIntegrityError("policy_malformed")`.
 */
function sanitizePolicyConfig(parsed: unknown): PolicyConfig {
  // A policy file that exists must be a JSON object. Any other root value is
  // rejected: reading it as "no policy" would run on the permissive defaults.
  if (!isPlainObject(parsed)) {
    throw new PolicyIntegrityError(
      "policy_malformed",
      `policy_malformed: the policy document must be a JSON object (got ${JSON.stringify(parsed)}); the policy file is rejected`,
    );
  }
  const raw = parsed;
  const config: PolicyConfig = {};

  if ("maxConcurrency" in raw) {
    const v = raw.maxConcurrency;
    if (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 10) {
      config.maxConcurrency = v;
    } else {
      warnInvalid(`maxConcurrency must be a positive integer ≤ 10 (got ${JSON.stringify(v)})`);
    }
  }

  if ("l4ModelFloor" in raw) {
    const v = raw.l4ModelFloor;
    if (v === "opus" || v === "sonnet") {
      config.l4ModelFloor = v;
    } else {
      warnInvalid(`l4ModelFloor must be "opus" or "sonnet" (got ${JSON.stringify(v)})`);
    }
  }

  if ("failureThreshold" in raw) {
    const v = raw.failureThreshold;
    if (v === 1 || v === 2 || v === 3) {
      config.failureThreshold = v;
    } else {
      warnInvalid(`failureThreshold must be 1, 2, or 3 (got ${JSON.stringify(v)})`);
    }
  }

  // Security constraint: each spelling that is present must be valid, and the
  // two must agree when both are given.
  for (const key of ["prePlanRiskFloor", "pre_plan_risk_floor"] as const) {
    if (!(key in raw)) continue;
    const v = raw[key];
    if (v !== "L2" && v !== "L3" && v !== "L4") rejectSecurityField(key, 'must be "L2" | "L3" | "L4"', v);
    if (config.prePlanRiskFloor !== undefined && config.prePlanRiskFloor !== v) {
      rejectSecurityField(key, `must equal prePlanRiskFloor (${JSON.stringify(config.prePlanRiskFloor)}) when both spellings are given`, v);
    }
    config.prePlanRiskFloor = v;
  }

  if ("executor" in raw) {
    const v = raw.executor;
    if (v === "claude" || v === "omnigent" || v === "auto") {
      config.executor = v;
    } else {
      warnInvalid(`executor must be "claude" | "omnigent" | "auto" (got ${JSON.stringify(v)})`);
    }
  }

  if ("harness" in raw) {
    const v = raw.harness;
    if (typeof v === "string" && HARNESS_RE.test(v)) {
      config.harness = v;
    } else {
      warnInvalid(`harness must match /^[a-zA-Z0-9_-]{1,32}$/ (got ${JSON.stringify(v)})`);
    }
  }

  if ("codexVerified" in raw) {
    const v = parseCodexVerified(raw.codexVerified);
    if (v !== null) {
      config.codexVerified = v;
    } else {
      warnInvalid("codexVerified must be { executableSha256: <sha256 hex>, modelInfo: { slug, ... } }");
    }
  }

  if ("codexModel" in raw) {
    const v = raw.codexModel;
    if (isCodexModelId(v)) {
      config.codexModel = v;
    } else {
      warnInvalid(`codexModel must match /^[A-Za-z0-9._:/@-]{1,128}$/ (got ${JSON.stringify(v)})`);
    }
  }

  if ("deepseekVerified" in raw) {
    const v = parseDeepseekVerified(raw.deepseekVerified);
    if (v !== null) {
      config.deepseekVerified = v;
    } else {
      warnInvalid("deepseekVerified must be { executableSha256: <sha256 hex>, acpProtocolVersion: <integer >= 1>, launchArgs: string[], textProfile?: string, nativeProfiles?: { review?: string, implement?: string } }");
    }
  }

  if ("deepseekModel" in raw) {
    const v = raw.deepseekModel;
    if (isDeepseekModelId(v)) {
      config.deepseekModel = v;
    } else {
      warnInvalid(`deepseekModel must match /^[A-Za-z0-9._:/@-]{1,128}$/ (got ${JSON.stringify(v)})`);
    }
  }

  if ("delegation" in raw) {
    const v = parseDelegationPolicy(raw.delegation, GOVERNED_NODE_TYPES);
    if (v !== null) {
      config.delegation = v;
    } else {
      warnInvalid("delegation must be { nodeTypes: <governed node types>, targets: <claude|codex|deepseek-acp>[], maxPerInvocation?: 1..5, timeoutMs?: 1000..600000, claudeTier?: haiku|sonnet }");
    }
  }

  if ("projectChecks" in raw) {
    const v = parseProjectChecks(raw.projectChecks);
    if (v !== null) {
      config.projectChecks = v;
    } else {
      warnInvalid("projectChecks must be 1..8 of { id: <a-z0-9_->, argv: [<program>, ...args] (not a shell), timeoutMs?: 1000..600000 } with unique ids");
    }
  }

  // Security constraint: a capability entry can only tighten. A malformed block
  // or entry, or a capability name Aegis does not know, rejects the file.
  if ("capabilities" in raw) {
    const v = raw.capabilities;
    if (!isPlainObject(v)) rejectSecurityField("capabilities", "must be an object", v);
    const known: readonly string[] = POLICY_CAPABILITY_KEYS;
    const caps: Partial<Record<Capability, boolean>> = {};
    for (const [key, cv] of Object.entries(v)) {
      if (!known.includes(key)) rejectSecurityField(`capabilities.${key}`, `is not a capability (expected ${POLICY_CAPABILITY_KEYS.join(" | ")})`, cv);
      if (typeof cv !== "boolean") rejectSecurityField(`capabilities.${key}`, "must be a boolean", cv);
      caps[key as Capability] = cv;
    }
    if (Object.keys(caps).length > 0) config.capabilities = caps;
  }

  // Security constraint: a node type that does not exist would never match.
  if ("requireApprovalForTypes" in raw) {
    const v = raw.requireApprovalForTypes;
    if (!Array.isArray(v)) rejectSecurityField("requireApprovalForTypes", "must be an array of node types", v);
    const nodeTypes: readonly string[] = GOVERNED_NODE_TYPES;
    v.forEach((entry, index) => {
      if (typeof entry !== "string" || !nodeTypes.includes(entry)) {
        rejectSecurityField(`requireApprovalForTypes[${index}]`, `must be one of ${GOVERNED_NODE_TYPES.join(" | ")}`, entry);
      }
    });
    config.requireApprovalForTypes = v as string[];
  }

  if ("modelTierMap" in raw) {
    const v = raw.modelTierMap;
    if (isPlainObject(v)) {
      const map: Partial<Record<ModelTier, string>> = {};
      for (const tier of VALID_MODEL_TIERS) {
        if (!(tier in v)) continue;
        const mv = v[tier];
        if (typeof mv !== "string" || mv.length === 0) {
          warnInvalid(`modelTierMap.${tier} must be a non-empty string (got ${JSON.stringify(mv)})`);
          continue;
        }
        // D2: a policy pin may constrain, pin, or narrow the eligible model, but
        // a bare non-empty string must never mint a trusted executable identity.
        // The pin is RETAINED even when it fails this check, so the
        // authoritative assignment-time check below fails closed
        // (UNKNOWN_POLICY_MODEL) rather than silently falling back to
        // DEFAULT_MODEL_IDS. This warning is the early, readable diagnostic.
        // Not warnInvalid(): that wording says the value is ignored and defaults
        // are used, and neither is true here — the pin is kept precisely so it
        // cannot be defaulted away.
        if (!isApprovedCatalogModelId(mv)) {
          process.stderr.write(
            `[aegis] policy: modelTierMap.${tier} pins ${JSON.stringify(mv)}, which is not an approved catalog model id — it is NOT ignored; assignment will fail closed with UNKNOWN_POLICY_MODEL\n`
          );
        }
        map[tier] = mv;
      }
      if (Object.keys(map).length > 0) config.modelTierMap = map;
    } else {
      warnInvalid(`modelTierMap must be an object (got ${JSON.stringify(v)})`);
    }
  }

  if ("modelTierByRisk" in raw) {
    const v = raw.modelTierByRisk;
    if (isPlainObject(v)) {
      const map: Partial<Record<"L1" | "L2" | "L3", ModelTier>> = {};
      for (const risk of VALID_RISKS_FOR_TIER_MAP) {
        if (!(risk in v)) continue;
        const rv = v[risk];
        if (rv === "haiku" || rv === "sonnet" || rv === "opus") map[risk] = rv;
        else warnInvalid(`modelTierByRisk.${risk} must be "haiku" | "sonnet" | "opus" (got ${JSON.stringify(rv)})`);
      }
      if (Object.keys(map).length > 0) config.modelTierByRisk = map;
    } else {
      warnInvalid(`modelTierByRisk must be an object (got ${JSON.stringify(v)})`);
    }
  }

  // ── v4.2 intelligent selection fields (design §D.5) ──

  if ("modelStrategy" in raw) {
    const v = raw.modelStrategy;
    if (v === "intelligent" || v === "cost-optimized" || v === "quality-first" || v === "fixed") {
      config.modelStrategy = v;
    } else {
      warnInvalid(`modelStrategy must be "intelligent" | "cost-optimized" | "quality-first" | "fixed" (got ${JSON.stringify(v)})`);
    }
  }

  if ("modelOverrides" in raw) {
    const v = raw.modelOverrides;
    if (isPlainObject(v)) {
      const map: Record<string, string> = {};
      for (const [k, mv] of Object.entries(v)) {
        if (mv === "haiku" || mv === "sonnet" || mv === "opus") map[k] = mv;
        else warnInvalid(`modelOverrides.${k} must be "haiku" | "sonnet" | "opus" (got ${JSON.stringify(mv)})`);
      }
      if (Object.keys(map).length > 0) config.modelOverrides = map;
    } else {
      warnInvalid(`modelOverrides must be an object (got ${JSON.stringify(v)})`);
    }
  }

  if ("harnessPreferences" in raw) {
    const v = raw.harnessPreferences;
    if (isPlainObject(v)) {
      const map: Record<string, string> = {};
      for (const [k, hv] of Object.entries(v)) {
        if (typeof hv === "string" && HARNESS_RE.test(hv)) map[k] = hv;
        else warnInvalid(`harnessPreferences.${k} must match /^[a-zA-Z0-9_-]{1,32}$/ (got ${JSON.stringify(hv)})`);
      }
      if (Object.keys(map).length > 0) config.harnessPreferences = map;
    } else {
      warnInvalid(`harnessPreferences must be an object (got ${JSON.stringify(v)})`);
    }
  }

  // Security constraints: an allow-list that cannot be read must not become "no list".
  if ("allowedModels" in raw) {
    const v = raw.allowedModels;
    if (!Array.isArray(v)) rejectSecurityField("allowedModels", 'must be an array of "haiku" | "sonnet" | "opus"', v);
    v.forEach((entry, index) => {
      if (entry !== "haiku" && entry !== "sonnet" && entry !== "opus") {
        rejectSecurityField(`allowedModels[${index}]`, 'must be "haiku" | "sonnet" | "opus"', entry);
      }
    });
    config.allowedModels = v as string[];
  }

  if ("allowedHarnesses" in raw) {
    const v = raw.allowedHarnesses;
    if (!Array.isArray(v)) rejectSecurityField("allowedHarnesses", "must be an array of harness ids", v);
    v.forEach((entry, index) => {
      if (typeof entry !== "string" || !HARNESS_RE.test(entry)) {
        rejectSecurityField(`allowedHarnesses[${index}]`, "must match /^[a-zA-Z0-9_-]{1,32}$/", entry);
      }
    });
    config.allowedHarnesses = v as string[];
  }

  // v4.4 autonomy block. Presence of the key engages the layer; a malformed
  // block fails closed to the "guarded" default (sanitizeAutonomyConfig), never
  // "full". The hard floor (§10) is enforced in code regardless of this parse.
  if ("autonomy" in raw) {
    config.autonomy = sanitizeAutonomyConfig(raw.autonomy);
  }

  // v4.7 multi-provider config (design §2). Unknown provider ids and
  // malformed entries are dropped individually rather than rejecting the
  // whole block, mirroring harnessPreferences above.
  if ("providers" in raw) {
    const v = raw.providers;
    if (isPlainObject(v)) {
      const map: Record<string, ProviderConfigEntry> = {};
      for (const [k, pv] of Object.entries(v)) {
        if (!getProvider(k)) {
          warnInvalid(`providers.${k} is not a known provider id — ignoring`);
          continue;
        }
        if (!isPlainObject(pv)) {
          warnInvalid(`providers.${k} must be an object (got ${JSON.stringify(pv)})`);
          continue;
        }
        const entry: ProviderConfigEntry = {};
        if ("enabled" in pv) {
          if (typeof pv.enabled === "boolean") entry.enabled = pv.enabled;
          else warnInvalid(`providers.${k}.enabled must be a boolean (got ${JSON.stringify(pv.enabled)})`);
        }
        if ("baseUrl" in pv) {
          if (typeof pv.baseUrl === "string" && isSafeProviderBaseUrl(pv.baseUrl)) entry.baseUrl = pv.baseUrl;
          else warnInvalid(`providers.${k}.baseUrl must be https://, or http:// to localhost/loopback only — no private/link-local hosts (got ${JSON.stringify(pv.baseUrl)})`);
        }
        if ("apiKeyEnv" in pv) {
          // Fix M-1: policy.json is attacker-editable (see module comment above).
          // A known provider's auth env var is fixed by the registry — letting
          // policy.json redirect it to an arbitrary env var, combined with an
          // attacker-controlled baseUrl, would exfiltrate whatever secret lives
          // in that var to an attacker-chosen host. Only "custom" (no built-in
          // authEnvVar) may set this field; known providers may only restate
          // their own registry value.
          const registryAuthEnvVar = getProvider(k)?.authEnvVar;
          if (typeof pv.apiKeyEnv !== "string" || !/^[A-Z0-9_]{1,64}$/.test(pv.apiKeyEnv)) {
            warnInvalid(`providers.${k}.apiKeyEnv must be an uppercase env var name (got ${JSON.stringify(pv.apiKeyEnv)})`);
          } else if (registryAuthEnvVar !== undefined && pv.apiKeyEnv !== registryAuthEnvVar) {
            warnInvalid(`providers.${k}.apiKeyEnv may not override this provider's fixed auth env var (${registryAuthEnvVar}) — ignoring`);
          } else {
            entry.apiKeyEnv = pv.apiKeyEnv;
          }
        }
        map[k] = entry;
      }
      if (Object.keys(map).length > 0) config.providers = map;
    } else {
      warnInvalid(`providers must be an object (got ${JSON.stringify(v)})`);
    }
  }

  if ("providerStrategy" in raw) {
    const v = raw.providerStrategy;
    if (v === "cost-optimized" || v === "quality-first" || v === "local-first") {
      config.providerStrategy = v;
    } else {
      warnInvalid(`providerStrategy must be "cost-optimized" | "quality-first" | "local-first" (got ${JSON.stringify(v)})`);
    }
  }

  // Unknown keys are silently ignored (forward compat) — only recognized keys
  // above are ever copied from `raw` into `config`.
  return config;
}

// ─── Provider strategy (v4.7) ────────────────────────────────────────────────

/**
 * Deterministic tie-break across providers at the same tier (design §5):
 *   "cost-optimized" → cheapest available non-anthropic provider (deepseek, then ollama)
 *   "quality-first"  → never picks a non-anthropic provider (undefined = stays on claude)
 *   "local-first"    → ollama when available, else falls through to cost-optimized
 * Returns undefined (stay on the existing default) when the strategy doesn't
 * pick anything for the given availability set.
 */
function selectHarnessByProviderStrategy(
  strategy: ProviderStrategy,
  availableProviders: string[]
): string | undefined {
  if (strategy === "quality-first") return undefined;
  if (strategy === "local-first" && availableProviders.includes("ollama")) return "ollama";
  if (strategy === "cost-optimized" || strategy === "local-first") {
    if (availableProviders.includes("deepseek")) return "deepseek";
    if (availableProviders.includes("ollama")) return "ollama";
  }
  return undefined;
}

// ─── Evaluation ──────────────────────────────────────────────────────────────

const TIGHTENING_FAILURE_TYPES = new Set(["agent_error", "timeout"]);
const APPROVAL_ONLY_FAILURE_TYPES = new Set(["static_audit", "consistency"]);

function newExecutionId(): string {
  return `pol_${randomBytes(6).toString("hex")}`;
}

// ─── Pre-graph role authority (Public Alpha-D1) ─────────────────────────────

const ROLE_PROFILE_VERSION = "aegis.task-profile.v1" as const;
const ROLE_CONTEXT_MAX_BYTES = 128 * 1024;

function projectIdentityBinding(projectIdentity: ProjectIdentity): {
  name: string;
  canonical_root: string;
  identity_digest: string;
} {
  const binding = {
    name: projectIdentity.name,
    canonical_root: projectIdentity.canonicalRoot,
  };
  return { ...binding, identity_digest: sha256Json(binding) };
}

function policySourceIdentity(source: PolicySource): {
  path: string;
  present: boolean;
  sha256: string | null;
  signature: "verified" | "absent";
} {
  return {
    path: source.path,
    present: source.present,
    sha256: source.sha256,
    signature: source.signature,
  };
}

function roleInputMaterial(input: PreGraphRoleInput): Record<string, unknown> {
  return {
    role: input.role,
    run_id: input.runId,
    execution_id: input.executionId,
    goal: input.goal,
    ...(input.transcript !== undefined ? { transcript: input.transcript } : {}),
    ...(input.confirmedSpec !== undefined ? { confirmed_spec: input.confirmedSpec } : {}),
    ...(input.round !== undefined ? { round: input.round } : {}),
    ...(input.maxRounds !== undefined ? { max_rounds: input.maxRounds } : {}),
  };
}

function prePlanRiskFloor(config: PolicyConfig): RiskLevel {
  const configured = config.prePlanRiskFloor;
  if (configured === "L3" || configured === "L4") return configured;
  return "L2";
}

function roleDefaultTier(role: PreGraphRoleInput["role"]): ModelTier {
  return role === "spec_agent" ? "opus" : "sonnet";
}

function roleGoalCharacteristics(
  input: PreGraphRoleInput,
): Readonly<Record<string, unknown>> {
  const byteLength = Buffer.byteLength(input.goal, "utf8");
  const explicitRiskMarker = /\b(?:L[1-4]|production|deploy|release|delete|secret|credential|migration|payment)\b/i.test(input.goal);
  return {
    goal_byte_length: byteLength,
    goal_character_count: input.goal.length,
    explicit_risk_marker: explicitRiskMarker,
    confirmed_spec_present: input.confirmedSpec !== undefined,
    transcript_entry_count: input.transcript?.length ?? 0,
  };
}

/**
 * Build the one Assignment V0 TaskProfile used by a pre-graph role. This is a
 * projection only: no model, harness, provider, or executable is selected in
 * this helper. Both the legacy camelCase fields and the canonical serialized
 * aliases are populated so existing node callers remain source compatible.
 */
export function buildRoleTaskProfile(
  roleInput: PreGraphRoleInput,
  config: PolicyConfig,
  projectIdentity: ProjectIdentity,
  policySource: PolicySource,
): Parameters<typeof assign>[0] {
  const project = projectIdentityBinding(projectIdentity);
  const catalog = catalogIdentityBinding();
  const context = roleInputMaterial(roleInput);
  const goalDigest = sha256Bytes(roleInput.goal);
  const inputContextDigest = sha256Json(context);
  const preRisk = prePlanRiskFloor(config);
  const constraints: Record<string, unknown> = {
    pre_plan_risk: preRisk,
    role_default_tier: roleDefaultTier(roleInput.role),
    enabled_harness_ids: [CLAUDE_HARNESS_ID],
    invocation_profile_id: DEFAULT_INVOCATION_PROFILE_ID,
    policy_source_path: policySource.path,
    ...(config.modelTierMap !== undefined ? { model_tier_map: config.modelTierMap } : {}),
    ...(config.allowedModels !== undefined ? { allowed_models: config.allowedModels } : {}),
    ...(config.modelTierByRisk !== undefined ? { model_tier_by_risk: config.modelTierByRisk } : {}),
  };
  const characteristics = roleGoalCharacteristics(roleInput);
  return {
    nodeId: `${roleInput.role}:${roleInput.executionId}`,
    nodeType: roleInput.role,
    riskLevel: preRisk,
    role: roleInput.role,
    requiredCapabilities: [],
    profileVersion: ROLE_PROFILE_VERSION,
    scope: "pre_graph",
    runId: roleInput.runId,
    executionId: roleInput.executionId,
    projectIdentity: project,
    goalDigest,
    inputContextDigest,
    goalCharacteristics: characteristics,
    prePlanRisk: preRisk,
    desiredCapabilities: [],
    independenceRequirement: "none",
    operatorPolicyConstraints: constraints,
    catalogIdentity: { ...catalog },
    harnessHint: "claude",
    profile_version: ROLE_PROFILE_VERSION,
    run_id: roleInput.runId,
    execution_id: roleInput.executionId,
    project_identity: project,
    goal_digest: goalDigest,
    input_context_digest: inputContextDigest,
    goal_characteristics: characteristics,
    pre_plan_risk: preRisk,
    required_capabilities: [],
    desired_capabilities: [],
    independence_requirement: "none",
    operator_policy_constraints: constraints,
    catalog_identity: { ...catalog },
    invocation_profile_id: DEFAULT_INVOCATION_PROFILE_ID,
    harness_hint: "claude",
  };
}

function assignmentPolicyForRole(
  role: PreGraphRoleInput["role"],
  config: PolicyConfig,
): AssignmentPolicyConfig {
  const roleOverride = config.modelOverrides?.[role];
  return {
    l4ModelFloor: config.l4ModelFloor === "sonnet" ? "sonnet" : "opus",
    roleDefaultTier: roleDefaultTier(role),
    ...(config.modelTierByRisk !== undefined ? { modelTierByRisk: config.modelTierByRisk } : {}),
    ...(config.modelStrategy !== undefined ? { modelStrategy: config.modelStrategy } : {}),
    ...(roleOverride !== undefined ? { modelOverrides: { [role]: roleOverride } } : {}),
    ...(config.allowedModels !== undefined ? { allowedModels: config.allowedModels } : {}),
    ...(config.modelTierMap !== undefined ? { modelTierMap: config.modelTierMap } : {}),
  };
}

function bindEnabledAlphaHarness(config: PolicyConfig): typeof CLAUDE_HARNESS_ID {
  // `harness: "codex"` / `"deepseek-acp"` route worker NODES only; the pre-graph
  // Spec and Plan roles always bind Claude Code.
  if (config.harness !== undefined && config.harness !== CLAUDE_HARNESS_ID && !isTextOnlyWorkerHarness(config.harness)) {
    throw new RoleInvocationPolicyError(
      "NO_APPROVED_RUNTIME",
      `pre-graph role is pinned to unsupported harness "${config.harness}"`,
    );
  }
  if (config.allowedHarnesses !== undefined && !config.allowedHarnesses.includes(CLAUDE_HARNESS_ID)) {
    throw new RoleInvocationPolicyError(
      "NO_APPROVED_RUNTIME",
      "policy allowedHarnesses excludes the only enabled Alpha harness \"claude\"",
    );
  }
  return CLAUDE_HARNESS_ID;
}

/**
 * Sole PolicyGate producer for a complete Spec/Plan RoleInvocationDecision.
 * The function is pure with respect to model/provider choice and performs no
 * network or provider work; executable identity capture is the existing local
 * approval substrate supplied by decision-store.
 */
export function evaluateRoleInvocation(
  roleInput: PreGraphRoleInput,
  config: PolicyConfig,
  policySource: PolicySource,
  projectIdentity: ProjectIdentity,
  options: RoleInvocationOptions = {},
): RoleInvocationDecision {
  const profile = buildRoleTaskProfile(roleInput, config, projectIdentity, policySource);
  const assignment = assign(profile, assignmentPolicyForRole(roleInput.role, config), STATIC_CATALOG_SOURCE);
  if (isAssignmentFailure(assignment)) {
    throw new RoleInvocationPolicyError(
      "ASSIGNMENT_FAILED",
      `role ${roleInput.role} for execution ${roleInput.executionId}: ${assignment.failureCode}: ${assignment.failureReason}`,
    );
  }

  const harness = bindEnabledAlphaHarness(config);
  if (assignment.runtimeClass !== harness || assignment.modelId.length === 0) {
    throw new RoleInvocationPolicyError(
      "NO_APPROVED_RUNTIME",
      "Assignment did not return the exact enabled Alpha harness and model identity",
    );
  }

  let approvedExecutor;
  try {
    approvedExecutor = captureApprovedLocalClaudeIdentity({
      ...(options.executorCommand !== undefined ? { command: options.executorCommand } : {}),
      ...(options.approvedEnv !== undefined ? { approvedEnv: options.approvedEnv } : {}),
      ...(options.argv0 !== undefined ? { argv0: options.argv0 } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
  } catch (error) {
    throw new RoleInvocationPolicyError(
      "NO_APPROVED_RUNTIME",
      error instanceof Error ? error.message : String(error),
    );
  }

  const project = projectIdentityBinding(projectIdentity);
  const catalog = catalogIdentityBinding();
  const source = policySourceIdentity(policySource);
  const inputContext = roleInputMaterial(roleInput);
  const maxCalls = roleInput.role === "spec_agent"
    ? Math.max(1, roleInput.maxRounds ?? 5)
    : 1;
  const issuedAt = (options.now?.() ?? new Date()).toISOString();
  const expiresAt = new Date(Date.parse(issuedAt) + 24 * 60 * 60 * 1000).toISOString();
  const assignmentBinding: AssignmentBinding = {
    role: roleInput.role,
    harness_id: harness,
    model_id: assignment.modelId,
    model_tier: assignment.modelTier,
    invocation_profile_id: assignment.invocationProfileId,
    catalog,
    reason_codes: [...assignment.reasonCodes],
    applied_constraints: assignment.applied_constraints ?? assignment.appliedConstraints,
  };
  const decision = sealRoleInvocationDecision({
    run_id: roleInput.runId,
    execution_id: roleInput.executionId,
    role: roleInput.role,
    project_identity: project,
    input_digest: sha256Json(inputContext),
    goal_digest: sha256Bytes(roleInput.goal),
    pre_plan_risk: profile.prePlanRisk ?? profile.pre_plan_risk ?? "L2",
    policy_source_identity: source,
    catalog_identity: catalog,
    assignment: assignmentBinding,
    harness_id_bound: harness,
    model_id_bound: assignment.modelId,
    model_tier_bound: assignment.modelTier,
    invocation_profile_id: assignment.invocationProfileId,
    approved_executor: approvedExecutor,
    issued_at: issuedAt,
    expires_at: expiresAt,
    call_cardinality: {
      mode: maxCalls === 1 ? "single" : "bounded_sequence",
      max_calls: maxCalls,
      retry_allowed: false,
      resume_allowed: false,
      call_index: 0,
    },
  });
  const validation = validateRoleInvocationDecision(decision, options.now?.() ?? new Date());
  if (!validation.ok) {
    throw new RoleInvocationPolicyError("AUTHORITY_MALFORMED", validation.reason);
  }
  return decision;
}

/** Explicit name for callers that want to emphasize the sealed output. */
export const buildRoleInvocationDecision = evaluateRoleInvocation;

/**
 * Evaluate PolicyGate from a policy config file at `configPath` (§D.4 model/harness resolution).
 *
 * F-13: delegates to `loadPolicyForDecision` for integrity checking and provenance,
 * throwing `PolicyIntegrityError` on any failure. Pass `canonicalRoot` to anchor
 * the decision to the project's canonical root; defaults to dirname(configPath)
 * or getAegisRoot() for backward-compat library callers.
 */
export function evaluatePolicy(
  plan: DAGPlan,
  patternStore?: PatternStore,
  configPath?: string,
  canonicalRoot?: string
): PolicyDecision {
  const resolvedRoot = canonicalRoot ?? (configPath ? resolveCanonicalRoot(dirname(configPath)) : getAegisRoot());
  const resolvedPath = configPath ?? join(resolvedRoot, "policy.json");
  const policyResult = loadPolicyForDecision(resolvedPath, resolvedRoot);
  if ("error" in policyResult) {
    throw new PolicyIntegrityError(
      policyResult.code as "policy_malformed" | "policy_signature_invalid" | "policy_unreadable",
      policyResult.error
    );
  }
  const projectIdentity: ProjectIdentity = { name: "default", canonicalRoot: resolvedRoot };
  return evaluatePolicyWithConfig(plan, policyResult.config, patternStore, {
    projectIdentity,
    policySource: policyResult.policySource,
  });
}

/**
 * Evaluate PolicyGate from an already-loaded PolicyConfig (CS-03/CS-04).
 *
 * `projectInfo` carries the project identity and policy source captured by
 * `loadPolicyForDecision`. When omitted (backward-compat library path),
 * stub values are used — callers that require enforcement must always pass it.
 */
export function evaluatePolicyWithConfig(
  plan: DAGPlan,
  config: PolicyConfig,
  patternStore?: PatternStore,
  projectInfo?: { projectIdentity: ProjectIdentity; policySource: PolicySource }
): PolicyDecision {
  const maxConcurrency = config.maxConcurrency ?? POLICY_DEFAULTS.maxConcurrency;
  const l4ModelFloor: ModelTier = config.l4ModelFloor ?? POLICY_DEFAULTS.l4ModelFloor;
  const failureThreshold = config.failureThreshold ?? POLICY_DEFAULTS.failureThreshold;

  const failures = patternStore ? patternStore.findRelevantFailures(plan.goal) : [];
  const warnings: string[] = [];

  const nodes: Record<string, NodePolicy> = {};
  let worstSeverity = severityOf(plan.risk_level);

  for (const node of plan.nodes) {
    // A node id that names an Object.prototype member ("__proto__", "constructor",
    // ...) cannot be an own key of the nodes map: "__proto__" silently drops the
    // node from the decision (and from the approval computation below). Refuse.
    if (typeof node.id !== "string" || node.id in Object.prototype) {
      throw new Error(`policy-gate: node id ${JSON.stringify(node.id)} is reserved and cannot be governed`);
    }
    const policy = evaluateNode(node, config, l4ModelFloor, failureThreshold, failures, warnings);
    nodes[node.id] = policy;
    worstSeverity = Math.max(worstSeverity, severityOf(node.risk_level));
  }

  const worstRisk = riskFromSeverity(worstSeverity);
  const effectiveMaxConcurrency = riskCap(worstRisk, maxConcurrency);

  const anyRequiresApproval = Object.values(nodes).some(n => n.requireHumanApproval);
  const autoExecute = !anyRequiresApproval;
  const requireExecutionApproval = anyRequiresApproval;

  const rationaleParts = [
    `Baseline derived from risk_level=${plan.risk_level} (worst node risk=${worstRisk}).`,
    `maxConcurrency=${effectiveMaxConcurrency} (config=${maxConcurrency}, riskCap(${worstRisk})=${riskCap(worstRisk, maxConcurrency)}).`,
    ...warnings,
  ];

  // CS-04: resolve "auto" executor to a concrete value at decision time (never stored as "auto").
  // Any unrecognized value also resolves dynamically — it never propagates as-is.
  const rawExecutor = config.executor ?? "auto";
  let resolvedExecutor: "claude" | "omnigent";
  if (rawExecutor === "omnigent") {
    resolvedExecutor = "omnigent";
  } else if (rawExecutor === "claude") {
    resolvedExecutor = "claude";
  } else if (rawExecutor === "auto") {
    // F-10: explicit "auto" → resolve against runtime.
    resolvedExecutor = omnigentConfigFromEnv() !== null ? "omnigent" : "claude";
  } else {
    // Unreachable if sanitizePolicyConfig works correctly; explicit assertion guards future regressions.
    throw new Error(`policy-gate: unrecognized executor value "${rawExecutor}" — this is a bug in sanitizePolicyConfig`);
  }

  // CS-04 §4: capture providerEndpoints from the validated providers block
  const providerEndpoints: Record<string, { baseUrl: string; apiKeyEnv: string }> = {};
  if (config.providers) {
    for (const [providerId, entry] of Object.entries(config.providers)) {
      const registryProvider = getProvider(providerId);
      if (!registryProvider) continue;
      const baseUrl = entry.baseUrl ?? registryProvider.baseUrl;
      const apiKeyEnv = entry.apiKeyEnv ?? registryProvider.authEnvVar ?? "";
      if (baseUrl) {
        providerEndpoints[providerId] = { baseUrl, apiKeyEnv };
      }
    }
  }

  // CS-03 §5: project identity and policy source
  // PS-3: stubs use absolute paths (getAegisRoot() is memoised and absolute).
  const projectIdentity: ProjectIdentity = projectInfo?.projectIdentity ?? { name: "default", canonicalRoot: getAegisRoot() };
  const policySource: PolicySource = projectInfo?.policySource ?? {
    path: join(getAegisRoot(), "policy.json"),
    present: false,
    sha256: null,
    signature: "absent",
  };

  const delegation = buildDelegationGrant(nodes, config);

  return {
    executionId: newExecutionId(),
    riskLevel: plan.risk_level,
    autoExecute,
    maxConcurrency: effectiveMaxConcurrency,
    nodes,
    requireExecutionApproval,
    executor: resolvedExecutor,
    rationale: rationaleParts.join(" "),
    decidedAt: new Date().toISOString(),
    projectIdentity,
    policySource,
    providerEndpoints,
    ...(delegation !== undefined ? { delegation } : {}),
    ...(config.projectChecks !== undefined ? { projectChecks: config.projectChecks.map((c) => ({ id: c.id, argv: [...c.argv], timeoutMs: c.timeoutMs })) } : {}),
    ...((Object.values(nodes).some((n) => n.harness === CODEX_HARNESS_ID && n.provider === null) || delegationNeedsHarness(delegation, CODEX_HARNESS_ID)) && config.codexVerified && config.codexModel
      ? { codexWorker: {
          executableSha256: config.codexVerified.executableSha256,
          catalogEntry: enforcedCodexCatalogEntry(config.codexVerified, config.codexModel),
          ...(codexNativeCatalogEntries(plan, nodes, config) !== undefined ? { nativeCatalogEntries: codexNativeCatalogEntries(plan, nodes, config)! } : {}),
        } }
      : {}),
    ...((Object.values(nodes).some((n) => n.harness === DEEPSEEK_HARNESS_ID && n.provider === null) || delegationNeedsHarness(delegation, DEEPSEEK_HARNESS_ID)) && config.deepseekVerified && config.deepseekModel
      ? { deepseekWorker: deepseekWorkerFromVerified(config.deepseekVerified) }
      : {}),
  };
}

/** The enforced native catalog entry per Profile the plan's Codex nodes ask for (none while disabled). */
function codexNativeCatalogEntries(
  plan: DAGPlan,
  nodes: Record<string, NodePolicy>,
  config: PolicyConfig,
): Record<string, Record<string, unknown>> | undefined {
  if (config.codexVerified === undefined || config.codexModel === undefined) return undefined;
  const out: Record<string, Record<string, unknown>> = {};
  for (const node of plan.nodes) {
    const policy = nodes[node.id];
    if (policy === undefined || policy.harness !== CODEX_HARNESS_ID || policy.provider !== null) continue;
    const profile = grantForRequiredCapabilities(node.required_capabilities ?? []).profile;
    if (profile === "review" || profile === "implement") {
      out[profile] = enforcedCodexNativeCatalogEntry(config.codexVerified, config.codexModel, profile);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Materialise the operator's `delegation` policy into the grant a human approves
 * with the plan: which parent nodes may delegate, to which harnesses, and the
 * model each target is bound to. A target the policy names but cannot dispatch
 * (unverified Codex/DeepSeek, an unapproved Claude model) fails the decision
 * rather than being dropped, so approval never shows a grant that cannot run.
 */
function buildDelegationGrant(
  nodes: Record<string, NodePolicy>,
  config: PolicyConfig,
): DelegationGrant | undefined {
  const policy = config.delegation;
  if (policy === undefined) return undefined;
  const parents = Object.values(nodes).filter((n) => policy.nodeTypes.includes(n.nodeType) && n.effectiveRisk !== "L4");
  const grantedNodes: Record<string, string[]> = {};
  for (const parent of parents) {
    const targets = policy.targets.filter((t) => t !== parent.harness);
    if (targets.length > 0) grantedNodes[parent.nodeId] = targets;
  }
  if (Object.keys(grantedNodes).length === 0) return undefined;

  const targets: Record<string, DelegationTargetBinding> = {};
  const needed = new Set(Object.values(grantedNodes).flat());
  for (const harness of needed) {
    if (harness === CLAUDE_HARNESS_ID) {
      const tier: ModelTier = policy.claudeTier ?? "sonnet";
      const modelId = config.modelTierMap?.[tier] ?? DEFAULT_MODEL_IDS[tier];
      if (!modelId || !isApprovedCatalogModelId(modelId)) {
        throw new Error(`policy-gate: delegation target "claude" has no approved catalog model for tier "${tier}"`);
      }
      targets[harness] = { modelId, modelTier: tier };
    } else if (harness === CODEX_HARNESS_ID) {
      if (config.codexModel === undefined || config.codexVerified === undefined) {
        throw new Error(`policy-gate: delegation target "codex" requires policy codexModel and codexVerified — delegation to it is disabled without them`);
      }
      enforcedCodexCatalogEntry(config.codexVerified, config.codexModel);
      targets[harness] = { modelId: config.codexModel, modelTier: "sonnet" };
    } else if (harness === DEEPSEEK_HARNESS_ID) {
      if (config.deepseekModel === undefined || config.deepseekVerified === undefined) {
        throw new Error(`policy-gate: delegation target "deepseek-acp" requires policy deepseekModel and deepseekVerified — delegation to it is disabled without them`);
      }
      const toolBoundary = deepseekTextProfileProblem(config.deepseekVerified);
      if (toolBoundary !== null) throw new Error(`policy-gate: delegation target "deepseek-acp": ${toolBoundary}`);
      targets[harness] = { modelId: config.deepseekModel, modelTier: "sonnet" };
    }
  }
  return {
    maxDepth: DELEGATION_MAX_DEPTH,
    maxPerInvocation: policy.maxPerInvocation,
    maxConcurrent: DELEGATION_MAX_CONCURRENT,
    timeoutMs: policy.timeoutMs,
    nodes: grantedNodes,
    targets,
  };
}

function evaluateNode(
  node: DAGNode,
  config: PolicyConfig,
  l4ModelFloor: ModelTier,
  failureThreshold: number,
  failures: ReturnType<PatternStore["findRelevantFailures"]>,
  warnings: string[]
): NodePolicy {
  const baseline = riskBaseline(node.risk_level, l4ModelFloor);
  const provenance: NodePolicy["provenance"] = {};

  // Phase B: intersect with the policy file (tighten only).
  const capFromFile = (cap: Capability, baseValue: boolean): boolean => {
    const fileValue = config.capabilities?.[cap] ?? true;
    const result = baseValue && fileValue;
    if (result !== baseValue) provenance[cap] = "policy_file";
    else provenance[cap] = "risk_baseline";
    return result;
  };

  let allowFileWrite = capFromFile("fileWrite", baseline.allowFileWrite);
  let allowShell = capFromFile("shell", baseline.allowShell);
  let allowNetwork = capFromFile("network", baseline.allowNetwork);
  let allowGitOps = capFromFile("gitOps", baseline.allowGitOps);

  // Node-type masking — a grant irrelevant to this node type is a no-op.
  if (!nodeTypeAllows(node.type, "shell") && allowShell) { allowShell = false; provenance.shell = "node_type"; }
  if (!nodeTypeAllows(node.type, "gitOps") && allowGitOps) { allowGitOps = false; provenance.gitOps = "node_type"; }
  if (!nodeTypeAllows(node.type, "network") && allowNetwork) { allowNetwork = false; provenance.network = "node_type"; }
  if (!nodeTypeAllows(node.type, "fileWrite") && allowFileWrite) { allowFileWrite = false; provenance.fileWrite = "node_type"; }

  // Public Alpha decision: PUBLIC_ALPHA_REQUIRED_CAPABILITIES_ARE_BINDING_CEILING.
  // Requirements are not grants, but a capability omitted from the approved
  // node cannot remain in the effective PolicyDecision merely because its risk
  // baseline was permissive. This is applied before persistence so the record
  // truthfully describes the authority that can execute.
  if (Array.isArray(node.required_capabilities)) {
    const required = new Set(node.required_capabilities);
    const applyPlanCapabilityCeiling = (
      capability: Capability,
      current: boolean,
      baselineValue: boolean,
    ): boolean => {
      // Keep provenance truthful even when the canonical node-type mask has
      // already denied the capability: the persisted decision is still
      // narrowed by the plan's binding ceiling.
      if (!required.has(capability) && (current || baselineValue)) {
        provenance[capability] = "plan_capability_ceiling";
        return false;
      }
      return current;
    };
    allowFileWrite = applyPlanCapabilityCeiling("fileWrite", allowFileWrite, baseline.allowFileWrite);
    allowShell = applyPlanCapabilityCeiling("shell", allowShell, baseline.allowShell);
    allowNetwork = applyPlanCapabilityCeiling("network", allowNetwork, baseline.allowNetwork);
    allowGitOps = applyPlanCapabilityCeiling("gitOps", allowGitOps, baseline.allowGitOps);
  }

  let requireHumanApproval = baseline.requireHumanApproval;
  if (provenance.approval === undefined) provenance.approval = "risk_baseline";

  if (config.requireApprovalForTypes?.includes(node.type)) {
    if (!requireHumanApproval) provenance.approval = "policy_file";
    requireHumanApproval = true;
  }

  // Phase C: tighten from failure history (D2).
  for (const failure of failures) {
    if (failure.occurrences < failureThreshold) {
      warnings.push(`Node ${node.id}: failure history below threshold (${failure.occurrences}/${failureThreshold}) for "${failure.failureType}" — warning only.`);
      continue;
    }
    if (TIGHTENING_FAILURE_TYPES.has(failure.failureType)) {
      // Public Alpha worker profiles may already have no shell grant. The
      // failure-history tightening still raises human approval in that case;
      // absence of Bash must not weaken the existing failure pause invariant.
      if (nodeTypeAllows(node.type, "shell") && allowShell) {
        allowShell = false;
        provenance.shell = "failure_history";
      }
      if (!requireHumanApproval) provenance.approval = "failure_history";
      requireHumanApproval = true;
    } else if (APPROVAL_ONLY_FAILURE_TYPES.has(failure.failureType)) {
      if (!requireHumanApproval) provenance.approval = "failure_history";
      requireHumanApproval = true;
    }
  }

  // v4.4 autonomy: when an autonomy block is configured, shouldPause() re-derives
  // the pause decision (most-dangerous-first: hard floor → op gates → signals →
  // level×risk). It can REMOVE the risk-baseline pause (e.g. "full" auto-runs an
  // L3 that "guarded" would pause), but any tightening already raised by
  // requireApprovalForTypes ("policy_file") or failure history ("failure_history")
  // is PRESERVED — autonomy never loosens a deliberately-raised pause. The L4
  // model floor below is a separate axis and is untouched (design §3.2).
  if (config.autonomy) {
    const tightened =
      requireHumanApproval &&
      (provenance.approval === "policy_file" || provenance.approval === "failure_history");
    // Runtime signals (audit/budget) are empty at policy-eval time; the conductor
    // applies those at dispatch. Here only the static hard-floor/op-gate/level
    // checks fire.
    const autonomyPause = shouldPause(node, config.autonomy, {}).pause;
    requireHumanApproval = autonomyPause || tightened;
    if (!tightened) provenance.approval = autonomyPause ? "policy_file" : "risk_baseline";
  }

  // Model tier: hard override only for L4 (floor) or an explicit modelTierByRisk entry.
  let modelTier: ModelTier = baseline.modelTier;
  let model: ModelTier | undefined;
  if (node.risk_level === "L4") {
    modelTier = l4ModelFloor;
    model = l4ModelFloor;
    provenance.modelTier = "risk_baseline";
  } else {
    const override = config.modelTierByRisk?.[node.risk_level as "L1" | "L2" | "L3"];
    if (override) {
      // F02: a policy file may upgrade a node's tier but never downgrade it
      // below the risk floor (L2/L3 → sonnet; L1 has no floor). Without this,
      // a tampered or careless config could silently route an L2/L3 node to a
      // weaker model than its risk level requires.
      const floor = riskTierFloor(node.risk_level as "L1" | "L2" | "L3");
      if (CANONICAL_MODEL_RANK[override]! < CANONICAL_MODEL_RANK[floor]!) {
        warnings.push(`Node ${node.id}: modelTierByRisk override "${override}" for ${node.risk_level} is below the risk floor "${floor}" — ignoring, using baseline "${baseline.modelTier}".`);
      } else {
        modelTier = override;
        model = override;
        provenance.modelTier = "policy_file";
      }
    }
  }

  // v4.2 intelligent model selection (design §D.4). Engaged only when the
  // operator opted in (a selection config field) or the Plan Agent supplied a
  // per-node model_hint — otherwise the legacy writer tier above is preserved
  // exactly, so pre-v4.2 plans and tests are unaffected. When engaged,
  // Assignment V0 (P3-C) runs the full precedence (user/policy → floor → hint
  // → node-type → default) and the risk floor still raises (never lowers) the
  // result.
  const selectionEngaged =
    config.modelStrategy !== undefined ||
    config.modelOverrides !== undefined ||
    config.allowedModels !== undefined ||
    node.model_hint !== undefined;
  // P3-C: inside this block (and only inside it) Assignment V0 replaces the bare
  // resolveNodeModel call for the writer. The gate condition above is
  // byte-identical, so a plan with no strategy, overrides, allow-list or hint
  // still takes the legacy writer path untouched. The AssignmentResult captured
  // here is the SINGLE final writer assignment authority: its modelId is bound
  // verbatim at the concrete-id resolution below, never re-derived from the
  // tier a second time.
  //
  // Reviewer derivation is deliberately not nested in this gate. The reviewer
  // is a separate governed role and must be derived from the same ordinary
  // assignment/catalog authority even when the writer remains on the legacy
  // path. It is bound only after the writer's concrete identity is known, so
  // the independence predicate compares exact model identities.
  const assignmentProfile = {
    nodeId: node.id,
    nodeType: node.type,
    riskLevel: node.risk_level,
    // MODEL capabilities, never policy permissions. allowShell/allowFileWrite/
    // allowNetwork/allowGitOps are statements about what the NODE may do and
    // must never be read as what a model can do.
    requiredCapabilities: [],
    planHint: node.model_hint,
  } as const;
  const assignmentPolicy: NonNullable<Parameters<typeof assign>[1]> = {
    // The local is declared ModelTier but policy validation admits only
    // "opus" | "sonnet" (default "opus"), so this narrows without changing
    // the value; anything else would fail closed by raising to "opus".
    l4ModelFloor: l4ModelFloor === "sonnet" ? "sonnet" : "opus",
    // Spread-if-present: under exactOptionalPropertyTypes an explicit
    // `undefined` is not the same as an absent field, and the engine reads
    // absence as "not configured".
    ...(config.modelStrategy !== undefined ? { modelStrategy: config.modelStrategy } : {}),
    ...(config.modelOverrides !== undefined ? { modelOverrides: config.modelOverrides } : {}),
    ...(config.allowedModels !== undefined ? { allowedModels: config.allowedModels } : {}),
    ...(config.modelTierMap !== undefined ? { modelTierMap: config.modelTierMap } : {}),
    // modelTierByRisk is deliberately NOT forwarded: on the pre-P3 engaged
    // path its effect was overwritten at exactly this point, and preserving
    // that behavior outranks tidying it. Its non-engaged handling above is
    // unchanged.
  };
  let assignment: AssignmentResult | null = null;
  if (selectionEngaged) {
    const outcome = assign({ ...assignmentProfile, role: "task_executor" }, assignmentPolicy);
    // Fail closed at approval time, matching the existing hard-error contract at
    // the concrete-id resolution below. No soft fallback on the failure path.
    if (isAssignmentFailure(outcome)) {
      throw new Error(
        `policy-gate: assignment failed for node "${node.id}" (${outcome.failureCode}): ${outcome.failureReason}`
      );
    }
    assignment = outcome;
    modelTier = outcome.modelTier;
    // A soft node-type/default fallback stays advisory (model left unset, like
    // today); any firmer choice — hint, policy override, floor, or an L4 node —
    // becomes a hard `model` so it actually drives execution.
    model =
      outcome.modelSource === "node_type" || outcome.modelSource === "default"
        ? (node.risk_level === "L4" ? outcome.modelTier : undefined)
        : outcome.modelTier;
    provenance.modelTier = modelSourceToProvenance(outcome.modelSource);
  }

  // Harness selection (§15.7 + v4.2 §D.3 + CS-04): an explicit policy override
  // wins for any risk (but not over allowedHarnesses, checked below);
  // otherwise a per-node harness_hint (or harnessPreferences)
  // resolves through the registry with a claude fallback; L4 nodes default to
  // the most-trusted "claude" harness when nothing else is set.
  // CS-04: the chain ALWAYS terminates at DEFAULT_HARNESS — harness is MANDATORY.
  let harness: string | undefined = config.harness;
  if (harness === undefined) {
    const omnigentActive =
      typeof process.env.OMNIGENT_SERVER_URL === "string" && process.env.OMNIGENT_SERVER_URL.length > 0;
    const hint =
      node.harness_hint ?? config.harnessPreferences?.[node.type] ?? config.harnessPreferences?.["default"];
    if (hint !== undefined) {
      // A text-only local worker harness is chosen by a hint only when the
      // operator's explicit allow-list names it: the hint selects among
      // operator-allowed harnesses and never grants one. It does not go through
      // the legacy registry fallback, which would silently turn it into claude.
      harness = isTextOnlyWorkerHarness(hint) && config.allowedHarnesses?.includes(hint) === true
        ? hint
        : resolveHarnessWithFallback(hint, omnigentActive).harness;
    }
    // v4.7: no explicit harness and no hint resolved one — let providerStrategy
    // break the tie deterministically (P2) across currently-available
    // providers. Never engages for L4 (handled by the floor below) and never
    // overrides a hint/policy-derived harness from above.
    if (harness === undefined && config.providerStrategy && node.risk_level !== "L4") {
      harness = selectHarnessByProviderStrategy(config.providerStrategy, detectAvailableProviders());
    }
    // Clamp a hint-derived harness to an explicit allow-list. An explicit
    // config.harness is never clamped: a conflict with the list is refused below.
    if (harness !== undefined && config.allowedHarnesses && !config.allowedHarnesses.includes(harness)) {
      harness = config.allowedHarnesses.includes("claude") ? "claude" : config.allowedHarnesses[0];
    }
    // L4 floor: L4 nodes default to "claude" (most-trusted harness) unless
    // the policy explicitly overrides (config.harness above handles that).
    if (harness === undefined && node.risk_level === "L4") harness = "claude";
  }
  // CS-04 mandatory: ALWAYS terminate at DEFAULT_HARNESS ("claude").
  if (harness === undefined) harness = DEFAULT_HARNESS;

  // allowedHarnesses is a hard constraint on the FINAL harness, whichever branch
  // chose it. A policy that pins a harness its own allow-list excludes is
  // contradictory: refuse it rather than pick a side.
  if (config.allowedHarnesses && !config.allowedHarnesses.includes(harness)) {
    throw new Error(
      `policy-gate: node "${node.id}" resolves to harness "${harness}", which policy allowedHarnesses ${JSON.stringify(config.allowedHarnesses)} does not list`
    );
  }

  // Text-only local worker harnesses (Codex Worker MVP, DeepSeek Harness): admitted
  // only where a no-tool worker is a complete grant — never for L4, never for a
  // node whose capabilities map to a Profile the harness cannot enforce (the
  // table in execution-profile.ts), never alongside Claude model-selection
  // settings. Dispatch is disabled by default until the operator supplies the
  // harness's verification record.
  if (isTextOnlyWorkerHarness(harness)) {
    const label = harness === CODEX_HARNESS_ID ? "codex" : "deepseek-acp";
    if (node.risk_level === "L4") {
      throw new Error(`policy-gate: node "${node.id}" is L4; the ${label} harness is not admitted for L4 nodes`);
    }
    const required = node.required_capabilities ?? [];
    const admission = admitHarnessGrant(harness, "task_executor", grantForRequiredCapabilities(required));
    if (!admission.ok) {
      throw new Error(
        `policy-gate: node "${node.id}" requires ${JSON.stringify(required)}; the ${label} worker is text-only and cannot hold a tool grant (${admission.reason})`
      );
    }
    if (harness === CODEX_HARNESS_ID) {
      if (config.codexModel === undefined) {
        throw new Error(`policy-gate: harness "codex" requires policy codexModel — no Codex model id is assumed`);
      }
      // Real Codex dispatch is disabled by default: it needs the operator's
      // verified executable digest and ModelInfo for exactly the bound model.
      if (config.codexVerified === undefined) {
        throw new Error(
          `policy-gate: harness "codex" requires policy codexVerified (verified executable SHA-256 and ModelInfo) — Codex worker dispatch is disabled without it`
        );
      }
      enforcedCodexCatalogEntry(config.codexVerified, config.codexModel);
      // A native Profile (review / implement) additionally needs the operator's ModelInfo to back it.
      if (admission.profile === "review" || admission.profile === "implement") {
        enforcedCodexNativeCatalogEntry(config.codexVerified, config.codexModel, admission.profile);
      }
    } else {
      if (config.deepseekModel === undefined) {
        throw new Error(`policy-gate: harness "deepseek-acp" requires policy deepseekModel — no DeepSeek model id is assumed`);
      }
      if (config.deepseekVerified === undefined) {
        throw new Error(
          `policy-gate: harness "deepseek-acp" requires policy deepseekVerified (verified executable SHA-256, ACP protocol version and launch argv) — DeepSeek worker dispatch is disabled without it`
        );
      }
      // Identity is not a tool boundary: only a configuration Aegis has verified for THIS Profile
      // (Text/Consult, Review or Implement) may be dispatched. No real one is verified yet.
      const toolBoundary = deepseekProfileProblem(config.deepseekVerified, admission.profile as DeepseekProfileName);
      if (toolBoundary !== null) {
        throw new Error(`policy-gate: harness "deepseek-acp" for node "${node.id}": ${toolBoundary}`);
      }
    }
    if (selectionEngaged) {
      throw new Error(`policy-gate: node "${node.id}": Claude model-selection settings do not apply to the ${label} worker`);
    }
  }

  // CS-04: provider — null for anthropic-native, provider id otherwise.
  // Unknown harness with no provider is a decision-time rejection.
  let provider: string | null;
  if (harness === "claude" || isTextOnlyWorkerHarness(harness)) {
    provider = null;
  } else {
    const providerRecord = getProviderForHarness(harness);
    if (!providerRecord) {
      // Unknown harness with no provider → reject (CS-04 §3)
      throw new Error(
        `policy-gate: harness "${harness}" has no registered provider — cannot produce a complete executor identity`
      );
    }
    provider = providerRecord.id;
  }

  // CS-04: modelId — concrete model id resolved at decision time, never re-derived at execution.
  // F-8/F-14: incomplete identity is a hard error, not a soft fallback.
  let modelId: string;
  if (harness === CODEX_HARNESS_ID) {
    modelId = config.codexModel!;
  } else if (harness === DEEPSEEK_HARNESS_ID) {
    modelId = config.deepseekModel!;
  } else if (provider !== null) {
    // Provider-backed harness: resolve tier to the provider's model id
    const spec = resolveModelForProvider(modelTier as ProviderModelTier, provider);
    if (!spec) {
      throw new Error(
        `policy-gate: no model for tier "${modelTier}" on provider "${provider}" — cannot produce a complete executor identity`
      );
    }
    modelId = spec.id;
  } else if (assignment !== null) {
    // P3-C: Assignment V0 engaged and succeeded. Its selected catalog identity IS
    // the assignment authority — binding it verbatim is what keeps exactly one
    // final authority. Re-resolving the tier here would recreate the two-authority
    // architecture D1 rejects. The engine has already enforced the approved
    // runtime class, the risk floor, and D2 on any modelTierMap pin.
    modelId = assignment.modelId;
  } else {
    // Anthropic-native (claude harness), assignment not engaged: check
    // modelTierMap first, then DEFAULT_MODEL_IDS.
    // D2: a pin may constrain or narrow, but an id that is not an exact approved
    // catalog identity must not become a trusted executable identity. Fail
    // closed — never a silent fallback to DEFAULT_MODEL_IDS.
    const pinned = config.modelTierMap?.[modelTier as ModelTier];
    if (pinned !== undefined && !isApprovedCatalogModelId(pinned)) {
      throw new Error(
        `policy-gate: assignment failed for node "${node.id}" (UNKNOWN_POLICY_MODEL): modelTierMap."${modelTier}" pins "${pinned}", which is not an exact approved catalog model identity`
      );
    }
    modelId = pinned ?? DEFAULT_MODEL_IDS[modelTier as keyof typeof DEFAULT_MODEL_IDS];
    if (!modelId) {
      throw new Error(
        `policy-gate: no model id for tier "${modelTier}" — cannot produce a complete executor identity`
      );
    }
  }

  // The current Alpha reviewer runtime is the governed Claude assignment
  // catalog. A non-Claude writer route is outside this default reviewer
  // derivation path and therefore remains fail-closed without a fabricated
  // carrier.
  const reviewerAssignmentResult = provider === null && (harness === DEFAULT_HARNESS || isTextOnlyWorkerHarness(harness))
    ? deriveIndependentReviewerAssignment(assignmentProfile, assignmentPolicy, modelId)
    : null;
  const reviewerAssignment = reviewerAssignmentResult === null
    ? undefined
    : bindReviewerAssignment("audit_judge", {
        modelId: reviewerAssignmentResult.modelId,
        modelTier: reviewerAssignmentResult.modelTier,
        runtimeClass: reviewerAssignmentResult.runtimeClass,
        invocationProfileId: reviewerAssignmentResult.invocationProfileId,
      });

  return {
    nodeId: node.id,
    nodeType: node.type,
    effectiveRisk: node.risk_level,
    allowFileWrite,
    allowShell,
    allowNetwork,
    allowGitOps,
    requireHumanApproval,
    modelTier,
    model,
    harness,
    provider,
    modelId,
    provenance,
    // P3-D-R1: authoritative assignment evidence carried from the decision.
    // Source: exact live selectionEngaged and AssignmentResult.reasonCodes.
    assignment: {
      engaged: selectionEngaged,
      reasonCodes: assignment !== null ? assignment.reasonCodes : [],
    },
    ...(reviewerAssignment === undefined ? {} : { reviewerAssignment }),
  };
}

/**
 * Derive one governed reviewer identity without creating a second assignment
 * authority. The reviewer uses the existing canonical `review` task-type
 * defaults, the same policy/risk/runtime gates, and an exact writer-model
 * exclusion. If the preferred reviewer is the writer, a same-tier catalog
 * alternative is tried through `assign` with an exact catalog pin. No model,
 * runtime, or invocation profile identity is invented here.
 */
function deriveIndependentReviewerAssignment(
  assignmentProfile: Omit<Parameters<typeof assign>[0], "role">,
  assignmentPolicy: NonNullable<Parameters<typeof assign>[1]>,
  writerModelId: string,
): AssignmentResult | null {
  const { planHint: _writerPlanHint, ...reviewerBase } = assignmentProfile;
  const reviewerProfile = {
    ...reviewerBase,
    nodeType: "review",
    role: "audit_judge",
  } as const;
  const preferred = assign(reviewerProfile, assignmentPolicy);
  if (isAssignmentFailure(preferred)) {
    throw new Error(
      `policy-gate: reviewer assignment failed for node "${assignmentProfile.nodeId}" (${preferred.failureCode}): ${preferred.failureReason}`
    );
  }
  if (preferred.role !== "audit_judge") {
    throw new Error(`policy-gate: reviewer assignment returned unexpected role "${preferred.role}"`);
  }
  if (preferred.modelId !== writerModelId) return preferred;

  // An explicit tier pin is already an operator constraint. Replacing it with
  // another model would weaken that policy, so same-model pinned outcomes have
  // no valid independent candidate.
  if (assignmentPolicy.modelTierMap?.[preferred.modelTier] !== undefined) return null;

  const alternatives = enumerateCandidates().filter((candidate) =>
    candidate.runtimeClasses.includes(APPROVED_RUNTIME_CLASS) &&
    candidate.modelTier === preferred.modelTier &&
    candidate.modelId !== writerModelId,
  );
  for (const candidate of alternatives) {
    const alternativePolicy: NonNullable<Parameters<typeof assign>[1]> = {
      ...assignmentPolicy,
      modelTierMap: {
        ...(assignmentPolicy.modelTierMap ?? {}),
        [preferred.modelTier]: candidate.modelId,
      },
    };
    const alternative = assign(reviewerProfile, alternativePolicy);
    if (!isAssignmentFailure(alternative) && alternative.modelId !== writerModelId) {
      return alternative;
    }
  }
  return null;
}

// ─── Model tier floor (F02) ──────────────────────────────────────────────────

/** Map a model-tiering resolution source onto a PolicyGate provenance tag (§D.4). */
function modelSourceToProvenance(
  source: "user" | "policy" | "plan_hint" | "node_type" | "default"
): PolicyProvenance {
  switch (source) {
    case "plan_hint": return "plan_hint";
    case "user":
    case "policy": return "policy_file";
    case "node_type": return "node_type";
    case "default": return "risk_baseline";
  }
}



/** Minimum model tier permitted for a non-L4 risk level. L1 has no floor (any tier). */
function riskTierFloor(level: "L1" | "L2" | "L3"): ModelTier {
  return level === "L1" ? "haiku" : "sonnet";
}

// ─── Risk severity helpers ───────────────────────────────────────────────────

function severityOf(level: RiskLevel): number {
  switch (level) {
    case "L1": return 1;
    case "L2": return 2;
    case "L3": return 3;
    case "L4": return 4;
    // F05: fail closed — an unrecognized risk level (e.g. from a tampered or
    // future plan file) is treated as the most severe, never the least.
    default: return 4;
  }
}

function riskFromSeverity(severity: number): RiskLevel {
  switch (severity) {
    case 1: return "L1";
    case 2: return "L2";
    case 3: return "L3";
    default: return "L4";
  }
}
