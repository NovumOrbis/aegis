# Known limitations

Applies to **Aegis `v0.6.0-prealpha.1` — Public Pre-Alpha / Restricted Research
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

- **One executor.** Every model call (Spec Agent, Plan Agent, workers, Audit
  Judge) runs through the local Claude Code CLI binary approved for the run.
  There is no multi-provider execution, no direct HTTP-API execution, no
  OpenAI-compatible server (`aegis serve` fails closed), and no remote
  execution. Provider names in the model catalog are metadata, not support.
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
- **`VERIFIED` means reviewed, not approved**, and never "the repository was
  verified". Inspect the complete change set yourself:
  `git status --untracked-files=all`, `git diff`, and `git diff --cached`.
- **Independent review can fail closed.** If model constraints leave no
  eligible independent reviewer, the task is `UNVERIFIED`, never self-reviewed.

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
- **Copy and formats may change.** The release classification is Public
  Pre-Alpha / Restricted Research Preview. Historical engineering references
  to the internal "Public Alpha" milestone do not establish release identity.

## Cost and accounting

- Cost figures are computed locally from the token counts the Claude Code CLI
  reports and a static price catalog. They are not provider billing records.
- When a call reports no usage, its tokens are estimated, and
  the cost summary records the estimated fraction. Plan Agent usage that the
  CLI does not report is not invented.

## Status of this preview

- Nothing has been published: no public source repository, tag, or packaged
  release exists for `v0.6.0-prealpha.1`. Private Alpha pilot current status is
  **NOT_ESTABLISHED_FROM_REPOSITORY_EVIDENCE**; its outcome is **NOT_RECORDED**.
  PA-10 must revalidate these against final release evidence. See
  [`status.md`](status.md).
