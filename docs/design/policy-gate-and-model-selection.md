> **Historical record — partly implemented.**
> Written 2026-06-16 during private development of Aegis (June 2026 design for what was then planned as v3.0.0, "Govern"; long before the v4.0.0-preview line). Reproduced from the development history as it stood in the v4.0.0-preview.1 source snapshot; the text below the line is the original, with only the edits listed here.
> It records a design as proposed at the time. It is not a description of the current code, not a roadmap, and not a claim that the current snapshot was verified against it. Version numbers and future work named in it are plans of that time, none of which is a commitment. Aegis is an experimental reference implementation whose active development has stopped.
>
> **Differences from the current tree** (checked against the source on 2026-11-11, by reading code, not by running it):
> - The status line "APPROVED — decisions locked" and the test counts (362, target 412–417) describe the June plan. The approval process is private and is not evidenced here.
> - D1, D2 and D4 are implemented: `PolicyConfig` keys `maxConcurrency`, `l4ModelFloor`, `failureThreshold`, `requireApprovalForTypes`, `modelTierMap`, `modelTierByRisk` and `POLICY_DEFAULTS` (3, opus, 2) exist (`src/policy-gate.ts:91-104`, `:231-235`), with the fixed `riskCap` of L4 to 1 and L3 to 2 (`src/policy-gate.ts:429-433`). The decision field is named `maxConcurrency`, not `concurrency` (line 329), and `maxWaveWidth(dag)` is not part of the ceiling. `PolicyGate.evaluate()` is the function `evaluatePolicyWithConfig` (line 1397). `PolicyDecision` carries many later additions (executor, plan hash, project and policy-source identity), so the "no further fields required" statement is outdated.
> - `modelTierMap` is not free: values are checked against an approved catalogue of model ids (`src/policy-gate.ts:881-905`). Tiers still name Claude models only.
> - Model selection (Q3) is only partly built. `src/model-selection.ts:49-62` resolves policy, then plan hint, then default; there is no `learnedPref`, `LearnedTierPreference` or `bestTierFor`. `"learned"` exists only as a value in the `ModelSource` type (`src/policy-gate.ts:84`); `learnedPatternReuse` is compile-time off (`src/capability-profile.ts:11`). The recorded `model_source` values are `user | policy | plan_hint | node_type | default` (`src/execute-node.ts:276`). A rule-based assignment engine and a static model catalogue now exist (`src/assignment/engine.ts`, `src/model-intelligence/catalog.ts`); they were not examined in detail.
> - The pre-execution review (D5, Step 4, the "CLI review fallback" using `createCliPrompter()`) took another form: a human plan-approval gate (`src/plan-approval.ts`, `bin/aegis.js` `await-approval`, the dashboard). `createCliPrompter` is not used in `bin/aegis.js`. `policy-eval` exists but is evaluation-only and rejects `--exec` (`bin/aegis.js:586-589`).
> - The orchestrate skill (`skills/orchestrate/SKILL.md`) and the `CLAUDE.md`, `CHANGELOG.md` files named in §Files are not in this repository. The delivery adapter `allowGitOps` change was not found in `src/delivery-adapters.ts`, and the snapshot has no delivery step (README, "Original vision" table). Tool filtering by grant now goes through `filterToolsByResolution` (`src/subagent-bridge.ts:52`, `:350`).
> - Holds: `POLICY_DECISION` is an audit event (`src/audit-log.ts:85`); `model_source` is logged on `NODE_STARTED` (`src/subagent-bridge.ts:1271`); failure-history tightening with a threshold exists (`src/policy-gate.ts:1408`, `:1652`), but the governed run does not apply it, only the planning-only `policy-eval` does (`KNOWN_LIMITATIONS.md`); the scheduler default of 3 (`src/scheduler.ts:74`); no policy DSL, no `rateLimitBudget`, and L4 baseline requiring approval with the floor model (`src/policy-gate.ts:420`). An unknown risk level now falls back to the L4 baseline (line 423).
>
> **Design status today:** The deterministic gate, the L4 model floor, the failure threshold, the concurrency ceiling and the audit trail are implemented, and much has grown beyond this text. The learned model selection, the CLI review fallback and the delivery grant were not built, and the Dashboard follow-on became the plan-approval gate.
>
> **Edits made for publication:** 1 line (the readiness verdict): an AI model name used to name the implementing agent was replaced with the neutral placeholder `[implementing agent]`; no technical content changed.
>
> References in the text to documents, pull requests, branches or review rounds that are not in this repository point at private development records.

---

# Aegis Architecture Evolution — PolicyGate, Worker Scaling & Model Selection

- **Status:** **APPROVED — decisions locked, implementation-ready (PolicyGate core).**
  Dashboard is a sequenced follow-on (see §Dashboard).
- **Author:** Aegis core
- **Target version:** v3.0.0 ("Govern")
- **Date:** 2026-06-16
- **Scope:** Answers Q1 (worker scaling), Q2 (PolicyGate), Q3 (model selection),
  plus the pre-execution Dashboard review gate.
- **Non-goal:** This document ships zero runtime code. TypeScript below is
  **type declarations only**; all logic is expressed as decision tables and
  pseudocode.

---

## Locked decisions (2026-06-16)

These supersede the original "Open questions" section and drive the interfaces
below:

| # | Decision | Effect |
|---|----------|--------|
| **D1** | `l4ModelFloor: "opus" \| "sonnet"` in `.aegis/policy.json`, **default `"opus"`**. | L4 nodes are pinned to the floor tier; user may relax to `"sonnet"`. Replaces old open-Q2. |
| **D2** | `failureThreshold: 1 \| 2 \| 3`, **default `2`** (consistent with the strategy-adapter "1 anecdote, 2 luck, 3 trend" logic). | A task type must have **≥ `failureThreshold`** recorded failures of a tightening kind before PolicyGate forces approval / drops a capability. Replaces old open-Q3. |
| **D3** | **PolicyGate is implemented before the Dashboard.** | v3.0.0 ships PolicyGate + model selection + adaptive concurrency with a CLI review fallback; the Dashboard lands in a following milestone. |
| **D4** | `maxConcurrency` is user-configurable in `.aegis/policy.json`. **Adaptive ceiling = `min(maxConcurrency, maxWaveWidth(dag), riskCap)`** where `riskCap`: L4→1, L3→2, else `maxConcurrency`. Default `maxConcurrency = 3`. | `rateLimitBudget` (tier-weighted API throttle) is **dropped from v3.0.0** — explicitly out of scope (see §What NOT to build). |
| **D5** *(new req)* | The Dashboard must render the **full decomposed DAG + the `PolicyDecision`** *before* execution; the user reviews and clicks **Go**. This **replaces** the text-based Step 4 approval in the orchestrate skill. | Approval UX becomes a single pre-flight review gate; the per-node `ApprovalGate` machinery is reused as the signal sink. |

---

## 0. Where we are today (grounded baseline)

So the design integrates instead of inventing, here is the *actual* current flow
and the symbols each new component will touch:

```
/aegis:orchestrate <task>
  │
  ├─ Plan Agent (LLM, ONE call)         decomposer.ts        → DAGPlan { goal, risk_level, nodes[] }
  │     └ DAGNode already has optional `preferredModel?` (set later by P4 adapter)
  │
  ├─ StrategyAdapter (deterministic)    strategy-adapter.ts  → may downgrade risk_level + set preferredModel
  │     └ adaptStrategy(): only when learned pattern reuseCount ≥ 3 AND quality ≥ 80; never touches L4
  │
  ├─ Scheduler (deterministic, P2)      scheduler.ts         → Kahn topo-sort + parallel dispatch
  │     └ maxConcurrency ?? 3 ; getReadyNodes() = maxConcurrency − running
  │
  ├─ ApprovalGate (per node)            approval-gate.ts     → L1 auto · L2 auto+log · L3 prompt · L4 mandatory
  │
  ├─ SubAgentBridge.execute()           subagent-bridge.ts   → runs each node
  │     └ tools = TOOL_ALLOWLIST[nodeType]   (static, per-type)
  │     └ model = THIS.MODEL for *every* node  ← see gap below
  │     └ logs NODE_STARTED { …, model } to AuditLog
  │
  ├─ quality-scorer.ts + cost-ledger.ts → QualityScore (badge) + per-node tokens
  │
  └─ PatternStore.recordSuccess/Failure  pattern-store.ts    → learns agentAssignments {nodeId→{type,model}}, quality, reuseCount
```

Two facts from the code drive the whole design:

1. **The model is not actually per-node yet.** `SubAgentBridge.execute()` calls
   `this.executor(spec.description, tools, this.model)` — `this.model` is the
   single bridge-wide default. `SubAgentSpec.model?` and `DAGNode.preferredModel?`
   both exist but **are never read at dispatch**. The audit log *does* record a
   `model` field, but it is the bridge default, not a resolved per-node choice.
   Q3 closes this gap.

2. **Tool grants are already centralized** in `TOOL_ALLOWLIST: Record<NodeType,
   string[]>`. That single map is the natural enforcement point for
   `allowShell` / `allowFileWrite` / `allowNetwork` / `allowGitOps` — PolicyGate
   filters it rather than re-architecting tool wiring.

Neither `.aegis/policy.json` nor a `POLICY_DECISION` audit event exists today —
both are new and additive.

---

## Q1 — Worker Agent scaling

### Is 3 the right default?

Yes, as a *floor* default — but the current implementation treats concurrency as
a static constant, and that is the real defect. The right model is an **adaptive
ceiling** computed from four independent limits, of which 3 is a safe baseline
for the common case.

### What actually limits concurrency (in priority order)

| Limit | Binding? | Why it matters for Aegis specifically |
|-------|----------|----------------------------------------|
| **DAG wave width** | **Hard structural cap** | `getReadyNodes()` can never return more nodes than the widest ready "wave." Plans are 2–12 nodes; the median ready-wave is ~2–4. **Raising `maxConcurrency` above the widest wave does literally nothing.** This is the first thing to bound against. |
| **API rate limits (ITPM/OTPM/RPM)** | **The binding external limit** | Each worker is an independent `claude -p` call. N concurrent workers multiply tokens-per-minute by N. 10 concurrent Opus streams at ~4K output tokens each can trip OTPM on standard tiers → 429 storms → retries → *slower* than 3. This scales with **model tier**: Opus burns OTPM far faster than Haiku for equal latency. |
| **Concurrent-write coherence** | **Correctness hazard, not perf** | The DAG serializes *dependent* work, so parallel siblings are independent *by construction* — coherence is mostly protected. The residual risk: two `implement`/`deliver` siblings mutating the **same file or the same git working tree** at once. This is a safety reason to *cap* concurrency for write-capable, higher-risk nodes — not a throughput knob. |
| **Cost (burst, not total)** | Soft | Concurrency doesn't change *total* spend — same tokens either way. It changes *burst rate* and blast radius if something loops. Not a reason to cap throughput; it *is* a reason to tier models (Q3). |
| **Orchestrator memory/context** | Negligible at this scale | The orchestrator accumulates `completedOutputs` for the consistency layer. For ≤12 nodes this is trivial. Not a real constraint until DAGs are far larger than current limits allow. |

**Conclusion:** coherence and context are *not* the binding constraints at
Aegis's DAG sizes; **wave width and rate limits are.** Coherence matters only as
a safety cap on concurrent writers.

### 3 vs 5 vs 10

| Default | Helps when… | Costs / risks | Verdict |
|---------|-------------|---------------|---------|
| **3** | research fan-out, typical 2–4-wide waves | leaves a wide (5+) wave slightly under-parallelized | **Best general default.** Covers the median wave, sits well under standard-tier rate limits, bounds concurrent-write blast radius to 3. |
| **5** | wide research/review fan-outs (≥5 roots) | needs a higher API tier to avoid 429s on Opus-heavy waves; 5 concurrent writers raise collision odds | Good **opt-in** for read-heavy plans on higher API tiers. Not a safe universal default. |
| **10** | almost never — requires a ≥10-wide wave, which the 12-node ceiling barely permits and plans rarely produce | thundering-herd on shared files; near-certain rate-limit thrash on any non-Haiku tier; diminishing-to-negative returns | **Reject as a default.** Only sane for massively-parallel *read-only* (research) Haiku workloads, and only via explicit policy. |

### Principled default + configuration strategy

Replace the static constant with a computed effective ceiling **(D4, locked)**:

```
effectiveConcurrency =
  min(
    config.maxConcurrency,     # user ceiling from .aegis/policy.json (default 3)
    maxWaveWidth(dag),         # structural: never spawn more than can run in the widest ready wave
    riskCap(dag.risk_level)    # safety: L4→1, L3→2, else config.maxConcurrency
  )
```

- **`config.maxConcurrency` default is 3.** Backwards compatible with every
  existing test that relies on the Scheduler's `?? 3`.
- **`riskCap`** is a fixed (non-configurable) safety function that serializes
  dangerous work: **L4 → 1** (blast-radius containment), **L3 → 2**, L1/L2 →
  `config.maxConcurrency`.
- **`rateLimitBudget` is intentionally NOT part of v3.0.0** (D4). Tier-weighted
  API throttling is deferred; see §What NOT to build. This keeps the ceiling a
  pure function of plan + config (no live API-tier accounting).
- The ceiling is **emitted by PolicyGate** (Q2) as `PolicyDecision.concurrency`,
  so Q1 is not a separate subsystem — it is one field of the decision.

The Scheduler keeps its existing `maxConcurrency` option; PolicyGate supplies the
computed value. Determinism (P2) is preserved — every input is static plan/config
data.

---

## Q2 — PolicyGate

### Placement

PolicyGate sits **after** plan production (and after the optional
StrategyAdapter), and **before** the Scheduler dispatches anything. It is the
**last word before execution** — consistent with **P1 (Trust Nothing, Verify
Everything)**. The StrategyAdapter *suggests* (hints, risk downgrades);
PolicyGate *authorizes* (grants capabilities, sets ceilings) and can override
any suggestion. A suggestion can never loosen the gate.

```
DAGPlan ──▶ [StrategyAdapter: suggest] ──▶ [PolicyGate: authorize] ──▶ Scheduler + Bridge
                       │                              │
                       └ may downgrade risk          └ enforces ceilings; L4 floor; emits PolicyDecision
                         + set preferredModel           + writes POLICY_DECISION to AuditLog
```

### Inputs

1. **DAGPlan** — overall `risk_level` and each node's `type` + `risk_level`.
2. **`.aegis/policy.json`** — user-configured ceilings and grants (declarative
   JSON only; no expression language — see "What NOT to build").
3. **PatternStore** — `findRelevantFailures(goal)` to *tighten* policy when a
   task type has a failure history (e.g. prior `agent_error`/`timeout` on shell
   → drop `allowShell`, force human approval).

### Evaluation logic (deterministic, P2)

Two-phase, **most-restrictive-wins**:

**Phase A — derive a baseline from DAG risk_level** (the safe default when no
policy file exists, chosen so it equals *today's* behavior at L1/L2):

| risk_level | autoExecute | allowFileWrite | allowShell | allowNetwork | allowGitOps | concurrency cap | default modelTier |
|------------|-------------|----------------|-----------|--------------|-------------|-----------------|-------------------|
| L1 | ✅ | ✅ | ✅ | ✅ | ❌ | maxConcurrency | sonnet |
| L2 | ✅ | ✅ | ✅ | ✅ | ❌ | maxConcurrency | sonnet |
| L3 | ⚠ per-node | ✅ | ✅ | ✅ | ❌ | 2 | sonnet |
| L4 | ❌ | ⚠ approval | ⚠ approval | ✅ | ⚠ approval | 1 | **`l4ModelFloor` (default opus, D1)** |

**Phase B — intersect, never loosen:**

```
for each capability c:
    decision[c] = AND( baseline[c],
                       policyFile[c]   ?? true,    # file may only tighten
                       failureHistory.permits(c) ) # history may only tighten
```

- The **user policy file can only remove grants**, never add ones the baseline
  withholds (you cannot policy-file your way to gitOps on an L1 plan if the
  baseline says no — though gitOps is keyed off node *type* `deliver`, see
  per-node below).
- **Per-node refinement:** capabilities are also masked by node type — e.g.
  `allowShell` is only ever *relevant* to `implement`/`test` nodes;
  `allowGitOps` only to `deliver` nodes; `allowNetwork` only to
  `research`/`review`. A grant that doesn't apply to a node type is a no-op for
  that node.
- **Failure-history tightening (D2):** if `findRelevantFailures(goal)` returns a
  failure of a tightening kind (`agent_error` / `timeout` / `static_audit` on a
  shell-using type) whose `occurrences >= config.failureThreshold` (**default
  2**), force `requireHumanApproval` for the offending node type and drop the
  capability most associated with the failure. Below the threshold the failure
  surfaces as a warning in `rationale` only — no tightening. Mapping of
  failureType → capability dropped:
  - `timeout` / `agent_error` on `implement`/`test` → drop `allowShell`
  - `static_audit` / `consistency` → no capability drop; force approval only.

### Capability → enforcement mapping (this is why it's cheap to build)

| PolicyDecision field | Enforced by | Mechanism |
|----------------------|-------------|-----------|
| `autoExecute` / `requireHumanApproval` | **Scheduler + ApprovalGate** | when false, route the node through `checkApprovalGate()` before `markStarted()` |
| `allowFileWrite` | **SubAgentBridge** | remove `Write`,`Edit` from `TOOL_ALLOWLIST[nodeType]` |
| `allowShell` | **SubAgentBridge** | remove `Bash` |
| `allowNetwork` | **SubAgentBridge** | remove `WebSearch` |
| `allowGitOps` | **delivery-adapters** | refuse `git` method when false (already path-hardened; add a grant check) |
| `concurrency` | **Scheduler** | passed as `maxConcurrency` |
| `modelTier` | **ModelSelectionStrategy → SubAgentBridge** | resolved model id (Q3) |

Every grant maps to an **existing** enforcement surface. PolicyGate adds a
filter; it does not rewire execution.

### Integration with existing components

- **Scheduler** (`scheduler.ts`): no API change. PolicyGate supplies
  `maxConcurrency`; the orchestrator consults
  `decision.requireHumanApproval`/`autoExecute` to decide whether to call
  `checkApprovalGate()` before `markStarted()`. The Scheduler already accepts
  `auditLog` + `executionId`.
- **SubAgentBridge** (`subagent-bridge.ts`): add an optional `policy?:
  PolicyDecision` to `BridgeOptions`. `execute()` computes
  `effectiveTools = filterTools(TOOL_ALLOWLIST[nodeType], policy)`. When `policy`
  is absent, it uses the full allowlist — **identical to today**.
- **ApprovalGate** (`approval-gate.ts`): reused as-is. PolicyGate's
  `requireHumanApproval` simply forces a node down the L3/L4 path regardless of
  the node's nominal risk.
- **PatternStore** (`pattern-store.ts`): read-only input via the existing
  `findRelevantFailures()`. No schema change.
- **AuditLog**: new additive event `POLICY_DECISION` (see migration). The full
  decision is logged so replay/audit can answer "why was shell denied here?"

### Exact call-stack integration (where PolicyGate runs)

Aegis orchestration is **skill-driven**: the Plan Agent follows
`skills/orchestrate/SKILL.md` and invokes deterministic engine code through the
`bin/aegis.js` CLI bridge (existing commands: `schedule | audit-append |
pattern-lookup | cost-summary | replay | verify-chain`). PolicyGate plugs in as a
**new CLI command** called between decomposition and scheduling — no programmatic
orchestrator class is introduced.

**New command:** `node bin/aegis.js policy-eval <plan.yml> [--exec <id>]`
1. `loadPlanFromYaml(planPath)` → `DAGPlan` (already exists, decomposer.ts).
2. Load `.aegis/policy.json` if present → `PolicyConfig` (absent ⇒ `{}`).
3. Construct `PatternStore` (read-only) for D2 failure lookups.
4. `decision = policyGate.evaluate(plan, execId, { config, patternStore })`.
5. For each node, precompute `ModelSelectionStrategy.resolve(...)` and fold the
   resolved `model` + `model_source` into `decision.nodes[id]` (so the Dashboard
   shows the concrete model, and the bridge needn't re-resolve).
6. Append a `POLICY_DECISION` audit event carrying the full decision.
7. Print the `PolicyDecision` JSON to stdout.

**Revised orchestrate-skill flow** (the call stack, top to bottom):

```
skills/orchestrate/SKILL.md
  Step 2  pattern-lookup            node bin/aegis.js pattern-lookup …      (existing)
  Step 3  decompose + adapt         decomposer.ts → .aegis/current-plan.yml (existing)
  Step 3.5 (NEW) policy-eval        node bin/aegis.js policy-eval .aegis/current-plan.yml --exec <id>
                                     → PolicyGate.evaluate() + ModelSelectionStrategy.resolve()
                                     → writes POLICY_DECISION ; prints PolicyDecision JSON
  Step 4  (REPLACED, D5) review     Dashboard renders DAG + PolicyDecision → user clicks "Go"
                                     (v3.0.0 fallback: CLI prints the table and uses the existing
                                      createCliPrompter() to confirm — single pre-flight prompt,
                                      not per-node)
  Step 5  schedule                  new Scheduler(nodes, { maxConcurrency: decision.concurrency, … })
  Step 6  per-node execute          bridge.execute(spec) with BridgeOptions.policy = decision.nodes[id]
                                     → tools filtered, model = decision.nodes[id].model
                                     → NODE_STARTED logs { model, model_source }
                                     → if decision.nodes[id].requireHumanApproval (and not pre-approved
                                       at Step 4), route through checkApprovalGate() before markStarted()
```

The single, unambiguous insertion point is **Step 3.5 (`policy-eval`)**:
after the plan exists and after any StrategyAdapter pass, before any node is
scheduled. The decision is computed exactly once per execution and is immutable
thereafter.

---

## Q3 — Model selection intelligence

### Flow

```
Plan Agent  ──▶  node.modelHint (soft suggestion; today's `preferredModel` field, repurposed)
                      │
StrategyAdapter ──▶  may set modelHint from a learned pattern's agentAssignments
                      │
PolicyGate     ──▶  decision.modelTier  (HARD override: L4 ⇒ opus, regardless of hint)
                      │
ModelSelectionStrategy.resolve(node, hint, policyTier, learnedPref)
                      │  precedence: policyTier > learnedPref(if confident) > hint > default
                      ▼
              resolvedModel  ──▶  SubAgentBridge.execute() uses it (closes the current gap)
                      │
              AuditLog NODE_STARTED { model: resolvedModel, model_source }   ← now the REAL model
                      │
quality-scorer + cost-ledger  ──▶  (tier, quality, tokens) per node type
                      │
PatternStore  ──▶  learns best quality/cost ratio per (taskType, tier)  ──▶ feeds future learnedPref
```

### Design points

1. **`modelHint` is advisory.** Rename the *concept* of `DAGNode.preferredModel`
   to a hint (keep the field name for compatibility; treat it as non-binding).
   The Plan Agent may suggest a tier per node; nothing is forced by the plan.
2. **PolicyGate is the only hard override.** `decision.modelTier` wins
   unconditionally (e.g. L4 ⇒ `opus`). This is the safety lever.
3. **Tiers are abstract; ids are config.** `PolicyDecision` carries a `ModelTier`
   (`"haiku" | "sonnet" | "opus"`), never a concrete id. The mapping
   `tier → "claude-…"` lives in `.aegis/policy.json` so model id churn never
   touches code or the audit schema.
4. **Audit logs the resolved model + its source.** `NODE_STARTED` gains a
   `model_source` field (`"policy" | "learned" | "hint" | "default"`) so the
   trail explains *why* each model was chosen — directly serving P4's
   tamper-evident "explain every decision" goal.
5. **PatternStore closes the loop.** It already records
   `agentAssignments {nodeId → {type, model}}` and `qualityScore`; the
   cost-ledger records tokens. The learning addition: aggregate
   **quality-per-1k-tokens per (taskType, tier)** and expose a deterministic
   `bestTierFor(taskType)` that `ModelSelectionStrategy` consults as
   `learnedPref`. Gate it behind the same confidence discipline the
   StrategyAdapter already uses (≥ N reinforcing samples) so a single cheap-and-
   lucky Haiku run can't demote everything to Haiku.

---

## Dashboard (D5) — pre-execution review gate

**Requirement:** before any node runs, the user sees the **full decomposed DAG**
and the **`PolicyDecision`**, reviews them, and clicks **Go**. This replaces the
text-based per-node Step 4 approval in the orchestrate skill.

**Sequencing (D3):** PolicyGate ships first. v3.0.0 therefore delivers a **CLI
review fallback** (print the DAG + decision as a table, confirm once via the
existing `createCliPrompter()`); the graphical Dashboard is the **next
milestone** and consumes the *same* `PolicyDecision` JSON — no engine change is
needed to add it.

**Contract (stable across CLI fallback and Dashboard):**
- Input: the `PolicyDecision` JSON emitted by `policy-eval` (already contains the
  DAG node ids, per-node grants, resolved model + source, concurrency, and
  `rationale`). The Dashboard additionally reads `.aegis/current-plan.yml` for
  node names/descriptions/edges to draw the graph.
- The human "Go" is the **single approval signal**. When the user approves at the
  Dashboard, execution proceeds and per-node `requireHumanApproval` flags that
  were satisfied by this pre-flight review are marked pre-approved (so the bridge
  does not re-prompt). A **reject** aborts and writes `ABORTED` to the audit log.
- The Dashboard never *computes* policy — it only renders the decision and
  returns approve/reject. All authority stays in the deterministic PolicyGate
  (P1/P2 preserved).

**Explicitly deferred for the Dashboard milestone (needs its own mini-spec):**
transport (local HTTP server vs. terminal TUI vs. editor webview), rendering
stack, and live progress streaming. None of these block PolicyGate; they are
scoped in a follow-up document.

---

## TypeScript interfaces (types only — no implementation)

> All types below live in two new modules — `policy-gate.ts` (PolicyGate,
> PolicyDecision, NodePolicy, PolicyConfig, POLICY_DEFAULTS, provenance) and
> `model-selection.ts` (ModelSelectionStrategy, ModelResolution, ModelSource,
> LearnedTierPreference, ModelTier). `ModelTier`/`ModelSource` are shared and
> may live in `model-selection.ts` and be imported by `policy-gate.ts`.

```typescript
// ─── Shared ──────────────────────────────────────────────────────────────────

export type ModelTier = "haiku" | "sonnet" | "opus";

export type Capability =
  | "fileWrite"
  | "shell"
  | "network"
  | "gitOps";

// ─── Q2: PolicyGate ──────────────────────────────────────────────────────────

/** Why a particular grant ended up where it did — for the audit trail. */
export type PolicyProvenance =
  | "risk_baseline"   // derived from DAG/node risk_level
  | "policy_file"     // tightened by .aegis/policy.json
  | "failure_history" // tightened by PatternStore failure lookup
  | "node_type";      // masked out because irrelevant to this node type

export interface NodePolicy {
  nodeId: string;
  nodeType: string;
  /** Effective risk level after StrategyAdapter, before any forced floor. */
  effectiveRisk: "L1" | "L2" | "L3" | "L4";
  allowFileWrite: boolean;
  allowShell: boolean;
  allowNetwork: boolean;
  allowGitOps: boolean;
  /** When true, this node must pass the ApprovalGate regardless of risk. */
  requireHumanApproval: boolean;
  /** Hard tier for this node (already reconciled with policy + hint + learned). */
  modelTier: ModelTier;
  /**
   * Resolved concrete model id for this node, folded in by `policy-eval` Step 5
   * via ModelSelectionStrategy (so the Dashboard and bridge need not re-resolve).
   */
  model: string;
  /** Why that model was chosen (mirrors ModelResolution.source). */
  modelSource: ModelSource;
  /** Per-capability explanation of the final value. */
  provenance: Partial<Record<Capability | "approval" | "modelTier", PolicyProvenance>>;
}

export interface PolicyDecision {
  executionId: string;
  /** Overall plan risk after adaptation. */
  riskLevel: "L1" | "L2" | "L3" | "L4";
  /** Execution-wide: may any node run without human confirmation? */
  autoExecute: boolean;
  /** Computed worker ceiling for this execution (Q1). */
  concurrency: number;
  /** Per-node grants + tier. Keyed by nodeId. */
  nodes: Record<string, NodePolicy>;
  /** True if a per-execution human approval is required up front (e.g. any L4). */
  requireExecutionApproval: boolean;
  /** Human-readable summary for the orchestrator banner + audit payload. */
  rationale: string;
  decidedAt: string; // ISO-8601
}

/**
 * FINAL shape of .aegis/policy.json (D1–D4). Every field is optional; an absent
 * file (or absent field) yields the permissive risk-baseline = today's behavior.
 * A loaded config may only ever TIGHTEN the baseline, never loosen it.
 */
export interface PolicyConfig {
  /**
   * D4 — worker ceiling. Adaptive effective concurrency is
   * min(maxConcurrency, maxWaveWidth(dag), riskCap). Default 3.
   */
  maxConcurrency?: number;

  /**
   * D1 — model tier pinned for L4 nodes. Default "opus"; set "sonnet" to relax.
   */
  l4ModelFloor?: Extract<ModelTier, "opus" | "sonnet">;

  /**
   * D2 — number of recorded failures (of a tightening kind) required before
   * PolicyGate forces approval / drops a capability for a task type. Default 2.
   */
  failureThreshold?: 1 | 2 | 3;

  /** Caps may only REMOVE grants relative to the risk baseline, never add. */
  capabilities?: Partial<Record<Capability, boolean>>;

  /** Force human approval for these node types regardless of risk. */
  requireApprovalForTypes?: string[];

  /** tier → concrete model id. The single source of truth for model ids. */
  modelTierMap?: Partial<Record<ModelTier, string>>;

  /**
   * Optional hard tier per risk level. `l4ModelFloor` is the dedicated, simpler
   * lever for L4; this map covers L1–L3 overrides if a user wants them.
   */
  modelTierByRisk?: Partial<Record<"L1" | "L2" | "L3", ModelTier>>;
}

/**
 * Built-in defaults applied when a field is absent. Exposed as a constant so the
 * implementation and tests share one source of truth.
 */
export const POLICY_DEFAULTS = {
  maxConcurrency: 3,
  l4ModelFloor: "opus",
  failureThreshold: 2,
} as const;

/** The gate itself — pure, deterministic, no LLM (P2). */
export interface PolicyGate {
  evaluate(
    plan: import("./decomposer.js").DAGPlan,
    executionId: string,
    ctx: {
      /** Parsed .aegis/policy.json; omit for the permissive baseline. */
      config?: PolicyConfig;
      /** Read-only failure-history source (D2). */
      patternStore?: import("./pattern-store.js").PatternStore;
      /** Injected so evaluate() is pure/testable; defaults to Date in impl. */
      now?: () => Date;
    }
  ): PolicyDecision;
}

// ─── Q3: Model selection ───────────────────────────────────────────────────────

export type ModelSource = "policy" | "learned" | "hint" | "default";

export interface ModelResolution {
  nodeId: string;
  tier: ModelTier;
  /** Concrete id resolved via PolicyConfig.modelTierMap. */
  model: string;
  source: ModelSource;
  reason: string;
}

/**
 * Deterministic resolver. Precedence:
 *   policyTier (hard)  >  learnedPref (if confident)  >  planHint  >  default
 */
export interface ModelSelectionStrategy {
  resolve(input: {
    node: import("./decomposer.js").DAGNode;
    planHint?: ModelTier;          // from DAGNode.modelHint / preferredModel
    policyTier: ModelTier;         // from NodePolicy.modelTier (may be a hard floor)
    learnedPref?: LearnedTierPreference;
    tierMap: Partial<Record<ModelTier, string>>;
  }): ModelResolution;
}

/** What PatternStore learns and feeds back per task type. */
export interface LearnedTierPreference {
  taskType: string;
  bestTier: ModelTier;
  /** quality points per 1k tokens — the ratio being optimized. */
  qualityPerKToken: number;
  sampleCount: number;     // gate adaptation on a minimum (reuse the ≥3 discipline)
  confident: boolean;      // sampleCount ≥ threshold
}
```

---

## Component diagram (where PolicyGate sits)

```
                ┌──────────────────────────────────────────────────────────────┐
                │                     /aegis:orchestrate                          │
                └──────────────────────────────────────────────────────────────┘
                                            │ goal, risk_level
                                            ▼
                                   ┌──────────────────┐   (ONE LLM call — P2)
                                   │   Plan Agent      │   decomposer.ts
                                   │  → DAGPlan        │   nodes[].modelHint?
                                   └──────────────────┘
                                            │
                                            ▼
                                   ┌──────────────────┐   deterministic
                                   │  StrategyAdapter  │   strategy-adapter.ts
                                   │  suggest: risk↓,  │◀── PatternStore (learned)
                                   │  modelHint        │
                                   └──────────────────┘
                                            │ adapted DAGPlan
                                            ▼
        .aegis/policy.json ───▶  ╔═══════════════════════╗
        PatternStore.failures ─▶ ║      PolicyGate        ║  NEW · deterministic · P1/P2
                                 ║  evaluate() →          ║──▶ AuditLog: POLICY_DECISION
                                 ║  PolicyDecision        ║
                                 ║  {autoExecute,         ║
                                 ║   concurrency (Q1),    ║
                                 ║   per-node grants,     ║
                                 ║   modelTier}           ║
                                 ╚═══════════════════════╝
                                      │              │
                  modelTier ──────────┘              └────────── grants + concurrency
                      ▼                                                   │
        ┌──────────────────────────┐                                     │
        │ ModelSelectionStrategy    │  NEW · deterministic                │
        │ resolve() → ModelResolution│◀── LearnedTierPreference            │
        └──────────────────────────┘     (PatternStore)                   │
                      │ resolvedModel                                      ▼
                      │                                        ┌────────────────────┐
                      │                                        │     Scheduler       │
                      │                                        │  maxConcurrency =   │
                      │                                        │  decision.concurrency│
                      │                                        └────────────────────┘
                      │                                                   │ getReadyNodes()
                      │                          requireHumanApproval?     ▼
                      │                                        ┌────────────────────┐
                      │                                        │    ApprovalGate     │ (reused)
                      │                                        └────────────────────┘
                      ▼                                                   │ approved
                                ┌──────────────────────────────────────────────────┐
                                │              SubAgentBridge.execute()               │
                                │  tools = filterTools(TOOL_ALLOWLIST[type], grants) │
                                │  model = resolvedModel                              │
                                │  AuditLog NODE_STARTED { model, model_source }      │
                                └──────────────────────────────────────────────────┘
                                            │
                                            ▼
                          quality-scorer + cost-ledger ──▶ PatternStore
                                            (tier × quality × tokens) ──┐
                                            ▲                            │
                                            └── feeds LearnedTierPreference back up
```

---

## Files that change (complete list)

**New modules**

| File | Contents |
|------|----------|
| `src/policy-gate.ts` | `PolicyGate` class + `evaluate()`; `PolicyDecision`, `NodePolicy`, `PolicyConfig`, `POLICY_DEFAULTS`, `PolicyProvenance`, `riskCap()`, `loadPolicyConfig()` (reads `.aegis/policy.json`). |
| `src/model-selection.ts` | `ModelSelectionStrategy` + `resolve()`; `ModelResolution`, `ModelSource`, `ModelTier`, `LearnedTierPreference`. |
| `src/policy-gate.test.ts` | Unit tests (see delta). |
| `src/model-selection.test.ts` | Unit tests (see delta). |

**Modified (all additive — no existing signature changes)**

| File | Change | Regression risk |
|------|--------|-----------------|
| `src/audit-log.ts` | Add `"POLICY_DECISION"` to the `EventType` union. `NODE_STARTED` payload gains `model_source` (free-form via `[key:string]:unknown`). | None — additive union; no exhaustive `never` switch (verified in `replay-engine.ts`). |
| `src/decomposer.ts` | Document `preferredModel` as advisory `modelHint`; add `loadPolicyConfig` is **not** here (lives in policy-gate). No type change. | None — field already optional. |
| `src/subagent-bridge.ts` | `BridgeOptions.policy?: NodePolicy` (optional). `execute()` computes `effectiveTools = filterTools(TOOL_ALLOWLIST[type], policy)` and uses `policy.model` when present; logs `model_source`. | None when omitted → `this.model` + full allowlist (today's path). |
| `src/scheduler.ts` | None to the class. Orchestrator passes `decision.concurrency` as `maxConcurrency`. | None. |
| `src/approval-gate.ts` | None. Reused via `requireHumanApproval`; Step 4 "Go" pre-approves. | None. |
| `src/delivery-adapters.ts` | `deliverGit` honors an `allowGitOps` grant (additive option, default `true`). | None — default preserves behavior. |
| `src/pattern-store.ts` | Add read-only `bestTierFor(taskType): LearnedTierPreference` aggregation over recorded `agentAssignments` × quality × tokens. | None — additive method. |
| `bin/aegis.js` | New `policy-eval <plan.yml> [--exec <id>]` command (wires PolicyGate + ModelSelectionStrategy, writes `POLICY_DECISION`, prints JSON). Add USAGE entry + dispatch case. | None — new subcommand. |
| `skills/orchestrate/SKILL.md` | Insert Step 3.5 (`policy-eval`); replace Step 4 text approval with the DAG + PolicyDecision review gate (CLI fallback now, Dashboard later). | Prose only. |
| `src/bin-cli.test.ts` | Add `policy-eval` CLI tests. | Additive. |
| `CLAUDE.md` / `README.md` / `CHANGELOG.md` | Version → v3.0.0; document `.aegis/policy.json`, the policy-eval command, and the review gate. | Docs only. |

> The graphical Dashboard (D3/D5) is a **separate follow-up milestone** and is
> not in this file list beyond the SKILL.md review-gate wording and the stable
> `PolicyDecision` JSON contract it will consume.

---

## Estimated test-count delta

Current: **362**. New tests by area (estimates):

| Area | New tests | Covers |
|------|-----------|--------|
| `policy-gate.test.ts` | ~22 | risk baseline per L1–L4; capability intersection (most-restrictive-wins); `failureThreshold` 1/2/3 behavior (D2); `l4ModelFloor` opus vs sonnet (D1); per-node type masking; concurrency ceiling incl. L4→1 / L3→2 and `maxConcurrency` clamp + `maxWaveWidth` clamp (D4); provenance fields; `POLICY_DECISION` logged; permissive-baseline = today when no config. |
| `model-selection.test.ts` | ~12 | precedence policy > learned(confident) > hint > default; tierMap → concrete id; L4 floor wins; `confident=false` ignores learned; unknown tier fallback. |
| `pattern-store` (existing file) | ~5 | `bestTierFor` aggregation; confidence gating; empty/insufficient samples. |
| `subagent-bridge` (existing files) | ~7 | tool filtering per capability (shell/write/network removed); `policy.model` used; omitted policy = unchanged (golden); `model_source` logged. |
| `delivery-adapters` (existing file) | ~2 | `allowGitOps:false` refuses git method; default true unchanged. |
| `bin-cli.test.ts` (existing file) | ~4 | `policy-eval` emits valid PolicyDecision JSON; writes POLICY_DECISION; honors `.aegis/policy.json`; default-permissive with no config. |
| `audit-log` (existing file) | ~2 | `POLICY_DECISION` round-trips + verifies in the HMAC chain. |

**Delta: ≈ +50 to +55 tests → target total ≈ 412–417.** (The Dashboard milestone
adds its own tests later and is excluded from this delta.)

---

## Migration path (keep all 362 tests green)

**Principle: every new capability is opt-in; the no-policy path is byte-for-byte
today's behavior.**

- **Phase 0 — types + audit (no behavior change).** Land the interfaces above,
  add `POLICY_DECISION` to the `EventType` union, add the optional `model_source`
  field. Nothing consumes them yet. *Tests unaffected.*
- **Phase 1 — PolicyGate + model-selection, default-permissive.** Implement
  `evaluate()` and `resolve()`, `loadPolicyConfig()`, and the `policy-eval` CLI
  command. With no `.aegis/policy.json`, the decision equals the L1/L2 baseline
  (= today). *Add `policy-gate.test.ts`, `model-selection.test.ts`,
  `policy-eval` CLI tests; existing tests unaffected.*
- **Phase 2 — enforcement, gated on presence of `policy`.** `SubAgentBridge`
  filters tools and uses `policy.model` **iff** `options.policy` is passed. All
  existing test constructions omit it → unchanged. `delivery-adapters` honors
  `allowGitOps`.
- **Phase 3 — adaptive concurrency (D4).** Scheduler keeps `?? 3`; the
  orchestrator passes `decision.concurrency = min(maxConcurrency, maxWaveWidth,
  riskCap)`. Existing Scheduler tests are untouched.
- **Phase 4 — learning loop.** PatternStore exposes `bestTierFor`;
  ModelSelectionStrategy consults it behind the `failureThreshold`/confidence
  discipline. Purely additive.
- **Phase 5 (separate milestone, after D3) — Dashboard.** Consumes the
  `PolicyDecision` JSON; replaces the CLI review fallback with the graphical
  review-and-Go gate. Needs its own UI mini-spec; does not touch the engine.

**Migration checklist (must hold before merge of each phase):**
- [ ] `npm test` = 362 + new, zero regressions.
- [ ] `npm run typecheck` clean.
- [ ] No change to any *existing* exported function signature (only optional
      params added).
- [ ] No exhaustive `never` switch breaks from the `EventType` addition
      (verified: `replay-engine.ts` uses if/else chains, no `: never`).
- [ ] Omitting policy/modelStrategy reproduces pre-change audit logs for an
      existing E2E scenario (golden-log diff).

---

## What NOT to build (scope boundaries)

1. **No LLM-driven policy.** PolicyGate is pure deterministic code (P2). It must
   never call a model to decide grants — that would reintroduce the
   non-determinism the whole architecture exists to avoid.
2. **No policy DSL / expression language.** `.aegis/policy.json` is declarative
   JSON with fixed keys. No rules engine, no embedded scripting, no glob/CEL.
3. **No mid-node model switching.** The model is resolved **once** before
   dispatch and is immutable for that node's run. No dynamic downgrade/retry on
   a different tier within a single node (a *failed* node may be re-executed by
   existing remediation — that is a new node-run with its own resolution, not a
   live switch).
4. **No distributed / multi-host worker pool.** Concurrency remains in-process
   `Promise`-based dispatch on a single machine. No queue broker, no autoscaler.
5. **No identity / RBAC / multi-tenant policy.** Policy is per-repo
   (`.aegis/policy.json`), not per-user. No auth, no roles, no per-principal
   grants.
6. **No hard cost-budget kill-switch.** The cost-ledger continues to *observe*;
   PolicyGate does not enforce a spend ceiling that aborts mid-execution. (Noted
   as a possible v3.x follow-up, explicitly out of scope here.)
7. **Do not replace StrategyAdapter or ApprovalGate.** PolicyGate *composes*
   with them (adapter suggests, gate authorizes, ApprovalGate executes the
   human-in-the-loop). No consolidation/rewrite of those modules.
8. **No rate-limit / API-tier throttling in v3.0.0 (D4).** `rateLimitBudget` is
   deferred — the concurrency ceiling stays a pure function of plan + config.
9. **Dashboard scope (D3/D5):** the *engine* contract (emit `PolicyDecision`
   JSON; accept one approve/reject) is in scope now. The Dashboard's **UI
   stack/transport** is **not** specified here — it gets a separate mini-spec in
   its own milestone. Do not start Dashboard UI work as part of PolicyGate.

---

## Readiness verdict

All four decisions (D1–D4) and the new Dashboard requirement (D5) are reflected
above. Confirming each requested item:

- **PolicyConfig interface** — finalized (D1 `l4ModelFloor`, D2 `failureThreshold`,
  D4 `maxConcurrency`), with shared `POLICY_DEFAULTS`.
- **PolicyDecision interface** — complete: it is self-contained for both
  execution and the Dashboard (per-node grants, `requireHumanApproval`, resolved
  `model` + `modelSource`, `concurrency`, `requireExecutionApproval`,
  `rationale`, `decidedAt`). No further fields required.
- **Integration point** — unambiguous: **Step 3.5**, the new `bin/aegis.js
  policy-eval` command, runs once after decomposition/adaptation and before
  scheduling; the bridge consumes `decision.nodes[id]` at dispatch.
- **File-change list** — enumerated above (2 new modules + 2 new test files;
  7 additive source edits; CLI + skill + docs).
- **Test delta** — ≈ +50–55 → target ≈ 412–417.

**The PolicyGate core (Q1/Q2/Q3 + adaptive concurrency + CLI review fallback) is
implementation-ready for [implementing agent].** The only work that still needs a small spec is
the *graphical* Dashboard UI (transport/stack), which is deliberately sequenced
**after** PolicyGate (D3) and does not block it.

# READY
```
