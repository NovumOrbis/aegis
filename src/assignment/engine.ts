/**
 * P3-B deterministic assignment engine.
 *
 * This module is deliberately unbound: it computes an assignment or a typed
 * failure, but it does not mutate PolicyGate state, invoke an executor, or
 * participate in a production execution path.
 */

import {
  APPROVED_RUNTIME_CLASS,
  DEFAULT_INVOCATION_PROFILE_ID,
  type AssignmentFailureCode,
  type AssignmentReasonCode,
  type AssignmentResult,
  type ModelSource,
  type ModelTier,
  type RuntimeClass,
  type TaskProfile,
} from "./types.js";
import {
  CANONICAL_DEFAULT_MODEL_IDS,
  STATIC_CATALOG_SOURCE,
  UNKNOWN,
  type CatalogIdentity,
  type ModelIntelligenceSource,
  type ModelRecord,
  type StaticModelCatalog,
} from "../model-intelligence/index.js";
import {
  clampToAllowed,
  enforceFloor,
  nodeTypeTier,
  resolveNodeModel,
  riskFloorTier,
  type ModelStrategy,
} from "../model-tiering.js";

const MODEL_TIERS: readonly ModelTier[] = ["haiku", "sonnet", "opus"] as const;

/** The policy facts that affect pure assignment. Other policy fields are ignored. */
export interface AssignmentPolicyConfig {
  readonly l4ModelFloor?: Extract<ModelTier, "opus" | "sonnet">;
  readonly modelTierMap?: Partial<Record<ModelTier, string>>;
  readonly modelTierByRisk?: Partial<Record<"L1" | "L2" | "L3", ModelTier>>;
  readonly modelStrategy?: ModelStrategy;
  readonly modelOverrides?: Readonly<Record<string, string>>;
  /** Existing policy allow-list semantics are tier names, not provider aliases. */
  readonly allowedModels?: readonly string[];
  /**
   * Policy execution permissions are intentionally accepted only as inert
   * context. They are never converted into TaskProfile.requiredCapabilities.
   */
  readonly capabilities?: Readonly<Record<string, boolean>>;
  /**
   * Role-scoped fallback tier. This is fed into the same resolver precedence
   * as a node-type default; it never bypasses risk floors, policy pins, or the
   * static catalog.
   */
  readonly roleDefaultTier?: ModelTier;
}

export type AssignmentCatalog = ModelIntelligenceSource | StaticModelCatalog;

/** Source-grounded candidate facts used by filtering and selection. */
export interface AssignmentCandidate {
  readonly modelId: string;
  readonly modelTier: ModelTier;
  readonly runtimeClasses: readonly string[];
  readonly capabilities: ModelRecord["capabilities"];
  readonly costPer1M: ModelRecord["costPer1M"];
}

/** A plain, deterministic failure returned instead of a partial assignment. */
export interface AssignmentFailure {
  readonly nodeId: string;
  readonly role: TaskProfile["role"];
  readonly failureCode: AssignmentFailureCode;
  readonly failureReason: string;
  readonly catalogId: string;
  readonly catalogVersion: string;
  readonly catalogDigest: string;
  readonly runtimeClass: RuntimeClass;
  readonly assignmentEngaged: boolean;
  readonly consideredModelIds: readonly string[];
  readonly appliedConstraints: {
    readonly riskFloorTier: ModelTier;
    readonly policyPinnedModelId?: string;
    readonly allowedModels?: readonly string[];
    readonly l4Floor: boolean;
  };
}

export type AssignmentOutcome = AssignmentResult | AssignmentFailure;

interface CatalogSnapshot {
  readonly identity: CatalogIdentity;
  readonly models: readonly ModelRecord[];
}

interface TierResolution {
  readonly tier: ModelTier;
  readonly modelSource: ModelSource;
  readonly reasonCodes: readonly AssignmentReasonCode[];
  readonly riskFloorTier: ModelTier;
  readonly l4Floor: boolean;
}

function isModelTier(value: string): value is ModelTier {
  return (MODEL_TIERS as readonly string[]).includes(value);
}

function codeUnitCompare(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function snapshotOf(catalog: AssignmentCatalog): CatalogSnapshot {
  if (typeof (catalog as Partial<ModelIntelligenceSource>).identity === "function") {
    const source = catalog as ModelIntelligenceSource;
    return {
      identity: source.identity(),
      models: source.models(),
    };
  }
  const staticCatalog = catalog as StaticModelCatalog;
  return {
    identity: {
      catalogId: staticCatalog.catalogId,
      catalogVersion: staticCatalog.catalogVersion,
      digest: staticCatalog.digest,
      verifiedOn: staticCatalog.verifiedOn,
      pricingExternalVerifiedOn: staticCatalog.pricingExternalVerifiedOn,
    },
    models: staticCatalog.models,
  };
}

function candidateOf(model: ModelRecord): AssignmentCandidate {
  return {
    modelId: model.modelId,
    modelTier: model.tier,
    runtimeClasses: model.runtimeClasses,
    capabilities: model.capabilities,
    costPer1M: model.costPer1M,
  };
}

/**
 * Enumerate the canonical catalog once, in code-unit model-id order.
 * No provider registry, network source, or second inventory is consulted.
 */
export function enumerateCandidates(
  catalog: AssignmentCatalog = STATIC_CATALOG_SOURCE,
): readonly AssignmentCandidate[] {
  const models = snapshotOf(catalog).models;
  return models
    .slice()
    .sort((a, b) => codeUnitCompare(a.modelId, b.modelId))
    .map(candidateOf);
}

function policyTierFloor(profile: TaskProfile, config: AssignmentPolicyConfig): ModelTier {
  const riskFloor = riskFloorTier(profile.riskLevel, config.l4ModelFloor ?? "opus");
  const policyFloor = profile.riskLevel === "L4"
    ? undefined
    : config.modelTierByRisk?.[profile.riskLevel];
  let floor = policyFloor && isModelTier(policyFloor)
    ? enforceFloor(riskFloor, policyFloor)
    : riskFloor;
  // A pre-graph role default is a minimum identity guarantee for that role,
  // not a soft post-selection preference. Operator strategy/hints may raise it
  // but can never lower (for example) Spec's canonical Opus default.
  if (config.roleDefaultTier !== undefined && isModelTier(config.roleDefaultTier)) {
    floor = enforceFloor(floor, config.roleDefaultTier) as ModelTier;
  }
  return isModelTier(floor) ? floor : "opus";
}

function resolveTier(profile: TaskProfile, config: AssignmentPolicyConfig): TierResolution {
  const configuredL4Floor = config.l4ModelFloor ?? "opus";
  const floor = policyTierFloor(profile, config);
  // Resolve once with the lowest risk floor to recover the advisory choice
  // before risk/policy floors are applied. The shared resolver remains the
  // source of precedence and strategy semantics; this value is explanation
  // context, never a bypass around the actual floor.
  const unconstrained = resolveNodeModel({
    nodeType: profile.nodeType,
    riskLevel: "L1",
    planHint: profile.planHint,
    policyOverride: config.modelOverrides?.[profile.nodeType],
    strategy: config.modelStrategy ?? "intelligent",
    l4Floor: "haiku",
    ...(config.roleDefaultTier !== undefined ? { defaultTier: config.roleDefaultTier } : {}),
  });
  const resolved = resolveNodeModel({
    nodeType: profile.nodeType,
    riskLevel: profile.riskLevel,
    planHint: profile.planHint,
    policyOverride: config.modelOverrides?.[profile.nodeType],
    strategy: config.modelStrategy ?? "intelligent",
    l4Floor: configuredL4Floor,
    ...(config.roleDefaultTier !== undefined ? { defaultTier: config.roleDefaultTier } : {}),
  });

  const sourceBeforePolicyFloor = isModelTier(unconstrained.model) ? unconstrained.model : floor;
  const floored = enforceFloor(sourceBeforePolicyFloor, floor);
  const allowed = config.allowedModels;
  const clamped = allowed === undefined || allowed.length === 0
    ? floored
    : clampToAllowed(floored, allowed.slice());
  // Existing clampToAllowed is a preference helper; assignment must never let
  // an allow-list lower a risk floor. A conflicting list fails closed later.
  const enforcedTier = enforceFloor(isModelTier(clamped) ? clamped : floored, floor);
  const tier = isModelTier(enforcedTier) ? enforcedTier : floor;
  // Track whether the risk floor itself caused a tier raise, not a later stage.
  const riskFloorRaised = floored !== sourceBeforePolicyFloor;

  let modelSource: ModelSource = resolved.source;
  if (tier !== sourceBeforePolicyFloor || tier !== floored) modelSource = "policy";
  if (tier !== resolved.model) modelSource = "policy";

  const reasons: AssignmentReasonCode[] = [];
  const policyOverride = config.modelOverrides?.[profile.nodeType];
  const planHintHonored = profile.planHint !== undefined &&
    config.modelStrategy !== "fixed" &&
    resolved.source === "plan_hint" &&
    isModelTier(profile.planHint) &&
    resolved.model === profile.planHint;
  const policyOverrideHonored = policyOverride !== undefined && unconstrained.source === "policy";

  if (policyOverrideHonored) reasons.push("policy_override");
  else if (planHintHonored) reasons.push("plan_hint_honored");
  else if (unconstrained.source === "node_type") {
    reasons.push("node_type_default");
  }
  if (riskFloorRaised) reasons.push("risk_floor_raised");
  if (profile.riskLevel === "L4") reasons.push("l4_floor_applied");
  if (allowed !== undefined && allowed.length > 0 && clamped !== floored) {
    reasons.push("allowlist_clamped");
  }

  return {
    tier,
    modelSource,
    reasonCodes: reasons,
    riskFloorTier: floor,
    l4Floor: profile.riskLevel === "L4",
  };
}

function constraintsFor(
  resolution: TierResolution,
  config: AssignmentPolicyConfig,
): AssignmentFailure["appliedConstraints"] {
  const pinned = config.modelTierMap?.[resolution.tier];
  return {
    riskFloorTier: resolution.riskFloorTier,
    ...(pinned !== undefined ? { policyPinnedModelId: pinned } : {}),
    ...(config.allowedModels !== undefined ? { allowedModels: config.allowedModels.slice() } : {}),
    l4Floor: resolution.l4Floor,
  };
}

function failure(
  profile: TaskProfile,
  identity: CatalogIdentity,
  code: AssignmentFailureCode,
  reason: string,
  consideredModelIds: readonly string[],
  resolution: TierResolution,
  config: AssignmentPolicyConfig,
): AssignmentFailure {
  return {
    nodeId: profile.nodeId,
    role: profile.role,
    failureCode: code,
    failureReason: reason,
    catalogId: identity.catalogId,
    catalogVersion: identity.catalogVersion,
    catalogDigest: identity.digest,
    runtimeClass: APPROVED_RUNTIME_CLASS,
    assignmentEngaged: true,
    consideredModelIds: consideredModelIds.slice(),
    appliedConstraints: constraintsFor(resolution, config),
  };
}

function capabilityValue(candidate: AssignmentCandidate, capability: string): boolean | typeof UNKNOWN {
  return candidate.capabilities[capability as keyof typeof candidate.capabilities] ?? UNKNOWN;
}

/**
 * Classify why all candidates failed the capability filter.
 *
 * UNKNOWN_REQUIRED_CAPABILITY is emitted only when no candidate has a
 * known-false value for any required capability — i.e., missing/UNKNOWN
 * evidence is the sole blocker. A single known-false value on any candidate
 * classifies the whole pool as NO_ELIGIBLE_MODEL, because eligibility
 * disappeared for a concrete (not merely unverified) reason.
 */
function classifyCapabilityFailure(
  candidates: readonly AssignmentCandidate[],
  requiredCapabilities: readonly string[],
): AssignmentFailureCode {
  const anyKnownFalse = candidates.some((candidate) =>
    requiredCapabilities.some((cap) => capabilityValue(candidate, cap) === false),
  );
  return anyKnownFalse ? "NO_ELIGIBLE_MODEL" : "UNKNOWN_REQUIRED_CAPABILITY";
}

function addReason(
  reasons: readonly AssignmentReasonCode[],
  reason: AssignmentReasonCode,
): readonly AssignmentReasonCode[] {
  return reasons.includes(reason) ? reasons : [...reasons, reason];
}

function buildResult(
  profile: TaskProfile,
  identity: CatalogIdentity,
  selected: AssignmentCandidate,
  candidates: readonly AssignmentCandidate[],
  resolution: TierResolution,
  config: AssignmentPolicyConfig,
  reasonCodes: readonly AssignmentReasonCode[],
): AssignmentResult {
  // The candidate's catalog tier is the sole source for the result tier. This
  // makes modelId/modelTier contradictions unrepresentable on success.
  const modelTier = selected.modelTier;
  return {
    nodeId: profile.nodeId,
    role: profile.role,
    runtimeClass: APPROVED_RUNTIME_CLASS,
    harness_id: APPROVED_RUNTIME_CLASS,
    modelId: selected.modelId,
    model_id: selected.modelId,
    modelTier,
    model_tier: modelTier,
    invocationProfileId: DEFAULT_INVOCATION_PROFILE_ID,
    invocation_profile_id: DEFAULT_INVOCATION_PROFILE_ID,
    catalogId: identity.catalogId,
    catalogVersion: identity.catalogVersion,
    catalogDigest: identity.digest,
    catalog_id: identity.catalogId,
    catalog_version: identity.catalogVersion,
    catalog_digest: identity.digest,
    modelSource: resolution.modelSource,
    reasonCodes: [...reasonCodes],
    reason_codes: [...reasonCodes],
    assignmentEngaged: true,
    appliedConstraints: constraintsFor(resolution, config),
    applied_constraints: constraintsFor(resolution, config),
    consideredModelIds: candidates.map((candidate) => candidate.modelId),
  };
}

function isPolicyAllowedTier(config: AssignmentPolicyConfig, tier: ModelTier): boolean {
  const allowed = config.allowedModels;
  return allowed === undefined || allowed.length === 0 || allowed.includes(tier);
}

/**
 * Compute one deterministic assignment from a TaskProfile, policy constraints,
 * and a source-grounded catalog. The default source is the accepted P2 static
 * catalog. No result from this function is execution authority in P3-B.
 */
export function assign(
  profile: TaskProfile,
  config: AssignmentPolicyConfig = {},
  catalog: AssignmentCatalog = STATIC_CATALOG_SOURCE,
): AssignmentOutcome {
  const snapshot = snapshotOf(catalog);
  const initial = snapshot.models
    .slice()
    .sort((a, b) => codeUnitCompare(a.modelId, b.modelId))
    .map(candidateOf);
  const resolution = resolveTier(profile, config);
  const runtimeCandidates = initial.filter((candidate) =>
    candidate.runtimeClasses.includes(APPROVED_RUNTIME_CLASS),
  );
  if (runtimeCandidates.length === 0) {
    return failure(
      profile,
      snapshot.identity,
      initial.length === 0 ? "NO_ELIGIBLE_MODEL" : "NO_APPROVED_RUNTIME",
      initial.length === 0
        ? "the catalog contains no model candidates"
        : `no catalog model supports runtime class "${APPROVED_RUNTIME_CLASS}"`,
      initial.map((candidate) => candidate.modelId),
      resolution,
      config,
    );
  }

  const pin = config.modelTierMap?.[resolution.tier];
  const pinned = pin === undefined
    ? undefined
    : runtimeCandidates.find((candidate) => candidate.modelId === pin);
  if (pin !== undefined && pinned === undefined) {
    const exactCatalogMatch = initial.find((candidate) => candidate.modelId === pin);
    return failure(
      profile,
      snapshot.identity,
      exactCatalogMatch === undefined ? "UNKNOWN_POLICY_MODEL" : "POLICY_REJECTED",
      exactCatalogMatch === undefined
        ? `policy pin "${pin}" is not an exact catalog model identity`
        : `policy pin "${pin}" is not compatible with the approved runtime class`,
      runtimeCandidates.map((candidate) => candidate.modelId),
      resolution,
      config,
    );
  }

  if (pinned !== undefined && pinned.modelTier !== resolution.tier) {
    return failure(
      profile,
      snapshot.identity,
      "POLICY_REJECTED",
      `policy pin "${pin}" has catalog tier "${pinned.modelTier}", not resolved tier "${resolution.tier}"`,
      runtimeCandidates.map((candidate) => candidate.modelId),
      resolution,
      config,
    );
  }

  if (!isPolicyAllowedTier(config, resolution.tier)) {
    return failure(
      profile,
      snapshot.identity,
      "POLICY_REJECTED",
      `policy allow-list excludes resolved tier "${resolution.tier}"`,
      runtimeCandidates.map((candidate) => candidate.modelId),
      resolution,
      config,
    );
  }

  const capabilityCandidates = pinned === undefined ? runtimeCandidates : [pinned];
  const eligibleByCapability = capabilityCandidates.filter((candidate) =>
    profile.requiredCapabilities.every((capability) => capabilityValue(candidate, capability) === true),
  );
  const capabilityFiltered = eligibleByCapability.length !== capabilityCandidates.length;
  if (eligibleByCapability.length === 0) {
    const code = classifyCapabilityFailure(capabilityCandidates, profile.requiredCapabilities);
    return failure(
      profile,
      snapshot.identity,
      code,
      code === "UNKNOWN_REQUIRED_CAPABILITY"
        ? "a required model capability is UNKNOWN for every candidate"
        : "no candidate satisfies the required model capabilities",
      capabilityCandidates.map((candidate) => candidate.modelId),
      resolution,
      config,
    );
  }

  const tierCandidates = eligibleByCapability.filter((candidate) => candidate.modelTier === resolution.tier);
  if (tierCandidates.length === 0) {
    return failure(
      profile,
      snapshot.identity,
      "NO_ELIGIBLE_MODEL",
      `no candidate satisfies resolved tier "${resolution.tier}"`,
      eligibleByCapability.map((candidate) => candidate.modelId),
      resolution,
      config,
    );
  }

  let selected: AssignmentCandidate;
  let finalReasons = resolution.reasonCodes;
  if (pinned !== undefined) {
    selected = tierCandidates[0]!;
    finalReasons = addReason(finalReasons, "policy_pinned");
  } else {
    const canonicalDefault = CANONICAL_DEFAULT_MODEL_IDS[resolution.tier];
    const canonical = tierCandidates.find((candidate) => candidate.modelId === canonicalDefault);
    if (canonical !== undefined && tierCandidates.length > 1) {
      selected = canonical;
      finalReasons = addReason(finalReasons, "canonical_tier_default");
    } else {
      selected = tierCandidates.slice().sort((a, b) => codeUnitCompare(a.modelId, b.modelId))[0]!;
      if (tierCandidates.length > 1) finalReasons = addReason(finalReasons, "deterministic_tiebreak");
    }
  }
  if (capabilityFiltered) finalReasons = addReason(finalReasons, "capability_filtered");

  // The selected catalog record, not any policy string, supplies the result tier.
  if (selected.modelTier !== resolution.tier || !isModelTier(selected.modelTier)) {
    return failure(
      profile,
      snapshot.identity,
      "POLICY_REJECTED",
      `selected model "${selected.modelId}" is not coherent with resolved tier "${resolution.tier}"`,
      tierCandidates.map((candidate) => candidate.modelId),
      resolution,
      config,
    );
  }

  return buildResult(profile, snapshot.identity, selected, tierCandidates, resolution, config, finalReasons);
}

/**
 * D2 identity check: does `modelId` name an exact catalog record that carries
 * the approved runtime class?
 *
 * Exact string equality only — no prefix, substring, or provider-alias
 * reconciliation. This is the adapter PolicyGate uses on the legacy
 * (assignment-not-engaged) path, so that a `modelTierMap` pin can constrain the
 * eligible model without a bare non-empty string minting a trusted executable
 * identity. It answers an identity question only; it is not assignment, and it
 * never selects, widens, or substitutes a model.
 */
export function isApprovedCatalogModelId(
  modelId: string,
  catalog: AssignmentCatalog = STATIC_CATALOG_SOURCE,
): boolean {
  return snapshotOf(catalog).models.some(
    (model) =>
      model.modelId === modelId && model.runtimeClasses.includes(APPROVED_RUNTIME_CLASS),
  );
}

/** More explicit alias for callers at the P3/P4 seam. */
export const assignTask = assign;

export function isAssignmentFailure(outcome: AssignmentOutcome): outcome is AssignmentFailure {
  return "failureCode" in outcome;
}
