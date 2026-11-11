# Development timeline

Aegis was started by NovumOrbis in June 2026 and developed alone, with AI coding tools, until active development stopped in early November 2026. Its first commit, of 15 June, already brings in earlier work: its change log lists internal stages up to 1.0.0, dated 14 June. This page follows that work in phases. Each phase names the problem of the time, what was built, how it was checked and what changed later; the commit titles in *italics* are the corresponding commits of this repository's curated history (see [git-history.md](git-history.md) for how that history was made). Dates are those of the original commits.

Written in November 2026 from the private Git history, the design records in [docs/adr/](../adr/README.md) and the November audit records. It is a retrospective, not a contemporary log.

| Phase | Dates | In one line | Source files / test files at the end¹ |
|---|---|---|---|
| 1 | 15–16 June | A Claude Code plugin: plan, schedule, audit, learn | 16 / 24 |
| 2 | 16–30 June | A standalone engine and a graph-native run model | 54 / 104 |
| 3 | 1–19 July | Dashboard productisation, a serve API, then architecture governance | 57 / 113 |
| 4 | 19 July – 11 August | The S1 security programme and executor identity | 73 / 147 |
| 5 | 11 August – 6 September | Authority for planning, assignment, review and verification; the pre-alpha | 93 / 191 |
| 6 | 17 September – 2 October | Human governance and artifact-bound verification | 109 / 231 |
| 7 | 12–31 October | Truthful reporting and several native harnesses | 130 / 271 |
| 8 | 1–11 November | Stop, archive preparation, two audits, publication | 130 / 270 |

¹ Non-test `.ts` files and `*.test.ts` files anywhere under `src/`, subdirectories included, at the last commit of the phase.

Until 2 October the work landed on the private main line. The October work (phase 7) was done on a development branch and never merged back; it reached publication through the 31 October export, and this history follows it there.

The phase numbers 1 to 8 on this page belong to this retrospective. The design records use "Phase 0", "Phase 1" and so on for stages of the private programme of the time (for example the "Phase 0" of ADR-002 and ADR-004 falls into phase 4 here); the two numberings are unrelated.

## Where the ideas came from

The overall design is the owner's own: a strong planner that settles the goal with the user, small bounded tasks for workers in native harnesses on models suited to each task, review by a different model, results flowing back into planning, a canvas over several projects, project and global experience, autonomy modes, and later collaboration with a separate model-intelligence project (AMI) and work beyond software. The README lists each part with what was built of it. How far the repository can date each part:

| Part of the design | First appears in the code or records |
|---|---|
| Plan Agent, DAG decomposition, deterministic scheduling, three-layer audit, HMAC audit log, pattern store, cost ledger, approval gates | 15 June 2026, the first commit (which already consolidates earlier work) |
| Policy gate with model choice by risk and task type; local dashboard; checkpoint store and resume | 20 June |
| Multi-agent execution and the first project canvas | 21 June |
| Autonomy levels, Spec Agent | 23 June |
| Provider registry, experience memory, editable DAG | 27 June |
| Graph-native runtime with human gates | 29 June |
| AMI as a separate model-intelligence project | First named in a private architecture-baseline record of 5 September; no code interface was built |
| Re-planning from results across rounds; work beyond software | Described by the owner as part of the original design; no record in the repository describes them in more detail, and neither was built |

The June README also listed six engineering principles and credited them to existing open-source projects: "trust nothing, verify everything", a fresh reviewer on re-audit and cross-model adversarial review (Metaswarm); deterministic scheduling and an HMAC-chained audit log (Bernstein); a three-layer quality check (patterns published by wshobson). Those credits are kept in that first commit. The projects named in the README under "Why development stopped" are cited in versions of early November 2026, as context for the decision to stop; they are not sources of the design.

## Phase 1 — a Claude Code plugin (15–16 June)

**Problem.** One agent working through a whole project drifts, loses instructions in long contexts and checks its own work. The first idea was to put a planner, a deterministic scheduler and an audit trail around Claude Code's own sub-agents.

**Built.** *Import the Aegis Claude Code plugin with its planning, scheduling and audit core* (15 June) holds the core of almost everything that followed: a plugin manifest, a Plan Agent definition (`agents/plan-agent.md`), four skills (`/aegis:orchestrate`, `audit-report`, `replay`, `learn`) and a CLI bridge the skills shell out to; DAG decomposition, a deterministic wave scheduler and a sub-agent bridge over `claude -p`; a zero-LLM static audit, an LLM judge and a consistency checker; remediation decisions, approval gates, a cost ledger, replay, quality scoring, a pattern store and a strategy adapter; and an append-only JSONL audit log chained with HMAC (key from the environment or a per-directory key file, never a built-in default). The next day *Wire the audit pipeline into the bridge* ran the three audit layers after every node and added token tracking and pattern extraction, and *Harden audit and delivery paths* tightened the audit log and the delivery paths, with tests.

**Checked by.** Unit tests (Vitest) from the first commit: 15 test files, 24 a day later.

**Later.** The plugin form was dropped from the public snapshot in October (the code stayed a CLI and a dashboard); the four skills and the Plan Agent file remain in the early commits of this history.

## Phase 2 — a standalone engine and a graph-native run model (16–30 June)

**Problem.** A plugin that drives sub-agents from a chat session cannot hold policy, supervise several projects or survive a closed session.

**Built**, one commit per step: a deterministic **PolicyGate** that caps concurrency and picks a model from task type and risk, together with a local **dashboard** over the audit log and a **checkpoint store** with resume (*Add the policy gate, risk controls and a local dashboard*, 20 June, with the design record [policy-gate-and-model-selection](../design/policy-gate-and-model-selection.md)); dashboard monitoring and replay views; **multi-agent execution** and a first **project canvas** (21 June); model tiering and per-node **git worktree isolation** (22 June); three **autonomy levels** (`full`, `guarded`, `manual` in the code; the owner's vision calls them Auto, Review Plan and Manual) and the Socratic **Spec Agent** (23 June); a provider registry with several executors, **experience memory** and an **editable DAG** (27 June); and finally the **graph-native runtime**: `PlanGraph`, `RunRecord` and a run state machine with human gates (*Add graph-native orchestration runtime and dashboard lifecycle*, 29 June, design record [orchestration-runtime](../design/orchestration-runtime.md)).

**Checked by.** Unit tests grew from 24 to 104 files in two weeks.

**Later.** This is the phase in which most of the original vision had a first implementation. Several of these parts were switched off or narrowed in August and September once their authority could not be shown (see Phase 4 and [engineering-decisions.md](engineering-decisions.md)).

## Phase 3 — productisation, a serve API, architecture governance (1–19 July)

**Built.** Dashboard productisation and provider settings; graph-API request hardening; a **mixture-of-agents** node strategy; an **OpenAI-compatible serve API** (7–8 July). Then, from 11 to 19 July, the main line received almost no code and a set of architecture records instead: **ADR-001** (canonical architecture, one identifier authority, the split between evidence memory and preference memory) and **ADR-002** (the evidence a Phase 0 closure must produce, including kill-point crash-recovery tests). *Write the canonical architecture and Phase 0 closure records* collects that period.

**Explored on branches that were not merged:** learned model routing (7 July), a recursive-orchestration bridge (11 July), an "irreversible" architecture freeze with skill-governance, plan-review and memory-protocol designs (12 July), runtime-invariant enforcement (12 July), external architecture research (11 July).

**Checked by.** An end-to-end walk-through on 4 July stopped before any model call because no API key was present ([real-harness-experiments](real-harness-experiments.md), entry 7). The July records set evidence bars rather than proving anything.

**Later.** MoA was disabled in August and the serve launcher was closed on 6 September; learned routing was never merged. The architecture records shaped the identifiers, the memory split and the evidence discipline of everything that followed.

## Phase 4 — the S1 security programme and executor identity (19 July – 11 August)

**Problem.** The fixes of this phase name what was wrong with the earlier code: authority was mostly implied. Audit repair was not truthful about what it changed, output paths were guarded lexically, workspace cleanup was a forced recursive delete, deliverables were recognised by file name, and policy-decision resolution could fall back to a default.

**Built.** A threat boundary first — **ADR-004**, cooperative same-user local filesystem, controls C1–C20 and test obligations T1–T17, drafted in six revisions between 19 and 31 July (per its revision table) and landed on 1 August — then the implementation, landed on 1 August as about fifty commits: *S1: make audit, policy, output and cleanup authority fail closed*; *S1: workspace authority, scoped outputs, platform capability record*; *S1: close fresh-review findings*. On 2 August a separate round of reviews with Codex proposed eleven security fixes on their own branches (path hijacking in the browser opener, plan-bypassing node execution, unauthenticated dashboard control events, untrusted learned patterns, MoA and checkpoint bypasses, a null-origin CSRF); in the same days the main line gained authenticated serve and dashboard mutation routes, one-time approval challenges and, on 8 August, a **frozen demo capability profile** that hard-disables MoA, checkpoint resume and learned-pattern reuse (*Bind project policy and executor identity; hard-disable unsafe features*). **Executor identity** (canonical path plus SHA-256, checked again before spawn; **ADR-006**) followed on 10 August.

**Checked by.** A traceability matrix of 42 units, mutation testing of the guards, fault injection for unsupported platform paths, and a fresh-context review whose findings were closed on the same day. Test files grew from 113 to 147.

**Later.** The same-user race between verification and `execve` was accepted as a documented residual, never claimed as closed (ADR-006).

## Phase 5 — authority for planning, assignment, review and verification (11 August – 6 September)

**Built.** Contracts for **recursive orchestration** with validation but no run path (11 August, still contracts only today); a **plan approval gate** (14–15 August); a contract-based, **deterministic assignment engine** with recorded reasons, bound into the PolicyGate (15–16 August); **governed reviewer authority**, persisted verification evidence and a judge separated from the candidate scorer (16 August); converged verification projections with historical-compatibility tests (23–24 August); a local **readiness doctor** and an alpha pass over product claims (25–26 August); a governed **agent-invocation boundary** that routes the Spec Agent, the Plan Agent and the Audit Judge through one Claude Code adapter with provenance (26–28 August); and enforcement of planner, capability and workspace authority with a converged dashboard live state (31 August – 6 September). On 5 September the product and alpha architecture baseline was frozen: one harness (Claude Code), one governed pass. The `0.6.0-prealpha.1` label, planned since August, was applied on 1 October.

**Checked by.** Test files grew from 147 to 191.

## Phase 6 — human governance and artifact-bound verification (17 September – 2 October)

**Problem.** Approval, cancellation and acceptance existed as CLI paths, and the dashboard had to become a control surface without inventing authority of its own.

**Built.** **ADR-007** (human governance UX, parity rules R1–R7: one core primitive per governance record, shared by CLI and dashboard) and its packages G0–G7: unified approval and dispatch ownership, admission-blocking auditable cancellation, dashboard governance controls, attribution provenance, evidence-bound acceptance records, `aegis governance-status` (*Complete human governance (ADR-007)*, 22 September). Then spec replies and confirmation from the CLI and the dashboard, browser run creation that survives restarts, operator sessions (24 September); a test-toolchain migration for dependency advisories (25 September); gated tasks bound to plan approval and explicit repository targeting (27–28 September); **review bound to snapshots of the declared artifacts** rather than to the worker's response (30 September); and a closed pre-alpha release surface (1–2 October).

**Checked by.** Cross-process tests for admission and cancellation; test files grew from 191 to 231. A real-host spec-refinement run in September answered in prose because the model had received neither the prompt nor the schema; it was fixed on 22 September ([real-harness-experiments](real-harness-experiments.md), entry 6).

## Phase 7 — truthful reporting and several native harnesses (12–31 October)

**Built.** An interactive DAG inspector (12–13 October); verification, completion and cost claims scoped to recorded evidence (14–17 October); a **tool ledger** of the tool calls a worker's own transcript reports, read-side model identity, and an offline tool-action end-to-end test through spawned `aegis` processes (21–25 October). Then other harnesses: a text-only **Codex** worker behind a verified model catalogue, a **DeepSeek** worker over ACP (`dsh`), execution profiles and multi-harness handoff (25–26 October); governed **harness-initiated delegation** through an `aegis_delegate` MCP tool, with Codex and DeepSeek children confined to read-only text profiles (26–28 October); tool-less text nodes confined by default and an output-contract gate (29 October); and the `4.0.0-preview.1` developer preview with a deterministic public-export tool (29–31 October).

**Checked by.** Offline tests (test files 231 to 271), and the only real-harness runs of the multi-harness code with a record of their own: one captured Claude Code 2.1.201 session in which a delegation to DeepSeek failed, six one-off text delegations between Claude, Codex and DeepSeek, one seven-task text chain that completed after three failed attempts with a stub planner and reviewer, and two `dsh` text runs used to admit the DeepSeek profile, known only from a short statement ([real-harness-experiments](real-harness-experiments.md), entries 1–4). All of them ran on working trees of that time, not on the code of the final snapshot.

## Phase 8 — stop, archive, audit, publish (1–11 November)

**Decision.** Work was paused at the end of October (preservation drafts are dated 31 October) and active development was stopped in early November; [README](../../README.md#why-development-stopped) gives the reasons. The goal changed from building a product to leaving a readable, honest research record.

**Done.** The developer-preview tree was exported as a public-source snapshot (*Cut the v4.0.0-preview.1 public-source snapshot*, 31 October). Archive preparation from 1 to 6 November narrowed the public documents, corrected wording across the project, added an isolated offline test harness with a hash-pinned test plan, and ended with an AI-assisted pre-publication review in a separate context, not a third-party review (*Prepare the archive publication candidate*). On 10 and 11 November two source audits ran: the first read the whole tree; the second re-checked every finding in separate contexts, fixed a bounded set of defects with regression tests (one commit per finding, from *fix(runtime): record an explicit UNVERIFIED audit record…* to *fix(dashboard): answer malformed percent-escapes…*, and follow-up fixes on 11 November), restored reference documents and ran the complete offline suite for the first time. A documentation close-out restored the design records and summarised the historical harness experiments. Private pointers were removed for publication, and this history was assembled.

**Checked by.** The complete offline suite without the four browser files, against stand-ins: 266 test files, 5,678 cases, 5,676 passed, 0 failed, 2 skipped after the fixes; a repeat at the documentation close-out gave 5,675 passed and 1 failed (a dashboard test that depends on the host's default browser), see [BUILD.md](../../BUILD.md) and [ARCHIVE_TEST_MATRIX.md](../../ARCHIVE_TEST_MATRIX.md). No real-model run of the final tree.

## Not in this history

Besides the branches named above, the private repository holds review and corrective branches (October), a frontend redesign experiment (17 August), a product-roadmap amendment and an integration branch for the accepted private alpha (6–9 September), and a set of preservation drafts that reached the private main line on 31 October and 1 November. None of them is part of this history.
