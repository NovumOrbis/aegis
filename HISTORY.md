# History

Independently developed over several months in 2026, Aegis originally envisioned multi-agent, multi-model and multi-harness work with human decisions and independent evidence. The Claude Code-only 0.6 pre-alpha was a stage-specific single-harness MVP. The v4 preview continued the broader multi-harness direction with limited experimental workers. Active development stopped in November 2026 as model autonomy and native harness capabilities improved, architectures converged, and maintenance and verification costs remained high. The repository is kept as an experimental reference implementation. See the README for related independent projects.

## Engineering history

The Git history of this repository was rebuilt in November 2026 from the private development history when the project was published: the June commits one by one, July to October as milestone commits, and the November audit commits one by one. The source trees are real and each commit carries the dates of the original work it stands for; private records were left out and a few files were sanitised. [docs/history/git-history.md](docs/history/git-history.md) describes how, and [docs/history/development-timeline.md](docs/history/development-timeline.md) tells the story of the project phase by phase.

## PA-4 archive migration

The source for this compatibility migration is the retained `src/pa4-private-alpha-onboarding.test.ts` as it stood in Stage 2.1, an earlier preparation round (that version of the file is not part of this repository). It is a test-source reference, not a republication of excluded private documents. Its six documentation cases are mapped below; runtime, CLI, doctor, governance and Dashboard checks remain active without weakened assertions.

| Historical assertion group | Archive disposition |
|---|---|
| Quick Start heading order, installation through live run/approval and inspection | The Private Alpha launch sequence is retired. README.md instead checks build-only reproduction and, since November 2026, publication-status invariants (at the time of this migration: paused status and pending independent review); live execution is not presented as qualified. |
| In-place target editing and absence of a workspace deliverable | Retained in README.md, ARCHITECTURE.md and KNOWN_LIMITATIONS.md. |
| Response-only versus historical declared-file verification; independent Git inspection | Retained in README.md, ARCHITECTURE.md and KNOWN_LIMITATIONS.md, without current/whole-workspace assurance. |
| API-key workaround prohibition and “No extra variables can be approved in this Alpha” | The API-key prohibition and child-environment safety boundary remain in README.md and SECURITY.md. The blanket Alpha wording is retired: the retained executor identity supports an explicit approved-environment binding, not arbitrary exported-variable authority. |
| A. Supported flow; B. Current safety boundaries; C. Known limitations; D. What not to do | The old four-part Private Alpha guide layout is retired. Topics map to README.md / ARCHITECTURE.md, SECURITY.md, KNOWN_LIMITATIONS.md and SECURITY.md / CONTRIBUTING.md respectively. No private guide is reintroduced. |
| Private Alpha demo sequence and Dashboard target/run-creation consistency | The demo sequence is retired. ARCHITECTURE.md retains a non-executing project-init example, in-place editing and local POST /api/runs scope; no demo success is claimed. |

The exact original test and its failure evidence are retained in the private records of that preparation round. The old `docs/private-alpha.md` and `docs/demo.md` remain excluded. Removing the obsolete launch layout from the current contract does not remove the safety topics or turn historical plans into delivered features.

## Stage 2.3 launcher-contract migration

This concerns the Stage 2.2 version of `src/executor-authority-binding.test.ts`, which is not part of this repository. Its C3-T3 production-transport check read a deliberately excluded standalone `bin/aegis-serve.js`, causing ENOENT. The archive version scans all retained JavaScript launchers (including local provisioning), verifies package entrypoint coverage and the removed launcher's absence, and keeps the runtime forwarding guard and every other injection/identity assertion. The old launcher remains excluded; this migration grants no new execution authority. See ARCHIVE_TEST_MATRIX.md for the bounded fixture results and remaining gaps.

## November 2026 remediation notes

A second audit round re-checked the first source audit, ran the complete offline suite for the first time, and made a bounded set of fixes, each with a regression test. Two document-contract changes belong to this history:

- `src/pa9-release-surface.test.ts` and `src/pa4-private-alpha-onboarding.test.ts` used to pin two candidate-stage status sentences of README.md and KNOWN_LIMITATIONS.md word for word. They now assert status invariants instead (development stopped; not a release; no roadmap or maintenance commitment; the README states that the reviews carried out are not a third-party security audit; no document presents a review, approval or ownership confirmation as established). The table above still describes the earlier migration; where it says the README checks "pending independent review", read "publication-status invariants".
- The detailed references `docs/ARCHITECTURE.md`, `docs/harnesses.md` and `docs/known-limitations.md` were restored from the development line after a claim-by-claim check against the source, with corrections. At that point design records, the change log and release-process documents of the development line were not restored; see the close-out notes below for the records restored afterwards.

## November 2026 close-out notes

After the two audit rounds the documentation was brought to its final state. No runtime code changed in this step.

- **Design records restored.** Five architecture decision records (ADR-001, 002, 004, 006, 007) and three design documents (`orchestration-runtime`, `policy-gate-and-model-selection`, `p0-b2-executor-identity-binding`) are reproduced under `docs/adr/` and `docs/design/` from the development line. Each starts with a note on its date, its relation to the current code, the differences found by reading the source, and the edits made for publication (two single-line replacements of an internal agent name and the removals described in the last item of this list). See `docs/adr/README.md`. ADR-003, ADR-005, the change log, the roadmap and the release-process documents remain excluded; source comments that cite them point at documents that are not part of this repository.
- **Historical harness experiments summarised.** `docs/history/real-harness-experiments.md` lists the real-harness runs that the private records describe, with the strength of each record. All of them concern earlier source trees. The current tree was tested offline only.
- **Unimplemented directions recorded.** Automatic re-review after recovery and review that is idempotent across sessions are listed in the README and in KNOWN_LIMITATIONS.md as parts of the original design that were not built and are not planned.
- **Private pointers removed.** In the last preparation step, references that only pointed into the private development history were removed or replaced with a short description: private commit, tree and blob hashes, digests of earlier file versions, the names of private development branches, a pull-request number, and source comments that cited documents or branches which are not part of this repository. Decisions, reasons, trade-offs and limits were left as written. In source files only comments changed (when the Git history was rebuilt afterwards, one test-fixture value naming a private evidence directory was also made neutral); the hashes of the thirteen test files touched this way were updated in `archive-test-plan.json` (see its `public_text_cleanup_note`). The snapshot was first prepared without its development history, so the restored records do not refer the reader to individual commits; the engineering-history pages added later do.
- **Status wording.** The public documents describe the project as an experimental reference implementation whose active development has stopped. Earlier text in this file and in BUILD.md that says "paused", "candidate" or "Historical Research Archive" records how earlier preparation rounds described it. "Preview" in the documents refers to the internal `4.0.0-preview.1` stage of the code, not to an upcoming release.
