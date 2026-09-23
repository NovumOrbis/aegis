/**
 * Opus Spec Agent (v4.3 §4.1). The network call is injected via `runner`, so
 * these tests are pure and deterministic.
 */
import { describe, it, expect } from "vitest";
import { refineSpec, autoAssumedSpec, SPEC_AGENT_OUTPUT_SCHEMA, SPEC_AGENT_SYSTEM } from "./spec-agent.js";
import { newSpecState, emptySpec, type SpecState } from "./spec-state.js";

function stateWithRounds(rounds: number, maxRounds = 5): SpecState {
  const s = newSpecState("exec1", "build a Todo API", maxRounds);
  if (rounds > 0) s.spec = { ...emptySpec("build a Todo API", "exec1"), refinementRounds: rounds };
  return s;
}

describe("refineSpec", () => {
  it("1. returns clarifying questions and no spec while asking", async () => {
    const runner = async () =>
      JSON.stringify({ phase: "asking", questions: ["What storage?", "Auth needed?"] });
    const r = await refineSpec("build a Todo API", [], newSpecState("exec1", "build a Todo API"), { runner });
    expect(r.phase).toBe("asking");
    expect(r.questions).toEqual(["What storage?", "Auth needed?"]);
    expect(r.updatedSpec).toBeUndefined();
  });

  it("2. returns a complete spec when the model converges", async () => {
    const runner = async () =>
      JSON.stringify({
        phase: "converged",
        questions: [],
        spec: {
          refinedGoal: "A REST Todo API with CRUD and JWT auth",
          scope: { included: ["CRUD"], excluded: ["UI"] },
          acceptanceCriteria: ["create todo", "list todos"],
          constraints: ["typescript"],
        },
      });
    const r = await refineSpec("build a Todo API", [], newSpecState("exec1", "build a Todo API"), { runner });
    expect(r.phase).toBe("converged");
    expect(r.updatedSpec).toBeDefined();
    expect(r.updatedSpec!.refinedGoal).toMatch(/Todo API/);
    expect(r.updatedSpec!.acceptanceCriteria).toHaveLength(2);
    expect(r.updatedSpec!.scope.excluded).toEqual(["UI"]);
  });

  it("3. NEVER auto-confirms — a converged spec stays unconfirmed", async () => {
    const runner = async () =>
      JSON.stringify({ phase: "converged", spec: { refinedGoal: "X", confirmed: true } });
    const r = await refineSpec("g", [], newSpecState("exec1", "g"), { runner });
    expect(r.updatedSpec!.confirmed).toBe(false);
  });

  it("4. does not fabricate convergence on the final allowed call", async () => {
    const runner = async () =>
      JSON.stringify({ phase: "asking", questions: ["Still unsure about Y?"] });
    // refinementRounds 4 → this is round 5 → cap reached.
    const r = await refineSpec("g", [], stateWithRounds(4, 5), { runner });
    expect(r.phase).toBe("asking");
    expect(r.questions).toEqual(["Still unsure about Y?"]);
    expect(r.updatedSpec).toBeUndefined();
  });

  it("5. stamps the produced spec's refinementRounds with the current round", async () => {
    const runner = async () => JSON.stringify({ phase: "converged", spec: { refinedGoal: "X" } });
    const r = await refineSpec("g", [], stateWithRounds(2, 5), { runner });
    expect(r.updatedSpec!.refinementRounds).toBe(3);
  });

  it("6. coerces missing list fields to empty arrays", async () => {
    const runner = async () => JSON.stringify({ phase: "converged", spec: { refinedGoal: "X" } });
    const r = await refineSpec("g", [], newSpecState("exec1", "g"), { runner });
    expect(r.updatedSpec!.acceptanceCriteria).toEqual([]);
    expect(r.updatedSpec!.scope.included).toEqual([]);
    expect(r.updatedSpec!.edgeCases).toEqual([]);
  });

  it("7. throws on non-JSON model output", async () => {
    const runner = async () => "I am not JSON";
    await expect(
      refineSpec("g", [], newSpecState("exec1", "g"), { runner })
    ).rejects.toThrow(/non-JSON/);
  });

  it("8. passes the round and system prompt to the runner", async () => {
    let seenRound = 0;
    let seenSystem = "";
    const runner = async (input: { round: number; system: string }) => {
      seenRound = input.round;
      seenSystem = input.system;
      return JSON.stringify({ phase: "asking", questions: ["q"] });
    };
    await refineSpec("g", [], stateWithRounds(1, 5), { runner });
    expect(seenRound).toBe(2);
    expect(seenSystem).toBe(SPEC_AGENT_SYSTEM);
  });

  it("9. carries criteriaComplexity through when present", async () => {
    const runner = async () =>
      JSON.stringify({
        phase: "converged",
        spec: { refinedGoal: "X", criteriaComplexity: { "perf path": "deep" } },
      });
    const r = await refineSpec("g", [], newSpecState("exec1", "g"), { runner });
    expect(r.updatedSpec!.criteriaComplexity).toEqual({ "perf path": "deep" });
  });

  it("10. BUG C: parses plain JSON output with no markdown fence", async () => {
    const runner = async () =>
      JSON.stringify({ phase: "asking", questions: ["plain JSON question?"] });
    const r = await refineSpec("g", [], newSpecState("exec1", "g"), { runner });
    expect(r.phase).toBe("asking");
    expect(r.questions).toEqual(["plain JSON question?"]);
  });

  it("11. BUG C: parses JSON wrapped in a ```json ... ``` markdown fence", async () => {
    const runner = async () =>
      "```json\n" + JSON.stringify({ phase: "asking", questions: ["fenced with json tag?"] }) + "\n```";
    const r = await refineSpec("g", [], newSpecState("exec1", "g"), { runner });
    expect(r.phase).toBe("asking");
    expect(r.questions).toEqual(["fenced with json tag?"]);
  });

  it("12. BUG C: parses JSON wrapped in a plain ``` ... ``` fence with no language tag", async () => {
    const runner = async () =>
      "```\n" + JSON.stringify({ phase: "converged", spec: { refinedGoal: "fenced spec" } }) + "\n```";
    const r = await refineSpec("g", [], newSpecState("exec1", "g"), { runner });
    expect(r.phase).toBe("converged");
    expect(r.updatedSpec!.refinedGoal).toBe("fenced spec");
  });

  it("13. rejects an asking round with no answerable (string) questions instead of recording it", async () => {
    for (const questions of [[], [{ id: 1, question: "object-shaped?" }], [""]]) {
      const runner = async () => JSON.stringify({ phase: "asking", questions });
      await expect(refineSpec("g", [], newSpecState("exec1", "g"), { runner }), JSON.stringify(questions))
        .rejects.toThrow(/no answerable questions/);
    }
  });

  it("14. the structured-output schema requires string questions and matches the parsed shape", () => {
    const props = SPEC_AGENT_OUTPUT_SCHEMA.properties;
    expect(SPEC_AGENT_OUTPUT_SCHEMA.required).toEqual(["phase", "questions"]);
    expect(props.phase.enum).toEqual(["asking", "converged"]);
    expect(props.questions.items).toEqual({ type: "string", minLength: 1 });
    expect(Object.keys(props.spec.properties).sort()).toEqual([
      "acceptanceCriteria", "assumptions", "constraints", "edgeCases", "openQuestions", "refinedGoal", "scope",
    ]);
  });
});

describe("autoAssumedSpec", () => {
  it("produces an unconfirmed, assumptions-tagged spec for non-interactive runs", () => {
    const spec = autoAssumedSpec("build a Todo API", "exec1");
    expect(spec.autoAssumed).toBe(true);
    expect(spec.confirmed).toBe(false);
    expect(spec.assumptions.length).toBeGreaterThan(0);
  });
});
