# History

Independently developed over several months in 2026, Aegis originally envisioned multi-agent, multi-model and multi-harness work with human decisions and independent evidence. The Claude Code-only 0.6 pre-alpha was a stage-specific single-harness MVP. The v4 preview continued the broader multi-harness direction with limited experimental workers. Active development stopped in early November 2026. The owner's stated reason is that orchestration which once needed a separate layer was becoming part of the vendors' own agent products, so that building one independently became less necessary, while the cost of adapting to and validating several harnesses remained. It is not a judgement that multi-agent orchestration lost its value. The repository is kept as an experimental reference implementation. See the README for related independent projects.

## Engineering history

The Git history of this repository was rebuilt in November 2026; [docs/history/git-history.md](docs/history/git-history.md) describes how. [docs/history/development-timeline.md](docs/history/development-timeline.md) tells the story of the project month by month.

## PA-4 archive migration

The source for this compatibility migration is the retained `src/pa4-private-alpha-onboarding.test.ts` as it stood in Stage 2.1, an earlier preparation round (that version of the file is not part of this repository). It is a test-source reference, not a republication of excluded private documents. Its six documentation cases are mapped below; runtime, CLI, doctor, governance and Dashboard checks remain active without weakened assertions.

| Historical assertion group | Archive disposition |
|---|---|
| Quick Start heading order, installation through live run/approval and inspection | The Private Alpha launch sequence is retired. README.md instead checks build-only reproduction and, since November 2026, publication-status invariants (at the time of this migration: paused status and pending independent review); live execution is not presented as qualified. |
| In-place target editing and absence of a workspace deliverable | Retained in README.md, ARCHITECTURE.md and KNOWN_LIMITATIONS.md. |
| Response-only versus historical declared-file verification; independent Git inspection | Retained in README.md, ARCHITECTURE.md and KNOWN_LIMITATIONS.md, without current/whole-workspace assurance. |
| API-key workaround prohibition and “No extra variables can be approved in this Alpha” | The API-key prohibition and child-environment safety boundary remain in README.md and SECURITY.md. The blanket Alpha wording is retired: the retained executor identity supports an explicit approved-environment binding, not arbitrary exported-variable authority. |
| A. Supported flow; B. Current safety boundaries; C. Known limitations; D. What not to do | The old four-part Private Alpha guide layout is retired. Topics map to README.md / ARCHITECTURE.md, SECURITY.md, KNOWN_LIMITATIONS.md and SECURITY.md / CONTRIBUTING.md respectively. No private guide is reintroduced. |
| Private Alpha demo sequence and Dashboard target/run-creation consistency | The demo sequence is retired. ARCHITECTURE.md retains a non-executing project-init example, in-place editing and local POST /api/runs scope; no demo success is claimed. |

The old `docs/private-alpha.md` and `docs/demo.md` remain excluded. Removing the obsolete launch layout from the current contract does not remove the safety topics or turn historical plans into delivered features.

## Stage 2.3 launcher-contract migration

This concerns the Stage 2.2 version of `src/executor-authority-binding.test.ts`, which is not part of this repository. Its C3-T3 production-transport check read a deliberately excluded standalone `bin/aegis-serve.js`, causing ENOENT. The archive version scans all retained JavaScript launchers (including local provisioning), verifies package entrypoint coverage and the removed launcher's absence, and keeps the runtime forwarding guard and every other injection/identity assertion. The old launcher remains excluded; this migration grants no new execution authority. See ARCHIVE_TEST_MATRIX.md for the bounded fixture results and remaining gaps.

## November 2026 remediation notes

A second audit round re-checked the first source audit, ran the complete offline suite for the first time, and made a bounded set of fixes, each with a regression test. Two document-contract changes belong to this history:

- `src/pa9-release-surface.test.ts` and `src/pa4-private-alpha-onboarding.test.ts` used to pin two candidate-stage status sentences of README.md and KNOWN_LIMITATIONS.md word for word. They now assert status invariants instead (development stopped; not a release; no roadmap or maintenance commitment; the README states that the reviews carried out are not a third-party security audit; no document presents a review, approval or ownership confirmation as established). The table above still describes the earlier migration; where it says the README checks "pending independent review", read "publication-status invariants".
- The detailed references `docs/ARCHITECTURE.md`, `docs/harnesses.md` and `docs/known-limitations.md` were restored from the development line after a claim-by-claim check against the source, with corrections. At that point design records, the change log and release-process documents of the development line were not restored; see the close-out notes below for the records restored afterwards.

## November 2026 close-out notes

After the two audit rounds the documentation was brought to its final state. No runtime code changed in this step.

- **Design records restored.** Five architecture decision records (ADR-001, 002, 004, 006, 007) and three design documents (`orchestration-runtime`, `policy-gate-and-model-selection`, `p0-b2-executor-identity-binding`) are reproduced under `docs/adr/` and `docs/design/` from the development line. Each starts with a note on its date, its relation to the current code, the differences found by reading the source, and the edits made for publication. See `docs/adr/README.md`. ADR-003, ADR-005, the change log, the roadmap and the release-process documents remain excluded; source comments that cite them point at documents that are not part of this repository.
- **Historical harness experiments summarised.** `docs/history/real-harness-experiments.md` lists the real-harness runs on record, with the strength of each record. All of them concern earlier source trees. The current tree was tested offline only.
- **Unimplemented directions recorded.** Automatic re-review after recovery and review that is idempotent across sessions are listed in the README and in KNOWN_LIMITATIONS.md as parts of the original design that were not built and are not planned.
- **Comment cleanup.** Source comments that pointed only at private records were reworded; the hashes of the thirteen test files touched this way were updated in `archive-test-plan.json` (see its `public_text_cleanup_note`).
- **Status wording.** The public documents describe the project as an experimental reference implementation whose active development has stopped. Earlier text in this file and in BUILD.md that says "paused", "candidate" or "Historical Research Archive" records how earlier preparation rounds described it. "Preview" in the documents refers to the internal `4.0.0-preview.1` stage of the code, not to an upcoming release.

## 15 November 2026 review corrections

A review of the source and of the Git history led to these documentation corrections. No runtime code changed.

- **Editable task graph.** The README, KNOWN_LIMITATIONS.md, `docs/adr/README.md` and `docs/history/engineering-decisions.md` (R-3) now say that an editable task graph existed as a prototype from 27 June 2026, how it worked, and how it ended. Earlier wording said or implied that it was never built, and gave a reason for its removal that no record of the time states.
- **Worker concurrency.** The README now describes `maxConcurrency` as an operator setting (1 to 10, default 3) with risk caps, in place of a fixed three.
- **Tasks that become several workers.** The split of large implementation tasks and the debate for high-risk review tasks were listed in the README and in KNOWN_LIMITATIONS.md. That statement is now historical: both rules were removed later the same day (see the next section).
- **Worktrees.** `docs/history/architecture-evolution.md` and `docs/history/development-timeline.md` said the June worktree isolation was per node; it was per execution.
- **AMI.** The development timeline now gives 15 August 2026 as the first mention of a future AMI source in the code.
- **Real runs.** `docs/history/real-harness-experiments.md` gains entries 8 and 9: a plan rejected by a person in the dashboard (12 October 2026) and one complete governed run on a toy repository with real components (13 October 2026). The README, `docs/history/verification-history.md` and the development timeline no longer say that no real end-to-end run is on record; they say that one small run on an earlier tree is, and none on the published tree.
- **Contemporary systems.** A new page, `docs/history/contemporary-systems.md`, gives dated context on comparable systems as read on 15 November 2026.
- **Further limits.** KNOWN_LIMITATIONS.md and the README list three more: a partial last line that blocks the audit log, a failed static check displayed as a review that was not required, and the shallowness of the static and consistency checks.

## 15 November 2026 engineering remediation

After the review corrections, six defects were fixed in code. Each fix has a regression test, and each was exercised offline only. The README section "November 2026 remediation" separates, for each item, the original implementation, the remediation and the current behaviour.

- **One worker per approved task.** The implicit rules that split a large implementation task in two and ran a high-risk review task as a debate were removed. Independent tasks still run in parallel up to the concurrency ceiling.
- **Exit status.** `aegis run` reports an `outcome` for a completed run and exits 3 when verification is `UNVERIFIED` or `UNKNOWN_LEGACY` (0 for `VERIFIED` or `SKIPPED`); a `failed` run exits 1. Review still gates nothing.
- **Failed static check.** Projected `UNVERIFIED` (`precondition_failed_static`), not `SKIPPED`.
- **Torn audit-log tail.** `aegis verify-chain --recover-torn-tail` removes only an unterminated, unparsable final fragment, with authenticated evidence and a chained event. Whole-entry truncation is still undetected.
- **Time-outs.** A Claude Code worker is sent SIGTERM, then SIGKILL after 5 seconds, and the failure is recorded after it exited. The Codex worker is unchanged.
- **Output decoding.** Claude Code worker stdout and stderr are each decoded as one UTF-8 stream in every mode (before, only stdout in transcript mode was).

## 15 November 2026 consolidation

After the remediation, code with no production caller was removed or narrowed, and duplicated authorities were merged. Each change kept or added guard tests; the whole offline suite was rerun (BUILD.md) and the combined diff was reviewed separately.

- **Removed, no production caller:** `src/serve-handler.ts` (`aegis serve` still fails closed with the same message), `src/approval-gate.ts` (plan approval is `src/plan-approval.ts`), the `deliver()` adapters of `src/delivery-adapters.ts` (its path guards, protected writer and lock remain), `SubAgentBridge.startExecution`, `completeExecution` and `createBridge`, and the executor fallbacks of `src/execute-node.ts` (`resolveExecutor`, the non-Claude registry branch and the CLI-to-API fallback), which only an ungoverned call could reach. An enforced call with no constructed executor now fails closed with `executor_unavailable`.
- **One model catalog:** the Anthropic entries of `src/provider-registry.ts` are derived from `src/model-intelligence/catalog.ts` (the provider table's Haiku id had drifted to `claude-haiku-4-5`); one `inferModelTier` replaces three substring helpers.
- **One badge rule:** canvas and dashboard use `badgeFromScore` from `src/quality-scorer.ts` instead of their own copies.
- **Dashboard:** handlers that were identical in the detail and canvas servers (output streams, capabilities, checkpoint list) are shared; `/approve` and the challenge routes stay separate because their checks differ by mode. The detail page's checkpoint list called a route that did not exist and now calls the run-scoped one. Torn-tail maintenance records no longer appear as a run on the canvas, and the feed no longer describes a failed static check as "not required".
- **Build:** test fixtures under `src/test-support/` and `src/test-*-fixtures.ts` are no longer compiled into `dist/`.
- **Large functions split.** `executeNodeInternal` (`src/execute-node.ts`, about 966 lines → about 150), `runWaves` (439 → 37) and `runPostWaveAudit` (467 → 36) in `src/orchestration-runtime.ts`, and the dashboard's `runDetailMode` and `runCanvasMode` (about 850 and 950 lines → about 25 each) now read as their main line over named stage functions in the same file. Code was moved, not rewritten: the order of audit records, lock and lease steps, spawns and route checks is unchanged, and test counts were identical before and after each split; a separate review found no behaviour change.
- **Multi-worker strategies removed.** `SubAgentBridge.executePlan` with its parallel-split, pipeline, debate and mixture-of-agents runners, `src/merge-agent.ts`, `src/alignment-scorer.ts`, `src/scope-validator.ts`, split-pattern learning and the plan builder's strategy defaults had no reachable caller once a governed node could run only one worker. They were removed with the tests whose only subject they were. A node that still carries a non-`single` strategy is refused in `src/execute-node.ts` before any worker is admitted or started, and recorded as `NODE_FAILED`; the `moa` capability flag stays, reported as disabled.
- **Exit status of a failed run.** `aegis run` exits 1 for a run that ends `failed` (before, 0 except for the missing-target refusal). The dashboard runner treats a non-zero exit as a failure only for a non-terminal run, so no second failure record is written.
- **Dashboard `--open` test.** The dashboard accepts a test-only `AEGIS_BROWSER_OPENER` (absolute path) in place of the platform opener, like the existing test-only idle-grace override; the `--open` idle-shutdown test uses a stand-in that records the URL, so a real browser tab can no longer keep the server alive. It failed about half the time on the untouched baseline and passed ten of ten after.

## 16 November 2026 legacy cleanup

A read-only survey of the remaining legacy modules was followed by a bounded removal of code proven unused; no supported behaviour changed.

- **Removed, no supported caller:** `src/claude-api-executor.ts` (no importer), `src/openai-executor.ts` and `getExecutorForHarness` in `src/harness-registry.ts` (test-only), and `SubAgentBridge.resumeFromCheckpoint` with the round helpers only it used (the `checkpointResume` capability is a compile-time `false`). Their dedicated tests went with them.
- **`aegis resume`** still lists checkpoint evidence; `--budget` is still validated and refused with `capability_disabled` (exit 2), now unconditionally, because no continuation code remains.
- **Smaller:** the dashboard no longer loads the pattern store it never used, the CLI no longer loads the Omnigent executor, an unused model-selection interface was removed, and the ungoverned test path in `execute-node` reads the Omnigent setting only where it uses it.
- **Kept on purpose:** PolicyGate, the assignment engine, the model catalog and tiering primitives, the harness adapter registry, `worktree-manager` (behind `aegis workspace`), the read side of the checkpoint store, the pattern store (behind legacy CLI commands) and the provider registry (pricing, display, validation). The provider and Omnigent routes that PolicyGate can still approve but execution always refuses are recorded in KNOWN_LIMITATIONS.md instead of being removed, because they are part of the persisted decision and policy formats.
- **Test time budget (separate commit):** `src/bin-spec-reply.test.ts` › "CLI confirmation refuses premature states without writes, then confirms exactly once" spawns the CLI twelve times in sequence, with no sleep or polling. It took about 1.5 s on an idle host and up to 5.2 s under load, past the 5 s default. It now has a 20 s budget of its own; its assertions, including exactly one `SPEC_CONFIRMED`, are unchanged.

## 16 November 2026 review corrections

Four corrections from a review of `114049d`, committed as `77f929d`. Each has regression cases (12 in all, in four existing test files) and was exercised offline only.

- **Harness allow-list.** `allowedHarnesses` is checked against the final harness of every node. A policy that pins `harness` to one its own allow-list excludes is refused; before, the pin won silently. A hint outside the list still falls back to `claude`.
- **Malformed capabilities.** A non-boolean entry under policy `capabilities` is read as a denial of that capability, and a non-object `capabilities` denies all four; before, the entry was dropped and the permissive default stayed. Other malformed policy fields are handled as before.
- **Node output and projects.** `GET /api/node/:id/output` resolves the selected project like the other execution reads, and the page sends the project; before, a request for another project could replay the startup project's output.
- **Unverified label.** The page shows a judge layer as unverified when the core holds it `UNVERIFIED`, even if the raw event is `AUDIT_PASS`. Records from before verification states existed are shown as before.

## 16 November 2026 review corrections, second set

Six more corrections from the same review, and one found while running the suite. Each has regression cases (15 in all, in eight existing test files) and was exercised offline only.

- **Codex time-out.** On time-out or output overflow the Codex child is sent SIGTERM, then SIGKILL after 1 second, and the failure is reported only after it exited, or says that its exit was not confirmed after 3 seconds. Before, one SIGTERM was sent and the failure reported at once. The stop-request path already worked this way; the three paths now share it.
- **DeepSeek exit after an answer.** When the ACP child has answered but has not exited within the confirmation window, a delegated call settles with the resource outcome `unknown`; before, it was recorded as `exited_and_closed`. The child is not sent SIGKILL.
- **Request bodies.** The dashboard decodes a request body across chunk boundaries, so a multi-byte character split between two chunks is no longer replaced; the 1 MB cap counts bytes. A body that is JSON but not an object (`null`, an array, a number) gets a 400 on the approval and challenge routes; before, `null` left the request without a response.
- **`aegis project migrate`.** The command refuses a flat layout that holds run records, graphs, decisions, specs or workspaces, and changes nothing; it does not relocate them, and before it moved the rest and left them unreachable. A layout with only the older files migrates as before.
- **Target directory wording.** `aegis project current`, `aegis doctor` and the dashboard said that with no target directory workers run in the current directory. A run is refused in that case; the text now says so. Two README sentences about the removed split workers are gone.
- **Home directory guard.** The cleanup guard compares the home directory in both its named and its resolved form, so a home reached through a symlink is refused too.

## 16 November 2026 final contract corrections

Three last corrections from the same review. Each has regression cases that fail on `e7c8ce2` and pass here; all were exercised offline only.

- **Declared artifact conflict.** Plan validation refuses a plan in which two implementation tasks with no dependency order between them, direct or through other tasks, declare the same file; the error names both tasks and the file. Tasks ordered by `depends_on` may still declare the same file. Before, both ran in the same directory and both captured subjects held the last writer's bytes. No isolation, merge step or run-time lock was added, and undeclared writes are not covered.
- **Consistency advisory.** A contradiction found only by keyword patterns ("pass" beside "fail", "no errors" beside "2 errors") is now reported under `advisories` and recorded on the consistency `AUDIT_PASS` or `AUDIT_FAIL` event; it no longer fails the layer, so two outputs that say "All tests passed, 0 failed" and "All tests passed" no longer leave a run `UNVERIFIED`. A missing or too-short upstream output and a broken file reference still fail it. Audit logs written before this change keep their recorded failures.
- **Policy security fields.** An explicitly supplied `capabilities`, `allowedHarnesses`, `allowedModels`, `requireApprovalForTypes` or `prePlanRiskFloor` (or its alias `pre_plan_risk_floor`) that is malformed rejects the whole policy file as `policy_malformed`, with the field path in the message. This replaces the earlier handling: a warning and the permissive default for four of them, and, since the first set of corrections, a denial for `capabilities`. An unknown capability name, an unknown node type and two spellings of the risk floor that disagree are rejected too. Valid values and absent fields mean what they did; other fields are still dropped with a warning when malformed.
- **Policy root value.** A policy file that exists but whose root is not a JSON object (`null`, an array, a string, a number) is rejected as `policy_malformed` by both loaders; before, it was read as an empty policy with a warning and the run continued on the defaults. An absent file and an empty object mean what they did.

## 16 November 2026 workspace cleanup and audit lock corrections

Two corrections after a second review, which reproduced both problems on Linux overlayfs. Each has regression cases; both were also run on overlayfs, where the tree of `0ac497f` fails and this one passes. Offline only.

- **Workspace generation.** `aegis workspace clean --force` recognised the workspace by device, inode, mode and owner. On overlayfs a directory deleted and re-created at the recorded path received the same numbers, and cleanup removed it with its new content. Creating a workspace now writes a random token into its root and records the token's SHA-256 in the `WORKSPACE_CREATED` event; cleanup, and the two checks that follow a Git sub-operation, require the root to hold that token. A root without it, a record without a token, and a marker that is a link, has a second hard link or holds another token are retained with the reason. No timestamp is used as identity. A workspace created before this change cannot be cleaned by the command and has to be removed by hand.
- **Audit lock handover.** A writer waiting for the append lock reads the current lock to judge whether it is abandoned. If the holder released it during that read and the next writer's lock received the same inode number, the waiting writer refused its append with an identity error. It now retries until the existing acquisition deadline. A changed audit directory, a lock that is not a regular file, a permission or I/O error, and any change to the lock the process itself holds are still refused. On overlayfs the tree of `0ac497f` lost 92 of 400 appends from ten ordinary writers to that refusal (three writers exited; the chain stayed valid); this tree recorded 400 of 400 in each of five runs.
- **Build path.** `npm run build` failed when the checkout path contained a space; the launcher now converts the compiler's URL with `fileURLToPath`.

