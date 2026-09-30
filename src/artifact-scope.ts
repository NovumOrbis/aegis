/**
 * PA-8 — declared artifact scope rules (pure, dependency-free).
 *
 * The planner contract, parser, graph validation, runtime, and read-side
 * projections all apply these predicates, so there is one definition of:
 *
 *   - the plan-format discriminator (`planVersion`) classification;
 *   - canonical repository-relative artifact paths and scopes;
 *   - the `declared_artifacts_snapshot` manifest shape and failure statuses;
 *   - the strict text policy applied to captured bytes;
 *   - the operator wording for the historical captured subject.
 *
 * It deliberately imports nothing, so the planner contract can depend on it
 * without a cycle. Digests, capture, storage, admission, and receipt checks
 * live in `artifact-subject.ts`.
 *
 * Semantic (X1, historical captured subject): a VERIFIED v3 implement node
 * means an independent reviewer passed the exact bytes of every declared file
 * as captured after worker completion and before NODE_COMPLETED. It says
 * nothing about the current working tree, undeclared writes, or the whole
 * repository.
 */

// ─── Plan-format discriminator ───────────────────────────────────────────────

/** Planner format that declares artifact scope for implement nodes. */
export const ARTIFACT_PLAN_VERSION = 3 as const;
/** Explicit historical planner format (response-only verification). */
export const LEGACY_PLAN_VERSION = 2 as const;

export type PlanVersionClass = "legacy" | "v3" | "unknown";

/**
 * Classify a plan-format discriminator. Absent and explicit 2 are the
 * historical response-only format; 3 is artifact-bound; anything else is an
 * unknown format and must fail closed.
 */
export function classifyPlanVersion(value: unknown): PlanVersionClass {
  if (value === undefined) return "legacy";
  if (value === LEGACY_PLAN_VERSION) return "legacy";
  if (value === ARTIFACT_PLAN_VERSION) return "v3";
  return "unknown";
}

// ─── Artifact path and scope rules ───────────────────────────────────────────

/** Deterministic bound on the number of declared artifacts per implement node. */
export const MAX_DECLARED_ARTIFACTS = 32;
/** Bound on one declared path, in UTF-8 bytes. */
export const MAX_ARTIFACT_PATH_BYTES = 512;
/** Bound on one path component, in UTF-8 bytes (common filesystem NAME_MAX). */
export const MAX_ARTIFACT_COMPONENT_BYTES = 255;

/** Non-locale ordering by UTF-16 code units. Never `localeCompare`. */
export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * Why `value` is not a canonical repository-relative POSIX artifact path, or
 * null when it is. Nothing is normalized: a non-canonical spelling is refused
 * rather than rewritten, so the approved string is exactly the captured path.
 */
export function artifactPathError(value: unknown): string | null {
  if (typeof value !== "string") return "artifact path must be a string";
  if (value.length === 0) return "artifact path must not be empty";
  if (Buffer.byteLength(value, "utf8") > MAX_ARTIFACT_PATH_BYTES) {
    return `artifact path exceeds ${MAX_ARTIFACT_PATH_BYTES} bytes`;
  }
  if (CONTROL_CHARS.test(value)) return "artifact path contains a NUL or control character";
  if (value.includes("\\")) return "artifact path must use POSIX separators (no backslash)";
  if (value.startsWith("/")) return "artifact path must be repository-relative, not absolute";
  if (/^[A-Za-z]:/.test(value)) return "artifact path must not carry a drive prefix";
  if (value.endsWith("/")) return "artifact path must not end with a separator";
  for (const component of value.split("/")) {
    if (component.length === 0) return "artifact path must not contain an empty component";
    if (component === ".") return "artifact path must not contain a \".\" component";
    if (component === "..") return "artifact path must not contain a \"..\" component";
    if (Buffer.byteLength(component, "utf8") > MAX_ARTIFACT_COMPONENT_BYTES) {
      return `artifact path component exceeds ${MAX_ARTIFACT_COMPONENT_BYTES} bytes`;
    }
  }
  // A lone surrogate cannot be represented in the UTF-8 filesystem name the
  // path is compared against; refuse rather than let the encoder replace it.
  if (Buffer.from(value, "utf8").toString("utf8") !== value) {
    return "artifact path is not well-formed Unicode";
  }
  return null;
}

/**
 * Errors for a declared artifact scope. A valid scope is a non-empty, bounded,
 * duplicate-free array of canonical paths already in code-unit order.
 */
export function artifactScopeErrors(value: unknown): string[] {
  if (!Array.isArray(value)) return ["artifacts must be an array"];
  const errors: string[] = [];
  if (value.length === 0) errors.push("artifacts must declare at least one file");
  if (value.length > MAX_DECLARED_ARTIFACTS) {
    errors.push(`artifacts must declare at most ${MAX_DECLARED_ARTIFACTS} files`);
  }
  const seen = new Set<string>();
  value.forEach((path, index) => {
    const pathError = artifactPathError(path);
    if (pathError !== null) {
      errors.push(`artifacts[${index}]: ${pathError}`);
      return;
    }
    const text = path as string;
    if (seen.has(text)) errors.push(`artifacts[${index}]: duplicate path "${text}"`);
    seen.add(text);
    if (index > 0 && typeof value[index - 1] === "string" &&
        compareCodeUnits(value[index - 1] as string, text) > 0) {
      errors.push(`artifacts[${index}]: paths must be sorted in code-unit order`);
    }
  });
  return errors;
}

export function isCanonicalArtifactScope(value: unknown): value is readonly string[] {
  return artifactScopeErrors(value).length === 0;
}

// ─── Verification reason codes ───────────────────────────────────────────────

export const ARTIFACT_REASON_CODES = [
  "artifact_subject_absent",
  "artifact_subject_unreadable",
  "artifact_subject_changed",
  "artifact_subject_too_large",
  "artifact_subject_invalid",
  "artifact_subject_unsupported_encoding",
] as const;

export type ArtifactReasonCode = (typeof ARTIFACT_REASON_CODES)[number];

const ARTIFACT_REASON_SET: ReadonlySet<string> = new Set(ARTIFACT_REASON_CODES);

export function isArtifactReasonCode(value: unknown): value is ArtifactReasonCode {
  return typeof value === "string" && ARTIFACT_REASON_SET.has(value);
}

/** Per-file failure status in a manifest; `artifact_subject_<status>` is its reason. */
export const ARTIFACT_FAILURE_STATUSES = [
  "absent",
  "unreadable",
  "changed",
  "too_large",
  "invalid",
  "unsupported_encoding",
] as const;

export type ArtifactFailureStatus = (typeof ARTIFACT_FAILURE_STATUSES)[number];
export type ArtifactEntryStatus = "captured" | ArtifactFailureStatus;

const FAILURE_STATUS_SET: ReadonlySet<string> = new Set(ARTIFACT_FAILURE_STATUSES);

export function reasonForStatus(status: ArtifactFailureStatus): ArtifactReasonCode {
  return `artifact_subject_${status}` as ArtifactReasonCode;
}

// ─── Canonical manifest ──────────────────────────────────────────────────────

export const ARTIFACT_SUBJECT_KIND = "declared_artifacts_snapshot" as const;
export const ARTIFACT_SUBJECT_VERSION = 1 as const;

export interface ArtifactManifestEntry {
  readonly path: string;
  readonly status: ArtifactEntryStatus;
  readonly sha256: string | null;
  readonly bytes: number | null;
}

export interface ArtifactManifest {
  readonly kind: typeof ARTIFACT_SUBJECT_KIND;
  readonly version: typeof ARTIFACT_SUBJECT_VERSION;
  readonly files: readonly ArtifactManifestEntry[];
}

const SHA256_RE = /^[0-9a-f]{64}$/;

export function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_RE.test(value);
}

/**
 * Validate a manifest-shaped value against a declared scope: exact kind and
 * version, every declared path exactly once in canonical order, no extras,
 * and entry fields consistent with their status. Returns the problem or null.
 */
export function manifestProblem(value: unknown, declaredScope: readonly string[]): string | null {
  if (!isRecord(value)) return "manifest must be an object";
  const keys = Object.keys(value).sort();
  if (keys.join(",") !== "files,kind,version") return "manifest has unexpected or missing fields";
  if (value.kind !== ARTIFACT_SUBJECT_KIND) return "manifest kind is not declared_artifacts_snapshot";
  if (value.version !== ARTIFACT_SUBJECT_VERSION) return "manifest version is unsupported";
  const files = value.files;
  if (!Array.isArray(files)) return "manifest files must be an array";
  if (files.length !== declaredScope.length) return "manifest does not list every declared path exactly once";
  for (let index = 0; index < files.length; index++) {
    const entry: unknown = files[index];
    if (!isRecord(entry)) return `manifest entry ${index} must be an object`;
    if (Object.keys(entry).sort().join(",") !== "bytes,path,sha256,status") {
      return `manifest entry ${index} has unexpected or missing fields`;
    }
    if (entry.path !== declaredScope[index]) return `manifest entry ${index} does not match the declared scope`;
    if (entry.status === "captured") {
      if (!isSha256Hex(entry.sha256)) return `manifest entry ${index} digest is malformed`;
      if (typeof entry.bytes !== "number" || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0) {
        return `manifest entry ${index} byte count is malformed`;
      }
    } else if (typeof entry.status === "string" && FAILURE_STATUS_SET.has(entry.status)) {
      if (entry.sha256 !== null || entry.bytes !== null) {
        return `manifest entry ${index} failure must carry null digest and byte count`;
      }
    } else {
      return `manifest entry ${index} status is unsupported`;
    }
  }
  return null;
}

/** Snapshot filename for a canonical manifest index. Never derived from a source path. */
export function snapshotFileName(index: number): string {
  if (!Number.isSafeInteger(index) || index < 0 || index > 999_999) {
    throw new Error(`snapshot index ${index} is out of range`);
  }
  return `${String(index).padStart(6, "0")}.snapshot`;
}

export const ARTIFACT_MANIFEST_FILE = "manifest.json" as const;

// ─── Strict text policy ──────────────────────────────────────────────────────

/**
 * Why `bytes` is not supported review text, or null. Strict (fatal) UTF-8 that
 * re-encodes to the identical buffer; no NUL, no C0 control other than HT/LF/CR,
 * no DEL. Nothing is normalized (line endings and Unicode are left as captured).
 */
export function textPolicyProblem(bytes: Buffer): string | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return "invalid UTF-8";
  }
  if (!Buffer.from(text, "utf8").equals(bytes)) return "UTF-8 does not re-encode to the captured bytes";
  for (const byte of bytes) {
    if (byte === 0x7f) return "DEL byte";
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) {
      return byte === 0 ? "NUL byte" : "C0 control byte";
    }
  }
  return null;
}

/** Decode bytes already admitted by textPolicyProblem. */
export function decodeSupportedText(bytes: Buffer): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

// ─── Capture evidence recorded on NODE_COMPLETED ─────────────────────────────

/** Where in capture/admission a failure was observed (diagnostic, not a reason). */
export type ArtifactFailurePhase =
  | "scope"
  | "root"
  | "source"
  | "encoding"
  | "bound"
  | "storage"
  | "completion_evidence"
  | "manifest"
  | "snapshot"
  | "response"
  | "payload"
  | "receipt";

/**
 * `NODE_COMPLETED.artifact_capture`: a complete captured subject, or explicit
 * capture-failure evidence. Contains no artifact bodies and no absolute paths.
 */
export interface ArtifactCaptureEvidence {
  readonly kind: typeof ARTIFACT_SUBJECT_KIND;
  readonly version: typeof ARTIFACT_SUBJECT_VERSION;
  readonly status: "captured" | "failed";
  /** Digest of the published canonical manifest; null when none was published. */
  readonly manifest_sha256: string | null;
  readonly files: readonly ArtifactManifestEntry[];
  readonly reason_code?: ArtifactReasonCode;
  readonly phase?: ArtifactFailurePhase;
  readonly path?: string;
}

/** Receipt-side subject recorded on the artifact Judge's AUDIT_PASS/AUDIT_FAIL. */
export interface ArtifactSubjectReceipt {
  readonly kind: typeof ARTIFACT_SUBJECT_KIND;
  readonly version: typeof ARTIFACT_SUBJECT_VERSION;
  readonly manifest_sha256: string;
  readonly response_sha256: string;
  readonly files: readonly { readonly path: string; readonly sha256: string; readonly bytes: number }[];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ─── Operator-facing wording (shared by CLI and dashboard projections) ───────

export function historicalSubjectSummary(fileCount: number): string {
  return `Reviewed ${fileCount} declared file${fileCount === 1 ? "" : "s"} captured at node completion.`;
}

export const HISTORICAL_SUBJECT_LIMITATION =
  "This verifies a historical captured subject. It does not establish current working-tree equality. " +
  "Inspect the complete repository change set for changes outside the declared scope.";

export const CHANGE_SET_GUIDANCE =
  "Inspect the complete change set in the target directory: tracked changes (git diff), staged changes " +
  "(git diff --cached), and untracked files (git status --untracked-files=all). Plain git diff alone " +
  "omits staged and untracked changes.";
