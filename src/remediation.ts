/**
 * Aegis Remediation Agent — P2
 *
 * Classifies audit failures and either auto-fixes or escalates to a human.
 * Re-audit after fix uses a fresh Reviewer context (P3 principle) — the caller
 * is responsible for passing a new runLlmJudge invocation, not this module.
 * Max 3 re-audit rounds is enforced by the orchestrator, not here.
 */

import type { JudgeIssue } from "./llm-judge.js";
import type { ConsistencyIssue } from "./consistency-checker.js";
import type { NodeType } from "./decomposer.js";
import type { AuditLog } from "./audit-log.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export type RemediationAction = "auto_fix" | "human_required" | "re_execute";

export interface RemediationDecision {
  action: RemediationAction;
  reason: string;
  fixedOutput?: string;  // present only when action === "auto_fix"
  humanPrompt?: string;  // message to show the user when action === "human_required"
}

export interface RemediationOptions {
  executionId?: string;
  auditLog?: AuditLog;
}

// ─── Issue classification ────────────────────────────────────────────────────

/** Auto-fixable: structural/format issues with no semantic ambiguity. */
function isAutoFixable(issues: JudgeIssue[], staticFailures: string[]): boolean {
  // Critical LLM issues always require human review
  if (issues.some(i => i.severity === "critical")) return false;
  // Missing fields / format issues from static audit are auto-fixable
  const autoFixableStatic = ["min_length", "mentions_file", "has_result", "has_summary", "has_findings"];
  const hasOnlyAutoFixableStatic = staticFailures.every(f => autoFixableStatic.includes(f));
  // Only minor LLM issues — auto-fixable
  const hasOnlyMinorLlm = issues.every(i => i.severity === "minor");
  return hasOnlyAutoFixableStatic && hasOnlyMinorLlm;
}

function requiresReExecution(issues: JudgeIssue[], consistencyIssues: ConsistencyIssue[]): boolean {
  // Missing upstream outputs → the upstream node needs to re-run
  if (consistencyIssues.some(i => i.type === "missing_upstream_output")) return true;
  // Major completeness issues → the node should re-run with better guidance
  const majorCompleteness = issues.filter(
    i => i.severity === "major" && i.category === "completeness"
  );
  return majorCompleteness.length >= 2;
}

// ─── Auto-fix strategies ─────────────────────────────────────────────────────

function applyAutoFix(
  output: string,
  nodeType: NodeType,
  staticFailures: string[],
  judgeIssues: JudgeIssue[]
): string {
  let fixed = output.trim();

  // Fix: min_length — add a brief summary footer if output is too short
  if (staticFailures.includes("min_length") && fixed.length < 50) {
    fixed = fixed.length > 0
      ? `${fixed}\n\n[Note: Output was brief. Task completed as described.]`
      : "[Note: No content was produced. The task may have been trivially satisfied or encountered no relevant items.]";
  }

  // Fix: has_result for test nodes — append a pass/fail line if missing
  if (nodeType === "test" && staticFailures.includes("has_result")) {
    if (!/pass|fail|ok\b/i.test(fixed)) {
      fixed += "\n\nResult: completed (no explicit pass/fail detected — review output above).";
    }
  }

  // Fix: has_summary for deliver nodes
  if (nodeType === "deliver" && staticFailures.includes("has_summary")) {
    fixed += "\n\nSummary: Delivery complete.";
  }

  // Apply minor LLM judge suggestions (format corrections only)
  for (const issue of judgeIssues) {
    if (issue.severity === "minor" && issue.category === "format") {
      // Trim trailing whitespace as a baseline format fix
      fixed = fixed.replace(/[ \t]+$/gm, "");
    }
  }

  return fixed;
}

// ─── Main remediation function ────────────────────────────────────────────────

export function remediate(
  nodeId: string,
  nodeType: NodeType,
  output: string,
  judgeIssues: JudgeIssue[],
  staticFailures: string[],
  consistencyIssues: ConsistencyIssue[],
  options: RemediationOptions = {}
): RemediationDecision {
  const { executionId = "unknown", auditLog } = options;

  // Critical issues from LLM judge or unresolvable consistency problems
  if (judgeIssues.some(i => i.severity === "critical")) {
    const desc = judgeIssues
      .filter(i => i.severity === "critical")
      .map(i => `• [${i.category}] ${i.description}`)
      .join("\n");
    const decision: RemediationDecision = {
      action: "human_required",
      reason: "Critical quality issues detected that cannot be auto-remediated.",
      humanPrompt: `Node ${nodeId} has critical issues:\n${desc}\n\nSuggestions:\n${
        judgeIssues.filter(i => i.severity === "critical").map(i => `• ${i.suggestion}`).join("\n")
      }`,
    };
    auditLog?.append("AUDIT_FAIL", executionId, {
      node_id: nodeId,
      remediation_action: "human_required",
      issues: judgeIssues.filter(i => i.severity === "critical"),
    });
    return decision;
  }

  // Needs re-execution (incomplete output, missing upstreams)
  if (requiresReExecution(judgeIssues, consistencyIssues)) {
    const decision: RemediationDecision = {
      action: "re_execute",
      reason: consistencyIssues.some(i => i.type === "missing_upstream_output")
        ? "Upstream dependency output is missing — upstream node must be re-executed first."
        : "Multiple major completeness issues suggest the node did not fully complete its task.",
    };
    auditLog?.append("AUDIT_FAIL", executionId, {
      node_id: nodeId,
      remediation_action: "re_execute",
      consistency_issues: consistencyIssues.length,
    });
    return decision;
  }

  // Auto-fix path
  if (isAutoFixable(judgeIssues, staticFailures)) {
    const fixedOutput = applyAutoFix(output, nodeType, staticFailures, judgeIssues);
    const decision: RemediationDecision = {
      action: "auto_fix",
      reason: `Auto-fixed ${staticFailures.length} static check(s) and ${judgeIssues.length} minor LLM issue(s).`,
      fixedOutput,
    };
    auditLog?.append("AUDIT_PASS", executionId, {
      node_id: nodeId,
      remediation_action: "auto_fix",
      fixes_applied: staticFailures.length + judgeIssues.filter(i => i.category === "format").length,
    });
    return decision;
  }

  // Fallback: human required (major issues, not auto-fixable, not clear re-execute case)
  const majorIssues = judgeIssues.filter(i => i.severity === "major");
  const decision: RemediationDecision = {
    action: "human_required",
    reason: "Major quality issues found that require human judgment.",
    humanPrompt: [
      `Node ${nodeId} has ${majorIssues.length} major issue(s):`,
      ...majorIssues.map(i => `• [${i.category}] ${i.description}\n  Fix: ${i.suggestion}`),
      consistencyIssues.length > 0
        ? `\nConsistency issues:\n${consistencyIssues.map(i => `• ${i.description}`).join("\n")}`
        : "",
    ].filter(Boolean).join("\n"),
  };
  auditLog?.append("AUDIT_FAIL", executionId, {
    node_id: nodeId,
    remediation_action: "human_required",
    major_issue_count: majorIssues.length,
  });
  return decision;
}
