# Development timeline

Aegis was started by NovumOrbis in June 2026 and developed alone until active development stopped in early November 2026. This page follows the project month by month: what problem was being worked on, what was built, what was found, and why the work changed direction.

It was written in November 2026 as a retrospective, from the Git history of this repository and the design records in [docs/adr/](../adr/README.md). Dates, hashes and module and test counts come from the Git history; where the records do not say why something was done, the text says so. Titles in *italics* and 7-character hashes are commits of this repository.

## The year at a glance

| Month | Arc | Commits | Source / test files at month end¹ |
|---|---|---|---|
| June | A Claude Code plugin, then a standalone engine: PolicyGate, dashboard, canvas prototype, autonomy levels, memory, editable DAG, graph-native run model | 11 | 54 / 104 (30 June) |
| July | Graph API and productisation, a serve API and mixture-of-agents, then architecture records (ADR-001, ADR-002) | 5 | 57 / 113 (19 July) |
| August | The S1 security programme, executor identity, plan approval, deterministic assignment, reviewer authority, verification convergence, agent-invocation boundary | 14 | 87 / 181 (28 August) |
| September | Human governance (ADR-007), operator sessions, gated tasks, review bound to declared artifact snapshots | 6 | 107 / 227 (30 September) |
| October | Pre-alpha surface closed, truthful reporting, first real governed runs, Codex and DeepSeek workers, delegation, `4.0.0-preview.1` | 9 | 130 / 266 (31 October) |
| November | Stop, archive preparation, two source audits, publication preparation, this history, and the 15 November correctness pass | 39 | 130 / 270 (11 November) |

¹ Non-test `.ts` files and `*.test.ts` files under `src/`, at the last commit of the month up to 11 November.

The milestone messages state 242 original commits from the first commit to the developer preview: 11 in June, 19 in July, 120 in August, 47 in September and 45 in October.

## Where the ideas came from

The overall design is the owner's own: a strong planner that settles the goal with the user, small bounded tasks for workers in native harnesses on models suited to each task, review by a different model, results flowing back into planning, a canvas over several projects, project and global experience, autonomy modes, and later collaboration with a separate model-intelligence project (AMI) and work beyond software. The README lists each part with what was built of it. How far the repository can date each part:

| Part of the design | First appears in the code or records |
|---|---|
| Plan Agent, DAG decomposition, deterministic scheduling, three-layer audit, HMAC audit log, pattern store, cost ledger, approval gates | 15 June 2026, the first commit (which already consolidates earlier work) |
| Policy gate with model choice by risk and task type, including automatic fan-out rules for large tasks; local dashboard; checkpoint store | 20 June |
| Multi-agent execution and the first project canvas (a read-only overview) | 21 June |
| Autonomy levels, Spec Agent, checkpoint resume | 23 June |
| Provider registry, experience memory, editable DAG | 27 June |
| Graph-native runtime with human gates | 29 June |
| AMI as a separate model-intelligence project | A code comment of 15 August reserves the model-information contract (`ModelIntelligenceSource`) for a future AMI source; an architecture-baseline record of 5 September describes AMI as a separate project. No AMI source was built here |
| Re-planning from results across rounds; work beyond software | Described by the owner as part of the original design; no record describes them in more detail, and neither was built |
| Allocating model capability to the task as a matter of resource efficiency and sustainability, beyond cost | Model choice by risk and task type is in the code from 20 June. The wider motive (sensible use of computing resources, environmental impact) is the owner's statement of 30 November 2026; no record of the time states it, and nothing was measured |

The June README listed six engineering principles and credited them to existing open-source projects (trust nothing and verify everything, a fresh reviewer on re-audit, cross-model adversarial review; deterministic scheduling and an HMAC-chained audit log; a three-layer quality check). Those credits are kept in the first commit. The projects named in the README under "Why development stopped" are cited in versions of early November 2026 as context for the decision to stop; they are not sources of the design.

## June 2026 — plugin, standalone engine, canvas prototype, autonomy, memory

**Problem.** One agent working through a whole project drifts, loses instructions in long contexts and checks its own work. The first idea was to put a planner, a deterministic scheduler and an audit trail around Claude Code's own sub-agents. A plugin driven from a chat session cannot hold policy, supervise several projects or outlive the session.

**Built.**

| Date | Commit | What |
|---|---|---|
| 15 Jun | *Import the Aegis Claude Code plugin…* `be31088` | Plugin manifest, Plan Agent definition, four skills, CLI bridge; DAG decomposition, deterministic wave scheduler, sub-agent bridge over `claude -p`; zero-LLM static audit, LLM judge, consistency checker; remediation decisions, approval gates, cost ledger, replay, quality scoring, pattern store, strategy adapter; HMAC-chained JSONL audit log |
| 16 Jun | `c81d1ff`, `7f37b09` | Audit pipeline wired into the bridge after every node; usage tracking and pattern extraction; audit and delivery hardening |
| 20 Jun | *Add the policy gate…* `23aae21`, `ab1794a` | PolicyGate (concurrency ceiling, model by risk and task type, automatic `parallel-split` and `debate` strategies), local dashboard over the audit log, checkpoint store, an Omnigent executor; monitoring and replay views |
| 21 Jun | `020f41c` | Multi-agent execution; "canvas" as a read-only overview of executions |
| 22 Jun | `1af20f0` | Model tiering; a git worktree for each execution (not for each node) |
| 23 Jun | `f9bf5a4` | Autonomy levels, Socratic Spec Agent, checkpoint resume API |
| 27 Jun | `d160d4f` | Provider registry (several executors), two-layer experience memory, an editable DAG (add, delete and edit tasks and dependencies in a plan's review phase, saved to a global plan file) |
| 29 Jun | `a1459f7` | Graph-native runtime: `PlanGraph`, `RunRecord`, run state machine with human gates |
| 30 Jun | `5f9370d` | Spec-confirmation and failure-state stabilisation |

The design records [policy-gate-and-model-selection](../design/policy-gate-and-model-selection.md) and [orchestration-runtime](../design/orchestration-runtime.md) describe this stage. Test files grew from 15 to 104 and modules from 15 to 54 in the month. The editor's server contract was covered by HTTP tests (nine, and from 29 June eight more). No test, screenshot or note of June or July exercised it in a browser, so it was a functional prototype, not a validated feature.

**Problems found.**
- The "canvas" of 21 June was only an overview. The editor of 27 June wrote a global plan file that the run-scoped runtime of 29 June never read, so from 29 June it edited a plan no `aegis run` executed.
- The PolicyGate's fan-out rules (an implementation task estimated above 8,000 tokens became two parallel workers in one directory; a review task at risk L3 or higher became a three-round debate on one model) were not shown in the approved plan and not counted against the concurrency ceiling. They stayed until 15 November.
- Isolation, autonomy levels and checkpoint resume were built as prototypes and never carried into the run runtime. The records do not say why.

**Next.** June is the widest the architecture ever was ([architecture-evolution.md](architecture-evolution.md), stages A and B). Almost every later step narrows or secures something built here; the graph-native run model stayed the spine of the final tree.

## July 2026 — Graph API, serve API, mixture-of-agents, architecture records

**Problem.** The dashboard had to become a product surface, and a runtime that served requests needed an authority model. By mid-month the question had changed from "which features" to "what evidence would let a feature be trusted".

**Built.**
- 2 July *Productise the dashboard and add provider settings* `573b373`.
- 4 July *Harden the graph API and dashboard request handling* `8dd0421`: a server-only Graph API with version check and active-run lock, and a 1,057-line test file. The page never called it.
- 7–8 July *Add the mixture-of-agents node strategy* `f971824` and *Add an OpenAI-compatible serve API…* `59ee539`.
- 12–19 July *Write the canonical architecture and Phase 0 closure records (ADR-001, ADR-002)* `33d1ea9` (12 original commits). ADR-001 sets one identifier authority and splits evidence memory from preference memory; ADR-002 sets the evidence a Phase 0 closure must produce, including kill-point crash-recovery tests. See [docs/adr/](../adr/README.md).

Explored on branches that were not merged: learned model routing, a recursive-orchestration schema and bridge, an architecture freeze and its enforcement, crash-recovery and retry-accounting designs, a first round of execution-id and output-path hardening, and a local deployment bootstrap.

A 4 July end-to-end walk-through stopped before any model call because no API key was present; its report says it is not a go or no-go ([real-harness-experiments](real-harness-experiments.md), entry 7). The July records set evidence bars rather than proving anything.

**Problems found.** The serve API and mixture-of-agents were features with no stated authority model, and the Graph API had no UI. ADR-004's revision table dates six revisions to 19–31 July, but Git has the file only from 1 August.

**Why it changed.** Mixture-of-agents was hard-disabled on 8 August, the serve launcher was closed on 6 September, and learned routing was never merged. The commit subjects are the only record of the reasons.

**Next.** The July records fixed the vocabulary of the S1 programme: threat boundary, evidence, closure. Feature work on the main line nearly stopped after 11 July.

## August 2026 — security and authorization governance, executor identity, feature convergence

**Problem.** The fixes of the month name what was wrong with the earlier code: authority was mostly implied. Audit repair was not truthful about what it changed, output paths were guarded lexically, workspace cleanup was a forced recursive delete, deliverables were recognised by file name, and policy-decision resolution could fall back to a default.

**Built.**
- **S1 (1 August)**, about fifty original commits landing together under the threat boundary of **ADR-004** (cooperative same-user local filesystem, controls C1–C20, test obligations T1–T17): *S1: make audit, policy, output and cleanup authority fail closed* `bf9c826`, *…workspace authority, scoped outputs, platform capability record* `e63b5d8` (with a 42-unit traceability matrix), *…close fresh-review findings* `79a0ab4`.
- **2 August** *Security corrective: authenticate serve and dashboard mutation routes* `361aa0d`: every write route needs same-origin, a credential and a request header. A separate review round proposed eleven fixes on their own branches the same day (path hijacking in the browser opener, plan-bypassing node execution, unauthenticated control events, untrusted learned patterns, MoA and checkpoint bypasses, a null-origin CSRF).
- **3–11 August** *Bind project policy and executor identity; hard-disable unsafe features* `d6643ab`: a frozen demo capability profile that hard-disables MoA, checkpoint resume and learned-pattern reuse, and fail-closed audit integrity. Executor identity (canonical path plus SHA-256, checked again before spawn) under **ADR-006**: *Bind executor identity to execution decisions (ADR-006)* `155ca08`. *Add recursive orchestration contracts* `e8d5629`: validation without a run path.
- **14–16 August** *Add the plan approval gate* `f0facba`, *Add contract-based deterministic assignment engine* `a7e0305`, *Govern reviewer authority and persist verification evidence* `2708023`.
- **23–28 August** converged verification projections with historical-compatibility tests `28cb995`; a readiness doctor and an alpha pass over product claims `8797cc8`; a governed agent-invocation boundary routing the Spec Agent, the Plan Agent and the Audit Judge through one Claude Code adapter `331e5e0`.

The S1 commit messages record a traceability matrix, mutation testing of the guards, fault injection for unsupported platform paths and a fresh-context review closed the same day. Test files grew from 113 to 181 and modules from 57 to 87. The same-user race between verification and `execve` was accepted as a documented residual in ADR-006 and never claimed closed.

**Problems found.** A 23 August commit message calls the global plan file a process-global file with no run identity, a disconnected governance surface. The editor stopped working on 2 August (its page sends no request header) and its controls were removed on 25–26 August; no record shows whether the breakage was intended or noticed in between. Checkpoint resume and the hidden fan-out rules could bypass approval and audit paths; for checkpoint resume this rests on a commit subject only.

**Why it changed.** A feature that could not be shown to respect the authority model was disabled in code rather than left half-guarded: MoA, checkpoint resume, execution resume and learned-pattern reuse by constants (8–9 August); an approved decision cannot carry a non-Claude executor (25 August). The records give no reasons beyond the commit subjects; the principle is discussed as R-9 in [engineering-decisions.md](engineering-decisions.md).

**Next.** Claude Code remained the only reachable executor, and the authority records (decision, executor identity, verification state) became the primitives September's human governance wraps. A 5 September baseline froze "one harness, one governed pass".

## September 2026 — plan approval as human governance, dashboard, artifact verification

**Problem.** Approval, cancellation and acceptance existed as CLI paths, and the dashboard had to become a control surface without inventing authority of its own. A plan approval gate already existed from 15 August; September makes it, with cancellation and acceptance, one recorded primitive shared by CLI and dashboard.

**Built.**
- 6 September *Enforce planner, capability and workspace authority; converge dashboard live state* `1f044bf`: the orchestrate skill leaves the plugin manifest and the serve launcher is closed ("not a supported Public Alpha execution entrypoint").
- 17–22 September *Complete human governance (ADR-007): approval, cancellation, acceptance* `b338c2b`: unified approval and dispatch ownership, admission-blocking auditable cancellation, dashboard governance controls, attribution provenance, evidence-bound acceptance, `aegis governance-status`; **ADR-007** with parity rules R1–R7 and packages G0–G7.
- 22–28 September *Spec replies, browser run creation and operator sessions* `9166729`, including the fix that finally gave the Spec Agent its prompt and output schema (22 September); a test-toolchain migration for dependency advisories `e060de2`; gated tasks bound to plan approval and explicit repository targeting `741e621`.
- **30 September** *Bind review to declared artifact snapshots* `90af45f`: for an implement node of a version 3 plan the LLM Judge reviews the exact bytes of the node's approved declared artifacts instead of the worker's response.

Cross-process tests cover admission and cancellation, and a real headless-browser acceptance run used fixture-generated state with a negative control (no model). Test files grew from 181 to 227 and modules from 87 to 107. A real-host spec-refinement run answered in prose because the model had received neither prompt nor schema; a commit message and change-log entry say so, and nothing else about the run is recorded ([real-harness-experiments](real-harness-experiments.md), entry 6).

**Problems found.** The label "ADR-007" was used twice: an unmerged branch used it on 12 August for a recursive-identity record, and the human-governance ADR-007 entered Git on 17 September. Only the second is in this repository. Review bound to the worker's response proved too weak a subject; "the worker response is a claim, not evidence" became the rule for implement nodes with declared artifacts.

**Why it changed.** `aegis run` refused autonomy flags from 25 September, since they had no effect on governed execution. The records do not say why autonomy was never carried into the run runtime.

**Next.** The September primitives are the surface that October's pre-alpha closure and truthfulness work narrowed.

## October 2026 — real harness experiments, Codex and DeepSeek, cross-harness delegation, 4.0.0 preview

**Problem.** The product claimed more than it could show, and other harnesses were becoming credible workers. October first ties claims to evidence, then opens the harness boundary.

**Built.**
- 1–2 October *Define and close the pre-alpha release surface* `5319cf7`: plan and graph write routes answer HTTP 410; the `0.6.0-prealpha.1` label is applied.
- 12–17 October, on a development branch that was never merged back to the main line: the interactive DAG inspector `096a82a`; verification, completion and cost claims scoped to evidence `f05901a`.
- 21–25 October *Record worker tool evidence and model identity; offline tool-action e2e* `8725bc9`.
- 25–29 October *Add Codex and DeepSeek workers behind verified profiles* `50a911a`; *Add governed harness-initiated delegation across Claude, Codex and DeepSeek* `ba5945c`, an `aegis_delegate` MCP tool with children confined to read-only text profiles; *Confine tool-less text nodes by default; R3 output contract gate* `8d9a7fe`.
- 29–31 October *Prepare the 4.0.0-preview.1 developer preview* `a5c1c02` and *Cut the v4.0.0-preview.1 public-source snapshot* `4c91502`, the latter made by a deterministic export tool.

**Real and offline runs.** Real-model use of the period is listed in [real-harness-experiments](real-harness-experiments.md), which grades each record. On 12 October, one real planning call and a human rejection (entry 8). On 13 October, one complete governed run on a toy repository with real Claude Code processes, workers requested as a Sonnet-class model and the review model as an Opus-class model, 30 audit events with a valid chain, and the toy project's five tests passing when the operator ran them afterwards (entry 9). On 27–29 October, one failed Claude Code to DeepSeek delegation (entry 1), six one-off text delegations (entry 2), a seven-task text chain whose planner and reviewer were deterministic stubs and whose approval was a script (entry 3), and two `dsh` text runs known only from commit statements (entry 4). Everything else of October, including the end-to-end tests through spawned `aegis` processes and the delegation and chain tests (test files 227 to 266), ran offline against stand-ins and is not real-model success.

**Problems found.** The 13 October run's own findings: the cost summary omitted the planning and review calls, the token total was recorded as zero, the approver is recorded as unknown, and a review accepted an unverifiable claim about `git status`. The 12 October rejection exposed a review claimed for a never-executed run (fixed 13 October). The R3 erratum of 29 October withdrew the reading of simulated reviews as Opus reviews.

**Why it changed.** The 29–30 October commits show simulated Judge reports as simulated everywhere, and the preview document set was narrowed. Work was paused at the end of the month; the reasons are in the README under "Why development stopped".

**Next.** The `4.0.0-preview.1` tree is the one exported as a source snapshot; November audits it.

## November 2026 — historical audit, publication preparation, correctness fixes, final convergence

**Problem.** Leave a readable, honest research record of a stopped project, and find out what the code actually does.

**Done.**
- 1–6 November, archive preparation: a narrower document set, project-wide wording corrections, an isolated offline test harness with a hash-pinned test plan, and a pre-publication review in a separate context, not a third-party review. Committed on 10 November as *Prepare the archive publication candidate* `9d3c7db`.
- 10–11 November, two source audits. The first read the whole tree; the second re-checked every finding in separate contexts and fixed a bounded set of defects with regression tests, one commit per finding: *fix(runtime): record an explicit UNVERIFIED audit record…* `ce518e1`; the DeepSeek delegation-title and ACP-message bounds `b7ba4e2`, `d2c29df`; the audit-log stale-lock refusal `b8cacac`; cancellation under the lifecycle lock `cd0da0b`; short writes `2e5e15f`; prototype-key node ids `7edfb4f`; read-tool denials for the no-tool roles `3200d60`; dashboard cookie and percent-escape fixes `622a249`, `9075eab`; and follow-ups on 11 November.
- 11 November, documentation close-out and publication preparation: restored references and ADRs `99ac3ad`, experiments summary `35b6fdb`, private pointers removed `6182bf3`, unused D3 modules and dead write handlers removed `e903837`, `cd359b6`, this history `144f009`, README and limitations revision `bbd8e2d`.
- **15 November correctness pass.** A bounded pass against the 15 November review fixed six items: **A1** one worker per DAG node (the hidden `parallel-split` and `debate` rules removed, a plan that annotates a multi-worker strategy rejected before approval, a governed dispatch of one refused before any spawn; independent DAG nodes still run in parallel); **A2** `aegis verify-chain --recover-torn-tail` keeps an unterminated, unparsable final audit-log fragment as key-authenticated evidence, truncates exactly those bytes and chains an `AUDIT_TAIL_RECOVERED` event, never re-signing the chain; **A3** `aegis run` reports execution, verification and acceptance separately and exits with status 3 when a run completed but is not verified (completed is not verified, and neither is accepted); **A5** a timed-out or over-limit Claude CLI worker is terminated (SIGTERM, then SIGKILL after 5 seconds) before its failure is recorded, descendant processes untracked; **A6** a failed static check projects `UNVERIFIED` (`precondition_failed_static`) instead of `SKIPPED`; **A17** worker output is decoded as one UTF-8 stream so a multi-byte character split across chunks is not corrupted. A5 and A17 live in `runClaudeCli` in `src/subagent-bridge.ts`. Commits: `f1b3bde` (the six fixes), `506397a` (convergence on one main line and removals), `e98ac12` (function splits) and `fa90f46` (failed-run exit status, `--open` test, multi-worker strategies removed), then one documentation commit.
- **16 November**: a legacy cleanup that removed the unused direct-API executors and the disabled checkpoint resume, a per-test time budget for one CLI test, and a documentation edit; then four corrections from a review of `114049d` (`77f929d`: the harness allow-list now binds an explicit harness pin, a malformed policy capability is read as a denial, node output is read from the selected project, and a judge layer the core holds unverified is shown as unverified), and an update of the totals in the documents; then a second set from the same review (`6b9d9b8`: confirmed exits for Codex and DeepSeek workers, request bodies decoded whole, non-object bodies answered with 400, an unsafe layout migration refused, stale target-directory wording corrected, and the home-directory guard made to hold through a symlink), with another update of the totals; then three final corrections (`ab43c52`: a plan in which two unordered implementation tasks declare the same file is refused, a keyword contradiction between outputs became an advisory, and a malformed security field rejects the policy file), with a last update of the totals; then a policy file whose root is not a JSON object is rejected instead of being read as an empty policy; and last, after a second review, workspace cleanup requires a token written at creation and a writer waiting for the audit lock retries an ordinary handover (`d8abe94`).
- **17 November**: an update of the totals in the documents.

**Test results.** The offline suite without the four browser files, against stand-ins: 266 test files, 5,678 cases, 5,676 passed, 0 failed, 2 skipped after the November fixes; a repeat at the close-out had one host-dependent failure (see [BUILD.md](../../BUILD.md) and [ARCHIVE_TEST_MATRIX.md](../../ARCHIVE_TEST_MATRIX.md)). After the 15 November remediation and consolidation (tree of `fa90f46`): 258 files, 5,547 cases, 5,545 passed, 0 failed, 2 skipped. After the legacy cleanup of 16 November, which removed 41 cases with the code they tested: 255 files, 5,506 cases, 5,504 passed, 0 failed, 2 skipped. After the review corrections of 16 November, which added 12 regression cases: 255 files, 5,518 cases, 5,516 passed, 0 failed, 2 skipped. After the second set, with 15 more cases: 255 files, 5,533 cases, 5,531 passed, 0 failed, 2 skipped. After the final corrections, with 27 more cases: 255 files, 5,560 cases, 5,558 passed, 0 failed, 2 skipped; with the policy root correction and six more cases, 5,566 cases, 5,564 passed, 0 failed, 2 skipped; with the workspace-cleanup and audit-lock corrections, three new files and 20 more cases, 258 files, 5,586 cases, 5,584 passed, 0 failed, 2 skipped. No real-model run of the final tree exists. The 15 November pass was re-tested with the full offline suite and reviewed separately (see BUILD.md); it was not re-audited as a whole. The five critical concerns reported for the v4 line stand as recorded in [KNOWN_LIMITATIONS.md](../../KNOWN_LIMITATIONS.md): one narrowed, one reduced, one by design (now visible as exit status 3), two unchanged.

**Problems found.** The audits' findings concentrate where the design is weakest: file locking and short writes, an execution id minted outside the lifecycle lock, a recovery path that restored tasks without an audit record, a dashboard cookie issued to a non-loopback host. The 15 November review added the six items above. Its other numbered items (A4, A7 to A16) are not recorded in any source used for this page, so nothing is said about them here.

**Why it closed.** The audits fixed what could be fixed with a regression test and recorded the rest as limits. This is the end of the record.
