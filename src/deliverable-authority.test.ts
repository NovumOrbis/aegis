/**
 * Deliverable authority suite (Security work E; ADR-004 B2-006 — fully
 * mandatory, no residual component).
 *
 * Governing requirements: deliverable identity derives from explicit
 * execution/output evidence; filename similarity is not authority; foreign,
 * stale and cross-execution artifacts fail; symlink and substitution attacks
 * fail; serve/API paths expose only evidence-bound deliverables.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync, unlinkSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { createHash } from "crypto";
import { AuditLog, type AuditEvent } from "./audit-log.js";
import {
  resolveDeliverable,
  artifactEvidenceFor,
  loadVerifiedAuditSnapshot,
  verifyArtifact,
} from "./deliverable-authority.js";
import { EXECUTION_MARKER } from "./output-paths.js";

const EXEC = "exec_deliver00001";
const OTHER = "exec_other0000001";

function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

describe("deliverable authority (Security work E / B2-006)", () => {
  let dir: string;
  let outputRoot: string;
  let outside: string;
  let snapshotCounter: number;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-deliver-"));
    outputRoot = join(dir, "outputs", EXEC);
    outside = join(dir, "outside");
    mkdirSync(outputRoot, { recursive: true, mode: 0o700 });
    writeFileSync(join(outputRoot, EXECUTION_MARKER), EXEC, { mode: 0o600 });
    mkdirSync(outside, { recursive: true, mode: 0o700 });
    snapshotCounter = 0;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const artifactPath = (nodeId: string): string => join(outputRoot, nodeId, `${nodeId}.txt`);

  /** Write a real artifact and return the event that attests to it. */
  function artifact(
    nodeId: string,
    content: string,
    over: Partial<Record<string, unknown>> = {},
    executionId = EXEC,
    seq = 1
  ): AuditEvent {
    const path = join(outputRoot, nodeId, `${nodeId}.txt`);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, content, "utf8");
    return {
      ts: `2026-08-01T10:0${seq}:00.000Z`,
      event: "NODE_COMPLETED",
      execution_id: executionId,
      seq,
      hmac: "x",
      node_id: nodeId,
      output_path: path,
      output_sha256: sha256(content),
      output_bytes: Buffer.byteLength(content, "utf8"),
      ...over,
    } as AuditEvent;
  }

  function resolve_(events: AuditEvent[], nodeTypes: Record<string, string> = {}) {
    const log = new AuditLog(join(dir, `snapshot-${snapshotCounter++}.jsonl`), "deliverable-test-secret");
    for (const source of events) {
      const { ts: _ts, event, execution_id, seq: _seq, hmac: _hmac, ...fields } = source;
      log.append(event, execution_id, fields);
    }
    const verified = loadVerifiedAuditSnapshot(log, EXEC);
    if (verified.status !== "verified") throw new Error(verified.reason);
    return resolveDeliverable({
      snapshot: verified.snapshot,
      outputRoot,
      preferredNodeTypes: ["deliver"],
      nodeTypeOf: (id) => nodeTypes[id] ?? "",
    });
  }

  // ── the authoritative path ───────────────────────────────────────────────

  describe("evidence-bound resolution", () => {
    it("serves an artifact named by this execution's evidence", () => {
      const r = resolve_([artifact("n1", "THE DELIVERABLE")]);
      expect(r.status).toBe("authoritative");
      if (r.status !== "authoritative") return;
      expect(r.content).toBe("THE DELIVERABLE");
      expect(r.nodeId).toBe("n1");
    });

    it("prefers a deliver-type node, chosen from the PLAN not the filename", () => {
      const events = [
        artifact("n1", "implementation output", {}, EXEC, 1),
        artifact("n2", "THE FINAL DELIVERABLE", {}, EXEC, 2),
      ];
      const r = resolve_(events, { n1: "implement", n2: "deliver" });
      if (r.status !== "authoritative") throw new Error(r.reason);
      expect(r.nodeId).toBe("n2");
    });

    it("picks the latest evidence when several nodes share the preferred type", () => {
      const events = [
        artifact("n1", "first", {}, EXEC, 1),
        artifact("n2", "second", {}, EXEC, 2),
      ];
      const r = resolve_(events, { n1: "deliver", n2: "deliver" });
      if (r.status !== "authoritative") throw new Error(r.reason);
      expect(r.nodeId).toBe("n2");
    });

    it("falls back to a non-preferred node when no deliver node exists", () => {
      const r = resolve_([artifact("n1", "only output")], { n1: "implement" });
      expect(r.status).toBe("authoritative");
    });
  });

  // ── filename similarity is not authority ─────────────────────────────────

  describe("filename similarity is not authority", () => {
    it("ignores a conventionally-named file with NO audit evidence", () => {
      // The exact filename the old implementation would have served.
      writeFileSync(join(outputRoot, "n1.txt"), "PLANTED BY SOMEONE ELSE", "utf8");
      const r = resolve_([]);
      expect(r.status).toBe("unauthenticated");
      if (r.status !== "unauthenticated") return;
      expect(r.code).toBe("no_completed_nodes");
    });

    it("ignores a plausible deliverable filename that no event names", () => {
      for (const name of ["deliverable.txt", "final.txt", "output.txt", "README.md"]) {
        writeFileSync(join(outputRoot, name), "NOT AUTHORITATIVE", "utf8");
      }
      expect(resolve_([]).status).toBe("unauthenticated");
    });

    it("does not scan the directory to find candidates", () => {
      writeFileSync(join(outputRoot, "n99.txt"), "UNRELATED", "utf8");
      const r = resolve_([artifact("n1", "real")]);
      if (r.status !== "authoritative") throw new Error(r.reason);
      expect(r.content).toBe("real");
      expect(r.nodeId).toBe("n1");
    });
  });

  // ── state-only events (C18) ──────────────────────────────────────────────

  describe("state-only events cannot name an artifact (C18)", () => {
    it("rejects a NODE_COMPLETED with no output_path", () => {
      writeFileSync(join(outputRoot, "n1.txt"), "ON DISK ANYWAY", "utf8");
      const e = artifact("n1", "x");
      delete (e as Record<string, unknown>)["output_path"];
      const r = resolve_([e]);
      expect(r.status).toBe("unauthenticated");
      if (r.status !== "unauthenticated") return;
      expect(r.code).toBe("state_only_events");
    });

    it("rejects a NODE_COMPLETED with no output_sha256", () => {
      const e = artifact("n1", "x");
      delete (e as Record<string, unknown>)["output_sha256"];
      expect(resolve_([e]).status).toBe("unauthenticated");
    });

    it("rejects a NODE_COMPLETED with no exact output byte count", () => {
      const e = artifact("n1", "x");
      delete (e as Record<string, unknown>)["output_bytes"];
      expect(resolve_([e]).status).toBe("unauthenticated");
    });

    it("rejects a malformed digest", () => {
      for (const bad of ["", "nothex", "abc", "A".repeat(64), 12345, null]) {
        const e = artifact("n1", "x", { output_sha256: bad });
        expect(resolve_([e]).status).toBe("unauthenticated");
      }
    });

    it("artifactEvidenceFor drops every state-only event", () => {
      const complete = artifact("n1", "x");
      const stateOnly = artifact("n2", "y");
      delete (stateOnly as Record<string, unknown>)["output_path"];
      const evidence = artifactEvidenceFor([complete, stateOnly], EXEC);
      expect(evidence.map(e => e.nodeId)).toEqual(["n1"]);
    });
  });

  // ── cross-execution / stale / foreign ────────────────────────────────────

  describe("cross-execution, stale and foreign artifacts fail", () => {
    it("ignores evidence from a different execution", () => {
      const r = resolve_([artifact("n1", "ANOTHER RUN'S OUTPUT", {}, OTHER)]);
      expect(r.status).toBe("unauthenticated");
      if (r.status !== "unauthenticated") return;
      expect(r.code).toBe("no_completed_nodes");
    });

    it("does not serve a foreign execution's artifact even at the same path", () => {
      const mine = artifact("n1", "MINE", {}, EXEC, 1);
      // Another execution overwrites the same conventional path.
      writeFileSync(artifactPath("n1"), "THEIRS", "utf8");
      const r = resolve_([mine]);
      // The digest no longer matches what my execution recorded.
      expect(r.status).toBe("unauthenticated");
      if (r.status !== "unauthenticated") return;
      expect(r.code).toBe("digest_mismatch");
    });

    it("rejects a stale artifact whose content changed after the event", () => {
      const e = artifact("n1", "ORIGINAL");
      writeFileSync(artifactPath("n1"), "MODIFIED AFTERWARDS", "utf8");
      const r = resolve_([e]);
      expect(r.status).toBe("unauthenticated");
      if (r.status !== "unauthenticated") return;
      expect(r.code).toBe("digest_mismatch");
    });

    it("rejects a truncated artifact", () => {
      const e = artifact("n1", "the full original content");
      writeFileSync(artifactPath("n1"), "the full", "utf8");
      expect(resolve_([e]).status).toBe("unauthenticated");
    });

    it("rejects a byte-count mismatch even when a forged digest matches", () => {
      const e = artifact("n1", "exact bytes", { output_bytes: 999 });
      const r = resolve_([e]);
      expect(r.status).toBe("unauthenticated");
      if (r.status === "unauthenticated") expect(r.code).toBe("bytes_mismatch");
    });

    it("rejects an artifact deleted after the event", () => {
      const e = artifact("n1", "gone");
      unlinkSync(artifactPath("n1"));
      const r = resolve_([e]);
      if (r.status !== "unauthenticated") throw new Error("expected refusal");
      expect(r.code).toBe("artifact_absent");
    });
  });

  describe("complete-chain authority", () => {
    it("raw or forged event arrays cannot mint an authoritative snapshot", () => {
      const event = artifact("n1", "FORGED");
      const r = resolveDeliverable({
        snapshot: { executionId: EXEC, events: [event] } as never,
        outputRoot,
      });
      expect(r.status).toBe("unauthenticated");
      if (r.status === "unauthenticated") expect(r.code).toBe("audit_chain_invalid");
    });

    it("a chain-invalid NODE_COMPLETED cannot reach the resolver", () => {
      const event = artifact("n1", "ATTACKER-CHOSEN");
      const logPath = join(dir, "broken-chain.jsonl");
      const log = new AuditLog(logPath, "deliverable-test-secret");
      const { ts: _ts, event: kind, execution_id, seq: _seq, hmac: _hmac, ...fields } = event;
      log.append(kind, execution_id, fields);
      writeFileSync(logPath, readFileSync(logPath, "utf8").replace('"node_id":"n1"', '"node_id":"n9"'));
      const verified = loadVerifiedAuditSnapshot(log, EXEC);
      expect(verified.status).toBe("invalid");
      if (verified.status === "invalid") expect(verified.code).toBe("audit_chain_invalid");
    });
  });

  // ── containment and substitution attacks ─────────────────────────────────

  describe("containment and substitution attacks fail", () => {
    it("rejects evidence naming a path outside the output root", () => {
      const secret = join(outside, "secret.txt");
      writeFileSync(secret, "SECRET", "utf8");
      const e = artifact("n1", "x", {
        output_path: secret,
        output_sha256: sha256("SECRET"),
      });
      const r = resolve_([e]);
      if (r.status !== "unauthenticated") throw new Error("expected refusal");
      expect(r.code).toBe("path_not_contained");
    });

    it("rejects a traversal in the recorded path", () => {
      const e = artifact("n1", "x", {
        output_path: join(outputRoot, "..", "outside", "secret.txt"),
      });
      expect(resolve_([e]).status).toBe("unauthenticated");
    });

    it("rejects an artifact replaced by a symlink", () => {
      const e = artifact("n1", "REAL");
      const target = join(outside, "secret.txt");
      writeFileSync(target, "SECRET", "utf8");
      unlinkSync(artifactPath("n1"));
      symlinkSync(target, artifactPath("n1"));

      const r = resolve_([e]);
      expect(r.status).toBe("unauthenticated");
      if (r.status !== "unauthenticated") return;
      expect(r.code).toBe("path_not_contained");
    });

    it("rejects a directory standing in for an artifact", () => {
      const e = artifact("n1", "x");
      unlinkSync(artifactPath("n1"));
      mkdirSync(artifactPath("n1"));
      expect(resolve_([e]).status).toBe("unauthenticated");
    });

    it("verifyArtifact refuses before reading an uncontained path", () => {
      const v = verifyArtifact(
        { nodeId: "n1", path: join(outside, "secret.txt"), sha256: sha256("SECRET"), bytes: 6, seq: 1, ts: "" },
        outputRoot,
        EXEC
      );
      expect(v.ok).toBe(false);
      if (v.ok) return;
      expect(v.code).toBe("path_not_contained");
    });
  });

  // ── explicit refusal, never silent degradation ───────────────────────────

  describe("refusal is explicit", () => {
    it("records every rejected candidate and why", () => {
      const good = artifact("n2", "GOOD", {}, EXEC, 2);
      const bad = artifact("n1", "ORIGINAL", {}, EXEC, 1);
      writeFileSync(artifactPath("n1"), "TAMPERED", "utf8");
      unlinkSync(artifactPath("n2")); // make the good one absent too

      const r = resolve_([bad, good]);
      if (r.status !== "unauthenticated") throw new Error("expected refusal");
      expect(r.rejected).toHaveLength(2);
      expect(r.rejected.map(x => x.code).sort()).toEqual(["artifact_absent", "digest_mismatch"]);
      expect(r.reason).toMatch(/could not be authenticated|2 candidates rejected/);
    });

    it("names the reason when there is no evidence at all", () => {
      const r = resolve_([]);
      if (r.status !== "unauthenticated") throw new Error("expected refusal");
      expect(r.reason).toMatch(/no completed nodes/);
    });
  });
});
