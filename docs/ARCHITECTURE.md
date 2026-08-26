# Aegis Architecture

> **Public Alpha scope.** This document describes the architecture, which is
> deliberately runtime-neutral. Product support is narrower: **Public Alpha
> executes on the Claude Code CLI only**, and does not offer multi-provider
> execution, HTTP-API execution, remote execution, checkpoint resume,
> automatic retry, or MoA. Rows below marked *(not in Public Alpha)* exist in
> the tree but are not available to users.

## System Flow

```
User Goal
    │
    ▼
┌─────────────────┐
│  Spec Agent     │  Socratic dialogue, ≤5 rounds
│  (opus)         │  → RefinedSpec (HMAC'd)
└────────┬────────┘
         │
    ▼
┌─────────────────┐
│  Plan Agent     │  DAG decomposition
│  (sonnet)       │  model_hint + harness_hint per node
└────────┬────────┘
         │
    ▼
┌─────────────────┐
│  PolicyGate     │  Risk assessment, capability grants
│                 │  Autonomy decision, model floor
└────────┬────────┘
         │
    ▼
┌─────────────────┐
│  Execute Node   │  Per-node: construct executor from the
│                 │  approved Claude Code CLI identity → spawn
└────────┬────────┘
         │
    ▼
┌─────────────────┐
│  Audit Pipeline │  3-layer: Static / LLM Judge / Consistency
│                 │  HMAC-chained event log
└────────┬────────┘
         │
    ▼
┌─────────────────┐
│  Memory Agent   │  Extract learnings → project + personal memory
│  (sonnet)       │  Confidence decay, atomic writes
└─────────────────┘
```

## Core Modules

| Module | File | Purpose |
|--------|------|---------|
| Spec Agent | src/spec-agent.ts | Socratic refinement dialogue |
| Decomposer | src/decomposer.ts | Goal → DAG plan |
| PolicyGate | src/policy-gate.ts | Risk, capability, autonomy |
| Execute Node | src/execute-node.ts | Node execution orchestration |
| SubAgent Bridge | src/subagent-bridge.ts | Executor abstraction |
| Claude API Executor | src/claude-api-executor.ts | Direct HTTP to Anthropic *(not in Public Alpha)* |
| OpenAI Executor | src/openai-executor.ts | OpenAI-compatible HTTP *(not in Public Alpha)* |
| Audit Log | src/audit-log.ts | HMAC-chained event store |
| Memory Agent | src/memory-agent.ts | Learning extraction + merge |
| Autonomy | src/autonomy.ts | Hard floor + level decisions |
| Pattern Store | src/pattern-store.ts | DAG pattern learning |
| Dashboard State | src/dashboard-state.ts | UI state from audit events |
| Orchestration Runtime | src/orchestration-runtime.ts | Orchestration engine, `aegis run` driver |
| Run Store | src/run-store.ts | RunRecord persistence + rebuild, execution state cache |
| Plan Graph | src/plan-graph.ts | PlanGraph type, DAGPlan conversion, validation |
| Keyed Mutex | src/keyed-mutex.ts | Per-key concurrent-safe locking |
| Dashboard Provider Settings | src/dashboard-provider-settings.ts | Provider preference storage *(not in Public Alpha — no UI, no execution effect)* |
| Graph API | bin/aegis-dashboard.js (Graph API endpoints) | DAG server surface *(read-only in Public Alpha)* |

## Key Design Decisions

**Forced spawn over inline execution**
Every node runs in a spawned sub-agent, never inline in the orchestrator.
This ensures real token measurement, model isolation, and clean context.

**HMAC audit chain**
Every event is HMAC-chained with the previous. Tamper detection is
mathematical, not trust-based. Key: use AEGIS_HMAC_SECRET env var for
real tamper-evidence (co-located keyfile is weaker).

**Autonomy as a dial, not a binary**
full/guarded/manual + operation-type gates + hard floor.
The floor (production_deploy, credential_access) is compiled in,
not configurable. It runs regardless of autonomy level.

**AgentExecutor interface**
All execution goes through one interface, so orchestration logic is
independent of the runtime behind it. This is an architectural property, not a
product capability: in Public Alpha the only executable runtime is the Claude
Code CLI. An approved policy decision cannot carry a non-Claude executor —
`attachApprovedExecutor` refuses it at approval time, and `execute-node`
fails closed with `executor_mismatch` at execution time.

**Executor identity is authority**
The `claude` binary is resolved and hashed once, at approval. The enforced
execution path constructs the executor from that captured identity and
revalidates it before the run and again immediately before each spawn. On that
path there is no PATH re-resolution, no `AEGIS_EXECUTOR` lookup, and no API
fallback.

**Memory as observations, not instructions**
Memory context is injected with explicit untrusted-data delimiters.
Conventions require confidence > 0.6 + seenCount >= 2 before injection.

## Version History

| Version | Feature |
|---------|---------|
| v4.2 | Intelligent model selection, forced spawn, real cost accounting |
| v4.3 | Spec Refinement (Socratic dialogue, deterministic convergence) |
| v4.4 | Autonomy Policy (full/guarded/manual, hard floor, batch approval) |
| v4.5 | Real-time dashboard (progress bars, streaming) *(dashboard pause/resume removed in Public Alpha)* |
| v4.6 | Checkpoint & Resume UI *(not in Public Alpha — capability disabled)* |
| v4.7 | Multi-provider (OpenAI/DeepSeek/Ollama, providerStrategy) *(not in Public Alpha — execution fails closed)* |
| v4.8 | Two-layer memory (project + personal, confidence decay) |
| v4.9 | Interactive DAG editor (D3.js, cycle detection, optimistic lock) *(read-only in Public Alpha)* |
| v5.0 | Claude API executor (HTTP) *(not in Public Alpha — the Claude Code CLI is required)* |
| v0.5.0 | Orchestration Runtime (`aegis run`), Dashboard Productization (Graph API, Project Context) *(Provider Settings removed in Public Alpha)* |
