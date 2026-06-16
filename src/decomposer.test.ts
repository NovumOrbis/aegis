import { describe, it, expect } from "vitest";
import { rmSync, existsSync, readFileSync } from "fs";
import {
  validateDAG,
  savePlanToYaml,
  loadPlanFromYaml,
  decomposeTask,
  type DAGPlan,
} from "./decomposer.js";

const VALID_PLAN: DAGPlan = {
  goal: "Refactor auth module to use JWT",
  risk_level: "L2",
  nodes: [
    { id: "n1", name: "Research JWT", description: "Research JWT best practices", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 1500 },
    { id: "n2", name: "Implement JWT", description: "Update auth.ts to use JWT", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 3000 },
    { id: "n3", name: "Test JWT", description: "Run test suite", type: "test", depends_on: ["n2"], risk_level: "L1", estimated_tokens: 1000 },
  ],
};

// ─── validateDAG ─────────────────────────────────────────────────────────────

describe("validateDAG", () => {
  it("accepts a valid plan", () => {
    expect(validateDAG(VALID_PLAN).valid).toBe(true);
  });

  it("rejects fewer than 2 nodes", () => {
    const plan: DAGPlan = { ...VALID_PLAN, nodes: [VALID_PLAN.nodes[0]!] };
    const r = validateDAG(plan);
    expect(r.valid).toBe(false);
    expect(r.errors.some(e => e.includes("at least 2"))).toBe(true);
  });

  it("rejects more than 12 nodes", () => {
    const nodes = Array.from({ length: 13 }, (_, i) => ({
      id: `n${i + 1}`, name: `Node ${i + 1}`, description: "desc",
      type: "research" as const, depends_on: [], risk_level: "L1" as const, estimated_tokens: 100,
    }));
    const r = validateDAG({ ...VALID_PLAN, nodes });
    expect(r.valid).toBe(false);
    expect(r.errors.some(e => e.includes("at most 12"))).toBe(true);
  });

  it("rejects an invalid node type (COR-1)", () => {
    const plan = {
      ...VALID_PLAN,
      nodes: [
        VALID_PLAN.nodes[0]!,
        { ...VALID_PLAN.nodes[1]!, type: "frobnicate" as unknown as DAGPlan["nodes"][number]["type"] },
      ],
    };
    const r = validateDAG(plan);
    expect(r.valid).toBe(false);
    expect(r.errors.some(e => e.includes("invalid type"))).toBe(true);
  });

  it("rejects an invalid node risk_level (COR-1)", () => {
    const plan = {
      ...VALID_PLAN,
      nodes: [
        VALID_PLAN.nodes[0]!,
        { ...VALID_PLAN.nodes[1]!, risk_level: "L9" as unknown as DAGPlan["risk_level"] },
      ],
    };
    const r = validateDAG(plan);
    expect(r.valid).toBe(false);
    expect(r.errors.some(e => e.includes("invalid risk_level"))).toBe(true);
  });

  it("rejects a node id containing path traversal characters (SEC-3)", () => {
    const plan = {
      ...VALID_PLAN,
      nodes: [
        { ...VALID_PLAN.nodes[0]!, id: "../evil" },
        { ...VALID_PLAN.nodes[1]!, depends_on: [] },
      ],
    };
    const r = validateDAG(plan);
    expect(r.valid).toBe(false);
    expect(r.errors.some(e => e.includes("invalid characters"))).toBe(true);
  });

  it("rejects a node id containing a slash (SEC-3)", () => {
    const plan = {
      ...VALID_PLAN,
      nodes: [
        { ...VALID_PLAN.nodes[0]!, id: "n1/n2" },
        { ...VALID_PLAN.nodes[1]!, depends_on: [] },
      ],
    };
    const r = validateDAG(plan);
    expect(r.valid).toBe(false);
    expect(r.errors.some(e => e.includes("invalid characters"))).toBe(true);
  });

  it("rejects an invalid plan-level risk_level (COR-1)", () => {
    const plan = { ...VALID_PLAN, risk_level: "high" as unknown as DAGPlan["risk_level"] };
    const r = validateDAG(plan);
    expect(r.valid).toBe(false);
    expect(r.errors.some(e => e.includes("risk_level must be one of"))).toBe(true);
  });

  it("rejects duplicate node IDs", () => {
    const plan: DAGPlan = {
      ...VALID_PLAN,
      nodes: [VALID_PLAN.nodes[0]!, { ...VALID_PLAN.nodes[0]!, name: "dup" }],
    };
    const r = validateDAG(plan);
    expect(r.valid).toBe(false);
    expect(r.errors.some(e => e.includes("Duplicate"))).toBe(true);
  });

  it("rejects depends_on referencing unknown ID", () => {
    const plan: DAGPlan = {
      ...VALID_PLAN,
      nodes: [
        VALID_PLAN.nodes[0]!,
        { ...VALID_PLAN.nodes[1]!, depends_on: ["ghost"] },
      ],
    };
    const r = validateDAG(plan);
    expect(r.valid).toBe(false);
    expect(r.errors.some(e => e.includes("ghost"))).toBe(true);
  });

  it("rejects cycles", () => {
    const plan: DAGPlan = {
      goal: "cyclic",
      risk_level: "L1",
      nodes: [
        { id: "n1", name: "A", description: "a", type: "research", depends_on: ["n2"], risk_level: "L1", estimated_tokens: 100 },
        { id: "n2", name: "B", description: "b", type: "research", depends_on: ["n1"], risk_level: "L1", estimated_tokens: 100 },
      ],
    };
    const r = validateDAG(plan);
    expect(r.valid).toBe(false);
    expect(r.errors.some(e => e.includes("cycle"))).toBe(true);
  });

  it("rejects plan with no root nodes", () => {
    const plan: DAGPlan = {
      goal: "no root",
      risk_level: "L1",
      nodes: [
        { id: "n1", name: "A", description: "a", type: "research", depends_on: ["n2"], risk_level: "L1", estimated_tokens: 100 },
        { id: "n2", name: "B", description: "b", type: "research", depends_on: ["n1"], risk_level: "L1", estimated_tokens: 100 },
      ],
    };
    const r = validateDAG(plan);
    expect(r.valid).toBe(false);
  });

  it("accepts plan with parallel root nodes", () => {
    const plan: DAGPlan = {
      goal: "parallel",
      risk_level: "L1",
      nodes: [
        { id: "n1", name: "A", description: "a", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100 },
        { id: "n2", name: "B", description: "b", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100 },
        { id: "n3", name: "C", description: "c", type: "deliver", depends_on: ["n1", "n2"], risk_level: "L1", estimated_tokens: 100 },
      ],
    };
    expect(validateDAG(plan).valid).toBe(true);
  });
});

// ─── YAML round-trip ──────────────────────────────────────────────────────────

describe("savePlanToYaml / loadPlanFromYaml", () => {
  const TMP = ".aegis/test-plan.yml";

  it("round-trips a plan through YAML", () => {
    try {
      savePlanToYaml(VALID_PLAN, TMP);
      expect(existsSync(TMP)).toBe(true);

      const loaded = loadPlanFromYaml(TMP);
      expect(loaded.goal).toBe(VALID_PLAN.goal);
      expect(loaded.risk_level).toBe(VALID_PLAN.risk_level);
      expect(loaded.nodes).toHaveLength(3);
      expect(loaded.nodes[0]!.id).toBe("n1");
      expect(loaded.nodes[1]!.depends_on).toEqual(["n1"]);
      expect(loaded.nodes[2]!.type).toBe("test");
    } finally {
      if (existsSync(TMP)) rmSync(TMP);
    }
  });

  it("creates parent directories automatically", () => {
    const nested = ".aegis/nested/sub/plan.yml";
    try {
      savePlanToYaml(VALID_PLAN, nested);
      expect(existsSync(nested)).toBe(true);
    } finally {
      if (existsSync(nested)) rmSync(nested, { recursive: true } as Parameters<typeof rmSync>[1]);
    }
  });

  it("preserves estimated_tokens after round-trip", () => {
    try {
      savePlanToYaml(VALID_PLAN, TMP);
      const loaded = loadPlanFromYaml(TMP);
      expect(loaded.nodes[0]!.estimated_tokens).toBe(1500);
      expect(loaded.nodes[1]!.estimated_tokens).toBe(3000);
    } finally {
      if (existsSync(TMP)) rmSync(TMP);
    }
  });

  it("preserves multi-dependency depends_on", () => {
    const plan: DAGPlan = {
      goal: "multi-dep",
      risk_level: "L1",
      nodes: [
        { id: "n1", name: "A", description: "a", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100 },
        { id: "n2", name: "B", description: "b", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100 },
        { id: "n3", name: "C", description: "c", type: "deliver", depends_on: ["n1", "n2"], risk_level: "L1", estimated_tokens: 100 },
      ],
    };
    try {
      savePlanToYaml(plan, TMP);
      const loaded = loadPlanFromYaml(TMP);
      expect(loaded.nodes[2]!.depends_on).toEqual(["n1", "n2"]);
    } finally {
      if (existsSync(TMP)) rmSync(TMP);
    }
  });

  it("throws if plan file not found", () => {
    expect(() => loadPlanFromYaml(".aegis/nonexistent.yml")).toThrow("not found");
  });
});

// ─── decomposeTask ────────────────────────────────────────────────────────────

describe("decomposeTask", () => {
  it("throws if ANTHROPIC_API_KEY is not set", async () => {
    const originalKey = process.env["ANTHROPIC_API_KEY"];
    delete process.env["ANTHROPIC_API_KEY"];
    try {
      await expect(decomposeTask("do something", {})).rejects.toThrow("ANTHROPIC_API_KEY");
    } finally {
      if (originalKey !== undefined) process.env["ANTHROPIC_API_KEY"] = originalKey;
    }
  });

  it("uses injected fetcher to avoid real API call", async () => {
    const mockPlan: DAGPlan = {
      goal: "test goal",
      risk_level: "L1",
      nodes: [
        { id: "n1", name: "Research", description: "Research the topic", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 1000 },
        { id: "n2", name: "Deliver", description: "Summarize findings", type: "deliver", depends_on: ["n1"], risk_level: "L1", estimated_tokens: 500 },
      ],
    };

    const mockFetch = async () => ({
      ok: true,
      json: async () => ({ content: [{ type: "text", text: JSON.stringify(mockPlan) }] }),
      text: async () => "",
    }) as unknown as Response;

    const result = await decomposeTask("test goal", { apiKey: "test-key", fetcher: mockFetch });
    expect(result.goal).toBe("test goal");
    expect(result.nodes).toHaveLength(2);
    expect(validateDAG(result).valid).toBe(true);
  });

  it("throws on API error response", async () => {
    const mockFetch = async () => ({
      ok: false,
      status: 401,
      text: async () => "Unauthorized",
    }) as unknown as Response;

    await expect(
      decomposeTask("test", { apiKey: "bad-key", fetcher: mockFetch })
    ).rejects.toThrow("401");
  });

  it("throws when model returns invalid JSON", async () => {
    const mockFetch = async () => ({
      ok: true,
      json: async () => ({ content: [{ type: "text", text: "not json at all" }] }),
      text: async () => "",
    }) as unknown as Response;

    await expect(
      decomposeTask("test", { apiKey: "key", fetcher: mockFetch })
    ).rejects.toThrow("Failed to parse DAG JSON");
  });

  it("throws when model returns invalid DAG", async () => {
    const badPlan = { goal: "bad", risk_level: "L1", nodes: [
      { id: "n1", name: "only one", description: "d", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100 },
    ]};
    const mockFetch = async () => ({
      ok: true,
      json: async () => ({ content: [{ type: "text", text: JSON.stringify(badPlan) }] }),
      text: async () => "",
    }) as unknown as Response;

    await expect(
      decomposeTask("test", { apiKey: "key", fetcher: mockFetch })
    ).rejects.toThrow("Invalid DAG");
  });

  it("saves to YAML when savePath provided", async () => {
    const mockPlan: DAGPlan = {
      goal: "save test",
      risk_level: "L1",
      nodes: [
        { id: "n1", name: "A", description: "Do A", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100 },
        { id: "n2", name: "B", description: "Do B", type: "deliver", depends_on: ["n1"], risk_level: "L1", estimated_tokens: 100 },
      ],
    };
    const mockFetch = async () => ({
      ok: true,
      json: async () => ({ content: [{ type: "text", text: JSON.stringify(mockPlan) }] }),
      text: async () => "",
    }) as unknown as Response;

    const savePath = ".aegis/test-decompose-output.yml";
    try {
      await decomposeTask("save test", { apiKey: "key", fetcher: mockFetch, savePath });
      expect(existsSync(savePath)).toBe(true);
      const content = readFileSync(savePath, "utf8");
      expect(content).toContain("save test");
    } finally {
      if (existsSync(savePath)) rmSync(savePath);
    }
  });
});
