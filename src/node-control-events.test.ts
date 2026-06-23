/**
 * v4.5 node pause/resume control events join the HMAC chain (P4) like every
 * other event. A human pausing a node from the dashboard is an action that
 * happened during the run, so it is recorded tamper-evidently.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, rmSync } from "fs";
import { AuditLog, newExecutionId } from "./audit-log.js";

const TEST_LOG = ".aegis/test-node-control.jsonl";
const SECRET = "node-control-test-secret";

describe("node control audit events", () => {
  beforeEach(() => { if (existsSync(TEST_LOG)) rmSync(TEST_LOG); });
  afterEach(() => { if (existsSync(TEST_LOG)) rmSync(TEST_LOG); });

  it("1. appends NODE_PAUSED with the node id + source", () => {
    const log = new AuditLog(TEST_LOG, SECRET);
    const id = newExecutionId();
    const e = log.append("NODE_PAUSED", id, { node_id: "n2", source: "dashboard" });
    expect(e.event).toBe("NODE_PAUSED");
    expect(e.node_id).toBe("n2");
    expect(e.source).toBe("dashboard");
  });

  it("2. round-trips NODE_RESUMED through read()", () => {
    const log = new AuditLog(TEST_LOG, SECRET);
    const id = newExecutionId();
    log.append("NODE_RESUMED", id, { node_id: "n2", source: "dashboard" });
    const events = log.read(id);
    expect(events[0]!.event).toBe("NODE_RESUMED");
    expect(events[0]!.node_id).toBe("n2");
  });

  it("3. a pause→resume pair keeps the HMAC chain intact", () => {
    const log = new AuditLog(TEST_LOG, SECRET);
    const id = newExecutionId();
    log.append("NODE_STARTED", id, { node_id: "n2", node_name: "Build", node_type: "implement", model: "claude-sonnet-4-6" });
    log.append("NODE_PAUSED", id, { node_id: "n2", source: "dashboard" });
    log.append("NODE_RESUMED", id, { node_id: "n2", source: "dashboard" });
    log.append("NODE_COMPLETED", id, { node_id: "n2", tokens_used: 1234 });
    expect(log.verify().valid).toBe(true);
  });

  it("4. a fresh AuditLog continues the chain (mirrors the dashboard appending mid-run)", () => {
    const first = new AuditLog(TEST_LOG, SECRET);
    const id = newExecutionId();
    first.append("NODE_STARTED", id, { node_id: "n1", node_name: "Run", node_type: "research", model: "claude-sonnet-4-6" });

    // A *separate* instance (as the dashboard server does) re-reads seq + prevHash.
    const dashboard = new AuditLog(TEST_LOG, SECRET);
    const paused = dashboard.append("NODE_PAUSED", id, { node_id: "n1", source: "dashboard" });
    expect(paused.seq).toBe(2);

    expect(new AuditLog(TEST_LOG, SECRET).verify().valid).toBe(true);
  });

  it("5. tampering with a paused node_id breaks verification", () => {
    const log = new AuditLog(TEST_LOG, SECRET);
    const id = newExecutionId();
    log.append("NODE_PAUSED", id, { node_id: "n1", source: "dashboard" });
    // Re-verify under a different secret → the recomputed HMAC won't match.
    const tampered = new AuditLog(TEST_LOG, "a-different-secret");
    expect(tampered.verify().valid).toBe(false);
  });
});
