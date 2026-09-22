/**
 * ADR-007 G1 — the shared plan-approval primitive: gate liveness, persisted
 * decision binding, finality, and the record itself.
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AuditLog, type EventType } from "./audit-log.js";
import {
  assessPlanApprovalGate,
  checkPlanApprovalAdmission,
  readPlanApprovalRecord,
  recordPlanApproval,
  resolvePlanApprovalBinding,
  type PlanApprovalStores,
} from "./plan-approval.js";
import { automationAttribution, humanAssertedAttribution, terminalAttribution, unknownAttribution } from "./operator-attribution.js";

const SECRET = "plan-approval-unit-secret";
const EXEC = "exec_plan_approval_unit";
const BINDING = { planHash: "hash_unit_v1", decisionId: "dec_unit_v1" };

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function stores(): PlanApprovalStores {
  const root = mkdtempSync(join(tmpdir(), "aegis-plan-approval-"));
  dirs.push(root);
  process.env.AEGIS_HMAC_SECRET = SECRET;
  return {
    approvalsDir: join(root, "approvals"),
    decisionsDir: join(root, "decisions"),
    auditLogPath: join(root, "audit-log.jsonl"),
  };
}

function append(s: PlanApprovalStores, event: EventType, fields: Record<string, unknown> = {}, exec = EXEC): void {
  new AuditLog(s.auditLogPath, SECRET).append(event, exec, fields);
}

function writeDecision(s: PlanApprovalStores, body: Record<string, unknown> = { nodes: {}, ...BINDING }): void {
  mkdirSync(s.decisionsDir, { recursive: true });
  writeFileSync(join(s.decisionsDir, `${EXEC}.json`), JSON.stringify(body));
}

/** A live gate: PLAN_CREATED + pending plan gate + a bound decision. */
function liveGate(): PlanApprovalStores {
  const s = stores();
  append(s, "PLAN_CREATED", { goal: "g", risk_level: "L2", node_count: 1, nodes: ["n1"] });
  append(s, "SCHEDULE_DECISION", {
    gate: "plan_approval",
    outcome: "pending",
    plan_hash: "hash_unit_v1",
    decision_id: "dec_unit_v1",
  });
  writeDecision(s);
  return s;
}

describe("assessPlanApprovalGate", () => {
  it("is open for a created plan whose gate is pending", () => {
    expect(assessPlanApprovalGate(liveGate(), EXEC)).toEqual({ ok: true });
  });

  it("rejects an unsafe execution id before touching any store", () => {
    const s = stores();
    expect(assessPlanApprovalGate(s, "../../evil")).toMatchObject({ ok: false, code: "invalid_execution_id" });
    expect(existsSync(s.auditLogPath)).toBe(false);
  });

  it("requires positive PLAN_CREATED evidence for this execution", () => {
    const s = stores();
    expect(assessPlanApprovalGate(s, EXEC)).toMatchObject({ ok: false, code: "no_execution_evidence" });
    append(s, "PLAN_CREATED", { goal: "other" }, "exec_someone_else");
    expect(assessPlanApprovalGate(s, EXEC)).toMatchObject({ ok: false, code: "no_execution_evidence" });
  });

  it("fails closed on an audit log that does not verify", () => {
    const s = liveGate();
    const tampered = readFileSync(s.auditLogPath, "utf8").replace('"goal":"g"', '"goal":"forged"');
    writeFileSync(s.auditLogPath, tampered);
    expect(assessPlanApprovalGate(s, EXEC)).toMatchObject({ ok: false, code: "audit_integrity_failed" });
  });

  for (const event of [
    "EXECUTION_STARTED", "EXECUTION_COMPLETED", "ABORTED",
    "NODE_STARTED", "NODE_COMPLETED", "NODE_FAILED", "NODE_BLOCKED", "NODE_TIMEOUT",
  ] as const) {
    it(`is closed once ${event} is recorded`, () => {
      const s = liveGate();
      append(s, event, { node_id: "n1" });
      expect(assessPlanApprovalGate(s, EXEC)).toMatchObject({ ok: false, code: "not_waiting_for_approval" });
    });
  }

  for (const outcome of ["approved", "rejected"]) {
    it(`is closed once the plan gate is ${outcome}`, () => {
      const s = liveGate();
      append(s, "SCHEDULE_DECISION", { gate: "plan_approval", outcome });
      expect(assessPlanApprovalGate(s, EXEC)).toMatchObject({ ok: false, code: "not_waiting_for_approval" });
    });
  }

  it("is closed by finality once any decision is recorded", () => {
    const s = liveGate();
    expect(recordPlanApproval(s, { executionId: EXEC, decision: "abort", source: "terminal" }).kind).toBe("recorded");
    const gate = assessPlanApprovalGate(s, EXEC);
    expect(gate).toMatchObject({ ok: false, code: "already_decided" });
    expect(!gate.ok && gate.existing).toMatchObject({ kind: "valid", record: { decision: "abort" } });
  });
});

describe("resolvePlanApprovalBinding", () => {
  it("returns the persisted planHash/decisionId", () => {
    expect(resolvePlanApprovalBinding(liveGate().decisionsDir, EXEC)).toEqual({ ok: true, binding: BINDING });
  });

  it("refuses a missing decision", () => {
    expect(resolvePlanApprovalBinding(stores().decisionsDir, EXEC)).toMatchObject({ code: "decision_record_not_found" });
  });

  it("refuses a decision with no node capability map", () => {
    const s = stores();
    writeDecision(s, { ...BINDING });
    expect(resolvePlanApprovalBinding(s.decisionsDir, EXEC)).toMatchObject({ code: "decision_record_invalid" });
  });

  it("refuses a symlinked decision leaf", () => {
    const s = stores();
    mkdirSync(s.decisionsDir, { recursive: true });
    const elsewhere = join(s.decisionsDir, "..", "elsewhere.json");
    writeFileSync(elsewhere, JSON.stringify({ nodes: {}, ...BINDING }));
    symlinkSync(elsewhere, join(s.decisionsDir, `${EXEC}.json`));
    expect(resolvePlanApprovalBinding(s.decisionsDir, EXEC)).toMatchObject({ code: "decision_record_invalid" });
  });

  it("refuses a decision without a planHash/decisionId binding", () => {
    const s = stores();
    writeDecision(s, { nodes: {}, planHash: "h" });
    expect(resolvePlanApprovalBinding(s.decisionsDir, EXEC)).toMatchObject({ code: "decision_record_unbound" });
  });

  it("refuses when the persisted binding differs from the one the human reviewed", () => {
    const s = liveGate();
    expect(resolvePlanApprovalBinding(s.decisionsDir, EXEC, { ...BINDING, planHash: "hash_unit_v0" }))
      .toMatchObject({ code: "binding_stale" });
  });
});

describe("recordPlanApproval", () => {
  it("writes one bound, owner-only record with the caller's source", () => {
    const s = liveGate();
    const now = () => new Date("2026-09-15T00:00:00.000Z");
    const result = recordPlanApproval(s, { executionId: EXEC, decision: "go", source: "dashboard", operatorFingerprint: "fp", now });
    const expected = {
      decision: "go", source: "dashboard", decidedAt: "2026-09-15T00:00:00.000Z",
      ...BINDING, operator_fingerprint: "fp",
    };
    expect(result).toEqual({ kind: "recorded", record: expected });
    const path = join(s.approvalsDir, `${EXEC}.json`);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(expected);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readPlanApprovalRecord(s.approvalsDir, EXEC)).toEqual({ kind: "valid", record: expected });
  });

  it("omits attribution the caller did not supply", () => {
    const s = liveGate();
    const result = recordPlanApproval(s, { executionId: EXEC, decision: "go", source: "terminal" });
    expect(result.kind === "recorded" && "operator_fingerprint" in result.record).toBe(false);
  });

  it("is final: a second decision is refused and the first is untouched", () => {
    const s = liveGate();
    recordPlanApproval(s, { executionId: EXEC, decision: "go", source: "terminal" });
    const before = readFileSync(join(s.approvalsDir, `${EXEC}.json`), "utf8");
    const second = recordPlanApproval(s, { executionId: EXEC, decision: "abort", source: "dashboard" });
    expect(second).toMatchObject({ kind: "denied", denial: { code: "already_decided" } });
    expect(readFileSync(join(s.approvalsDir, `${EXEC}.json`), "utf8")).toBe(before);
  });

  it("never writes through a planted leaf symlink", () => {
    const s = liveGate();
    mkdirSync(s.approvalsDir, { recursive: true });
    const target = join(s.approvalsDir, "..", "victim.json");
    symlinkSync(target, join(s.approvalsDir, `${EXEC}.json`));
    const result = recordPlanApproval(s, { executionId: EXEC, decision: "go", source: "terminal" });
    expect(result).toMatchObject({ kind: "denied", denial: { code: "already_decided" } });
    expect(existsSync(target)).toBe(false);
  });

  for (const [field, request, code] of [
    ["execution id", { executionId: "../../evil", decision: "go", source: "terminal" }, "invalid_execution_id"],
    ["decision", { executionId: EXEC, decision: "approve", source: "terminal" }, "invalid_decision"],
    ["source", { executionId: EXEC, decision: "go", source: "runtime" }, "invalid_source"],
  ] as const) {
    it(`rejects an invalid ${field} before any write`, () => {
      const s = liveGate();
      expect(recordPlanApproval(s, request)).toMatchObject({ kind: "denied", denial: { code } });
      expect(existsSync(s.approvalsDir)).toBe(false);
    });
  }

  it("re-checks admission: no record without a live gate or a bound decision", () => {
    const noDecision = stores();
    append(noDecision, "PLAN_CREATED", { goal: "g" });
    expect(recordPlanApproval(noDecision, { executionId: EXEC, decision: "go", source: "terminal" }))
      .toMatchObject({ kind: "denied", denial: { code: "pending_gate_missing" } });

    const started = liveGate();
    append(started, "EXECUTION_STARTED");
    expect(recordPlanApproval(started, { executionId: EXEC, decision: "go", source: "terminal" }))
      .toMatchObject({ kind: "denied", denial: { code: "not_waiting_for_approval" } });

    for (const s of [noDecision, started]) expect(existsSync(s.approvalsDir)).toBe(false);
  });

  it("checkPlanApprovalAdmission is the same gate + binding recordPlanApproval enforces", () => {
    const s = liveGate();
    expect(checkPlanApprovalAdmission(s, EXEC)).toEqual({ ok: true, binding: BINDING });
    expect(checkPlanApprovalAdmission(s, EXEC, { ...BINDING, decisionId: "dec_other" }))
      .toMatchObject({ ok: false, code: "binding_stale" });
  });

  it("records additive requester/decider attribution without changing approval authority", () => {
    const s = liveGate();
    const requestedBy = automationAttribution("orchestration-runtime");
    const decidedBy = humanAssertedAttribution("Terminal operator");
    const result = recordPlanApproval(s, {
      executionId: EXEC,
      decision: "go",
      source: "terminal",
      attribution: { version: 1, requested_by: requestedBy, decided_by: decidedBy },
    });
    expect(result).toMatchObject({ kind: "recorded", record: {
      decision: "go",
      attribution: { version: 1, requested_by: requestedBy, decided_by: decidedBy },
    } });
    expect(assessPlanApprovalGate(s, EXEC)).toMatchObject({ ok: false, code: "already_decided" });
  });

  it("keeps old approval records readable when attribution is missing", () => {
    const s = liveGate();
    const result = recordPlanApproval(s, { executionId: EXEC, decision: "go", source: "terminal" });
    expect(result).toMatchObject({ kind: "recorded", record: { decision: "go" } });
    expect(result.kind === "recorded" && result.record.attribution).toBeUndefined();
    expect(readPlanApprovalRecord(s.approvalsDir, EXEC)).toMatchObject({ kind: "valid", record: { decision: "go" } });
  });

  it("keeps malformed persisted attribution invalid and fails closed", () => {
    const s = liveGate();
    mkdirSync(s.approvalsDir, { recursive: true });
    writeFileSync(join(s.approvalsDir, `${EXEC}.json`), JSON.stringify({
      decision: "go",
      source: "terminal",
      ...BINDING,
      attribution: { version: 1, requested_by: unknownAttribution(), decided_by: { version: 1 } },
    }));

    expect(readPlanApprovalRecord(s.approvalsDir, EXEC)).toMatchObject({
      kind: "invalid",
      reason: expect.stringContaining("invalid attribution"),
    });
    expect(assessPlanApprovalGate(s, EXEC)).toMatchObject({
      ok: false,
      code: "already_decided",
      existing: { kind: "invalid" },
    });
  });

  it("keeps requester and decider distinct", () => {
    const s = liveGate();
    const requestedBy = automationAttribution("orchestration-runtime");
    const decidedBy = humanAssertedAttribution("Terminal operator");
    const result = recordPlanApproval(s, {
      executionId: EXEC,
      decision: "go",
      source: "terminal",
      attribution: { version: 1, requested_by: requestedBy, decided_by: decidedBy },
    });
    expect(result.kind === "recorded" && result.record.attribution?.requested_by).toEqual(requestedBy);
    expect(result.kind === "recorded" && result.record.attribution?.decided_by).toEqual(decidedBy);
    expect(result.kind === "recorded" && result.record.attribution?.requested_by)
      .not.toEqual(result.kind === "recorded" && result.record.attribution?.decided_by);
  });

  it("does not create a second approval truth from conflicting attribution", () => {
    const s = liveGate();
    const first = recordPlanApproval(s, {
      executionId: EXEC,
      decision: "go",
      source: "terminal",
      attribution: { version: 1, requested_by: unknownAttribution(), decided_by: terminalAttribution() },
    });
    const second = recordPlanApproval(s, {
      executionId: EXEC,
      decision: "abort",
      source: "dashboard",
      attribution: { version: 1, requested_by: unknownAttribution(), decided_by: humanAssertedAttribution("Different assertion") },
    });
    expect(first.kind).toBe("recorded");
    expect(second).toMatchObject({ kind: "denied", denial: { code: "already_decided" } });
    expect(readPlanApprovalRecord(s.approvalsDir, EXEC)).toMatchObject({ kind: "valid", record: { decision: "go" } });
  });

  it("rejects malformed approval attribution before writing a record", () => {
    const s = liveGate();
    const result = recordPlanApproval(s, {
      executionId: EXEC,
      decision: "go",
      source: "terminal",
      attribution: { version: 1, requested_by: unknownAttribution(), decided_by: { version: 1 } as never },
    });
    expect(result).toMatchObject({ kind: "denied", denial: { code: "invalid_attribution" } });
    expect(existsSync(join(s.approvalsDir, `${EXEC}.json`))).toBe(false);
  });
});
