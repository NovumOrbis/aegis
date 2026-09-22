/**
 * ADR-007 G4 — truthful operator/context attribution.
 *
 * Attribution answers which actor or runtime context was recorded as doing an
 * action. It is deliberately not an authentication, authorization, or
 * identity system. In particular, a dashboard credential, terminal process,
 * or legacy credential fingerprint never proves an individual human.
 */

export const ATTRIBUTION_VERSION = 1 as const;

export type AttributionActorKind = "unknown" | "human_asserted" | "automation";
export type AttributionIdentitySource = "none" | "explicit_assertion" | "runtime_component";
export type AttributionEvidence = "unknown" | "source_only" | "process_context" | "shared_credential";
export type AttributionAuthenticationMethod =
  | "dashboard_shared_cookie"
  | "dashboard_shared_bearer";

export interface AttributionV1 {
  version: 1;
  actor_kind: AttributionActorKind;
  operator_id: string | null;
  identity_source: AttributionIdentitySource;
  assertion?: {
    label: string;
  };
  context: {
    evidence: AttributionEvidence;
    process_context_id?: string;
    authentication_method?: AttributionAuthenticationMethod;
  };
}

/** Fields intentionally safe to hand to a browser or other display surface. */
export interface SafeAttributionProjection {
  actorKind: AttributionActorKind;
  evidence: AttributionEvidence;
  assertionLabel: string | null;
  processContextId: string | null;
  sourceContext: "none" | "dashboard" | "terminal" | "runtime_component";
  display: string;
}

export interface AttributionValidationResult {
  valid: boolean;
  errors: readonly string[];
  attribution?: AttributionV1;
}

export class AttributionValidationError extends Error {
  readonly code = "INVALID_ATTRIBUTION" as const;

  constructor(readonly errors: readonly string[]) {
    super(`invalid AttributionV1: ${errors.join("; ")}`);
    this.name = "AttributionValidationError";
  }
}

const ACTOR_KINDS: readonly AttributionActorKind[] = ["unknown", "human_asserted", "automation"];
const IDENTITY_SOURCES: readonly AttributionIdentitySource[] = ["none", "explicit_assertion", "runtime_component"];
const EVIDENCE_LEVELS: readonly AttributionEvidence[] = [
  "unknown",
  "source_only",
  "process_context",
  "shared_credential",
];
const AUTHENTICATION_METHODS: readonly AttributionAuthenticationMethod[] = [
  "dashboard_shared_cookie",
  "dashboard_shared_bearer",
];
const SAFE_IDENTIFIER = /^[A-Za-z][A-Za-z0-9._:@+-]{0,127}$/;
const SENSITIVE_OPERATOR_ID = /(?:token|cookie|bearer|fingerprint|session|browser|pid|process|hmac|secret)/i;
const SENSITIVE_DISPLAY_VALUE = /(?:token|cookie|bearer|fingerprint|session|hmac|secret)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[], errors: string[], name: string): void {
  const allow = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allow.has(key)) errors.push(`${name}.${key} is not permitted`);
  }
}

function isOneOf<T extends string>(value: unknown, values: readonly T[]): value is T {
  return typeof value === "string" && values.includes(value as T);
}

function isSafeIdentifier(value: unknown): value is string {
  return typeof value === "string" && SAFE_IDENTIFIER.test(value);
}

function isSuspiciousOperatorId(value: string): boolean {
  // These are credential/process-shaped values, not attribution identifiers.
  // The checks are intentionally conservative; callers can use an explicit
  // assertion label without supplying operator_id at all.
  return SENSITIVE_OPERATOR_ID.test(value) ||
    /^\d+$/.test(value) ||
    /^(?:[A-Fa-f0-9]{16,128})$/.test(value) ||
    /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value);
}

function sanitizeLabel(value: string): string {
  const normalized = value
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  if (normalized.length === 0 || SENSITIVE_DISPLAY_VALUE.test(normalized)) return "Unverified assertion";
  // Long opaque values are much more likely to be a credential than a label.
  if (/^[A-Za-z0-9+/=_-]{32,}$/.test(normalized)) return "Unverified assertion";
  return normalized;
}

function normalizeAttribution(value: Record<string, unknown>): AttributionV1 {
  const actorKind = value.actor_kind as AttributionActorKind;
  const identitySource = value.identity_source as AttributionIdentitySource;
  const context = value.context as Record<string, unknown>;
  const assertion = value.assertion as Record<string, unknown> | undefined;
  return {
    version: 1,
    actor_kind: actorKind,
    operator_id: value.operator_id as string | null,
    identity_source: identitySource,
    ...(assertion !== undefined ? { assertion: { label: sanitizeLabel(assertion.label as string) } } : {}),
    context: {
      evidence: context.evidence as AttributionEvidence,
      ...(typeof context.process_context_id === "string"
        ? { process_context_id: context.process_context_id }
        : {}),
      ...(typeof context.authentication_method === "string"
        ? { authentication_method: context.authentication_method as AttributionAuthenticationMethod }
        : {}),
    },
  };
}

/** Validate and normalize an unknown value as AttributionV1. */
export function validateAttribution(value: unknown): AttributionValidationResult {
  const errors: string[] = [];
  if (!isRecord(value)) {
    return { valid: false, errors: ["attribution must be a non-null object"] };
  }

  hasOnlyKeys(value, ["version", "actor_kind", "operator_id", "identity_source", "assertion", "context"], errors, "attribution");
  if (value.version !== 1) errors.push("version must be 1");
  if (!isOneOf(value.actor_kind, ACTOR_KINDS)) errors.push("actor_kind is invalid");
  if (value.operator_id !== null && !isSafeIdentifier(value.operator_id)) {
    errors.push("operator_id must be null or a safe identifier");
  } else if (typeof value.operator_id === "string" && isSuspiciousOperatorId(value.operator_id)) {
    errors.push("operator_id must not contain credential, process, browser, or fingerprint material");
  }
  if (!isOneOf(value.identity_source, IDENTITY_SOURCES)) errors.push("identity_source is invalid");

  const context = value.context;
  if (!isRecord(context)) {
    errors.push("context must be a non-null object");
  } else {
    hasOnlyKeys(context, ["evidence", "process_context_id", "authentication_method"], errors, "context");
    if (!isOneOf(context.evidence, EVIDENCE_LEVELS)) errors.push("context.evidence is invalid");
    if (context.process_context_id !== undefined && !isSafeIdentifier(context.process_context_id)) {
      errors.push("context.process_context_id must be a safe identifier when present");
    }
    if (context.authentication_method !== undefined && !isOneOf(context.authentication_method, AUTHENTICATION_METHODS)) {
      errors.push("context.authentication_method is invalid when present");
    }
    if (context.evidence === "shared_credential" && context.authentication_method === undefined) {
      errors.push("shared_credential evidence requires authentication_method");
    }
    if (context.evidence !== "shared_credential" && context.authentication_method !== undefined) {
      errors.push("authentication_method is only valid for shared_credential evidence");
    }
  }

  const assertion = value.assertion;
  if (assertion !== undefined) {
    if (!isRecord(assertion)) {
      errors.push("assertion must be a non-null object when present");
    } else {
      hasOnlyKeys(assertion, ["label"], errors, "assertion");
      if (typeof assertion.label !== "string" || sanitizeLabel(assertion.label).length === 0) {
        errors.push("assertion.label must be a non-empty safe display label");
      }
    }
  }

  if (isOneOf(value.actor_kind, ACTOR_KINDS) && isOneOf(value.identity_source, IDENTITY_SOURCES) && isRecord(context)) {
    if (value.actor_kind === "unknown") {
      if (value.operator_id !== null) errors.push("unknown attribution must not have operator_id");
      if (value.identity_source !== "none") errors.push("unknown attribution must use identity_source none");
      if (value.assertion !== undefined) errors.push("unknown attribution must not have an assertion");
      if (context.evidence === "unknown" && context.process_context_id !== undefined) {
        errors.push("unknown attribution with unknown evidence must not have process context");
      }
    }
    if (value.actor_kind === "human_asserted") {
      if (value.identity_source !== "explicit_assertion") {
        errors.push("human_asserted attribution must use identity_source explicit_assertion");
      }
      if (!isRecord(assertion) || typeof assertion.label !== "string") {
        errors.push("human_asserted attribution requires an assertion label");
      }
      if (context.evidence === "unknown") errors.push("human_asserted attribution requires evidence");
    }
    if (value.actor_kind === "automation") {
      if (value.identity_source !== "runtime_component") {
        errors.push("automation attribution must use identity_source runtime_component");
      }
      if (typeof value.operator_id !== "string" || !value.operator_id.startsWith("component:")) {
        errors.push("automation attribution requires a component operator_id");
      }
      if (value.assertion !== undefined) errors.push("automation attribution must not have an assertion");
      if (context.evidence === "unknown") errors.push("automation attribution requires evidence");
      if (context.authentication_method !== undefined) errors.push("automation attribution must not have authentication_method");
    }
  }

  if (errors.length > 0) return { valid: false, errors };
  return { valid: true, errors: [], attribution: normalizeAttribution(value) };
}

/** Parse an AttributionV1 value, rejecting malformed or over-claiming data. */
export function parseAttribution(value: unknown): AttributionV1 {
  const result = validateAttribution(value);
  if (!result.valid || result.attribution === undefined) throw new AttributionValidationError(result.errors);
  return result.attribution;
}

export const parseAttributionV1 = parseAttribution;

/** Return a stable JSON representation after validation. */
export function serializeAttribution(value: unknown): string {
  return JSON.stringify(parseAttribution(value));
}

export const serializeAttributionV1 = serializeAttribution;

export function isAttributionV1(value: unknown): value is AttributionV1 {
  return validateAttribution(value).valid;
}

export function unknownAttribution(): AttributionV1 {
  return {
    version: 1,
    actor_kind: "unknown",
    operator_id: null,
    identity_source: "none",
    context: { evidence: "unknown" },
  };
}

export function humanAssertedAttribution(
  label: string,
  options: {
    operatorId?: string | null;
    evidence?: Exclude<AttributionEvidence, "unknown" | "shared_credential">;
    processContextId?: string;
  } = {},
): AttributionV1 {
  return parseAttribution({
    version: 1,
    actor_kind: "human_asserted",
    operator_id: options.operatorId ?? null,
    identity_source: "explicit_assertion",
    assertion: { label },
    context: {
      evidence: options.evidence ?? "source_only",
      ...(options.processContextId !== undefined ? { process_context_id: options.processContextId } : {}),
    },
  });
}

export function terminalAttribution(_legacyLabel?: string): AttributionV1 {
  return parseAttribution({
    version: 1,
    actor_kind: "unknown",
    operator_id: null,
    identity_source: "none",
    context: { evidence: "source_only" },
  });
}

export function dashboardAttribution(
  authenticationMethod: AttributionAuthenticationMethod = "dashboard_shared_cookie",
  _legacyLabel?: string,
): AttributionV1 {
  return parseAttribution({
    version: 1,
    actor_kind: "unknown",
    operator_id: null,
    identity_source: "none",
    context: { evidence: "shared_credential", authentication_method: authenticationMethod },
  });
}

export function automationAttribution(component: string, processContextId = component): AttributionV1 {
  if (!isSafeIdentifier(component) || isSuspiciousOperatorId(component)) {
    throw new AttributionValidationError(["runtime component must be a safe non-secret identifier"]);
  }
  return parseAttribution({
    version: 1,
    actor_kind: "automation",
    operator_id: `component:${component}`,
    identity_source: "runtime_component",
    context: { evidence: "process_context", process_context_id: processContextId },
  });
}

function safeProcessContextId(value: string | undefined): string | null {
  if (value === undefined || !isSafeIdentifier(value) || isSuspiciousOperatorId(value)) return null;
  return value;
}

/** Project attribution for display without secrets, credentials, or authority data. */
export function safeAttributionProjection(value: unknown): SafeAttributionProjection {
  let attribution: AttributionV1;
  try {
    attribution = parseAttribution(value);
  } catch {
    attribution = unknownAttribution();
  }

  const evidence = attribution.context.evidence;
  const assertionLabel = attribution.assertion?.label === undefined
    ? null
    : sanitizeLabel(attribution.assertion.label);
  const processContextId = safeProcessContextId(attribution.context.process_context_id);
  const sourceContext = attribution.actor_kind === "automation"
    ? "runtime_component" as const
    : evidence === "shared_credential"
      ? "dashboard" as const
      : evidence === "source_only"
        ? "terminal" as const
        : "none" as const;

  let display = "Operator not recorded";
  if (attribution.actor_kind === "human_asserted") {
    display = evidence === "shared_credential"
      ? "Dashboard credential context"
      : `${assertionLabel ?? "Unverified assertion"} — self-asserted; identity not verified`;
  } else if (attribution.actor_kind === "unknown") {
    display = evidence === "shared_credential"
      ? "Dashboard credential context"
      : evidence === "source_only"
        ? "Terminal invocation context"
        : "Operator not recorded";
  } else if (attribution.actor_kind === "automation") {
    const component = attribution.operator_id?.startsWith("component:")
      ? attribution.operator_id.slice("component:".length)
      : "unknown component";
    display = `Automated action — ${safeProcessContextId(component) ?? "unknown component"}`;
  }

  return {
    actorKind: attribution.actor_kind,
    evidence,
    assertionLabel,
    processContextId,
    sourceContext,
    display,
  };
}

export const projectAttribution = safeAttributionProjection;
export const safeDisplayAttribution = safeAttributionProjection;
