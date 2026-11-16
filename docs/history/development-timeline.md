# Development timeline

Aegis was started by NovumOrbis in June 2026 and developed alone, with AI coding tools, until active development stopped in early November 2026. This page follows the project month by month, June to November. For each month it answers six questions: what problem was being worked on, what was built, what evidence shows it, what problems were found, why the work changed direction or a part was closed, and how that shaped the next month.

Written in November 2026 from the private Git history, the design records in [docs/adr/](../adr/README.md) and the November audit records. As a whole it is a retrospective, not a contemporary log; the labels below say which single statements are not.

## How to read the labels

Every claim carries one of three labels.

| Label | Meaning | How to check it |
|---|---|---|
| **[Contemporaneous record]** | A document or commit message written at the time (a design record, an ADR, a change-log entry, a commit message) says it | Read the cited file in this repository or the commit message in the curated history; private records are named only by short hash, date and subject |
| **[Git-verifiable]** | Derivable from the Git history itself: a date, a file, a test count, a module count, a diff | `git log`, `git show`, `git ls-tree`; [git-history.md](git-history.md) has the month-to-commit table |
| **[Later interpretation]** | A reading written in November 2026: a reason, a motive, a judgement about what a step meant | Treat as the author's reconstruction. Where a month's records are silent about a motive, the text says "not established" |

Commit hashes are of two kinds: titles in *italics* and plain 7-character hashes are commits of the curated public history (the 91 commits of this repository: 84 curated up to 11 November, five made on 15 November and two on 16 November); a hash introduced with "private" is an original commit of the private development repository, given only with its date and a short subject. Dates are those of the original commits ([git-history.md](git-history.md) explains how the curated commits carry them). A milestone commit stands for 1 to 30 original commits, so the counts below are not a measure of activity or quality.

## The year at a glance

| Month | Arc | Curated commits | Source / test files at month end¹ |
|---|---|---|---|
| June | A Claude Code plugin, then a standalone engine: PolicyGate, dashboard, canvas prototype, autonomy levels, memory, editable DAG, graph-native run model | 11 | 54 / 104 (30 June) |
| July | Graph API and productisation, a serve API and mixture-of-agents, then architecture records (ADR-001, ADR-002) | 5 | 57 / 113 (19 July) |
| August | The S1 security programme, executor identity, plan approval, deterministic assignment, reviewer authority, verification convergence, agent-invocation boundary | 14 | 87 / 181 (28 August) |
| September | Human governance (ADR-007), operator sessions, gated tasks, review bound to declared artifact snapshots | 6 | 107 / 227 (30 September) |
| October | Pre-alpha surface closed, truthful reporting, first real governed runs, Codex and DeepSeek workers, delegation, `4.0.0-preview.1` | 9 | 130 / 266 (31 October) |
| November | Stop, archive preparation, two source audits, publication, this history, and the 15 November correctness pass | 39 | 130 / 270 (11 November) |

¹ Non-test `.ts` files and `*.test.ts` files under `src/`, at the last curated commit of the month. [Git-verifiable]

The curated messages state 242 original first-parent commits from the first commit to the developer preview: 11 in June, 19 in July, 120 in August, 47 in September and 45 in October. [Git-verifiable; the count of 242 also matches the private development branch]

## Where the ideas came from

The overall design is the owner's own: a strong planner that settles the goal with the user, small bounded tasks for workers in native harnesses on models suited to each task, review by a different model, results flowing back into planning, a canvas over several projects, project and global experience, autonomy modes, and later collaboration with a separate model-intelligence project (AMI) and work beyond software. The README lists each part with what was built of it. How far the repository can date each part:

| Part of the design | First appears in the code or records |
|---|---|
| Plan Agent, DAG decomposition, deterministic scheduling, three-layer audit, HMAC audit log, pattern store, cost ledger, approval gates | 15 June 2026, the first commit (which already consolidates earlier work) [Git-verifiable] |
| Policy gate with model choice by risk and task type, including automatic fan-out rules for large tasks; local dashboard; checkpoint store | 20 June [Git-verifiable] |
| Multi-agent execution and the first project canvas (a read-only overview) | 21 June [Git-verifiable] |
| Autonomy levels, Spec Agent, checkpoint resume | 23 June [Git-verifiable] |
| Provider registry, experience memory, editable DAG | 27 June [Git-verifiable] |
| Graph-native runtime with human gates | 29 June [Git-verifiable] |
| AMI as a separate model-intelligence project | A code comment of 15 August reserves the model-information contract (`ModelIntelligenceSource`) for a future AMI source; a private architecture-baseline record of 5 September describes AMI as a separate project. No AMI source was built here [Contemporaneous record] |
| Re-planning from results across rounds; work beyond software | Described by the owner as part of the original design; no record in the repository describes them in more detail, and neither was built. Not verifiable from Git |

The June README listed six engineering principles and credited them to existing open-source projects (trust nothing and verify everything, a fresh reviewer on re-audit, cross-model adversarial review; deterministic scheduling and an HMAC-chained audit log; a three-layer quality check). Those credits are kept in the first commit. [Contemporaneous record] The projects named in the README under "Why development stopped" are cited in versions of early November 2026 as context for the decision to stop; they are not sources of the design. [Later interpretation]

## June 2026 — plugin, standalone engine, canvas prototype, autonomy, memory

**Problem.** One agent working through a whole project drifts, loses instructions in long contexts and checks its own work. The first idea was to put a planner, a deterministic scheduler and an audit trail around Claude Code's own sub-agents; a plugin driven from a chat session cannot hold policy, supervise several projects or outlive the session. [Later interpretation]

**Built** (curated hash, private hash, date, content; every row [Git-verifiable], pairs matched by date and subject):

| Date | Curated | Private | What |
|---|---|---|---|
| 15 Jun | *Import the Aegis Claude Code plugin…* `be31088` | P-03 (project foundation) | Plugin manifest, Plan Agent definition, four skills, CLI bridge; DAG decomposition, deterministic wave scheduler, sub-agent bridge over `claude -p`; zero-LLM static audit, LLM judge, consistency checker; remediation decisions, approval gates, cost ledger, replay, quality scoring, pattern store, strategy adapter; HMAC-chained JSONL audit log |
| 16 Jun | `c81d1ff`, `7f37b09` | P-04, P-05 | Audit pipeline wired into the bridge after every node; usage tracking and pattern extraction; audit and delivery hardening |
| 20 Jun | *Add the policy gate…* `23aae21`, `ab1794a` | P-01, P-06 | PolicyGate (concurrency ceiling, model by risk and task type, automatic `parallel-split` and `debate` strategies), local dashboard over the audit log, checkpoint store, an Omnigent executor; monitoring and replay views |
| 21 Jun | `020f41c` | P-07 | Multi-agent execution; "canvas" as a read-only overview of executions |
| 22 Jun | `1af20f0` | P-02 | Model tiering; a git worktree for each execution (not for each node) |
| 23 Jun | `f9bf5a4` | P-08 | Autonomy levels, Socratic Spec Agent, checkpoint resume API |
| 27 Jun | `d160d4f` | P-09 | Provider registry (several executors), two-layer experience memory, an editable DAG (add, delete and edit tasks and dependencies in a plan's review phase, saved to a global plan file) |
| 29 Jun | `a1459f7` | P-10 | Graph-native runtime: `PlanGraph`, `RunRecord`, run state machine with human gates |
| 30 Jun | `5f9370d` | P-11 | Spec-confirmation and failure-state stabilisation |

**Evidence.** The design records [policy-gate-and-model-selection](../design/policy-gate-and-model-selection.md) and [orchestration-runtime](../design/orchestration-runtime.md) [Contemporaneous record]. Test files grew from 15 to 104 and modules from 15 to 54 in the month [Git-verifiable]. The editor's server contract was covered by HTTP tests (nine, and from 29 June eight more); no test, screenshot or note of June or July exercised it in a browser, so it is a functional prototype, not a validated feature [Git-verifiable; the absence of a browser record is a statement about the records seen].

**Problems found, and what became of them.**
- The "canvas" of 21 June was only an overview. The editor of 27 June wrote a global plan file that the run-scoped runtime of 29 June never read, so from 29 June it edited a plan no `aegis run` executed. [Git-verifiable]
- The PolicyGate's fan-out rules (an implementation task estimated above 8,000 tokens became two parallel workers in one directory; a review task at risk L3 or higher became a three-round debate on one model) were not shown in the approved plan and not counted against the concurrency ceiling. They stayed until 15 November (see November). [Git-verifiable for their existence; the 15 November change log and known-limitations text state the effect: Contemporaneous record]
- Isolation, autonomy levels and checkpoint resume were built as prototypes and never carried into the run runtime. Why not: motive not established. [Git-verifiable for the absence]

**Effect on the next month.** June is the widest the architecture ever was ([architecture-evolution.md](architecture-evolution.md), stages A and B). Almost every later step narrows or secures something built here; the graph-native run model stayed the spine of the published tree. [Later interpretation]

## July 2026 — Graph API, serve API, mixture-of-agents, architecture records

**Problem.** The dashboard had to become a product surface, and a runtime that served requests needed an authority model. By mid-month the question had changed from "which features" to "what evidence would let a feature be trusted". [Later interpretation]

**Built.**
- 2 July *Productise the dashboard and add provider settings* `573b373` (private P-12). [Git-verifiable]
- 4 July *Harden the graph API and dashboard request handling* `8dd0421` (private P-13): a server-only Graph API with version check and active-run lock, and a 1,057-line test file. The page never called it. [Git-verifiable]
- 7–8 July *Add the mixture-of-agents node strategy* `f971824` (private P-14, plus a metadata normalisation commit) and *Add an OpenAI-compatible serve API…* `59ee539` (private P-15, P-16). [Git-verifiable]
- 12–19 July *Write the canonical architecture and Phase 0 closure records (ADR-001, ADR-002)* `33d1ea9` (12 original commits; private P-17 ADR-001, 12 July; P-18 ADR-002 first draft, 13 July). [Git-verifiable; the ADR texts: Contemporaneous record, see [docs/adr/](../adr/README.md)]

**Explored on branches that were not merged**, so absent from the curated history: learned model routing (private P-19, 7 July), recursive-orchestration schema and bridge (P-20, P-21, 11 July), external architecture research (P-22, 11 July), "irreversible" architecture-freeze and enforcement designs (P-23, P-24, 12 July), crash-recovery and retry-accounting designs (P-25, P-26, 12–13 July), a first round of execution-id and output-path hardening (P-27 to P-28, 14 July) and a local deployment bootstrap (P-29, 16 July). [Git-verifiable]

**Evidence.** ADR-001 (one identifier authority, the split between evidence memory and preference memory) and ADR-002 (the evidence a Phase 0 closure must produce, including kill-point crash-recovery tests). [Contemporaneous record] A 4 July end-to-end walk-through stopped before any model call because no API key was present; its report says it is not a go or no-go ([real-harness-experiments](real-harness-experiments.md), entry 7). [Contemporaneous record] The July records set evidence bars rather than proving anything. [Later interpretation]

**Problems found.** The serve API and mixture-of-agents were features with no stated authority model, and the Graph API had no UI. ADR-004's six revisions are dated 19–31 July in its own revision table, but the private repository holds the file only from 1 August (private P-30, "Revision 6"); the earlier revisions are not Git-verifiable. [Contemporaneous record for the table; Git-verifiable for the first commit]

**Why changed or closed.** Mixture-of-agents was hard-disabled on 8 August, the serve launcher was closed on 6 September, learned routing was never merged. Motives are given only by the commit subjects and are not established beyond them. [Git-verifiable]

**Effect on the next month.** The July records fixed the vocabulary of the S1 programme: threat boundary, evidence, closure. Feature work nearly stopped on the main line after 11 July; August follows from that. [Later interpretation]

## August 2026 — security and authorization governance, executor identity, feature convergence

**Problem.** The fixes of the month name what was wrong with the earlier code: authority was mostly implied. Audit repair was not truthful about what it changed, output paths were guarded lexically, workspace cleanup was a forced recursive delete, deliverables were recognised by file name, and policy-decision resolution could fall back to a default. [Contemporaneous record: the S1 commit subjects of 1 August]

**Built.**
- **S1 (1 August)**, about fifty original commits landing together under the threat boundary of **ADR-004** (cooperative same-user local filesystem, controls C1–C20, test obligations T1–T17): *S1: make audit, policy, output and cleanup authority fail closed* `bf9c826` (private tip P-31), *…workspace authority, scoped outputs, platform capability record* `e63b5d8` (P-32, a 42-unit traceability matrix), *…close fresh-review findings* `79a0ab4` (P-33). [Git-verifiable]
- **2 August** *Security corrective: authenticate serve and dashboard mutation routes* `361aa0d` (private P-34; Bearer auth P-35): every write route needs same-origin, a credential and a request header. A separate round of reviews with Codex proposed eleven fixes on their own branches the same day (path hijacking in the browser opener, plan-bypassing node execution, unauthenticated control events, untrusted learned patterns, MoA and checkpoint bypasses, a null-origin CSRF). [Git-verifiable]
- **3–11 August** *Bind project policy and executor identity; hard-disable unsafe features* `d6643ab` (P-36): a frozen demo capability profile that hard-disables MoA, checkpoint resume and learned-pattern reuse, fail-closed audit integrity. Executor identity (canonical path plus SHA-256, checked again before spawn), **ADR-006**: *Bind executor identity to execution decisions (ADR-006)* `155ca08` (P-37; ADR-006 text P-38, 10 August). *Add recursive orchestration contracts* `e8d5629` (P-39): validation without a run path. [Git-verifiable]
- **14–16 August** *Add the plan approval gate* `f0facba` (P-40), *Add contract-based deterministic assignment engine* `a7e0305` (P-41), *Govern reviewer authority and persist verification evidence* `2708023` (P-42). [Git-verifiable]
- **23–28 August** converged verification projections with historical-compatibility tests `28cb995` (P-43); a readiness doctor and an alpha pass over product claims `8797cc8` (P-44; narrowing commit P-45, 25 August); a governed agent-invocation boundary routing the Spec Agent, the Plan Agent and the Audit Judge through one Claude Code adapter `331e5e0` (P-46). [Git-verifiable]

**Evidence.** ADR-004 and ADR-006 [Contemporaneous record]. A traceability matrix, mutation testing of the guards, fault injection for unsupported platform paths and a fresh-context review closed on the same day (S1 commit messages) [Contemporaneous record]. Test files grew from 113 to 181 and modules from 57 to 87 [Git-verifiable]. The same-user race between verification and `execve` was accepted as a documented residual and never claimed closed (ADR-006). [Contemporaneous record]

**Problems found.** A 23 August private commit message calls the global plan file a process-global file with no run identity, a disconnected governance surface. The editor became inoperative on 2 August (its page sends no request header) and its controls were removed on 25–26 August; no record shows the breakage as intended or noticed in the interval. [Contemporaneous record; Git-verifiable] Checkpoint resume and the hidden fan-out rules could bypass approval and audit paths. [Later interpretation; the checkpoint wording rests on a commit subject only]

**Why changed or closed.** A feature that could not be shown to respect the authority model was disabled in code rather than left half-guarded: MoA, checkpoint resume, execution resume and learned-pattern reuse by constants (8–9 August); an approved decision cannot carry a non-Claude executor (25 August, private P-45). Motives beyond the commit subjects are not established. [Git-verifiable; the principle: Later interpretation, see R-9 in [engineering-decisions.md](engineering-decisions.md)]

**Effect on the next month.** One harness (Claude Code) remained the only reachable executor, and authority records (decision, executor identity, verification state) became the primitives September's human governance wraps. The 5 September baseline freezing "one harness, one governed pass" is this month's end state. [Contemporaneous record for the baseline; Later interpretation for the link]

## September 2026 — plan approval as human governance, dashboard, artifact verification

**Problem.** Approval, cancellation and acceptance existed as CLI paths, and the dashboard had to become a control surface without inventing authority of its own. A plan approval gate already existed from 15 August; September makes it, with cancellation and acceptance, one recorded primitive shared by CLI and dashboard. [Git-verifiable]

**Built.**
- 6 September *Enforce planner, capability and workspace authority; converge dashboard live state* `1f044bf` (private P-47): the orchestrate skill leaves the plugin manifest and the serve launcher is closed ("not a supported Public Alpha execution entrypoint"). [Git-verifiable]
- 17–22 September *Complete human governance (ADR-007): approval, cancellation, acceptance* `b338c2b` (P-48): unified approval and dispatch ownership (P-49, 17 September), admission-blocking auditable cancellation, dashboard governance controls, attribution provenance, evidence-bound acceptance, `aegis governance-status`; **ADR-007** with parity rules R1–R7 and packages G0–G7. [Git-verifiable; ADR text: Contemporaneous record]
- 22–28 September *Spec replies, browser run creation and operator sessions* `9166729` (P-50), including the fix that finally gave the Spec Agent its prompt and output schema (P-51, 22 September); a test-toolchain migration for dependency advisories `e060de2` (P-52); gated tasks bound to plan approval and explicit repository targeting `741e621` (P-53). [Git-verifiable]
- **30 September** *Bind review to declared artifact snapshots* `90af45f` (P-54, P-55): for an implement node of a version 3 plan the LLM Judge reviews the exact bytes of the node's approved declared artifacts instead of the worker's response. [Git-verifiable]

**Evidence.** ADR-007 [Contemporaneous record]; cross-process tests for admission and cancellation, and a real headless-browser acceptance run against fixture-generated state with a negative control (no model) [Contemporaneous record]. Test files grew from 181 to 227 and modules from 87 to 107 [Git-verifiable]. A real-host spec-refinement run answered in prose because the model had received neither prompt nor schema; a commit message and change-log entry say so and nothing else about the run is recorded ([real-harness-experiments](real-harness-experiments.md), entry 6). [Contemporaneous record]

**Problems found.** The label "ADR-007" was used twice: an unmerged branch used it on 12 August for a recursive-identity record (private P-56), and the human-governance ADR-007 entered Git on 17 September. Only the second is in this repository. [Git-verifiable] Review bound to the worker's response proved too weak a subject; "the worker response is a claim, not evidence" became the rule for implement nodes with declared artifacts. [Later interpretation of the 30 September commits]

**Why changed or closed.** Autonomy flags were refused by `aegis run` from 25 September (private P-57: no effect on governed execution); why they were never carried into the run runtime is not established. [Git-verifiable]

**Effect on the next month.** The September primitives are the surface that October's pre-alpha closure and truthfulness work narrowed.

## October 2026 — real harness experiments, Codex and DeepSeek, cross-harness delegation, 4.0.0 preview

**Problem.** The product claimed more than it could show, and other harnesses were becoming credible workers. October first closes claims to evidence, then opens the harness boundary. [Later interpretation]

**Built.**
- 1–2 October *Define and close the pre-alpha release surface* `5319cf7` (private P-58, P-59): plan and graph write routes answer HTTP 410; the `0.6.0-prealpha.1` label is applied. [Git-verifiable]
- 12–17 October, on a development branch that was never merged back to the main line: the interactive DAG inspector `096a82a` (P-60, 13 October); verification, completion and cost claims scoped to evidence `f05901a` (P-61, 17 October). [Git-verifiable]
- 21–25 October *Record worker tool evidence and model identity; offline tool-action e2e* `8725bc9` (P-62). [Git-verifiable]
- 25–29 October *Add Codex and DeepSeek workers behind verified profiles* `50a911a` (P-63); *Add governed harness-initiated delegation across Claude, Codex and DeepSeek* `ba5945c` (P-64), an `aegis_delegate` MCP tool with children confined to read-only text profiles; *Confine tool-less text nodes by default; R3 output contract gate* `8d9a7fe` (P-65). [Git-verifiable]
- 29–31 October *Prepare the 4.0.0-preview.1 developer preview* `a5c1c02` (P-66) and *Cut the v4.0.0-preview.1 public-source snapshot* `4c91502` (P-67), the latter made by a deterministic export tool. [Git-verifiable]

**Evidence, real and not real.** Real-model use of the period is recorded only in [real-harness-experiments](real-harness-experiments.md), which grades each record. In short: on 12 October one real planning call and a human rejection (entry 8); on 13 October one complete governed run on a toy repository with real Claude Code processes, workers requested as a Sonnet-class model and the review model as an Opus-class model, 30 audit events with a valid chain, and the toy project's five tests passing when the operator ran them afterwards (entry 9); on 27–29 October one failed Claude Code to DeepSeek delegation (entry 1), six one-off text delegations (entry 2), a seven-task text chain whose planner and reviewer were deterministic stubs and whose approval was a script (entry 3), and two `dsh` text runs known only from commit statements (entry 4). Everything else of October, including the end-to-end tests through spawned `aegis` processes and the delegation and chain tests in the tree (test files 227 to 266), is offline against stand-ins and is not real-model success. [Contemporaneous record, graded on that page]

**Problems found.** The 13 October run's own findings: the cost summary omitted the planning and review calls, the token total was recorded as zero, the approver is recorded as unknown, and a review accepted an unverifiable claim about `git status`. The 12 October rejection exposed a review claimed for a never-executed run (fixed 13 October). The R3 erratum of 29 October withdrew the reading of simulated reviews as Opus reviews. [Contemporaneous record]

**Why changed or closed.** The 29–30 October commits show simulated Judge reports as simulated everywhere, and the preview document set was narrowed. Work was paused at the end of the month (preservation drafts dated 31 October); the reasons are in the README under "Why development stopped". [Contemporaneous record; the stop decision as a cause: Later interpretation]

**Effect on the next month.** The `4.0.0-preview.1` tree is the one published; November audits it.

## November 2026 — historical audit, public curation, correctness fixes, final convergence

**Problem.** Leave a readable, honest research record of a stopped project, and find out what the code actually does. [Later interpretation]

**Done.**
- 1–6 November archive preparation outside Git (a narrower document set, project-wide wording corrections, an isolated offline test harness with a hash-pinned test plan, an AI-assisted pre-publication review in a separate context, not a third-party review): *Prepare the archive publication candidate* `9d3c7db`, committed 10 November. [Contemporaneous record: its commit message]
- 10–11 November two source audits. The first read the whole tree; the second re-checked every finding in separate contexts and fixed a bounded set of defects with regression tests, one commit per finding: *fix(runtime): record an explicit UNVERIFIED audit record…* `ce518e1`; the DeepSeek delegation-title and ACP-message bounds `b7ba4e2`, `d2c29df`; the audit-log stale-lock refusal `b8cacac`; cancellation under the lifecycle lock `cd0da0b`; short writes `2e5e15f`; prototype-key node ids `7edfb4f`; read-tool denials for the no-tool roles `3200d60`; dashboard cookie and percent-escape fixes `622a249`, `9075eab`; and follow-ups on 11 November. [Git-verifiable]
- 11 November documentation close-out and publication: restored references and ADRs `99ac3ad`, experiments summary `35b6fdb`, private pointers removed `6182bf3`, unused D3 modules and dead write handlers removed `e903837`, `cd359b6`, this history `144f009`, README and limitations revision `bbd8e2d`. [Git-verifiable]
- **15 November correctness pass.** A bounded pass against the 15 November review was made first on the `0.6.0-prealpha.1` code line of the private development repository. Its change log and known-limitations text record: **A1** one worker per DAG node (the hidden `parallel-split` and `debate` rules removed, a plan that annotates a multi-worker strategy rejected before approval, a governed dispatch of one refused before any spawn; independent DAG nodes still run in parallel); **A2** `aegis verify-chain --recover-torn-tail` keeps an unterminated, unparsable final audit-log fragment as key-authenticated evidence, truncates exactly those bytes and chains an `AUDIT_TAIL_RECOVERED` event, never re-signing the chain; **A3** `aegis run` reports execution, verification and acceptance separately and exits with status 3 when a run completed but is not verified (completed is not verified, and neither is accepted); **A5** a timed-out or over-limit Claude CLI worker is terminated (SIGTERM, then SIGKILL after 5 seconds) before its failure is recorded, descendant processes untracked; **A6** a failed static check projects `UNVERIFIED` (`precondition_failed_static`) instead of `SKIPPED`; **A17** worker output is decoded as one UTF-8 stream so a multi-byte character split across chunks is not corrupted. [Contemporaneous record: change log and documents of 15 November in an uncommitted working tree of the private line. **Not Git-verifiable on the 0.6.0 line:** no commit of this pass exists in the private history] The same fixes were then ported into this `4.0.0-preview.1` tree on 15 November, file by file (a three-way adaptation, not a merge or cherry-pick of the 0.6.0 line); in this tree A5 and A17 live in `runClaudeCli` in `src/subagent-bridge.ts` rather than in a separate `claude-cli-process` module. The port and the consolidation are committed in this repository on 15 November 2026: `f1b3bde` (the six fixes), `506397a` (convergence on one main line and removals), `e98ac12` (function splits) and `fa90f46` (failed-run exit status, `--open` test, multi-worker strategies removed), then one documentation commit. [Git-verifiable]

**Evidence.** The offline suite without the four browser files, against stand-ins: 266 test files, 5,678 cases, 5,676 passed, 0 failed, 2 skipped after the November fixes; a repeat at the close-out had one host-dependent failure (see [BUILD.md](../../BUILD.md) and [ARCHIVE_TEST_MATRIX.md](../../ARCHIVE_TEST_MATRIX.md)). [Contemporaneous record] After the 15 November remediation and consolidation: 258 files, 5,547 cases, 5,545 passed, 0 failed, 2 skipped. [Contemporaneous record, for the tree of `fa90f46`] After the legacy cleanup of 16 November, which removed the unused direct-API executors and the disabled checkpoint resume with their 41 cases: 255 files, 5,506 cases, 5,504 passed, 0 failed, 2 skipped. [Contemporaneous record] No real-model run of the final tree exists. The 15 November pass was not independently re-audited as a whole on the 0.6.0 line. Its port into this tree was re-tested with the full offline suite and reviewed separately (see BUILD.md). The five critical concerns reported for the v4 line stand as recorded in [KNOWN_LIMITATIONS.md](../../KNOWN_LIMITATIONS.md): one narrowed, one reduced, one by design (now visible as exit status 3), two unchanged. [Contemporaneous record]

**Problems found.** The audits' findings concentrate where the design is weakest: file locking and short writes, an execution id minted outside the lifecycle lock, a recovery path that restored tasks without an audit record, a dashboard cookie issued to a non-loopback host. The 15 November review added the six items above; no source seen for this page says what its other numbered items (A4, A7 to A16) are, so nothing is claimed about them. [Git-verifiable for the November commits; the rest: not established]

**Why changed or closed.** The audits fixed what could be fixed with a regression test and recorded the rest as limits. The 15 November pass was made on the private code line rather than the snapshot, so the two lines now differ on these points. [Later interpretation]

**Effect.** This is the end of the record. The curated history reconstructed from the private line stops at `bbd8e2d` (11 November); the five commits of 15 November and the two of 16 November were made directly in this repository with their real dates and carry the ported fixes, the consolidation, a legacy cleanup, a per-test time budget for one CLI test and this documentation.

## Corrections to earlier accounts, and open points

Differences between what an earlier reading said and what the sources show. [Git-verifiable unless noted]

1. *Graph runtime in July.* The graph-native runtime is of 29 June (`a1459f7`), not July. July brought the Graph API (4 July).
2. *Plan approval in September.* The plan approval gate is of 14–15 August (`f0facba`). September added the unified human-governance primitive, cancellation and acceptance (ADR-007).
3. *Parallel strategies in July.* The automatic `parallel-split` and `debate` strategies exist from 20–22 June; July added mixture-of-agents (7 July). MoA was disabled on 8 August; the other two were removed on 15 November.
4. *"Until 2 October the work landed on the private main line".* The private reference named `main` stops at 6 September; the September and early-October work lives on integration and corrective branches, and the remote main reference reaches 2 October and then 31 October. The October development branch was never merged back. The sentence is a simplification.
5. *ADR-004 revisions.* The revision dates 19–31 July are in the ADR text; Git has the file from 1 August.
6. *ADR number 007* was used for two different records (12 August and 17 September).
7. *Not verifiable here:* the private November audit commits (they live in a separate private audit branch not examined for this page; the curated commits `ce518e1` to `bbd8e2d` are the only Git evidence), the numbered items A4 and A7 to A16 of the 15 November review, and any recollection of the owner that Git does not record.

## Not in this history

Besides the branches named above, the private repository holds review and corrective branches (October), a frontend redesign experiment (17 August), a product-roadmap amendment and an integration branch for the accepted private alpha (6–9 September), and a set of preservation drafts that reached the private main line on 31 October and 1 November. None of them is part of this history.
