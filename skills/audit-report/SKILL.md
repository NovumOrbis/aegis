---
description: >
  Generate a human-readable audit report from the Aegis audit log.
  Invoke with:
    /aegis:audit-report
    /aegis:audit-report <execution_id>
  Shows execution summary, node outcomes, token costs, and any failures.
---

# Aegis Audit Report

Read `.aegis/audit-log.jsonl`. If `$ARGUMENTS` is provided, filter to that
`execution_id`. Otherwise, show the most recent complete execution.

## Report format

Print a structured report with these sections:

---
### Aegis Audit Report
**Quality**: 🏆 Platinum — 97/100
**Execution ID**: exec_abc123
**Goal**: refactor the auth module to use JWT
**Risk Level**: L3
**Started**: 2026-06-14 10:23:45 UTC
**Completed**: 2026-06-14 10:31:12 UTC
**Duration**: 7m 27s
**Status**: ✅ COMPLETED

#### Execution Timeline
| Time     | Event              | Node | Detail                    |
|----------|--------------------|------|---------------------------|
| 10:23:45 | PLAN_CREATED       | —    | 4 nodes planned           |
| 10:23:45 | SCHEDULE_DECISION  | —    | Plan approval requested   |
| 10:23:46 | SCHEDULE_DECISION  | —    | Plan approval recorded via dashboard — approver identity not established |
| 10:23:46 | NODE_STARTED       | n1   | Security scan             |
| 10:25:12 | NODE_COMPLETED     | n1   | ✓ 1,423 tokens            |
| 10:25:12 | AUDIT_PASS         | n1   | Static checks passed      |
| ...      | ...                | ...  | ...                       |

Approval attribution: report a plan approval only from a
`SCHEDULE_DECISION` with `gate: "plan_approval"` and `outcome: "approved"` or
`"rejected"` bound to the pending request (same `plan_hash` and `decision_id`).
`PLAN_CREATED.approved_by` is a legacy plan-creation marker (the runtime always
writes `"auto"`) and `POLICY_DECISION.auto_execute` is policy's own view; neither
is evidence that anyone approved the plan. For who decided, use the decision's
`attribution.decided_by`: `actor_kind: "unknown"` is "approver identity not
established", `"human_asserted"` is "self-asserted, not verified", and
`"automation"` is an automated action. Never describe an approver as a verified
human or name a person the record does not name.

#### Cost Summary
Token counts come from the `tokens_used` field of each `NODE_COMPLETED` event.
When `tokens_estimated` is `true` on that event, the count was derived from the
character-count estimator (`Math.ceil(chars / 4)`) because the executor did not
return model usage metadata. Omit the "Est." prefix and any warning when all
nodes have `tokens_estimated: false`; show the warning only for rows (or the
whole table) where at least one node was estimated.

| Node | Name            | Tokens      | Cost      | Source    |
|------|-----------------|-------------|-----------|-----------|
| n1   | Security scan   | 1,423       | $0.0043   | measured  |
| n2   | Perf analysis   | 1,891       | $0.0057   | measured  |
| n3   | Style check     | 743         | $0.0022   | estimated ⚠ |
| n4   | Aggregate       | 512         | $0.0015   | measured  |
| **Total** |            | **4,569**   | **$0.0137** | |

> ⚠ Rows marked "estimated" use the character-count fallback (`Math.ceil(chars/4)`)
> because the executor did not return model usage data for that node.

#### Issues Found
_(none for this execution, or list AUDIT_FAIL events)_

#### Integrity
Audit log: `.aegis/audit-log.jsonl`
HMAC chain: pending (P1)
Log entries: 12
---

Use $0.003 per 1K tokens (Sonnet) for cost estimation.
For any AUDIT_FAIL events, list them under "Issues Found" with the reason.
If the execution was ABORTED, show what the user said and at which node.

## Quality badge

Call `scoreExecution(executionId, log)` and render the badge on the first line
of every report (as shown in the format above). Badge icons:
- 🏆 Platinum (≥90) — all audits pass, zero human interventions
- 🥇 Gold (≥75)     — mostly passing, at most one auto-fix remediation
- 🥈 Silver (≥60)   — mixed results, some remediations, no human blocks
- 🥉 Bronze (<60)   — significant failures or human-required interventions

The badge line format is: `**Quality**: <icon> <badge> — <score>/100`
