# Historical decision and design records

These documents were written during the private development of Aegis between June and September 2026. They are reproduced so that the original system design, the decisions taken, the trade-offs and the way the architecture changed can be read next to the code.

How to read them:

- **They are historical.** Each file starts with a note that gives its date, how far the current code follows it, the differences found when it was compared with the source in November 2026, and the edits made for publication. Below that note the text is the original apart from those listed edits.
- **They do not describe this snapshot.** For what the code does today, read [`../ARCHITECTURE.md`](../ARCHITECTURE.md), [`../harnesses.md`](../harnesses.md) and [`../../KNOWN_LIMITATIONS.md`](../../KNOWN_LIMITATIONS.md). Where a record and the code differ, the code is what exists.
- **They are not plans.** Version numbers, phases, gates and future work named in them are plans of their time. Development has stopped and none of them is a commitment.
- **The comparison was made by reading source, not by running it.** The notes list what was checked and what was not.
- **Status words inside the texts** such as "RATIFIED", "APPROVED" or "FROZEN" record steps of a private review process. This repository holds no evidence of those steps and does not assert them.
- Identifiers such as P0-B1, S1, PKG-C3, HD-7-3 or G7 are internal work-package and decision labels. The private history is not part of this repository, so pointers into it were taken out when the snapshot was prepared: private commit, tree and blob hashes, digests of earlier revisions of a record, the names of private development branches and a pull-request number were removed or replaced with a short description, and the note at the head of each file says where. `main` and `origin/main` in the texts mean the main line of the private repository. Documents the texts cite by path that do not exist here (for example under `docs/verification/`, or `docs/ROADMAP.md`) are private records; the names are kept because the decisions are about those documents.

## Architecture decision records

| Record | Written | Subject | Relation to the current code |
|---|---|---|---|
| [ADR-001](ADR-001-canonical-architecture.md) | July 2026 | Canonical architecture and identifier authority: two separate memory systems, "implementation contracts" versus enforcement, merge gates, one order of authority between documents | Partly implemented. The preference-memory code exists and is reachable only through manual commands; the evidence-memory layers, the suggestion funnel and learned routing were never part of this tree |
| [ADR-002](ADR-002-phase-0-closure-evidence-hardening.md) | July 2026 | Evidence required before executor-bypass and crash-recovery criteria could be called closed: kill-point matrix, reconcile-only recovery, idempotent repeated recovery | Process record. The recovery coordinator it sets the bar for was not built; an interrupted task aborts the run instead. Background for the recovery items under "Future research" in the README |
| [ADR-004](ADR-004-s1-cooperative-same-user-filesystem-threat-boundary.md) | July 2026 | The threat boundary: cooperative same-user local filesystem, what is in and out of scope, controls and escalation triggers | Partly implemented. The boundary matches `SECURITY.md`; several controls exist only on code paths that `aegis run` does not use |
| [ADR-006](ADR-006-p0-b2-executor-identity-residual-boundary.md) | August 2026 | Executor identity: path plus content digest checked before spawn, and the residual race that is accepted and never called eliminated | Partly implemented for the local Claude Code path; the remote half was dropped by refusing remote executors |
| [ADR-007](ADR-007-human-governance-ux-v1.md) | September 2026 | Human governance: the dashboard as a control surface over the same approval, cancellation, acceptance and feedback primitives as the CLI | Partly implemented. The package table in the text is older than the code; approver identity remains unauthenticated |

Not included: ADR-003 (a unit-by-unit ledger for splitting one private pull request) and ADR-005 (a release-classification record for a pre-alpha that was never released). Source comments that cite "ADR-003" unit numbers or "ADR-005" refer to those private records. Two earlier candidate documents that also carried the number ADR-007 (recursive identity authority) were never adopted and are not what the source comments mean by "ADR-007".

## Design records

| Record | Written | Subject | Relation to the current code |
|---|---|---|---|
| [orchestration-runtime.md](../design/orchestration-runtime.md) | June to August 2026 | The graph-native run model: plan graph, run record, run state machine, human gates, the runtime interface and the dashboard API, with the node-editor vision it was meant to carry | Partly implemented in a narrower form. The editor, gates other than plan approval, autonomy modes, a serve mode, retry and resume were never built |
| [policy-gate-and-model-selection.md](../design/policy-gate-and-model-selection.md) | June 2026 | The deterministic policy gate, the worker-concurrency ceiling and model selection by risk and task | Partly implemented. The gate, the model floor and the ceiling exist; learned model selection does not |
| [p0-b2-executor-identity-binding.md](../design/p0-b2-executor-identity-binding.md) | August 2026 | The engineering design behind ADR-006 | Partly implemented under other names; the remote half was not built |

Other design documents of the development line (crash recovery, retry accounting, recursive orchestration, agent invocation boundary, dashboard productization, memory and skill phases) are not included. They were not compared with the source, and several describe work that never reached this tree.
