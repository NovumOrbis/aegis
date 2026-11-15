# Architecture evolution

How the structure of Aegis changed from the first commit to the published tree. Each stage names the modules that existed at that point of the curated history, so it can be checked with `git show <commit>:src/`. Written in November 2026 as a retrospective; the decisions behind the changes are in [engineering-decisions.md](engineering-decisions.md), and the current structure in detail is in [../ARCHITECTURE.md](../ARCHITECTURE.md). The stages follow the months of [development-timeline.md](development-timeline.md); module counts are **[Git-verifiable]** (`git ls-tree -r --name-only <commit> -- src`), statements of what a change fixed or closed are **[Contemporaneous record]** where they rest on a commit message or ADR, and statements of what a stage meant are **[Later interpretation]**, as defined in [git-history.md](git-history.md).

## Stage A — a plugin around Claude Code's sub-agents (15–16 June; curated `be31088`, `c81d1ff`, `7f37b09`)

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

## Stage B — a standalone engine with a graph-native run model (20–30 June; curated `23aae21` to `5f9370d`)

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

Besides the structure shown, the PolicyGate of 20 June carried two automatic fan-out rules that the diagram does not show: an implementation task above 8,000 estimated tokens became two parallel workers, and a review task at risk L3 or higher became a three-round debate on one model (private P-01, P-02; removed 15 November, see Stage F). The worktree was allocated for each execution, not for each node, and `aegis run` (29 June) never used it. [Git-verifiable] The graph-native run model arrived on 29 June (`a1459f7`), in June, not July. [Git-verifiable]

This is the widest the architecture ever was: autonomy levels, checkpoints, several provider executors, a worktree for each execution, experience memory and an editable DAG were all present. The run model of [design/orchestration-runtime](../design/orchestration-runtime.md) — a `PlanGraph`, a `RunRecord`, a status machine with explicit human gates — is still the spine of the published tree.

## Stage C — authority as a layer of its own (July to early September; curated `573b373` to `1f044bf`)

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

July added a Graph API (4 July, `8dd0421`, never called by the page), mixture-of-agents and an OpenAI-compatible serve API (7–8 July); August added the S1 boundary, executor identity and the plan approval gate of 15 August (`f0facba`). [Git-verifiable] The shape of a run barely changed; what changed is that every arrow became a recorded, checked binding. At the same time several Stage B parts were closed rather than secured: MoA, checkpoint resume, learned-pattern reuse and the serve API were disabled; graph editing was later answered with HTTP 410; recursive orchestration stayed a set of contracts. By the September baseline one harness (Claude Code) carried every role.

## Stage D — a human governance plane (September; curated `b338c2b` to `90af45f`)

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

## Stage E — several native harnesses behind one boundary (October; curated `096a82a` to `a5c1c02`)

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

## Stage F — the published tree (November; curated `4c91502` to the 15 November commits)

No new module in the curated history. The October export had already left out the plugin files; the November archive work removed the serve launcher and private records, and the November fixes changed behaviour only inside existing modules (recovery records, lock and short-write handling, prototype-key node ids, dashboard host and escape handling, read-tool denials for the no-tool roles). Code that is kept for study but not reachable from the CLI or the dashboard is listed in the [README](../../README.md#how-it-works).

**15 November correctness pass.** A bounded correctness pass changed the structure of the `0.6.0-prealpha.1` line in three places, and was then ported into this tree. [Contemporaneous record for the 0.6.0 line, where it is uncommitted; Git-verifiable for the port into this tree, see below]

- *Execution.* The automatic fan-out rules were removed from the sub-agent bridge (the bridge file lost most of about 420 changed lines): a governed node starts exactly one worker, a plan that annotates a multi-worker strategy is refused by the planner contract before approval, and a governed dispatch of one is refused before any spawn (A1). Parallelism remains between independent nodes, up to the run's concurrency ceiling.
- *Process handling.* On the 0.6.0 line a new module, `claude-cli-process`, owns the Claude CLI child; in this tree the same behaviour is in `runClaudeCli` (`src/subagent-bridge.ts`). It terminates a timed-out or over-limit worker (SIGTERM, then SIGKILL after 5 seconds) before the failure is recorded (A5) and decodes output as one UTF-8 stream (A17).
- *Audit log and verification.* The audit log gained evidence-preserving torn-tail recovery (A2, `AUDIT_TAIL_RECOVERED`); a failed static check projects `UNVERIFIED` instead of `SKIPPED` (A6); `aegis run` separates execution, verification and acceptance and exits 3 for a completed but unverified run (A3).

The same fixes were then ported into this `4.0.0-preview.1` tree on 15 November, file by file (a three-way adaptation, not a merge or cherry-pick of the 0.6.0 line); in this tree A5 and A17 live in `runClaudeCli` in `src/subagent-bridge.ts` rather than in a separate `claude-cli-process` module. The port and the consolidation that followed are committed here with their own date, 15 November 2026: `f1b3bde` (the six fixes), `506397a` (convergence on one main line and removals), `e98ac12` (function splits) and `fa90f46` (failed-run exit status, `--open` test, multi-worker strategies removed), followed by one documentation commit. [Git-verifiable]

## What stayed constant

- Deterministic code decides scheduling, policy and assignment; models plan, work and review.
- Everything that matters is an event in one append-only, HMAC-chained log, and state is projected from it.
- A missing record is shown as missing (`UNVERIFIED`, `SKIPPED`, `UNKNOWN_LEGACY`), never as success.
- No runtime dependencies; persistence is files written atomically under the project directory.
