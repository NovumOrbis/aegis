> **Historical record — partly implemented.**
> Written 2026-07-19–2026-07-31 (Revisions 1–6) during private development of Aegis (Phase 0, package S1 "local-filesystem hardening", authored on the private main line well before the 4.0.0-preview.1 snapshot). Reproduced from the development history as it stood in the v4.0.0-preview.1 source snapshot; the text below the line is the original, with only the edits listed here.
> It records what was decided at the time. It is not a description of the current code, not a roadmap, not a security assessment, and not a claim that the current snapshot was verified against it. Aegis is an experimental reference implementation whose active development has stopped.
>
> **Differences from the current tree** (checked against the source on 2026-11-11, by reading code, not by running it):
> - Ratification and approval: the status line ("RATIFIED-ON-MERGE"), the effective-status rule below and §13–§17 describe the review-and-ratification procedure the project used at the time: reviews in fresh, separate contexts (AI-assisted), then a ratification by the project's architecture lead of one exact SHA-256 of the file. According to the private records, Revision 6 landed on the private `main` on 2026-08-01. That procedure was internal to a single-developer project; no outside party reviewed, approved or certified this record. Because the publication edits listed below changed the file's bytes, the hash-bound ratification the text describes cannot apply to this copy, and this repository records no ratification of it. Read it as a sanitised historical architecture record, not as an approved or certified security standard.
> - The controls exist as code but several are not on the default run path. `createWorktree` and the stepwise `protectedCleanup` (B2-002/003/007, C15) are reached only through `aegis workspace create|clean` (`bin/aegis.js`, `src/worktree-manager.ts`, `src/protected-cleanup.ts`); `aegis run` edits the bound target in place with no isolated workspace (`README.md`, `KNOWN_LIMITATIONS.md`). `deliver()` in `src/delivery-adapters.ts` and `src/serve-handler.ts` (B2-002, B2-006) are kept for study and are not reachable from the CLI or dashboard (`README.md`, `KNOWN_LIMITATIONS.md`).
> - The checkable building blocks named in the text are present: `IdentitySnapshot` and anchor-chain inspection (`src/output-paths.ts`), the eight-row §7 capability probe and `aegis capability-record` (`src/platform-capabilities.ts`, `bin/aegis.js`), O_EXCL/atomic same-directory writes (`src/atomic-file.ts`), the audit-domain and leaf checks in audit repair (`src/audit-repair.ts`, `src/audit-authority.ts`), and evidence-bound deliverable resolution (`src/deliverable-authority.ts`). Whether every C1–C20 control and every T1–T17 test obligation is met was not checked.
> - C16 and T12 make output authority "audit-backed". The current documents state that the HMAC audit chain does not detect removal of its newest entries or of the whole file, and that by default the key file sits next to the log (`KNOWN_LIMITATIONS.md` item 4, `SECURITY.md`). The ADR does not say otherwise, but "audit-backed" is weaker than a reader may assume.
> - The runtime fact "Node v22.22.0, darwin-arm64" is the authoring platform; `package.json` declares Node >=20 and the current documents say platforms other than macOS were not validated.
> - Locks (C12) are cooperative as the ADR says; the current documents add that a lock left by a crash can need manual removal (`KNOWN_LIMITATIONS.md`), and the executor-identity check has its own disclosed residual race (`docs/known-limitations.md`, `src/executor-identity.ts`).
> - Documents cited as authority (ADR-001 §7, `CLAUDE.md`, `docs/ROADMAP.md`, `docs/verification/`, the frozen phase documents) and the rejected S1 tip, Review A/B and finding ids B2-001..007 are private records; `CLAUDE.md`, `docs/ROADMAP.md` and `docs/verification/` are not in this repository.
>
> **Decision status today:** The threat boundary (cooperative same-user model, a single excluded race window, fail-closed on detectable contradictions, no overclaiming) is consistent with `SECURITY.md` and `docs/known-limitations.md` and still describes the intended posture. The implementation work it authorised is partly present in the source (see above); the escalation triggers in §10 are not met by any current feature but would apply to any multi-user or service use, which is out of scope.
>
> **Edits made for publication:** when the public snapshot was prepared, private commit and blob identifiers, the SHA-256 digests of earlier revisions of this file and the name of a private worktree branch were removed or replaced with short descriptions (header, §1.1, §13, §14, §16 and the §18 revision table). The text therefore no longer matches any digest named in the private ratification records, and the effective-status rule below cannot be checked from this copy. No technical content changed; apart from these edits the text below the line is the original.
>
> References in the text to documents, pull requests, branches or review rounds that are not in this repository point at private development records.

---

# ADR-004 — S1 Cooperative Same-User Filesystem Threat Boundary for Phase 0

**Status:** RATIFIED-ON-MERGE — NOT IMPLEMENTATION AUTHORIZATION
**Revision:** 6 (see §18 Revision history)
**Date:** 2026-07-31
**Author:** Architecture decision candidate prepared for the human
architecture lead.
**Authoring baseline:** canonical `main` at one exact commit
(the "later baseline" of §18). (Revisions 1–4 were authored on
the then-current canonical `main`, the "first baseline" of §18;
see §18. Rebasing the authoring baseline changed no normative content.)
**Subject revision under review:** the rejected S1 exact tip
(one exact commit; Fresh Independent Review B
verdict: CHANGES_REQUIRED; findings B2-001 through B2-007).

**Effective-status rule:** The `RATIFIED-ON-MERGE` label above is a
conditional rule, not a claim of current state. It resolves as follows, and
the resolution depends only on where these exact bytes reside:

- **While branch-local** — on any branch, worktree, fork, or working copy
  other than canonical `main` — this file is a **candidate**. It has no
  ADR-001 §7(1) authority, states no effective decision, and authorizes
  nothing.
- **Once, and only once,** the human architecture lead has (a) explicitly
  ratified one exact SHA-256-identified revision of this file and (b)
  personally performed the reviewed docs-only merge of *those same bytes* to
  canonical `main`, the merged revision is **RATIFIED** and carries ADR-001
  §7(1) authority from that merge forward.

Neither authorship, review, push, agent assertion, nor this status label
ratifies it. Ratification binds the exact SHA-256: any byte change — including
a change to this rule — voids the ratification and produces a new revision
that must re-enter §14 at stage 1. Any semantic change after ratification
requires a new ADR.

This file therefore never asserts unconditionally that it is ratified, and
never asserts unconditionally that it is not. Determining which arm applies is
a mechanical check: compare the exact blob on canonical `main` against the
SHA-256 named in the human ratification record.

**Relationship to prior authority (new controlling ADR, not an amendment):**
This ADR stands as a **new controlling threat-boundary decision** for the S1
local-filesystem hardening package. It deliberately does **not** amend any
historical S1 threat statement, design document, or frozen review artifact in
place: per ADR-001 §7, recorded evidence and frozen design are amended only
through their own rules, and rewriting a historical threat statement would
destroy the audit trail showing *why* Review B rejected the S1 tip. Where
any earlier S1 document's stated or implied filesystem threat model conflicts
with this ADR, this ADR — once RATIFIED — controls, by exact cross-reference
under ADR-001 §7(1), and the earlier text remains in place as history.

**Does not amend:** ADR-001, ADR-002, or ADR-003 in any section. In
particular it does not amend the twelve ADR-003 P0-B1 successor predicates.

**Does not make true, approve, or clear:** P0-B1; P0-B2; S2; S3; RC1/RC2;
Retry; S4; S5; deployment scope; release scope; Phase 0 closure; the rejected
S1 tip; or the Fresh Independent Review B CHANGES_REQUIRED verdict.
Ratifying and merging this ADR changes **none** of those states.

---

## 1. Context

### 1.1 The mismatch this ADR resolves

Fresh Independent Review B returned **CHANGES_REQUIRED** on the S1 exact tip
with seven findings:

| Finding | Severity | Statement |
|---|---|---|
| B2-001 | HIGH | Output authority is not bound through all physical ancestors or to bridge execution identity. |
| B2-002 | HIGH | Delivery may rebind to a replacement root and pathname cleanup may affect a replacement object. |
| B2-003 | HIGH | Workspace recursive cleanup uses a mutable quarantine pathname after its last identity check. |
| B2-004 | HIGH | Spec and checkpoint mutation can overwrite foreign, malformed, or symlinked state. |
| B2-005 | HIGH | Audit repair is leaf-bound but not bound to one parent-directory generation through the transaction. |
| B2-006 | HIGH | Serve extraction infers artifact authority from conventional filenames. |
| B2-007 | MEDIUM | Workspace creation discards its initially captured root generation. |

A feasibility gate determined that the **strongest interpretation** of these
findings requires the following guarantee:

> After a directory entry has been identity-checked, remove, replace,
> publish, or roll back only that exact device/inode object even if another
> malicious process running as the same OS user replaces the pathname
> immediately before the mutation.

### 1.2 Why the strongest interpretation is infeasible at this boundary

The S1 implementation boundary is TypeScript/Node (Node v22.22.0,
darwin-arm64). The runtime exposes `O_NOFOLLOW` and `O_DIRECTORY` constants,
but does **not** provide a complete cross-platform interface for:

- retained descriptor-relative path traversal;
- `openat`/`renameat`/`unlinkat` transaction composition;
- descriptor-based recursive deletion;
- inode-conditional pathname replacement;
- guaranteed removal of an exact inode after a hostile same-user pathname
  replacement.

Every Aegis-controlled Node pathname-based mutation (`rename`, `rm`, `unlink`, `rmdir`,
`writeFile`-then-`rename`, `rmSync` recursion) re-resolves the pathname at
syscall time. Between the final available identity check (`lstat`/`fstat`/
`open(O_NOFOLLOW)`) and the pathname-based mutation there is an irreducible
check/use interval — the **residual race window** defined in §3 — that a
same-UID process can win.

A native helper addon would narrow but **not** close this window: as long as
all actors share the same effective UID and the same mutable ownership of the
Aegis roots, the hostile process can replace entries the helper itself must
resolve, and can mutate any transaction or quarantine directory regardless of
its mode bits. Closing the window requires the roots to be owned under a
stronger OS identity or namespace boundary than the adversary — an
architectural change, not a library change (see §10). This ADR does not
assume, and Phase 0 S1 must not claim, descriptor-relative syscall coverage,
transactional filesystem guarantees, inode-conditional deletion, broker
isolation, or native-helper capabilities that the current runtime does not
have.

### 1.3 What Phase 0 S1 actually is

Phase 0 S1 is a **local-first, single-user execution-hardening package**. Its
deployment model is one human operator running Aegis processes on their own
machine, under their own OS account, against roots that only that account and
cooperating Aegis processes write. It has never shipped, and this ADR does
not permit it to ship, a claim of resistance to an actively malicious
co-resident process holding the operator's own identity and exploiting the
final unobservable interval of a pathname mutation.

---

## 2. Decision

**Aegis adopts the COOPERATIVE SAME-USER FILESYSTEM THREAT BOUNDARY for
Phase 0 S1.**

Phase 0 S1 defends against every filesystem threat enumerated in §4 —
including pre-existing malicious filesystem state, symlink planting, foreign
and malformed persisted state, accidental and cooperative concurrency, and
detectable root-generation changes — using every feasible control enumerated
in §8, which are **mandatory**, validated exclusively through the detectable
properties defined in §6 against the platform capabilities declared in §7.

Phase 0 S1 does **not** claim to resist exactly one residual: a mutation
performed by an adversary satisfying the strict four-part conjunction defined
in §5, whose mutation lands inside the residual race window of a specific
pathname mutation. Nothing broader is excluded. In particular, same-user
interference in general and same-UID compromise in general are **not**
excluded: every effect of a malicious same-UID process that is observable at
a validation checkpoint (§3) — static malicious objects, detectable races,
detectable generation changes — is in scope and must fail closed.

This boundary is **not** "filesystem races are ignored." Races that are
detectable at validation checkpoints (§4, threats T8–T11) are in scope and
must fail closed. What is excluded is precisely and only the mutation that
lands in the final, unobservable check/use interval that the Node pathname
API boundary cannot close (§1.2).

The excluded residual re-enters scope automatically on any escalation
trigger in §10, at which point a separately reviewed architecture is required
before the triggering deployment mode is permitted.

---

## 3. Definitions (normative)

These terms are terms of art throughout this ADR, the engineering package,
and both fresh reviews. An S1 artifact that uses one of these terms with a
different meaning is defective.

1. **Trusted anchor.** The platform filesystem or volume root from which
   resolution of a configured S1 domain root begins. For each S1 domain
   (output, workspace, delivery, audit, persisted state) the anchor is that
   volume/filesystem root; the configured domain root is **not** itself the
   anchor, because the mutable domain root is exactly what an ancestor
   substitution could redirect. Inspection begins at the trusted anchor and
   proceeds through every relevant path component to the domain root and
   then to the operation leaf. The domain-root identity is recorded as part
   of this inspection (§6.5).
2. **Relevant path component.** Every pathname component that participates in
   resolution from the trusted anchor through the configured domain root and
   on to the operation leaf — every component whose substitution, symlink or
   reparse redirection, or identity change could redirect the operation. This
   includes both the lexical components of the configured path and the
   resolved physical ancestors reached during resolution; the mutable domain
   root alone is never a sufficient start of inspection. Relevant components
   have two distinct classes: **anchor-chain components**, from the trusted
   anchor through and including the configured domain root; and
   **domain-descendant components**, strictly below that captured domain root,
   including operation parents and leaves. Anchor-chain components establish
   chain integrity and are not required to be inside the domain root;
   domain-descendant components are subject to the containment rule in §6.4.
3. **Logical operation.** One complete S1 unit of read–validate–mutate–report
   work (one delivery publication, one audit-repair transaction, one
   workspace creation, one cleanup pass), delimited by an initial validation
   checkpoint and a completion or failure report. Identity snapshots and
   captured generations are valid only within one logical operation and are
   never carried across logical operations. A logical operation may contain a
   bounded external tool sub-operation (def. 14), whose internal mutations are
   not Aegis-controlled mutations (def. 13).
4. **Validation checkpoint.** An explicit point inside a logical operation at
   which the required detectable properties (§6) are observed or re-observed
   and compared against the operation's recorded identity snapshots. Any
   contradiction fails closed.
5. **Mutation checkpoint.** The final validation checkpoint immediately
   preceding one specific Aegis-controlled mutation syscall. Every
   Aegis-controlled mutation (def. 13) in a logical operation MUST be
   immediately preceded by its own mutation checkpoint; a validation result
   may not be reused across an intervening Aegis-controlled mutation. An
   external tool's internal mutations are governed by def. 14 and are not
   falsely represented as having Aegis mutation checkpoints.
6. **Identity snapshot.** The recorded set of detectable properties for one
   filesystem object at one validation checkpoint: at minimum object type,
   symlink/reparse status, and device/inode or the supported equivalent
   (§7); plus ownership and permission observations where available (§7).
7. **Leaf identity.** The identity snapshot of the final path component that
   a mutation will affect.
8. **Parent generation.** The identity snapshot of the containing directory
   of a leaf (device/inode or supported equivalent). A **parent-generation
   change** is any observed difference in the containing directory's
   identity between two checkpoints of the same logical operation, and
   indicates the directory itself was replaced.
9. **Lock.** A cooperative advisory exclusion mechanism (a lockfile created
   with `O_EXCL` semantics, or equivalent) honored by cooperating Aegis
   processes. Per §5 a lock is never a security boundary.
10. **Fail-closed.** On any contradiction of an identity snapshot, any
    unparseable or foreign state, or any missing required capability (§7),
    the logical operation stops before the affected Aegis-controlled mutation
    (or before any further Aegis-controlled mutation), reports the exact
    reason, and does not degrade to a weaker check, discard the contradiction,
    or report partial success as success. For a contradiction detected at the
    post-checkpoint of an external tool sub-operation (def. 14), fail-closed
    means that Aegis does not register, trust, publish, claim audit authority
    for, or otherwise act on the result and performs no subsequent
    Aegis-controlled mutation based on it; retained partial state is reported
    truthfully.
11. **Truthful rollback.** A rollback step may claim that it restored the
    original object only when the restored object's identity snapshot proves
    it is the same object, or when byte-identical content was recreated and
    the report explicitly labels it as recreated rather than original. In
    every other case the rollback outcome MUST be reported as incomplete or
    failed, together with the observed end state.
12. **Residual race window.** The interval between a mutation checkpoint and
    the moment the operating system resolves the pathname inside the
    mutation syscall. This interval is unobservable to the process. It is
    the only interval whose adversarial exploitation is excluded, and only
    under the full §5 conjunction.
13. **Aegis-controlled mutation.** A filesystem mutation issued directly by
    Aegis code at a point where Aegis can perform the required mutation
    checkpoint immediately before issuing that one mutation. The per-mutation
    checkpoint rule in def. 5 applies to every such mutation.
14. **External tool sub-operation.** A bounded subprocess invocation whose
    internal filesystem mutations Aegis cannot individually interpose or
    checkpoint. Aegis MUST apply the operation-specific pre-invocation and
    post-invocation validation boundary before trusting or acting on its
    result. The subprocess's internal mutations are not reclassified as
    Aegis-controlled mutations, and Aegis claims no per-internal-mutation
    checkpoint coverage. B2-007 defines the external Git instance of this
    boundary; this definition creates no general subprocess or plugin
    authority model.

---

## 4. In-scope threats (normative inclusion table)

S1 MUST defend against at least all of the following. Each row is a
regression-test obligation for the post-ratification engineering package
(§14 stage 7).

| # | In-scope threat | Representative defense (see §8) |
|---|---|---|
| T1 | Pre-existing leaf symlinks | No-follow open/inspect of the leaf (C2, C14) |
| T2 | Pre-existing anchor-chain symlinks, reparse components, or identity substitutions | Complete anchor-to-domain-root chain-integrity inspection (C1, C2) |
| T3 | Dangling symlinks | No-follow checks; strict parse of resolution failures (C2, C7) |
| T4 | Domain-descendant escape or external / out-of-root targets | Resolved containment below the exact captured domain root (C3) |
| T5 | Cross-execution and cross-node path substitution | Execution/node identity binding (C3, C4) |
| T6 | Foreign persisted execution or node identity | Strict identity check before update; zero overwrite authority (C7, C8) |
| T7 | Malformed persisted state | Strict parsing before update; fail closed (C7, C8) |
| T8 | Existing destination replacement detected at a mutation checkpoint | Pre-mutation identity revalidation; deterministic failure (C13) |
| T9 | Anchor, domain-root, or parent-generation changes detectable at validation checkpoints | Captured component identities and one root/parent generation per logical operation; fail-closed detection (C1, C5, C6, C13) |
| T10 | Accidental concurrency | Cooperative locks; exclusive creation; atomic publication (C9, C10, C12) |
| T11 | Cooperative concurrent Aegis processes | Cooperative per-root/per-object locks (C12) |
| T12 | Stale files and stale cache/state projections | Strict prevalidation; audit-backed authority (C7, C16) |
| T13 | Conventional filename inference without authoritative audit evidence | Prohibited outright (C16, C17, C18) |
| T14 | Silent fallback when a required primitive or observable is absent | Deterministic failure per the §7 capability matrix (C14) |
| T15 | Cleanup, rollback, and repair actions without an exact recorded ownership claim | Exact ownership records required (C15) |
| T16 | Path traversal and invalid execution identifiers | Identifier validation; resolved containment (C3, C4) |
| T17 | Static malicious objects — objects already present at operation start exhibiting contradictory detectable properties (§6), whatever their provenance | Full ancestor + leaf inspection before any trust (C1, C2, C7) |

Note on T17 versus the exclusion: S1 never determines *who created* an
object — provenance and intent are not detectable properties (§6). T17 is
defined entirely by detectable properties: any object already present when a
logical operation begins whose type, link status, containment, identity, or
parent relationship contradicts what the operation requires is detected and
refused, regardless of how it got there. Only a mutation landing inside the
residual race window under the full §5 conjunction is excluded.

---

## 5. Excluded residual (exact strict conjunction)

### 5.1 The conjunction

Exactly one residual is excluded from the Phase 0 S1 threat model: a
mutation of Aegis-relevant filesystem state performed by a process for which
**all four** of the following hold simultaneously:

1. **same_euid** — the process runs under the same effective OS user
   identity as Aegis; **and**
2. **equivalent_mutation_permission** — the process holds permission to
   mutate the specific Aegis-owned objects involved (output, workspace,
   delivery, audit, or persisted-state roots and their contents); **and**
3. **active_timing** — the process actively observes or predicts the timing
   of a specific Aegis logical operation in order to target it; **and**
4. **final_unobservable_interval_mutation** — the mutation lands inside the
   residual race window (§3 def. 12) of one specific pathname mutation,
   i.e., after that mutation's checkpoint and before the OS resolves the
   pathname inside the syscall.

If any one of the four conjuncts does not hold, the resulting threat is in
scope. This exclusion is a **per-mutation residual**, not an actor-level
waiver: the same malicious process's actions outside the residual race
window — planting objects in advance, replacing entries between checkpoints,
swapping a parent directory, corrupting persisted state — are all in scope
and MUST be detected at the next validation checkpoint and fail closed.

Mode-0700 transaction and quarantine directories receive no special
exclusion: a same-UID mutation of such a directory that occurs before a
mutation checkpoint MUST be detected by revalidation and fail closed
(C11 is hygiene, not a boundary). Only a mutation of any object — including
a quarantine — that lands inside the residual race window under the full
conjunction is excluded.

### 5.2 Boundary classification (normative)

| Category | Definition | Status |
|---|---|---|
| Static malicious objects | Objects already present at operation start with contradictory detectable properties (T17) | In scope — detect at first validation checkpoint; fail closed |
| Detectable races | Concurrent mutations whose effects are observable at a later validation or mutation checkpoint of the same logical operation | In scope — fail closed (T8) |
| Detectable generation changes | Replacement of a root or containing directory observed as a parent-generation change | In scope — fail closed (T9) |
| Cooperative same-user processes | Aegis or third-party processes that honor locks and the S1 protocol | In scope — correctness coordinated via C9, C10, C12 |
| Malicious same-UID processes acting outside the residual race window | Any effect of conjuncts 1–3 without conjunct 4 | In scope — detect at the next checkpoint; fail closed |
| The final unobservable interval | The full §5.1 conjunction | Excluded residual — documented, never claimed defended |

### 5.3 Normative statements

The following facts are stated explicitly and normatively, and no S1
documentation, code comment, or marketing claim may contradict them:

1. **Mode 0700 is not isolation from the same UID.** Permission bits
   restrict other users; a same-UID process passes every permission check
   the Aegis process passes.
2. **Cooperative locks are not a security boundary against this actor.**
   Advisory/cooperative locking constrains processes that choose to honor
   it; a malicious process simply does not participate.
3. **Repeated `lstat`/`fstat` checks detect some generation changes but do
   not close the residual race window.** Re-checking shrinks the window; it
   cannot eliminate the interval between the mutation checkpoint and the
   pathname-resolving syscall.
4. **Node pathname APIs cannot truthfully claim exact-inode mutation
   protection against this adversary.** Any S1 claim of exact-inode
   remove/replace/publish/rollback under hostile same-UID pathname
   replacement inside the residual race window would be false at the
   current implementation boundary and is prohibited.

---

## 6. Detectable-property validation predicate (normative)

S1 validation decides trust exclusively from **detectable properties** —
facts the runtime can actually observe. S1 MUST NOT require, and no S1
control may be specified in terms of, attacker provenance, authorship, or
intent: "who created this object" and "why" are not observable at this
boundary and any requirement phrased that way is unimplementable.

At each validation checkpoint the following properties are observed, as
applicable to the object and per the §7 capability matrix:

1. **Object type** — regular file, directory, symlink, or other.
2. **Symlink/reparse status** — whether the component is a symbolic link or
   platform reparse/redirection point, checked without following it. An
   unexpected symlink or reparse point at any relevant path component
   (§3 def. 2) is a contradiction; the operation never follows an
   unapproved symlink/reparse component.
3. **Anchor-to-domain-root chain integrity** — every anchor-chain component
   (§3 def. 2) from the trusted anchor (the volume/filesystem root, §3 def. 1)
   through and including the configured domain root is inspected, both as a
   lexical component and as a resolved physical component reached during
   resolution. Validation captures and compares each observable component
   identity, verifies each expected parent-child relationship, rejects every
   unexpected symlink/reparse component, substitution, or identity
   contradiction, and fails closed when any required component identity or
   link-status observation is unavailable. These components are ancestors of
   the configured domain root and are therefore **not** required to be inside
   that domain root. The mutable domain root alone is never a sufficient start
   of inspection.
4. **Domain-root descendant containment** — every domain-descendant component
   (§3 def. 2), including operation parents and leaves, has a fully resolved
   physical location inside the exact domain root captured under item 5,
   remains connected to it through the validated expected parent-child chain,
   and retains execution and node identity bindings where applicable. Any
   escape, substituted intermediate, changed relationship, or identity
   contradiction fails closed. This containment requirement applies to the
   domain root's descendants, not to the anchor-chain ancestors above it.
5. **Domain-root identity** — the configured domain root's identity snapshot
   is recorded at the start of the logical operation (§3 def. 1) and
   revalidated at each checkpoint; an ancestor substitution or identity
   contradiction between the anchor and the domain root fails closed.
6. **Leaf identity** — the leaf's identity snapshot matches the one recorded
   for this logical operation.
7. **Containing-directory identity or generation** — the parent's identity
   snapshot matches; any parent-generation change is a contradiction.
8. **Device/inode or supported equivalent** — the platform object-identity
   observable declared in §7.
9. **Expected parent/leaf relationship** — the leaf is reachable as a direct
   entry of the recorded parent, not via any substituted intermediate.
10. **Ownership/permission observations, where available** — `st_uid` /
    `st_gid` / `st_mode` (or the platform equivalent declared in §7) compared
    against expected values.

For an external tool sub-operation (§3 def. 14), the operation-specific
pre-invocation checkpoint establishes all required properties above before
the subprocess begins. The post-invocation checkpoint re-observes and compares
those properties before Aegis registers, trusts, publishes, claims audit
authority for, cleans up, or performs a further Aegis-controlled mutation
based on the result. Internal subprocess mutations receive no invented Aegis
checkpoint coverage; B2-007 specifies the complete external Git boundary.

**Fail-closed rule:** any contradiction between an observed property and the
recorded identity snapshot, any unexpected symlink/reparse component, any
ancestor substitution, and any absence of a capability that a required
observation depends on — including inability to observe a required ancestor
identity or link status (§7) — fails the logical operation closed (§3
def. 10). There is no property whose absence silently narrows validation.
Static ancestor inspection reduces the surface an adversary can exploit but
does **not** close the final unobservable interval of the §5.1 conjunction;
no S1 artifact may claim otherwise.

---

## 7. Platform capability matrix (normative)

The words "where supported" and "where available" in this ADR are defined
**only** by this matrix. For every primitive or observable, the engineering
package MUST implement exactly the supported and unsupported behaviors below
and produce the listed evidence. **No silent degradation:** a missing
capability never weakens a checkpoint silently — either the checkpoint's
required observations are met with supported observables, or the operation
fails closed naming the missing capability.

| Primitive / observable | Supported behavior | Unsupported behavior | Fail-closed requirement | Evidence required |
|---|---|---|---|---|
| `lstat`/`fstat` device+inode (`fs.lstat`/`fs.fstat`, `bigint: true`) | Identity snapshots record `dev`+`ino`; comparisons use them | Filesystem reports absent/unstable `ino` | Refuse identity-dependent operations on that filesystem; never degrade to name-only identity | Capability probe recorded per root; C19 regression test |
| `O_NOFOLLOW` open | Leaf opened/inspected without following links | Constant or semantics unavailable | Deterministic failure of the operation (C14); no plain-open fallback | Platform capability record (C20); C19 test |
| `O_DIRECTORY` open | Directory-type enforced at open time | Unavailable | Directory type MUST still be proven via `lstat` type check at the same checkpoint; if neither observable, fail closed | Capability record; C19 test |
| `O_EXCL` exclusive creation | New persisted state created exclusively (C9) | Unavailable | Refuse creation; no create-then-check fallback | Capability record; C19 test |
| Symlink/reparse detection (`lstat` type; platform reparse attribute) | Link status observed without following | Not observable | Fail closed for any checkpoint requiring link status | Capability record; C19 test |
| Atomic same-directory rename | Publication via same-directory rename (C10) | Atomicity not provided (e.g., cross-device, platform semantics) | Refuse publication; never silent copy-then-delete substitution | Capability record; C19 test |
| Cooperative lockfile (`O_EXCL` create) | Locks honored between Aegis processes (C12) | Unavailable | Refuse operations whose correctness spec requires the lock | Capability record; C19 test |
| Ownership/permission observation (`st_uid`/`st_gid`/`st_mode` or platform equivalent) | Observed and compared at checkpoints | Not meaningful on platform (e.g., non-POSIX ACL model) | Mark unavailable in the capability record; checkpoints that *require* ownership evidence fail closed; remaining required properties still enforced | Capability record; C19 test |

This matrix intentionally lists only observables the current
TypeScript/Node runtime actually provides. It does not assume
descriptor-relative traversal (`openat` composition), transactional
filesystem guarantees, inode-conditional deletion, broker isolation, or
native-helper capabilities (§1.2); any future capability additions require a
new or amended ADR.

---

## 8. Mandatory Phase-0 controls (normative)

All twenty controls below are **mandatory** for the S1 correction package,
even though none of them protects against the excluded §5 residual. Their
purpose is to make every §4 threat fail closed and every detectable
inconsistency deterministic. Omitting any control is a Review A/B blocking
defect.

| # | Control |
|---|---|
| C1 | Complete anchor-to-domain-root chain-integrity inspection from the trusted anchor (the volume/filesystem root) through and including the configured domain root: inspect every lexical and resolved physical component, capture and compare observable identities, verify expected parent-child relationships, and record domain-root identity (§3 defs. 1–2, §6.3, §6.5). Anchor-chain ancestors above the domain root are not subject to descendant containment. |
| C2 | No-follow checks for every anchor-chain and domain-descendant component; reject any unexpected symlink/reparse component and fail closed when required link status is unavailable. |
| C3 | Resolved physical containment of every domain-descendant component, including operation parents and leaves, inside the exact captured domain root; preserve the validated parent-child chain plus execution-directory and node identity bindings where applicable. |
| C4 | Bridge execution ID and output-directory identity binding. |
| C5 | One captured root/parent generation per logical operation. |
| C6 | No recapture of a replacement root as fresh authority mid-operation. |
| C7 | Strict existing-state parsing before update. |
| C8 | Foreign/malformed state grants zero overwrite authority. |
| C9 | Exclusive creation (`O_EXCL` semantics per §7) for new persisted state. |
| C10 | Atomic same-directory publication per the §7 matrix row; refusal otherwise. |
| C11 | Private mode-0700 transaction and quarantine directories (hygiene only, per §5.1). |
| C12 | Cooperative per-root or per-object locks (§3 def. 9). |
| C13 | Deterministic fail-closed identity and generation revalidation at every Aegis-controlled mutation checkpoint (§3 defs. 5 and 13). |
| C14 | Deterministic failure when a §7-required primitive or observable is unavailable — never silent fallback. |
| C15 | Exact ownership records for every cleanup and rollback action, naming the recorded identities the action is entitled to touch. |
| C16 | Audit-backed output authority. |
| C17 | No conventional filename inference. |
| C18 | No state-only `NODE_COMPLETED` event may become artifact evidence. |
| C19 | Full fault-injection and boundary regression tests covering §4 T1–T17, every C1–C18 failure path, every §7 unsupported-behavior path, and the external Git pre-invocation/post-invocation boundary including contradictory postconditions and retained partial state. |
| C20 | Explicit platform capability documentation instantiating the §7 matrix per supported platform. |

Controls C11 and C12 are hygiene and cooperative-correctness measures under
this ADR; per §5 they are explicitly **not** security boundaries against the
excluded residual, and implementation comments and docs must not describe
them as such.

External tool sub-operations are governed by §3 def. 14 and their explicit
operation-specific boundary. For external Git, B2-007 requires complete
pre-invocation and post-invocation validation. Git's internal mutations are
not Aegis-controlled mutations, command success is not filesystem authority,
and no internal per-mutation checkpoint coverage is claimed.

---

## 9. Finding disposition — B2-001 through B2-007

No finding is "resolved" by this ADR. Each finding is **split** into
(A) feasible mandatory corrections, which the post-ratification engineering
package MUST implement and fresh Reviews A and B MUST re-verify, and
(B) a residual component excluded by the §5 conjunction, which re-enters
scope only via §10. Review B's original verdict stands until fresh reviews
of a corrected tip say otherwise.

### B2-001 — Output authority not bound through ancestors / bridge identity (HIGH)

- **A. Feasible mandatory corrections:** complete anchor-to-domain-root chain
  integrity (C1, C2), including every lexical and resolved physical component,
  captured and compared component identities, expected parent-child
  relationships, and fail-closed rejection of symlink/reparse, substitution,
  identity contradiction, or unavailable required observations. The anchor
  and ancestors above the domain root are not required to be contained inside
  their descendant. Separately, every domain-descendant component through the
  output leaf must remain physically contained inside the exact captured
  domain root with its validated chain and execution/node binding intact (C3);
  bridge execution/output identity equality (C4) and generation checks
  (C5, C13) also apply.
- **B. Residual excluded component:** entry replacement landing inside the
  residual race window under the full §5.1 conjunction.

### B2-002 — Delivery rebinding to replacement root; cleanup of replacement object (HIGH)

- **A. Feasible mandatory corrections:** one captured delivery-root
  generation for the whole delivery (C5); no per-file recapture (C6);
  private transaction state (C11); cooperative lock (C12); revalidation at
  every mutation checkpoint (C13); rollback ownership checks (C15) with
  truthful rollback reporting (§3 def. 11).
- **B. Residual excluded component:** entry replacement landing inside the
  residual race window under the full §5.1 conjunction.

### B2-003 — Quarantine pathname mutable after last identity check (HIGH)

An opaque recursive deletion (`fs.rmSync(path, { recursive: true })`,
recursive `rm`, or any equivalent that resolves and removes an entire
subtree behind a single pathname call) is **unsupported for protected S1
cleanup**: it cannot satisfy the §3 def. 5 requirement that every individual
mutation be immediately preceded by its own mutation checkpoint, because the
per-entry unlink/rmdir steps happen inside one call with no interposed
revalidation. This ADR requires **exactly one** of the two behaviors below.

- **A. Feasible mandatory corrections — choose one:**

  **A(i). Stepwise protected cleanup.** Perform an explicit post-order
  traversal of the quarantine/workspace subtree; for each entry, record its
  leaf identity (§3 def. 7) and its containing-directory identity
  (§3 def. 8); revalidate both at a mutation checkpoint (C13) immediately
  before the single `unlink` or `rmdir` for that one entry; perform only
  that one mutation; revalidate again before the next entry's mutation; on
  any contradiction, unexpected symlink/reparse component, or
  parent-generation change, preserve the unexpected object and fail closed
  rather than deleting it. Private quarantine (C11), recorded ownership
  (C15), and cooperative lock (C12) apply throughout.

  **A(ii). Retain safely.** When stepwise protected cleanup is unavailable
  or any required observable is missing (§7), perform **no** automatic
  recursive cleanup: retain the quarantine/workspace state intact and report
  the exact retained state truthfully (C15). No successful-cleanup claim is
  permitted in this case.

- **B. Residual excluded component:** even under A(i), a replacement of an
  individual entry landing inside the residual race window of that entry's
  own `unlink`/`rmdir` (between its mutation checkpoint and the syscall's
  pathname resolution) under the full §5.1 conjunction. The residual is
  per-entry and per-mutation; it is not a license to delete the subtree
  opaquely.

### B2-004 — Spec/checkpoint mutation can overwrite foreign, malformed, or symlinked state (HIGH)

- **A. Feasible mandatory corrections:** strict parse (C7); identity check
  (C8); no-follow (C2, C14); exclusive create (C9); centralized atomic
  update (C10).
- **B. Residual excluded component:** destination entry replacement landing
  inside the residual race window under the full §5.1 conjunction.

### B2-005 — Audit repair leaf-bound but not parent-generation-bound (HIGH)

- **A. Feasible mandatory corrections:**
  1. **Exact leaf identity, not names:** randomized or private temp/backup
     names are hygiene only and are explicitly **insufficient** as identity.
     The transaction MUST capture the exact leaf identity (§3 def. 7) of the
     target audit-log file and of every temp/backup object the transaction
     itself creates.
  2. **Parent binding:** capture the containing-directory identity
     (parent generation, §3 def. 8) at transaction start and hold that one
     captured generation across the entire transaction (C5).
  3. **Revalidation before every mutation:** at each mutation checkpoint,
     revalidate both the affected leaf identity and the parent generation
     (C13); no validation result survives an intervening mutation.
  4. **Fail closed on parent-generation change:** any observed
     parent-generation change aborts the transaction before further
     mutation; no re-capture of the replacement parent (C6).
  5. **No silent no-follow fallback** (C14) and strict prevalidation (C7).
  6. **Truthful rollback only:** rollback MUST NOT claim it restored the
     original audit log unless the restored object's identity snapshot
     proves it (§3 def. 11); content recreated from a backup is reported as
     recreated, never as original.
  7. **Truthful failure reporting:** if rollback cannot complete, the
     transaction reports rollback failure and the observed end state
     exactly (C15); it never reports success or partial success as
     completion.
- **B. Residual excluded component:** parent or entry replacement landing
  inside the residual race window of one specific mutation under the full
  §5.1 conjunction.

### B2-006 — Serve extraction infers artifact authority from conventional filenames (HIGH)

- **A. Fully mandatory — no residual component.** Remove filename inference
  entirely and require matching authoritative audit output evidence
  (C16, C17, C18). This finding has no hostile-same-UID excuse: it is a
  pure authority-inference defect and must be corrected in full.
- **B. Residual excluded component:** none.

### B2-007 — Workspace creation discards initially captured root generation (MEDIUM)

External Git populates the workspace tree, and Aegis cannot mechanically
observe **which** descendant objects Git created versus any that a
concurrent process placed — per-descendant creation provenance is not an
observable property (§6). The correction therefore binds only the one object
Aegis exclusively creates — the workspace root — and never claims
per-descendant identity, provenance, ownership, or checkpoint coverage. Git
workspace population is the bounded external tool sub-operation defined in
§3 def. 14; it does not create a general subprocess or plugin authority model.

- **A. Feasible mandatory corrections:**
  1. **Aegis exclusively creates the empty root:** Aegis creates the empty
     workspace root itself (C9), before invoking Git, and captures the exact
     workspace-root identity snapshot, its parent generation (§3 defs. 7–8),
     and the bridge execution identity (C4). That exact root identity is the
     expected root retained across the Git sub-operation, registration, and
     audit boundary (C5, C6). Applicable cooperative locks (C12) are acquired.
  2. **Pre-invocation checkpoint:** before Git starts, Aegis validates the full
     anchor-to-domain-root chain (C1, C2), domain-descendant containment
     through the workspace root (C3), the exact workspace-root identity and
     parent generation, and the bridge execution binding. It records the
     intended external Git operation and expected root. If the operation
     terminates before Git starts, an exact still-empty Aegis-created root may
     be removed only after identity and parent-generation revalidation at its
     own Aegis-controlled mutation checkpoint (C13); on contradiction it is
     preserved and the operation fails closed.
  3. **Bounded external Git invocation:** once Git starts, its internal
     filesystem mutations are not reclassified as Aegis-controlled mutations
     and receive no invented per-mutation checkpoints. Aegis makes **no**
     claim of per-descendant identity, creation provenance, ownership, or
     checkpoint coverage and does not enumerate or prove objects "created by
     Git" or "created by the operation." Git command success is not
     filesystem authority.
  4. **Post-invocation checkpoint before trust or action:** after Git exits and
     before any Aegis registration, audit-authority claim, cleanup,
     publication, or further Aegis-controlled mutation, Aegis revalidates the
     workspace-root identity, parent generation, complete physical
     anchor-to-domain-root chain, domain-descendant containment, and bridge
     execution binding; inspects the Git process result; and validates only
     mechanically observable postconditions. Any contradiction fails closed
     before Aegis trusts or acts on the result (§3 def. 10).
  5. **Partial or invalid result retains by default:** if Git fails or the
     post-invocation checkpoint fails, the workspace is retained as a partial
     workspace by default and the operation reports `partial_retained` (or an
     equivalent truthful state), the recorded expected root identity, the
     observed end state, and the exact contradiction where applicable (C15).
     It does not claim that the workspace is absent, clean, owned per
     descendant, or safely removed. Path absence and Git command failure or
     success are not verified removal or filesystem authority.
  6. **Protected cleanup remains separate:** automatic recursive cleanup of
     the Git-populated tree is **prohibited** unless the separately valid
     stepwise protected-cleanup policy applies (B2-003 A(i)); otherwise
     B2-003 A(ii) retain-safely governs.
  7. **No heuristic ownership or hidden boundary widening:** identity,
     provenance, ownership, or authority is never inferred from timestamp,
     filename, directory scan, newest-object logic, command success, or any
     other heuristic (C17). This external-tool boundary is not a hostile
     same-UID resistance guarantee, does not widen the strict §5.1
     conjunction, does not establish descendant provenance, and does not
     characterize undetectable internal Git races as Aegis checkpoint
     coverage. Every detectable contradiction at the post-invocation
     checkpoint fails closed before Aegis trusts or acts on the result.
- **B. Residual excluded component:** replacement of the workspace root, or
  of an individual entry during a stepwise protected cleanup (B2-003 A(i)),
  landing inside that mutation's residual race window under the full §5.1
  conjunction.

---

## 10. Future escalation path — when the excluded residual re-enters scope

The §5 exclusion is valid **only** while the Phase 0 deployment assumptions
of §1.3 hold. The excluded residual MUST be brought back into scope — and
the escalated architecture in §10.2 designed, separately reviewed, and
ratified — **before** any of the following triggers becomes true:

### 10.1 Triggers (any one suffices)

1. Multi-user deployment.
2. Untrusted local users sharing the host.
3. Plugins or agents running under the same UID but outside the trusted
   Aegis process boundary.
4. Daemon/service mode.
5. Privileged operation.
6. Enterprise or hosted deployment.
7. Aegis roots writable by a different trust domain.
8. Any security claim requiring resistance to hostile same-UID races.
9. Enabling externally supplied code with filesystem permissions equivalent
   to Aegis's own.

### 10.2 Required response when triggered

A **separately reviewed architecture decision** is required — this ADR
cannot be stretched to cover the escalated model. Candidate architectures
that a future ADR must evaluate include:

- a broker/service under a **distinct OS identity** owning the mutable
  roots;
- namespace/sandbox isolation between Aegis and other same-host code;
- a broker-owned **content-addressed object store** replacing pathname
  mutation as the publication primitive;
- a platform-native descriptor-relative helper (`openat`/`renameat`/
  `unlinkat` composition) **plus** protected ownership of the roots;
- a broader transactional persistence redesign.

These are **future architecture candidates only**. None of them exists in
Phase 0, none is claimed by Phase 0, and no Phase 0 artifact may describe
S1 as having any of them. It is stated normatively: **a Node native addon
alone is insufficient** when all actors still share the same mutable
ownership domain. Descriptor-relative syscalls narrow the window but cannot
create an ownership boundary that does not exist at the OS level (§1.2). Any
escalation design that consists only of "add an addon" fails this ADR on its
face.

---

## 11. Alternatives considered

### Alternative 1 — Cooperative same-user boundary (SELECTED)

Adopt the §4/§5 boundary; make all twenty §8 controls mandatory; split every
Review B finding into feasible-mandatory and residual-excluded parts (§9);
define hard escalation triggers (§10).

- **For:** honest — every claim S1 makes is one the Node boundary can keep;
  proportionate to the actual Phase 0 deployment model (§1.3); unblocks a
  bounded correction package for B2-001…007 without a platform rewrite;
  preserves the full Review B record.
- **Against:** S1 carries a documented residual window against a hostile
  same-UID actor; requires disciplined wording forever after (no S1 document
  may overclaim); defers real isolation work to a trigger date.

### Alternative 2 — Protected filesystem broker (REJECTED for Phase 0)

Introduce a broker process under a distinct OS identity (or namespace/
sandbox) owning all mutable Aegis roots; all mutations become brokered
requests; hostile same-UID processes lose write permission to the roots
entirely.

- **For:** actually closes the check/use window — the only class of design
  that truthfully defeats the §5 adversary; aligns with eventual
  multi-user/service deployments.
- **Against:** requires privileged installation, a second identity, IPC
  surface, lifecycle management, and platform-specific packaging — a scope
  explosion far beyond a Phase 0 local-first hardening package; would
  freeze S1 behind an architecture that itself needs its own full design and
  review cycle; disproportionate to the current single-operator deployment
  model. Retained as the leading §10.2 candidate when a trigger fires.

### Alternative 3 — Broader transaction redesign (REJECTED for Phase 0)

Replace pathname-based persistence wholesale — e.g., content-addressed
store, single-writer journal, or database-backed state — so that publication
and cleanup stop being directory-entry mutations.

- **For:** removes many pathname race surfaces by construction rather than
  by checking; long-term architectural appeal for audit-grade persistence.
- **Against:** still does not defeat a same-UID adversary who can mutate
  whatever files back the store, unless combined with Alternative 2's
  ownership boundary — so it pays a rewrite cost without buying the
  guarantee; invalidates existing audit-chain, checkpoint, spec, and
  delivery formats and their frozen review history; far outside a bounded
  correction package for seven findings. Retained as a §10.2 candidate
  component.

---

## 12. Consequences

1. **S1's security claim becomes exact.** S1 defends T1–T17 with C1–C20,
   validated by detectable properties (§6) against declared capabilities
   (§7), and claims nothing against the §5 residual. Overclaiming in any S1
   artifact becomes a review-blocking defect.
2. **The Review B findings become tractable.** Each of B2-001…007 has a
   defined mandatory correction surface (§9A) that fits the Node boundary,
   and a defined residual (§9B) that no correction at this boundary could
   remove. B2-006 is corrected in full with no residual. B2-007 uses a bounded
   external Git sub-operation with complete pre-invocation and post-invocation
   validation; Aegis claims neither descendant provenance nor checkpoints for
   Git's internal mutations, and trusts or acts on no contradictory result.
3. **Nothing closes early.** The Review B verdict, P0-B1, and all downstream
   gates remain exactly as they were (§13). This ADR only makes the target
   the implementation must hit precise.
4. **Escalation is pre-armed.** Nine concrete triggers (§10.1) convert "we
   should revisit the threat model someday" into a checkable gate; any
   deployment-mode change trips it mechanically.
5. **A wording discipline is created.** The §3 definitions, the §5.2
   boundary classification, and §5.3's four normative statements bind
   future docs and code comments.
6. **Cost:** the residual window exists and is documented, and it is narrow.
   A malicious same-UID process can defeat **one specific pathname mutation**
   only when all four §5.1 conjunction elements hold and its mutation lands
   inside that mutation's final unobservable interval. It does **not**
   broadly defeat S1's filesystem hardening: static malicious objects,
   ancestor substitutions, detectable generation changes, and any mutation
   visible at a later validation or mutation checkpoint all remain in scope
   and fail closed (§4, §5.2). This ADR makes that precise limit legible
   instead of latent.

---

## 13. Authority order and scope (normative)

### 13.1 Authority order

This ADR does **not** define its own authority hierarchy and does **not**
amend ADR-001 §7. Conflicts involving this ADR are resolved by the single
authority rule of **ADR-001 §7**, incorporated here by reference and
controlling in full. For the reader's convenience, that rule orders
authority as:

1. the highest-numbered **RATIFIED ADR** in `docs/adr/` addressing the
   conflicted point (ADRs supersede only explicitly, by number and named
   section; RATIFIED only upon the human architecture lead's reviewed merge
   to `main`; branch-local status metadata has no §7(1) authority);
2. the **frozen phase documents**, amended only through their own
   Supersedes-header rule;
3. **`docs/ARCHITECTURE.md`**, canonical for describing the *current merged
   system* only;
4. **verification records** under `docs/verification/` — including
   verification protocols and Tier-4 records — which are evidence of what was
   checked, never a separate architecture tier and never authority for what
   must be built;
5. **operational guidance** (`CLAUDE.md`, `README`, `docs/ROADMAP.md`),
   which follows the verification records;
6. **code comments and commit messages**, which carry history, not
   architecture authority.

Per ADR-001 §7's own exceptions, merged code on `main` is factual evidence
of *current behavior* — where a document contradicts what merged code
demonstrably does, the code is the fact and the document is the defect — but
merged code does **not** silently create architecture authority; the
correction flows through this order, not through silent edits. If the text
above and ADR-001 §7 ever diverge, ADR-001 §7 governs.

No agent may reinterpret, waive, ratify, approve, close, or otherwise
exercise human authority at any level of this order. An agent artifact —
including this document while it is branch-local under arm 1 of the
Effective-status rule, any review it drafts, and any summary of either —
carries no authority by being persuasive, repeated, or uncontested. Once
arm 2 applies, this document's authority comes from the human architecture
lead's ratification and reviewed merge, never from its own assertions.

### 13.2 Scope of this ADR

1. This is a **new** architecture decision. It requires **exact-hash human
   ratification**: the human architecture lead ratifies one exact SHA-256 of
   this file; any byte change voids the ratification.
2. It does **not** amend the twelve ADR-003 P0-B1 successor predicates.
3. It does **not** make P0-B1 true.
4. It does **not** approve the rejected S1 tip.
5. It does **not** clear the Fresh Independent Review B CHANGES_REQUIRED
   verdict.
6. It does **not** authorize implementation until ratified — and
   ratification alone authorizes only stages 6–7 of the §14 sequence
   (docs-only landing and engineering-package authoring), not code.
7. It does **not** alter P0-B2, S2, S3, RC1/RC2, Retry, S4, S5, deployment,
   or release scope.
8. It does **not** permit agents to self-ratify this ADR or self-close any
   Review B finding (§13.1).
9. Fresh, complete Review A and Review B remain **mandatory** after
   implementation (§14 stages 12–13); this ADR pre-approves no review
   outcome.

---

## 14. Process sequence (exact order; authority acts separate)

Work on and after this revision MUST follow this order. No stage may be
skipped, merged into another, or performed by an agent where a human is
named. Each authority act is a separate act: no stage's completion implies
any later stage.

1. **Candidate authoring** — this document at its current revision
   (docs-only; no code).
2. **Immutable candidate identity** — the candidate's exact path, SHA-256,
   byte size, line count, and source commit/worktree state are recorded
   (§16); any subsequent byte change produces a new revision, which
   re-enters this sequence at stage 1.
3. **Fresh independent complete review** — of exactly the recorded
   candidate identity, against the §16 input definition.
4. **Eligibility: P0 = 0 and P1 = 0** — per the §15 stop rule.
5. **Exact-hash human ratification** — the human architecture lead ratifies
   the one reviewed SHA-256.
6. **Docs-only landing** — the ratified revision lands on canonical `main`
   via the human architecture lead's reviewed merge; no code in the same
   change.
7. **Engineering package** — maps the §9A mandatory corrections for
   B2-001…B2-007, C1–C20 coverage, the §7 capability matrix, the distinction
   between anchor-chain integrity and domain-descendant containment, and the
   external Git pre/post sub-operation boundary to concrete changes. The
   mapping MUST identify every Aegis-controlled mutation checkpoint and MUST
   NOT claim per-descendant provenance or per-internal-Git-mutation checkpoint
   coverage.
8. **Engineering-package review** — independent review confirms the package
   matches this ADR's threat boundary: neither overclaiming into §5
   territory nor omitting §8 controls.
9. **Explicit human implementation authorization** — including the human
   choice of implementation base (the rejected S1 tip or an explicitly
   approved rebased successor); no agent default.
10. **Implementation** — exactly as authorized in stage 9.
11. **Exact-tip evidence** — complete evidence is rebuilt for the corrected
    exact tip.
12. **Fresh Review A** — complete, independent, of the exact tip.
13. **Fresh Review B** — complete, independent, of the exact tip.
14. **Separate landing authorization** — only dual approval (stages 12 and
    13 both passing) permits a separate human landing authorization; dual
    approval itself lands nothing.
15. **Merged-main rerun** — remains mandatory after landing.

---

## 15. Review stop rule (normative)

After a fresh independent complete review of one exact candidate identity
returns **P0 = 0 and P1 = 0**, that exact candidate is **eligible for human
ratification** (§14 stage 5). Eligibility is not ratification: the human
decision remains a separate act.

Pure P2 findings alone do **not** automatically require a further revision.
A further revision is required only when a finding — whatever its assigned
severity — constitutes a genuine **authority, security, factual, or
implementability blocker**. Otherwise P2 findings are recorded with the
review and may be addressed in a later docs change under normal authority
rules.

---

## 16. Immutable fresh-review input (normative definition)

The stage-3 fresh independent complete review receives exactly the
following, fixed at hand-off; any byte change to the candidate after
hand-off voids the review. A branch name or the phrase "docs-only commit" is
**insufficient**: every identity and state field below MUST be supplied and
independently verified before the review begins.

| Field | Value for the next fresh review |
|---|---|
| Exact candidate commit SHA | The full 40-hex commit that records the candidate revision on the authoring branch |
| Branch HEAD equals that commit | The review request MUST name the exact authoring branch, and `git rev-parse <that branch>` MUST equal the exact candidate commit SHA above. Where later commits sit on top of the candidate on the same branch, the request MUST instead name the exact candidate commit and prove it is an ancestor of that branch head; a branch name alone never identifies the candidate. |
| Clean worktree status | `git status --porcelain` MUST be empty at that commit |
| Exact changed-path list | The exact list of paths changed by the candidate commit relative to its stated parent/baseline |
| Only-changed-path confirmation | Confirmation that `docs/adr/ADR-004-s1-cooperative-same-user-filesystem-threat-boundary.md` is the **only** changed path relative to the stated parent/baseline |
| Exact path | `docs/adr/ADR-004-s1-cooperative-same-user-filesystem-threat-boundary.md` |
| File SHA-256 | The exact SHA-256 of the committed candidate file, recorded in the review request at hand-off (a document cannot embed its own hash) |
| Git blob hash | The `git rev-parse HEAD:<path>` blob object hash of the candidate file |
| Byte size | The exact byte size, recorded in the review request at hand-off |
| Line count | The exact line count, recorded in the review request at hand-off |
| Exact parent / authoring baseline | The candidate commit's exact parent SHA, and the exact canonical `main` SHA that is the candidate's authoring baseline, both as full 40-hex values recorded in the review request. This field is deliberately not fixed to one historical value: it is whatever canonical `main` the candidate revision was actually authored on. |
| Exact review request | A complete independent review of this candidate: every section, every normative table, all cross-references, against the review questions below |
| Exact prior findings under review | The immediately prior independent review verdict and its full findings list, verbatim, plus Review B findings B2-001…B2-007 verbatim as context |

Supporting read-only context supplied with the packet:

| Item | Identity |
|---|---|
| Canonical baseline | The exact canonical `main` SHA the candidate revision was authored on, recorded in the review request (Revisions 1–4 share the first baseline; Revisions 5 and 6 share the later one) |
| Rejected S1 tip | One exact commit, named in full in the review request |
| Review B findings | B2-001…B2-007 verbatim, with CHANGES_REQUIRED verdict |
| Feasibility gate result | The strongest-interpretation guarantee (§1.1) and the runtime-capability analysis (§1.2) |
| Authority context | ADR-001 (§4, §7), ADR-002, ADR-003 on the authoring baseline — read-only; this ADR amends none of them |
| Runtime facts | Node v22.22.0, darwin-arm64; `O_NOFOLLOW`/`O_DIRECTORY` available; no complete descriptor-relative transaction interface |

Review questions the packet poses:

1. Is any §4 threat missing that the Node boundary could feasibly defend?
2. Is any §8 control infeasible at the Node boundary as claimed feasible?
3. Does any §9A mandatory list understate what is feasible for that
   finding (i.e., does anything hide in §9B that belongs in §9A)?
4. Is the §5 exclusion drawn wider than the strict four-part conjunction
   over the residual race window?
5. Do the §10.1 triggers cover every deployment change that would
   invalidate §1.3's assumptions?
6. Is every §7 matrix row implementable with the declared runtime, and is
   every "where supported/available" usage in this ADR resolved by a matrix
   row?
7. Are all internal cross-references correct?
8. Does B2-007 preserve one exact workspace-root identity across a bounded
   external Git invocation with complete pre/post validation, no descendant
   provenance or heuristic authority, no internal Git checkpoint claim, and
   no widening of §5.1?

---

## 17. Human ratification checklist

The human architecture lead, before ratifying, confirms each item:

- [ ] The §4 inclusion table (T1–T17) matches the protection Phase 0 S1
      must actually provide.
- [ ] The §5.1 strict conjunction is acceptable as the only exclusion, for
      the current single-user, local-first deployment model — and for no
      other model — and the §5.2 classification is accepted.
- [ ] The four normative statements in §5.3 (0700, cooperative locks,
      lstat/fstat, Node pathname APIs) are understood and accepted.
- [ ] The §3 definitions and §6 detectable-property predicate are accepted
      as the exclusive basis for S1 validation semantics.
- [ ] The §7 capability matrix is accepted, including its no-silent-
      degradation rule.
- [ ] All twenty §8 controls are affirmed as mandatory despite not
      defeating the excluded residual.
- [ ] The §9 split disposition of B2-001…007 is accepted, including that
      B2-006 has **no** residual component and the strengthened B2-005 and
      B2-007 obligations.
- [ ] The §10.1 triggers are accepted as automatic re-scoping conditions.
- [ ] §13's authority order and nine scope non-effects are understood:
      ratification closes nothing and approves no code.
- [ ] The §14 sequence is accepted, including the human-only stages
      (5, 6, 9, 14) and the §15 stop rule.
- [ ] The exact SHA-256 of the file being ratified is recorded in the
      ratification statement.

---

## 18. Revision history

| Revision | Date | Identity | Summary |
|---|---|---|---|
| 1 | 2026-07-19 | 27,262 bytes; 529 lines; authored on a private worktree branch at the first baseline | Initial candidate. Independent review returned P0 = 0, P1 = 7, P2 = 3, CHANGES_REQUIRED. |
| 2 | 2026-07-19 | 48,691 bytes; 844 lines; same worktree branch, first baseline | Resolved all seven P1 and three P2 findings of the Revision 1 review (strict-conjunction exclusion §5.1; detectable-property predicate §6; normative definitions §3; capability matrix §7; strengthened B2-005/B2-007 §9; process sequence §14; authority order §13.1; cross-references; immutable review input §16; revision history §18). Fresh independent complete review returned P0 = 1, P1 = 3, P2 = 2, CHANGES_REQUIRED. |
| 3 | 2026-07-20 | 56,439 bytes; 937 lines; same worktree branch, first baseline | Resolves the six Revision 2 review findings. **F1 (P0 — authority order):** §13.1 no longer defines an independent hierarchy; it now incorporates ADR-001 §7 by reference without amending it. **F2 (P1 — physical ancestor boundary):** §3 defs. 1–2, §6.3/§6.5, C1–C3 require inspection from the volume/filesystem-root trusted anchor through the domain root to the leaf, rejecting unexpected symlink/reparse and ancestor substitution; the domain root alone is not the start of inspection. **F3 (P1 — B2-003):** opaque recursive deletion is unsupported; §9 B2-003 requires stepwise protected cleanup or retain-safely. **F4 (P1 — B2-007):** §9 B2-007 drops per-descendant Git provenance for a root-identity-only boundary with `partial_retained` reporting. **F5 (P2 — review packet):** §16 now requires commit SHA, HEAD=commit, clean status, changed-path list, only-changed-path confirmation, SHA-256, Git blob, bytes, lines, parent/baseline. **F6 (P2 — same-UID wording):** §12.6 narrowed to the single-mutation final-window case. Strict four-part conjunction, feasible controls, and all non-effects preserved. Fresh independent complete review returned P0 = 0, P1 = 2, P2 = 0, CHANGES_REQUIRED. Status remains PROPOSED — NOT RATIFIED — NOT IMPLEMENTATION AUTHORIZATION. |
| 4 | 2026-07-20 | 65,455 bytes; 1,035 lines | Resolves the Revision 3 fresh-review result P0 = 0, P1 = 2, P2 = 0, CHANGES_REQUIRED. **P1-001:** separates anchor-to-domain-root chain integrity from containment of components below the exact captured domain root, preserving complete physical-ancestor inspection without requiring ancestors to be inside their descendant. **P1-002:** defines the bounded external Git sub-operation with mandatory pre/post validation and limits immediate per-mutation checkpoints to Aegis-controlled mutations, while preserving retain-safely, no descendant provenance, and the exact §5.1 residual. Status remains PROPOSED — NOT RATIFIED — NOT IMPLEMENTATION AUTHORIZATION. A fresh independent complete review of these exact bytes subsequently returned P0 = 0, P1 = 0, P2 = 0, APPROVE, and the human architecture lead ratified this SHA-256 and merged it to a *local* `main`. That landing never reached canonical `origin/main`, and these bytes state unconditionally that they are NOT RATIFIED — so the merged file contradicted its own claimed state. Revision 5 repairs exactly that defect. Revision 4 is superseded and is not effective authority. |
| 5 | 2026-07-31 | 68,438 bytes; 1,054 lines; authored at the later canonical baseline | **Status-mechanism repair only. No substantive architecture change.** Replaces the unconditional `PROPOSED — NOT RATIFIED` header and footer labels with `RATIFIED-ON-MERGE` plus an explicit two-arm effective-status rule, matching the mechanism already used by RATIFIED ADR-003. The file now states its authority conditionally on where its exact bytes reside, so a merged copy can no longer assert that it is not ratified. Corrects the Revision 4 identity row from the self-referential "This document" to Revision 4's actual recorded SHA-256, blob, byte and line counts, and records the Revision 4 review/ratification/local-landing outcome and why it was ineffective. The threat boundary, §5.1 strict conjunction, §3 definitions, §6 predicates, §7 capability matrix, C1–C20, §9 B2-001…B2-007 dispositions, §13 non-effects, §14 process sequence, §15 stop rule, §16 review input, and §17 checklist are **byte-identical to Revision 4 except where a status label appears**. Ratification of Revision 4's SHA-256 is void per §13.2(1): these are different bytes and require fresh independent review and a fresh exact-hash human ratification. Revision 5's fresh independent complete review returned P0 = 0, P1 = 2, P2 = 3, CHANGES_REQUIRED. Superseded by Revision 6. |
| 6 | 2026-07-31 | This document; exact commit SHA, file SHA-256, Git blob, byte size, and line count recorded at commit and in the §16 review request (a document cannot embed its own hash); authored at the later canonical baseline | **Resolves the two Revision 5 P1 findings. Still status-mechanism repair only; no substantive architecture change.** **P1-001 (self-as-candidate in normative §13.1):** the sentence "An agent artifact — including this candidate …" asserted arm-1 status unconditionally inside a normative authority section, so a ratified copy on canonical `main` would have contradicted its own Effective-status rule. It now scopes that assertion to arm 1 explicitly and states where the document's authority comes from under arm 2. **P1-002 (stale and self-contradictory authoring baseline):** the header named the first baseline while §18 named the later one for the same revision, and normative §16 required `git rev-parse HEAD` on the Revision 1–3 worktree branch — a branch that does not hold the candidate — and fixed the parent/canonical baseline at the first one. The header now names the true authoring baseline and records the historical one; §16's branch-HEAD row now requires the exact candidate commit and, where later commits sit on top, proof of ancestry; the parent/baseline and canonical-baseline rows are now defined as "whatever canonical `main` this revision was actually authored on" rather than one frozen value. Revision 5's identity row is also completed with its literal values. No control, definition, predicate, capability-matrix row, B2 disposition, non-effect, process stage, or stop rule changed. Ratification of Revision 5's SHA-256 (never granted) and of Revision 4's SHA-256 are both void per §13.2(1). |

---

**Status:** RATIFIED-ON-MERGE — NOT IMPLEMENTATION AUTHORIZATION
(see the Effective-status rule at the head of this document)
