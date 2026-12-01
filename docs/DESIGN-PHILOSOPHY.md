# Aegis: design philosophy

This page holds the full text of the eleven design ideas behind Aegis and of the section on work beyond software. It was the "Design philosophy" and "Beyond software" part of the README until 21 November 2026 and was moved here unchanged, apart from links, so that the README could be shorter. Later changes are marked where they occur: a passage under idea 7 added from the owner's statement of 30 November 2026, one sentence under idea 11 corrected the same day to match ADR-001, and, on 1 December 2026, a note under idea 7 that the role-based scheme was the early design and a grammatical repair under idea 11. The [README](../README.md#design-philosophy) keeps a summary of each idea.

The ideas are the owner's account of the design. Each ends with a note, "In this repository", on what the code in this snapshot does about it; those notes describe the snapshot and are the part to check against the source. Where a note says "see idea 7" it means the section of that number on this page.

## Design philosophy

Eleven ideas follow, in three groups: keeping the thread (1 to 4), using capability well (5 to 7) and keeping the work accountable (8 to 11). Each ends with a note on what this repository does about it. Quotations come from the project's own records of the time, which are historical and do not describe the current code.

### 1. Keep the intent outside the conversation

The goal a person agreed to should stay authoritative however many contexts the work passes through. That is only possible if the goal exists somewhere other than in a growing transcript: as a recorded artifact with a known author and version, which later steps can be checked against and which only a deliberate decision can change. The README of late June 2026 already says of the clarification step that the "confirmed spec becomes the audit ground truth".

In the intended architecture the Plan Agent is the keeper of that artifact. It would work with the person until the purpose, the scope, the constraints and the acceptance criteria are explicit, and keep apart what is settled and what may still be revised. When it had to pick the work up again, it would rebuild its understanding from the recorded intent, the plan and the verified results, not from whatever remained in a chat window. A worker's local context would never be the source of truth for the project, and a local implementation choice that changed the design would have to come back as a question instead of arriving as a fact.

> **In this repository.** The planner's two jobs are split between two roles. A Spec Agent holds a bounded clarification dialogue (five rounds by default) and produces a structured spec with scope, acceptance criteria, constraints and edge cases; the person confirms it, and the confirmation goes into the audit log with a hash of the spec. A Plan Agent then decomposes the goal in one call, and run-level approval is bound to that plan's hash. A governed run reads no record of invariants or decisions from earlier runs (the legacy memory commands keep past decisions, and the run path does not use them), and the planner is never called a second time, so rebuilding its understanding across rounds was never exercised.

### 2. Plan globally, execute locally

Planning is where a strong model earns its cost: it has to hold the whole goal, the shape of the product and the trade-offs between its parts. Execution is different. Most tasks, once well cut, need only their own description, the results they depend on and the files they touch. So the plan is a graph of small, typed tasks with explicit dependencies, and each task goes to an independent worker that starts from a fresh context built for that task.

Two separate benefits were expected from this, and neither depends on the other.

- **Focused, independent contexts.** A worker that sees only its own task, the approved goal and the results it depends on has less to be distracted by and less room to drift, and its output is easier to review. This was a first-class motive of the design, the answer to the long-context problem described above, and it holds even when tasks run one after another.
- **Parallel execution.** Tasks that do not depend on each other can run at the same time, which shortens the elapsed time. It does not reduce the total work, and it is safe only if the tasks do not touch the same files.

Small tasks also let simpler work go to faster or cheaper models. The intention was not to make workers mechanical: a worker is a full agent, applied to one bounded problem while the planning layer keeps the larger one.

Four kinds of independence are easily run together and are kept apart here: a separate process, a separate context, a different model and a separate workspace. Having the first two says nothing about the last two.

This has costs. A planner must know enough in advance to cut the work well, and tasks that discover their scope as they go fit badly. A plan is only as good as the planning call that produced it. Each boundary between tasks is also a place where a constraint can be lost, and workers with independent contexts can still overwrite each other when they share one working directory.

> **In this repository.** One planning call returns a dependency graph of tasks typed `research`, `implement`, `review`, `test` or `deliver`; implementation tasks must declare the files they will write. Each task runs as its own harness process with a prompt built for it, so separate processes and separate contexts exist. Tasks whose dependencies are met run together, up to a ceiling the operator sets (see idea 7). A separate workspace does not exist: every worker edits the same target directory. Since 16 November 2026 plan validation refuses a plan in which two implementation tasks with no dependency order declare the same file; writes a task did not declare are not checked. Each approved task starts exactly one worker process: two rules that once turned a task into several workers were removed on 15 November 2026 (see [November 2026 remediation](../README.md#november-2026-remediation)). By default the stronger `opus` tier goes to clarification and the `sonnet` tier to planning; policy can raise the planning tier and cannot lower either. Whether small contexts reduce drift was not measured.

### 3. Treat every handoff as a contract

A handoff is where intent is most easily lost, so it should not be a summary of a conversation. It should be a bounded contract between the project and one execution context: the relevant part of the goal, the task's purpose and expected result, its constraints, the inputs it depends on, the tools it may use, the artifacts it must produce, how its result will be judged, and the decisions it may not change. The return direction matters as much. A worker's result should come back as an artifact with its evidence, and anything the worker learned that affects the plan should reach the planner as a finding.

> **In this repository.** The forward half exists for a task that one worker runs. Code builds each worker's prompt (`src/node-context.ts`) from the approved goal, labelled as authority the worker may not replace, reinterpret or narrow; the task's own responsibility; and the recorded output of the tasks it depends on, labelled as supporting evidence of lower precedence. A task whose dependency left no output is not started. The limits: upstream output beyond 1,200 characters is cut off, not summarised; tasks carry no acceptance criteria of their own; and what comes back is a text response plus, for implementation tasks, the declared files. No structured finding returns to the planner.

### 4. Give the person a place to stand: Dashboard and Canvas

The Dashboard was meant to be the place where a person's understanding of their projects is kept, so that the system carries the continuity that human memory cannot. A list of running processes or a log viewer does not do that.

A person who opened it after time away was to get answers to five questions without reading a transcript:

- **Where are we?** Which parts of the plan are done, running, blocked or waiting.
- **How did we get here?** Which decisions were taken, and what evidence supports the current state.
- **What changed?** What happened since the last visit, and whether an assumption or requirement moved.
- **What needs me?** Which approval, clarification, intervention or acceptance is waiting.
- **What happens next?** Which tasks are ready, and what is holding the rest.

The **Canvas** is the graph behind those answers. (In the code, "canvas" is also the name of the dashboard's project-wide view, which began in June as one card for each run.) One task graph was to serve two readers. For the machine it is the execution order. For the person it is the picture of the project: parallel branches, blocked tasks, failures, cost and review status at a glance, with several projects side by side in one workspace. The runtime design of June 2026 states the intent in one sentence: "The graph is the thing a future visual editor edits." The longer vision, which that design calls a "DaVinci/ComfyUI-style" visual node editor, was to work on the graph directly: re-wire a dependency, hold a task for review, re-run one task, branch from an earlier state and compare the outputs ([orchestration-runtime](design/orchestration-runtime.md)).

The Dashboard is also where authority is exercised. A decision record of September 2026 makes it the normal human control surface and gives the reason: "Governance that a normal operator can reach only through a terminal is not effective human control for that operator." The same record insists that the interface holds no authority of its own; it is "a presentation/control surface over the governance core, not a parallel governance implementation" ([ADR-007](adr/ADR-007-human-governance-ux-v1.md)). An approval, cancellation or acceptance made in the Dashboard goes through the same primitive as the command line and writes the same record, so the interface cannot grant what the core would refuse.

**The editable canvas existed, as a prototype.** On 27 June 2026 (commit `d160d4f`) the dashboard gained an interactive editor for the task graph. While a plan was waiting for review, a person could add and delete tasks, edit a task's name, description, type, risk level, model hint and token estimate, create a dependency by choosing a source task and then a target task, delete a dependency, and save. The server validated the result, including a check for cycles, re-evaluated policy, refused the save once execution had started or if the plan file had changed since it was loaded, and wrote the plan file that the scheduler of the time then read. Automated tests covered that server contract over HTTP. No test or recorded session from the period shows the editor being used in a browser, so it is a functional prototype and not a validated feature.

The editor did not follow the runtime. From 29 June runs executed a plan graph that belonged to one run, while the editor went on writing a single global plan file. A write interface for the run-scoped graph was added and tested on 4 July, and the page never used it. On 2 August every dashboard write route was put behind an authenticated request boundary that the editor's page did not satisfy, which left its save inoperative. The editing controls were gone by 26 August (commit `8797cc8`), when the dashboard was narrowed to what demonstrably worked. ADR-007 then recorded that plan editing "must not be surfaced as a governance surface", because it edited a file that "carries no run identity". The remaining write routes have answered HTTP 410 since the start of October, and the interactive graph added in October is an inspector: it selects and highlights tasks and changes nothing.

Bringing the editor back would take more than restoring the buttons. Plan approval is now a recorded decision bound to one exact plan, so an edit after approval would be a new act of authority and would need its own re-approval step. That reading comes from a retrospective record ([engineering decision R-3](history/engineering-decisions.md)). No record of the time gives it as the reason the editor was removed, and no such step was designed.

> **In this repository.** A local dashboard on the loopback address. It has a project selector and, for the selected project, an overview that sorts runs into those awaiting approval, those whose review needs attention, others that need the person, incidents, runs in flight and recently settled runs. It can create a run, answer and confirm clarification questions, approve or reject a plan, cancel, and record acceptance and feedback, and it shows the task graph with each task's status and review state. **The graph is read-only**: the editing routes answer HTTP 410. There is no workflow editing, no branching or re-running of tasks, and no summary across projects of what changed since the last visit.

### 5. Let code decide what code can decide

Models plan, work and review. Everything that has to be repeatable and explainable afterwards is ordinary deterministic code: the order of execution, what a task may do, which model it gets, whether a gate is open. A scheduling or policy decision made by a model cannot be replayed; one made by code can be re-derived from its inputs. The policy-gate design of June 2026 is blunt about it: the gate "must never call a model to decide grants — that would reintroduce the non-determinism the whole architecture exists to avoid". Learned or suggested preferences may propose, and only the gate decides: "A suggestion can never loosen the gate." ([policy-gate-and-model-selection](design/policy-gate-and-model-selection.md))

> **In this repository.** Kept throughout. The scheduler that orders tasks into dependency waves is in the first commit; the policy gate (the code that decides what each task may do) followed on 20 June 2026, the convergence verdict of the clarification dialogue on 23 June and the model-assignment engine in August, and all of them are still code. The first commit's README credited the principle to the open-source project Bernstein.

### 6. Combine complementary capabilities

A multi-agent system should widen what the whole can do, not multiply copies of one model. The unit of capability is a combination: model, harness, tools, permissions and environment. One combination may suit architecture and planning, another implementation, another research, another reading images or video, another criticism. The intended system would assign tasks by what they need, let one agent consult another or escalate a hard problem, and have work reviewed by a different model, ideally from another vendor, because different models make different mistakes.

Two decisions followed. Workers were to run in native harnesses, with Aegis coordinating them from above instead of rebuilding their tool use; the harnesses improve on their own, and a home-made loop would always be behind. And knowledge about which model is good at what, at what price and availability, changes too fast to hard-code, so it was to come from **AMI** (Agent Model Intelligence), a separate project by the same author, first named in this repository's code in August 2026. [Aegis and AMI](../README.md#aegis-and-ami) describes the intended boundary between the two.

Diversity does not improve results by itself, and it is not free. Each harness has its own process model, configuration, transcript format and permission scheme, and needs its own adapter and tests. An orchestrator outside the harness can ask a third-party CLI to restrict itself but cannot prove what the CLI enforces, and it sees tool use only through the harness's own transcript. Outputs from different models differ in style and reliability, which makes integration and review harder, and every message between agents is a place for misunderstanding. The project's own cross-harness experiments were text-only and needed repeated attempts.

> **In this repository.** Claude Code carries every role. Codex and DeepSeek's `dsh` exist as experimental text-only workers, each admitted through an operator-written verification record, and a harness can hand a text subtask to another through an experimental, bounded delegation tool that goes back through Aegis. Model assignment is rule-based over a static catalogue. The reviewer is chosen to differ from the worker's model and is always a Claude model. Planner-directed consultation and escalation, review by another vendor's model, multimodal work and an AMI source were not built. See [Harnesses](../README.md#harnesses).

### 7. Optimise the whole outcome, not the token count

What matters is the total cost of reaching a result someone can accept: the quality of the result, the elapsed time, model and tool spend, failed attempts and rework, the cost of verification, the overhead of coordination, and the attention of the person supervising. A cheap run that produces unreliable work is expensive once debugging, repetition and human repair are counted. A strong model is worth its price where a decision shapes everything after it, in planning and in review, and often not for a small, well-specified task.

The early design therefore spent capability by position: strong models for planning and evaluation, suitable faster or cheaper models for bounded execution, and a floor meant to keep a weak model away from a high-risk task. (Assigning by an agent's role was the scheme of June 2026. The owner's settled view, in the passage added below, assigns by what the individual task needs.) Parallel execution was meant to buy time, and the June design is explicit that it does not buy tokens: "Concurrency doesn't change *total* spend — same tokens either way. It changes *burst rate* and blast radius if something loops."

**Added on 30 November 2026 from the owner's statement.** Behind this lies a view about where models are going. As models grow more capable, fewer tasks need the most capable one: work that once required a flagship model can often be done reliably by a smaller, cheaper one. Aegis was meant to allocate capability accordingly, matching each task to a model by the ability, complexity, risk and execution conditions it actually involves, instead of defaulting to the strongest model for everything or assigning a model tier mechanically by an agent's role. Strong models belong where planning is complex, reasoning is hard or a review is critical; not every planning or review task is of that kind. Lower cost to the user is one purpose. The others are higher overall efficiency, more sensible use of computing resources, less unnecessary computation, and a more sustainable use of AI in economic and environmental terms. The right names for the idea are capability allocation, task–model fit and resource efficiency; token saving is one of several hoped-for benefits, none of them measured.

The cautions are part of the idea. A smaller model does not necessarily consume less energy from end to end. Parallel execution, repeated inference, coordination, verification and retries have their own cost, and cheap, fast, short and low-impact are four different properties that need not go together. A more capable model is also not thereby a safer one: the risk floor is a design assumption and a control, not a measured safeguard. Aegis made no systematic comparison of energy use, carbon emissions, execution efficiency or economic benefit. All of this is motive and hypothesis.

Orchestration has its own bill. Planning, handoffs, review and integration all cost model calls and time. For a small or tightly coupled piece of work, one capable agent in one session is probably the better choice. A multi-agent approach should pay off when the work is too large for one context, separable enough to cut into tasks, and valuable enough to justify review by another model. Where that boundary lies is what this project did not get to measure.

> **In this repository.** A deterministic engine picks a model tier for each task from its type and risk, with a risk floor. The number of tasks that may run at once is a ceiling the operator sets in the project's policy file (`maxConcurrency`, an integer from 1 to 10; the default is 3, and an invalid value falls back to 3 with a warning). The policy gate lowers it to 2 when the plan's worst risk level is L3 and to 1 for L4. The result is stored in the approved decision, and the scheduler enforces it as the most tasks in one batch. No command-line flag or dashboard control changes it. Token usage is recorded for each task where the harness reports it, together with its coverage, and is never presented as billing. There is no overall cost limit, no learning from outcomes, and **no measurement comparing quality, time or cost with any alternative**. The efficiency argument is a hypothesis.

### 8. Human-directed autonomy

The person should not have to supervise every step, and should never lose the decisions that are theirs. The design draws the line this way: the person owns the goal, the priorities, the authority that is granted and the acceptance of the result; agents own execution inside what was approved. The September architecture baseline, as quoted in ADR-007, puts it in six words: "Plan proposes; Policy decides; Human approves".

Intervention was meant to be driven by events, not by constant watching. The system would stop and ask when a decision is the person's to make: the requirements are ambiguous, a plan and its capabilities need approval, the scope or a constraint would change, a failure needs a new direction, a result is ready for acceptance. Otherwise it would proceed. How often it stopped was to be a setting, with three autonomy modes (Auto, Review Plan and Manual in the owner's terms; `full`, `guarded` and `manual` in the code) above a floor of operations that no mode can wave through.

> **In this repository.** Every governed run stops for human plan approval, and `aegis run` rejects `--autonomy`. Confirming the spec (what is wanted) and approving the plan (how, with which capabilities and models) are two separate gates. A failed task ends the run; it does not raise a question. Cancellation is cooperative and recorded. Approval of a changed scope in mid-run does not exist, because the plan cannot change in mid-run.

### 9. Have work challenged by something that did not produce it

An agent that reviews its own work in its own context shares the assumptions that produced the work, and tends to confirm them. Independent contexts and different models were therefore meant to do more than divide labour. They were meant to challenge: to find errors the author could not see, to question choices the author took for granted, and to hold each result against the original goal instead of against the author's account of it. Different models make different mistakes, so a reviewer of another family is more likely to catch what the writer missed.

Several distinct things go under the name of review, and the design wanted most of them:

| Mechanism | What it adds |
|---|---|
| Review in a fresh context | The reviewer has none of the writer's reasoning to lean on |
| Review by a different model of the same vendor | A different capability level, with much the same blind spots |
| Review by a model of another vendor | Different training and different failure modes |
| Adversarial critique | A reviewer whose task is to find fault, over rounds of objection and defence |
| Consistency checking across tasks | Results that are each acceptable and contradict one another |
| Findings returned to the planner | The plan can change because of what review found |
| Repair or re-planning | The finding is acted on |

None of these guarantees a correct result. A reviewer can share the writer's error, can be wrong where the writer was right, and can only judge what it is shown. Review raises the chance that a departure from the goal is noticed, and that is worth something only if somebody or something then acts on it.

> **In this repository.** Rows one, two and five exist. Rows three, four, six and seven do not exist (row three only in the narrow case described next; row four existed until 15 November as rounds on one model, see below). After all tasks have run, each result goes through static checks, a review model and a consistency check across tasks. The review model is started as a separate process in an empty directory with no tools granted, and its model is chosen to differ from the writer's. It is always a Claude model, so it is of another vendor only when the writer was an experimental Codex or DeepSeek text worker. Until 15 November 2026 a task of type `review` at risk level L3 or above ran as a debate (three rounds and a closing synthesis on the same model, so it added rounds and not a second opinion); that rule was removed and a review task is now one process like any other. Every verdict is recorded and none is enforced: a failed review does not stop the run, nothing returns to the planner, and no version of the code ever ran a task again after a failed review. The June plugin asked the model to do that in its instructions, and the scheduler has carried a retry primitive since June; nothing ever called it. The tests show that these mechanisms run and record their outputs. Nothing shows that review improved alignment with the goal, and in the one real run on record the review model accepted a claim that the worker had no means to check.

### 10. Keep execution, verification, approval and acceptance apart

Four facts are easily mistaken for one another:

- a task **ran** and reported something;
- its result was **reviewed or checked**, against a stated subject, with a stated verdict;
- a plan was **approved** by a person, for a stated scope;
- the outcome was **accepted** by a person.

Work can finish without being correct. A reviewer can pass something it was never shown. Approving a plan says that it may run with these capabilities; it says nothing about whether the result will be right, and it does not authorise actions outside the plan. A model's statement about its own work is a claim, not evidence. So each of the four is recorded separately, each record says what it covers, and where evidence is missing the system says "unverified" or "unknown" instead of filling the gap with success. The same thinking covers authority: what a task may do comes from a recorded policy decision, the approval is bound to the exact plan, the executable that starts a worker is checked against the one recorded at approval, and events are chained into one log so that an edit to an earlier entry can be detected.

This is the most developed part of the code, and it is where most of the engineering effort from mid-July onward went.

> **In this repository.** Lifecycle, plan approval, verification state and acceptance are separate projections of one append-only, HMAC-chained event log. A worker's report is treated as a claim; for implementation tasks the reviewer is given the declared files as captured when the task completed. Read the recorded verification state and reason for each scope. The limits matter as much: review results are **recorded, not enforced**; approver identity is not verified; removal of the log's newest entries is not detected. [Known limitations](../README.md#known-limitations) has the full list.

### 11. Close the loop, and keep experience below authority

The intended process is a cycle:

**understand → plan → approve → execute → review → verify → learn → re-plan**

Review findings, failed checks and what workers discover would return to the Plan Agent, which would repair, re-plan, ask for more evidence or bring the person in. The project would improve over several rounds without losing its original goal, because the recorded goal changes only when the person changes it. Evidence would drive the re-planning: a plan changes because something was observed, the change is recorded, and where it alters the scope it is approved.

Learning extends the loop across projects: what worked, what failed, which model did well on which kind of task. Here the design is deliberately cautious. Experience may inform; it must not silently become authority. A stale or poisoned pattern that steers planning would act with the planner's weight and nobody's approval. The architecture record of July 2026 therefore keeps two memories apart, "with **no migration path in either direction**": evidence memory, which holds traceable records of what happened and the statistics that can be recomputed from them (success rates and how models performed among them), and preference memory, which holds qualitative conventions, project preferences and context from experience. (This sentence was corrected on 30 November 2026; it had described the second memory as preferences learned from the first.) The record lets anything learned that would shape policy enter only as a suggestion that the gate evaluates ([ADR-001](adr/ADR-001-canonical-architecture.md)).

> **In this repository.** The loop is the largest unbuilt part. The plan is produced once; a failed review is recorded with a suggested remediation, and nothing acts on it. Memory and pattern-store code exists behind manual commands and is not fed into planning; reuse of learned patterns was disabled in August 2026, when its provenance could not be shown. Re-planning across rounds is the owner's description of the original design, and no record in this repository specifies it in detail.

## Beyond software

Software was the first domain, not the intended boundary. The owner's intent was that the same approach should serve other complex, multi-stage work, because what makes a project hard to run with agents is mostly not specific to code: a goal has to be understood and refined, work has to be cut into dependent tasks that need different capabilities, intermediate artifacts pass between them, results need checking, a person decides the direction, and the state has to survive across sessions.

None of this was built, and no design record specifies it. Task types are fixed to software work, artifacts are files, and every harness profile is text or file editing. The table is an illustration; only its first column was ever attempted, and only in part.

| | Software | A scientific study | A video production |
|---|---|---|---|
| Goal | A feature or fix that meets a spec | A question answered, with stated confidence | A finished cut that meets a brief |
| Typical tasks | Research, implement, test, review | Literature search, method design, data analysis, replication, synthesis | Concept, script, storyboard, asset creation, edit, sound, grade |
| Artifacts handed on | Source files, test results | Annotated sources, protocols, datasets, notebooks, drafts | Scripts, boards, footage, audio, timelines, renders |
| Capabilities needed | A coding harness, build and test tools | Search and reading, statistics, laboratory or simulation tools | Image, video and audio models; editing tools |
| What verification means | Review of declared files, commands that pass or fail | Citation checks, re-analysis, replication, review of method | Compliance with the brief, technical quality control, rights clearance |
| Decisions that stay human | Scope, plan approval, acceptance | What to conclude and what to publish | Creative direction, the final cut |
| Where the risk lies | Wrong code accepted | A generated claim presented as a finding | Cost of regenerating assets; rights |

The row labels are what an orchestration layer would have to handle in any domain: goals, tasks, artifacts, capabilities, evidence and decisions. The cells are what it would have to learn anew each time. A research workflow has to keep a generated statement apart from an observation, and reviewing a file snapshot is no model for that. A production workflow passes large binary assets that no text reviewer can judge. Each domain would need its own task types, artifact model, harness adapters, verification methods and review interface.
