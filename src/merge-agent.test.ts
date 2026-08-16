import { describe, it, expect } from "vitest";
import { mergeOutputs, MERGE_SEPARATOR, type CandidateScorer, type SubAgentOutput } from "./merge-agent.js";
import type { AuditJudge } from "./subagent-bridge.js";
import type { ExecutorResult } from "./subagent-bridge.js";

function out(subId: string, output: string, extra: Partial<SubAgentOutput> = {}): SubAgentOutput {
  return { subId, output, ...extra };
}

describe("mergeOutputs — concat", () => {
  it("joins outputs in order with the \\n---\\n separator", async () => {
    const merged = await mergeOutputs(
      [out("a", "first"), out("b", "second"), out("c", "third")],
      "concat",
    );
    expect(merged).toBe(`first${MERGE_SEPARATOR}second${MERGE_SEPARATOR}third`);
    expect(merged).toBe("first\n---\nsecond\n---\nthird");
  });

  it("returns a single output unchanged", async () => {
    const merged = await mergeOutputs([out("a", "only")], "concat");
    expect(merged).toBe("only");
  });

  it("returns \"\" for an empty array", async () => {
    const merged = await mergeOutputs([], "concat");
    expect(merged).toBe("");
  });
});

describe("mergeOutputs — synthesize", () => {
  it("calls the injected executor exactly once with every output's text in the prompt", async () => {
    let calls = 0;
    let seenPrompt = "";
    const executor = async (prompt: string): Promise<string> => {
      calls++;
      seenPrompt = prompt;
      return "MERGED ARTIFACT";
    };

    const merged = await mergeOutputs(
      [out("a", "ALPHA-TEXT"), out("b", "BETA-TEXT")],
      "synthesize",
      { executor, taskDescription: "build the thing" },
    );

    expect(calls).toBe(1);
    expect(seenPrompt).toContain("ALPHA-TEXT");
    expect(seenPrompt).toContain("BETA-TEXT");
    expect(seenPrompt).toContain("build the thing");
    expect(merged).toBe("MERGED ARTIFACT");
  });

  it("accepts an executor returning a plain string", async () => {
    const executor = async (): Promise<string> => "  plain string result  ";
    const merged = await mergeOutputs([out("a", "x")], "synthesize", { executor });
    expect(merged).toBe("plain string result"); // trimmed
  });

  it("accepts an executor returning an ExecutorResult object", async () => {
    const executor = async (): Promise<ExecutorResult> => ({
      output: "  object result  ",
      inputTokens: 10,
      outputTokens: 20,
    });
    const merged = await mergeOutputs([out("a", "x")], "synthesize", { executor });
    expect(merged).toBe("object result"); // trimmed, uses .output
  });

  it("passes the supplied tools and model through to the executor", async () => {
    let seenTools: string[] = [];
    let seenModel = "";
    const executor = async (_p: string, tools: string[], model: string): Promise<string> => {
      seenTools = tools;
      seenModel = model;
      return "ok";
    };
    await mergeOutputs([out("a", "x")], "synthesize", {
      executor,
      tools: ["Read", "Write"],
      model: "claude-opus-4-8",
    });
    expect(seenTools).toEqual(["Read", "Write"]);
    expect(seenModel).toBe("claude-opus-4-8");
  });

  it("includes the role label in the prompt when present", async () => {
    let seenPrompt = "";
    const executor = async (prompt: string): Promise<string> => {
      seenPrompt = prompt;
      return "ok";
    };
    await mergeOutputs(
      [out("a", "draft text", { role: "drafter" })],
      "synthesize",
      { executor },
    );
    expect(seenPrompt).toContain("drafter");
  });

  it("throws when no executor is provided", async () => {
    await expect(
      mergeOutputs([out("a", "x")], "synthesize"),
    ).rejects.toThrow(/executor/);
  });
});

describe("mergeOutputs — vote", () => {
  it("keeps AuditJudge and CandidateScorer non-convertible at compile time", () => {
    const judge = undefined as unknown as AuditJudge;
    // @ts-expect-error AuditJudge evaluates an artifact; it cannot score a merge candidate.
    const scorer: CandidateScorer = judge;
    void scorer;
    expect(true).toBe(true);
  });

  it("picks the highest-scoring candidate", async () => {
    const scorer = (c: SubAgentOutput): number =>
      c.subId === "b" ? 90 : c.subId === "c" ? 50 : 10;
    const merged = await mergeOutputs(
      [out("a", "A"), out("b", "B"), out("c", "C")],
      "vote",
      { scorer },
    );
    expect(merged).toBe("B");
  });

  it("breaks a tie in favour of the earliest candidate", async () => {
    const scorer = (): number => 42; // all tied
    const merged = await mergeOutputs(
      [out("a", "FIRST"), out("b", "SECOND")],
      "vote",
      { scorer },
    );
    expect(merged).toBe("FIRST");
  });

  it("supports an async scorer", async () => {
    const scorer = async (c: SubAgentOutput): Promise<number> => {
      await Promise.resolve();
      return c.output.length; // longest wins
    };
    const merged = await mergeOutputs(
      [out("a", "short"), out("b", "much-longer-output")],
      "vote",
      { scorer },
    );
    expect(merged).toBe("much-longer-output");
  });

  it("returns \"\" for an empty array", async () => {
    const merged = await mergeOutputs([], "vote", { scorer: () => 0 });
    expect(merged).toBe("");
  });

  it("throws when no scorer is provided", async () => {
    await expect(
      mergeOutputs([out("a", "x")], "vote"),
    ).rejects.toThrow(/authorized CandidateScorer/);
  });

  it("rejects a malformed runtime scorer instead of selecting the first candidate", async () => {
    const malformed = (() => ({ passed: true, overallScore: 100 })) as unknown as CandidateScorer;
    await expect(
      mergeOutputs([out("a", "FIRST"), out("b", "SECOND")], "vote", { scorer: malformed }),
    ).rejects.toThrow(/invalid score/);
  });
});
