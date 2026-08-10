/**
 * Local executor identity substrate (PKG-C2).
 *
 * Implements the LOCAL half of the identity model in
 * `docs/design/p0-b2-executor-identity-binding.md` §5-§6: resolve a requested
 * command ONCE to a canonical absolute path, capture the identity of the
 * object at that path from a held file descriptor, and compare a previously
 * captured identity against what is on disk now — fail closed, with a
 * structured code, on every discrepancy.
 *
 * SCOPE (deliberately narrow):
 *   - This module is a substrate. It is not wired into any production
 *     execution path yet; approval binding is PKG-C3 and enforced
 *     construction / pre-spawn revalidation are PKG-C4/C5.
 *   - It represents LOCAL executors only. Remote executor identity is a
 *     separate boundary (design §8, ADR-006 §3) and is not modelled here.
 *
 * WHAT IT PROVES (and does not):
 *   `verifyLocalExecutorIdentity` proves that *the object inspected at
 *   verification time* has the approved path, content, size and platform
 *   identity. It does NOT prove that the bytes subsequently executed are that
 *   same object: Node exposes no `fexecve`, so the interval between this
 *   verification and the kernel's `execve` pathname resolution remains open.
 *   That is residual R4-LOCAL (design §8, ADR-006 §2) — still a CANDIDATE
 *   boundary, not ratified, not closed. Nothing in this module may be
 *   described as eliminating it.
 *
 * SECRETS: identity material never contains a secret value. Secret-bearing
 * environment variables are bound by NAME only; their values are read at spawn
 * time by the caller and are never stored, serialized, hashed, or named in an
 * error message together with a value.
 */

import { createHash } from "crypto";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "fs";
import { delimiter, isAbsolute, join, resolve, sep } from "path";

// ─── Codes ───────────────────────────────────────────────────────────────────

/**
 * Structured outcome codes. `MATCH` is the only success value; every other
 * code is a fail-closed condition. The set intentionally distinguishes the
 * failure classes the later adversarial matrix must be able to assert on
 * individually (design §11, attack matrix B2-A3…A20).
 */
export type ExecutorIdentityCode =
  | "MATCH"
  | "PATH_MISMATCH"
  | "CONTENT_MISMATCH"
  | "SIZE_MISMATCH"
  | "PLATFORM_MISMATCH"
  | "ENVIRONMENT_MISMATCH"
  | "MISSING_OR_UNRESOLVABLE"
  | "NOT_REGULAR_FILE"
  | "COMMAND_UNRESOLVABLE"
  | "CAPABILITY_UNAVAILABLE"
  | "ENVIRONMENT_INVALID"
  | "UNSUPPORTED_EXECUTOR_FORMAT"
  | "DESCRIPTOR_MALFORMED";

/** Raised by capture-time operations, which fail closed by throwing. */
export class ExecutorIdentityError extends Error {
  constructor(readonly code: ExecutorIdentityCode, message: string) {
    super(`executor-identity: ${code}: ${message}`);
    this.name = "ExecutorIdentityError";
  }
}

// ─── Descriptor ──────────────────────────────────────────────────────────────

/**
 * The approved environment a local executor may run under.
 *
 * `values` holds variables whose exact value is authoritative (e.g. a pinned
 * minimal `PATH`). `secretNames` holds variables supplied by NAME only — the
 * value is resolved from the live environment at spawn time and never becomes
 * identity material. Both are stored sorted so the descriptor is canonical.
 */
export interface ApprovedEnvBinding {
  values: Record<string, string>;
  secretNames: string[];
}

/** Author-supplied form of an {@link ApprovedEnvBinding}. */
export interface ApprovedEnvSpec {
  values?: Record<string, string>;
  secretNames?: readonly string[];
}

/**
 * Canonical local executor identity.
 *
 * Field classes (design §5) — this is the ONLY representation; no parallel
 * descriptor may be introduced:
 *
 *   AUTHORITATIVE  kind, resolvedPath, contentSha256, sizeBytes, platform,
 *                  approvedEnv, approvedArgv0 (when present)
 *   DIAGNOSTIC     requestedCommand, resolvedAt
 *   NON-AUTHORITATIVE
 *                  statHint — a digest-cache key and evidence only. It is
 *                  deliberately excluded from the canonical material: an
 *                  ordinary upgrade changes dev/ino/mtime with no security
 *                  meaning (false alarm), and an attacker can preserve mtime
 *                  and size while changing bytes (false confidence).
 */
export interface LocalExecutorIdentity {
  kind: "local_cli";
  requestedCommand: string;
  resolvedPath: string;
  contentSha256: string;
  sizeBytes: number;
  platform: string;
  approvedEnv: ApprovedEnvBinding;
  approvedArgv0?: string;
  resolvedAt: string;
  statHint?: { dev: string; ino: string; mtimeMs: number };
}

/** The platform token this host presents. Authoritative — see design §5. */
export function currentPlatformToken(): string {
  return `${process.platform}-${process.arch}`;
}

// ─── Environment boundary ────────────────────────────────────────────────────

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Names whose VALUE must never be stored as identity material. A variable
 * matching this pattern has to be declared in `secretNames`; supplying it in
 * `values` is rejected rather than silently accepted, so a credential cannot
 * reach a decision record or an audit event by accident.
 */
const SECRET_NAME_RE = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i;

/**
 * FORBIDDEN_EXECUTION_AUTHORITY (PKG-C9, design §10-§14) — variables that can
 * introduce a SECOND code-loading, interpreter, or runtime-injection authority
 * into an already-approved executor process.
 *
 * This class is CATEGORICALLY forbidden for Phase 0: unlike the provider and
 * credential families (which the bridge strips from ambient inheritance but a
 * decision may legitimately re-admit — an API key is exactly what
 * `secretNames` is for), nothing here may be approved. Approving `LD_PRELOAD`
 * would re-open by configuration the authority the approved image binding
 * exists to close, so a binding that names one fails closed at capture rather
 * than being silently dropped later (§16).
 *
 * Every entry is a code- or option-injection vector, not merely a path hint:
 *   · `DYLD_*`  — macOS loader: INSERT_LIBRARIES injects a library before main,
 *                 LIBRARY_PATH / FRAMEWORK_PATH redirect resolution. The whole
 *                 prefix is loader-owned, so the prefix is the rule. Aegis does
 *                 not rely on the OS hardened runtime stripping these (§13).
 *   · `LD_*`    — ELF loader: PRELOAD, LIBRARY_PATH, AUDIT. Prefix, same reason.
 *   · `NODE_OPTIONS` / `NODE_PATH` / `NODE_REPL_EXTERNAL_MODULE` — the approved
 *                 CLI is a Node-derived image, and `--require` / `--import` in
 *                 NODE_OPTIONS run attacker code before its entry point.
 *                 Enumerated rather than `^NODE_`: `NODE_ENV` is ordinary app
 *                 configuration carrying no execution authority.
 *   · `NODE_EXTRA_CA_CERTS` — injects a TLS trust anchor: transport authority.
 *   · shell init — `BASH_ENV` / `ENV` source a file into a non-interactive
 *                 shell; `SHELLOPTS` / `BASHOPTS` set options; `IFS` and
 *                 `CDPATH` redirect word-splitting and `cd` inside any script
 *                 in the chain.
 *   · other runtimes — the PYTHON, PERL5, RUBY, GEM and JAVA families plus
 *                 CLASSPATH are module search paths and option/agent injection
 *                 points. They cannot
 *                 affect the current native executor, but they cost nothing to
 *                 refuse and keep the policy robust if the approved image ever
 *                 changes runtime. They are listed, not guessed at.
 *
 * Reviewed and deliberately EXCLUDED: `NODE_ENV` (app config), `DENO_DIR` and
 * `BUN_INSTALL` (cache/install directories with no injection semantics), and
 * `PATH` — see PATH-BOUNDARY.md: PATH cannot move the approved executable
 * (C4 spawns the verified absolute path) and, with script executors now
 * refused, no longer selects an interpreter either, while the approved CLI
 * genuinely needs it to find its own auxiliary tools.
 */
const FORBIDDEN_EXECUTION_AUTHORITY_ENV_PATTERNS: readonly RegExp[] = [
  /^DYLD_/i,
  /^LD_/i,
  /^NODE_OPTIONS$/i,
  /^NODE_PATH$/i,
  /^NODE_REPL_EXTERNAL_MODULE$/i,
  /^NODE_EXTRA_CA_CERTS$/i,
  /^BASH_ENV$/i,
  /^ENV$/i,
  /^SHELLOPTS$/i,
  /^BASHOPTS$/i,
  /^IFS$/i,
  /^CDPATH$/i,
  /^PYTHON(PATH|STARTUP|HOME)$/i,
  /^PERL5(LIB|OPT)$/i,
  /^RUBY(LIB|OPT)$/i,
  /^GEM_(HOME|PATH)$/i,
  /^(JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS|_JAVA_OPTIONS|CLASSPATH)$/i,
];

/**
 * Does this variable name carry a second execution authority (code loading,
 * interpreter selection, or runtime option injection)?
 *
 * Such a variable may never be inherited by a protected child and may never be
 * bound by an approved environment — see the class comment above.
 */
export function isForbiddenExecutionAuthorityEnvName(name: string): boolean {
  return FORBIDDEN_EXECUTION_AUTHORITY_ENV_PATTERNS.some(re => re.test(name));
}

function sortedEntries(record: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * Normalise and validate an approved-environment spec. Fails closed on an
 * invalid name, on a name declared in both halves, and on a secret-bearing
 * name whose value was supplied inline.
 */
export function captureApprovedEnv(spec: ApprovedEnvSpec = {}): ApprovedEnvBinding {
  const values = spec.values ?? {};
  const secretNames = [...(spec.secretNames ?? [])];

  for (const name of [...Object.keys(values), ...secretNames]) {
    if (!ENV_NAME_RE.test(name)) {
      throw new ExecutorIdentityError("ENVIRONMENT_INVALID", `invalid environment variable name "${name}"`);
    }
    // C9 §16/§17: the execution-authority class is categorically forbidden, so
    // it is refused HERE — at the only place a binding is constructed — rather
    // than stripped at spawn while the decision still claims to authorize it.
    // Secret status does not exempt a name: being a credential does not make
    // `LD_PRELOAD` safe to inject (§17).
    if (isForbiddenExecutionAuthorityEnvName(name)) {
      throw new ExecutorIdentityError(
        "ENVIRONMENT_INVALID",
        `environment variable "${name}" carries a second execution authority ` +
          "(code loading, interpreter selection or runtime option injection) and " +
          "cannot be approved for a protected executor"
      );
    }
  }
  for (const name of secretNames) {
    if (name in values) {
      throw new ExecutorIdentityError(
        "ENVIRONMENT_INVALID",
        `environment variable "${name}" is declared both by value and by name`
      );
    }
  }
  for (const name of Object.keys(values)) {
    if (SECRET_NAME_RE.test(name)) {
      throw new ExecutorIdentityError(
        "ENVIRONMENT_INVALID",
        `environment variable "${name}" is secret-bearing and must be bound by name, not by value`
      );
    }
  }
  const duplicateSecret = secretNames.find((n, i) => secretNames.indexOf(n) !== i);
  if (duplicateSecret !== undefined) {
    throw new ExecutorIdentityError(
      "ENVIRONMENT_INVALID",
      `environment variable "${duplicateSecret}" is declared more than once`
    );
  }

  return {
    values: sortedEntries(values),
    secretNames: [...secretNames].sort((a, b) => a.localeCompare(b)),
  };
}

/**
 * Build the concrete child environment from an approved binding: the exact
 * approved values, plus each secret-bound variable read from `source` at call
 * time. A declared secret that is absent from `source` fails closed — the
 * child never starts with a silently missing credential.
 *
 * The returned object is the caller's to pass to `spawn`; it is never stored.
 */
export function resolveApprovedEnv(
  binding: ApprovedEnvBinding,
  source: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const env: Record<string, string> = { ...binding.values };
  for (const name of binding.secretNames) {
    const value = source[name];
    if (value === undefined || value === "") {
      throw new ExecutorIdentityError(
        "ENVIRONMENT_MISMATCH",
        `approved environment variable "${name}" is not set in the current environment`
      );
    }
    env[name] = value;
  }
  return env;
}

/**
 * Compare two approved-environment bindings. Only names and non-secret values
 * participate; no value is echoed into the reason string.
 */
function compareApprovedEnv(expected: ApprovedEnvBinding, observed: ApprovedEnvBinding): string | null {
  const expectedNames = [...Object.keys(expected.values), ...expected.secretNames].sort();
  const observedNames = [...Object.keys(observed.values), ...observed.secretNames].sort();
  if (expectedNames.join("\0") !== observedNames.join("\0")) {
    return "approved environment variable set differs";
  }
  if (expected.secretNames.join("\0") !== observed.secretNames.join("\0")) {
    return "secret-bound environment variable set differs";
  }
  for (const [name, value] of Object.entries(expected.values)) {
    if (observed.values[name] !== value) {
      return `approved value for environment variable "${name}" differs`;
    }
  }
  return null;
}

// ─── Safe inspection ─────────────────────────────────────────────────────────

const HASH_CHUNK_BYTES = 64 * 1024;

/**
 * Require `O_NOFOLLOW` before any executable is opened.
 *
 * ADR-004 §7's matrix is the vocabulary here, not its scope (that ADR governs
 * the S1 filesystem domains, not the executor image — design §8): where the
 * constant or its semantics are unavailable the operation fails closed naming
 * the capability, and there is no plain-open fallback. `O_NOFOLLOW` is not
 * defined on win32, so this is the fail-closed path there — the module does
 * not choose a product platform matrix, it refuses to inspect an executable it
 * cannot inspect safely.
 */
function requireNoFollow(): number {
  const flag = fsConstants.O_NOFOLLOW;
  if (typeof flag !== "number" || flag === 0) {
    throw new ExecutorIdentityError(
      "CAPABILITY_UNAVAILABLE",
      "O_NOFOLLOW is unavailable on this runtime — refusing to inspect an executable without it"
    );
  }
  return flag;
}

interface InspectedFile {
  contentSha256: string;
  sizeBytes: number;
  statHint: { dev: string; ino: string; mtimeMs: number } | undefined;
}

function errnoOf(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err
    ? String((err as { code: unknown }).code)
    : undefined;
}

/**
 * Open an absolute path with `O_RDONLY | O_NOFOLLOW`, prove the OPENED object
 * is a regular file, and hash it from that same descriptor.
 *
 * Everything is read through the descriptor: the path is resolved exactly
 * once, by this `open`. A replacement of the pathname after the open cannot
 * change what is hashed or what `fstat` reports, so size and content always
 * describe one object. What the kernel later resolves for `execve` is outside
 * this contract — R4-LOCAL.
 */
function inspectExecutableByDescriptor(absolutePath: string): InspectedFile {
  const noFollow = requireNoFollow();
  let fd: number;
  try {
    fd = openSync(absolutePath, fsConstants.O_RDONLY | noFollow);
  } catch (err) {
    const code = errnoOf(err);
    if (code === "ELOOP") {
      throw new ExecutorIdentityError(
        "PATH_MISMATCH",
        `${absolutePath} is a symbolic link — the approved identity names a resolved object`
      );
    }
    if (code === "EISDIR") {
      throw new ExecutorIdentityError("NOT_REGULAR_FILE", `${absolutePath} is a directory`);
    }
    throw new ExecutorIdentityError(
      "MISSING_OR_UNRESOLVABLE",
      `${absolutePath} could not be opened for inspection${code ? ` (${code})` : ""}`
    );
  }

  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) {
      throw new ExecutorIdentityError(
        "NOT_REGULAR_FILE",
        `${absolutePath} is not a regular file`
      );
    }

    // ── C9 / HD-B2-4: script executors are not an authorized class ──────────
    // The interpreter a shebang selects is a SECOND executable identity that
    // this descriptor does not bind, so an image whose execution semantics
    // require one is refused outright — the seam is removed by excluding the
    // class, not by recursively binding the interpreter.
    //
    // Read from THIS descriptor, the one the authoritative digest is taken
    // from, so classification and identity always describe one object: no
    // second open, no PATH lookup, no reliance on filename, extension or the
    // executable bit. The explicit position-0 read leaves the file pointer
    // untouched (Node reads at `position` without advancing it), so the digest
    // below still covers the whole file from byte 0.
    //
    // Both forms are refused. `#!/usr/bin/env sh` resolves its interpreter
    // through the child's PATH (the B2-A25 exploit); `#!/bin/sh` does not, but
    // its interpreter is equally unbound (HD-B2-4). Two bytes are sufficient
    // and exact: no executable-format parsing is introduced (§7).
    const marker = Buffer.allocUnsafe(2);
    const markerRead = readSync(fd, marker, 0, 2, 0);
    if (markerRead >= 2 && marker[0] === 0x23 && marker[1] === 0x21) {
      throw new ExecutorIdentityError(
        "UNSUPPORTED_EXECUTOR_FORMAT",
        `${absolutePath} is a script: its "#!" interpreter is a second executable ` +
          "identity that is not bound by this descriptor, and script executors are " +
          "outside the authorized Phase-0 executor class (HD-B2-4)"
      );
    }

    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let sizeBytes = 0;
    for (;;) {
      let read: number;
      try {
        read = readSync(fd, buffer, 0, HASH_CHUNK_BYTES, null);
      } catch (err) {
        const code = errnoOf(err);
        if (code === "EISDIR") {
          throw new ExecutorIdentityError("NOT_REGULAR_FILE", `${absolutePath} is not a regular file`);
        }
        throw new ExecutorIdentityError(
          "MISSING_OR_UNRESOLVABLE",
          `${absolutePath} could not be read for inspection${code ? ` (${code})` : ""}`
        );
      }
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
      sizeBytes += read;
    }

    // `ino === 0n` means the filesystem reports no usable inode. The hint is
    // non-authoritative, so it is simply omitted rather than failing the
    // capture: nothing in this identity depends on dev/ino.
    const statHint =
      st.ino === 0n
        ? undefined
        : { dev: String(st.dev), ino: String(st.ino), mtimeMs: Number(st.mtimeMs) };

    return { contentSha256: hash.digest("hex"), sizeBytes, statHint };
  } finally {
    closeSync(fd);
  }
}

// ─── Resolution ──────────────────────────────────────────────────────────────

export interface ResolveLocalExecutorRequest {
  /** What the operator asked for: a bare command name, or a relative/absolute path. */
  command: string;
  /** Approved child environment (design §5). Defaults to an empty binding. */
  approvedEnv?: ApprovedEnvSpec;
  /** Explicit `argv[0]` for CLIs that branch on it. Omitted unless required. */
  argv0?: string;
  /** Environment used ONLY for the approval-time PATH lookup. */
  env?: NodeJS.ProcessEnv;
  /** Base for a relative candidate. Defaults to the process cwd. */
  cwd?: string;
  /** Injected clock, so descriptor generation is deterministic under test. */
  now?: () => Date;
}

function isExecutableRegularFile(candidate: string): boolean {
  try {
    const st = statSync(candidate);
    if (!st.isFile()) return false;
  } catch {
    return false;
  }
  try {
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve a bare command name against a PATH string.
 *
 * PATH lookup is permitted ONLY here, at approval time, and only to PRODUCE an
 * absolute path (design §3, §6 T2). Relative and empty PATH entries are
 * skipped rather than honoured: a cwd-dependent entry would make the resolved
 * identity depend on where Aegis happened to be running.
 */
function lookupOnPath(command: string, pathValue: string | undefined): string | null {
  if (!pathValue) return null;
  for (const entry of pathValue.split(delimiter)) {
    if (entry.length === 0 || !isAbsolute(entry)) continue;
    const candidate = join(entry, command);
    if (isExecutableRegularFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolve a requested command to ONE canonical absolute path and capture the
 * identity of the object there.
 *
 * Direction (design §3 principle 1, §6 T2):
 *   requested logical command → resolve once → canonical absolute path →
 *   capture identity FROM THAT OBJECT.
 *
 * A bare name or a relative path is acceptable as INPUT and never as stored
 * identity: the descriptor only ever carries a `realpath`-canonical absolute
 * path. Every resolution or inspection failure throws — capture fails closed.
 */
export function resolveLocalExecutorIdentity(
  request: ResolveLocalExecutorRequest
): LocalExecutorIdentity {
  const command = request.command;
  if (typeof command !== "string" || command.trim().length === 0) {
    throw new ExecutorIdentityError("COMMAND_UNRESOLVABLE", "no command was supplied");
  }

  const env = request.env ?? process.env;
  const cwd = request.cwd ?? process.cwd();
  const hasSeparator = command.includes(sep) || command.includes("/");

  let candidate: string | null;
  if (isAbsolute(command)) {
    candidate = command;
  } else if (hasSeparator) {
    candidate = resolve(cwd, command);
  } else {
    candidate = lookupOnPath(command, env.PATH ?? env.Path);
    if (candidate === null) {
      throw new ExecutorIdentityError(
        "COMMAND_UNRESOLVABLE",
        `"${command}" was not found as an executable file on PATH`
      );
    }
  }

  let resolvedPath: string;
  try {
    resolvedPath = realpathSync(candidate);
  } catch (err) {
    const code = errnoOf(err);
    throw new ExecutorIdentityError(
      "MISSING_OR_UNRESOLVABLE",
      `"${command}" resolved to ${candidate}, which does not exist or cannot be canonicalized${code ? ` (${code})` : ""}`
    );
  }
  if (!isAbsolute(resolvedPath)) {
    // Defensive: realpath is absolute by contract. A non-absolute result would
    // mean the identity is cwd-dependent, which must never be stored.
    throw new ExecutorIdentityError(
      "PATH_MISMATCH",
      `resolved path for "${command}" is not absolute`
    );
  }

  const inspected = inspectExecutableByDescriptor(resolvedPath);
  const now = request.now ? request.now() : new Date();

  return {
    kind: "local_cli",
    requestedCommand: command,
    resolvedPath,
    contentSha256: inspected.contentSha256,
    sizeBytes: inspected.sizeBytes,
    platform: currentPlatformToken(),
    approvedEnv: captureApprovedEnv(request.approvedEnv),
    ...(request.argv0 !== undefined ? { approvedArgv0: request.argv0 } : {}),
    resolvedAt: now.toISOString(),
    ...(inspected.statHint ? { statHint: inspected.statHint } : {}),
  };
}

// ─── Structural validation ───────────────────────────────────────────────────

export type ExecutorIdentityValidation =
  | { ok: true; identity: LocalExecutorIdentity }
  | { ok: false; code: "DESCRIPTOR_MALFORMED"; reason: string };

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * Validate an untrusted descriptor's shape. A descriptor that is absent,
 * malformed, or missing any authoritative field is rejected — never defaulted.
 * PKG-C3 will make the field mandatory on the decision for the same reason:
 * an omitted identity must be `decision_incomplete`, not an implicit pass.
 */
export function validateExecutorIdentity(raw: unknown): ExecutorIdentityValidation {
  const bad = (reason: string): ExecutorIdentityValidation =>
    ({ ok: false, code: "DESCRIPTOR_MALFORMED", reason });

  if (typeof raw !== "object" || raw === null) return bad("descriptor is not an object");
  const d = raw as Record<string, unknown>;

  if (d.kind !== "local_cli") return bad(`unsupported executor kind ${JSON.stringify(d.kind)}`);
  if (typeof d.resolvedPath !== "string" || !isAbsolute(d.resolvedPath)) {
    return bad("resolvedPath is absent or not an absolute path");
  }
  if (typeof d.contentSha256 !== "string" || !SHA256_HEX_RE.test(d.contentSha256)) {
    return bad("contentSha256 is absent or not a sha-256 hex digest");
  }
  if (typeof d.sizeBytes !== "number" || !Number.isInteger(d.sizeBytes) || d.sizeBytes < 0) {
    return bad("sizeBytes is absent or not a non-negative integer");
  }
  if (typeof d.platform !== "string" || d.platform.length === 0) {
    return bad("platform is absent or empty");
  }
  if (typeof d.requestedCommand !== "string" || d.requestedCommand.length === 0) {
    return bad("requestedCommand is absent or empty");
  }
  if (typeof d.resolvedAt !== "string" || d.resolvedAt.length === 0) {
    return bad("resolvedAt is absent or empty");
  }
  // `null` is accepted for the optional fields so a serialized descriptor
  // round-trips: `serializeExecutorIdentity` normalizes "absent" to null, and
  // `canonicalExecutorIdentityMaterial` treats null and undefined identically.
  if (d.approvedArgv0 !== undefined && d.approvedArgv0 !== null && typeof d.approvedArgv0 !== "string") {
    return bad("approvedArgv0 is present but not a string");
  }
  if (d.statHint !== undefined && d.statHint !== null && typeof d.statHint !== "object") {
    return bad("statHint is present but not an object");
  }

  const envRaw = d.approvedEnv;
  if (typeof envRaw !== "object" || envRaw === null) return bad("approvedEnv is absent or not an object");
  const envRec = envRaw as Record<string, unknown>;
  if (typeof envRec.values !== "object" || envRec.values === null || Array.isArray(envRec.values)) {
    return bad("approvedEnv.values is absent or not an object");
  }
  if (!Array.isArray(envRec.secretNames) || envRec.secretNames.some(n => typeof n !== "string")) {
    return bad("approvedEnv.secretNames is absent or not a string array");
  }
  for (const [name, value] of Object.entries(envRec.values as Record<string, unknown>)) {
    if (typeof value !== "string") return bad(`approvedEnv.values["${name}"] is not a string`);
    if (SECRET_NAME_RE.test(name)) {
      return bad(`approvedEnv.values carries secret-bearing variable "${name}" by value`);
    }
  }
  // C9: a descriptor read back from disk never passed through
  // `captureApprovedEnv`, so the categorical execution-authority refusal is
  // repeated here. A persisted decision naming one of these is malformed, not
  // merely something to strip at spawn.
  for (const name of [
    ...Object.keys(envRec.values as Record<string, unknown>),
    ...(envRec.secretNames as string[]),
  ]) {
    if (isForbiddenExecutionAuthorityEnvName(name)) {
      return bad(`approvedEnv binds execution-authority variable "${name}", which cannot be approved`);
    }
  }

  return { ok: true, identity: d as unknown as LocalExecutorIdentity };
}

// ─── Canonical representation ────────────────────────────────────────────────

/**
 * The AUTHORITATIVE material of an identity, key-sorted and free of diagnostic
 * fields. This is what PKG-C3 will feed into the existing `computeDecisionId`
 * material — it is NOT itself hashed here, so no second identity authority and
 * no second plan hash is created (design §7).
 */
export function canonicalExecutorIdentityMaterial(identity: LocalExecutorIdentity): Record<string, unknown> {
  return {
    approvedArgv0: identity.approvedArgv0 ?? null,
    approvedEnv: {
      secretNames: [...identity.approvedEnv.secretNames].sort((a, b) => a.localeCompare(b)),
      values: sortedEntries(identity.approvedEnv.values),
    },
    contentSha256: identity.contentSha256,
    kind: identity.kind,
    platform: identity.platform,
    resolvedPath: identity.resolvedPath,
    sizeBytes: identity.sizeBytes,
  };
}

/**
 * Deterministic serialization of the FULL descriptor (authoritative plus
 * diagnostic). Key order is fixed, so two captures of one unchanged executable
 * serialize identically apart from `resolvedAt` and `statHint`.
 */
export function serializeExecutorIdentity(identity: LocalExecutorIdentity): string {
  return JSON.stringify({
    ...canonicalExecutorIdentityMaterial(identity),
    requestedCommand: identity.requestedCommand,
    resolvedAt: identity.resolvedAt,
    statHint: identity.statHint
      ? { dev: identity.statHint.dev, ino: identity.statHint.ino, mtimeMs: identity.statHint.mtimeMs }
      : null,
  });
}

// ─── Verification ────────────────────────────────────────────────────────────

export interface VerifyExecutorIdentityOptions {
  /**
   * Expected approved environment. Supplied when the caller holds a second
   * copy of the binding (e.g. from the runtime context) and wants it proven
   * equal to the descriptor's.
   */
  expectedEnv?: ApprovedEnvBinding;
  /** Platform token to compare against. Defaults to this host's. */
  platform?: string;
}

export type ExecutorIdentityVerification =
  | {
      ok: true;
      code: "MATCH";
      resolvedPath: string;
      contentSha256: string;
      sizeBytes: number;
      platform: string;
      verifiedAt: string;
    }
  | {
      ok: false;
      code: Exclude<ExecutorIdentityCode, "MATCH">;
      reason: string;
      resolvedPath: string | null;
      verifiedAt: string;
    };

/**
 * Compare an approved identity against what is on disk NOW. The single
 * fail-closed comparison used later by approval binding (C3), pre-spawn
 * revalidation (C5) and audit evidence.
 *
 * Check order is fixed and first-match-wins, cheapest and most deterministic
 * first, so a given discrepancy always yields the same code:
 *
 *   1. descriptor shape          → DESCRIPTOR_MALFORMED
 *   2. platform                  → PLATFORM_MISMATCH
 *   3. approved environment      → ENVIRONMENT_MISMATCH
 *   4. path is still that path   → PATH_MISMATCH
 *   5. open (O_NOFOLLOW)         → MISSING_OR_UNRESOLVABLE / PATH_MISMATCH / CAPABILITY_UNAVAILABLE
 *   6. regular file              → NOT_REGULAR_FILE
 *   7. executor class (no "#!")  → UNSUPPORTED_EXECUTOR_FORMAT
 *   8. size                      → SIZE_MISMATCH
 *   9. content digest            → CONTENT_MISMATCH
 *
 * Step 7 is why an image that becomes a script after approval cannot execute
 * even though approval already refused the class (C9 §9): the class is proven
 * from the descriptor at every verification, not trusted from the record.
 *
 * No secret value and no file content ever appears in `reason`.
 */
export function verifyLocalExecutorIdentity(
  approved: unknown,
  options: VerifyExecutorIdentityOptions = {}
): ExecutorIdentityVerification {
  const verifiedAt = new Date().toISOString();
  const fail = (
    code: Exclude<ExecutorIdentityCode, "MATCH">,
    reason: string,
    resolvedPath: string | null
  ): ExecutorIdentityVerification => ({ ok: false, code, reason, resolvedPath, verifiedAt });

  const validation = validateExecutorIdentity(approved);
  if (!validation.ok) return fail("DESCRIPTOR_MALFORMED", validation.reason, null);
  const identity = validation.identity;

  const expectedPlatform = options.platform ?? currentPlatformToken();
  if (identity.platform !== expectedPlatform) {
    return fail(
      "PLATFORM_MISMATCH",
      `approved identity was captured on "${identity.platform}", this host is "${expectedPlatform}"`,
      identity.resolvedPath
    );
  }

  if (options.expectedEnv) {
    const envDiff = compareApprovedEnv(options.expectedEnv, identity.approvedEnv);
    if (envDiff !== null) return fail("ENVIRONMENT_MISMATCH", envDiff, identity.resolvedPath);
  }

  let currentReal: string;
  try {
    currentReal = realpathSync(identity.resolvedPath);
  } catch (err) {
    const code = errnoOf(err);
    return fail(
      "MISSING_OR_UNRESOLVABLE",
      `approved path is absent or cannot be canonicalized${code ? ` (${code})` : ""}`,
      identity.resolvedPath
    );
  }
  if (currentReal !== identity.resolvedPath) {
    return fail(
      "PATH_MISMATCH",
      "approved path no longer canonicalizes to itself — it has become a link or been relocated",
      identity.resolvedPath
    );
  }

  let inspected: InspectedFile;
  try {
    inspected = inspectExecutableByDescriptor(identity.resolvedPath);
  } catch (err) {
    if (err instanceof ExecutorIdentityError) {
      return fail(err.code as Exclude<ExecutorIdentityCode, "MATCH">, err.message, identity.resolvedPath);
    }
    return fail("MISSING_OR_UNRESOLVABLE", "approved executable could not be inspected", identity.resolvedPath);
  }

  if (inspected.sizeBytes !== identity.sizeBytes) {
    return fail(
      "SIZE_MISMATCH",
      `approved size ${identity.sizeBytes} bytes, observed ${inspected.sizeBytes} bytes`,
      identity.resolvedPath
    );
  }
  if (inspected.contentSha256 !== identity.contentSha256) {
    return fail(
      "CONTENT_MISMATCH",
      "approved executable content digest does not match the object at the approved path",
      identity.resolvedPath
    );
  }

  return {
    ok: true,
    code: "MATCH",
    resolvedPath: identity.resolvedPath,
    contentSha256: identity.contentSha256,
    sizeBytes: identity.sizeBytes,
    platform: identity.platform,
    verifiedAt,
  };
}
