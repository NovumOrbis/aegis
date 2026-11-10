# Aegis — Historical Research in Agent Orchestration

**Project by NovumOrbis · Development paused · Historical research**

> Local publication candidate. Independent review and ownership confirmation remain pending.

Aegis explores how people can turn goals into inspectable work carried out by coding agents: clarify the task, plan dependencies, approve execution, collect evidence, and review the result. It was independently developed over several months in 2026. The candidate preserves the ideas, implementation experiments, and limitations for study and reuse.

It is experimental software with unresolved limitations. It has no production security guarantee, stable interface promise, support commitment, or maintenance SLA. A successful build, a model response, or an audit label does not establish that the resulting work is correct.

## Original direction

The original ambition was broader than a single agent or execution tool. As recalled and confirmed by the project owner, it included:

1. Clarifying intent and constraints before execution.
2. Turning work into an explicit dependency graph.
3. Dividing tasks across agents, models, and harnesses.
4. Making execution and intermediate state visible.
5. Keeping permissions and human approvals explicit.
6. Reviewing evidence independently from the work that produced it.
7. Retaining useful experience and memory across tasks.
8. Choosing resources with cost and task requirements in mind.
9. Keeping goals, consequential decisions, and final acceptance with the human.

These are research goals, not a checklist of completed capabilities. Early source material already includes cross-model review principles and an optional multi-harness backend. The broader original intent is an owner-confirmed account; it is not presented as a contemporaneous specification recovered word for word.

## How the implementation evolved

| Source line | What it represents |
|---|---|
| Early plugin experiments | A Claude Code plugin, task graphs, audit records, and reviewer separation, with optional multi-harness backend and registry work appearing in early source snapshots |
| Single-harness MVP, `0.6.0-prealpha.1` | A deliberately constrained supported execution path through Claude Code. This was an implementation boundary for that stage, not a reduction of the original vision |
| Multi-harness preview, `4.0.0-preview.1` | The candidate baseline: experimental Codex and DeepSeek text workers and bounded delegation alongside the Claude-based workflow |

This candidate uses the multi-harness preview as its code starting point. It does not merge every historical branch or claim that older experiments are supported. Version labels identify historical source lines; they do not establish a stable public release sequence.

The v4 design retains Claude Code for specification, planning, and the audit judge. The additional workers have a deliberately narrower text consultation role. Their presence in source is not proof that every provider, model, permission profile, or end-to-end workflow was successfully qualified. Model identifiers may reflect the requested model rather than independently verified responding identity; cost figures are not billing evidence.

## What is useful to study

The TypeScript source contains experiments in deterministic scheduling, approval records, task state, artifact-bound review, execution evidence, and local workflow visualization. These mechanisms make assumptions and uncertainty more visible, but each has a limited scope. A review of declared files does not prove that all workspace changes were reviewed. A recorded approval is not necessarily an authenticated human identity. A trace or digest alone does not prove the semantics of the work.

The layout is small enough to inspect directly:

| Path | Purpose |
|---|---|
| `src/` | Implementation and tests |
| `bin/` | Research CLI and local dashboard entry points |
| `ARCHITECTURE.md`, `HISTORY.md`, `KNOWN_LIMITATIONS.md` | Curated architecture, history, and limitations |
| `scripts/` | Explicitly labelled local research helpers |
| `LICENSE` | License for project-owned code; third-party components retain their own terms |

Private development history, personal metadata, internal approval records, and raw execution logs are outside this candidate. Source comments may refer to internal design or evidence documents that are not included in this archive. Stage 2.x and Stage 3 labels name the November 2026 archive-preparation and review rounds; their private working records are not part of the public source.

## Why development paused

During 2026, related agent systems and harnesses increasingly addressed overlapping problems: decomposition, tool use, persistent work, recovery, memory, and coordination. The maintainer judged that independently maintaining a general orchestration and compensation layer offered less additional value as native capabilities improved, while maintenance and security validation remained substantial work.

That is a maintenance decision, not a claim that these problems are solved. Independent evidence, explicit permission boundaries, and human decisions remain valuable.

The following first-party documents provide context, fixed to versions available by 4 November 2026. They are descriptions of other projects, not a comparative runtime evaluation:

| Project | Relevant context |
|---|---|
| [DeepSeek Super-agent prototype](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/README.md) | Research prototype and agent execution design; its README explicitly distinguishes the prototype from a formal product and notes that some described designs are not implemented |
| [Paperclip](https://github.com/paperclipai/paperclip/blob/a0c08517660fae993019f756e2defbefc4eef942/README.md) | Multi-agent coordination, governance, budgets, and runtime adapters |
| [OpenRig](https://github.com/mvschwarz/openrig/blob/a7bd8fe50f6b44cff6cbd1de58f3ddf4212bd14a/README.md) | Persistent agent teams and work across Claude and Codex harnesses |
| [Symphony](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/README.md) | Issue-driven agent orchestration presented as an engineering preview |
| [Hindsight](https://github.com/vectorize-io/hindsight/blob/1a37e009cbe9b8cd76b2c5d5b6c5745374e19507/README.md) | Memory retention, recall, and reflection, covering one part of the broader problem |

Architectural overlap does not prove Aegis correct, secure, original, or production-ready. It also does not imply that these projects have identical goals or safety boundaries.

## Build and inspect

The source declares Node.js 20 or newer. The candidate was type-checked and built on macOS with Node.js 22.22.0 and npm 10.9.4. Other hosts were not qualified in this review.

From a disposable checkout of the source, the build-only path is:

```sh
npm ci --ignore-scripts
npm run typecheck
npm run build
```

Dependency installation needs access to the package registry or a prepared cache. These commands do not require model credentials and do not start a model-backed run.

See [BUILD.md](BUILD.md) for commands and the scope of validation. The full suite has not been established as passing.

Live execution is outside this minimal reproduction path. The reviewed prototype assumes a local operator and trusted workspaces; it does not provide a general operating-system sandbox. Its worker path can edit the bound workspace in place. Provider login, harness versions, tool permissions, and recovery behavior need separate qualification before any live use.

## Known limitations

- The code is a research preview with no production or multi-user isolation guarantee.
- Multi-harness experiments do not demonstrate fully verified planning and review across all harnesses.
- Model identity, tool activity, audit integrity, and cost records have distinct evidence limits.
- Five unresolved critical concerns involve recovery bypassing audit, judge results not gating completion, judge read-tool permissions, undetected audit-log tail truncation, and approval not binding the target workspace. Their current status has not been independently revalidated for this candidate. See [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md).
- Historical demonstrations and deterministic test substitutes are not equivalent to independent end-to-end product acceptance.
- Interfaces, persisted formats, documentation, and tests may need changes before reuse; the archive is not a drop-in managed service.

## License and contributions

Project-owned code is under the MIT License in `LICENSE`. Embedded D3 components are under ISC and retain their original copyright and license requirements. Their full notices are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Project-owned work is attributed to NovumOrbis; legitimate third-party authorship and license notices remain intact.

Development is paused. There is no commitment to review contributions, deliver fixes, or maintain compatibility. Any future contribution should explain its source and redistribution rights and must not contain credentials, personal information, private execution logs, or third-party material without an appropriate basis for redistribution.

## Retained runtime boundaries

The historical CLI classification is Developer Preview / Restricted Research Preview. This archive is not a publication approval. Public Alpha is an internal historical milestone, not an achieved public release.

Evidence is limited to declared files in a declared, historical file snapshot; it does not establish current working-tree equality. A missing registered target yields `target_working_directory_required`. The Claude Code plugin is not part of this preview.

The ledger records the tool calls the Claude Code CLI reports in its own transcript — not an OS-level trace of what those tools did.

## Not available in this preview

| Capability | Boundary |
|---|---|
| General multi-provider execution | Not generally qualified; experimental text workers have narrower scope. |
| Claude Code plugin | Not included. |
| Runs without a registered target | Rejected. |
| Remote execution | Disabled. The local loopback application/API provides run creation, spec interaction, approval/governance actions, cancellation, status/inspection; it is not a remote execution service/API. The diagnostic GET endpoints are not stable public APIs. |
| Checkpoint resume | Not supported by the preview workflow. |
| Automatic retry | Not supported by the preview workflow. |
| MoA | Not qualified. |
| Recursive orchestration | Not qualified as a general feature; bounded delegation is experimental. |
| Whole-repository verification | Not established by declared-file evidence. |
| Plan/DAG editing | Not supported as a public workflow. |
| Provider configuration | No general public configuration API. |

## Publication status

This repository is a curated source snapshot of the `4.0.0-preview.1` line, prepared by NovumOrbis for reference. It is not a release: there is no tag, no package, no roadmap, no maintenance commitment and no response commitment for issues or pull requests.

## Interpreting retained execution code

Aegis edits your repository in place; no isolated workspace or repository copy is created for `aegis run`. Keep state outside the target. Inspect `git status --untracked-files=all`, `git diff` and `git diff --cached` yourself on a clean branch or worktree before and after any separately qualified use.

Some checks remain response-only. Artifact review covers declared files captured when the task completed. This verifies a historical captured subject. It does not establish current working-tree equality.

Exporting `ANTHROPIC_API_KEY` does **not** authenticate a governed run. This archive provides a build-only reproduction path and no new live-run qualification. See [SECURITY.md](SECURITY.md) for child-environment limits and [HISTORY.md](HISTORY.md) for the retired PA-4 onboarding assertions.

## Archive test scope

[ARCHIVE_TEST_MATRIX.md](ARCHIVE_TEST_MATRIX.md) distinguishes selected core regressions, other retained components, historical experiments, special environments and unresolved scope. It records fresh versus carried results and unexecuted coverage. The source-only recipes use offline fixtures, not real models. This matrix is preparation for independent source review, not a security fix or publication approval.
