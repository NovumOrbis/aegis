/**
 * Codex native Review / Implement launch configuration (V1 Slice 3).
 *
 * WIRED BUT DISABLED. Nothing here is reachable in dispatch while `review` and `implement` are
 * absent from `HARNESS_PROFILE_SUPPORT.codex`; see NATIVE_PROFILE_WIRING for what a real run must
 * still verify. This module only builds and checks configuration.
 *
 * Source: Codex's official permission-profile reference (learn.chatgpt.com/docs/permissions,
 * beta). The facts it rests on, and one it does not establish:
 *   - `default_permissions = "<name>"` selects a profile; `[permissions.<name>]` defines one that
 *     `extends` `:read-only` or `:workspace`; access values are `read`, `write`, `deny`; `deny`
 *     beats `write` beats `read`; network is off unless `[permissions.<name>.network] enabled`.
 *   - Reads are confined to the workspace by `":root" = "deny"` with `":minimal" = "read"` (the
 *     page's own "File access limited to workspace" example).
 *   - Permission profiles and the legacy settings do not compose: if `sandbox_mode` appears in ANY
 *     loaded config layer, or `--sandbox` is passed, Codex silently uses the legacy settings
 *     instead. So no `--sandbox` is ever passed, user config is ignored, and a project `.codex`
 *     directory (a layer Aegis does not control) refuses the dispatch.
 *   - The page says nothing about `codex exec`, and nothing about disabling the command tool
 *     separately; the command tool is therefore controlled through the enforced model catalog.
 *
 * Every value is a single-line TOML inline table passed with `-c`, because several keys contain
 * dots and slashes (`"**\/*.env"`) that a dotted `-c` path cannot express.
 */
import { existsSync } from "node:fs";
import { dirname, join, parse } from "node:path";
import { CODEX_CONFIG_OVERRIDES, CODEX_DISABLED_FEATURES } from "./codex-launch-constants.js";
import type { CodexNativeProfile } from "./codex-model-catalog.js";
import type { DelegationSurface } from "./harness-invoke-options.js";

export const codexNativePermissionName = (profile: CodexNativeProfile): string => `aegis-${profile}`;

/** Never granted to a native Profile, whatever else changes. */
const DENIED_WORKSPACE_PATHS: Readonly<Record<string, "read" | "deny">> = Object.freeze({
  "**/*.env": "deny",
  ".git": "read",
  ".codex": "read",
});

/** The profile table as TOML: confine reads to the workspace, writes only for Implement, no network. */
export function codexPermissionProfileToml(profile: CodexNativeProfile): string {
  const name = codexNativePermissionName(profile);
  const workspace: Record<string, string> = { ".": profile === "implement" ? "write" : "read", ...DENIED_WORKSPACE_PATHS };
  const entries = (table: Record<string, string>): string =>
    `{${Object.entries(table).map(([key, access]) => `${JSON.stringify(key)}=${JSON.stringify(access)}`).join(",")}}`;
  const filesystem = entries({ ":root": "deny", ":minimal": "read", ":tmpdir": "deny", ":slash_tmp": "deny" })
    .replace(/}$/, `,":workspace_roots"=${entries(workspace)}}`);
  const description = profile === "implement"
    ? "Aegis native implement: read and write the approved workspace only, no network"
    : "Aegis native review: read the approved workspace only, no writes, no network";
  return `{${name}={description=${JSON.stringify(description)},extends=${JSON.stringify(profile === "implement" ? ":workspace" : ":read-only")},filesystem=${filesystem},network={enabled=false}}}`;
}

/** The two `-c` values that select and define the profile (never combined with a sandbox flag). */
export function codexPermissionOverrides(profile: CodexNativeProfile): string[] {
  return [`default_permissions=${JSON.stringify(codexNativePermissionName(profile))}`, `permissions=${codexPermissionProfileToml(profile)}`];
}

/** Features that stay off for a native Profile: everything except the command tool and file tools. */
export const CODEX_NATIVE_DISABLED_FEATURES: readonly string[] = CODEX_DISABLED_FEATURES.filter((f) => f !== "shell_tool" && f !== "unified_exec");

/**
 * The exact argv (without argv[0]) for one native Codex call. There is deliberately no `--sandbox`
 * and no `--full-auto`: permission profiles and the legacy sandbox do not compose.
 */
export function buildCodexNativeExecArgs(
  profile: CodexNativeProfile,
  prompt: string,
  model: string,
  cwd: string,
  catalogPath: string,
  delegation?: DelegationSurface,
): string[] {
  const base = CODEX_CONFIG_OVERRIDES.map((override) => override === "mcp_servers={}" && delegation !== undefined
    ? `mcp_servers={${delegation.serverName}={command=${JSON.stringify(delegation.command)},args=${JSON.stringify([...delegation.args])}}}`
    : override);
  return [
    "exec",
    "--json",
    "--color", "never",
    "--skip-git-repo-check",
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "-C", cwd,
    "-m", model,
    ...CODEX_NATIVE_DISABLED_FEATURES.flatMap((feature) => ["--disable", feature]),
    ...base.flatMap((override) => ["-c", override]),
    "-c", `model_catalog_json=${JSON.stringify(catalogPath)}`,
    ...codexPermissionOverrides(profile).flatMap((override) => ["-c", override]),
    "--",
    prompt,
  ];
}

/**
 * Codex discovers project config (`.codex/config.toml`) from the working directory upward. Such a
 * layer could set `sandbox_mode`, which silently reverts Codex to the legacy sandbox and discards
 * the permission profile. Aegis does not control that layer, so a native dispatch is refused when
 * one exists. Returns the offending path, or null.
 */
export function codexProjectConfigAncestor(cwd: string): string | null {
  let current = cwd;
  for (;;) {
    const candidate = join(current, ".codex");
    if (existsSync(candidate)) return candidate;
    if (current === parse(current).root) return null;
    current = dirname(current);
  }
}
