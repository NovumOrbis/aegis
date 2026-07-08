# Aegis

> Spec-driven multi-agent orchestration for AI coding agents

Aegis turns a vague goal into audited, cost-tracked, production-quality code.
It clarifies intent through Socratic spec refinement, decomposes the
confirmed spec into a DAG of right-sized sub-agent tasks, and executes them
under a transparent, tamper-evident audit pipeline — instead of one long,
unauditable chat turn.

## Quick Start

### Requirements

- Node.js 18+
- **`ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`** — required for spec
  refinement and task decomposition (both call the Anthropic API directly;
  there is no CLI-only fallback for these two stages)
- (Optional) Claude Code CLI (`npm install -g @anthropic-ai/claude-code`) to
  use the CLI executor for node execution; the direct HTTP API executor is
  the fallback when the CLI isn't installed

### 1. Clone and install

```bash
git clone https://github.com/NovumOrbis/aegis
cd aegis
npm install
npm link  # or use: node bin/aegis.js
```

### 2. Set your API key

```bash
export ANTHROPIC_API_KEY=sk-ant-...
# or: export ANTHROPIC_AUTH_TOKEN=...
```

### 3. Run a task

```bash
aegis run --goal "Build a TypeScript URL parser with Zod validation"
```

This drives the full pipeline: spec refinement → decomposition → policy
evaluation → execution with real-time progress → audit → cost summary.

### 4. View results

Check `.aegis/projects/<name>/` for:

- Deliverable code in `workspaces/`
- Audit log in `audit-log.jsonl`
- Cost breakdown in the final `COST_SUMMARY` event

## Executor Resolution

When you run `aegis run`, node execution picks an executor in this order:

1. `AEGIS_EXECUTOR` env var (path to an alternative `claude` binary)
2. Claude Code CLI (if available on `PATH`)
3. Direct HTTP API (if `ANTHROPIC_API_KEY` is set)

If none of the above are available, execution fails with a clear error
naming the missing dependency.

## Advanced: Manual Stepped Flow

For power users or CI/automation, you can drive the pipeline step by step
(the same sequence the orchestrate skill runs internally):

```bash
aegis spec --goal "..." --project myapp
aegis spec-confirm --project myapp
aegis decompose --project myapp
aegis policy-eval --project myapp
aegis execute-node n1 --project myapp
aegis execute-node n2 --project myapp
# ... repeat execute-node for each node in the plan
aegis finalize-cost --project myapp
```

This is the legacy stepwise approach — still fully supported, but manual.
Most users should use `aegis run` (see Quick Start above) for the full
automated flow.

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
- `bin/dashboard.html` — single-file dashboard UI
- `skills/` — skill definitions for the orchestrate workflow
- `docs/` — architecture, design, external references

## Features

- **Spec Refinement** — Socratic dialogue before writing any code, up to 5
  rounds, deterministic convergence.
- **Intelligent Model Selection** — right model per node (haiku for
  boilerplate, sonnet for business logic, opus for security-sensitive work),
  all token usage measured, never estimated.
- **Three-Layer Audit** — static checks, cross-model LLM judge, consistency
  checker, short-circuiting on the first failure.
- **Multi-Provider Support** — Anthropic, OpenAI, DeepSeek, Ollama, or any
  OpenAI-compatible API, switchable per node.
- **Real-Time Dashboard** — live token progress, streaming output,
  pause/resume, checkpoint recovery, interactive DAG editor.
- **Cost Tracking** — 100% measured, by-model and by-provider breakdown.
- **Memory System** — project and personal memory, learns conventions and
  successful patterns from past runs.
- **Tamper-Evident Audit Log** — every event HMAC-chained; tamper detection
  is mathematical, not trust-based.

## License

MIT — see LICENSE
