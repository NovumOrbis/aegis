# Aegis architecture (detailed reference)

Aegis is an experimental reference implementation of a governed multi-agent
orchestration loop. Active development has stopped; this repository is a
source snapshot. This document describes how the code in the snapshot
is structured. It is not a roadmap, a support statement or a production-readiness
claim; the shorter root [`../ARCHITECTURE.md`](../ARCHITECTURE.md) and the
limitations in [`known-limitations.md`](known-limitations.md) and
[`../KNOWN_LIMITATIONS.md`](../KNOWN_LIMITATIONS.md) take precedence where they
differ. Security boundaries: [`../SECURITY.md`](../SECURITY.md).

Scope of what is wired: the governed run path executes on the local Claude
Code CLI, with experimental text-only Codex and DeepSeek workers admitted only
through operator-written records ([`harnesses.md`](harnesses.md)). Several
modules (HTTP-API executors, checkpoint resume, pattern reuse, provider
settings) exist in the tree but are not reachable from the supported
workflow; they are marked below. Claims are cited as `file:line` against this
snapshot and were checked by reading the source, not by running live agents.

## System flow

```
User goal  (dashboard canvas "New run": POST /api/runs, or `aegis run --goal`)
    |
    v
Target binding   the project's registered workingDirectory is bound once, or the
                 run is refused (no current-directory fallback)
    |
    v
Spec Agent       Socratic dialogue, bounded rounds -> human-confirmed RefinedSpec
    |            (skippable with `aegis run --skip-spec`)
    v
Plan Agent       one DAG decomposition (planVersion 3: implementation tasks
    |            declare the files they write)
    v
PolicyGate       risk assessment, capability grants, model floor, harness choice,
    |            approved executor identity -> persisted PolicyDecision
    v
Plan approval    human go/abort (dashboard or `aegis await-approval`), which also
    |            confirms any gated tasks; one core writer
    v
Execute nodes    waves of ready nodes, run in parallel in the target directory;
    |            each worker is spawned from the approved executor identity
    v
Post-run audit   static checks / LLM Judge / consistency checks are RECORDED;
                 HMAC-chained event log; then EXECUTION_COMPLETED
```

Run states used by the run record: `draft`, `spec_refining`, `spec_confirmed`,
`waiting_for_approval`, `running`, `completed`, `failed`, `cancelling`,
`cancelled`, `cancellation_unconfirmed` (`src/run-store.ts:33-49`; the state is
derived from audit events, `src/run-store.ts:428-470`). `paused_on_failure`,
`branching` and `rerunning_node` are declared in the type but nothing in `src/`
or `bin/` ever sets them, and `waiting_for_human_edit` is only read, never set
(`src/run-store.ts:44-49`; grep over `src/` and `bin/`).

### Facts about the lifecycle

- **The plan is produced once.** `decomposeAndPolicy` is called a single time
  per run (`src/orchestration-runtime.ts`). A planner output the contract
  rejects ends the run with `ABORTED` ("Plan output rejected",
  `src/orchestration-runtime.ts`). There is no re-planning or repair
  loop. A restart of an existing run that already reached the plan gate recovers
  the stored plan instead of calling the planner again
  (`src/orchestration-runtime.ts`).
- **Post-run review is recorded, not enforced.** After all waves succeed, the
  runtime writes the cost summary, runs the post-wave audit, optionally runs
  approved project checks, and then writes `EXECUTION_COMPLETED`
  unconditionally with respect to the audit outcome
  (`src/orchestration-runtime.ts`). A failed judge verdict is
  recorded as `AUDIT_FAIL` with a `remediation_action` and the loop moves on
  (`src/orchestration-runtime.ts`); nothing re-executes the node
  (`src/remediation.ts` only classifies). Whether a Judge conclusion should
  gate completion is one of the reported open concerns in the root
  `KNOWN_LIMITATIONS.md`.
- **A failed node stops later waves, not its own wave.** If any node of a wave
  fails, the wave's other nodes still run to completion (`Promise.allSettled`),
  then the runtime returns without the post-run audit and without
  `EXECUTION_COMPLETED` (`src/orchestration-runtime.ts`). The run
  state then derives as `failed`.
- **Parallel workers share the target directory.** All nodes whose
  dependencies are met are dispatched together, bounded by the decision's
  `maxConcurrency` (policy default 3, capped by the plan's worst risk level:
  L4 one, L3 two; `src/policy-gate.ts,428-433,1421`). The orchestrator passes no isolated
  workspace to `executeNode`, so each worker's cwd is the project's registered
  target directory (`src/orchestration-runtime.ts`,
  `src/execute-node.ts:1900-1909`). Concurrent writers can overwrite each
  other; Aegis does not coordinate file-level edits. The standalone
  `aegis workspace` commands are not used by `aegis run`.
- **Crash recovery fails closed.** If a restart finds a node that has a
  `NODE_STARTED` but no terminal node event, the run is aborted rather than
  the worker replayed (`runWaves` in `src/orchestration-runtime.ts`). Runs that
  stopped before dispatch continue from their first incomplete durable phase.
  Tasks restored as completed are not reviewed again; each is given an explicit
  `AUDIT_UNVERIFIED` / `audit_not_run_after_recovery` record before the run
  closes.
- **Compile-time disabled capabilities.** `moa`, `checkpointResume`,
  `executionResume` and `learnedPatternReuse` are `false` in a frozen
  constant with no runtime configuration path (`src/capability-profile.ts:1-17`).
  `aegis resume` only lists checkpoint evidence (`bin/aegis.js:2092`; its
  `--budget` path answers `capability_disabled`); the dashboard resume route
  answers HTTP 501 `capability_disabled` (`bin/aegis-dashboard.js:2778-2783,3981-3986`).

## Core modules

| Module | File | Purpose |
|--------|------|---------|
| Orchestration runtime | `src/orchestration-runtime.ts` | Run lifecycle, target binding, `aegis run` driver |
| Spec Agent | `src/spec-agent.ts` | Socratic refinement dialogue |
| Spec reply / confirm | `src/spec-reply.ts`, `src/orchestration-runtime.ts` | One reply writer (`submitSpecReply`, `:3474`) and one confirmation writer (`confirmSpecForExecution`, `:3418`) for CLI and dashboard |
| Decomposer / planner contract | `src/decomposer.ts`, `src/planner-contract.ts` | Goal to DAG plan |
| PolicyGate | `src/policy-gate.ts` | Risk, capability, harness and model assignment, autonomy |
| Plan approval | `src/plan-approval.ts` | The one plan-approval primitive (CLI and dashboard) |
| Cancellation | `src/cancellation.ts` | Cooperative cancellation evidence |
| Acceptance / feedback / owner acknowledgement | `src/acceptance-record.ts`, `src/human-governance.ts` | Governance evidence writers |
| Execute node | `src/execute-node.ts` | Per-node execution orchestration |
| Claude Code adapter | `src/claude-code-adapter.ts`, `src/subagent-bridge.ts` | Role invocation through the approved Claude Code CLI |
| Codex / DeepSeek adapters | `src/codex-cli-adapter.ts`, `src/deepseek-acp-adapter.ts` | Experimental text-only workers |
| Executor identity | `src/executor-identity.ts`, `src/decision-store.ts` | Capture and re-verification of the approved binary |
| Artifact subject | `src/artifact-subject.ts`, `src/artifact-scope.ts` | Declared-file snapshot capture for implementation tasks |
| Audit log | `src/audit-log.ts` | HMAC-chained event store |
| Run store | `src/run-store.ts` | RunRecord persistence and rebuild |
| Plan graph | `src/plan-graph.ts` | PlanGraph type, DAGPlan conversion, validation |
| Governance view | `src/governance-view.ts` | Read-only governance projection (`governance-status`, dashboard) |
| Memory agent | `src/memory-agent.ts` | Learning extraction for the legacy `aegis memory` commands; `aegis run` does not read memory |
| Dashboard provider settings | `src/dashboard-provider-settings.ts` | Provider preference storage; write routes answer HTTP 410 (not available) |

## Where state lives

Aegis state is under `./.aegis` of the directory you run `aegis` from, or
`AEGIS_ROOT` when set (`bin/aegis.js:2094-2100`). Per project, under
`projects/<name>/` (`src/project-context.ts:240-257`):
`project.json` (including the registered `workingDirectory`,
`src/project-context.ts:329-335`), `audit-log.jsonl`, `keyfile`, `policy.json`
(and its `.sig`), `runs/`, `decisions/`, `approvals/`, `outputs/`,
`checkpoints/`, `cost-ledger.jsonl`, `patterns.jsonl`, `graphs/`, `workspaces/`.
Worker outputs for a node are under `outputs/<execution_id>/<node_id>/`
(`src/output-paths.ts:401-408,781-783`); captured review subjects for
current-plan implementation tasks are under that directory's `artifacts/`
(`snapshot` files plus a canonical `manifest.json`,
`src/artifact-scope.ts:226-233`, `src/output-paths.ts:1051`).

## Dashboard HTTP surface

`bin/aegis-dashboard.js`, started by `aegis dashboard` (default: the project-wide
canvas; `--exec <id>` for one execution, `bin/aegis.js:714-733`), listens on
`127.0.0.1` only (`:861`). Mutating requests pass four checks: a loopback
`Host` and, when an `Origin` header is present, a loopback `Origin` (any port;
this is not a strict same-origin check); the per-process session token; a JSON
content type; and the presence of an `X-Aegis-Request` header, whose value is
not examined (`crossOriginRejection`, `denyIfMissingCustomHeader` and
`denyIfMutationBoundaryFails` in `bin/aegis-dashboard.js`; the token is printed
once or supplied as `AEGIS_DASHBOARD_TOKEN`). Plan approval, cancellation and
the Spec routes go through the same core writers the CLI uses. Evaluator
acceptance, operator feedback and owner acknowledgement are written through the
dashboard only: the CLI reads the same projection (`governance-status`) and has
no command that records them. All of this assumes one trusted operator on the
machine.

**Supported routes** include `POST /api/runs` (New run: exactly `goal` and a
one-time `submission_id`, `:1277-1281`; available in canvas mode only, the
single-execution mode answers 404 `run_creation_requires_canvas_mode`,
`:3920-3925`), the execution-scoped Spec routes
(`/api/execution/:id/spec`, `spec-reply`, `spec-confirm`), the approval
challenge and `POST /approve`, `POST /api/run/:id/cancel`, evaluator
acceptance, operator feedback, owner acknowledgement, and the read-only canvas,
execution, run, governance and event-stream views. `--skip-spec` and
`--spec-max-rounds` are CLI-only.

**Disabled routes.** These legacy write routes are not part of the supported
surface. In both server modes each answers HTTP 410
`{ "error": "unsupported_surface" }` before any other routing, before the body
is read (`:316-347,3111,4068`). The handlers that once served them were
removed in November 2026; only the refusals remain:

| Method | Route |
|---|---|
| POST | `/api/run` |
| POST | `/api/graphs` |
| PUT | `/api/graphs/:graphId` |
| POST | `/api/graphs/:graphId/validate` |
| POST | `/api/plan` |
| POST | `/api/plan/validate` |
| PUT | `/api/settings/providers/:providerId` |
| POST | `/api/settings/providers/:providerId/probe` |

**The graph and plan views are read-only.** `GET /api/graphs`,
`GET /api/graphs/:graphId`, `GET /api/plan` (canvas mode) and
`GET /api/settings/providers` remain readable for diagnosis. They are internal
and not a stable API. Operator-identity binding for feedback and owner
acknowledgement is described in
[`governance/g7-local-identity.md`](governance/g7-local-identity.md).

There is no `bin/aegis-serve.js`. The `aegis serve` command remains only as a
fail-closed stub that prints a refusal and exits 2 (`bin/aegis.js`, `cmdServe`,
dispatch at `:2139`); there is no OpenAI-compatible server.

## Key design decisions

**Target binding is admission.** `startRun` resolves the project's registered
`workingDirectory`, validates it with the facility `aegis project init` uses
(absolute, existing directory, not inside Aegis state, canonicalized,
`src/project-context.ts:422`), and persists it once as the run's
`boundWorkspace`. A missing, empty, relative, unreadable or invalid target is
refused with `target_working_directory_required` before any Spec, Plan or
worker call (`src/orchestration-runtime.ts`). A persisted binding
stays authoritative if the project configuration later changes; if the bound
directory disappears the run stops with `workspace_missing`
(`src/orchestration-runtime.ts`). There is no command that changes
a project's target after creation. Git cleanliness is not checked.

**Each node runs in a spawned worker.** Every node runs in exactly one spawned CLI
process, never inline in the orchestrator (the implicit split and debate rules
were removed on 2026-11-15). Token usage is what the Claude Code
CLI reports, and is flagged `tokens_estimated` when it reports none
(`src/execute-node.ts:1807-1815`).

**Verification subject.** For an implementation task in a planVersion 3 plan,
the files the approved plan declared for that task are captured, byte for byte,
after the worker completes and before `NODE_COMPLETED` is recorded; their
digests go in the audit log and the Audit Judge reviews those captured bytes
(the worker's report is passed as a claim, not evidence). Verification is bound
to a declared, historical subject: it does not establish current working-tree
equality and says nothing about undeclared files or whole-repository
correctness. Every other check, and every older plan (planVersion 2 or
unversioned, `src/decomposer.ts:213-215`), is response-only.

**HMAC audit chain.** Every event is HMAC-chained with the previous one and
`aegis verify-chain` re-checks the retained log. The key comes from
`AEGIS_HMAC_SECRET`, else a per-project random keyfile next to the log
(`src/audit-log.ts,1361-1362`), so tamper-evidence holds only against
someone who cannot read the key; set `AEGIS_HMAC_SECRET` from elsewhere if you
need more. The chain is not provider attestation and does not prove what a
model said is true. Detection of removal of trailing events is a reported open
concern (root `KNOWN_LIMITATIONS.md`, item 4) and is not claimed here.
`verify-chain --recover-torn-tail` only removes an unparsable, unterminated
final fragment, keeping it as authenticated evidence.

**Autonomy, where it applies.** The autonomy dial (`full` / `guarded` /
`manual`, `src/autonomy.ts`) is engaged only when `policy.json` carries an
`autonomy` block (`src/policy-gate.ts,1666-1682`). Governed
`aegis run --goal` refuses `--autonomy` and `--strategy`
(`bin/aegis.js:1570-1572`); the flags exist only on the planning/legacy
`schedule` and `batch-approve` commands. The hard floor
(`production_deploy`, `credential_access`, `src/autonomy.ts:67-70`) is compiled
in, not configurable, and the execution path requires explicit approval for
those operations whether or not an autonomy block exists
(`src/execute-node.ts:685-701`).

**One interface for executors.** Execution goes through one executor
interface, so orchestration logic is independent of the runtime behind it.
That is an architectural property, not a product capability. Claude Code is the
default runtime; Codex and DeepSeek are experimental and admitted only through
operator-written, hash-verified records ([`harnesses.md`](harnesses.md)). An
approved policy decision binds one verified identity per harness it uses
(`attachApprovedExecutor`, `src/decision-store.ts:117`); a node whose harness
has no such identity fails closed at approval and again at execution.

**Executor identity is authority.** The `claude` binary (and, for the
experimental workers, the Codex executable and the DeepSeek interpreter plus
pinned `dsh` entry) is resolved and hashed once at approval. On the enforced
path the executor is constructed from that captured identity; PATH
re-resolution, `AEGIS_EXECUTOR` lookup and the API fallback are unreachable
there (`src/execute-node.ts:1190-1195`), and the identity is revalidated
immediately before each spawn (`src/subagent-bridge.ts`). Revalidation
opens the path with `O_NOFOLLOW`, checks path, size and digest on the opened
object (`src/executor-identity.ts:332-400`), but Node has no `fexecve`, so the
kernel re-resolves the pathname at `execve`: a same-user process that can
replace the executable inside that interval can still win the race. This
residual is documented in the source (`src/executor-identity.ts:19-27`) and is
not closed. Executor children receive the host environment minus `AEGIS_*`,
`ANTHROPIC_*`, `OMNIGENT_*`, `OPENAI_*`, `*_API_KEY`, `*_AUTH_TOKEN`, `*_TOKEN`,
`*_SECRET`, `*_PROXY` and loader/runtime-injection variables
(`src/subagent-bridge.ts`).

**Roles and model choice.** Spec, Plan and Audit Judge calls go through the
same Claude Code adapter. The role default model tier is `opus` for the Spec
Agent and `sonnet` for the Plan Agent (`src/policy-gate.ts`); policy
tier pins, risk floors and allow-lists can change it. The CLI and dashboard
entrypoints pass no test transport; the library accepts injected transports
and an injected judge for tests only (`src/orchestration-runtime.ts`).
Spec, Plan and Judge calls are given an empty allow-list and explicit denials:
`Write`, `Edit`, `NotebookEdit`, `Bash`, `WebSearch`, `WebFetch` and the
delegation surfaces, plus the built-in read tools `Read`, `Grep`, `Glob`, `LS`
and `NotebookRead` (`src/node-capability-authority.ts`,
`noToolRoleSurface` in `src/claude-code-adapter.ts`). They are not started with
`--tools ""` unless `AEGIS_ROLE_NO_BUILTIN_TOOLS=1` is set; that mode is
untested against a real CLI together with structured output. Enforcement of
these flags by the CLI is not established; see the root `KNOWN_LIMITATIONS.md`.

**Reviewer independence.** The reviewer model is chosen to differ from the
worker's model; when policy leaves no independent candidate the task is
`UNVERIFIED`, not self-reviewed (`src/policy-gate.ts`,
`src/orchestration-runtime.ts`).

**Memory as observations, not instructions.** The legacy `aegis memory`
commands inject memory context with explicit untrusted-data delimiters. The
supported `aegis run` path does not read memory.
