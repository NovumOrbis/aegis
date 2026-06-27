/**
 * Security/robustness tests for strict parse-time validation (fix M3).
 *
 * A hand-edited or LLM-mangled plan file with an unknown node `type` would
 * otherwise reach `TOOL_ALLOWLIST[type]` in the sub-agent bridge as
 * `undefined`, crashing deep downstream. `loadPlanFromYaml` now validates
 * eagerly and throws a `ParseError` with an actionable message instead.
 */

import { describe, it, expect, afterEach } from "vitest";
import { writeFileSync, rmSync, existsSync } from "fs";
import { loadPlanFromYaml, ParseError } from "./decomposer.js";

const TMP = ".aegis/test-parse-validation.yml";
afterEach(() => { if (existsSync(TMP)) rmSync(TMP); });

function writeYaml(lines: string[]): void {
  writeFileSync(TMP, lines.join("\n") + "\n", "utf8");
}

describe("M3 — strict parse-time validation", () => {
  it("throws ParseError for an unknown node type (YAML path)", () => {
    writeYaml([
      "goal: test",
      "risk_level: L2",
      "nodes:",
      "  - id: n1",
      "    name: A",
      "    description: do a",
      "    type: bogus_type",
      "    depends_on: []",
      "    risk_level: L1",
      "    estimated_tokens: 1000",
    ]);
    expect(() => loadPlanFromYaml(TMP)).toThrow(ParseError);
    expect(() => loadPlanFromYaml(TMP)).toThrow(/unknown type "bogus_type"/);
  });

  it("throws ParseError for an unknown risk_level (YAML path)", () => {
    writeYaml([
      "goal: test",
      "risk_level: L2",
      "nodes:",
      "  - id: n1",
      "    name: A",
      "    description: do a",
      "    type: implement",
      "    depends_on: []",
      "    risk_level: L9",
      "    estimated_tokens: 1000",
    ]);
    expect(() => loadPlanFromYaml(TMP)).toThrow(ParseError);
    expect(() => loadPlanFromYaml(TMP)).toThrow(/unknown risk_level "L9"/);
  });

  it("throws ParseError when a required field (name) is missing", () => {
    writeYaml([
      "goal: test",
      "risk_level: L2",
      "nodes:",
      "  - id: n1",
      "    description: do a",
      "    type: implement",
      "    depends_on: []",
      "    risk_level: L1",
      "    estimated_tokens: 1000",
    ]);
    expect(() => loadPlanFromYaml(TMP)).toThrow(ParseError);
    expect(() => loadPlanFromYaml(TMP)).toThrow(/missing required field "name"/);
  });

  it("throws ParseError for an unknown type on the JSON-shaped path", () => {
    writeFileSync(TMP, JSON.stringify({
      goal: "test", risk_level: "L2",
      nodes: [{ id: "n1", name: "A", description: "do a", type: "bogus", depends_on: [], risk_level: "L1", estimated_tokens: 1000 }],
    }), "utf8");
    expect(() => loadPlanFromYaml(TMP)).toThrow(ParseError);
    expect(() => loadPlanFromYaml(TMP)).toThrow(/unknown type "bogus"/);
  });

  it("wraps the error with the offending file path", () => {
    writeYaml([
      "goal: test",
      "risk_level: L2",
      "nodes:",
      "  - id: n1",
      "    name: A",
      "    description: do a",
      "    type: bogus_type",
      "    depends_on: []",
      "    risk_level: L1",
      "    estimated_tokens: 1000",
    ]);
    expect(() => loadPlanFromYaml(TMP)).toThrow(new RegExp(TMP.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });

  it("does NOT throw for a fully valid plan (no regression)", () => {
    writeYaml([
      "goal: test",
      "risk_level: L2",
      "nodes:",
      "  - id: n1",
      "    name: A",
      "    description: do a",
      "    type: implement",
      "    depends_on: []",
      "    risk_level: L1",
      "    estimated_tokens: 1000",
      "  - id: n2",
      "    name: B",
      "    description: do b",
      "    type: deliver",
      "    depends_on: [n1]",
      "    risk_level: L1",
      "    estimated_tokens: 500",
    ]);
    const plan = loadPlanFromYaml(TMP);
    expect(plan.nodes).toHaveLength(2);
  });
});
