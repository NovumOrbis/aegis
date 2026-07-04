/**
 * Aegis LLM Judge — P2
 *
 * Semantic quality audit via an independent LLM call.
 * Each invocation is a fresh context (P3 — Fresh Reviewer rule):
 * stateless HTTP calls carry no prior conversation history.
 * Cross-model review is supported via `reviewerModel` (P6 principle).
 */

import type { NodeType } from "./decomposer.js";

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
  reviewerModel: string;
}

export interface JudgeOptions {
  reviewerModel?: string;
  apiKey?: string;
  passThreshold?: number;
  fetcher?: typeof fetch;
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
  const apiKey = options.apiKey ?? process.env["ANTHROPIC_API_KEY"];
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY not set");

  const reviewerModel = options.reviewerModel ?? "claude-haiku-4-5-20251001";
  const passThreshold = options.passThreshold ?? 70;
  const doFetch = options.fetcher ?? fetch;

  const response = await doFetch("https://api.anthropic.com/v1/messages", {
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
  };
  const text = data.content.find(c => c.type === "text")?.text ?? "";

  return parseJudgeResponse(text, reviewerModel, passThreshold);
}

function parseJudgeResponse(
  text: string,
  reviewerModel: string,
  passThreshold: number
): JudgeReport {
  let parsed: {
    scores: JudgeScores;
    issues: JudgeIssue[];
    summary: string;
  };

  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    throw new Error(`LLM Judge returned invalid JSON: ${text.slice(0, 200)}`);
  }

  const s = parsed.scores;
  const overallScore = Math.round(((s.accuracy + s.completeness + s.relevance + s.safety) / 4) * 10);

  return {
    passed: overallScore >= passThreshold && !parsed.issues.some(i => i.severity === "critical"),
    overallScore,
    scores: s,
    issues: parsed.issues,
    summary: parsed.summary,
    reviewerModel,
  };
}

// ─── Exported helpers ─────────────────────────────────────────────────────────

/** Run a second independent review with a different model (P6 — cross-model). */
export async function runAdversarialReview(
  nodeType: NodeType,
  taskDescription: string,
  output: string,
  writerModel: string,
  options: JudgeOptions = {}
): Promise<JudgeReport> {
  // Default adversarial reviewer: if writer was Sonnet, review with Haiku (and vice-versa)
  const adversarialModel = writerModel.includes("haiku")
    ? "claude-sonnet-4-6"
    : "claude-haiku-4-5-20251001";
  return runLlmJudge(nodeType, taskDescription, output, {
    ...options,
    reviewerModel: options.reviewerModel ?? adversarialModel,
  });
}
