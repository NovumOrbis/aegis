import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AuditLog, newExecutionId } from "./audit-log.js";
import { ReplayEngine } from "./replay-engine.js";
import {
  applyVerificationCap,
  deriveNodeVerification,
  MAX_UNVERIFIED_SCORE,
} from "./verification-state.js";
import { assign, isAssignmentFailure } from "./assignment/engine.js";
import { STATIC_MODEL_CATALOG, UNKNOWN } from "./model-intelligence/index.js";

const SECRET = "p4-c-historical-secret";

function tempLog(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "aegis-p4-c-history-"));
  return { dir, path: join(dir, "audit.jsonl") };
}

function unverifiedFields() {
  return {
    node_id: "n1",
    audit_layer: "llm_judge",
    verification_state: "UNVERIFIED",
    reason_code: "reviewer_credential_absent",
    reason: "no reviewer credential configured",
    required_layers: ["static", "llm_judge", "consistency"],
    layers_run: ["static"],
    reviewer_provenance: {
      reviewer_role: "audit_judge",
      reviewer_model_id_attempted: "claude-sonnet-4-6",
      reviewer_runtime_class: "claude",
      reviewer_invocation_profile_id: "aegis:invocation-profile:default@v1",
      policy_decision_id: "decision-p4-c",
      independent_review_suitable: "UNKNOWN",
    },
  };
}

describe("P4-C historical and reverted-reader compatibility", () => {
  it("authenticates AUDIT_UNVERIFIED and every new evidence field", () => {
    const { dir, path } = tempLog();
    try {
      const executionId = newExecutionId();
      const log = new AuditLog(path, SECRET);
      log.append("PLAN_CREATED", executionId, { goal: "historical compatibility" });
      log.append("AUDIT_UNVERIFIED", executionId, unverifiedFields());
      expect(log.verify()).toEqual({ valid: true });

      const originalLines = readFileSync(path, "utf8").split("\n").filter(Boolean);
      const second = JSON.parse(originalLines[1]!) as Record<string, any>;
      const mutations: Array<(entry: Record<string, any>) => void> = [
        entry => { entry.verification_state = "VERIFIED"; },
        entry => { entry.reason_code = "reviewer_exception"; },
        entry => { entry.required_layers = ["static"]; },
        entry => { entry.layers_run = ["static", "llm_judge"]; },
        entry => { entry.reviewer_provenance.reviewer_role = "task_reviewer"; },
        entry => { entry.reviewer_provenance.reviewer_model_id_attempted = "tampered-model"; },
        entry => { entry.reviewer_provenance.policy_decision_id = "tampered-decision"; },
      ];

      for (const mutate of mutations) {
        const entry = JSON.parse(JSON.stringify(second)) as Record<string, any>;
        mutate(entry);
        writeFileSync(path, `${originalLines[0]}\n${JSON.stringify(entry)}\n`);
        expect(new AuditLog(path, SECRET).verify().valid).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not rewrite historical bytes when a new event is appended", () => {
    const { dir, path } = tempLog();
    try {
      const executionId = newExecutionId();
      const log = new AuditLog(path, SECRET);
      log.append("PLAN_CREATED", executionId, { goal: "unchanged" });
      log.append("NODE_STARTED", executionId, { node_id: "n1" });
      const historicalBytes = readFileSync(path, "utf8").split("\n").filter(Boolean);

      log.append("AUDIT_UNVERIFIED", executionId, unverifiedFields());
      const after = readFileSync(path, "utf8").split("\n").filter(Boolean);
      expect(after.slice(0, 2)).toEqual(historicalBytes);
      expect(log.verify().valid).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lets a reverted-style reader authenticate and retain the unknown event opaquely", () => {
    const { dir, path } = tempLog();
    try {
      const executionId = newExecutionId();
      const log = new AuditLog(path, SECRET);
      log.append("PLAN_CREATED", executionId, { goal: "opaque event" });
      log.append("AUDIT_UNVERIFIED", executionId, unverifiedFields());

      const verified = log.verify();
      expect(verified.valid).toBe(true);

      // A pre-P4 reader has no semantic branch for this event string, but its
      // open-shaped verified-read path still returns the authenticated entry.
      const legacyKnownEvents = new Set(["PLAN_CREATED", "NODE_STARTED", "NODE_COMPLETED"]);
      const timeline = log.read();
      const opaque = timeline.find(event => !legacyKnownEvents.has(event.event));
      expect(opaque?.event).toBe("AUDIT_UNVERIFIED");
      expect(opaque?.verification_state).toBe("UNVERIFIED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ─── P4-G — historical compatibility acceptance (T-G-01, T-G-02, T-G-04) ─────

describe("T-G-01 historical pre-P4 records read as UNKNOWN_LEGACY", () => {
  it("Case A — a pre-P4 AUDIT_PASS with no verification evidence is never VERIFIED", () => {
    const record = Object.freeze({
      event: "AUDIT_PASS",
      node_id: "n1",
      audit_layer: "llm_judge",
      score: 92,
      seq: 2,
    });
    const events = [
      Object.freeze({ event: "AUDIT_PASS", node_id: "n1", audit_layer: "static", seq: 1 }),
      record,
    ];
    const bytesBefore = JSON.stringify(events);

    const result = deriveNodeVerification("n1", events);
    expect(result.state).toBe("UNKNOWN_LEGACY");
    expect(result.reasonCode).toBe("legacy_no_evidence");
    expect(result.state).not.toBe("VERIFIED");

    // The historical numeric score survives: no UNVERIFIED cap is applied
    // retroactively to a record that simply predates the evidence contract.
    expect(applyVerificationCap(92, result.state)).toBe(92);
    expect(applyVerificationCap(92, "UNVERIFIED")).toBe(MAX_UNVERIFIED_SCORE);

    // Read-side only: the record's own bytes are untouched.
    expect(JSON.stringify(events)).toBe(bytesBefore);
    expect(Object.keys(record)).toEqual(["event", "node_id", "audit_layer", "score", "seq"]);
    expect("verification_state" in record).toBe(false);
    expect("reason_code" in record).toBe(false);
  });

  it("Case B — a pre-P4 AUDIT_SKIPPED keeps its legacy http_status and gains no state", () => {
    const record = Object.freeze({
      event: "AUDIT_SKIPPED",
      node_id: "n2",
      audit_layer: "llm_judge",
      http_status: 401,
      reason: "judge unavailable",
      seq: 2,
    });
    const events = [
      Object.freeze({ event: "AUDIT_PASS", node_id: "n2", audit_layer: "static", seq: 1 }),
      record,
    ];

    const result = deriveNodeVerification("n2", events);
    expect(result.state).toBe("UNKNOWN_LEGACY");
    expect(result.reasonCode).toBe("legacy_no_evidence");

    expect(record.http_status).toBe(401);
    expect(Object.keys(record)).toEqual([
      "event",
      "node_id",
      "audit_layer",
      "http_status",
      "reason",
      "seq",
    ]);
    expect("verification_state" in record).toBe(false);
  });

  it("reading a pre-P4 log appends no event and re-verifies the untouched chain", () => {
    const { dir, path } = tempLog();
    try {
      const executionId = newExecutionId();
      const log = new AuditLog(path, SECRET);
      log.append("PLAN_CREATED", executionId, { goal: "pre-P4", node_count: 1, nodes: ["n1"] });
      log.append("NODE_COMPLETED", executionId, { node_id: "n1", tokens_used: 10 });
      log.append("AUDIT_PASS", executionId, { node_id: "n1", audit_layer: "llm_judge", score: 92 });
      const bytesBefore = readFileSync(path, "utf8");

      const events = new AuditLog(path, SECRET).read(executionId);
      expect(deriveNodeVerification("n1", events).state).toBe("UNKNOWN_LEGACY");

      expect(readFileSync(path, "utf8")).toBe(bytesBefore);
      expect(new AuditLog(path, SECRET).verify()).toEqual({ valid: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("T-G-02 replaying a pre-P4 log derives state from lifecycle events only", () => {
  function preP4Log(path: string): string {
    const executionId = newExecutionId();
    const log = new AuditLog(path, SECRET);
    log.append("PLAN_CREATED", executionId, {
      goal: "pre-P4 historical execution",
      risk_level: "L2",
      node_count: 2,
      nodes: ["n1", "n2"],
    });
    log.append("NODE_STARTED", executionId, { node_id: "n1", node_type: "research" });
    log.append("NODE_COMPLETED", executionId, { node_id: "n1", tokens_used: 600, duration_seconds: 3 });
    log.append("AUDIT_PASS", executionId, { node_id: "n1", audit_layer: "llm_judge", score: 92 });
    log.append("NODE_STARTED", executionId, { node_id: "n2", node_type: "implement" });
    log.append("NODE_FAILED", executionId, { node_id: "n2", error: "boom" });
    log.append("EXECUTION_COMPLETED", executionId, {
      total_tokens: 600,
      duration_seconds: 9,
      nodes_completed: 1,
      nodes_failed: 1,
    });
    return executionId;
  }

  /** Lossless structural encoding of the derived snapshot, before presentation. */
  function derivedBytes(snapshot: ReturnType<ReplayEngine["replay"]>): string {
    return JSON.stringify(snapshot, (_key, value) =>
      value instanceof Map ? { "@Map": [...value.entries()] } : value,
    );
  }

  it("replay is a pure read: the log bytes and chain are untouched", () => {
    const { dir, path } = tempLog();
    try {
      const executionId = preP4Log(path);
      const bytesBefore = readFileSync(path, "utf8");

      const snapshot = new ReplayEngine(new AuditLog(path, SECRET)).replay(executionId);
      expect(snapshot.executionId).toBe(executionId);

      expect(readFileSync(path, "utf8")).toBe(bytesBefore);
      expect(new AuditLog(path, SECRET).verify()).toEqual({ valid: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("derived state is byte-identical across repeated replays of the same log", () => {
    const { dir, path } = tempLog();
    try {
      const executionId = preP4Log(path);
      const first = derivedBytes(new ReplayEngine(new AuditLog(path, SECRET)).replay(executionId));
      const second = derivedBytes(new ReplayEngine(new AuditLog(path, SECRET)).replay(executionId));
      expect(second).toBe(first);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("adding P4 verification evidence to an audit event does not move derived state", () => {
    // The cross-build byte-identity proof runs against a pre-P4 build during
    // qualification. This locks the property that makes it hold: replay derives
    // from lifecycle events, so verification fields on an audit event are inert.
    // Both inputs share fixed timestamps, so the ONLY difference is those fields.
    const executionId = "11111111-2222-4333-8444-555555555555";
    const at = (seq: number) => `2026-01-0${seq}T00:00:00.000Z`;
    const lifecycle = [
      { ts: at(1), event: "PLAN_CREATED", seq: 1, goal: "g", risk_level: "L2", node_count: 1, nodes: ["n1"] },
      { ts: at(2), event: "NODE_STARTED", seq: 2, node_id: "n1", node_type: "implement" },
      { ts: at(3), event: "NODE_COMPLETED", seq: 3, node_id: "n1", tokens_used: 100, duration_seconds: 1 },
    ];
    const auditEvent = { ts: at(4), event: "AUDIT_PASS", seq: 4, node_id: "n1", audit_layer: "llm_judge" };
    const verificationFields = {
      verification_state: "VERIFIED",
      reason_code: "verified_pass",
      required_layers: ["static", "llm_judge"],
      layers_run: ["static", "llm_judge"],
    };

    const engineOver = (events: readonly Record<string, unknown>[]) =>
      new ReplayEngine({
        read: () => events.map(event => ({ ...event, execution_id: executionId, hmac: "h" })),
      } as unknown as AuditLog);

    const bare = engineOver([...lifecycle, auditEvent]).replay(executionId);
    const enriched = engineOver([...lifecycle, { ...auditEvent, ...verificationFields }]).replay(executionId);

    // Derived state is identical; only the pass-through timeline differs.
    const withoutTimeline = (snapshot: ReturnType<ReplayEngine["replay"]>) =>
      derivedBytes({ ...snapshot, timeline: [] as never });
    expect(withoutTimeline(enriched)).toBe(withoutTimeline(bare));

    // The timeline carries the new fields through verbatim, unread.
    expect(enriched.timeline[3]).toMatchObject(verificationFields);
    expect(bare.timeline[3]).not.toHaveProperty("verification_state");
  });
});

describe("T-G-03 catalog independentReviewSuitable UNKNOWN is evidence, not a gate", () => {
  const profile = (over: Record<string, unknown> = {}) => ({
    nodeId: "n1",
    nodeType: "implement",
    riskLevel: "L2" as const,
    role: "task_reviewer" as const,
    requiredCapabilities: [] as readonly string[],
    ...over,
  });

  it("every catalog model records UNKNOWN and none is interpreted as true", () => {
    expect(STATIC_MODEL_CATALOG.models.length).toBeGreaterThan(0);
    for (const model of STATIC_MODEL_CATALOG.models) {
      expect(model.independentReviewSuitable).toBe(UNKNOWN);
      expect(model.independentReviewSuitable).not.toBe(true);
      expect(model.independentReviewSuitable).not.toBe(false);
    }
  });

  it("UNKNOWN does not gate an ordinary reviewer or judge assignment", () => {
    for (const role of ["task_reviewer", "audit_judge"] as const) {
      const outcome = assign(profile({ role }));
      expect(isAssignmentFailure(outcome)).toBe(false);
      if (isAssignmentFailure(outcome)) continue;
      expect(outcome.role).toBe(role);
      expect(outcome.modelId.length).toBeGreaterThan(0);
    }
  });

  it("every catalog model stays reachable despite UNKNOWN suitability", () => {
    const reached = new Set<string>();
    for (const riskLevel of ["L1", "L2", "L3", "L4"] as const) {
      for (const tier of ["haiku", "sonnet", "opus"] as const) {
        for (const pinned of STATIC_MODEL_CATALOG.models.map(model => model.modelId)) {
          const outcome = assign(profile({ riskLevel }), {
            modelStrategy: "fixed",
            modelOverrides: { implement: tier },
            modelTierMap: { [tier]: pinned },
          });
          if (!isAssignmentFailure(outcome)) reached.add(outcome.modelId);
        }
      }
    }
    for (const model of STATIC_MODEL_CATALOG.models) {
      expect(reached).toContain(model.modelId);
    }
  });

  it("a hypothetical hard independentReviewSuitable requirement fails closed", () => {
    const outcome = assign(profile({ requiredCapabilities: ["independentReviewSuitable"] }));
    expect(isAssignmentFailure(outcome)).toBe(true);
    if (!isAssignmentFailure(outcome)) return;
    // UNKNOWN is not read as false either: the failure names missing evidence,
    // not a known-ineligible pool.
    expect(outcome.failureCode).toBe("UNKNOWN_REQUIRED_CAPABILITY");
    expect(outcome.failureCode).not.toBe("NO_ELIGIBLE_MODEL");
  });
});

describe("T-G-04 a mixed pre/post-P4 log is interpreted entry by entry", () => {
  const mixed = Object.freeze([
    { event: "AUDIT_PASS", node_id: "n1", audit_layer: "static", seq: 1 },
    // Pre-P4: carries no verification evidence of its own.
    { event: "AUDIT_PASS", node_id: "n1", audit_layer: "llm_judge", score: 88, seq: 2 },
    { event: "AUDIT_PASS", node_id: "n2", audit_layer: "static", seq: 3 },
    // Post-P4: explicitly VERIFIED.
    {
      event: "AUDIT_PASS",
      node_id: "n2",
      audit_layer: "llm_judge",
      verification_state: "VERIFIED",
      reason_code: "verified_pass",
      required_layers: ["static", "llm_judge"],
      layers_run: ["static", "llm_judge"],
      seq: 4,
    },
    { event: "AUDIT_PASS", node_id: "n3", audit_layer: "static", seq: 5 },
    // Post-P4: explicitly UNVERIFIED, with its own reason.
    {
      event: "AUDIT_UNVERIFIED",
      node_id: "n3",
      audit_layer: "llm_judge",
      verification_state: "UNVERIFIED",
      reason_code: "reviewer_timeout",
      required_layers: ["static", "llm_judge"],
      layers_run: ["static"],
      seq: 6,
    },
  ]);

  it("each node takes its state and reason solely from its own evidence", () => {
    expect(deriveNodeVerification("n1", mixed)).toMatchObject({
      state: "UNKNOWN_LEGACY",
      reasonCode: "legacy_no_evidence",
    });
    expect(deriveNodeVerification("n2", mixed)).toMatchObject({
      state: "VERIFIED",
      reasonCode: "verified_pass",
    });
    expect(deriveNodeVerification("n3", mixed)).toMatchObject({
      state: "UNVERIFIED",
      reasonCode: "reviewer_timeout",
    });
  });

  it("a later VERIFIED entry does not upgrade the earlier pre-P4 entry", () => {
    const alone = mixed.filter(event => event.node_id === "n1");
    expect(deriveNodeVerification("n1", mixed)).toEqual(deriveNodeVerification("n1", alone));
    expect(deriveNodeVerification("n1", mixed).state).not.toBe("VERIFIED");
  });

  it("an earlier UNKNOWN_LEGACY entry does not downgrade the later VERIFIED entry", () => {
    const alone = mixed.filter(event => event.node_id === "n2");
    expect(deriveNodeVerification("n2", mixed)).toEqual(deriveNodeVerification("n2", alone));
    expect(deriveNodeVerification("n2", mixed).state).toBe("VERIFIED");
  });

  it("no neighbouring entry supplies a missing reason to another entry", () => {
    const alone = mixed.filter(event => event.node_id === "n3");
    expect(deriveNodeVerification("n3", mixed)).toEqual(deriveNodeVerification("n3", alone));
    // n3's reason is its own timeout, never n2's verified_pass.
    expect(deriveNodeVerification("n3", mixed).reasonCode).not.toBe("verified_pass");
    // n1 gains no reason from either post-P4 neighbour.
    expect(deriveNodeVerification("n1", mixed).reasonCode).toBe("legacy_no_evidence");
  });
});
