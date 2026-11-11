> **Historical record — partly implemented.**
> Written 2026-07-12 during private development of Aegis (July 2026 architecture-governance stage, before the 0.6 pre-alpha and the v4.0.0-preview line were cut). Reproduced from the development history as it stood in the v4.0.0-preview.1 source snapshot; the text below the line is the original, with only the edits listed here.
> It records what was decided at the time. It is not a description of the current code, not a roadmap, and not a claim that the current snapshot was verified against it. Aegis is an experimental reference implementation whose active development has stopped.
>
> **Differences from the current tree** (checked against the source on 2026-11-11, by reading code, not by running it):
> - The "implementation contracts" of §3 (`src/memory-layers.ts`, `src/memory-extractor.ts`, `src/skill-policy.ts`, `src/skill-registry.ts`, `src/plan-verifier.ts`, `src/invariant-checker.ts`, the 194 contract tests, `L2_MIN_SUPPORT`, `MINIMUM_BAR`, `assertInvariants`) lived on a private, unmerged branch. None of these files exists in the current tree. The evidence-memory L0–L3 hierarchy of §2 was never part of this snapshot.
> - The preference-memory subsystem of §2 does exist: `src/memory-store.ts` (path `memory/project-memory.json`, line 23), `src/memory-agent.ts`, `src/memory-context.ts` (untrusted-data delimiters, around line 60), `ProjectMemory` in `src/memory-types.ts:37`. Today it is only reachable through the legacy `aegis memory` commands; `aegis run` does not read memory (`docs/ARCHITECTURE.md`, memory rows).
> - The suggestion funnel and stage-4 skill-policy parameter of §3 and §6 are absent: `evaluatePolicyWithConfig` (`src/policy-gate.ts:1398`) takes no `suggestions` or `skillPolicies` parameter, and no `POLICY_SUGGESTION_EVALUATED` event exists. `modelStrategy` accepts only intelligent, cost-optimized, quality-first and fixed (`src/policy-gate.ts:932-936`); the `"learned"` strategy of §6 is not present (`"learned"` survives only as a `ModelSource` label, line 84), and learned pattern reuse is a compile-time `false` (`src/capability-profile.ts`).
> - The identifier scheme of §1 (P0-B1…, P1-1.1a…, `W2.x`) is not used in the current documentation; it appears only in a few source comments. The Phase 0 closure checklist of §4, the branch gates of §5 and §6 and Appendix A (branch names, test baseline of 1990 tests) describe a private repository on 2026-07-12. They record Phase 0 as OPEN; this snapshot makes no claim that it was ever closed.
> - Most documents the text cites or supersedes (architecture-freeze design, phase documents, `docs/verification/*`, `CLAUDE.md`, `docs/ROADMAP.md`) are not in this repository. `docs/ARCHITECTURE.md` exists, but it is a later, separately checked reference and is not claimed to be authoritative under §7.
>
> **Decision status today:** The memory split (§2) is reflected in the retained legacy memory code; the rest (identifier registry, enforcement-branch gates, Phase 0 checklist, single-authority rule) governed a private development process and is not in force for this snapshot.
>
> **Edits made for publication:** the author line (an internal agent name replaced with the neutral placeholder `[agent]`); and, when the public snapshot was prepared, private commit identifiers were removed and the names of private development branches and one pull-request number were replaced with short descriptions (the Supersedes table, §1, §3 to §6, Appendix A and Appendix B). No technical content changed; apart from these edits the text below the line is the original.
>
> References in the text to documents, pull requests, branches or review rounds that are not in this repository point at private development records.

---

# ADR-001: Aegis Canonical Architecture and Identifier Authority

**Status:** APPROVED-PENDING-MERGE
**Date:** 2026-07-12
**Author:** Architecture canonicalization session ([agent]). This ADR becomes
RATIFIED upon reviewed merge to `main` by the human architecture lead; its
branch-local status carries no §7(1) authority until that merge.

**Supersedes:**

| Document | Extent |
|----------|--------|
| `docs/verification/full-roadmap-and-execution-readiness-audit-2026-07.md` (the July 2026 roadmap & execution-readiness audit) | Findings **C-02, C-04, C-05, C-06, C-12, C-15, C-19** are resolved here and must no longer be cited as open. The audit's remaining findings and all of its evidence sections stay in force as an evidence document. |
| `docs/design/ARCHITECTURE-FREEZE-2026-07.md` | **Partially.** §4's closure criteria are replaced by the binary checklist in §4 of this ADR (same items, made checkable). §6 "Infrastructure Enforcement (Irreversible Checkpoints)" status language is corrected by §3 of this ADR ("implementation contracts", not "runtime enforcement"). All design content elsewhere in the freeze remains authoritative. |
| `docs/verification/architecture-review-2026-07.md` | **Labels only.** Its `R1`/`R2` items are renamed `P0-RC1`/`P0-RC2` per §1; its verdicts are untouched and remain the Phase 0 evidence record. |
| `CLAUDE.md` version-status table and all `W2.x`-labelled roadmap rows | **Interpretation only.** Read through the §1 identifier mapping; `W2.x` labels are historical. |
| `docs/ARCHITECTURE.md` | **Terminology only.** Its "project + personal memory" subsystem is henceforth named **preference memory** (§2); the document remains canonical for the current merged system. |

**Explicitly NOT superseded:** the five phase documents' design content
(`phase-1.1` … `phase-4`), `docs/design/b2-executor-hardening-design.md`,
and the behavior of merged code on `main` as pinned by its test suite.

---

## How to read this document

After this ADR is on `main`, an agent that finds two Aegis documents in
conflict does not weigh them — it applies §7 (single authority rule). The
seven sections below each resolve one named conflict from the July 2026
audit. Each section is a **Decision** (binding), a **Rationale** (context),
and **Consequences** (what changes operationally). Nothing here introduces
new design; where a section constrains future work, it does so by pointing
at the already-frozen phase documents.

---

## §1 — Identifier normalization (resolves C-04, C-19)

### Decision

Aegis adopts the audit's identifier scheme as the sole forward-looking
naming authority: Phase 0 items are `P0-B1`, `P0-B2`, `P0-B3` (blockers),
`P0-RC1`, `P0-RC2` (recovery conditions), and `P0-R5` (the lineage
resolution); implementation task packages are `P1-1.1a`–`P1-1.1d` and
`P1-1.2a`–`P1-1.2d` (Phase 1 skill governance and policy interaction),
`P2-2.1a`–`P2-2.1d` (plan review), `P3-3.1a`–`P3-3.1d` (memory system),
`P4-4.1a`–`P4-4.1d` (memory protocol); and `W2.x` identifiers are
**historical only** — valid for reading existing branch names, commit
messages, and audit-log entries, invalid on any new artifact.

**W2.x in one sentence:** a `W2.x` label is a *chronological work-package
number* from the pre-freeze execution roadmap — it records the order in
which a bounded engineering effort was attempted (W2.1 serve, W2.6 learned
routing, W2.7 recursive orchestration, …) and carries no gate semantics.

**P0–P4 in one sentence:** a `P<n>` label is a *governance phase position* in
the frozen dependency graph — it states where work sits relative to binding
entry and exit criteria (Phase 0 closure, freeze merge, per-phase task
packages), independent of when or whether the work is attempted.

### Rationale

The audit's C-04 and C-19 both reduce to the same failure mode: two naming
systems (chronological `W2.x`/`vX.Y` labels and gated phase labels) were
used interchangeably, so a reader could not tell whether "W2.7" named
something that *happened* or something that is *gated*. The scheme adopted
here makes the distinction structural: a `W` label can never appear in gate
language, and a `P` label always resolves to a criterion that is either
satisfied or not.

The historical aliases map mechanically: freeze-document `B1/B2/B3` →
`P0-B1/B2/B3`; freeze-document and Phase-0-record `R1/R2` → `P0-RC1/RC2`
("recovery condition", after their content: parent-crash child-run recovery
and NODE_STARTED-without-terminal recovery); lineage ruling `R5` → `P0-R5`;
freeze-document task ids `1.1a`…`4.1d` gain their phase prefix
(`1.1a` → `P1-1.1a`, `2.1d` → `P2-2.1d`, …). The audit's quoted scheme
omits the `1.2a–d` package; this ADR completes it by the same rule
(`P1-1.2a`–`P1-1.2d`) since `phase-1.2-1.3-policy-interaction.md` is Phase 1
family work in the freeze's own dependency graph.

### Identifier registry (normative)

| Canonical ID | Historical alias | Item |
|---|---|---|
| P0-B1 | B1 | Work-tree organization (C1–C4, one private pull request) |
| P0-B2 | B2 | Executor snapshot enforcement (4 bypass issues) |
| P0-B3 | B3 | Concurrent audit-append safety (F5 reseed + lock) |
| P0-RC1 | R1 | Parent-crash child-run recovery |
| P0-RC2 | R2 | NODE_STARTED-without-terminal recovery |
| P0-R5 | R5 | Lineage decision: new-line canonical, `old/*` frozen reference |
| P1-1.1a–d | 1.1a–d | Skill governance task package |
| P1-1.2a–d | 1.2a–d | Policy interaction task package |
| P2-2.1a–d | 2.1a–d | Plan review task package |
| P3-3.1a–d | 3.1a–d | Memory system task package |
| P4-4.1a–d | 4.1a–d | Memory protocol task package |
| — (frozen) | W2.1, W2.6, W2.7, W2.8a/b, v0.x, v4.x, v5.x | Historical work packages and release labels; never used for new gates or artifacts |

### Consequences

- Every new document, branch, commit message, and task description uses
  canonical IDs; a `W2.x` or bare `B2`/`R1` in a new artifact is a defect.
- Existing branches (the W2.6 learned-routing and the W2.7
  schema-and-bridge feature branches, …) keep their names — renaming
  pushed refs destroys lineage — but their *merge gates* are stated only in
  canonical IDs (§5, §6).
- C-04 and C-19 are closed: any inter-document identifier mismatch is
  resolved by the registry above, not by judgment.
- Extending the registry (new phases, new task packages) requires a new ADR;
  no other document may mint identifiers.

---

## §2 — Memory canonical model (resolves C-06)

### Decision

The L0–L3 hierarchy (`src/memory-layers.ts`, `src/memory-extractor.ts`,
frozen by `phase-3-memory-system.md`) is the canonical **evidence memory**
of Aegis, and the existing v4.8 subsystem (`src/memory-store.ts`,
`src/memory-agent.ts`, `src/memory-context.ts`) is retained, unrenamed, as
the **preference memory** — a parallel subsystem *outside* the L-hierarchy,
with **no migration path in either direction**. `memory-store.ts` does
**not** become L2, and `memory-agent.ts` does **not** become the L1→L2
extractor: L2 is a pure statistical fold over L1 execution outcomes with a
support floor (`L2_MIN_SUPPORT = 3`) and evidence pointers into L0, while
`ProjectMemory` (the type exported from `src/memory-types.ts`) holds
qualitative conventions, decisions, and templates extracted in part by an
LLM and injected as prompt context — different data, different derivation
discipline, different consumer. The term "memory layer" and the names
L0/L1/L2/L3 may only ever refer to evidence memory.

### Rationale

Forcing the v4.8 store into the L-hierarchy would break the hierarchy's one
defining property before Phase 3 even starts: every record above L0 is a
pure, recomputable derivation carrying evidence pointers into the layer
below (TencentDB layering, freeze §2). An LLM-extracted convention like
"we use Vitest" has no L0 seq-range that *derives* it; relabeling it "L2"
would make the traceability invariant unenforceable on day one. Keeping the
two systems parallel costs nothing — they already share no types, no files,
and no storage paths (`.aegis/projects/<name>/memory/project-memory.json`
vs the Phase-4 envelope) — and `memory-layers.ts` was deliberately written
additive for exactly this reason.

The systems are parallel but not equally privileged in one respect:
influence on execution. Preference memory today injects prompt context
only, wrapped in explicit untrusted-data delimiters
(`memory-context.ts`) — that continues unchanged. But per the freeze's
invariant 4 ("one suggestion funnel … into evaluatePolicy; no bypass path
exists in any interface"), if preference memory ever emits anything
policy-shaped — a capability opinion, a routing opinion, an autonomy
opinion — it must do so as a suggestion through the Phase-3 funnel like
every other source. It gains no side channel by virtue of predating the
freeze.

### Consequences

- `memory-store.ts` / `memory-agent.ts` / `memory-context.ts` keep their
  names and behavior; documentation must call this subsystem
  **preference memory (v4.8)** — never "L2", never "project layer memory"
  in L-hierarchy contexts.
- No migration is planned, required, or permitted between the two systems;
  deprecating preference memory would require its own ADR.
- Evidence-bearing features (statistics, success rates, learned
  suggestions) build on L0–L3 exclusively.
- Preference memory's prompt-context injection continues as-is
  (confidence floor + untrusted delimiters); any future policy-shaped
  output routes through the invariant-4 suggestion funnel.
- **ProjectMemory name disambiguation:** `ProjectMemory` in
  `src/memory-types.ts` is the preference-memory project record. The
  evidence-memory L2 record is `L2ProjectMemory` in `src/memory-layers.ts`.
  Where frozen `phase-3-memory-system.md` §2.2 writes
  `interface ProjectMemory` for the L2 schema, that reference maps to
  `L2ProjectMemory` as defined in the implementation contracts; the names
  are disjoint in code and must remain so.
- C-06 is closed: the two memory vocabularies are disjoint by rule, so no
  document can conflate them without violating this ADR.

---

## §3 — Enforcement branch status (resolves C-15, C-12 status)

### Decision

The five commits on the architecture-enforcement branch
(`skill-policy.ts`, `skill-registry.ts`, the `policy-gate.ts` stage-4
extension, `plan-verifier.ts`, `memory-layers.ts`, `memory-extractor.ts`,
the three cross-phase contracts, `invariant-checker.ts`, and their five
test suites — 194 tests) are hereby relabeled **implementation
contracts**: normative, frozen specifications-as-code whose test suites
define the exact behavior later runtime wiring must exhibit. They are not
"runtime enforcement" (with the sole exception of the `policy-gate.ts`
stage-4 parameter, nothing on the branch is called by any production code
path) and they are not "prototypes" (nothing about them is disposable —
their semantics are frozen). They become merge-ready when the conditions
of §5 are met; runtime wiring is explicitly **not** one of those
conditions, because wiring the contracts into the orchestrator *is* the
opening work of each phase (P1-1.1a/b, P2-2.1c/d, P3-3.1a–d, P4-4.1a–d) and
phases open only after Phase 0 closes.

### Rationale

The audit's C-15 is correct on the facts: `assertInvariants`,
`verifyPlan`, and the contract validators have no production call sites,
so calling them "enforcement" imports a false claim — a reader (or a
future agent) would believe the seven invariants are actively checked at
run start, node completion, and memory aggregation, when today they are
checked only inside their own test files. The fix is to correct the claim,
not to rush the wiring: demanding full runtime integration before merge
would mean implementing the opening tasks of all four phases on a side
branch while Phase 0 is still open, which inverts the freeze's entire
gating model.

"Implementation contract" is the accurate name for what these files do:
they make illegal states unrepresentable (no `allow` key exists to parse),
pin function shapes tests can verify (`assertInvariants.length === 1`, no
options bag, no environment override), and fix constants
(`MINIMUM_BAR = [M1..M4]`, `L2_MIN_SUPPORT = 3`) that the phase documents
declare frozen. The 194 tests are the contract's proof obligations; the
phases' wiring tasks inherit them as their acceptance floor. This resolves
C-12's *status ambiguity* — what to call these files — with a single word
every future document must use. The audit's C-12 also noted that the
scaffolded DTOs (`PlanExecutionRecord`, `MemoryEnvelope`, `SkillOutput`)
duplicate rather than bind production runtime types; that production binding
is explicitly deferred to the phases' opening wiring tasks and is not claimed
resolved here.

### Consequences

- A follow-up commit **appended** to the architecture-enforcement branch
  (never amending pushed history) re-words file headers and the freeze
  meta-doc §6 from "runtime enforcement / irreversible checkpoint (active)"
  to "implementation contract — normative; runtime wiring is phase work."
- The five commit messages already on the branch are historical record and
  stay as-is; this ADR is the corrective gloss.
- Each phase's opening task must cite which contract file(s) it wires and
  keep all 194 contract tests green — the contracts are the acceptance
  floor, per the freeze's rule that every task PR names the invariant(s)
  its tests verify.
- "Enforcement" may only be claimed for a checkpoint once an integration
  test exercises it on a production code path.
- C-15 is closed: status is "implementation contracts, merge-gated by §5,
  wired during P1–P4." C-12's status ambiguity is resolved by the same
  vocabulary; its DTO-binding substance (contracts must import/bind real
  production types, not scaffold duplicates) is deferred to each phase's
  opening wiring tasks, not resolved here.

---

## §4 — Phase 0 closure criteria (resolves C-05)

### Decision

Phase 0 is **closed** if and only if every line below is true. Each line is
binary — an agent answers it by inspecting `main` and the named branches,
with no judgment calls. As of 2026-07-12 the answers are shown in the
right-hand column; **Phase 0 is OPEN** (three of six criteria unmet).

| # | Criterion (must be TRUE) | Binary check | Today |
|---|---|---|---|
| 1 | **P0-B1** — the organized work-tree commits are on `main` | the W2.7 schema-and-bridge feature branch (one private pull request) merged | ☐ pending merge |
| 2 | **P0-B2** — each of the four executor bypass issues has a merged disposition | for each of issues 1–4 in `b2-executor-hardening-design.md`: a fix commit on `main`, **or** a `Disposition: deferred` entry on `main` naming owner and revisit trigger | ☐ open |
| 3 | **P0-B3 + P0-R5** — the Phase 0 evidence record is on `main` AND B3's scope conflict is resolved | `docs/verification/architecture-review-2026-07.md` (on the Phase 0 record branch) merged; AND that record contains a `Disposition: P0-B3` entry stating either (a) scope is confirmed as flat-workload only, with recursive-topology concurrent-append safety deferred to recursive-orchestration completion criteria (P0-RC1 and P0-RC2 follow-on work, historically tracked as W2.7), or (b) recursive-topology concurrent append stress tests pass on `main` | ☐ pushed, unmerged; B3 scope disposition absent |
| 4 | **P0-RC1** — parent-crash child-run recovery exists | a named test on `main` demonstrates recovery of child runs after orchestrator crash | ☐ open |
| 5 | **P0-RC2** — orphaned NODE_STARTED recovery exists | a named test on `main` demonstrates recovery/termination of a node with `NODE_STARTED` and no terminal event | ☐ open |
| 6 | **Closure act** — the freeze is on `main` | the architecture-freeze branch merged (per the freeze itself, this merge *is* the signal that Phases 1–4 open) | ☐ pushed, unmerged |

Criterion 6 may only become true after criteria 1–5 are true. This ADR
merging to `main` is a prerequisite for the checklist to be authoritative
but is deliberately not itself a Phase 0 criterion — authority documents
should not gate the thing they measure.

### Rationale

The freeze document already said "Phase 0 closes when B2, R1, R2 are
COMPLETE" but left "COMPLETE" undefined — C-05 is the observation that no
agent could check it. The table above keeps the freeze's item list exactly
(B2, RC1, RC2 as the open trio; B1, B3, R5 as the originally-listed trio) and adds
only the checkable form: verified items become "evidence record merged,"
and open items become "named artifact on main." Nothing was added to or
removed from the freeze's closure set; two mechanical criteria (1 and 3)
make the already-verified items visible from `main` rather than from
session memory.

B3 is verified for flat-workload concurrency (F5/F6 evidence) but the
July 2026 audit (§10) records a STATUS CONFLICT for recursive scope: the
F5 report treats flat-workload stress as sufficient, while
`agent-infrastructure-evolution.md` expects recursive-topology coverage
as well. Criterion 3's binary check therefore requires a
`Disposition: P0-B3` entry in the evidence record naming the scope
resolution — either a formal narrowing (recursive scope deferred to
recursive-orchestration completion criteria governed by P0-RC1 and P0-RC2)
or passing recursive stress tests — rather than treating the record merge
alone as resolution. This makes B3 checkable rather than assumed closed.

**Criterion-3 sequencing:** criterion 3 requires the Phase 0 evidence
record to be on `main`, but that record's own stated rule
(`docs/verification/architecture-review-2026-07.md` intro) is that it
merges only after Phase 0 closure is fully verified (B2, RC1, RC2 —
criteria 2, 4, and 5 of this table). The ordering that resolves this:
satisfy criteria 2, 4, and 5 first; then the evidence record merges
(carrying the `Disposition: P0-B3` entry), satisfying criterion 3; then
criterion 6 completes closure. Adding a `Disposition: P0-B3` entry to the
evidence record is an append-only clarification — it names a scope boundary
that was previously implicit in the record's already-completed B3 analysis
— and does not constitute retroactive alteration of prior evidence verdicts
under §7(b)'s "no retroactive edit" rule.

The B2 disposition rule (fix **or** recorded deferral with owner and
revisit trigger) mirrors how the freeze already treats B2: it gates
invariant 6 and task P1-1.1c specifically, not all of Phase 1 — so an
explicit, owned deferral is an honest closure state, whereas silence is
not. The same logic intentionally does *not* apply to RC1/RC2: the freeze
names them as recovery behaviors the runtime must have, and a deferral of
crash recovery is just a crash.

### Consequences

- "Is Phase 0 closed?" now has a six-line binary answer; C-05 is closed.
- No document may claim Phase 0 closure while any box is unchecked; claiming
  it is a process violation under the freeze's amendment rule.
- The three unmet criteria have owners of record: P0-B2 dispositions
  (architecture lead decision on the four issues), P0-RC1/RC2
  (runtime work for recursive-orchestration recovery; historically
  tracked as W2.7 — gated, not renamed).
- Merging this ADR does not close Phase 0; it only makes closure checkable.

---

## §5 — Fast-forward gate for the architecture-enforcement branch (protects against C-02)

### Decision

The branch must **not** fast-forward to `main` until all five conditions
hold: **(1) C-02 is resolved on the branch** — invariant 6's claim and
behavior are made identical by an appended commit, either (a) narrowing the
claim: `INVARIANT_NAMES[6]` and the checker's documentation state that it
binds *executor labels* (`model` + `harness` strings on `NODE_STARTED`
events) across retries, with the true executor-identity binding (resolved
executor type/path per the B2 design) recorded as part of the P0-B2
disposition, or (b) widening the behavior: the checker consumes
executor-identity evidence fields when present, with tests — whichever the
architecture lead selects; **(2) the §3 relabel commit is appended**
(headers + freeze §6: "implementation contracts," not "runtime
enforcement"); **(3) the `policy-gate.ts` diff has its review of record** —
fresh-reviewer (P3) plus cross-model adversarial (P6) per the freeze's
review cadence for `policy-gate.ts`-touching diffs, recorded on a branch
that merges with or before this one; **(4) C-17 is remediated on the
branch** — `src/memory-extractor.ts` no longer contains literal NUL bytes
(the bytes currently cause Git to classify the file as binary, making its
diff unreviewable); the file is committed with UTF-8-safe separator
encoding, its tests remain green, and the P3/P6 review from condition (3)
covers the remediated version of the file; **(5) the fast-forward is
executed by the human architecture lead**, not by an agent — the standing
rule that an agent prepares but never performs the merge-to-main act.

### Rationale

C-02 is the sharpest finding in the audit: `invariant-checker.ts` announces
"Executor identity binds" while its invariant-6 code compares the `model`
and `harness` strings on `NODE_STARTED` events — labels reported at start
time, not the resolved executor binding that P0-B2 and the b2 design
document mean by "identity" (executor type, resolved path, snapshot-bound
configuration). Merging it as-is would put a checker on `main` that passes
while the exact bypass class B2 documents goes undetected — enforcement
code that does not enforce what it claims, which is precisely the failure
mode this gate exists to prevent. Both resolution shapes are acceptable
because both restore the one property that matters: the claim printed in
the violation message is the property actually checked.

Conditions (2) and (3) close the remaining gap between what the branch says
and what it is: the relabel makes the branch honest at the documentation
level, and the P3/P6 review covers the only file on the branch that touches
a live code path (`evaluatePolicy` / `evaluatePolicyWithConfig` gained an
optional parameter and a stage-4 block). Condition (4) is required because
a P3/P6 review premised on reading a source diff cannot be meaningful when
Git classifies the file as binary — reviewing a binary blob is not a code
review. Phase 0 closure is deliberately **not** a condition: relabeled
contracts are inert by construction (§3), and holding correct, reviewed,
additive code hostage to unrelated runtime recovery work (P0-RC1/RC2) adds
delay without protection. All conditions are additive commits or records —
the branch remains fast-forwardable throughout, consistent with the
no-rewrite rule for pushed history.

### Consequences

- The exact landing command remains
  `git push origin <architecture-enforcement-branch>:main`, executed
  by the architecture lead only after conditions 1–4 are visibly satisfied
  on the branch.
- Until then, no document may describe the seven invariants as "enforced";
  the §3 vocabulary ("implementation contracts") applies.
- The C-02 resolution choice (narrow claim vs widen behavior) is a P0-B2
  disposition input: option (a) shifts executor-identity binding wholly
  into the B2 fix; option (b) makes the checker part of the B2 fix.
- Appended commits must keep all 194 contract tests green and add tests for
  whichever C-02 resolution is chosen.
- Invariant 6's row in the freeze §3 table ("B2 remediation … prerequisite")
  already anticipated this coupling; this section makes it a merge gate.

---

## §6 — W2.6 merge gate (the learned-routing feature branch)

### Decision

The W2.6 learned-routing feature branch (implemented, unmerged; historical W2.x
label retained per §1) may merge to `main` only when all of the following
hold: **(1) Phase 0 is closed** per §4 — no behavior-bearing feature branch
merges while the architecture's own gates are open; **(2) the canonical
suggestion funnel exists** — the freeze's invariant 4 names learned routing
as one of the three suggestion sources that flow "into evaluatePolicy; no
bypass path." That funnel machinery (the `suggestions?` parameter to
`evaluatePolicyWithConfig`, tighten-only application rules, and
`POLICY_SUGGESTION_EVALUATED` verdict events) is task P3-3.1d of
`phase-3-memory-system.md` §4, not P1-1.1b (which builds the distinct
stage-4 skill-policy intersection via the `skillPolicies` parameter).
W2.6 may not merge through its current bespoke `modelStrategy === "learned"`
seam, which predates the canonical funnel. Either W2.6 waits for P3-3.1d
to land on `main`, or W2.6 itself carries fully P3-3.1d-conformant funnel
machinery — in which case that amendment is classified as Phase 3 work and
triggers the Phase 3 review cadence; **(3) an integration test on the branch
proves funnel discipline** — learned-routing output enters execution only as
gate-evaluated suggestions (accepted/clamped/rejected with
`POLICY_SUGGESTION_EVALUATED` verdict events), never as direct executor or
model selection; **(4) a cross-model adversarial review (P6) of the full
W2.6 diff is recorded** — and because the audit found the automated judge
path returning 401/403, this condition is satisfiable only after either
the judge credential path is restored or a human-driven second-model review
is performed and recorded in the PR. A restored credential path is
demonstrated when all of the following tests pass in their expected
environment: `src/bin-decompose.test.ts > aegis CLI: decompose > 1. decomposes from --goal and prints the summary table`
and `src/bin-decompose.test.ts > aegis CLI: decompose > 2. decomposes from --from-spec using the confirmed spec's refinedGoal`
(require configured key + available `claude` CLI, expected to pass);
`src/bin-dashboard-security.test.ts > aegis-dashboard security (H3-5 / H3-6 / H3-7) > H3-5-1: Missing provider credentials eventually marks the run failed with a reason`
(requires configured key, expected to pass);
`src/decomposer.test.ts > decomposeTask > throws if ANTHROPIC_API_KEY is not set`
(expected to pass in a key-absent environment only, expected to fail when a
key is present — its failure in credential-present environments is correct
behavior, not a restoration target);
`src/claude-api-executor.test.ts > makeClaudeApiExecutor > throws when no API key is provided (neither option nor env var)`
(expected to pass in a key-absent environment; verifies fallback behavior);
`src/execute-node.test.ts > executeNode — executor availability preflight > fails fast with an actionable error when the claude CLI is unavailable`
and `src/execute-node.test.ts > executeNode — executor availability preflight > writes a NODE_FAILED event with reason executor_unavailable, not NODE_STARTED`
(require the `claude` CLI to be absent; expected to pass when the CLI is
not installed); **(5) full suite green** on the merged result under the
same restored credential and available CLI, so the review infrastructure
that gated the merge remains testable after it.

### Rationale

W2.6 is exactly the kind of work the freeze was written to sequence:
learned routing is opaque by nature, and the project's own research notes
(CLAUDE.md, Sakana Fugu) commit Aegis to "never trade auditability for
convenience." The freeze operationalized that as invariant 4 — learned
routing is a *suggester*, not a decider — which means the branch cannot
demonstrate its own compliance until the canonical funnel it must flow
through exists (P3-3.1d). W2.6's current implementation enters execution
via the `modelStrategy === "learned"` branch inside `evaluateNode`, which
predates the P3-3.1d funnel machinery (`POLICY_SUGGESTION_EVALUATED` events,
tighten-only application rules, confidence floor). Merging on that
pre-funnel seam would violate invariant 4 on day one; merging dead code
awaiting the funnel is also unacceptable. The two legitimate paths are:
waiting for P3-3.1d to land first, or carrying the P3-3.1d machinery as
Phase 3 work within W2.6 itself.

Condition (4) takes the audit's 401/403 finding seriously rather than
nominally: a merge gate that names an unavailable review path without
naming its restoration is a gate that will be waived under schedule
pressure. Spelling out the exact tests and their expected behavior in both
credential-present and credential-absent environments keeps the gate
checkable without ambiguity. Note that some tests in the set are expected
to fail when credentials are present (they verify absence behavior) — the
restoration check is that each test passes in its stated environment, not
that all tests pass unconditionally.

### Consequences

- W2.6's earliest merge point is after Phase 0 closure **and** P3-3.1d
  (canonical suggestion funnel machinery), OR after W2.6 is amended to
  carry P3-3.1d-conformant funnel machinery — in which case that amendment
  is classified as Phase 3 work and carries its review cadence. W2.6 is
  now formally sequenced, not parked.
- The 401/403 judge outage is promoted from an incidental test failure to a
  named merge blocker with two explicit resolution routes.
- The branch will need a rebase or merge-forward onto post-freeze `main`;
  its W2.x name persists (§1) while its gate lives here under canonical IDs.
- Any interim demand for learned routing must be met by the transparent
  PolicyGate path (explicit model floors/hints), never by early-merging
  the learned component.
- The canonical suggestion funnel's shape is frozen by
  `phase-3-memory-system.md` §4 (task P3-3.1d). If W2.6 carries P3-3.1d
  machinery itself, that work is Phase 3, not a funnel change — the frozen
  interface must not be altered to fit W2.6's current implementation.

---

## §7 — Single authority rule

### Decision

When two Aegis documents conflict, the resolution order is: **(1)** the
highest-numbered RATIFIED ADR in `docs/adr/` that addresses the conflicted
point (ADRs supersede each other only explicitly, by number and named
section; an ADR is RATIFIED only upon reviewed merge to `main` by the human
architecture lead — branch-local status metadata has no §7(1) authority);
**(2)** the frozen phase documents
(`docs/design/ARCHITECTURE-FREEZE-2026-07.md` and the five
`phase-*.md` files), amended only through their own Supersedes-header rule;
**(3)** `docs/ARCHITECTURE.md`, canonical for describing the *current
merged system* only; **(4)** verification records under
`docs/verification/` — evidence of what was checked, never authority for
what must be built; **(5)** operational guidance (`CLAUDE.md`, `README`,
`docs/ROADMAP.md`); **(6)** code comments and commit messages, which carry
history, not authority. This ADR overrides all previous documents **except**:
(a) the design content of the five frozen phase documents, which this ADR
sequences and labels but does not re-decide; (b) the recorded evidence and
verdicts in `docs/verification/*`, which no document can retroactively
edit; and (c) the tested behavior of code merged on `main` — where a
document contradicts what merged code demonstrably does, the code is the
fact and the document is the defect, and the correction flows through this
order rather than through silent edits.

### Rationale

Every conflict the audit catalogued became expensive for the same reason:
resolution required reading both documents and guessing which was newer,
truer, or more intended. An ordered authority list converts that judgment
into a lookup. ADRs sit on top because they are the only document class
whose lifecycle *is* conflict resolution; the frozen phase docs sit second
because their content is design the ADR process deliberately does not
re-litigate; descriptive and evidentiary documents follow because they
report reality rather than decide it.

The exceptions are the boundary between deciding and describing. An ADR
that could overwrite verification verdicts or re-decide frozen design by
implication would be a superseding mechanism with no audit trail — exactly
the "silent drift" the freeze's amendment rule prohibits. And code-on-main
as ground truth for *current behavior* is invariant 1's spirit applied to
documentation: the log of what is, not the plan of what ought to be, wins
questions of fact.

### Consequences

- Conflict resolution is now a lookup, not an interpretation; agents cite
  the rule as "per ADR-001 §7."
- Future ADRs (`ADR-002`, …) must name the ADR sections they supersede;
  unnamed overlap is resolved in favor of the older ADR.
- A document lower in the order that contradicts a higher one is a defect
  to be fixed at the lower level, and the fix is a normal reviewed change.
- No new top-level authority documents may be created outside `docs/adr/`;
  a "canonical" claim anywhere else is void under this rule.
- This section is the last word: if this ADR itself is found internally
  inconsistent, the specific section wins over this general one, and the
  inconsistency is fixed by ADR-002, not by editing this file.

---

## Appendix A — Current state snapshot (non-normative, dated 2026-07-12)

For the reader's orientation only; §4 is the checkable truth.

- `main` tip: the serve request timeout fix.
- Unmerged branches of record: the W2.7 schema-and-bridge feature branch
  (one private pull request, P0-B1 payload), the Phase 0 record branch,
  the B2 executor-hardening design branch, the architecture-freeze branch,
  the architecture-enforcement branch (§5 gate),
  the W2.6 learned-routing feature branch (§6 gate),
  an agent-infrastructure evolution survey branch (push-not-merge).
- **Test baseline at the architecture-enforcement branch tip,
  independently verified with `--exclude '.claude/**'`:** 1990 tests total,
  1982 passing, 8 failing. The 8 failures are environment-dependent and fall
  into two categories: (a) **credential-absent failures** — tests that require
  `ANTHROPIC_API_KEY` to be unset or the `claude` CLI to be absent, which
  pass in those environments and fail when credentials/CLI are present:
  `src/decomposer.test.ts > decomposeTask > throws if ANTHROPIC_API_KEY is not set`,
  `src/claude-api-executor.test.ts > makeClaudeApiExecutor > throws when no API key is provided (neither option nor env var)`,
  `src/execute-node.test.ts > executeNode — executor availability preflight > fails fast with an actionable error when the claude CLI is unavailable`,
  `src/execute-node.test.ts > executeNode — executor availability preflight > writes a NODE_FAILED event with reason executor_unavailable, not NODE_STARTED`;
  (b) **credential-present requirements** — tests that require a configured
  key and available CLI:
  `src/bin-decompose.test.ts > aegis CLI: decompose > 1. decomposes from --goal and prints the summary table`,
  `src/bin-decompose.test.ts > aegis CLI: decompose > 2. decomposes from --from-spec using the confirmed spec's refinedGoal`,
  `src/bin-dashboard-security.test.ts > aegis-dashboard security (H3-5 / H3-6 / H3-7) > H3-5-1: Missing provider credentials eventually marks the run failed with a reason`,
  `src/bin-dashboard-idle-shutdown.test.ts > aegis-dashboard idle-shutdown timer (F2) > canvas WITHOUT --no-open: original idle-shutdown behavior is preserved (shuts down after grace with zero clients)`.
  These failure counts are not a canonical baseline — establishing a
  canonical baseline requires both a credential-present and a
  credential-absent run in identical environments.
- **Evidence record:** the July 2026 roadmap & execution-readiness audit
  (`docs/verification/full-roadmap-and-execution-readiness-audit-2026-07.md`)
  is the normative source for all C-xx finding numbers
  cited throughout this ADR. Findings not named in this ADR remain open items
  of that audit.

## Appendix B — Vocabulary fixed by this ADR

| Term | Fixed meaning |
|------|---------------|
| implementation contract | A frozen specification-as-code with proof-obligation tests and no production call sites yet (§3) |
| enforcement | A checkpoint exercised by production code paths under integration test — may not be claimed otherwise (§3) |
| evidence memory | The L0–L3 hierarchy exclusively (§2) |
| preference memory | The v4.8 project/personal store exclusively (§2) |
| ProjectMemory | The preference-memory project record in `src/memory-types.ts`; distinct from `L2ProjectMemory` in `src/memory-layers.ts` (§2) |
| L2ProjectMemory | The evidence-memory L2 aggregate record in `src/memory-layers.ts` (§2) |
| recovery condition (RC) | A Phase 0 runtime-recovery requirement (P0-RC1, P0-RC2) (§1, §4) |
| historical label | `W2.x` / `vX.Y` identifiers — readable, never gate-bearing (§1) |
| closure act | The merge of the architecture-freeze branch to `main` (§4 criterion 6) |
