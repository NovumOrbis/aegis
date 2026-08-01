/**
 * Evidence-bound deliverable authority (Security work E; ADR-004 Rev 6 B2-006,
 * controls C16, C17, C18; threats T12, T13).
 *
 * ## The defect this closes
 *
 * `extractDeliverable` picked the deliverable like this:
 *
 * ```
 * const path = join(ctx.outputsDir, `${nodeId}.txt`);
 * if (existsSync(path)) return readFileSync(path, "utf8");
 * ```
 *
 * That is pure **filename inference**. Authority came from a naming convention
 * plus mere existence — never from evidence that this execution actually
 * produced that file. Anything sitting at the conventional path was served as
 * the run's deliverable: a stale artifact from an earlier run, a file another
 * concurrent execution wrote to the same shared directory, or an object a
 * local process planted there. B2-006 has **no residual component**: it is a
 * pure authority-inference defect and must be corrected in full.
 *
 * ## The contract
 *
 * A file is an authoritative deliverable only when **all** of the following
 * hold — no fallback re-introduces inference:
 *
 *  - a `NODE_COMPLETED` event exists **in this execution's** audit chain for
 *    the node (C16);
 *  - that event carries artifact evidence — `output_path` **and**
 *    `output_sha256`. An event without them is **state-only** and may never
 *    become artifact evidence (C18);
 *  - the recorded path passes physical containment inside the execution's
 *    output root and is not reached through a symlink (C3, C2);
 *  - the bytes on disk hash to exactly the recorded `output_sha256`, so a
 *    substituted or truncated file is refused rather than served (T12).
 *
 * The node is chosen from the audit evidence and the plan graph, never from a
 * directory scan, a filename pattern, a newest-mtime heuristic, or any other
 * convention (C17).
 *
 * When nothing satisfies the predicate the result is an explicit
 * `unauthenticated` outcome naming why. Callers surface that instead of
 * silently degrading to whatever happens to be on disk.
 */

import { createHash } from "crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "fs";
import { resolve } from "path";
import { AuditLog, type AuditEvent } from "./audit-log.js";
import { OutputScope, observeIdentity, sameObject } from "./output-paths.js";

export type DeliverableDenyCode =
  | "no_completed_nodes"
  | "state_only_events"
  | "path_not_contained"
  | "artifact_absent"
  | "digest_mismatch"
  | "bytes_mismatch"
  | "artifact_unreadable"
  | "audit_chain_invalid"
  | "execution_binding_invalid";

export interface AuthoritativeDeliverable {
  status: "authoritative";
  nodeId: string;
  path: string;
  sha256: string;
  content: string;
}

export interface UnauthenticatedDeliverable {
  status: "unauthenticated";
  code: DeliverableDenyCode;
  reason: string;
  /** Nodes that were considered and why each was rejected. */
  rejected: { nodeId: string; code: DeliverableDenyCode; reason: string }[];
}

export type DeliverableResolution = AuthoritativeDeliverable | UnauthenticatedDeliverable;

/** Artifact evidence carried by one NODE_COMPLETED event, when present. */
export interface ArtifactEvidence {
  nodeId: string;
  path: string;
  sha256: string;
  bytes: number;
  seq: number;
  ts: string;
}

/**
 * Extract artifact evidence from an execution's events.
 *
 * Only `NODE_COMPLETED` events belonging to `executionId` that carry BOTH a
 * usable `output_path` and `output_sha256` qualify. Everything else is
 * state-only (C18) and is deliberately dropped here rather than downgraded to
 * a weaker form of evidence.
 */
export function artifactEvidenceFor(events: readonly AuditEvent[], executionId: string): ArtifactEvidence[] {
  const out: ArtifactEvidence[] = [];
  for (const e of events) {
    if (e.event !== "NODE_COMPLETED") continue;
    if (e.execution_id !== executionId) continue; // cross-execution reuse refused
    const path = e["output_path"];
    const sha256 = e["output_sha256"];
    const nodeId = e["node_id"];
    const bytes = e["output_bytes"];
    if (typeof path !== "string" || path.length === 0) continue;
    if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) continue;
    if (typeof nodeId !== "string" || nodeId.length === 0) continue;
    if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) continue;
    out.push({
      nodeId,
      path,
      sha256,
      bytes,
      seq: typeof e.seq === "number" ? e.seq : 0,
      ts: typeof e.ts === "string" ? e.ts : "",
    });
  }
  return out;
}

const verifiedSnapshots = new WeakSet<object>();

/** Runtime-minted authority: raw event arrays cannot impersonate this. */
export interface VerifiedAuditSnapshot {
  readonly executionId: string;
  readonly events: readonly AuditEvent[];
}

class VerifiedAuditSnapshotImpl implements VerifiedAuditSnapshot {
  constructor(readonly executionId: string, readonly events: readonly AuditEvent[]) {}
}

export type VerifiedAuditSnapshotResult =
  | { status: "verified"; snapshot: VerifiedAuditSnapshot }
  | { status: "invalid"; code: "audit_chain_invalid"; reason: string };

export function loadVerifiedAuditSnapshot(log: AuditLog, executionId: string): VerifiedAuditSnapshotResult {
  const read = log.verifiedRead();
  if (!read.valid) {
    return {
      status: "invalid",
      code: "audit_chain_invalid",
      reason: `audit chain is invalid${read.brokenAt ? ` at line ${read.brokenAt}` : ""}: ${read.reason}`,
    };
  }
  const events = Object.freeze(
    read.events
      .filter((event) => event.execution_id === executionId)
      .map((event) => Object.freeze({ ...event }))
  );
  const snapshot = new VerifiedAuditSnapshotImpl(executionId, events);
  verifiedSnapshots.add(snapshot);
  return { status: "verified", snapshot };
}

export interface ResolveDeliverableOptions {
  /** Complete-chain-verified events for exactly one execution. */
  snapshot: VerifiedAuditSnapshot;
  /** The output root every artifact must be physically contained in. */
  outputRoot: string;
  /** Node types preferred as the deliverable, most preferred first. */
  preferredNodeTypes?: string[];
  /** Node id -> type, from the plan graph. Never inferred from filenames. */
  nodeTypeOf?: (nodeId: string) => string;
}

/**
 * Resolve the authoritative deliverable, or explain why there is none.
 *
 * Candidates are ordered by preference (deliver-type nodes first, then any
 * completed node), latest evidence first within each group. Each candidate
 * must pass the full predicate; a failure records its reason and moves on. If
 * none passes, the result is `unauthenticated` — never a guessed file.
 */
export function resolveDeliverable(options: ResolveDeliverableOptions): DeliverableResolution {
  if (!verifiedSnapshots.has(options.snapshot)) {
    return {
      status: "unauthenticated",
      code: "audit_chain_invalid",
      reason: "deliverable resolution requires a runtime-verified audit snapshot",
      rejected: [],
    };
  }
  const { executionId, events } = options.snapshot;
  const { outputRoot } = options;
  const preferred = options.preferredNodeTypes ?? ["deliver"];
  const typeOf = options.nodeTypeOf ?? (() => "");

  const evidence = artifactEvidenceFor(events, executionId);
  const rejected: { nodeId: string; code: DeliverableDenyCode; reason: string }[] = [];

  if (evidence.length === 0) {
    const anyCompleted = events.some(
      e => e.event === "NODE_COMPLETED" && e.execution_id === executionId
    );
    return anyCompleted
      ? {
          status: "unauthenticated",
          code: "state_only_events",
          reason:
            `execution ${executionId} has NODE_COMPLETED events but none carries artifact ` +
            `evidence (output_path + output_sha256); a state-only event may not name an artifact`,
          rejected,
        }
      : {
          status: "unauthenticated",
          code: "no_completed_nodes",
          reason: `execution ${executionId} has no completed nodes`,
          rejected,
        };
  }

  // Preference order comes from the PLAN, not from any filename property.
  const ranked = [...evidence].sort((a, b) => {
    const rank = (n: string): number => {
      const i = preferred.indexOf(typeOf(n));
      return i === -1 ? preferred.length : i;
    };
    const byRank = rank(a.nodeId) - rank(b.nodeId);
    return byRank !== 0 ? byRank : b.seq - a.seq; // latest evidence first
  });

  for (const candidate of ranked) {
    const verdict = verifyArtifact(candidate, outputRoot, executionId);
    if (verdict.ok) {
      return {
        status: "authoritative",
        nodeId: candidate.nodeId,
        path: candidate.path,
        sha256: candidate.sha256,
        content: verdict.content,
      };
    }
    rejected.push({ nodeId: candidate.nodeId, code: verdict.code, reason: verdict.reason });
  }

  return {
    status: "unauthenticated",
    code: rejected[0]?.code ?? "artifact_absent",
    reason:
      `no artifact named by execution ${executionId}'s audit evidence could be ` +
      `authenticated (${rejected.length} candidate${rejected.length === 1 ? "" : "s"} rejected)`,
    rejected,
  };
}

type ArtifactVerdict =
  | { ok: true; content: string }
  | { ok: false; code: DeliverableDenyCode; reason: string };

/**
 * Verify one artifact against its recorded evidence: containment, link status,
 * presence, and exact digest.
 */
export function verifyArtifact(
  evidence: ArtifactEvidence,
  outputRoot: string,
  executionId: string
): ArtifactVerdict {
  const abs = resolve(evidence.path);

  let scope: OutputScope;
  try {
    scope = OutputScope.open(outputRoot, executionId);
    scope.revalidate();
  } catch (err) {
    return {
      ok: false,
      code: "execution_binding_invalid",
      reason: `execution ownership could not be established: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  try {
    const expected = resolve(scope.leafPath(evidence.nodeId));
    if (abs !== expected) {
      return {
        ok: false,
        code: "path_not_contained",
        reason: `artifact path ${abs} is not the execution/node-bound path ${expected}`,
      };
    }
  } catch (err) {
    return {
      ok: false,
      code: "path_not_contained",
      reason: `artifact path failed execution/node containment: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const identity = observeIdentity(abs);
  if (identity === null) {
    return { ok: false, code: "artifact_absent", reason: `artifact ${abs} does not exist` };
  }
  if (identity.type !== "file") {
    return {
      ok: false,
      code: "path_not_contained",
      reason: `artifact ${abs} is a ${identity.type}, not a regular file`,
    };
  }

  if (typeof constants.O_NOFOLLOW !== "number") {
    return { ok: false, code: "artifact_unreadable", reason: "O_NOFOLLOW unavailable for deliverable read" };
  }
  let bytes: Buffer;
  try {
    const fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.ino === 0n || opened.dev !== identity.dev || opened.ino !== identity.ino) {
        return { ok: false, code: "artifact_unreadable", reason: `artifact ${abs} changed while opening` };
      }
      scope.revalidate();
      bytes = readFileSync(fd);
      const after = observeIdentity(abs);
      if (after === null || after.type !== "file" || !sameObject(after, identity)) {
        return { ok: false, code: "artifact_unreadable", reason: `artifact ${abs} changed while reading` };
      }
      scope.revalidate();
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    return {
      ok: false,
      code: "artifact_unreadable",
      reason: `artifact ${abs} is unreadable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== evidence.sha256) {
    return {
      ok: false,
      code: "digest_mismatch",
      reason:
        `artifact ${abs} does not match the digest recorded for node ` +
        `${evidence.nodeId} (recorded ${evidence.sha256.slice(0, 16)}…, ` +
        `found ${actual.slice(0, 16)}…)`,
    };
  }

  if (bytes.length !== evidence.bytes) {
    return {
      ok: false,
      code: "bytes_mismatch",
      reason: `artifact ${abs} has ${bytes.length} bytes, not the recorded ${evidence.bytes}`,
    };
  }

  return { ok: true, content: bytes.toString("utf8") };
}
