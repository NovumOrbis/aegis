import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { CANCELLATION_CONTRACT, TERMINATION_SCOPE } from "./cancellation.js";

const SERVER = readFileSync(new URL("../bin/aegis-dashboard.js", import.meta.url), "utf8");
const HTML = readFileSync(new URL("../bin/dashboard.html", import.meta.url), "utf8");

describe("ADR-007 G2 Dashboard cancellation parity", () => {
  it("uses the existing run cancel route and shared dashboard source", () => {
    expect(SERVER).toMatch(/cancelRun\(ctx, runId, "dashboard",/);
    expect(SERVER).toContain('sub === "cancel" && method === "POST"');
    expect(HTML).toContain("/api/run/${encodeURIComponent(g.runId)}/cancel");
    expect(HTML).toContain("executionId:runId");
    expect(HTML).not.toContain("/api/execution/${encodeURIComponent(runId)}/cancel");
    expect(HTML).not.toContain("reconcileCancellation");
  });

  it("preserves cancellation evidence vocabulary and avoids process termination", () => {
    expect(SERVER).toContain("audit_integrity_failed");
    expect(SERVER).toContain("execution_mismatch");
    expect(SERVER).toContain("invalid_json");
    expect(SERVER).not.toMatch(/handleCancelRun[\s\S]{0,500}[.]kill\(/);
    expect(SERVER).not.toMatch(/handleCancelRun[\s\S]{0,500}SIGTERM/);
    expect(CANCELLATION_CONTRACT).toBe("aegis.cancellation.v1");
    expect(TERMINATION_SCOPE).toBe("direct_owned_children");
  });
});
