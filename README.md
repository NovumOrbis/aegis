# Aegis

**Project by NovumOrbis · Development stopped (no active development) · Experimental reference implementation**

> Curated source and Git history for study and reuse. Not a product, not production-ready, not security-certified and not maintained; no support or security commitment. Read [Known limitations](#known-limitations) before running anything.

Aegis is a multi-agent collaboration architecture that NovumOrbis started in June 2026 and led independently. The idea at its centre: a strong **Plan Agent** works out the complete goal together with the user, plans in detail, and splits the work into small, focused tasks for independent workers running in native agent harnesses and on models suited to each task. What the workers produce, and what checks and reviews find, is meant to flow back into planning, so that the project improves through repeated plan, execute and review loops. The original vision also includes a visual canvas for watching several projects and re-wiring the workflow by hand, project-level and global experience, and collaboration with a separate model-intelligence project (AMI, Agent Model Intelligence). The aim was a better result at a sensible overall cost in quality, time and money, not the lowest token bill.

Active development has stopped. This repository preserves the design, the code and the experiments as they were, with the implemented parts, the experimental parts and the unfinished vision labelled separately. **The loop itself was not finished**: what exists is one governed pass (clarify, plan once, human approval, parallel execution, recorded review and checks). Nothing here shows that the approach is correct, secure, or better than other systems.

## Timeline

| When | What | Basis |
|---|---|---|
| June 2026 | First private commit (15 June, consolidating earlier work): Claude Code plugin with a Plan Agent definition, DAG decomposition, scheduler, LLM judge, HMAC audit log, pattern store, cost ledger. By the end of June: policy gate, dashboard, canvas, memory, autonomy levels, checkpoints, a harness registry and a spec-clarification agent had appeared | Git history of this repository, one commit per original commit. Early commits are large consolidated commits, so they date the work but are not a day-by-day record |
| July to September 2026 | Plan-approval gate, rule-based model assignment with a static catalogue, separate verification states, human-governance records; narrowing to a single-harness (Claude Code) pre-alpha, frozen on 5 September and labelled `0.6.0-prealpha.1` on 1 October | Git history of this repository, one commit per milestone |
| October 2026 | Truthfulness work on verification, cost and lifecycle reporting; experimental Codex and DeepSeek text workers, bounded delegation and project checks, labelled `4.0.0-preview.1` | Git history of this repository, one commit per milestone |
| November 2026 | Development stopped; two source audits, a bounded set of fixes with regression tests, a documentation close-out (restored design records, a summary of the historical harness experiments) and this snapshot | This repository |

Version labels are internal stage names. There has never been a public release, tag or package. The Git history of this repository is a curated rebuild made in November 2026 from the private development history: every tree is the real source of its time and every commit carries the dates of the original work, but July to October is summarised in milestone commits and private records were left out. The original history stays private; [docs/history/git-history.md](docs/history/git-history.md) says exactly how the history was made, how its dates were chosen and what was changed.

The engineering history in more detail:

- [Development timeline](docs/history/development-timeline.md): the eight phases from June to November, what each one built and how it was checked
- [Architecture evolution](docs/history/architecture-evolution.md): how the structure changed, stage by stage, with the modules at each point
- [Engineering decisions and trade-offs](docs/history/engineering-decisions.md): thirteen retrospective decision records
- [Verification history](docs/history/verification-history.md): kinds of evidence and how testing developed
- [Historical decision and design records](docs/adr/README.md): the contemporary ADRs and design documents

Development used AI coding tools throughout. Design decisions and implementation were directed by NovumOrbis; the repository does not claim that every line was typed by hand.

## Original vision and what this snapshot contains

| Area | Original vision | In this snapshot |
|---|---|---|
| Plan Agent and requirements | A strong planner discusses the full requirement and product shape with the user, then plans in detail | **Partly implemented.** A bounded clarification dialogue (Spec Agent) and one structured planning call (Plan Agent), both through Claude Code |
| Plan loop | Worker output, review findings and check results return to the planner for repair, re-planning or further discussion | **Not implemented.** The plan is produced once. Suggested remediation is recorded in the audit log and used only for scoring and display; nothing acts on it |
| Small tasks | Focused tasks with explicit scope, dependencies and acceptance, to limit drift and context load | **Implemented** as a dependency graph of typed tasks; implementation tasks must declare the files they touch. The intended effect on model behaviour was not measured |
| Models by difficulty | Match model and harness to task difficulty, weighing quality, time and cost together; consult or escalate when needed | **Partly.** A rule-based assignment picks a Claude model tier from task type, risk, the planner's per-task hint and optional policy-file settings; a risk floor always applies. No consultation, escalation or outcome-based reassignment |
| Worker loop | Each worker iterates and checks its own work in a short loop before it reports back | **Left to the harness.** A worker is one harness process, and the harness's own agent loop does the iterating; Aegis adds no self-check step of its own and sees that loop only through Claude Code's transcript |
| Native harnesses | Workers run in real agent harnesses, not only behind HTTP APIs | Claude Code for every role. **Experimental:** Codex and DeepSeek (`dsh`) as text-only workers, each needing an operator-written verification record. See [Harnesses](#harnesses) |
| Parallelism and integration | Parallel workers with isolation and an integration step | Dependency-ordered waves, three workers at once by default. **No isolation and no merge step:** workers edit the same target directory in place |
| Review | Whole-result audit, review by a different model, repair loop | Static checks, a Claude review model and a cross-task consistency check run after execution. **Results are recorded, not enforced.** The reviewer is always a Claude model. No repair |
| Real checks and delivery | Verified final product and explicit delivery | **Project checks** (operator-declared commands run by Aegis itself) are implemented and recorded. No delivery step: the output is the edited target directory |
| Canvas | A graph-native canvas over many projects: watch runs, branch tasks, re-wire nodes, insert reviews and feedback loops by hand | Local dashboard: multi-project view, run creation, plan approval, cancellation, clarification replies, acceptance records. **The graph is read-only**; editing routes answer HTTP 410 |
| Autonomy | Auto, Review Plan and Manual modes; required approvals can never be bypassed | **Only human plan approval is reachable.** Every governed run stops for approval; `--autonomy` is rejected by `aegis run` |
| Experience and AMI | Project memory and cross-project experience; AMI supplies outside model information | Memory and pattern-store code exists and is reachable only through manual commands. **It is not fed into planning.** No interface to AMI exists in this repository; the model catalogue here is a static table |
| Pause and resume | Continue across sessions | **Checkpoint resume is disabled** at compile time. `aegis run <run_id>` can continue an interrupted run from its audit log only when no task was in flight; if a task had started and has no recorded outcome, the run is aborted rather than the task re-run |
| Beyond code | The same loop for other work, such as multi-modal production | **Not implemented.** Task types are fixed to software work |

"Not implemented" rows are part of the original design. They are kept here as unfinished research, not as a roadmap. The design was the project's own from June 2026; the June README credited six engineering principles (for example deterministic scheduling and a fresh reviewer) to existing open-source projects, and the projects named under [Why development stopped](#why-development-stopped) are later context, not sources. [docs/history/development-timeline.md](docs/history/development-timeline.md#where-the-ideas-came-from) gives the details and the dates at which each part first appears in the code.

### Future research / unimplemented vision

The rows marked "Not implemented" or "Partly" above are the unfinished directions of the original design: the plan loop, isolation and integration of parallel work, review by a different model with repair, an editable canvas, autonomy modes, experience fed back into planning, and work beyond code. Two more belong to the same list and concern a run that continues in a later process:

- **Automatic re-review after recovery.** The original runtime design describes `aegis run <run_id>` as picking a run up from its current status and carrying it to the end, where every task is reviewed. The design never worked out how the review stage itself resumes, and the code does not do it. A task that completed before an interruption and has no review record is not reviewed by the continuing process. It gets an explicit `AUDIT_UNVERIFIED` record (`audit_not_run_after_recovery`) and stays unverified. Reviewing such tasks on re-entry would mean rebuilding each result from the log and calling the review model again, after the plan was approved.
- **Review that is idempotent across sessions.** Review progress is not kept per task and per review layer in a form a later process can resume from. A process that continues a run does not pick up a review that an earlier process started; it only records which restored tasks have no review-model record.

Neither is implemented, and no work on them is planned. They are open design directions, not defects that hold this snapshot back: the present behaviour states the gap in the audit log and never shows such a task as verified.

## How it works

```
aegis project init NAME --working-dir TARGET       register the repository to work on
aegis run --goal "TEXT"
  1. bind the target directory to the run (refused if none is registered)
  2. Spec Agent asks clarifying questions (optional); you answer, then confirm the spec
  3. Plan Agent returns a task graph (one call)
  4. PolicyGate (deterministic policy code) fixes, per task: risk, tools,
     model tier, reviewer, and any project checks
  5. the run stops; a human approves or rejects the plan (terminal or dashboard)
  6. tasks run in dependency-ordered waves; each worker is one harness process
     started with only the tools its task was granted
  7. after all tasks: static audit, review model, consistency check   (recorded)
  8. project checks, if the policy file declares any                  (recorded)
  9. EXECUTION_COMPLETED is written
```

Steps 7 to 9 happen only when every task completed. If a task fails or times out, the tasks already running in that wave finish, and the run then stops with status `failed`: no review, no project checks and no `EXECUTION_COMPLETED`.

"Completed" means the run finished. It does not mean a review or a check passed. Lifecycle, plan approval, verification state, acceptance and cost are reported separately; use `governance-status` and `quality-score` to read verification, not the exit code of `aegis run`.

Where to start reading:

| File | Role |
|---|---|
| `bin/aegis.js`, `bin/aegis-dashboard.js`, `bin/dashboard.html` | CLI, local dashboard server, single-page dashboard. Plain JavaScript, outside type-checking and lint |
| `src/orchestration-runtime.ts` | The run state machine: `startRun`, planning, approval, waves, post-run audit |
| `src/execute-node.ts`, `src/claude-code-adapter.ts`, `src/subagent-bridge.ts` | One task: authority checks, harness launch, exact CLI arguments, child environment |
| `src/policy-gate.ts`, `src/node-capability-authority.ts`, `src/execution-profile.ts` | What a task may do, and which harness may serve which profile |
| `src/audit-log.ts`, `src/lifecycle-projection.ts`, `src/verification-state.ts` | HMAC-chained event log and the read-side projections built from it |
| `src/project-check.ts` | Operator-declared commands run by Aegis after the plan's work |

Most of the code is authority binding and truthful reporting: a failed, skipped, simulated or unknown review is never shown as verified. That part is the most complete and the most reusable.

Longer references: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (lifecycle, state, dashboard routes), [docs/harnesses.md](docs/harnesses.md) (how each harness is launched and constrained), [docs/known-limitations.md](docs/known-limitations.md) (limits in detail). They were restored from the development line and corrected against the source in November 2026.

Historical records, kept as written apart from the edits listed in the note that heads each one (the note also says how the record differs from the current code): [docs/adr/](docs/adr/README.md) (architecture decision records) and [docs/design/](docs/adr/README.md#design-records) (design documents). They show how the design evolved; they do not describe this snapshot.

Code kept for study but not reachable from the CLI or dashboard: `src/serve-handler.ts` (an old OpenAI-compatible endpoint), `src/recursive-orchestration.ts`, `src/approval-gate.ts` (the original four-level approval gate, superseded by `src/plan-approval.ts`), `deliver()` in `src/delivery-adapters.ts`, and the older provider executors. `src/r3-output-contract.ts` is a fixture for one verification test. The dashboard's former run, graph, plan and provider-settings write handlers sat behind routes that answer HTTP 410 and have been removed; the 410 refusals remain. `package.json` declares no library entry point.

## Harnesses

A model API returns text. A harness (Claude Code, Codex CLI, DeepSeek `dsh`) is a full agent with its own loop, tools, sessions and permission system. Aegis starts harness processes and constrains them through their own command-line and configuration surfaces. It asks; it cannot prove what a third-party CLI enforces.

| | Claude Code | Codex CLI | DeepSeek `dsh` |
|---|---|---|---|
| Roles | Spec, Plan, worker, reviewer | Worker only | Worker only |
| Usable profiles | text; read-only file access for research, review and test tasks (research and review may also be granted web search, subject to policy); implement (Read/Write/Edit) | **text only** | **text only** (pinned `dsh` 0.2.1-rc.3) |
| Shell for workers | None. No worker type is granted Bash | Disabled | Disabled |
| How it is enabled | Default. Uses your local Claude Code login | Operator record in `policy.json` (executable hash and model descriptor) | Operator record in `policy.json` (entry-script hash, dedicated home) |
| Model identity recorded | The id that was requested | The id that was requested | The id that was requested, when the pinned launch arguments carry it |
| Cost recorded | Token usage the CLI reports, with coverage; not billing | Token counts when the CLI reports them; no cost figure | Not recorded |
| Tool activity recorded | The worker CLI's own transcript | Not observed | Not observed |

Read/write profiles for Codex and DeepSeek are wired in source and switched off; they were never qualified on real harnesses. A task of type `test` can only read files; commands are run only by project checks.

## Build and inspect

The source declares Node.js 20 or newer. It was type-checked, linted, built and tested on macOS with Node.js 22.22.0. No other platform was tried.

```sh
npm ci --ignore-scripts
npm run typecheck
npm run build
```

These commands need the npm registry or a prepared cache. They need no model credentials and start no model.

After building, commands that touch no model and no target repository:

```sh
node bin/aegis.js --help
node bin/aegis.js --version
node bin/aegis.js project init demo --working-dir /absolute/path/to/an/existing/throwaway/repo
node bin/aegis.js project current
```

Aegis keeps its state in `./.aegis` of the directory you run it from, or in `AEGIS_ROOT`. Keep that outside the target repository.

Offline tests. Use the isolated harness, in a disposable copy, with a short private temporary directory exported as `TMPDIR` (macOS limits Unix socket paths to about 100 bytes):

```sh
node scripts/archive-tests.mjs core
```

It replaces `claude`, `codex`, `dsh`, `deepseek` and `aider` with inert stand-ins and uses a private `HOME`. Plain `npm test` inherits your `PATH`, `HOME` and environment; on a machine where real agent CLIs are installed and logged in, prefer the isolated form. [BUILD.md](BUILD.md) gives the isolated command for the whole suite and the recorded results.

Live execution is outside this minimal reproduction path.

## Known limitations

- **Research code.** No production use, no multi-user host, no untrusted repositories. There is no operating-system sandbox. The boundary assumed everywhere is one trusted local user. No stable API or persisted format.
- **It edits your repository in place.** Aegis edits your repository in place; there is no isolated workspace or repository copy for `aegis run`, and parallel workers share that one directory. Use a clean branch or a throwaway clone and inspect `git status --untracked-files=all`, `git diff` and `git diff --cached` yourself.
- **Review is recorded, not enforced.** Once every task has completed, a failed static check, a failing review verdict or a failing project check never stops `EXECUTION_COMPLETED`. `aegis run` exits 0 whether tasks failed or reviews failed. A failing project check is recorded and shown, but it does not change the verification state derived from the reviews.
- **Review covers a captured subject.** For implementation tasks the reviewer sees the declared files as captured when the task completed; other tasks are response-only. This verifies a historical captured subject. It does not establish current working-tree equality. Files a worker changed without declaring them are not reviewed.
- **Continuing an interrupted run does not review earlier tasks.** If the process stops between tasks, `aegis run <run_id>` finishes the run without reviewing the tasks completed before the interruption (if a task was in flight, the run is aborted instead). Each earlier task that has no review record of its own gets an explicit unverified record (`audit_not_run_after_recovery`). Such tasks are never shown as verified, and they are not reviewed later. Automatic re-review is an unimplemented direction; see [Future research](#future-research--unimplemented-vision).
- **Tool removal for the planner and reviewer is requested, not proven.** Spec, Plan and review calls run in an empty temporary directory, are granted no tool, and are passed explicit denials for write, shell, network, delegation and the built-in read tools (Read, Grep, Glob, LS, NotebookRead). A deny list covers only the names it lists, and what the Claude Code CLI enforces was not checked on a real CLI. `AEGIS_ROLE_NO_BUILTIN_TOOLS=1` asks the CLI to remove every built-in tool for these calls instead; that mode has never been run against a real CLI and may break their structured output. The `no-tools` label on those records names the intended envelope.
- **The audit log has limits.** `verify-chain` detects edits, reordering and removal from the middle by someone without the key. It does not detect removal of the newest entries or of the whole file, and by default the key is stored next to the log.
- **The policy file is trusted as found.** An unsigned `policy.json` is accepted. It cannot widen a task's tool capabilities, but it can add project checks (commands Aegis will run), delegation grants and autonomy settings. `policy-sign` detects edits only while the signature file is present; removing the signature, or restoring an older signed pair, is not detected.
- **Approval does not carry the target directory.** The target is bound to the run before approval and the dashboard shows it, but it is stored in the run record, not in the approval evidence.
- **Approver identity is not verified.** An approval records a source label. The dashboard gives its session cookie to a browser that loads its page from the loopback address; it cannot tell other local processes or users apart.
- **Your Claude Code user settings apply.** Calls read user-level settings, including hooks. Settings inside the target repository are not read.
- **No real end-to-end acceptance of this snapshot.** The real harness experiments on record were made on earlier source trees; the current tree was tested offline only. See [Evidence](#evidence).
- Cancellation is cooperative: a running worker process is not signalled, so a cancelled run stops when its current tasks finish or time out. No checkpoint resume; no retry. Model ids are requests, not proof of which model answered. Cost figures are not billing.

The historical CLI classification is Developer Preview / Restricted Research Preview. That label is not a publication approval, a release or a support commitment. Runtime messages that say "Public Pre-Alpha" use an internal historical stage name for this same snapshot.

More detail: [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md), [docs/known-limitations.md](docs/known-limitations.md) and [SECURITY.md](SECURITY.md).

## Running the governed workflow

**Not re-qualified for this snapshot.** The commands below are the ones the CLI accepts; no real run of the current tree is on record (see [Evidence](#evidence)). Before starting one, know that a governed run:

- **may consume model quota or cost money.** Every Spec, Plan, worker and review call starts a real harness process on your local Claude Code login (and on Codex or DeepSeek if you configured those workers). Aegis limits the number of clarification rounds and of parallel workers, but it has no overall token or cost limit for a run and is not a billing control;
- **sends data to external model providers.** Your goal, your answers to clarification questions, the plan, the files workers read in the target directory, and the worker output handed to the review model all leave your machine through the harness;
- **modifies files in the target workspace in place.** Workers edit the registered target directory directly. There is no copy, no isolation between parallel workers and no automatic rollback.

Use a throwaway clone or a clean branch. Exporting `ANTHROPIC_API_KEY` does **not** authenticate a governed run: provider credentials and endpoint variables are removed from child environments, and the run relies on the local Claude Code login.

```sh
node bin/aegis.js doctor                            # read-only readiness check
node bin/aegis.js run --goal "TEXT"                 # creates a run; stops at a question or at plan approval
node bin/aegis.js spec-reply EXEC_ID                # answer a clarification question
node bin/aegis.js spec-confirm EXEC_ID              # lock the spec
node bin/aegis.js await-approval EXEC_ID            # read the plan; approve or reject
node bin/aegis.js run RUN_ID                        # continue the run to its next stop
node bin/aegis.js run RUN_ID --status
node bin/aegis.js governance-status EXEC_ID         # approval, verification, acceptance
node bin/aegis.js quality-score EXEC_ID
node bin/aegis.js cost-summary EXEC_ID
node bin/aegis.js verify-chain
node bin/aegis.js dashboard                         # local dashboard on 127.0.0.1
```

`run --goal`, `run RUN_ID` (without `--status`) and `spec-reply` start harness processes. `spec-confirm` and `await-approval` write run state without calling a model. `doctor`, `run RUN_ID --status`, `governance-status`, `quality-score`, `cost-summary` and `verify-chain` start no harness process and call no model. Only the top-level `node bin/aegis.js --help` prints help. Subcommands have no `--help` of their own and treat it as an ordinary argument, so do not use `dashboard --help` or `run --help` to explore.

A run for a project with no registered target fails with `target_working_directory_required`.

To have Aegis run real commands after the work, declare them in the project's `policy.json` (by default under the Aegis state directory, `.aegis/projects/NAME/policy.json`). They are bound into the decision you approve:

```json
{ "projectChecks": [ { "id": "unit", "argv": ["node", "--test"], "timeoutMs": 120000 } ] }
```

A check is executed directly, without a shell, in the target directory. A passing check shows that this command exited 0 and nothing more. `node bin/aegis.js policy-sign` writes a signature for the file; see the policy-file limitation above for what that does and does not protect.

## Evidence

| Kind | What exists | What it does not show |
|---|---|---|
| Static review | Type-check, lint and build; two source audits in November 2026. The second re-checked the first one's findings in a separate model context, extended to locking, cancellation, the policy gate, delegation, the dashboard and the Codex/DeepSeek event parsers, and fixed a bounded set of defects with regression tests | These were AI-assisted reviews directed by NovumOrbis, not a third-party security audit |
| Offline tests | 270 test files with 5,717 registered cases. In November 2026 the suite was run to completion for the first time, in an isolated offline environment and without the four browser files, first on the candidate before the fixes and then after them. After the fixes: 266 files, 5,678 cases, 5,676 passed, 0 failed, 2 skipped (opt-in cases that need private historical logs). All of them run against stand-ins for the harnesses, planner and reviewer. A repeat of the same selection at the documentation close-out, with no code change in between, gave 5,675 passed and 1 failed: a dashboard test that opens the host's default browser and depends on its timing (it passed in two of three separate re-runs). After the unused D3 modules were removed from the dashboard, the selection was run again: 5,676 passed, 0 failed, 2 skipped; and again after the unreachable dashboard write handlers were removed: 5,676 passed, 0 failed, 2 skipped. See [BUILD.md](BUILD.md) and `ARCHIVE_TEST_MATRIX.md` | Stand-ins say nothing about model or harness behaviour. The four browser test files are not part of this run; one local observation of them is in BUILD.md and is not a browser qualification |
| Historical real harness runs (October 2026 and earlier, on **earlier source trees**; from private development records, not reproducible from this repository). Summary and evidence grades: [docs/history/real-harness-experiments.md](docs/history/real-harness-experiments.md) | One captured Claude Code 2.1.201 session in which a delegation to DeepSeek failed. Written records of six one-off text delegations between Claude, Codex and DeepSeek (one direction needed three attempts) and of one seven-task text chain across the three harnesses that completed after three failed attempts | Nothing about the current tree. All were text only and ran on uncommitted trees. The chain used a **stub planner and stub reviewer** and a scripted approval. The delegations did not go through plan approval. No code was changed. The raw run records are held privately and were not re-examined for this snapshot |
| Real end-to-end software task | **None recorded.** No run is on record in which real models planned, edited code, were reviewed and passed project checks through `aegis run`. A status page of the development line says one end-to-end run with a real Claude Code CLI took place before October 2026; no record of what it did was found, so it is listed as an unconfirmed historical claim | Everything about end-to-end quality |
| The tool ledger | Records the tool calls the Claude Code CLI reports in its own transcript — not an OS-level trace of what those tools did. | Tool effects |

The fixes made in November 2026 were validated only by offline tests. None of them was exercised against a real harness, and the historical runs above were not repeated on the current tree.

## Why development stopped

During 2026 other agent systems and the harnesses themselves took on more of the same problems: decomposition, delegation, persistent work, recovery, memory and coordination. NovumOrbis judged that maintaining a separate orchestration layer, its adapters, its interface and its validation alone offered less and less in return, and that stronger models and native harnesses were likely to absorb part of what an outside orchestrator adds. That is a judgement about where to spend effort, not a finding that these problems are solved.

These first-party documents give context, fixed to versions available by 4 November 2026. They describe other projects; they are not a comparison of results.

| Project | Context |
|---|---|
| [DeepSeek Super-agent prototype](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/README.md) | Research prototype of agent execution design; its README separates the prototype from a formal product |
| [Paperclip](https://github.com/paperclipai/paperclip/blob/a0c08517660fae993019f756e2defbefc4eef942/README.md) | Multi-agent coordination, governance, budgets and runtime adapters |
| [OpenRig](https://github.com/mvschwarz/openrig/blob/a7bd8fe50f6b44cff6cbd1de58f3ddf4212bd14a/README.md) | Persistent agent teams across Claude and Codex harnesses |
| [Symphony](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/README.md) | Issue-driven agent orchestration, presented as an engineering preview |
| [Hindsight](https://github.com/vectorize-io/hindsight/blob/1a37e009cbe9b8cd76b2c5d5b6c5745374e19507/README.md) | Memory retention, recall and reflection |

Similar work elsewhere shows that the problem is shared. It does not show that Aegis is correct, secure, original or ready for production, and it does not mean these projects share goals or safety boundaries.

## Not available in this preview

| Capability | Boundary |
|---|---|
| General multi-provider execution | Not generally qualified; experimental text workers have narrower scope. |
| Claude Code plugin | Not included; the plugin is not part of this preview. |
| Runs without a registered target | Rejected. |
| Remote execution | Disabled. The local loopback application/API provides run creation, spec interaction, approval/governance actions, cancellation, status/inspection; it is not a remote execution service/API. The diagnostic GET endpoints are not stable public APIs. |
| Checkpoint resume | Not supported by the preview workflow. |
| Automatic retry | Not supported by the preview workflow. |
| MoA (mixture of agents: several workers answer one task, one answer is combined) | Not qualified; disabled at compile time. |
| Recursive orchestration | Not qualified as a general feature; bounded delegation is experimental. |
| Whole-repository verification | Not established by declared-file evidence. |
| Plan/DAG editing | Not supported; the dashboard graph is read-only. |
| Provider configuration | No general public configuration API. |

## Publication status

This repository is the curated source and Git history of the `4.0.0-preview.1` line, prepared by NovumOrbis as an experimental reference implementation whose active development has stopped. It is not a release: there is no tag, no package, no roadmap, no maintenance commitment and no response commitment for issues or pull requests. It is not a production-grade system, not a security-certified one and not a maintained product.

What stands behind the snapshot is listed under [Evidence](#evidence): AI-assisted source audits directed by NovumOrbis, re-checks of their findings in separate model contexts, offline tests against stand-ins, and NovumOrbis's own reading. None of that is a third-party security audit, and no real-model acceptance of the current tree was carried out.

## License and attribution

Project-owned code is under the MIT License (`LICENSE`), copyright NovumOrbis. The current tree contains no third-party code; earlier versions of the dashboard embedded three D3 modules under the ISC license, whose notice is kept in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). There are no runtime dependencies; development dependencies are listed in `package-lock.json` under their own licenses.

AMI (Agent Model Intelligence) is a separate project by the same author with its own repository and licenses.

Contributions are not being reviewed. If you reuse parts of this code, the limitations above travel with it. See [SECURITY.md](SECURITY.md), [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md), [HISTORY.md](HISTORY.md) and [BUILD.md](BUILD.md).
