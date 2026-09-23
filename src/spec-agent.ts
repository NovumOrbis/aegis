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
2. If you have enough info, output a complete RefinedSpec. The runtime limits calls; never pretend unresolved questions are answered.

Output JSON:
{
  "phase": "asking" | "converged",
  "questions": [...],
  "spec": { if phase=converged, the full RefinedSpec }
}

Never guess. Always ask the user.`;

/** The id a sealed spec_round invocation uses to name SPEC_AGENT_SYSTEM. */
export const SPEC_AGENT_SYSTEM_PROMPT_ID = "aegis.spec-agent-socratic@v1" as const;

const STRING_LIST = { type: "array", items: { type: "string" } } as const;

/**
 * Structured-output schema for one Spec Agent round (`aegis.spec-agent-json@v1`),
 * handed to the Claude CLI as `--json-schema` so a round is always the JSON
 * shape `refineSpec` parses: questions are plain strings, never objects.
 */
export const SPEC_AGENT_OUTPUT_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["phase", "questions"],
  properties: {
    phase: { type: "string", enum: ["asking", "converged"] },
    questions: { type: "array", maxItems: 5, items: { type: "string", minLength: 1 } },
    spec: {
      type: "object",
      additionalProperties: false,
      properties: {
        refinedGoal: { type: "string" },
        scope: {
          type: "object",
          additionalProperties: false,
          properties: { included: STRING_LIST, excluded: STRING_LIST },
        },
        acceptanceCriteria: STRING_LIST,
        constraints: STRING_LIST,
        edgeCases: STRING_LIST,
        assumptions: STRING_LIST,
        openQuestions: STRING_LIST,
      },
    },
  },
});

// ─── Options / result ──────────────────────────────────────────────────────

export interface SpecAgentRunInput {
  goal: string;
  transcript: TranscriptEntry[];
  round: number;            // the round being produced (1-based)
  maxRounds: number;
  system: string;
}

export interface SpecAgentOptions {
  /** Runtime supplies the audit-derived 1-based invocation number. */
  round?: number;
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
 * Parse one permitted refinement call. The runtime admits calls against trusted
 * audit history before invoking the model. Budget exhaustion never fabricates
 * a spec or convergence; unresolved questions remain unresolved.
 */
export async function refineSpec(
  goal: string,
  transcript: TranscriptEntry[],
  specState: SpecState,
  options: SpecAgentOptions = {}
): Promise<SpecAgentResult> {
  const maxRounds = options.maxRounds ?? specState.maxRounds ?? 5;
  const round = options.round ?? (specState.spec?.refinementRounds ?? 0) + 1;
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

  const questions = asStringArray(raw.questions).filter((q) => q.trim() !== "");
  if (raw.phase === "converged") {
    return { questions: [], updatedSpec: coerceSpec(raw.spec, goal, executionId, round), phase: "converged" };
  }
  if (raw.phase !== "asking") throw new Error("Spec Agent returned an invalid phase");

  // Still asking: never attach a spec (no guessing, design §13). A round that
  // asks nothing answerable is a contract violation, not a pending question.
  if (questions.length === 0) {
    throw new Error("Spec Agent asked no answerable questions (questions must be non-empty strings)");
  }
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
