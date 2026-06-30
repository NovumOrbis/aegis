/**
 * Aegis Claude API Direct Executor — v5.0
 *
 * HTTP executor that calls the Anthropic Messages API directly, without
 * requiring the `claude` CLI. Satisfies the same `AgentExecutor` signature
 * as `makeClaudeCliExecutor` — the bridge never needs to know whether the
 * node ran via CLI or HTTP.
 *
 * Useful in environments where:
 * - The claude CLI is not available on PATH
 * - Running as a service/container that can't spawn processes
 * - ANTHROPIC_API_KEY is the only available credential
 */

import type { AgentExecutor, ExecutorResult } from "./subagent-bridge.js";
import { resolveAnthropicKey, resolveAnthropicBaseUrl } from "./env-config.js";

export interface ClaudeApiExecutorOptions {
  model: string;
  apiKey?: string;              // default: process.env.ANTHROPIC_API_KEY
  baseUrl?: string;             // default: https://api.anthropic.com
  timeoutMs?: number;           // default: 300_000 (5 min)
  maxRetries?: number;          // default: 3
  /** Test seam: inject a stub fetch instead of the global one. */
  fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;  // 5 minutes
const DEFAULT_MAX_RETRIES = 3;
const ANTHROPIC_API_VERSION = "2023-06-01";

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

/**
 * Build a Claude API direct executor. Calls the Anthropic Messages API
 * without spawning the claude CLI, and returns the identical `ExecutorResult`
 * shape every other executor returns — so it integrates seamlessly with the
 * bridge's token tracking and error handling.
 */
export async function makeClaudeApiExecutor(
  opts: ClaudeApiExecutorOptions
): Promise<AgentExecutor> {
  const apiKey = opts.apiKey ?? resolveAnthropicKey();
  if (!apiKey) {
    throw new Error("claude-api executor: ANTHROPIC_API_KEY not set and no apiKey provided");
  }

  const baseUrl = opts.baseUrl ?? resolveAnthropicBaseUrl();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
  const doFetch = opts.fetchImpl ?? fetch;

  return async (prompt: string, _allowedTools: string[], model: string): Promise<ExecutorResult> => {
    const url = `${baseUrl}/v1/messages`;
    const usedModel = model || opts.model;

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
            "x-api-key": apiKey,
            "anthropic-version": ANTHROPIC_API_VERSION,
          },
          body: JSON.stringify({
            model: usedModel,
            max_tokens: 8192,
            messages: [{ role: "user", content: prompt }],
          }),
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        if (err instanceof Error && err.name === "AbortError") {
          throw new Error(`claude-api executor: request to ${url} timed out after ${timeoutMs}ms`);
        }
        throw new Error(
          `claude-api executor: request to ${url} failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      clearTimeout(timer);

      // Handle rate limiting with exponential backoff
      if (res.status === 429) {
        if (attempt >= maxRetries) {
          throw new Error(
            `claude-api executor: rate limited by ${url} after ${maxRetries} retries (rate_limit_exceeded)`
          );
        }
        const delay = backoffDelayMs(attempt, res.headers.get("retry-after"));
        attempt += 1;
        await sleep(delay);
        continue;
      }

      // Handle authentication errors clearly
      if (res.status === 401) {
        throw new Error("claude-api executor: Invalid ANTHROPIC_API_KEY (authentication failed)");
      }

      // Handle service unavailability with retry
      if (res.status === 529 || res.status === 503) {
        if (attempt >= maxRetries) {
          throw new Error(
            `claude-api executor: Claude API unavailable (${res.status}) after ${maxRetries} retries`
          );
        }
        const delay = backoffDelayMs(attempt, res.headers.get("retry-after"));
        attempt += 1;
        await sleep(delay);
        continue;
      }

      // Handle other HTTP errors
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`claude-api executor: ${url} returned HTTP ${res.status}${text ? `: ${text}` : ""}`);
      }

      // Parse response
      let body: unknown;
      try {
        body = await res.json();
      } catch (err) {
        throw new Error(`claude-api executor: failed to parse JSON response: ${err instanceof Error ? err.message : String(err)}`);
      }

      const data = body as {
        content?: Array<{ type?: string; text?: string }>;
        usage?: { input_tokens?: number; output_tokens?: number };
      };

      // Extract text from content array
      const textContent = data.content?.find((c) => c.type === "text")?.text;
      if (!textContent) {
        throw new Error("claude-api executor: response has no text content");
      }

      return {
        output: textContent.trim(),
        inputTokens: data.usage?.input_tokens,
        outputTokens: data.usage?.output_tokens,
        model: usedModel,
      };
    }
  };
}
