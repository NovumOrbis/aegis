# Aegis

> Spec-driven multi-agent orchestration for Claude Code

Aegis turns vague goals into production-quality code through three stages:
**Socratic spec refinement** (clarify before coding), **intelligent execution**
(right model for each task, real cost tracking), and **autonomous delivery**
(zero-click with audit trail).

## How It Works

```
goal → Spec Refinement → DAG plan → PolicyGate → Execute → Audit → Cost Summary
         (clarify)        (decompose)  (risk/model)  (spawn)  (3-layer)  (by model)
```

## Key Features

- **Spec Refinement** — Socratic dialogue before writing any code. Up to 5 rounds,
  deterministic convergence, confirmed spec becomes the audit ground truth.

- **Intelligent Model Selection** — Plan Agent assigns models per node: haiku for
  boilerplate ($0.04), sonnet for business logic ($0.23), opus for security audits ($1.20).
  All token usage is measured, never estimated.

- **Autonomy Levels** — `full` (zero-click, L1-L3 auto), `guarded` (default, L3+ pauses),
  `manual` (every node reviewed). Hard floor for dangerous ops regardless of level.

- **Multi-Provider** — Anthropic (Claude), OpenAI, DeepSeek, Ollama, or any
  OpenAI-compatible API. Switch per node via `harness_hint`.

- **Two-Layer Memory** — Project memory (shared conventions, past decisions, successful
  patterns) + personal memory (style, shortcuts, preferences). Auto-updated after Gold+ runs.

- **Interactive DAG Editor** — Edit nodes, dependencies, and model assignments in the
  dashboard before execution. Cycle detection, optimistic locking.

- **Tamper-Evident Audit Log** — Every event HMAC-chained. Three-layer audit pipeline:
  consistency, safety, quality.

- **Real-Time Dashboard** — Live token progress bars, streaming output, pause/resume,
  checkpoint recovery.

## Quick Start

### 1. Install

```bash
git clone https://github.com/NovumOrbis/aegis
cd aegis
npm install
npm run build
```

### 2. Configure

Configure `.aegis/policy.json`:

```json
{
  "autonomy": { "level": "guarded" },
  "modelStrategy": "intelligent"
}
```

Set your API key:

```bash
export ANTHROPIC_API_KEY=sk-ant-...
```

or:

```bash
export ANTHROPIC_AUTH_TOKEN=sk-ant-...
```

### 3. Run in Claude Code (recommended)

Open this project in Claude Code and say:

```
Use Aegis to build a REST API with JWT auth and Zod validation. Follow the
orchestrate skill in ~/aegis/skills/orchestrate/SKILL.md. Goal: [your goal here]
```

Aegis handles spec refinement → plan → execute → audit → cost summary end to end.

### 4. Or run via CLI (advanced)

The full manual pipeline, one command per stage:

```bash
aegis spec "build a REST API with JWT auth" --project myapp
# answer the clarifying questions, then:
aegis spec-confirm <exec_id> --project myapp

aegis decompose --project myapp --from-spec <exec_id>
aegis policy-eval --project myapp
aegis schedule --project myapp

aegis execute-node n1 --project myapp
# repeat execute-node for each node in the plan

aegis audit myapp
aegis cost-summary myapp
```

### 5. View the dashboard

```bash
node bin/aegis-dashboard.js --project myapp
```

Open `http://localhost:7432` — the dashboard shows live progress, cost, and
the interactive DAG editor.

## Requirements

- Node.js 18+
- One of:
  - Claude Code CLI: `npm install -g @anthropic-ai/claude-code`
  - `ANTHROPIC_API_KEY` environment variable (for API-direct mode)
  - `ANTHROPIC_AUTH_TOKEN` environment variable (alternative)
- For other providers: `OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, etc.

## Project Structure

```
src/           TypeScript source (spec, policy, execution, memory, audit)
bin/           CLI (aegis) + Dashboard server (aegis-dashboard)
bin/dashboard.html  Single-file dashboard UI
skills/        Orchestrate skill for Claude Code
docs/          Architecture, roadmap, design docs
.aegis/        Project data (plans, audit logs, memory, checkpoints)
```

## License

MIT — see LICENSE
