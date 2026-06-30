/**
 * Aegis — shared Anthropic API environment resolution (v0.4.1 e2e fix, BUG 2/3)
 *
 * Every direct executor/agent that talks to the Anthropic API independently
 * read `process.env.ANTHROPIC_API_KEY` and hardcoded `api.anthropic.com`,
 * so none of them recognized `ANTHROPIC_AUTH_TOKEN` (the variable Claude Code
 * itself and several hosting environments set instead of API_KEY) or a
 * proxy/alternate base URL. These two helpers are the single source of truth
 * for that resolution; every call site should go through them instead of
 * reading `process.env` directly.
 */

/**
 * `ANTHROPIC_API_KEY` takes priority; `ANTHROPIC_AUTH_TOKEN` is the fallback.
 * Uses `||` rather than `??` so an empty-string `ANTHROPIC_API_KEY=""` (set by
 * some hosting environments instead of leaving it unset) also falls through,
 * not just `undefined`.
 */
export function resolveAnthropicKey(): string | undefined {
  return process.env["ANTHROPIC_API_KEY"] || process.env["ANTHROPIC_AUTH_TOKEN"] || undefined;
}

/** `AEGIS_ANTHROPIC_BASE_URL` > `ANTHROPIC_BASE_URL` > the public API default. */
export function resolveAnthropicBaseUrl(): string {
  return (
    process.env["AEGIS_ANTHROPIC_BASE_URL"] ??
    process.env["ANTHROPIC_BASE_URL"] ??
    "https://api.anthropic.com"
  );
}
