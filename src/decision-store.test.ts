/**
 * Tests for the decision store (security fix C1): persisting a PolicyDecision so
 * the execution path can enforce the exact approved grants.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync, readdirSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { decisionPath, saveDecision, loadDecision } from "./decision-store.js";
import type { PolicyDecision, ExecutableDecision } from "./policy-gate.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";

/** C3: every executable decision must name an approved executor. Node's own
 * binary is a stable, real, absolute executable — no fixture file to manage. */
const APPROVED_EXECUTOR = resolveLocalExecutorIdentity({ command: process.execPath });

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "aegis-dec-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function decision(): ExecutableDecision {
  return {
    executionId: "exec_dec",
    riskLevel: "L2",
    autoExecute: true,
    maxConcurrency: 3,
    nodes: {
      n1: {
        nodeId: "n1", nodeType: "implement", effectiveRisk: "L2",
        allowFileWrite: true, allowShell: false, allowNetwork: false, allowGitOps: false,
        requireHumanApproval: false, modelTier: "sonnet", provenance: {},
        harness: "claude", provider: null, modelId: "claude-sonnet-4-6",
      },
    },
    requireExecutionApproval: false,
    executor: "claude", approvedExecutor: APPROVED_EXECUTOR,
    projectIdentity: { name: "test", canonicalRoot: "/test" },
    policySource: { path: "/test/policy.json", present: false, sha256: null, signature: "absent" },
    providerEndpoints: {},
    rationale: "test",
    decidedAt: new Date().toISOString(),
  };
}

describe("decision-store", () => {
  it("decisionPath joins dir + <exec>.json", () => {
    expect(decisionPath("/a/b", "exec_x")).toBe(join("/a/b", "exec_x.json"));
  });

  it("round-trips a saved decision", () => {
    const p = decisionPath(dir, "exec_dec");
    saveDecision(p, decision(), { planHash: "plan-test" });
    const loaded = loadDecision(p);
    expect(loaded?.nodes.n1?.allowShell).toBe(false);
    expect(loaded?.executionId).toBe("exec_dec");
  });

  it("creates the parent decisions dir on save", () => {
    const p = decisionPath(join(dir, "decisions"), "exec_dec");
    expect(existsSync(join(dir, "decisions"))).toBe(false);
    saveDecision(p, decision(), { planHash: "plan-test" });
    expect(existsSync(p)).toBe(true);
  });

  it("creates no authority file through a symlinked decisions parent", () => {
    const outside = join(dir, "outside-decisions");
    mkdirSync(outside);
    const linked = join(dir, "linked-decisions");
    symlinkSync(outside, linked);
    expect(() => saveDecision(decisionPath(linked, "exec_dec"), decision(), { planHash: "plan-test" }))
      .toThrow(/symlink|platform alias/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("returns null for an absent file (fail-soft)", () => {
    expect(loadDecision(decisionPath(dir, "missing"))).toBeNull();
  });

  // Third cycle RC-2: a corrupt authority record is a CONTRADICTION, not a
  // permissive empty grant and not absence. Collapsing it to null is what let
  // a writer then overwrite a record it had no claim to.
  it("raises a contradiction for a corrupt file rather than reporting absence", () => {
    const p = decisionPath(dir, "bad");
    writeFileSync(p, "{not json", "utf8");
    expect(() => loadDecision(p)).toThrow(/is malformed/);
  });

  it("raises a contradiction for a JSON object that lacks a nodes map", () => {
    const p = decisionPath(dir, "shapeless");
    writeFileSync(p, JSON.stringify({ executionId: "x" }), "utf8");
    expect(() => loadDecision(p)).toThrow(/carries no node capability map/);
  });
});
