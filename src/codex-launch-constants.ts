/** Launch constants shared by the Codex text-only and native configurations. */

/**
 * Codex features that expose command execution, file reads/writes, network,
 * delegation, connectors or hooks. Each is turned off with `--disable`, which
 * the CLI rejects for an unknown key — so a Codex version without one of these
 * keys fails the call rather than running with it silently enabled.
 */
export const CODEX_DISABLED_FEATURES = Object.freeze([
  "shell_tool",
  "unified_exec",
  "view_image",
  "multi_agent",
  "apps",
  "plugins",
  "browser_use",
  "computer_use",
  "image_generation",
  "hooks",
] as const);

/** Config overrides (`-c key=value`, TOML values) for the no-tool worker. */
export const CODEX_CONFIG_OVERRIDES = Object.freeze([
  'web_search="disabled"',
  'approval_policy="never"',
  "mcp_servers={}",
] as const);

