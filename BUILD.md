# Build and verification

Node.js 20 or newer is declared; npm and registry access or a prepared cache are needed. From a disposable copy:

```sh
npm ci --ignore-scripts
npm run typecheck
npm run build
```

Tests use `npm test`; the suite includes integration-style tests and may need a controlled environment. No all-suite passing claim is made. `npm run demo:smoke` uses test substitutes and is not a real-model or end-to-end security verification. Never supply real provider credentials to unreviewed tests.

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

Use [ARCHIVE_TEST_MATRIX.md](ARCHIVE_TEST_MATRIX.md) and `archive-test-plan.json` from the full source candidate for exact selections, hashes, prerequisites and evidence provenance. `node scripts/archive-tests.mjs core` runs the 802-case selected core set in an isolated offline fixture environment; `--list` lists without running. The npm runtime tar carries the matrix for context but intentionally omits the source test harness and source tests.

Stage 2.3 freshly passed 848 unique directed cases (809 core, 38 historical Serve, 1 transcript case). Another 95 core observations are carried unchanged from Stage 2.2, not new runs. Negative environment controls and restricted `ps` observations remain recorded failures in their own contexts. Browser and broader core coverage remain incomplete. Do not interpret the selected set as all core tests or full-suite success.
