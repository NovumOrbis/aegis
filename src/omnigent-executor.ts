/**
 * Aegis Omnigent Executor — optional multi-harness backend (design §15).
 *
 * Omnigent (Databricks, Apache-2.0) is a meta-harness that wraps Claude Code,
 * Codex, Pi, and custom harnesses behind one uniform session API. Aegis treats
 * it as an OPTIONAL `AgentExecutor` backend behind the existing executor seam:
 * when `OMNIGENT_SERVER_URL` is set (or a policy demands it), sub-agents are
 * dispatched through Omnigent instead of `claude -p`. When it is absent, Aegis
 * behaves exactly as before — this module is inert and nothing imports it on the
 * default path.
 *
 * The factory returns a plain `AgentExecutor` with the SAME
 * `(prompt, allowedTools, model) => Promise<ExecutorResult>` signature as
 * `claudeCliExecutor`, so the bridge, audit pipeline, and cost ledger are
 * agnostic to which backend ran (§15.2).
 */

import type { AgentExecutor, ExecutorResult } from "./subagent-bridge.js";

// ─── Config + wire types ──────────────────────────────────────────────────────

export interface OmnigentConfig {
  /** Base URL of the Omnigent server, from OMNIGENT_SERVER_URL. */
  serverUrl: string;
  /** Harness used when a sub-agent does not specify one. Default "claude". */
  defaultHarness: string;
  /** Per-session request timeout in ms. Default 300000 (5 min). */
  timeout: number;
}

/** POST body sent to `${serverUrl}/api/sessions`. */
export interface OmnigentSessionRequest {
  harness: string;
  model?: string;
  prompt: string;
  tools?: string[];
  sandbox?: boolean;
}

/** One newline-delimited JSON chunk streamed back from a session. */
export interface OmnigentStreamChunk {
  type: "text" | "tool_call" | "done" | "error";
  content: string;
  tokens?: { input?: number; output?: number };
}

export const DEFAULT_OMNIGENT_TIMEOUT = 300000;

/**
 * Node-type → default harness. All map to "claude" today (the most-tested path);
 * users override per node via PolicyConfig/NodePolicy (§15.5/§15.7).
 */
export const HARNESS_DEFAULTS: Record<string, string> = {
  research: "claude",
  implement: "claude",
  test: "claude",
  review: "claude",
  deliver: "claude",
};

// ─── Harness resolution (§15.5) ────────────────────────────────────────────────

/**
 * Resolve the harness for a sub-agent, most-specific-wins:
 *   1. explicit NodePolicy.harness override (PolicyGate authority)
 *   2. node-type default mapping
 *   3. "claude" (backward-compatible default)
 */
export function resolveHarness(nodeType: string, nodePolicy?: { harness?: string }): string {
  if (nodePolicy?.harness) return nodePolicy.harness;
  return HARNESS_DEFAULTS[nodeType] ?? "claude";
}

// ─── Liveness probe (drives executor:"auto") ───────────────────────────────────

/** GET `${serverUrl}/api/health` — true iff the server answers 200. Never throws. */
export async function isOmnigentAvailable(config: OmnigentConfig): Promise<boolean> {
  try {
    const res = await fetch(`${config.serverUrl}/api/health`, { method: "GET" });
    return res.status === 200;
  } catch {
    return false;
  }
}

// ─── Activation (§15.9) ────────────────────────────────────────────────────────

/**
 * Build an OmnigentConfig from the environment, or null when Omnigent is not
 * activated. Activation trigger (§15.9): `OMNIGENT_SERVER_URL` is set. When it
 * is unset this returns null and the caller keeps the default `claudeCliExecutor`
 * path — guaranteeing zero behavior change when Omnigent is absent.
 *
 * `OMNIGENT_DEFAULT_HARNESS` (default "claude") and `OMNIGENT_TIMEOUT`
 * (milliseconds, default 300000) refine the config when present.
 */
export function omnigentConfigFromEnv(env: NodeJS.ProcessEnv = process.env): OmnigentConfig | null {
  const serverUrl = env.OMNIGENT_SERVER_URL;
  if (!serverUrl) return null;
  const rawTimeout = env.OMNIGENT_TIMEOUT ? Number(env.OMNIGENT_TIMEOUT) : NaN;
  return {
    serverUrl,
    defaultHarness: env.OMNIGENT_DEFAULT_HARNESS || "claude",
    timeout: Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_OMNIGENT_TIMEOUT,
  };
}

// ─── Executor factory ──────────────────────────────────────────────────────────

/**
 * Build an `AgentExecutor` backed by Omnigent. The returned function POSTs the
 * sub-agent call to `/api/sessions`, reads the newline-delimited JSON stream,
 * accumulates `text` chunks, surfaces `done` token usage, and throws on `error`,
 * an unreachable server, or a timeout — it never silently falls back. Its only
 * caller is the flag-gated `aegis resume --budget` path, which is disabled.
 */
export function createOmnigentExecutor(config: OmnigentConfig): AgentExecutor {
  const timeout = config.timeout > 0 ? config.timeout : DEFAULT_OMNIGENT_TIMEOUT;
  const harness = config.defaultHarness || "claude";
  const sessionsUrl = `${config.serverUrl}/api/sessions`;

  return async (prompt: string, allowedTools: string[], model: string): Promise<ExecutorResult> => {
    const body: OmnigentSessionRequest = {
      harness,
      model,
      prompt,
      tools: allowedTools,
      sandbox: true,
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    const timedOut = (err: unknown): boolean =>
      controller.signal.aborted || (err instanceof Error && err.name === "AbortError");

    try {
      let res: Response;
      try {
        res = await fetch(sessionsUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (err) {
        if (timedOut(err)) throw new Error(`Omnigent session timed out after ${timeout}ms`);
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(`Omnigent server unreachable at ${config.serverUrl}: ${reason}`);
      }

      if (!res.ok || !res.body) {
        throw new Error(`Omnigent session failed: HTTP ${res.status}`);
      }

      let output = "";
      let inputTokens: number | undefined;
      let outputTokens: number | undefined;
      let errorMessage: string | null = null;

      const apply = (chunk: OmnigentStreamChunk): void => {
        switch (chunk.type) {
          case "text":
            output += chunk.content;
            break;
          case "error":
            errorMessage = chunk.content || "unknown error";
            break;
          case "done":
            if (chunk.tokens) {
              inputTokens = chunk.tokens.input;
              outputTokens = chunk.tokens.output;
            }
            break;
          case "tool_call":
            // Tool-call chunks are informational for the stream tap; the merged
            // text output is what the audit pipeline consumes.
            break;
        }
      };

      try {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let nl: number;
          while ((nl = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (line) apply(JSON.parse(line) as OmnigentStreamChunk);
          }
        }
        const last = buffer.trim();
        if (last) apply(JSON.parse(last) as OmnigentStreamChunk);
      } catch (err) {
        if (timedOut(err)) throw new Error(`Omnigent session timed out after ${timeout}ms`);
        throw err;
      }

      if (errorMessage) throw new Error(`Omnigent harness error: ${errorMessage}`);

      const result: ExecutorResult = { output };
      if (inputTokens !== undefined) result.inputTokens = inputTokens;
      if (outputTokens !== undefined) result.outputTokens = outputTokens;
      return result;
    } finally {
      clearTimeout(timer);
    }
  };
}
