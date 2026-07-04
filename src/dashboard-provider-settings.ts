import { accessSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { constants } from "fs";
import { PROVIDER_REGISTRY, type ApiCompatibility, type ModelTier } from "./provider-registry.js";

export const DASHBOARD_SETTINGS_FILE = "dashboard-settings.json";
export const DASHBOARD_SETTINGS_SCHEMA_VERSION = 1;
export const CUSTOM_ENV_VAR_RE = /^[A-Z_][A-Z0-9_]{1,63}$/;

export type ProviderId = "anthropic" | "openai" | "deepseek" | "ollama" | "custom";
export const DASHBOARD_PROVIDER_IDS: ProviderId[] = ["anthropic", "openai", "deepseek", "ollama", "custom"];

export interface ProviderPreference {
  enabled?: boolean;
  baseUrl?: string;
  selectedModels?: Partial<Record<ModelTier, string>>;
  customAuthEnvVar?: string;
}

export interface DashboardSettings {
  schemaVersion: 1;
  updatedAt: string;
  providers: Partial<Record<ProviderId, ProviderPreference>>;
  ui?: {
    lastRoute?: "runs" | "projects" | "settings" | "graphs";
    lastGraphId?: string;
  };
}

export interface ProviderSecretStatus {
  present: boolean;
  source: "env" | "missing" | "none";
  envVar: string | null;
}

export interface ProviderExecutionPaths {
  anthropicApi?: { available: boolean; envVar: string };
  claudeCli?: { available: boolean };
}

export interface ProviderStatusRow {
  id: ProviderId;
  name: string;
  apiCompatibility: ApiCompatibility;
  compatibility: string;
  configured: boolean;
  enabled: boolean;
  secret: ProviderSecretStatus;
  baseUrl: string | null;
  models: string[];
  selectedModels: Partial<Record<ModelTier, string>>;
  customAuthEnvVar?: string;
  /** True when `custom` provider has a `customAuthEnvVar` name configured but the env var is absent. */
  customAuthEnvVarNotSet?: boolean;
  executionPaths?: ProviderExecutionPaths;
  setupHint: string | null;
}

export interface ProviderSettingsStatus {
  project: string;
  settings: {
    globalPath: string;
    projectPath: string | null;
  };
  providers: ProviderStatusRow[];
}

export interface ProviderProbeResult {
  providerId: ProviderId;
  ok: boolean;
  status?: number;
  baseUrl: string;
  message: string;
}

export function globalDashboardSettingsPath(aegisRoot: string): string {
  return join(aegisRoot, DASHBOARD_SETTINGS_FILE);
}

export function projectDashboardSettingsPath(projectRoot: string): string {
  return join(projectRoot, DASHBOARD_SETTINGS_FILE);
}

export function emptyDashboardSettings(): DashboardSettings {
  return {
    schemaVersion: DASHBOARD_SETTINGS_SCHEMA_VERSION,
    updatedAt: new Date(0).toISOString(),
    providers: {},
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function coercePreference(v: unknown): ProviderPreference {
  if (!isPlainObject(v)) return {};
  const pref: ProviderPreference = {};
  if (typeof v.enabled === "boolean") pref.enabled = v.enabled;
  if (typeof v.baseUrl === "string") pref.baseUrl = v.baseUrl;
  if (typeof v.customAuthEnvVar === "string") pref.customAuthEnvVar = v.customAuthEnvVar;
  if (isPlainObject(v.selectedModels)) {
    const selectedModels: Partial<Record<ModelTier, string>> = {};
    for (const tier of ["opus", "sonnet", "haiku"] as const) {
      const model = v.selectedModels[tier];
      if (typeof model === "string" && model.trim()) selectedModels[tier] = model.trim();
    }
    if (Object.keys(selectedModels).length > 0) pref.selectedModels = selectedModels;
  }
  return pref;
}

export function readDashboardSettings(filePath: string): DashboardSettings {
  if (!existsSync(filePath)) return emptyDashboardSettings();
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return emptyDashboardSettings();
  }
  if (!isPlainObject(parsed)) return emptyDashboardSettings();
  const providers: DashboardSettings["providers"] = {};
  if (isPlainObject(parsed.providers)) {
    for (const providerId of DASHBOARD_PROVIDER_IDS) {
      const pref = coercePreference(parsed.providers[providerId]);
      if (Object.keys(pref).length > 0) providers[providerId] = pref;
    }
  }
  return {
    schemaVersion: DASHBOARD_SETTINGS_SCHEMA_VERSION,
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date(0).toISOString(),
    providers,
  };
}

export function writeDashboardSettings(filePath: string, settings: DashboardSettings): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const normalized: DashboardSettings = {
    schemaVersion: DASHBOARD_SETTINGS_SCHEMA_VERSION,
    updatedAt: settings.updatedAt,
    providers: settings.providers,
    ...(settings.ui ? { ui: settings.ui } : {}),
  };
  const tmp = `${filePath}.tmp.${process.pid}`;
  try {
    writeFileSync(tmp, JSON.stringify(normalized, null, 2) + "\n", { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* best effort */ }
    renameSync(tmp, filePath);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* best-effort cleanup */ }
    throw err;
  }
}

function normalizedSecretKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function secretLikeReasonForKey(key: string): string | null {
  const normalized = normalizedSecretKey(key);
  if (normalized === "key") return key;
  if (normalized.includes("apikey")) return key;
  for (const marker of ["secret", "token", "authorization", "password", "bearer", "credential"]) {
    if (normalized.includes(marker)) return key;
  }
  return null;
}

export function findSecretLikeField(value: unknown, path = "$"): string | null {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const found = findSecretLikeField(value[i], `${path}[${i}]`);
      if (found) return found;
    }
    return null;
  }
  if (!isPlainObject(value)) return null;
  for (const [key, child] of Object.entries(value)) {
    if (secretLikeReasonForKey(key)) return `${path}.${key}`;
    const found = findSecretLikeField(child, `${path}.${key}`);
    if (found) return found;
  }
  return null;
}

const PRIVATE_OR_LINK_LOCAL_HOST_RE =
  /^(127\.|10\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0|\[::1\]|\[fe80:|\[fc|\[fd)/i;

function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

export function isSafeProviderBaseUrl(raw: string): boolean {
  if (raw.length === 0) return false;
  const url = parseUrl(raw);
  if (!url) return false;
  if (url.username || url.password || url.search || url.hash) return false;
  if (url.pathname !== "/") return false;
  const host = url.hostname.toLowerCase();
  if (url.protocol === "https:") {
    return !PRIVATE_OR_LINK_LOCAL_HOST_RE.test(host) || isLoopbackHost(host);
  }
  if (url.protocol === "http:") {
    return isLoopbackHost(host);
  }
  return false;
}

export function isLoopbackProviderBaseUrl(raw: string): boolean {
  const url = parseUrl(raw);
  return !!url && (url.protocol === "http:" || url.protocol === "https:") && isLoopbackHost(url.hostname);
}

function validateModelName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128) return null;
  if (!/^[a-zA-Z0-9._:/@+-]+$/.test(trimmed)) return null;
  return trimmed;
}

export function sanitizeProviderPreference(providerId: ProviderId, value: unknown): { ok: true; preference: ProviderPreference } | { ok: false; error: string; code?: string } {
  if (!isPlainObject(value)) return { ok: false, error: "provider settings body must be an object" };
  const unknown = Object.keys(value).filter((k) => !["enabled", "baseUrl", "selectedModels", "customAuthEnvVar"].includes(k));
  if (unknown.length > 0) return { ok: false, error: `unsupported settings field: ${unknown[0]}` };

  const preference: ProviderPreference = {};
  if ("enabled" in value) {
    if (typeof value.enabled !== "boolean") return { ok: false, error: "enabled must be a boolean" };
    preference.enabled = value.enabled;
  }
  if ("baseUrl" in value) {
    if (typeof value.baseUrl !== "string" || !isSafeProviderBaseUrl(value.baseUrl)) {
      return {
        ok: false,
        code: "invalid_base_url",
        error: "baseUrl must be a clean origin URL with no username, password, path, query string, or fragment",
      };
    }
    preference.baseUrl = value.baseUrl;
  }
  if ("selectedModels" in value) {
    if (!isPlainObject(value.selectedModels)) return { ok: false, error: "selectedModels must be an object" };
    const selectedModels: Partial<Record<ModelTier, string>> = {};
    for (const [tier, model] of Object.entries(value.selectedModels)) {
      if (!["opus", "sonnet", "haiku"].includes(tier)) return { ok: false, error: `unsupported model tier: ${tier}` };
      const validModel = validateModelName(model);
      if (!validModel) return { ok: false, error: `invalid model name for ${tier}` };
      selectedModels[tier as ModelTier] = validModel;
    }
    preference.selectedModels = selectedModels;
  }
  if ("customAuthEnvVar" in value) {
    if (providerId !== "custom") return { ok: false, error: "customAuthEnvVar is only supported for the custom provider" };
    if (typeof value.customAuthEnvVar !== "string" || !CUSTOM_ENV_VAR_RE.test(value.customAuthEnvVar)) {
      return { ok: false, error: "customAuthEnvVar must match ^[A-Z_][A-Z0-9_]{1,63}$" };
    }
    preference.customAuthEnvVar = value.customAuthEnvVar;
  }
  return { ok: true, preference };
}

export function mergeProviderPreference(globalPref: ProviderPreference | undefined, projectPref: ProviderPreference | undefined): ProviderPreference {
  return {
    ...(globalPref ?? {}),
    ...(projectPref ?? {}),
    selectedModels: {
      ...((globalPref?.selectedModels) ?? {}),
      ...((projectPref?.selectedModels) ?? {}),
    },
  };
}

export function updateProviderPreference(settings: DashboardSettings, providerId: ProviderId, preference: ProviderPreference): DashboardSettings {
  const current = settings.providers[providerId] ?? {};
  return {
    schemaVersion: DASHBOARD_SETTINGS_SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    providers: {
      ...settings.providers,
      [providerId]: mergeProviderPreference(current, preference),
    },
    ...(settings.ui ? { ui: settings.ui } : {}),
  };
}

function envPresent(env: Record<string, string | undefined>, envVar: string | undefined): boolean {
  return !!envVar && typeof env[envVar] === "string" && env[envVar]!.length > 0;
}

function findExecutableOnPath(command: string, env: Record<string, string | undefined>): boolean {
  const rawPath = env.PATH ?? "";
  if (!rawPath) return false;
  for (const dir of rawPath.split(":")) {
    if (!dir) continue;
    try {
      accessSync(join(dir, command), constants.X_OK);
      return true;
    } catch {
      // Keep looking.
    }
  }
  return false;
}

export function buildProviderSettingsStatus(args: {
  projectName: string;
  globalSettings: DashboardSettings;
  projectSettings: DashboardSettings;
  globalPath: string;
  projectPath: string | null;
  env?: Record<string, string | undefined>;
}): ProviderSettingsStatus {
  const env = args.env ?? process.env;
  const providers = DASHBOARD_PROVIDER_IDS.map((providerId): ProviderStatusRow => {
    const provider = PROVIDER_REGISTRY[providerId];
    if (!provider) {
      throw new Error(`dashboard provider registry missing ${providerId}`);
    }
    const effective = mergeProviderPreference(args.globalSettings.providers[providerId], args.projectSettings.providers[providerId]);
    const enabled = effective.enabled !== false;
    const baseUrl = effective.baseUrl ?? provider.baseUrl ?? null;
    const selectedModels = effective.selectedModels ?? {};
    let envVar: string | null = provider.authEnvVar ?? null;
    let source: ProviderSecretStatus["source"] = "missing";
    let present = false;
    let executionPaths: ProviderExecutionPaths | undefined;

    if (providerId === "anthropic") {
      envVar = "ANTHROPIC_API_KEY";
      present = envPresent(env, envVar);
      source = present ? "env" : "missing";
      const cliAvailable = findExecutableOnPath("claude", env);
      executionPaths = {
        anthropicApi: { available: present, envVar },
        claudeCli: { available: cliAvailable },
      };
    } else if (providerId === "ollama") {
      envVar = null;
      present = true;
      source = "none";
    } else if (providerId === "custom") {
      envVar = effective.customAuthEnvVar ?? null;
      present = envPresent(env, envVar ?? undefined);
      source = present ? "env" : "missing";
    } else {
      present = envPresent(env, envVar ?? undefined);
      source = present ? "env" : "missing";
    }

    const configured =
      enabled && (
        providerId === "ollama"
          ? !!baseUrl
          : providerId === "anthropic"
            ? present || !!executionPaths?.claudeCli?.available
            : present
      );
    const setupHint = configured
      ? null
      : providerId === "custom" && !envVar
        ? "Configure a custom env var name, then restart the dashboard after changing process env."
        : envVar
          ? `Set ${envVar} in the dashboard server environment and restart the dashboard.`
          : "No API key is required; use Probe to check local availability.";

    const customAuthEnvVarNotSet =
      providerId === "custom" && !!effective.customAuthEnvVar && !present
        ? true
        : undefined;

    return {
      id: providerId,
      name: provider.name,
      apiCompatibility: provider.apiCompatibility,
      compatibility: provider.apiCompatibility === "anthropic" ? "Anthropic API / Claude harness" : "OpenAI-compatible",
      configured,
      enabled,
      secret: { present, source, envVar },
      baseUrl: baseUrl || null,
      models: provider.models.map((m) => m.id),
      selectedModels,
      ...(effective.customAuthEnvVar ? { customAuthEnvVar: effective.customAuthEnvVar } : {}),
      ...(customAuthEnvVarNotSet !== undefined ? { customAuthEnvVarNotSet } : {}),
      ...(executionPaths ? { executionPaths } : {}),
      setupHint,
    };
  });
  return {
    project: args.projectName,
    settings: { globalPath: args.globalPath, projectPath: args.projectPath },
    providers,
  };
}

/** Per-baseUrl last-probe timestamp for rate limiting (1 probe per 5 seconds). */
const probeLastCallMs = new Map<string, number>();
const PROBE_RATE_LIMIT_MS = 5_000;

export async function probeProvider(args: {
  providerId: ProviderId;
  baseUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<ProviderProbeResult> {
  if (args.providerId !== "ollama") {
    return {
      providerId: args.providerId,
      ok: false,
      baseUrl: args.baseUrl,
      message: "Only local Ollama probing is supported in this dashboard slice.",
    };
  }
  if (!isLoopbackProviderBaseUrl(args.baseUrl)) {
    return {
      providerId: args.providerId,
      ok: false,
      baseUrl: args.baseUrl,
      message: "Ollama probe only supports loopback base URLs.",
    };
  }
  const lastMs = probeLastCallMs.get(args.baseUrl);
  if (lastMs !== undefined && Date.now() - lastMs < PROBE_RATE_LIMIT_MS) {
    return {
      providerId: args.providerId,
      ok: false,
      baseUrl: args.baseUrl,
      message: "Probe rate-limited: please wait before probing again.",
    };
  }
  probeLastCallMs.set(args.baseUrl, Date.now());
  const fetchImpl = args.fetchImpl ?? fetch;
  const timeoutMs = args.timeoutMs ?? 700;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const url = new URL("/api/tags", args.baseUrl);
    const resp = await fetchImpl(url.toString(), { method: "GET", signal: controller.signal });
    return {
      providerId: args.providerId,
      ok: resp.ok,
      status: resp.status,
      baseUrl: args.baseUrl,
      message: resp.ok ? "Ollama is reachable." : `Ollama returned HTTP ${resp.status}.`,
    };
  } catch {
    return {
      providerId: args.providerId,
      ok: false,
      baseUrl: args.baseUrl,
      message: "Ollama is not reachable at the configured local URL.",
    };
  } finally {
    clearTimeout(timer);
  }
}
