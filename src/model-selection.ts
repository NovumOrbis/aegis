/**
 * Aegis Model Selection — v3.0.0
 *
 * Resolves the concrete model id for a node. Precedence:
 *   nodePolicy.model (hard, from PolicyGate)  >  node.preferredModel (hint)
 *   >  bridgeDefault
 *
 * The PolicyGate carries only an abstract tier (ModelTier); this module is
 * the single place that turns a tier into a concrete model id, via
 * `modelTierMap` (from .aegis/policy.json) or the built-in defaults.
 */

import type { ModelTier, ModelSource } from "./policy-gate.js";

export const DEFAULT_MODEL_IDS: Record<ModelTier, string> = {
  haiku: "claude-haiku-4-5-20251001",
  sonnet: "claude-sonnet-4-6",
  opus: "claude-opus-4-8",
};

export interface ModelResolution {
  model: string;
  source: ModelSource;
}

/** Minimal shape resolveModel needs from a NodePolicy — avoids a circular import. */
export interface ResolvableNodePolicy {
  model?: ModelTier | undefined;
}

/** Minimal shape resolveModel needs from a DAGNode. */
export interface ResolvableNode {
  preferredModel?: string | undefined;
}

function tierToModelId(tier: ModelTier, tierMap?: Partial<Record<ModelTier, string>>): string {
  return tierMap?.[tier] ?? DEFAULT_MODEL_IDS[tier];
}

/**
 * Deterministic resolver. Priority: nodePolicy.model (hard) > node.preferredModel
 * (hint) > bridgeDefault.
 */
export function resolveModel(
  node: ResolvableNode,
  nodePolicy: ResolvableNodePolicy | undefined,
  bridgeDefault: string,
  tierMap?: Partial<Record<ModelTier, string>>
): ModelResolution {
  if (nodePolicy?.model) {
    return { model: tierToModelId(nodePolicy.model, tierMap), source: "policy" };
  }
  if (node.preferredModel && node.preferredModel.length > 0) {
    return { model: node.preferredModel, source: "hint" };
  }
  return { model: bridgeDefault, source: "default" };
}

/** The gate's resolution strategy, expressed as an interface for injection/testing. */
export interface ModelSelectionStrategy {
  resolve(
    node: ResolvableNode,
    nodePolicy: ResolvableNodePolicy | undefined,
    bridgeDefault: string,
    tierMap?: Partial<Record<ModelTier, string>>
  ): ModelResolution;
}

export const defaultModelSelectionStrategy: ModelSelectionStrategy = {
  resolve: resolveModel,
};
