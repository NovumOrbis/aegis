/**
 * Aegis Spec Refinement — the opus Spec Agent (v4.3, design §4.1 primitive 3).
 *
 * The agent is a **stateless function of the transcript**: each round it is
 * re-spawned with (goal, transcript-so-far) and returns either the next batch of
 * clarifying questions or a complete RefinedSpec. It holds no state between
 * rounds — the transcript file does (spec-state.ts). It NEVER guesses answers
 * for the user and NEVER auto-confirms; only an explicit user confirm advances
 * the gate (S5/13).
 *
 * Like decomposer.ts, the network call is an injectable seam so the unit tests
 * stay pure: pass `runner` to bypass the API entirely (preferred in tests), or
 * `fetcher` to stub the HTTP layer. The default path talks to the Anthropic API
 * with an opus model (S2 — reasoning belongs in a strong model, not the skill).
 */

import { emptySpec, type RefinedSpec, type SpecState, type TranscriptEntry } from "./spec-state.js";
import { resolveAnthropicKey, resolveAnthropicBaseUrl } from "./env-config.js";

// ─── System prompt (design §4.1 / task) ────────────────────────────────────

export const SPEC_AGENT_SYSTEM = `You are the Spec Refinement Agent. Your job is to have a Socratic dialogue with the user to refine their goal into a complete, unambiguous spec.

Given the goal and conversation history, either:
1. Ask 2-3 clarifying questions about scope, constraints, acceptance criteria, or edge cases
2. If you have enough info (or round >= 5), output a complete RefinedSpec

Output JSON:
{
  "phase": "asking" | "converged",
  "questions": [...],
  "spec": { if phase=converged, the full RefinedSpec }
}

Never guess. Always ask the user.`;

// ─── Options / result ──────────────────────────────────────────────────────

export interface SpecAgentRunInput {
  goal: string;
  transcript: TranscriptEntry[];
  round: number;            // the round being produced (1-based)
  maxRounds: number;
  system: string;
}

export interface SpecAgentOptions {
  maxRounds?: number;       // default from specState; falls back to 5
  model?: string;           // default opus
  apiKey?: string;
  baseUrl?: string;
  fetcher?: typeof fetch;
  /**
   * Test seam: bypass the API and return the raw model JSON string for a round.
   * When provided, no network call is made.
   */
  runner?: (input: SpecAgentRunInput) => Promise<string>;
}

export interface SpecAgentResult {
  questions: string[];
  updatedSpec?: RefinedSpec;
  phase: "asking" | "converged";
}

const DEFAULT_MODEL = "claude-opus-4-8";

// ─── Raw model-output shape ────────────────────────────────────────────────

interface RawAgentOutput {
  phase?: string;
  questions?: unknown;
  spec?: Partial<RefinedSpec>;
}

/**
 * Models sometimes wrap their JSON response in a markdown code fence (```json
 * ... ``` or plain ``` ... ```) despite being told to respond with ONLY JSON.
 * Strip it before parsing so a fence doesn't crash spec refinement.
 */
function stripMarkdownFences(raw: string): string {
  return raw
    .trim()
    .replace(/^```(?:json)?\n?/, "")
    .replace(/\n?```$/, "")
    .trim();
}

function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string");
}

/** Coerce a partial model spec into a complete RefinedSpec (never confirmed). */
function coerceSpec(
  raw: Partial<RefinedSpec> | undefined,
  goal: string,
  executionId: string,
  round: number
): RefinedSpec {
  const base = emptySpec(goal, executionId);
  const scope = raw?.scope ?? {};
  const spec: RefinedSpec = {
    ...base,
    refinedGoal: typeof raw?.refinedGoal === "string" && raw.refinedGoal ? raw.refinedGoal : goal,
    scope: {
      included: asStringArray((scope as RefinedSpec["scope"]).included),
      excluded: asStringArray((scope as RefinedSpec["scope"]).excluded),
    },
    acceptanceCriteria: asStringArray(raw?.acceptanceCriteria),
    constraints: asStringArray(raw?.constraints),
    edgeCases: asStringArray(raw?.edgeCases),
    assumptions: asStringArray(raw?.assumptions),
    openQuestions: asStringArray(raw?.openQuestions),
    confirmed: false,                       // P1/S13: the agent NEVER auto-confirms
    refinementRounds: round,
    executionId,
  };
  if (raw?.criteriaComplexity && typeof raw.criteriaComplexity === "object") {
    spec.criteriaComplexity = raw.criteriaComplexity;
  }
  return spec;
}

// ─── Default network runner (mirrors decomposer.ts) ─────────────────────────

async function defaultRunner(input: SpecAgentRunInput, options: SpecAgentOptions): Promise<string> {
  const apiKey = options.apiKey ?? resolveAnthropicKey();
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY not set");
  const doFetch = options.fetcher ?? fetch;
  const model = options.model ?? DEFAULT_MODEL;
  const baseUrl = options.baseUrl ?? resolveAnthropicBaseUrl();

  const history = input.transcript
    .map((t) => `${t.role === "user" ? "USER" : "SPEC_AGENT"}: ${t.content}`)
    .join("\n");
  const userContent =
    `Goal: ${input.goal}\nRound: ${input.round} of ${input.maxRounds}\n\n` +
    `Conversation so far:\n${history || "(none yet)"}\n\n` +
    `Respond with ONLY the JSON object described in your instructions.`;

  const response = await doFetch(`${baseUrl}/v1/messages`, {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model,
      max_tokens: 2048,
      system: input.system,
      messages: [{ role: "user", content: userContent }],
    }),
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Anthropic API ${response.status}: ${body}`);
  }
  const data = (await response.json()) as { content: Array<{ type: string; text: string }> };
  return data.content.find((c) => c.type === "text")?.text ?? "";
}

// ─── refineSpec ─────────────────────────────────────────────────────────────

/**
 * Run one refinement round. Returns the next questions (phase "asking") or a
 * complete RefinedSpec (phase "converged"). Convergence is *forced* when the
 * round reaches the cap, even if the model would keep asking: on cap it emits a
 * best-effort spec with any remaining items folded into `openQuestions`/
 * `assumptions` (S5/S8) — the user still must confirm.
 */
export async function refineSpec(
  goal: string,
  transcript: TranscriptEntry[],
  specState: SpecState,
  options: SpecAgentOptions = {}
): Promise<SpecAgentResult> {
  const maxRounds = options.maxRounds ?? specState.maxRounds ?? 5;
  const round = (specState.spec?.refinementRounds ?? 0) + 1;
  const executionId = specState.executionId;

  const runInput: SpecAgentRunInput = { goal, transcript, round, maxRounds, system: SPEC_AGENT_SYSTEM };
  const rawText = options.runner
    ? await options.runner(runInput)
    : await defaultRunner(runInput, options);

  let raw: RawAgentOutput;
  try {
    raw = JSON.parse(stripMarkdownFences(rawText)) as RawAgentOutput;
  } catch {
    throw new Error(`Spec Agent returned non-JSON output: ${rawText.slice(0, 200)}`);
  }

  const forced = round >= maxRounds;
  const modelConverged = raw.phase === "converged";
  const questions = asStringArray(raw.questions);

  // Converge if the model says so OR the round cap forces it.
  if (modelConverged || forced) {
    const spec = coerceSpec(raw.spec, goal, executionId, round);
    // On a forced cap with unanswered questions, fold them into openQuestions so
    // the user sees exactly what remained unresolved (S5).
    if (forced && !modelConverged && questions.length > 0) {
      spec.openQuestions = [...new Set([...spec.openQuestions, ...questions])];
      if (spec.assumptions.length === 0 && spec.refinedGoal === goal) {
        spec.assumptions = ["Spec generated at round cap; open questions remain unanswered."];
      }
      spec.autoAssumed = true;
    }
    return { questions: [], updatedSpec: spec, phase: "converged" };
  }

  // Still asking: never attach a spec (no guessing, design §13).
  return { questions, phase: "asking" };
}

/**
 * Non-interactive / CI path (S8): produce an assumptions-only spec with no
 * dialogue, tagged `autoAssumed`, `confirmed: false`. Execution may proceed on
 * this without ever opening a prompt — spec refinement never deadlocks CI.
 */
export function autoAssumedSpec(goal: string, executionId: string): RefinedSpec {
  const spec = emptySpec(goal, executionId);
  spec.refinedGoal = goal;
  spec.assumptions = ["Produced non-interactively; no clarifying dialogue occurred."];
  spec.autoAssumed = true;
  spec.refinementRounds = 0;
  return spec;
}
