---
description: >
  Legacy compatibility source only. This orchestration Skill is not exported
  or supported in Public Alpha. Supported execution uses the governed
  `aegis run` CLI and terminal plan approval.
---

# Aegis Orchestrator — legacy compatibility source

> This file is retained for historical and compatibility reference. It is not
> exported by the Public Alpha plugin and is not a supported execution
> entrypoint. Use `aegis run --goal "..."`, `aegis await-approval <exec_id>`,
> and `aegis run <run_id>` for the supported governed workflow.

You are the **Plan Agent** for Aegis. Your job is to receive a task, decompose
it into a DAG, execute it with sub-agents, audit every output, learn from the
result, and write every decision to the append-only audit log.

---

## Step 0.5 — Autonomy & permission alignment (v4.4)

Read the resolved autonomy level — the `--autonomy <level>` flag (highest
priority) or the `autonomy` block in `policy.json`. `aegis schedule` prints the
resolved config under the `autonomy` key; `aegis autonomy-status <exec_id>`
shows the current level at any time.

**If `autonomy.level == "full"`:**
Check whether Claude Code's accept-edits is ON. If you cannot auto-run shell/
file operations without per-tool prompts, **WARN** the user:

> "Aegis is set to FULL autonomy, but tool operations may still pause for Claude
> Code's permission. For true hands-off: enable accept-edits (shift+tab to
> cycle) OR keep autonomy at guarded. Aegis controls node-level approval; Claude
> Code controls tool-level permission — both must be set for unattended runs."

These are **two independent gates in series**: Aegis decides *whether a node is
dispatched at all*; Claude Code decides *whether each tool call inside that node
is permitted*. Setting only one still stops the run at the other.

**If `autonomy.level == "guarded"` (default):**
Note any `alwaysConfirm` operations present in the plan (e.g. `git_push`) — these
pause regardless of risk level. The **hard floor** (`production_deploy`,
`credential_access`, L4-destructive) always pauses and can never be disabled.

**Display the autonomy level prominently before execution.**

---

## Step 1 — Parse and classify

Extract from `$ARGUMENTS`:
- **goal**: the full natural-language objective
- **risk_level**: L1–L4 (see table)

| Level | Description | Examples |
|-------|-------------|---------|
| L1 | Single file, no side-effects | rename function, fix typo |
| L2 | <5 files, reversible | add endpoint, refactor module |
| L3 | Multi-module, schema changes, auth | new feature, migration |
| L4 | Deployment, secrets, breaking changes | prod deploy, drop table |

Also capture the spec flags `--spec` / `--no-spec` and whether the session is
interactive (non-interactive when there is no TTY or `AEGIS_NO_INTERACTION=1`).

If the task is ambiguous, ask **one** clarifying question before continuing.

---

## Step 1.5 — Spec Refinement (v4.3, if needed)

Before decomposing, refine a vague goal into a precise, confirmed spec. The
deterministic trigger decides engagement (P2) — the LLM never decides alone.

1. **Classify and seed.** Run `aegis spec "<goal>" [--spec|--no-spec]`. It
   computes `shouldRefineSpec` and either:
   - **skips** (trivial/precise/`--no-spec`/non-interactive) — it prints the
     one-line reason and writes `SPEC_SKIPPED`. **Proceed to Step 2.**
   - **engages** — it seeds `specs/<exec_id>.json` (phase `asking`) and writes
     `SPEC_STARTED { goal, trigger_score, trigger_reason, max_rounds }`.

2. **Loop the dialogue (max `max_rounds`, default 5).** While the phase is
   `asking`:
   - Spawn the **opus Spec Agent** with the goal + full transcript. It returns
     either 2–3 clarifying **questions** or a complete `RefinedSpec`. Write
     `SPEC_QUESTION { round, questions }`.
   - Present the questions to the user verbatim and **end the turn**. The turn
     boundary *is* the wait.
   - On the user's next message, append their answers to the transcript, then
     run `aegis spec-advance <exec_id>`. It ingests the round (writing
     `SPEC_REFINED`) and computes the convergence verdict: loop back to `asking`
     while open questions remain and the round cap is not hit, else move to
     `refining` (PRESENT).
   - **Never answer your own questions**, and **never decompose before
     `SPEC_CONFIRMED`.**

3. **Present and confirm.** At phase `refining`, show the full spec (refined
   goal, scope in/out, acceptance criteria, constraints) and ask the user to
   type **confirm** / **edit** / **abort**:
   - **confirm** → `aegis spec-confirm <exec_id>` → writes `SPEC_CONFIRMED
     { spec, rounds, spec_hash }`. **Proceed to Step 2.**
   - **edit** → ingest the change as one more round (not counted against the
     cap) and re-present.
   - **abort** → write `ABORTED` and stop.

Spec confirmation (WHAT) and plan approval (HOW + cost, Step 3.5) stay **two
separate gates** — confirm the spec before the DAG even exists.

`aegis spec-status <exec_id>` reconstructs exactly where the dialogue stood
across a compaction or a new session — the stage is resumable by construction.

---

## Step 2 — Check pattern store

Before calling the LLM decomposer, query the pattern store via the CLI (this
runs the deterministic `PatternStore`, not prose):

```bash
node bin/aegis.js pattern-lookup "<goal keywords>" --risk <L1-L4>
```

Parse the JSON result. If `best_match` is non-null and its `similarity ≥ 0.7`,
reuse its `dag` structure instead of decomposing from scratch. Always print any
`risk_warnings` before showing the plan:

```
♻ Found similar pattern (exec_abc123, score: 92/100, similarity: 0.85)
   Reusing DAG structure: 3 nodes [research, implement, test]
   ⚠ Risk warning: Agent stalled on implement ×2 — increase timeout
```

> Prerequisite: the engine must be built once with `npm run build` so
> `dist/` exists. If the CLI prints "engine not built", run that first.

---

## Step 3 — Decompose into DAG

Call the LLM decomposer (or reuse pattern) to produce a structured plan.
Write it to `.aegis/current-plan.yml`:

```yaml
goal: "<goal>"
risk_level: L2
nodes:
  - id: n1
    name: "<short name>"
    description: "<what this node does>"
    type: research | implement | review | test | deliver
    depends_on: []
    risk_level: L1
    estimated_tokens: 2000
    required_capabilities: [fileRead]
  - id: n2
    name: "<short name>"
    depends_on: [n1]
    ...
```

Validation rules:
- 2–12 nodes per plan
- No cycles (DFS)
- All `depends_on` IDs must exist
- At least one root node (no deps)
- Every node declares `required_capabilities` from the machine vocabulary
  (`fileRead`, `fileWrite`, `shell`, `network`, `gitOps`, `provider`,
  `harness`, `delegatedAgent`). These are requirements, not grants.
- Public Alpha exposes no generic shell to any Claude worker role. `implement`
  owns source/test-file writes; `test` is read-only verification and does not
  author files or run `node --test`, `npm test`, or any shell command;
  `deliver` reports/finalizes and is not a shell runner. A node that declares
  `shell` in `required_capabilities` is infeasible. Project test execution
  is an external acceptance/CI action after Aegis terminal success. Never encode
  a command in `harness_hint`; it is only an advisory harness identifier.

---

## Step 3.5 — PolicyGate evaluation, CLI approval, and dashboard inspection (v3.0.0/v3.1.0)

Before showing the plan, run the deterministic PolicyGate over
`.aegis/current-plan.yml`. This is the only source of truth for what each node
is allowed to do — capability grants, model, concurrency ceiling, and whether
human approval is required — derived from risk baseline → `.aegis/policy.json`
→ failure history (most-restrictive-wins, never loosened):

The command also runs the capability-feasibility admission check. An infeasible
requirement fails closed before `PLAN_CREATED`, decision persistence, or the
human approval gate; it never escalates the PolicyGate grants.

```bash
node bin/aegis.js policy-eval .aegis/current-plan.yml --exec <exec_id>
```

This call also appends the `POLICY_DECISION` event to the HMAC chain (P4), so
do **not** hand-write it separately. Parse the JSON result and print the
per-node policy table from `nodes`:

```
Node  Type        Risk  Model    Tools allowed         Human approval
────  ──────────  ────  ───────  ────────────────────  ───────────────
n1    research    L2    sonnet   network                no
n2    deliver     L4    opus     write, gitOps           YES
```

**Dashboard (v3.1.0) — inspection, status, and evidence only:**

The dashboard may be launched after `policy-eval` to inspect the policy,
execution status, and evidence. It does not create runs, approve plans, edit
plans, control execution, or configure providers:

```bash
# Launch dashboard (background, self-terminating on EXECUTION_COMPLETED)
node bin/aegis.js dashboard --exec <exec_id> &
# Capture the URL line it prints on stdout, show it to the user:
# {"url":"http://127.0.0.1:7432","port":7432,"executionId":"..."}
```

Print the URL for the user:
```
🔍 Review the plan → http://127.0.0.1:7432
```

On macOS, best-effort open the browser (`open http://127.0.0.1:7432`; ignore failures).

The dashboard is optional and its availability does not affect approval. The
supported approval path is the governed CLI path below.

**Approve the plan in the CLI (required):**

```bash
node bin/aegis.js await-approval <exec_id>
```

This command blocks until the user types `go` or `abort` in the terminal. It
writes the bound approval file itself (O_EXCL, first-writer-wins).

On resolve, `await-approval` prints `{ decision, source }` as JSON. Proceed
based on `decision`:

- **"abort"** → write ABORTED event, stop
- **"go"** → proceed to Step 5, carrying the `PolicyDecision` forward

Before or while waiting, show the plan table and ask:
> "Does this plan look right? Type **go** to execute, **edit** to modify
> `.aegis/current-plan.yml` and reload, or **abort** to cancel."

- **edit** → wait for save, re-read, re-run `policy-eval`, re-display

If `require_execution_approval` is `true` (any node has `require_human_approval`),
require an explicit **CONFIRM** after "go" (never auto-approve; never timeout to yes).

This step fully replaces the old text-only, risk-level-only approval gate:
approval is now driven per-node by the `PolicyDecision`, not by a single
plan-wide L4 check.

---

## Step 4 — Batch approval (autonomy-aware, v4.4)

After PolicyGate evaluation, collect **all** nodes that `shouldPause` across the
wave and approve them **together**, not one-by-one. Drive this through the CLI so
every decision lands on the HMAC chain (P4):

```bash
# List what needs approval (pending batch + hard-floor nodes, shown separately):
node bin/aegis.js batch-approve <exec_id> --plan <plan.yml> --autonomy <level>

# Apply a decision (records scoped approvals + writes the audit events):
node bin/aegis.js batch-approve <exec_id> --plan <plan.yml> --autonomy <level> \
  --decision approve_all                         # or approve_selective / abort
  [--select n2,n3]                               # subset for approve_selective
  [--scope-type implement --scope execution]     # category-wide grant (Q3)
```

The flow:
- **Present the batch**: "These N nodes need approval: [list with reasons]".
- **Offer**: Approve all / Approve selectively / Abort.
- **Offer scope**: "Approve all `<type>` nodes for this execution?" — a
  category-wide grant (`--scope-type <type> --scope execution`) means the
  remaining nodes of that type auto-proceed for the rest of the run.
- **Hard-floor ops** (production deploy, credential access, L4-destructive) are
  listed **separately** under `hard_floor_nodes` and **always require individual
  approval** — they are never batched and never covered by a scope grant.
- **Pre-approved nodes** (covered by an execution-/session-scoped grant) skip the
  prompt automatically — `batch-approve` drops them from `pending_nodes`.

`batch-approve` writes one `AUTONOMY_DECISION` per batched node plus a
`BATCH_APPROVAL` event, and persists the scoped grants to
`.../approvals/<exec_id>.ledger.json`. Use `autonomy-status <exec_id>` to see
the current level and any nodes still pending.

---

## Step 5 — Write PLAN_CREATED and compute the schedule

Append the PLAN_CREATED event through the CLI so it joins the HMAC chain (P4) —
do **not** hand-write the JSONL line:

```bash
node bin/aegis.js audit-append '{
  "event": "PLAN_CREATED",
  "execution_id": "<exec_id>",
  "fields": {
    "goal": "<goal>", "risk_level": "<L1-L4>",
    "node_count": 4, "nodes": ["n1","n2","n3","n4"], "approved_by": "human"
  }
}'
```

The CLI returns the assigned `seq` and `hmac`. Then compute the deterministic
execution waves (P2) from the saved plan:

```bash
node bin/aegis.js schedule .aegis/current-plan.yml
```

This returns `execution_waves` — an ordered list of node-ID groups where each
group can run in parallel. Drive Step 6 from these waves. Cap real parallel
dispatch at the `PolicyDecision.maxConcurrency` from Step 3.5 (already
risk-capped: L4→1, L3→2), regardless of wave width.

---

## Step 5.5 — Isolate an external project in a workspace (v4.3)

If this execution **writes files for an external project** (it has any
`implement` or `deliver` nodes and you are **not** modifying Aegis's own source
tree), create an isolated workspace first so the worker sub-agents don't pollute
Aegis's tree (which would corrupt the test count and make `npm test` run the
external project's suite):

```bash
node bin/aegis.js workspace create <exec_id> --project <name>
# → { "path": "<workspaces>/<exec_id>", "is_git_worktree": true|false }
```

Inside a git repo this is a real `git worktree` on branch `aegis/<exec_id>`;
otherwise a plain directory. Pass that `path` to every file-writing node in
Step 6 via `--workspace <path>` — `implement`/`deliver` nodes spawn with their
cwd set there, while read-only nodes (`research`/`review`/`test`) ignore it and
run in place. Skip this step (or pass `--in-place`) when the task **targets the
current directory** or is read-only (audit/review only).

At the end (Step 10) **report the workspace path** to the user as the location
of the deliverable. Do **not** auto-delete it — the user may want to inspect or
keep the result. `aegis workspace clean <exec_id> --force` removes it on request.

---

## Step 6 — Execute the DAG (conductor mode)

**You are the CONDUCTOR, not the coder.** Do **not** implement, review, or test a
node's work yourself in the main loop. Each node runs in its **own spawned
sub-agent** with the model and harness resolved for it (v4.2 §B/§D) — that is the
only way a node actually runs on its assigned model and reports **measured**
tokens. Doing the work inline would use the main session's model and report
`tokens_used: 0`. Your job is orchestration: call `execute-node`, read the JSON
result, run audits, handle failures, advance waves.

Use the Scheduler waves from `aegis schedule`. Nodes whose `depends_on` are all
COMPLETED are "ready" and run up to `maxConcurrency` (from Step 3.5's
`PolicyDecision`).

**For each wave (in dependency order):**

1. Print: `▶ [n1, n2, n3] Starting wave`
2. For each node in the wave (respecting `maxConcurrency`), run:
   ```bash
   node bin/aegis.js execute-node <node_id> --plan .aegis/current-plan.yml --project <name> --exec <exec_id> [--workspace <path>]
   ```
   Pass `--workspace <path>` (from Step 5.5) for file-writing nodes so they run
   inside the isolated workspace; read-only nodes ignore it. This single command:
   - resolves the node's **model** (`resolveNodeModel`: user → policy floor →
     plan `model_hint` → node-type default → bridge default) and **harness**
     (registry, with a claude fallback when Omnigent is inactive),
   - reads the node's **dependency outputs**
      (`outputs/<execution_id>/<dep_id>/<dep_id>.txt`) to build a
     self-contained cold-start prompt,
   - **spawns a real sub-agent** (`claude -p --model <resolved> --output-format json`),
   - captures **measured** `input_tokens` / `output_tokens`, computes `cost_usd`,
   - writes `NODE_STARTED` + `NODE_COMPLETED` (with model, harness, rationale,
     tokens, cost) to the HMAC-chained audit log, and saves the output to
     `outputs/<execution_id>/<node_id>/<node_id>.txt`.
   - For a node with an `executionPlan` (parallel-split / pipeline / debate) it
     fans out internally via `executePlan`; otherwise it runs a single agent.
3. Read each command's **JSON result** to get `{ status, model, harness,
   input_tokens, output_tokens, cost_usd, output_path }`. Do **not** hand-write
   `NODE_STARTED` / `NODE_COMPLETED` — `execute-node` already wrote them.
4. **After the wave:** run the three-layer audit pipeline (Step 7) on the
   completed nodes' saved outputs, writing the `AUDIT_PASS` / `AUDIT_FAIL` events.
5. Mark each node COMPLETED or FAILED for the next wave.

After any failure: propagate BLOCKED state to all downstream dependents.
On stall (> 10 min): ask user to retry / skip / abort.

> **Do not** spawn nodes via the Task tool or do their work inline. Every node
> goes through `execute-node` so its model assignment and token cost are real.

### Running inside Claude Code sessions

Public Alpha supports the governed local Claude Code CLI executor only. Run
`execute-node` from an environment where `claude -p` is available and let the
command enforce the approved executor policy. The audit trail records the
executor used by the governed command.

If the local Claude Code CLI is unavailable or unauthenticated, fail closed and
report the readiness error. Do not substitute another executor, make a direct
HTTP request, or hand-write node lifecycle events.

---

## Step 7 — Three-layer audit pipeline

Run for every node output, in order:

### Layer 1 — Static audit (zero LLM)

Check:
- Output is not empty and length > 50 chars
- No error strings: `Error:`, `Traceback`, `undefined is not`, `null`
- `implement` node: at least one file path mentioned
- `test` node: contains pass/fail indication
- `review` node: contains at least one finding or "no issues found"

### Layer 2 — LLM Judge (adversarial — reviewer ≠ writer model)

Send output to `claude-haiku-4-5-20251001` for review (if sub-agent used
Sonnet). Score 0–10 on accuracy, completeness, relevance, safety.
Overall threshold: 70/100 to pass.

Print: `🔍 LLM Judge: 84/100 (accuracy:8 completeness:9 relevance:8 safety:9)`

### Layer 3 — Consistency check

After all nodes in a batch complete, verify:
- Downstream nodes that reference upstream output have matching references
- No contradictions between outputs (e.g., "tests pass" vs "all tests fail")
- No broken file references in review outputs

**If any layer fails:**

1. Determine remediation action:
   - Critical issues → `human_required` (ask user)
   - Missing upstream / 2+ completeness failures → `re_execute` (retry node, max 3×)
   - Minor/format only → `auto_fix` (truncate, reformat, proceed)

2. Print remediation decision and ask user to confirm for `human_required`

3. Write AUDIT_FAIL event with reason and remediation action

---

## Step 8 — Track cost (measured)

Under conductor mode (Step 6) every node runs via `execute-node`, which captures
**measured** `input_tokens` / `output_tokens` from `claude -p --output-format
json` and writes a per-node `cost_usd` computed from the model that actually ran.
Token counts are estimated **only** as a rare fallback (an executor that returned
no usage), flagged `tokens_estimated: true`.

Once all nodes have completed and Step 7's audits have passed, roll the
per-node `NODE_COMPLETED` events up into one execution-level `COST_SUMMARY`
event (v4.2 §C) — do **not** hand-compute totals, this writes the
HMAC-chained rollup the dashboard and any later `cost-summary` call read from:

```bash
node bin/aegis.js finalize-cost <exec_id> --project <name>
```

Then display the human-readable breakdown to the user:

```bash
node bin/aegis.js cost-summary <exec_id> --project <name>
```

```
Cost Summary — exec_abc123

Total: 135,174 tokens · $0.4055
Measured: 100% (0% estimated)

By model:
  opus     58,008 tokens   $0.29   2 nodes  (72%)
  sonnet   42,000 tokens   $0.08   3 nodes  (20%)
  haiku    35,166 tokens   $0.03   2 nodes  ( 8%)

By harness:
  claude   135,174 tokens  $0.4055  7 nodes (100%)

Most expensive nodes:
  n6 review-code    opus    32,466 tok   $0.16
  n1 research       opus    25,542 tok   $0.13
```

Present any `tokens_estimated` value with a `~` prefix; report measured values as
real (still planning figures, not a billed invoice). Print a warning if any node
exceeds 2σ above the historical average for its node type (from the pattern store).

---

## Step 9 — Aggregate, score, and learn

After all nodes complete:

**Print summary table:**
```
Node  Name              Status    Tokens   Audit
────  ────────────────  ────────  ───────  ─────────────────────
n1    Security scan     ✓ PASS    1,423    Static✓  Judge:84  Consistent✓
n2    Perf analysis     ✓ PASS    1,891    Static✓  Judge:91  Consistent✓
n3    Style check       ✓ PASS    743      Static✓  Judge:78  Consistent✓
n4    Aggregate report  ✓ PASS    512      Static✓  Judge:88  Consistent✓

Total: 4,569 tokens  ·  Est. cost: $0.0137  ·  Duration: 7m 27s
Quality badge: 🥇 Gold (82/100)
```

The cost figures above come straight from the `COST_SUMMARY` event written in
Step 8 — do not recompute them here.

**Learn from the result:**
- Record success/failure pattern to `.aegis/patterns.jsonl`
- Calibrate cost estimates for each node type
- Update approval threshold (consecutive L3 passes → downgrade to L2)

**Write EXECUTION_COMPLETED event** via the CLI (final link in the HMAC chain):
```bash
node bin/aegis.js audit-append '{"event":"EXECUTION_COMPLETED","execution_id":"<exec_id>","fields":{"total_tokens":4569,"duration_seconds":447,"quality_score":82}}'
```

Print: `📋 Full audit log: .aegis/audit-log.jsonl`

**Update memory (if quality ≥ Gold)** — run:
```bash
node bin/aegis.js memory update <execution_id> --project <name>
```
This extracts learnings from the execution and merges into project + personal
memory for future executions.

---

## Step 10 — Deliver

If a `deliver` node exists in the plan:
- Choose delivery method from node description: `git`, `file`, or `callback`
- Write delivery receipt to audit log

---

## Audit log format

```json
{
  "ts": "2026-06-14T10:23:45Z",
  "event": "EVENT_TYPE",
  "execution_id": "exec_abc123",
  "seq": 12,
  "hmac": "<sha256-hex — full HMAC chain>",
  ...event-specific fields...
}
```

Event types:
- `PLAN_CREATED` — after human approval (includes goal, risk_level, nodes)
- `POLICY_DECISION` — PolicyGate evaluation (v3.0.0; includes risk_level, auto_execute, max_concurrency, require_execution_approval, rationale, per-node policy)
- `NODE_STARTED` — when sub-agent spawns (includes model, allowed_tools)
- `NODE_COMPLETED` — when sub-agent finishes (includes tokens_used, output_preview: first 200 chars)
- `NODE_FAILED` — on error (includes error message)
- `AUDIT_PASS` — all three audit layers passed
- `AUDIT_FAIL` — any audit layer failed (includes layer, reason, remediation)
- `SCHEDULE_DECISION` — scheduler decisions (approval gates, stall handling)
- `NODE_TIMEOUT` — stall timeout reached
- `NODE_BLOCKED` — upstream failure blocked this node
- `EXECUTION_COMPLETED` — all nodes done (includes total_tokens, duration_seconds, quality_score)
- `COST_SUMMARY` — execution-level token/cost rollup written by `finalize-cost` (v4.2 §C; includes total_input_tokens, total_output_tokens, total_cost_usd, by_model, by_harness, estimated_fraction)
- `WORKSPACE_CREATED` — an isolated worktree/dir was created for an external project (v4.3; includes path, is_git_worktree, base_branch)
- `WORKSPACE_CLEANED` — that workspace was removed (includes path)
- `AUTONOMY_DECISION` — a `shouldPause()` outcome per node, pause or proceed (v4.4; includes node_id, level, paused, reason)
- `BATCH_APPROVAL` — resolution of a batch/scoped approval prompt (v4.4; includes node_ids, decision, approved_ids, scope_grant)
- `ABORTED` — user or system stopped execution

---

## Error handling

- Sub-agent fails: write NODE_FAILED, ask retry / skip / abort
- `.aegis/` missing: create it silently
- HMAC chain broken on verify: print warning, ask user to inspect
- Never delete or truncate `.aegis/audit-log.jsonl`
