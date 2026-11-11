# Known limitations

Aegis is an experimental reference implementation whose active development has stopped. Do not use this research preview in production or as a security control. Five critical concerns were reported for the v4 source line. Two source audits in November 2026 re-checked each of them against the code and with offline tests; none was exercised against a real harness. Their state in this snapshot:

1. **Recovery bypassing the audit path: narrowed and recorded, not closed.** Checkpoint resume is disabled at compile time. Continuing an interrupted run with `aegis run <run_id>` (possible only when no task was in flight; otherwise the run is aborted) still does not review the tasks that finished before the interruption. Each such task that has no review record of its own now gets an explicit `AUDIT_UNVERIFIED` record with the reason `audit_not_run_after_recovery`, so the gap is stated instead of silent; the task is never shown as verified and is not reviewed later. Automatic re-review is not implemented and not planned (see "Future research / unimplemented vision" below). On such a run the cross-task consistency check covers only the tasks executed after the interruption.
2. **Judge conclusions do not gate completion: unchanged, by design.** When every task has completed, `EXECUTION_COMPLETED` is written whatever the static audit, the review model or a project check reported, and `aegis run` exits 0 either way (it also exits 0 when a task failed and the run stopped as `failed`). Review failures are projected as unverified, never as verified. A failed project check is recorded and displayed but does not change the verification state.
3. **Judge tool permissions: reduced, not proven.** Spec, Plan and review calls run in an empty temporary directory with no tool granted, and with explicit denials for write, shell, network, delegation and the built-in read tools (Read, Grep, Glob, LS, NotebookRead). Whether the Claude Code CLI enforces those denials, and whether a given CLI version has further tools outside the list, was not checked on a real CLI. `AEGIS_ROLE_NO_BUILTIN_TOOLS=1` requests removal of every built-in tool instead; it has never been run against a real CLI and may break structured output.
4. **Tail truncation of the HMAC audit log is undetected: unchanged.** `verify-chain` checks the chain from its first entry and has no external anchor, so removing the newest entries, or the whole file, leaves a chain that verifies. By default the key file sits in the same directory as the log.
5. **Approval is not bound to the target workspace: unchanged.** The target directory is bound to the run before approval and used fail-closed afterwards, but the binding is stored in the run record. It is not part of the approval evidence or of the hashed decision.

Additional limits include unverified responding-model identity, partial evidence coverage, cost data that is not billing evidence, and no general workspace sandbox. A build, test, approval record, or digest does not certify correctness. Real provider and end-to-end behavior require separate qualification; none was carried out for this snapshot. The real harness experiments on record were made on earlier source trees and are summarised, with their limits, in [docs/history/real-harness-experiments.md](docs/history/real-harness-experiments.md).

The historical CLI classification is Developer Preview / Restricted Research Preview. There is no operating-system sandbox. Claude Code is the default executor; additional text workers are experimental. No resume and no retry are supported by the preview workflow. Cancellation is cooperative. Clean Git is recommended, not enforced. A declared, historical snapshot is not current workspace equality; absence of sufficient evidence may be NOT_PROVABLE. Some review remains response-only. The plugin is not part of this preview. This snapshot is not a release; no tag or package exists.

The audit records what Aegis did, an excerpt of what each worker said and each review model's verdict. Tool calls are recorded only for workers. The ledger is not an OS-level trace, and without tool output it cannot establish tool effects.

**Tool use is recorded only as the worker CLI's own transcript.** Unsupported or missing transcript evidence is recorded as "transcript not available", never as zero calls. The review models have no tool record. This also applies to a worker that failed before its call was admitted. Model text is recorded as an excerpt and digest of each worker's response, and each review model's parsed verdict; a verdict is not an observed test run.

Historical pilot status: NOT_ESTABLISHED_FROM_REPOSITORY_EVIDENCE; outcome: NOT_RECORDED (in plain words: no pilot run and no pilot result is on record). Historical slice closure is not publication approval. No new pilot or human ratification is claimed by this archive.

## PA-4 constraints retained for archive readers

The run path edits the bound target in place, with no isolated workspace or implicit copy. Artifact review covers declared files captured when the task completed; other checks are response-only. Inspect `git diff`, `git diff --cached`, and `git status --untracked-files=all` independently; historical evidence cannot establish current working-tree equality.

Gated tasks and approval records do not establish authenticated operator identity or repair the five critical concerns above. No supported resume or retry workflow is added by this archive. MoA, general recursive agents and learned routing remain unqualified research goals; experimental bounded delegation does not establish them. The old Private Alpha demo and onboarding sequence are retired, not current acceptance evidence.

## Retained delivery experiment

`deliver()` is not reachable from the currently shipped public CLI or Dashboard entrypoints. Delivery Adapter is retained experimental research/library code, not a supported delivery capability. The archive does not promise file/Git/callback delivery as a public workflow. This static entrypoint observation is not an operating-system access-control guarantee; the implementation remains in the source for study.

## Further limits recorded in November 2026

These were found while auditing areas the first audit had not covered. They are not fixed.

- **The policy file is trusted as found.** An unsigned `policy.json` is accepted on every governed run. It cannot widen a task's tool capabilities, but it can add project checks (commands Aegis runs), delegation grants, an autonomy block, and pin Codex or DeepSeek workers. Removing the signature file, or restoring an older signed policy together with its signature, is not detected.
- **A cancelled run does not stop a running worker.** Cancellation is recorded and honoured between steps; the harness process of a task that is already running is not signalled (only delegated child processes are). If the process driving the run dies while a cancellation is open, the run stays in an unconfirmed-cancellation state.
- **A second terminal event is possible without a cancellation request.** Nothing prevents `ABORTED` being appended after `EXECUTION_COMPLETED` (or the reverse) by a caller that fails late; the run record and the lifecycle projection then disagree. No supported entry point is known to do this.
- **A run lock left by a crash can need manual removal.** If a process dies between creating the per-run lock file and writing its owner token, or the recorded process id has been reused, the lock is treated as held and is not recovered automatically.
- **`policy-eval` can differ from the run.** The planning-only preview applies failure-history tightening; the governed run does not.
- **Codex time-outs send one termination signal.** On time-out or output overflow the Codex worker process is sent SIGTERM once, without escalation or confirmation of exit.
- **DeepSeek delegation relies on the tool title.** A delegating `dsh` session is allowed exactly one kind of tool call, recognised by a single-token title that contains the delegation tool's name. This rule dates from November 2026 and was never run against a real `dsh`. The private records of October 2026 report delegations started from `dsh` on earlier code, but they do not record the title text; if a real title is not a single token, delegation from `dsh` is refused.
- **A missing response file skips review silently.** If a non-artifact task's saved response disappears between completion and the post-run audit, that task gets no review record.

## Future research / unimplemented vision

The original design contains directions that were never built. The README table "Original vision and what this snapshot contains" lists them (plan loop, isolation and integration of parallel work, repair after review, editable canvas, autonomy modes, experience fed into planning). Two concern recovery and are recorded here because they are the other half of critical concern 1:

- **Automatic re-review after recovery.** When `aegis run <run_id>` continues an interrupted run, tasks that completed earlier and have no review record are not reviewed. Reviewing them would require rebuilding each result from the audit log and calling the review model again after the plan was approved. Not implemented.
- **Review that is idempotent across sessions.** Review progress is not stored per task and per review layer in a form a later process can resume, so a continuing process cannot pick up a review that an earlier process started. Not implemented.

Development has stopped and neither is planned. They are open design directions, not conditions for this snapshot. The implemented behaviour stays as described in concern 1: an explicit `AUDIT_UNVERIFIED` record with reason `audit_not_run_after_recovery`, and no verified state for such a task.
