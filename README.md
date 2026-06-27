# Aegis

> Multi-agent quality assurance and orchestration layer for Claude Code.

**Paseo manages how agents run. Aegis manages how well they run.**

Aegis adds structured task decomposition, parallel DAG scheduling, a
three-layer audit pipeline, pattern learning, and tamper-evident HMAC audit
logs — as a Claude Code plugin you install in one command.

---

## What Aegis does

| Without Aegis | With Aegis |
|---------------|------------|
| Agents run, you hope for the best | Every output audited before delivery |
| No record of what happened | HMAC-chained append-only audit log |
| Same mistakes repeat | Pattern store learns from each run |
| All-or-nothing execution | DAG decomposition with parallel scheduling |
| No cost visibility | Per-node token tracking and budget gates |
| Blind trust in sub-agents | Static + LLM Judge + consistency checks |

---

## Install

```bash
# Claude Code plugin (once published)
claude plugin marketplace add aegis

# Or scaffold locally
git clone https://github.com/your-org/aegis .claude/plugins/aegis

# Build the engine once so the CLI bridge works
cd aegis && npm install --legacy-peer-deps && npm run build
```

The plugin registers four skills and one agent automatically. The orchestrate
skill shells out to the `aegis` CLI (`bin/aegis.js`) for deterministic
scheduling and HMAC audit logging, so `npm run build` (which produces `dist/`)
must be run once before first use.

---

## Quick start

```
/aegis:orchestrate review this PR for security, performance, and style
```

Aegis will:
1. Check the pattern store for similar past executions
2. Decompose the task into a DAG (3 parallel review nodes + 1 aggregation)
3. Show you the plan and ask for approval
4. Execute nodes in parallel (up to `maxConcurrency`)
5. Run three-layer audit on every output: Static → LLM Judge → Consistency
6. Remediate failures: auto-fix / re-execute / escalate to human
7. Learn from the result (patterns, cost calibration, threshold adaptation)
8. Write the tamper-evident audit trail

```
/aegis:audit-report       # human-readable report from the log
/aegis:replay             # step-by-step replay of the execution
/aegis:learn              # pattern store insights and cost calibrations
/aegis:learn auth refactor  # patterns relevant to a specific task
```

---

## Skills

| Skill | Command | Description |
|-------|---------|-------------|
| Orchestrate | `/aegis:orchestrate <task>` | Full pipeline: decompose → schedule → execute → audit → learn → deliver |
| Audit Report | `/aegis:audit-report [id]` | Human-readable report from `.aegis/audit-log.jsonl` |
| Replay | `/aegis:replay [id]` | Step-by-step reconstruction of a past execution |
| Learn | `/aegis:learn [keywords]` | Pattern store insights, strategy suggestions, cost calibrations |

---

## CLI (`bin/aegis.js`)

The skills shell out to a thin CLI that makes deterministic scheduling (P2) and
the HMAC audit chain (P4) real at runtime. Run `npm run build` once first.

| Command | Description |
|---------|-------------|
| `aegis schedule <plan.yml>` | Print deterministic execution waves (accepts YAML **or** JSON plans) |
| `aegis audit-append <event.json>` | Append one HMAC-chained event to the audit log |
| `aegis pattern-lookup <keywords>` | Query the pattern store for similar runs + reusable patterns |
| `aegis cost-summary <execution_id>` | Per-node token summary, labeled `measured`/`estimated` |
| `aegis quality-score <execution_id>` | Composite 0–100 quality score and badge |
| `aegis strategy-status <goal>` | Show the adapted approval/agent strategy for a goal (P4) |
| `aegis replay <execution_id>` | Reconstruct the execution snapshot + parallel waves |
| `aegis verify-chain` | Verify the audit-log HMAC chain; exits non-zero if tampered |

---

## Architecture

```
┌──────────────────────────────────────────────────────────────────┐
│                        Plan Agent                                │
│  check patterns → decompose → schedule → execute → learn        │
└─────────┬────────────────────────────────────────────────────────┘
          │  parallel DAG dispatch (maxConcurrency)
   ┌──────┴────────────────────────────────┐
   │ Worker A  │  Worker B  │  Worker C    │  sub-agents (Task tool)
   └──────┬────┴────────────┴──────────────┘
          │  per-node outputs
   ┌──────▼────────────────────────────────┐
   │         Three-Layer Audit             │
   │  1. Static audit  (zero LLM tokens)  │
   │  2. LLM Judge     (adversarial model) │
   │  3. Consistency   (cross-output)      │
   └──────┬────────────────────────────────┘
          │  on failure
   ┌──────▼────────────────────────────────┐
   │      Remediation                      │
   │  auto_fix │ re_execute │ human_req    │
   └──────┬────────────────────────────────┘
          │
   ┌──────▼────────────────────────────────┐
   │  Audit Log (JSONL, HMAC-chained)      │  ← append-only
   └──────┬────────────────────────────────┘
          │
   ┌──────▼────────────────────────────────┐
   │  Pattern Store + Strategy Adapter     │  ← learns across runs
   └───────────────────────────────────────┘
```

---

## Design principles

| # | Principle | Source |
|---|-----------|--------|
| P1 | Trust Nothing, Verify Everything | Metaswarm |
| P2 | Scheduling uses deterministic code, not LLM | Bernstein |
| P3 | Fresh Reviewer on re-audit — no anchoring bias | Metaswarm |
| P4 | HMAC-chained tamper-evident audit log | Bernstein |
| P5 | Three-layer quality: Static → LLM Judge → Monte Carlo | wshobson |
| P6 | Cross-model adversarial review — writer ≠ reviewer | Metaswarm |

---

## Risk levels and approval gates

| Level | Description | Approval |
|-------|-------------|----------|
| L1 | Single file, no side-effects | Auto-approve, no prompt |
| L2 | <5 files, reversible | Auto-approve, audit-logged |
| L3 | Multi-module, schema changes, auth | Human "approve" required; timeout → downgrade |
| L4 | Deployment, secrets, breaking changes | Exact "CONFIRM L4" required; timeout → always pause |

After 5 consecutive L3 passes, the approval gate adapts to L2 for that task type.

---

## Audit log

Every event is written to `.aegis/audit-log.jsonl` with an HMAC-SHA256 chain.
Each entry covers: `seq + ts + event + execution_id + prev_hmac`.

```json
{
  "ts": "2026-06-14T10:23:45Z",
  "event": "AUDIT_PASS",
  "execution_id": "exec_abc123",
  "seq": 7,
  "hmac": "a3f8c2d1e9b4...",
  "node_id": "n2",
  "checks_passed": ["non_empty","min_length","no_errors","mentions_file"]
}
```

Event types: `PLAN_CREATED`, `NODE_STARTED`, `NODE_COMPLETED`, `NODE_FAILED`,
`NODE_TIMEOUT`, `NODE_BLOCKED`, `SCHEDULE_DECISION`, `AUDIT_PASS`,
`AUDIT_FAIL`, `EXECUTION_COMPLETED`, `ABORTED`, `CHAIN_REPAIRED`

### Tamper-evidence threat model (read before relying on the chain)

The HMAC chain only detects tampering by an attacker who **does not have the
signing key**. The key is resolved in this order:

1. `AEGIS_HMAC_SECRET` env var — **the only configuration that yields real
   tamper-evidence.** Source it from a secret manager / CI secret, never from a
   file beside the log.
2. `<project>/keyfile` (auto-created, mode `0600`) — a **convenience fallback,
   NOT a security boundary.** It sits in the same directory as
   `audit-log.jsonl`, so any actor who can edit the log can also read this key
   and recompute every downstream HMAC. When this fallback is used Aegis prints
   a one-time `⚠ AEGIS SECURITY WARNING` to stderr. Set
   `AEGIS_SUPPRESS_KEYFILE_WARNING=1` only if you have accepted this risk.

The same keyfile signs `policy.json.sig` (PolicyGate F06), so that signature
carries the same caveat.

**`verify-chain --repair` is destructive.** It re-signs the entire log with the
current key, which restores a broken chain **but also launders any tampering
into a "valid" chain**. It is gated behind an explicit
`verify-chain --repair --confirm-repair` and records a `CHAIN_REPAIRED` event
stamped with the authorizing operator (`AEGIS_OPERATOR` env, else the OS user).
For durable non-repudiation, set `AEGIS_HMAC_SECRET` and never run `--repair`.

---

## Pattern learning

After each execution, Aegis stores the outcome in `.aegis/patterns.jsonl`
(Metaswarm knowledge-base schema). Before the next similar task:

- **Strategy Adapter** retrieves similar patterns and suggests DAG structure
- **Risk warnings** surface known failure modes with mitigations
- **Cost calibration** adjusts token estimates based on historical actuals
- **Approval thresholds** auto-downgrade after repeated safe passes

---

## Delivery adapters

Execution outputs can be delivered via:
- **git** — commit files to a branch
- **file** — write to a local directory
- **callback** — POST to a webhook URL with optional HMAC signature

---

## E2E acceptance scenarios

| # | Scenario | Validates |
|---|----------|-----------|
| 1 | 3-agent parallel code review | Parallel scheduling, static audit, consistency |
| 2 | L4 approval flow | Approval gates, timeout behavior |
| 3 | 5× same task learning loop | Pattern store, threshold adaptation, cost calibration |
| 4 | Fault injection → remediation | auto_fix, re_execute, human_required paths |

All 4 scenarios run as part of `npm test` — no real API calls, all I/O injected.

---

## Development

```bash
npm install                      # bare install works (.npmrc sets legacy-peer-deps)
npm run build                    # tsc → dist/ (required once for the bin CLI)
npm test                         # vitest — 352 tests
npm run typecheck                # tsc --noEmit — zero errors
```

### Project status

| Version | Name | Status |
|---------|------|--------|
| v0.1.0 | Skeleton | done — plugin scaffold, audit log, static audit, 3 skills |
| v0.2.0 | Execute | done — DAG decomposer, deterministic scheduler, sub-agent bridge |
| v0.3.0 | Audit | done — LLM Judge, consistency checker, remediation, approval gates |
| v0.4.0 | Observe | done — cost ledger, replay engine, quality scoring |
| v0.5.0 | Learn | done — pattern store, strategy adapter, delivery adapters |
| v1.0.0 | Ship | done — plugin packaging, 4 skills, 4 E2E scenarios, full docs |
| v1.1.0 | Audit pipeline | done — three-layer audit (Static → Judge → Consistency) wired into the bridge |
| v1.2.0 | Observe | done — real token tracking, parallel-wave replay, quality badges |
| **v2.0.0** | **Learn** | **done — pattern extractor, strategy adaptation, full CLI surface** |

---

## Known limitations

Aegis is honest about what is and isn't wired up at runtime:

- **Token counts are measured when the executor reports usage, estimated
  otherwise.** The bridge records real input/output tokens from the executor;
  when no usage metadata is available it falls back to a character-count
  estimate, flagged per node (`cost-summary` labels each node `measured` or
  `estimated`).
- **Cross-model LLM Judge needs an API key.** The three-layer audit pipeline is
  chained automatically inside the bridge, but the default LLM Judge layer only
  runs when `ANTHROPIC_API_KEY` is set; without it that layer is skipped (static
  and consistency still run).
- **HMAC integrity requires a stable secret.** The signing secret is read from
  `AEGIS_HMAC_SECRET` or a per-directory `.aegis/keyfile` (created `0600` on
  first run). Back up or pin the secret if you need to verify logs across
  machines — a different secret cannot verify a chain it didn't sign.
- **The CLI needs a build.** Run `npm run build` once to produce `dist/`; the
  skill calls `node bin/aegis.js`, which imports the compiled engine.

## License

MIT
