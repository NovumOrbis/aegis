# Historical real-harness experiments

This page summarises what the private development records say about runs of Aegis against **real** agent harnesses and models. It was compiled in November 2026 from the private Git history and from the status, evidence-index and erratum pages written during development, and extended on 15 November 2026 with entries 8 and 9 from private run records that the first compilation had not used. No harness or model was run to write it, and nothing was added to the records.

Statement kinds, as defined in [git-history.md](git-history.md): what a run record, an erratum or a commit message of the time says is a **[Contemporaneous record]**; a date, a commit or a file that Git shows is **[Git-verifiable]**; the grading below, the "inferred" dates and every sentence about what a run does or does not show are a **[Later interpretation]** of November 2026. A run counts as real-model use only where a source records that a real harness and model were called. Offline tests, stand-in transports and deterministic stubs are never counted as real-model success, whatever their names say. Where the records do not give a model identity, version, cost or approver, this page says so rather than filling it in.

By month (see [development-timeline.md](development-timeline.md)): July, one blocked attempt (entry 7); September, one failed spec-refinement round (entry 6); October, entries 8 and 9 (12 and 13 October) and entries 1 to 4 (27 to 29 October); no real-model run in June, August or November. Entry 5 has no date.

Read it with three limits in mind:

1. **Every run below is historical.** Each was made on the source tree of its time, most of them on uncommitted working trees in October 2026. None was made on the code in this repository.
2. **The current snapshot was tested offline only.** The fixes of November 2026, the 15 November correctness pass on the private code line (one worker per node, torn-tail recovery, exit status 3, time-out termination, UNVERIFIED for a failed static check, UTF-8 decoding) and the complete test run recorded in [`../../BUILD.md`](../../BUILD.md) used stand-ins for every harness, the planner and the reviewer. No real-model acceptance of the current tree was carried out, and this page is not a substitute for one.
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
| 8 | 12 October 2026 | A governed run stopped at plan approval, then rejected by a person in the dashboard | Claude Code as planner (one real planning call); no worker ran | **Rejected, as intended.** The rejection exposed a display defect, corrected the next day | Raw record seen (in the review of 15 November 2026) |
| 9 | 13 October 2026 | "C1-R1": one complete governed run on a toy repository, on a committed tree of a private corrective branch | Claude Code 2.1.201; planner and both workers requested as `claude-sonnet-4-6`, review model requested as `claude-opus-4-8` | **Completed.** One worker edited a source file and its test, a second task reviewed read-only, the review model returned passing verdicts for both, the consistency check passed; 30 audit events with a valid chain. Approval was given in the dashboard | Raw record seen (in the review of 15 November 2026) |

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

This entry is a claim that some run took place on a much earlier tree, with nothing to show what it did. The one end-to-end run that has a record is entry 9.

### 6. Spec refinement on a real host (September 2026)

A commit message and a change-log entry say that a real model answered a clarification round in prose because the spec prompt and output schema had not been passed to it, so every round was rejected. This is a defect found in a real run and then fixed. Nothing else about the run is recorded.

### 7. Early walk-through, blocked (4 July 2026)

A verification report for an early direct-API version records a clean install, build and test, a dashboard start, and a run that stopped at once because no API key was set. The report says the model-backed steps were blocked and that it is not a go or no-go. A companion investigation analyses a reported "review call returns 403" symptom from static reading and says the live response could not be captured. Neither is evidence of a completed real run.

### 8. Plan and human rejection (12 October 2026)

Source tree: a commit on a private corrective branch of 12 October (P-72, "polish DAG navigation and mobile layout"). [Git-verifiable]

A governed run was started on a real host, one real planning call produced a plan, and the run stopped at the approval gate. A person then rejected the plan in the dashboard, and nothing was executed. The rejection showed that the overview page claimed a review for a run that had never executed; that defect was corrected on 13 October. An earlier attempt on the same day was stopped on purpose before the goal was submitted, because submitting it would have caused a planning call that had not been authorised.

### 9. C1-R1: one complete governed run (13 October 2026)

Source tree: private P-73 (13 October, "prevent false review claims on pre-execution aborts"), the same change that the curated history carries in *Make the dashboard DAG inspector interactive* `096a82a`. [Git-verifiable]

This is the only record of a governed run that went from goal to completion with real components. It ran on a committed tree of a private corrective branch, in a clean clone, against a toy repository, with a call budget written down in advance and a process monitor.

- A real planning call returned a two-task plan. The plan was approved in the dashboard; the operator states that a person gave the approval, and the audit record binds it to the plan hash and the policy decision.
- The first worker, granted Read, Write and Edit, changed one source file and its test. The second, granted Read only, reviewed the result.
- The review model returned a passing verdict for each task: for the first on the captured declared files, for the second on the response only. The consistency check passed and `EXECUTION_COMPLETED` was written. The audit chain of 30 events verified.
- The operator ran the toy repository's tests after the run and all five passed. That was not an Aegis project check.

The record lists its own open findings, and they limit what the run shows. The cost summary left out the planning call and both review calls and was written before the reviews ran. The run's total token count was recorded as zero. The approver is recorded as unknown with a shared credential, so the log cannot prove which person approved. The review task claimed to have checked `git status`, which it had no tool to do, and the review model accepted that claim with a high score. The quality score reported the top grade although one task was verified on its response only.

It is one run of one small task, with no baseline and no repetition. It shows that the governed path could complete with real components on that tree. It does not show that the result was good because of Aegis, and it says nothing about the current tree.

**Raw records of entries 2 and 3.** The review of 15 November 2026 located the raw bundles of the R2 and R3 runs in private storage and found that their file manifest verifies. The protocol traces were not read line by line, so the grades above are unchanged.

## What none of these records show

- A run in which a real planner and a real reviewer worked together with Codex or DeepSeek workers.
- A real run whose human approver can be proven from the record. Entry 9 records an approval given in the dashboard by an actor the log does not identify.
- A real run that passed project checks run by Aegis (in entry 9 the tests were run by the operator afterwards), or more than one real run that edited code.
- Which model answered any call, or what any call cost.
- Read/write profiles for Codex or DeepSeek on a real harness.
- Anything about the code after 31 October 2026, including every fix of November 2026 and the 15 November correctness pass: the role tool denials, the DeepSeek delegation title rule, the recovery record, the audit-log and dashboard fixes.

## Things that are not real-harness evidence

These exist in the tree or in the private history and are sometimes mistaken for it:

- `src/r3-managed-chain.test.ts`, `src/harness-delegation-e2e.test.ts`, `src/codex-worker-e2e.test.ts` and the fixtures under `src/test-support/`: spawned fixture processes that are never a model.
- The offline test results in `BUILD.md` and `ARCHIVE_TEST_MATRIX.md`: every harness is replaced by an inert stand-in.
- The words "verified model catalog" and "qualified" in source and commit titles: an operator-written, hash-pinned record, or test-evidence bookkeeping. Neither is a real-harness run.
- Build logs, browser screenshots and accessibility reports of the September 2026 dashboard work in the private history: a real browser against fixture-generated state, no model.
