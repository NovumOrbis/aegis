# Aegis

> Spec-driven multi-agent orchestration for AI coding agents

Aegis turns a vague goal into audited, cost-tracked, production-quality code.
It clarifies intent through Socratic spec refinement, decomposes the
confirmed spec into a DAG of right-sized sub-agent tasks, and executes them
under a transparent, tamper-evident audit pipeline — instead of one long,
unauditable chat turn.

## Public Alpha scope

Aegis is in **Public Alpha**. The Alpha is **CLI-first, local-first, and
single-operator**:

- a run starts from its goal alone — the dashboard's **New run**
  (`aegis dashboard --canvas`) or `aegis run --goal` — and Aegis supplies the
  run's configuration; advanced run options (autonomy, strategy, skipping spec
  refinement, the round cap) are CLI flags;
- node execution runs through the **Claude Code CLI** on this machine — that is
  the only executable runtime in this Alpha;
- the dashboard (per [ADR-007](docs/adr/ADR-007-human-governance-ux-v1.md),
  ratified) is the normal **human governance control plane**: plan approval,
  cancellation, evaluator accept/reject, operator feedback, and owner
  acknowledgement can all be done from it, each routed through the same
  governance-core primitive the CLI uses (`src/plan-approval.ts`,
  `src/acceptance-record.ts`, …) — the dashboard has no separate authority
  semantics. Plan/DAG editing and provider
  configuration are not implemented as supported product controls.
  Spec-refinement questions can be answered from either the CLI
  (`aegis spec-reply`) or the dashboard, through one shared writer.

The supported execution path is `aegis run` → governed assignment → persisted
`PolicyDecision` → terminal human approval → bound Claude Code execution. The
historical `/aegis:orchestrate` Skill is retained in the repository for
compatibility reference, but is not exported by the Alpha plugin and is not a
supported execution entrypoint.

Not available in Public Alpha: multi-provider execution (OpenAI / DeepSeek /
Ollama / any OpenAI-compatible API, including `aegis serve`), remote execution,
checkpoint resume, automatic retry, MoA (Mixture-of-Agents), and recursive
orchestration.

For a complete end-to-end walkthrough — bootstrap through final governance
evidence, real-host and deterministic modes both covered — see
[`docs/demo.md`](docs/demo.md). Quick Start below stays intentionally short.

## Quick Start

> Aegis is not yet published. There is no public clone URL — obtain the
> repository through whatever access you have been granted, then run the steps
> below from its root.

### Requirements

- Node.js 18+
- **Claude Code CLI** (`npm install -g @anthropic-ai/claude-code`) — **required**.
  Node execution runs through the approved local `claude` binary; there is no
  supported HTTP-API or alternative-provider execution path in this Alpha.
- **Authentication depends on the call path.** Governed Spec Agent and
  decomposition calls use the approved Claude Code CLI and its configured local
  or delegated authentication. Direct Anthropic API paths (including standalone
  helpers, fallback paths, and the cross-model LLM Judge) require explicit
  `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` credentials. Aegis does not
  attest how the CLI obtained its authentication.
- Your Claude Code CLI runtime must already be authenticated. Configure runtime
  and auth **before** starting a real run; Aegis fails closed with an actionable
  error when they are absent, and never falls back to a fixture, mock, or
  recorded executor.

### 1. Install and build

```bash
npm install
npm run build   # required — the CLI loads compiled output from dist/
npm link        # or use: node bin/aegis.js
```

### 2. Configure authentication

Configure Claude Code CLI authentication for governed execution. For direct API
paths and the LLM Judge, also set either credential below:

```bash
export ANTHROPIC_API_KEY=sk-ant-...
# or: export ANTHROPIC_AUTH_TOKEN=...
```

### 3. Start a run

From the dashboard: `aegis dashboard --canvas` → **New run** → enter the goal →
**Create run**. The dashboard records only the goal (in the project it has
selected, with the same settings as `aegis run --goal` without flags), opens
the new run, and the Spec refinement panel takes over. Creating a run approves
nothing. Each form carries a one-time submission id that the run itself
records: re-sending the same submission (same project, same id, same goal
after trimming) returns the run it already created — also after a lost
response, a failure after the run was written, or a dashboard restart —
instead of creating a second one; the same id with a different goal is
refused.

Or from the terminal — the parallel, scriptable path, and the only one with
advanced run options:

```bash
aegis run --goal "Build a TypeScript URL parser with Zod validation"
```

Both paths apply the same goal rule: non-empty after trimming, at most 4000
characters, no NUL characters.

`aegis run` advances the run to its **next gate**, not to completion. The JSON
it prints carries the run's `id`, its `executionId`, and its `status`:

- `"spec_refining"` — the goal needs clarifying first. Continue with step 4.
- `"waiting_for_approval"` — the goal was specific enough (or you passed
  `--skip-spec`, an explicit shortcut that skips refinement); decomposition and
  policy evaluation are done. Go to step 5.

### 4. Answer spec-refinement questions (when asked)

```bash
aegis spec-reply <execution_id>
```

The first call asks the Spec Agent for its question, shows it, and reads your
answer from the terminal (one line; Enter submits). Run it again for each
follow-up question until it reports `"state": "confirmation_ready"`.

You can also answer from the dashboard (`aegis dashboard --canvas` → open the
run → **Spec refinement**). Both surfaces call the same writer, so answers are
validated and persisted identically, and each answer is bound to the exact
question it was shown: if the dialogue moved on in the meantime, the answer is
refused (`SPEC_TURN_STALE`) and nothing is recorded. Answering never confirms
the spec and never approves the plan.

**Confirm the refined spec.** Once the spec is `confirmation_ready`, the
dashboard's Spec refinement panel shows the full refined spec and a **Confirm
spec and start planning** control. Confirming records the spec (WHAT is built)
and Aegis continues the run by itself: it decomposes the spec into a plan and
stops at plan approval (step 5) — confirming never approves the plan. The
confirmation is bound to the exact spec the panel displayed; if the spec
changed or was already confirmed elsewhere, it is refused
(`SPEC_TURN_STALE` / `SPEC_NOT_REFINING`), nothing is recorded, and the panel
reloads the current state. The terminal remains a parallel path:

```bash
aegis spec-status <execution_id>    # review the refined spec
aegis spec-confirm <execution_id>   # confirm WHAT is built
aegis run <run_id>                  # decompose → stops at plan approval
```

Both surfaces call the same confirmation writer. For
scripts, `aegis spec-reply <execution_id> --show` prints the question and its
`turn_id`, and `echo "answer" | aegis spec-reply <execution_id> --turn <turn_id>`
submits a piped answer (answers are never taken from command-line arguments).

The runtime enforces the policy's `max_calls` budget (normally 5), counting all
trusted Spec invocation admissions, including calls that only ask questions.
`calls_used` / `max_calls` in CLI JSON and `callsUsed` / `maxCalls` in the
Dashboard projection report this budget. At `budget_exhausted`, further replies
fail with `SPEC_BUDGET_EXHAUSTED` before any model call or reply write. Cancel
and create a replacement run if refinement still has open questions. Existing
runs use their audit admissions even if older question events report round 1;
ambiguous or missing admission evidence fails closed (`SPEC_STATE_INVALID`).

Confirmation requires a run-bound, confirmation-ready spec and shares the reply
lifecycle lock. Standalone `aegis spec` artifacts cannot be confirmed without a
run; use `aegis run --goal ...` for this workflow. Dashboard drafts are cleared
when the authoritative question changes. Browser and `spec-reply` failure
projections contain fixed categories and summaries; detailed diagnostics remain
in the existing local audit log. An interrupted partial round may require
cancel + replacement; it never grants confirmation or plan approval.


### 5. Approve the plan (required)

Execution does not begin until a human approves the plan. Approval is a
separate gate from spec confirmation: spec confirmation decides **what** is
built, plan approval decides **how** — and at what cost.

```bash
aegis await-approval <execution_id>
```

Type `go` to proceed or `abort` to cancel. The dashboard's **Approve**
control (`aegis dashboard --canvas`) does the same thing through the same
governance primitive — pick whichever surface you have open; a decision on
either one is final and the other will refuse a second decision on the same
gate.

### 6. Continue the run

```bash
aegis run <run_id>
```

### 7. View results

Check `.aegis/projects/<name>/` for:

- Deliverable code in `workspaces/`
- Audit log in `audit-log.jsonl`
- Cost breakdown in the final `COST_SUMMARY` event

Optionally open the dashboard — inspection, plus the spec-answer and
governance controls from steps 4–5 if you'd rather use those than the CLI:

```bash
aegis dashboard --exec <execution_id>
```

Or stay in the terminal: `aegis governance-status <execution_id>` prints the
same plan-approval, cancellation, evaluator-acceptance, operator-feedback,
and owner-acknowledgement state the dashboard shows — read-only, no need to
open a browser just to check where a run stands.

## Execution runtime

Node execution is performed by the **Claude Code CLI** binary that was captured
and approved when the run's policy decision was made. The approved executor
identity is authority: the binary is re-verified before the run starts and
again immediately before each spawn, and a mismatch fails closed. There is no
PATH re-resolution, no substitution, and no HTTP-API or alternative-provider
fallback on this path.

## Independent review can fail closed

When governed Layer-2 review is owed for a node, Aegis requires a reviewer that
is genuinely independent of the writer. If your `allowedModels` / model-tier
constraints leave no eligible independent reviewer, Aegis does **not** fall back
to self-review — the node is reported as `UNVERIFIED` rather than claimed as
reviewed.

The user-facing meaning is: *independent review is required, but the current
model constraints do not leave an eligible reviewer.*

## Verification state

Every node carries one of three persisted verification states:

| State | Meaning |
|---|---|
| `VERIFIED` | Layer-2 review actually ran and concluded with a well-formed report. This covers **both** `verified_pass` and `verified_fail` — `VERIFIED` means *reviewed*, **not** *approved*. |
| `UNVERIFIED` | Layer-2 was owed but did not conclude (no eligible reviewer, missing credential, provider error, malformed report, …). |
| `SKIPPED` | Layer-2 was not owed for this node, or a precondition failed before it could be owed. |

`UNKNOWN_LEGACY` is a read-side-only state for historical logs written before
this contract; it is never persisted.

Verification state is never inferred from a numeric score or a quality badge.

## Advanced: Plan Preparation and Inspection

The lower-level CLI can prepare and inspect individual planning artifacts. This
is not an alternate supported execution workflow:

```bash
aegis spec --goal "..." --project myapp
aegis spec-confirm --project myapp
aegis decompose --project myapp
aegis policy-eval --project myapp
```

`aegis decompose` is planning-only: it prepares a DAG plan but does not create
an approved executable run, human approval, or full-run provenance. Internal
compatibility commands such as `execute-node` remain in the source tree but are
not part of the supported Alpha workflow or CLI help. Use `aegis run` followed
by `aegis await-approval` for execution (see Quick Start above).

## Configuration

`.aegis/policy.json` in your project:

```json
{
  "autonomy": { "level": "guarded" },
  "modelStrategy": "intelligent"
}
```

## Project Structure

- `.aegis/projects/` — per-project execution state, memory, audit logs
- `src/` — source code (TypeScript)
- `bin/` — CLI (`aegis`) + Dashboard server (`aegis-dashboard`)
- `bin/dashboard.html` — single-file dashboard UI (inspection, spec-refinement
  answers, and human governance: plan approval, cancellation, evaluator
  accept/reject)
- `skills/` — exported inspection skills plus the legacy orchestrate source
  (not exported in Public Alpha)
- `docs/` — architecture, design, external references

## Features

- **Spec Refinement** — Socratic dialogue before writing any code, up to 5
  Spec Agent invocations by default, including the initial question request.
  Exhaustion stops further calls without fabricating convergence. Answer from the CLI (`aegis spec-reply`)
  or the dashboard.
- **Intelligent Model Selection** — right model per node (haiku for
  boilerplate, sonnet for business logic, opus for security-sensitive work),
  all token usage measured, never estimated.
- **Three-Layer Audit** — static checks, cross-model LLM judge, consistency
  checker, short-circuiting on the first failure.
- **Runtime-Neutral Architecture** — orchestration is written against one
  `AgentExecutor` interface, and the model catalog carries metadata for
  providers beyond Anthropic. Knowing about a provider is not the same as
  executing on one: **Public Alpha executes on the Claude Code CLI only.**
- **Dashboard Governance** — live token progress, streaming output, DAG view,
  audit layers, verification state, cost breakdown, plus the ADR-007 human
  governance control plane: spec-refinement answers and spec confirmation
  (which continues the run to its plan), plan approval, cancellation,
  evaluator accept/reject, operator feedback, and owner acknowledgement, and
  **New run** to start a run from its goal.
- **Cost Tracking** — 100% measured, by-model and by-provider breakdown.
- **Memory System** — project and personal memory, learns conventions and
  successful patterns from past runs.
- **Tamper-Evident Audit Log** — every event HMAC-chained; tamper detection
  is mathematical, not trust-based.

## Not available in Public Alpha

These appear in the roadmap, in older changelog entries, or as architectural
substrate. None of them is available to you in this Alpha:

| Not available | Why |
|---|---|
| Multi-provider execution (OpenAI, DeepSeek, Ollama, OpenAI-compatible APIs) | An approved policy decision cannot carry a non-Claude executor; it fails closed at approval and again at execution. |
| Direct HTTP-API execution / "no CLI required" | The enforced execution path constructs the executor from the approved local Claude Code CLI identity. There is no API fallback on that path. |
| OpenAI-compatible `aegis serve` / `bin/aegis-serve.js` | Not a supported Public Alpha execution entrypoint; both launchers fail closed before opening a listener. |
| Legacy `/aegis:orchestrate` Skill and stepwise worker driving | Retained for compatibility/history only; not exported or supported. Use the governed `aegis run` path. |
| Remote execution | Disabled. The dashboard's HTTP surface serves inspection and status only; it is not an alternative execution path. |
| Checkpoint resume / execution resume | Disabled by a compile-time capability profile. Checkpoints are listed as evidence only. |
| Automatic retry | Not implemented as a product behavior. |
| MoA (Mixture-of-Agents) | Disabled by the same capability profile; it cannot be opted into. |
| Recursive orchestration | Not part of the Alpha surface. |
| Dashboard run options | New run takes only a goal; autonomy, strategy, `--skip-spec` and `--spec-max-rounds` are CLI-only. |
| Plan/DAG editing | Not implemented as a supported product control. |
| Provider configuration | Not implemented as a supported product control. |

## Publication status

This repository is a **private development repository**. It is not the public
distribution surface, and it is not published. Public Alpha distribution will
use a separate, privacy-clean history when publication mechanics are ready.

## License

MIT — see LICENSE
