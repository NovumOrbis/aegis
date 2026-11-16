# Archive test matrix

Stage 2.3 engineering observations, supplemented by Stage 3 independent review and Stage 3.1 minimal corrections on 6 November 2026. Source baseline: Stage 2.2, package `4.0.0-preview.1`. This matrix defines reproducible research-archive test selections; it does not create a governance gate, qualify a live service, or waive a safety finding.

## November 2026 complete run (supersedes the "no execution result" columns below)

The sections after this one are the record of the earlier preparation rounds (Stage 2.2 to 3.1) and are kept unchanged as history. At that time the suite had never been run to completion. In November 2026 it was run to completion twice in an isolated offline environment (stand-ins for every agent CLI, private `HOME` and `TMPDIR`): on the candidate as it was, and again after a bounded set of fixes that added regression tests. It was repeated at the documentation close-out, after the unused D3 modules were removed from the dashboard and after the unreachable dashboard write handlers were removed; see BUILD.md. The command and the totals are in [BUILD.md](BUILD.md); per-file results of the final run are in `archive-test-plan.json` under `remediation_full_run`.

| Tree | Files | Cases | Passed | Failed | Skipped |
|---|---:|---:|---:|---:|---:|
| Candidate before the fixes | 262 | 5,643 | 5,641 | 0 | 2 |
| After the November 2026 fixes | 266 | 5,678 | 5,676 | 0 | 2 |
| After removing the unused D3 modules | 266 | 5,678 | 5,676 | 0 | 2 |
| After removing the unreachable dashboard write handlers | 266 | 5,678 | 5,676 | 0 | 2 |

**15 November 2026 port and consolidation.** Five test files listed in the per-file rows below no longer exist: `src/approval-gate.test.ts`, `src/serve-handler.test.ts`, `src/serve-handler-cs01.test.ts`, `src/subagent-bridge-learning.test.ts` and `src/subagent-bridge-strategy.test.ts`. Their only subjects (the unused approval gate, the serve handler and two SubAgentBridge methods with no production caller) were removed; the `historical-serve` recipe went with them. Three test files were added and 19 edited; `archive-test-plan.json` carries their current hashes and a `consolidation_note`. The rows below are kept as the record of their time; the totals for the consolidated tree are in BUILD.md.

**15 November 2026 final cleanup.** Six more test files listed below were removed with the multi-worker strategy implementations (split, pipeline, debate, mixture of agents) whose only subject they were: `src/merge-agent.test.ts`, `src/alignment-scorer.test.ts`, `src/scope-validator.test.ts`, `src/subagent-bridge-multiagent.test.ts`, `src/subagent-bridge-split-pattern.test.ts` and `src/subagent-bridge-moa-model-tables.test.ts`; `archive-test-plan.json` records them in `final_cleanup_note`.

**16 November 2026 legacy cleanup.** Three more test files listed below were removed with their only subjects (the unused direct-API executors and the compile-time-disabled checkpoint resume): `src/claude-api-executor.test.ts`, `src/openai-executor.test.ts` and `src/checkpoint-resume.test.ts`; three others lost the cases for that code. `archive-test-plan.json` records them in `legacy_cleanup_note`.

**16 November 2026 review corrections.** Four files listed below gained three regression cases each: `src/policy-gate-selection.test.ts` (now 15), `src/policy-gate.test.ts` (64), `src/final-product-experience.test.ts` (39) and `src/bin-dashboard-project-resolution.test.ts` (9). Their rows below keep the counts of the earlier run; `archive-test-plan.json` records the change in `review_fixes_note`. A second set added 15 cases to eight files: `src/codex-cli-adapter.test.ts` (now 24), `src/deepseek-acp-adapter.test.ts` (65), `src/delegation.test.ts` (65), `src/bin-dashboard-body-limit.test.ts` (7), `src/bin-dashboard-spec-reply.test.ts` (11), `src/project-commands.test.ts` (28), `src/pa4-private-alpha-onboarding.test.ts` (33) and `src/protected-cleanup.test.ts` (28); see `review_fixes_note_2`. The final corrections added 27 cases: `src/consistency-checker.test.ts` (now 16), `src/orchestration-runtime.test.ts` (51), `src/pa8-artifact-verification.test.ts` (28) and `src/policy-gate.test.ts` (82); see `review_fixes_note_3`, which also lists the assertions rewritten because their contract changed. A last correction added six cases to `src/policy-gate.test.ts` (now 88); see `review_fixes_note_4`.

- After the November 2026 fixes the suite had 270 test files and 5,717 registered cases (previously 266 and 5,682; the later removals and additions below bring it to 259 files and 5,605 registered cases): four regression files (10 cases) and 25 further cases in existing files were added; none was removed or skipped. Four existing assertions were changed because the contract they pinned was changed on purpose; HISTORY.md describes the document-contract changes; the commits of the November audit in this repository's history explain the others.
- The four browser files (39 cases) are not part of the isolated run. In one unplanned run during the November work they executed against a local Chrome: 33 cases passed and 6 timed out (the first three cases of `browser-live-convergence` and of `f8-rendered-task-panel`). That observation was not repeated and has no before-the-fixes comparison, so browser behaviour remains unqualified.
- The selected core group of `scripts/archive-tests.mjs` now holds 803 cases (previously 802) because one regression case was added to a file in that group.
- Test files changed by the November 2026 fixes carry `pre_remediation_sha256` in the plan next to their current hash. Thirteen test files later had comment-only edits; their current hashes were updated, and the recorded results were measured before those comment edits (`public_text_cleanup_note` in the plan).
- These results are about Aegis's own control logic against stand-ins. They do not qualify any model, harness, browser or security property.

## Scope and interpretation

All **266 test files / 5,682 registered cases** remain in the source candidate. No historical source, meaningful assertion, original skip condition or default full-suite configuration was removed to manufacture a pass. The only test change is C3-T3: all retained JavaScript launchers are discovered and checked against `testExecutorTransport`; package-declared entrypoints must be covered, and the excluded `bin/aegis-serve.js` must remain absent. The runtime forwarding guard and the remaining executor injection/identity tests are unchanged.

Two original optional historical audit-log cases belong to the historical category even though they live in core-component files. They remain opt-in through `AEGIS_C1R1_LOG` and `AEGIS_WP1A_C1R1_AUDIT_COPY`. The logs they read are not included.

| Case scope | Cases | Meaning |
|---|---:|---|
| Selected core regression set | 802 | 31 files covering material failure contexts and approval, workspace binding, execution authority, Judge parsing/provenance and audit-log contracts. This is a bounded selection, not all core code. |
| Other core component regressions | 3,587 | Retained local workflow, projection, deterministic helpers and safety contracts; classification does not mean every case has run. |
| Historical experiments | 771 | Retired interfaces or unqualified research features such as legacy Serve, MoA, learning and resume; source and safety assertions remain. |
| Special environment | 522 | Browser, native fixture/backend or OS prerequisites. These may test current behavior and are not obsolete merely because their environment is unavailable. |
| Scope unresolved | 0 | The former 52-case delivery scope question is resolved at the CLI/Dashboard entrypoint boundary by independent static review; no supported delivery capability is claimed. |

Categories describe contract scope. Environment requirements and safety sensitivity are separate: an approval assertion remains important even inside an experimental interface. Passing fixtures does not establish authorization, provider identity, responding-model identity, billing, browser correctness or production safety.

## Results and provenance

**Fresh Stage 2.3 positive-fixture observations: 848 unique cases passed, 0 failed.** They comprise 809 core cases, 38 historical Serve component cases and 1 special-environment transcript case. The 802-case selected core set has 707 fresh passes and 95 unchanged-source passes carried from the Stage 2.2 native-fixture diagnostic. Another 102 fresh core cases outside that selection cover 4 Dashboard process-observation cases and 98 archive-document regressions.

These are positive-fixture contexts, not a claim that every command passed. Seven representative tests failed again when only the native identity fixture was replaced by a script blocker. Four Dashboard cases failed with `ps EPERM` under the restricted execution environment, then passed unchanged when process observation was permitted. Both result sets remain in private validation custody. Pattern-filtered cases in those directed commands were not executed; they are not new source skips or new passing observations.

The original **128 failures** are preserved and classified as:

- **1** excluded-launcher static dependency, migrated without restoring the launcher or weakening the production transport boundary; fresh pass.
- **76** unchanged assertions now pass with native offline identity fixtures; seven file-level counterfactual probes reproduce the earlier refusal symptoms with script blockers. This is evidence of environment sensitivity, not proof of a unique cause for every case.
- **30** unchanged orchestration/cost assertions already passed in the Stage 2.2 95-case native-fixture diagnostic; that evidence is carried, not rerun in this round.
- **21** browser startup-deadline failures, not rerun. They do not establish a product DOM regression, but leave browser behavior unqualified.

Stage 2.2's 600-second full attempt remains **3,116 passed / 128 failed / 2 original skipped / 5 started but unfinished / 2,431 not started**. Stage 2.3 did not rerun all 5,682 cases. It freshly passed 264 of those previously unstarted cases and all 5 previously unfinished cases. The other 2,167 previously unstarted cases were not freshly run here; some have separate earlier evidence, which must not be confused with a new execution.

Using the latest applicable observations across both stages (not a new full run):

| Scope | Passed | Failed | Original skipped | No execution result |
|---|---:|---:|---:|---:|
| Selected core | 802 | 0 | 0 | 0 |
| Other core components | 2,161 | 0 | 0 | 1,426 |
| Historical experiments | 335 | 0 | 2 | 434 |
| Special environment | 287 | 21 | 0 | 214 |
| Scope unresolved | 0 | 0 | 0 | 0 |

In particular, **1,426 core-component cases have no execution result**. The 802-case selection cannot be presented as complete core coverage. Unexecuted authority/state/repair tests, real backends and browser behavior remain independent-review questions. Independent static review found no public CLI/Dashboard path to `deliver()`; its 52 historical component observations do not qualify a supported delivery service. A historical label or a fixture pass does not close them.

## Independent review and short macOS temporary paths

Stage labels describe archive-preparation/review rounds in November 2026, not product release versions. In this file "independent review" and "independent reproduction" name a separate preparation round working in its own context. They are not a statement that a third party reviewed or approved the code; the README's Evidence table lists the reviews that exist and what they are not. The Stage 2.2/2.3 counts below are historical preparation evidence. Stage 3 independently reproduced the public `archive-tests.mjs core` selection: the first full invocation passed 801/802; its one Unix-socket-path failure was resolved by rerunning the affected 23-case PA-8 file with a short TMPDIR, all 23 passing. Thus all 802 distinct selected cases have independent reproduction evidence across those invocations; this is not 825 distinct tests or a new Stage 3.1 full run.

On macOS, Unix-domain socket paths have a small byte budget (the independent review encountered the 104-byte limit). Use a short private TMPDIR before invoking the public recipe:

```sh
umask 077
ARCHIVE_SHORT_TMP="$(mktemp -d /tmp/aa.XXXXXX)"
chmod 700 "$ARCHIVE_SHORT_TMP"
TMPDIR="$ARCHIVE_SHORT_TMP" node scripts/archive-tests.mjs core
```

All 1,426 core-component cases without execution results remain so; all 21 original browser-startup failures remain unverified. The independent reproduction does not close any of the five historical P0 concerns or establish real-provider/production safety. Stage 3.1 runs only changed-copy/entry regressions, type checking, build and package checks, recorded separately from inherited evidence. The rendered-browser assertions were updated to require the corrected Judge qualification but were not claimed as rerun.

## Reproduction from a disposable full source copy

The npm runtime tar does not contain source tests or the source-only harness. Use the full source candidate, Node.js 22.22.0/npm 10.9.4 (the measured host), and a POSIX host with native `/usr/bin/true`. Node.js 20 is the declared project minimum, not a newly verified host matrix.

```sh
umask 077
npm ci --ignore-scripts
npm run typecheck
npm run build
node scripts/archive-tests.mjs core --list
node scripts/archive-tests.mjs core
```

The harness checks selected test-file hashes against `archive-test-plan.json`, creates 0700 temporary HOME/TMPDIR and output directories, and shadows model CLI names with inert native `/usr/bin/true` aliases. It does not supply credentials, call a real model, upload artifacts, push or publish. Tests use their existing injected transports/native fixtures. The harness refuses nonempty unmarked `.aegis` state: use a disposable source copy, not an active project. Raw logs and JSON remain in the printed private temporary directory.

Additional bounded recipes:

```sh
node scripts/archive-tests.mjs entry
node scripts/archive-tests.mjs boundaries
node scripts/archive-tests.mjs failure-context
node scripts/archive-tests.mjs pending-dashboard
node scripts/archive-tests.mjs pending-transcript
node scripts/archive-tests.mjs counterfactual --script-blocker
```

The last command is a **negative environment control** expected to report seven failures; the harness returns the actual Vitest exit code. `pending-dashboard` needs permission to inspect the test server's children with `ps`; do not weaken the process assertions when that permission is unavailable. The measured browser failures need a working isolated Chrome/DevTools environment; this round did not repeat them.

For one retained file, the exact matrix path can be used, for example:

```sh
node scripts/archive-tests.mjs --file src/policy-source-verify.test.ts --list
```

Removing `--list` executes that file; it does not mean this record already tested it. No all-suite shortcut is provided by this harness. The original `npm test` remains unchanged. Host/compiler/signal/browser dependencies must be reported rather than patched into success. No real provider qualification follows from a fake native role or CLI alias.

## Five historical critical concerns

All five original concerns in KNOWN_LIMITATIONS.md remain unresolved: recovery bypassing audit, Judge results not necessarily gating completion, Judge read-tool permissions, undetected HMAC-log tail truncation, and approval not binding the target workspace. Passing workspace/Judge/audit regressions verifies their individual assertions only. It does not repair, waive, independently reproduce or close those five concerns.

## Complete file inventory

The primary file scope below is refined by the two historical opt-in case exceptions noted above. `Stage 2.2 P/F/S/I/N` means passed/failed/skipped/started-but-unfinished/not-started in that single bounded attempt. `Fresh P/F` is Stage 2.3 positive-fixture execution only; zero means not freshly executed, not a pass. Earlier diagnostic results and full per-case classifications are preserved separately in the private delivery evidence. Source hashes, group membership and patterns are in `archive-test-plan.json`.

| Test file | Primary scope | Cases | Stage 2.2 P/F/S/I/N | Fresh P/F | Safety-sensitive | Contract reason |
|---|---|---:|---|---|---|---|
| `src/absence-collapse.test.ts` | core component | 13 | 0/0/0/0/13 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/acceptance-record.test.ts` | core component | 52 | 52/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/adr-007-governance-surface.test.ts` | core component | 7 | 0/0/0/0/7 | 0/0 | yes | static allowlist of actual governance writers; current UI authority boundary |
| `src/agent-invocation.test.ts` | core component | 2 | 0/0/0/0/2 | 0/0 | case-dependent | invocation authority and no-tool envelopes used by retained workflow |
| `src/alignment-scorer.test.ts` | historical experiment | 11 | 0/0/0/0/11 | 0/0 | case-dependent | merge/MoA experiment, not completed general multi-agent capability |
| `src/anchor-alias-policy.test.ts` | special environment | 27 | 0/0/0/0/27 | 0/0 | yes | browser/native backend/OS environment required |
| `src/anchor-chain-retention.test.ts` | core component | 5 | 0/0/0/0/5 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/approval-gate.test.ts` | selected core | 19 | 0/0/0/0/19 | 19/0 | yes | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/approval-ledger.test.ts` | selected core | 15 | 0/0/0/0/15 | 15/0 | yes | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/assignment/boundary.test.ts` | core component | 5 | 0/0/0/0/5 | 0/0 | case-dependent | locks existing runtime routes without adding model authority |
| `src/assignment/engine.test.ts` | historical experiment | 33 | 33/0/0/0/0 | 0/0 | yes | retired interface or unqualified research feature |
| `src/assignment/evidence.test.ts` | core component | 41 | 41/0/0/0/0 | 0/0 | case-dependent | pins catalog/assignment identity recorded in current audit projection |
| `src/assignment/policy-integration.test.ts` | core component | 22 | 0/0/0/0/22 | 0/0 | yes | selection cannot bypass existing PolicyGate authority |
| `src/assignment/types.test.ts` | historical experiment | 9 | 0/0/0/0/9 | 0/0 | yes | retired interface or unqualified research feature |
| `src/audit-canon-compat.test.ts` | core component | 54 | 54/0/0/0/0 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/audit-child-contracts.test.ts` | selected core | 7 | 0/0/0/0/7 | 7/0 | yes | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/audit-log-concurrent-append.test.ts` | selected core | 18 | 0/0/0/0/18 | 18/0 | yes | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/audit-log-keyfile-warning.test.ts` | core component | 5 | 0/0/0/0/5 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/audit-log.test.ts` | selected core | 58 | 58/0/0/0/0 | 58/0 | yes | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/audit-repair-faults.test.ts` | core component | 1 | 0/0/0/0/1 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/audit-repair.test.ts` | core component | 2 | 0/0/0/0/2 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/autonomy-config.test.ts` | historical experiment | 13 | 0/0/0/0/13 | 0/0 | case-dependent | retired interface or unqualified research feature |
| `src/autonomy.test.ts` | historical experiment | 53 | 0/0/0/0/53 | 0/0 | yes | retired interface or unqualified research feature |
| `src/batch-approval.test.ts` | historical experiment | 12 | 0/0/0/0/12 | 0/0 | yes | retired interface or unqualified research feature |
| `src/bin-autonomy.test.ts` | historical experiment | 7 | 0/0/0/0/7 | 0/0 | yes | retired interface or unqualified research feature |
| `src/bin-canvas.test.ts` | core component | 20 | 20/0/0/0/0 | 0/0 | case-dependent | local Dashboard canvas HTTP/SSE projection |
| `src/bin-cli.test.ts` | core component | 11 | 0/0/0/0/11 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-cost-summary.test.ts` | core component | 4 | 0/0/0/0/4 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-acceptance-api.test.ts` | core component | 6 | 6/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-body-limit.test.ts` | core component | 4 | 0/0/0/0/4 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-canvas-plan-api.test.ts` | core component | 1 | 0/0/0/0/1 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-checkpoints.test.ts` | core component | 11 | 0/0/0/0/11 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-cli.test.ts` | core component | 3 | 0/0/0/0/3 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-cs05-corrective.test.ts` | core component | 13 | 0/0/0/0/13 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-cs05-cs07-cs08.test.ts` | core component | 20 | 20/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-cs07-corrective.test.ts` | core component | 14 | 14/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-cs07-detail-final.test.ts` | core component | 14 | 14/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-detail-run-binding.test.ts` | core component | 2 | 0/0/0/0/2 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-execution-id.test.ts` | core component | 43 | 0/0/0/0/43 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-graph-api.test.ts` | core component | 30 | 30/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-human-governance.test.ts` | core component | 8 | 8/0/0/0/0 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-idle-shutdown.test.ts` | core component | 4 | 0/0/0/0/4 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-p4h.test.ts` | core component | 2 | 0/0/0/0/2 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-plan-api.test.ts` | core component | 3 | 0/0/0/0/3 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-project-resolution.test.ts` | core component | 6 | 0/0/0/0/6 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-provider-settings.test.ts` | core component | 1 | 0/0/0/0/1 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-realtime.test.ts` | core component | 9 | 0/0/0/0/9 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-run-api.test.ts` | core component | 29 | 25/0/0/4/0 | 4/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-run-create.test.ts` | core component | 14 | 14/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-security.test.ts` | core component | 5 | 0/0/0/0/5 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-spec-confirm.test.ts` | core component | 9 | 9/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-spec-reply.test.ts` | core component | 10 | 10/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard-stay-open.test.ts` | core component | 9 | 0/0/0/0/9 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-dashboard.test.ts` | core component | 22 | 22/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-decompose.test.ts` | core component | 5 | 0/0/0/0/5 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-governance-status.test.ts` | core component | 7 | 0/0/0/0/7 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/bin-memory.test.ts` | historical experiment | 6 | 0/0/0/0/6 | 0/0 | case-dependent | retired interface or unqualified research feature |
| `src/bin-pattern-lookup-split.test.ts` | historical experiment | 3 | 0/0/0/0/3 | 0/0 | case-dependent | retired interface or unqualified research feature |
| `src/bin-policy-sign.test.ts` | core component | 4 | 0/0/0/0/4 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/bin-resume.test.ts` | historical experiment | 4 | 0/0/0/0/4 | 0/0 | case-dependent | retired interface or unqualified research feature |
| `src/bin-serve.test.ts` | core component | 2 | 0/0/0/0/2 | 2/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-spec-reply.test.ts` | core component | 11 | 0/0/0/0/11 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-spec.test.ts` | core component | 12 | 0/0/0/0/12 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-verify-chain-repair.test.ts` | core component | 5 | 0/0/0/0/5 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/bin-workspace.test.ts` | historical experiment | 18 | 0/0/0/0/18 | 0/0 | yes | retired interface or unqualified research feature |
| `src/browser-checkpoint-freshness.test.ts` | special environment | 5 | 0/5/0/0/0 | 0/0 | case-dependent | browser/native backend/OS environment required |
| `src/browser-live-convergence.test.ts` | special environment | 7 | 0/7/0/0/0 | 0/0 | case-dependent | browser/native backend/OS environment required |
| `src/cancellation-parity.test.ts` | core component | 2 | 0/0/0/0/2 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/cancellation.test.ts` | core component | 14 | 14/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/canvas-state.test.ts` | core component | 31 | 31/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/capability-profile.test.ts` | core component | 6 | 0/0/0/0/6 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/checkpoint-resume.test.ts` | historical experiment | 6 | 0/0/0/0/6 | 0/0 | yes | retired interface or unqualified research feature |
| `src/checkpoint-store.test.ts` | core component | 13 | 0/0/0/0/13 | 0/0 | case-dependent | retained checkpoint storage/diagnostic data, not resume authorization |
| `src/claude-api-executor.test.ts` | historical experiment | 19 | 0/0/0/0/19 | 0/0 | yes | legacy direct-API experiment with mocked HTTP, not governed-run authentication |
| `src/cleanup-ordering.test.ts` | core component | 4 | 0/0/0/0/4 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/codex-cli-adapter.test.ts` | special environment | 21 | 0/0/0/0/21 | 0/0 | case-dependent | native fake-process timeout fixture and offline protocol; not real Codex |
| `src/codex-native-profile.test.ts` | special environment | 23 | 23/0/0/0/0 | 0/0 | case-dependent | browser/native backend/OS environment required |
| `src/codex-worker-e2e.test.ts` | special environment | 12 | 12/0/0/0/0 | 0/0 | case-dependent | browser/native backend/OS environment required |
| `src/consistency-checker.test.ts` | core component | 13 | 0/0/0/0/13 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/corrective-security.test.ts` | core component | 35 | 35/0/0/0/0 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/cost-ledger.test.ts` | core component | 9 | 0/0/0/0/9 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/cost-summary.test.ts` | core component | 13 | 0/0/0/0/13 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/cvc1-planned-task-verification.test.ts` | core component | 21 | 21/0/0/0/0 | 0/0 | case-dependent | current verification coverage must owe all planned tasks |
| `src/dashboard-approval-layout.test.ts` | core component | 4 | 0/0/0/0/4 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/dashboard-collaboration-ui.test.ts` | core component | 20 | 0/0/0/0/20 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/dashboard-dag-interaction.test.ts` | core component | 57 | 57/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/dashboard-new-run-ui.test.ts` | core component | 19 | 0/0/0/0/19 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/dashboard-operator-identity-ui.test.ts` | core component | 59 | 59/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/dashboard-provider-settings.test.ts` | core component | 16 | 0/0/0/0/16 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/dashboard-rejection-truthfulness.test.ts` | core component | 42 | 42/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/dashboard-spec-reply-ui.test.ts` | core component | 30 | 30/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/dashboard-state.test.ts` | core component | 68 | 68/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/dashboard-unsupported-surface.test.ts` | core component | 8 | 0/0/0/0/8 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/decision-store.test.ts` | core component | 7 | 0/0/0/0/7 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/decomposer-parse-validation.test.ts` | core component | 28 | 0/0/0/0/28 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/decomposer-selection.test.ts` | core component | 18 | 0/0/0/0/18 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/decomposer.test.ts` | core component | 46 | 46/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/deepseek-acp-adapter.test.ts` | special environment | 60 | 60/0/0/0/0 | 0/0 | case-dependent | native ACP fixture protocol; not DeepSeek vendor binary |
| `src/deepseek-acp-config.test.ts` | core component | 37 | 0/0/0/0/37 | 0/0 | case-dependent | offline experimental-worker configuration validation; no live vendor claim |
| `src/deepseek-native-profile.test.ts` | special environment | 58 | 58/0/0/0/0 | 0/0 | case-dependent | browser/native backend/OS environment required |
| `src/delegation-claude-surface.test.ts` | core component | 6 | 0/0/0/0/6 | 0/0 | case-dependent | boundary of experimental bounded delegation, not general recursion |
| `src/delegation-claude-tier.test.ts` | core component | 26 | 0/0/0/0/26 | 0/0 | case-dependent | default-off delegation policy validation and no implicit authority |
| `src/delegation-grant.test.ts` | core component | 23 | 0/0/0/0/23 | 0/0 | case-dependent | bounded delegation grant validation remains a current safety contract |
| `src/delegation.test.ts` | core component | 64 | 64/0/0/0/0 | 0/0 | case-dependent | bounded delegation lifetime and cancellation contracts |
| `src/deliverable-authority.test.ts` | core component | 27 | 0/0/0/0/27 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/delivery-adapters.test.ts` | historical experiment | 52 | 52/0/0/0/0 | 0/0 | yes | retained file/Git/callback research adapter; independent static review found no caller of deliver() from the public CLI/Dashboard; no supported delivery workflow |
| `src/doctor.test.ts` | core component | 16 | 0/0/0/0/16 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/dsh-profile.test.ts` | special environment | 71 | 71/0/0/0/0 | 0/0 | case-dependent | browser/native backend/OS environment required |
| `src/e2e.test.ts` | historical experiment | 31 | 31/0/0/0/0 | 0/0 | yes | historical v1 Ship label; source itself uses injected I/O and cannot qualify current live release |
| `src/env-config.test.ts` | core component | 11 | 0/0/0/0/11 | 0/0 | case-dependent | deterministic environment helper behavior, not credential qualification |
| `src/execute-node-enforcement.test.ts` | selected core | 40 | 40/0/0/0/0 | 40/0 | case-dependent | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/execute-node-model-source.test.ts` | core component | 12 | 0/0/0/0/12 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/execute-node.test.ts` | core component | 45 | 45/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/execution-id.test.ts` | core component | 62 | 0/0/0/0/62 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/execution-resumed-events.test.ts` | historical experiment | 5 | 0/0/0/0/5 | 0/0 | yes | retired interface or unqualified research feature |
| `src/executor-authority-binding.test.ts` | selected core | 28 | 27/1/0/0/0 | 28/0 | yes | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/executor-format-env-authority.test.ts` | selected core | 22 | 22/0/0/0/0 | 22/0 | yes | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/executor-identity.test.ts` | selected core | 47 | 47/0/0/0/0 | 47/0 | yes | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/executor-prespawn-revalidation.test.ts` | selected core | 26 | 26/0/0/0/0 | 26/0 | yes | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/f5-a0-cli-copy.test.ts` | core component | 4 | 0/0/0/0/4 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/f5-a0-identity.test.ts` | core component | 183 | 183/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/f8-claude-2-1-201.test.ts` | special environment | 18 | 0/0/0/0/18 | 0/0 | case-dependent | browser/native backend/OS environment required |
| `src/f8-claude-caller.test.ts` | special environment | 16 | 0/0/0/0/16 | 0/0 | case-dependent | browser/native backend/OS environment required |
| `src/f8-ext-corrective.test.ts` | core component | 210 | 210/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/f8-rendered-task-panel.test.ts` | special environment | 10 | 1/9/0/0/0 | 0/0 | case-dependent | browser/native backend/OS environment required |
| `src/f8-stream-leak-matrix.test.ts` | special environment | 50 | 4/0/0/1/45 | 1/0 | case-dependent | browser/native backend/OS environment required |
| `src/f8-tool-action-evidence.test.ts` | core component | 44 | 44/0/0/0/0 | 44/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/f8-tool-ledger.test.ts` | core component | 123 | 122/0/1/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/final-product-experience.test.ts` | core component | 36 | 36/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/final-truth-live.test.ts` | core component | 7 | 7/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/final-truth-state.test.ts` | core component | 28 | 28/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/g1-corrective-r2.test.ts` | core component | 20 | 0/0/0/0/20 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/g1-corrective-r3.test.ts` | selected core | 13 | 8/5/0/0/0 | 13/0 | case-dependent | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/g3-dashboard-governance.test.ts` | core component | 4 | 0/0/0/0/4 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/g3-dashboard-ui.test.ts` | core component | 14 | 14/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/g4-attribution-integrity.test.ts` | core component | 4 | 0/0/0/0/4 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/g7-dashboard-ui.test.ts` | core component | 3 | 0/0/0/0/3 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/gated-task-approval.test.ts` | selected core | 28 | 0/28/0/0/0 | 28/0 | yes | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/governance-approval-resume.test.ts` | core component | 4 | 4/0/0/0/0 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/governance-contract-corrective.test.ts` | core component | 15 | 0/0/0/0/15 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/governance-plan-visibility.test.ts` | core component | 15 | 0/0/0/0/15 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/governance-view.test.ts` | core component | 7 | 0/0/0/0/7 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/harness-adapter.test.ts` | core component | 24 | 24/0/0/0/0 | 0/0 | case-dependent | current invocation/worker-dispatch authority with injected adapters |
| `src/harness-delegation-e2e.test.ts` | special environment | 25 | 25/0/0/0/0 | 0/0 | case-dependent | browser/native backend/OS environment required |
| `src/harness-handoff-e2e.test.ts` | special environment | 32 | 32/0/0/0/0 | 0/0 | case-dependent | browser/native backend/OS environment required |
| `src/harness-profile-matrix.test.ts` | special environment | 18 | 0/0/0/0/18 | 0/0 | case-dependent | browser/native backend/OS environment required |
| `src/harness-registry.test.ts` | core component | 23 | 0/0/0/0/23 | 0/0 | case-dependent | retained harness selection must respect supported routes |
| `src/human-governance.test.ts` | core component | 29 | 0/0/0/0/29 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/identity-predicate.test.ts` | core component | 11 | 0/0/0/0/11 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/invocation-provenance.test.ts` | core component | 2 | 0/0/0/0/2 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/judge-provenance-presentation.test.ts` | selected core | 17 | 0/0/0/0/17 | 17/0 | yes | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/keyed-mutex.test.ts` | core component | 6 | 0/0/0/0/6 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/llm-judge.test.ts` | selected core | 28 | 0/0/0/0/28 | 28/0 | yes | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/memory-agent.test.ts` | historical experiment | 46 | 46/0/0/0/0 | 0/0 | case-dependent | retired interface or unqualified research feature |
| `src/memory-context.test.ts` | historical experiment | 6 | 0/0/0/0/6 | 0/0 | case-dependent | retired interface or unqualified research feature |
| `src/memory-store.test.ts` | historical experiment | 14 | 0/0/0/0/14 | 0/0 | case-dependent | retired interface or unqualified research feature |
| `src/merge-agent.test.ts` | historical experiment | 16 | 0/0/0/0/16 | 0/0 | yes | retired interface or unqualified research feature |
| `src/moa-node.test.ts` | historical experiment | 6 | 0/0/0/0/6 | 0/0 | case-dependent | retired interface or unqualified research feature |
| `src/model-intelligence/catalog.test.ts` | historical experiment | 87 | 87/0/0/0/0 | 0/0 | yes | retired interface or unqualified research feature |
| `src/model-selection.test.ts` | historical experiment | 8 | 0/0/0/0/8 | 0/0 | case-dependent | retired interface or unqualified research feature |
| `src/model-tiering.test.ts` | historical experiment | 28 | 0/0/0/0/28 | 0/0 | case-dependent | retired interface or unqualified research feature |
| `src/node-capability-authority.test.ts` | core component | 9 | 0/0/0/0/9 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/node-context.test.ts` | core component | 10 | 0/0/0/0/10 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/node-control-events.test.ts` | core component | 5 | 0/0/0/0/5 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/node-execution-plan.test.ts` | core component | 28 | 0/0/0/0/28 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/omnigent-executor.test.ts` | historical experiment | 19 | 0/0/0/0/19 | 0/0 | yes | retired interface or unqualified research feature |
| `src/openai-executor.test.ts` | historical experiment | 12 | 0/0/0/0/12 | 0/0 | yes | legacy general multi-provider HTTP experiment with mocked streams |
| `src/operator-attribution.test.ts` | core component | 12 | 0/0/0/0/12 | 0/0 | case-dependent | recorded attribution is not authenticated enterprise identity |
| `src/orchestration-runtime.test.ts` | selected core | 43 | 15/28/0/0/0 | 0/0 | case-dependent | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/output-containment.test.ts` | core component | 56 | 56/0/0/0/0 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/output-read-binding.test.ts` | core component | 7 | 0/0/0/0/7 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/p4-authority-closure.test.ts` | core component | 3 | 0/0/0/0/3 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/p4-decision-integrity.test.ts` | core component | 12 | 0/0/0/0/12 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/p4-historical-compat.test.ts` | core component | 17 | 17/0/0/0/0 | 0/0 | case-dependent | current read-side must not upgrade old evidence into authority |
| `src/p4-learning-eligibility.test.ts` | historical experiment | 22 | 0/0/0/0/22 | 0/0 | yes | learning/eligibility experiment; eligibility safety assertions remain binding |
| `src/p4-truthfulness.test.ts` | core component | 11 | 0/0/0/0/11 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/pa1-cli-authority-surface.test.ts` | core component | 11 | 0/0/0/0/11 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/pa4-private-alpha-onboarding.test.ts` | core component | 32 | 32/0/0/0/0 | 32/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/pa8-artifact-verification.test.ts` | selected core | 23 | 23/0/0/0/0 | 23/0 | case-dependent | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/pa8-corrective-subject-projection.test.ts` | core component | 3 | 0/0/0/0/3 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/pa9-release-surface.test.ts` | core component | 20 | 0/0/0/0/20 | 20/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/pa9-runtime-surface.test.ts` | selected core | 15 | 13/2/0/0/0 | 15/0 | case-dependent | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/pattern-extractor.test.ts` | historical experiment | 22 | 0/0/0/0/22 | 0/0 | yes | retired interface or unqualified research feature |
| `src/pattern-store-resilience.test.ts` | historical experiment | 3 | 0/0/0/0/3 | 0/0 | case-dependent | retired interface or unqualified research feature |
| `src/pattern-store-sharing.test.ts` | historical experiment | 9 | 0/0/0/0/9 | 0/0 | case-dependent | retired interface or unqualified research feature |
| `src/pattern-store-split.test.ts` | historical experiment | 11 | 0/0/0/0/11 | 0/0 | case-dependent | retired interface or unqualified research feature |
| `src/pattern-store.test.ts` | historical experiment | 17 | 0/0/0/0/17 | 0/0 | case-dependent | retired interface or unqualified research feature |
| `src/persisted-state-atomicity.test.ts` | core component | 32 | 0/0/0/0/32 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/plan-approval-gate.test.ts` | selected core | 11 | 0/0/0/0/11 | 11/0 | yes | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/plan-approval-parity.test.ts` | selected core | 7 | 7/0/0/0/0 | 7/0 | yes | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/plan-approval.test.ts` | selected core | 36 | 0/0/0/0/36 | 36/0 | yes | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/plan-graph.test.ts` | core component | 48 | 48/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/plan-run-scoping.test.ts` | core component | 3 | 0/0/0/0/3 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/planner-contract.test.ts` | core component | 7 | 0/0/0/0/7 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/planner-feasibility.test.ts` | core component | 16 | 0/0/0/0/16 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/platform-capabilities-faults.test.ts` | special environment | 5 | 0/0/0/0/5 | 0/0 | case-dependent | browser/native backend/OS environment required |
| `src/platform-capabilities-production.test.ts` | special environment | 22 | 0/0/0/0/22 | 0/0 | case-dependent | browser/native backend/OS environment required |
| `src/platform-capabilities.test.ts` | special environment | 24 | 0/0/0/0/24 | 0/0 | case-dependent | browser/native backend/OS environment required |
| `src/policy-decision-guard.test.ts` | selected core | 81 | 81/0/0/0/0 | 81/0 | yes | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/policy-gate-alpha-a1.test.ts` | core component | 11 | 0/0/0/0/11 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/policy-gate-security.test.ts` | selected core | 26 | 0/0/0/0/26 | 26/0 | yes | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/policy-gate-selection.test.ts` | core component | 12 | 0/0/0/0/12 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/policy-gate.test.ts` | core component | 61 | 61/0/0/0/0 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/policy-source-binding.test.ts` | selected core | 29 | 29/0/0/0/0 | 29/0 | yes | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/policy-source-verify.test.ts` | core component | 11 | 0/0/0/0/11 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/pre-authority-mutation.test.ts` | core component | 11 | 0/0/0/0/11 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/pregraph-policy-authority.test.ts` | selected core | 5 | 0/0/0/0/5 | 5/0 | yes | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/pricing.test.ts` | core component | 16 | 0/0/0/0/16 | 0/0 | case-dependent | recorded/static cost-table matching, not current vendor price or billing evidence |
| `src/project-check-e2e.test.ts` | core component | 8 | 0/0/0/0/8 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/project-check.test.ts` | core component | 37 | 0/0/0/0/37 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/project-commands.test.ts` | core component | 25 | 0/0/0/0/25 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/project-context.test.ts` | core component | 27 | 0/0/0/0/27 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/protected-cleanup.test.ts` | core component | 27 | 0/0/0/0/27 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/provider-registry.test.ts` | core component | 24 | 0/0/0/0/24 | 0/0 | case-dependent | registry lookup contract, not general provider execution qualification |
| `src/quality-score.test.ts` | core component | 16 | 0/0/0/0/16 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/quality-scorer.test.ts` | core component | 31 | 31/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/r3-managed-chain.test.ts` | core component | 14 | 14/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/r3-output-contract.test.ts` | core component | 4 | 0/0/0/0/4 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/recursive-orchestration.test.ts` | historical experiment | 33 | 33/0/0/0/0 | 0/0 | yes | retired interface or unqualified research feature |
| `src/remediation.test.ts` | core component | 15 | 0/0/0/0/15 | 0/0 | case-dependent | recorded recommendations, not proof of a safety fix |
| `src/replay-engine.test.ts` | core component | 33 | 33/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/required-capability-ceiling.test.ts` | core component | 11 | 0/0/0/0/11 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/reviewer-assignment.test.ts` | core component | 5 | 0/0/0/0/5 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/run-admission-cross-process.test.ts` | core component | 1 | 0/0/0/0/1 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/run-admission.test.ts` | core component | 15 | 0/0/0/0/15 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/run-goal.test.ts` | core component | 4 | 0/0/0/0/4 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/run-graph-goal-binding.test.ts` | core component | 4 | 0/0/0/0/4 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/run-lifecycle-integration.test.ts` | selected core | 12 | 9/3/0/0/0 | 12/0 | case-dependent | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/run-store-security.test.ts` | core component | 18 | 0/0/0/0/18 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/run-store.test.ts` | core component | 34 | 0/0/0/0/34 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/scheduler.test.ts` | core component | 45 | 0/0/0/0/45 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/scope-validator.test.ts` | core component | 12 | 0/0/0/0/12 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/semantic-integrity-round2.test.ts` | core component | 8 | 0/0/0/0/8 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/serve-handler-cs01.test.ts` | historical experiment | 15 | 0/0/0/0/15 | 0/0 | yes | retired interface or unqualified research feature |
| `src/serve-handler.test.ts` | historical experiment | 38 | 24/14/0/0/0 | 38/0 | yes | retired interface or unqualified research feature |
| `src/spec-agent.test.ts` | core component | 15 | 0/0/0/0/15 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/spec-audit-events.test.ts` | core component | 6 | 0/0/0/0/6 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/spec-confirm-binding.test.ts` | selected core | 9 | 0/0/0/0/9 | 9/0 | case-dependent | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/spec-confirm.test.ts` | core component | 11 | 0/0/0/0/11 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/spec-reply.test.ts` | selected core | 15 | 1/14/0/0/0 | 15/0 | case-dependent | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/spec-state.test.ts` | core component | 31 | 0/0/0/0/31 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/spec-trigger.test.ts` | core component | 21 | 0/0/0/0/21 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/static-audit-corrective.test.ts` | core component | 13 | 0/0/0/0/13 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/strategy-adapter-p4.test.ts` | historical experiment | 3 | 0/0/0/0/3 | 0/0 | case-dependent | retired interface or unqualified research feature |
| `src/strategy-adapter.test.ts` | historical experiment | 17 | 0/0/0/0/17 | 0/0 | yes | retired interface or unqualified research feature |
| `src/subagent-bridge-cli-executor.test.ts` | core component | 25 | 0/0/0/0/25 | 0/0 | yes | offline child/stdin/lifecycle behavior with fake local CLI; no provider credentials |
| `src/subagent-bridge-learning.test.ts` | historical experiment | 6 | 0/0/0/0/6 | 0/0 | yes | retired interface or unqualified research feature |
| `src/subagent-bridge-multiagent.test.ts` | historical experiment | 15 | 15/0/0/0/0 | 0/0 | yes | retired interface or unqualified research feature |
| `src/subagent-bridge-omnigent.test.ts` | historical experiment | 7 | 0/0/0/0/7 | 0/0 | yes | retired interface or unqualified research feature |
| `src/subagent-bridge-pipeline.test.ts` | core component | 15 | 15/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/subagent-bridge-policy.test.ts` | core component | 13 | 0/0/0/0/13 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/subagent-bridge-split-pattern.test.ts` | core component | 5 | 0/0/0/0/5 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/subagent-bridge-strategy.test.ts` | historical experiment | 4 | 0/0/0/0/4 | 0/0 | case-dependent | retired interface or unqualified research feature |
| `src/subagent-bridge-token-tracking.test.ts` | core component | 11 | 0/0/0/0/11 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/subagent-bridge-unknown-type.test.ts` | core component | 1 | 0/0/0/0/1 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/subagent-bridge.test.ts` | core component | 17 | 0/0/0/0/17 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/tool-action-e2e.test.ts` | special environment | 1 | 0/0/0/0/1 | 0/0 | case-dependent | compiled native role fixture for every Planner/Worker/Judge role; OS/compiler fixture required |
| `src/verification-state.test.ts` | selected core | 29 | 0/0/0/0/29 | 29/0 | case-dependent | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/workspace-approval-binding.test.ts` | selected core | 21 | 11/10/0/0/0 | 21/0 | yes | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/workspace-authority.test.ts` | selected core | 22 | 0/0/0/0/22 | 22/0 | yes | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/worktree-manager.test.ts` | historical experiment | 23 | 0/0/0/0/23 | 0/0 | case-dependent | retired interface or unqualified research feature |
| `src/wp1a-trust-truthfulness.test.ts` | core component | 36 | 35/0/1/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/wp2-cost-truthfulness.test.ts` | selected core | 52 | 50/2/0/0/0 | 0/0 | case-dependent | explicit acceptance set: authority/approval/target/Judge/audit and material failure contexts |
| `src/wp3-continuation-residuals.test.ts` | core component | 133 | 133/0/0/0/0 | 0/0 | case-dependent | retained local workflow/inspection/evidence/component regression |
| `src/wp3-lifecycle-approval-truthfulness.test.ts` | core component | 44 | 44/0/0/0/0 | 0/0 | yes | retained local workflow/inspection/evidence/component regression |
| `src/wp3-r5-rendered-header.test.ts` | special environment | 17 | 0/0/0/0/17 | 0/0 | case-dependent | browser/native backend/OS environment required |
