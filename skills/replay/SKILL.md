---
description: >
  Replay and inspect a previous Aegis execution from the audit log.
  Invoke with:
    /aegis:replay                    — replay the most recent execution
    /aegis:replay <execution_id>     — replay a specific execution
    /aegis:replay diff <id1> <id2>   — compare two executions
  Shows the full step-by-step reconstruction of what happened.
---

# Aegis Replay Engine

Read `.aegis/audit-log.jsonl` and reconstruct the execution.

## Replay mode (single execution)

Walk through events chronologically and print each one as it happened:

```
◀ Replaying execution exec_abc123
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
[10:23:45] PLAN_CREATED
  Goal: refactor the auth module to use JWT
  Risk: L3 · Nodes: n1, n2, n3, n4
  Approved by: human

[10:23:46] ▶ NODE_STARTED — n1: Security scan
  Agent: claude-sonnet-4-6
  Tools: Read, WebSearch

[10:25:12] ✓ NODE_COMPLETED — n1: Security scan
  Tokens: 1,423 · Duration: 86s
  Output preview: "Found 3 potential issues in auth.ts:
  1. JWT secret stored in env var without..."

[10:25:12] ✓ AUDIT_PASS — n1
  Checks: non-empty ✓, length ✓, no-errors ✓

... (continue for all events)

[10:31:12] ✅ EXECUTION_COMPLETED
  Total tokens: 4,569 · Duration: 447s · Est. cost: $0.0137
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Replay complete. 12 events reconstructed.
```

## Diff mode (two executions)

When called with `diff <id1> <id2>`, show a structured comparison:

```
◀ Comparing exec_abc123 vs exec_def456
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Attribute         exec_abc123        exec_def456
─────────────     ──────────────     ──────────────
Goal              same               same
Risk Level        L3                 L3
Nodes             4                  5 (+1)
Total Tokens      4,569              6,201 (+35%)
Duration          447s               523s (+17%)
Status            COMPLETED          COMPLETED
Audit Failures    0                  1 (n3: style)

Node differences:
  + n5 (new in exec_def456): Dependency audit
  n3 (Style check): tokens 743 → 891 (+20%)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```

## Error handling

- If no `.aegis/audit-log.jsonl` exists: print "No audit log found. Run
  /aegis:orchestrate first."
- If the execution_id is not found: list available IDs from the log.
- If the log is empty: print "Audit log is empty."
