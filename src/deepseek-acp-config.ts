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
}

/**
 * The DeepSeek configurations Aegis accepts as a no-tool Text/Consult Profile.
 *
 * A DeepSeek agent runs its own tools inside its own process, so neither the ACP
 * client capabilities Aegis advertises, nor a sandbox flag, nor the executable's
 * SHA-256 limits what it can do. Only a configuration whose tool surface has
 * been checked can be listed here, and the entry fixes the exact protocol
 * version and argv that were checked. NO REAL DeepSeek configuration is listed:
 * the official rc.3 ACP/base configuration and its restricting profile have not
 * been verified, so every real DeepSeek launch is refused as Text/Consult.
 *
 * The one entry is the offline test fixture, labelled `offline_fixture_only`.
 * It is admissible ONLY when the process environment carries
 * `AEGIS_OFFLINE_FIXTURE_PROFILES=1` (the explicit offline-test input); in a
 * production environment a policy naming it is refused like any unverified
 * launch. Admission under that input proves Aegis behaviour offline and is never a
 * real qualification: the qualification label is derived from the profile id, and
 * "offline_fixture_only" is not "real". The agent's self-reported name is only a
 * mismatch check, not evidence of any tool boundary.
 */
export const DEEPSEEK_OFFLINE_FIXTURE_PROFILE = "aegis-offline-acp-fixture@v1" as const;

export interface DeepseekTextProfile {
  readonly acpProtocolVersion: number;
  readonly launchArgs: readonly string[];
  /** The `agentInfo.name` the agent must report at `initialize`. */
  readonly runtimeAgentName: string;
  readonly qualification: Exclude<DeepseekQualification, "unqualified">;
}

/** The explicit offline-test input that makes `offline_fixture_only` profiles admissible. */
export const OFFLINE_FIXTURE_PROFILES_ENV = "AEGIS_OFFLINE_FIXTURE_PROFILES" as const;

export type DeepseekQualification = "real" | "offline_fixture_only" | "unqualified";

export const DEEPSEEK_TEXT_PROFILES: Readonly<Record<string, DeepseekTextProfile>> = Object.freeze({
  [DEEPSEEK_OFFLINE_FIXTURE_PROFILE]: Object.freeze({
    acpProtocolVersion: 1,
    launchArgs: Object.freeze(["acp", "--model", "{model}"]),
    runtimeAgentName: "aegis-offline-acp-fixture",
    qualification: "offline_fixture_only",
  }),
});

/**
 * Why this record cannot run as Text/Consult, or null when it can. A record
 * passes only if it names a profile Aegis recognises AND matches that profile's
 * checked protocol version and argv exactly.
 */
export function deepseekTextProfileProblem(
  record: DeepseekVerifiedRecord,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (record.textProfile === undefined) {
    return "the DeepSeek Text/Consult tool boundary is unverified: deepseekVerified names no recognised textProfile, " +
      "and an executable digest, ACP protocol version and launch argv do not limit the agent's own tools";
  }
  const profile = Object.prototype.hasOwnProperty.call(DEEPSEEK_TEXT_PROFILES, record.textProfile)
    ? DEEPSEEK_TEXT_PROFILES[record.textProfile]
    : undefined;
  if (profile === undefined) {
    return `the DeepSeek Text/Consult tool boundary is unverified: textProfile "${record.textProfile}" is not a configuration Aegis has verified`;
  }
  if (record.acpProtocolVersion !== profile.acpProtocolVersion ||
      JSON.stringify(record.launchArgs) !== JSON.stringify(profile.launchArgs)) {
    return `the DeepSeek Text/Consult tool boundary is unverified: the launch does not match the verified "${record.textProfile}" configuration`;
  }
  if (profile.qualification === "offline_fixture_only" && env[OFFLINE_FIXTURE_PROFILES_ENV] !== "1") {
    return `the DeepSeek Text/Consult tool boundary is unverified: "${record.textProfile}" is an offline test fixture, ` +
      `not a real qualification, and is admissible only with ${OFFLINE_FIXTURE_PROFILES_ENV}=1`;
  }
  return null;
}

/** The qualification a record's profile carries, derived from its id: never stored, never self-asserted. */
export function deepseekQualification(record: DeepseekVerifiedRecord): DeepseekQualification {
  if (record.textProfile === undefined || !Object.prototype.hasOwnProperty.call(DEEPSEEK_TEXT_PROFILES, record.textProfile)) {
    return "unqualified";
  }
  return DEEPSEEK_TEXT_PROFILES[record.textProfile]!.qualification;
}

/** The agent name a launch must report, or undefined when the profile is unknown. */
export function deepseekRuntimeAgentName(record: DeepseekVerifiedRecord): string | undefined {
  return record.textProfile !== undefined && Object.prototype.hasOwnProperty.call(DEEPSEEK_TEXT_PROFILES, record.textProfile)
    ? DEEPSEEK_TEXT_PROFILES[record.textProfile]!.runtimeAgentName
    : undefined;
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
  return {
    executableSha256: value["executableSha256"],
    acpProtocolVersion: version,
    launchArgs: [...value["launchArgs"]],
    ...(profile !== undefined ? { textProfile: profile } : {}),
  };
}

/** The record as carried by a PolicyDecision (`deepseekWorker`). */
export function deepseekWorkerFromVerified(record: DeepseekVerifiedRecord): DeepseekVerifiedRecord {
  return {
    executableSha256: record.executableSha256,
    acpProtocolVersion: record.acpProtocolVersion,
    launchArgs: [...record.launchArgs],
    ...(record.textProfile !== undefined ? { textProfile: record.textProfile } : {}),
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
