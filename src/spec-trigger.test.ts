/**
 * Spec trigger heuristic (v4.3 §2). Pure unit tests — no I/O.
 */
import { describe, it, expect } from "vitest";
import {
  evaluateSpecTrigger,
  shouldEngageSpecRefinement,
  namesSpecificArtifact,
  SPEC_ENGAGE_THRESHOLD,
} from "./spec-trigger.js";

describe("evaluateSpecTrigger", () => {
  it("1. --no-spec always skips, regardless of the goal", () => {
    const r = evaluateSpecTrigger({ goal: "build a brand new payment system", noSpec: true });
    expect(r.engage).toBe(false);
    expect(r.reason).toMatch(/opted out/);
  });

  it("2. non-interactive runs skip (no dialogue is opened)", () => {
    const r = evaluateSpecTrigger({ goal: "build a Todo API", interactive: false });
    expect(r.engage).toBe(false);
    expect(r.reason).toMatch(/non-interactive/);
  });

  it("3. --spec forces engagement with a max score", () => {
    const r = evaluateSpecTrigger({ goal: "fix the typo in README", forceSpec: true });
    expect(r.engage).toBe(true);
    expect(r.score).toBe(100);
  });

  it("4. '--no-spec' wins over '--spec'", () => {
    const r = evaluateSpecTrigger({ goal: "x", forceSpec: true, noSpec: true });
    expect(r.engage).toBe(false);
  });

  it("5. 'build a Todo API' engages (terse + creation + multi-component)", () => {
    const r = evaluateSpecTrigger({ goal: "build a Todo API" });
    expect(r.engage).toBe(true);
    expect(r.score).toBeGreaterThanOrEqual(SPEC_ENGAGE_THRESHOLD);
  });

  it("6. 'review src/auth.ts for security issues' skips (precise verb + named file)", () => {
    const r = evaluateSpecTrigger({ goal: "review src/auth.ts for security issues" });
    expect(r.engage).toBe(false);
  });

  it("7. 'fix the typo in README' skips (precise verb + named artifact)", () => {
    const r = evaluateSpecTrigger({ goal: "fix the typo in README" });
    expect(r.engage).toBe(false);
  });

  it("8. 'add rate limiting' engages (creation verb, vague)", () => {
    const r = evaluateSpecTrigger({ goal: "add rate limiting" });
    expect(r.engage).toBe(true);
  });

  it("9. a creation verb contributes to the score", () => {
    const withVerb = evaluateSpecTrigger({ goal: "implement notifications" }).score;
    const without = evaluateSpecTrigger({ goal: "notifications panel here now" }).score;
    expect(withVerb).toBeGreaterThan(without);
  });

  it("10. risk ≥ L3 raises the score", () => {
    const low = evaluateSpecTrigger({ goal: "build a service", riskLevel: "L1" }).score;
    const high = evaluateSpecTrigger({ goal: "build a service", riskLevel: "L3" }).score;
    expect(high).toBeGreaterThan(low);
  });

  it("10b. risk L4 also raises the score (numeric severity, not string compare — fix L1)", () => {
    const low = evaluateSpecTrigger({ goal: "build a service", riskLevel: "L2" }).score;
    const high = evaluateSpecTrigger({ goal: "build a service", riskLevel: "L4" }).score;
    expect(high).toBeGreaterThan(low);
  });

  it("10c. risk exactly L3 raises the score same as higher levels (>= boundary, fix L1)", () => {
    const l3 = evaluateSpecTrigger({ goal: "build a service", riskLevel: "L3" }).score;
    const l4 = evaluateSpecTrigger({ goal: "build a service", riskLevel: "L4" }).score;
    const l2 = evaluateSpecTrigger({ goal: "build a service", riskLevel: "L2" }).score;
    expect(l3).toBe(l4);
    expect(l3).toBeGreaterThan(l2);
  });

  it("11. a named file path drives a strong negative", () => {
    const r = evaluateSpecTrigger({ goal: "update config/app.yaml with new keys" });
    expect(r.engage).toBe(false);
  });

  it("12. a long, structured goal with acceptance language skips", () => {
    const goal =
      "implement the search feature so that results should rank by relevance, " +
      "must paginate at twenty per page, given an empty query then return the " +
      "most recent items, and the endpoint should respond within two hundred " +
      "milliseconds under normal load across the cluster nodes everywhere now";
    const r = evaluateSpecTrigger({ goal });
    expect(r.engage).toBe(false);
  });

  it("13. acceptance language ('should') lowers the score vs. a bare goal", () => {
    const bare = evaluateSpecTrigger({ goal: "build login flow" }).score;
    const withCriteria = evaluateSpecTrigger({ goal: "build login flow should validate" }).score;
    expect(withCriteria).toBeLessThan(bare);
  });

  it("14. score is always clamped to 0–100", () => {
    const r = evaluateSpecTrigger({ goal: "review src/a.ts and fix b.ts in dir/c" });
    expect(r.score).toBeGreaterThanOrEqual(0);
    expect(r.score).toBeLessThanOrEqual(100);
  });
});

describe("namesSpecificArtifact", () => {
  it("detects dotted filenames and paths", () => {
    expect(namesSpecificArtifact("review src/auth.ts")).toBe(true);
    expect(namesSpecificArtifact("edit config/app.yaml")).toBe(true);
    expect(namesSpecificArtifact("fix README")).toBe(true);
    expect(namesSpecificArtifact('rename the "userId" field')).toBe(true);
    expect(namesSpecificArtifact("refactor parseInput()")).toBe(true);
  });

  it("returns false for a vague goal with no named target", () => {
    expect(namesSpecificArtifact("build a todo api")).toBe(false);
    expect(namesSpecificArtifact("add rate limiting")).toBe(false);
  });
});

describe("shouldEngageSpecRefinement (boolean wrapper)", () => {
  it("uses the plan risk level when provided", () => {
    expect(shouldEngageSpecRefinement("build a service", { risk_level: "L3" })).toBe(true);
  });

  it("honors --no-spec via flags", () => {
    expect(shouldEngageSpecRefinement("build a Todo API", null, { noSpec: true })).toBe(false);
  });

  it("engages a vague creation goal with no plan/flags", () => {
    expect(shouldEngageSpecRefinement("build a Todo API")).toBe(true);
  });
});
