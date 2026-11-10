# Known limitations

Do not use this research preview in production or as a security control. The following five critical concerns were reported for the v4 source line and remain unresolved for this candidate; this preparation did not rerun security experiments or establish a fix:

1. Recovery may bypass the audit path.
2. Judge conclusions do not necessarily gate completion.
3. The judge has read-tool permissions, affecting reviewer isolation.
4. Tail truncation of the HMAC audit log may go undetected.
5. Approval is not bound to the target workspace.

Additional limits include unverified responding-model identity, partial evidence coverage, cost data that is not billing evidence, and no general workspace sandbox. A build, test, approval record, or digest does not certify correctness. Real provider and end-to-end behavior require separate qualification.

The historical CLI classification is Developer Preview / Restricted Research Preview. There is no operating-system sandbox. Claude Code is the default executor; additional text workers are experimental. No resume and no retry are supported by the preview workflow. Cancellation is cooperative. Clean Git is recommended, not enforced. A declared, historical snapshot is not current workspace equality; absence of sufficient evidence may be NOT_PROVABLE. Some review remains response-only. The plugin is not part of this preview. This snapshot is not a release; no tag or package exists.

The audit records what Aegis did, an excerpt of what each worker said and each review model's verdict. Tool calls are recorded only for workers. The ledger is not an OS-level trace, and without tool output it cannot establish tool effects.

**Tool use is recorded only as the worker CLI's own transcript.** Unsupported or missing transcript evidence is recorded as "transcript not available", never as zero calls. The review models have no tool record. This also applies to a worker that failed before its call was admitted. Model text is recorded as an excerpt and digest of each worker's response, and each review model's parsed verdict; a verdict is not an observed test run.

Historical pilot status: NOT_ESTABLISHED_FROM_REPOSITORY_EVIDENCE; outcome: NOT_RECORDED. Historical slice closure is not publication approval. No new pilot or human ratification is claimed by this archive.

## PA-4 constraints retained for archive readers

The run path edits the bound target in place, with no isolated workspace or implicit copy. Artifact review covers declared files captured when the task completed; other checks are response-only. Inspect `git diff`, `git diff --cached`, and `git status --untracked-files=all` independently; historical evidence cannot establish current working-tree equality.

Gated tasks and approval records do not establish authenticated operator identity or repair the five critical concerns above. No supported resume or retry workflow is added by this archive. MoA, general recursive agents and learned routing remain unqualified research goals; experimental bounded delegation does not establish them. The old Private Alpha demo and onboarding sequence are retired, not current acceptance evidence.

## Retained delivery experiment

`deliver()` is not reachable from the currently shipped public CLI or Dashboard entrypoints. Delivery Adapter is retained experimental research/library code, not a supported delivery capability. The archive does not promise file/Git/callback delivery as a public workflow. This static entrypoint observation is not an operating-system access-control guarantee; the implementation remains in the source for study.
