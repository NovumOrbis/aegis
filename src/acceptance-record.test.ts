import { createHash } from "crypto";
import { copyFileSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { describe, expect, it } from "vitest";
import {
  AcceptanceAppendBoundaryError,
  AuditIntegrityError,
  AuditLog,
  type AuditEvent,
} from "./audit-log.js";
import {
  ACCEPTANCE_EVALUATION_KINDS,
  ACCEPTANCE_EVALUATION_RESULTS,
  AcceptanceBindingError,
  AcceptanceFinalityError,
  AcceptanceRecordValidationError,
  AcceptanceTargetStaleError,
  acceptanceStaleness,
  ACCEPTANCE_RECORDED_EVENT,
  assertAcceptanceAppendBinding,
  canonicalAcceptanceSemantics,
  computeTargetSnapshotDigest,
  recordAcceptance,
  readAcceptanceRecords,
  summarizeAcceptance,
  type AcceptanceReviewTargetAssertion,
  type AcceptanceRecord,
  type AcceptanceRecordInput,
} from "./acceptance-record.js";
import { automationAttribution } from "./operator-attribution.js";
import { ReplayEngine } from "./replay-engine.js";
import { contextForProject } from "./project-context.js";
import { projectGovernanceView } from "./governance-view.js";

interface Fixture {
  root: string;
  path: string;
  log: AuditLog;
  executionId: string;
  plan: AuditEvent;
  artifactEvent: AuditEvent;
  verification: AuditEvent | undefined;
  completed: AuditEvent | undefined;
  artifactDigest: string;
  artifactPath: string;
}

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function fixture(options: { verified?: boolean; completed?: boolean } = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), "aegis-g5-r2-acceptance-"));
  const path = join(root, "audit.jsonl");
  const log = new AuditLog(path, "g5-r2-acceptance-secret");
  const executionId = "exec_g5_r2_acceptance";
  const artifactDigest = digest("trusted artifact");
  const artifactPath = join(root, "outputs", "node_1.txt");
  const plan = log.append("PLAN_CREATED", executionId, {
    goal: "evaluate this output",
    risk_level: "L1",
    node_count: 1,
    nodes: ["node_1"],
    approved_by: "auto",
  });
  const artifactEvent = log.append("NODE_COMPLETED", executionId, {
    node_id: "node_1",
    output_path: artifactPath,
    output_sha256: artifactDigest,
    output_bytes: "trusted artifact".length,
  });
  const verification = options.verified === false
    ? undefined
    : log.append("AUDIT_PASS", executionId, {
        node_id: "node_1",
        audit_layer: "llm_judge",
        required_layers: ["llm_judge"],
        verification_state: "VERIFIED",
        reason_code: "verified_pass",
      });
  const completed = options.completed === false
    ? undefined
    : log.append("EXECUTION_COMPLETED", executionId, {});
  return { root, path, log, executionId, plan, artifactEvent, verification, completed, artifactDigest, artifactPath };
}

function bareFixture(): { root: string; path: string; log: AuditLog; executionId: string } {
  const root = mkdtempSync(join(tmpdir(), "aegis-g5-r2-import-"));
  const path = join(root, "audit.jsonl");
  const log = new AuditLog(path, "g5-r2-import-secret");
  const executionId = "exec_g5_r2_import";
  log.append("PLAN_CREATED", executionId, { goal: "historical", risk_level: "L1", node_count: 0, nodes: [], approved_by: "auto" });
  return { root, path, log, executionId };
}

function input(f: Fixture, overrides: Partial<AcceptanceRecordInput> = {}): AcceptanceRecordInput {
  return {
    acceptance_id: `accept_${Math.random().toString(16).slice(2)}`,
    target_execution: f.executionId,
    target_run_id: "run_g5_r2_acceptance",
    target_plan_hash: "plan_hash_g5_r2",
    target_decision_id: "decision_g5_r2",
    target_artifact: { node_id: "node_1", artifact_kind: "output" },
    evaluation_kind: "diagnostic",
    evaluation_result: "acknowledged",
    recorded_at: "2026-09-20T01:02:03.000Z",
    ...overrides,
  };
}

function close(root: string): void {
  rmSync(root, { recursive: true, force: true });
}

function snapshotWith(
  record: AcceptanceRecord,
  patch: Partial<AcceptanceRecord["target_snapshot"]>,
): AcceptanceRecord["target_snapshot"] {
  const { snapshot_digest: _ignored, ...withoutDigest } = { ...record.target_snapshot, ...patch };
  return { ...withoutDigest, snapshot_digest: computeTargetSnapshotDigest(withoutDigest) };
}

function terminalRejection(f: Fixture, acceptanceId: string): AcceptanceRecord {
  return recordAcceptance(f.log, input(f, {
    acceptance_id: acceptanceId,
    evaluation_kind: "outcome",
    evaluation_result: "rejected_by_evaluator",
  })).record;
}

function reviewTargetFor(f: Fixture): AcceptanceReviewTargetAssertion {
  const copyPath = join(f.root, "review-target.jsonl");
  copyFileSync(f.path, copyPath);
  try {
    const preview = recordAcceptance(new AuditLog(copyPath, "g5-r2-acceptance-secret"), input(f, {
      acceptance_id: "accept_review_target_preview",
      evaluation_kind: "diagnostic",
      evaluation_result: "acknowledged",
    })).record;
    return {
      target_execution: preview.target_execution,
      artifact_id: preview.target_artifact.artifact_id,
      artifact_digest: preview.target_artifact.artifact_digest as string,
      snapshot_digest: preview.target_snapshot.snapshot_digest,
    };
  } finally {
    rmSync(copyPath, { force: true });
  }
}

function appendVerifiedArtifact(
  f: Fixture,
  artifactName: string,
): { digest: string; event: AuditEvent } {
  const content = `replacement artifact ${artifactName}`;
  const digestValue = digest(content);
  const artifactEvent = f.log.append("NODE_COMPLETED", f.executionId, {
    node_id: "node_1",
    output_path: join(f.root, "outputs", `${artifactName}.txt`),
    output_sha256: digestValue,
    output_bytes: content.length,
  });
  f.log.append("AUDIT_PASS", f.executionId, {
    node_id: "node_1",
    audit_layer: "llm_judge",
    required_layers: ["llm_judge"],
    verification_state: "VERIFIED",
    reason_code: "verified_pass",
  });
  return { digest: digestValue, event: artifactEvent };
}

describe("ADR-007 G5 R3 evidence-bound acceptance records", () => {
  it("derives artifact, verification, lifecycle, and HMAC snapshot from trusted evidence", () => {
    const f = fixture();
    try {
      const written = recordAcceptance(f.log, input(f));
      expect(written.event.event).toBe(ACCEPTANCE_RECORDED_EVENT);
      expect(written.record.target_artifact).toMatchObject({
        binding: "audit_evidence",
        node_id: "node_1",
        artifact_digest: f.artifactDigest,
        artifact_path: f.artifactPath,
        evidence_seq: f.artifactEvent.seq,
      });
      expect(written.record.target_snapshot).toMatchObject({
        audit_seq: f.completed?.seq,
        prior_audit_hmac: f.completed?.hmac,
        execution_state: "completed",
        verification_state: "VERIFIED",
        cancellation_state: "none",
        artifact_digest: f.artifactDigest,
      });
      expect(f.log.verify()).toEqual({ valid: true });
      expect(readAcceptanceRecords(f.log.read(f.executionId), f.executionId)).toEqual([written.record]);
    } finally {
      close(f.root);
    }
  });

  it("rejects a fake artifact digest and path-only artifact identity", () => {
    const f = fixture();
    try {
      expect(() => recordAcceptance(f.log, input(f, {
        target_artifact: { node_id: "node_1", artifact_digest: "b".repeat(64) },
      }))).toThrow(AcceptanceBindingError);
      expect(() => recordAcceptance(f.log, input(f, {
        target_artifact: { artifact_path: f.artifactPath },
      }))).toThrow(AcceptanceBindingError);
      expect(f.log.read(f.executionId)).toHaveLength(4);
    } finally {
      close(f.root);
    }
  });

  it("rejects a fake completed lifecycle snapshot", () => {
    const f = fixture({ completed: false });
    try {
      expect(() => recordAcceptance(f.log, input(f, {
        target_snapshot: {
          audit_seq: f.verification?.seq,
          execution_state: "completed",
        },
      }))).toThrow(AcceptanceBindingError);
    } finally {
      close(f.root);
    }
  });

  it("rejects a fake VERIFIED/verified_pass snapshot without audit evidence", () => {
    const f = fixture({ verified: false, completed: false });
    try {
      expect(() => recordAcceptance(f.log, input(f, {
        target_snapshot: {
          audit_seq: f.artifactEvent.seq,
          verification_state: "VERIFIED",
        },
        evaluation_result: "accepted_by_evaluator",
        evaluation_kind: "outcome",
      }))).toThrow(AcceptanceBindingError);
    } finally {
      close(f.root);
    }
  });

  it("stores the artifact digest selected from artifactEvidenceFor", () => {
    const f = fixture();
    try {
      const written = recordAcceptance(f.log, input(f, { target_artifact: { node_id: "node_1" } }));
      expect(written.record.target_artifact.artifact_digest).toBe(f.artifactDigest);
      expect(written.record.target_artifact.artifact_digest).not.toBe("caller-only");
    } finally {
      close(f.root);
    }
  });

  it("stores verification and lifecycle snapshots equal to trusted derivation", () => {
    const f = fixture();
    try {
      const written = recordAcceptance(f.log, input(f));
      expect(written.record.target_snapshot.verification_state).toBe("VERIFIED");
      expect(written.record.target_snapshot.execution_state).toBe("completed");
      expect(written.record.target_snapshot.audit_seq).toBe(f.completed?.seq);
    } finally {
      close(f.root);
    }
  });

  it("derives kind-aware semantic statuses while preserving raw evaluation facts", () => {
    const f = fixture();
    try {
      const write = (acceptance_id: string, evaluation_kind: string, evaluation_result: string): AcceptanceRecord =>
        recordAcceptance(f.log, input(f, { acceptance_id, evaluation_kind, evaluation_result })).record;
      const outcomeAccepted = write("accept_semantic_outcome", "outcome", "accepted_by_evaluator");
      const diagnosticAccepted = write("accept_semantic_diagnostic", "diagnostic", "accepted_by_evaluator");
      const pilotAccepted = write("accept_semantic_pilot", "pilot_feedback", "accepted_by_evaluator");
      const automatedAccepted = write("accept_semantic_automated", "automated_assessment", "accepted_by_evaluator");
      const rejectedDiagnostic = write("reject_semantic_diagnostic", "diagnostic", "rejected_by_evaluator");
      const acknowledged = write("ack_semantic_diagnostic", "diagnostic", "acknowledged");
      const rejectedOutcome = write("reject_semantic_outcome", "outcome", "rejected_by_evaluator");

      expect(canonicalAcceptanceSemantics([])).toEqual({ status: "no_evaluation", conflict: false });
      expect(canonicalAcceptanceSemantics([outcomeAccepted])).toEqual({
        status: "accepted_outcome_evaluation",
        conflict: false,
      });
      expect(canonicalAcceptanceSemantics([diagnosticAccepted])).toEqual({
        status: "non_outcome_positive_evaluation",
        conflict: false,
      });
      expect(canonicalAcceptanceSemantics([pilotAccepted])).toEqual({
        status: "non_outcome_positive_evaluation",
        conflict: false,
      });
      expect(canonicalAcceptanceSemantics([automatedAccepted])).toEqual({
        status: "non_outcome_positive_evaluation",
        conflict: false,
      });
      expect(canonicalAcceptanceSemantics([rejectedOutcome, rejectedDiagnostic])).toEqual({
        status: "rejected_evaluation",
        conflict: false,
      });
      expect(canonicalAcceptanceSemantics([acknowledged])).toEqual({ status: "no_evaluation", conflict: false });
      expect(canonicalAcceptanceSemantics([outcomeAccepted, rejectedOutcome])).toEqual({
        status: "mixed_evaluation",
        conflict: true,
      });
      expect(canonicalAcceptanceSemantics([outcomeAccepted, diagnosticAccepted])).toEqual({
        status: "mixed_evaluation",
        conflict: true,
      });
      expect(outcomeAccepted.evaluation_kind).toBe("outcome");
      expect(outcomeAccepted.evaluation_result).toBe("accepted_by_evaluator");
    } finally {
      close(f.root);
    }
  });

  it("gives untrusted provenance precedence without creating trusted semantics", () => {
    const trusted = fixture();
    const imported = bareFixture();
    try {
      const trustedOutcome = recordAcceptance(trusted.log, input(trusted, {
        acceptance_id: "accept_trusted_for_untrusted_mix",
        evaluation_kind: "outcome",
        evaluation_result: "accepted_by_evaluator",
      })).record;
      const importedEvaluation = recordAcceptance(imported.log, {
        acceptance_id: "accept_untrusted_for_mix",
        target_execution: imported.executionId,
        evaluation_kind: "diagnostic",
        evaluation_result: "accepted_by_evaluator",
        import_provenance: { imported: true, source: "external-mix.json" },
        recorded_at: "2026-09-20T01:02:03.000Z",
      }).record;

      const summary = summarizeAcceptance([trustedOutcome, importedEvaluation]);
      expect(summary.semantic).toEqual({ status: "untrusted_evaluation", conflict: true });
      expect(summary.trusted).toBe(false);
      expect(summary.untrusted).toBe(true);
      expect(summary.deliverable_status).toBe("untrusted");
    } finally {
      close(trusted.root);
      close(imported.root);
    }
  });

  it("rejects unknown raw kind and result values and fails closed on historical unknowns", () => {
    const f = fixture();
    try {
      const before = f.log.read(f.executionId).length;
      expect(() => recordAcceptance(f.log, input(f, {
        acceptance_id: "accept_unknown_kind",
        evaluation_kind: "future_kind",
      }))).toThrow(AcceptanceRecordValidationError);
      expect(() => recordAcceptance(f.log, input(f, {
        acceptance_id: "accept_unknown_result",
        evaluation_result: "future_result",
      }))).toThrow(AcceptanceRecordValidationError);
      expect(f.log.read(f.executionId)).toHaveLength(before);

      const accepted = recordAcceptance(f.log, input(f, {
        acceptance_id: "accept_historical_unknown_source",
        evaluation_kind: "diagnostic",
        evaluation_result: "acknowledged",
      }));
      const historicalUnknown = {
        ...accepted.event,
        evaluation_result: "future_result",
      } as unknown as AuditEvent;
      expect(() => readAcceptanceRecords([historicalUnknown], f.executionId)).toThrow(AcceptanceRecordValidationError);
    } finally {
      close(f.root);
    }
  });

  it("F-C1 T23 blocks generic append for ACCEPTANCE_RECORDED before any write", () => {
    const f = fixture();
    try {
      const before = readFileSync(f.path, "utf8");
      expect(() => f.log.append(ACCEPTANCE_RECORDED_EVENT, f.executionId, {})).toThrow(AcceptanceAppendBoundaryError);
      expect(() => f.log.appendGuarded(ACCEPTANCE_RECORDED_EVENT, f.executionId, {}, () => true)).toThrow(AcceptanceAppendBoundaryError);
      expect(readFileSync(f.path, "utf8")).toBe(before);
    } finally {
      close(f.root);
    }
  });

  it("re-derives every dedicated append binding before accepting even an always-true guard", () => {
    const f = fixture();
    try {
      const valid = recordAcceptance(f.log, input(f, {
        acceptance_id: "accept_boundary_source",
        evaluation_kind: "diagnostic",
        evaluation_result: "acknowledged",
      })).record;

      const attempt = (candidate: AcceptanceRecord): void => {
        const before = readFileSync(f.path, "utf8");
        expect(() => f.log.appendAcceptance(
          f.executionId,
          candidate as unknown as Record<string, unknown>,
          () => true,
        )).toThrow(AcceptanceBindingError);
        expect(readFileSync(f.path, "utf8")).toBe(before);
      };

      attempt({
        ...valid,
        acceptance_id: "accept_forged_seq",
        target_snapshot: snapshotWith(valid, {
          audit_seq: valid.target_snapshot.audit_seq + 1,
        }),
      });
      attempt({
        ...valid,
        acceptance_id: "accept_forged_hmac",
        target_snapshot: snapshotWith(valid, {
          prior_audit_hmac: "forged-prior-hmac",
        }),
      });
      attempt({
        ...valid,
        acceptance_id: "accept_forged_digest",
        target_artifact: {
          ...valid.target_artifact,
          artifact_digest: "b".repeat(64),
        },
        target_snapshot: snapshotWith(valid, {
          artifact_digest: "b".repeat(64),
        }),
      });
      attempt({ ...valid, acceptance_id: valid.acceptance_id });
    } finally {
      close(f.root);
    }

    const unverified = fixture({ verified: false });
    try {
      const valid = recordAcceptance(unverified.log, input(unverified, {
        acceptance_id: "accept_unverified_source",
        evaluation_kind: "diagnostic",
        evaluation_result: "acknowledged",
      })).record;
      const before = readFileSync(unverified.path, "utf8");
      expect(() => unverified.log.appendAcceptance(
        unverified.executionId,
        {
          ...valid,
          acceptance_id: "accept_forged_verified",
          target_snapshot: snapshotWith(valid, { verification_state: "VERIFIED" }),
        } as unknown as Record<string, unknown>,
        () => true,
      )).toThrow(AcceptanceBindingError);
      expect(readFileSync(unverified.path, "utf8")).toBe(before);
    } finally {
      close(unverified.root);
    }
  });

  it("keeps an imported unbound diagnostic explicitly untrusted and non-deliverable", () => {
    const f = bareFixture();
    try {
      const written = recordAcceptance(f.log, {
        acceptance_id: "accept_unbound_import",
        target_execution: f.executionId,
        evaluation_kind: "diagnostic",
        evaluation_result: "acknowledged",
        import_provenance: { imported: true, source: "external-evaluation.json" },
        recorded_at: "2026-09-20T01:02:03.000Z",
      });
      expect(written.record.target_artifact.binding).toBe("unbound_import");
      expect(written.record.import_provenance).toMatchObject({ imported: true, untrusted: true });
      const summary = summarizeAcceptance([written.record]);
      expect(summary.semantic).toEqual({ status: "untrusted_evaluation", conflict: false });
      expect(summary.untrusted).toBe(true);
      expect(summary.deliverable_status).toBe("untrusted");
      expect(summary.winner).toBeNull();
    } finally {
      close(f.root);
    }
  });

  it("enforces the canonical unbound target at the durable append boundary", () => {
    const f = bareFixture();
    try {
      const canonical = recordAcceptance(f.log, {
        acceptance_id: "accept_unbound_canonical_source",
        target_execution: f.executionId,
        evaluation_kind: "diagnostic",
        evaluation_result: "acknowledged",
        import_provenance: { imported: true, source: "canonical.json" },
        recorded_at: "2026-09-20T01:02:03.000Z",
      }).record;

      const attempt = (candidate: AcceptanceRecord): void => {
        const before = readFileSync(f.path, "utf8");
        expect(() => f.log.appendAcceptance(
          f.executionId,
          candidate as unknown as Record<string, unknown>,
          () => true,
        )).toThrow(AcceptanceBindingError);
        expect(readFileSync(f.path, "utf8")).toBe(before);
      };

      attempt({
        ...canonical,
        acceptance_id: "accept_unbound_fake_verified",
        evaluation_kind: "outcome",
        evaluation_result: "accepted_by_evaluator",
        target_snapshot: snapshotWith(canonical, { verification_state: "VERIFIED" }),
      });
      attempt({
        ...canonical,
        acceptance_id: "accept_unbound_fake_completed",
        target_snapshot: snapshotWith(canonical, { execution_state: "completed" }),
      });
      attempt({
        ...canonical,
        acceptance_id: "accept_unbound_fake_cancelled",
        target_snapshot: snapshotWith(canonical, { cancellation_state: "confirmed" }),
      });
      attempt({
        ...canonical,
        acceptance_id: "accept_unbound_fake_artifact_id",
        target_artifact: { ...canonical.target_artifact, artifact_id: "fabricated_artifact" },
      });
      attempt({
        ...canonical,
        acceptance_id: "accept_unbound_fake_artifact_kind",
        target_artifact: { ...canonical.target_artifact, artifact_kind: "verified_release_bundle" },
      });
      attempt({
        ...canonical,
        acceptance_id: "accept_unbound_fake_identity",
        target_run_id: "fabricated_run",
        target_plan_hash: "fabricated_plan",
        target_decision_id: "fabricated_decision",
      });

      const beforeCanonicalAppend = readFileSync(f.path, "utf8");
      const canonicalEvent = f.log.appendAcceptance(
        f.executionId,
        { ...canonical, acceptance_id: "accept_unbound_direct_canonical" } as unknown as Record<string, unknown>,
        () => true,
      );
      expect(canonicalEvent?.event).toBe(ACCEPTANCE_RECORDED_EVENT);
      expect(readFileSync(f.path, "utf8")).not.toBe(beforeCanonicalAppend);

      const beforeOutcome = readFileSync(f.path, "utf8");
      expect(() => f.log.appendAcceptance(
        f.executionId,
        {
          ...canonical,
          acceptance_id: "accept_unbound_direct_outcome",
          evaluation_kind: "outcome",
          evaluation_result: "accepted_by_evaluator",
        } as unknown as Record<string, unknown>,
        () => true,
      )).toThrow(AcceptanceRecordValidationError);
      expect(readFileSync(f.path, "utf8")).toBe(beforeOutcome);
    } finally {
      close(f.root);
    }
  });

  it("does not let imported provenance bypass the VERIFIED eligibility gate", () => {
    const unknown = bareFixture();
    try {
      expect(() => recordAcceptance(unknown.log, {
        acceptance_id: "accept_import_unknown",
        target_execution: unknown.executionId,
        evaluation_kind: "outcome",
        evaluation_result: "accepted_by_evaluator",
        import_provenance: { imported: true, source: "unknown.json" },
        recorded_at: "2026-09-20T01:02:03.000Z",
      })).toThrow(AcceptanceRecordValidationError);
      expect(unknown.log.read(unknown.executionId)).toHaveLength(1);
    } finally {
      close(unknown.root);
    }

    const unverified = fixture({ verified: false });
    try {
      expect(() => recordAcceptance(unverified.log, input(unverified, {
        acceptance_id: "accept_import_unverified",
        evaluation_kind: "outcome",
        evaluation_result: "accepted_by_evaluator",
        import_provenance: { imported: true, source: "unverified.json" },
      }))).toThrow(AcceptanceRecordValidationError);
      expect(unverified.log.read(unverified.executionId)).toHaveLength(3);
    } finally {
      close(unverified.root);
    }
  });

  it("allows imported outcome evidence only when local derivation is VERIFIED, while retaining untrusted origin", () => {
    const f = fixture();
    try {
      const written = recordAcceptance(f.log, input(f, {
        acceptance_id: "accept_import_verified",
        evaluation_kind: "outcome",
        evaluation_result: "accepted_by_evaluator",
        import_provenance: { imported: true, source: "verified.json", untrusted: false },
      }));
      expect(written.record.target_snapshot.verification_state).toBe("VERIFIED");
      expect(written.record.import_provenance).toMatchObject({ imported: true, untrusted: true });
      expect(summarizeAcceptance([written.record]).deliverable_status).toBe("untrusted");
    } finally {
      close(f.root);
    }
  });

  it("does not let an accepted evaluation change replayed lifecycle facts", () => {
    const f = fixture();
    try {
      const before = new ReplayEngine(f.log).replay(f.executionId);
      recordAcceptance(f.log, input(f, {
        evaluation_kind: "outcome",
        evaluation_result: "accepted_by_evaluator",
      }));
      const after = new ReplayEngine(f.log).replay(f.executionId);
      expect(after.completedAt).toBe(before.completedAt);
      expect(after.nodeStates).toEqual(before.nodeStates);
      expect(after.timeline.filter(event => event.event === "EXECUTION_COMPLETED")).toHaveLength(1);
    } finally {
      close(f.root);
    }
  });

  it("keeps multiple reviewers as mixed evidence with no winner", () => {
    const f = fixture();
    try {
      const accepted = recordAcceptance(f.log, input(f, {
        acceptance_id: "accept_reviewer_a",
        evaluation_kind: "outcome",
        evaluation_result: "accepted_by_evaluator",
      }));
      const rejected = recordAcceptance(f.log, input(f, {
        acceptance_id: "accept_reviewer_b",
        evaluation_result: "rejected_by_evaluator",
      }));
      const summary = summarizeAcceptance([accepted.record, rejected.record]);
      expect(summary.semantic).toEqual({ status: "mixed_evaluation", conflict: true });
      expect(summary.evaluation_result).toBe("mixed");
      expect(summary.conflicts).toBe(true);
      expect(summary.winner).toBeNull();
    } finally {
      close(f.root);
    }
  });

  it("F-C1 T1 rejects an outcome acceptance after a terminal rejection without appending", () => {
    const f = fixture();
    try {
      terminalRejection(f, "reject_terminal_t1");
      const before = readFileSync(f.path, "utf8");
      expect(() => recordAcceptance(f.log, input(f, {
        acceptance_id: "accept_after_terminal_t1",
        evaluation_kind: "outcome",
        evaluation_result: "accepted_by_evaluator",
      }))).toThrow(AcceptanceFinalityError);
      expect(readFileSync(f.path, "utf8")).toBe(before);
    } finally {
      close(f.root);
    }
  });

  it("F-C1 T2 rejects a second terminal rejection without appending", () => {
    const f = fixture();
    try {
      terminalRejection(f, "reject_terminal_t2_first");
      const before = readFileSync(f.path, "utf8");
      expect(() => terminalRejection(f, "reject_terminal_t2_second")).toThrow(AcceptanceFinalityError);
      expect(readFileSync(f.path, "utf8")).toBe(before);
    } finally {
      close(f.root);
    }
  });

  it("F-C1 T3 allows an accepted outcome before its terminal rejection", () => {
    const f = fixture();
    try {
      const accepted = recordAcceptance(f.log, input(f, {
        acceptance_id: "accept_before_terminal_t3",
        evaluation_kind: "outcome",
        evaluation_result: "accepted_by_evaluator",
      }));
      const rejected = terminalRejection(f, "reject_after_accept_t3");
      expect(readAcceptanceRecords(f.log.read(f.executionId), f.executionId)).toEqual([
        accepted.record,
        rejected,
      ]);
      const summary = summarizeAcceptance([accepted.record, rejected]);
      expect(summary.semantic).toEqual({ status: "mixed_evaluation", conflict: true });
      expect(summary.winner).toBeNull();
    } finally {
      close(f.root);
    }
  });

  it("F-C1 T4 allows a non-outcome positive evaluation before rejection", () => {
    const f = fixture();
    try {
      recordAcceptance(f.log, input(f, {
        acceptance_id: "diagnostic_before_terminal_t4",
        evaluation_kind: "diagnostic",
        evaluation_result: "accepted_by_evaluator",
      }));
      const rejected = terminalRejection(f, "reject_after_diagnostic_t4");
      expect(rejected.evaluation_kind).toBe("outcome");
      expect(readAcceptanceRecords(f.log.read(f.executionId), f.executionId)).toHaveLength(2);
    } finally {
      close(f.root);
    }
  });

  it("F-C1 T5 rejects every raw result and kind after terminal rejection", () => {
    const f = fixture();
    try {
      terminalRejection(f, "reject_terminal_t5");
      const before = readFileSync(f.path, "utf8");
      for (const evaluationKind of ACCEPTANCE_EVALUATION_KINDS) {
        for (const evaluationResult of ACCEPTANCE_EVALUATION_RESULTS.filter(result => result !== "mixed")) {
          expect(() => recordAcceptance(f.log, input(f, {
            acceptance_id: `after_terminal_t5_${evaluationKind}_${evaluationResult}`,
            evaluation_kind: evaluationKind,
            evaluation_result: evaluationResult,
          }))).toThrow(AcceptanceFinalityError);
        }
      }
      expect(readFileSync(f.path, "utf8")).toBe(before);
    } finally {
      close(f.root);
    }
  });

  it("F-C1 T6 treats a new artifact identity in the same execution as a new candidate", () => {
    const f = fixture();
    try {
      terminalRejection(f, "reject_artifact_x_t6");
      const replacement = appendVerifiedArtifact(f, "node_1_replacement_t6");
      const accepted = recordAcceptance(f.log, input(f, {
        acceptance_id: "accept_artifact_y_t6",
        target_artifact: { artifact_digest: replacement.digest },
        evaluation_kind: "outcome",
        evaluation_result: "accepted_by_evaluator",
      })).record;
      expect(accepted.target_artifact.artifact_digest).toBe(replacement.digest);
      expect(accepted.target_artifact.artifact_id).toBe(
        `artifact:${f.executionId}:node_1:${replacement.event.seq}`,
      );
    } finally {
      close(f.root);
    }
  });

  it("F-C1 T7 treats a new execution as a new candidate", () => {
    const f = fixture();
    try {
      terminalRejection(f, "reject_execution_x_t7");
      const executionId = "exec_g5_r2_new_candidate_t7";
      const artifactText = "new execution artifact";
      const artifactPath = join(f.root, "outputs", "new-execution-t7.txt");
      f.log.append("PLAN_CREATED", executionId, {
        goal: "new candidate",
        risk_level: "L1",
        node_count: 1,
        nodes: ["node_new"],
        approved_by: "auto",
      });
      f.log.append("NODE_COMPLETED", executionId, {
        node_id: "node_new",
        output_path: artifactPath,
        output_sha256: digest(artifactText),
        output_bytes: artifactText.length,
      });
      f.log.append("AUDIT_PASS", executionId, {
        node_id: "node_new",
        audit_layer: "llm_judge",
        required_layers: ["llm_judge"],
        verification_state: "VERIFIED",
        reason_code: "verified_pass",
      });
      f.log.append("EXECUTION_COMPLETED", executionId, {});
      const accepted = recordAcceptance(f.log, {
        acceptance_id: "accept_execution_y_t7",
        target_execution: executionId,
        target_artifact: { node_id: "node_new" },
        evaluation_kind: "outcome",
        evaluation_result: "accepted_by_evaluator",
        recorded_at: "2026-09-20T01:02:03.000Z",
      }).record;
      expect(accepted.target_execution).toBe(executionId);
    } finally {
      close(f.root);
    }
  });

  it("F-C1 T8 keeps finality across a later audit sequence for the same artifact", () => {
    const f = fixture();
    try {
      terminalRejection(f, "reject_snapshot_drift_t8");
      f.log.append("NODE_STARTED", f.executionId, { node_id: "node_1" });
      const before = readFileSync(f.path, "utf8");
      expect(() => recordAcceptance(f.log, input(f, {
        acceptance_id: "accept_later_snapshot_t8",
        evaluation_kind: "diagnostic",
        evaluation_result: "acknowledged",
      }))).toThrow(AcceptanceFinalityError);
      expect(readFileSync(f.path, "utf8")).toBe(before);
    } finally {
      close(f.root);
    }
  });

  it("F-C1 T9 keeps finality across a lifecycle-state change", () => {
    const f = fixture();
    try {
      terminalRejection(f, "reject_lifecycle_drift_t9");
      f.log.append("NODE_FAILED", f.executionId, { node_id: "node_1" });
      expect(() => recordAcceptance(f.log, input(f, {
        acceptance_id: "accept_lifecycle_drift_t9",
        evaluation_kind: "diagnostic",
        evaluation_result: "acknowledged",
      }))).toThrow(AcceptanceFinalityError);
    } finally {
      close(f.root);
    }
  });

  it("F-C1 T10 keeps finality across a cancellation-state change", () => {
    const f = fixture();
    try {
      terminalRejection(f, "reject_cancellation_drift_t10");
      f.log.append("CANCELLATION_REQUESTED", f.executionId, {
        source: "terminal",
        cancel_request_id: "cancel_finality_t10",
        cancellation_contract: "aegis.cancellation.v1",
        settle_deadline_ms: 1_900_000_000_000,
        termination_scope: "direct_owned_children",
      });
      expect(() => recordAcceptance(f.log, input(f, {
        acceptance_id: "accept_cancellation_drift_t10",
        evaluation_kind: "diagnostic",
        evaluation_result: "acknowledged",
      }))).toThrow(AcceptanceFinalityError);
    } finally {
      close(f.root);
    }
  });

  it("F-C1 T11 keeps finality across a verification-state change", () => {
    const f = fixture();
    try {
      terminalRejection(f, "reject_verification_drift_t11");
      f.log.append("AUDIT_FAIL", f.executionId, {
        node_id: "node_1",
        audit_layer: "llm_judge",
        required_layers: ["llm_judge"],
        verification_state: "UNVERIFIED",
        reason_code: "verified_fail",
      });
      expect(() => recordAcceptance(f.log, input(f, {
        acceptance_id: "accept_verification_drift_t11",
        evaluation_kind: "diagnostic",
        evaluation_result: "acknowledged",
      }))).toThrow(AcceptanceFinalityError);
    } finally {
      close(f.root);
    }
  });

  it("F-C1 T12 does not allow a snapshot-digest-only claim to reopen a rejected candidate", () => {
    const f = fixture();
    try {
      const rejected = terminalRejection(f, "reject_snapshot_digest_t12");
      f.log.append("AUDIT_PASS", f.executionId, {
        node_id: "node_1",
        audit_layer: "llm_judge",
        required_layers: ["llm_judge"],
        verification_state: "VERIFIED",
        reason_code: "verified_pass",
      });
      const laterAuditSeq = f.log.read(f.executionId).at(-1)?.seq;
      expect(laterAuditSeq).toBeGreaterThan(rejected.target_snapshot.audit_seq);
      const before = readFileSync(f.path, "utf8");
      expect(() => recordAcceptance(f.log, input(f, {
        acceptance_id: "accept_snapshot_digest_t12",
        target_snapshot: { audit_seq: laterAuditSeq },
        evaluation_kind: "diagnostic",
        evaluation_result: "acknowledged",
      }))).toThrow(AcceptanceFinalityError);
      expect(readFileSync(f.path, "utf8")).toBe(before);
    } finally {
      close(f.root);
    }
  });

  it("F-C1 T13 ignores untrusted imported outcome rejection for finality", () => {
    const f = fixture();
    try {
      const imported = recordAcceptance(f.log, input(f, {
        acceptance_id: "imported_rejection_t13",
        evaluation_kind: "outcome",
        evaluation_result: "rejected_by_evaluator",
        import_provenance: { imported: true, source: "external-t13.json" },
      })).record;
      expect(imported.import_provenance).toMatchObject({ imported: true, untrusted: true });
      const accepted = recordAcceptance(f.log, input(f, {
        acceptance_id: "local_acceptance_after_import_t13",
        evaluation_kind: "outcome",
        evaluation_result: "accepted_by_evaluator",
      })).record;
      expect(accepted.evaluation_result).toBe("accepted_by_evaluator");
    } finally {
      close(f.root);
    }
  });

  it.each([
    ["T14", "diagnostic"],
    ["T15", "pilot_feedback"],
    ["T16", "automated_assessment"],
  ] as const)("F-C1 %s does not make a non-outcome rejection final", (_label, evaluationKind) => {
    const f = fixture();
    try {
      recordAcceptance(f.log, input(f, {
        acceptance_id: `non_outcome_rejection_${evaluationKind}`,
        evaluation_kind: evaluationKind,
        evaluation_result: "rejected_by_evaluator",
      }));
      const accepted = recordAcceptance(f.log, input(f, {
        acceptance_id: `outcome_after_${evaluationKind}`,
        evaluation_kind: "outcome",
        evaluation_result: "accepted_by_evaluator",
      })).record;
      expect(accepted.evaluation_kind).toBe("outcome");
    } finally {
      close(f.root);
    }
  });

  it("F-C1 T17 exercises serialized accept-first then reject ordering", () => {
    const f = fixture();
    try {
      recordAcceptance(f.log, input(f, {
        acceptance_id: "serialized_accept_first_t17",
        evaluation_kind: "outcome",
        evaluation_result: "accepted_by_evaluator",
      }));
      const rejected = terminalRejection(f, "serialized_reject_second_t17");
      expect(rejected.evaluation_result).toBe("rejected_by_evaluator");
    } finally {
      close(f.root);
    }
  });

  it("F-C1 T18 exercises serialized reject-first then accept ordering", () => {
    const f = fixture();
    try {
      terminalRejection(f, "serialized_reject_first_t18");
      expect(() => recordAcceptance(f.log, input(f, {
        acceptance_id: "serialized_accept_second_t18",
        evaluation_kind: "outcome",
        evaluation_result: "accepted_by_evaluator",
      }))).toThrow(AcceptanceFinalityError);
    } finally {
      close(f.root);
    }
  });

  it("F-C1 T19 exercises serialized reject-first then reject ordering", () => {
    const f = fixture();
    try {
      terminalRejection(f, "serialized_reject_first_t19");
      expect(() => terminalRejection(f, "serialized_reject_second_t19")).toThrow(AcceptanceFinalityError);
    } finally {
      close(f.root);
    }
  });

  it("F-C1 T20 cannot bypass finality through snapshot drift on the durable writer", () => {
    const f = fixture();
    try {
      terminalRejection(f, "serialized_reject_before_drift_t20");
      f.log.append("NODE_STARTED", f.executionId, { node_id: "node_1" });
      const before = readFileSync(f.path, "utf8");
      expect(() => recordAcceptance(f.log, input(f, {
        acceptance_id: "serialized_accept_after_drift_t20",
        evaluation_kind: "diagnostic",
        evaluation_result: "acknowledged",
      }))).toThrow(AcceptanceFinalityError);
      expect(readFileSync(f.path, "utf8")).toBe(before);
    } finally {
      close(f.root);
    }
  });

  it("F-C1 T21 fails closed when malformed acceptance history is supplied to append admission", () => {
    const f = fixture();
    try {
      const seed = recordAcceptance(f.log, input(f, {
        acceptance_id: "history_seed_t21",
        evaluation_kind: "diagnostic",
        evaluation_result: "acknowledged",
      }));
      const baseEvents = f.log.read(f.executionId).filter(event => event.event !== ACCEPTANCE_RECORDED_EVENT);
      const malformed = { ...seed.event, evaluation_result: "future_result" } as unknown as AuditEvent;
      const before = readFileSync(f.path, "utf8");
      expect(() => assertAcceptanceAppendBinding(
        { ...seed.record, acceptance_id: "after_malformed_history_t21" } as unknown as Record<string, unknown>,
        [...baseEvents, malformed],
        f.executionId,
      )).toThrow(AcceptanceRecordValidationError);
      expect(readFileSync(f.path, "utf8")).toBe(before);
    } finally {
      close(f.root);
    }
  });

  it("F-C1 T22 fails closed when historical acceptance binding is unverifiable", () => {
    const f = fixture();
    try {
      const seed = recordAcceptance(f.log, input(f, {
        acceptance_id: "history_seed_t22",
        evaluation_kind: "diagnostic",
        evaluation_result: "acknowledged",
      }));
      const baseEvents = f.log.read(f.executionId).filter(event => event.event !== ACCEPTANCE_RECORDED_EVENT);
      const corrupted = {
        ...seed.event,
        target_snapshot: snapshotWith(seed.record, { prior_audit_hmac: "forged-prior-hmac" }),
      } as unknown as AuditEvent;
      const before = readFileSync(f.path, "utf8");
      expect(() => assertAcceptanceAppendBinding(
        { ...seed.record, acceptance_id: "after_corrupt_history_t22" } as unknown as Record<string, unknown>,
        [...baseEvents, corrupted],
        f.executionId,
      )).toThrow(AcceptanceBindingError);
      expect(readFileSync(f.path, "utf8")).toBe(before);
    } finally {
      close(f.root);
    }
  });

  it("F-C1 T24 preserves VERIFIED-only successful outcome acceptance", () => {
    const verified = fixture();
    try {
      const accepted = recordAcceptance(verified.log, input(verified, {
        acceptance_id: "verified_outcome_t24",
        evaluation_kind: "outcome",
        evaluation_result: "accepted_by_evaluator",
      })).record;
      expect(accepted.target_snapshot.verification_state).toBe("VERIFIED");

      const unverified = fixture({ verified: false });
      try {
        expect(() => recordAcceptance(unverified.log, input(unverified, {
          acceptance_id: "unverified_outcome_t24",
          evaluation_kind: "outcome",
          evaluation_result: "accepted_by_evaluator",
        }))).toThrow(AcceptanceRecordValidationError);
      } finally {
        close(unverified.root);
      }
    } finally {
      close(verified.root);
    }
  });

  it("preserves unknown and automation G4 attribution", () => {
    const f = fixture();
    try {
      const unknown = recordAcceptance(f.log, input(f, { acceptance_id: "accept_unknown" }));
      const machine = recordAcceptance(f.log, input(f, {
        acceptance_id: "accept_machine",
        evaluation_kind: "automated_assessment",
        attribution: automationAttribution("g5-r2-evaluator"),
      }));
      expect(unknown.record.attribution.actor_kind).toBe("unknown");
      expect(machine.record.attribution.actor_kind).toBe("automation");
      expect(machine.record.attribution.actor_kind).not.toBe("human_asserted");
    } finally {
      close(f.root);
    }
  });

  it("binds historical acceptance to the selected old snapshot and reports later evidence as stale", () => {
    const f = fixture();
    try {
      const first = recordAcceptance(f.log, input(f, { acceptance_id: "accept_old_snapshot" }));
      f.log.append("NODE_STARTED", f.executionId, { node_id: "node_1" });
      const second = recordAcceptance(f.log, input(f, {
        acceptance_id: "accept_same_old_snapshot",
        target_audit_seq: first.record.target_snapshot.audit_seq,
      }));
      expect(second.record.target_snapshot).toEqual(first.record.target_snapshot);
      expect(acceptanceStaleness([first.record], f.log.read(f.executionId))).toMatchObject({ stale: true });
    } finally {
      close(f.root);
    }
  });

  it("keeps cancellation truth unchanged while recording feedback", () => {
    const f = fixture({ completed: false });
    try {
      f.log.append("CANCELLATION_REQUESTED", f.executionId, {
        source: "terminal",
        cancel_request_id: "cancel_g5_r2",
        cancellation_contract: "aegis.cancellation.v1",
        settle_deadline_ms: 1_900_000_000_000,
        termination_scope: "direct_owned_children",
      });
      f.log.append("CANCELLATION_SETTLED", f.executionId, {
        cancellation_contract: "aegis.cancellation.v1",
        termination_scope: "direct_owned_children",
        cancel_request_id: "cancel_g5_r2",
        outcome: "unconfirmed",
        evidence: { reason: "timeout" },
      });
      const written = recordAcceptance(f.log, input(f, {
        evaluation_kind: "pilot_feedback",
        evaluation_result: "acknowledged",
      }));
      expect(written.record.target_snapshot.execution_state).toBe("cancellation_unconfirmed");
      expect(written.record.target_snapshot.cancellation_state).toBe("unconfirmed");
      expect(new ReplayEngine(f.log).replay(f.executionId).timeline.filter(event => event.event === "CANCELLATION_SETTLED")).toHaveLength(1);
    } finally {
      close(f.root);
    }
  });

  it("fails closed if the authenticated acceptance event is tampered", () => {
    const f = fixture();
    try {
      recordAcceptance(f.log, input(f, { feedback: "initial" }));
      writeFileSync(f.path, readFileSync(f.path, "utf8").replace('"feedback":"initial"', '"feedback":"tampered"'));
      expect(() => f.log.read(f.executionId)).toThrow(AuditIntegrityError);
    } finally {
      close(f.root);
    }
  });

  it("replays old executions without acceptance as unreviewed and projects bound evidence read-only", () => {
    const f = fixture();
    try {
      expect(new ReplayEngine(f.log).replay(f.executionId).acceptance.evaluation_result).toBe("unreviewed");
      expect(new ReplayEngine(f.log).replay(f.executionId).acceptance.semantic).toEqual({
        status: "no_evaluation",
        conflict: false,
      });
      const accepted = recordAcceptance(f.log, input(f, {
        evaluation_kind: "outcome",
        evaluation_result: "accepted_by_evaluator",
      }));
      const replayed = new ReplayEngine(f.log).replay(f.executionId);
      expect(replayed.acceptance.records).toEqual([accepted.record]);
      expect(replayed.acceptance.semantic).toEqual({
        status: "accepted_outcome_evaluation",
        conflict: false,
      });
      expect(replayed.acceptance.deliverable_status).toBe("evaluation_only");

      const projectRoot = mkdtempSync(join(tmpdir(), "aegis-g5-r2-governance-"));
      try {
        const ctx = contextForProject("g5-r2", projectRoot);
        const projectionExecution = "exec_g5_r2_projection";
        const projectionLog = new AuditLog(ctx.auditLogPath);
        projectionLog.append("PLAN_CREATED", projectionExecution, {
          goal: "projection",
          risk_level: "L1",
          node_count: 1,
          nodes: ["node_1"],
          approved_by: "auto",
        });
        projectionLog.append("NODE_COMPLETED", projectionExecution, {
          node_id: "node_1",
          output_path: join(projectRoot, "node_1.txt"),
          output_sha256: f.artifactDigest,
          output_bytes: 16,
        });
        projectionLog.append("AUDIT_PASS", projectionExecution, {
          node_id: "node_1",
          audit_layer: "llm_judge",
          required_layers: ["llm_judge"],
          verification_state: "VERIFIED",
          reason_code: "verified_pass",
        });
        projectionLog.append("EXECUTION_COMPLETED", projectionExecution, {});
        const projectionRecord = recordAcceptance(projectionLog, {
          acceptance_id: "accept_projection",
          target_execution: projectionExecution,
          evaluation_kind: "outcome",
          evaluation_result: "accepted_by_evaluator",
          recorded_at: "2026-09-20T01:02:03.000Z",
          target_artifact: { node_id: "node_1" },
        });
        const view = projectGovernanceView(ctx, projectionExecution);
        expect(view.acceptance.evaluationResult).toBe("accepted_by_evaluator");
        expect(view.acceptance.semantic).toEqual({
          status: "accepted_outcome_evaluation",
          conflict: false,
        });
        expect(view.acceptance.winner).toBeNull();
        expect(view.acceptance.records[0]?.untrusted).toBe(false);
        expect(view.acceptance.deliverableStatus).toBe("evaluation_only");
        expect(view.acceptance.records[0]?.acceptanceId).toBe(projectionRecord.record.acceptance_id);
      } finally {
        close(projectRoot);
      }
    } finally {
      close(f.root);
    }
  });

  it("does not import G1, G2, or policy authority into the acceptance writer", () => {
    const source = readFileSync(new URL("./acceptance-record.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/from ["']\.\/(?:plan-approval|cancellation|policy-decision)["']/i);
  });

  it("rejects malformed direct append without mutating the chain", () => {
    const f = fixture();
    try {
      const before = readFileSync(f.path, "utf8");
      expect(() => f.log.append(ACCEPTANCE_RECORDED_EVENT, f.executionId, {
        acceptance_id: "accept_malformed",
        schema_version: 1,
        target_execution: f.executionId,
      })).toThrow(AcceptanceAppendBoundaryError);
      expect(readFileSync(f.path, "utf8")).toBe(before);
    } finally {
      close(f.root);
    }
  });

  it("denies accept and reject writes when the reviewed target becomes stale before lock admission", () => {
    for (const evaluation_result of ["accepted_by_evaluator", "rejected_by_evaluator"] as const) {
      const f = fixture();
      try {
        const expectedReviewTarget = reviewTargetFor(f);
        let interposed = false;
        const log = new AuditLog(f.path, "g5-r2-acceptance-secret", {
          beforeLockMutation: (phase) => {
            if (phase !== "create" || interposed) return;
            interposed = true;
            new AuditLog(f.path, "g5-r2-acceptance-secret").append("SPEC_REFINED", f.executionId, { round: 2 });
          },
        });
        expect(() => recordAcceptance(log, input(f, {
          acceptance_id: `accept_stale_${evaluation_result}`,
          evaluation_kind: "outcome",
          evaluation_result,
        }), undefined, { expectedReviewTarget })).toThrow(AcceptanceTargetStaleError);
        expect(interposed).toBe(true);
        expect(new AuditLog(f.path, "g5-r2-acceptance-secret").read(f.executionId)
          .filter((event) => event.event === ACCEPTANCE_RECORDED_EVENT)).toHaveLength(0);
      } finally {
        close(f.root);
      }
    }
  });

  it("accepts and rejects when the expected target remains current", () => {
    for (const evaluation_result of ["accepted_by_evaluator", "rejected_by_evaluator"] as const) {
      const f = fixture();
      try {
        const expectedReviewTarget = reviewTargetFor(f);
        const written = recordAcceptance(new AuditLog(f.path, "g5-r2-acceptance-secret"), input(f, {
          acceptance_id: `accept_current_${evaluation_result}`,
          evaluation_kind: "outcome",
          evaluation_result,
        }), undefined, { expectedReviewTarget });
        expect(written.event.event).toBe(ACCEPTANCE_RECORDED_EVENT);
        expect(JSON.stringify(written.event)).not.toContain("expectedReviewTarget");
      } finally {
        close(f.root);
      }
    }
  });

  it("does not treat another acceptance event as current-target drift", () => {
    const f = fixture();
    try {
      const expectedReviewTarget = reviewTargetFor(f);
      recordAcceptance(f.log, input(f, {
        acceptance_id: "accept_prior_diagnostic",
        evaluation_kind: "diagnostic",
        evaluation_result: "acknowledged",
      }));
      const written = recordAcceptance(f.log, input(f, {
        acceptance_id: "accept_after_diagnostic",
        evaluation_kind: "outcome",
        evaluation_result: "accepted_by_evaluator",
      }), undefined, { expectedReviewTarget });
      expect(written.event.event).toBe(ACCEPTANCE_RECORDED_EVENT);
    } finally {
      close(f.root);
    }
  });

  it("composes caller denial with freshness without allowing either guard to relax the other", () => {
    const stale = fixture();
    try {
      const expectedReviewTarget = reviewTargetFor(stale);
      const before = readFileSync(stale.path, "utf8");
      let interposed = false;
      const log = new AuditLog(stale.path, "g5-r2-acceptance-secret", {
        beforeLockMutation: (phase) => {
          if (phase !== "create" || interposed) return;
          interposed = true;
          new AuditLog(stale.path, "g5-r2-acceptance-secret").append("SPEC_REFINED", stale.executionId, { round: 2 });
        },
      });
      expect(() => recordAcceptance(log, input(stale, {
        acceptance_id: "accept_guard_cannot_relax_freshness",
        evaluation_kind: "outcome",
        evaluation_result: "accepted_by_evaluator",
      }), undefined, {
        expectedReviewTarget,
        appendGuard: () => true,
      })).toThrow(AcceptanceTargetStaleError);
      expect(interposed).toBe(true);
      expect(new AuditLog(stale.path, "g5-r2-acceptance-secret").read(stale.executionId)
        .filter((event) => event.event === ACCEPTANCE_RECORDED_EVENT)).toHaveLength(0);
      expect(readFileSync(stale.path, "utf8")).not.toBe(before);
    } finally {
      close(stale.root);
    }

    const denied = fixture();
    try {
      const expectedReviewTarget = reviewTargetFor(denied);
      const before = readFileSync(denied.path, "utf8");
      expect(() => recordAcceptance(denied.log, input(denied, {
        acceptance_id: "accept_freshness_cannot_relax_guard",
        evaluation_kind: "outcome",
        evaluation_result: "accepted_by_evaluator",
      }), undefined, {
        expectedReviewTarget,
        appendGuard: () => false,
      })).toThrow(AcceptanceBindingError);
      expect(readFileSync(denied.path, "utf8")).toBe(before);
    } finally {
      close(denied.root);
    }
  });

  it("rejects a stale assertion without changing audit bytes", () => {
    const f = fixture();
    try {
      const expectedReviewTarget = reviewTargetFor(f);
      const before = readFileSync(f.path, "utf8");
      expect(() => recordAcceptance(f.log, input(f, {
        acceptance_id: "accept_wrong_snapshot_digest",
        evaluation_kind: "outcome",
        evaluation_result: "accepted_by_evaluator",
      }), undefined, {
        expectedReviewTarget: {
          ...expectedReviewTarget,
          snapshot_digest: "f".repeat(64),
        },
      })).toThrow(AcceptanceTargetStaleError);
      expect(readFileSync(f.path, "utf8")).toBe(before);
      expect(f.log.read(f.executionId).filter((event) => event.event === ACCEPTANCE_RECORDED_EVENT)).toHaveLength(0);
    } finally {
      close(f.root);
    }
  });

});
