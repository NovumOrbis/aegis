# Aegis Architecture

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
│  Execute Node   │  Per-node: resolve executor → spawn
│                 │  CLI / API / OpenAI-compat / Ollama
└────────┬────────┘
         │
    ▼
┌─────────────────┐
│  Audit Pipeline │  3-layer: Consistency / Safety / Quality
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
| Claude API Executor | src/claude-api-executor.ts | Direct HTTP to Anthropic |
| OpenAI Executor | src/openai-executor.ts | OpenAI-compatible HTTP |
| Audit Log | src/audit-log.ts | HMAC-chained event store |
| Memory Agent | src/memory-agent.ts | Learning extraction + merge |
| Autonomy | src/autonomy.ts | Hard floor + level decisions |
| Pattern Store | src/pattern-store.ts | DAG pattern learning |
| Dashboard State | src/dashboard-state.ts | UI state from audit events |
| Orchestration Runtime | src/orchestration-runtime.ts | Orchestration engine, `aegis run` driver |
| Run Store | src/run-store.ts | RunRecord persistence + rebuild, execution state cache |
| Plan Graph | src/plan-graph.ts | PlanGraph type, DAGPlan conversion, validation |
| Keyed Mutex | src/keyed-mutex.ts | Per-key concurrent-safe locking |
| Dashboard Provider Settings | src/dashboard-provider-settings.ts | Provider config UI + validation |
| Graph API | bin/aegis-dashboard.js (Graph API endpoints) | Interactive DAG editor server surface |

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
All execution goes through one interface. Swap Claude CLI for HTTP API,
OpenAI, Ollama, or any future agent without changing orchestration logic.

**Memory as observations, not instructions**
Memory context is injected with explicit untrusted-data delimiters.
Conventions require confidence > 0.6 + seenCount >= 2 before injection.

## Version History

| Version | Feature |
|---------|---------|
| v4.2 | Intelligent model selection, forced spawn, real cost accounting |
| v4.3 | Spec Refinement (Socratic dialogue, deterministic convergence) |
| v4.4 | Autonomy Policy (full/guarded/manual, hard floor, batch approval) |
| v4.5 | Real-time dashboard (progress bars, streaming, pause/resume) |
| v4.6 | Checkpoint & Resume UI |
| v4.7 | Multi-provider (OpenAI/DeepSeek/Ollama, providerStrategy) |
| v4.8 | Two-layer memory (project + personal, confidence decay) |
| v4.9 | Interactive DAG editor (D3.js, cycle detection, optimistic lock) |
| v5.0 | Claude API executor (CLI → HTTP fallback, no CLI required) |
| v0.5.0 | Orchestration Runtime (`aegis run`), Dashboard Productization (Graph API, Provider Settings, Project Context) |
