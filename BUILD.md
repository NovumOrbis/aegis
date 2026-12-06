# Build and verification

The current result is under [November 2026 complete offline run](#november-2026-complete-offline-run). The Stage 2.2 and Stage 2.3 sections before it are kept as the historical record of earlier preparation rounds.

Node.js 20 or newer is declared; npm and registry access or a prepared cache are needed. Everything recorded in this file was run on macOS unless a paragraph says otherwise. macOS is the only verified platform; Linux was tried once (see "Linux overlayfs" below) and is not supported; native Windows is not supported and nothing here was run on it. The isolated harness stops on Windows, and on any host without `/usr/bin/true`, before it starts a test. `.gitattributes` keeps every file LF on checkout so that the test-source hashes in `archive-test-plan.json` match on a Windows checkout too; that makes the hashes comparable and does not make the tests runnable there. See [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md#platforms).

The package has no runtime dependencies. On 18 November 2026 `npm audit --omit=dev` reported no advisory and `npm audit` reported advisories against 11 development packages (3 high, 8 moderate; the count depends on the npm version and the day). They concern the test and lint tools, which are installed only by `npm ci`; nothing was upgraded.

From a disposable copy:

```sh
npm ci --ignore-scripts
npm run typecheck
npm run build
```

Tests: the recommended entry is the isolated harness, `node scripts/archive-tests.mjs <group>` (named groups only; `--list` prints a selection without running it). It puts inert stand-ins for `claude`, `codex`, `dsh`, `deepseek` and `aider` first on `PATH` and uses a private `HOME` and `TMPDIR`. Plain `npm test` runs the whole suite but inherits the host `PATH`, `HOME` and environment; use it only where no real agent CLI is installed and logged in, or wrap it as shown under "November 2026 complete offline run" below. `npm run demo:smoke` uses test substitutes and is not a real-model or end-to-end security verification. Never supply real provider credentials to unreviewed tests.

Stage 2.1 passed type checking, a clean runtime build, 141 selected offline tests, and 66 curation-compatibility tests. Build first: CLI checks load the compiled engine. Source tests remain in the candidate and are type-checked; the runtime build excludes `*.test.ts` and clears stale output. No full-suite passing claim is made.

Build before `npm pack --ignore-scripts`; the runtime package includes executable modules, declarations/maps, launchers, dashboard and notices. Compiled tests are excluded. This is local inspection, not publication.

The selected checks and the curation-compatibility checks can be reproduced after building:

```sh
mkdir -p .aegis
npm exec -- vitest run --no-file-parallelism src/plan-graph.test.ts src/scheduler.test.ts src/decision-store.test.ts src/consistency-checker.test.ts src/decomposer-parse-validation.test.ts
npm exec -- vitest run --no-file-parallelism src/bin-serve.test.ts src/pa9-release-surface.test.ts src/f8-tool-action-evidence.test.ts
```

## Stage 2.2 bounded verification

The PA-4 documentation contract now follows the Historical Research Archive; its runtime and Dashboard checks remain unchanged. All 32 PA-4 tests and the prior 207 selected tests passed. See HISTORY.md for each retired Private Alpha document-layout assertion and its current safety-topic mapping.

One full candidate attempt was limited to 600 seconds and ended at that boundary. A separate collection-only inventory found 5,682 cases across 266 files. The attempt recorded 3,116 passes, 128 failures, 2 original opt-in historical-evidence skips, 5 started cases interrupted at the boundary and 2,431 cases not started. No new skip or todo was added. Only 84 files finished; complete-suite success is not established.

The test environment used a private HOME/TMPDIR and blocked real provider CLIs. Two injected-transport test files passed 95/95 with an inert native executable double instead of the script blockers, explaining 30 original failures without changing their recorded results. Browser startup deadlines and other unresolved assertions remain. This is a bounded engineering check, not provider, browser, production or security qualification. Detailed private validation records are outside the public source candidate.

## Stage 2.3 directed acceptance

Use [ARCHIVE_TEST_MATRIX.md](ARCHIVE_TEST_MATRIX.md) and `archive-test-plan.json` from the full source candidate for exact selections, hashes, prerequisites and evidence provenance. `node scripts/archive-tests.mjs core` runs the selected core set (802 cases at that time; 803 after the November 2026 fixes) in an isolated offline fixture environment; `--list` lists without running. The npm runtime tar carries the matrix for context but intentionally omits the source test harness and source tests.

Stage 2.3 freshly passed 848 unique directed cases (809 core, 38 historical Serve, 1 transcript case). Another 95 core observations are carried unchanged from Stage 2.2, not new runs. Negative environment controls and restricted `ps` observations remain recorded failures in their own contexts. Browser and broader core coverage remain incomplete. Do not interpret the selected set as all core tests or full-suite success.

## November 2026 complete offline run

The whole suite was run to completion, in isolation, five times in the first November rounds (on the unmodified candidate, after the November 2026 fixes, at the documentation close-out, after the unused D3 modules were removed from the dashboard and after the unreachable dashboard write handlers were removed) and four times more on 15 November 2026 (before and after the remediation port and consolidation, after the large functions were split, and at the final cleanup). The command (from the repository root, after `npm run build`):

```sh
umask 077
T="$(cd "$(mktemp -d /tmp/aa.XXXXXX)" && pwd -P)"; mkdir "$T/bin" "$T/home" "$T/tmp"
for n in claude codex deepseek dsh aider; do ln -s /usr/bin/true "$T/bin/$n"; done
env -i PATH="$T/bin:$(dirname "$(command -v node)"):/usr/bin:/bin:/usr/sbin:/sbin" HOME="$T/home" TMPDIR="$T/tmp" CI=1 NO_COLOR=1 \
  node node_modules/vitest/vitest.mjs run --no-file-parallelism \
  --exclude 'src/browser-*.test.ts' --exclude src/f8-rendered-task-panel.test.ts --exclude src/wp3-r5-rendered-header.test.ts
```

| Tree | Files | Cases | Passed | Failed | Skipped |
|---|---:|---:|---:|---:|---:|
| Candidate before the fixes | 262 | 5,643 | 5,641 | 0 | 2 |
| After the November 2026 fixes | 266 | 5,678 | 5,676 | 0 | 2 |
| Documentation close-out (same code as the row above; documents and the package description changed) | 266 | 5,678 | 5,675 | 1 | 2 |
| After removing the unused D3 modules (`bin/dashboard.html` and six dashboard test files changed) | 266 | 5,678 | 5,676 | 0 | 2 |
| After removing the handlers behind the dashboard's disabled write routes (`bin/aegis-dashboard.js`, `bin/aegis.js` and `src/serve-handler.ts` changed; no test file changed) | 266 | 5,678 | 5,676 | 0 | 2 |
| 15 November 2026: before the engineering remediation port (this tree's baseline, rerun) | 266 | 5,678 | 5,675 | 1 | 2 |
| 15 November 2026: after the remediation port and the consolidation | 264 | 5,628 | 5,626 | 0 | 2 |
| 15 November 2026: after splitting the large functions | 264 | 5,628 | 5,625 | 1 | 2 |
| 15 November 2026: final (failed-run exit status, `--open` stand-in, multi-worker strategies removed) | 258 | 5,547 | 5,545 | 0 | 2 |
| 16 November 2026: legacy cleanup (unused direct-API executors and the disabled checkpoint resume removed; 41 cases of that code removed) | 255 | 5,506 | 5,504 | 0 | 2 |
| 16 November 2026: review corrections (`77f929d`; 12 regression cases added to four existing files) | 255 | 5,518 | 5,516 | 0 | 2 |
| 16 November 2026: second set of review corrections (`6b9d9b8`; 15 regression cases added to eight existing files) | 255 | 5,533 | 5,531 | 0 | 2 |
| 16 November 2026: final contract corrections (`ab43c52`; 27 more cases in four existing files) | 255 | 5,560 | 5,558 | 0 | 2 |
| 16 November 2026: policy root value (a policy file whose root is not an object is rejected; 6 more cases) | 255 | 5,566 | 5,564 | 0 | 2 |
| 16 November 2026: workspace generation and audit lock handover (`d8abe94`; three new files, 20 more cases), on macOS | 258 | 5,586 | 5,584 | 0 | 2 |

**Linux overlayfs, 16 November 2026.** The same harness was run once on Linux (kernel 6.8, Node 22.23, an unprivileged user, checkout and `TMPDIR` both on overlayfs), a filesystem that gives a directory or file re-created at a path the inode number of the one just removed. The tree of `0ac497f` gave 255 files, 5,566 cases, 5,536 passed, 21 failed, 9 skipped. The tree of `d8abe94` gave 258 files, 5,586 cases, 5,574 passed, 3 failed, 9 skipped. The three remaining failures also fail on `0ac497f` and are replacement checks outside workspace cleanup: `src/output-containment.test.ts` ("detects the root being replaced by a different directory", "revokes authority if the execution marker is replaced after open") and `src/anchor-alias-policy.test.ts` ("detects the alias TARGET being replaced"); see KNOWN_LIMITATIONS.md. The seven additional skips are cases that apply to macOS path aliases. An earlier run of `d8abe94` made while two other suites ran on the same host had three more failures, in `src/deepseek-acp-adapter.test.ts` (2) and `src/deepseek-native-profile.test.ts` (1); the run reported here was made alone. The macOS and Linux runs are separate runs and their counts are not combined.

The two skipped cases are the opt-in historical audit-log cases described in ARCHIVE_TEST_MATRIX.md. The four excluded files (39 cases) start a real Chrome browser and are not part of this run; browser behaviour remains unqualified. After the unused D3 modules were removed from the dashboard (November 2026), the four browser files were run on one macOS machine against a local headless Chrome with its own temporary profile, on the tree before and after the removal. Before: 35 of 39 passed; BROWSER-LIVE-05 failed an assertion and three of the five checkpoint-display cases timed out. After: the task panel passed 10 of 10; the rendered run header passed 12 of 17, its first five cases timing out while the shared browser and dashboard were starting, and passed 17 of 17 in a run whose local copy of the test added Chrome's `--use-mock-keychain` and `--password-store=basic` flags; live convergence passed 6 of 7 (BROWSER-LIVE-05 failed again); the checkpoint-display cases, which exercise a recovery display whose resume control is disabled, timed out in four or five of five, and in all five when repeated on the earlier tree. A first run of the header and task-panel files while other dashboards were running on the same machine timed out in all their cases. When the unreachable dashboard write handlers were removed, the four files were run once more on the same machine, before and after the removal, with the Chrome flags `--use-mock-keychain` and `--password-store=basic` added through a `CHROME_PATH` wrapper (the test files were not changed): 39 of 39 passed on both trees. These are observations of one machine, not a browser qualification. Several tests are timing-sensitive and can time out when the machine is under other load; run the suite on an otherwise idle machine. Per-file results of the run after the fixes (second row) are recorded in `archive-test-plan.json` (`remediation_full_run`).

**15 November 2026.** The baseline rerun's one failure was `src/deepseek-native-profile.test.ts` ("denies permission for an out-of-scope call and fails"); it passes in the final run and passed seven of seven times in isolation on both trees. The case count fell by 50: 134 cases left with removed or rewritten tests (the removed serve handler, approval gate, delivery adapters and two unused bridge methods, the implicit split and debate rules, and renamed cases) and 84 arrived (torn-tail recovery, state-projection parity, the exit-status contract, time-out termination and renamed cases); no case that exists in both runs went from passing to failing. In the final cleanup that case was made independent of the host: the dashboard accepts a test-only `AEGIS_BROWSER_OPENER` (absolute path) in place of `/usr/bin/open` or `/usr/bin/xdg-open`, and the test passes a stand-in that records the URL and asserts it was asked to open the loopback dashboard address once. Ten isolated re-runs passed ten times; the final full run has no failure. The multi-worker strategy removal took out 93 cases and added 12 (refusal and exit-status cases). Before that: the one failure after the function splits is that same third case of `src/bin-dashboard-idle-shutdown.test.ts`; rerun six times each, it failed three times on the untouched baseline and three times on the split tree. In repeated isolated runs on the untouched baseline and on this tree it failed about one time in three to one in two on both, for the reason given in the next paragraph. In one full run the A5 time-out case lost a start-up race (its stand-in was killed before it installed its signal handler, so the pid file was never written); its time-out budget was raised from 400ms to 2000ms and it now asserts that the stand-in started.

The one failure in the close-out run is the third case of `src/bin-dashboard-idle-shutdown.test.ts`. This paragraph describes that run and the trees before 15 November 2026; since the final cleanup of that day the case passes a stand-in opener and no longer opens a browser (see the paragraph above). At the time, that case started the dashboard with `--open`, and the dashboard then calls `/usr/bin/open` (macOS) or `/usr/bin/xdg-open` (Linux) by absolute path, which the stand-ins on `PATH` do not replace. On a desktop session this opens a tab in the default browser at a loopback address. If the tab connects before the shortened idle period ends, the server does not shut down and the case times out. The file was re-run on its own three times on the same code: it passed twice and failed once. The case is therefore dependent on the host, and the isolated run is not free of host side effects: it can open a browser tab. Run the suite in a session without a desktop browser to avoid both.

**Independent run of 5 December 2026 (reported, not a project run).** An independent reviewer ran the same selection on commit `d28ad53` on macOS 15 (arm64) with Node.js 22.22.0 inside a restricted sandbox, and reported these results, which are kept separate and are not merged into one total. First full run: 258 files, 5,586 cases, 5,570 passed, 14 failed, 2 skipped. All 14 failures were sandbox permission errors: 8 where `ps` could not be started and 6 where a test could not write under `/var/tmp`. Re-run of exactly those 14 cases with `ps` and `/var/tmp` allowed: 14 of 14 passed. First run of the `core` group through `scripts/archive-tests.mjs`: 30 files, 810 cases, 808 passed, 2 failed, both on timing thresholds in `src/audit-log-concurrent-append.test.ts` while another suite was running on the same machine; re-run of those 2 cases alone: 2 of 2 passed. The project's own runs above were made without that sandbox. The four browser files were not run in that review either.

Every case runs against stand-ins for the harnesses, planner and reviewer. A complete pass shows that Aegis's own control logic behaves as its tests expect; it shows nothing about model or harness behaviour, and it is not a provider, browser, production or security qualification. The earlier sections of this file and ARCHIVE_TEST_MATRIX.md are kept as the record of the preparation rounds that preceded this run.
