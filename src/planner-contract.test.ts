import { describe, expect, it } from "vitest";
import {
  PLAN_AGENT_API_OUTPUT_CONFIG,
  PLAN_AGENT_JSON_SCHEMA,
  PLAN_AGENT_ROLE_CONTRACT,
  PLAN_AGENT_SYSTEM,
  PLAN_NODE_TYPES,
  PLAN_MODEL_TIERS,
  PLANNER_CAPABILITIES,
  PLAN_RISK_LEVELS,
  validatePlanAgentStructure,
} from "./planner-contract.js";

describe("canonical Plan Agent structured-output contract", () => {
  it("describes the exact required planner object shape", () => {
    const schema = PLAN_AGENT_JSON_SCHEMA as Record<string, any>;
    const properties = schema.properties as Record<string, any>;
    const nodeSchema = properties.nodes.items as Record<string, any>;

    expect(schema.type).toBe("object");
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(["planVersion", "goal", "risk_level", "nodes"]);
    expect(properties.planVersion).toEqual({ type: "integer", enum: [3] });
    expect(properties.goal).toMatchObject({ type: "string", minLength: 1 });
    expect(properties.risk_level.enum).toEqual(PLAN_RISK_LEVELS);
    expect(properties.nodes).toMatchObject({ type: "array", minItems: 2, maxItems: 12 });
    expect(nodeSchema.required).toEqual([
      "id",
      "name",
      "description",
      "type",
      "depends_on",
      "risk_level",
      "estimated_tokens",
      "required_capabilities",
    ]);
    expect(nodeSchema.properties.type.enum).toEqual(PLAN_NODE_TYPES);
    expect(nodeSchema.properties.risk_level.enum).toEqual(PLAN_RISK_LEVELS);
    expect(nodeSchema.properties.depends_on).toMatchObject({
      type: "array",
      items: { type: "string" },
    });
    expect(nodeSchema.properties.estimated_tokens).toEqual({ type: "integer" });
    expect(nodeSchema.properties.required_capabilities).toMatchObject({
      type: "array",
      maxItems: PLANNER_CAPABILITIES.length,
      uniqueItems: true,
    });
    expect(nodeSchema.properties.required_capabilities.items.enum).toEqual(PLANNER_CAPABILITIES);
    expect(nodeSchema.additionalProperties).toBe(false);
    expect(nodeSchema.properties.model_hint).toMatchObject({ type: "string", minLength: 1, enum: PLAN_MODEL_TIERS });
    expect(nodeSchema.properties.harness_hint).toMatchObject({ type: "string", minLength: 1 });
    expect(nodeSchema.properties.model_rationale).toMatchObject({ type: "string", minLength: 1 });
    expect(nodeSchema.properties.executionPlan).toBeUndefined();
    // PA-8: implement nodes declare their artifact scope on the wire.
    expect(nodeSchema.properties.artifacts).toMatchObject({
      type: "array",
      minItems: 1,
      uniqueItems: true,
      items: { type: "string", minLength: 1 },
    });
    expect(nodeSchema.required).not.toContain("artifacts");
  });

  it("binds the same schema and instruction used by the governed plan call", () => {
    expect(PLAN_AGENT_ROLE_CONTRACT.contract_id).toBe("aegis.plan-dag-json@v3");
    expect(PLAN_AGENT_ROLE_CONTRACT.instructions).toBe(PLAN_AGENT_SYSTEM);
    expect(PLAN_AGENT_ROLE_CONTRACT.json_schema).toBe(PLAN_AGENT_JSON_SCHEMA);
    expect(PLAN_AGENT_API_OUTPUT_CONFIG.format.schema).toBe(PLAN_AGENT_JSON_SCHEMA);
  });

  it("requires outcome-bearing descriptions for explicit acceptance semantics", () => {
    expect(PLAN_AGENT_SYSTEM).toMatch(/acceptance or rejection semantics/i);
    expect(PLAN_AGENT_SYSTEM).toMatch(/expected outcomes/i);
    expect(PLAN_AGENT_SYSTEM).toMatch(/do not merely enumerate input examples/i);
    expect(PLAN_AGENT_SYSTEM).toMatch(/accepted or rejected/i);
  });

  it("requires exact top-level goal copying and canonical model hints", () => {
    expect(PLAN_AGENT_SYSTEM).toMatch(/copy it EXACTLY from the canonical input goal/i);
    expect(PLAN_AGENT_SYSTEM).toMatch(/output\.goal === input\.goal/);
    expect(PLAN_AGENT_SYSTEM).toMatch(/must not summarize, paraphrase, shorten, expand, normalize/i);
    expect(PLAN_AGENT_SYSTEM).toMatch(/model_hint MUST be exactly one of opus, sonnet, or haiku/i);
  });

  it("validates the planner wire structure without accepting runtime fields", () => {
    const valid = {
      planVersion: 3,
      goal: "plan",
      risk_level: "L1",
      nodes: [
        { id: "n1", name: "Research", description: "research", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100, required_capabilities: ["fileRead"] },
        { id: "n2", name: "Deliver", description: "deliver", type: "deliver", depends_on: ["n1"], risk_level: "L1", estimated_tokens: 100, required_capabilities: [], model_hint: "sonnet" },
      ],
    };
    expect(validatePlanAgentStructure(valid).valid).toBe(true);

    const invalid = {
      ...valid,
      nodes: valid.nodes.map((node, index) => ({
        ...node,
        ...(index === 0 ? { name: "", estimated_tokens: 1.5, executionPlan: { strategy: "single" } } : {}),
      })),
    };
    const result = validatePlanAgentStructure(invalid);
    expect(result.valid).toBe(false);
    expect(result.errors.join(";")).toMatch(/name|estimated_tokens|executionPlan/);
  });

  it("rejects inherited and prototype-named properties at every closed object boundary", () => {
    const prototypeBefore = Object.getOwnPropertyDescriptors(Object.prototype);
    const names = ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf", "isPrototypeOf"];

    for (const name of names) {
      const topLevel = JSON.parse(`{"goal":"plan","risk_level":"L1","nodes":[{"id":"n1","name":"one","description":"one","type":"research","depends_on":[],"risk_level":"L1","estimated_tokens":1,"required_capabilities":["fileRead"]},{"id":"n2","name":"two","description":"two","type":"deliver","depends_on":[],"risk_level":"L1","estimated_tokens":1,"required_capabilities":[]}],"${name}":"unexpected"}`) as Record<string, unknown>;
      const topLevelResult = validatePlanAgentStructure(topLevel);
      expect(Object.prototype.hasOwnProperty.call(topLevel, name)).toBe(true);
      expect(topLevelResult.valid).toBe(false);
      expect(topLevelResult.errors).toContain(`$.${name} is not allowed`);

      const nodeWithPrototypeName = JSON.parse(`{"id":"n2","name":"two","description":"two","type":"deliver","depends_on":[],"risk_level":"L1","estimated_tokens":1,"required_capabilities":[],"${name}":"unexpected"}`) as Record<string, unknown>;
      const nestedPlan = {
        goal: "plan",
        risk_level: "L1",
        nodes: [
          { id: "n1", name: "one", description: "one", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 1, required_capabilities: ["fileRead"] },
          nodeWithPrototypeName,
        ],
      };
      const nestedResult = validatePlanAgentStructure(nestedPlan);
      expect(Object.prototype.hasOwnProperty.call(nodeWithPrototypeName, name)).toBe(true);
      expect(nestedResult.valid).toBe(false);
      expect(nestedResult.errors).toContain(`$.nodes[1].${name} is not allowed`);
    }

    expect(Object.getOwnPropertyDescriptors(Object.prototype)).toEqual(prototypeBefore);
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();

    const subsequentValidPlan = {
      planVersion: 3,
      goal: "plan",
      risk_level: "L1",
      nodes: [
        { id: "n1", name: "one", description: "one", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 1, required_capabilities: ["fileRead"] },
        { id: "n2", name: "two", description: "two", type: "deliver", depends_on: ["n1"], risk_level: "L1", estimated_tokens: 1, required_capabilities: [] },
      ],
    };
    expect(validatePlanAgentStructure(subsequentValidPlan).valid).toBe(true);
  });

  it("deep-freezes nested canonical contract structures", () => {
    const nodeSchema = PLAN_AGENT_JSON_SCHEMA.properties.nodes as unknown as Record<string, unknown>;
    expect(Object.isFrozen(PLAN_AGENT_ROLE_CONTRACT)).toBe(true);
    expect(Object.isFrozen(PLAN_AGENT_ROLE_CONTRACT.json_schema)).toBe(true);
    expect(Object.isFrozen(nodeSchema)).toBe(true);
    expect(() => Object.defineProperty(nodeSchema, "minItems", { value: 99 })).toThrow();
    expect(nodeSchema.minItems).toBe(2);
  });
});
