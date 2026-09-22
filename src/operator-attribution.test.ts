import { describe, expect, it } from "vitest";
import {
  automationAttribution,
  dashboardAttribution,
  humanAssertedAttribution,
  parseAttribution,
  safeAttributionProjection,
  serializeAttribution,
  terminalAttribution,
  unknownAttribution,
  validateAttribution,
} from "./operator-attribution.js";

describe("ADR-007 G4 AttributionV1", () => {
  it("parses and serializes a valid AttributionV1", () => {
    const attribution = humanAssertedAttribution("Release operator");
    expect(parseAttribution(JSON.parse(serializeAttribution(attribution)))).toEqual(attribution);
    expect(attribution).toMatchObject({
      version: 1,
      actor_kind: "human_asserted",
      operator_id: null,
      identity_source: "explicit_assertion",
      context: { evidence: "source_only" },
    });
  });

  it("uses unknown actor plus source-only evidence for the CLI default", () => {
    const attribution = terminalAttribution();
    expect(attribution).toMatchObject({
      actor_kind: "unknown",
      operator_id: null,
      identity_source: "none",
      context: { evidence: "source_only" },
    });
    expect(attribution.actor_kind).not.toBe("human_asserted");
    expect(safeAttributionProjection(attribution)).toMatchObject({
      actorKind: "unknown",
      evidence: "source_only",
      display: "Terminal invocation context",
    });
  });

  it("uses unknown actor plus shared-credential context for the Dashboard default", () => {
    const attribution = dashboardAttribution("dashboard_shared_cookie");
    expect(attribution).toMatchObject({
      actor_kind: "unknown",
      operator_id: null,
      identity_source: "none",
      context: { evidence: "shared_credential" },
    });
    expect(attribution.actor_kind).not.toBe("human_asserted");
    expect(safeAttributionProjection(attribution)).toMatchObject({
      actorKind: "unknown",
      evidence: "shared_credential",
      display: "Dashboard credential context",
    });
  });

  it("rejects malformed attribution and accepts explicit unknown attribution", () => {
    expect(validateAttribution({ version: 1, actor_kind: "human_asserted" }).valid).toBe(false);
    expect(validateAttribution({
      ...unknownAttribution(),
      unexpected: "field",
    }).valid).toBe(false);
    expect(validateAttribution(unknownAttribution())).toMatchObject({ valid: true });
    expect(safeAttributionProjection({ version: 99 })).toMatchObject({
      actorKind: "unknown",
      evidence: "unknown",
      display: "Operator not recorded",
    });
  });

  it("keeps a human assertion explicitly unverified", () => {
    const projection = safeAttributionProjection(humanAssertedAttribution("Alice"));
    expect(projection).toMatchObject({
      actorKind: "human_asserted",
      evidence: "source_only",
      assertionLabel: "Alice",
      display: "Alice — self-asserted; identity not verified",
    });
    expect(projection.display).not.toMatch(/verified human|authenticated/i);
  });

  it("keeps automation attribution as automation", () => {
    const attribution = automationAttribution("orchestration-runtime");
    const projection = safeAttributionProjection(attribution);
    expect(attribution).toMatchObject({
      actor_kind: "automation",
      operator_id: "component:orchestration-runtime",
      identity_source: "runtime_component",
    });
    expect(projection).toMatchObject({
      actorKind: "automation",
      evidence: "process_context",
      display: "Automated action — orchestration-runtime",
    });
  });

  it.each([
    "token-fingerprint",
    "12345",
    "cookie-value",
    "bearer-value",
    "0123456789abcdef0123456789abcdef",
  ])("rejects credential/process-shaped operator_id %s", (operatorId) => {
    const result = validateAttribution({
      version: 1,
      actor_kind: "human_asserted",
      operator_id: operatorId,
      identity_source: "explicit_assertion",
      assertion: { label: "asserted operator" },
      context: { evidence: "source_only" },
    });
    expect(result.valid).toBe(false);
  });

  it("does not expose cookie or bearer material in the safe projection", () => {
    const cookie = dashboardAttribution("dashboard_shared_cookie");
    const bearer = dashboardAttribution("dashboard_shared_bearer");
    const serialized = JSON.stringify([safeAttributionProjection(cookie), safeAttributionProjection(bearer)]);
    expect(serialized).not.toContain("dashboard_shared_cookie");
    expect(serialized).not.toContain("dashboard_shared_bearer");
    expect(serialized).not.toMatch(/token|cookie|bearer|fingerprint/i);
    expect(safeAttributionProjection(cookie)).toMatchObject({
      actorKind: "unknown",
      evidence: "shared_credential",
      display: "Dashboard credential context",
    });
  });
});
