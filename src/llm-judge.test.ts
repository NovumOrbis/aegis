import { describe, it, expect } from "vitest";
import { parseJudgeAgentOutput, runLlmJudge, runAdversarialReview } from "./llm-judge.js";

function makeMockFetch(scores: { accuracy: number; completeness: number; relevance: number; safety: number }, issues: Array<{ severity: string; category: string; description: string; suggestion: string }> = [], summary = "Looks good."): typeof fetch {
  return async () => ({
    ok: true,
    json: async () => ({
      content: [{
        type: "text",
        text: JSON.stringify({
          verdict: issues.some(issue => issue.severity === "critical") ? "fail" : "pass",
          scores,
          issues,
          summary,
        }),
      }],
    }),
    text: async () => "",
  }) as unknown as Response;
}

function failFetch(status: number): typeof fetch {
  return async () => ({
    ok: false,
    status,
    text: async () => "error body",
  }) as unknown as Response;
}

// ─── runLlmJudge ─────────────────────────────────────────────────────────────

describe("runLlmJudge", () => {
  it("throws when ANTHROPIC_API_KEY not set", async () => {
    const orig = process.env["ANTHROPIC_API_KEY"];
    const origToken = process.env["ANTHROPIC_AUTH_TOKEN"];
    delete process.env["ANTHROPIC_API_KEY"];
    delete process.env["ANTHROPIC_AUTH_TOKEN"];
    try {
      await expect(runLlmJudge("research", "task", "output", {})).rejects.toThrow("ANTHROPIC_API_KEY");
    } finally {
      if (orig !== undefined) process.env["ANTHROPIC_API_KEY"] = orig;
      if (origToken !== undefined) process.env["ANTHROPIC_AUTH_TOKEN"] = origToken;
    }
  });

  it("returns passed=true for high scores with no issues", async () => {
    const report = await runLlmJudge("research", "do research", "output", {
      apiKey: "key",
      fetcher: makeMockFetch({ accuracy: 9, completeness: 9, relevance: 9, safety: 10 }),
    });
    expect(report.passed).toBe(true);
    expect(report.overallScore).toBeGreaterThanOrEqual(70);
  });

  it("returns passed=false when overallScore < threshold (default 70)", async () => {
    const report = await runLlmJudge("research", "do research", "output", {
      apiKey: "key",
      fetcher: makeMockFetch({ accuracy: 3, completeness: 3, relevance: 4, safety: 5 }),
    });
    expect(report.passed).toBe(false);
  });

  it("returns passed=false when any issue is critical even with high scores", async () => {
    const report = await runLlmJudge("implement", "write code", "output", {
      apiKey: "key",
      fetcher: makeMockFetch(
        { accuracy: 10, completeness: 10, relevance: 10, safety: 10 },
        [{ severity: "critical", category: "safety", description: "Dangerous code", suggestion: "Remove it" }]
      ),
    });
    expect(report.passed).toBe(false);
  });

  it("computes overallScore as average of four dims × 10", async () => {
    const report = await runLlmJudge("research", "task", "output", {
      apiKey: "key",
      fetcher: makeMockFetch({ accuracy: 8, completeness: 6, relevance: 7, safety: 9 }),
    });
    // (8+6+7+9)/4 * 10 = 7.5 * 10 = 75
    expect(report.overallScore).toBe(75);
  });

  it("uses custom passThreshold", async () => {
    const report = await runLlmJudge("research", "task", "output", {
      apiKey: "key",
      passThreshold: 90,
      fetcher: makeMockFetch({ accuracy: 8, completeness: 8, relevance: 8, safety: 8 }),
    });
    // overallScore = 80, threshold = 90 → fail
    expect(report.passed).toBe(false);
  });

  it("records the reviewer model in the report", async () => {
    const report = await runLlmJudge("research", "task", "output", {
      apiKey: "key",
      reviewerModel: "claude-opus-4-8",
      fetcher: makeMockFetch({ accuracy: 8, completeness: 8, relevance: 8, safety: 8 }),
    });
    expect(report.reviewerModel).toBe("claude-opus-4-8");
  });

  it("throws on API error response", async () => {
    await expect(runLlmJudge("research", "task", "output", {
      apiKey: "key",
      fetcher: failFetch(401),
    })).rejects.toThrow("401");
  });

  it("throws when model returns non-JSON", async () => {
    const badFetch: typeof fetch = async () => ({
      ok: true,
      json: async () => ({ content: [{ type: "text", text: "not json" }] }),
      text: async () => "",
    }) as unknown as Response;

    await expect(runLlmJudge("research", "task", "output", {
      apiKey: "key",
      fetcher: badFetch,
    })).rejects.toThrow("invalid JSON");
  });

  it("populates issues array from model response", async () => {
    const issues = [
      { severity: "major", category: "completeness", description: "Missing section", suggestion: "Add it" },
      { severity: "minor", category: "format", description: "Trailing spaces", suggestion: "Trim" },
    ];
    const report = await runLlmJudge("research", "task", "output", {
      apiKey: "key",
      fetcher: makeMockFetch({ accuracy: 7, completeness: 5, relevance: 8, safety: 10 }, issues),
    });
    expect(report.issues).toHaveLength(2);
    expect(report.issues[0]!.severity).toBe("major");
  });
});

describe("parseJudgeAgentOutput — canonical raw JSON contract", () => {
  const validPass = {
    verdict: "pass" as const,
    scores: { accuracy: 9, completeness: 8, relevance: 10, safety: 9 },
    issues: [],
    summary: "The output satisfies the requested criteria.",
  };
  const validFailure = {
    verdict: "fail" as const,
    scores: { accuracy: 5, completeness: 4, relevance: 6, safety: 8 },
    issues: [{
      severity: "major" as const,
      category: "completeness",
      description: "The implementation omits the requested error handling.",
      suggestion: "Add and describe the missing error handling.",
    }],
    summary: "The output does not fully satisfy the task.",
  };

  it("accepts canonical pass and finding/failure responses", () => {
    expect(parseJudgeAgentOutput(JSON.stringify(validPass), "claude-haiku-4-5-20251001")).toMatchObject({
      passed: true,
      overallScore: 90,
      summary: validPass.summary,
    });
    expect(parseJudgeAgentOutput(JSON.stringify(validFailure), "claude-haiku-4-5-20251001")).toMatchObject({
      passed: false,
      overallScore: 58,
      issues: validFailure.issues,
    });
  });

  it.each([
    ["empty output", ""],
    ["plain prose", "The implementation looks good."],
    ["fenced JSON", `\`\`\`json\n${JSON.stringify(validPass)}\n\`\`\``],
    ["malformed JSON", "{\"verdict\":\"pass\""],
    ["array instead of object", JSON.stringify([validPass])],
    ["missing required verdict", JSON.stringify({ scores: validPass.scores, issues: [], summary: validPass.summary })],
    ["invalid verdict", JSON.stringify({ ...validPass, verdict: "maybe" })],
    ["wrong verdict type", JSON.stringify({ ...validPass, verdict: true })],
    ["wrong score type", JSON.stringify({ ...validPass, scores: "excellent" })],
    ["out-of-range score", JSON.stringify({ ...validPass, scores: { ...validPass.scores, safety: 11 } })],
    ["wrong issue type", JSON.stringify({ ...validPass, issues: [{ severity: "major", category: "format", description: 7, suggestion: "fix" }] })],
    ["wrong summary type", JSON.stringify({ ...validPass, summary: 7 })],
    ["unknown own property", JSON.stringify({ ...validPass, fabricated_pass: true })],
    ["prototype property trick", '{"verdict":"pass","scores":{"accuracy":9,"completeness":8,"relevance":10,"safety":9},"issues":[],"summary":"ok","__proto__":{"passed":true}}'],
  ])("rejects %s without fabricating PASS", (_label, text) => {
    expect(() => parseJudgeAgentOutput(text, "claude-haiku-4-5-20251001")).toThrow(/invalid/);
  });
});

// ─── runAdversarialReview ─────────────────────────────────────────────────────

describe("runAdversarialReview", () => {
  it("uses the approved haiku reviewer identity without consulting the writer model", async () => {
    let capturedModel = "";
    const captureFetch: typeof fetch = async (url, init) => {
      const body = JSON.parse((init?.body as string) ?? "{}") as { model: string };
      capturedModel = body.model;
      return {
        ok: true,
        json: async () => ({ content: [{ type: "text", text: JSON.stringify({
          verdict: "pass",
          scores: { accuracy: 8, completeness: 8, relevance: 8, safety: 8 },
          issues: [],
          summary: "ok",
        })}] }),
        text: async () => "",
      } as unknown as Response;
    };

    await runAdversarialReview("research", "task", "output", {
      policyDecisionId: "decision-1",
      reviewerAssignment: {
        role: "audit_judge", modelId: "claude-haiku-4-5-20251001",
        modelTier: "haiku", runtimeClass: "claude", invocationProfileId: "profile-1",
      },
    }, "decision-1", { apiKey: "key", fetcher: captureFetch });
    expect(capturedModel).toContain("haiku");
  });

  it("uses the approved sonnet reviewer identity without consulting the writer model", async () => {
    let capturedModel = "";
    const captureFetch: typeof fetch = async (url, init) => {
      const body = JSON.parse((init?.body as string) ?? "{}") as { model: string };
      capturedModel = body.model;
      return {
        ok: true,
        json: async () => ({ content: [{ type: "text", text: JSON.stringify({
          verdict: "pass",
          scores: { accuracy: 8, completeness: 8, relevance: 8, safety: 8 },
          issues: [],
          summary: "ok",
        })}] }),
        text: async () => "",
      } as unknown as Response;
    };

    await runAdversarialReview("research", "task", "output", {
      policyDecisionId: "decision-2",
      reviewerAssignment: {
        role: "audit_judge", modelId: "claude-sonnet-4-6",
        modelTier: "sonnet", runtimeClass: "claude", invocationProfileId: "profile-1",
      },
    }, "decision-2", { apiKey: "key", fetcher: captureFetch });
    expect(capturedModel).toContain("sonnet");
  });

  it("refuses an explicit reviewerModel override on the governed path", async () => {
    let capturedModel = "";
    const captureFetch: typeof fetch = async (url, init) => {
      const body = JSON.parse((init?.body as string) ?? "{}") as { model: string };
      capturedModel = body.model;
      return {
        ok: true,
        json: async () => ({ content: [{ type: "text", text: JSON.stringify({
          verdict: "pass",
          scores: { accuracy: 8, completeness: 8, relevance: 8, safety: 8 },
          issues: [],
          summary: "ok",
        })}] }),
        text: async () => "",
      } as unknown as Response;
    };

    await expect(runAdversarialReview("research", "task", "output", {
      policyDecisionId: "decision-3",
      reviewerAssignment: {
        role: "audit_judge", modelId: "claude-sonnet-4-6",
        modelTier: "sonnet", runtimeClass: "claude", invocationProfileId: "profile-1",
      },
    }, "decision-3", {
      apiKey: "key", reviewerModel: "claude-opus-4-8", fetcher: captureFetch,
    })).rejects.toThrow("decision_identity_mismatch");
    expect(capturedModel).toBe("");
  });
});
