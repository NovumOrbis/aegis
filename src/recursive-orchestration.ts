/**
 * Pure recursive-orchestration contracts for S2-R2-P2.
 *
 * This module deliberately stops at the contract boundary. It does not add
 * `orchestrate` to the live decomposer, create child runs, touch RunRecord,
 * enforce runtime limits, emit audit events, or perform replay/recovery.
 */

import { isValidExecutionId, isValidNodeId } from "./execution-id.js";

export const ORCHESTRATE_NODE_TYPE = "orchestrate" as const;
export type OrchestrateNodeType = typeof ORCHESTRATE_NODE_TYPE;

export interface OrchestrateNodeMetadataInput {
  child_goal: string;
  max_depth: number;
  timeout_ms: number;
  budget_cap?: number;
  child_count_limit?: number;
  child_policy_overrides?: unknown;
}

export interface NormalizedOrchestrateNodeMetadata {
  child_goal: string;
  max_depth: number;
  timeout_ms: number;
  budget_cap?: number;
  child_count_limit: 1;
  attempt_index: 0;
}

export interface OrchestrateNodeContract {
  id: string;
  type: "orchestrate";
  orchestrate: OrchestrateNodeMetadataInput;
}

export interface NormalizedOrchestrateNodeContract {
  id: string;
  type: OrchestrateNodeType;
  orchestrate: NormalizedOrchestrateNodeMetadata;
}

export const DEFAULT_MAX_DEPTH = 2;
export const ABSOLUTE_MAX_DEPTH = 4;
export const MAX_CHILDREN_PER_ORCHESTRATE_NODE = 1;
export const MAX_DIRECT_CHILDREN_PER_RUN = 4;
export const MAX_DESCENDANTS_PER_ROOT_RUN = 16;
export const DEFAULT_CHILD_COUNT_LIMIT = 1;
export const INITIAL_ATTEMPT_INDEX = 0;

export interface RecursiveRunMetadata {
  parentRunId?: string;
  parentExecutionId?: string;
  parentNodeId?: string;
  rootRunId: string;
  rootExecutionId: string;
  depth: number;
  childRunIds?: string[];
  orchestrateChildKey?: string;
  attemptIndex?: number;
}

export interface ValidationError {
  code: string;
  path: string;
  message: string;
}

export type ValidationResult<T> =
  | { valid: true; value: T; errors: readonly [] }
  | { valid: false; errors: readonly ValidationError[] };

export interface OrchestrateValidationOptions {
  requestedChildDepth?: number;
  configuredMaxDepth?: number;
}

export interface RecursiveRunValidationContext {
  runId?: string;
  executionId?: string;
}

export interface RecursiveRelationshipContext {
  parentRunId: string;
  parentExecutionId: string;
  parentNodeId: string;
  childRunId: string;
}

const ORCHESTRATE_METADATA_KEYS = new Set([
  "child_goal",
  "max_depth",
  "timeout_ms",
  "budget_cap",
  "child_count_limit",
  "child_policy_overrides",
]);

const ORCHESTRATE_CONTRACT_KEYS = new Set(["id", "type", "orchestrate"]);

const RECURSIVE_RUN_METADATA_KEYS = new Set([
  "parentRunId",
  "parentExecutionId",
  "parentNodeId",
  "rootRunId",
  "rootExecutionId",
  "depth",
  "childRunIds",
  "orchestrateChildKey",
  "attemptIndex",
]);

const RECURSIVE_RUN_CONTEXT_KEYS = new Set(["runId", "executionId"]);
const RECURSIVE_RELATIONSHIP_CONTEXT_KEYS = new Set([
  "parentRunId",
  "parentExecutionId",
  "parentNodeId",
  "childRunId",
]);

const RUN_ID_PATTERN = /^run_[A-Za-z0-9_-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function error(code: string, path: string, message: string): ValidationError {
  return { code, path, message };
}

function invalid(errors: ValidationError[]): ValidationResult<never> {
  return { valid: false, errors };
}

function valid<T>(value: T): ValidationResult<T> {
  return { valid: true, value, errors: [] };
}

function prefixErrors(errors: readonly ValidationError[], prefix: string): ValidationError[] {
  return errors.map((item) => ({
    ...item,
    path: item.path === "" ? prefix : `${prefix}.${item.path}`,
  }));
}

function unknownFieldErrors(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string
): ValidationError[] {
  return Object.keys(value)
    .filter((key) => !allowed.has(key))
    .sort()
    .map((key) => error(
      "unknown_field",
      path === "" ? key : `${path}.${key}`,
      `unknown field "${key}"; aliases and unsupported fields are rejected`
    ));
}

function isSafePositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isSafeNonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isValidRunId(value: unknown): value is string {
  return typeof value === "string" && RUN_ID_PATTERN.test(value);
}

/** Validate a run id without performing I/O or normalizing it. */
export { isValidRunId };

function validateDepthOptions(options: OrchestrateValidationOptions): {
  requestedChildDepth: number;
  configuredMaxDepth: number;
  errors: ValidationError[];
} {
  const requestedChildDepth = options.requestedChildDepth ?? 1;
  const configuredMaxDepth = options.configuredMaxDepth ?? DEFAULT_MAX_DEPTH;
  const errors: ValidationError[] = [];

  if (!isSafePositiveInteger(requestedChildDepth)) {
    errors.push(error(
      "invalid_option",
      "requestedChildDepth",
      "requestedChildDepth must be a positive safe integer"
    ));
  }
  if (!isSafePositiveInteger(configuredMaxDepth)) {
    errors.push(error(
      "invalid_option",
      "configuredMaxDepth",
      "configuredMaxDepth must be a positive safe integer"
    ));
  }

  return { requestedChildDepth, configuredMaxDepth, errors };
}

/**
 * Validate and normalize the standalone `orchestrate` metadata shape.
 *
 * The only defaults permitted here are child_count_limit=1 and
 * attempt_index=0. In particular, timeout_ms is required and
 * child_policy_overrides is intentionally unsupported in P2.
 */
export function normalizeOrchestrateNodeMetadata(
  input: unknown,
  options: OrchestrateValidationOptions = {}
): ValidationResult<NormalizedOrchestrateNodeMetadata> {
  if (!isRecord(input)) {
    return invalid([error("type", "", "orchestrate metadata must be an object")]);
  }

  const errors = unknownFieldErrors(input, ORCHESTRATE_METADATA_KEYS, "");
  const depthOptions = validateDepthOptions(options);
  errors.push(...depthOptions.errors);

  if (!hasOwn(input, "child_goal")) {
    errors.push(error("required", "child_goal", "child_goal is required"));
  } else if (typeof input.child_goal !== "string") {
    errors.push(error("type", "child_goal", "child_goal must be a string"));
  } else if (input.child_goal.trim().length === 0) {
    errors.push(error("empty", "child_goal", "child_goal must be non-empty after trimming"));
  }

  if (!hasOwn(input, "max_depth")) {
    errors.push(error("required", "max_depth", "max_depth is required"));
  } else if (!isSafePositiveInteger(input.max_depth)) {
    errors.push(error("integer", "max_depth", "max_depth must be a positive safe integer"));
  } else {
    if (input.max_depth < depthOptions.requestedChildDepth) {
      errors.push(error(
        "limit",
        "max_depth",
        `max_depth must be at least requested child depth ${depthOptions.requestedChildDepth}`
      ));
    }
    if (input.max_depth > depthOptions.configuredMaxDepth) {
      errors.push(error(
        "limit",
        "max_depth",
        `max_depth must be at most configured maximum ${depthOptions.configuredMaxDepth}`
      ));
    }
    if (input.max_depth > ABSOLUTE_MAX_DEPTH) {
      errors.push(error(
        "limit",
        "max_depth",
        `max_depth must be at most absolute maximum ${ABSOLUTE_MAX_DEPTH}`
      ));
    }
  }

  if (!hasOwn(input, "timeout_ms")) {
    errors.push(error("required", "timeout_ms", "timeout_ms is required; no timeout default exists"));
  } else if (!isSafePositiveInteger(input.timeout_ms)) {
    errors.push(error("integer", "timeout_ms", "timeout_ms must be a positive finite safe integer"));
  }

  if (hasOwn(input, "budget_cap") && (
    typeof input.budget_cap !== "number" ||
    !Number.isFinite(input.budget_cap) ||
    input.budget_cap <= 0
  )) {
    errors.push(error("positive", "budget_cap", "budget_cap must be finite and strictly positive"));
  }

  if (hasOwn(input, "child_count_limit") && input.child_count_limit !== MAX_CHILDREN_PER_ORCHESTRATE_NODE) {
    errors.push(error(
      "limit",
      "child_count_limit",
      "child_count_limit is fixed at 1; other values are rejected"
    ));
  }

  if (hasOwn(input, "child_policy_overrides")) {
    errors.push(error(
      "unsupported",
      "child_policy_overrides",
      "child_policy_overrides is reserved for a later policy package and is unsupported in P2"
    ));
  }

  if (errors.length > 0) return invalid(errors);

  const normalized: NormalizedOrchestrateNodeMetadata = {
    child_goal: input.child_goal as string,
    max_depth: input.max_depth as number,
    timeout_ms: input.timeout_ms as number,
    child_count_limit: DEFAULT_CHILD_COUNT_LIMIT,
    attempt_index: INITIAL_ATTEMPT_INDEX,
  };
  if (hasOwn(input, "budget_cap")) normalized.budget_cap = input.budget_cap as number;
  return valid(normalized);
}

export function validateOrchestrateNodeMetadata(
  input: unknown,
  options: OrchestrateValidationOptions = {}
): ValidationResult<NormalizedOrchestrateNodeMetadata> {
  return normalizeOrchestrateNodeMetadata(input, options);
}

/** Validate and normalize the standalone orchestrate node contract. */
export function normalizeOrchestrateNodeContract(
  input: unknown,
  options: OrchestrateValidationOptions = {}
): ValidationResult<NormalizedOrchestrateNodeContract> {
  if (!isRecord(input)) {
    return invalid([error("type", "", "orchestrate node contract must be an object")]);
  }

  const errors = unknownFieldErrors(input, ORCHESTRATE_CONTRACT_KEYS, "");
  if (!hasOwn(input, "id")) {
    errors.push(error("required", "id", "id is required"));
  } else if (!isValidNodeId(input.id)) {
    errors.push(error("id", "id", "id must be a valid node identifier"));
  }
  if (!hasOwn(input, "type")) {
    errors.push(error("required", "type", "type is required"));
  } else if (input.type !== ORCHESTRATE_NODE_TYPE) {
    errors.push(error("type", "type", `type must be exactly "${ORCHESTRATE_NODE_TYPE}"`));
  }
  if (!hasOwn(input, "orchestrate")) {
    errors.push(error("required", "orchestrate", "orchestrate metadata is required"));
  }

  if (errors.length > 0) return invalid(errors);
  const metadata = normalizeOrchestrateNodeMetadata(input.orchestrate, options);
  if (!metadata.valid) return invalid(prefixErrors(metadata.errors, "orchestrate"));

  return valid({
    id: input.id as string,
    type: ORCHESTRATE_NODE_TYPE,
    orchestrate: metadata.value,
  });
}

export function validateOrchestrateNodeContract(
  input: unknown,
  options: OrchestrateValidationOptions = {}
): ValidationResult<NormalizedOrchestrateNodeContract> {
  return normalizeOrchestrateNodeContract(input, options);
}

/**
 * Compute the canonical child key. This helper is deterministic and pure;
 * it does not look up a parent, inspect a cache, or allocate a child run.
 */
export function orchestrateChildKey(
  parentExecutionId: string,
  parentNodeId: string,
  attemptIndex: number
): string {
  if (!isValidExecutionId(parentExecutionId)) {
    throw new TypeError("parentExecutionId must be a valid execution identifier");
  }
  if (!isValidNodeId(parentNodeId)) {
    throw new TypeError("parentNodeId must be a valid node identifier");
  }
  if (!isSafeNonnegativeInteger(attemptIndex)) {
    throw new RangeError("attemptIndex must be a non-negative safe integer");
  }
  return `${parentExecutionId}:${parentNodeId}:${attemptIndex}`;
}

function validateRunId(value: unknown, path: string, required: boolean): ValidationError[] {
  if (!required && !isPresent(value)) return [];
  if (!isValidRunId(value)) {
    return [error("id", path, `${path} must match run_[A-Za-z0-9_-]+` )];
  }
  return [];
}

function isPresent(value: unknown): boolean {
  return value !== undefined;
}

function validateRecursiveRunContext(context: unknown): ValidationError[] {
  if (!isRecord(context)) {
    return [error("type", "context", "recursive run validation context must be an object")];
  }

  const errors = unknownFieldErrors(context, RECURSIVE_RUN_CONTEXT_KEYS, "context");
  if (hasOwn(context, "runId") && !isValidRunId(context.runId)) {
    errors.push(error("id", "context.runId", "context.runId must match run_[A-Za-z0-9_-]+"));
  }
  if (hasOwn(context, "executionId") && !isValidExecutionId(context.executionId)) {
    errors.push(error("id", "context.executionId", "context.executionId must be valid"));
  }
  return errors;
}

function validateRecursiveRelationshipContext(context: unknown): ValidationError[] {
  if (!isRecord(context)) {
    return [error("type", "context", "recursive relationship context must be an object")];
  }

  const errors = unknownFieldErrors(context, RECURSIVE_RELATIONSHIP_CONTEXT_KEYS, "context");
  for (const field of ["parentRunId", "parentExecutionId", "parentNodeId", "childRunId"] as const) {
    if (!hasOwn(context, field)) {
      errors.push(error("required", `context.${field}`, `context.${field} is required`));
    }
  }
  if (hasOwn(context, "parentRunId") && !isValidRunId(context.parentRunId)) {
    errors.push(error("id", "context.parentRunId", "context.parentRunId must match run_[A-Za-z0-9_-]+"));
  }
  if (hasOwn(context, "parentExecutionId") && !isValidExecutionId(context.parentExecutionId)) {
    errors.push(error("id", "context.parentExecutionId", "context.parentExecutionId must be valid"));
  }
  if (hasOwn(context, "parentNodeId") && !isValidNodeId(context.parentNodeId)) {
    errors.push(error("id", "context.parentNodeId", "context.parentNodeId must be valid"));
  }
  if (hasOwn(context, "childRunId") && !isValidRunId(context.childRunId)) {
    errors.push(error("id", "context.childRunId", "context.childRunId must match run_[A-Za-z0-9_-]+"));
  }
  return errors;
}

function validateChildRunIds(
  value: unknown,
  context: RecursiveRunValidationContext,
  errors: ValidationError[]
): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    errors.push(error("type", "childRunIds", "childRunIds must be an array"));
    return undefined;
  }

  const childRunIds: string[] = [];
  for (const [index, childRunId] of value.entries()) {
    if (!isValidRunId(childRunId)) {
      errors.push(error("id", `childRunIds.${index}`, "childRunIds entries must match run_[A-Za-z0-9_-]+"));
    } else {
      childRunIds.push(childRunId);
    }
  }

  if (new Set(childRunIds).size !== childRunIds.length) {
    errors.push(error("duplicate", "childRunIds", "childRunIds must be unique"));
  }
  const sorted = [...childRunIds].sort();
  if (childRunIds.some((childRunId, index) => childRunId !== sorted[index])) {
    errors.push(error("order", "childRunIds", "childRunIds must be sorted lexicographically"));
  }
  if (typeof context.runId === "string" && childRunIds.includes(context.runId)) {
    errors.push(error("self_reference", "childRunIds", "childRunIds must not contain the current run"));
  }
  return childRunIds;
}

/** Validate the optional cache metadata shape without touching a cache. */
export function validateRecursiveRunMetadata(
  input: unknown,
  context: RecursiveRunValidationContext = {}
): ValidationResult<RecursiveRunMetadata> {
  const contextErrors = validateRecursiveRunContext(context);
  if (contextErrors.length > 0) return invalid(contextErrors);
  if (!isRecord(input)) {
    return invalid([error("type", "", "recursive run metadata must be an object")]);
  }

  const errors = unknownFieldErrors(input, RECURSIVE_RUN_METADATA_KEYS, "");
  const hasDepth = hasOwn(input, "depth");
  const hasRootRunId = hasOwn(input, "rootRunId");
  const hasRootExecutionId = hasOwn(input, "rootExecutionId");
  const depth = input.depth;

  if (!hasRootRunId) errors.push(error("required", "rootRunId", "rootRunId is required"));
  else if (!isValidRunId(input.rootRunId)) errors.push(error("id", "rootRunId", "rootRunId must match run_[A-Za-z0-9_-]+"));
  if (!hasRootExecutionId) errors.push(error("required", "rootExecutionId", "rootExecutionId is required"));
  else if (!isValidExecutionId(input.rootExecutionId)) errors.push(error("id", "rootExecutionId", "rootExecutionId must be valid"));
  if (!hasDepth) errors.push(error("required", "depth", "depth is required"));
  else if (!isSafeNonnegativeInteger(depth)) errors.push(error("integer", "depth", "depth must be a non-negative safe integer"));

  const isChild = isSafeNonnegativeInteger(depth) && depth >= 1;
  const isRoot = isSafeNonnegativeInteger(depth) && depth === 0;
  const parentFields = ["parentRunId", "parentExecutionId", "parentNodeId", "orchestrateChildKey", "attemptIndex"] as const;

  if (isRoot) {
    for (const field of parentFields) {
      if (hasOwn(input, field)) {
        errors.push(error("forbidden", field, `${field} is forbidden on a root run`));
      }
    }
    if (typeof context.runId === "string" && input.rootRunId !== context.runId) {
      errors.push(error("relationship", "rootRunId", "rootRunId must identify the current root run"));
    }
    if (typeof context.executionId === "string" && input.rootExecutionId !== context.executionId) {
      errors.push(error("relationship", "rootExecutionId", "rootExecutionId must identify the current root execution"));
    }
  }

  if (isChild) {
    if (!hasOwn(input, "parentRunId")) errors.push(error("required", "parentRunId", "parentRunId is required for a child"));
    else errors.push(...validateRunId(input.parentRunId, "parentRunId", true));
    if (!hasOwn(input, "parentExecutionId")) errors.push(error("required", "parentExecutionId", "parentExecutionId is required for a child"));
    else if (!isValidExecutionId(input.parentExecutionId)) errors.push(error("id", "parentExecutionId", "parentExecutionId must be valid"));
    if (!hasOwn(input, "parentNodeId")) errors.push(error("required", "parentNodeId", "parentNodeId is required for a child"));
    else if (!isValidNodeId(input.parentNodeId)) errors.push(error("id", "parentNodeId", "parentNodeId must be valid"));
    if (!hasOwn(input, "orchestrateChildKey")) errors.push(error("required", "orchestrateChildKey", "orchestrateChildKey is required for a child"));
    if (!hasOwn(input, "attemptIndex")) errors.push(error("required", "attemptIndex", "attemptIndex is required for a child"));
    else if (!isSafeNonnegativeInteger(input.attemptIndex)) errors.push(error("integer", "attemptIndex", "attemptIndex must be a non-negative safe integer"));

    if (
      isValidExecutionId(input.parentExecutionId) &&
      isValidNodeId(input.parentNodeId) &&
      isSafeNonnegativeInteger(input.attemptIndex)
    ) {
      let expectedKey: string;
      try {
        expectedKey = orchestrateChildKey(input.parentExecutionId, input.parentNodeId, input.attemptIndex);
      } catch {
        expectedKey = "";
      }
      if (input.orchestrateChildKey !== expectedKey) {
        errors.push(error("relationship", "orchestrateChildKey", "orchestrateChildKey must match the canonical child key"));
      }
    }

    if (typeof context.runId === "string" && (
      input.rootRunId === context.runId || input.parentRunId === context.runId
    )) {
      errors.push(error("self_reference", "parentRunId", "a child run must not reference itself as root or parent"));
    }
  }

  if (!isRoot && !isChild && isSafeNonnegativeInteger(depth)) {
    errors.push(error("depth", "depth", "depth must be 0 for a root or at least 1 for a child"));
  }

  const childRunIds = validateChildRunIds(input.childRunIds, context, errors);
  if (errors.length > 0) return invalid(errors);

  const normalized: RecursiveRunMetadata = {
    rootRunId: input.rootRunId as string,
    rootExecutionId: input.rootExecutionId as string,
    depth: depth as number,
  };
  if (isChild) {
    normalized.parentRunId = input.parentRunId as string;
    normalized.parentExecutionId = input.parentExecutionId as string;
    normalized.parentNodeId = input.parentNodeId as string;
    normalized.orchestrateChildKey = input.orchestrateChildKey as string;
    normalized.attemptIndex = input.attemptIndex as number;
  }
  if (childRunIds !== undefined) normalized.childRunIds = childRunIds;
  return valid(normalized);
}

/**
 * Validate a parent/child metadata relationship. Context carries the required
 * authoritative ids that are not persisted as self ids in the metadata.
 */
export function validateRecursiveRunRelationship(
  parentInput: unknown,
  childInput: unknown,
  context: RecursiveRelationshipContext
): ValidationResult<{ parent: RecursiveRunMetadata; child: RecursiveRunMetadata }> {
  const contextErrors = validateRecursiveRelationshipContext(context);
  if (contextErrors.length > 0) return invalid(contextErrors);

  const parent = validateRecursiveRunMetadata(parentInput, {
    runId: context.parentRunId,
    executionId: context.parentExecutionId,
  });
  const child = validateRecursiveRunMetadata(childInput, {
    runId: context.childRunId,
  });
  const errors: ValidationError[] = [];
  if (!parent.valid) errors.push(...prefixErrors(parent.errors, "parent"));
  if (!child.valid) errors.push(...prefixErrors(child.errors, "child"));
  if (!parent.valid || !child.valid) return invalid(errors);

  if (parent.value.depth + 1 !== child.value.depth) {
    errors.push(error("relationship", "depth", "child depth must be exactly parent depth plus one"));
  }
  if (parent.value.rootRunId !== child.value.rootRunId) {
    errors.push(error("relationship", "rootRunId", "parent and child must share rootRunId"));
  }
  if (parent.value.rootExecutionId !== child.value.rootExecutionId) {
    errors.push(error("relationship", "rootExecutionId", "parent and child must share rootExecutionId"));
  }
  if (child.value.parentRunId !== context.parentRunId) {
    errors.push(error("relationship", "parentRunId", "child parentRunId does not match the supplied parent"));
  }
  if (child.value.parentExecutionId !== context.parentExecutionId) {
    errors.push(error("relationship", "parentExecutionId", "child parentExecutionId does not match the supplied parent"));
  }
  if (child.value.parentNodeId !== context.parentNodeId) {
    errors.push(error("relationship", "parentNodeId", "child parentNodeId does not match the supplied parent"));
  }
  if (
    child.value.parentRunId === context.childRunId ||
    child.value.rootRunId === context.childRunId
  ) {
    errors.push(error("self_reference", "child", "child metadata must not reference itself"));
  }

  if (errors.length > 0) return invalid(errors);
  return valid({ parent: parent.value, child: child.value });
}
