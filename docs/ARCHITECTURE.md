# Aegis Architecture

> **Preview scope (`v4.0.0-preview.1`, Developer Preview).** This document
> describes the architecture, which is deliberately runtime-neutral. Product
> support is narrower: **this preview executes on the Claude Code CLI by
> default, with experimental text-only Codex and DeepSeek workers**, and does
> not offer general multi-provider execution, HTTP-API execution, remote
> execution, checkpoint resume, automatic retry, or MoA. Rows below marked
> *(not available in this preview)* exist in the tree but are not available to users.
> Security boundaries: [`../SECURITY.md`](../SECURITY.md).

## System Flow

```
User Goal  (dashboard New run: POST /api/runs, or `aegis run --goal`)
    │
    ▼
┌─────────────────┐
│ Target binding  │  startRun binds the project's registered workingDirectory
│                 │  once, or refuses the run (no current-directory fallback)
└────────┬────────┘
         │
    ▼
┌─────────────────┐
│  Spec Agent     │  Socratic dialogue, bounded invocation budget
│  (opus)         │  → confirmed RefinedSpec (human spec confirmation)
└────────┬────────┘
         │
    ▼
┌─────────────────┐
│  Plan Agent     │  DAG decomposition (planVersion 3: implementation
│  (sonnet)       │  tasks declare the files they write)
└────────┬────────┘
         │
    ▼
┌─────────────────┐
│  PolicyGate     │  Risk assessment, capability grants, model floor,
│                 │  approved executor identity → persisted PolicyDecision
└────────┬────────┘
         │
    ▼
┌─────────────────┐
│  Plan approval  │  Human Go/Abort (dashboard or `aegis await-approval`),
│                 │  confirming any gated tasks; one core writer
└────────┬────────┘
         │
    ▼
┌─────────────────┐
│  Execute Node   │  Per-node: construct executor from the
│                 │  approved Claude Code CLI identity → spawn in the target
└────────┬────────┘
         │
    ▼
┌─────────────────┐
│  Audit Pipeline │  3-layer: Static / LLM Judge / Consistency
│                 │  HMAC-chained event log
└─────────────────┘
```

Every Spec, Plan, worker, and Audit Judge call goes through the same Claude
Code adapter and the approved local executor. There is no environment variable
or configuration switch that injects a role response or an alternative
transport into a production run; in-process transports exist only as
programmatic test adapters in library tests.

## Core Modules

| Module | File | Purpose |
|--------|------|---------|
| Orchestration Runtime | src/orchestration-runtime.ts | Run lifecycle, target binding, `aegis run` driver |
| Spec Agent | src/spec-agent.ts | Socratic refinement dialogue |
| Spec reply / confirm | src/spec-reply.ts, src/orchestration-runtime.ts | One reply writer (`submitSpecReply`) and one confirmation writer (`confirmSpecForExecution`) for CLI and dashboard |
| Decomposer / planner contract | src/decomposer.ts, src/planner-contract.ts | Goal → DAG plan |
| PolicyGate | src/policy-gate.ts | Risk, capability, autonomy |
| Plan approval | src/plan-approval.ts | The one plan-approval primitive (CLI and dashboard) |
| Cancellation | src/cancellation.ts | Cooperative cancellation evidence |
| Acceptance / feedback / owner acknowledgement | src/acceptance-record.ts, src/human-governance.ts | Governance evidence writers |
| Execute Node | src/execute-node.ts | Node execution orchestration |
| Claude Code adapter | src/claude-code-adapter.ts | Role invocation through the approved Claude Code CLI |
| Executor identity | src/executor-identity.ts | Capture and re-verification of the approved binary |
| Artifact subject | src/artifact-subject.ts, src/artifact-scope.ts | Declared-file snapshot capture for implementation tasks |
| Audit Log | src/audit-log.ts | HMAC-chained event store |
| Run Store | src/run-store.ts | RunRecord persistence + rebuild |
| Plan Graph | src/plan-graph.ts | PlanGraph type, DAGPlan conversion, validation |
| Governance view | src/governance-view.ts | Read-only governance projection (`governance-status`, dashboard) |
| Claude API Executor | src/claude-api-executor.ts | Direct HTTP to Anthropic *(not available in this preview)* |
| OpenAI Executor | src/openai-executor.ts | OpenAI-compatible HTTP *(not available in this preview)* |
| Memory Agent | src/memory-agent.ts | Learning extraction for the legacy `aegis memory` commands *(not used by `aegis run`)* |
| Dashboard Provider Settings | src/dashboard-provider-settings.ts | Provider preference storage *(not available in this preview — no UI, no execution effect, write routes disabled)* |

## Dashboard HTTP surface

The dashboard (`bin/aegis-dashboard.js`) listens on `127.0.0.1` only. Mutating
requests pass a common boundary (same origin, per-process session token, JSON
body, `X-Aegis-Request`), and every governance write is delegated to the same
core writer the CLI uses — the dashboard has no authority semantics of its own.

**Supported routes** include `POST /api/runs` (New run: goal and one-time
submission id only), the execution-scoped Spec routes
(`/api/execution/:id/spec`, `spec-reply`, `spec-confirm`), the approval
challenge and `POST /approve`, `POST /api/run/:id/cancel`, evaluator
acceptance, operator feedback, owner acknowledgement, and the read-only
canvas, execution, run, governance, and event-stream views.

**Disabled routes.** These legacy write routes are not part of the supported
surface. In both server modes each answers HTTP 410 with
`{ "error": "unsupported_surface" }` before any other routing — before the
request body is read and before any file write, graph or plan save, runner
spawn, provider probe, or network activity. No credential, header, flag, or
environment variable re-enables them:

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

**Internal diagnostics.** `GET /api/graphs`, `GET /api/graphs/:graphId`,
`GET /api/plan`, and `GET /api/settings/providers` remain readable for
diagnosis. They are internal, read-only, and **not a stable public API**.

## Key Design Decisions

**Target binding is admission**
`startRun` resolves the project's registered `workingDirectory`, validates it
with the same facility `aegis project init` uses (absolute, existing directory,
outside Aegis state, canonicalized), and persists it once as the run's
`boundWorkspace`. A missing, empty, relative, unreadable, or invalid target is
refused with `target_working_directory_required` before any Spec, Plan, or
worker call. A persisted binding stays authoritative when the project
configuration later changes. Git cleanliness is not checked.

**Forced spawn over inline execution**
Every node runs in a spawned sub-agent, never inline in the orchestrator. This
gives model isolation and a clean context; token usage is what the Claude Code
CLI reports, and is labelled as estimated when it reports none.

**Verification subject**
For an implementation task in a planVersion 3 plan, the files the approved
plan declared for that task are captured, byte for byte, after the worker
completes and before `NODE_COMPLETED` is recorded; their digests are recorded
in the audit log, and the Audit Judge reviews those captured bytes (the
worker's report is passed as a claim, not evidence). This is a declared,
historical subject: it does not establish current working-tree equality and
says nothing about undeclared files or whole-repository correctness. Every
other check, and every older plan, is response-only.

**HMAC audit chain**
Every event is HMAC-chained with the previous one, and `aegis verify-chain`
re-checks it. The guarantee is conditional on key integrity: tamper-evidence
holds only against someone who cannot read the HMAC key. The default per-project
keyfile lives next to the log, so set `AEGIS_HMAC_SECRET` from elsewhere for
tamper-evidence against whoever can edit the log. The chain proves the log was
not altered after writing; it does not prove what a model said is true, and it
is not provider attestation.

**Autonomy as a dial, not a binary**
full/guarded/manual + operation-type gates + hard floor. The floor
(production_deploy, credential_access) is compiled in, not configurable. It
runs regardless of autonomy level, and governed `aegis run --goal` does not
accept an autonomy override.

**AgentExecutor interface**
All execution goes through one interface, so orchestration logic is
independent of the runtime behind it. This is an architectural property, not a
product capability. Claude Code is the default runtime; text-only Codex and
DeepSeek workers are experimental and are admitted only through operator-written,
hash-verified records (`docs/harnesses.md`). An approved policy decision binds
one verified identity per harness it uses (`attachApprovedExecutor`); a node
whose harness has no such identity fails closed at approval and again at
execution.

**Executor identity is authority**
The `claude` binary (and, for the experimental workers, the Codex executable and
the DeepSeek interpreter plus pinned `dsh` entry, where configured) is resolved and hashed once, at approval. The enforced
execution path constructs the executor from that captured identity and
revalidates it before the run and again immediately before each spawn. On that
path there is no PATH re-resolution, no `AEGIS_EXECUTOR` lookup, and no API
fallback. Executor children receive the host environment minus provider,
credential, proxy, `AEGIS_*`, and loader/runtime-injection variables.

**Memory as observations, not instructions**
The legacy memory commands inject memory context with explicit untrusted-data
delimiters. The supported `aegis run` path does not read memory.

## Version History (historical labels)

These are historical work-package labels, not package versions or current
capabilities. The current package version is `4.0.0-preview.1`.

| Label | Historical feature |
|---------|---------|
| v4.2 | Intelligent model selection, forced spawn, real cost accounting |
| v4.3 | Spec Refinement (Socratic dialogue, deterministic convergence) |
| v4.4 | Autonomy Policy (full/guarded/manual, hard floor, batch approval) |
| v4.5 | Real-time dashboard (progress bars, streaming) *(dashboard pause/resume removed)* |
| v4.6 | Checkpoint & Resume UI *(not available in this preview — capability disabled)* |
| v4.7 | Multi-provider (OpenAI/DeepSeek/Ollama, providerStrategy) *(not available in this preview — execution fails closed)* |
| v4.8 | Two-layer memory (project + personal, confidence decay) *(legacy commands only)* |
| v4.9 | Interactive DAG editor (D3.js, cycle detection, optimistic lock) *(not available in this preview — plan write routes disabled; the plan view is read-only)* |
| v5.0 | Claude API executor (HTTP) *(not available in this preview — the Claude Code CLI is required)* |
| v0.5.0 | Orchestration Runtime (`aegis run`), Dashboard Productization (Project Context; Graph API and Provider Settings writes disabled in this preview) |
