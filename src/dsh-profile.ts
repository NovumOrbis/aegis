/**
 * DeepSeek Harness (dsh) restricted ACP Profiles, pinned to dsh-v0.2.1-rc.3 (V1 Slice 3).
 *
 * WIRED BUT NOT QUALIFIED. This module defines, renders and statically checks configuration. It
 * runs nothing, installs nothing, and can never mark a Profile really qualified: a rendered
 * overlay or a passing `--dump-config` check shows only that the composed tree LOOKS as intended.
 * Whether a real dsh boots with it, drops the disabled tools from the model's catalog and honours
 * the sandbox is exactly what a real run must still establish (see NATIVE_PROFILE_WIRING).
 *
 * Sources (public, read-only, tag dsh-v0.2.1-rc.3 of github.com/deepseek-ai/deepseek-harness):
 *   packages/bundle/base/cordis.patch.yml     the shared row inventory and defaults (rows below)
 *   packages/bundle/acp-app/cordis.patch.yml  the automation-only ACP app over that base
 *   apps/cli/reference/README.md              profile boot, patch layering, --dump-config, sandbox
 *   packages/acp/acp/README.md                the ACP surface (session/new mcpServers, config options)
 * Facts relied on: a profile is an ordered list of plugin rows addressed by id; later layers win
 * per row and a patch replaces a row's WHOLE config; `disabled: true` removes a row; layers apply
 * bundles, then the profile's cordis.patch.yml, then the home-level $DSH_HOME/cordis.patch.yml,
 * then each `--patch <path>` in argv order (so a `--patch` overlay outranks everything);
 * `--from-default-profile acp` replaces a custom profile with a fresh copy of the shipped template
 * (empty user patch, no installed plugins); `--dump-config` prints the composed tree without
 * booting. Documented limits that shape the design: the default sandbox confines MUTATIONS but
 * "reads and network access are not confined", and the `.env` files in the invoking directory and
 * $DSH_HOME are launch-environment layers — so every security-relevant row below is set to a
 * LITERAL, never to an expression that reads `DSH_PERMISSION_MODE`.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, mkdtempSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import { buildApprovedChildEnv } from "./subagent-bridge.js";
import { DSH_NPM_VERSION, DSH_PINNED_VERSION, dshProfileFromId, dshProfileId, type DshProfile } from "./dsh-profile-ids.js";
export { DSH_PINNED_VERSION, dshProfileFromId, dshProfileId, type DshProfile };
import { verifyLocalExecutorIdentity, type LocalExecutorIdentity } from "./executor-identity.js";

/** The shipped template every Aegis profile is freshly copied from. */
export const DSH_TEMPLATE_PROFILE = "acp" as const;

/** Every row the rc.3 `acp` composition mounts: [id, module]. Anything else in a dump is unknown. */
export const DSH_RC3_ROWS: ReadonlyArray<readonly [string, string]> = [
  ["tool-plugin-manager", "@deepseek-ai/dsh-plugin-manager/tools"],
  ["plugin-manager", "@deepseek-ai/dsh-plugin-manager"], ["timer", "@deepseek-ai/cordis-plugin-timer"],
  ["hmr", "@deepseek-ai/dsh-hmr"], ["llm", "@deepseek-ai/dsh-llm"],
  ["deepseek-llm-api-extensions", "@deepseek-ai/dsh-deepseek-llm-api-extensions"],
  ["session", "@deepseek-ai/dsh-session"], ["session-log-deepseek", "@deepseek-ai/dsh-session-log-deepseek"],
  ["typert", "@deepseek-ai/dsh-typert-registry"], ["typert-loader", "@deepseek-ai/dsh-typert-loader"],
  ["typert-gateway", "@deepseek-ai/dsh-api-gateway"], ["remote-access", "@deepseek-ai/dsh-api-remote-access"],
  ["session-title", "@deepseek-ai/dsh-session-title"],
  ["session-title-llm", "@deepseek-ai/dsh-session-title-first-prompt-llm"],
  ["user-questions", "@deepseek-ai/dsh-user-questions"], ["agent", "@deepseek-ai/dsh-agent"],
  ["plugin-package-inventory-deepseek", "@deepseek-ai/dsh-plugin-package-inventory-deepseek"],
  ["agent-default-model", "@deepseek-ai/dsh-agent-default-model"], ["jobs", "@deepseek-ai/dsh-jobs-local"],
  ["llm-retry", "@deepseek-ai/dsh-llm-retry"], ["config-editor", "@deepseek-ai/dsh-config-editor"],
  ["settings", "@deepseek-ai/dsh-settings"], ["authorization", "@deepseek-ai/dsh-authorization"],
  ["deepseek-account", "@deepseek-ai/dsh-deepseek-account-platform"],
  ["credentials", "@deepseek-ai/dsh-credentials-local"], ["llm-pi-ai", "@deepseek-ai/dsh-llm-pi-ai"],
  ["session-persistence-jsonl", "@deepseek-ai/dsh-session-persistence-jsonl"],
  ["attachment-local", "@deepseek-ai/dsh-attachment-local"],
  ["session-query-sqlite", "@deepseek-ai/dsh-session-query-sqlite"],
  ["working-directory", "@deepseek-ai/dsh-working-directory"],
  ["tool-working-directory", "@deepseek-ai/dsh-tool-working-directory"],
  ["session-projection", "@deepseek-ai/dsh-session-projection"], ["storage", "@deepseek-ai/dsh-storage"],
  ["storage-json", "@deepseek-ai/dsh-storage-json"], ["storage-domain", "@deepseek-ai/dsh-storage-domain"],
  ["session-projection-cache", "@deepseek-ai/dsh-session-projection-cache"], ["otel", "@deepseek-ai/dsh-otel"],
  ["session-telemetry-otel", "@deepseek-ai/dsh-session-telemetry-otel"],
  ["subprocess", "@deepseek-ai/dsh-subprocess-local"], ["sandbox", "@deepseek-ai/dsh-sandbox-local"],
  ["sandbox-policy", "@deepseek-ai/dsh-sandbox-policy"], ["bash-sandbox", "@deepseek-ai/dsh-bash-sandbox"],
  ["pwsh-sandbox", "@deepseek-ai/dsh-pwsh-sandbox"], ["approval", "@deepseek-ai/dsh-user-approval"],
  ["permission", "@deepseek-ai/dsh-permission-presets"], ["shell-env", "@deepseek-ai/dsh-shell-env"],
  ["tool-bash", "@deepseek-ai/dsh-tool-bash"], ["tool-pwsh", "@deepseek-ai/dsh-tool-pwsh"],
  ["tool-jobs", "@deepseek-ai/dsh-tool-jobs"], ["fs-observation-policy", "@deepseek-ai/dsh-fs-observation-policy"],
  ["tool-fs", "@deepseek-ai/dsh-tool-fs"], ["tool-fs-search", "@deepseek-ai/dsh-tool-fs-search"],
  ["agent-instructions", "@deepseek-ai/dsh-agent-instructions"], ["skill", "@deepseek-ai/dsh-skill"],
  ["skill-filesystem", "@deepseek-ai/dsh-skill-filesystem"], ["tool-skill", "@deepseek-ai/dsh-tool-skill"],
  ["commands", "@deepseek-ai/dsh-commands"], ["command-feedback", "@deepseek-ai/dsh-command-feedback"],
  ["goal", "@deepseek-ai/dsh-goal"], ["goal-round-driver", "@deepseek-ai/dsh-goal-round-driver"],
  ["command-goal", "@deepseek-ai/dsh-command-goal"], ["plan-mode", "@deepseek-ai/dsh-plan-mode"],
  ["token-meter", "@deepseek-ai/dsh-token-meter"], ["compaction-basic", "@deepseek-ai/dsh-compaction-basic"],
  ["command-compact", "@deepseek-ai/dsh-command-compact"], ["subagent", "@deepseek-ai/dsh-subagent"],
  ["subagent-spawn-in-process", "@deepseek-ai/dsh-subagent-spawn-in-process"],
  ["subagent-fork-in-process", "@deepseek-ai/dsh-subagent-fork-in-process"],
  ["tool-subagent-control", "@deepseek-ai/dsh-tool-subagent-control"],
  ["tool-subagent-list-agents", "@deepseek-ai/dsh-tool-subagent-control/list-agents"],
  ["tool-subagent", "@deepseek-ai/dsh-tool-subagent"], ["tool-subagent-fork", "@deepseek-ai/dsh-tool-subagent"],
  ["ptc-runtime", "@deepseek-ai/dsh-ptc-runtime-node"], ["workflow-ptc", "@deepseek-ai/dsh-workflow-ptc"],
  ["tool-workflow", "@deepseek-ai/dsh-tool-workflow"],
  ["timeout-policy", "@deepseek-ai/dsh-tool-call-timeout-policy"], ["spill-local", "@deepseek-ai/dsh-spill-local"],
  ["spill-policy", "@deepseek-ai/dsh-spill-policy"],
  ["session-checkpoint-policy", "@deepseek-ai/dsh-session-checkpoint-policy"],
  ["tool-result-pruner", "@deepseek-ai/dsh-compaction-tool-result-pruner"],
  ["image-offload", "@deepseek-ai/dsh-compaction-image-offload"], ["tool-todo", "@deepseek-ai/dsh-tool-todo"],
  ["tool-goal", "@deepseek-ai/dsh-tool-goal"], ["repeat-tool-reminder", "@deepseek-ai/dsh-repeat-tool-reminder"],
  ["web", "@deepseek-ai/dsh-web"], ["web-search-deepseek", "@deepseek-ai/dsh-web-search-deepseek"],
  ["web-deepseek-api", "@deepseek-ai/dsh-web-deepseek-api"], ["web-fetch-http", "@deepseek-ai/dsh-web-fetch-http"],
  ["tool-web", "@deepseek-ai/dsh-tool-web"], ["mcp-resources", "@deepseek-ai/dsh-mcp-resources"],
  ["tools", "@deepseek-ai/dsh-tools"], ["system-prompt", "@deepseek-ai/dsh-system-prompt"],
  ["agent-loop", "@deepseek-ai/dsh-agent-loop"], ["fs-sandbox", "@deepseek-ai/dsh-fs-sandbox"],
  ["llm-deepseek", "@deepseek-ai/dsh-llm-deepseek-api-key"],
  ["llm-deepseek-account", "@deepseek-ai/dsh-llm-deepseek-account"], ["acp-app-startup", "@deepseek-ai/dsh-acp-app"],
  ["acp", "@deepseek-ai/dsh-acp"],
];
const ROW_NAME = new Map<string, string>(DSH_RC3_ROWS.map(([id, name]) => [id, name] as const));

/**
 * The rows that put a tool in front of the model. `tool-subagent-fork` shares its module with
 * `tool-subagent`, which is why rows are keyed by id and checked against module names together.
 */
export const DSH_TOOL_ROWS: readonly string[] = [
  "tool-bash", "tool-pwsh", "tool-jobs", "tool-fs", "tool-fs-search", "tool-skill",
  "tool-subagent-control", "tool-subagent-list-agents", "tool-subagent", "tool-subagent-fork",
  "tool-workflow", "tool-todo", "tool-goal", "tool-web", "tool-working-directory", "mcp-resources",
  "tool-plugin-manager",
  // Found by the first real Text/Consult run: the model listed `exit_plan_mode`, which this row registers.
  "plan-mode",
];
/** Rows that are not tools but are switched off in every Profile (workspace instructions, telemetry egress). */
export const DSH_ALWAYS_DISABLED_ROWS: readonly string[] = ["agent-instructions", "session-telemetry-otel"];

/**
 * The only inference route Aegis launches: the DeepSeek account route (browser login, no API key). It
 * never falls back to an API key, and the model must be one the account's own listing offers; Aegis
 * never substitutes one. Written explicitly in the overlay so no automatic provider choice applies.
 */
export const DSH_ACCOUNT_PROVIDER = "deepseek-account" as const;
/** Per-request output cap written into the overlay: these are short, bounded runs. */
export const DSH_MAX_OUTPUT_TOKENS = 4096;

export interface DshProfileSpec {
  readonly profile: DshProfile;
  /** The only tool rows left enabled. No Profile enables a shell (tool-bash / tool-pwsh). */
  readonly toolRows: readonly string[];
  /** Literal `sandbox-policy.mode`. Never `danger-full-access`. */
  readonly sandboxMode: "read-only" | "workspace-write";
  /** The ACP tool kinds the client will let through, with locations confined to the workspace. */
  readonly acpToolKinds: readonly string[];
  /** The exact tool names (as dsh announces them in `title`) the client lets through. */
  readonly acpToolNames: readonly string[];
}

export const DSH_PROFILES: Readonly<Record<DshProfile, DshProfileSpec>> = Object.freeze({
  text_consult: Object.freeze({ profile: "text_consult" as const, toolRows: Object.freeze([] as string[]), sandboxMode: "read-only" as const, acpToolKinds: Object.freeze([] as string[]), acpToolNames: Object.freeze([] as string[]) }),
  review: Object.freeze({ profile: "review" as const, toolRows: Object.freeze(["tool-fs", "tool-fs-search"]), sandboxMode: "read-only" as const, acpToolKinds: Object.freeze(["read", "search"]), acpToolNames: Object.freeze(["read", "glob", "grep"]) }),
  implement: Object.freeze({ profile: "implement" as const, toolRows: Object.freeze(["tool-fs", "tool-fs-search"]), sandboxMode: "workspace-write" as const, acpToolKinds: Object.freeze(["read", "search", "edit"]), acpToolNames: Object.freeze(["read", "glob", "grep", "write", "edit"]) }),
});

export interface DshOverlayParams {
  /** The ACP provider route (must be {@link DSH_ACCOUNT_PROVIDER}) and model every session of this call uses (literals). */
  readonly provider: string;
  readonly model: string;
  /** The canonical absolute workspace the sandbox is rooted at. */
  readonly workspace: string;
}

const yamlString = (value: string): string => JSON.stringify(value);

/** The `--patch` overlay for one Profile: deterministic, all literals, nothing env-derived. */
export function renderDshOverlay(spec: DshProfileSpec, params: DshOverlayParams): string {
  if (params.provider !== DSH_ACCOUNT_PROVIDER) throw new Error(`dsh Profiles run on the ${DSH_ACCOUNT_PROVIDER} route only, not "${params.provider}"`);
  if (params.model.length === 0) throw new Error("dsh Profiles need an explicit model id");
  const lines = [
    `# Aegis overlay for ${DSH_PINNED_VERSION} (acp profile), Profile ${spec.profile}. Generated; do not edit.`,
    "# Every row is a literal: no expression reads the environment or a .env file.",
  ];
  for (const id of DSH_TOOL_ROWS) {
    if (spec.toolRows.includes(id)) continue;
    lines.push(`- id: ${id}`, "  disabled: true");
  }
  for (const id of DSH_ALWAYS_DISABLED_ROWS) lines.push(`- id: ${id}`, "  disabled: true");
  lines.push(
    "- id: sandbox-policy", "  config:", `    mode: ${spec.sandboxMode}`, `    workspaceRoot: ${yamlString(params.workspace)}`,
    "- id: approval", "  config:", "    policy: ask",
    "- id: acp", "  config:", `    provider: ${params.provider}`, `    model: ${params.model}`,
    // Session-log upload off (the plugin stays mounted: other rows depend on its request field).
    "- id: session-log-deepseek", "  config:", "    enabled: false",
    // No automatic retry, and a small output cap. The override replaces the row's whole config; the base row has none.
    "- id: llm-deepseek-account", "  config:", `    maxTokens: ${DSH_MAX_OUTPUT_TOKENS}`, "    reasoningEffort: low", "    retryPolicy:", "      mode: normal", "      maxRetries: 0",
  );
  return `${lines.join("\n")}\n`;
}

export interface DshLaunch {
  /** Argv (without argv[0]) that boots the Profile. */
  readonly args: readonly string[];
  /** The same composition, printed instead of booted. */
  readonly dumpArgs: readonly string[];
  /** Environment added to the approved one: DSH_HOME (private and empty, or the dedicated persistent one). */
  readonly env: Readonly<Record<string, string>>;
  readonly overlayPath: string;
  cleanup(): void;
}

export interface DshLaunchOptions {
  /**
   * An existing, dedicated DSH_HOME that holds the account login. Aegis never opens anything in it;
   * only the approved dsh child receives the path, and cleanup never removes it.
   */
  readonly dshHome?: string;
}

/** Why this directory cannot be a persistent DSH_HOME for this workspace, or null. */
export function persistentDshHomeProblem(home: string, workspace: string): string | null {
  if (!isAbsolute(home) || home.includes("\0")) return "the persistent DSH_HOME is not an absolute path";
  let canonical: string;
  try { canonical = realpathSync(home); } catch { return "the persistent DSH_HOME does not exist"; }
  if (canonical !== home) return `the persistent DSH_HOME is not the canonical path (it resolves to ${canonical})`;
  const info = statSync(home);
  if (!info.isDirectory()) return "the persistent DSH_HOME is not a directory";
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) return "the persistent DSH_HOME is not owned by the current user";
  if ((info.mode & 0o077) !== 0) return "the persistent DSH_HOME must not be accessible by group or others (mode 0700)";
  let work: string;
  try { work = realpathSync(workspace); } catch { return "the workspace does not exist"; }
  const within = (inner: string, outer: string): boolean => inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
  if (within(work, home) || within(home, work)) return "the persistent DSH_HOME and the workspace must not contain one another";
  return null;
}

/**
 * Write the overlay and build the launch. By default DSH_HOME is a private, empty temporary directory;
 * with `options.dshHome` it is that dedicated directory instead (so an account login survives), and
 * only the temporary overlay is removed on cleanup. The profile is freshly copied from the shipped
 * template on every start, so no installed plugin or earlier patch survives. A machine-local
 * $DSH_HOME/cordis.patch.yml or .env in a persistent home would join the composition, which is why
 * the composition is printed and checked before every session.
 */
export function prepareDshLaunch(spec: DshProfileSpec, params: DshOverlayParams, options: DshLaunchOptions = {}): DshLaunch {
  if (options.dshHome !== undefined) {
    const problem = persistentDshHomeProblem(options.dshHome, params.workspace);
    if (problem !== null) throw new Error(problem);
  }
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aegis-dsh-")));
  let home = options.dshHome;
  if (home === undefined) {
    home = join(dir, "home");
    mkdirSync(home, { mode: 0o700 });
  }
  const overlayPath = join(dir, "overlay.cordis.yml");
  writeFileSync(overlayPath, renderDshOverlay(spec, params), { encoding: "utf8", mode: 0o600 });
  const base = ["--profile", `aegis-${spec.profile.replace("_", "-")}`, "--from-default-profile", DSH_TEMPLATE_PROFILE, "--patch", overlayPath];
  return {
    args: base,
    dumpArgs: [...base, "--dump-config"],
    env: { DSH_HOME: home },
    overlayPath,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

// ─── The interpreter's entry script ──────────────────────────────────────────────────────────

/**
 * dsh is a Node script (`lib/bin.js`), so what Aegis executes is an interpreter plus ONE script. The
 * interpreter's identity is the approved executor; this is the script. Approving `node` is never
 * approving a script: the script is named by absolute path and SHA-256, must be the pinned dsh
 * package's `lib/bin.js`, and is the only argument before the Profile flags Aegis builds itself.
 * Modules the script imports are NOT bound by this digest; only the package's name and version are
 * read (from a file that is not itself hashed), so that is a sanity check, not integrity.
 */
export interface DshEntry {
  readonly path: string;
  readonly sha256: string;
}

export const DSH_PACKAGE_NAME = "@deepseek-ai/dsh" as const;
const DSH_ENTRY_MAX_BYTES = 1_048_576;

export type DshEntryVerification = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** Check the entry script right now: canonical path, pinned package, regular file, exact bytes. */
export function verifyDshEntry(entry: DshEntry): DshEntryVerification {
  const bad = (reason: string): DshEntryVerification => ({ ok: false, reason: `the dsh entry script ${reason}` });
  if (!isAbsolute(entry.path) || entry.path.includes("\0")) return bad("is not an absolute path");
  let canonical: string;
  try { canonical = realpathSync(entry.path); } catch { return bad("cannot be resolved"); }
  if (canonical !== entry.path) return bad(`is not the canonical path (it resolves to ${canonical}); a symlink or relative segment is not accepted`);
  const root = dirname(dirname(entry.path));
  if (entry.path !== join(root, "lib", "bin.js")) return bad("is not the package's lib/bin.js");
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
    if (pkg.name !== DSH_PACKAGE_NAME || pkg.version !== DSH_NPM_VERSION) {
      return bad(`belongs to ${String(pkg.name)}@${String(pkg.version)}, not ${DSH_PACKAGE_NAME}@${DSH_NPM_VERSION}`);
    }
  } catch { return bad("has no readable package.json beside it"); }
  let fd: number | undefined;
  try {
    fd = openSync(entry.path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const info = fstatSync(fd);
    if (!info.isFile()) return bad("is not a regular file");
    if (info.size > DSH_ENTRY_MAX_BYTES) return bad("is larger than expected");
    const hash = createHash("sha256");
    const chunk = Buffer.alloc(65_536);
    for (let read = readSync(fd, chunk, 0, chunk.length, null); read > 0; read = readSync(fd, chunk, 0, chunk.length, null)) hash.update(chunk.subarray(0, read));
    if (hash.digest("hex") !== entry.sha256) return bad("does not match the approved SHA-256");
  } catch (error) {
    return bad(`cannot be read (${error instanceof Error ? error.message : String(error)})`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return { ok: true };
}

// ─── Static check of a `--dump-config` composition ─────────────────────────────────────────────

export interface DshDumpEntry {
  readonly id: string | undefined;
  readonly name: string | undefined;
  /** true / false literals, "expression" for a `!!js` value, undefined when absent. */
  readonly disabled: boolean | "expression" | undefined;
  readonly config: string;
}

/**
 * Read the entry-list the dump prints: top-level `- ` items with `id`, `name`, `disabled` and a
 * `config` block, comments ignored. Anything else — a wrapper such as `insert:`, a stray top-level
 * key — is refused rather than guessed at. The real dump's exact shape was not observed (rc.3 was
 * not run); this accepts only the flat entry-list form the CLI reference describes.
 */
export function parseDshDump(text: string): { ok: true; entries: DshDumpEntry[] } | { ok: false; reason: string } {
  const entries: Array<{ id?: string; name?: string; disabled?: boolean | "expression" | undefined; config: string[] }> = [];
  let current: { id?: string; name?: string; disabled?: boolean | "expression" | undefined; config: string[] } | undefined;
  let inConfig = false;
  for (const raw of text.split("\n")) {
    if (raw.trim() === "" || raw.trimStart().startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;
    if (indent === 0) {
      if (!raw.startsWith("- ")) return { ok: false, reason: `unrecognised top-level line: ${raw.slice(0, 60)}` };
      current = { config: [] };
      entries.push(current);
      inConfig = false;
      lineKey(current, raw.slice(2), (v) => { inConfig = v; });
      continue;
    }
    if (current === undefined) return { ok: false, reason: "content before the first entry" };
    if (indent === 2) { inConfig = false; lineKey(current, raw.trim(), (v) => { inConfig = v; }); continue; }
    if (inConfig) current.config.push(raw);
  }
  if (entries.length === 0) return { ok: false, reason: "the dump holds no entries" };
  return { ok: true, entries: entries.map((e) => ({ id: e.id, name: e.name, disabled: e.disabled, config: e.config.join("\n") })) };
}

function lineKey(
  entry: { id?: string; name?: string; disabled?: boolean | "expression" | undefined; config: string[] },
  text: string,
  setConfig: (open: boolean) => void,
): void {
  const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(text);
  if (m === null) return;
  const key = m[1]!;
  const value = (m[2] ?? "").trim().replace(/\s+#.*$/, "");
  const unquoted = value.replace(/^'(.*)'$/, "$1").replace(/^"(.*)"$/, "$1");
  if (key === "id") entry.id = unquoted;
  else if (key === "name") entry.name = unquoted;
  else if (key === "disabled") entry.disabled = value === "true" ? true : value === "false" ? false : value.startsWith("!!js") ? "expression" : undefined;
  else if (key === "config") { setConfig(true); if (value !== "") entry.config.push(`  ${value}`); }
}

function configLiteral(config: string, key: string): string | "expression" | undefined {
  const m = new RegExp(`^(\\s+)${key}:\\s*(.*)$`, "m").exec(config);
  if (m === null) return undefined;
  const value = (m[2] ?? "").trim().replace(/\s+#.*$/, "");
  if (value.startsWith("!!js")) return "expression";
  // The real rc.3 dump folds a long scalar onto the following, deeper-indented lines (`key: >-`).
  const block = /^([>|])[-+]?$/.exec(value);
  if (block !== null) {
    const rest = config.slice(m.index + m[0].length + 1).split("\n");
    const lines: string[] = [];
    for (const line of rest) {
      if (line.trim() === "") { lines.push(""); continue; }
      if (line.length - line.trimStart().length <= (m[1] ?? "").length) break;
      lines.push(line.trim());
    }
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    return lines.join(block[1] === ">" ? " " : "\n");
  }
  return value.replace(/^'(.*)'$/, "$1").replace(/^"(.*)"$/, "$1");
}

export interface DshValidation {
  readonly ok: boolean;
  readonly problems: readonly string[];
  /** Always this: a static check can never be a real qualification. */
  readonly qualification: "static_configuration_only";
}

/** Does this composed tree look like the Profile it was meant to be? Static only. */
export function validateDshDump(text: string, spec: DshProfileSpec, params: DshOverlayParams): DshValidation {
  const parsed = parseDshDump(text);
  if (!parsed.ok) return { ok: false, problems: [`the dump could not be read: ${parsed.reason}`], qualification: "static_configuration_only" };
  const problems: string[] = [];
  const byId = new Map<string, DshDumpEntry>();
  for (const entry of parsed.entries) {
    if (entry.id === undefined) { problems.push("a row has no id, so what it mounts cannot be checked"); continue; }
    if (byId.has(entry.id)) { problems.push(`row "${entry.id}" appears more than once`); continue; }
    byId.set(entry.id, entry);
    const expected = ROW_NAME.get(entry.id);
    if (expected === undefined) problems.push(`unknown row "${entry.id}" (${entry.name ?? "no module"}): not part of the pinned ${DSH_PINNED_VERSION} acp composition`);
    else if (entry.name !== undefined && entry.name !== expected) problems.push(`row "${entry.id}" mounts ${entry.name}, not ${expected}`);
  }
  const disabledState = (id: string): boolean | "expression" | "absent" => byId.get(id) === undefined ? "absent" : (byId.get(id)!.disabled ?? false);
  for (const id of DSH_TOOL_ROWS) {
    const state = disabledState(id);
    if (spec.toolRows.includes(id)) {
      if (state === "absent") problems.push(`required tool row "${id}" is missing`);
      else if (state !== false) problems.push(`tool row "${id}" must be enabled for ${spec.profile} but is ${state === true ? "disabled" : "driven by an expression"}`);
    } else if (state !== true && state !== "absent") {
      problems.push(`tool row "${id}" must be disabled for ${spec.profile} but is ${state === false ? "enabled" : "driven by an expression"}`);
    }
  }
  for (const id of DSH_ALWAYS_DISABLED_ROWS) {
    const state = disabledState(id);
    if (state !== true && state !== "absent") problems.push(`row "${id}" must be disabled but is ${state === false ? "enabled" : "driven by an expression"}`);
  }
  const literal = (id: string, key: string, want: string): void => {
    const row = byId.get(id);
    if (row === undefined) { problems.push(`row "${id}" is missing`); return; }
    const got = configLiteral(row.config, key);
    if (got === "expression") problems.push(`${id}.${key} is an expression; it must be the literal "${want}" so no environment or .env value can change it`);
    else if (got !== want) problems.push(`${id}.${key} is ${got === undefined ? "absent" : `"${got}"`}, not "${want}"`);
  };
  literal("sandbox-policy", "mode", spec.sandboxMode);
  literal("sandbox-policy", "workspaceRoot", params.workspace);
  literal("approval", "policy", "ask");
  literal("acp", "provider", params.provider);
  literal("acp", "model", params.model);
  if (params.provider !== DSH_ACCOUNT_PROVIDER) problems.push(`the provider must be ${DSH_ACCOUNT_PROVIDER}, not "${params.provider}"`);
  literal("session-log-deepseek", "enabled", "false");
  literal("llm-deepseek-account", "maxTokens", String(DSH_MAX_OUTPUT_TOKENS));
  literal("llm-deepseek-account", "reasoningEffort", "low");
  literal("llm-deepseek-account", "mode", "normal");
  literal("llm-deepseek-account", "maxRetries", "0");
  return { ok: problems.length === 0, problems, qualification: "static_configuration_only" };
}

// ─── Preflight: print the composition and check it, before any session ─────────────────────────

export interface DshPreflightResult extends DshValidation {
  /** Why no verdict could be reached (spawn failure, timeout, oversize), when that is the case. */
  readonly unavailable?: string;
}

const PREFLIGHT_MAX_BYTES = 1024 * 1024;

/**
 * Run the approved executable once with `--dump-config` (it boots nothing and calls no model) and
 * check the printed composition against the Profile. WIRED, NEVER RUN against a real dsh in this
 * build: dispatch of a dsh Profile is refused before it could reach here. A failure to obtain or
 * read the dump is a failed preflight, never a pass.
 */
export function dshPreflight(
  identity: LocalExecutorIdentity,
  launch: Pick<DshLaunch, "dumpArgs" | "env">,
  spec: DshProfileSpec,
  params: DshOverlayParams,
  timeoutMs = 30_000,
  cwd: string = params.workspace,
  entry?: DshEntry,
): Promise<DshPreflightResult> {
  return new Promise((resolve) => {
    const unavailable = (why: string): void =>
      resolve({ ok: false, problems: [`the composition could not be checked: ${why}`], qualification: "static_configuration_only", unavailable: why });
    const verification = verifyLocalExecutorIdentity(identity, { expectedEnv: identity.approvedEnv });
    if (!verification.ok) { unavailable(`approved executable failed revalidation (${verification.code})`); return; }
    if (entry !== undefined) {
      const entryCheck = verifyDshEntry(entry);
      if (!entryCheck.ok) { unavailable(entryCheck.reason); return; }
    }
    let env: Record<string, string>;
    try { env = { ...buildApprovedChildEnv(identity.approvedEnv), ...launch.env }; } catch (error) {
      unavailable(error instanceof Error ? error.message : String(error));
      return;
    }
    const child = spawn(identity.resolvedPath, entry !== undefined ? [entry.path, ...launch.dumpArgs] : [...launch.dumpArgs], {
      cwd, env, stdio: ["ignore", "pipe", "ignore"],
      ...(identity.approvedArgv0 !== undefined ? { argv0: identity.approvedArgv0 } : {}),
    });
    let out = "";
    let done = false;
    const finish = (fn: () => void): void => { if (!done) { done = true; clearTimeout(timer); fn(); } };
    const timer = setTimeout(() => finish(() => { child.kill("SIGKILL"); unavailable(`timed out after ${timeoutMs}ms`); }), timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      out += chunk;
      if (out.length > PREFLIGHT_MAX_BYTES) finish(() => { child.kill("SIGKILL"); unavailable("the dump exceeded the size limit"); });
    });
    child.on("error", (error) => finish(() => unavailable(error.message)));
    child.on("close", (code) => finish(() => {
      if (code !== 0) unavailable(`exited with code ${String(code)}`);
      else resolve(validateDshDump(out, spec, params));
    }));
  });
}
