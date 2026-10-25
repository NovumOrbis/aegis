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
| 10:25:12 | AUDIT_PASS         | n1   | Static text checks passed on the response |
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

Tool actions: Aegis records at most four capability flags per task
(`POLICY_DECISION` `nodes[<id>].allowFileWrite/allowShell/allowNetwork/allowGitOps`),
which say what a task was permitted, never what it used (they are policy
flags, not the effective tool set). For worker tasks, `NODE_COMPLETED` /
`NODE_FAILED` may carry `tool_activity` (`aegis.tool-activity.v1`): the tool
calls the worker CLI reports in its own transcript (tool name, input digest,
returned, error or no result) and the exact envelope it was given — not an OS trace, and
with no tool output. The raw field is unreconciled: report an invocation as
recorded only when the log also has, for that execution, node and attempt,
one coverage anchor before the admissions, exactly one `task_executor`
admission per ledger id (and no admitted id missing from the ledger),
exactly one matching settlement after it with the same `run_id` and `role`,
written by the worker harness adapter for a process that ran, and one
provenance entry per recorded id that names this execution, node, run and
role. Otherwise report "tool use not
established (reason)". The dashboard's Tool use row applies these checks and
more (log-wide uniqueness, settlement order, one run, the record's own call
contract); prefer it when it is available.
Report recorded calls as "the CLI transcript lists …",
flag calls in `envelope.disallowed_tools` as explicitly denied and calls in
neither list as not on the allow-list, report `unavailable` as "transcript not
available (reason)" and never as zero calls, and report an absent field as
"tool use not recorded" (always so for review, plan and spec models). Never
report a command,
test run or file change as having happened because a worker's
`output_preview` or a reviewer's finding says so; quote it as that model's
claim. Static checks (`checks_passed`) are text patterns over the response
(`has_result`: pass/fail wording present, not tests run; `mentions_file`: a
file-extension pattern such as `.ts` present). For planVersion 3 implement
nodes, `NODE_COMPLETED.artifact_capture` records the declared files' state at
completion (path, sha256, bytes); no before-state is recorded, so it does not
show that the worker or any tool changed them. When asked what a task did,
show the recorded tool calls (or "tool use not recorded") and the claim
separately.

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
For any AUDIT_FAIL events, list them under "Issues Found" with the reason,
quoted as the recording layer's words (a review model's reason or issues are
its judgment, not an observation). Show `remediation_action` /
`remediation_reason` as a recorded recommendation: no applied fix is recorded,
so never report a note such as "Auto-fixed …" as a fix that happened.
If the execution was ABORTED, show the recorded `reason` and, if present, the
node it names. Do not attribute words or an action to a person unless the
event records them.

## Quality badge

Call `scoreExecution(executionId, log)` and render the badge on the first line
of every report (as shown in the format above). Badge icons:
- 🏆 Platinum (≥90) — all audits pass, zero human interventions
- 🥇 Gold (≥75)     — mostly passing, at most one recorded auto-fix recommendation (no applied fix is recorded)
- 🥈 Silver (≥60)   — mixed results, some remediations, no human blocks
- 🥉 Bronze (<60)   — significant failures or human-required interventions

The badge line format is: `**Quality**: <icon> <badge> — <score>/100`
