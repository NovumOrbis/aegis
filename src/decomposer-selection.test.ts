/**
 * Tests for v4.2 intelligent-selection fields on the decomposer (design §D.1):
 * model_hint / harness_hint / model_rationale + sub_tasks / max_concurrency
 * YAML round-trip, strict model-tier hints, and advisory harness hints.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { existsSync, rmSync, readFileSync } from "fs";
import {
  validateDAG,
  savePlanToYaml,
  loadPlanFromYaml,
  isKnownModelHint,
  isKnownHarnessHint,
  type DAGPlan,
} from "./decomposer.js";

const TMP = ".aegis/test-selection-plan.yml";
afterEach(() => {
  vi.restoreAllMocks();
  if (existsSync(TMP)) rmSync(TMP);
});

function planWithHints(): DAGPlan {
  return {
    goal: "Build the Todo API",
    risk_level: "L2",
    nodes: [
      {
        id: "n1", name: "Research", description: "API shape", type: "research",
        depends_on: [], risk_level: "L1", estimated_tokens: 1500,
        model_hint: "opus", harness_hint: "claude",
        model_rationale: "Architecture decisions need the strong model",
      },
      {
        id: "n2", name: "Implement API", description: "CRUD + auth", type: "implement",
        depends_on: ["n1"], risk_level: "L2", estimated_tokens: 16000,
        model_hint: "haiku", harness_hint: "claude",
        model_rationale: "Mechanical CRUD boilerplate, cheapest tier suffices",
        executionPlan: {
          strategy: "parallel-split",
          maxConcurrency: 4,
          subTasks: [
            { subId: "n2.a", scope: ["src/types.ts"], role: "worker", description: "Types" },
            { subId: "n2.b", scope: ["src/auth.ts"], role: "worker", description: "JWT auth", model_hint: "sonnet", harness_hint: "claude" },
          ],
        },
      },
    ],
  };
}

// ─── Node-level hint round-trip ───────────────────────────────────────────────

describe("YAML round-trip — node selection hints", () => {
  it("round-trips model_hint / harness_hint / model_rationale on a node", () => {
    savePlanToYaml(planWithHints(), TMP);
    const text = readFileSync(TMP, "utf8");
    expect(text).toContain("model_hint: opus");
    expect(text).toContain("harness_hint: claude");
    expect(text).toContain("model_rationale:");

    const loaded = loadPlanFromYaml(TMP);
    expect(loaded.nodes[0]!.model_hint).toBe("opus");
    expect(loaded.nodes[0]!.harness_hint).toBe("claude");
    expect(loaded.nodes[0]!.model_rationale).toBe("Architecture decisions need the strong model");
  });

  it("preserves a model_rationale containing spaces and commas", () => {
    savePlanToYaml(planWithHints(), TMP);
    const loaded = loadPlanFromYaml(TMP);
    expect(loaded.nodes[1]!.model_rationale).toBe("Mechanical CRUD boilerplate, cheapest tier suffices");
  });

  it("omits the hint keys entirely for a node without hints", () => {
    const plan: DAGPlan = {
      goal: "no hints", risk_level: "L1",
      nodes: [
        { id: "n1", name: "A", description: "a", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100 },
        { id: "n2", name: "B", description: "b", type: "deliver", depends_on: ["n1"], risk_level: "L1", estimated_tokens: 100 },
      ],
    };
    savePlanToYaml(plan, TMP);
    expect(readFileSync(TMP, "utf8")).not.toContain("model_hint");
    const loaded = loadPlanFromYaml(TMP);
    expect(loaded.nodes[0]!.model_hint).toBeUndefined();
    expect(loaded.nodes[0]!.harness_hint).toBeUndefined();
  });
});

// ─── sub_tasks + max_concurrency round-trip ───────────────────────────────────

describe("YAML round-trip — sub_tasks and max_concurrency", () => {
  it("round-trips max_concurrency", () => {
    savePlanToYaml(planWithHints(), TMP);
    expect(readFileSync(TMP, "utf8")).toContain("max_concurrency: 4");
    const loaded = loadPlanFromYaml(TMP);
    expect(loaded.nodes[1]!.executionPlan!.maxConcurrency).toBe(4);
  });

  it("round-trips a sub_tasks partition with scope/role/description", () => {
    savePlanToYaml(planWithHints(), TMP);
    const loaded = loadPlanFromYaml(TMP);
    const subs = loaded.nodes[1]!.executionPlan!.subTasks!;
    expect(subs).toHaveLength(2);
    expect(subs[0]!.subId).toBe("n2.a");
    expect(subs[0]!.scope).toEqual(["src/types.ts"]);
    expect(subs[0]!.role).toBe("worker");
    expect(subs[0]!.description).toBe("Types");
  });

  it("round-trips per-sub-task model_hint / harness_hint", () => {
    savePlanToYaml(planWithHints(), TMP);
    const loaded = loadPlanFromYaml(TMP);
    const subB = loaded.nodes[1]!.executionPlan!.subTasks![1]!;
    expect(subB.model_hint).toBe("sonnet");
    expect(subB.harness_hint).toBe("claude");
    // The first sub-task had no per-sub-task hints.
    expect(loaded.nodes[1]!.executionPlan!.subTasks![0]!.model_hint).toBeUndefined();
  });

  it("keeps the strategy/merge annotation intact alongside sub_tasks", () => {
    savePlanToYaml(planWithHints(), TMP);
    const loaded = loadPlanFromYaml(TMP);
    expect(loaded.nodes[1]!.executionPlan!.strategy).toBe("parallel-split");
  });
});

// ─── Hint validation ──────────────────────────────────────────────────────────

describe("validateDAG — selection hint validation", () => {
  function planWithHint(model?: string, harness?: string): DAGPlan {
    return {
      goal: "g", risk_level: "L1",
      nodes: [
        { id: "n1", name: "A", description: "a", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100,
          ...(model !== undefined ? { model_hint: model } : {}),
          ...(harness !== undefined ? { harness_hint: harness } : {}) },
        { id: "n2", name: "B", description: "b", type: "deliver", depends_on: ["n1"], risk_level: "L1", estimated_tokens: 100 },
      ],
    };
  }

  it.each(["gpt-5", "claude-sonnet-4-6", "claude-opus-4-8", "arbitrary-nonempty-string"])("rejects noncanonical model_hint %s", (model) => {
    const warn = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const r = validateDAG(planWithHint(model));
    expect(r.valid).toBe(false);
    expect(r.errors.join(" ")).toContain(`model_hint "${model}"`);
    expect(warn).not.toHaveBeenCalled();
  });

  it("warns on an unknown harness_hint but stays valid", () => {
    const warn = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const r = validateDAG(planWithHint(undefined, "nonsense"));
    expect(r.valid).toBe(true);
    expect(String(warn.mock.calls.map(c => c[0]).join(""))).toMatch(/harness_hint "nonsense"/);
  });

  it.each([undefined, "opus", "sonnet", "haiku"])("accepts omitted or canonical model_hint %s", (model) => {
    const warn = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const r = validateDAG(planWithHint(model, "claude"));
    expect(r.valid).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("hint helpers", () => {
  it("isKnownModelHint recognizes tiers only", () => {
    expect(isKnownModelHint("opus")).toBe(true);
    expect(isKnownModelHint("sonnet")).toBe(true);
    expect(isKnownModelHint("haiku")).toBe(true);
    expect(isKnownModelHint("gpt-5")).toBe(false);
  });

  it("isKnownHarnessHint recognizes registered harnesses", () => {
    expect(isKnownHarnessHint("claude")).toBe(true);
    expect(isKnownHarnessHint("codex")).toBe(true);
    expect(isKnownHarnessHint("nonsense")).toBe(false);
  });
});
