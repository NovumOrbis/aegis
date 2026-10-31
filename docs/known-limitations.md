# Known limitations

Applies to **Aegis `v4.0.0-preview.1` — Developer Preview / Restricted Research
Preview.** Status as of 2026-10-01; see [`status.md`](status.md) for what has
and has not been released. Security boundaries are in
[`../SECURITY.md`](../SECURITY.md).

## Scope and environment

- **Restricted research preview.** Actively developed pre-alpha software for a
  single operator evaluating it on their own machine. It is not
  production-ready, not security-approved, and offers no stable API, CLI, or
  persisted-format guarantee. Phase 0 is open.
- **Same-user, local, cooperative boundary.** Everything runs as one local user
  and assumes the other processes of that user are cooperative. There is no
  operating-system sandbox and no multi-user boundary.
- **Supported host.** A local machine with Node.js 20 or newer, git, and an
  authenticated Claude Code CLI. Development and testing happen on macOS;
  other platforms are not validated. Windows, remote hosts, and networks that
  need a proxy or custom CA for the Claude Code CLI are not supported (proxy
  and loader variables are not passed to executor children).

## Execution

- **Claude Code is the default executor; Codex and DeepSeek are experimental.**
  The Spec Agent, Plan Agent and Audit Judge run through the local Claude Code
  CLI. Workers run there too, unless the operator has qualified a text-only
  Codex (`gpt-6-luna`-style catalog model) or DeepSeek (dsh 0.2.1-rc.3
  `text_consult`) worker in `policy.json` — see [`harnesses.md`](harnesses.md).
  Those workers have no write, shell, network or git authority. There is no
  direct HTTP-API execution, no OpenAI-compatible server (`aegis serve` fails
  closed), and no remote execution. Other provider names in the model catalog
  are metadata, not support.
- **A non-Claude worker is demonstrated, not proven.** Real-run evidence: six
  limited Harness-initiated delegation demonstrations (R2) and one seven-node
  managed run (R3) with deterministic Planner and Judge stubs, performed on a
  pre-commit tree. R3 directly shows the input for two hand-offs (n2→n3,
  n6→n7); the other four are supported indirectly. Verified AI planning or
  review with non-Claude workers is **not** demonstrated.
- **Model identity is request-asserted.** The recorded model id for a Codex or
  DeepSeek node is the id Aegis asked for. Codex reports no model; dsh reports
  only an agent name. Claude's `message.model` is CLI-reported, not independently
  verified.
- **Cost is not billing.** Codex and DeepSeek cost is not recorded; Claude
  figures are client estimates from a static price catalog.
- **Tool activity of non-Claude workers is not observed.** For Codex and
  DeepSeek nodes the ledger records `not_observed`; their text-only status
  rests on the launch confinement, not on an observed transcript.
- **Trusted workspaces only.** Claude workers read only user-level settings, but
  the target repository is still a workspace the worker (and, if you opt out of
  confinement, its built-in read tools) can see. Run Aegis only against
  repositories you trust.
- **Plan approval is not authenticated to a person.** File/CLI approval records
  a source label, not an authenticated actor.
- **The R3 evidence used a test Planner and Judge.** `aegis run --goal` uses the
  real ones. A test-Judge report is shown as simulated (`reviewer_test_transport`),
  never as a model verification. See [`harnesses.md`](harnesses.md) section 9.
- **Codex refuses a workspace that has a `.codex` project config** under the default
  confinement, and user-level Claude settings and hooks are still trusted
  (`--setting-sources user` skips only the target repository's). See
  [`harnesses.md`](harnesses.md) section 9.
- **Harness re-assignment is visible, not silent.** A hint naming a disallowed
  harness is re-assigned to `claude` in the plan shown for approval, with a
  stderr warning.
- **No Mixture-of-Agents (MoA), no recursive orchestration, no learned
  routing.**
- **No resume and no retry.** Checkpoints may be listed as evidence; checkpoint
  recovery and execution resume are disabled, and a run interrupted mid-task is
  closed fail-closed rather than replayed. There is no automatic retry.
- **A run needs a registered target.** `aegis run` and the dashboard's New run
  are refused (`target_working_directory_required`) unless the project was
  created with `aegis project init <name> --working-dir <existing-directory>`.
  Aegis never falls back to the current directory. A project's target cannot
  be changed later; create a new project for another repository.
- **In-place edits.** Workers edit the bound target directory directly. Aegis
  makes no copy, no isolated workspace, and no snapshot you could restore from.
  The standalone `aegis workspace` commands are not used by `aegis run`.
- **Clean Git is recommended, not enforced.** Aegis does not check whether the
  target repository has uncommitted or untracked changes. Start from a
  committed state on a disposable branch or worktree so you can tell the run's
  changes apart from yours.
- **Cancellation is cooperative.** Cancelling records a durable request in the
  audit log and stops new work from being admitted. Aegis acts only on the
  processes it started directly; a cancellation is reported as confirmed only
  when every admitted invocation has a recorded settlement, and otherwise as
  unconfirmed. `aegis run <run_id> --reconcile-cancellation` re-derives the
  settlement later.
- **Credentials cannot be proven.** Authentication is the Claude Code CLI's own
  stored login. `aegis doctor` reports `credential-auth: NOT_PROVABLE`, and a
  run without working CLI authentication fails when it first calls a model.
  `ANTHROPIC_API_KEY` in your shell does not authenticate a governed run.

## Verification

- **Artifact-bound review covers a declared, historical snapshot.** For an
  implementation task in a planVersion 3 plan, the Audit Judge reviews the exact
  bytes of the files the approved plan declared for that task, captured when
  the task completed. That does **not** establish current working-tree
  equality, says nothing about undeclared files or undeclared writes, and is not
  whole-repository correctness. Only UTF-8 text files are reviewable; anything
  else leaves the task `UNVERIFIED`.
- **Everything else is response-only.** Research, review, test, and deliver
  tasks, the deterministic checks, cross-task consistency, and every historical
  (planVersion 2 or version-less) plan examine only the text the model
  returned.
- **Tool use is recorded only as the worker CLI's own transcript.** Aegis
  records each task's permission flags (file write, shell, network, git), an
  excerpt and digest of each worker's response, and each review model's
  parsed verdict. For worker tasks it also records the tool calls the Claude
  Code CLI reports in its own stream-json transcript (`tool_activity`: tool
  name, an input digest, and returned, error or no result recorded) and the exact tool envelope the
  CLI was given. That is the CLI's account, observed by the harness adapter —
  not an OS-level trace — and tool inputs and outputs are not kept (inputs
  only as unsalted digests, so a short input can be guessed), so it does not
  show what a tool did or that a test passed. A failed or unreadable
  transcript is recorded as "transcript not available", never as zero calls.
  Older runs, scheduler-emitted timeouts, a worker that failed before its
  call was admitted, and the Spec, Plan and review models have no tool
  record. A response saying it ran tests, a command or `git status` is still a
  claim, not execution evidence. The review model runs without tools.
- **Worker transcripts in an unexpected format fail the call.** Aegis
  supports the Claude Code CLI's current stream-json format, and a single
  JSON-mode result object on its own (read for its result text only, with no
  tool record). A worker whose output is in any other shape (plain text,
  empty output, unparseable or cut-off lines, `type` not the first key, plain
  text mixed with JSON, a missing or repeated result, or a result with no
  result text) fails with a generic error rather than a guessed result. When a worker call
  fails, its error message reports only a failure class (and, for a CLI error
  result, a known result subtype): the CLI's stdout and stderr are not
  copied into it. Compatibility with the real CLI's
  `--verbose` output, including what it writes to stderr, has been checked
  only against synthetic transcripts, not a live provider.
- **Transcripts the ledger cannot confirm keep their output.** The ledger
  reads only the CLI's documented stream form. A transcript reads "transcript
  not available" (and keeps the worker's output) when it lacks the CLI's init
  line; when any line (init, other system, assistant, user or result), message
  or content block carries a key outside that form, or a value of a shape the
  form does not use (for example an object where a count or text belongs); when
  a system line has a subtype the ledger does not know; when a line names a
  parent tool call, or a denial, that the transcript does not list; when its
  session ids do not match; or when the ledger cannot read it for any other
  reason (for example nesting too deep to digest, or ids too long to keep).
  Nested objects (token usage, per-model usage, citations, images, cache
  settings, MCP servers, plugins, compaction data) are checked key by key, and
  any non-zero web-search or web-fetch counter also reads "transcript not
  available", since those are calls the ledger does not record. Only tool
  inputs, tool results and the CLI's tool-result data are not shape-checked,
  because the ledger keeps them only as digests or not at all; a denial's
  input is compared with its call's input by digest, so a CLI that records a
  denied call's input in a normalized form reads "transcript not available".
  Sub-agent output is checked by context. Every assistant and user line
  must carry `parent_tool_use_id`: an explicit `null` means the main agent,
  and a call id means the sub-agent that call opened. A line where the field
  is missing, or is not a string or null, has no known context, so the
  transcript reads "transcript not available" (two missing fields are never
  taken as the same context, and a missing field is never taken as the main
  agent). A tool result must come from the same context as its call; a
  message id that carries a tool block or a tool-use stop belongs to one
  context; a sub-agent context must be opened by an `Agent` or `Task` call;
  and an `Agent` or `Task` call that the transcript lists as permission-
  denied never opens one, so any line naming it as its parent makes the
  transcript "transcript not available". A denied call reported as returned
  also reads "transcript not available". None of this restricts when
  sub-agent output may arrive (an asynchronous sub-agent may report after
  its launch result). A CLI version that omits `parent_tool_use_id` on any
  assistant or user line reads "transcript not available" for every call.
  A malformed `is_error`, `result` or `subtype` on the final result fails the
  call instead. The accepted form follows the CLI's documented stream format
  and synthetic tests, so a CLI version that writes other system lines (for
  example hook or status lines) or new keys reads "transcript not available"
  until the ledger is updated.
- **A tool record is shown only when the signed history backs it.** A
  recorded tool list must match the task's own signed worker-call admissions,
  settlements and provenance for that execution, task and attempt: every
  admitted worker call exactly once, none missing, and none naming another
  task, attempt, run or role. That completeness is relative to the admissions
  in the same audit log; it does not prove that the transcript lists every
  tool call the CLI made. Otherwise it
  reads "transcript not available" with the reason. "Recorded" means calls
  the worker CLI's own transcript reports and that are attributable to that
  task. It is not an OS-level trace, and a call the CLI reports as returned
  does not mean its external effect was independently checked.
- **`VERIFIED` means reviewed, not approved**, and never "the repository was
  verified". Inspect the complete change set yourself:
  `git status --untracked-files=all`, `git diff`, and `git diff --cached`.
- **Model review can fail closed.** If model constraints leave no eligible
  review model (one whose model id differs from the worker's), the task is
  `UNVERIFIED`, never self-reviewed.

## Product surface

- **Not available:** plan/DAG editing, provider configuration, dashboard run
  options (`--skip-spec` and `--spec-max-rounds` are CLI-only), and changing a
  project's target directory. The dashboard's retained read endpoints for
  graphs, the plan file, and provider settings are internal diagnostics, not a
  stable API, and their former write routes answer HTTP 410.
- **The Claude Code plugin is not part of this preview.** The repository's
  `.claude-plugin/`, hooks, and `/aegis:*` skills are excluded from the public
  distribution and unsupported.
- **Legacy and advanced commands** (`workspace`, `memory`, `pattern`,
  `strategy-status`, `capability-record`, `batch-approve`, `autonomy-status`,
  `policy-sign`, `resume`) are historical or internal compatibility surfaces,
  grouped separately in `aegis --help`, and are not part of the supported
  workflow. Planning-only commands (`decompose`, `spec`, `spec-advance`,
  `policy-eval`, `schedule`) never create execution authority.
- **Copy and formats may change.** The release classification is Developer
  Preview / Restricted Research Preview. Historical engineering references
  to the internal "Public Alpha" milestone do not establish release identity.

## Cost and accounting

- Cost figures are computed locally from the token counts the Claude Code CLI
  reports and a static price catalog. They are not provider billing records.
- When a call reports no usage, its tokens are estimated, and
  the cost summary records the estimated fraction. Plan Agent usage that the
  CLI does not report is not invented.

## Status of this preview

- Nothing has been published: no public source repository, tag, or packaged
  release exists for `v4.0.0-preview.1`. Private Alpha pilot current status is
  **NOT_ESTABLISHED_FROM_REPOSITORY_EVIDENCE**; its outcome is **NOT_RECORDED**.
  PA-10 must revalidate these against final release evidence. See
  [`status.md`](status.md).
