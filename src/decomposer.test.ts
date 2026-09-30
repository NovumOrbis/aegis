import { describe, it, expect, afterEach } from "vitest";
import { rmSync, existsSync, readFileSync, writeFileSync } from "fs";
import {
  validateDAG,
  savePlanToYaml,
  loadPlanFromYaml,
  decomposeTask,
  RISK_SEVERITY,
  type DAGPlan,
} from "./decomposer.js";
import { PLAN_AGENT_ROLE_CONTRACT } from "./planner-contract.js";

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
      planVersion: 3,
      goal: "test goal",
      risk_level: "L1",
      nodes: [
        { id: "n1", name: "Research", description: "Research the topic", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 1000, required_capabilities: ["fileRead"] },
        { id: "n2", name: "Deliver", description: "Summarize findings", type: "deliver", depends_on: ["n1"], risk_level: "L1", estimated_tokens: 500, required_capabilities: [] },
      ],
    };

    let observedBody: Record<string, unknown> | undefined;
    const mockFetch: typeof fetch = async (_url, init) => {
      observedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return {
      ok: true,
      json: async () => ({ content: [{ type: "text", text: JSON.stringify(mockPlan) }] }),
      text: async () => "",
      } as unknown as Response;
    };

    const result = await decomposeTask("test goal", { apiKey: "test-key", fetcher: mockFetch });
    expect(result.goal).toBe("test goal");
    expect(result.nodes).toHaveLength(2);
    expect(validateDAG(result).valid).toBe(true);
    expect(observedBody?.system).toBe(PLAN_AGENT_ROLE_CONTRACT.instructions);
    expect(observedBody?.output_config).toEqual({
      format: { type: "json_schema", schema: PLAN_AGENT_ROLE_CONTRACT.json_schema },
    });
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

  it("throws when model returns a structurally invalid DAG", async () => {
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
    ).rejects.toThrow("Invalid planner structure");
  });

  it("saves to YAML when savePath provided", async () => {
    const mockPlan: DAGPlan = {
      planVersion: 3,
      goal: "save test",
      risk_level: "L1",
      nodes: [
        { id: "n1", name: "A", description: "Do A", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100, required_capabilities: ["fileRead"] },
        { id: "n2", name: "B", description: "Do B", type: "deliver", depends_on: ["n1"], risk_level: "L1", estimated_tokens: 100, required_capabilities: [] },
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

// ─── v3.2: executionPlan annotation ──────────────────────────────────────────

describe("validateDAG — executionPlan annotation", () => {
  function planWith(execAnnotation: NonNullable<DAGPlan["nodes"][number]["executionPlan"]>): DAGPlan {
    return {
      goal: "annotated plan",
      risk_level: "L2",
      nodes: [
        { id: "n1", name: "A", description: "do a", type: "implement", depends_on: [], risk_level: "L2", estimated_tokens: 20000, executionPlan: execAnnotation },
        { id: "n2", name: "B", description: "do b", type: "deliver", depends_on: ["n1"], risk_level: "L1", estimated_tokens: 500 },
      ],
    };
  }

  it("accepts a valid strategy-only annotation", () => {
    expect(validateDAG(planWith({ strategy: "single" })).valid).toBe(true);
  });

  it("accepts a valid parallel-split annotation with non-empty subTasks", () => {
    const r = validateDAG(planWith({
      strategy: "parallel-split",
      subTasks: [{ subId: "n1.a", scope: ["src/a"], role: "worker", description: "a" }],
    }));
    expect(r.valid).toBe(true);
  });

  it("rejects an invalid strategy enum", () => {
    const r = validateDAG(planWith({ strategy: "telepathy" as never }));
    expect(r.valid).toBe(false);
    expect(r.errors.join(" ")).toMatch(/strategy is invalid/);
  });

  it("rejects an invalid mergeStrategy enum", () => {
    const r = validateDAG(planWith({ strategy: "single", mergeStrategy: "average" as never }));
    expect(r.valid).toBe(false);
    expect(r.errors.join(" ")).toMatch(/mergeStrategy is invalid/);
  });

  it("rejects rounds < 1", () => {
    const r = validateDAG(planWith({ strategy: "sequential-pipeline", rounds: 0 }));
    expect(r.valid).toBe(false);
    expect(r.errors.join(" ")).toMatch(/rounds must be an integer >= 1/);
  });

  it("rejects parallel-split with an empty subTasks array", () => {
    const r = validateDAG(planWith({ strategy: "parallel-split", subTasks: [] }));
    expect(r.valid).toBe(false);
    expect(r.errors.join(" ")).toMatch(/parallel-split requires a non-empty subTasks/);
  });

  it("rejects a non-integer maxConcurrency", () => {
    const r = validateDAG(planWith({ strategy: "single", maxConcurrency: 2.5 }));
    expect(r.valid).toBe(false);
    expect(r.errors.join(" ")).toMatch(/maxConcurrency must be an integer >= 1/);
  });

  it("a plan with no annotation is still valid (backward compatible)", () => {
    expect(validateDAG(VALID_PLAN).valid).toBe(true);
  });
});

describe("savePlanToYaml / loadPlanFromYaml — executionPlan round-trip", () => {
  const TMP = ".aegis/test-exec-annotation.yml";
  afterEachCleanup(TMP);

  it("round-trips a strategy + rounds + merge_strategy annotation through YAML", () => {
    const plan: DAGPlan = {
      goal: "round-trip annotation",
      risk_level: "L2",
      nodes: [
        {
          id: "n1", name: "A", description: "do a", type: "review", depends_on: [], risk_level: "L3", estimated_tokens: 4000,
          executionPlan: { strategy: "debate", rounds: 3, mergeStrategy: "synthesize" },
        },
        { id: "n2", name: "B", description: "do b", type: "deliver", depends_on: ["n1"], risk_level: "L1", estimated_tokens: 500 },
      ],
    };
    savePlanToYaml(plan, TMP);
    const text = readFileSync(TMP, "utf8");
    expect(text).toContain("strategy: debate");
    expect(text).toContain("rounds: 3");
    expect(text).toContain("merge_strategy: synthesize");

    const loaded = loadPlanFromYaml(TMP);
    expect(loaded.nodes[0]!.executionPlan).toEqual({ strategy: "debate", rounds: 3, mergeStrategy: "synthesize" });
    // Unannotated node has no executionPlan.
    expect(loaded.nodes[1]!.executionPlan).toBeUndefined();
  });
});

// ─── YAML scalar escaping round-trip (fix H-1) ────────────────────────────────

describe("savePlanToYaml / loadPlanFromYaml — scalar escaping round-trip", () => {
  const TMP = ".aegis/test-scalar-escaping.yml";
  afterEachCleanup(TMP);

  function planWithDescription(description: string): DAGPlan {
    return {
      goal: "escaping test",
      risk_level: "L2",
      nodes: [
        { id: "n1", name: "A", description, type: "implement", depends_on: [], risk_level: "L1", estimated_tokens: 1000 },
      ],
    };
  }

  it("a description containing a newline round-trips exactly", () => {
    const description = "line one\nline two";
    savePlanToYaml(planWithDescription(description), TMP);
    const loaded = loadPlanFromYaml(TMP);
    expect(loaded.nodes[0]!.description).toBe(description);
  });

  it("a description containing a tab round-trips exactly", () => {
    const description = "col1\tcol2\tcol3";
    savePlanToYaml(planWithDescription(description), TMP);
    const loaded = loadPlanFromYaml(TMP);
    expect(loaded.nodes[0]!.description).toBe(description);
  });

  it("a description containing quotes and backslashes round-trips exactly", () => {
    const description = 'use "quoted" paths like C:\\Users\\dev\\file.txt';
    savePlanToYaml(planWithDescription(description), TMP);
    const loaded = loadPlanFromYaml(TMP);
    expect(loaded.nodes[0]!.description).toBe(description);
  });

  it("a description with newline, tab, quote, and backslash together round-trips exactly", () => {
    const description = 'mixed:\n\t"quoted"\\path\nend';
    savePlanToYaml(planWithDescription(description), TMP);
    const loaded = loadPlanFromYaml(TMP);
    expect(loaded.nodes[0]!.description).toBe(description);
  });

  it("does not throw ParseError on reload when the description previously contained a newline", () => {
    savePlanToYaml(planWithDescription("first line\nsecond line"), TMP);
    expect(() => loadPlanFromYaml(TMP)).not.toThrow();
  });
});

function afterEachCleanup(path: string): void {
  afterEach(() => { if (existsSync(path)) rmSync(path); });
}

// ─── YAML quote-stripping regression (fix/yaml-quote-parsing) ─────────────────

describe("loadPlanFromYaml — quoted scalar values", () => {
  const TMP = ".aegis/test-quote-parsing.yml";
  afterEachCleanup(TMP);

  it('model_hint: "sonnet" (double-quoted) parses to sonnet, no quotes', () => {
    const yaml = [
      "goal: quote test",
      "risk_level: L2",
      "nodes:",
      "  - id: n1",
      "    name: A",
      "    description: do a",
      "    type: implement",
      "    depends_on: []",
      "    risk_level: L1",
      "    estimated_tokens: 1000",
      '    model_hint: "sonnet"',
      "  - id: n2",
      "    name: B",
      "    description: do b",
      "    type: deliver",
      "    depends_on: [n1]",
      "    risk_level: L1",
      "    estimated_tokens: 500",
      "",
    ].join("\n");
    writeFileSync(TMP, yaml, "utf8");
    const loaded = loadPlanFromYaml(TMP);
    expect(loaded.nodes[0]!.model_hint).toBe("sonnet");
  });

  it("model_hint: 'haiku' (single-quoted) parses to haiku, no quotes", () => {
    const yaml = [
      "goal: quote test",
      "risk_level: L2",
      "nodes:",
      "  - id: n1",
      "    name: A",
      "    description: do a",
      "    type: implement",
      "    depends_on: []",
      "    risk_level: L1",
      "    estimated_tokens: 1000",
      "    model_hint: 'haiku'",
      "  - id: n2",
      "    name: B",
      "    description: do b",
      "    type: deliver",
      "    depends_on: [n1]",
      "    risk_level: L1",
      "    estimated_tokens: 500",
      "",
    ].join("\n");
    writeFileSync(TMP, yaml, "utf8");
    const loaded = loadPlanFromYaml(TMP);
    expect(loaded.nodes[0]!.model_hint).toBe("haiku");
  });

  it("model_hint: opus (unquoted) is unchanged", () => {
    const yaml = [
      "goal: quote test",
      "risk_level: L2",
      "nodes:",
      "  - id: n1",
      "    name: A",
      "    description: do a",
      "    type: implement",
      "    depends_on: []",
      "    risk_level: L1",
      "    estimated_tokens: 1000",
      "    model_hint: opus",
      "  - id: n2",
      "    name: B",
      "    description: do b",
      "    type: deliver",
      "    depends_on: [n1]",
      "    risk_level: L1",
      "    estimated_tokens: 500",
      "",
    ].join("\n");
    writeFileSync(TMP, yaml, "utf8");
    const loaded = loadPlanFromYaml(TMP);
    expect(loaded.nodes[0]!.model_hint).toBe("opus");
  });

  it("quoted model_hint/harness_hint inside sub_tasks parse without quotes", () => {
    const yaml = [
      "goal: quote test",
      "risk_level: L2",
      "nodes:",
      "  - id: n1",
      "    name: A",
      "    description: do a",
      "    type: implement",
      "    depends_on: []",
      "    risk_level: L3",
      "    estimated_tokens: 4000",
      "    strategy: parallel-split",
      "    sub_tasks:",
      "      - sub_id: s1",
      '        scope: ["src/a.ts", "src/b.ts"]',
      "        role: worker",
      '        description: "do the sub thing"',
      '        model_hint: "haiku"',
      '        harness_hint: "claude"',
      "  - id: n2",
      "    name: B",
      "    description: do b",
      "    type: deliver",
      "    depends_on: [n1]",
      "    risk_level: L1",
      "    estimated_tokens: 500",
      "",
    ].join("\n");
    writeFileSync(TMP, yaml, "utf8");
    const loaded = loadPlanFromYaml(TMP);
    const sub = loaded.nodes[0]!.executionPlan!.subTasks![0]!;
    expect(sub.model_hint).toBe("haiku");
    expect(sub.harness_hint).toBe("claude");
    expect(sub.scope).toEqual(["src/a.ts", "src/b.ts"]);
    expect(sub.description).toBe("do the sub thing");
  });

  it("a description with escaped quotes inside parses correctly", () => {
    const yaml = [
      "goal: quote test",
      "risk_level: L2",
      "nodes:",
      "  - id: n1",
      "    name: A",
      '    description: "say \\"hello\\" to the user"',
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
      "",
    ].join("\n");
    writeFileSync(TMP, yaml, "utf8");
    const loaded = loadPlanFromYaml(TMP);
    expect(loaded.nodes[0]!.description).toBe('say "hello" to the user');
  });

  it("round-trips a plan with model_hint/harness_hint through save+load with unchanged values", () => {
    const plan: DAGPlan = {
      goal: "round trip quoted hints",
      risk_level: "L2",
      nodes: [
        { id: "n1", name: "A", description: "do a", type: "implement", depends_on: [], risk_level: "L1", estimated_tokens: 1000, model_hint: "sonnet", harness_hint: "claude" },
        { id: "n2", name: "B", description: "do b", type: "deliver", depends_on: ["n1"], risk_level: "L1", estimated_tokens: 500 },
      ],
    };
    savePlanToYaml(plan, TMP);
    const loaded = loadPlanFromYaml(TMP);
    expect(loaded.nodes[0]!.model_hint).toBe("sonnet");
    expect(loaded.nodes[0]!.harness_hint).toBe("claude");
  });
});

// ─── RISK_SEVERITY (fix L1) ──────────────────────────────────────────────────

describe("RISK_SEVERITY", () => {
  it("orders L1 < L2 < L3 < L4 numerically", () => {
    expect(RISK_SEVERITY.L1).toBeLessThan(RISK_SEVERITY.L2);
    expect(RISK_SEVERITY.L2).toBeLessThan(RISK_SEVERITY.L3);
    expect(RISK_SEVERITY.L3).toBeLessThan(RISK_SEVERITY.L4);
  });

  it("has exactly the four risk levels mapped", () => {
    expect(Object.keys(RISK_SEVERITY).sort()).toEqual(["L1", "L2", "L3", "L4"]);
  });
});
