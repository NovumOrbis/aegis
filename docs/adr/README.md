# Historical decision and design records

An architecture decision record (ADR) here is a short document that states one decision, its context and its consequences at the time it was taken. The records below were written during the development of Aegis between June and September 2026. They show how the design and its trade-offs changed and can be read next to the code.

The records were written in the development repository. Some refer to files, branches, evidence directories or review artefacts that were not carried into this public archive; such a reference cannot be followed from here.

They do not describe this snapshot. For what the code does today, read [`../ARCHITECTURE.md`](../ARCHITECTURE.md), [`../harnesses.md`](../harnesses.md) and [`../../KNOWN_LIMITATIONS.md`](../../KNOWN_LIMITATIONS.md). Where a record and the code differ, the code is what exists. Each file starts with a note that says where the current code differs from it, checked by reading the source in November 2026, not by running it. Version numbers, phases and future work named in the records are plans of their time, not commitments.

These are historical records of a single-developer project, edited for publication (private pointers removed). A hash-bound ratification described inside a record therefore does not apply to the copy here, and no outside party reviewed or certified them. Identifiers such as P0-B1, S1 or G7 are internal work-package labels.

## Architecture decision records

| Record | Written | Subject | Status today |
|---|---|---|---|
| [ADR-001](ADR-001-canonical-architecture.md) | July 2026 | Canonical architecture and identifier authority: two separate memory systems, "implementation contracts" versus enforcement, merge gates, one order of authority between documents | Partly implemented. The preference-memory code exists and is reachable only through manual commands; the evidence-memory layers, the suggestion funnel and learned routing were never part of this tree |
| [ADR-002](ADR-002-phase-0-closure-evidence-hardening.md) | July 2026 | Evidence required before executor-bypass and crash-recovery criteria could be called closed: kill-point matrix, reconcile-only recovery, idempotent repeated recovery | Process record. The recovery coordinator it sets the bar for was not built; an interrupted task aborts the run instead. Background for the recovery items under "Future research" in the README |
| [ADR-004](ADR-004-s1-cooperative-same-user-filesystem-threat-boundary.md) | July 2026 | The threat boundary: cooperative same-user local filesystem, what is in and out of scope, controls and escalation triggers | Partly implemented. The boundary matches `SECURITY.md`; several controls exist only on code paths that `aegis run` does not use |
| [ADR-006](ADR-006-p0-b2-executor-identity-residual-boundary.md) | August 2026 | Executor identity: path plus content digest checked before spawn, and the residual race that is accepted and never called eliminated | Partly implemented for the local Claude Code path; the remote half was dropped by refusing remote executors |
| [ADR-007](ADR-007-human-governance-ux-v1.md) | September 2026 | Human governance: the dashboard as a control surface over the same approval, cancellation, acceptance and feedback primitives as the CLI | Partly implemented. The package table in the text is older than the code; approver identity remains unauthenticated |

ADR-003 and ADR-005 are not included. Source comments that cite them refer to records that are not in this repository. Earlier candidate documents that also carried the number ADR-007 were never adopted and are not what the source comments mean by "ADR-007".

## Design records

| Record | Written | Subject | Status today |
|---|---|---|---|
| [orchestration-runtime.md](../design/orchestration-runtime.md) | June to August 2026 | The graph-native run model: plan graph, run record, run state machine, human gates, the runtime interface and the dashboard API, with the node-editor vision it was meant to carry | Partly implemented in a narrower form. On the run-scoped runtime this design describes, the graph editor, gates other than plan approval, autonomy modes, retry and resume were never built. Earlier or separate implementations existed and were removed or disabled: an editor for a global plan file (27 June to August 2026), autonomy levels and checkpoint resume on the plugin path, and an OpenAI-compatible serve API (July to September 2026) |
| [policy-gate-and-model-selection.md](../design/policy-gate-and-model-selection.md) | June 2026 | The deterministic policy gate, the worker-concurrency ceiling and model selection by risk and task | Partly implemented. The gate, the model floor and the ceiling exist; learned model selection does not |
| [p0-b2-executor-identity-binding.md](../design/p0-b2-executor-identity-binding.md) | August 2026 | The engineering design behind ADR-006 | Partly implemented under other names; the remote half was not built |

## Retrospective records

Sixteen short decision records written in November 2026, after development stopped, are in [../history/engineering-decisions.md](../history/engineering-decisions.md). They are retrospective and are not part of the contemporary set above.
