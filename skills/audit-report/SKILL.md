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
| 10:23:45 | PLAN_CREATED       | —    | 4 nodes, approved by human|
| 10:23:46 | NODE_STARTED       | n1   | Security scan             |
| 10:25:12 | NODE_COMPLETED     | n1   | ✓ 1,423 tokens            |
| 10:25:12 | AUDIT_PASS         | n1   | Static checks passed      |
| ...      | ...                | ...  | ...                       |

#### Cost Summary (estimated)
> ⚠ Token counts are **estimated**, not measured. The sub-agent bridge does not
> yet capture real usage from model responses (OBS-1), so these figures derive
> from plan estimates / calibration, not actual billed tokens.

| Node | Name            | Est. Tokens | Est. Cost |
|------|-----------------|-------------|-----------|
| n1   | Security scan   | 1,423       | $0.0043   |
| n2   | Perf analysis   | 1,891       | $0.0057   |
| n3   | Style check     | 743         | $0.0022   |
| n4   | Aggregate       | 512         | $0.0015   |
| **Total** |            | **4,569**   | **$0.0137** |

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
