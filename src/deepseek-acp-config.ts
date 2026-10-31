import { dshProfileId } from "./dsh-profile-ids.js";

/**
 * Operator-verified DeepSeek ACP record (V1 Slice 1).
 *
 * The DeepSeek Harness is reached over the Agent Client Protocol (JSON-RPC over
 * the agent's stdio). Aegis cannot know offline which executable and which ACP
 * revision an operator has qualified, so — like `codexVerified` — the operator
 * names them in policy (`deepseekVerified`) and, without that record, no
 * DeepSeek worker is admitted: real DeepSeek dispatch is disabled by default.
 *
 * The record pins three things, plus the profile it claims, all copied into the PolicyDecision (and so into
 * its integrity-protected id) at decision time:
 *   - the SHA-256 of the executable (checked again against the identity
 *     captured at approval);
 *   - the ACP `protocolVersion` the client negotiates and the agent must echo;
 *   - the argv that starts that executable in ACP stdio mode. It may contain the
 *     placeholder `{model}`, which the adapter replaces by the bound model id;
 *     when it does not, the model is not passed to the process and the adapter
 *     records no invoked model (the binding is then not request-asserted).
 *
 * This module only validates and projects the record. It verifies nothing about
 * DeepSeek itself.
 */

/**
 * The one script an interpreter executable is given (dsh is `node lib/bin.js`): absolute path and
 * SHA-256, both copied into the decision. Approving the interpreter never approves a script.
 */
export interface DeepseekLaunchEntry {
  readonly path: string;
  readonly sha256: string;
}

export interface DeepseekVerifiedRecord {
  readonly executableSha256: string;
  readonly acpProtocolVersion: number;
  readonly launchArgs: readonly string[];
  /**
   * Id of the Aegis-recognised Text/Consult configuration this launch claims to
   * be (see {@link DEEPSEEK_TEXT_PROFILES}). The executable digest, protocol
   * version and argv above are identity, not a tool boundary; this is the only
   * field that can make the record admissible, and only if Aegis knows the id.
   */
  readonly textProfile?: string;
  /** Wired, currently inadmissible (V1 Slice 3): the profile id for each native Profile. */
  readonly nativeProfiles?: { readonly review?: string; readonly implement?: string };
  /** Present exactly when the recognised profile launches through an interpreter (a dsh profile). */
  readonly launchEntry?: DeepseekLaunchEntry;
  /**
   * A dsh profile only: the dedicated, persistent DSH_HOME that holds the account login. Aegis passes the
   * path to the approved child and never reads anything in it.
   */
  readonly dshHome?: string;
}

/**
 * The DeepSeek configurations Aegis accepts as a no-tool Text/Consult Profile.
 *
 * A DeepSeek agent runs its own tools inside its own process, so neither the ACP
 * client capabilities Aegis advertises, nor a sandbox flag, nor the executable's
 * SHA-256 limits what it can do. Only a configuration whose tool surface has
 * been checked can be listed here, and the entry fixes the exact protocol
 * version and argv that were checked. The one real configuration is
 * `dsh-v0.2.1-rc.3/text_consult` (qualification `real`, by explicit operator
 * authorization); the dsh review and implement profiles are pinned but
 * unverified and are refused.
 *
 * The offline test fixture is also listed, labelled `offline_fixture_only`.
 * It is admissible ONLY when the process environment carries
 * `AEGIS_OFFLINE_FIXTURE_PROFILES=1` (the explicit offline-test input); in a
 * production environment a policy naming it is refused like any unverified
 * launch. Admission under that input proves Aegis behaviour offline and is never a
 * real qualification: the qualification label is derived from the profile id, and
 * "offline_fixture_only" is not "real". The agent's self-reported name is only a
 * mismatch check, not evidence of any tool boundary.
 */
export const DEEPSEEK_OFFLINE_FIXTURE_PROFILE = "aegis-offline-acp-fixture@v1" as const;

export type DeepseekProfileKind = "fixture" | "dsh";
export type DeepseekProfileName = "text_consult" | "review" | "implement";

export interface DeepseekTextProfile {
  /** Which ExecutionProfile this configuration serves: a review id can never serve implement. */
  readonly profile: DeepseekProfileName;
  readonly kind: DeepseekProfileKind;
  readonly acpProtocolVersion: number;
  readonly launchArgs: readonly string[];
  /** The executable is an interpreter and the record must name its entry script (`launchEntry`). */
  readonly interpreted?: boolean;
  /** The `agentInfo.name` the agent must report at `initialize`; absent when none is pinned. */
  readonly runtimeAgentName?: string;
  readonly qualification: Exclude<DeepseekQualification, "unqualified">;
}

/** The explicit offline-test input that makes `offline_fixture_only` profiles admissible. */
export const OFFLINE_FIXTURE_PROFILES_ENV = "AEGIS_OFFLINE_FIXTURE_PROFILES" as const;

/**
 * "real" is held by the dsh Text/Consult Profile only, by an explicit operator release. "pinned_static_unverified" is a configuration built from the
 * pinned dsh release (dsh-profile.ts): it exists in code, is checkable statically, and is NEVER
 * admissible until a real run has verified it and a source change lists it as real.
 */
export type DeepseekQualification = "real" | "offline_fixture_only" | "pinned_static_unverified" | "unqualified";

const DSH_LAUNCH = (profile: string): readonly string[] =>
  Object.freeze(["--profile", `aegis-${profile.replace("_", "-")}`, "--from-default-profile", "acp", "--patch", "{overlay}"]);

export const DEEPSEEK_TEXT_PROFILES: Readonly<Record<string, DeepseekTextProfile>> = Object.freeze({
  [DEEPSEEK_OFFLINE_FIXTURE_PROFILE]: Object.freeze({
    profile: "text_consult" as const,
    kind: "fixture" as const,
    acpProtocolVersion: 1,
    launchArgs: Object.freeze(["acp", "--model", "{model}"]),
    runtimeAgentName: "aegis-offline-acp-fixture",
    qualification: "offline_fixture_only" as const,
  }),
  ...Object.fromEntries((["text_consult", "review", "implement"] as const).map((profile) => [
    dshProfileId(profile),
    Object.freeze({
      profile,
      kind: "dsh" as const,
      interpreted: true,
      acpProtocolVersion: 1,
      launchArgs: DSH_LAUNCH(profile),
      // Text/Consult only, released by the operator after real runs on deepseek-account (two runs: no tool
      // calls, and the model reported no tools once plan-mode was disabled; the composed tree disables every
      // tool row). Review and Implement stay unreleased: their sandbox and permission behaviour is not verified.
      qualification: profile === "text_consult" ? ("real" as const) : ("pinned_static_unverified" as const),
    }),
  ])),
});

const WHY_UNVERIFIED = (name: string): string =>
  name === "text_consult" ? "Text/Consult" : name === "review" ? "Review" : "Implement";

/** The profile id a record names for `name`, if any. */
function namedProfileId(record: DeepseekVerifiedRecord, name: DeepseekProfileName): string | undefined {
  return name === "text_consult" ? record.textProfile : record.nativeProfiles?.[name];
}

/**
 * Why this record cannot serve `name`, or null when it can. A record passes only if it names a
 * profile Aegis recognises FOR THAT PROFILE AND matches its checked protocol version and argv
 * exactly, and the profile's qualification admits it: the offline fixture only under the explicit
 * offline-test input, a pinned-but-unverified dsh configuration never.
 */
export function deepseekProfileProblem(
  record: DeepseekVerifiedRecord,
  name: DeepseekProfileName,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const label = WHY_UNVERIFIED(name);
  const id = namedProfileId(record, name);
  if (id === undefined) {
    return `the DeepSeek ${label} tool boundary is unverified: deepseekVerified names no recognised ${name === "text_consult" ? "textProfile" : `nativeProfiles.${name}`}, ` +
      "and an executable digest, ACP protocol version and launch argv do not limit the agent's own tools";
  }
  const profile = Object.prototype.hasOwnProperty.call(DEEPSEEK_TEXT_PROFILES, id) ? DEEPSEEK_TEXT_PROFILES[id] : undefined;
  if (profile === undefined) {
    return `the DeepSeek ${label} tool boundary is unverified: "${id}" is not a configuration Aegis has verified`;
  }
  if (profile.profile !== name) {
    return `the DeepSeek ${label} tool boundary is unverified: "${id}" is a ${WHY_UNVERIFIED(profile.profile)} configuration, not a ${label} one`;
  }
  if (record.acpProtocolVersion !== profile.acpProtocolVersion ||
      JSON.stringify(record.launchArgs) !== JSON.stringify(profile.launchArgs)) {
    return `the DeepSeek ${label} tool boundary is unverified: the launch does not match the verified "${id}" configuration`;
  }
  if (profile.interpreted === true && record.launchEntry === undefined) {
    return `the DeepSeek ${label} tool boundary is unverified: "${id}" launches an interpreter, so the record must name its entry script (launchEntry) by absolute path and SHA-256; ` +
      "approving the interpreter does not approve a script";
  }
  if (profile.interpreted !== true && record.dshHome !== undefined) {
    return `the DeepSeek ${label} tool boundary is unverified: "${id}" runs the executable directly, so the record must not name a DSH_HOME`;
  }
  if (profile.interpreted !== true && record.launchEntry !== undefined) {
    return `the DeepSeek ${label} tool boundary is unverified: "${id}" runs the executable directly, so the record must not name an entry script`;
  }
  if (profile.qualification === "offline_fixture_only" && env[OFFLINE_FIXTURE_PROFILES_ENV] !== "1") {
    return `the DeepSeek ${label} tool boundary is unverified: "${id}" is an offline test fixture, ` +
      `not a real qualification, and is admissible only with ${OFFLINE_FIXTURE_PROFILES_ENV}=1`;
  }
  if (profile.qualification === "pinned_static_unverified") {
    return `the DeepSeek ${label} tool boundary is unverified: "${id}" is defined from the pinned dsh release but has not been verified in a real run; ` +
      "a static configuration or a --dump-config check is not a qualification, so it is not admissible";
  }
  return null;
}

/** Text/Consult, kept under its original name. */
export function deepseekTextProfileProblem(record: DeepseekVerifiedRecord, env: NodeJS.ProcessEnv = process.env): string | null {
  return deepseekProfileProblem(record, "text_consult", env);
}

/**
 * Why a persisted record is not admissible as a whole: it must name at least one profile, and
 * every profile it names must be admissible. (Which one a call needs is checked at dispatch.)
 */
export function deepseekRecordProblem(record: DeepseekVerifiedRecord, env: NodeJS.ProcessEnv = process.env): string | null {
  const named: DeepseekProfileName[] = [
    ...(record.textProfile !== undefined ? (["text_consult"] as const) : []),
    ...((["review", "implement"] as const).filter((n) => record.nativeProfiles?.[n] !== undefined)),
  ];
  if (named.length === 0) return deepseekTextProfileProblem(record, env);
  for (const name of named) {
    const problem = deepseekProfileProblem(record, name, env);
    if (problem !== null) return problem;
  }
  return null;
}

/** The qualification a record's text profile carries, derived from its id: never stored, never self-asserted. */
export function deepseekQualification(record: DeepseekVerifiedRecord, name: DeepseekProfileName = "text_consult"): DeepseekQualification {
  const id = namedProfileId(record, name);
  if (id === undefined || !Object.prototype.hasOwnProperty.call(DEEPSEEK_TEXT_PROFILES, id)) return "unqualified";
  return DEEPSEEK_TEXT_PROFILES[id]!.qualification;
}

/** The agent name a launch must report for `name`, or undefined when none is pinned. */
export function deepseekRuntimeAgentName(record: DeepseekVerifiedRecord, name: DeepseekProfileName = "text_consult"): string | undefined {
  const id = namedProfileId(record, name);
  return id !== undefined && Object.prototype.hasOwnProperty.call(DEEPSEEK_TEXT_PROFILES, id)
    ? DEEPSEEK_TEXT_PROFILES[id]!.runtimeAgentName
    : undefined;
}

/** The table entry a record names for `name`, when it names a known one. */
export function deepseekProfileEntry(record: DeepseekVerifiedRecord, name: DeepseekProfileName): DeepseekTextProfile | undefined {
  const id = namedProfileId(record, name);
  return id !== undefined && Object.prototype.hasOwnProperty.call(DEEPSEEK_TEXT_PROFILES, id) ? DEEPSEEK_TEXT_PROFILES[id] : undefined;
}

export const DEEPSEEK_MODEL_PLACEHOLDER = "{model}" as const;
const MAX_LAUNCH_ARGS = 32;
const MAX_LAUNCH_ARG_LENGTH = 512;
const SHA256_RE = /^[0-9a-f]{64}$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function isLaunchArgs(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length <= MAX_LAUNCH_ARGS &&
    value.every((arg) => typeof arg === "string" && arg.length <= MAX_LAUNCH_ARG_LENGTH && !arg.includes("\0"));
}

/** Structural check of a policy `deepseekVerified` record; null when it is unusable. */
export function parseDeepseekVerified(value: unknown): DeepseekVerifiedRecord | null {
  if (!isObject(value) || typeof value["executableSha256"] !== "string" || !SHA256_RE.test(value["executableSha256"])) return null;
  const version = value["acpProtocolVersion"];
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) return null;
  if (!isLaunchArgs(value["launchArgs"])) return null;
  const profile = value["textProfile"];
  if (profile !== undefined && (typeof profile !== "string" || profile.length === 0 || profile.length > 128)) return null;
  const native = value["nativeProfiles"];
  let nativeProfiles: { review?: string; implement?: string } | undefined;
  if (native !== undefined) {
    if (!isObject(native) || Object.keys(native).some((k) => k !== "review" && k !== "implement")) return null;
    nativeProfiles = {};
    for (const key of ["review", "implement"] as const) {
      const id = native[key];
      if (id === undefined) continue;
      if (typeof id !== "string" || id.length === 0 || id.length > 128) return null;
      nativeProfiles[key] = id;
    }
    if (Object.keys(nativeProfiles).length === 0) return null;
  }
  const entry = value["launchEntry"];
  let launchEntry: DeepseekLaunchEntry | undefined;
  if (entry !== undefined) {
    if (!isObject(entry) || Object.keys(entry).some((k) => k !== "path" && k !== "sha256")) return null;
    const path = entry["path"];
    const digest = entry["sha256"];
    if (typeof path !== "string" || path.length === 0 || path.length > 1024 || path.includes("\0") || !path.startsWith("/")) return null;
    if (typeof digest !== "string" || !SHA256_RE.test(digest)) return null;
    launchEntry = { path, sha256: digest };
  }
  const home = value["dshHome"];
  if (home !== undefined && (typeof home !== "string" || home.length === 0 || home.length > 1024 || home.includes("\0") || !home.startsWith("/"))) return null;
  return {
    executableSha256: value["executableSha256"],
    acpProtocolVersion: version,
    launchArgs: [...value["launchArgs"]],
    ...(profile !== undefined ? { textProfile: profile } : {}),
    ...(nativeProfiles !== undefined ? { nativeProfiles } : {}),
    ...(launchEntry !== undefined ? { launchEntry } : {}),
    ...(home !== undefined ? { dshHome: home } : {}),
  };
}

/** The record as carried by a PolicyDecision (`deepseekWorker`). */
export function deepseekWorkerFromVerified(record: DeepseekVerifiedRecord): DeepseekVerifiedRecord {
  return {
    executableSha256: record.executableSha256,
    acpProtocolVersion: record.acpProtocolVersion,
    launchArgs: [...record.launchArgs],
    ...(record.textProfile !== undefined ? { textProfile: record.textProfile } : {}),
    ...(record.nativeProfiles !== undefined ? { nativeProfiles: { ...record.nativeProfiles } } : {}),
    ...(record.launchEntry !== undefined ? { launchEntry: { ...record.launchEntry } } : {}),
    ...(record.dshHome !== undefined ? { dshHome: record.dshHome } : {}),
  };
}

/** Recheck a record read back from a persisted decision before it is used. */
export function isDeepseekWorkerRecord(value: unknown): value is DeepseekVerifiedRecord {
  return parseDeepseekVerified(value) !== null;
}

/** True when the process is told the bound model (so `{model}` appears in its argv). */
export function launchArgsBindModel(record: DeepseekVerifiedRecord): boolean {
  return record.launchArgs.some((arg) => arg.includes(DEEPSEEK_MODEL_PLACEHOLDER));
}

/** The exact argv (without argv[0]) for one DeepSeek ACP session. */
export function resolveDeepseekLaunchArgs(record: DeepseekVerifiedRecord, model: string): string[] {
  return record.launchArgs.map((arg) => arg.split(DEEPSEEK_MODEL_PLACEHOLDER).join(model));
}
