# Aegis

**A research project on human-directed collaboration between specialised AI agents, by NovumOrbis**

> **Status.** Development stopped in November 2026. Much of the engineering was carried out with AI coding agents. Aegis is research code, not production-ready software; it may contain bugs, incomplete features and inconsistent engineering practices. See [Known limitations](#known-limitations) before using it.

Aegis is a multi-agent collaboration architecture that NovumOrbis (the owner, in what follows) started in June 2026 and led independently. It set out to answer one question: how can complex, long-running work be shared among several AI agents without the person in charge losing the thread?

The answer it proposed has five parts. A person owns the goal and the decisions that matter. A strong **Plan Agent** works the goal out with that person and holds the whole design. Small, bounded tasks go to independent workers that run in native agent **harnesses** (complete agent programs such as Claude Code, with their own loop, tools and permissions), on models suited to each task. What the workers produce is reviewed by something other than its author, and what the review finds is meant to go back into planning, so that the work would improve over repeated rounds of plan, execute and review. A visual workspace, the **Dashboard** with its **Canvas**, keeps each project's goal, progress, decisions and evidence in front of the person, so that picking a project up again does not mean rebuilding it from logs and chat histories. The aim was a better overall balance of quality, time and money, not the lowest token bill.

Two things are described here, and they should not be confused:

- **The vision**: a persistent, human-directed environment in which different models, harnesses and specialised agents collaborate on complex work. Software came first; research, media production and other multi-stage work were meant to follow.
- **The artifact**: an unfinished research implementation, written in TypeScript for Node.js as a command-line tool and a local dashboard that start agent CLIs (Claude Code by default). It implements one governed pass over a software task: clarify the goal, plan once, wait for a person to approve the plan, execute in parallel, and record review and checks. **The loop itself was not finished**, the canvas is read-only (an editable prototype of June 2026 was later removed), and nothing beyond software was built. The code was tested offline against stand-ins; no real end-to-end run of the current tree is on record, and one small real run is on record for an earlier tree (see [Evidence](#evidence)).

Nothing here shows that the approach is correct, secure, or better than other systems. What the repository offers is the reasoning, the partial system that came out of trying to build it, and a record of the distance between the two.

**Contents**

- *The ideas:* [Why Aegis](#why-aegis) · [Conceptual architecture](#conceptual-architecture) · [Design philosophy](#design-philosophy) · [Beyond software](#beyond-software)
- *What was built:* [Original vision and what this snapshot contains](#original-vision-and-what-this-snapshot-contains) · [How it works](#how-it-works) · [Harnesses](#harnesses) · [Aegis and AMI](#aegis-and-ami)
- *The record:* [How the project evolved](#how-the-project-evolved) · [Why development stopped](#why-development-stopped) · [What the attempt taught, and what it leaves open](#what-the-attempt-taught-and-what-it-leaves-open)
- *Reference:* [Build and inspect](#build-and-inspect) · [Known limitations](#known-limitations) · [Running the governed workflow](#running-the-governed-workflow) · [Evidence](#evidence) · [Not available in this preview](#not-available-in-this-preview) · [Publication status](#publication-status) · [License and attribution](#license-and-attribution)

A reader with five minutes should read [Why Aegis](#why-aegis) and the table under [Original vision and what this snapshot contains](#original-vision-and-what-this-snapshot-contains). To look at the code, start at [How it works](#how-it-works).

## Why Aegis

An AI agent can often complete a well-specified task. A project is something else: a goal that has to hold for days or weeks, many tasks that depend on each other, several kinds of skill, results that must be checked, and decisions only a person can make. Five observations about that gap shaped the design. They are the owner's account of the motivation, and Aegis measured none of these effects; [Where the ideas came from](#where-the-ideas-came-from) sets out what the project's records do and do not show.

### Long contexts drift

A larger context window lets an agent hold more. It does not decide what the agent attends to. Over a long session the original requirements share the window with tool output, abandoned attempts, intermediate decisions and later instructions that partly contradict earlier ones, and nothing marks which statement still holds. A requirement stated at the start, say that a public interface must not change, can be honoured for the first ten edits and broken on the thirtieth. This is **semantic drift**: every step is locally reasonable, and the work as a whole ends up somewhere the goal never pointed. An agent that has drifted then reviews its own work with the same assumptions that produced it.

Giving every agent the whole history does not solve this. It multiplies cost and hands each agent more stale material to weigh. The useful question is which part of the context is authoritative.

### The person becomes the bottleneck

Someone who runs several agent-driven projects has to switch between them. Coming back to one after a day spent on another, they need to know what the goal was and which decisions were taken, what is finished and what failed, what was checked and what was merely claimed, what changed since they last looked, and what is waiting for them. When all of that lives in terminal scrollback and chat transcripts, every switch costs time and attention, and it is easy to carry a decision from one project into another by mistake. The more work the agents can do unattended, the more the person's attention becomes the scarce resource.

### No single model or tool is best at everything

Models differ in reasoning depth, coding, research, critique, languages, speed and price. Much of what an agent can do also belongs to its harness and not to the model alone. Running everything on one model in one harness leaves capability unused. It also gives up the simplest form of second opinion: review by something that fails differently.

### Agents in parallel still have to be coordinated

Agents started in parallel can duplicate each other, overwrite each other and lose constraints at every handoff. A reviewer can find a problem that nobody acts on. Each added agent brings coordination, integration and supervision costs, and past some point those exceed what it contributes. Aegis's own longest cross-harness experiment, a chain of seven text tasks over three harnesses, completed only after three failed attempts ([real harness experiments](docs/history/real-harness-experiments.md)).

### A finished task has not been shown correct

An agent that reports success has made a claim. A reviewer that returns "pass" has given a verdict on what it was shown. An approved plan authorises that plan and nothing more. Aegis met the difference in its own code: an audit in July 2026 found a checker that announced "Executor identity binds" while it compared only the names of the model and the harness ([ADR-001](docs/adr/ADR-001-canonical-architecture.md)).

Running more agents at once is the easy part. The question Aegis asked is how agents with complementary abilities can work toward one goal while the goal stays intact, the dependencies stay coordinated, and the whole stays understandable and controllable for the person responsible.

## Conceptual architecture

The picture shows the intended collaboration model, which is wider than the workflow this repository implements. Solid lines exist in the code in some form; dotted lines and starred items were intended and never built. The table under [Original vision and what this snapshot contains](#original-vision-and-what-this-snapshot-contains) says how much of each solid part exists.

```text
                                      HUMAN
                 goals . constraints . approvals . acceptance
                                      ^  |
                                      |  v
+--------------------------------------------------------------------------------+
| DASHBOARD / CANVAS                                                             |
| one workspace over several projects: where each stands, what changed (*),      |
| what is blocked, what is waiting for a decision                                |
+--------------------------------------------------------------------------------+
                                      ^  |    same governance primitives as the CLI
                                      |  v
+--------------------------------------------------------------------------------+
| DURABLE PROJECT STATE                                                          |
| confirmed spec . plan graph . policy decisions . approvals . event log .       |
| review evidence . acceptance records . experience (*)                          |
+--------------------------------------------------------------------------------+
        ^  |                          ^  |                          ^  |
        |  v                          |  v                          |  v
+----------------+   plan    +------------------+  handoff  +--------------------+
| PLAN AGENT     | --------> | DETERMINISTIC    | --------> | WORKERS            |
| whole goal,    |           | CORE             |  contract | fresh context each;|
| one design     |           | policy, schedule,|           | native harnesses,  |
|                |           | model assignment |           | a model per task   |
+----------------+           +------------------+           +--------------------+
        ^                                                             |
        :                                                             | results,
        :   findings, failures, new evidence (*)                      v artifacts
        :                                                   +--------------------+
        + . . . . . . . . . . . . . . . . . . . . . . . . . | REVIEW AND CHECKS  |
                                                            | a different model; |
                                                            | real commands      |
                                                            +--------------------+
```

In the intended design, read from the top: the person works through the Dashboard, which is a view of the recorded project state and holds no decisions of its own. The Plan Agent turns the confirmed goal into a task graph. Deterministic code decides what each task may do, which model it gets and when it runs. Each worker receives a handoff written for its one task. Review and checks produce evidence, which is recorded and, in the intended design, also returns to the Plan Agent for the next round.

## Design philosophy

Eleven ideas follow, in three groups: keeping the thread (1 to 4), using capability well (5 to 7) and keeping the work accountable (8 to 11). Each ends with a note on what this repository does about it. Quotations come from the project's own records of the time, which are historical and do not describe the current code.

### 1. Keep the intent outside the conversation

The goal a person agreed to should stay authoritative however many contexts the work passes through. That is only possible if the goal exists somewhere other than in a growing transcript: as a recorded artifact with a known author and version, which later steps can be checked against and which only a deliberate decision can change. The README of late June 2026 already says of the clarification step that the "confirmed spec becomes the audit ground truth".

In the intended architecture the Plan Agent is the keeper of that artifact. It would work with the person until the purpose, the scope, the constraints and the acceptance criteria are explicit, and keep apart what is settled and what may still be revised. When it had to pick the work up again, it would rebuild its understanding from the recorded intent, the plan and the verified results, not from whatever remained in a chat window. A worker's local context would never be the source of truth for the project, and a local implementation choice that changed the design would have to come back as a question instead of arriving as a fact.

> **In this repository.** The planner's two jobs are split between two roles. A Spec Agent holds a bounded clarification dialogue (five rounds by default) and produces a structured spec with scope, acceptance criteria, constraints and edge cases; the person confirms it, and the confirmation goes into the audit log with a hash of the spec. A Plan Agent then decomposes the goal in one call, and approval is bound to a hash of that plan. A governed run reads no record of invariants or decisions from earlier runs (the legacy memory commands keep past decisions, and the run path does not use them), and the planner is never called a second time, so rebuilding its understanding across rounds was never exercised.

### 2. Plan globally, execute locally

Planning is where a strong model earns its cost: it has to hold the whole goal, the shape of the product and the trade-offs between its parts. Execution is different. Most tasks, once well cut, need only their own description, the results they depend on and the files they touch. So the plan is a graph of small, typed tasks with explicit dependencies, and each task goes to an independent worker that starts from a fresh context built for that task.

Two separate benefits were expected from this, and neither depends on the other.

- **Focused, independent contexts.** A worker that sees only its own task, the approved goal and the results it depends on has less to be distracted by and less room to drift, and its output is easier to review. This was a first-class motive of the design, the answer to the long-context problem described above, and it holds even when tasks run one after another.
- **Parallel execution.** Tasks that do not depend on each other can run at the same time, which shortens the elapsed time. It does not reduce the total work, and it is safe only if the tasks do not touch the same files.

Small tasks also let simpler work go to faster or cheaper models. The intention was not to make workers mechanical: a worker is a full agent, applied to one bounded problem while the planning layer keeps the larger one.

Four kinds of independence are easily run together and are kept apart here: a separate process, a separate context, a different model and a separate workspace. Having the first two says nothing about the last two.

This has costs. A planner must know enough in advance to cut the work well, and tasks that discover their scope as they go fit badly. A plan is only as good as the planning call that produced it. Each boundary between tasks is also a place where a constraint can be lost, and workers with independent contexts can still overwrite each other when they share one working directory.

> **In this repository.** One planning call returns a dependency graph of tasks typed `research`, `implement`, `review`, `test` or `deliver`; implementation tasks must declare the files they will write. Each task runs as its own harness process with a prompt built for it, so separate processes and separate contexts exist. Tasks whose dependencies are met run together, up to a ceiling the operator sets (see idea 7). A separate workspace does not exist: every worker edits the same target directory. Since 16 November 2026 plan validation refuses a plan in which two implementation tasks with no dependency order declare the same file; writes a task did not declare are not checked. Each approved task starts exactly one worker process: two rules that once turned a task into several workers were removed on 15 November 2026 (see [November 2026 remediation](#november-2026-remediation)). By default the stronger `opus` tier goes to clarification and the `sonnet` tier to planning; policy can raise the planning tier and cannot lower either. Whether small contexts reduce drift was not measured.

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

The **Canvas** is the graph behind those answers. (In the code, "canvas" is also the name of the dashboard's project-wide view, which began in June as one card for each run.) One task graph was to serve two readers. For the machine it is the execution order. For the person it is the picture of the project: parallel branches, blocked tasks, failures, cost and review status at a glance, with several projects side by side in one workspace. The runtime design of June 2026 states the intent in one sentence: "The graph is the thing a future visual editor edits." The longer vision, which that design calls a "DaVinci/ComfyUI-style" visual node editor, was to work on the graph directly: re-wire a dependency, hold a task for review, re-run one task, branch from an earlier state and compare the outputs ([orchestration-runtime](docs/design/orchestration-runtime.md)).

The Dashboard is also where authority is exercised. A decision record of September 2026 makes it the normal human control surface and gives the reason: "Governance that a normal operator can reach only through a terminal is not effective human control for that operator." The same record insists that the interface holds no authority of its own; it is "a presentation/control surface over the governance core, not a parallel governance implementation" ([ADR-007](docs/adr/ADR-007-human-governance-ux-v1.md)). An approval, cancellation or acceptance made in the Dashboard goes through the same primitive as the command line and writes the same record, so the interface cannot grant what the core would refuse.

**The editable canvas existed, as a prototype.** On 27 June 2026 (commit `d160d4f`) the dashboard gained an interactive editor for the task graph. While a plan was waiting for review, a person could add and delete tasks, edit a task's name, description, type, risk level, model hint and token estimate, create a dependency by choosing a source task and then a target task, delete a dependency, and save. The server validated the result, including a check for cycles, re-evaluated policy, refused the save once execution had started or if the plan file had changed since it was loaded, and wrote the plan file that the scheduler of the time then read. Automated tests covered that server contract over HTTP. No test or recorded session from the period shows the editor being used in a browser, so it is a functional prototype and not a validated feature.

The editor did not follow the runtime. From 29 June runs executed a plan graph that belonged to one run, while the editor went on writing a single global plan file. A write interface for the run-scoped graph was added and tested on 4 July, and the page never used it. On 2 August every dashboard write route was put behind an authenticated request boundary that the editor's page did not satisfy, which left its save inoperative. The editing controls were gone by 26 August (commit `8797cc8`), when the dashboard was narrowed to what demonstrably worked. ADR-007 then recorded that plan editing "must not be surfaced as a governance surface", because it edited a file that "carries no run identity". The remaining write routes have answered HTTP 410 since the start of October, and the interactive graph added in October is an inspector: it selects and highlights tasks and changes nothing.

Bringing the editor back would take more than restoring the buttons. Plan approval is now a recorded decision bound to one exact plan, so an edit after approval would be a new act of authority and would need its own re-approval step. That reading comes from a retrospective record ([engineering decision R-3](docs/history/engineering-decisions.md)). No record of the time gives it as the reason the editor was removed, and no such step was designed.

> **In this repository.** A local dashboard on the loopback address. It has a project selector and, for the selected project, an overview that sorts runs into those awaiting approval, those whose review needs attention, others that need the person, incidents, runs in flight and recently settled runs. It can create a run, answer and confirm clarification questions, approve or reject a plan, cancel, and record acceptance and feedback, and it shows the task graph with each task's status and review state. **The graph is read-only**: the editing routes answer HTTP 410. There is no workflow editing, no branching or re-running of tasks, and no summary across projects of what changed since the last visit.

### 5. Let code decide what code can decide

Models plan, work and review. Everything that has to be repeatable and explainable afterwards is ordinary deterministic code: the order of execution, what a task may do, which model it gets, whether a gate is open. A scheduling or policy decision made by a model cannot be replayed; one made by code can be re-derived from its inputs. The policy-gate design of June 2026 is blunt about it: the gate "must never call a model to decide grants — that would reintroduce the non-determinism the whole architecture exists to avoid". Learned or suggested preferences may propose, and only the gate decides: "A suggestion can never loosen the gate." ([policy-gate-and-model-selection](docs/design/policy-gate-and-model-selection.md))

> **In this repository.** Kept throughout. The scheduler that orders tasks into dependency waves is in the first commit; the policy gate (the code that decides what each task may do) followed on 20 June 2026, the convergence verdict of the clarification dialogue on 23 June and the model-assignment engine in August, and all of them are still code. The first commit's README credited the principle to the open-source project Bernstein.

### 6. Combine complementary capabilities

A multi-agent system should widen what the whole can do, not multiply copies of one model. The unit of capability is a combination: model, harness, tools, permissions and environment. One combination may suit architecture and planning, another implementation, another research, another reading images or video, another criticism. The intended system would assign tasks by what they need, let one agent consult another or escalate a hard problem, and have work reviewed by a different model, ideally from another vendor, because different models make different mistakes.

Two decisions followed. Workers were to run in native harnesses, with Aegis coordinating them from above instead of rebuilding their tool use; the harnesses improve on their own, and a home-made loop would always be behind. And knowledge about which model is good at what, at what price and availability, changes too fast to hard-code, so it was to come from **AMI** (Agent Model Intelligence), a separate project by the same author, first named in this repository's code in August 2026. [Aegis and AMI](#aegis-and-ami) describes the intended boundary between the two.

Diversity does not improve results by itself, and it is not free. Each harness has its own process model, configuration, transcript format and permission scheme, and needs its own adapter and tests. An orchestrator outside the harness can ask a third-party CLI to restrict itself but cannot prove what the CLI enforces, and it sees tool use only through the harness's own transcript. Outputs from different models differ in style and reliability, which makes integration and review harder, and every message between agents is a place for misunderstanding. The project's own cross-harness experiments were text-only and needed repeated attempts.

> **In this repository.** Claude Code carries every role. Codex and DeepSeek's `dsh` exist as experimental text-only workers, each admitted through an operator-written verification record, and a harness can hand a text subtask to another through an experimental, bounded delegation tool that goes back through Aegis. Model assignment is rule-based over a static catalogue. The reviewer is chosen to differ from the worker's model and is always a Claude model. Planner-directed consultation and escalation, review by another vendor's model, multimodal work and an AMI source were not built. See [Harnesses](#harnesses).

### 7. Optimise the whole outcome, not the token count

What matters is the total cost of reaching a result someone can accept: the quality of the result, the elapsed time, model and tool spend, failed attempts and rework, the cost of verification, the overhead of coordination, and the attention of the person supervising. A cheap run that produces unreliable work is expensive once debugging, repetition and human repair are counted. A strong model is worth its price where a decision shapes everything after it, in planning and in review, and often not for a small, well-specified task.

The design therefore spends capability by position: strong models for planning and evaluation, suitable faster or cheaper models for bounded execution, and a floor so that a high-risk task never gets a weak model. Parallel execution was meant to buy time, and the June design is explicit that it does not buy tokens: "Concurrency doesn't change *total* spend — same tokens either way. It changes *burst rate* and blast radius if something loops."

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

> **In this repository.** Lifecycle, plan approval, verification state and acceptance are separate projections of one append-only, HMAC-chained event log. A worker's report is treated as a claim; for implementation tasks the reviewer is given the declared files as captured when the task completed. A failed, skipped, simulated or missing review is shown as such and never as verified. The limits matter as much: review results are **recorded, not enforced**; approver identity is not verified; removal of the log's newest entries is not detected. [Known limitations](#known-limitations) has the full list.

### 11. Close the loop, and keep experience below authority

The intended process is a cycle:

**understand → plan → approve → execute → review → verify → learn → re-plan**

Review findings, failed checks and what workers discover would return to the Plan Agent, which would repair, re-plan, ask for more evidence or bring the person in. The project would improve over several rounds without losing its original goal, because the recorded goal changes only when the person changes it. Evidence would drive the re-planning: a plan changes because something was observed, the change is recorded, and where it alters the scope it is approved.

Learning extends the loop across projects: what worked, what failed, which model did well on which kind of task. Here the design is deliberately cautious. Experience may inform; it must not silently become authority. A stale or poisoned pattern that steers planning would act with the planner's weight and nobody's approval. The architecture record of July 2026 therefore keeps two memories apart, evidence of what happened and preferences learned from it, "with **no migration path in either direction**", and lets anything learned that would shape policy enter only as a suggestion that the gate evaluates ([ADR-001](docs/adr/ADR-001-canonical-architecture.md)).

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

## Original vision and what this snapshot contains

| Area | Original vision | In this snapshot |
|---|---|---|
| Plan Agent and requirements | A strong planner discusses the full requirement and product shape with the user, then plans in detail | **Partly implemented.** A bounded clarification dialogue (Spec Agent) and one structured planning call (Plan Agent), both through Claude Code. The role defaults are the `opus` tier for the Spec Agent and the `sonnet` tier for the Plan Agent |
| Plan loop | Worker output, review findings and check results return to the planner for repair, re-planning or further discussion | **Not implemented.** The plan is produced once. Suggested remediation is recorded in the audit log and used only for scoring and display; nothing acts on it |
| Small tasks | Focused tasks with explicit scope, dependencies and acceptance, to limit drift and context load | **Implemented** as a dependency graph of typed tasks; implementation tasks must declare the files they touch. The intended effect on model behaviour was not measured |
| Models by difficulty | Match model and harness to task difficulty, weighing quality, time and cost together; consult or escalate when needed | **Partly.** A rule-based assignment picks a Claude model tier from task type, risk, the planner's per-task hint and optional policy-file settings; a risk floor always applies. No consultation, escalation or outcome-based reassignment |
| Worker loop | Each worker iterates and checks its own work in a short loop before it reports back | **Left to the harness.** A worker is one harness process, and the harness's own agent loop does the iterating; Aegis adds no self-check step of its own and sees that loop only through Claude Code's transcript. Governed runs start one worker process per approved task; the earlier rules that split a large implementation task in two, or ran a high-risk review task as a debate, were removed on 15 November 2026 |
| Native harnesses | Workers run in real agent harnesses, not only behind HTTP APIs | Claude Code for every role. **Experimental:** Codex and DeepSeek (`dsh`) as text-only workers, each needing an operator-written verification record. See [Harnesses](#harnesses) |
| Parallelism and integration | Parallel workers with isolation and an integration step | Dependency-ordered waves under a ceiling the operator sets (`maxConcurrency`, 1 to 10, default 3, lowered for L3 and L4 plans). **No isolation and no merge step:** workers edit the same target directory in place. A worktree for each execution was built in June for the plugin path; `aegis run` never used it |
| Review | Whole-result audit, review by a different model, repair loop | Static checks, a Claude review model and a cross-task consistency check run after execution. **Results are recorded, not enforced.** The reviewer is always a Claude model. No repair |
| Real checks and delivery | Verified final product and explicit delivery | **Project checks** (operator-declared commands run by Aegis itself) are implemented and recorded; a failing check does not stop completion. No delivery step: the output is the edited target directory |
| Canvas | A graph-native canvas over many projects: watch runs, branch tasks, re-wire nodes, insert reviews and feedback loops by hand | **An editable prototype existed** from 27 June 2026 (add, delete and edit tasks and dependencies, validate, save) and was removed in August. In this snapshot: local dashboard with multi-project view, run creation, plan approval, cancellation, clarification replies, acceptance records. **The graph is read-only**; editing routes answer HTTP 410 |
| Autonomy | Auto, Review Plan and Manual modes; required approvals can never be bypassed | **Only human plan approval is reachable.** Every governed run stops for approval; `--autonomy` is rejected by `aegis run`. The three levels were implemented in June for the plugin path |
| Experience and AMI | Project memory and cross-project experience; AMI supplies outside model information | Memory and pattern-store code exists and is reachable only through manual commands. **It is not fed into planning.** No AMI source exists in this repository: the model-information contract that a code comment reserves for one (`ModelIntelligenceSource`) is implemented only by a static table |
| Pause and resume | Continue across sessions | **Checkpoint resume is disabled** at compile time, and its implementation was removed on 16 November 2026. `aegis run <run_id>` can continue an interrupted run from its audit log only when no task was in flight; if a task had started and has no recorded outcome, the run is aborted rather than the task re-run |
| Beyond code | The same loop for other work, such as multi-modal production | **Not implemented.** Task types are fixed to software work |

The table covers the parts of the vision that were not fully built. The parts that were (the recorded intent and the handoff, deterministic scheduling and policy, and the separation of execution, verification, approval and acceptance) are described under ideas 1, 3, 5 and 10.

"Not implemented" rows are part of the original design. They are kept here as unfinished research, not as a roadmap. [Where the ideas came from](#where-the-ideas-came-from) says how far the repository can date each part.

### Future research / unimplemented vision

The rows marked "Not implemented" or "Partly" above are the unfinished directions of the original design: the plan loop, isolation and integration of parallel work, review by a model of another vendor with repair, an editable canvas that works with run-scoped plans and bound approval, autonomy modes, experience fed back into planning, and work beyond code. Two more belong to the same list and concern a run that continues in a later process:

- **Automatic re-review after recovery.** A task that completed before an interruption and has no review record is not reviewed by the process that continues the run. It gets an explicit `AUDIT_UNVERIFIED` record (`audit_not_run_after_recovery`) and stays unverified. Reviewing such tasks on re-entry would mean rebuilding each result from the log and calling the review model again, after the plan was approved.
- **Review that is idempotent across sessions.** Review progress is not kept per task and per review layer in a form a later process can resume from, so a process that continues a run does not pick up a review that an earlier process started.

Neither is implemented, and no work on them is planned. The present behaviour states the gap in the audit log and never shows such a task as verified; [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md) has the detail.

## How it works

```
aegis project init NAME --working-dir TARGET       register the repository to work on
aegis run --goal "TEXT"
  1. bind the target directory to the run (refused if none is registered)
  2. Spec Agent asks clarifying questions (optional); you answer, then confirm the spec
  3. Plan Agent returns a task graph (one call)
  4. PolicyGate (deterministic policy code) fixes, per task: risk, tools,
     model tier, reviewer, and any project checks
  5. the run stops; a human approves or rejects the plan (terminal or dashboard)
  6. tasks run in dependency-ordered waves; each worker is one harness process
     started with only the tools its task was granted
  7. after all tasks: static audit, review model, consistency check   (recorded)
  8. project checks, if the policy file declares any                  (recorded)
  9. EXECUTION_COMPLETED is written
```

Steps 7 to 9 happen only when every task completed. If a task fails or times out, the tasks already running in that wave finish, and the run then stops with status `failed`: no review, no project checks and no `EXECUTION_COMPLETED`.

Each approved task is exactly one worker process. Independent tasks with no dependency between them still run in parallel in the same wave, up to the run's concurrency ceiling. Until 15 November 2026 two rules in `src/node-execution-plan.ts` could turn one task into several workers (a split of large implementation tasks, a debate for high-risk review tasks); they were removed, and a strategy now applies only to a node explicitly annotated with one. The planner contract rejects such an annotation before approval, and `aegis run` refuses a node that still carries a non-`single` strategy before any worker is admitted or started (recorded as `NODE_FAILED`). The multi-agent strategy implementations (parallel split, sequential pipeline, debate, mixture of agents) were removed on 15 November 2026; they remain in the curated Git history.

"Completed" means the run finished. It does not mean a review or a check passed. Lifecycle, plan approval, verification state, acceptance and cost are reported separately. For a completed run, `aegis run` now reports an `outcome` (execution, verification state and reason, `verified`, acceptance) and exits with status 3 when the run completed but verification is not `VERIFIED` (`UNVERIFIED` or `UNKNOWN_LEGACY`); `VERIFIED` or a verification skipped by policy exits 0. A run that stops as `failed` exits with status 1 (since 15 November 2026; before, only the refusal for a missing target directory did). A run paused at a gate or cancelled as asked exits 0. Use `governance-status` and `quality-score` to read verification in detail.

An invented example makes the steps concrete; it is not a record of a real run. The goal is "add rate limiting to the login endpoint". The Spec Agent asks whether the limit applies per account or per address and what the endpoint should return when it is exceeded; the person answers and confirms the spec. The Plan Agent returns four tasks: read the existing middleware (`research`), write the limiter and wire it into the route (`implement`, declaring two files), write its tests (`implement`, declaring one file), and a final `review`. The policy gate gives the first and last task read-only file access and the two implementation tasks file editing, picks a model tier and a reviewer for each, and attaches the `npm test` project check that the operator declared. The person approves. The research task runs alone, the two implementation tasks run side by side in the same directory, and the review task runs last. The review model is then shown the three declared files as they were captured, the project check runs, and the run is marked completed whatever those two reported. What the person has at the end is an edited working directory, an audit log, and separate answers to three questions: did it run, what did the reviews and checks say, and has anyone accepted the result.

Where to start reading:

| File | Role |
|---|---|
| `bin/aegis.js`, `bin/aegis-dashboard.js`, `bin/dashboard.html` | CLI, local dashboard server, single-page dashboard. Plain JavaScript, outside type-checking and lint |
| `src/orchestration-runtime.ts` | The run state machine: `startRun`, planning, approval, waves, post-run audit |
| `src/spec-agent.ts`, `src/planner-contract.ts`, `src/node-context.ts` | The clarification dialogue, the planner's output contract, and the prompt each worker is handed |
| `src/execute-node.ts`, `src/claude-code-adapter.ts`, `src/subagent-bridge.ts` | One task: authority checks, harness launch, exact CLI arguments, child environment |
| `src/policy-gate.ts`, `src/node-capability-authority.ts`, `src/execution-profile.ts` | What a task may do, and which harness may serve which profile |
| `src/plan-approval.ts`, `src/cancellation.ts`, `src/acceptance-record.ts`, `src/human-governance.ts` | The governance primitives shared by the CLI and the dashboard |
| `src/audit-log.ts`, `src/lifecycle-projection.ts`, `src/verification-state.ts` | HMAC-chained event log and the read-side projections built from it |
| `src/project-check.ts` | Operator-declared commands run by Aegis after the plan's work |

Most of the code is authority binding and truthful reporting: a failed, skipped, simulated or unknown review is never shown as verified. That part is the most complete.

Longer references: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (lifecycle, state, dashboard routes), [docs/harnesses.md](docs/harnesses.md) (how each harness is launched and constrained), [docs/known-limitations.md](docs/known-limitations.md) (limits in detail). They were restored from the development line and corrected against the source in November 2026.

Historical records, each headed by a note that says how it differs from the current code: [docs/adr/](docs/adr/README.md) (architecture decision records) and [docs/design/](docs/adr/README.md#design-records) (design documents). They show how the design evolved; they do not describe this snapshot.

Code kept for study but not reachable from the CLI or dashboard: `src/recursive-orchestration.ts` and the older provider executors. `src/r3-output-contract.ts` is a fixture for one verification test. The former `src/serve-handler.ts`, `src/approval-gate.ts` (superseded by `src/plan-approval.ts`) and the `deliver()` adapters in `src/delivery-adapters.ts` had no production caller and were removed; only the delivery path guards, protected writer and lock remain. The dashboard's former run, graph, plan and provider-settings write handlers sat behind routes that answer HTTP 410 and have been removed; the 410 refusals remain. `package.json` declares no library entry point.

## Harnesses

A model API returns text. A harness (Claude Code, Codex CLI, DeepSeek `dsh`) is a full agent with its own loop, tools, sessions and permission system. Aegis starts harness processes and constrains them through their own command-line and configuration surfaces. It asks; it cannot prove what a third-party CLI enforces.

| | Claude Code | Codex CLI | DeepSeek `dsh` |
|---|---|---|---|
| Roles | Spec, Plan, worker, reviewer | Worker only | Worker only |
| Usable profiles | text; read-only file access for research, review and test tasks (research and review may also be granted web search, subject to policy); implement (Read/Write/Edit) | **text only** | **text only** (pinned `dsh` 0.2.1-rc.3) |
| Shell for workers | None. No worker type is granted Bash | Disabled | Disabled |
| How it is enabled | Default. Uses your local Claude Code login | Operator record in `policy.json` (executable hash and model descriptor) | Operator record in `policy.json` (entry-script hash, dedicated home) |
| Model identity recorded | The id that was requested | The id that was requested | The id that was requested, when the pinned launch arguments carry it |
| Cost recorded | Token usage the CLI reports, with coverage; not billing | Token counts when the CLI reports them; no cost figure | Not recorded |
| Tool activity recorded | The worker CLI's own transcript | Not observed | Not observed |

Read/write profiles for Codex and DeepSeek are wired in source and switched off; they were never qualified on real harnesses. A task of type `test` can only read files; commands are run only by project checks.

## Aegis and AMI

AMI (Agent Model Intelligence) is a separate research project by the same author, begun in August 2026. Its question is **task–model fit**: which model, or combination of models, suits a given piece of agent work. One ranking of models cannot answer that, because what an agent can do depends on the model, on the surface and route it is reached through, on the harness around it and on the task. AMI therefore keeps those apart, attaches each benchmark observation to the harness and task it was measured with, records where every fact came from, and treats "unknown" and "insufficient evidence" as results.

The two projects were meant to meet at one narrow point. AMI would supply evidence: a versioned, digest-verified snapshot of model facts and, in its intended intelligence layer, a set of evaluated candidate models for a task, with the evidence and confidence for each. Aegis would keep every decision. Its policy gate, model assignment, scheduling and approval stay its own, and a new AMI snapshot would change nothing in Aegis until it was explicitly adopted. Model knowledge and routing authority were to stay in different hands.

| | Intended | Exists |
|---|---|---|
| AMI | Model facts with provenance, and an intelligence layer that evaluates candidate models for a task | A factual foundation: schemas, a validated snapshot format, source adapters, a rights-gated public reference and a small curated registry. No capability mapping, ranking or recommendation; its command-line tool refuses those requests |
| Aegis | Reads an adopted AMI snapshot through a narrow interface; assignment stays rule-based and its own | The interface (`ModelIntelligenceSource` in `src/model-intelligence/types.ts`, with a comment that names a future AMI source) and one implementation of it, a static table of four Claude models |
| Between them | Adoption of a snapshot recorded in the audit log | Nothing. No adapter, data exchange or shared code was built in either repository |

AMI has its own repository (`NovumOrbis/agent-model-intelligence`), history and licences: Apache-2.0 for its code and schemas, CC BY 4.0 for its own documentation.
<!-- Enable this link when both repositories are public: [Agent Model Intelligence](https://github.com/NovumOrbis/agent-model-intelligence) -->

## How the project evolved

| When | What | Basis |
|---|---|---|
| June 2026 | First commit (15 June, consolidating earlier work): Claude Code plugin with a Plan Agent definition, DAG decomposition, scheduler, LLM judge, HMAC audit log, pattern store, cost ledger. By the end of June: policy gate, dashboard, canvas, memory, autonomy levels, checkpoints, a harness registry and a spec-clarification agent had appeared | Git history of this repository, one commit per original commit. Early commits are large consolidated commits, so they date the work but are not a day-by-day record |
| July to September 2026 | Plan-approval gate, rule-based model assignment with a static catalogue, separate verification states, human-governance records; narrowing to a single-harness (Claude Code) pre-alpha, frozen on 5 September and labelled `0.6.0-prealpha.1` on 1 October | Git history of this repository, one commit per milestone |
| October 2026 | Truthfulness work on verification, cost and lifecycle reporting; experimental Codex and DeepSeek text workers, bounded delegation and project checks, labelled `4.0.0-preview.1` | Git history of this repository, one commit per milestone |
| November 2026 | Development stopped; two source audits, a bounded set of fixes with regression tests, a documentation close-out (restored design records, a summary of the historical harness experiments) and this snapshot | This repository |

The history has three movements. In June and early July the project grew outward: within two weeks a Claude Code plugin became a standalone engine with a policy gate, a dashboard and canvas, autonomy levels, provider executors, memory and an editable graph, the widest the architecture ever was, and early July added a mixture-of-agents strategy and a serve API. From mid-July to September it turned inward. Almost all new work went into authority and evidence (a threat boundary, executor identity, bound approvals, verification states, human governance), and several of the earlier features were switched off because they could not be shown to respect that model. In October it reached outward again, more carefully, with truthful reporting of verification and cost and with experimental workers in two more harnesses.

Version labels are internal stage names. There has never been a public release, tag or package. The Git history of this repository is a curated rebuild made in November 2026, with July to October summarised in milestone commits; [docs/history/git-history.md](docs/history/git-history.md) says how it was made.

The engineering history in more detail:

- [Development timeline](docs/history/development-timeline.md): June to November month by month, what each month built, the evidence for it and how it led to the next
- [Architecture evolution](docs/history/architecture-evolution.md): how the structure changed, stage by stage, with the modules at each point
- [Engineering decisions and trade-offs](docs/history/engineering-decisions.md): sixteen retrospective decision records
- [Real harness experiments](docs/history/real-harness-experiments.md): the recorded runs against real models, on earlier source trees, with their evidence grades
- [Git history](docs/history/git-history.md): how this history was made
- [Verification history](docs/history/verification-history.md): kinds of evidence and how testing developed
- [Historical decision and design records](docs/adr/README.md): the contemporary ADRs and design documents

### Where the ideas came from

The first commit credits six engineering principles to existing open-source projects, and those credits stand: "Trust Nothing, Verify Everything", a fresh reviewer on re-audit and cross-model adversarial review (Metaswarm); deterministic scheduling and an HMAC-chained audit log (Bernstein); a three-layer quality check (patterns published by wshobson). The projects named under [Why development stopped](#why-development-stopped) are later context, not sources. No claim of priority is made for any idea in this README.

How far this repository can date the parts of the design that the sections above rely on ([the development timeline](docs/history/development-timeline.md#where-the-ideas-came-from) has the full list):

| Part of the design | Earliest trace in this repository |
|---|---|
| Plan Agent, task graph, deterministic scheduling, three-layer audit, HMAC audit log, pattern store, cost ledger, approval gates | 15 June 2026, the first commit. Its README describes a "quality assurance and orchestration layer for Claude Code", and its only multi-model element is review by a different model |
| Policy gate with a risk-based model floor; local dashboard; a first canvas with one card for each run | 20 and 21 June (design record dated 16 June) |
| A spawned process for each task | In the first commit's bridge; made mandatory for every task on 22 June, with a self-contained prompt. The reason given then was that a task should run on its assigned model and report measured token use; "clean context" is named as a benefit from 29 June |
| More than one harness | An optional multi-harness executor backend on 20 June; on 22 June a harness registry that lists Codex, OpenCode and Gemini as unavailable without that backend; provider executors on 27 June; Codex and DeepSeek workers and governed delegation between harnesses in October |
| Spec Agent, autonomy levels, provider executors, two-layer memory, an editable task graph | 23 to 27 June. The editable task graph is commit `d160d4f` of 27 June; idea 4 says what it did and how it ended |
| Graph-native runtime and the visual node-editor vision | Design record dated 28 June; code on 29 June |
| Evidence memory and preference memory kept apart; the dashboard as the human governance surface | ADR-001, July; ADR-007, September |
| AMI as a separate model-intelligence project | A code comment of 15 August reserves the model-information contract for a future AMI source; the development timeline cites an architecture record of 5 September. No AMI source was built |
| Long-context drift as the motivating problem; the Dashboard as relief for a person who runs several projects; re-planning across rounds; work beyond software | The owner's account of the original intent. No contemporary record in this repository states these in such terms. They are recorded here and in the retrospective pages written in November 2026 |

## Why development stopped

During 2026 other agent systems and the harnesses themselves took on more of the same problems: decomposition, delegation, persistent work, recovery, memory and coordination. NovumOrbis judged that maintaining a separate orchestration layer, its adapters, its interface and its validation alone offered less and less in return, and that stronger models and native harnesses were likely to absorb part of what an outside orchestrator adds. That is a judgement about where to spend effort, not a finding that these problems are solved.

NovumOrbis gives one further reason: the time and effort went to other work that looked more promising. That is the owner's statement, made when this README was written; the written records of the pause do not state it.

The order of the work mattered too. From mid-July onward most of the effort went into authority and evidence, not into the plan loop, the canvas or experience ([engineering decision R-7](docs/history/engineering-decisions.md)). When work stopped, the parts of the vision that were most its own were therefore the least built.

These first-party documents give context, fixed to versions available by 4 November 2026. They describe other projects; they are not a comparison of results.

| Project | Context |
|---|---|
| [DeepSeek Super-agent prototype](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/README.md) | Research prototype of agent execution design; its README separates the prototype from a formal product |
| [Paperclip](https://github.com/paperclipai/paperclip/blob/a0c08517660fae993019f756e2defbefc4eef942/README.md) | Multi-agent coordination, governance, budgets and runtime adapters |
| [OpenRig](https://github.com/mvschwarz/openrig/blob/a7bd8fe50f6b44cff6cbd1de58f3ddf4212bd14a/README.md) | Persistent agent teams across Claude and Codex harnesses |
| [Symphony](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/README.md) | Issue-driven agent orchestration, presented as an engineering preview |
| [Hindsight](https://github.com/vectorize-io/hindsight/blob/1a37e009cbe9b8cd76b2c5d5b6c5745374e19507/README.md) | Memory retention, recall and reflection |

Commercial coding tools moved in the same direction over the same period. By their own pages:

| Date | Source | What the page describes |
|---|---|---|
| 27 August 2026 | [Google Antigravity, Teamwork](https://antigravity.google/blog/teamwork-when-ai-becomes-a-research-partner) | Agents that propose, critique and refine each other's work, with people keeping the objectives and the final acceptance |
| 10 September 2026 | [Cursor, Projects](https://cursor.com/blog/projects) | Persistent project context and a coordinating agent that directs other agents |
| Undated, read 15 November 2026 | [Cursor documentation, subagents](https://cursor.com/docs/subagents) | Subagents with their own context windows, run in parallel, optionally in separate worktrees |
| 13 November 2026 | [Google Research on Teamwork](https://research.google/blog/advancing-science-engineering-with-antigravitys-teamwork-feature/) | Partitioned contexts and critic agents in clean contexts; the results it reports are the vendor's own |

Similar work elsewhere shows that the problem is shared. It does not show that Aegis is correct, secure, original or ready for production, and it does not mean these projects share goals or safety boundaries. Nothing here supports a claim that Aegis came first, that it influenced any of these, or that their reported results confirm its design. A fuller comparison along nine dimensions, with dates and sources, is in [docs/history/contemporary-systems.md](docs/history/contemporary-systems.md).

## What the attempt taught, and what it leaves open

What Aegis left behind is narrower than what it set out to show: some things that became clear while building it, and the questions it started from, most of them still open.

The lessons are retrospective judgements, recorded with their evidence in [engineering decisions](docs/history/engineering-decisions.md) (record numbers in brackets). They come from one project and were not tested elsewhere.

- **An editor has to write the object the runtime executes and approves.** The June editor wrote one global plan file. Once runs executed a plan graph of their own, it had nothing valid to write, and it was removed instead of rebuilt (ADR-007, finding F-4; R-3 is a later reading).
- **Learned experience needs provenance before it may steer.** Without a record of where a pattern came from and who reviewed it, feeding it back into planning gives unreviewed material the planner's authority. So it was not fed back [R-6].
- **An orchestrator outside the harness knows only what the harness reports.** Using native harnesses saved rebuilding their agent loops and cost control: tool use is known from the harness's own transcript [R-4], and, as [Harnesses](#harnesses) records, restrictions are requested and not proven and a model id is what was asked for.
- **Reporting truthfully took most of the effort.** Authority binding and truthful reporting make up most of the code, and the test suite grew faster than the source. Most of August and September went into that work and not into the plan loop, the canvas or experience [R-7].
- **An unknown outcome is recorded as unknown.** An orchestrator that edits files in place cannot safely guess what a half-finished task did, so it neither re-runs the task nor declares it finished. The price is convenience: no checkpoint resume, no retry, and an interrupted run continues only when no task was in flight [R-11].
- **A feature that could not be shown safe was closed, not half-guarded.** This is why the current tree does less than the June code did [R-9].

The questions it leaves open:

- How can a project's intent survive long, multi-context agent work, and how would one measure whether it did?
- How should a planner be called again with evidence, so that a plan can change without the goal changing?
- When do heterogeneous models and harnesses add capability, and when do they only add integration cost?
- Where is the boundary beyond which decomposition and review cost more than they return?
- What does a person need to see in order to pick up one of several projects in a minute instead of an hour?
- Can an editable workflow and a binding approval be reconciled?
- How can learned experience inform planning while staying below policy and approval?
- Does the same structure hold for work that is not software?

The implementation answers none of these fully. It records one attempt, with its design choices, partial solutions and unfinished directions.

## Build and inspect

The source declares Node.js 20 or newer. That Node.js runs on a platform does not mean Aegis runs there.

| Platform | Status |
|---|---|
| macOS | The only verified platform. Type-checked, linted, built and tested on macOS 15 (arm64) with Node.js 22.22.0 |
| Linux | Not supported. The offline suite was run there once, on overlayfs, and three cases failed ([BUILD.md](BUILD.md)). No model or agent CLI was run on Linux |
| Windows (native) | Not supported and never run. Aegis opens executables, the audit log, state files and outputs only with `O_NOFOLLOW`, which Node.js does not provide on Windows; it refuses instead of opening them another way. Those refusals are intended, not faults to work around. [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md#platforms) lists further Windows defects that are not fixed |

```sh
npm ci --ignore-scripts
npm run typecheck
npm run build
```

These commands need the npm registry or a prepared cache. They need no model credentials and start no model.

After building, commands that touch no model and no target repository:

```sh
node bin/aegis.js --help
node bin/aegis.js --version
node bin/aegis.js project init demo --working-dir /absolute/path/to/an/existing/throwaway/repo
node bin/aegis.js project current
```

Aegis keeps its state in `./.aegis` of the directory you run it from, or in `AEGIS_ROOT`. Keep that outside the target repository.

Offline tests. Use the isolated harness, in a disposable copy, with a short private temporary directory exported as `TMPDIR` (macOS limits Unix socket paths to about 100 bytes). The harness refuses a copy that already holds Aegis state, so do not run it in the directory where you ran `project init` above unless `AEGIS_ROOT` pointed elsewhere:

```sh
node scripts/archive-tests.mjs core
```

It replaces `claude`, `codex`, `dsh`, `deepseek` and `aider` with inert stand-ins and uses a private `HOME`. Plain `npm test` inherits your `PATH`, `HOME` and environment; on a machine where real agent CLIs are installed and logged in, prefer the isolated form. [BUILD.md](BUILD.md) gives the isolated command for the whole suite and the recorded results.

Live execution is outside this minimal reproduction path.

## Known limitations

- **Operating boundary.** Designed for one trusted local user, not for multi-user hosts or untrusted repositories. There is no operating-system sandbox, stable API or stable persisted format.
- **It edits your repository in place.** Aegis edits your repository in place; there is no isolated workspace or repository copy for `aegis run`, and parallel workers share that one directory. Use a clean branch or a throwaway clone and inspect `git status --untracked-files=all`, `git diff` and `git diff --cached` yourself.
- **Parallel tasks share one directory.** Independent tasks run at the same time, up to `maxConcurrency` (1 to 10, default 3; the policy gate lowers it to 2 for a plan whose worst risk is L3 and to 1 for L4). Since 16 November 2026 a plan is refused when two implementation tasks with no dependency order between them declare the same file; writes a task did not declare are not checked, and there is no isolation or merge step. The earlier rules that turned one task into several workers (a split of large implementation tasks, a debate for high-risk review tasks) were removed on 15 November 2026; see [November 2026 remediation](#november-2026-remediation).
- **Review is recorded, not enforced.** Once every task has completed, a failed static check, a failing review verdict or a failing project check never stops `EXECUTION_COMPLETED`. A completed run whose verification is not `VERIFIED` exits with status 3 (see "Completed" above); a run that stopped as `failed` exits 1. A failing project check is recorded and shown, but it does not change the verification state derived from the reviews.
- **Review covers a captured subject.** For implementation tasks the reviewer sees the declared files as captured when the task completed; other tasks are response-only. This verifies a historical captured subject. It does not establish current working-tree equality. Files a worker changed without declaring them are not reviewed.
- **Continuing an interrupted run does not review earlier tasks.** If the process stops between tasks, `aegis run <run_id>` finishes the run without reviewing the tasks completed before the interruption (if a task was in flight, the run is aborted instead). Each earlier task that has no review record of its own gets an explicit unverified record (`audit_not_run_after_recovery`). Such tasks are never shown as verified, and they are not reviewed later. Automatic re-review is an unimplemented direction; see [Future research](#future-research--unimplemented-vision).
- **A time-out does not always mean the worker has stopped.** On time-out or output overflow a Claude Code worker is sent SIGTERM, then SIGKILL after 5 seconds, and the failure is recorded only after it has exited (or the error says its exit was not confirmed). Only that direct child is signalled; processes it started are not tracked, and the message says so. A Codex worker is handled the same way with shorter waits (SIGKILL after 1 second). A process either worker started can still write to the working directory after the failure is recorded. Check `git status` before starting another run in the same directory.
- **Tool removal for the planner and reviewer is requested, not proven.** Spec, Plan and review calls run in an empty temporary directory, are granted no tool, and are passed explicit denials for write, shell, network, delegation and the built-in read tools (Read, Grep, Glob, LS, NotebookRead). A deny list covers only the names it lists, and what the Claude Code CLI enforces was not checked on a real CLI. `AEGIS_ROLE_NO_BUILTIN_TOOLS=1` asks the CLI to remove every built-in tool for these calls instead; that mode has never been run against a real CLI and may break their structured output. The `no-tools` label on those records names the intended envelope.
- **The automatic checks are shallow.** The static check tests the worker's text for length, error words and mentions of files and of results; the consistency check notes two outputs that contain opposing words such as "pass" and "fail" as an advisory (since 16 November 2026 this no longer fails verification) and fails on a missing or very short upstream output. When the static check fails, the review model is not called; since 15 November 2026 the task is projected `UNVERIFIED` (reason `precondition_failed_static`), not as a review that was not required.
- **A damaged last line blocks the audit log until it is recovered.** If a write is cut off and leaves a partial last line, every later append fails. `aegis verify-chain --recover-torn-tail` (added 15 November 2026) removes only an unterminated, unparsable final fragment after an otherwise valid chain, keeping the fragment as authenticated evidence and chaining an `AUDIT_TAIL_RECOVERED` event. Any other damage is refused, and `--repair` stays unavailable.
- **The audit log has limits.** `verify-chain` detects edits, reordering and removal from the middle by someone without the key. It does not detect removal of the newest entries or of the whole file (the torn-tail recovery above does not change that), and by default the key is stored next to the log.
- **The policy file is trusted as found.** An unsigned `policy.json` is accepted. It cannot widen a task's tool capabilities, but it can add project checks (commands Aegis will run), delegation grants and autonomy settings. `policy-sign` detects edits only while the signature file is present; removing the signature, or restoring an older signed pair, is not detected.
- **Approval does not carry the target directory.** The target is bound to the run before approval and the dashboard shows it, but it is stored in the run record, not in the approval evidence.
- **Approver identity is not verified.** An approval records a source label. The dashboard gives its session cookie to a browser that loads its page from the loopback address; it cannot tell other local processes or users apart.
- **Your Claude Code user settings apply.** Calls read user-level settings, including hooks. Settings inside the target repository are not read.
- **The home-directory guard of cleanup covers three locations only.** Protected cleanup refuses the filesystem root, the home directory and the home directory's parent. Since 16 November 2026 the home directory is compared both as named and as resolved, so a home reached through a symbolic link is refused too; before, it was not recognised. Every other target is decided by the remaining checks (inside the approved root, not an ancestor of it).
- **No real end-to-end acceptance of this snapshot.** The real harness experiments on record were made on earlier source trees; the current tree was tested offline only. See [Evidence](#evidence).
- Cancellation is cooperative: a running worker process is not signalled, so a cancelled run stops when its current tasks finish or time out. No checkpoint resume; no retry. Model ids are requests, not proof of which model answered. Cost figures are not billing.


### November 2026 remediation

Six defects found in the audits were fixed on 15 November 2026, after the research phase had ended. They are listed apart so that the fixes are not read as part of what the original implementation did. Each has a regression test; none was exercised against a real harness.

| Item | Original implementation | November 2026 remediation | Current preview behaviour |
|---|---|---|---|
| Task becoming several workers | An implementation task estimated above 8,000 tokens was split into two workers; a review task at L3 or above ran as a three-round debate | The implicit rules were removed; the planner contract rejects a strategy annotation and a node that still carries one is refused before any worker is admitted | One worker process per approved task. Independent tasks still run in parallel in a wave, up to `maxConcurrency` (default 3; 2 at L3, 1 at L4). The strategy implementations were removed |
| Exit status of `aegis run` | Exited 0 whatever the verification, and 0 for a `failed` run except the missing-target refusal | A completed run reports an `outcome` and exits 3 if verification is not `VERIFIED`; a `failed` run exits 1 | Exit 3 for `UNVERIFIED` or `UNKNOWN_LEGACY`; 0 for `VERIFIED` or policy `SKIPPED`; 1 for `failed`. Completion is still not gated by review |
| Failed static check | Projected `SKIPPED` and shown as waived | Projected `UNVERIFIED`, reason `precondition_failed_static`; older records corrected on read | Never learning-eligible and never shown as waived |
| Torn last line of the audit log | Blocked every append; repair disabled | `verify-chain --recover-torn-tail` | Removes only an unterminated, unparsable final fragment, with authenticated evidence and a chained `AUDIT_TAIL_RECOVERED` event. Whole-entry truncation is still undetected |
| Time-out of a worker | One SIGTERM, no wait, failure recorded at once | Claude Code worker: SIGTERM, SIGKILL after 5 s, failure recorded after exit | Direct child only. The Codex worker got the same treatment on 16 November 2026 |
| Decoding of worker output | Claude Code stdout decoded as one UTF-8 stream only in transcript mode; stderr and non-transcript stdout decoded chunk by chunk | stdout and stderr each decoded as one UTF-8 stream in every mode | As remediated |

The historical CLI classification is Developer Preview / Restricted Research Preview. That label is not a publication approval, a release or a support commitment. Runtime messages that say "Public Pre-Alpha" use an internal historical stage name for this same snapshot.

More detail: [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md), [docs/known-limitations.md](docs/known-limitations.md) and [SECURITY.md](SECURITY.md).

## Running the governed workflow

**Not re-qualified for this snapshot.** The commands below are the ones the CLI accepts; no real run of the current tree is on record (see [Evidence](#evidence)). Before starting one, know that a governed run:

- **may consume model quota or cost money.** Every Spec, Plan, worker and review call starts a real harness process on your local Claude Code login (and on Codex or DeepSeek if you configured those workers). Aegis limits the number of clarification rounds and of tasks that run at once, but it has no overall token or cost limit for a run and is not a billing control;
- **sends data to external model providers.** Your goal, your answers to clarification questions, the plan, the files workers read in the target directory, and the worker output handed to the review model all leave your machine through the harness;
- **modifies files in the target workspace in place.** Workers edit the registered target directory directly. There is no copy, no isolation between parallel workers and no automatic rollback.

Use a throwaway clone or a clean branch. Exporting `ANTHROPIC_API_KEY` does **not** authenticate a governed run: provider credentials and endpoint variables are removed from child environments, and the run relies on the local Claude Code login.

```sh
node bin/aegis.js doctor                            # read-only readiness check
node bin/aegis.js run --goal "TEXT"                 # creates a run; stops at a question or at plan approval
node bin/aegis.js spec-reply EXEC_ID                # answer a clarification question
node bin/aegis.js spec-confirm EXEC_ID              # lock the spec
node bin/aegis.js await-approval EXEC_ID            # read the plan; approve or reject
node bin/aegis.js run RUN_ID                        # continue the run to its next stop
node bin/aegis.js run RUN_ID --status
node bin/aegis.js governance-status EXEC_ID         # approval, verification, acceptance
node bin/aegis.js quality-score EXEC_ID
node bin/aegis.js cost-summary EXEC_ID
node bin/aegis.js verify-chain
node bin/aegis.js dashboard                         # local dashboard on 127.0.0.1
```

`run --goal` prints the state of the new run, which carries two identifiers: `RUN_ID` names the run itself (continue, status, cancel), and `EXEC_ID` names its records in the audit log (spec, approval, governance, score, cost).

`run --goal`, `run RUN_ID` (without `--status`) and `spec-reply` start harness processes. `spec-confirm` and `await-approval` write run state without calling a model. `doctor`, `run RUN_ID --status`, `governance-status`, `quality-score`, `cost-summary` and `verify-chain` start no harness process and call no model. Only the top-level `node bin/aegis.js --help` prints help. Subcommands have no `--help` of their own and treat it as an ordinary argument, so do not use `dashboard --help` or `run --help` to explore.

A run for a project with no registered target fails with `target_working_directory_required`.

To have Aegis run real commands after the work, declare them in the project's `policy.json` (by default under the Aegis state directory, `.aegis/projects/NAME/policy.json`). They are bound into the decision you approve:

```json
{ "projectChecks": [ { "id": "unit", "argv": ["node", "--test"], "timeoutMs": 120000 } ] }
```

A check is executed directly, without a shell, in the target directory. A passing check shows that this command exited 0 and nothing more. `node bin/aegis.js policy-sign` writes a signature for the file; see the policy-file limitation above for what that does and does not protect.

## Evidence

| Kind | What exists | What it does not show |
|---|---|---|
| Static review | Type-check, lint and build; two source audits in November 2026. The second re-checked the first one's findings in a separate model context, extended to locking, cancellation, the policy gate, delegation, the dashboard and the Codex/DeepSeek event parsers, and fixed a bounded set of defects with regression tests | Internal reviews, not a third-party security audit |
| Offline tests | 262 test files with 5,625 registered cases (after the 15 November 2026 consolidation and the 16 November legacy cleanup and review corrections; 270 and 5,717 before them). In November 2026 the suite was run to completion for the first time, in an isolated offline environment and without the four browser files, first on the candidate before the fixes and then after them. After the fixes: 266 files, 5,678 cases, 5,676 passed, 0 failed, 2 skipped (opt-in cases that need historical logs not included here). The same selection was then repeated three times. Two repeats, after unused and unreachable dashboard code was removed, gave the same result. One, at the documentation close-out with no code change, gave 5,675 passed and 1 failed: a dashboard test that opens the host's default browser and depends on its timing (it passed in two of three separate re-runs). On 15 November 2026, after the remediation, the consolidation and the removal of unreachable code, the same selection gave 258 files, 5,547 cases, 5,545 passed, 0 failed, 2 skipped; the browser-dependent dashboard test now uses a stand-in opener. On 16 November 2026, after the legacy cleanup, the tree gave 255 files, 5,506 cases, 5,504 passed, 0 failed, 2 skipped; after three sets of review corrections with 60 more cases the same day, the tree gave 255 files, 5,566 cases, 5,564 passed, 0 failed, 2 skipped; after the workspace-cleanup and audit-lock corrections with 20 more cases, the final tree gave 258 files, 5,586 cases, 5,584 passed, 0 failed, 2 skipped on macOS (a run of the same tree on Linux overlayfs is described in BUILD.md). All cases run against stand-ins for the harnesses, planner and reviewer. See [BUILD.md](BUILD.md) and `ARCHIVE_TEST_MATRIX.md` | Stand-ins say nothing about model or harness behaviour. The four browser test files are not part of this run; one local observation of them is in BUILD.md and is not a browser qualification |
| Historical real harness runs (October 2026 and earlier, on **earlier source trees**; not reproducible from this repository). Summary and evidence grades: [docs/history/real-harness-experiments.md](docs/history/real-harness-experiments.md) | One captured Claude Code 2.1.201 session in which a delegation to DeepSeek failed. Written records of six one-off text delegations between Claude, Codex and DeepSeek (one direction needed three attempts) and of one seven-task text chain across the three harnesses that completed after three failed attempts | Nothing about the current tree. All were text only and ran on uncommitted trees. The chain used a **stub planner and stub reviewer** and a scripted approval. The delegations did not go through plan approval. No code was changed. The raw run records are not part of this repository and were not re-examined for this snapshot |
| Real end-to-end software task | **One recorded, on an earlier source tree.** On 13 October 2026 a governed run on a toy repository completed with real components: a Claude Code planner, an approval given in the dashboard, one worker that edited a source file and its test, one read-only review task, review-model verdicts for both tasks (one on the captured files, one on the response only), a passing consistency check and `EXECUTION_COMPLETED`, with a valid audit chain of 30 events. The operator ran the repository's tests afterwards and they passed; that was not an Aegis project check. The record lists its own open findings, among them under-counted cost, an approver the log cannot identify, and a review verdict that accepted a claim the worker had no means to check ([entry 9](docs/history/real-harness-experiments.md)). A status page also mentions one earlier end-to-end run, of which no record was found. No run of the current tree is on record | Anything beyond one small task on an earlier tree: a single run, with no baseline and no repetition. Nothing about end-to-end quality in general |
| The tool ledger | Records the tool calls the Claude Code CLI reports in its own transcript — not an OS-level trace of what those tools did. | Tool effects |

The fixes made in November 2026 were validated only by offline tests. None of them was exercised against a real harness, and the historical runs above were not repeated on the current tree.

## Not available in this preview

| Capability | Boundary |
|---|---|
| General multi-provider execution | Not generally qualified; experimental text workers have narrower scope. |
| Claude Code plugin | Not included; the plugin is not part of this preview. |
| Runs without a registered target | Rejected. |
| Remote execution | Disabled. The local loopback application/API provides run creation, spec interaction, approval/governance actions, cancellation, status/inspection; it is not a remote execution service/API. The diagnostic GET endpoints are not stable public APIs. |
| Checkpoint resume | Not supported by the preview workflow. |
| Automatic retry | Not supported by the preview workflow. |
| MoA (mixture of agents: several workers answer one task, one answer is combined) | Not available: the capability is disabled at compile time and its implementation was removed on 16 November 2026. |
| Recursive orchestration | Not qualified as a general feature; bounded delegation is experimental. |
| Whole-repository verification | Not established by declared-file evidence. |
| Plan/DAG editing | Not supported; the dashboard graph is read-only. |
| Provider configuration | No general public configuration API. |

## Publication status

This repository preserves the curated source and Git history of the `4.0.0-preview.1` line. It is not a release: no release, tag or package has been issued, and there is no roadmap. Development has stopped, with no maintenance commitment and no support or security-response commitment.

The [Evidence](#evidence) section records source reviews, re-checks in separate model contexts and offline tests. These do not constitute an independent third-party security audit or real-model end-to-end acceptance of the current tree.

## License and attribution

Project-owned code is under the MIT License (`LICENSE`), copyright NovumOrbis. The current tree contains no third-party code; earlier versions of the dashboard embedded three D3 modules under the ISC license, whose notice is kept in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). There are no runtime dependencies; development dependencies are listed in `package-lock.json` under their own licenses.

AMI (Agent Model Intelligence) is a separate project by the same author with its own repository and licenses.

Contributions are not being reviewed. If you reuse parts of this code, the limitations above travel with it. See [SECURITY.md](SECURITY.md), [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md), [HISTORY.md](HISTORY.md) and [BUILD.md](BUILD.md).
