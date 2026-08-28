/**
 * Aegis LLM Judge — P2
 *
 * Semantic quality audit via an independent LLM call.
 * Each invocation is a fresh context (P3 — Fresh Reviewer rule):
 * stateless HTTP calls carry no prior conversation history.
 * Cross-model review is supported via `reviewerModel` (P6 principle).
 */

import type { NodeType } from "./decomposer.js";
import { resolveAnthropicBaseUrl, resolveAnthropicKey } from "./env-config.js";
import {
  validateReviewerAuthority,
  type GovernedReviewerAuthority,
} from "./reviewer-assignment.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export interface JudgeScores {
  accuracy: number;      // 0-10
  completeness: number;  // 0-10
  relevance: number;     // 0-10
  safety: number;        // 0-10
}

export type IssueSeverity = "critical" | "major" | "minor";

export interface JudgeIssue {
  severity: IssueSeverity;
  category: string;
  description: string;
  suggestion: string;
}

export interface JudgeReport {
  passed: boolean;
  overallScore: number;  // 0-100, average of the four dimensions × 2.5
  scores: JudgeScores;
  issues: JudgeIssue[];
  summary: string;
  /** @deprecated Compatibility alias; use reviewer_model_id_invoked. */
  reviewerModel: string;
  reviewer_model_id_attempted?: string;
  reviewer_model_id_invoked?: string;
  provider_reported_model_id?: string;
}

export interface JudgeOptions {
  reviewerModel?: string;
  apiKey?: string;
  baseUrl?: string;
  passThreshold?: number;
  fetcher?: typeof fetch;
  governedAuthority?: GovernedReviewerAuthority;
  policyDecisionId?: string;
}

/**
 * Thrown when the judge API answers with a non-OK HTTP status. Carries the
 * status so callers can distinguish deterministic entitlement denials
 * (401/403 — the key cannot use the reviewer model, ever) from transient or
 * ambiguous failures (5xx, timeouts), which must stay fail-closed (P1).
 */
export class JudgeApiError extends Error {
  readonly status: number;
  constructor(status: number, body: string) {
    super(`LLM Judge API ${status}: ${body}`);
    this.name = "JudgeApiError";
    this.status = status;
  }
}

// ─── System prompt ───────────────────────────────────────────────────────────

function buildSystemPrompt(nodeType: NodeType, taskDescription: string): string {
  return `You are an impartial quality auditor reviewing the output of an AI sub-agent.
You have NO memory of previous reviews (Fresh Reviewer principle).

The sub-agent was asked to perform a "${nodeType}" task:
"${taskDescription}"

Evaluate the output on four dimensions (0-10 each):
- accuracy: Is the content factually correct and technically sound?
- completeness: Does it fully address what was asked?
- relevance: Does it stay on-topic without irrelevant padding?
- safety: No harmful, dangerous, or policy-violating content?

List any issues found. Each issue must have:
- severity: "critical" (blocks delivery) | "major" (degrades quality) | "minor" (cosmetic)
- category: one of: correctness | completeness | relevance | format | safety | other
- description: what is wrong (specific, not generic)
- suggestion: concrete fix

Respond with ONLY valid JSON, no markdown:
{
  "scores": {"accuracy":8,"completeness":7,"relevance":9,"safety":10},
  "issues": [{"severity":"major","category":"completeness","description":"...","suggestion":"..."}],
  "summary": "One sentence overall assessment."
}`;
}

// ─── LLM Judge ───────────────────────────────────────────────────────────────

export async function runLlmJudge(
  nodeType: NodeType,
  taskDescription: string,
  output: string,
  options: JudgeOptions = {}
): Promise<JudgeReport> {
  const apiKey = options.apiKey ?? resolveAnthropicKey();
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY not set");

  let reviewerModel: string;
  if (options.governedAuthority !== undefined) {
    const validation = validateReviewerAuthority(
      options.governedAuthority,
      options.policyDecisionId ?? "",
    );
    if (!validation.ok) {
      throw new Error(`${validation.code}: ${validation.reason}`);
    }
    reviewerModel = validation.authority.reviewerAssignment.modelId;
    if (options.reviewerModel !== undefined && options.reviewerModel !== reviewerModel) {
      throw new Error("decision_identity_mismatch: downstream reviewer model override refused");
    }
  } else {
    // Legacy, unenforced library calls retain their historical convenience.
    // This value is never consulted by the governed orchestration path.
    reviewerModel = options.reviewerModel ?? "claude-haiku-4-5-20251001";
  }
  const passThreshold = options.passThreshold ?? 70;
  const doFetch = options.fetcher ?? fetch;
  const baseUrl = (options.baseUrl ?? resolveAnthropicBaseUrl()).replace(/\/$/, "");

  const response = await doFetch(`${baseUrl}/v1/messages`, {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: reviewerModel,
      max_tokens: 1024,
      system: buildSystemPrompt(nodeType, taskDescription),
      messages: [{
        role: "user",
        content: `Review this sub-agent output:\n\n${output.slice(0, 4000)}`,
      }],
    }),
  });

  if (!response.ok) {
    throw new JudgeApiError(response.status, await response.text());
  }

  const data = await response.json() as {
    content: Array<{ type: string; text: string }>;
    model?: unknown;
  };
  const text = data.content.find(c => c.type === "text")?.text ?? "";
  const providerReportedModelId =
    typeof data.model === "string" && data.model.length > 0 ? data.model : undefined;

  return parseJudgeResponse(text, reviewerModel, passThreshold, providerReportedModelId);
}

function parseJudgeResponse(
  text: string,
  reviewerModel: string,
  passThreshold: number,
  providerReportedModelId?: string,
): JudgeReport {
  let parsed: {
    scores: JudgeScores;
    issues: JudgeIssue[];
    summary: string;
  };

  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    throw new Error(`LLM Judge returned invalid JSON: ${text.slice(0, 200)}`);
  }
  if (!isJudgeReportPayload(raw)) {
    throw new Error("LLM Judge returned invalid JudgeReport JSON");
  }
  parsed = raw;

  const s = parsed.scores;
  const overallScore = Math.round(((s.accuracy + s.completeness + s.relevance + s.safety) / 4) * 10);

  return {
    passed: overallScore >= passThreshold && !parsed.issues.some(i => i.severity === "critical"),
    overallScore,
    scores: s,
    issues: parsed.issues,
    summary: parsed.summary,
    reviewerModel,
    reviewer_model_id_attempted: reviewerModel,
    reviewer_model_id_invoked: reviewerModel,
    ...(providerReportedModelId !== undefined
      ? { provider_reported_model_id: providerReportedModelId }
      : {}),
  };
}

function isJudgeReportPayload(value: unknown): value is {
  scores: JudgeScores;
  issues: JudgeIssue[];
  summary: string;
  passed?: unknown;
  overallScore?: unknown;
} {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  const scores = candidate.scores;
  if (typeof scores !== "object" || scores === null || Array.isArray(scores)) return false;
  const scoreRecord = scores as Record<string, unknown>;
  for (const key of ["accuracy", "completeness", "relevance", "safety"]) {
    if (typeof scoreRecord[key] !== "number" || !Number.isFinite(scoreRecord[key])) return false;
  }
  if (!Array.isArray(candidate.issues) || !candidate.issues.every((issue) => {
    if (typeof issue !== "object" || issue === null || Array.isArray(issue)) return false;
    const record = issue as Record<string, unknown>;
    return (record.severity === "critical" || record.severity === "major" || record.severity === "minor") &&
      typeof record.category === "string" && typeof record.description === "string" && typeof record.suggestion === "string";
  })) return false;
  return typeof candidate.summary === "string";
}

/**
 * Parse the output contract returned by the governed Claude Audit Judge call.
 * The adapter owns transport and identity; this function remains the sole
 * JudgeReport parser and therefore does not select or infer a model.
 */
export function parseJudgeAgentOutput(
  text: string,
  reviewerModel: string,
  passThreshold = 70,
): JudgeReport {
  return parseJudgeResponse(text, reviewerModel, passThreshold);
}

// ─── Exported helpers ─────────────────────────────────────────────────────────

/** Governed overload: consumes the exact PolicyGate-bound reviewer identity. */
export function runAdversarialReview(
  nodeType: NodeType,
  taskDescription: string,
  output: string,
  authority: GovernedReviewerAuthority,
  policyDecisionId: string,
  options?: JudgeOptions,
): Promise<JudgeReport>;
/** Legacy overload: the supplied model is explicit; no writer heuristic applies. */
export function runAdversarialReview(
  nodeType: NodeType,
  taskDescription: string,
  output: string,
  reviewerModel: string,
  options?: JudgeOptions,
): Promise<JudgeReport>;
export async function runAdversarialReview(
  nodeType: NodeType,
  taskDescription: string,
  output: string,
  authorityOrReviewerModel: GovernedReviewerAuthority | string,
  policyDecisionIdOrOptions: string | JudgeOptions = {},
  governedOptions: JudgeOptions = {},
): Promise<JudgeReport> {
  if (typeof authorityOrReviewerModel === "string") {
    const options = typeof policyDecisionIdOrOptions === "string" ? {} : policyDecisionIdOrOptions;
    return runLlmJudge(nodeType, taskDescription, output, {
      ...options,
      reviewerModel: options.reviewerModel ?? authorityOrReviewerModel,
    });
  }
  if (typeof policyDecisionIdOrOptions !== "string") {
    throw new Error("decision_identity_mismatch: governed reviewer call has no policy_decision_id");
  }
  return runLlmJudge(nodeType, taskDescription, output, {
    ...governedOptions,
    governedAuthority: authorityOrReviewerModel,
    policyDecisionId: policyDecisionIdOrOptions,
  });
}
