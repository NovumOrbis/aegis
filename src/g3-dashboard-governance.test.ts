import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";

const SERVER = readFileSync(new URL("../bin/aegis-dashboard.js", import.meta.url), "utf8");
const HTML = readFileSync(new URL("../bin/dashboard.html", import.meta.url), "utf8");

describe("ADR-007 G3 dashboard governance authority", () => {
  it("uses one read-only projection for browser control authority", () => {
    expect(SERVER).toContain("projectGovernanceView");
    expect(SERVER).toContain("GET /api/execution/:id/governance");
    expect(HTML).toContain("loadGovernance");
    expect(HTML).toContain("app.governance.controls");
    expect(HTML).not.toContain("app.run.phase === 'review' && planGateBlock() === null");
  });

  it("routes approval through the shared record and runtime primitives", () => {
    expect(SERVER.match(/recordPlanApproval\(/g)?.length).toBe(2);
    expect(SERVER).toContain("resolvePlanApprovalForExecution(ctx, executionId)");
    expect(SERVER).not.toMatch(/resolveGate\(\{\s*decision:\s*["']abort/);
    expect(SERVER).not.toMatch(/writeFileSync\([^\n]*approval/);
    expect(HTML).toContain("expectedBinding:binding");
  });

  it("keeps the browser mutation allowlist narrow", () => {
    expect(HTML).toContain("/challenge");
    expect(HTML).toContain("withProject('/approve')");
    expect(HTML).toContain("/api/run/${encodeURIComponent(g.runId)}/cancel");
    expect(HTML).not.toContain("/api/execution/${encodeURIComponent(runId)}/cancel");
    // The only spec mutations are the execution-scoped answer and confirm routes.
    expect(HTML).not.toMatch(/\/api\/run\/[^\n]*spec-reply/);
    expect(HTML).not.toMatch(/\/api\/run\/[^\n]*spec-confirm/);
    expect(HTML).toContain("|spec-reply|spec-confirm)$/.test(path)");
    // Run creation: only the goal-only New run adapter, never the broad POST /api/run.
    expect(HTML).toContain("path === '/api/runs' ||");
    expect(HTML).not.toContain("'/api/run'");
    expect(HTML).not.toContain("reconcileCancellation");
    expect(HTML).not.toContain("SIGTERM");
    expect(HTML).not.toContain("SIGKILL");
  });

  it("does not expose authority-bearing secrets in the browser projection contract", () => {
    expect(HTML).toContain("requirements ceiling; not an authority grant");
    expect(HTML).toContain("planHash");
    expect(HTML).toContain("decisionId");
    expect(HTML).not.toContain("operatorFingerprint");
    expect(HTML).not.toContain("SESSION_FINGERPRINT");
  });
});
