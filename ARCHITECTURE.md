# Architecture

Aegis explores goal clarification, dependency planning, human approval, execution, evidence collection and review. The v4 preview keeps Claude Code for specification, planning and audit judgment, with experimental Codex and DeepSeek text workers and bounded delegation. The CLI and local dashboard project execution state; the implementation does not establish a general OS sandbox or multi-user security boundary. See [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md). The detailed references are [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (run lifecycle, state locations, dashboard routes) and [docs/harnesses.md](docs/harnesses.md) (how each harness is launched and constrained); [docs/governance/g7-local-identity.md](docs/governance/g7-local-identity.md) is a historical design record.

The local loopback dashboard can create runs through POST /api/runs, with a registered target; absent target binding produces target_working_directory_required. The legacy compatibility write surface answers HTTP 410 (POST for the following routes, PUT for graph updates; GET diagnostics are separate): `/api/run`, `/api/graphs`, `/api/graphs/:graphId`, `/api/graphs/:graphId/validate`, `/api/plan`, `/api/plan/validate`, `/api/settings/providers/:providerId` (PUT), and `/api/settings/providers/:providerId/probe`. Diagnostics are internal, read-only, and **not a stable public API**. Integrity claims are conditional on key integrity and retain the audit-tail limitation.

## Target and verification subjects

The retained run path edits your target repository in place: it edits the project's target directory in place, independently of the Aegis state directory. Target configuration is explicit and server-resolved, never supplied by a Dashboard request as execution authority. A harmless configuration example from the retained CLI is:

```sh
node bin/aegis.js project init demo --working-dir /absolute/path/to/demo-repo
```

The path must already exist. This example initializes metadata, is not a live execution qualification, and does not start a model-backed run. The local Dashboard retains run creation through POST /api/runs; that is not a remote execution service or evidence of a successful demonstration.

Verification is bound to a declared, historical subject (PA-8). Eligible artifact checks inspect declared files captured when the task completed; other checks remain response-only. Neither subject establishes current working-tree equality or complete workspace coverage.
