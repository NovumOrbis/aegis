import { describe, expect, it } from "vitest";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { AuditIntegrityError, AuditLog } from "./audit-log.js";
import { CANCELLATION_CONTRACT, TERMINATION_SCOPE } from "./cancellation.js";
import { dashboardAttribution, safeAttributionProjection, unknownAttribution } from "./operator-attribution.js";

function fixture(): { root: string; path: string; log: AuditLog } {
  const root = mkdtempSync(join(tmpdir(), "aegis-g4-integrity-"));
  const path = join(root, "audit.jsonl");
  return { root, path, log: new AuditLog(path, "g4-integrity-secret") };
}

function requestFields(attribution?: unknown): Record<string, unknown> {
  return {
    source: "dashboard",
    cancel_request_id: "cancel_g4_integrity",
    cancellation_contract: CANCELLATION_CONTRACT,
    settle_deadline_ms: Date.now() + 30_000,
    termination_scope: TERMINATION_SCOPE,
    ...(attribution === undefined ? {} : { attribution }),
  };
}

describe("ADR-007 G4 audit and replay integrity", () => {
  it("covers attribution fields with the existing HMAC chain", () => {
    const f = fixture();
    try {
      const attribution = dashboardAttribution("dashboard_shared_cookie");
      f.log.append("CANCELLATION_REQUESTED", "exec_g4_integrity", requestFields(attribution));
      const event = f.log.read("exec_g4_integrity")[0];
      expect(event?.attribution).toEqual(attribution);
      expect(event?.hmac).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("fails closed when an attribution field is tampered", () => {
    const f = fixture();
    try {
      f.log.append("CANCELLATION_REQUESTED", "exec_g4_tampered", requestFields(dashboardAttribution()));
      const tampered = readFileSync(f.path, "utf8").replace("dashboard_shared_cookie", "dashboard_shared_bearer");
      writeFileSync(f.path, tampered);
      expect(() => f.log.read("exec_g4_tampered")).toThrow(AuditIntegrityError);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("replay preserves the event-time attribution snapshot", () => {
    const f = fixture();
    try {
      const original = dashboardAttribution("dashboard_shared_bearer");
      f.log.append("CANCELLATION_REQUESTED", "exec_g4_replay", requestFields(original));
      const replayed = f.log.read("exec_g4_replay")[0]?.attribution;
      expect(replayed).toEqual(original);
      expect(safeAttributionProjection(replayed)).toMatchObject({
        actorKind: "unknown",
        evidence: "shared_credential",
        display: "Dashboard credential context",
      });
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("keeps historical cancellation records without attribution verifiable", () => {
    const f = fixture();
    try {
      f.log.append("CANCELLATION_REQUESTED", "exec_g4_legacy", requestFields());
      const event = f.log.read("exec_g4_legacy")[0];
      expect(event?.attribution).toBeUndefined();
      expect(safeAttributionProjection(event?.attribution ?? unknownAttribution())).toMatchObject({
        actorKind: "unknown",
        evidence: "unknown",
        display: "Operator not recorded",
      });
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
});
