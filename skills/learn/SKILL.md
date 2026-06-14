---
description: >
  Show Aegis pattern store insights, strategy suggestions, and cost calibrations
  learned from previous executions. Invoke with:
    /aegis:learn                    — show overall learning summary
    /aegis:learn <goal keywords>    — show patterns relevant to a task
    /aegis:learn calibrate          — show cost calibration factors
  Examples:
    /aegis:learn
    /aegis:learn auth refactor
    /aegis:learn calibrate
---

# Aegis Learn — v1.0.0

Read `.aegis/patterns.jsonl` and surface actionable insights from past
executions.

---

## Mode: overview (no arguments)

Print a dashboard:

```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  Aegis Pattern Store
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Success patterns: 12  (avg quality: 83/100)
Failure patterns:  4  (4 unique fingerprints)

Top success patterns (by quality score):
  1. [fp_a1b2c3d4] auth JWT refactor          L2  — 92/100  Gold    12,420 tok
  2. [fp_e5f6g7h8] PR security/perf review    L2  — 88/100  Gold     9,840 tok
  3. [fp_i9j0k1l2] deploy staging service     L3  — 75/100  Silver  18,200 tok

Known failure types:
  ⚠ timeout (3 occurrences)      — implement nodes on large codebases
     Mitigation: increase estimated_tokens; add research node first
  ⚠ llm_judge (1 occurrence)     — review node output too short
     Mitigation: add explicit output length requirement to node description

Cost calibrations (estimate → actual multiplier):
  research   ×1.12   (8 samples)
  implement  ×1.41   (15 samples)
  review     ×0.93   (11 samples)
  test       ×1.05   (7 samples)
  deliver    ×0.88   (4 samples)

Approval threshold adaptations:
  auth JWT refactor (L3→L2 after 5 consecutive passes)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```

---

## Mode: goal query (`/aegis:learn <keywords>`)

Show the top 3 most similar patterns for the given goal:

```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  Patterns matching: "auth refactor"
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Match 1 — similarity: 0.91
  Execution: exec_abc123  ·  2026-06-10
  Goal:      refactor auth module to use JWT tokens
  Risk:      L2  →  adapted L2 (5 passes, threshold met)
  DAG:       3 nodes  [research → implement → test]
  Score:     92/100 Gold  ·  4,800 tok  ·  120s

  Suggested DAG structure:
    n1: research  (1,200 tok)  — no deps
    n2: implement (3,100 tok)  — depends: n1
    n3: test      (  900 tok)  — depends: n2

⚠ Risk warnings:
  Failure ×2: implement timed out on large auth files
  → Mitigation: break auth.ts into sub-tasks; add explicit file scope
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```

---

## Mode: calibrate (`/aegis:learn calibrate`)

Show detailed cost calibration table:

```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  Cost Calibration Report
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Node Type   Samples  Avg Estimated  Avg Actual  Factor  Trend
──────────  ───────  ─────────────  ──────────  ──────  ─────
research        8       1,200         1,344      ×1.12   ↑ slight over
implement      15       3,000         4,230      ×1.41   ↑ consistent over
review         11       1,500         1,395      ×0.93   ↓ slight under
test            7         800           840      ×1.05   → stable
deliver         4         500           440      ×0.88   ↓ slight under

Recommendation: apply calibration factors when estimating new plans.
Use /aegis:orchestrate — calibration is applied automatically.
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```

---

## Error handling

- No `.aegis/patterns.jsonl`: print "No patterns yet. Run
  `/aegis:orchestrate` to start learning from executions."
- Empty file: print "Pattern store is empty."
- Unknown argument: show usage examples above.
