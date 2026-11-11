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
- Many original commits carried `Co-Authored-By` trailers naming the AI models used to write them. They are not reproduced, by the owner's decision on attribution. The README states that development used AI coding tools throughout, and that remains true of every commit here.
- There are no tags, notes or signatures. The version labels (`v0.1.0` to `0.6.0-prealpha.1`, `4.0.0-preview.1`) were internal stage names; nothing was ever released.

## What was left out or changed

Applied by one script to every tree, the same way at every point of the history:

- **Never published:** build and test logs, screenshots and other evidence files; verification, audit and release-process records; roadmaps, status pages and onboarding guides; agent-instruction files (`CLAUDE.md`, `AGENTS.md`); private design records that are not in [docs/adr/](../adr/README.md); a configuration file of the export tool that lists private identifiers to scan for; an evidence-collection script bound to private paths. The source code, tests, scripts and the original Claude Code plugin files (`skills/`, `agents/`, `hooks/`, `.claude-plugin/`) are kept as they were.
- **Changed in older trees:** in the five restored ADRs and the design records, every historical version that contained private pointers is replaced by the sanitised text of the published tree (the same wording, with private commit hashes, branch names and a pull-request number replaced by descriptions). A recorded Claude Code session used as a test fixture is replaced, in every version, by the copy whose provider-side identifiers were made synthetic in November. In the LICENSE of June to October the copyright line named the owner personally; every version now names NovumOrbis, as the file itself has since 31 October. The first nine commits have no LICENSE file, as in the original line; the MIT license of this repository covers them as well. One absolute local path in an early test, and in one test fixture an absolute path and the name of a private evidence directory, were made neutral; two source comments that cited private commits were reworded. Nothing else in the source was edited.
- **Added in older trees:** from 4 July 2026 the dashboard (`bin/dashboard.html`) embedded three D3 modules under the ISC license with their copyright banners, but the original trees had no copy of the license text until the archive-preparation baseline of November. Every tree before that baseline that embeds them, the 31 October snapshot included, here also contains `THIRD_PARTY_NOTICES.md` as it was accepted for publication, with the full ISC text. The file was added while this history was curated; it was not in the original commits. Earlier commits from 27 June loaded D3 from a public CDN and contain none of its code.
- **Removed at the end:** the dashboard stopped calling D3 on 26 August 2026, when the dependency graph was redrawn as plain SVG markup, but the embedded modules stayed in the file. They were removed in a separate commit on 11 November 2026, after this history's earlier commits, rather than retroactively; the trees before it keep D3 as the development line had it.
- **Removed in a final review:** a review for dead code before publication found that the dashboard still contained the handlers for the write routes that both of its server modes refuse with HTTP 410 (legacy run creation, graph and plan saving, provider settings), behind a check that no setting can switch off. They are removed in one commit, with one unused CLI helper; the 410 refusals and every test stay. Modules that are kept but not reachable from the CLI or dashboard are listed in the README.
- **Commit messages** of the milestones and of the publication commits were written for this history; their lists of original subjects are taken verbatim, without pull-request numbers.

## What this means for a reader

- The source at each commit is real, but intermediate commits were not individually re-built or re-tested for this history. Early trees depend on tools of their time (for example an older Vitest); they are history to read, not releases to run.
- Where documents in older trees mention pull requests, branches, review rounds or files that are not in this repository, they point at private records.
- The mapping from public commits to the original private commits is kept privately, not in this repository.
- Only the last tree is the supported reading of the project. Its tests and limits are described in [BUILD.md](../../BUILD.md) and [KNOWN_LIMITATIONS.md](../../KNOWN_LIMITATIONS.md).
