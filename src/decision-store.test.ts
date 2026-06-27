/**
 * Tests for the decision store (security fix C1): persisting a PolicyDecision so
 * the execution path can enforce the exact approved grants.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { decisionPath, saveDecision, loadDecision } from "./decision-store.js";
import type { PolicyDecision } from "./policy-gate.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "aegis-dec-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function decision(): PolicyDecision {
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
      },
    },
    requireExecutionApproval: false,
    executor: "auto",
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
    saveDecision(p, decision());
    const loaded = loadDecision(p);
    expect(loaded?.nodes.n1?.allowShell).toBe(false);
    expect(loaded?.executionId).toBe("exec_dec");
  });

  it("creates the parent decisions dir on save", () => {
    const p = decisionPath(join(dir, "decisions"), "exec_dec");
    expect(existsSync(join(dir, "decisions"))).toBe(false);
    saveDecision(p, decision());
    expect(existsSync(p)).toBe(true);
  });

  it("returns null for an absent file (fail-soft)", () => {
    expect(loadDecision(decisionPath(dir, "missing"))).toBeNull();
  });

  it("returns null for a corrupt file rather than a permissive empty grant", () => {
    const p = decisionPath(dir, "bad");
    writeFileSync(p, "{not json", "utf8");
    expect(loadDecision(p)).toBeNull();
  });

  it("returns null for a JSON object that lacks a nodes map", () => {
    const p = decisionPath(dir, "shapeless");
    writeFileSync(p, JSON.stringify({ executionId: "x" }), "utf8");
    expect(loadDecision(p)).toBeNull();
  });
});
