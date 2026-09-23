/**
 * The one goal admission rule and the server-owned defaults for a run started
 * from a goal alone — shared by `aegis run --goal` and the dashboard's New run
 * (bin-dashboard-run-create.test.ts covers both surfaces end to end).
 */
import { describe, it, expect } from "vitest";
import { defaultRunConfig, MAX_RUN_GOAL_LENGTH, normalizeRunGoal, RunGoalError } from "./run-store.js";

function refusal(goal: unknown): string {
  try {
    normalizeRunGoal(goal);
  } catch (error) {
    expect(error).toBeInstanceOf(RunGoalError);
    return (error as RunGoalError).code;
  }
  throw new Error("expected a refusal");
}

describe("normalizeRunGoal", () => {
  it("trims and otherwise keeps the goal verbatim, including multiline Unicode", () => {
    expect(normalizeRunGoal("  build a todo api \n")).toBe("build a todo api");
    const text = "构建一个待办事项 API — émoji ✅\n\tsecond line";
    expect(normalizeRunGoal(`\n${text}\n`)).toBe(text);
  });

  it("refuses non-text, NUL-bearing, empty and over-limit goals", () => {
    for (const goal of [undefined, null, 7, ["build"], { goal: "x" }, "build\u0000it"]) {
      expect(refusal(goal), String(goal)).toBe("RUN_GOAL_INVALID");
    }
    for (const goal of ["", "   ", "\n\t \r\n"]) expect(refusal(goal), JSON.stringify(goal)).toBe("RUN_GOAL_EMPTY");
    expect(refusal("x".repeat(MAX_RUN_GOAL_LENGTH + 1))).toBe("RUN_GOAL_TOO_LARGE");
  });

  it("measures the limit after trimming", () => {
    expect(MAX_RUN_GOAL_LENGTH).toBe(4000);
    expect(normalizeRunGoal("y".repeat(MAX_RUN_GOAL_LENGTH))).toHaveLength(MAX_RUN_GOAL_LENGTH);
    expect(normalizeRunGoal(`  ${"y".repeat(MAX_RUN_GOAL_LENGTH)}  `)).toHaveLength(MAX_RUN_GOAL_LENGTH);
  });
});

describe("defaultRunConfig", () => {
  it("is exactly what `aegis run --goal` records without flags, and a fresh object each time", () => {
    expect(defaultRunConfig()).toEqual({ autonomy: "guarded", strategy: "intelligent" });
    const a = defaultRunConfig();
    a.autonomy = "full";
    expect(defaultRunConfig().autonomy).toBe("guarded");
  });
});
