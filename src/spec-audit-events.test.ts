/**
 * v4.3 spec-refinement audit events join the HMAC chain (P4) like every other
 * event. Round-trip the four SPEC_* events and verify the chain over the new
 * fields.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, rmSync } from "fs";
import { AuditLog, newExecutionId } from "./audit-log.js";

const TEST_LOG = ".aegis/test-spec-events.jsonl";
const SECRET = "spec-events-test-secret";

describe("spec audit events", () => {
  beforeEach(() => { if (existsSync(TEST_LOG)) rmSync(TEST_LOG); });
  afterEach(() => { if (existsSync(TEST_LOG)) rmSync(TEST_LOG); });

  it("1. appends SPEC_STARTED with the trigger score", () => {
    const log = new AuditLog(TEST_LOG, SECRET);
    const id = newExecutionId();
    const e = log.append("SPEC_STARTED", id, {
      goal: "build a Todo API", trigger_score: 90, trigger_reason: "engage", max_rounds: 5,
    });
    expect(e.event).toBe("SPEC_STARTED");
    expect(e.trigger_score).toBe(90);
  });

  it("2. round-trips SPEC_QUESTION questions", () => {
    const log = new AuditLog(TEST_LOG, SECRET);
    const id = newExecutionId();
    log.append("SPEC_QUESTION", id, { round: 1, questions: ["What storage?", "Auth?"] });
    const events = log.read(id);
    expect(events[0]!.questions).toEqual(["What storage?", "Auth?"]);
  });

  it("3. records SPEC_REFINED with open question count", () => {
    const log = new AuditLog(TEST_LOG, SECRET);
    const id = newExecutionId();
    log.append("SPEC_REFINED", id, { round: 2, spec_summary: "A REST Todo API", open_questions: 0 });
    const events = log.read(id);
    expect(events[0]!.open_questions).toBe(0);
    expect(events[0]!.spec_summary).toBe("A REST Todo API");
  });

  it("4. SPEC_CONFIRMED carries the full spec + hash", () => {
    const log = new AuditLog(TEST_LOG, SECRET);
    const id = newExecutionId();
    const spec = { goal: "g", refinedGoal: "G", acceptanceCriteria: ["x"], confirmed: true };
    log.append("SPEC_CONFIRMED", id, { spec, rounds: 2, spec_hash: "abc123" });
    const events = log.read(id);
    expect((events[0]!.spec as Record<string, unknown>).refinedGoal).toBe("G");
    expect(events[0]!.spec_hash).toBe("abc123");
  });

  it("5. the four SPEC_* events keep the HMAC chain intact", () => {
    const log = new AuditLog(TEST_LOG, SECRET);
    const id = newExecutionId();
    log.append("SPEC_STARTED", id, { goal: "g", trigger_score: 70, trigger_reason: "r", max_rounds: 5 });
    log.append("SPEC_QUESTION", id, { round: 1, questions: ["q"] });
    log.append("SPEC_REFINED", id, { round: 1, spec_summary: "s", open_questions: 0 });
    log.append("SPEC_CONFIRMED", id, { spec: { goal: "g" }, rounds: 1, spec_hash: "h" });
    const verdict = log.verify();
    expect(verdict.valid).toBe(true);
  });

  it("6. SPEC_SKIPPED is recorded for observability", () => {
    const log = new AuditLog(TEST_LOG, SECRET);
    const id = newExecutionId();
    log.append("SPEC_SKIPPED", id, { goal: "fix typo in README", reason: "skip (precise)" });
    const events = log.read(id);
    expect(events[0]!.event).toBe("SPEC_SKIPPED");
    expect(events[0]!.reason).toMatch(/precise/);
  });
});
