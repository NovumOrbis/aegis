/**
 * PA-8 — artifact-bound verification subject (X1 historical snapshot).
 *
 * The narrow primitive PA-8 needs, and nothing more general:
 *
 *   1. capture   — after the worker settled and its response was persisted,
 *                  read the exact bytes of every file the approved v3 plan
 *                  declared for the implement node, from the exact workspace
 *                  root the worker was bound to, and publish them under the
 *                  execution-scoped output authority BEFORE NODE_COMPLETED;
 *   2. admission — before the Audit Judge is invoked, authenticate the stored
 *                  response, manifest, and every snapshot against the
 *                  HMAC-chained NODE_COMPLETED capture evidence and the
 *                  approved declared scope;
 *   3. receipts  — event-only proof that a Judge receipt, its referenced
 *                  capture, and its invocation are one consistent subject.
 *
 * The subject is HISTORICAL: a later workspace mutation does not change what
 * was captured and reviewed, and nothing here claims current working-tree
 * equality, whole-repository review, or the absence of undeclared writes.
 * This is not a sandbox; it makes detectable contradictions fail closed.
 */

import { createHash } from "node:crypto";
import { join } from "node:path";
import { canonicalJson, reviewerInvocationCallId } from "./agent-invocation.js";
import type {
  AuditJudgeVerificationSubject,
  AuditJudgeWorkerReportClaim,
} from "./agent-invocation.js";
import {
  ARTIFACT_MANIFEST_FILE,
  ARTIFACT_SUBJECT_KIND,
  ARTIFACT_SUBJECT_VERSION,
  artifactPathError,
  classifyPlanVersion,
  decodeSupportedText,
  isArtifactReasonCode,
  isCanonicalArtifactScope,
  isRecord,
  isSha256Hex,
  manifestProblem,
  reasonForStatus,
  snapshotFileName,
  textPolicyProblem,
  type ArtifactCaptureEvidence,
  type ArtifactFailurePhase,
  type ArtifactFailureStatus,
  type ArtifactManifest,
  type ArtifactManifestEntry,
  type ArtifactReasonCode,
  type ArtifactSubjectReceipt,
  type PlanVersionClass,
} from "./artifact-scope.js";
import {
  BoundedReadError,
  OutputScope,
  anchorChainContradiction,
  executionScopedOutputsDir,
  inspectAnchorChain,
  observeIdentity,
  readBoundedRegularFile,
  sameObject,
  type AnchorChainInspection,
  type BoundedReadHooks,
  type IdentitySnapshot,
} from "./output-paths.js";
import { AUDIT_JUDGE_CONTEXT_MAX_BYTES } from "./audit-judge-contract.js";

// ─── Digests and canonical manifest ──────────────────────────────────────────

export function sha256Hex(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Canonical manifest text, via the existing canonicalJson authority. */
export function canonicalManifestJson(manifest: ArtifactManifest): string {
  return canonicalJson({
    kind: manifest.kind,
    version: manifest.version,
    files: manifest.files.map(entry => ({
      path: entry.path,
      status: entry.status,
      sha256: entry.sha256,
      bytes: entry.bytes,
    })),
  });
}

/** artifact_manifest_sha256 = SHA256(UTF8(canonicalJson(manifest))). */
export function manifestDigest(manifest: ArtifactManifest): string {
  return sha256Hex(Buffer.from(canonicalManifestJson(manifest), "utf8"));
}

/** Aggregate raw-byte allowance for one captured subject (the Judge ceiling). */
export const ARTIFACT_CAPTURE_MAX_TOTAL_BYTES = AUDIT_JUDGE_CONTEXT_MAX_BYTES;
/** Bound on a stored manifest; far above any valid manifest for 32 paths. */
const MAX_MANIFEST_BYTES = 64 * 1024;

// ─── Narrow artifact source reader ───────────────────────────────────────────

export type SourceReadResult =
  | { ok: true; bytes: Buffer }
  | { ok: false; status: ArtifactFailureStatus; detail: string };

/** The exact workspace root a worker invocation was bound to, with retained identity. */
export interface ArtifactRootAuthority {
  /** Physical (realpath'd) root the worker ran in. */
  readonly root: string;
  /** Root identity observed before the worker was invoked, when available. */
  readonly identityBeforeInvocation: IdentitySnapshot | null;
}

export interface SourceReadHooks extends BoundedReadHooks {
  /** Deterministic seam after all ancestors were observed, before the leaf read. */
  afterAncestors?: (path: string) => void;
}

function failure(status: ArtifactFailureStatus, detail: string): SourceReadResult {
  return { ok: false, status, detail };
}

function mapReadError(error: unknown): SourceReadResult {
  if (error instanceof BoundedReadError) {
    switch (error.code) {
      case "symlink": return failure("invalid", error.message);
      case "not_regular": return failure("invalid", error.message);
      case "changed": return failure("changed", error.message);
      default: return failure("unreadable", error.message);
    }
  }
  return failure("unreadable", error instanceof Error ? error.message : String(error));
}

/**
 * Read one declared artifact from the retained workspace root: canonical
 * repository-relative POSIX path; every descendant component observed
 * no-follow and required to be a real directory; a regular-file leaf read by
 * `readBoundedRegularFile`; then the retained root chain and every ancestor
 * re-proven. Never follows a symlink, never rediscovers the root.
 */
export function readArtifactSource(
  rootChain: AnchorChainInspection,
  relativePath: string,
  maxBytes: number,
  hooks: SourceReadHooks = {},
): SourceReadResult {
  const pathError = artifactPathError(relativePath);
  if (pathError !== null) return failure("invalid", pathError);
  const root = rootChain.physicalRoot;
  const components = relativePath.split("/");
  const ancestors: { path: string; identity: IdentitySnapshot }[] = [];
  let current = root;
  try {
    for (const component of components.slice(0, -1)) {
      current = join(current, component);
      const identity = observeIdentity(current);
      if (identity === null) return failure("absent", `${relativePath}: ancestor ${component} does not exist`);
      if (identity.type === "symlink") return failure("invalid", `${relativePath}: ancestor ${component} is a symlink`);
      if (identity.type !== "dir") return failure("absent", `${relativePath}: ancestor ${component} is not a directory`);
      ancestors.push({ path: current, identity });
    }
  } catch (error) {
    return failure("unreadable", error instanceof Error ? error.message : String(error));
  }
  const leaf = join(root, ...components);
  hooks.afterAncestors?.(leaf);
  let read: ReturnType<typeof readBoundedRegularFile>;
  try {
    read = readBoundedRegularFile(leaf, maxBytes, hooks);
  } catch (error) {
    return mapReadError(error);
  }
  if (read.kind === "absent") return failure("absent", `${relativePath} does not exist`);
  // Re-prove the retained root chain and every ancestor after the read: an
  // observable substitution anywhere on the path fails closed.
  try {
    const chainNow = inspectAnchorChain(root);
    const contradiction = anchorChainContradiction(rootChain, chainNow);
    if (contradiction !== null) return failure("changed", `${relativePath}: ${contradiction}`);
    for (const ancestor of ancestors) {
      const now = observeIdentity(ancestor.path);
      if (now === null || now.type !== "dir" || !sameObject(now, ancestor.identity)) {
        return failure("changed", `${relativePath}: ancestor ${ancestor.path.slice(root.length + 1)} changed during capture`);
      }
    }
  } catch (error) {
    return failure("changed", error instanceof Error ? error.message : String(error));
  }
  if (read.kind === "too_large") return failure("too_large", `${relativePath} exceeds the remaining subject allowance`);
  return { ok: true, bytes: read.bytes };
}

// ─── Capture (executeNode, before NODE_COMPLETED) ────────────────────────────

export interface CaptureRequest {
  readonly root: ArtifactRootAuthority;
  readonly declared: readonly string[];
  readonly outputsDir: string;
  readonly executionId: string;
  readonly nodeId: string;
  readonly maxTotalBytes?: number;
  readonly hooks?: SourceReadHooks;
}

function failedCapture(
  reason: ArtifactReasonCode,
  phase: ArtifactFailurePhase,
  files: readonly ArtifactManifestEntry[],
  manifestSha256: string | null,
  path?: string,
): ArtifactCaptureEvidence {
  return {
    kind: ARTIFACT_SUBJECT_KIND,
    version: ARTIFACT_SUBJECT_VERSION,
    status: "failed",
    manifest_sha256: manifestSha256,
    files: [...files],
    reason_code: reason,
    phase,
    ...(path !== undefined ? { path } : {}),
  };
}

/**
 * Capture the declared artifact subject for one v3 implement node. Never
 * throws: every problem becomes explicit capture-failure evidence, so a
 * successfully settled worker still completes and is later UNVERIFIED.
 *
 * Order: read every declared file (bounded by the remaining aggregate
 * allowance) → publish snapshots (exclusive create) → publish the canonical
 * manifest last. The caller then records the returned evidence on the sole
 * NODE_COMPLETED append; a crash before that leaves only non-authoritative
 * leftovers.
 */
export function captureDeclaredArtifacts(request: CaptureRequest): ArtifactCaptureEvidence {
  const declared = request.declared;
  if (!isCanonicalArtifactScope(declared)) {
    return failedCapture("artifact_subject_invalid", "scope", [], null);
  }
  const unreadAll = (status: ArtifactFailureStatus): ArtifactManifestEntry[] =>
    declared.map(path => ({ path, status, sha256: null, bytes: null }));

  // Root: the exact root already resolved for the worker, never rediscovered.
  let rootChain: AnchorChainInspection;
  try {
    rootChain = inspectAnchorChain(request.root.root);
  } catch (error) {
    const code = (error as { code?: string }).code;
    const status: ArtifactFailureStatus = code === "root_unavailable" ? "absent" : code === "identity_unavailable" ? "unreadable" : "invalid";
    return failedCapture(reasonForStatus(status), "root", unreadAll(status), null);
  }
  if (rootChain.physicalRoot !== request.root.root) {
    return failedCapture("artifact_subject_changed", "root", unreadAll("changed"), null);
  }
  const retained = request.root.identityBeforeInvocation;
  if (retained !== null && !sameObject(retained, rootChain.rootIdentity)) {
    return failedCapture("artifact_subject_changed", "root", unreadAll("changed"), null);
  }

  const maxTotal = request.maxTotalBytes ?? ARTIFACT_CAPTURE_MAX_TOTAL_BYTES;
  let used = 0;
  const entries: ArtifactManifestEntry[] = [];
  const captured = new Map<number, Buffer>();
  let firstFailure: { status: ArtifactFailureStatus; path: string; phase: ArtifactFailurePhase } | undefined;
  declared.forEach((path, index) => {
    const read = readArtifactSource(rootChain, path, Math.max(0, maxTotal - used), request.hooks);
    if (!read.ok) {
      entries.push({ path, status: read.status, sha256: null, bytes: null });
      firstFailure ??= { status: read.status, path, phase: read.status === "too_large" ? "bound" : "source" };
      return;
    }
    const encoding = textPolicyProblem(read.bytes);
    if (encoding !== null) {
      entries.push({ path, status: "unsupported_encoding", sha256: null, bytes: null });
      firstFailure ??= { status: "unsupported_encoding", path, phase: "encoding" };
      return;
    }
    used += read.bytes.length;
    captured.set(index, read.bytes);
    entries.push({ path, status: "captured", sha256: sha256Hex(read.bytes), bytes: read.bytes.length });
  });

  const manifest: ArtifactManifest = { kind: ARTIFACT_SUBJECT_KIND, version: ARTIFACT_SUBJECT_VERSION, files: entries };
  const manifestText = canonicalManifestJson(manifest);
  const digest = sha256Hex(Buffer.from(manifestText, "utf8"));
  try {
    const scope = OutputScope.open(executionScopedOutputsDir(request.outputsDir, request.executionId), request.executionId);
    scope.createArtifactsDir(request.nodeId);
    for (const [index, bytes] of captured) {
      scope.publishArtifactFile(request.nodeId, snapshotFileName(index), bytes);
    }
    scope.publishArtifactFile(request.nodeId, ARTIFACT_MANIFEST_FILE, Buffer.from(manifestText, "utf8"));
  } catch {
    return failedCapture("artifact_subject_unreadable", "storage", entries, null);
  }
  if (firstFailure !== undefined) {
    return failedCapture(reasonForStatus(firstFailure.status), firstFailure.phase, entries, digest, firstFailure.path);
  }
  return {
    kind: ARTIFACT_SUBJECT_KIND,
    version: ARTIFACT_SUBJECT_VERSION,
    status: "captured",
    manifest_sha256: digest,
    files: entries,
  };
}

// ─── Review admission (runPostWaveAudit, before the Judge) ───────────────────

export interface AdmittedArtifact {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly content: string;
}

export type ArtifactAdmission =
  | {
      readonly ok: true;
      readonly nodeCompletedSeq: number;
      readonly manifestSha256: string;
      readonly entries: readonly ArtifactManifestEntry[];
      readonly artifacts: readonly AdmittedArtifact[];
      readonly responseSha256: string;
      readonly responseText: string;
    }
  | {
      readonly ok: false;
      readonly reasonCode: ArtifactReasonCode;
      readonly phase: ArtifactFailurePhase;
      readonly path?: string;
      readonly detail: string;
    };

export interface AdmissionRequest {
  readonly outputsDir: string;
  readonly executionId: string;
  readonly nodeId: string;
  /** Declared scope from the approved (plan-hash bound) v3 plan. */
  readonly declared: readonly string[] | undefined;
  /** The authenticated (HMAC-chained) NODE_COMPLETED event for this node. */
  readonly completed: Readonly<Record<string, unknown>> | undefined;
  readonly maxTotalBytes?: number;
}

function refuse(
  reasonCode: ArtifactReasonCode,
  phase: ArtifactFailurePhase,
  detail: string,
  path?: string,
): ArtifactAdmission {
  return { ok: false, reasonCode, phase, detail, ...(path !== undefined ? { path } : {}) };
}

function storageRead(
  scope: OutputScope,
  nodeId: string,
  name: string,
  maxBytes: number,
): { ok: true; result: ReturnType<typeof readBoundedRegularFile> } | { ok: false; reason: ArtifactReasonCode; detail: string } {
  try {
    return { ok: true, result: scope.readArtifactFile(nodeId, name, maxBytes) };
  } catch (error) {
    const mapped = mapReadError(error);
    const status = mapped.ok ? "unreadable" : mapped.status;
    return { ok: false, reason: reasonForStatus(status), detail: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Authenticate the complete subject before any Judge invocation. Reads only;
 * never recaptures from the workspace and never falls back to response-only
 * review. Every stored byte must match the authenticated NODE_COMPLETED
 * evidence, which itself must equal the approved declared scope.
 */
export function admitArtifactSubject(request: AdmissionRequest): ArtifactAdmission {
  const declared = request.declared;
  if (declared === undefined || !isCanonicalArtifactScope(declared)) {
    return refuse("artifact_subject_invalid", "scope", "approved declared scope is missing or invalid");
  }
  const completed = request.completed;
  if (completed === undefined || completed["event"] !== "NODE_COMPLETED" || completed["node_id"] !== request.nodeId ||
      typeof completed["seq"] !== "number") {
    return refuse("artifact_subject_absent", "completion_evidence", "no authenticated NODE_COMPLETED for this node");
  }
  const capture = completed["artifact_capture"];
  const captureProblem = capturedSubjectProblem(capture, declared);
  if (captureProblem !== null) {
    const path = isRecord(capture) && typeof capture["path"] === "string" ? capture["path"] : undefined;
    return refuse(captureProblem, "completion_evidence", "NODE_COMPLETED carries no complete captured subject", path);
  }
  const evidence = capture as unknown as ArtifactCaptureEvidence;
  const maxTotal = request.maxTotalBytes ?? ARTIFACT_CAPTURE_MAX_TOTAL_BYTES;
  const declaredBytes = evidence.files.reduce((sum, entry) => sum + (entry.bytes ?? 0), 0);
  if (declaredBytes > maxTotal) {
    return refuse("artifact_subject_too_large", "bound", "captured subject exceeds the review payload bound");
  }

  let scope: OutputScope;
  try {
    scope = OutputScope.open(executionScopedOutputsDir(request.outputsDir, request.executionId), request.executionId);
  } catch (error) {
    return refuse("artifact_subject_unreadable", "storage", error instanceof Error ? error.message : String(error));
  }

  // Worker response: the stored bytes must be the recorded response digest.
  const responseSha256 = completed["output_sha256"];
  if (!isSha256Hex(responseSha256)) {
    return refuse("artifact_subject_absent", "response", "NODE_COMPLETED has no response digest");
  }
  let responseBytes: Buffer;
  try {
    const read = readBoundedRegularFile(scope.physicalLeafPath(request.nodeId), maxTotal);
    if (read.kind === "absent") return refuse("artifact_subject_absent", "response", "stored worker response is absent");
    if (read.kind === "too_large") return refuse("artifact_subject_too_large", "response", "worker response exceeds the review payload bound");
    responseBytes = read.bytes;
  } catch (error) {
    const mapped = mapReadError(error);
    return refuse(reasonForStatus(mapped.ok ? "unreadable" : mapped.status), "response", error instanceof Error ? error.message : String(error));
  }
  if (sha256Hex(responseBytes) !== responseSha256) {
    return refuse("artifact_subject_changed", "response", "stored worker response does not match NODE_COMPLETED");
  }

  // Manifest: raw stored bytes must be the authenticated canonical manifest.
  const manifestRead = storageRead(scope, request.nodeId, ARTIFACT_MANIFEST_FILE, MAX_MANIFEST_BYTES);
  if (!manifestRead.ok) return refuse(manifestRead.reason, "manifest", manifestRead.detail);
  if (manifestRead.result.kind === "absent") return refuse("artifact_subject_absent", "manifest", "stored manifest is absent");
  if (manifestRead.result.kind === "too_large") return refuse("artifact_subject_invalid", "manifest", "stored manifest exceeds its bound");
  const manifestBytes = manifestRead.result.bytes;
  if (sha256Hex(manifestBytes) !== evidence.manifest_sha256) {
    return refuse("artifact_subject_changed", "manifest", "stored manifest does not match NODE_COMPLETED");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestBytes.toString("utf8"));
  } catch {
    return refuse("artifact_subject_invalid", "manifest", "stored manifest is not JSON");
  }
  if (manifestProblem(parsed, declared) !== null) {
    return refuse("artifact_subject_invalid", "manifest", "stored manifest is malformed or out of scope");
  }
  const manifest = parsed as ArtifactManifest;
  if (canonicalManifestJson(manifest) !== manifestBytes.toString("utf8")) {
    return refuse("artifact_subject_invalid", "manifest", "stored manifest is not canonical");
  }

  // Snapshots: each authenticated by length and digest, then text policy.
  const artifacts: AdmittedArtifact[] = [];
  for (let index = 0; index < manifest.files.length; index++) {
    const entry = manifest.files[index]!;
    const recorded = evidence.files[index]!;
    if (entry.path !== recorded.path || entry.sha256 !== recorded.sha256 || entry.bytes !== recorded.bytes ||
        entry.status !== "captured" || entry.sha256 === null || entry.bytes === null) {
      return refuse("artifact_subject_changed", "manifest", "stored manifest entry differs from NODE_COMPLETED", entry.path);
    }
    const snapshot = storageRead(scope, request.nodeId, snapshotFileName(index), entry.bytes);
    if (!snapshot.ok) return refuse(snapshot.reason, "snapshot", snapshot.detail, entry.path);
    if (snapshot.result.kind === "absent") return refuse("artifact_subject_absent", "snapshot", "snapshot is absent", entry.path);
    if (snapshot.result.kind === "too_large") return refuse("artifact_subject_changed", "snapshot", "snapshot is longer than recorded", entry.path);
    const bytes = snapshot.result.bytes;
    if (bytes.length !== entry.bytes || sha256Hex(bytes) !== entry.sha256) {
      return refuse("artifact_subject_changed", "snapshot", "snapshot bytes do not match the manifest", entry.path);
    }
    if (textPolicyProblem(bytes) !== null) {
      return refuse("artifact_subject_unsupported_encoding", "encoding", "snapshot is not supported text", entry.path);
    }
    artifacts.push({ path: entry.path, sha256: entry.sha256, bytes: entry.bytes, content: decodeSupportedText(bytes) });
  }

  return {
    ok: true,
    nodeCompletedSeq: completed["seq"] as number,
    manifestSha256: evidence.manifest_sha256 as string,
    entries: manifest.files,
    artifacts,
    responseSha256,
    responseText: responseBytes.toString("utf8"),
  };
}

/** Judge-facing subject and claim for an admitted subject. */
export function judgeSubjectFor(admitted: Extract<ArtifactAdmission, { ok: true }>): {
  verification_subject: AuditJudgeVerificationSubject;
  worker_report_claim: AuditJudgeWorkerReportClaim;
} {
  return {
    verification_subject: {
      kind: ARTIFACT_SUBJECT_KIND,
      version: ARTIFACT_SUBJECT_VERSION,
      manifest_sha256: admitted.manifestSha256,
      manifest_entries: admitted.entries.map(entry => ({
        path: entry.path,
        status: "captured" as const,
        sha256: entry.sha256 as string,
        bytes: entry.bytes as number,
      })),
      artifacts: admitted.artifacts.map(artifact => ({ path: artifact.path, content: artifact.content })),
    },
    worker_report_claim: { evidence_status: "CLAIM_NOT_EVIDENCE", text: admitted.responseText },
  };
}

/** Receipt-side subject: digests and lengths only, never artifact bodies. */
export function receiptSubjectFor(admitted: Extract<ArtifactAdmission, { ok: true }>): ArtifactSubjectReceipt {
  return {
    kind: ARTIFACT_SUBJECT_KIND,
    version: ARTIFACT_SUBJECT_VERSION,
    manifest_sha256: admitted.manifestSha256,
    response_sha256: admitted.responseSha256,
    files: admitted.artifacts.map(artifact => ({ path: artifact.path, sha256: artifact.sha256, bytes: artifact.bytes })),
  };
}

/**
 * Byte length of the complete serialized Judge review payload — exactly what
 * the Claude adapter sends (`{input, context}`; canonical key order has the
 * same length as the adapter's serialization).
 */
export function judgeReviewPayloadBytes(input: unknown, contextValue: unknown): number {
  return Buffer.byteLength(canonicalJson({ input, context: contextValue }), "utf8");
}

// ─── Authenticated plan evidence (PLAN_CREATED) ──────────────────────────────

interface EventLike {
  readonly event?: unknown;
  readonly seq?: unknown;
  readonly node_id?: unknown;
  readonly [key: string]: unknown;
}

export interface PlanArtifactEvidence {
  readonly versionClass: PlanVersionClass;
  readonly planHash: string | null;
  readonly nodeTypes: ReadonlyMap<string, string>;
  /** Declared scope per v3 implement node; `null` when the recorded scope is invalid. */
  readonly scopes: ReadonlyMap<string, readonly string[] | null>;
}

/**
 * Recover planVersion, node types, and declared scope from the HMAC-chained
 * PLAN_CREATED event — the plan evidence an event-only consumer has. A
 * PLAN_CREATED without `plan_version` is historical (response-only).
 */
export function planArtifactEvidence(events: readonly EventLike[]): PlanArtifactEvidence {
  const planCreated = [...events].reverse().find(event => event.event === "PLAN_CREATED");
  const versionClass = classifyPlanVersion(planCreated?.["plan_version"]);
  const nodeTypes = new Map<string, string>();
  const scopes = new Map<string, readonly string[] | null>();
  const rawHash = planCreated?.["plan_hash"];
  const planHash = isSha256Hex(rawHash) ? rawHash : null;
  if (planCreated === undefined) return { versionClass, planHash, nodeTypes, scopes };
  const rawTypes = planCreated["node_types"];
  if (isRecord(rawTypes)) {
    for (const [nodeId, type] of Object.entries(rawTypes)) {
      if (typeof type === "string") nodeTypes.set(nodeId, type);
    }
  }
  if (versionClass === "v3") {
    const rawScopes = isRecord(planCreated["artifact_scope"]) ? planCreated["artifact_scope"] : {};
    for (const [nodeId, type] of nodeTypes) {
      if (type !== "implement") continue;
      const scope = rawScopes[nodeId];
      scopes.set(nodeId, isCanonicalArtifactScope(scope) ? [...scope] : null);
    }
  }
  return { versionClass, planHash, nodeTypes, scopes };
}

/**
 * Presentation-only classification of a run's verification subject, shared by
 * every projection (governance/CLI, canvas run summaries, dashboard) so one
 * run can never read as artifact-bound on one surface and response-only on
 * another. It grants and verifies nothing.
 *
 * Declared-artifact presentation requires an approved v3 implement scope; the
 * planner format alone never establishes one. A v3 plan with zero implement
 * nodes, and every v2/version-less plan, is response-only.
 */
export function verificationSubjectMode(events: readonly EventLike[]): "declared_artifacts_snapshot" | "response_only" {
  const plan = planArtifactEvidence(events);
  return plan.versionClass === "v3" && plan.scopes.size > 0 ? "declared_artifacts_snapshot" : "response_only";
}

/** Plan nodes whose review is response-only (no declared-artifact subject), in plan order. */
export function responseOnlyNodeIds(events: readonly EventLike[]): string[] {
  const plan = planArtifactEvidence(events);
  const planCreated = [...events].reverse().find(event => event.event === "PLAN_CREATED");
  const ordered = Array.isArray(planCreated?.["nodes"])
    ? (planCreated["nodes"] as unknown[]).filter((id): id is string => typeof id === "string")
    : [...plan.nodeTypes.keys()];
  return ordered.filter(nodeId => !(plan.versionClass === "v3" && plan.scopes.has(nodeId)));
}

// ─── Receipt ⇄ capture ⇄ invocation consistency (event-only) ─────────────────

/** Validate NODE_COMPLETED.artifact_capture as a complete captured subject for `scope`. */
export function capturedSubjectProblem(capture: unknown, scope: readonly string[]): ArtifactReasonCode | null {
  if (!isRecord(capture)) return "artifact_subject_absent";
  if (capture.kind !== ARTIFACT_SUBJECT_KIND || capture.version !== ARTIFACT_SUBJECT_VERSION) {
    return "artifact_subject_invalid";
  }
  if (capture.status !== "captured") {
    return isArtifactReasonCode(capture.reason_code) ? capture.reason_code : "artifact_subject_invalid";
  }
  const manifest = { kind: capture.kind, version: capture.version, files: capture.files };
  if (manifestProblem(manifest, scope) !== null) return "artifact_subject_invalid";
  const files = capture.files as ArtifactManifestEntry[];
  if (files.some(entry => entry.status !== "captured")) return "artifact_subject_invalid";
  if (!isSha256Hex(capture.manifest_sha256) ||
      manifestDigest(manifest as ArtifactManifest) !== capture.manifest_sha256) {
    return "artifact_subject_changed";
  }
  return null;
}

/**
 * Event-only proof that an artifact Judge receipt is internally consistent:
 * its subject equals the approved scope, its manifest digest recomputes, it
 * equals the referenced NODE_COMPLETED capture (including the response
 * digest), and its reviewer_input_digest recomputes the recorded invocation
 * call id. Returns the verification reason when any link fails.
 */
export function artifactReceiptProblem(
  nodeId: string,
  receipt: EventLike,
  events: readonly EventLike[],
  scope: readonly string[] | null,
): ArtifactReasonCode | null {
  if (scope === null) return "artifact_subject_invalid";
  const subject = receipt["verification_subject"];
  if (!isRecord(subject)) return "artifact_subject_absent";
  if (subject.kind !== ARTIFACT_SUBJECT_KIND || subject.version !== ARTIFACT_SUBJECT_VERSION) {
    return "artifact_subject_invalid";
  }
  if (!isSha256Hex(subject.manifest_sha256) || !isSha256Hex(subject.response_sha256)) {
    return "artifact_subject_invalid";
  }
  const files = subject.files;
  if (!Array.isArray(files) || files.length !== scope.length) return "artifact_subject_invalid";
  const entries: ArtifactManifestEntry[] = [];
  for (let index = 0; index < files.length; index++) {
    const file: unknown = files[index];
    if (!isRecord(file) || Object.keys(file).sort().join(",") !== "bytes,path,sha256") {
      return "artifact_subject_invalid";
    }
    if (file.path !== scope[index] || !isSha256Hex(file.sha256) ||
        typeof file.bytes !== "number" || !Number.isSafeInteger(file.bytes) || file.bytes < 0) {
      return "artifact_subject_invalid";
    }
    entries.push({ path: file.path as string, status: "captured", sha256: file.sha256, bytes: file.bytes });
  }
  const recomputed = manifestDigest({ kind: ARTIFACT_SUBJECT_KIND, version: ARTIFACT_SUBJECT_VERSION, files: entries });
  if (recomputed !== subject.manifest_sha256) return "artifact_subject_changed";

  const completedSeq = receipt["node_completed_seq"];
  if (typeof completedSeq !== "number" || !Number.isSafeInteger(completedSeq)) return "artifact_subject_absent";
  const completed = events.find(event => event.seq === completedSeq);
  if (completed === undefined) return "artifact_subject_absent";
  if (completed.event !== "NODE_COMPLETED" || completed.node_id !== nodeId) return "artifact_subject_invalid";
  if (typeof receipt.seq === "number" && receipt.seq <= completedSeq) return "artifact_subject_invalid";
  const captureProblem = capturedSubjectProblem(completed["artifact_capture"], scope);
  if (captureProblem !== null) return captureProblem;
  const capture = completed["artifact_capture"] as unknown as ArtifactCaptureEvidence;
  if (capture.manifest_sha256 !== subject.manifest_sha256 ||
      capture.files.length !== entries.length ||
      capture.files.some((entry, index) =>
        entry.path !== entries[index]!.path || entry.sha256 !== entries[index]!.sha256 || entry.bytes !== entries[index]!.bytes)) {
    return "artifact_subject_changed";
  }
  if (completed["output_sha256"] !== subject.response_sha256) return "artifact_subject_changed";

  const inputDigest = receipt["reviewer_input_digest"];
  if (!isSha256Hex(inputDigest)) return "artifact_subject_invalid";
  const invocation = receipt["invocation_provenance"];
  const reviewer = receipt["reviewer_provenance"];
  if (!isRecord(invocation) || !isRecord(reviewer)) return "artifact_subject_invalid";
  if (invocation.input_digest !== inputDigest) return "artifact_subject_changed";
  if (typeof reviewer.policy_decision_id !== "string" || typeof reviewer.reviewer_call_id !== "string") {
    return "artifact_subject_invalid";
  }
  const expectedCallId = reviewerInvocationCallId(
    { policy_decision_id: reviewer.policy_decision_id, node_id: nodeId, reviewer_call_id: reviewer.reviewer_call_id },
    inputDigest,
  );
  if (invocation.invocation_call_id !== expectedCallId) return "artifact_subject_changed";
  return null;
}
