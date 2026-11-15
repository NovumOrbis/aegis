> **Historical record — partly implemented.**
> Written 2026-08-10 during private development of Aegis (August 2026, Phase 0 executor-identity work, ahead of the 0.6 pre-alpha and v4.0.0-preview line). Reproduced from the development history as it stood in the v4.0.0-preview.1 source snapshot; the text below the line is the original, with only the edits listed here.
> It records what was decided at the time. It is not a description of the current code, not a roadmap, and not a claim that the current snapshot was verified against it. Aegis is an experimental reference implementation whose active development has stopped.
>
> **Differences from the current tree** (checked against the source on 2026-11-11, by reading code, not by running it):
> - The local half of the design exists: a canonical absolute path plus SHA-256 content digest, taken from a descriptor opened with `O_RDONLY | O_NOFOLLOW` and checked as a regular file (`src/executor-identity.ts:365-440`, `resolveLocalExecutorIdentity` line 532, `verifyLocalExecutorIdentity` line 770); identity is captured at approval (`src/decision-store.ts`) and re-verified before each spawn in the Claude CLI bridge (`src/subagent-bridge.ts:475-488`). Node still has no `fexecve`, so the residual R4-LOCAL remains by construction. The Codex and DeepSeek ACP spawn paths were not checked for the same pre-spawn verification.
> - Status wording is inconsistent inside the snapshot: this text says RATIFIED, while source comments still call R4-LOCAL a candidate boundary with ratification pending (`src/executor-identity.ts:24-26`, `src/subagent-bridge.ts:470-471`, `src/decision-store.ts:111`). A comment at `src/execute-node.ts:1250` also says pre-spawn re-verification is not yet in place, which the bridge code above contradicts. The ratification described is an act of the private process and is not evidenced in this repository.
> - §3's recommended `remoteExecutors: false` was not added to `DEMO_CAPABILITIES` (`src/capability-profile.ts:7-12`), as the ratification record itself says. Remote or provider-bound executors are instead refused when a decision is made executable (`src/decision-store.ts:121-132`). That check also treats Codex and DeepSeek ACP harnesses as local executors, which the text does not discuss.
> - D3 names darwin and linux as the supported set. The code has no explicit allowlist; it fails closed where `O_NOFOLLOW` is unavailable (win32, `src/executor-identity.ts:330-345`) and compares a `platform-arch` token (line 129).
> - The matrix identifiers B2-A6 and B2-A21 do not appear in the tests, which use their own names (e.g. `EI4-6`, `EI7-2` in `src/executor-identity.test.ts`). The engineering design document, the PKG-C* work packages, the HD-B2-* decisions and the P6 review are private and not in this repository.
>
> **Decision status today:** The bounded-residual reasoning (a same-UID race between verification and `execve` is accepted and documented, never claimed eliminated) matches the retained code, but the process steps that made it binding were private, and Aegis makes no claim of exact-image execution guarantees.
>
> **Edits made for publication:** when the public snapshot was prepared, two private commit identifiers (authoring and ratification baselines; three places) were replaced with descriptions. No technical content changed; apart from these edits the text below the line is the original.
>
> References in the text to documents, pull requests, branches or review rounds that are not in this repository point at private development records.

---

# ADR-006 — P0-B2 Executor Identity Residual Boundary

**Status:** RATIFIED
**Revision:** 2
**Date:** 2026-08-10
**Author:** Architecture decision candidate prepared for the human
architecture lead; ratified by the human architecture lead 2026-08-10.
**Authoring baseline:** local `main` at one exact commit.
**Ratification baseline:** one exact later commit (HEAD
at the time of human ratification, post PKG-C8 P6 acceptance).
**Engineering input:** `docs/design/p0-b2-executor-identity-binding.md`
(design candidate, same baseline).

**Effective-status rule** (same mechanism as ADR-004): while this file resides
anywhere other than canonical `main` **as ratified bytes**, it is a
**candidate**. It has no ADR-001 §7(1) authority, states no effective
decision, and authorizes nothing. It becomes RATIFIED only once the human
architecture lead has (a) explicitly ratified one exact SHA-256-identified
revision and (b) personally performed the reviewed docs-only merge of *those
same bytes* to canonical `main`. Merging this file as a candidate — which is
what the PKG-C1 commit does — changes no state and ratifies nothing.

**Ratification record:** The human architecture lead has explicitly ratified
this ADR on 2026-08-10 by in-session authorization message, covering:
- **HD-B2-1:** R4-LOCAL accepted as RATIFIED_BOUNDED_RESIDUAL. The race is
  not claimed to be eliminated; it is accepted as a bounded per-spawn residual
  dominated by stronger same-authority attacks already inside ADR-004's
  accepted boundary.
- **HD-B2-2:** Remote executor execution RATIFIED_AND_ENFORCED as
  outside Phase-0 scope and hard-disabled (five independent gates verified
  by PKG-C8 P6 review; D2's recommended `remoteExecutors: false` flag was not
  added but enforcement was independently confirmed sufficient).
- **HD-B2-4:** Script/shebang executors RATIFIED_AND_ENFORCED as outside the
  authorized Phase-0 protected local executor class.

This ratification is subject to the constraints stated by the human:
R4-LOCAL must remain documented as RATIFIED_BOUNDED_RESIDUAL, never
ELIMINATED. The D2 surface-removal recommendation (adding `remoteExecutors:
false` to DEMO_CAPABILITIES) was not implemented; HD-B2-2 enforcement is
instead confirmed by five independent code gates per PKG-C8 P6 evidence.

**Does not amend:** ADR-001, ADR-002, ADR-003, ADR-004, ADR-005, or the
Phase-0 Closure Audit Protocol.

**Does not make true, approve, or clear:** P0-B2; the four bypass
dispositions; Phase-0 closure; S2/S3; RC1/RC2; Retry; release scope.

---

## 1. Context

ADR-002 Decision 1 requires each of the four B2 bypass classes to be either
eliminated or deferred by a **RATIFIED ADR**, and states explicitly that the
historical design's own recommendation to defer Issue 4 to a "hardened mode"
does **not** defer it for Phase 0.

The current-main engineering design eliminates Issues 1, 2 and 3 outright and
eliminates Issue 4 **as defined** ("the fingerprint is metadata, not content")
by binding a canonical absolute path plus a SHA-256 content digest, verified
from a held file descriptor immediately before the spawn.

Two residuals survive that elimination. Neither is the defined Issue 4; both
are narrower; both must be stated rather than implied.

## 2. Residual R4-LOCAL — the exec race

> After the pre-spawn verification digests the approved image through a held
> descriptor, the kernel re-resolves the pathname inside `execve`. A process
> satisfying all four of: (1) same effective UID; (2) permission to mutate the
> approved executable; (3) active observation or prediction of the timing of a
> specific Aegis spawn; and (4) a mutation landing inside that final
> unobservable interval — executes a different image.

Node exposes no `fexecve` and no descriptor-relative exec. `/dev/fd`-based
exec and a native addon were evaluated and rejected for Phase 0: the first is
platform-specific and unverified against the CLI's own re-exec behavior, the
second is precisely the class ADR-004 §1.2 declines to assume (a native helper
narrows but does not close a same-UID window, and adds an unreviewed trust and
build surface). Closing it requires the executable to live under a stronger OS
identity than the adversary — an architectural change.

**Why ADR-004 does not already cover this.** ADR-004 §5.1 conjunct 2 scopes
its excluded residual to "output, workspace, delivery, audit, or
persisted-state roots and their contents", and its §3 definitions enumerate
the same five S1 domains. The executor image is in none of them. ADR-004
supplies the reasoning template and the infeasibility precedent; it grants no
authority over the executor. Treating it as covering this would widen a
ratified claim by implication.

**Scope of the exclusion, if ratified.** Exactly the four-part conjunction
above, per spawn. Every other replacement — before approval, between approval
and execution, between the open and the digest, between nodes, at a symlink,
via PATH, via a directory or device node at the approved path, on a mismatched
platform — is **in scope and must fail closed**. This is a per-mutation
residual, never an actor-level waiver.

**Prohibited claims, if ratified.** No Aegis document, code comment, test
name, or release note may claim exact-image execution guarantees, or describe
a same-path replacement inside the residual interval as a defended condition.
The adversarial matrix case for it (B2-A21) is recorded as an EXPECTED KNOWN
RESIDUAL, never as a passing security control.

## 3. Residual R4-REMOTE — implementation behind an approved origin

> An endpoint at the approved origin, presenting a valid certificate for that
> origin, authenticated with the approved credential, and declaring the
> approved model, may nonetheless run a different implementation, or change
> implementation between approval and execution.

Local file hashing is irrelevant to it. Closing it requires TLS pinning,
mutual TLS, remote attestation, or signed response provenance — new trust
material with a key/pin lifecycle, i.e. a new cryptographic trust model.

R4-REMOTE needs no timing precision and is therefore **broader** than
R4-LOCAL.

**Two ways to discharge it:**

- **Remove the surface (recommended).** Add `remoteExecutors: false` to the
  frozen `DEMO_CAPABILITIES` (`src/capability-profile.ts`) and assert it at
  the Anthropic-native HTTP fallback, the provider/OpenAI-compatible harness
  branch, and the Omnigent executor. This is the SEC-1B-2 mechanism verbatim —
  a compile-time constant with no runtime configuration path. The residual
  then has no reachable surface and nothing about it needs ratifying. The
  capability surface narrows; nothing widens.
- **Ratify it.** Keep remote execution reachable, implement the full remote
  descriptor (origin captured at approval for every kind including
  Anthropic-native; the existing transport predicate applied; served model
  compared to the approved model id), and accept R4-REMOTE as a declared
  residual under the same rules as §2.

## 4. Decision requested of the human architecture lead

| # | Question | Recommendation |
|---|---|---|
| D1 | Ratify R4-LOCAL as a bounded per-spawn residual under the §2 scope and prohibited-claims rules? | **Yes** — the alternative is either a non-portable native mechanism on the Phase-0 critical path, or the materially weaker position of not binding content at all |
| D2 | Discharge R4-REMOTE by removing the surface, or by ratifying it? | **Remove the surface** — it eliminates a residual rather than accepting one, and takes a ratification off the critical path |
| D3 | Declare darwin/linux as the supported Phase-0 platform set for executor verification, failing closed elsewhere? | **Yes** — consistent with the existing platform-capability record |

## 5. Consequences if ratified as recommended

- P0-B2's four-row worksheet can take the **eliminated** route for all four
  issues, with the same-path replacement simulation (B2-A6) recorded as a
  **passing security control** per ADR-002 D1(2).
- The declared review-scope boundary for the ADR-002 D1(3) P6 review is
  exactly §2's four-part conjunction — and, under D2's recommendation,
  nothing remote, because remote execution is not reachable.
- No new dependency, no new cryptographic trust model, no change to
  `computePlanHash` or `verifyPolicySource`.

## 6. Consequences if not ratified

Implementation of packages C2-C5 may still proceed — they are identical under
either answer to D1 — but P0-B2 cannot close, because neither ADR-002 D1(1)
route (eliminated, or deferred by a ratified ADR) would be complete for
Issue 4's residual statement.

## 7. Revision history

| Rev | Date | Change |
|---|---|---|
| 1 | 2026-08-10 | Initial candidate, authored by PKG-C1 (design-only package). No ratification. |
| 2 | 2026-08-10 | Status changed to RATIFIED. Ratification record added. HD-B2-1 accepted as RATIFIED_BOUNDED_RESIDUAL. HD-B2-2 and HD-B2-4 confirmed RATIFIED_AND_ENFORCED. Ratification baseline recorded. |
