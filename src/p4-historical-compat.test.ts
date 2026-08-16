import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AuditLog, newExecutionId } from "./audit-log.js";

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
