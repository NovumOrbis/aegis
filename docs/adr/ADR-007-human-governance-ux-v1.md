> **Historical record — partly implemented.**
> Written 2026-09-15–2026-09-17 during private development of Aegis (pre-release "Alpha" line, after the CLI-only Alpha scope decision and before the 4.0.0-preview.1 line). Reproduced from the development history as it stood in the v4.0.0-preview.1 source snapshot; the text below the line is the original, with only the edits listed here.
> It records what was decided at the time. It is not a description of the current code, not a roadmap, not a security assessment, and not a claim that the current snapshot was verified against it. Aegis is an experimental reference implementation whose active development has stopped.
>
> **Differences from the current tree** (checked against the source on 2026-11-11, by reading code, not by running it):
> - The §3 parity matrix, the §5 findings F-1..F-5 and the §7 package table (G0 and G1 "awaiting review", G2-G7 "not authorized") describe the state at 2026-09-15. Later work is visible in the source: one shared approval primitive (`src/plan-approval.ts`, `src/orchestration-runtime.ts`), dashboard approve/reject controls and cancel via `cancelRun` without a separate SIGTERM path (`bin/aegis-dashboard.js`, `bin/dashboard.html`), an acceptance record (`src/acceptance-record.ts`), operator feedback and owner sign-off records (`src/human-governance.ts`), an operator principal registry (`src/operator-principal.ts`), and run creation and spec reply from the dashboard. Source comments label this work G0-G7. `README.md` now says the plan is approved "terminal or dashboard", not CLI-only.
> - The node pause/resume routes were removed as §7.1 says (`src/adr-007-governance-surface.test.ts`, `src/dashboard-state.ts`).
> - The §7.2 description holds in the claims checked: `assessPlanApprovalGate`, `resolvePlanApprovalBinding`, `recordPlanApproval` (O_EXCL, mode 0600, sources `terminal|dashboard`), `readPlanApprovalRecord`, and the `already_decided` and `audit_integrity_failed` refusals (`src/plan-approval.ts`).
> - Limits the current documents disclose that the ADR's wording could suggest otherwise: approver identity is not authenticated and the dashboard cannot tell other local processes or users apart (`SECURITY.md`, `README.md`); operator identity records are local bookkeeping (`docs/known-limitations.md`, `docs/governance/g7-local-identity.md`); the approval does not carry the target directory (`KNOWN_LIMITATIONS.md` item 5); cancellation does not stop an already running worker (`KNOWN_LIMITATIONS.md`). The ADR's "truthful attribution" (R6) and "owner" (HD-7-5) goals should be read with those limits.
> - The decisions HD-7-3 to HD-7-5 (marked ratified in the text; no ratification is evidenced in this repository) (acceptance finality, immutable feedback, owner binding) were not compared clause by clause; the acceptance record in the source uses its own evaluation kinds and results (`src/acceptance-record.ts`). The release gate in HD-7-6 refers to a Public Alpha that was never released. Test files named in the text (`src/alpha-c1-truthfulness.test.ts`) and documents such as `CLAUDE.md`, `docs/design/*` and the product architecture baseline are not in this repository.
>
> **Decision status today:** The decision that the dashboard is a presentation and control surface over the same governance primitives, and the authority-parity rules R1-R7, are reflected in the current source in the parts checked. The package order and open questions in the text are historical. Provider configuration, plan editing, checkpoint resume and multi-user use remain outside the decision.
>
> **Edits made for publication:** when the public snapshot was prepared, private commit identifiers were removed or replaced with a date or a description (the authoring baseline, the references to the earlier CLI-only decision in the ratification record, §2 and §3, and two evidence references in §3 and §5), and one sentence in §6 now says that the Git history it cites is the private one. No technical content changed; apart from these edits the text below the line is the original.
>
> References in the text to documents, pull requests, branches or review rounds that are not in this repository point at private development records.

---

# ADR-007 — HUMAN_GOVERNANCE_UX_V1: Dashboard as the Canonical Human Governance Interface

**Status:** RATIFIED
**Revision:** 2
**Date:** 2026-09-15
**Authoring baseline:** the private main line after the change titled
`fix: close unsupported alpha entrypoints`.
**Directive source:** in-session product directive `HUMAN_GOVERNANCE_UX_V1`
issued by the human product/architecture lead, 2026-09-15.

**Ratification record:** The human product/architecture lead RATIFIED ADR-007
on 2026-09-15 by in-session authorization message. The ratification
supersedes the earlier Alpha product decision (2026-08-26) that normal human
plan approval and execution governance remain CLI-only. Its decisions on every
open question are recorded in §10, and its binding implementation order in §7.
The human merges to canonical `main`; this revision records the decision and
does not itself perform or authorize a merge or push.

The directive text in §1 and the decisions in §10 are the human's. Sections
3–6 are the engineering analysis that was ratified, at the authoring baseline.

---

## 1. Decision (directive text)

**D1.** The Dashboard is the canonical human governance interface.

**D2.** Normal human operators MUST NOT be required to use a terminal for:
plan review; capability review; approval; abort; execution monitoring;
evidence review; acceptance/rejection; pilot feedback; owner sign-off.

**D3.** The CLI remains supported for diagnostics, recovery, forensic
inspection, CI/automation, and advanced operator workflows.

**D4.** Dashboard actions MUST NOT create new authority semantics. They must
invoke the same persisted `PlanGraph`, `PolicyDecision`, approval, audit,
observation, verification, and acceptance primitives. The Dashboard is a
presentation/control surface over the governance core, not a parallel
governance implementation.

## 2. Baseline change statement

Required by the *Future change rule* of
`docs/AEGIS_PRODUCT_ARCHITECTURE_BASELINE_2026-09-05.md`.

| Field | Statement |
| --- | --- |
| Baseline rules changed | (a) CURRENT_ALPHA_SCOPE_DECISION, *Not required for the first Public Alpha*: "web or browser approval". Under D1/D2, browser approval becomes the canonical human path, not an optional later addition. (b) The Public Alpha product truth, encoded in `README.md` ("Dashboard run creation, plan approval, plan editing, execution control, provider configuration — CLI-only in Public Alpha"), `bin/dashboard.html` ("Plan approval is CLI-only in Public Alpha"), `CLAUDE.md` ("inspection/status/evidence only … no plan-approval controls"), `docs/design/agent-invocation-migration-plan.md` ("Preserve CLI-only plan approval"), and `src/alpha-c1-truthfulness.test.ts` C1-01, C1-03, C1-06. |
| Baseline rules NOT changed | All ten core authority invariants; the Aegis/Harness ownership boundary; the verification truth mapping; the cancellation-truth invariant; D0 ≠ Phase 0 ≠ Private Alpha ≠ Public Alpha ≠ publication. D4 restates invariants 1, 2, and 7 for the human-control surface; it does not relax them. |
| Why | Governance that a normal operator can reach only through a terminal is not effective human control for that operator. The baseline's thesis ("Plan proposes; Policy decides; Human approves") depends on the human being able to exercise each gate. |
| Evidence / user need | Real PA5 operator evidence (HD-7-1, §10). The governance semantics worked, but the human workflow required excessive terminal coordination, HMAC/session custody, repeated status/replay/audit/hash commands, manual evidence assembly, and recovery from terminal paste/serialization failures. |
| Product evolution or correction | **Product evolution.** The CLI-only decision was a deliberate, legitimate scope choice (2026-08-26). It is not being corrected as a defect. |
| Migration consequences | §6. |
| Human approval required | **Yes.** It changes a CURRENT_ALPHA_SCOPE_DECISION and published product truth. |

## 3. Current parity matrix (at authoring baseline)

*Core primitive* is the persisted governance object the action must go
through. *CLI* and *Dashboard server* show existing entry points into it.
*Dashboard UI* shows what `bin/dashboard.html` actually renders or calls. The
shipped UI issues GET requests only; C1-03 enforces this.

| # | D2 action | Core primitive | CLI | Dashboard server | Dashboard UI | Gap class |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Plan review | Run-scoped `PlanGraph` via `run.graphId`; `computePlanHash` | `aegis run <id> --status`, `policy-eval` | `GET /api/execution/:id/plan` | Rendered (tasks, risk, deps, budgets) | **PRESENT** |
| 2 | Capability review | `PlanGraph` node `requiredCapabilities` (ceiling) ∩ persisted `PolicyDecision` grants ∩ canonical node profile (invariants 3–4) | `policy-eval` per-node table | Not projected as one effective-authority view | Not rendered (0 references to `requiredCapabilities`) | **PRESENTATION GAP.** The data exists; the dashboard must render the *intersection*, never the ceiling alone as if it were a grant. |
| 3 | Approval (Go) | Approval record `approvals/<exec>.json` `{decision, planHash, decisionId, source}`, read by `readPlanApproval`/`resolvePlanApproval` (`src/orchestration-runtime.ts`) | `await-approval` (writes the record in `bin/aegis.js`) | `POST /api/execution/:id/challenge` → `POST /approve` (writes the record in `bin/aegis-dashboard.js`) | Removed by the 2026-08-26 CLI-only decision; copy reads "CLI-only" | **SURFACE GAP + WRITER DUPLICATION** (F-1). End-to-end acceptance by the runtime was demonstrated in an earlier private change. |
| 4a | Abort before execution | Same approval record, `decision: "abort"` | `await-approval` → `abort` | `/challenge` + `/approve` `abort` | Not rendered | **SURFACE GAP** |
| 4b | Abort during execution | `cancelRun` → `ABORTED` + `status: cancelled` | `aegis run <id> --cancel` | `POST /api/run/:id/cancel` → `cancelRun` **plus SIGTERM of the child process** | Not rendered | **SURFACE GAP + DIVERGENT SEMANTICS** (F-2) |
| 5 | Execution monitoring | Audit log projection (`dashboard-state.ts`), `EXECUTION_STARTED`, `SCHEDULE_DECISION` | `run --status`, `replay` | SSE `/events`, `/api/execution/:id`, node output stream | Rendered | **PRESENT** |
| 6 | Evidence review | `verification-state.ts`, `deliverable-authority.ts`, HMAC chain, checkpoint evidence | `verify-chain`, `replay`, `quality-score`, `cost-summary` | Projected in state; checkpoints list | Rendered (C1-04 verification vocabulary) | **PRESENT**, except that artifact-bound verification is not yet a primitive (critical path step 5) |
| 7 | Acceptance / rejection | **None.** No persisted outcome-acceptance record or event exists. | None | None | None | **CORE PRIMITIVE MISSING** |
| 8 | Pilot feedback | **None** | None | None | None | **CORE PRIMITIVE MISSING** |
| 9 | Owner sign-off | **None.** No owner identity model exists. The dashboard's `operator_fingerprint` is a per-process session hash that the runtime does not persist (`readPlanApproval` drops it). The CLI records `source: "terminal"` with no operator attribution. | None | None | None | **CORE PRIMITIVE + IDENTITY MISSING** |

Outside D2, but on the path a normal operator needs:

| Action | State | Note |
| --- | --- | --- |
| Start a run | CLI `aegis run --goal`; server `POST /api/run`; UI removed (C1-01) | D2 does not list it. If it stays CLI-only, a normal operator still needs a terminal before any D2 action can happen. See HD-7-2. |
| Spec reply / confirm | CLI `spec-*`; server `/api/run/:id/spec-reply`, `/spec-confirm` → `resolveGate` | Clarifying the WHAT is a precondition of plan review. See HD-7-2. |

## 4. Authority-parity rules (implementation constraints under D4)

These rules turn D4 into checks each implementation package can be reviewed
and tested against.

- **R1 — Single writer.** Every persisted governance record (approval,
  cancellation, acceptance, feedback, sign-off) has exactly one writer
  function in `src/`. `bin/aegis.js` and `bin/aegis-dashboard.js` call it; a
  bin script never serializes a governance record itself.
- **R2 — Single reader of authority.** The runtime's reader of a record
  (for example `readPlanApproval`) is the only interpreter of its authority
  meaning. The dashboard projection may *display* a record but never decides
  whether it is effective.
- **R3 — No dashboard-only event types.** Any audit event the dashboard
  appends must have a consumer outside `dashboard-state.ts`, or it must be
  explicitly classified as non-authoritative observation. A control whose
  only effect is on the dashboard projection must not be presented as a
  control.
- **R4 — Identical preconditions.** A dashboard action must refuse exactly
  when the CLI equivalent refuses: same phase check, same `planHash` and
  `decisionId` binding, same terminal-state handling. The dashboard's extra
  *transport* guards (loopback Host/Origin, `X-Aegis-Request`, one-time
  challenge) are allowed because they protect the channel. They must not add
  or remove *authority* conditions.
- **R5 — Identical effects.** A dashboard action and its CLI equivalent
  produce the same persisted records and audit events. The only permitted
  difference is the `source` field.
- **R6 — Truthful attribution.** `source` and any operator attribution are
  persisted by the core writer and survive into the audit event. Machine
  resolution must never render as a human decision (`final-product-experience`
  F6).
- **R7 — Parity test.** Each governance action gets a test that drives the
  CLI entry and the dashboard entry against the same fixture and asserts
  byte-equivalent persisted records modulo `source`, `decidedAt`, and
  attribution.

## 5. Findings against R1–R7 at the authoring baseline

- **F-1 (R1).** The approval record is serialized twice: `writeApproval` in
  `bin/aegis-dashboard.js` and `writeAndExit` in `cmdAwaitApproval`
  (`bin/aegis.js`). The two already diverge: the dashboard re-reads an
  existing record with `O_NOFOLLOW`; the CLI does not. The dashboard also
  writes `operator_fingerprint`, which the CLI does not. No `src/` writer
  exists alongside `readPlanApproval`.
- **F-2 (R5).** Dashboard cancel sends SIGTERM to the spawned or recorded
  child process after `cancelRun`. `aegis run <id> --cancel` does not. Both
  surfaces then report `cancelled` without observed termination, which the
  cancellation-truth invariant forbids. The fix belongs in core, under
  critical path step 6, not in either surface.
- **F-3 (R3).** `POST /api/node/:id/pause|resume` appends
  `NODE_PAUSED`/`NODE_RESUMED`. Nothing outside `dashboard-state.ts` consumes
  them, and the runtime does not pause a node. The route is live in the
  server but not rendered in the UI. Under D4 it must not be surfaced, and it
  should be removed or reclassified as non-authoritative.
- **F-4 (R2).** `GET/POST /api/plan` edits the process-global
  `.aegis/current-plan.yml`, which carries no run identity, plus
  the mtime optimistic lock (CLAUDE.md M-5). Plan editing is not a D2 action.
  It must not be surfaced as a governance surface; the run-scoped
  `PlanGraph` is the plan.
- **F-5 (R6).** Approval attribution does not survive: the runtime reads
  `source` but drops `operator_fingerprint`, and the fingerprint identifies a
  dashboard process, not a person. This blocks owner sign-off (#9).

## 6. Migration consequences

These apply only when the corresponding package ships. Until then, current
Alpha truth stays as written, because changing the README or copy ahead of
function would itself violate the truthfulness tests.

- `README.md` "Not available in Public Alpha": remove plan approval and
  execution control from the CLI-only row as each package lands. Run creation
  and provider configuration stay in that row unless HD-7-2 moves them.
- `bin/dashboard.html`: replace "CLI-only" and "terminal approval" copy with
  rendered controls, keeping the existing approval-binding UX
  (`final-product-experience` §G).
- `src/alpha-c1-truthfulness.test.ts`: amend C1-03 ("issues no state-changing
  request of any kind") into an allowlist of governance mutations. Every
  allowlisted mutation must map to an R1 core writer. Amend C1-06 to stop
  prohibiting dashboard approval. Keep C1-01 and C1-02 unless HD-7-2 changes
  their scope.
- `CLAUDE.md` and `docs/design/agent-invocation-migration-plan.md`: update
  the CLI-only statements.
- `docs/design/dashboard-productization.md`: this ADR supersedes any
  dashboard-owned governance semantics in that document.
- CLI behaviour: unchanged. D3 keeps every existing command.

## 7. Ratified implementation order

This order replaces the Revision 1 proposal. Each package is its own reviewed
package. G0 and G1 were authorized together, with a stop for independent
review after G1. G2 and later are **not** authorized until that review passes.

| Pkg | Scope (as ratified) | Status |
| --- | --- | --- |
| **G0** | Truthfulness cleanup. Hard-disable or remove the non-functional node pause/resume control. Do not expand runtime pause semantics. | Implemented; awaiting independent review |
| **G1** | Consolidate plan approval into one shared governance-core primitive. CLI and Dashboard use the same validator, writer, finality, and audit path. Add exact CLI-vs-Dashboard parity tests. | Implemented; awaiting independent review |
| **G2** | Consolidate cancellation semantics before exposing Dashboard cancel. Do not claim terminal cancellation before process or runtime finality is established (F-2). | Not authorized |
| **G3** | Restore Dashboard plan approval, rejection, and abort controls using only the shared core primitives. | Not authorized |
| **G4** | Minimal `OperatorPrincipal` and project owner binding (HD-7-5). | Not authorized |
| **G5** | Core `AcceptanceRecord` semantics before any acceptance UI (HD-7-3). | Not authorized |
| **G6** | `OperatorFeedbackRecord` and `OwnerSignoffRecord` (HD-7-4, HD-7-5). | Not authorized |
| **G7** | The Dashboard-first end-to-end human workflow: Create → Clarify → Review → Approve → Observe → Review Evidence → Accept/Reject → Feedback/Sign-off. Normal human users must not need a terminal for any of these steps. | Not authorized |

Out of scope for every package: pushing, merging, modifying accepted
historical evidence, runtime pause architecture, enterprise IAM, MoA,
recursive orchestration, and unrelated Dashboard redesign.

### 7.1 G0 as implemented

- Both node pause/resume routes (detail and canvas mode) are removed and
  fall through to 404. The two helpers that appended
  `NODE_PAUSED`/`NODE_RESUMED` are removed.
- `NODE_PAUSED`/`NODE_RESUMED` remain valid `EventType`s, so existing HMAC
  chains still parse and verify. No accepted evidence was rewritten.
- The projection (`dashboard-state.ts`) no longer sets `paused` from those
  events. The private Git history shows no runtime path ever consumed them. The activity
  stream narrates them as unenforced requests.
- `src/adr-007-governance-surface.test.ts` enforces R3: no pause routes, and
  an allowlist of audit events the dashboard server may append, each with its
  runtime authority named.

### 7.2 G1 as implemented

- `src/plan-approval.ts` is the single primitive:
  `assessPlanApprovalGate` checks liveness from the **verified** audit log and
  finality. `resolvePlanApprovalBinding` checks the persisted `PolicyDecision`
  binding, loaded via `loadDecision`, and stale-binding refusal.
  `recordPlanApproval` is the O_EXCL 0600 writer, re-checks everything, and
  permits source `terminal|dashboard` only. `readPlanApprovalRecord` is the
  only reader, and `orchestration-runtime.ts` now delegates to it.
- `resolvePlanApprovalForExecution` in `orchestration-runtime.ts` is the one
  hand-back to `resolvePlanApproval`. That function emits
  `SCHEDULE_DECISION` (with `source`) and `EXECUTION_STARTED` or `ABORTED`.
- `aegis await-approval` records through the primitive, bound to the decision
  shown in its prompt. It then hands back to the runtime immediately and
  prints the record plus the hand-back result. A decision already recorded on
  either surface is reported, never re-decided.
- Dashboard detail and canvas `/challenge` and `/approve` keep their transport
  guards (loopback, `X-Aegis-Request`, bearer, one-time challenge). Every
  authority check is a core call. The challenge carries the reviewed binding
  as `expectedBinding`.
- Behaviour changes, each a consequence of R4 (identical preconditions):
  - The dashboard now fails closed on an unverifiable audit log
    (`audit_integrity_failed`). Previously it admitted approvals against
    unverified tailed events.
  - The dashboard now requires a well-formed persisted decision, with a node
    capability map, as the CLI already did.
  - The CLI now requires positive `PLAN_CREATED` evidence and a live gate.
  - A second decision on either surface is refused with `already_decided`.
- Tests: `plan-approval.test.ts` (primitive) and `plan-approval-parity.test.ts`
  (R7, Go and Abort, real runtime, CLI process against dashboard HTTP:
  identical records and audit path modulo source, time, attribution, and
  per-run ids; cross-surface finality). Dashboard fixtures that approved
  against hand-written `hmac: "x"` logs now sign through
  `src/test-audit-fixtures.ts`.
- Not changed: dashboard UI copy and controls (G3), README Alpha table (G3),
  cancellation (G2), operator identity (G4).

## 8. Human decisions (Revision 1 questions; resolved in §10)

- **HD-7-1 — Evidence.** Record the observed operator need behind D2, as the
  Future change rule requires.
- **HD-7-2 — Run start and spec clarification.** Are "start a run" and "spec
  reply/confirm" in D2 scope? If not, a normal operator still needs a terminal
  to reach any D2 gate.
- **HD-7-3 — Acceptance semantics.** Is acceptance per execution or per
  deliverable? Can `verified_fail` output be accepted, and if so, how is that
  recorded without promoting it to VERIFIED (invariant 9)? Is rejection
  terminal, or does it return the run to planning?
- **HD-7-4 — Pilot feedback authority.** Is pilot feedback governance
  evidence (HMAC-chained, fail-closed on read) or product telemetry (outside
  the audit chain)? The anti-overengineering rule applies: why must Aegis own
  it?
- **HD-7-5 — Owner identity.** Who is an "owner", how are they identified on
  a local loopback dashboard, and does sign-off differ in authority from
  approval? A per-process session fingerprint is not a person.
- **HD-7-6 — Alpha gating.** Does D1/D2 gate first Public Alpha, Private
  Alpha, or neither? That determines whether G3–G7 enter the post-D0 critical
  path.

## 9. Non-goals

- No remote or multi-user dashboard. Loopback binding and the existing
  mutation boundary stay.
- No new authority semantics in the dashboard (D4). No dashboard-owned
  policy, approval, or verification interpretation.
- No removal or deprecation of CLI governance commands (D3).
- No re-enablement of checkpoint resume, execution resume, MoA, provider
  configuration, or OpenAI-compatible serve.
- No redesign of the visual system beyond placing controls
  (`final-product-experience` stays the visual authority).

## 10. Ratified human decisions (2026-09-15)

- **HD-7-1 Motivation — RATIFIED.** Real PA5 operator evidence is sufficient.
  The governance semantics worked, but the human workflow required excessive
  terminal coordination: HMAC and session custody, repeated
  status/replay/audit/hash commands, manual evidence assembly, and recovery
  from terminal paste and serialization failures. This is evidence-driven
  productization, not speculative UX work.
- **HD-7-2 Start run / spec clarification — YES.** Both are in the final
  Dashboard-first human workflow scope. They do not block G0/G1.
- **HD-7-3 Acceptance.** Acceptance binds to an exact governed run
  candidate/deliverable identity and its evidence identity.
  `VERIFIED / verified_pass` is eligible for ACCEPT or REJECT.
  `UNVERIFIED / verified_fail` is not eligible for a successful ACCEPT; it may
  be acknowledged or rejected, or followed by a new run, but never converted
  into a successful accepted deliverable. REJECT is final for that exact
  candidate identity; continuation requires a new
  candidate/execution/acceptance record. No human verification override is
  introduced.
- **HD-7-4 Pilot feedback.** Tamper-evident governance evidence, not ordinary
  telemetry. `OperatorFeedbackRecord` is persisted, immutable after
  submission, principal-bound, run/pilot-bound, hash-addressable, and backed
  by an audit event. `AUTHORITY_BEARING=NO`, `GOVERNANCE_EVIDENCE=YES`.
- **HD-7-5 Owner / operator identity.** A minimal `OperatorPrincipal`: stable
  principal id, display name, role, provenance. Owner authority comes from
  persisted project governance state, never from browser or process identity
  or a self-selected UI role. No enterprise IAM in this phase.
- **HD-7-6 Release gate.** `PRIVATE_ALPHA_GATE=NO`, `PUBLIC_ALPHA_GATE=YES`.
  Accepted Private Alpha repository pilots are not reopened or invalidated.
  ADR-007 is a productization requirement discovered by Private Alpha and
  gates Public Alpha readiness.
