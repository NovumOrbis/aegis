> **Historical record — partly implemented.**
> Written 2026-08-10 during private development of Aegis (August 2026, Phase 0 executor-identity work, ahead of the v4.0.0-preview line). Reproduced from the development history as it stood in the v4.0.0-preview.1 source snapshot; the text below the line is the original, with only the edits listed here.
> It records a design as proposed at the time. It is not a description of the current code, not a roadmap, and not a claim that the current snapshot was verified against it. Version numbers and future work named in it are plans of that time, none of which is a commitment. Aegis is an experimental reference implementation whose active development has stopped.
>
> **Differences from the current tree** (checked against the source on 2026-11-11, by reading code, not by running it):
> - The local half exists under other names. `ApprovedExecutorIdentity` is `LocalExecutorIdentity` (`kind: "local_cli"`, `src/executor-identity.ts:115-126`) and is stored on the decision as `approvedExecutor`; the descriptor fields listed in §5 are present. `buildApprovedExecutor` and `verifyApprovedExecutorImage` do not appear by name: construction is inline in `src/execute-node.ts:1236-1256` and the pre-spawn check is `verifyLocalExecutorIdentity` (`src/executor-identity.ts:770`), called before the spawn with the approved absolute path (`src/subagent-bridge.ts:513-528`).
> - X1 and X2 hold: caller-supplied `executor`, `executorFactory` and `executorAvailabilityCheck` are refused under enforcement (`src/execute-node.ts:525-560`), and the runtime option became a below-authority `testExecutorTransport` (`src/orchestration-runtime.ts:216-223`). X4 holds: the identity is covered by the decision id and is mandatory (`src/policy-decision-guard.ts:200-230`, `:419-424`). `resolveExecutor` still exists (`src/execute-node.ts:672`) but is unreachable on the enforced path (`:1242-1246`).
> - X8 differs in kind: the child environment is built from the approved environment by dropping forbidden authority variables and inheriting the rest, not from an allowlist (`src/executor-identity.ts:374-431`).
> - X11 and R4-REMOTE were not built. Remote or provider-bound executors are refused when a decision is made executable (`src/decision-store.ts:121-132`). The `remoteExecutors: false` profile entry recommended in §8 is not in `DEMO_CAPABILITIES` (`src/capability-profile.ts:7-12`).
> - R4-LOCAL remains open by construction (Node has no `fexecve`), and source comments still call its ratification pending (`src/subagent-bridge.ts:507-508`). The ratification record, ADR-006, is a private-process act that this repository does not evidence. Whether the Codex and DeepSeek spawn paths run the same pre-spawn check was not checked.
> - §2 describes the code as it was before the change; its file and line references are stale. The adversarial matrix, the PKG-C* work packages, the SECURITY-PRESERVATION.md file and the P6 review are private and not in this repository.
>
> **Design status today:** The local executor-identity binding is implemented in substance; the remote half and several named controls differ or were not built. The bounded-residual reasoning stands as a record of the decision; Aegis makes no claim of exact-image execution guarantees.
>
> **Edits made for publication:** when the public snapshot was prepared, three private identifiers in the header (the authoring commit and tree, and the pinned revision of the earlier B2 hardening design) were replaced with descriptions. No technical content changed; apart from these edits the text below the line is the original.
>
> References in the text to documents, pull requests, branches or review rounds that are not in this repository (including ADR-003, ADR-005, the Phase-0 Closure Audit Protocol and the earlier B2 hardening design) point at private development records.

---

# P0-B2 — Executor Identity Binding (current-main engineering design)

**Status:** Design candidate — NOT IMPLEMENTATION AUTHORIZATION, NOT CLOSURE
**Date:** 2026-08-10
**Authoring baseline:** local `main` at one exact commit and tree
**Supersedes as engineering input:** `docs/design/b2-executor-hardening-design.md`
at one pinned revision (that document remains the exact
four-issue taxonomy pinned by ADR-002 D1 and the Closure Protocol §0 source
inventory; its *mechanisms* are reconciled below and largely superseded)

**Does not amend:** ADR-001, ADR-002, ADR-003, ADR-004, ADR-005, or the
Phase-0 Closure Audit Protocol.
**Does not make true, approve, or clear:** P0-B2, Phase-0 closure, any
residual-risk ratification, or any implementation authorization.

---

## 1. Why this document exists

ADR-002 Decision 1 pins P0-B2 to four named bypass classes described against
an architecture — the WIP `ExecutionPolicySnapshot` in `src/decision-store.ts`
and `src/policy-gate.ts` — that **no longer exists on `main`**. ADR-003
disposed of that substrate (U035, U036, U037, U047, U048, U049 and related
units are `REJECTED_UNSAFE_OR_OBSOLETE` or `OUTSIDE_P0_B1`), and the
privacy/security migration removed it.

The four bypass classes are therefore still open, but no current-main design
expresses their controls. This document supplies that design. It is design
only; it implements nothing and closes nothing.

## 2. Current-main finding (source-verified)

The approved "executor identity" today is:

- `PolicyDecision.executor: "claude" | "omnigent"` — a **kind**
  (`src/policy-gate.ts:191`, resolved from `"auto"` at `:885-899`);
- `PolicyDecision.providerEndpoints[provider] = {baseUrl, apiKeyEnv}` for
  non-Anthropic providers only (`:199`, `:901-913`);
- per-node `harness` / `provider` / `modelId` (`NodePolicy`, CS-04).

`assertExecutorIdentity` (`src/execute-node.ts:299-357`) checks competing
authority inputs, decision completeness, and that the derived kind matches
`decision.executor`. It inspects nothing about the executable or endpoint that
will actually run.

The executor that runs is selected afterwards (`src/execute-node.ts:636-670`)
from injected parameters, a caller factory, the harness registry, or
`resolveExecutor` (`:366-408`), which reads `AEGIS_EXECUTOR`, a `which claude`
probe, `ANTHROPIC_API_KEY`, and `AEGIS_ANTHROPIC_BASE_URL`/`ANTHROPIC_BASE_URL`.
The spawn is `spawn(opts.bin ?? "claude", args, …)`
(`src/subagent-bridge.ts:302`) with the full inherited environment.

**Consequence:** what is approved is a kind; what executes is whatever the
spawn-time `PATH` resolves, under whatever environment the process inherits.
All four bypass classes are present, and Issues 1-3 are wider than the
historical description because the conditional guards that existed in the WIP
substrate were removed with it.

## 3. Design principles

1. **Resolve once, at approval.** Executor resolution is an approval-time act.
   Execution never re-resolves.
2. **Aegis constructs; callers never supply.** An `AgentExecutor` is an opaque
   closure; no token attached to it by its supplier can bind it. Under
   enforcement, injection and factories are *refused*, not validated.
3. **Identity is path + content.** Path answers "which object"; digest answers
   "which program". Neither alone is sufficient.
4. **Verify from a held descriptor, immediately before the spawn.** The
   pre-spawn check opens the approved real path with `O_NOFOLLOW` and digests
   that descriptor; it never trusts a cached result.
5. **Bind the authority, not only the image.** The child receives an approved
   environment, because the approved binary's own endpoint and credential
   behavior is environment-driven.
6. **Use existing authority seams.** Identity binds through
   `computeDecisionId`; `computePlanHash` and `verifyPolicySource` are
   untouched.
7. **State residuals; never imply protection.** Anything not eliminated is
   named, bounded, and routed to human ratification.

## 4. Controls

| Control | Seam | Effect |
|---|---|---|
| **X1** Reject `executor`, `executorFactory`, `executorAvailabilityCheck` under `enforcePolicy` | `execute-node.ts` `assertExecutorIdentity` | Issue 1, Issue 2 — `decision_conflict`, the pattern already used for `policyConfig`/`modelOverride` |
| **X2** Reject injected executors at enforced run start | `orchestration-runtime.ts` (`RuntimeOptions.executor`) | Issue 1 at the reachable production API |
| **X3** `ApprovedExecutorIdentity` on `PolicyDecision`, produced at decision time | new `src/executor-identity.ts`, `policy-gate.ts` | Issues 3, 4 — the identity that was missing |
| **X4** Descriptor covered by `computeDecisionId` **and structurally mandatory** | `policy-decision-guard.ts` | tamper-evidence; omission is `decision_incomplete`, not a default |
| **X5** Sole enforced constructor `buildApprovedExecutor(descriptor, {workspaceCwd})` | `executor-identity.ts`, `harness-registry.ts` | Issue 2; also removes the registry endpoint fallback |
| **X6** Pre-spawn `verifyApprovedExecutorImage` — `O_NOFOLLOW` open, `fstat`, size, fd-digest, platform | `subagent-bridge.ts` adjacent to `spawn` | Issue 4a/4b/4f |
| **X7** Absolute-path-only spawn; no bare command, no PATH at execution | `subagent-bridge.ts:302` | Issue 3 |
| **X8** Approved-environment child (allowlist; secrets read by name at spawn) | `subagent-bridge.ts` | Issue 3/4 authority drift |
| **X9** Executor **class** fixed at approval — no CLI↔API substitution | `execute-node.ts` `resolveExecutor` removal | silent class change |
| **X10** Audit fields projected from the verified descriptor, never from a label | `execute-node.ts` `NODE_STARTED` | evidence integrity |
| **X11** Remote: origin captured at approval for every kind incl. Anthropic-native; transport predicate reused; served model compared to the approved `modelId` | `policy-gate.ts`, the three remote executors | remote identity — **only if remote stays reachable** |

All new failures write `AUDIT_FAIL` (`audit_layer: "policy_decision"`,
`remediation_action: "human_required"`) then `NODE_FAILED`, then throw —
before `NODE_STARTED`, mirroring the existing `executor_unavailable` contract
so the scheduler's retry/remediate path is unchanged.

## 5. Descriptor (local)

| Field | Class | Purpose |
|---|---|---|
| `kind` | authoritative | fixes the executor class |
| `resolvedPath` | authoritative | canonical absolute real path — which object |
| `contentSha256` | authoritative | which program; survives same-path replacement |
| `sizeBytes` | authoritative | cheap `fstat` precondition |
| `platform` | authoritative | a decision is not portable across OS/arch |
| `approvedEnv` | authoritative | binds the authority the image may exercise; secrets by **name** only |
| `approvedArgv0` | authoritative when present | some CLIs branch on `argv[0]` |
| `requestedCommand` | diagnostic | what the operator asked for; it is the mutable indirection under attack and must never gate |
| `resolvedAt` | diagnostic | evidence; expiry stays the decision's job (24 h) |
| `statHint {dev,ino,mtimeMs}` | non-authoritative | approval-side digest cache key only. Explicitly **not** identity: an ordinary upgrade changes it with no security meaning, and an attacker can preserve `mtime`/`size` while changing bytes |

Excluded with reasons: `--version` output (would execute the unverified
candidate), header-parsed architecture (subsumed by the digest, adds a
parser), code-signing identity (external trust anchor + revocation lifecycle =
a new trust model, out of Phase 0), symlink-chain contents (redundant),
any brand/token on the closure (unattestable).

## 6. Lifecycle

| Stage | Identity |
|---|---|
| T0 config → T1 normalization | mutable hint |
| **T2 resolution** (new; approval-side) | PATH walk → `realpath` → `O_NOFOLLOW` open → `fstat` → digest |
| **T3 decision record** | descriptor covered by `computeDecisionId` — **immutable from here** |
| T4 plan hash | `computePlanHash` — **unchanged, plan-only** |
| T5 execution prep | `buildApprovedExecutor(descriptor)`; no env, no PATH, no factory, no injection |
| **T5.5 pre-spawn revalidation** (new) | re-open, re-stat, re-digest, platform check |
| T6 spawn/dispatch | absolute path + approved env; remote only to the approved origin |
| T7 audit | verified fields on `NODE_STARTED` |

## 7. Plan / audit binding

Executor identity enters `computeDecisionId`
(`src/policy-decision-guard.ts:168-208`) — which already covers `executor`,
`providerEndpoints`, `planHash`, `projectIdentity`, `policySource` and the
per-node `harness/provider/modelId` rows. It does **not** enter
`computePlanHash` (`src/decision-store.ts:62-71`): a plan is *what to do*, an
executor is *what runs it*, and binding them would make plan identity
machine-specific and break the `planHash` equality check at
`policy-decision-guard.ts:382-395`. Because `computeDecisionId` covers
`planHash`, the composite binding already exists transitively. The previously
rejected planDigest architecture is **not** recreated.

Decision-id values change for decisions carrying the new field; migration cost
is zero because enforcement decisions expire after
`MAX_ENFORCEMENT_DECISION_AGE_MS` (24 h, `decision-store.ts:79`).

## 8. Residuals (not eliminated)

| ID | Residual | Status |
|---|---|---|
| **R4-LOCAL** | Replacement landing between the pre-spawn digest and the kernel's `execve` pathname resolution. Node has no `fexecve`; `/dev/fd` exec and native addons were evaluated and rejected for Phase 0 (ADR-004 §1.2 precedent) | **Requires ratification.** ADR-004 does **not** cover it: its §5.1 conjunct 2 and §3 scope the exclusion to the five S1 filesystem domains, and the executor image is none of them. See ADR-006 (candidate) |
| **R4-REMOTE** | An authenticated endpoint at the approved origin serving a different implementation. Closing it needs TLS pinning or attestation — a new cryptographic trust model | **Requires ratification, or removal of the surface.** Recommended: disable remote executors in the frozen demo capability profile (SEC-1B-2 mechanism), which removes the residual instead of ratifying it. See ADR-006 (candidate) |

Neither residual may be described as a passing security control (ADR-002
D1(2), D1(4)).

## 9. Preservation

SEC-1B-1 (model identity), SEC-1B-2 (hard-disabled capabilities), SEC-1C
(fail-closed audit), the sole `verifyPolicySource` authority, and the sole
`computePlanHash` identity are all preserved unchanged. The design only
narrows the enforced capability surface; nothing becomes reachable that was
not reachable before. See `SECURITY-PRESERVATION.md` in the C1 evidence
package for the item-by-item check.

## 10. Additional seams found during the source audit

Named so no closure claim can be read as covering them silently:
served-model never verified (both remote executors echo the *requested*
model); the Anthropic-native base URL is env-derived at execution time and
receives none of the transport validation `providerEndpoints` gets;
`AEGIS_EXECUTOR` is documented as a binary path but only bypasses the
availability probe; the child inherits the entire environment; audit executor
labels are asserted rather than observed; CLI-unavailability silently changes
the executor class. All six are in scope and are covered by controls X8-X11.

Auxiliary tool spawns (`git`/`gh` in delivery, `git` in worktree management,
`which` in the preflight) share the TOCTOU class but belong to a different
authority object. They are **declared out of P0-B2 scope** — recorded here so
that "executor identity is bound" is never read as "all subprocess identity is
bound".

## 11. Evidence and sequencing

The adversarial matrix (24 cases), the evidence contract, and the
implementation package decomposition (C2 substrate → C3 decision binding →
C4 enforced construction → C5 spawn revalidation → C6 remote boundary →
C7 evidence → C8 independent P6 review) are recorded in the PKG-C1 evidence
package. ADR-002 D1 remains the operative closure gate: implementation
complete is not P0-B2 closed.

## 12. Historical-design reconciliation (summary)

| Historical position | Verdict |
|---|---|
| Four bypass classes; the gap is between the verified authority record and the spawned object | STILL_VALID |
| Signed `ExecutionPolicySnapshot` as the carrier | SUPERSEDED — the carrier is the `PolicyDecision` |
| Issue 1 Option A: permit injection if the caller declares a type | UNSAFE — honor-system; ADR-003 U041/U048 |
| Issue 2 Option C: reject the factory under enforcement | STILL_VALID, re-expressed |
| Issue 3 Option A: bind `resolvedPath`, `access(X_OK)` at spawn | PARTIALLY_VALID — `access` is existence, not identity, and is itself TOCTOU; upgraded to fd-anchored digest verification |
| `AEGIS_EXECUTOR` approval-time leniency | UNSAFE |
| Issue 4 is an enhancement, deferrable with a documented residual | UNSAFE as a closure argument; ADR-002 D1(1) states the design's own recommendation does not defer it |
| "Whoever can overwrite `claude` can overwrite `.aegis/keyfile`" | PARTIALLY_VALID, misapplied — a non-privileged same-user actor can win a user-writable PATH prefix without touching `.aegis/` |
| Cross-model writer≠reviewer closure gate | STILL_VALID and now mandatory with an APPROVE verdict |
