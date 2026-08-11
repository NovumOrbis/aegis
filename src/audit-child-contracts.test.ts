import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  AuditLog,
  CHILD_RUN_EVENT_TYPES,
  isChildRunCancelRequestedFields,
  isChildRunCreateRequestedFields,
  isChildRunCreatedFields,
  isChildRunEventType,
  isChildRunStartedFields,
  isChildRunTerminalFields,
  type ChildRunEventFields,
  type ChildRunEventType,
  validateChildRunEvent,
  validateChildRunEventFields,
} from "./audit-log.js";

const PARENT_RUN = "run_parent";
const CHILD_RUN = "run_child";
const ROOT_RUN = "run_root";
const PARENT_EXECUTION = "exec_parent";
const CHILD_EXECUTION = "exec_child";
const ROOT_EXECUTION = "exec_root";
const KEY = `${PARENT_EXECUTION}:node_orchestrate:0`;

const common = {
  parent_run_id: PARENT_RUN,
  parent_execution_id: PARENT_EXECUTION,
  parent_node_id: "node_orchestrate",
  root_run_id: ROOT_RUN,
  root_execution_id: ROOT_EXECUTION,
  depth: 1,
  orchestrateChildKey: KEY,
  attemptIndex: 0,
} as const;

const createRequested = { ...common };
const created = {
  ...common,
  child_run_id: CHILD_RUN,
  child_execution_id: CHILD_EXECUTION,
};
const terminal = {
  ...created,
  terminalStatus: "completed" as const,
  reason: "child completed",
};
const cancelRequested = { ...created, reason: "parent cancelled" };

describe("S2 U003 child-link audit contracts", () => {
  it("exposes exactly the five authorized event literals", () => {
    expect(CHILD_RUN_EVENT_TYPES).toEqual([
      "CHILD_RUN_CREATE_REQUESTED",
      "CHILD_RUN_CREATED",
      "CHILD_RUN_STARTED",
      "CHILD_RUN_TERMINAL",
      "CHILD_RUN_CANCEL_REQUESTED",
    ]);
    for (const event of CHILD_RUN_EVENT_TYPES) {
      const typedEvent: ChildRunEventType = event;
      expect(isChildRunEventType(typedEvent)).toBe(true);
    }
    expect(isChildRunEventType("CHILD_RUN_INVALIDATED")).toBe(false);
    expect(isChildRunEventType("child_run_created")).toBe(false);
  });

  it("accepts each exact event DTO and enforces envelope ownership", () => {
    expect(isChildRunCreateRequestedFields(createRequested, PARENT_EXECUTION)).toBe(true);
    expect(isChildRunCreatedFields(created, PARENT_EXECUTION)).toBe(true);
    expect(isChildRunStartedFields(created, CHILD_EXECUTION)).toBe(true);
    expect(isChildRunTerminalFields(terminal, PARENT_EXECUTION)).toBe(true);
    expect(isChildRunCancelRequestedFields(cancelRequested, PARENT_EXECUTION)).toBe(true);

    expect(validateChildRunEvent("CHILD_RUN_STARTED", PARENT_EXECUTION, created).valid).toBe(false);
    expect(validateChildRunEvent("CHILD_RUN_CREATED", CHILD_EXECUTION, created).valid).toBe(false);
    expect(validateChildRunEvent("CHILD_RUN_CREATE_REQUESTED", PARENT_EXECUTION, createRequested).valid).toBe(true);
  });

  it("requires exact event-specific fields and rejects forbidden or wrong casing", () => {
    expect(validateChildRunEventFields("CHILD_RUN_CREATE_REQUESTED", created).valid).toBe(false);
    expect(validateChildRunEventFields("CHILD_RUN_CREATED", createRequested).valid).toBe(false);
    expect(validateChildRunEventFields("CHILD_RUN_TERMINAL", {
      ...terminal,
      selectedAttempt: 0,
    }).valid).toBe(false);
    expect(validateChildRunEventFields("CHILD_RUN_CREATED", {
      ...created,
      parentRunId: PARENT_RUN,
    }).valid).toBe(false);
    expect(validateChildRunEventFields("CHILD_RUN_CREATED", {
      ...created,
      childRunId: CHILD_RUN,
    }).valid).toBe(false);
    expect(validateChildRunEventFields("CHILD_RUN_TERMINAL", {
      ...terminal,
      terminal_status: "completed",
    }).valid).toBe(false);
  });

  it("fails closed on malformed identifiers, bounds, key, status, and reason", () => {
    const cases: unknown[] = [
      { ...created, parent_execution_id: "../escape" },
      { ...created, parent_run_id: "parent" },
      { ...created, parent_node_id: "../node" },
      { ...created, depth: 0 },
      { ...created, depth: 1.5 },
      { ...created, attemptIndex: -1 },
      { ...created, attemptIndex: 1.2 },
      { ...created, orchestrateChildKey: "wrong:key" },
      { ...created, child_execution_id: "child execution" },
      { ...terminal, terminalStatus: "running" },
      { ...terminal, reason: "" },
      { ...terminal, reason: undefined },
      { ...cancelRequested, reason: "" },
      { ...cancelRequested, reason: undefined },
      null,
      [],
      "not an object",
    ];
    for (const fields of cases) {
      expect(validateChildRunEventFields("CHILD_RUN_CREATED", fields).valid).toBe(false);
    }
    expect(validateChildRunEventFields("CHILD_RUN_TERMINAL", { ...terminal, terminalStatus: "running" }).valid).toBe(false);
    expect(validateChildRunEventFields("CHILD_RUN_CANCEL_REQUESTED", { ...cancelRequested, reason: "" }).valid).toBe(false);
  });

  it("keeps type guards aligned with the DTO event distinctions", () => {
    const fields: ChildRunEventFields = created;
    expect(isChildRunCreatedFields(fields)).toBe(true);
    expect(isChildRunCreateRequestedFields(fields)).toBe(false);
    expect(isChildRunStartedFields(fields)).toBe(true);
    expect(isChildRunTerminalFields(fields)).toBe(false);
    expect(isChildRunCancelRequestedFields(fields)).toBe(false);
  });

  it("round-trips all five payloads through the existing HMAC audit substrate unchanged", () => {
    const dir = mkdtempSync(join(tmpdir(), "aegis-s2-p1-audit-"));
    const path = join(dir, "audit.jsonl");
    try {
      const log = new AuditLog(path, "s2-p1-test-secret");
      log.append("CHILD_RUN_CREATE_REQUESTED", PARENT_EXECUTION, createRequested);
      log.append("CHILD_RUN_CREATED", PARENT_EXECUTION, created);
      log.append("CHILD_RUN_STARTED", CHILD_EXECUTION, created);
      log.append("CHILD_RUN_TERMINAL", PARENT_EXECUTION, terminal);
      log.append("CHILD_RUN_CANCEL_REQUESTED", PARENT_EXECUTION, cancelRequested);

      const events = log.read();
      expect(events.map((event) => event.event)).toEqual([...CHILD_RUN_EVENT_TYPES]);
      expect(events[0]).toMatchObject(createRequested);
      expect(events[1]).toMatchObject(created);
      expect(events[2]).toMatchObject(created);
      expect(events[3]).toMatchObject(terminal);
      expect(events[4]).toMatchObject(cancelRequested);
      expect(events[0]?.orchestrateChildKey).toBe(KEY);
      expect(events[3]?.terminalStatus).toBe("completed");
      expect(log.verify()).toMatchObject({ valid: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects circular payloads before the existing append path mutates the log", () => {
    const dir = mkdtempSync(join(tmpdir(), "aegis-s2-p1-circular-"));
    const path = join(dir, "audit.jsonl");
    try {
      const log = new AuditLog(path, "s2-p1-test-secret");
      const circular: Record<string, unknown> = { ...created };
      circular.self = circular;
      expect(() => log.append("CHILD_RUN_CREATED", PARENT_EXECUTION, circular)).toThrow();
      expect(existsSync(path)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
