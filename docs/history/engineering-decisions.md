# Engineering decisions and trade-offs

**Retrospective, written in November 2026.** These are sixteen short decision records reconstructed from the code, the commit history and the design records of the time. They are not contemporary ADRs and were never ratified; the five contemporary ADRs are in [docs/adr/](../adr/README.md). Each record says what was decided, why, what it cost and how it turned out, and points at the evidence. R-14 to R-16 record the 15 November 2026 correctness pass.

The *Why* and *Cost* paragraphs are readings of November 2026. Where the sources do not settle a point, the record says so. The month in which each decision took effect is in [development-timeline.md](development-timeline.md).

## R-1 A strong planner, deterministic everything else

**Decision.** One capable model plans (and, before planning, clarifies the goal with the user); scheduling, policy, model assignment and gating are ordinary code. Principle P2 of the June design: "scheduling uses deterministic code, not LLM" (the June README lists its design principles with the open-source projects it took them from; this one is credited to Bernstein).

**Why.** Planning is where a strong model pays for itself: it holds the whole goal, the product shape and the trade-offs. Scheduling and policy must be repeatable and explainable afterwards, which a model call is not.

**Cost.** A plan is only as good as one planning call. The intended loop — results and review findings going back to the planner for re-planning — needs the planner to be called again with evidence, and was never built.

**Outcome.** The split held from the first commit (`scheduler.ts`) and the policy gate of 20 June (`policy-gate.ts`) to the last tree (`assignment/engine.ts`). The plan loop is the largest unfinished part of the original design. Evidence: [design/policy-gate-and-model-selection](../design/policy-gate-and-model-selection.md) (June); README "Original vision".

## R-2 Small, typed tasks with declared files

**Decision.** The plan is a graph of small tasks with explicit dependencies; implementation tasks must declare the files they will touch.

**Why.** Small tasks keep a worker's context short and its goal stable, let cheaper or faster models take simpler tasks, and allow parallel waves. Declared files later gave review something exact to look at (artifact snapshots, September).

**Cost.** A planner has to know the files in advance; tasks that discover their scope while working do not fit. The effect on model behaviour was never measured.

**Outcome.** Kept throughout in `planner-contract.ts` and `artifact-scope.ts`. A third module, `scope-validator.ts`, carried part of it until it was removed on 15 November 2026 as code with no supported caller ([HISTORY.md](../../HISTORY.md)).

## R-3 A DAG for execution and a canvas for people

**Decision.** The task graph is both the execution order and the main view: a dashboard over several projects in which a person can watch, and originally edit, the workflow.

**Why.** A graph shows parallelism, blocking, cost and review status at a glance; an editable graph would let a person insert a review, re-wire a dependency or re-run part of the work, as in a node-based editing tool.

**Cost.** An edit to a running graph is an act of authority. Once plan approval became a recorded, bound decision (August), an edit after approval would have bypassed it.

**Outcome.** The editable DAG of June did not survive; in stages, set out in the clarification below, its saving stopped working, its controls were removed and its write routes came to answer HTTP 410. Watching and governance stayed (multi-project view, run creation, approval, cancellation). The single-round graph and the cross-round feedback loop were meant to look like one picture; only the single round exists. Evidence: Stages B and D in [architecture-evolution.md](architecture-evolution.md).

**Clarification, 15 November 2026.** A review of the Git history gives the sequence in more detail. The editor arrived on 27 June (commit `d160d4f`): in a plan's review phase a person could add, delete and edit tasks and dependencies and save, and the server validated the result and wrote a global plan file. From 29 June runs executed a plan graph of their own, which the editor never wrote. On 2 August the dashboard's write routes were put behind an authenticated request boundary that the editor's page did not satisfy, so saving stopped working, and the controls were gone by 26 August. ADR-007 (September) records that plan editing must not be offered as a governance surface because the file it edited carried no run identity. The write routes have answered HTTP 410 since the start of October. The reason given under "Cost" above, that an edit after approval would bypass the approval, is this retrospective's reading; no record of the time states it, and the editor only ever allowed edits before execution.

## R-4 Use native harnesses instead of rebuilding them

**Decision.** Workers run inside real agent harnesses — Claude Code from the start, Codex and DeepSeek's `dsh` in October — not behind a home-made agent loop.

**Why.** The harnesses already do tool use, editing, permission prompts and context handling well and improve on their own. Rebuilding that would be large and always behind.

**Cost.** Each harness has its own process model, configuration, transcript format and permission scheme, and each needs an adapter, a profile and tests. Aegis controls less: tool use is known only from the harness's own transcript.

**Outcome.** Claude Code carries every role. Codex and DeepSeek are text-only experimental workers. The early direct-API executors were never reachable from `aegis run` and were removed on 16 November 2026. Evidence: [../harnesses.md](../harnesses.md).

## R-5 Review by a different model

**Decision (vision).** The reviewer should differ from the writer — another model, ideally another vendor — because different models fail differently.

**What happened.** The June code had a second review by a different Claude model ("P6 — cross-model" in `llm-judge.ts`). A reviewer from another vendor was never built, and in the final tree the review model is always a Claude model.

**Outcome.** Review by a different vendor's model is unimplemented in the product and listed as future research in the README.

## R-6 Two memories, kept apart

**Decision.** Evidence memory (traceable records of what happened, and the statistics that can be recomputed from them, such as success rates and how models performed) and preference memory (qualitative conventions, project preferences and context from experience) are separate systems with no migration path between them. What is learned may suggest and must not silently become authority: it enters policy only as a suggestion the gate evaluates (ADR-001, July).

**Why.** Learned patterns that steer planning are an attack and error surface: a poisoned or stale pattern would act with the authority of the planner.

**Cost.** Without provenance and review of what is learned, experience cannot be fed back safely, so it was not fed back.

**Outcome.** The memory and pattern-store code exists and is reachable through manual commands; learned-pattern reuse was hard-disabled on 8 August, six days after a review had proposed requiring provenance for persisted patterns. Global and project experience, and the link to the separate AMI project, remain vision.

## R-7 Evidence and authority before features

**Decision.** From July onward, new work had to say what authority it relies on and what evidence it leaves: threat boundary (ADR-004), executor identity (ADR-006), bound policy decisions, fail-closed audit integrity, explicit verification states, human governance with CLI/dashboard parity (ADR-007).

**Why.** An orchestrator that edits code with several agents is only useful if a person can trust its record of what was approved, what ran and what was checked.

**Cost.** Most of August and September went into authority rather than into the loop, the canvas or experience. The test suite grew faster than the source (191 test files for 93 modules by September).

**Outcome.** The final tree's strongest property is that it reports gaps instead of hiding them. Evidence: [docs/adr/](../adr/README.md); [development-timeline.md](development-timeline.md).

## R-8 Plain files, no database, no runtime dependencies

**Decision.** TypeScript on Node.js with no runtime dependencies; state is an append-only JSONL log plus small JSON files written atomically under the project directory; the dashboard is a local loopback server with one HTML file.

**Why.** Easy to inspect, copy and audit; nothing to install; the log is the source of truth and everything else is a projection that can be rebuilt.

**Cost.** Concurrency needs file locks and careful write ordering; several November fixes were about exactly that (stale-broken locks, short writes). A cooperative same-user threat boundary is the most this design can promise.

**Outcome.** Kept. Evidence: `package.json`, `src/audit-log.ts`, `src/atomic-file.ts`, `src/persisted-append.ts`, ADR-004.

## R-9 Close what cannot be shown safe

**Decision.** When a feature could not be shown to respect the authority model, it was disabled in code rather than left half-guarded: MoA, checkpoint resume, execution resume and learned-pattern reuse by compile-time constants (August); the serve launcher (September) and graph editing (HTTP 410, October) by failing closed; autonomy levels beyond plan approval and recursive orchestration beyond contracts by having no run path.

**Why.** A disabled feature is honest; a partly guarded one invites trust it has not earned.

**Cost.** Much of the June breadth is not usable in the final tree.

**Outcome.** Each closed feature is listed in the README under "Not available in this preview". The hidden fan-out rules of the June PolicyGate (R-14) are the one place where a feature stayed in the tree, unshown in the approved plan, until 15 November. Why MoA, checkpoint resume and learned-pattern reuse were disabled beyond the commit subjects of 8 and 9 August is not established.

## R-10 Spend model capability where it pays, and record the cost

**Decision.** Choose the model per task from its type and risk, with a floor that higher-risk tasks never go below, instead of running every task on the strongest model; record token use per task so that the trade-off between quality, time and money can be seen.

**Why.** The aim was the best result at a sensible total cost, not the lowest token bill: the planner and the review justify a strong model, many small worker tasks do not. A floor keeps a cheap choice away from the tasks where a mistake costs most. The owner adds (statement of 30 November 2026) that the idea is capability allocation and not only saving: as models improve, fewer tasks need the strongest one, and matching model to task was meant to raise overall efficiency, use computing resources sensibly, avoid unnecessary computation and make the use of AI more sustainable, economically and environmentally. No record of the time states that wider motive.

**Cost.** Rule-based choice cannot learn from outcomes, and token counts are not billing data. Whether cheaper models on simpler tasks kept the quality was never measured, and neither was energy use: a smaller model does not necessarily use less energy end to end once coordination, verification and retries are counted. The June design optimised quality points per thousand tokens, which is not quality per unit of money, since prices differ by model. The risk floor is a design assumption and a control; a more capable model is not thereby a safer one. A learned model router was explored on a branch in July and never merged. For the external model information that AMI was meant to supply, only the seam was built: the `ModelIntelligenceSource` interface is defined (`src/model-intelligence/types.ts`) and is implemented by a static catalogue of four models. No adapter for an AMI snapshot was written, and the two projects were not integrated.

**Outcome.** The policy gate chose models by risk from 20 June; in August a deterministic assignment engine with recorded reasons and a static model catalogue took over that choice inside the policy gate, keeping the risk floor. Cost is recorded with its coverage and is never shown as billing. Evidence: `src/policy-gate.ts`, `src/assignment/engine.ts`, `src/model-intelligence/catalog.ts`, `src/cost-ledger.ts`.

## R-11 State from the log; recover only what can be shown

**Decision.** The append-only audit log is the source of truth, and run state is a projection of it. After a crash Aegis reconciles from the log and never re-runs or completes a task whose outcome is not recorded (ADR-002's reconcile-only recovery). Cancellation is an admission-blocking, auditable record, and concurrent writers are serialised with file locks and atomic writes.

**Why.** An orchestrator that edits code in place cannot safely guess what a half-finished task did. Re-running it could repeat a write or skip a review; claiming it finished would be false. A recorded "unknown" is worse for convenience and better for trust.

**Cost.** No checkpoint resume and no retry. A run interrupted while a task was in flight is aborted, and a continued run does not review the tasks finished before the interruption (it records them as unverified instead). Cancellation is cooperative: a running worker is not signalled. A lock left by a crash can need manual removal. Checkpoint resume, built in June, was disabled at compile time on 8 August because it could bypass the audit path.

**Outcome.** The design held, and the November audits found its weak points exactly in this area: a lock broken as stale during an append, short writes treated as success, an execution id minted outside the lifecycle lock. Each was fixed with a regression test. Evidence: ADR-002, `src/audit-log.ts`, `src/run-admission.ts`, `src/cancellation.ts`, `src/atomic-file.ts`, `src/persisted-append.ts`, [KNOWN_LIMITATIONS.md](../../KNOWN_LIMITATIONS.md).

## R-12 Review in fresh contexts, in rounds

**Decision.** Work is reviewed by a context that did not write it and carries none of its reasoning, and important work is reviewed again after it is changed (principle P3 of the June design: a fresh reviewer on re-audit). This applied to Aegis's own runs and, more strongly, to the way Aegis itself was developed.

**Why.** A model reviewing its own output in the same context shares its assumptions and tends to confirm them. A fresh context finds different faults, and a second round shows whether a fix introduced new ones.

**Cost.** Time and process. Much of August and September went into review rounds, corrective rounds and their records, and the reviews were internal; none of this is a third-party audit.

**Outcome.** ADR-004 went through six revisions after fresh-context reviews; the S1 implementation was reviewed in a fresh context and its findings closed the same day. In November one audit read the whole tree, a second re-checked each finding in a separate context before it was fixed, and each fix came with a regression test that fails on the code before the fix. Evidence: the audit commits of 10 and 11 November in this history; ADR-004 §18; [verification-history.md](verification-history.md).

## R-13 Stop, and publish the record

**Decision.** Stop active development and publish the code, the design records and the evidence as an experimental reference implementation.

**Why.** The owner's statement, November 2026: Aegis set out to supply, in a separate layer, task decomposition, collaboration between agents, model assignment, project management and human oversight. As models and native harnesses developed, the vendors began to build these into their own products, so that what an outside orchestrator provided was becoming part of the products themselves. For an independently developed project, building a general orchestration layer separately became less necessary, while the cost of adapting to and continuously validating several harnesses remained. The statement does not say that multi-agent orchestration lost its value, and it does not attribute the stop to stronger models alone, to a technical failure or to a security problem. No record written at the time of the pause gives a reason; this one is retrospective.

**Outcome.** This repository. The reasons are in the README under "Why development stopped".

## R-14 One worker per planned task

**Decision.** A governed run starts exactly one worker process for each approved task. The two automatic rules of the June PolicyGate (an implementation task above 8,000 estimated tokens split into two parallel workers; a review task at risk L3 or higher run as a three-round debate on one model) were removed on 15 November 2026. A strategy applies only when a plan annotates it, a plan that annotates a multi-worker strategy is refused by the planner contract before approval, and a governed dispatch of one is refused before any spawn.

**Why.** The approved plan is what a person approves and what the concurrency ceiling counts. A task that silently became two workers in one directory, or three review rounds, was neither shown nor counted.

**Cost.** Large tasks are no longer split automatically, so a planner must split them. Parallelism between independent tasks is unchanged. A multi-worker strategy has no governed path at all.

**Outcome.** The rules existed from 20 June and 22 June; they were never visible in the approved plan. Mixture-of-agents (7 July) had already been hard-disabled on 8 August (R-9). The change was committed on 15 November (`f1b3bde`); `fa90f46` then removed the unreachable multi-worker runners and kept the refusal, moved before any worker is admitted.

## R-15 Completed, verified and accepted are three facts

**Decision.** `aegis run` reports execution, verification and acceptance separately in an `outcome` object and exits with status 3 when a run completed but its verification is `UNVERIFIED` or `UNKNOWN_LEGACY`; `status: "completed"` means only that execution finished. A failed static check projects `UNVERIFIED` (`precondition_failed_static`) instead of `SKIPPED`, and is no longer learning-eligible or shown as waived; older `SKIPPED` records are corrected on read (A3, A6). Committed in `f1b3bde`; a `failed` run exits 1 from `fa90f46`.

**Why.** A script that reads exit status 0 as success would otherwise take an unreviewed run for a good one, and a skipped label hid that a check had failed. This extends R-7: a missing record is shown as missing.

**Cost.** A breaking change for scripts. Review still gates nothing: a run whose review fails still reaches `completed`; acceptance remains an explicit record only.

**Outcome.** Recorded in the change log of 15 November as a breaking change of the exit-status contract. The dashboard runner treats a non-zero exit as a failure only for a non-terminal run, so exit 3 is not shown as a failure.

## R-16 Recover only what can be shown; stop what was started

**Decision.** Three small decisions of the same pass. (A2) A torn final audit-log line is not repaired by re-signing: `aegis verify-chain --recover-torn-tail` keeps the fragment and its SHA-256 as key-authenticated evidence, truncates exactly those bytes and chains an `AUDIT_TAIL_RECOVERED` event, and refuses any other damage. (A5) A timed-out or over-limit Claude CLI worker is terminated (SIGTERM, then SIGKILL after 5 seconds, waiting for exit) before its failure is recorded; descendants are reported as untracked. (A17) Worker output is decoded as one UTF-8 stream. Committed in `f1b3bde`.

**Why.** R-11 says a recorded unknown beats a guessed outcome; a torn tail is the case where the log itself is the unknown, and recording it as an event keeps the chain honest. Recording a worker as failed while it still ran could leave it writing in the working tree after the record said it stopped.

**Cost.** Recovery is explicit and manual; truncation of whole entries at the end of the log is still not detected; processes the worker started are not signalled.

**Outcome.** Covered by regression tests: `src/audit-log-torn-tail-recovery.test.ts` and the A5/A17 cases in `src/subagent-bridge-cli-executor.test.ts`. The pass was not independently re-audited as a whole. The sources used for this page do not say what the other numbered items of the 15 November review (A4, A7 to A16) are.
