---
description: >
  Replay and inspect a previous Aegis execution from the audit log.
  Invoke with:
    /aegis:replay                    — replay the most recent execution
    /aegis:replay <execution_id>     — replay a specific execution
    /aegis:replay diff <id1> <id2>   — compare two executions
  Shows a step-by-step reconstruction of what the audit log records.
---

# Aegis Replay Engine

Read `.aegis/audit-log.jsonl` and reconstruct the execution from what it
records. Print only values present in the events; never fill a field from
what a model said it did.

**What the log does and does not record.**

- Aegis records at most four capability flags per task (`POLICY_DECISION`
  `nodes[<id>].allowFileWrite/allowShell/allowNetwork/allowGitOps`). Print them
  as they are (`file write no, shell no, network no, git no`), or "permissions
  not recorded" when absent. These are policy flags, not the effective tool
  set (file read is not among them).
- **The raw `tool_activity` field is unreconciled.** Treat an invocation as
  recorded only if the same log also has, for that execution and node and the
  current attempt (after the node's previous terminal event): exactly one
  `INVOCATION_COVERAGE_ESTABLISHED` before the admissions; exactly one
  `INVOCATION_ADMITTED` (`role: "task_executor"`) per ledger id and no admitted
  id missing from the ledger; exactly one matching `INVOCATION_SETTLED` after
  it, with the same `run_id` and `role`, written by the worker harness
  adapter for a process that ran; and one `invocation_provenance` entry per
  recorded id that names this execution, node, run and role. Ledger ids must be unique and share one envelope.
  Otherwise print `Tool use: not established (<reason>)`, never the calls and
  never zero calls. The dashboard's Tool use row applies these checks and
  more (log-wide uniqueness, settlement order, one run, the record's own
  call contract); prefer it when it is available.
- Tool use: read `tool_activity` on the node's `NODE_COMPLETED` or
  `NODE_FAILED` (`contract: "aegis.tool-activity.v1"`). It is the worker CLI's
  own stream-json transcript observed by the harness adapter — not an OS
  trace. Per invocation:
  - `status: "recorded"`: print `Tool use (CLI transcript): ` and each
    `calls[].tool` with `returned`, `returned an error` or `no result recorded`;
    mark a call whose tool is in `envelope.disallowed_tools` as "explicitly
    denied", and one in neither list as "not on the allow-list" (the CLI may
    permit some tools without listing them). `input_sha256` is an unsalted
    digest only — never describe what a tool did, its arguments or its output.
  - `status: "unavailable"`: print `Tool use: transcript not available
    (<reason>) — not zero calls`.
  - No `tool_activity`: print `Tool use: not recorded`. This is every review,
    plan and spec model call, every run recorded before the ledger, a
    scheduler-emitted `NODE_TIMEOUT`, and a worker that failed before its
    call was admitted.
  Never print a command or test result as having run because a call is listed.
- `output_preview` is the worker's own report. Label it as such: any command,
  test or file change it describes is a claim, not execution evidence. The
  same holds for a review model's `reason` and `issues`: the review model runs
  without tools, so its words are its judgment, not an observation.
- `remediation_action` / `remediation_reason` are a recorded recommendation;
  no applied fix is recorded. Quote a note such as "Auto-fixed …" as the
  recorded note, never as a fix that happened.
- Static checks (`checks_passed`) are text patterns over the returned
  response: `has_result` means the response contains pass/fail wording, not
  that tests ran; `mentions_file` means it contains a file-extension pattern
  such as `.ts` or `.js`.
- For a planVersion 3 implement node, `NODE_COMPLETED.artifact_capture` lists
  the declared files Aegis captured at completion (path, sha256, bytes). That
  is the files' state at completion — no before-state is recorded, so it does
  not show that the worker or any tool changed them — and it says nothing
  about undeclared files or commands.
- Plan approval comes only from a `SCHEDULE_DECISION` with
  `gate: "plan_approval"` and `outcome: "approved"` or `"rejected"`, bound to
  the pending request (same `plan_hash` and `decision_id`).
  `PLAN_CREATED.approved_by` is a legacy marker (the current runtime writes
  `"auto"`; older logs may hold another value) and, whatever its value, is
  never an approval. For who decided, use `attribution.decided_by`
  (`actor_kind: "unknown"` → approver identity not established,
  `"human_asserted"` → self-asserted, not verified, `"automation"` → an
  automated action).

## Replay mode (single execution)

Walk through events chronologically and print each one as it happened:

```
◀ Replaying execution exec_abc123
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
[10:23:45] PLAN_CREATED
  Goal: refactor the auth module to use JWT
  Risk: L3 · Nodes: n1, n2, n3, n4

[10:23:45] SCHEDULE_DECISION — plan approval requested
[10:23:46] SCHEDULE_DECISION — plan approval recorded via dashboard
  Approver: identity not established

[10:23:46] ▶ NODE_STARTED — n1: Security scan
  Agent: claude-sonnet-4-6
  Permitted: file write no, shell no, network no, git no (POLICY_DECISION)

[10:25:12] ✓ NODE_COMPLETED — n1: Security scan
  Tokens: 1,423 · Duration: 86s
  Tool use (CLI transcript, not an OS trace): Read returned, Read returned
  Worker's report (claim, not execution evidence):
    "Found 3 potential issues in auth.ts:
     1. JWT secret stored in env var without..."

[10:25:12] ✓ AUDIT_PASS — n1 (static: text checks on the response)
  non_empty ✓, min_length ✓, no_errors ✓

... (continue for all events)

[10:31:12] ✅ EXECUTION_COMPLETED
  Total tokens: 4,569 · Duration: 447s · Est. cost: $0.0137
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Replay complete. 12 events reconstructed.
```

### Parallel execution groups

After the timeline, print the reconstructed execution "waves" from the
snapshot's `parallelGroups` / `parallelSummary`. Each wave is a set of nodes
whose `[startedAt, completedAt]` windows overlapped — singletons ran
sequentially, multi-node waves ran in parallel:

```
Execution waves (parallelism reconstruction)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Wave 1: [n1]      sequential   ▓▓________
Wave 2: [n2, n3]  parallel     __▓▓▓▓▓▓__
Wave 3: [n4]      sequential   ________▓▓
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Wave 1: [n1] sequential | Wave 2: [n2,n3] parallel | Wave 3: [n4] sequential
```

The one-line form is exactly the snapshot's `parallelSummary`. Two nodes share
a wave when their execution intervals overlap; touching boundaries (one starts
exactly when another ends) count as sequential.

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
  `aegis run --goal "..."` first."
- If the execution_id is not found: list available IDs from the log.
- If the log is empty: print "Audit log is empty."
