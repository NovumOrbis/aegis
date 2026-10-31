# Aegis

> Spec-driven multi-agent orchestration for AI coding agents

> **Aegis `v4.0.0-preview.1` — Developer Preview / Restricted Research
> Preview.** Actively developed, restricted pre-alpha software for one operator
> evaluating it on their own machine with Node.js 20+ and the Claude Code CLI.
> Optional, experimental text-only Codex and DeepSeek workers are described in
> [`docs/harnesses.md`](docs/harnesses.md). It is not production-ready, not security-approved, and has no stable API or
> persisted format; Phase 0 is open. Nothing has been published yet: no public
> repository, tag, or packaged release exists. Status:
> [`docs/status.md`](docs/status.md) · Security model: [`SECURITY.md`](SECURITY.md)
> · Limitations: [`docs/known-limitations.md`](docs/known-limitations.md).

Aegis takes a goal, clarifies it through Socratic spec refinement,
decomposes the confirmed spec into a DAG of right-sized sub-agent tasks, and —
only after a human approves the plan — has the Claude Code CLI carry those
tasks out **in your target repository**, recording each orchestration step
(plans, decisions, model calls, task outcomes and reviews) in a
tamper-evident, HMAC-chained audit log instead of one long, unauditable chat
turn. The log records an excerpt of what each worker said, each review
model's verdict and, for workers, the tool calls the Claude Code CLI reports
in its own transcript — not an OS-level trace of what those tools did.

Two facts to hold onto from the start:

- **Aegis edits your repository in place.** Workers run with the project's
  configured target working directory as their current directory and change
  files there directly. Aegis makes no copy and no isolated workspace; you
  inspect and keep or discard the result with ordinary git.
- **Verification covers a declared, historical subject — otherwise it is
  response-only.** For an implementation task in a current (planVersion 3)
  plan, the review model reads the exact bytes of the files the
  approved plan declared for that task, as captured when the task completed.
  Every other check — and every historical plan — reads only the text each
  model *returned*. Nothing reviews undeclared files or the current working
  tree. `VERIFIED` never means "the repository changes were verified".

Invited Private Alpha users: start with
[`docs/private-alpha.md`](docs/private-alpha.md) — the supported flow, safety
boundaries, known limitations, and what not to do, in one place.

## Preview scope

This preview is **local-first and single-operator**, with the Dashboard as the
primary operator surface and the CLI as a supported, parallel path:

- a run starts from its goal alone — the dashboard's **New run**
  (`aegis dashboard --canvas`) or `aegis run --goal` — and Aegis supplies the
  run's configuration; `aegis run --goal` accepts `--skip-spec` and
  `--spec-max-rounds`, while `--autonomy` and `--strategy` are refused because
  they have no effect on governed execution;
- node execution runs through the **Claude Code CLI** on this machine by
  default. **Experimental:** an operator can additionally qualify text-only
  Codex and DeepSeek (dsh) workers and an optional single-tool delegation
  (`aegis_delegate`); see [`docs/harnesses.md`](docs/harnesses.md) for the exact
  scope and evidence. Planning, spec refinement and the Audit Judge remain on
  Claude Code;
- a run edits the project's **target working directory** — the repository you
  name with `aegis project init <name> --working-dir <path>` — in place. A
  project without a registered target cannot run: the run is refused before
  any model is called, and Aegis never falls back to the current directory;
- the dashboard (per [ADR-007](docs/adr/ADR-007-human-governance-ux-v1.md),
  ratified) is the normal **human governance control plane**: plan approval,
  cancellation, evaluator accept/reject, operator feedback, and owner
  acknowledgement can all be done from it, each routed through the same
  governance-core primitive the CLI uses (`src/plan-approval.ts`,
  `src/acceptance-record.ts`, …) — the dashboard has no separate authority
  semantics. Plan/DAG editing and provider
  configuration are not implemented as supported product controls.
  Spec-refinement questions can be answered from either the CLI
  (`aegis spec-reply`) or the dashboard, through one shared writer.

The supported execution path is `aegis run` (or the dashboard's New run) →
target binding → governed assignment → persisted `PolicyDecision` → human plan
approval → bound Claude Code execution. The Claude Code plugin (`/aegis:*`
skills and hooks) is **not part of this preview** and is excluded from its
distribution; it is not a supported entrypoint.

Not available in this preview: general multi-provider execution (OpenAI API /
Ollama / any OpenAI-compatible API, including `aegis serve`), remote execution,
checkpoint resume, automatic retry, MoA (Mixture-of-Agents), recursive
orchestration, plan editing, and provider settings. See
[Not available in this preview](#not-available-in-this-preview).

For a complete end-to-end walkthrough — bootstrap through final governance
evidence, real-host and deterministic modes both covered — see
[`docs/demo.md`](docs/demo.md). Quick Start below stays intentionally short.

## Quick Start

> Aegis is not yet published. There is no public clone URL or package — obtain
> the source through whatever access you have been granted, then run the steps
> below from its root.

### Requirements

- Node.js 20 or newer.
- git — you review and undo what Aegis changed with ordinary git.
- **Claude Code CLI** (`npm install -g @anthropic-ai/claude-code`) — **required**.
  Node execution runs through the approved local `claude` binary; there is no
  supported HTTP-API or alternative-provider execution path in this preview.
- **Authentication is the Claude Code CLI's own login.** Every model call on
  the supported path — Spec Agent, Plan Agent, workers, and the Audit
  Judge — runs through the approved `claude` binary. Aegis starts it with
  your environment **minus** provider/credential variables
  (`ANTHROPIC_*`, `*_API_KEY`, `*_TOKEN`, `*_SECRET`), proxy variables
  (`*_PROXY`, `NO_PROXY`), and loader/runtime-injection variables (for example
  `NODE_OPTIONS`, `NODE_EXTRA_CA_CERTS`, `DYLD_*`/`LD_*`); no extra variables
  are approved. Exporting `ANTHROPIC_API_KEY` therefore does **not**
  authenticate a governed run — log in to the Claude Code CLI itself. Aegis
  does not attest how the CLI obtained its authentication. (Legacy standalone
  helpers outside this flow may still read `ANTHROPIC_API_KEY` /
  `ANTHROPIC_AUTH_TOKEN` directly; they are not part of the supported path.)
- Your Claude Code CLI runtime must already be authenticated. Configure runtime
  and auth **before** starting a real run; Aegis fails closed with an actionable
  error when they are absent, and never falls back to a fixture, mock, or
  recorded executor.

### 1. Install and build

```bash
npm install
npm run build   # required — the CLI loads compiled output from dist/
npm link        # or use: node bin/aegis.js
```

Aegis keeps its own state (projects, audit logs, approvals, decisions) in
`./.aegis` **of the directory you run `aegis` from**, or in `AEGIS_ROOT` when
that is set. Pick one place and keep using it — either always run `aegis` from
this checkout, or `export AEGIS_ROOT=/absolute/path/for/aegis-state`. Running
it from inside your target repository would put `.aegis/` there.

### 2. Choose the target repository and give Aegis a clean branch

Aegis works on a **real repository you name** and **edits it in place**. Start
from a clean, committed state on a branch (or git worktree) you are prepared to
throw away:

```bash
cd /absolute/path/to/your-repo
git status                      # recommended: clean — commit or stash your work first
git switch -c aegis/first-run   # or: git worktree add ../your-repo-aegis -b aegis/first-run
```

Aegis does not check whether the repository is clean — a dirty tree is allowed
— but starting clean is the only way to tell the run's changes apart from
yours. Never point Aegis at a directory holding valuable uncommitted work.

### 3. Initialize a project against it

From your Aegis state location (step 1):

```bash
aegis project init myapp --working-dir /absolute/path/to/your-repo
```

The directory must already exist. Aegis stores its canonical absolute path in
the project's configuration (`.aegis/projects/myapp/project.json`, field
`workingDirectory`) and makes `myapp` the active project. A missing path, a
file, or a path inside Aegis's own state directory is refused and nothing is
written. Initializing never creates, copies, or modifies anything in the
target directory.

The target is required. A project initialized without `--working-dir`, or
whose recorded directory no longer exists, cannot run: `aegis run` and the
dashboard's New run are refused with `target_working_directory_required`
before any Spec, Plan, or worker call, and Aegis never substitutes the current
directory. Each run binds its project's target once, when it first starts, and
keeps that binding even if the project configuration changes later.

### 4. Check what Aegis will operate on

```bash
aegis project current   # name, Aegis storage root, target workingDirectory
aegis project list      # every project with its target workingDirectory
aegis doctor            # read-only readiness, including the target directory
```

In `project current` / `project list`, `root` is where Aegis keeps its own
records and `workingDirectory` is your repository (`workingDirectoryStatus`
says whether it currently exists; `editsInPlace` is always `true`). `doctor`
is read-only: `PASS`/`WARN` rows are informational, `BLOCKED` exits non-zero,
and `credential-auth: NOT_PROVABLE` is expected. Its `target-directory` row
checks the configured repository, and its `child-environment` row reports —
as counts only, never names or values — which of your environment variables
would not reach the Claude Code CLI.

### 5. Open the Dashboard

```bash
aegis dashboard --canvas
```

The Dashboard is the primary operator surface: start runs, answer and confirm
the spec, approve or reject the plan (confirming any gated tasks), cancel, and
inspect progress, evidence, and cost. The side rail shows the active project's
target directory, and each run page shows the directory that run edits. The
CLI remains a supported, parallel path for every step below.

### 6. Start a run

From the dashboard: `aegis dashboard --canvas` → **New run** → enter the goal →
**Create run**. The dashboard records only the goal (in the project it has
selected, with the same settings as `aegis run --goal` without flags), opens
the new run, and the Spec refinement panel takes over. Creating a run approves
nothing. Each form carries a one-time submission id that the run itself
records: re-sending the same submission (same project, same id, same goal
after trimming) returns the run it already created — also after a lost
response, a failure after the run was written, or a dashboard restart —
instead of creating a second one; the same id with a different goal is
refused.

Or from the terminal — the parallel, scriptable path, and the only one with
advanced run options (`--skip-spec` and `--spec-max-rounds`; `--autonomy` and
`--strategy` are not accepted):

```bash
aegis run --goal "Build a TypeScript URL parser with Zod validation"
```

Both paths apply the same goal rule: non-empty after trimming, at most 4000
characters, no NUL characters. The run belongs to the selected project (the
active one, or `--project <name>` on the CLI) and will edit that project's
target directory.

`aegis run` advances the run to its **next gate**, not to completion. The JSON
it prints carries the run's `id`, its `executionId`, and its `status`:

- `"spec_refining"` — the goal needs clarifying first. Continue with step 7.
- `"waiting_for_approval"` — the goal was specific enough (or you passed
  `--skip-spec`, an explicit shortcut that skips refinement); decomposition and
  policy evaluation are done. Go to step 8.

### 7. Answer spec-refinement questions (when asked)

```bash
aegis spec-reply <execution_id>
```

The first call asks the Spec Agent for its question, shows it, and reads your
answer from the terminal (one line; Enter submits). Run it again for each
follow-up question until it reports `"state": "confirmation_ready"`.

You can also answer from the dashboard (`aegis dashboard --canvas` → open the
run → **Spec refinement**). Both surfaces call the same writer, so answers are
validated and persisted identically, and each answer is bound to the exact
question it was shown: if the dialogue moved on in the meantime, the answer is
refused (`SPEC_TURN_STALE`) and nothing is recorded. Answering never confirms
the spec and never approves the plan.

**Confirm the refined spec.** Once the spec is `confirmation_ready`, the
dashboard's Spec refinement panel shows the full refined spec and a **Confirm
spec and start planning** control. Confirming records the spec (WHAT is built)
and Aegis continues the run by itself: it decomposes the spec into a plan and
stops at plan approval (step 8) — confirming never approves the plan. The
confirmation is bound to the exact spec the panel displayed; if the spec
changed or was already confirmed elsewhere, it is refused
(`SPEC_TURN_STALE` / `SPEC_NOT_REFINING`), nothing is recorded, and the panel
reloads the current state. The terminal remains a parallel path:

```bash
aegis spec-status <execution_id>    # review the refined spec
aegis spec-confirm <execution_id>   # confirm WHAT is built
aegis run <run_id>                  # decompose → stops at plan approval
```

Both surfaces call the same confirmation writer. For
scripts, `aegis spec-reply <execution_id> --show` prints the question and its
`turn_id`, and `echo "answer" | aegis spec-reply <execution_id> --turn <turn_id>`
submits a piped answer (answers are never taken from command-line arguments).

The runtime enforces the policy's `max_calls` budget (normally 5), counting all
trusted Spec invocation admissions, including calls that only ask questions.
`calls_used` / `max_calls` in CLI JSON and `callsUsed` / `maxCalls` in the
Dashboard projection report this budget. At `budget_exhausted`, further replies
fail with `SPEC_BUDGET_EXHAUSTED` before any model call or reply write. Cancel
and create a replacement run if refinement still has open questions. Existing
runs use their audit admissions even if older question events report round 1;
ambiguous or missing admission evidence fails closed (`SPEC_STATE_INVALID`).

Confirmation requires a run-bound, confirmation-ready spec and shares the reply
lifecycle lock. Standalone `aegis spec` artifacts cannot be confirmed without a
run; use `aegis run --goal ...` for this workflow. Dashboard drafts are cleared
when the authoritative question changes. Browser and `spec-reply` failure
projections contain fixed categories and summaries; detailed diagnostics remain
in the existing local audit log. An interrupted partial round may require
cancel + replacement; it never grants confirmation or plan approval.


### 8. Approve the plan (required)

Execution does not begin until a human approves the plan. Approval is a
separate gate from spec confirmation: spec confirmation decides **what** is
built, plan approval decides **how** — and at what cost.

```bash
aegis await-approval <execution_id>
```

Type `go` to proceed or `abort` to cancel. The dashboard's **Approve**
control (`aegis dashboard --canvas`) does the same thing through the same
governance primitive — pick whichever surface you have open; a decision on
either one is final and the other will refuse a second decision on the same
gate.

Some plans contain **gated tasks**: tasks whose text evidences a hard-floor
operation (credentials/secrets, or deploying/publishing), L4 tasks that delete
files or data, and tasks the run's policy decision marks as requiring explicit
approval. Both surfaces list them, with the reason each one is gated, before
you decide. Approving such a plan also explicitly authorizes exactly those
tasks: in the terminal, `go` means *approve this plan and confirm the gated
tasks listed*; in the dashboard, tick the confirmation box before **Approve**
becomes available (**Reject** never needs it). There is no second, per-task
approval pause later in the run. The confirmation is bound to this exact plan
and policy decision, so it does not carry over if either changes, and an
approval recorded without it (including every approval recorded before this
change) confirms no gated task. `aegis batch-approve` remains a legacy
node-approval ledger and is not how gated tasks are confirmed.

### 9. Let the run execute

Approving from the Dashboard starts the continuation automatically. After a
terminal `aegis await-approval`, continue explicitly:

```bash
aegis run <run_id>
```

Workers now run in the target directory and change files there.

### 10. Inspect the changes in your repository

The actual result of a run is the state of your target repository:

```bash
cd /absolute/path/to/your-repo
git status
git diff
```

Keep what you want with normal git (`git add`, `git commit`); discard a run by
resetting or deleting the branch or worktree you created in step 2. Aegis's own
records are under `.aegis/projects/<name>/`: the text each worker returned
(`outputs/<execution_id>/<node_id>/`), the audit log (`audit-log.jsonl`), and
the cost breakdown (the final `COST_SUMMARY` event, or
`aegis cost-summary <execution_id>`). Those records describe what the models
*said*; `git diff` shows what actually changed.

Optionally open one run in the dashboard — inspection, plus the spec-answer and
governance controls from steps 7–8:

```bash
aegis dashboard --exec <execution_id>
```

Or stay in the terminal: `aegis governance-status <execution_id>` prints the
same plan-approval, cancellation, evaluator-acceptance, operator-feedback,
and owner-acknowledgement state the dashboard shows, plus the server-resolved
`targetDirectory` — read-only, no need to open a browser just to check where
a run stands.

### 11. Read "verified" correctly

A `VERIFIED` node means a separate review model (its model id differs from the
worker's; further independence is not established) reviewed that task's
subject: for an implementation task in a current (planVersion 3) plan, the
declared files as they were captured when the task completed; for every other
task, **the response the worker model returned**. It never means your current
files, undeclared files, or the diff were verified. See
[Verification state](#verification-state). Review the complete change set
yourself before you rely on it.

### 12. Know the limits

See [Not available in this preview](#not-available-in-this-preview) below,
[`docs/known-limitations.md`](docs/known-limitations.md), the Private Alpha
guide's [known limitations](docs/private-alpha.md#c-known-limitations), and
[`SECURITY.md`](SECURITY.md).

## Execution runtime

Node execution is performed by the **Claude Code CLI** binary that was captured
and approved when the run's policy decision was made, unless the operator has
qualified an experimental Codex or DeepSeek worker for a node (see
[`docs/harnesses.md`](docs/harnesses.md)). Each approved executor identity is
authority: the binary is re-verified before the run starts and again
immediately before each spawn, and a mismatch fails closed. There is no PATH
re-resolution, no substitution, and no HTTP-API or alternative-provider
fallback on this path. A node whose harness hint names a harness that policy
does not allow is re-assigned to `claude` in the plan shown for approval, with a
stderr warning; it is not silently swapped at run time.

Tool-less text nodes are confined by default: a Claude worker with no tool grant
runs with no built-in tool and one turn, reads only user-level Claude settings
(the target repository's own `.claude` settings and hooks are not loaded), and
a Codex worker runs under a read-only permission profile. Set
`AEGIS_TEXT_NODE_CONFINEMENT=0` to opt out; an opted-out run is **not**
confined. The experimental DeepSeek worker always runs under the dsh text
overlay.

## Model review can fail closed

When governed Layer-2 review is owed for a node, Aegis requires a review model
whose model id differs from the writer's (Aegis does not establish further
independence). If your `allowedModels` / model-tier constraints leave no
eligible review model, Aegis does **not** fall back to self-review — the node
is reported as `UNVERIFIED` rather than claimed as reviewed.

The user-facing meaning is: *a model review is required, but the current
model constraints do not leave an eligible reviewer.*

## Verification state

**Subject: a declared, historical artifact snapshot for implementation
tasks; otherwise the model's returned response.** In a planVersion 3 plan every
implementation task declares its files; after the worker finishes and before
`NODE_COMPLETED` is recorded, Aegis captures those files' exact bytes, and the
Layer 2 review of that task reads the captured bytes (the worker's report is
passed as a claim, not evidence). The dashboard and `aegis governance-status`
say "Reviewed N declared files captured at node completion." together with:
"This verifies a historical captured subject. It does not establish current
working-tree equality. Inspect the complete repository change set for changes
outside the declared scope." Everything else — Layer 1 deterministic checks,
cross-task consistency, non-implementation tasks, and historical
(planVersion 2 or version-less) plans — is response-only. The Audit Judge runs
in an empty directory with no tools, so it cannot see your repository. No state
below means the current files in the target directory, undeclared files, or
the git diff were verified. Inspect the complete change set yourself
(`git status --untracked-files=all`, `git diff`, `git diff --cached`).

Every node carries one of three persisted verification states:

| State | Meaning |
|---|---|
| `VERIFIED` | Layer-2 review of the task's subject actually ran and concluded with a well-formed report. This covers **both** `verified_pass` and `verified_fail` — `VERIFIED` means *reviewed*, **not** *approved*, and the subject reviewed is the declared-file snapshot or the returned response, never the current repository. |
| `UNVERIFIED` | Layer-2 was owed but did not conclude (no eligible reviewer, missing credential, provider error, malformed report, …). |
| `SKIPPED` | Layer-2 was not owed for this node, or a precondition failed before it could be owed. |

`UNKNOWN_LEGACY` is a read-side-only state for historical logs written before
this contract; it is never persisted.

Verification state is never inferred from a numeric score or a quality badge.
For response-only subjects the Dashboard labels a verified run "Verified —
response only" for the same reason.

## Advanced: Plan Preparation and Inspection

The lower-level CLI can prepare and inspect individual planning artifacts. This
is not an alternate supported execution workflow:

```bash
aegis spec --goal "..." --project myapp
aegis spec-confirm --project myapp
aegis decompose --project myapp
aegis policy-eval --project myapp
```

These are the **Planning-only** group in `aegis --help`. Planning helpers never
persist executable PolicyDecisions or policy/approval audit evidence, start
workers, or create execution authority. `aegis schedule`
may save the autonomy snapshot read by `autonomy-status`. Legacy stepwise
commands `execute-node`, `audit-append` and `finalize-cost` fail closed. Use
`aegis run` followed by `aegis await-approval` for execution (see Quick Start
above).

## Configuration

The only configuration you need is the project's target working directory,
set by `aegis project init <name> --working-dir <path>` and stored in
`.aegis/projects/<name>/project.json`. It is required before a run. There is
no command to change it later; create a new project for a different
repository.

An optional project policy file (`.aegis/projects/<name>/policy.json`) can
constrain model, tier, harness, and allow-list selection for PolicyGate;
`aegis doctor` reports whether it is trusted. Policy authoring is not a
documented product surface for the Claude-only flow — run with the built-in
defaults. The optional experimental Codex / DeepSeek / delegation fields are
documented in [`docs/harnesses.md`](docs/harnesses.md). Autonomy levels do not affect governed
execution (`aegis run --goal` refuses `--autonomy`), and there is no supported
way to add environment variables, proxies, or credentials to executor
children.

## Project Structure

- `.aegis/projects/` — per-project execution state, memory, audit logs (Aegis
  state; your target repository is elsewhere and is edited in place)
- `src/` — source code (TypeScript)
- `bin/` — CLI (`aegis`) + Dashboard server (`aegis-dashboard`)
- `bin/dashboard.html` — single-file dashboard UI (inspection, spec-refinement
  answers, and human governance: plan approval, cancellation, evaluator
  accept/reject)
- `docs/` — architecture, design, status, known limitations, external
  references

The Claude Code plugin (`.claude-plugin/`, hooks, and the `/aegis:*` skills)
is not part of this preview and is excluded from its distribution.

## Features

- **Spec Refinement** — Socratic dialogue before writing any code, up to 5
  Spec Agent invocations by default, including the initial question request.
  Exhaustion stops further calls without fabricating convergence. Answer from the CLI (`aegis spec-reply`)
  or the dashboard.
- **Intelligent Model Selection** — right model per node (haiku for
  boilerplate, sonnet for business logic, opus for security-sensitive work),
  chosen by the deterministic PolicyGate from a static model catalog.
- **Three-Layer Audit** — static checks, cross-model LLM judge, consistency
  checker, short-circuiting on the first failure. All three examine each
  task's returned response, except that the judge reviews an implementation
  task's declared files as captured at task completion (planVersion 3). None
  reviews undeclared files or the current repository.
- **Runtime-Neutral Architecture** — orchestration is written against harness
  adapters. Claude Code is the default executor; text-only Codex and DeepSeek
  workers are **experimental** and need operator-written verified records
  ([`docs/harnesses.md`](docs/harnesses.md)). Provider names in the model
  catalog beyond these are metadata, not support.
- **Dashboard Governance** — live token progress, streaming output, DAG view,
  audit layers, verification state, cost breakdown, plus the ADR-007 human
  governance control plane: spec-refinement answers and spec confirmation
  (which continues the run to its plan), plan approval, cancellation,
  evaluator accept/reject, operator feedback, and owner acknowledgement, and
  **New run** to start a run from its goal.
- **Cost Tracking** — per-model breakdown computed from the token usage the
  Claude Code CLI reports and a static price catalog (not provider billing);
  estimated tokens are labelled as such.
- **HMAC-Chained Audit Log** — every event is chained to the previous one and
  `aegis verify-chain` re-checks it. Tamper-evidence holds only while the HMAC
  key stays secret from whoever can edit the log; with the default keyfile next
  to the log it detects accidental corruption, not a same-user attacker (see
  [`SECURITY.md`](SECURITY.md)).

Legacy and advanced commands (`memory`, `pattern`, `workspace`,
`strategy-status`, and others grouped under *Legacy / advanced* in
`aegis --help`) are historical or internal compatibility surfaces; the
supported `aegis run` path does not use them.

## Supported in this preview

| Supported | Notes |
|---|---|
| Goal → spec refinement → plan → human plan approval → execution | Dashboard (`aegis dashboard --canvas`) or CLI (`aegis run`, `spec-reply`, `spec-confirm`, `await-approval`). |
| Registered target repository, edited in place | `aegis project init <name> --working-dir <dir>` is required before a run. |
| Local Claude Code CLI execution | The default executor; identity captured at approval and re-verified before each spawn. |
| Experimental text-only Codex / DeepSeek workers; optional `aegis_delegate` | Operator-configured; `task_executor` + `text_consult` only; no write, shell, network or git grant. See [`docs/harnesses.md`](docs/harnesses.md). |
| Gated-task confirmation, cancellation, evaluator accept/reject, operator feedback, owner acknowledgement | Through the same governance writers from the dashboard or the CLI. |
| Artifact-bound review of implementation tasks (planVersion 3) | A declared, historical file snapshot — not current working-tree equality or whole-repository correctness. |
| Inspection | `governance-status`, `run <id> --status`, `spec-status`, `cost-summary`, `quality-score`, `verify-chain`, `replay`, dashboard views. |

## Not available in this preview

These appear in the roadmap, in older changelog entries, or as architectural
substrate. None of them is available to you in this preview:

| Not available | Why |
|---|---|
| General multi-provider execution (OpenAI API, Ollama, OpenAI-compatible APIs) | Only the Claude Code CLI plus the experimental text-only Codex CLI and DeepSeek dsh workers can execute. A decision whose node names any other executor fails closed. |
| Direct HTTP-API execution / "no CLI required" | The enforced execution path constructs the executor from the approved local Claude Code CLI identity. There is no API fallback on that path. |
| OpenAI-compatible `aegis serve` / `bin/aegis-serve.js` | Not a supported entrypoint; both launchers fail closed before opening a listener. |
| Claude Code plugin (`/aegis:*` skills, hooks) and the legacy `/aegis:orchestrate` Skill | Excluded from the preview distribution and unsupported. Use the governed `aegis run` path. |
| Runs without a registered target directory | Refused (`target_working_directory_required`) before any model call. There is no current-directory fallback. |
| Remote execution | Disabled. The dashboard HTTP surface is a local loopback application/API for the supported interactive workflow: run creation, spec interaction, approval/governance actions, cancellation, and status/inspection. It is not a remote execution service/API. Retained diagnostic GET endpoints are not stable public APIs. |
| Checkpoint resume / execution resume | Disabled by a compile-time capability profile. Checkpoints are listed as evidence only. |
| Automatic retry | Not implemented as a product behavior. |
| MoA (Mixture-of-Agents) | Disabled by the same capability profile; it cannot be opted into. |
| Recursive orchestration | Not part of the preview surface. |
| Isolated workspaces / repository copies | `aegis run` edits the configured target directory in place. The standalone `aegis workspace` commands are not used by `aegis run`. |
| Whole-repository verification | Artifact-bound review covers only each implementation task's declared files, as captured when it completed (a historical subject; UTF-8 text only). Undeclared writes, the current working tree, and the complete diff are never reviewed; other checks are response-only. |
| Forwarding credentials, proxies, or custom environment to executors | Executor children receive your environment minus provider/credential, proxy, and loader/runtime-injection variables; no extra variables can be approved. |
| Dashboard run options | New run takes only a goal; `--skip-spec` and `--spec-max-rounds` are CLI-only, while `--autonomy` and `--strategy` are refused by governed `aegis run --goal`. |
| Plan/DAG editing | Not implemented as a supported product control; the dashboard's plan and graph write routes answer HTTP 410. |
| Provider configuration | Not implemented as a supported product control; the provider-settings write and probe routes answer HTTP 410. |

## Publication status

Aegis `v4.0.0-preview.1` has **not been published**: there is no public
source repository, no tag, and no packaged release (see
[`docs/status.md`](docs/status.md)). Development happens in a **private development repository**, which is not the public distribution surface and is
not published. A public distribution, if separately authorized, will be a
privacy-clean export with its own history that omits internal engineering
material and the Claude Code plugin. Source publication and a packaged release
are separate, explicit human decisions.

## License

MIT — see LICENSE
