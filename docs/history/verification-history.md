# Verification history

How Aegis was checked over time, and how strong each kind of check is. Written in November 2026. The point of this page is to keep different kinds of evidence apart: a passing unit test, a fixture recorded from a real tool, a written note that a real run happened, and a run of the current code are not the same thing.

## Kinds of evidence, strongest first for the final tree

| Kind | Exists for the final tree? | Where |
|---|---|---|
| Offline test run of the final tree, complete, isolated, against stand-ins | **Yes**, November 2026: 266 files, 5,678 cases, 5,676 passed, 0 failed, 2 skipped (the four browser files excluded); a repeat at the documentation close-out had one host-dependent failure; repeats after the unused D3 modules were removed and after the unreachable dashboard write handlers were removed each gave 5,676 passed, 0 failed, 2 skipped; on 15 November 2026, after the remediation and the consolidation, 258 files, 5,547 cases, 5,545 passed, 0 failed, 2 skipped, and after the legacy cleanup of 16 November 255 files, 5,506 cases, 5,504 passed, 0 failed, 2 skipped, and after the review corrections of the same day 255 files, 5,518 cases, 5,516 passed, 0 failed, 2 skipped, after the second set 255 files, 5,533 cases, 5,531 passed, 0 failed, 2 skipped, after the final corrections 255 files, 5,560 cases, 5,558 passed, 0 failed, 2 skipped, after the policy root correction 255 files, 5,566 cases, 5,564 passed, 0 failed, 2 skipped, and after the workspace-cleanup and audit-lock corrections 258 files, 5,586 cases, 5,584 passed, 0 failed, 2 skipped; see BUILD.md | [BUILD.md](../../BUILD.md), [ARCHIVE_TEST_MATRIX.md](../../ARCHIVE_TEST_MATRIX.md) |
| Static checks: type-check, lint, build | **Yes**, at every November step | BUILD.md |
| Source audits in fresh contexts, with fixes and regression tests | **Yes**, two rounds in November 2026; internal, not a third-party audit | Audit-branch commits in this history, HISTORY.md |
| Browser tests (dashboard in a real browser) | **No.** Four files; one unplanned run in November had 33 of 39 cases pass and 6 time out; when the D3 modules were removed, the files were run on one machine before and after the removal; the failures on either side were start-up timeouts and timing-dependent checkpoint-display cases; when the unreachable dashboard write handlers were removed, a run before and after the removal, with Chrome's keychain prompt disabled, passed 39 of 39 on both (BUILD.md); not a qualification | ARCHIVE_TEST_MATRIX.md |
| Real harness and model runs of the current tree | **No** | — |
| Real harness runs of **earlier** trees | Historical only: runs up to October 2026, among them one complete governed run on a toy repository (13 October), and one attempt in July that was blocked before any model call; graded by how strong the record is | [real-harness-experiments.md](real-harness-experiments.md) |

## How the checks developed

**June.** Vitest unit tests from the first commit (15 test files on 15 June, 104 by 30 June), most modules with a test file of their own, the audit log, the scheduler and the policy gate tested most heavily. The three-layer audit pipeline (static, LLM judge, consistency) was itself the product's own idea of verification, run on worker output.

**July.** Evidence bars were written before more code: ADR-002 defined what closing Phase 0 would have to show (for crash recovery, a kill-point matrix with real `SIGKILL`). These bars were not met in the final tree; ADR-002's note says so. An end-to-end walk-through on 4 July was blocked before any model call.

**August.** The S1 programme added a 42-unit traceability matrix from findings to code and tests, mutation testing of the output guards (`scripts/mutation-output-guard.mjs`), fault injection for unsupported platform paths, and fresh-context review of the result. Verification became a recorded state of its own (`VERIFIED`, `UNVERIFIED`, `SKIPPED`), with historical-compatibility tests for old logs.

The dashboard's shipped code had been tested by loading `bin/dashboard.html` into a script context since late June; from late August those tests also ran the lifted functions on projections built from real audit events.

**September.** Governance tests across processes (run admission, cancellation races, dashboard sessions). Review was bound to snapshots of the declared files instead of the worker's answer.

**October.** An offline end-to-end tool-action test through spawned `aegis` processes; a fixture recorded from a real Claude Code 2.1.201 session (its provider identifiers were made synthetic in November), and compiled native stand-ins that let a spawned `aegis run` reach the Codex and DeepSeek paths without a network or a model; and the only real-harness runs of the multi-harness code with a record of their own (see [real-harness-experiments.md](real-harness-experiments.md)). Reports were rewritten so that a simulated judge is shown as simulated and cost coverage is shown as partial when it is.

**November.** For the first time the whole suite was run to the end, in an isolated environment with stand-ins for every harness, the planner and the reviewer, a private `HOME` and a short `TMPDIR`. The test plan pins the SHA-256 of every test file, so a recorded result can be tied to the exact test source. Each audit fix came with a regression test written to fail on the code before the fix.

## What is not known

- Whether Aegis produces good software with real models: one small real run on an earlier tree is on record, with no baseline, and none on the final tree.
- Whether the November fixes behave correctly with real harnesses: they were tested offline only.
- Browser behaviour of the dashboard.
- Anything about other platforms than macOS, multi-user use, or untrusted input beyond the same-user boundary of ADR-004.

## Intermediate commits

Commits before the final one were not re-built or re-tested in November 2026; their trees are the code of their time, and some need the tools of their time. The evidence above is about the final tree unless a row says otherwise.
