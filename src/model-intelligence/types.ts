/**
 * Type definitions for the Static Model Catalog (P2).
 *
 * UNKNOWN is a distinct sentinel that must never be collapsed into false, "low",
 * or "unsupported". Code that checks capabilities must compare strictly to true;
 * UNKNOWN and false are both non-satisfying values.
 */

import type { Capability, ModelTier } from "../policy-gate.js";

export type { Capability, ModelTier };

export const UNKNOWN = "UNKNOWN" as const;
export type Unknown = typeof UNKNOWN;

/** A capability field value: explicitly true, explicitly false, or not yet verified. */
export type CapabilityValue = boolean | Unknown;

/** Known latency characteristics — UNKNOWN when not verified. */
export type LatencyClass = "fast" | "standard" | Unknown;

/** Single model record — all fields are read-only compile-time constants. */
export interface ModelRecord {
  readonly modelId: string;
  readonly providerId: string;
  readonly runtimeClasses: readonly string[];
  readonly tier: ModelTier;
  readonly costPer1M: { readonly input: number; readonly output: number };
  /** Capability values. Absent keys are treated as UNKNOWN — not as false. */
  readonly capabilities: Partial<Readonly<Record<Capability, CapabilityValue>>>;
  readonly independentReviewSuitable: CapabilityValue;
  readonly longContext: CapabilityValue;
  readonly latencyClass: LatencyClass;
  readonly knownLimitations: readonly string[];
}

/**
 * Catalog identity that can be serialized into an audit event.
 *
 * verifiedOn: the date this catalog snapshot was reconciled against the
 *   canonical Aegis source facts (DEFAULT_MODEL_IDS, MODEL_RANK, NODE_TYPE_TIER,
 *   MODEL_PRICING).
 *
 * pricingExternalVerifiedOn: the date the costPer1M values were verified against
 *   published Anthropic pricing (provenance from pricing.ts comment).
 *
 * The two dates are intentionally distinct: catalog-source reconciliation and
 * external pricing verification are independent activities.
 */
export interface CatalogIdentity {
  readonly catalogId: string;
  readonly catalogVersion: string;
  readonly digest: string;
  /** Date this catalog snapshot was reconciled against Aegis source facts. */
  readonly verifiedOn: string;
  /** Date costPer1M values were verified against published Anthropic pricing. */
  readonly pricingExternalVerifiedOn: string;
}

/** The full compile-time catalog — identity + models. */
export interface StaticModelCatalog extends CatalogIdentity {
  readonly models: readonly ModelRecord[];
}

/**
 * Minimum contract the Assignment Engine requires.
 * StaticModelCatalog implements this; future AMISnapshotSource will too.
 */
export interface ModelIntelligenceSource {
  identity(): CatalogIdentity;
  models(): readonly ModelRecord[];
}
