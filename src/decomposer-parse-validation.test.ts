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
import { loadPlanFromYaml, ParseError, parsePlanAgentOutput } from "./decomposer.js";
import { PLAN_MODEL_TIERS } from "./planner-contract.js";

const TMP = ".aegis/test-parse-validation.yml";
afterEach(() => { if (existsSync(TMP)) rmSync(TMP); });

function writeYaml(lines: string[]): void {
  writeFileSync(TMP, lines.join("\n") + "\n", "utf8");
}

const VALID_AGENT_PLAN = {
  planVersion: 3,
  goal: "test",
  risk_level: "L2",
  nodes: [
    { id: "n1", name: "A", description: "do a", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100, required_capabilities: ["fileRead"] },
    { id: "n2", name: "B", description: "do b", type: "deliver", depends_on: ["n1"], risk_level: "L1", estimated_tokens: 100, required_capabilities: [] },
  ],
} as const;

describe("Plan Agent raw output contract", () => {
  it("accepts valid raw JSON and leaves semantic DAG validation in place", () => {
    expect(parsePlanAgentOutput(JSON.stringify(VALID_AGENT_PLAN))).toEqual(VALID_AGENT_PLAN);
  });

  it.each(PLAN_MODEL_TIERS)("parses the supported model_hint tier %s", (modelHint) => {
    const plan = {
      ...VALID_AGENT_PLAN,
      nodes: [{ ...VALID_AGENT_PLAN.nodes[0], model_hint: modelHint }, VALID_AGENT_PLAN.nodes[1]],
    };

    expect(parsePlanAgentOutput(JSON.stringify(plan)).nodes[0]!.model_hint).toBe(modelHint);
  });

  it.each(["gpt-5", "claude-sonnet-4-6", "claude-opus-4-8", "arbitrary-nonempty-string"])(
    "rejects unknown or provider-specific model_hint %s without defaulting",
    (modelHint) => {
      const plan = {
        ...VALID_AGENT_PLAN,
        nodes: [{ ...VALID_AGENT_PLAN.nodes[0], model_hint: modelHint }, VALID_AGENT_PLAN.nodes[1]],
      };

      expect(() => parsePlanAgentOutput(JSON.stringify(plan))).toThrow(/Invalid planner structure/);
    },
  );

  it.each([
    ["Markdown", "Here is the full implementation plan:\n- do the thing"],
    ["prose-wrapped JSON", `Here is the JSON:\n${JSON.stringify(VALID_AGENT_PLAN)}`],
    ["fenced JSON", `\`\`\`json\n${JSON.stringify(VALID_AGENT_PLAN)}\n\`\`\``],
    ["malformed JSON", "{ not a DAG"],
  ])("rejects %s instead of extracting or inferring a plan", (_label, output) => {
    expect(() => parsePlanAgentOutput(output)).toThrow(/Failed to parse DAG JSON/);
  });

  it("rejects structurally parsed JSON that violates DAG semantics", () => {
    const invalid = {
      ...VALID_AGENT_PLAN,
      nodes: [
        { ...VALID_AGENT_PLAN.nodes[0], depends_on: ["ghost"] },
        { ...VALID_AGENT_PLAN.nodes[1], depends_on: ["n1"] },
      ],
    };
    expect(() => parsePlanAgentOutput(JSON.stringify(invalid))).toThrow(/Invalid DAG returned by model/);
  });

  it.each([
    ["unknown top-level property", { ...VALID_AGENT_PLAN, extra: true }],
    ["unknown node property", {
      ...VALID_AGENT_PLAN,
      nodes: [{ ...VALID_AGENT_PLAN.nodes[0], extra: true }, VALID_AGENT_PLAN.nodes[1]],
    }],
    ["blank name", {
      ...VALID_AGENT_PLAN,
      nodes: [{ ...VALID_AGENT_PLAN.nodes[0], name: "" }, VALID_AGENT_PLAN.nodes[1]],
    }],
    ["blank description", {
      ...VALID_AGENT_PLAN,
      nodes: [{ ...VALID_AGENT_PLAN.nodes[0], description: "" }, VALID_AGENT_PLAN.nodes[1]],
    }],
    ["floating estimated_tokens", {
      ...VALID_AGENT_PLAN,
      nodes: [{ ...VALID_AGENT_PLAN.nodes[0], estimated_tokens: 1.5 }, VALID_AGENT_PLAN.nodes[1]],
    }],
    ["string estimated_tokens", {
      ...VALID_AGENT_PLAN,
      nodes: [{ ...VALID_AGENT_PLAN.nodes[0], estimated_tokens: "100" }, VALID_AGENT_PLAN.nodes[1]],
    }],
    ["missing estimated_tokens", {
      ...VALID_AGENT_PLAN,
      nodes: [{
        id: VALID_AGENT_PLAN.nodes[0].id,
        name: VALID_AGENT_PLAN.nodes[0].name,
        description: VALID_AGENT_PLAN.nodes[0].description,
        type: VALID_AGENT_PLAN.nodes[0].type,
        depends_on: VALID_AGENT_PLAN.nodes[0].depends_on,
        risk_level: VALID_AGENT_PLAN.nodes[0].risk_level,
      }, VALID_AGENT_PLAN.nodes[1]],
    }],
    ["runtime execution annotation", {
      ...VALID_AGENT_PLAN,
      nodes: [{ ...VALID_AGENT_PLAN.nodes[0], executionPlan: { strategy: "single" } }, VALID_AGENT_PLAN.nodes[1]],
    }],
  ])("rejects %s at the planner structural boundary", (_label, invalid) => {
    expect(() => parsePlanAgentOutput(JSON.stringify(invalid))).toThrow(/Invalid planner structure/);
  });
});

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

  it("throws ParseError for a non-tier model_hint (YAML path)", () => {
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
      "    model_hint: claude-sonnet-4-6",
    ]);
    expect(() => loadPlanFromYaml(TMP)).toThrow(ParseError);
    expect(() => loadPlanFromYaml(TMP)).toThrow(/unknown model_hint "claude-sonnet-4-6"/);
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
