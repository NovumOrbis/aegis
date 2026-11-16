/**
 * Canonical structured-output contract for the governed Plan Agent.
 *
 * This module intentionally has no transport or orchestration dependencies.
 * The same immutable value is bound into the Plan invocation, supplied to the
 * Claude CLI, and inspected by tests so the live and deterministic paths
 * cannot silently acquire different planner contracts.
 */

import {
  GOVERNED_NODE_TYPES,
  PLANNER_CAPABILITIES,
} from "./node-capability-authority.js";
import {
  ARTIFACT_PLAN_VERSION,
  MAX_ARTIFACT_PATH_BYTES,
  MAX_DECLARED_ARTIFACTS,
} from "./artifact-scope.js";

export { PLANNER_CAPABILITIES };

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return value;
}

/** The planner node vocabulary is the canonical worker vocabulary. */
export const PLAN_NODE_TYPES = GOVERNED_NODE_TYPES;

export const PLAN_RISK_LEVELS = deepFreeze(["L1", "L2", "L3", "L4"] as const);
export const PLAN_MODEL_TIERS = deepFreeze(["opus", "sonnet", "haiku"] as const);

/**
 * The plan wire contract changed materially when required_capabilities became
 * mandatory (v2) and again when implement nodes began declaring the exact
 * artifact scope their review is bound to (v3, PA-8). `planVersion` is the
 * explicit planner-format discriminator; it is not GraphMetadata.version.
 */
export const PLAN_AGENT_CONTRACT_ID = "aegis.plan-dag-json@v3" as const;
export const PLAN_AGENT_SYSTEM_PROMPT_ID = "aegis.plan-agent-dag@v3" as const;
/** Planner format emitted by the governed Plan Agent. */
export const PLAN_AGENT_PLAN_VERSION = ARTIFACT_PLAN_VERSION;

export const PLAN_AGENT_SYSTEM = `You are a task decomposition engine. Given a goal, output the planner object defined by the supplied Aegis JSON Schema.

Rules:
- The top-level Plan goal is an identity field. Copy it EXACTLY from the canonical input goal, byte-for-byte/string-for-string as represented by the runtime. You may decompose the task and rewrite node names and descriptions, but you MUST NOT summarize, paraphrase, shorten, expand, normalize, or otherwise rewrite the top-level goal. The output must satisfy output.goal === input.goal.
- The top-level planVersion MUST be exactly 3.
- Between 2 and 12 nodes
- Each node: id (n1, n2...), name (short), description (what it does), type (research|implement|review|test|deliver), depends_on (array of node IDs), risk_level (L1-L4), estimated_tokens (integer), required_capabilities (array)
- Every implement node MUST declare artifacts: the exact repository-relative files (1 to ${MAX_DECLARED_ARTIFACTS}) it creates or modifies. Independent review of that node reviews exactly the bytes of these files as captured when the node completes, and nothing else. Use POSIX paths relative to the repository root (for example src/app.ts): no leading "/", no drive letter, no backslash, no "." or ".." component, no empty component, no trailing "/", no duplicates, sorted in ascending code-unit order. Declare text files only, and name every declared path in that node's description so the worker knows which files its review covers. Non-implement nodes must not declare artifacts.
- required_capabilities are requirements, never permissions. Use only: fileRead, fileWrite, shell, network, gitOps, provider, harness, delegatedAgent. Do not use prose keywords as a substitute.
- Public Alpha has no generic shell capability for any Claude worker role. Do not declare shell for a worker node; a shell requirement is infeasible under the authoritative envelope.
- research is read-only with network access; review is read-only with network access; neither may require fileWrite, shell, gitOps, provider, or delegatedAgent
- implement is the write-capable code/test-authoring node; fileWrite belongs there. It may read and author files, but it must not execute arbitrary shell.
- test is read-only verification only and must not author or update files. It must not run node --test, npm test, or any shell command; project test execution belongs to the external acceptance/CI harness after Aegis terminal success.
- deliver is a read-only reporting/inspection worker. It must not require fileWrite, gitOps, shell, or test execution; future packaging and Git delivery are separate external capabilities.
- provider and harness are requirements only when the resolved decision exposes the corresponding provider/harness; the current Claude worker harness is resolved by PolicyGate, while an anthropic-native provider is not a separate provider grant.
- delegatedAgent is never available to a worker node. Do not declare it as a way to obtain another role or tool.
- Keep shell in the required_capabilities vocabulary for machine-readable rejection of infeasible plans, but never use it for a Public Alpha worker node. Never encode a command in harness_hint. harness_hint is an advisory harness identifier only and never grants a runner or any capability.
- When present, model_hint MUST be exactly one of opus, sonnet, or haiku. Do not emit provider-specific or exact model identifiers.
- A requirement that exceeds the node type or resolved PolicyGate envelope makes the plan invalid; never solve it by granting or escalating a capability.
- When the goal contains explicit acceptance or rejection semantics, any node that implements or tests those semantics must preserve the expected outcomes in its own description. State what is accepted or rejected and the required result or error; do not merely enumerate input examples or rely on unstated parent-goal context.
- Optional advisory fields may include model_hint, harness_hint, and model_rationale as non-empty strings; these are suggestions only and never grant execution authority
- No cycles in depends_on
- All depends_on references must be valid node IDs in this plan
- Prefer parallel nodes where possible (depends_on: [])
- Two implement nodes may declare the same file only when one depends on the other, directly or through other nodes. A plan in which two implement nodes with no dependency order declare the same file is rejected; order them with depends_on or give each its own files
- risk_level: L1=trivial/single-file, L2=low/<5 files reversible, L3=medium/multi-module, L4=high/deploy/secrets

Return only the JSON object accepted by the supplied schema. Do not return Markdown, code fences, explanatory prose, or implementation text outside that object.`;

/**
 * Structural constraints enforceable by Claude's JSON-schema transport.
 * Cross-node references, duplicate IDs, cycles, and root existence remain
 * deliberately owned by Aegis's existing validateDAG semantic validator.
 */
export const PLAN_AGENT_JSON_SCHEMA = deepFreeze({
  type: "object",
  additionalProperties: false,
  required: ["planVersion", "goal", "risk_level", "nodes"],
  properties: {
    planVersion: {
      type: "integer",
      enum: [ARTIFACT_PLAN_VERSION],
    },
    goal: {
      type: "string",
      minLength: 1,
    },
    risk_level: {
      type: "string",
      enum: PLAN_RISK_LEVELS,
    },
    nodes: {
      type: "array",
      minItems: 2,
      maxItems: 12,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "id",
          "name",
          "description",
          "type",
          "depends_on",
          "risk_level",
          "estimated_tokens",
          "required_capabilities",
        ],
        properties: {
          id: {
            type: "string",
            pattern: "^[a-zA-Z0-9_-]{1,32}$",
          },
          name: {
            type: "string",
            minLength: 1,
          },
          description: {
            type: "string",
            minLength: 1,
          },
          type: {
            type: "string",
            enum: PLAN_NODE_TYPES,
          },
          depends_on: {
            type: "array",
            items: { type: "string" },
          },
          risk_level: {
            type: "string",
            enum: PLAN_RISK_LEVELS,
          },
          estimated_tokens: {
            type: "integer",
          },
          required_capabilities: {
            type: "array",
            maxItems: PLANNER_CAPABILITIES.length,
            uniqueItems: true,
            items: {
              type: "string",
              enum: PLANNER_CAPABILITIES,
            },
          },
          model_hint: {
            type: "string",
            minLength: 1,
            enum: PLAN_MODEL_TIERS,
          },
          harness_hint: {
            type: "string",
            minLength: 1,
          },
          model_rationale: {
            type: "string",
            minLength: 1,
          },
          artifacts: {
            type: "array",
            minItems: 1,
            maxItems: MAX_DECLARED_ARTIFACTS,
            uniqueItems: true,
            items: {
              type: "string",
              minLength: 1,
              maxLength: MAX_ARTIFACT_PATH_BYTES,
            },
          },
        },
      },
    },
  },
} as const);

/** Anthropic Messages API structured-output configuration for compatibility callers. */
export const PLAN_AGENT_API_OUTPUT_CONFIG = deepFreeze({
  format: {
    type: "json_schema" as const,
    schema: PLAN_AGENT_JSON_SCHEMA,
  },
} as const);

export const PLAN_AGENT_ROLE_CONTRACT = deepFreeze({
  kind: "structured_role_contract" as const,
  version: "aegis.structured-role-contract@v1" as const,
  ownership: "role_owned" as const,
  immutability: "call_immutable" as const,
  binding: "invocation_input_digest" as const,
  role: "plan_agent" as const,
  // v3 is explicit because planVersion and implement-node artifacts are
  // mandatory on the wire. The surrounding structured-role wrapper remains
  // @v1; only plan semantics changed.
  contract_id: PLAN_AGENT_CONTRACT_ID,
  instructions: PLAN_AGENT_SYSTEM,
  json_schema: PLAN_AGENT_JSON_SCHEMA,
});

export type PlanAgentRoleContract = typeof PLAN_AGENT_ROLE_CONTRACT;

export interface PlanAgentStructureValidation {
  valid: boolean;
  errors: string[];
}

type SchemaObject = Readonly<Record<string, unknown>>;

const hasOwn = (value: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

function isSchemaObject(value: unknown): value is SchemaObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function schemaPath(path: string, key: string): string {
  return path === "$" ? `$.${key}` : `${path}.${key}`;
}

function validateAgainstPlanSchema(
  value: unknown,
  schema: SchemaObject,
  path: string,
  errors: string[],
): void {
  const type = schema.type;
  if (type === "object") {
    if (!isSchemaObject(value)) {
      errors.push(`${path} must be an object`);
      return;
    }
    const properties = isSchemaObject(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required)
      ? schema.required.filter((key): key is string => typeof key === "string")
      : [];
    for (const key of required) {
      if (!hasOwn(value, key)) errors.push(`${schemaPath(path, key)} is required`);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value).sort()) {
        if (!hasOwn(properties, key)) errors.push(`${schemaPath(path, key)} is not allowed`);
      }
    }
    for (const key of Object.keys(properties).sort()) {
      if (hasOwn(value, key) && isSchemaObject(properties[key])) {
        validateAgainstPlanSchema(value[key], properties[key], schemaPath(path, key), errors);
      }
    }
  } else if (type === "array") {
    if (!Array.isArray(value)) {
      errors.push(`${path} must be an array`);
      return;
    }
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(`${path} must contain at least ${schema.minItems} items`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push(`${path} must contain at most ${schema.maxItems} items`);
    }
    if (schema.uniqueItems === true) {
      const seen = new Set<unknown>();
      value.forEach((item, index) => {
        if (seen.has(item)) errors.push(`${path} must not contain duplicate items (duplicate at index ${index})`);
        seen.add(item);
      });
    }
    if (isSchemaObject(schema.items)) {
      value.forEach((item, index) => validateAgainstPlanSchema(item, schema.items as SchemaObject, `${path}[${index}]`, errors));
    }
  } else if (type === "string") {
    if (typeof value !== "string") {
      errors.push(`${path} must be a string`);
      return;
    }
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errors.push(`${path} must not be empty`);
    }
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${path} has an invalid format`);
    }
  } else if (type === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value)) {
      errors.push(`${path} must be an integer`);
      return;
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((candidate) => candidate === value)) {
    errors.push(`${path} has an unsupported value`);
  }
}

/** Validate the planner wire shape using the exported canonical schema. */
export function validatePlanAgentStructure(value: unknown): PlanAgentStructureValidation {
  const errors: string[] = [];
  validateAgainstPlanSchema(value, PLAN_AGENT_JSON_SCHEMA, "$", errors);
  return { valid: errors.length === 0, errors };
}
