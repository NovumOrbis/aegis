# How this Git history was made

The Git history of this repository is **curated**. It was rebuilt on 11 November 2026 from the private development repository and the private audit branch, so that the project can be read from its first commit in June 2026 to the published snapshot without exposing private material. Every tree in it is a real source tree of its time, but the commits themselves were created in November 2026: original commits from July to October were merged into milestones, the structure was made linear, and private records were left out. It is not a copy of the original history and should not be read as one.

## What the commits are

| Part of the history | How the commits were made | Count |
|---|---|---|
| June 2026 | One public commit per original commit of the private main line. These early commits were already large, feature-sized commits | 11 |
| July to 31 October 2026 | One public commit per **milestone** of the private development line (its main line up to 2 October, then the development branch from which the 31 October preview was exported; that branch was never merged back). A milestone commit carries the real source tree of the private repository at that point; its message lists the subjects of the original commits it summarises (merge commits left out), how many there were and their date range, and closes with a paragraph beginning "Reconstructed from the private development line" | 33 |
| 31 October 2026 | The `4.0.0-preview.1` public-source snapshot. In the private repository it was a separate root commit produced by an export tool; here it follows the development line it was exported from, and its message says so | 1 |
| 6 to 11 November 2026 | The archive-preparation baseline and every commit of the two audit rounds, one public commit each, with the original messages (commit references inside them point at the corresponding public commits) | 34 |
| 11 November 2026 | Publication: removal of private pointers, removal of the unused D3 modules from the dashboard, removal of the dashboard handlers behind its disabled write routes, this engineering-history documentation, then a revision of the README's wording, of the known limitations and of the offline test command. The first of the five carries the tree that was reviewed for publication, except that one private directory name in a test fixture was also made neutral, as in all earlier trees | 5 |
| 15 November 2026 | Made directly in this repository, not reconstructed: the six remediation fixes ported from the private line, convergence on one main line, function splits, a final cleanup, and a documentation commit. Author and commit dates are the real dates of 15 November | 5 |
| 16 November 2026 | Made directly in this repository: a legacy cleanup that removed the unused direct-API executors and the disabled checkpoint resume, with its documentation; then a per-test time budget for one CLI test that spawns the CLI twelve times, with no assertion changed. Author and commit dates are the real date of 16 November | 2 |

Merge commits, branch structure and work that never reached the main line are not reproduced; [development-timeline.md](development-timeline.md) mentions the experimental branches that matter. On the private development line, 242 first-parent commits (merges included) lead from the first commit to the developer preview of 31 October; the first commit itself already consolidates earlier work, and a milestone here stands for between 1 and 30 of them.

## Dates

Git stores two dates per commit. GitHub shows the **commit date** (committer date) in a repository's commit list and uses the **author date** for a contributor's profile graph ([GitHub documentation](https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference)). Both dates in this history come from the records of the original work:

| Commits | Author date | Commit date |
|---|---|---|
| June commits and July–October milestones | Author date of the original commit (for a milestone: of its last original commit on the main line) | Commit date of that same original commit: when that state reached the development line |
| v4 snapshot | Author date of the original export commit | Its commit date |
| Archive-preparation baseline | 6 November 2026, when the preparation work it imports was finished | 10 November 2026, when it was committed to the private audit branch |
| Audit commits | Original author date | Original commit date |
| Publication commits | 11 November 2026, when the work was done | 11 November 2026, when the commit was made |

The commit list on GitHub therefore follows the project's real course from June to November, not the day the history was rebuilt. Two consequences a reader should know:

- **The commit objects were created on 11 November 2026**, not on the dates they carry. The dates say when the corresponding work was done and reached the main line. They do not say that a commit with this structure, message or hash existed at that time.
- **The dates are not a measure of activity.** A milestone summarises several original commits, so a quiet stretch here can hide much work; a gap is real only where the original line has one too (19 to 31 July: the S1 work was done on branches). In the audit commits, four author dates are up to about ten minutes earlier than the author date of the commit before them, as on the original branch; they were not adjusted.

An earlier build of this history used the rebuild date as the commit date of every commit; GitHub would then have shown all historical commits on a single day, so it was replaced before publication. Using each author date as the commit date as well was also considered and not chosen: it would have put four audit commits out of order and dated the archive-preparation baseline before it was committed.

## Identity and attribution

- Author and committer are **NovumOrbis** throughout. Every original commit of the development line was authored by the owner under a personal account name; no third-party contribution is part of it. Bot-authored dependency updates in the private repository stayed on unmerged branches; the dependency upgrades on the development line were made by the owner.
- Many original commits carried `Co-Authored-By` trailers naming the AI models used to write them. They are not reproduced, by the owner's decision on attribution. The same decision applies to the seven commits of 15 and 16 November 2026: their remediation, consolidation, cleanup, independent reviews and documentation were carried out with AI coding agents directed by the owner, and they too name NovumOrbis as author and committer without AI co-author trailers. This is a convention of attribution, not a statement that AI tools were not used. The README states that development used AI coding tools throughout, and that remains true of every commit here.
- There are no tags, notes or signatures. The version labels (`v0.1.0` to `0.6.0-prealpha.1`, `4.0.0-preview.1`) were internal stage names; nothing was ever released.

## What was left out or changed

Applied by one script to every tree, the same way at every point of the history:

- **Never published:** build and test logs, screenshots and other evidence files; verification, audit and release-process records; roadmaps, status pages and onboarding guides; agent-instruction files (`CLAUDE.md`, `AGENTS.md`); private design records that are not in [docs/adr/](../adr/README.md); a configuration file of the export tool that lists private identifiers to scan for; an evidence-collection script bound to private paths. The source code, tests, scripts and the original Claude Code plugin files (`skills/`, `agents/`, `hooks/`, `.claude-plugin/`) are kept as they were.
- **Changed in older trees:** in the five restored ADRs and the design records, every historical version that contained private pointers is replaced by the sanitised text of the published tree (the same wording, with private commit hashes, branch names and a pull-request number replaced by descriptions). A recorded Claude Code session used as a test fixture is replaced, in every version, by the copy whose provider-side identifiers were made synthetic in November. In the LICENSE of June to October the copyright line named the owner personally; every version now names NovumOrbis, as the file itself has since 31 October. The first nine commits have no LICENSE file, as in the original line; the MIT license of this repository covers them as well. One absolute local path in an early test, and in one test fixture an absolute path and the name of a private evidence directory, were made neutral; two source comments that cited private commits were reworded. Nothing else in the source was edited.
- **Added in older trees:** from 4 July 2026 the dashboard (`bin/dashboard.html`) embedded three D3 modules under the ISC license with their copyright banners, but the original trees had no copy of the license text until the archive-preparation baseline of November. Every tree before that baseline that embeds them, the 31 October snapshot included, here also contains `THIRD_PARTY_NOTICES.md` as it was accepted for publication, with the full ISC text. The file was added while this history was curated; it was not in the original commits. Earlier commits from 27 June loaded D3 from a public CDN and contain none of its code.
- **Removed at the end:** the dashboard stopped calling D3 on 26 August 2026, when the dependency graph was redrawn as plain SVG markup, but the embedded modules stayed in the file. They were removed in a separate commit on 11 November 2026, after this history's earlier commits, rather than retroactively; the trees before it keep D3 as the development line had it.
- **Removed in a final review:** a review for dead code before publication found that the dashboard still contained the handlers for the write routes that both of its server modes refuse with HTTP 410 (legacy run creation, graph and plan saving, provider settings), behind a check that no setting can switch off. They are removed in one commit, with one unused CLI helper; the 410 refusals and every test stay. Modules that are kept but not reachable from the CLI or dashboard are listed in the README.
- **Commit messages** of the milestones and of the publication commits were written for this history; their lists of original subjects are taken verbatim, without pull-request numbers.

## Method: curation, not rewriting

Three rules were applied, and each can be checked against the repository itself. Labels as in [development-timeline.md](development-timeline.md): **[Git-verifiable]** can be derived from this repository's Git data; **[Contemporaneous record]** is stated by a commit message or document of the time; **[Later interpretation]** was written in November 2026.

1. **Content is the original, the structure is rebuilt.** Each tree is the real source tree of the private repository at the point a commit stands for, passed through the one script described above. Commits were merged into milestones and linearised; no source line was invented or edited by hand apart from the changes listed in "What was left out or changed". [Contemporaneous record: the milestone messages and this page. Not independently re-checkable here, because the private trees are not public]
2. **Dates are those of the original work.** Author and commit dates come from the original commits, except for the archive-preparation baseline and the publication commits as the date table above states. The latest date on any curated commit is 11 November 2026; the seven later commits carry 15 and 16 November 2026, the days they were made. [Git-verifiable: `git log --format='%ad %cd'`]
3. **No November code is backdated, and nothing later is added.** The code of the November audit commits carries its November dates. Among the curated commits, those of 6 to 11 November are the only ones that change source after 31 October. The correctness pass of 15 November (one worker per DAG node, torn-tail recovery of the audit log, exit status 3 for a completed but unverified run, time-out termination, UNVERIFIED for a failed static check, UTF-8 stream decoding) was made on the private code line and then ported into this tree; it is not committed on the private line. In this repository it was committed on 15 November 2026 with that date, after the curated commits and not inserted among them: `f1b3bde` (the six fixes), `506397a` (convergence on one main line and removals), `e98ac12` (function splits) and `fa90f46` (failed-run exit status, `--open` test, multi-worker strategies removed), then one documentation commit; a legacy cleanup and a per-test time budget for one CLI test followed on 16 November 2026. [Git-verifiable: `git log --format='%h %ad %cd' bbd8e2d..`; Contemporaneous record for the private line]

What curation cannot do: it cannot show that a milestone commit existed in that form at its date (the objects were created on 11 November), and it cannot show the intermediate states a milestone summarises. [Git-verifiable]

## How to verify a claim

A statement in [development-timeline.md](development-timeline.md), [architecture-evolution.md](architecture-evolution.md) or [engineering-decisions.md](engineering-decisions.md) can be traced in four steps:

1. **Find the commit.** The statement names a curated hash or a title in italics. `git show --stat <hash>` lists its files and its message, which lists the original subjects it summarises and their date range.
2. **Check the tree.** `git ls-tree -r --name-only <hash> -- src` shows which modules existed at that point; counting `*.test.ts` gives the test-file figure. The module and test counts in the timeline were obtained this way. Example: *Add the plan approval gate* (`f0facba`, 15 August) has 77 source and 151 test files, and `git show f0facba --stat` shows `src/plan-approval-gate.test.ts` added in it (the commit before has no file of that name).
3. **Check the document.** For a decision, read the ADR or design record under [docs/adr/](../adr/README.md) and [docs/design/](../design/); each begins with a note on its date and relation to the code. `git log --follow -- <path>` shows from which curated commit a document is present.
4. **Check the label.** A claim labelled [Git-verifiable] must be reproducible in steps 1 and 2. A claim labelled [Contemporaneous record] rests on a message or document of the time and can be read in steps 1 and 3. A claim labelled [Later interpretation] cannot be verified from Git and is the author's reading. If none of the three can be met, the text says the item is not established.

Private evidence (commit hashes outside this repository, run bundles, status pages) cannot be checked by a reader of this repository. It is cited by an evidence label (`P-01` to `P-73`), a date and a short description. The labels index a private evidence list, kept outside this repository, that maps each label to the original commit, so that the owner can confirm it from the private repository; identifiers of the private repository are not published. Where the private records had two or three versions of one commit (several October commits exist once as an original and again with a rewritten message trailer on an unmerged review branch), the text cites the one on the development branch from which the preview was exported.

## Month to curated commits to private evidence

Counts are original first-parent commits stated by the curated messages; they sum to 242 up to the 31 October preview. Each private evidence label names the last original commit a milestone summarises, matched by date and subject. [Git-verifiable]

| Month | Curated commits (this repository) | Original commits | Private evidence (label, date, description) |
|---|---|---|---|
| June | 11, one per original commit: `be31088` `c81d1ff` `7f37b09` `23aae21` `ab1794a` `020f41c` `1af20f0` `f9bf5a4` `d160d4f` `a1459f7` `5f9370d` | 11 | P-03 15 Jun project foundation; P-01 20 Jun policy gate and risk controls; P-09 27 Jun providers, memory, DAG editor; P-10 29 Jun orchestration runtime; P-11 30 Jun spec-confirmation fix |
| July | 5: `573b373` `8dd0421` `f971824` `59ee539` `33d1ea9` | 19 | P-12 2 Jul dashboard productization; P-13 4 Jul graph API hardening; P-14 7 Jul MoA node strategy; P-16 8 Jul serve timeout fix; P-68 12 Jul ADR-001 review corrections (the milestone's last listed subject; its range ends on 19 Jul, and the private commit of that date is a program-plan document, P-69, which is probably outside the public set: inferred) |
| August | 14: `bf9c826` `e63b5d8` `79a0ab4` `361aa0d` `d6643ab` `a219d0f` `155ca08` `e8d5629` `f0facba` `a7e0305` `2708023` `28cb995` `8797cc8` `331e5e0` | 120 | P-31 1 Aug S1 H-series; P-33 1 Aug S1 fresh-review closure; P-34 2 Aug detail-mode evidence; P-36 9 Aug fail closed on audit integrity; P-37 11 Aug output symlink guard; P-39 11 Aug recursive identity validation; P-40 15 Aug plan-gate bound; P-41 16 Aug assignment evidence v2; P-42 16 Aug judge separated from scorer; P-43 24 Aug historical compatibility; P-44 26 Aug approval presentation; P-46 28 Aug plan transport bypasses |
| September | 6: `1f044bf` `b338c2b` `9166729` `e060de2` `741e621` `90af45f` | 47 | P-47 6 Sep close unsupported entrypoints; P-48 22 Sep post-ADR-007 findings; P-50 24 Sep operator identity session UX; P-52 25 Sep test-toolchain migration; P-53 28 Sep repository targeting; P-54 30 Sep response-only v3 projection |
| October | 9: `5319cf7` `096a82a` `f05901a` `8725bc9` `50a911a` `ba5945c` `8d9a7fe` `a5c1c02` and the snapshot `4c91502` | 45 (the snapshot is a separate root) | P-58 2 Oct Darwin anchor aliases; P-60 13 Oct no false review claims on pre-execution aborts; P-61 17 Oct approval and lifecycle truthfulness; P-62 25 Oct offline tool-action e2e; P-63 26 Oct DeepSeek fixture-profile gate; P-64 28 Oct DeepSeek parent to Codex child; P-65 29 Oct dashboard wording test; P-66 31 Oct MIT holder; snapshot P-67 31 Oct |
| November | 46: the baseline `9d3c7db`, 33 audit and documentation commits `ce518e1` to `657b1ee`, and the five publication commits `6182bf3` `e903837` `cd359b6` `144f009` `bbd8e2d`, the five commits of 15 November `f1b3bde` `506397a` `e98ac12` `fa90f46` and the documentation commit, and the legacy-cleanup and test-budget commits of 16 November | not applicable (original messages kept) | Six preservation-draft commits of 31 Oct to 1 Nov (P-70 to P-71) exist privately and are not part of this history. The November audit commits live in a separate private audit branch that was not available when this page was written; the curated commits are their only Git evidence here |

The June to October rows can be recomputed: the curated message of each milestone gives the number of original commits and the date range, and the private repository's log gives the hash. The November row cannot be recomputed from the private development repository alone.

## Contradictions and limits found when this page was written

- The private reference named `main` stops at 6 September 2026; the later September work and early October work are on integration branches and the remote main reference. The October work is on a branch that was never merged. [Git-verifiable]
- The ADR-004 revision dates (19 to 31 July) are not Git-verifiable: the earliest commit of the file is of 1 August. [Git-verifiable]
- The curated messages list only original subjects whose paths are in the public set; a milestone's "n commits" can include private-only commits (the July milestone lists four subjects for twelve commits). [Git-verifiable]
- Intermediate commits were not rebuilt or re-tested. [Contemporaneous record]

## What this means for a reader

- The source at each commit is real, but intermediate commits were not individually re-built or re-tested for this history. Early trees depend on tools of their time (for example an older Vitest); they are history to read, not releases to run.
- Where documents in older trees mention pull requests, branches, review rounds or files that are not in this repository, they point at private records.
- The complete mapping from public commits to the original private commits is kept privately. The section below gives the part that can be shared: one private evidence label, date and description for the last original commit of each month's milestones.
- Only the last tree is the supported reading of the project. Its tests and limits are described in [BUILD.md](../../BUILD.md) and [KNOWN_LIMITATIONS.md](../../KNOWN_LIMITATIONS.md).
