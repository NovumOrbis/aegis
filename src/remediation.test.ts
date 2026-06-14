import { describe, it, expect } from "vitest";
import { remediate } from "./remediation.js";
import type { JudgeIssue } from "./llm-judge.js";
import type { ConsistencyIssue } from "./consistency-checker.js";

const NO_ISSUES: JudgeIssue[] = [];
const NO_CONSISTENCY: ConsistencyIssue[] = [];
const NO_STATIC: string[] = [];

function makeIssue(severity: "critical" | "major" | "minor", category = "completeness"): JudgeIssue {
  return { severity, category, description: `${severity} ${category} issue`, suggestion: "Fix it" };
}

function makeConsistency(type: ConsistencyIssue["type"]): ConsistencyIssue {
  return { type, nodeIds: ["n1", "n2"], description: `${type} issue` };
}

// ─── auto_fix ────────────────────────────────────────────────────────────────

describe("auto_fix path", () => {
  it("auto-fixes when only static minor_length failure", () => {
    const result = remediate("n1", "research", "short", NO_ISSUES, ["min_length"], NO_CONSISTENCY);
    expect(result.action).toBe("auto_fix");
    expect(result.fixedOutput).toBeDefined();
    expect(result.fixedOutput!.length).toBeGreaterThan(5);
  });

  it("auto-fixes test node missing has_result", () => {
    const output = "I ran the tests and they seemed fine based on my analysis of the code.";
    const result = remediate("n1", "test", output, NO_ISSUES, ["has_result"], NO_CONSISTENCY);
    expect(result.action).toBe("auto_fix");
    expect(result.fixedOutput).toMatch(/result/i);
  });

  it("auto-fixes deliver node missing has_summary", () => {
    const output = "I have completed all the tasks as requested above.";
    const result = remediate("n1", "deliver", output, NO_ISSUES, ["has_summary"], NO_CONSISTENCY);
    expect(result.action).toBe("auto_fix");
    expect(result.fixedOutput).toMatch(/summary/i);
  });

  it("auto-fixes minor format LLM issues", () => {
    const output = "Research complete: JWT is stateless and scalable.";
    const issues = [makeIssue("minor", "format")];
    const result = remediate("n1", "research", output, issues, NO_STATIC, NO_CONSISTENCY);
    expect(result.action).toBe("auto_fix");
  });

  it("includes a reason string", () => {
    const result = remediate("n1", "research", "text", NO_ISSUES, ["min_length"], NO_CONSISTENCY);
    expect(result.reason.length).toBeGreaterThan(0);
  });
});

// ─── human_required ──────────────────────────────────────────────────────────

describe("human_required path", () => {
  it("requires human when any issue is critical", () => {
    const result = remediate("n1", "research", "output", [makeIssue("critical")], NO_STATIC, NO_CONSISTENCY);
    expect(result.action).toBe("human_required");
  });

  it("includes a humanPrompt for critical issues", () => {
    const result = remediate("n1", "research", "output", [makeIssue("critical")], NO_STATIC, NO_CONSISTENCY);
    expect(result.humanPrompt).toBeDefined();
    expect(result.humanPrompt!.length).toBeGreaterThan(0);
  });

  it("requires human for major issues (not auto-fixable, not enough for re-execute)", () => {
    const result = remediate("n1", "implement", "output", [makeIssue("major", "correctness")], NO_STATIC, NO_CONSISTENCY);
    expect(result.action).toBe("human_required");
  });

  it("requires human when critical + static failures mixed", () => {
    const result = remediate("n1", "research", "short", [makeIssue("critical")], ["min_length"], NO_CONSISTENCY);
    expect(result.action).toBe("human_required");
  });
});

// ─── re_execute ───────────────────────────────────────────────────────────────

describe("re_execute path", () => {
  it("re-executes when upstream output is missing", () => {
    const consistency = [makeConsistency("missing_upstream_output")];
    const result = remediate("n1", "implement", "output", NO_ISSUES, NO_STATIC, consistency);
    expect(result.action).toBe("re_execute");
  });

  it("re-executes when 2+ major completeness issues", () => {
    const issues = [makeIssue("major", "completeness"), makeIssue("major", "completeness")];
    const result = remediate("n1", "research", "output", issues, NO_STATIC, NO_CONSISTENCY);
    expect(result.action).toBe("re_execute");
  });

  it("does NOT re-execute for single major completeness issue", () => {
    const issues = [makeIssue("major", "completeness")];
    const result = remediate("n1", "research", "output", issues, NO_STATIC, NO_CONSISTENCY);
    expect(result.action).toBe("human_required");
  });
});

// ─── Priority order ───────────────────────────────────────────────────────────

describe("priority ordering", () => {
  it("critical beats re_execute trigger", () => {
    const consistency = [makeConsistency("missing_upstream_output")];
    const result = remediate("n1", "implement", "output", [makeIssue("critical")], NO_STATIC, consistency);
    // Critical should be caught first → human_required
    expect(result.action).toBe("human_required");
  });
});

// ─── Audit log integration ────────────────────────────────────────────────────

describe("audit log integration", () => {
  it("calls auditLog.append on auto_fix", () => {
    const events: string[] = [];
    const mockLog = { append: (e: string) => { events.push(e); return {}; } };
    remediate("n1", "research", "text", NO_ISSUES, ["min_length"], NO_CONSISTENCY, {
      auditLog: mockLog as unknown as import("./audit-log.js").AuditLog,
      executionId: "exec_test",
    });
    expect(events.some(e => e === "AUDIT_PASS" || e === "AUDIT_FAIL")).toBe(true);
  });

  it("calls auditLog.append on human_required", () => {
    const events: string[] = [];
    const mockLog = { append: (e: string) => { events.push(e); return {}; } };
    remediate("n1", "research", "output", [makeIssue("critical")], NO_STATIC, NO_CONSISTENCY, {
      auditLog: mockLog as unknown as import("./audit-log.js").AuditLog,
      executionId: "exec_test",
    });
    expect(events).toContain("AUDIT_FAIL");
  });
});
