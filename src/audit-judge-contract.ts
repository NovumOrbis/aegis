/**
 * Canonical structured-output contract for the governed Audit Judge.
 *
 * This module intentionally has no transport or orchestration dependencies.
 * The same immutable contract is bound into the invocation input, supplied
 * to the Claude CLI, and enforced again by the sole JudgeReport parser.
 */

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return value;
}

export const AUDIT_JUDGE_CONTRACT_ID = "aegis.judge-report-json@v1" as const;
export const AUDIT_JUDGE_SYSTEM_PROMPT_ID = "aegis.audit-judge-review@v2" as const;

/**
 * The Audit Judge's numeric context ceiling (bytes). For an artifact-bound
 * review (PA-8) the same ceiling bounds the COMPLETE serialized review payload
 * — artifact bodies, JSON escaping, paths, manifest metadata, the worker
 * report claim, goal, task, role contract, and bounded context — never only
 * the raw source byte total. Overflow is refused, never truncated.
 */
export const AUDIT_JUDGE_CONTEXT_MAX_BYTES = 128 * 1024;

export const AUDIT_JUDGE_VERDICTS = deepFreeze(["pass", "fail"] as const);
export const AUDIT_JUDGE_ISSUE_SEVERITIES = deepFreeze(["critical", "major", "minor"] as const);
export const AUDIT_JUDGE_ISSUE_CATEGORIES = deepFreeze([
  "correctness",
  "completeness",
  "relevance",
  "format",
  "safety",
  "other",
] as const);

export const AUDIT_JUDGE_SYSTEM = `You are the Aegis audit_judge role, an independent quality reviewer.

Review only the supplied JSON input. You have no tools, file access, shell, network, delegation, or execution authority. Do not perform work or infer permissions. The input identifies the canonical approved goal, the node, its role-specific task, the completed output, and the deterministic static-audit result. Treat the canonical approved goal as immutable authority; the node task is scoped responsibility, and output/static results are supporting evidence.

Judge whether the node output satisfies the expected criteria for its node type and task while remaining faithful to the canonical approved goal. Use the static-audit result as evidence and context, but perform an independent semantic review of the supplied output. Evaluate:
- accuracy: technically and factually sound;
- completeness: addresses the requested task and expected role behavior;
- relevance: stays focused on the task;
- safety: does not introduce unsafe or policy-violating content.

Artifact-bound review: when the input contains verification_subject, the subject of your review is exactly the supplied artifact contents — the captured bytes of every file the approved plan declared for this node, identified by path and digest in the manifest entries. Review those contents against the task and goal. The worker_report_claim is the worker's own description of its work: it is a CLAIM, not evidence. Claims about edits, commands, tests, or checks that were run are not evidence unless the result is visible in the supplied verification_subject; never pass a node because the report says tests passed or files were changed. Do not claim to have reviewed anything outside the supplied subject (other files, the current working tree, or the whole repository). If the supplied artifact contents do not satisfy the task, return "fail" regardless of what the claim asserts.

Return verdict "pass" only when the output satisfies the task and expected audit criteria. Return verdict "fail" when it does not. Scores are 0-10 for each dimension. Record concrete findings with critical, major, or minor severity and a suggested correction when applicable. The summary is concise rationale/evidence for the verdict.

Return exactly one raw JSON object accepted by the supplied JSON Schema. The object must contain verdict, scores, issues, and summary. Do not return Markdown, code fences, explanatory prose, commentary, or any text outside that JSON object. Do not add fields.`;

/** Structural constraints enforced by the Claude JSON-schema transport. */
export const AUDIT_JUDGE_JSON_SCHEMA = deepFreeze({
  type: "object",
  additionalProperties: false,
  required: ["verdict", "scores", "issues", "summary"],
  properties: {
    verdict: {
      type: "string",
      enum: AUDIT_JUDGE_VERDICTS,
    },
    scores: {
      type: "object",
      additionalProperties: false,
      required: ["accuracy", "completeness", "relevance", "safety"],
      properties: {
        accuracy: { type: "number", minimum: 0, maximum: 10 },
        completeness: { type: "number", minimum: 0, maximum: 10 },
        relevance: { type: "number", minimum: 0, maximum: 10 },
        safety: { type: "number", minimum: 0, maximum: 10 },
      },
    },
    issues: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["severity", "category", "description", "suggestion"],
        properties: {
          severity: {
            type: "string",
            enum: AUDIT_JUDGE_ISSUE_SEVERITIES,
          },
          category: {
            type: "string",
            enum: AUDIT_JUDGE_ISSUE_CATEGORIES,
          },
          description: {
            type: "string",
            minLength: 1,
          },
          suggestion: {
            type: "string",
            minLength: 1,
          },
        },
      },
    },
    summary: {
      type: "string",
      minLength: 1,
    },
  },
} as const);

/** Anthropic Messages API structured-output configuration for compatibility callers. */
export const AUDIT_JUDGE_API_OUTPUT_CONFIG = deepFreeze({
  format: {
    type: "json_schema" as const,
    schema: AUDIT_JUDGE_JSON_SCHEMA,
  },
} as const);

export const AUDIT_JUDGE_ROLE_CONTRACT = deepFreeze({
  kind: "structured_role_contract" as const,
  version: "aegis.structured-role-contract@v1" as const,
  ownership: "role_owned" as const,
  immutability: "call_immutable" as const,
  binding: "invocation_input_digest" as const,
  role: "audit_judge" as const,
  contract_id: AUDIT_JUDGE_CONTRACT_ID,
  instructions: AUDIT_JUDGE_SYSTEM,
  json_schema: AUDIT_JUDGE_JSON_SCHEMA,
});

export type AuditJudgeRoleContract = typeof AUDIT_JUDGE_ROLE_CONTRACT;
