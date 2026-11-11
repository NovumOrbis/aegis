# Architecture evolution

How the structure of Aegis changed from the first commit to the published tree. Each stage names the modules that existed at that point of the curated history, so it can be checked with `git show <commit>:src/`. Written in November 2026 as a retrospective; the decisions behind the changes are in [engineering-decisions.md](engineering-decisions.md), and the current structure in detail is in [../ARCHITECTURE.md](../ARCHITECTURE.md).

## Stage A — a plugin around Claude Code's sub-agents (15–16 June)

16 source modules. The skills ran inside a Claude Code session and shelled out to a small CLI for anything that had to be deterministic or signed.

```mermaid
flowchart LR
  U[User in Claude Code] --> S["/aegis:orchestrate skill"]
  S --> PA[Plan Agent definition]
  S --> CLI[bin/aegis.js bridge]
  CLI --> D[decomposer: task DAG]
  CLI --> SCH[scheduler: deterministic waves]
  SCH --> SB["subagent-bridge: claude -p per node"]
  SB --> A1[static-audit] --> A2[llm-judge] --> A3[consistency-checker]
  A3 --> R[remediation decision]
  CLI --> L[(audit-log.jsonl, HMAC chain)]
  CLI --> P[(pattern-store, cost-ledger)]
```

What already held: planning and scheduling were separate; scheduling was code, not a model (`scheduler.ts`); every step was written to an append-only, HMAC-chained log (`audit-log.ts`); output went through three audit layers, cheapest first. What did not: the planner and the loop lived in a chat session, so nothing survived the session and nothing could supervise several projects.

## Stage B — a standalone engine with a graph-native run model (end of June)

53 modules by 29 June. The CLI became the product; a local dashboard (`bin/aegis-dashboard.js`, `bin/dashboard.html`) appeared next to it.

```mermaid
flowchart TB
  subgraph Plan
    ST[spec-trigger / spec-agent / spec-state] --> DEC[decomposer] --> PG[plan-graph]
  end
  subgraph Run
    RT[orchestration-runtime] --> RS[(run-store: RunRecord, status machine)]
    RT --> POL[policy-gate: concurrency, risk, model choice]
    POL --> EX[execute-node]
    EX --> REG[harness-registry / provider-registry]
    REG --> W1[claude -p] & W2[claude-api / openai / omnigent executors]
    EX --> WT[worktree-manager: isolation]
  end
  subgraph Learn
    MEM[memory-store / memory-agent / memory-context]
    PAT[pattern-store / strategy-adapter]
  end
  Plan --> Run
  Run --> AUD[audit pipeline] --> LOG[(audit log)]
  DASH[dashboard: canvas, DAG editor, run lifecycle] --> RT
```

This is the widest the architecture ever was: autonomy levels, checkpoints, several provider executors, isolation per node, experience memory and an editable DAG were all present. The run model of [design/orchestration-runtime](../design/orchestration-runtime.md) — a `PlanGraph`, a `RunRecord`, a status machine with explicit human gates — is still the spine of the published tree.

## Stage C — authority as a layer of its own (July to early September)

From July the growth is no longer in features but in **authority**: who may decide, what a decision binds, and what evidence a later step can rely on. Modules added in this stage include `execution-id`, `audit-canon`, `audit-authority`, `audit-repair`, `output-paths`, `protected-cleanup`, `atomic-file`, `persisted-append`, `platform-capabilities`, `capability-profile`, `policy-decision-guard`, `policy-source-verify`, `executor-identity`, `deliverable-authority`, `assignment/`, `reviewer-assignment`, `verification-state`, `planner-contract`, `agent-invocation` and `claude-code-adapter` (93 modules by 6 September).

```mermaid
flowchart LR
  GOAL[goal] --> SPEC[Spec Agent] --> PLAN[Plan Agent via claude-code-adapter]
  PLAN -->|planner-contract| PG[plan graph]
  PG --> GATE[PolicyGate + assignment engine]
  GATE -->|PolicyDecision, bound and persisted| DS[(decision-store)]
  DS --> EXE[execute-node]
  EXE -->|executor identity re-checked before spawn| WK[worker]
  WK --> OUT[execution-scoped outputs]
  OUT --> REV[reviewer assignment + judge contract]
  REV --> VS[verification-state: VERIFIED / UNVERIFIED / SKIPPED]
  VS --> LOG[(canonical, HMAC-chained audit log)]
```

The shape of a run barely changed; what changed is that every arrow became a recorded, checked binding. At the same time several Stage B parts were closed rather than secured: MoA, checkpoint resume, learned-pattern reuse and the serve API were disabled; graph editing was later answered with HTTP 410; recursive orchestration stayed a set of contracts. By the September baseline one harness (Claude Code) carried every role.

## Stage D — a human governance plane (September)

ADR-007 made the dashboard a second front end over the same governance primitives the CLI uses, never a second authority: `plan-approval`, `cancellation`, `acceptance-record`, `human-governance`, `governance-view`, `operator-principal`, `operator-attribution`, `run-admission`, `spec-reply`. Review moved from the worker's answer to the declared files (`artifact-scope`, `artifact-subject`).

```mermaid
flowchart LR
  CLI[aegis CLI] --> PRIM
  DB[dashboard, operator session] --> PRIM
  subgraph PRIM[one primitive per governance record]
    AP[plan approval] 
    CA[cancellation]
    AC[acceptance]
    SR[spec reply / confirm]
  end
  PRIM --> LOG[(audit log)]
```

## Stage E — several native harnesses behind one boundary (October)

The harness boundary (`harness-adapter`, `harness-invoke-options`, `execution-profile`) gained a Codex adapter (`codex-cli-adapter`, `codex-native-profile`, a verified `codex-model-catalog`) and a DeepSeek adapter over ACP (`deepseek-acp-adapter`, `dsh-profile`), both limited to text. Delegation started by a harness itself goes back through Aegis (`delegate-mcp-bridge`, `delegation`, `delegation-grant`), so a child task is admitted, profiled and recorded like any other. Worker tool use is recorded from the harness's own transcript (`tool-activity`), and an output contract confines tool-less text nodes (`r3-output-contract`). 130 modules by 31 October.

```mermaid
flowchart LR
  EXE[execute-node] --> HA[harness-adapter]
  HA --> CC[Claude Code]
  HA --> CX[Codex, text-only profile]
  HA --> DS[DeepSeek dsh over ACP, text-only profile]
  CC & CX & DS -->|aegis_delegate over MCP| DEL[delegation + grant] --> EXE
  CC --> TL[tool ledger from transcript]
```

## Stage F — the published tree (November)

No new module. The October export had already left out the plugin files; the November archive work removed the serve launcher and private records, and the November fixes changed behaviour only inside existing modules (recovery records, lock and short-write handling, prototype-key node ids, dashboard host and escape handling, read-tool denials for the no-tool roles). Code that is kept for study but not reachable from the CLI or the dashboard is listed in the [README](../../README.md#how-it-works).

## What stayed constant

- Deterministic code decides scheduling, policy and assignment; models plan, work and review.
- Everything that matters is an event in one append-only, HMAC-chained log, and state is projected from it.
- A missing record is shown as missing (`UNVERIFIED`, `SKIPPED`, `UNKNOWN_LEGACY`), never as success.
- No runtime dependencies; persistence is files written atomically under the project directory.
