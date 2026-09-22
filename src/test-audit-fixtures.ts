/**
 * Test-only: write audit-log fixtures through the real HMAC-chained writer.
 *
 * Governance mutations read the audit log verified and fail closed on an
 * unverifiable chain (baseline invariant 8, ADR-007 G1). A fixture of
 * hand-written `hmac: "x"` lines is therefore forged evidence, and an approval
 * test built on it would be testing a bypass. Fixture `seq`, `ts`, and `hmac`
 * are discarded; the writer assigns them.
 */

import { writeFileSync } from "fs";
import { AuditLog, type EventType } from "./audit-log.js";

export function writeSignedAuditFixture(
  logPath: string,
  lines: readonly object[],
  secret: string,
  defaultExecutionId?: string
): void {
  writeFileSync(logPath, "");
  if (lines.length === 0) return;
  const audit = new AuditLog(logPath, secret);
  for (const line of lines) {
    const fields = { ...(line as Record<string, unknown>) };
    const { event } = fields;
    const executionId = typeof fields.execution_id === "string" ? fields.execution_id : defaultExecutionId;
    delete fields.event;
    delete fields.execution_id;
    delete fields.hmac;
    delete fields.seq;
    delete fields.ts;
    if (typeof event !== "string") throw new Error("audit fixture event must be a string");
    if (executionId === undefined) throw new Error("audit fixture needs an execution_id");
    audit.append(event as EventType, executionId, fields);
  }
}
