# Known limitations (detailed)

Aegis is an experimental reference implementation. Active development has stopped,
the repository is a curated source snapshot with a rebuilt Git history, there has never been a public
release, tag or package, and there is no roadmap or support commitment. It is
not production-ready and not a security control. The CLI help still prints
"Developer Preview / Restricted Research Preview"; that is a historical label,
not a release.

This file expands the short root [`../KNOWN_LIMITATIONS.md`](../KNOWN_LIMITATIONS.md),
which is authoritative and lists the five open critical concerns reported
for this source line (recovery path, Judge not gating completion, Judge read
permissions, audit-log tail truncation, approval not bound to the workspace).
Where this file and the code differ, the code wins. Security boundaries:
[`../SECURITY.md`](../SECURITY.md). Citations are `file:line` in this snapshot;
statements were checked by reading the source, not by running live agents.

## Scope and environment

- **Same-user, local, cooperative boundary.** Everything runs as one local
  user and assumes that user's other processes are cooperative. There is no
  operating-system sandbox and no multi-user boundary.
- **Host.** Intended for a local machine with Node.js 20 or newer
  (`package.json` `engines`), git, and a logged-in Claude Code CLI. It was
  developed on macOS; other platforms were not validated. Networks that need a
  proxy or custom CA for the Claude Code CLI are not supported, because proxy
  and loader variables are not passed to executor children
  (`src/subagent-bridge.ts`).

## Execution

- **Claude Code is the default executor; Codex and DeepSeek are experimental.**
  The Spec Agent, Plan Agent and Audit Judge run through the local Claude Code
  CLI. Workers run there too, unless the operator has qualified a text-only
  Codex or DeepSeek (dsh 0.2.1-rc.3 `text_consult`) worker in `policy.json`;
  see [`harnesses.md`](harnesses.md). Those workers have no write, shell,
  network or git authority and require an operator record. There is no
  direct HTTP-API execution on the governed path
  (`src/execute-node.ts:1190-1195`), no OpenAI-compatible server (`aegis serve`
  is a fail-closed stub, `bin/aegis.js` `cmdServe`; `bin/aegis-serve.js` does not
  exist), and no remote execution. Other provider names in the model catalog are
  metadata, not support.
- **A non-Claude worker is not demonstrated end to end.** Verified AI planning
  or review with non-Claude workers has not been exercised. Earlier private
  demonstrations are not part of this repository and cannot be reproduced from
  it (UNVERIFIED).
- **The plan is produced once.** There is no re-planning or repair loop: the
  planner is called once per run, and a rejected planner output aborts the run
  (`src/orchestration-runtime.ts,3110`).
- **Post-run review is recorded and does not gate completion.** After the
  waves finish, the static, Judge and consistency audits write `AUDIT_PASS` /
  `AUDIT_FAIL` events, and `EXECUTION_COMPLETED` is written regardless of those
  results (`src/orchestration-runtime.ts`). A failed verdict is not
  re-executed (`src/orchestration-runtime.ts`).
- **Parallel workers edit the same target directory in place.** Ready nodes run
  concurrently (default ceiling 3, lower for L3/L4 plans) with the project's
  registered target as their working directory; Aegis makes no copy, no
  isolated workspace, no per-worker snapshot and does not coordinate file-level
  edits (`src/orchestration-runtime.ts`, `src/execute-node.ts:1900-1909`,
  `src/policy-gate.ts`). Each approved node is one worker process; the
  implicit split and debate rules were removed on 2026-11-15. The standalone `aegis workspace` commands are
  not used by `aegis run`.
- **Model identity is request-asserted.** The recorded model id for a Codex or
  DeepSeek node is the id Aegis asked for. Claude's `message.model` is
  CLI-reported, not independently verified.
- **Cost is not billing.** Codex and DeepSeek cost is not recorded; Claude
  figures are client estimates from a static price catalog and the token counts
  the CLI reports. When a call reports no usage its tokens are marked
  estimated, and the cost summary records the coverage of measured usage
  (`src/execute-node.ts:1807-1815`, `bin/aegis.js:387-426`).
- **Tool activity of non-Claude workers is not observed.** For Codex and
  DeepSeek nodes the ledger records `unavailable: not_observed`; their
  text-only status rests on the launch confinement, not on an observed
  transcript (`src/codex-cli-adapter.ts:17`).
- **Trusted workspaces only.** Claude workers read only user-level settings,
  but the target repository is still visible to the worker. Your own user-level
  Claude settings and hooks are trusted and run with your privileges. Run Aegis
  only against repositories you trust.
- **Approval is not authenticated to a person.** File/CLI approval records a
  source label, not an authenticated actor. Approval is not bound to the target
  workspace (root `KNOWN_LIMITATIONS.md`, item 5).
- **Harness re-assignment is silent.** A `harness_hint` naming a harness that
  `allowedHarnesses` does not list is assigned to `claude`; no warning is
  emitted, and the result is visible only in the persisted policy decision
  (`src/policy-gate.ts`).
- **Codex refuses a workspace that has a `.codex` project config** under the
  default confinement, and user-level Claude settings and hooks are still
  trusted (see [`harnesses.md`](harnesses.md) section 9).
- **No Mixture-of-Agents (MoA), no pattern reuse, no recursive orchestration,
  no learned routing.** `moa`, `checkpointResume`, `executionResume` and
  `learnedPatternReuse` are compile-time `false` with no runtime switch
  (`src/capability-profile.ts:1-17`). Bounded `aegis_delegate` is the only
  delegation, at depth 1.
- **No resume and no retry.** Checkpoints may be listed as evidence;
  `aegis resume` continues nothing (`bin/aegis.js:2092`) and the dashboard resume
  route answers HTTP 501. There is no automatic retry. `aegis run <run_id>`
  advances an existing run to its next gate, and a run that stopped before
  dispatch continues from its first incomplete durable phase; a restart that
  finds a node started but without a terminal event aborts the run instead of
  replaying the worker (`restoreSchedulerFromAudit` and its caller in
  `src/orchestration-runtime.ts`). Tasks that completed before the interruption
  are not reviewed by the continuing process: each gets an explicit
  `AUDIT_UNVERIFIED` record with reason `audit_not_run_after_recovery`
  (`recordAuditGapForRestoredNodes`), and the consistency check then covers only
  the tasks executed after the interruption. This is the reported
  recovery-bypasses-audit concern: recorded, not closed.
- **A run needs a registered target.** `aegis run` and the dashboard's New run
  are refused (`target_working_directory_required`) unless the project was
  created with `aegis project init <name> --working-dir <existing-directory>`.
  Aegis never falls back to the current directory. There is no command to
  change a project's target later; create a new project for another repository.
  If the bound directory later disappears, the run stops with
  `workspace_missing` (`src/orchestration-runtime.ts`).
- **Clean Git is recommended, not enforced.** Aegis does not check whether the
  target repository has uncommitted or untracked changes. Start from a
  committed state on a disposable branch or worktree so you can tell the run's
  changes apart from yours.
- **Cancellation is cooperative.** Cancelling records a durable request in the
  audit log and stops new work from being admitted. A cancellation is reported
  as confirmed only when the recorded settlement says so, and otherwise as
  `cancellation_unconfirmed` (`src/run-store.ts:428-435`).
  `aegis run <run_id> --reconcile-cancellation` re-derives the settlement.
- **Credentials cannot be proven.** Authentication is the Claude Code CLI's own
  stored login. `aegis doctor` reports `credential-auth: NOT_PROVABLE`
  (`src/doctor.ts:117-121`), and a run without working CLI authentication fails
  when it first calls a model. `ANTHROPIC_API_KEY` in your shell does not
  authenticate a governed run, because `ANTHROPIC_*` is stripped from
  executor children (`src/subagent-bridge.ts`).
- **Executor identity has a residual race.** The approved executable is
  hash-verified immediately before each spawn, but Node has no `fexecve`, so a
  same-user process that can replace the executable inside the interval before
  `execve` is not defended against (`src/executor-identity.ts:19-27`).

## Verification

- **Artifact-bound review covers a declared, historical snapshot.** For an
  implementation task in a planVersion 3 plan, the Audit Judge reviews the exact
  bytes of the files the approved plan declared for that task, captured when
  the task completed. That does not establish current working-tree equality,
  says nothing about undeclared files or undeclared writes, and is not
  whole-repository correctness. Only valid UTF-8 text files are reviewable
  (`src/artifact-scope.ts:245,261`); anything else leaves the task
  `UNVERIFIED`.
- **Everything else is response-only.** Research, review, test and deliver
  tasks, the deterministic checks, cross-task consistency and every
  planVersion 2 or unversioned plan examine only the text the model returned.
- **The audit log records what Aegis did, not the OS-level effects.** It
  holds each task's permission flags, an excerpt and digest of each worker's
  response, and each review model's parsed verdict. For Claude worker tasks it
  also records the tool calls the CLI reports in its own stream-json transcript
  (`tool_activity`: ordinal, tool name, an unsalted SHA-256 of the input, and
  `ok` / `error` / `no_result`, `src/tool-activity.ts:23-32,105`) and the exact
  allow/deny tool envelope the CLI was given (`src/subagent-bridge.ts`).
  That is the CLI's own account, not an OS-level trace; inputs are kept only as
  digests (a short input can be guessed) and outputs are not kept, so it does
  not show what a tool did or that a test passed. A response saying it ran
  tests is a claim, not execution evidence.
- **A transcript the ledger cannot confirm reads "transcript not available".**
  It is never recorded as zero calls, and the worker's output is kept. The
  ledger reads only the CLI's documented stream form; it lists the reasons
  (for example `malformed_transcript`, `no_result_line`, `orphan_tool_result`,
  `too_many_calls`, `transcript_too_large`, `src/tool-activity.ts:34-50`).
  A worker output in any other shape (plain text, empty output, no single
  final result line) fails the call with a generic error rather than a guessed
  result (`src/subagent-bridge.ts`). Compatibility with the real CLI
  was checked only against synthetic transcripts in this repository's tests
  (UNVERIFIED against a live CLI version).
- **The Spec, Plan and Judge calls have no tool record, and their tool removal
  is requested, not proven.** They run in an empty temporary directory, are
  given an empty allow-list, and are passed explicit denials for write, shell,
  web and delegation tools (`CLAUDE_EXPLICIT_DENIAL_TOOLS`) and for the built-in
  read tools (`CLAUDE_READ_ONLY_BUILTIN_TOOLS`: Read, Grep, Glob, LS,
  NotebookRead), both in `src/node-capability-authority.ts`. By default they are
  not launched with `--tools ""`; `AEGIS_ROLE_NO_BUILTIN_TOOLS=1`
  (`src/harness-invoke-options.ts`) adds it, and that combination with
  `--json-schema` structured output has never been run against a real CLI.
  A deny list covers only the names it lists; what the CLI enforces is
  UNVERIFIED. This is the reported Judge read-permission concern, reduced but
  not closed.
- **`VERIFIED` means reviewed, not approved**, and never "the repository was
  verified". Inspect the complete change set yourself:
  `git status --untracked-files=all`, `git diff`, and `git diff --cached`, and
  open every untracked file `git status` lists.
- **Model review can fail closed.** If policy leaves no eligible review model
  (one whose model id differs from the worker's), the task is `UNVERIFIED`,
  never self-reviewed (`src/policy-gate.ts`).
- **Audit-chain scope.** `aegis verify-chain` checks the HMAC chain of the
  retained log. The default key is a keyfile stored next to the log, so
  tamper-evidence holds only against someone who cannot read it, and removal
  of the log's tail may go undetected (root `KNOWN_LIMITATIONS.md`, item 4).
  `verify-chain --recover-torn-tail` removes only an unterminated, unparsable
  final fragment (with authenticated evidence and a chained
  `AUDIT_TAIL_RECOVERED` event); it does not detect whole-entry truncation.

## Product surface

- **Not available:** plan/DAG editing, provider configuration, dashboard run
  options (`--skip-spec` and `--spec-max-rounds` are CLI-only), and changing a
  project's target directory. The dashboard's graph, plan and provider-settings
  read endpoints are internal diagnostics, not a stable API, and their former
  write routes answer HTTP 410 (`bin/aegis-dashboard.js`).
- **The Claude Code plugin is not part of this snapshot.** There is no
  `.claude-plugin/`, hook or `/aegis:*` skill in the tree.
- **Legacy and advanced commands** (`workspace`, `memory`, `pattern`,
  `strategy-status`, `capability-record`, `batch-approve`, `autonomy-status`,
  `policy-sign`, `resume`) are historical or internal compatibility surfaces,
  grouped separately in `aegis --help`, and are not part of the supported
  workflow. Planning-only commands (`decompose`, `spec`, `spec-advance`,
  `policy-eval`, `schedule`) never create execution authority
  (`bin/aegis.js:2038-2092`). Three commands, `audit-append`, `execute-node`
  and `finalize-cost`, refuse to run (`bin/aegis.js:2123-2136`).
- **Formats may change.** Nothing here is a stable API, CLI or persisted-format
  guarantee.
- **Operator identity records are local bookkeeping.** See
  [`governance/g7-local-identity.md`](governance/g7-local-identity.md).

## Cost and accounting

- Cost figures are computed locally from the token counts the Claude Code CLI
  reports and a static price catalog. They are not provider billing records.
- When a call reports no usage, its tokens are estimated, and the cost summary
  records the coverage of measured usage; an execution total is reported as
  UNKNOWN unless every model invocation has measured usage
  (`bin/aegis.js:387-426`).

## Status

- Nothing has been released: there is no public release, tag or package.
  Active development has stopped, and nothing in this document is a promise of
  future work.
