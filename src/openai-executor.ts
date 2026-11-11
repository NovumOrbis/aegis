/**
 * Aegis OpenAI-compatible Executor — v4.7 (design: private multi-provider design document §6/§7)
 *
 * One HTTP executor shared by every provider that speaks the OpenAI
 * `/v1/chat/completions` schema (openai, deepseek, ollama, custom). Satisfies
 * the same `AgentExecutor` signature as `makeClaudeCliExecutor` — the bridge
 * never needs to know which wire protocol actually ran a node.
 */

import type { AgentExecutor, ExecutorResult } from "./subagent-bridge.js";

// ─── Types ────────────────────────────────────────────────────────────────────

interface ChatCompletionChunk {
  choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export interface OpenAICompatExecutorOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  /** Max 429 retries before giving up. Default 3. */
  maxRetries?: number;
  /** Test seam: inject a stub fetch instead of the global one. */
  fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 2 * 60 * 1000;
const DEFAULT_MAX_RETRIES = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Exponential backoff with jitter; honors Retry-After (seconds) when present. */
function backoffDelayMs(attempt: number, retryAfterHeader: string | null): number {
  if (retryAfterHeader) {
    const seconds = Number(retryAfterHeader);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  }
  const base = 500 * 2 ** attempt;
  const jitter = Math.random() * 250;
  return base + jitter;
}

/** Parse one SSE "data: ..." line into a chunk, or null when it's not a content line. */
function parseSseLine(line: string): ChatCompletionChunk | null | "done" {
  const trimmed = line.trim();
  if (!trimmed.startsWith("data:")) return null;
  const payload = trimmed.slice("data:".length).trim();
  if (payload === "[DONE]") return "done";
  try {
    return JSON.parse(payload) as ChatCompletionChunk;
  } catch {
    // Malformed chunk — skip it rather than fail the whole stream.
    return null;
  }
}

/** Consume an SSE response body, accumulating content and the last-seen usage. */
async function consumeStream(
  body: ReadableStream<Uint8Array>
): Promise<{ output: string; inputTokens?: number | undefined; outputTokens?: number | undefined }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let output = "";
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split("\n\n");
    buffer = parts.pop() ?? "";
    for (const part of parts) {
      for (const line of part.split("\n")) {
        const parsed = parseSseLine(line);
        if (parsed === null || parsed === "done") continue;
        const delta = parsed.choices?.[0]?.delta?.content;
        if (delta) output += delta;
        if (parsed.usage) {
          inputTokens = parsed.usage.prompt_tokens ?? inputTokens;
          outputTokens = parsed.usage.completion_tokens ?? outputTokens;
        }
      }
    }
  }
  // Flush any trailing partial line left in the buffer.
  for (const line of buffer.split("\n")) {
    const parsed = parseSseLine(line);
    if (parsed === null || parsed === "done") continue;
    const delta = parsed.choices?.[0]?.delta?.content;
    if (delta) output += delta;
    if (parsed.usage) {
      inputTokens = parsed.usage.prompt_tokens ?? inputTokens;
      outputTokens = parsed.usage.completion_tokens ?? outputTokens;
    }
  }

  return { output, inputTokens, outputTokens };
}

/**
 * Build an OpenAI-compatible chat-completions executor. Streams the response,
 * accumulates it into a single string, and returns the identical
 * `ExecutorResult` shape every other executor returns — so a provider that
 * doesn't report usage degrades gracefully to the bridge's character-count
 * estimator, exactly like a non-JSON `claude` output does today.
 */
export async function makeOpenAICompatExecutor(
  opts: OpenAICompatExecutorOptions
): Promise<AgentExecutor> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
  const doFetch = opts.fetchImpl ?? fetch;

  return async (prompt: string, _allowedTools: string[], model: string): Promise<ExecutorResult> => {
    const url = `${opts.baseUrl}/v1/chat/completions`;
    // F-5: require a concrete model BEFORE fetch so no network call happens under an absent identity.
    if (!model) throw new Error("decision_incomplete: no concrete model supplied to executor");
    // The call-time model takes precedence over the factory default (opts.model).
    const usedModel = model;

    let attempt = 0;
    for (;;) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let res: Response;
      try {
        res = await doFetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
          },
          body: JSON.stringify({
            model: usedModel,
            messages: [{ role: "user", content: prompt }],
            stream: true,
          }),
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        if (err instanceof Error && err.name === "AbortError") {
          throw new Error(`openai-compat executor: request to ${url} timed out after ${timeoutMs}ms`);
        }
        throw new Error(`openai-compat executor: request to ${url} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      clearTimeout(timer);

      if (res.status === 429) {
        if (attempt >= maxRetries) {
          throw new Error(`openai-compat executor: rate limited by ${url} after ${maxRetries} retries (provider_rate_limited)`);
        }
        const delay = backoffDelayMs(attempt, res.headers.get("retry-after"));
        attempt += 1;
        await sleep(delay);
        continue;
      }

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`openai-compat executor: ${url} returned HTTP ${res.status}${text ? `: ${text}` : ""}`);
      }

      if (!res.body) {
        throw new Error(`openai-compat executor: ${url} returned no response body`);
      }

      const { output, inputTokens, outputTokens } = await consumeStream(res.body);
      return { output, inputTokens, outputTokens, model: usedModel };
    }
  };
}
