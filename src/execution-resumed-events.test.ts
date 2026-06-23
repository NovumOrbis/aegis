/**
 * v4.6 EXECUTION_RESUMED joins the HMAC chain (P4) like every other event. A
 * human resuming a whole DAG execution from a checkpoint, via the dashboard,
 * is an action that happened during the run, so it is recorded
 * tamper-evidently — mirrors node-control-events.test.ts for NODE_PAUSED.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, rmSync } from "fs";
import { AuditLog, newExecutionId } from "./audit-log.js";

const TEST_LOG = ".aegis/test-execution-resumed.jsonl";
const SECRET = "execution-resumed-test-secret";

describe("execution-level resume audit events", () => {
  beforeEach(() => { if (existsSync(TEST_LOG)) rmSync(TEST_LOG); });
  afterEach(() => { if (existsSync(TEST_LOG)) rmSync(TEST_LOG); });

  it("1. appends EXECUTION_RESUMED with the checkpoint id + nodes completed", () => {
    const log = new AuditLog(TEST_LOG, SECRET);
    const id = newExecutionId();
    const e = log.append("EXECUTION_RESUMED", id, {
      checkpoint_id: "ckpt_n2", nodes_completed: 2, source: "dashboard",
    });
    expect(e.event).toBe("EXECUTION_RESUMED");
    expect(e.checkpoint_id).toBe("ckpt_n2");
    expect(e.nodes_completed).toBe(2);
    expect(e.source).toBe("dashboard");
  });

  it("2. round-trips through read()", () => {
    const log = new AuditLog(TEST_LOG, SECRET);
    const id = newExecutionId();
    log.append("EXECUTION_RESUMED", id, { checkpoint_id: "ckpt_n1", nodes_completed: 1, source: "dashboard" });
    const events = log.read(id);
    expect(events[0]!.event).toBe("EXECUTION_RESUMED");
    expect(events[0]!.checkpoint_id).toBe("ckpt_n1");
  });

  it("3. a complete→resume sequence keeps the HMAC chain intact", () => {
    const log = new AuditLog(TEST_LOG, SECRET);
    const id = newExecutionId();
    log.append("NODE_STARTED", id, { node_id: "n1", node_name: "Build", node_type: "implement", model: "claude-sonnet-4-6" });
    log.append("NODE_COMPLETED", id, { node_id: "n1", tokens_used: 1234 });
    log.append("EXECUTION_RESUMED", id, { checkpoint_id: "ckpt_n1", nodes_completed: 1, source: "dashboard" });
    log.append("NODE_STARTED", id, { node_id: "n2", node_name: "Test", node_type: "implement", model: "claude-sonnet-4-6" });
    expect(log.verify().valid).toBe(true);
  });

  it("4. a fresh AuditLog continues the chain (mirrors the dashboard appending mid-run)", () => {
    const first = new AuditLog(TEST_LOG, SECRET);
    const id = newExecutionId();
    first.append("NODE_COMPLETED", id, { node_id: "n1", tokens_used: 100 });

    const dashboard = new AuditLog(TEST_LOG, SECRET);
    const resumed = dashboard.append("EXECUTION_RESUMED", id, {
      checkpoint_id: "ckpt_n1", nodes_completed: 1, source: "dashboard",
    });
    expect(resumed.seq).toBe(2);

    expect(new AuditLog(TEST_LOG, SECRET).verify().valid).toBe(true);
  });

  it("5. tampering with the checkpoint id breaks verification", () => {
    const log = new AuditLog(TEST_LOG, SECRET);
    const id = newExecutionId();
    log.append("EXECUTION_RESUMED", id, { checkpoint_id: "ckpt_n1", nodes_completed: 1, source: "dashboard" });
    const tampered = new AuditLog(TEST_LOG, "a-different-secret");
    expect(tampered.verify().valid).toBe(false);
  });
});
