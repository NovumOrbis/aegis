> **Historical record — process record.**
> Written 2026-07-13 during private development of Aegis (July 2026 architecture-governance stage, Phase 0 closure criteria). Reproduced from the development history as it stood in the v4.0.0-preview.1 source snapshot; the text below the line is the original, with only the edits listed here.
> It records what was decided at the time. It is not a description of the current code, not a roadmap, and not a claim that the current snapshot was verified against it. Aegis is an experimental reference implementation whose active development has stopped.
>
> **Differences from the current tree** (checked against the source on 2026-11-11, by reading code, not by running it):
> - The crash-recovery mechanism whose evidence bar Decision 2 sets (recovery coordinator, kill points K1–K9/K11, `RECOVERY_STARTED` / `RECOVERY_COMPLETED` events, a recovery-authored K8 `NODE_COMPLETED`) is not in the current source: no such event types exist in `src/audit-log.ts`, and there is no recovery coordinator. The current behaviour is simpler: a run with a `NODE_STARTED` and no terminal event is aborted fail-closed and not re-run (`src/orchestration-runtime.ts:2809-2822`); there is no supported checkpoint resume or retry (`README.md`, `KNOWN_LIMITATIONS.md`).
> - Parent/child run events exist only as an audit schema without producers (`src/audit-log.ts:140-147`); the recursive-orchestration recovery the text assumes was never wired in this snapshot.
> - For the four P0-B2 bypass classes of Decision 1: an enforced run refuses an injected executor or `executorFactory` (`src/execute-node.ts:536-548`) and constructs the executor from an approved identity that binds a canonical path and a SHA-256 content digest (`src/executor-identity.ts`). The Issue 4 deferral route the text describes is dealt with in [ADR-006](ADR-006-p0-b2-executor-identity-residual-boundary.md), not here.
> - The audit-append machinery mentioned for K10 (`reseedFromTail`) exists (`src/audit-log.ts:1614`).
> - The documents the text depends on (closure audit protocol, B2 design, Crash Recovery and Retry Accounting candidates, W2.7 gap audit) and all P6 review and `origin/main` evidence are private and absent. No Phase 0 closure evidence exists in this repository.
>
> **Decision status today:** It set the evidence required to declare three Phase 0 criteria closed; it implemented nothing, and none of those criteria is claimed closed here. The mechanisms it points at (crash recovery, retry accounting) were not built in this snapshot.
>
> **Edits made for publication:** when the public snapshot was prepared, four private commit identifiers were removed (the closure-protocol citation in Context, and the three places that pin the Crash Recovery and Retry Accounting candidates to a revision). No technical content changed; apart from these edits the text below the line is the original.
>
> References in the text to documents, pull requests, branches or review rounds that are not in this repository point at private development records.

---

# ADR-002: Phase 0 Closure Evidence Hardening

**Status:** RATIFIED-ON-MERGE
**Date:** 2026-07-13
**Author:** Architecture lead decision, transcribed.
**Effective status rule:** Before this exact reviewed revision is merged to
`main` by the human architecture lead, it has no ratified authority under
ADR-001 §7(1). When that reviewed, human-authorized merge occurs, the merge
itself makes this ADR **RATIFIED**. Any later content change requires normal
ADR review again; branch-local metadata never self-ratifies a revision.

**Supersedes:** ADR-001 §4 (Phase 0 closure criteria), and only the
**evidence standard** for criterion 2 (P0-B2), criterion 4 (P0-RC1), and
criterion 5 (P0-RC2). It does **not** supersede or alter the identity of
any §4 criterion, the §4 table's other rows (1, 3, 6), or any other
section of ADR-001. Per ADR-001 §7, this ADR names exactly the section and
criterion rows it amends; all unnamed overlap resolves in favor of
ADR-001.

**Does not touch:** the B2, P0-RC1, or P0-RC2 *mechanisms*; ADR-001
§1–§3 and §5–§7; or Retry Accounting. ADR-001 and the frozen
recursive-orchestration semantics remain binding. The B2 design and the
Crash Recovery candidate are cited only for their issue taxonomy,
kill-point definitions, and proposed mechanism details; this ADR neither
ratifies nor elevates either candidate. Crash Recovery becomes canonical
only through its own separately reviewed, human-authorized merge. Retry
Accounting likewise remains a separate candidate outside this ADR's
mechanism authority. In particular, this ADR does not redesign child
lifecycle, retry or resumption, `attemptIndex`, ADOPT, duplicate-child
selection, or recovery state transitions. It raises the bar for
*declaring* criteria closed — nothing else.

---

## Context

ADR-001 §4 states each closure criterion as a binary check but leaves two
evidence questions to interpretation, which
`docs/verification/phase-0-closure-audit-protocol.md`
§9 flagged as **Q1** and **Q2** for the architecture lead:

- **Q1 (criterion 2):** ADR-001 §4 criterion 2 requires a fix or a
  deferral per bypass issue; the B2 design candidate additionally proposes
  a P6 adversarial-review closure gate. The protocol defaulted to ADR-001's
  looser letter pending a ruling.
- **Q2 (criteria 4/5):** ADR-001 §4 criteria 4/5 require "a named test on
  `main`"; the Crash Recovery candidate defines the proposed K-matrix and
  calls it mandatory. The protocol defaulted to the single named test plus
  in-section evidence pending a ruling.

This ADR resolves Q1 and Q2 by raising the evidence bar. The two decisions
below are the architecture lead's; they are transcribed here for the
record, not re-derived. The decisions normatively require the named evidence
bars without ratifying either candidate mechanism document.

---

## Decision 1 — P0-B2 closure evidence

P0-B2 **cannot** close on implementation and passing targeted tests alone.
Closure requires **all five** of the following, evaluated against merged
`origin/main`:

1. **All four bypass classes** documented in
   `b2-executor-hardening-design.md` are either eliminated or explicitly
   deferred by a **RATIFIED ADR**. A verification-record disposition, a
   design-doc note, or an unmerged/proposed ADR is not a deferral
   authority. The four, by the design's exact issue names:
   - Issue 1 — **injected executor default-accept** (injection): the
     `executorOverrideType`-undefined seam;
   - Issue 2 — **`executorFactory` output unverified** (factory): factory
     output not bound to the snapshot fingerprint;
   - Issue 3 — **PATH mutation between snapshot creation and execution**
     (PATH drift);
   - Issue 4 — **metadata fingerprint is path-based, not content-based**
     (identity replacement): the local-binary/URL replacement adversary.
   The design recommends Issue 4 as a hardened-mode deferral, but that
   recommendation alone does not defer it for Phase 0. The deferral is
   valid only when a RATIFIED ADR authorizes it.
2. **The targeted adversarial evidence matches the Issue 4 disposition.**
   Every non-deferred injection, factory, and PATH-drift attack simulation
   must pass as a fail-closed control. Binary replacement has two and only
   two mechanically checkable evidence paths:
   - **Issue 4 not deferred:** a same-path executable replacement test
     must demonstrate fail-closed behavior. The replacement simulation is
     a passing security-control test.
   - **Issue 4 deferred by a RATIFIED ADR:** the evidence must identify
     that ADR and verify its ratified status; reproduce the exact residual
     risk and threat-model boundary it accepts; show all non-deferred
     executor-binding tests passing; and contain no claim that
     binary-content identity is protected. The same-path replacement
     simulation must be recorded as **EXPECTED KNOWN VULNERABILITY**, not
     as a passing security control. A normal verification-record
     disposition is insufficient.
3. **An independent P6 adversarial review returns APPROVE** — the
   cross-model, writer-≠-reviewer review defined in
   `b2-executor-hardening-design.md` ("Merge / audit strategy": *B2 closes
   when that review finds no path*). The verdict must be **APPROVE**. An
   **APPROVE WITH CHANGES** or **CONDITIONAL** verdict does **not** close
   P0-B2, regardless of how minor the requested changes appear.
4. **Every P0 and P1 finding from that review is resolved** — not
   deferred, not downgraded. A bypass-class deferral already authorized by
   a RATIFIED ADR under item 1 may appear only as a declared review-scope
   boundary; it cannot be used to defer or downgrade a P0/P1 finding. The
   P6 record must treat that boundary as declared residual risk, never as a
   passing protection.
5. **Evidence is collected against merged `origin/main`** — never a
   branch, never the working tree (consistent with the closure protocol's
   existing origin-main-only rule).

---

## Decision 2 — P0-RC1 / P0-RC2 closure evidence

The following is the **mandatory core kill-point matrix** for Phase 0
closure. It supersedes the "one named test" reading of ADR-001 §4 criteria
4 and 5: **one named test is explicitly insufficient — the full core
matrix below is the bar.**

**Mandatory core (all required):**

- **Kill points K1 through K9, and K11**, per
  `p0-rc1-rc2-crash-recovery.md`'s exact definitions (K1–K9 in its §3.2;
  K11 — coordinator crash mid-plan, re-run converges to the
  uninterrupted-recovery final state — in its §10.3).
- **Real subprocess termination** — SIGKILL of the owner process, not
  simulated or mocked process death.
- **Full parent/child reconciliation** per P0-RC1's coordinator design.
- **Dangling `NODE_STARTED` resolution** per P0-RC2.
- **No automatic re-execution of unknown-effect or non-idempotent work.**
- **Recovery completion-authority boundary.** Recovery never re-executes
  work, never fabricates ordinary executor completion, and never writes
  `COST_SUMMARY` or `EXECUTION_COMPLETED`. The sole recovery-authored
  `NODE_COMPLETED` permitted by the evidence model is the narrowly defined
  K8 parent-orchestrate terminal derived from valid, canonical,
  completed-child terminal evidence. That K8 event must carry the exact
  recovery provenance required by the separately reviewed Crash Recovery
  design and must not invent executor metrics. This exception does not
  extend to K1, K2, or any ordinary work completion.
- **Repeated-recovery idempotency after convergence.** A repeated recovery
  invocation MAY append exactly one fresh `RECOVERY_STARTED` /
  `RECOVERY_COMPLETED` observability bracket. It MUST append zero repair
  events, zero node/execution lifecycle terminal events, zero child-link
  mutation events, zero cancellation mutation events, and zero
  retry/resumption events; and it MUST produce zero change in reconstructed
  runtime state. When that optional observability bracket is appended, its
  `RECOVERY_COMPLETED` evidence SHOULD record mechanically checkable
  semantics equivalent to `outcome: noop`, `repairEventCount: 0`, and
  `stateChanged: false`. Those names describe the required evidence
  semantics, not a newly frozen field schema or recovery implementation.
- **Invalid audit chain fails closed.**

**Explicitly NOT required for Phase 0 closure** (deferred to
release-hardening; each excluded because it tests operational robustness
or presentation, not recovery correctness):

- **Extreme-scale stress testing** — throughput/volume beyond the core
  matrix's correctness demonstration; a scale property, not a correctness
  property.
- **Long-duration soak testing** — time-accumulated degradation; a
  reliability property outside Phase 0's crash-correctness scope.
- **Platform-variance testing** — OS/filesystem matrix coverage; a
  portability property, not a correctness property.
- **Dashboard projection testing** — this is UI, not correctness; the
  recovery events are authoritative in the audit log regardless of how a
  dashboard renders them.

### Citation notes (reported, not decided)

- **K10 exists** in `p0-rc1-rc2-crash-recovery.md` §3.2: "mid-append of
  any audit event … possibly torn JSONL line … P0-B3 machinery (F5 lock +
  `reseedFromTail`), out of scope here." It is **correctly excluded** from
  the RC1/RC2 mandatory core because it is a **P0-B3** concern
  (audit-append integrity under concurrency), not a crash-recovery
  reconciliation concern — a different closure criterion owns it. Its
  omission from "K1 through K9, and K11" is deliberate and consistent with
  the source document.
- The terms **"unknown-effect" and "non-idempotent"** originate in the
  side-effect-class taxonomy of the Retry Accounting candidate
  (§13 of that candidate, at one pinned revision) and are cited here as
  taxonomy, not mechanism authority. At Phase 0, this ADR directly requires
  the no-automatic-re-execution property. The proposed coordinator is
  **reconcile-only**: recovery never re-executes work, never fabricates
  ordinary executor completion, and never writes `COST_SUMMARY` or
  `EXECUTION_COMPLETED`; its sole permitted `NODE_COMPLETED` is the narrow
  K8 parent-orchestrate repair described in Decision 2. The full
  side-effect-class gate on a later retry path remains outside this ADR and
  requires Retry Accounting's own separate ratification. This citation note
  does not narrow or widen the decision as stated.
- **Recovery observability is compatible with idempotency.** A fresh
  `RECOVERY_STARTED` / `RECOVERY_COMPLETED` bracket records that a repeated
  invocation occurred; it is not a repair effect and is not itself evidence
  of reconstructed-state change. Closure evidence must distinguish those
  observability events from the prohibited mutation and retry/resumption
  event classes in Decision 2.

---

## Downstream status and required revisions — not yet aligned

This ADR does not ratify, approve, or govern candidate downstream designs,
and it does not claim that any criterion is closed. After this ADR becomes
RATIFIED through the status rule above, the downstream status and required
work are:

1. The Crash Recovery candidate (at one pinned revision)
   supplies proposed mechanism,
   provenance, and test details for K1–K9/K11, including the narrow K8
   completion and converged-recovery obligations. It remains a candidate:
   this ADR neither approves it nor makes it canonical. It requires its own
   separately reviewed, human-authorized merge before its mechanism can be
   treated as ratified design.
2. The Retry Accounting candidate (at one pinned revision)
   remains outside this ADR's
   mechanism authority and requires separate ratification. Its RK1–RK9
   matrix remains outside Phase 0 closure evidence.
3. `docs/verification/phase-0-closure-audit-protocol.md` source inventory
   in its header must add this ADR as the authority amending ADR-001 §4
   criteria 2, 4, and 5.
4. The Closure Protocol's operative P0-B2 checks — §2, especially
   §§2.2–2.5, and the B2 entries in §7 — must implement Decision 1's
   RATIFIED-ADR deferral rule, conditional replacement evidence, mandatory
   P6 APPROVE verdict, P0/P1 resolution rule, and `origin/main` boundary.
5. The Closure Protocol's operative P0-RC1/P0-RC2 checks — §§4.2–4.5 and
   §§5.2–5.5 — must require every Decision 2 core-matrix item, including
   the narrow K8 completion-authority boundary, converged repeated-recovery
   no-repair proof, and invalid-chain fail-closed evidence. §9 Q1/Q2 must
   use the same formulations.
6. The Closure Protocol Appendix verdict worksheet must be updated so its
   criterion-2, criterion-4, and criterion-5 rows invoke the complete
   Decision 1/Decision 2 bars rather than the former fix/deferral-only or
   single-named-test defaults.
7. `docs/verification/w2.7-completion-gap-audit.md` remains a lower-authority
   verification record. This ADR neither governs nor approves it; any stale
   citations or conclusions must be corrected through its own normal
   reviewed revision after the relevant candidate designs are ratified.

Until the separately required ratifications, implementation, merged
`origin/main` evidence, and Closure Protocol revisions land, implementation
remains blocked under its applicable gates and Phase 0 remains open. The
Closure Protocol's older operative checks and worksheet do not demonstrate
conformance with this ADR.

---

## Consequences

- `docs/verification/phase-0-closure-audit-protocol.md` §9 Q1 and Q2 are
  resolved by this ADR, but the protocol is **not yet aligned**. Its source
  inventory, operative checks, evidence-record requirements, §9 wording,
  and worksheet require the revisions listed above. Once this ADR is
  ratified, ADR-002 governs the amended evidence points by ADR-001 §7 until
  those lower-authority revisions land.
- Crash Recovery and Retry Accounting remain separate ratification
  candidates. Citing their taxonomy or proposed details here does not make
  either document approved, canonical, or governed by this ADR.
- **Retry-accounting's RK1–RK9 remain excluded** from Phase 0 evidence —
  unchanged from the protocol's existing position; this ADR does not touch
  it.
- **Performance, long-duration soak, dashboard, platform-variance, and
  extreme-scale testing remain release-hardening work**, not Phase 0
  evidence.
- This ADR **does not decide, reopen, or redesign** B2, P0-RC1, or P0-RC2
  mechanisms — it only raises the evidence bar for declaring them closed.
- Criteria 1, 3, and 6 of ADR-001 §4 are **unchanged**. Existing compatible
  origin-main-only and real-SIGKILL rules remain useful evidence. Recovery
  must not fabricate ordinary completion; the sole recovery-authored
  `NODE_COMPLETED` exception is the narrow, provenance-bearing K8
  parent-orchestrate repair. Those rules do not by themselves establish the
  complete Decision 1 or Decision 2 bars.
- Merging this ADR does not close P0-B2, P0-RC1, or P0-RC2. Implementation
  and Phase 0 closure remain blocked until their independent mechanism,
  implementation, evidence, review, and merge gates are satisfied.

---

## Authority

Per ADR-001 §7, `RATIFIED-ON-MERGE` is self-evaluating: this exact reviewed
revision has no ratified authority while branch-local; its reviewed merge to
`main` by the human architecture lead makes it RATIFIED. Any later content
change requires normal ADR review again. It supersedes only ADR-001 §4's
evidence standard for criterion 2, criterion 4, and criterion 5 exactly as
stated above; any point not named here continues to be governed by ADR-001.
It does not ratify the B2 design, Crash Recovery, Retry Accounting, the
Closure Protocol, or the W2.7 Gap Audit. If this ADR is found internally
inconsistent with ADR-001 §4's criterion *identities* (as opposed to their
evidence standards), ADR-001 wins and the defect is fixed by amending this
ADR, not by reinterpreting ADR-001.
