# Security

Aegis `v4.0.0-preview.1` is a **Developer Preview / Restricted Research
Preview**. It has had no completed security review, it is not security-approved,
and it must not be used to protect anything that needs a security boundary.
This page states the threat model the current code is built for, what that
model does not cover, and how to report a problem.

## Supported use

- **One operator, one local machine, one operating-system user.** Aegis, its
  state directory (`.aegis/` or `AEGIS_ROOT`), the dashboard, the Claude Code
  CLI it starts, and the target repository all run as the same local user.
- **Cooperative environment.** Everything else running as that user is assumed
  to be cooperative: it does not try to tamper with Aegis's files, keys,
  processes, or loopback port.
- **Restricted research use.** Run Aegis against a repository you can afford to
  lose changes in (a disposable branch or worktree), on a machine and account
  where an AI coding agent editing files is acceptable.

Aegis is **not** a multi-user system and **not** a boundary between users.

## What Aegis does not protect against

- **No operating-system sandbox.** Workers run as your user, with your
  filesystem permissions, in the target repository. Aegis limits which Claude
  Code tools a task may use and starts each worker in the bound target
  directory; it does not confine the process. Aegis does not make hostile or
  untrusted code, prompts, repositories, or models safe to run.
- **Same-user access is out of scope.** Any process running as the same user
  can read or modify the audit log, the HMAC key, approval and decision
  records, run state, worker output, and captured review snapshots, and can
  signal or replace the processes Aegis starts. The integrity guarantees below
  do not hold against such a process.
- **Not a multi-user boundary.** Do not share an Aegis state directory,
  dashboard, or operator identity between people or accounts.

## Audit log integrity (HMAC chain)

Every audit event is HMAC-chained to the previous one, and
`aegis verify-chain` re-checks the chain. What that does and does not mean:

- **It depends on the key staying secret and on trustworthy verification
  material.** The key comes from `AEGIS_HMAC_SECRET` or, by default, a
  per-directory `keyfile` (mode `0600`) stored **next to the log**. With the
  default keyfile, anyone who can edit the log can also read the key and forge
  a consistent chain: the chain then detects accidental corruption and casual
  edits, not a deliberate same-user attacker. Supplying `AEGIS_HMAC_SECRET`
  from somewhere the log's editors cannot read is required for tamper-evidence
  against them.
- **It proves the log was not altered after writing, given the key.** It does
  not prove that what was written is true.
- **It is not provider attestation.** A recorded model id, token count, or
  outcome is what Aegis observed or was told locally; the chain does not prove
  which model a provider actually ran.
- **It does not prove model statements.** A worker's or reviewer's report is a
  claim. Recording it in the chain does not make it correct.

## Executor, credentials, and environment

- Every model call on the supported path runs through the local **Claude Code
  CLI** binary captured when the run's policy decision was made. Aegis
  re-verifies that binary's path and content digest before the run and
  immediately before each spawn, and fails closed on a mismatch. An operator may
  additionally qualify experimental text-only Codex and DeepSeek workers
  ([`docs/harnesses.md`](docs/harnesses.md)); each has its own hash-pinned
  identity, and text produced for one node is sent to the next node's provider.
- Tool-less text nodes are confined by default (Claude: no built-in tool, one
  turn, user-level settings only; Codex: read-only permission profile).
  `AEGIS_TEXT_NODE_CONFINEMENT=0` removes that confinement. Run Aegis only
  against repositories you trust: it is a same-user, cooperative boundary.
- Executor children receive your environment **minus** the variables the
  implemented filtering rules remove: provider and credential variables
  (`ANTHROPIC_*`, `OPENAI_*`, `*_API_KEY`, `*_TOKEN`, `*_SECRET`, …), proxy
  variables, `AEGIS_*`, and loader/runtime-injection variables (`NODE_OPTIONS`,
  `DYLD_*`, `LD_*`, …). Filtering is limited to those rules; anything else in
  your environment is inherited. No extra variables can be approved.
- **Claude Code CLI authentication cannot be proven by Aegis.** The CLI uses
  its own stored login. `aegis doctor` reports `credential-auth: NOT_PROVABLE`;
  Aegis does not know or attest how the CLI authenticated.

## Dashboard and operator identity

- The dashboard listens on the loopback interface only. Mutating requests
  require a per-process session token, a same-origin request, a JSON body, and
  an `X-Aegis-Request` header; plan approval also needs a one-time challenge.
  These are transport guards against a browser on the same machine being
  tricked into a request. They are not authentication between users.
- Operator identities (`bin/aegis-principal.js`) and dashboard sessions bind
  governance records to a locally provisioned principal. They are local
  attribution for a single operator, **not enterprise identity and access
  management** and not proof of who sat at the keyboard.
- Legacy write routes that are not part of the supported surface answer
  HTTP 410 (`unsupported_surface`) before reading the request.

## Verification scope

The independent reviewer's verdict covers a **declared, historical file
snapshot**: for an implementation task in a planVersion 3 plan, the exact bytes
of the files the approved plan declared for that task, captured when the task
completed. It does not cover the current repository state, files the plan did
not declare, writes outside the declared scope, or whole-repository
correctness. Every other check is **response-only**: it reads the text a model
returned. Inspect the complete change set yourself
(`git status --untracked-files=all`, `git diff`, `git diff --cached`).

## Reporting a vulnerability

Aegis has not been published and has no public issue tracker. Report suspected
vulnerabilities privately to the maintainers through the channel you were given
access by (repository collaborators: a private issue on the development
repository). Please include the Aegis version (`aegis --version`), the commit,
and reproduction steps; do not include credentials or private repository
contents. There is no bug bounty and no response-time commitment for this
preview.

See also: [`docs/known-limitations.md`](docs/known-limitations.md) and
[`docs/status.md`](docs/status.md).
