# How this Git history was made

The Git history of this repository was rebuilt in November 2026 from the private development history. June is reproduced one commit per original commit, July to October as milestone commits, and the November audit commits one by one. The commits of 15 to 17 November were then made directly in this repository with their real dates. Every tree is real source of its time, but the history is not a commit-by-commit copy of the original: commits were merged into milestones, the structure was made linear, private records were left out and a few files were sanitised. The original history stays private and cannot be checked from here.

## What the commits are

| Part of the history | How the commits were made | Count |
|---|---|---|
| June 2026 | One commit per original commit. These early commits were already large, feature-sized commits | 11 |
| July to 31 October 2026 | One commit per milestone of the development line. Each carries the real source tree at that point; its message lists the subjects of the original commits it summarises, their number and date range, and closes with a paragraph beginning "Reconstructed from the private development line" | 33 |
| 31 October 2026 | The `4.0.0-preview.1` public-source snapshot, made by an export tool; here it follows the development line it was exported from | 1 |
| 6 to 11 November 2026 | The archive-preparation baseline and every commit of the two audit rounds, one commit each, with the original messages | 34 |
| 11 November 2026 | Publication preparation: removal of private pointers, removal of the unused D3 modules and of the dashboard handlers behind its disabled write routes, the engineering-history documentation, and a revision of the README, the known limitations and the offline test command | 5 |
| 15 November 2026 | Made directly in this repository: the six remediation fixes, convergence on one main line, function splits, a final cleanup, and a documentation commit | 5 |
| 16 November 2026 | Made directly in this repository: a legacy cleanup that removed the unused direct-API executors and the disabled checkpoint resume, a per-test time budget for one CLI test, a documentation edit, four corrections from a review of `114049d` (`77f929d`) and an update of the totals in the documents, then a second set of corrections from that review (`6b9d9b8`) and another update of the totals, then three final corrections from that review (`ab43c52`) and a last update of the totals, then a correction that rejects a policy file whose root is not an object, a correction of three statements in the documents, and a correction of workspace cleanup and of the audit lock handover after a second review (`d8abe94`) | 12 |
| 17 November 2026 | Made directly in this repository: an update of the totals in the documents, a record of the overlayfs write-path qualification of three replacement checks, a statement that its alias-target case simulated Darwin, and this correction of the history page and of the generation-token limit | 4 |

Up to commit `1b59685` of 17 November 2026 the history has 105 reachable commits: 84 up to `bbd8e2d` and 21 made directly in this repository from 15 to 17 November 2026. The commits after `1b59685` are the publication close-out and are not counted or listed here: they change documentation, add a `.gitattributes` file and add one line of command-line help text. Merge commits, branch structure and work that never reached the main line are not reproduced. On the development line, 242 first-parent commits lead from the first commit to the preview of 31 October; a milestone here stands for between 1 and 30 of them.

## Dates and identity

Author and commit dates come from the original work. For a milestone they are those of its last original commit on the main line. The archive-preparation baseline carries 6 November as author date (when the work was finished) and 10 November as commit date. The publication-preparation commits carry 11 November. Every commit after `bbd8e2d` carries the day it was made: 15, 16 or 17 November 2026 up to `1b59685`, and later days, from 18 November to December 2026, for the publication close-out commits that follow it; for `114049d` and `d8abe94` the commit time is later than the author time on the same day.

The commit objects up to `bbd8e2d` were created on 11 November 2026. Their dates say when the work was done, not that a commit with this structure, message or hash existed then. They are not a measure of activity either: a milestone can hide much work, and a gap is real only where the original line has one too (19 to 31 July, when the S1 work was done on branches). Four audit commits carry author dates a few minutes earlier than the commit before them, as on the original branch.

Author and committer are NovumOrbis throughout. There are no tags, notes or signatures. The version labels (`v0.1.0` to `0.6.0-prealpha.1`, `4.0.0-preview.1`) were internal stage names; nothing was ever released.

## What was left out or changed

The same rules were applied to every tree:

- **Left out:** build and test logs, screenshots and other evidence files; verification, audit and release-process records; roadmaps, status pages and onboarding guides; agent-instruction files; design records that are not in [docs/adr/](../adr/README.md); an export-tool configuration and an evidence-collection script bound to private paths. Source, tests, scripts and the original Claude Code plugin files are kept as they were.
- **Changed in older trees:** the restored ADRs and design records use the sanitised text of the final tree in every version. A recorded Claude Code session used as a test fixture is replaced by the copy with synthetic provider identifiers. The LICENSE copyright line names NovumOrbis in every version; the first nine commits have no LICENSE file, as in the original line, and the MIT license covers them as well. One absolute local path in an early test, an absolute path and a directory name in one test fixture, and two source comments were made neutral. Nothing else in the source was edited.
- **Added in older trees:** from 4 July 2026 the dashboard embedded three D3 modules under the ISC license, but the original trees had no copy of the license text until November. Every earlier tree that embeds them also contains `THIRD_PARTY_NOTICES.md` with the full ISC text. Commits from 27 June loaded D3 from a public CDN and contain none of its code. The dashboard stopped using D3 on 26 August; the embedded modules were removed in a separate commit on 11 November.

Intermediate commits were not rebuilt or re-tested. Early trees depend on tools of their time; they are history to read, not releases to run. Only the last tree is the supported reading of the project; see [BUILD.md](../../BUILD.md) and [KNOWN_LIMITATIONS.md](../../KNOWN_LIMITATIONS.md).

## Month to commits

Original commit counts are those stated by the milestone messages.

| Month | Commits in this repository | Original commits |
|---|---|---|
| June | 11: `be31088` `c81d1ff` `7f37b09` `23aae21` `ab1794a` `020f41c` `1af20f0` `f9bf5a4` `d160d4f` `a1459f7` `5f9370d` | 11 |
| July | 5: `573b373` `8dd0421` `f971824` `59ee539` `33d1ea9` | 19 |
| August | 14: `bf9c826` `e63b5d8` `79a0ab4` `361aa0d` `d6643ab` `a219d0f` `155ca08` `e8d5629` `f0facba` `a7e0305` `2708023` `28cb995` `8797cc8` `331e5e0` | 120 |
| September | 6: `1f044bf` `b338c2b` `9166729` `e060de2` `741e621` `90af45f` | 47 |
| October | 9: `5319cf7` `096a82a` `f05901a` `8725bc9` `50a911a` `ba5945c` `8d9a7fe` `a5c1c02` and the snapshot `4c91502` | 45 |
| November | 60: the baseline `9d3c7db`; 33 audit and documentation commits `ce518e1` to `657b1ee`; five publication-preparation commits `6182bf3` `e903837` `cd359b6` `144f009` `bbd8e2d`; five commits of 15 November `f1b3bde` `506397a` `e98ac12` `fa90f46` `acccfbe`; twelve of 16 November and four of 17 November | not applicable |
