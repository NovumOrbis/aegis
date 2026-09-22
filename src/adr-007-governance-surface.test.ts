/**
 * ADR-007 — static guards on the human governance surfaces.
 *
 * R3 (G0): the dashboard may not carry controls whose only effect is on its
 * own projection. Every audit event the dashboard server appends must be on an
 * explicit allowlist that names the runtime authority behind it.
 *
 * R1/R2 (G1): plan approval has one writer and one reader, in
 * `src/plan-approval.ts`. Neither bin script nor the runtime serializes or
 * parses the approval record itself.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";

const read = (...p: string[]) => readFileSync(join(__dirname, "..", ...p), "utf8");
const dashboard = read("bin", "aegis-dashboard.js");
const cli = read("bin", "aegis.js");
const runtime = read("src", "orchestration-runtime.ts");

/** Audit events the dashboard server may append, and why each is not dashboard-only authority. */
const DASHBOARD_APPEND_ALLOWLIST: Record<string, string> = {
  ABORTED: "a spawned runner exited uncleanly; the runtime's deriveStatus consumes ABORTED",
  EXECUTION_RESUMED: "checkpoint resume, hard-disabled by the executionResume capability profile",
};

describe("ADR-007 G0 — no dashboard-only node control", () => {
  it("exposes no node pause/resume route", () => {
    expect(dashboard).not.toMatch(/endsWith\(["']\/pause["']\)/);
    expect(dashboard).not.toMatch(/endsWith\(["']\/resume["']\)/);
  });

  it("never writes NODE_PAUSED or NODE_RESUMED", () => {
    expect(dashboard).not.toMatch(/["']NODE_PAUSED["']/);
    expect(dashboard).not.toMatch(/["']NODE_RESUMED["']/);
  });

  it("appends only allowlisted audit events", () => {
    const appended = [...dashboard.matchAll(/\.append\(\s*["']([A-Z_]+)["']/g)].map((m) => m[1] as string);
    expect(appended.length).toBeGreaterThan(0);
    expect(dashboard).not.toMatch(/\.append\(\s*[^"'\s]/); // no computed event names
    for (const event of appended) {
      expect(DASHBOARD_APPEND_ALLOWLIST, `dashboard appends ${event}`).toHaveProperty(event);
    }
  });
});

describe("ADR-007 G1 — one plan-approval primitive", () => {
  it("the dashboard records approvals only through recordPlanApproval", () => {
    expect(dashboard).not.toMatch(/function writeApproval\(/);
    expect(dashboard.match(/recordPlanApproval\(/g)?.length).toBe(2); // detail + canvas /approve
    expect(dashboard).not.toMatch(/approvalsDir[^\n]*writeFileSync|writeFileSync[^\n]*approvalsDir/);
  });

  it("the CLI records approvals only through recordPlanApproval", () => {
    const start = cli.indexOf("async function cmdAwaitApproval(");
    const fn = cli.slice(start, cli.indexOf("\n}\n", start));
    expect(fn).toMatch(/engine\.recordPlanApproval\(/);
    expect(fn).toMatch(/engine\.resolvePlanApprovalForExecution\(/);
    expect(fn).not.toMatch(/writeFileSync|JSON\.parse/);
  });

  it("the dashboard hands decisions back through the shared runtime path", () => {
    expect(dashboard).toMatch(/resolvePlanApprovalForExecution\(ctx, executionId\)/);
  });

  it("the runtime reads the record only through the shared reader", () => {
    expect(runtime).toMatch(/readPlanApprovalRecord\(ctx\.approvalsDir, executionId\)/);
    expect(runtime).not.toMatch(/approval record has no valid go\/abort decision/);
  });
});
