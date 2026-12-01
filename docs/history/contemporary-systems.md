# Contemporary systems (read on 15 November 2026)

This page gives dated context on systems that address problems similar to those Aegis was designed for. It was compiled in November 2026 from the first-party pages listed below, all read on 15 November 2026, except the additions marked as read on 30 November 2026. Products change quickly, so anything here may already be out of date. Pages that show no date are marked "undated". Nothing on this page is a comparison of results.

## How to read this page

- The sources are the vendors' or projects' own pages. Where a date or detail came only from a search snippet or a secondary source, it is labelled as such or left out.
- "Yes", "partial", "no" and "not stated" describe what those pages say. They are not tested behaviour; no system was run.
- Performance figures are vendor-reported and were not reproduced.
- Similar design directions show that the problems are shared. They do not show priority, influence or correctness, and they say nothing about how Aegis performs.

## Comparison

"Aegis, as designed" is the intended design. "Aegis, in this repository" is what the stopped repository implements. "User" means the pages describe model selection as chosen by the user or inherited, not learned or automatic.

| Dimension | Aegis, as designed | Aegis, in this repository | Cursor | Google Antigravity | Claude Code | OpenAI Codex and Symphony | GitHub Copilot | Paperclip | OpenRig |
|---|---|---|---|---|---|---|---|---|---|
| Persistent project context or memory | Yes: recorded intent, plan, decisions and evidence per project | Partial: per-project state and an audit log; nothing read from earlier runs | Yes: Projects sync files | Partial | Yes: CLAUDE.md, auto memory | Partial: AGENTS.md | Partial | Yes: persistent tasks and documents | Partial |
| Planner/worker separation | Yes | Yes: one planning call | Yes: coordinator does not write code | Yes | Partial | Yes | Yes | Yes | Yes |
| Independent agent contexts | Yes | Yes: one process and one built prompt per task | Yes | Yes | Yes | Yes | Partial | Partial | Yes |
| Multi-model specialisation | Yes, including models of other vendors | Partial: Claude model tiers by rule, plus experimental text-only Codex and DeepSeek workers | Partial: per-subagent model | Partial | Partial | Partial | Yes: cross-vendor selectable | Yes: per-agent model and harness | Yes |
| Parallel execution and workspace isolation | Parallel with isolation and an integration step | Parallel batches; no isolation; shared working directory | Yes: worktree or cloud VM | Partial: the Teamwork pages read state no worktrees and one worker per file; the product's other isolation features were not reviewed | Yes | Yes | Partial | Not stated | Partial |
| Project dashboard or management view | Yes: one workspace over several projects, editable task graph | Local dashboard, read-only graph (an editable prototype existed June to August 2026) | Yes | Yes | Yes: agent view (research preview) | Yes | Yes | Yes | Yes |
| Human intervention points | Clarification, plan approval, changed-scope approval, acceptance | Clarification, plan approval, cancellation, acceptance records | Partial | Yes | Yes | Yes | Yes | Yes | Yes |
| Model routing or selection | Rule-based policy informed by external model evidence (AMI) | Rule-based by task type and risk over a static table | User | User | User, with precedence rules | User | User | User | User |
| Verification and recovery | Independent review with repair and re-planning | Recorded reviews and checks; no repair; no resume | Partial | Yes: critic and auditor agents | Partial: hooks; teams cannot resume | Partial | Partial | Partial | Yes: reviewer agent |

Notes on the entries:

- Claude Code agent teams are described by their own page as experimental and off by default.
- Antigravity Teamwork documentation does not specify models, and the Google Research post describes Teamwork as mostly Gemini. That concerns Teamwork only: the product's launch page lists models of several vendors (see the dated table below), and its workspace-isolation features outside Teamwork were not reviewed for this page.
- For Codex, the subagents page is the first-party source. The Codex app and worktrees pages were not fetched, so the isolation entry rests on the subagents page and the Symphony repository.

## Dated first appearances

Dates are those shown on the page itself unless marked.

| Date | Source | What the page describes |
|---|---|---|
| 19 May 2025 | [GitHub changelog](https://github.blog/changelog/2025-05-19-github-copilot-coding-agent-in-public-preview/) (date from a search snippet only) | Copilot coding agent in public preview |
| 28 Oct 2025 | [GitHub, "Welcome home, agents"](https://github.blog/news-insights/company-news/welcome-home-agents/) | Agent HQ and mission control: assign, monitor and steer agents; Plan Mode; AGENTS.md; code review step; partner agents described as coming |
| 18 Nov 2025 | [Introducing Google Antigravity](https://antigravity.google/blog/introducing-google-antigravity/) | Agent Manager for several agents; Artifacts (plans, screenshots, recordings) with comments; models Gemini 3, Claude Sonnet 4.5 and GPT-OSS |
| 24 Apr 2026 | [Cursor changelog 3.2](https://cursor.com/changelog/04-24-26) | Async subagents through /multitask; improved worktrees |
| 19 May 2026 | [Antigravity 2.0](https://antigravity.google/blog/introducing-google-antigravity-2/) | Standalone app; dynamic subagents; async and scheduled tasks; hooks; multi-folder projects |
| 27 Apr 2026 | OpenAI Symphony announcement on openai.com (the page refused automated access on 15 November 2026 and was not read; the date is from a secondary source and is not confirmed) | Open-source orchestration for Codex; not read first-party |
| 27 Aug 2026 | [Antigravity Teamwork](https://antigravity.google/blog/teamwork-when-ai-becomes-a-research-partner) | Agents "propose, critique, and refine each other's work" over hours or days; humans keep objectives and final acceptance |
| 10 Sep 2026 | [Cursor, "Introducing Projects"](https://cursor.com/blog/projects) | Project files synced across cloud and local machines; a coordinator that does not write code but directs other agents; "thousands of subagents" (vendor-reported) |
| 13 Nov 2026 | [Google Research, Antigravity /teamwork](https://research.google/blog/advancing-science-engineering-with-antigravitys-teamwork-feature/) | Partitioned contexts, fresh successor coordinators, critic and auditor agents in clean contexts, falsifiers such as Lean 4, test suites and simulators; results are vendor-reported |

Undated first-party pages read: [Cursor subagents](https://cursor.com/docs/subagents) (own context window; parallel, foreground or background; optional git worktree or cloud VM; per-subagent model), [Claude Code sub-agents](https://code.claude.com/docs/en/sub-agents), [agent teams](https://code.claude.com/docs/en/agent-teams), [memory](https://code.claude.com/docs/en/memory), [agent view](https://code.claude.com/docs/en/agent-view), [Antigravity Teamwork docs](https://antigravity.google/docs/teamwork.md), [Codex subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents), [Symphony repository](https://github.com/openai/symphony), [Copilot agent management](https://docs.github.com/en/copilot/concepts/agents/cloud-agent/agent-management), [Paperclip](https://github.com/paperclipai/paperclip) and [OpenRig](https://github.com/mvschwarz/openrig).

### Additions of 30 November 2026

These first-party pages were read on 30 November 2026, when this page was last edited. They are not in the comparison table above, which stays as compiled on 15 November.

| Date | Source | Status the page gives | What the page describes |
|---|---|---|---|
| 14 Jul 2025 | [Introducing Kiro](https://kiro.dev/blog/introducing-kiro/) | Preview | Amazon's agentic IDE: specs that turn a prompt into requirements, a design and tasks; agent hooks that run on file events. No coordination between agents is described |
| 17 Nov 2025 | [Kiro general availability](https://kiro.dev/blog/general-availability/) | Generally available | A command-line tool and custom agents, each with its own context window |
| 2 Dec 2025 | [Kiro autonomous agent](https://kiro.dev/blog/introducing-kiro-autonomous-agent/) | Preview | An agent that coordinates sub-agents for research and planning, for writing code and for verification |
| 11 May 2026 | [Agent view in Claude Code](https://claude.com/blog/agent-view-in-claude-code) | Research preview | One screen for managing many parallel Claude Code sessions |
| 11 Aug 2026 | [Introducing Grok Bot](https://grok.com/news/introducing-grok-bot) | Beta | xAI's agents that message each other, share context and hand work to one another, with a person for judgement calls |
| 9 Nov 2026 | [Antigravity changelog](https://antigravity.google/changelog.md), version 2.31.0 | Not stated | A `/swarm` command that coordinates several subagents over a message board; later entries of 17 and 23 November extend it |

Notes:

- Who named what. In November 2026 the owner named, as products that had taken up orchestration, Claude Code's multi-agent features, Google Antigravity, Amazon Kiro, OpenAI's Codex and Symphony, Cursor, GitHub Copilot with Agent HQ, and Grok Bot. The pages, dates and status labels on this page were collected by separate research during editing; they were not cited by the owner when the work paused, and the other systems in the comparison above come from that research alone.
- Before and after. Everything in the two tables dated up to October 2026 existed before active development of Aegis stopped; the entries of November 2026 came after.
- The `/swarm` entries are dated after active development of Aegis had stopped in early November 2026. They are later context and were not among the reasons for stopping.
- The Claude Code [agent teams](https://code.claude.com/docs/en/agent-teams) page still described the feature as experimental and off by default on 30 November 2026. No dated first appearance was found for it or for Claude Code sub-agents.
- On 30 November 2026 pages on cursor.com carried a banner reading "Cursor is now Grok Build". The Cursor entries on this page keep the name the pages had when they were read.
- The year of an "updated May 29" note on the Kiro autonomous-agent page is not shown.

## Statements this page does not support

- It does not say that any listed system was first, or that any of them influenced or validated another project, Aegis included.
- It does not say that model routing in these systems is learned or automatic. The documented selection is mostly chosen by the user or inherited.
- It does not say that "thousands of subagents", the Teamwork research results, the TCSBench figure or any other vendor-reported figure has been independently verified.
- It does not treat the Symphony date of 27 April 2026 or its "500% more landed PRs" figure as confirmed by a first-party page.
- It does not say that Claude Code agent teams are stable; the documentation calls them experimental and off by default.
- It does not say that Antigravity Teamwork uses worktrees or is multi-vendor.

## What could not be verified

- The first public date of Claude Code, and the first dates of the Codex CLI, app and cloud products.
- The page dates of Cursor 2.0, 2.2 and 3, which were seen only in search titles.
- The OpenAI Symphony announcement, which returned HTTP 403, and any dates for the Symphony and Paperclip repositories, which show none.
- First and latest release dates for Paperclip and OpenRig.
- The Claude Code sub-agents, agent view and memory pages were read only in part, because the text was truncated.
- Other systems, such as Jules (named only in the GitHub post), were not researched.

Systems left out of the comparison table:

- **DeepSeek dsh and its Super-agent prototype.** The repository describes itself as a research prototype and not an official product, has one commit, and states little about most of the nine dimensions. The dsh release date of 13 August 2026 and a Terminal Bench figure come from secondary sources only. The official dsh repository was not fetched.
- **Hindsight.** It is a memory layer only, so eight of the nine dimensions do not apply. Its claims of leading results on LongMemEval and of reproduction by third parties are vendor-reported and were not checked.
