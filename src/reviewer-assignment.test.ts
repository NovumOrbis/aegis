import { describe, expect, it } from "vitest";
import {
  bindReviewerAssignment,
  isReviewerAssignment,
  validateReviewerAuthority,
} from "./reviewer-assignment.js";

const identity = {
  modelId: "claude-sonnet-4-6",
  modelTier: "sonnet" as const,
  runtimeClass: "claude" as const,
  invocationProfileId: "aegis:invocation-profile:default@v1",
};

describe("P4-A governed reviewer authority carrier", () => {
  it("T-A-01 binds a distinct task_reviewer role", () => {
    const assignment = bindReviewerAssignment("task_reviewer", identity);
    expect(assignment).toEqual({ role: "task_reviewer", ...identity });
  });

  it("T-A-02 binds a distinct audit_judge role", () => {
    const assignment = bindReviewerAssignment("audit_judge", identity);
    expect(assignment).toEqual({ role: "audit_judge", ...identity });
  });

  it("T-A-04 keeps reviewer roles distinct even when the model is identical", () => {
    const reviewer = bindReviewerAssignment("task_reviewer", identity);
    const judge = bindReviewerAssignment("audit_judge", identity);
    expect(reviewer.role).not.toBe(judge.role);
    expect(reviewer.modelId).toBe(judge.modelId);
  });

  it("T-A-05 accepts the same model id for distinct roles", () => {
    expect(isReviewerAssignment(bindReviewerAssignment("task_reviewer", identity))).toBe(true);
    expect(isReviewerAssignment(bindReviewerAssignment("audit_judge", identity))).toBe(true);
  });

  it("classifies malformed carriers with the frozen deny code", () => {
    const result = validateReviewerAuthority(
      { policyDecisionId: "decision-1", reviewerAssignment: { ...identity, role: "writer" } },
      "decision-1",
    );
    expect(result).toEqual({
      ok: false,
      code: "reviewer_assignment_malformed",
      reason: "governed reviewer assignment is absent or malformed",
    });
  });
});
