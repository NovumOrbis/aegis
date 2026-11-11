# Historical real-harness experiments

This page summarises what the private development records say about runs of Aegis against **real** agent harnesses and models. It was compiled in November 2026 from the private Git history and from the status, evidence-index and erratum pages written during development. No harness or model was run to write it, and nothing was added to the records.

Read it with three limits in mind:

1. **Every run below is historical.** Each was made on the source tree of its time, most of them on uncommitted working trees in October 2026. None was made on the code in this repository.
2. **The current snapshot was tested offline only.** The fixes of November 2026 and the complete test run recorded in [`../../BUILD.md`](../../BUILD.md) used stand-ins for every harness, the planner and the reviewer. No real-model acceptance of the current tree was carried out, and this page is not a substitute for one.
3. **The raw records are not here.** The run bundles (drivers, protocol traces, audit events, outputs) and the original Git history are held privately; the history in this repository is a curated rebuild without them ([git-history.md](git-history.md)). A reader of this repository cannot check any entry on this page.

## How strong each record is

| Grade | Meaning |
|---|---|
| **Raw record seen** | A captured artefact of the run exists in the private history and was inspected for this page |
| **Detailed record, raw data not seen** | A contemporaneous written record gives specifics (directions, attempts, counts, failure causes, corrections), but the raw bundle behind it was not available when this page was compiled |
| **Statement only** | One or a few sentences say the run happened; no artefact and no specifics. Treat as a historical claim that is not confirmed |

## Summary

| # | When | What ran | Harnesses and models, as recorded | Result, as recorded | Grade |
|---|---|---|---|---|---|
| 1 | 27 October 2026 | One Claude Code session calling the Aegis delegation tool over MCP, target a DeepSeek text consultation | Claude Code 2.1.201, parent model id `claude-sonnet-4-6`; `dsh` 0.2.1-rc.3 as the target, per the commit that added the capture | **The delegation failed** (`OUTPUT_CONTRACT_INVALID`) | Raw record seen |
| 2 | 27 to 29 October 2026 (inferred) | "R2": six one-off text delegations, one per direction between a Claude Haiku binding, Codex and DeepSeek | Claude Code, Codex CLI, `dsh` 0.2.1-rc.3. CLI versions of Claude Code and Codex, and exact model ids, are not recorded | Each direction recorded one completed delegation. Claude to DeepSeek completed only on the third attempt, after adapter changes between attempts | Detailed record, raw data not seen |
| 3 | 28 to 29 October 2026 (inferred) | "R3": a seven-task managed text chain, DeepSeek → Codex → DeepSeek → Haiku → Codex → Haiku → DeepSeek | As for 2 | **One completed run after three failed attempts.** Planner and reviewer were deterministic test stubs; approval was written by a script | Detailed record, raw data not seen |
| 4 | 27 October 2026 | Two text runs of `dsh` on a DeepSeek account, and one configuration dump, used to admit the DeepSeek text profile | `dsh` 0.2.1-rc.3; model not stated | No tool calls; every tool row disabled in the dump | Statement only |
| 5 | Before October 2026 | "One end-to-end run of the supported flow on a real host, with a real Claude Code CLI", reviewed internally | Claude Code; version, model, task and outcome not recorded | Not recorded | Statement only |
| 6 | September 2026 | A spec-refinement run in which the model answered in prose because it had received neither the prompt nor the output schema | Claude Code; version and model not recorded | **Failure**, later fixed | Statement only |
| 7 | 4 July 2026 | An end-to-end walk-through of an early direct-API version | None: the run stopped because no API key was present | **Blocked. No model was called** | Detailed record (of a blocked attempt) |

Dates marked "inferred" come from commit dates and the date of the erratum; the records carry no per-run timestamp.

## The entries

### 1. Claude Code 2.1.201 delegation capture (27 October 2026)

A stream-json transcript of one Claude Code 2.1.201 session was captured while a Claude parent called the Aegis delegation tool over MCP. The commit that added it says it comes from "the first real Claude Code → Aegis MCP → DeepSeek" text runs, which exposed parser gaps for the 2.1.201 stream format and for the updates a real `dsh` sends. The transcript ends with the delegated call failing on its output contract. It shows what a real 2.1.201 stream looks like and that this one delegation failed. It does not show a working delegation.

The private history holds the capture with paths and reasoning text already trimmed (11 records). **The copy in this repository, `src/test-support/claude-2-1-201-mcp-delegate.stream.jsonl`, is a structural sample, not a raw capture**: in November 2026 every session, message, request and tool-call identifier was replaced by a synthetic value, and session time, rate-limit status, cost and timings were neutralised. `src/f8-claude-2-1-201.test.ts` replays it.

Source tree under test: not recorded; an uncommitted tree shortly before the commit of 27 October 2026.

### 2. R2: six text delegations (October 2026)

A worker running in one harness asked a worker in another harness one bounded question through the delegation tool, once in each of the six directions between a Claude Haiku binding, Codex and DeepSeek. The evidence index written on 31 October 2026 lists eight run directories for these (three of them the attempts for Claude to DeepSeek), with file counts and a per-run event summary in which every direction has a recorded delegation success event.

What the same records say against reading too much into it:

- The runs called the node executor directly. There was no plan, no plan approval and no policy binding.
- They were text only. No file was read or written by a worker.
- They ran on uncommitted working trees.
- Model ids are the ids that were requested, not proof of which model answered. Cost for Codex and DeepSeek was not recorded.
- Tool activity for Codex and DeepSeek was recorded as not observed.
- A success event in a run's own log is not a verified pass. The reviewer who summarised the bundles had no key file and did not verify the HMAC chain.
- Raw Claude transcripts exist for five of the eight directories only.

Source tree under test: not a commit. Bounded by the commits of 26 to 29 October 2026 that introduced MCP delegation and the DeepSeek text profile.

### 3. R3: seven-task managed chain (October 2026)

A run driven through the run state machine passed a short text through seven workers on three harnesses. The records list four run directories: three failed attempts and one completed run.

- First attempt: the task wording tripped a hard policy floor and the Haiku worker refused.
- Second attempt: the Haiku worker refused a bare "reply with this line" instruction.
- Third attempt: the output contract rejected a typographic apostrophe changed to a plain one.
- Fourth attempt: all seven tasks completed and the output hashes matched the files.

The erratum the project wrote on 29 October 2026 corrects how this run may be cited:

- **The planner and the reviewer were deterministic test stubs.** The fifteen passing review rows of the completed run are simulated. The code of that time recorded the assigned reviewer model on those rows, so they looked like reviews by a Claude Opus model; they were not. Later code records such rows as `injected_test_transport`.
- **Plan approval was a file written by the driver script**, not a human decision. No human approval was observed in any of these runs.
- The input of two of the six hand-offs was observed directly in protocol traces. The other four are inferred from the outputs.
- The run used an uncommitted tree; one of the twelve files changed for it was refactored before commit. Text-task confinement was switched on by an environment variable.
- The bundle was protected by a plain SHA-256 list. That shows consistency, not tamper evidence. One development document says the HMAC chain of this run verified; the later evidence index says the chain was not verified by its reviewer. Treat it as not verified.

Source tree under test: not a commit. Bounded by commits of 29 October 2026.

### 4. DeepSeek text profile admission (27 October 2026)

Commit messages of that day say the DeepSeek text profile was admitted "by explicit operator authorization" on the basis of two real runs on a DeepSeek account with no tool calls and a real configuration dump with every tool row disabled, and that the first real text run had exposed a plan-mode tool, which was then disabled. No log, transcript or identifier accompanies these statements. The label `real` on that profile in the source is an operator's release decision recorded in code, not an independent qualification.

### 5. One internal end-to-end run (before October 2026)

A status page of the development line, written on 1 October 2026, says that one end-to-end run of the then-supported flow was performed on a real host with a real Claude Code CLI and reviewed internally, before verification was bound to captured files, and that it "is not published as public evidence". Nothing else is recorded: no date, version, model, task or outcome. The same page gives the pilot status as not established from repository evidence.

This sentence does not contradict the README's statement that no real end-to-end software task is on record. There is no record of a run in which real models planned, edited code, were reviewed and passed project checks; this entry is a claim that some run took place on a much earlier tree, with nothing to show what it did.

### 6. Spec refinement on a real host (September 2026)

A commit message and a change-log entry say that a real model answered a clarification round in prose because the spec prompt and output schema had not been passed to it, so every round was rejected. This is a defect found in a real run and then fixed. Nothing else about the run is recorded.

### 7. Early walk-through, blocked (4 July 2026)

A verification report for an early direct-API version records a clean install, build and test, a dashboard start, and a run that stopped at once because no API key was set. The report says the model-backed steps were blocked and that it is not a go or no-go. A companion investigation analyses a reported "review call returns 403" symptom from static reading and says the live response could not be captured. Neither is evidence of a completed real run.

## What none of these records show

- A run in which a real planner and a real reviewer worked together with Codex or DeepSeek workers.
- A real run through plan approval by a human.
- A real run that edited code, was reviewed and passed project checks.
- Which model answered any call, or what any call cost.
- Read/write profiles for Codex or DeepSeek on a real harness.
- Anything about the code after 31 October 2026, including every fix of November 2026: the role tool denials, the DeepSeek delegation title rule, the recovery record, the audit-log and dashboard fixes.

## Things that are not real-harness evidence

These exist in the tree or in the private history and are sometimes mistaken for it:

- `src/r3-managed-chain.test.ts`, `src/harness-delegation-e2e.test.ts`, `src/codex-worker-e2e.test.ts` and the fixtures under `src/test-support/`: spawned fixture processes that are never a model.
- The offline test results in `BUILD.md` and `ARCHIVE_TEST_MATRIX.md`: every harness is replaced by an inert stand-in.
- The words "verified model catalog" and "qualified" in source and commit titles: an operator-written, hash-pinned record, or test-evidence bookkeeping. Neither is a real-harness run.
- Build logs, browser screenshots and accessibility reports of the September 2026 dashboard work in the private history: a real browser against fixture-generated state, no model.
