#!/usr/bin/env node
/**
 * Aegis CLI — the supported command-line surface over the verified engine.
 *
 * `aegis --help` groups the commands into the supported workflow, read-only
 * inspection, planning-only commands, and legacy/advanced compatibility
 * surfaces; `aegis --version` prints the package version.
 *
 * Most commands print JSON on stdout. Errors go to stderr with a non-zero
 * exit code.
 *
 * The compiled engine lives in ./dist (run `npm run build` once). If it is
 * missing, every command prints a clear remediation hint.
 */

import { existsSync, readFileSync } from "fs";
import { randomUUID } from "crypto";

async function loadEngine() {
  try {
    const [decomposer, scheduler, auditLog, patternStore, replay, qualityScorer, strategyAdapter, policyGate, modelSelection, checkpointStore, subagentBridge, omnigentExecutor, projectContext, projectCommands, executeNode, costLedger, costSummary, worktreeManager, autonomy, autonomyConfig, approvalLedger, batchApproval, specState, specTrigger, specAgent, decisionStore, memoryStore, memoryAgent, memoryContext, orchestrationRuntime, runStore, planGraph, executionIdMod, platformCapabilities, capabilityProfile, doctor, plannerFeasibility, planApproval, cancellation, operatorAttribution, governanceView, specReply, executionGates] = await Promise.all([
      import("../dist/decomposer.js"),
      import("../dist/scheduler.js"),
      import("../dist/audit-log.js"),
      import("../dist/pattern-store.js"),
      import("../dist/replay-engine.js"),
      import("../dist/quality-scorer.js"),
      import("../dist/strategy-adapter.js"),
      import("../dist/policy-gate.js"),
      import("../dist/model-selection.js"),
      import("../dist/checkpoint-store.js"),
      import("../dist/subagent-bridge.js"),
      import("../dist/omnigent-executor.js"),
      import("../dist/project-context.js"),
      import("../dist/project-commands.js"),
      import("../dist/execute-node.js"),
      import("../dist/cost-ledger.js"),
      import("../dist/cost-summary.js"),
      import("../dist/worktree-manager.js"),
      import("../dist/autonomy.js"),
      import("../dist/autonomy-config.js"),
      import("../dist/approval-ledger.js"),
      import("../dist/batch-approval.js"),
      import("../dist/spec-state.js"),
      import("../dist/spec-trigger.js"),
      import("../dist/spec-agent.js"),
      import("../dist/decision-store.js"),
      import("../dist/memory-store.js"),
      import("../dist/memory-agent.js"),
      import("../dist/memory-context.js"),
      import("../dist/orchestration-runtime.js"),
      import("../dist/run-store.js"),
      import("../dist/plan-graph.js"),
      import("../dist/execution-id.js"),
      import("../dist/platform-capabilities.js"),
      import("../dist/capability-profile.js"),
      import("../dist/doctor.js"),
      import("../dist/planner-feasibility.js"),
      import("../dist/plan-approval.js"),
      import("../dist/cancellation.js"),
      import("../dist/operator-attribution.js"),
      import("../dist/governance-view.js"),
      import("../dist/spec-reply.js"),
      import("../dist/execution-gates.js"),
    ]);
    return {
      ...executionIdMod,
      ...decomposer, ...scheduler, ...auditLog, ...patternStore, ...replay,
      ...qualityScorer, ...strategyAdapter, ...policyGate, ...modelSelection,
      ...checkpointStore, ...subagentBridge, ...omnigentExecutor,
      ...projectContext, ...projectCommands, ...executeNode, ...costLedger,
      ...costSummary, ...worktreeManager,
      ...autonomy, ...autonomyConfig, ...approvalLedger, ...batchApproval,
      ...specState, ...specTrigger, ...specAgent, ...decisionStore,
      ...memoryStore, ...memoryAgent, ...memoryContext,
      ...orchestrationRuntime, ...runStore, ...planGraph, ...platformCapabilities, ...capabilityProfile,
      ...doctor, ...plannerFeasibility, ...planApproval, ...cancellation, ...operatorAttribution,
      ...governanceView, ...specReply, ...executionGates,
    };
  } catch (err) {
    fail(`engine not built — run \`npm run build\` first.\n${err?.message ?? err}`, 2);
  }
}

function fail(message, code = 1) {
  console.error(`aegis: ${message}`);
  process.exit(code);
}

function out(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
}

/** Render rows as a box-drawing ASCII table (header + separator + rows). */
function renderTable(headers, rows) {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const border = (l, m, r) => l + widths.map((w) => "─".repeat(w + 2)).join(m) + r;
  const rowLine = (cells) => "│ " + cells.map((c, i) => String(c).padEnd(widths[i])).join(" │ ") + " │";
  const lines = [border("┌", "┬", "┐"), rowLine(headers), border("├", "┼", "┤")];
  for (const r of rows) lines.push(rowLine(r));
  lines.push(border("└", "┴", "┘"));
  return lines.join("\n");
}

// ─── Commands ────────────────────────────────────────────────────────────────

/** Path of the per-project current-autonomy snapshot (written by schedule --autonomy). */
function autonomyStatePath(ctx) {
  return `${ctx.root}/autonomy.json`;
}

/** schedule <plan.yml> [--autonomy <level>] — compute waves and optionally save the autonomy snapshot. */
async function cmdSchedule(engine, args, ctx) {
  if (args.includes("--exec")) {
    fail("schedule is planning-only; --exec is not supported", 2);
  }
  const autonomyIdx = args.indexOf("--autonomy");
  const cliLevel = autonomyIdx >= 0 ? args[autonomyIdx + 1] : undefined;
  const planArgs = autonomyIdx >= 0 ? [...args.slice(0, autonomyIdx), ...args.slice(autonomyIdx + 2)] : args;

  const planPath = planArgs[0];
  if (!planPath || !existsSync(planPath)) fail(`plan file not found: ${planPath ?? "(none)"}`);

  const plan = engine.loadPlanFromYaml(planPath);
  const validation = engine.validateDAG(plan);
  if (!validation.valid) {
    fail(`invalid DAG:\n  - ${validation.errors.join("\n  - ")}`);
  }

  const nodes = plan.nodes.map((n) => ({ id: n.id, depends_on: n.depends_on }));
  // maxConcurrency = node count so each wave surfaces *all* currently-ready nodes.
  const sched = new engine.Scheduler(nodes, { maxConcurrency: nodes.length });

  const waves = [];
  while (!sched.isComplete()) {
    const ready = sched.getReadyNodes();
    if (ready.length === 0) break; // defensive — validateDAG already ruled out cycles
    waves.push(ready);
    for (const id of ready) {
      sched.markStarted(id);
      sched.markCompleted(id);
    }
  }

  // v4.4: resolve the autonomy dial (CLI flag highest priority, then this
  // project's policy.json, then global, then the built-in default). When the
  // operator passed --autonomy, persist the resolved config as this project's
  // current autonomy so `autonomy-status` can report it.
  const autonomy = engine.resolveAutonomyConfig({
    cliLevel,
    projectPolicyPath: ctx?.policyPath,
  });
  if (cliLevel !== undefined && ctx) {
    const { mkdirSync, writeFileSync } = await import("fs");
    mkdirSync(ctx.root, { recursive: true });
    writeFileSync(autonomyStatePath(ctx), JSON.stringify(autonomy, null, 2), "utf8");
  }

  out({
    goal: plan.goal,
    risk_level: plan.risk_level,
    node_count: plan.nodes.length,
    topological_order: sched.topologicalOrder(),
    execution_waves: waves,
    max_parallelism: waves.reduce((m, w) => Math.max(m, w.length), 0),
    autonomy,
    planning_only: true,
  });
}

/** Legacy audit-writing CLI entrypoint; rejected before shared initialization in main(). */
async function cmdAuditAppend(engine, args, ctx) {
  void engine;
  void args;
  void ctx;
  fail(
    "aegis audit-append is not available in Public Pre-Alpha: audit events are written only by Aegis governance writers (run, spec-reply, spec-confirm, await-approval, dashboard)",
    2,
  );
}

/** capability-record [root] [--json] — real §7 probe bound to this root. */
async function cmdCapabilityRecord(engine, args, ctx) {
  const root = args.find((arg) => !arg.startsWith("--")) ?? ctx.root;
  if (!existsSync(root)) fail(`capability root not found: ${root}`);
  const record = engine.probeCapabilities(root, "cli-capability-record");
  engine.assertCapabilityRecordBinding(record, root, "cli-capability-record");
  if (args.includes("--json")) out(record);
  else process.stdout.write(engine.formatCapabilityRecord(record) + "\n");
}

/** doctor — read-only first-run readiness for the supported Public Alpha runtime. */
async function cmdDoctor(engine, args, ctx) {
  if (args.length > 0) fail("doctor does not accept arguments");
  const report = engine.runDoctor(ctx);
  process.stdout.write(engine.formatDoctorReport(report) + "\n");
  if (report.status === "BLOCKED") process.exitCode = 1;
}

/** pattern-lookup <keywords...> [--risk L2] — find similar past executions. */
async function cmdPatternLookup(engine, args, ctx) {
  let risk = "L2";
  const riskIdx = args.indexOf("--risk");
  if (riskIdx >= 0) {
    risk = args[riskIdx + 1] ?? "L2";
    args.splice(riskIdx, 2);
  }
  const keywords = args.join(" ").trim();
  if (!keywords) fail("missing keywords");

  const storePath = process.env.AEGIS_PATTERN_STORE ?? ctx.patternsPath;
  const store = new engine.PatternStore(storePath, ctx.sharedPatternsPath);
  const matches = store.findSimilar(keywords, risk, 3);
  const failures = store.findRelevantFailures(keywords, 3);

  // P4 learning loop: a learned pattern carries a reusable DAG that lets the
  // orchestrator skip a fresh LLM decomposition for a sufficiently similar task.
  const learned = store.findLearnedPattern(keywords);

  // §13.4/13.5: a SplitPattern carries a reusable intra-node parallel-split
  // partition, surfaced alongside (not instead of) the whole-DAG reuse above.
  const splitMatch = store.findSplitPattern(engine.extractKeywords(keywords));

  out({
    query: keywords,
    executable: false,
    risk_level: risk,
    best_match: matches[0] ?? null,
    matches,
    reusable_pattern: learned
      ? {
          similarity: Math.round(learned.similarity * 100) + "%",
          goal: learned.pattern.goal,
          quality_score: learned.pattern.qualityScore,
          reuse_count: learned.pattern.reuseCount,
          dag: learned.pattern.dag ?? null,
          agent_assignments: learned.pattern.agentAssignments ?? {},
          human_required_nodes: learned.pattern.approvalStrategy?.humanRequiredNodes ?? [],
        }
      : null,
    split_pattern: splitMatch
      ? {
          id: splitMatch.id,
          task_type: splitMatch.taskType,
          alignment_score: splitMatch.alignmentScore,
          quality_score: splitMatch.qualityScore,
          split_strategy: splitMatch.splitStrategy,
          reuse_count: splitMatch.reuseCount,
        }
      : null,
    risk_warnings: failures.map((f) => ({
      failure_type: f.failureType,
      occurrences: f.occurrences,
      mitigation: f.mitigation,
    })),
  });
}

/** quality-score <execution_id> — print badge and composite score. */
async function cmdQualityScore(engine, args, ctx) {
  const executionId = args[0];
  if (!executionId) fail("missing execution_id");

  const logPath = process.env.AEGIS_AUDIT_LOG ?? ctx.auditLogPath;
  const log = new engine.AuditLog(logPath);
  const result = engine.scoreExecution(executionId, log);

  const BADGE_ICONS = { Platinum: "🏆", Gold: "🥇", Silver: "🥈", Bronze: "🥉" };
  const icon = BADGE_ICONS[result.badge] ?? "•";
  const scope = await qualityVerificationScope(executionId, log, result.verificationState);

  out({
    execution_id: executionId,
    badge: result.badge,
    score: result.score,
    icon,
    // Review-quality basis (feeds the score): simulated test-Judge reviews are excluded. The raw event rate keeps them.
    audit_pass_rate: Math.round(result.auditPassRate * 100) + "%",
    raw_audit_event_pass_rate: Math.round(result.rawAuditPassRate * 100) + "%",
    simulated_review_events_excluded: result.simulatedAuditEvents,
    remediation_count: result.remediationCount,
    human_interventions: result.humanInterventions,
    cost_variance: Math.round(result.costVariance * 100) + "%",
    verification_state: result.verificationState,
    reason_code: result.reasonCode,
    verification_scope: scope,
    summary: `${icon} ${result.badge} — ${result.score}/100 · ${scope.label}` +
      (result.reasonCode === "reviewer_test_transport" ? " · SIMULATED REVIEW (no model was invoked)" : ""),
  });
}

/**
 * WP-1A (F9, R2) — what this score's VERIFIED state actually covered, from the
 * same execution-bound projection the run store persists
 * (`deriveRunVerificationScope`). The numeric score and badge are unchanged;
 * this qualifier says how far they reach. Anything other than a VERIFIED
 * execution whose every planned task completed with its own verdict is
 * "not established" — never a file or whole-run claim.
 */
async function qualityVerificationScope(executionId, log, verificationState) {
  const { deriveRunVerificationScope, VERIFICATION_SCOPE_TEXT } = await import("../dist/verification-state.js");
  const run = deriveRunVerificationScope(executionId, log.read(executionId));
  // Fail closed on any disagreement with the score's own verification state.
  const kind = verificationState === "VERIFIED" ? run.kind : "not_established";
  const positive = kind !== "not_established";
  return {
    kind,
    label: VERIFICATION_SCOPE_TEXT[kind].label,
    declared_artifact_node_ids: positive ? [...run.declaredArtifactNodeIds] : [],
    response_only_node_ids: positive ? [...run.responseOnlyNodeIds] : [],
    unestablished_node_ids: positive
      ? [...run.unestablishedNodeIds]
      : [...new Set([...run.declaredArtifactNodeIds, ...run.responseOnlyNodeIds, ...run.unestablishedNodeIds])],
    planned_node_ids: [...run.plannedNodeIds],
    completed_planned_node_ids: [...run.completedPlannedNodeIds],
    all_planned_tasks_completed: run.allPlannedTasksCompleted,
    every_planned_task_verified: positive && run.everyPlannedTaskVerified,
    note: VERIFICATION_SCOPE_TEXT[kind].note,
    limitation: positive ? run.limitation : VERIFICATION_SCOPE_TEXT.not_established.note +
      " The recorded verdict (verification_state) covers only the audit results present; it does not certify the whole run.",
  };
}

/** strategy-status <goal> — show the adapted strategy for a goal, if any (P4). */
async function cmdStrategyStatus(engine, args, ctx) {
  const goal = args.join(" ").trim();
  if (!goal) fail("missing goal");

  if (!engine.isCapabilityEnabled("learnedPatternReuse")) {
    out({ goal, adapted: false, reason: "capability_disabled" });
    return;
  }

  const storePath = process.env.AEGIS_PATTERN_STORE ?? ctx.patternsPath;
  const store = new engine.PatternStore(storePath, ctx.sharedPatternsPath);
  const match = store.findLearnedPattern(goal);

  if (!match) {
    out({ goal, adapted: false, reason: "no matching learned pattern" });
    return;
  }

  // Use the matched pattern's own DAG to determine which risk levels are present.
  const strategy = engine.adaptStrategy(goal, match.pattern.dag, store);
  if (!strategy) {
    out({
      goal,
      adapted: false,
      reuse_count: match.pattern.reuseCount,
      reason: `pattern reused ${match.pattern.reuseCount}× (< 3 needed to adapt)`,
    });
    return;
  }

  out({
    goal,
    adapted: true,
    pattern_id: strategy.patternId,
    similarity: Math.round(strategy.similarity * 100) + "%",
    reuse_count: strategy.reuseCount,
    quality_score: strategy.qualityScore,
    approval_overrides: strategy.approvalOverrides,
    agent_preferences: strategy.agentPreferences,
    reason: strategy.reason,
  });
}

/** Display-only shortening of a concrete model id to its tier name ("claude-opus-4-8" → "opus"). */
function shortModelLabel(model) {
  const l = String(model).toLowerCase();
  if (l.includes("opus")) return "opus";
  if (l.includes("sonnet")) return "sonnet";
  if (l.includes("haiku")) return "haiku";
  return model;
}

/** Legacy cost-writing CLI entrypoint; the governed runtime records COST_SUMMARY. */
async function cmdFinalizeCost(engine, args, ctx) {
  void engine;
  void args;
  void ctx;
  fail("aegis finalize-cost is not available in Public Pre-Alpha; use `aegis cost-summary <execution_id>` (the runtime records COST_SUMMARY itself)", 2);
}

/**
 * WP-2: human lines for cost coverage. Never prints a recorded subtotal as the
 * execution total, and never prints "Measured: 100%" for a run whose Plan or
 * Audit Judge usage is absent.
 */
function costCoverageLines(coverage) {
  if (!coverage) return ["Execution total: UNKNOWN (usage coverage not evaluated)"];
  const soFar = coverage.scope !== "terminal";
  const sf = soFar ? " so far" : "";
  const subtotal = typeof coverage.recorded_tokens === "number" && typeof coverage.recorded_cost_usd === "number"
    ? `${coverage.recorded_tokens.toLocaleString()} tokens · $${coverage.recorded_cost_usd.toFixed(4)}`
    : "UNKNOWN (recorded usage cannot be represented)";
  const lines = [];
  const known = coverage.invocations_known;
  if (typeof coverage.execution_total_tokens === "number" && typeof coverage.execution_total_cost_usd === "number") {
    lines.push(`Execution total: ${coverage.execution_total_tokens.toLocaleString()} tokens · $${coverage.execution_total_cost_usd.toFixed(4)}`);
  } else if (soFar) {
    lines.push("Execution total: UNKNOWN (run not finished — no final total yet)");
  } else if (coverage.status === "incomputable") {
    lines.push(coverage.invocation_set === "recorded_usage_unrepresentable"
      ? "Execution total: UNKNOWN (recorded usage cannot be represented as a valid total)"
      : "Execution total: UNKNOWN (model invocations cannot be enumerated from this log)");
  } else {
    lines.push("Execution total: UNKNOWN (usage not measured for every model invocation)");
  }
  if (typeof coverage.execution_total_cost_usd !== "number") {
    const qualifier = soFar ? "so far" : coverage.status === "partial" ? "partial"
      : coverage.status === "incomputable" ? "coverage unknown" : coverage.status === "none" ? "no invocation measured" : "recorded";
    lines.push(`Recorded subtotal: ${subtotal} (${qualifier})`);
  }
  const roles = Object.entries(coverage.unmeasured_by_role)
    .map(([role, n]) => `${role} ×${n}`).join(", ");
  if (coverage.status === "incomputable") {
    lines.push(`Coverage: UNKNOWN — invocation set ${coverage.invocation_set}`);
  } else if (coverage.status === "no_invocations") {
    lines.push(`Coverage: ${soFar ? "PROVISIONAL" : "COMPLETE"} — no model invocations${soFar ? " so far" : " occurred"}`);
  } else {
    const label = soFar ? `PROVISIONAL ${coverage.status.toUpperCase()}` : coverage.status.toUpperCase();
    lines.push(`Coverage: ${label} — ${coverage.invocations_measured} of ${known} model invocations measured${sf}` +
      (roles ? `; without measured usage: ${roles}` : ""));
  }
  if (coverage.invalid_usage_records > 0) {
    lines.push(`Invalid usage records excluded: ${coverage.invalid_usage_records}`);
  }
  lines.push("Cost basis: Aegis price table applied to recorded tokens — not a provider bill; cache tokens not recorded");
  return lines;
}

/** cost-summary <execution_id> [--project P] [--json] — human-readable cost breakdown (v4.2 §C). */
async function cmdCostSummary(engine, args, ctx) {
  const executionId = args[0];
  if (!executionId || executionId.startsWith("--")) fail("missing execution_id");
  const asJson = args.includes("--json");

  const logPath = process.env.AEGIS_AUDIT_LOG ?? ctx.auditLogPath;
  const auditLog = new engine.AuditLog(logPath);
  const events = auditLog.read(executionId);
  if (events.length === 0) fail(`no events found for execution ${executionId}`);

  const summary = engine.computeCostSummary(events, executionId);
  const nodeEvents = events.filter((e) => e.event === "NODE_COMPLETED");
  const harnessByNode = new Map(
    events.filter((e) => e.event === "NODE_STARTED").map((e) => [e.node_id, e.harness])
  );

  const perNode = nodeEvents
    .map((e) => ({
      node_id: e.node_id,
      node_name: e.node_name,
      model: e.model,
      harness: harnessByNode.get(e.node_id) ?? "unknown",
      tokens_used: e.tokens_used,
      cost_usd: e.cost_usd,
    }))
    .sort((a, b) => (b.cost_usd ?? 0) - (a.cost_usd ?? 0));

  if (asJson) {
    out({ execution_id: executionId, ...summary, per_node: perNode });
    return;
  }

  // WP-2 (F2): the summed NODE_COMPLETED usage is a RECORDED SUBTOTAL. The
  // execution total is printed only when every model invocation was measured.
  const coverage = summary.cost_coverage;
  // Breakdown shares are of the valid recorded subtotal.
  const totalTokens = typeof coverage?.recorded_tokens === "number" ? coverage.recorded_tokens : 0;
  const lines = [];
  lines.push(`Cost Summary — ${executionId}`, "");
  for (const line of costCoverageLines(coverage)) lines.push(line);
  if (summary.estimated_fraction > 0) {
    lines.push(`Recorded node usage: ${Math.round(summary.estimated_fraction * 100)}% of recorded nodes estimated, not adapter-reported`);
  }
  lines.push("");

  lines.push("Breakdowns below are shares of the recorded subtotal.", "");
  lines.push("By model:");
  for (const [model, stats] of Object.entries(summary.by_model)) {
    const pct = totalTokens > 0 ? Math.round((stats.tokens / totalTokens) * 100) : 0;
    lines.push(
      `  ${shortModelLabel(model).padEnd(8)} ${stats.tokens.toLocaleString().padStart(7)} tokens   $${stats.cost.toFixed(2)}   ${stats.node_count} nodes  (${String(pct).padStart(2)}%)`
    );
  }
  lines.push("");

  lines.push("By harness:");
  for (const [harness, stats] of Object.entries(summary.by_harness)) {
    const pct = totalTokens > 0 ? Math.round((stats.tokens / totalTokens) * 100) : 0;
    lines.push(
      `  ${harness.padEnd(8)} ${stats.tokens.toLocaleString().padStart(7)} tokens  $${stats.cost.toFixed(4)}  ${stats.node_count} nodes (${pct}%)`
    );
  }
  lines.push("");

  lines.push("Most expensive nodes:");
  for (const n of perNode.slice(0, 5)) {
    lines.push(
      `  ${String(n.node_id).padEnd(4)} ${String(n.node_name ?? "").padEnd(14)} ${shortModelLabel(n.model ?? "").padEnd(8)} ${Number(n.tokens_used ?? 0).toLocaleString().padStart(8)} tok   $${Number(n.cost_usd ?? 0).toFixed(2)}`
    );
  }

  process.stdout.write(lines.join("\n") + "\n");
}

/**
 * Legacy stepwise execution CLI entrypoint. The library remains available to
 * the governed runtime, but this command is rejected before shared setup.
 */
async function cmdExecuteNode(engine, args, ctx) {
  void engine;
  void args;
  void ctx;
  fail("aegis execute-node is not available in Public Pre-Alpha; use `aegis run --goal \"...\"` and `aegis await-approval <exec_id>`", 2);
}

/**
 * verify-chain [--recover-torn-tail] — verify the audit chain.
 * Chain repair (re-signing) is unavailable. `--recover-torn-tail` (A2) only
 * removes an unterminated, invalid final fragment after a valid chain,
 * preserving it as evidence and chaining an AUDIT_TAIL_RECOVERED event.
 */
async function cmdVerifyChain(engine, args, ctx) {
  // C1 hard-disable: reject every repair request before loading the audit
  // object, resolving a keyfile, acquiring a lock, or touching repair state.
  if (args.includes("--repair")) {
    fail("audit repair is unavailable in the Initial Demo build", 2);
  }

  const logPath = process.env.AEGIS_AUDIT_LOG ?? ctx.auditLogPath;
  const log = new engine.AuditLog(logPath);

  if (args.includes("--recover-torn-tail")) {
    let recovery;
    try {
      recovery = log.recoverTornTail();
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err), 1);
    }
    const verified = log.verify();
    out({ recovered: true, ...recovery, chain: verified });
    if (!verified.valid) process.exit(1);
    return;
  }

  const result = log.verify();
  // A2: a recovery that preserved and truncated a fragment but could not chain
  // its event leaves evidence the chain does not record. Never stay silent.
  if (result.valid) {
    const evidence = log.inspectTornTailEvidence();
    if (evidence.recorded.length + evidence.unrecorded.length + evidence.invalid.length > 0) {
      out({ ...result, torn_tail_evidence: evidence });
      if (evidence.unrecorded.length > 0) {
        console.error(
          `aegis: ${evidence.unrecorded.length} torn-tail evidence file(s) are not recorded in the chain ` +
            "(an incomplete recovery); run `aegis verify-chain --recover-torn-tail` to chain them"
        );
        // The chain verifies, but bytes were removed without a chained record.
        process.exitCode = 1;
      }
      if (evidence.invalid.length > 0) {
        console.error(
          `aegis: ${evidence.invalid.length} file(s) in the torn-tail evidence directory are not valid evidence ` +
            "(unauthenticated, altered, or not a regular file/directory); inspect them by hand"
        );
        // Evidence that fails authentication is an integrity signal, not noise.
        process.exitCode = 1;
      }
      return;
    }
  }

  out(result);
  if (!result.valid) process.exit(1);
}

/** replay <execution_id> — reconstruct the execution snapshot, incl. parallel waves. */
async function cmdReplay(engine, args, ctx) {
  const executionId = args[0];
  if (!executionId) fail("missing execution_id");

  const logPath = process.env.AEGIS_AUDIT_LOG ?? ctx.auditLogPath;
  const log = new engine.AuditLog(logPath);
  const replayEngine = new engine.ReplayEngine(log);
  const snapshot = replayEngine.replay(executionId);
  const replayCoverage = engine.computeCostCoverage(log.read(executionId), executionId);
  // U066: artifact paths come from the audit evidence and are verified for
  // execution/node scoping and digest before being surfaced. An unverified
  // path is reported as such, never printed as an authoritative artifact.
  const outputPaths = new Map(
    replayEngine.outputPaths(executionId, ctx.outputsDir).map((o) => [o.nodeId, o])
  );

  out({
    execution_id: snapshot.executionId,
    plan: snapshot.plan,
    completed_at: snapshot.completedAt,
    // WP-2 D5: `total_tokens` keeps its historical value (summed node
    // tokens_used) but is a recorded subtotal; the execution total is the
    // separate, nullable `execution_total_tokens`.
    total_tokens: snapshot.totalTokens,
    total_tokens_semantics: "recorded_subtotal",
    recorded_tokens: replayCoverage.recorded_tokens,
    execution_total_tokens: replayCoverage.execution_total_tokens,
    token_coverage: replayCoverage.status,
    cost_scope: replayCoverage.scope,
    duration_seconds: snapshot.durationSeconds,
    parallel_groups: snapshot.parallelGroups,
    parallel_summary: snapshot.parallelSummary,
    // nodeStates is a Map — serialize as a snake_case array for JSON output.
    node_states: [...snapshot.nodeStates.values()].map((s) => ({
      node_id: s.nodeId,
      state: s.state,
      started_at: s.startedAt,
      completed_at: s.completedAt,
      tokens_used: s.tokensUsed,
      token_source: s.tokensEstimated ? "estimated" : "measured",
      // null when this node has no trustworthy execution/node-scoped artifact.
      output_path: outputPaths.get(s.nodeId)?.verified
        ? outputPaths.get(s.nodeId).recordedPath
        : null,
      ...(outputPaths.get(s.nodeId) && !outputPaths.get(s.nodeId).verified
        ? { output_unverified_reason: outputPaths.get(s.nodeId).reason }
        : {}),
    })),
  });
}

/** policy-eval <plan.yml> — evaluate policy and print a non-executable decision. */
async function cmdPolicyEval(engine, args, ctx) {
  if (args.includes("--exec")) {
    fail("policy-eval is evaluation-only; --exec is not supported", 2);
  }
  const planPath = args[0];
  if (!planPath || !existsSync(planPath)) fail(`plan file not found: ${planPath ?? "(none)"}`);

  const plan = engine.loadPlanFromYaml(planPath);
  const validation = engine.validateDAG(plan);
  if (!validation.valid) {
    fail(`invalid DAG:\n  - ${validation.errors.join("\n  - ")}`);
  }

  const patternStorePath = process.env.AEGIS_PATTERN_STORE ?? ctx.patternsPath;
  const patternStore = new engine.PatternStore(patternStorePath, ctx.sharedPatternsPath);
  const rawPolicyPath = process.env.AEGIS_POLICY_CONFIG ?? ctx.policyPath;

  // CS-03 §6: single decision-time entry point for policy loading.
  // F-1: policy_signature_invalid is now a hard failure — tampered content is never
  // silently discarded and replaced with defaults. All integrity failures fail closed.
  const policyResult = engine.loadPolicyForDecision(rawPolicyPath, ctx.projectIdentity.canonicalRoot);
  if (policyResult.error) fail(`policy load failed (${policyResult.code}): ${policyResult.error}`);
  const decision = engine.evaluatePolicyWithConfig(plan, policyResult.config, patternStore, {
    projectIdentity: ctx.projectIdentity,
    policySource: policyResult.policySource,
  });

  const feasibility = engine.validatePlanCapabilityFeasibility(plan, decision);
  if (!feasibility.feasible) {
    fail(`capability feasibility failed:\n  - ${feasibility.errors.join("\n  - ")}`);
  }

  const table = plan.nodes.map((n) => {
    const np = decision.nodes[n.id];
    const tools = [
      np?.allowFileWrite ? "write" : null,
      np?.allowShell ? "shell" : null,
      np?.allowNetwork ? "network" : null,
      np?.allowGitOps ? "gitOps" : null,
    ].filter(Boolean);
    return {
      node_id: n.id,
      type: n.type,
      risk: np?.effectiveRisk ?? n.risk_level,
      model: np?.model ?? np?.modelTier,
      tools_allowed: tools,
      require_human_approval: np?.requireHumanApproval ?? false,
    };
  });

  out({
    execution_id: decision.executionId,
    risk_level: decision.riskLevel,
    auto_execute: decision.autoExecute,
    max_concurrency: decision.maxConcurrency,
    require_execution_approval: decision.requireExecutionApproval,
    rationale: decision.rationale,
    decided_at: decision.decidedAt,
    nodes: table,
    decision,
  });
}

/** policy-sign [policy.json] — write policy.json.sig so PolicyGate trusts the file (F06). */
async function cmdPolicySign(engine, args, ctx) {
  const policyPath = args[0] ?? process.env.AEGIS_POLICY_CONFIG ?? ctx.policyPath;
  if (!existsSync(policyPath)) fail(`policy file not found: ${policyPath}`);

  // CS-03 §6: policy file must be inside the canonical project root.
  try {
    engine.assertWithinProject(policyPath, ctx.projectIdentity.canonicalRoot);
  } catch (err) {
    if (err && err.code === "project_boundary_violation") {
      fail(`policy-sign: policy file is outside the project boundary — ${err.message}`);
    }
    throw err;
  }

  const sigPath = engine.signPolicyFile(policyPath, ctx.projectIdentity.canonicalRoot);
  out({ policy_path: policyPath, signature_path: sigPath });
}

/**
 * dashboard [--exec <id>] — launch the real-time dashboard server.
 * With no --exec, defaults to --canvas: a project-wide grid of every
 * execution. --exec <id> still launches the single-execution
 * detail view directly (v3.1.0, unchanged).
 */
async function cmdDashboard(_engine, args, ctx) {
  // Delegate entirely to aegis-dashboard.js — pass all args through.
  const { default: childProcess } = await import("child_process");
  const { fileURLToPath: fu } = await import("url");
  const { dirname: dn, join: pj } = await import("path");
  const __dir = dn(fu(import.meta.url));
  const server = pj(__dir, "aegis-dashboard.js");

  // No --exec given (and not already --canvas)? Default to the v4.1 canvas
  // view of the whole project rather than requiring the caller to know an id.
  const forwardedArgs = !args.includes("--exec") && !args.includes("--canvas")
    ? [...args, "--canvas"]
    : args;

  // Spawn with inherited stdio so the parent terminal sees all output. The
  // resolved project's paths flow through the same env-var overrides
  // aegis-dashboard.js already reads, so it shows/reads the right project's
  // audit log without needing to re-run project resolution itself.
  const child = childProcess.spawn(process.execPath, [server, ...forwardedArgs], {
    stdio: "inherit",
    env: {
      ...process.env,
      AEGIS_AUDIT_LOG: process.env.AEGIS_AUDIT_LOG ?? ctx.auditLogPath,
      AEGIS_APPROVALS_DIR: process.env.AEGIS_APPROVALS_DIR ?? ctx.approvalsDir,
      AEGIS_DECISIONS_DIR: process.env.AEGIS_DECISIONS_DIR ?? ctx.decisionsDir,
      AEGIS_PROJECT_NAME: ctx.name,
    },
  });
  child.on("exit", (code) => process.exit(code ?? 0));
  child.on("error", (err) => fail(`dashboard: ${err.message}`));
  // Keep the parent alive; the child manages its own lifecycle.
  await new Promise(() => {});
}

/**
 * serve [--port 8088] — legacy compatibility command, unavailable in Public Alpha.
 *
 * The former handler (src/serve-handler.ts) was removed as unreachable. The
 * supported CLI must never enter an execution path whose approval contract
 * differs from the canonical run flow, so this command fails closed.
 */
async function cmdServe(_engine, args, ctx) {
  void _engine;
  void args;
  void ctx;
  fail(
    "aegis serve is not a supported Public Pre-Alpha execution entrypoint; " +
      "use `aegis run --goal \"...\"` and `aegis await-approval <exec_id>`",
    2,
  );
}

/**
 * await-approval <execution_id> — block until a terminal Go/Abort decision is made.
 *
 * ADR-007 G1: this command and the dashboard's `/approve` share one governance
 * primitive (`src/plan-approval.ts`) for gate liveness, the persisted
 * PolicyDecision binding, finality, and the record itself, and one runtime
 * hand-back (`resolvePlanApprovalForExecution`) that emits the authoritative
 * SCHEDULE_DECISION / EXECUTION_STARTED / ABORTED events.
 *
 * Resolves via whichever fires first:
 *   (A) stdin: user types "go" or "abort" and presses Enter → recorded with
 *       source "terminal", bound to the decision shown in the prompt. For a
 *       plan with gated tasks (PA-2) the prompt lists them and "go" also
 *       explicitly confirms exactly that core-derived set.
 *   (B) a decision recorded by another surface appears
 *
 * A decision already on disk is final and is reported, never re-decided.
 * On resolve: prints the record plus the runtime hand-back as JSON, exits 0.
 */
async function cmdAwaitApproval(engine, args, ctx) {
  const executionId = args[0];
  if (!executionId) fail("missing execution_id");
  // U065: the approval file path is built from this id, so it is validated
  // before any directory is created or path is joined.
  if (!engine.isValidExecutionId(executionId)) {
    fail(`invalid execution_id ${JSON.stringify(String(executionId))}`);
  }

  const { mkdirSync, watch: fsWatch, watchFile } = await import("fs");

  const stores = {
    approvalsDir: process.env.AEGIS_APPROVALS_DIR ?? ctx.approvalsDir,
    decisionsDir: process.env.AEGIS_DECISIONS_DIR ?? ctx.decisionsDir,
    auditLogPath: process.env.AEGIS_AUDIT_LOG ?? ctx.auditLogPath,
    canonicalRoot: ctx.projectIdentity.canonicalRoot,
    // PA-2: lets the core locate the run's authoritative plan and decision and
    // derive its gated tasks. This CLI never computes them itself.
    projectContext: ctx,
  };

  let resolved = false;

  async function finish(record) {
    if (resolved) return;
    resolved = true;
    let runtime;
    try {
      runtime = await engine.resolvePlanApprovalForExecution(ctx, executionId);
    } catch (err) {
      runtime = { resumed: false, reason: "gate_resolution_failed", message: err?.message ?? String(err) };
    }
    out({ ...record, runtime });
    process.exit(0);
  }

  function refuse(denial) {
    resolved = true;
    fail(`plan approval refused (${denial.code}): ${denial.reason}`);
  }

  function reportExisting(read) {
    if (read.kind === "valid") return finish(read.record);
    if (read.kind === "invalid") {
      resolved = true;
      fail(`plan approval record is invalid: ${read.reason}`);
    }
  }

  // Finality: a decision already recorded by any surface is reported as-is.
  const existing = engine.readPlanApprovalRecord(stores.approvalsDir, executionId);
  if (existing.kind !== "missing") return reportExisting(existing);

  // The same admission the dashboard applies before it issues a challenge.
  const admission = engine.checkPlanApprovalAdmission(stores, executionId);
  if (!admission.ok) {
    if (admission.code === "already_decided" && admission.existing) return reportExisting(admission.existing);
    return refuse(admission);
  }
  const reviewedBinding = admission.binding;

  // PA-2 (HD-1 Option A): the gated tasks shown and confirmed here are the
  // core's recomputation from the persisted plan and PolicyDecision — the
  // same derivation execution enforces. Typing "go" confirms exactly these.
  const gatedDerivation = engine.derivePlanApprovalGatedTasks(stores, executionId, reviewedBinding);
  const gatedSet = gatedDerivation.ok && gatedDerivation.derivation.kind === "derived"
    ? gatedDerivation.derivation.set
    : null;
  const gatedIds = gatedSet ? gatedSet.tasks.map((task) => task.nodeId) : [];

  // (B) Watch for a decision recorded by another surface.
  function checkFile() {
    if (resolved) return;
    const read = engine.readPlanApprovalRecord(stores.approvalsDir, executionId);
    if (read.kind !== "missing") reportExisting(read);
  }

  mkdirSync(stores.approvalsDir, { recursive: true });
  let fileWatcher = null;
  function fallBackToPolling() {
    if (resolved) return;
    if (fileWatcher) {
      try { fileWatcher.close(); } catch { /* ignore */ }
      fileWatcher = null;
    }
    watchFile(engine.planApprovalPath(stores.approvalsDir, executionId), { interval: 200 }, checkFile);
  }
  try {
    fileWatcher = fsWatch(stores.approvalsDir, (eventType, filename) => {
      if (filename === `${executionId}.json`) checkFile();
    });
    fileWatcher.on("error", fallBackToPolling);
  } catch {
    // Fallback: poll every 200ms
    fallBackToPolling();
  }

  // (A) Read stdin for "go" / "abort"
  if (process.stdin.isTTY || process.env.AEGIS_AWAIT_STDIN !== "0") {
    process.stderr.write(`⏳ Waiting for approval (exec: ${executionId})\n`);
    process.stderr.write(`   Plan ${reviewedBinding.planHash} · policy decision ${reviewedBinding.decisionId}\n`);
    for (const line of approvalPromptLines(engine, gatedDerivation)) process.stderr.write(`${line}\n`);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      if (resolved) return;
      const line = chunk.trim().toLowerCase();
      if (line !== "go" && line !== "abort") return;
      if (fileWatcher) try { fileWatcher.close(); } catch { /* ignore */ }
      const result = engine.recordPlanApproval(stores, {
        executionId, decision: line, source: "terminal", expectedBinding: reviewedBinding,
        decidedBy: engine.terminalAttribution(),
        ...(line === "go" ? { confirmedGatedTaskIds: gatedIds } : {}),
      });
      if (result.kind === "recorded") return finish(result.record);
      const { denial } = result;
      if (denial.code === "already_decided" && denial.existing) return reportExisting(denial.existing);
      refuse(denial);
    });
  }

  // Keep process alive until resolved
  await new Promise(() => {});
}

/**
 * Prompt lines for `await-approval`: the plan under review and, when present,
 * its gated tasks with the reasons the core derived. For a gated plan "go"
 * means: approve this plan AND explicitly confirm every gated task listed —
 * there is no later per-task approval step.
 */
function approvalPromptLines(engine, gatedDerivation) {
  const lines = [];
  if (!gatedDerivation.ok) {
    lines.push(`   Gated tasks could not be derived (${gatedDerivation.code}): ${gatedDerivation.reason}`);
    lines.push(`   "go" will be refused until they can; "abort" remains available.`);
    lines.push(`   Type "go" to proceed or "abort" to cancel, then press Enter.`);
    return lines;
  }
  if (gatedDerivation.derivation.kind !== "derived") {
    lines.push(`   Type "go" to proceed or "abort" to cancel, then press Enter.`);
    return lines;
  }
  const { plan, set } = gatedDerivation.derivation;
  lines.push(`   Plan tasks (${plan.nodes.length}):`);
  for (const node of plan.nodes) {
    lines.push(`     ${node.id}  ${node.type}  ${node.risk_level}  ${node.name}`);
    // PA-8: the node's independent review is bound to exactly these files, as
    // captured when it completes; the paths are part of the approved plan hash.
    if (Array.isArray(node.artifacts) && node.artifacts.length > 0) {
      lines.push(`         declared files (reviewed as captured at completion): ${node.artifacts.join(", ")}`);
    }
  }
  if (set.tasks.length === 0) {
    lines.push(`   Type "go" to proceed or "abort" to cancel, then press Enter.`);
    return lines;
  }
  const names = new Map(plan.nodes.map((node) => [node.id, node.name]));
  lines.push(`   Gated tasks — approving this plan also explicitly authorizes each of these (no later per-task approval):`);
  for (const task of set.tasks) {
    lines.push(`     ${task.nodeId}  ${names.get(task.nodeId) ?? ""}`);
    for (const reason of task.reasons) lines.push(`       - ${engine.describeGatedTaskReason(reason)}`);
  }
  const count = set.tasks.length;
  lines.push(
    `   Type "go" to approve this plan AND explicitly confirm the ${count} gated task${count === 1 ? "" : "s"} listed above,`,
  );
  lines.push(`   or "abort" to cancel, then press Enter.`);
  return lines;
}

/**
 * batch-approve <execution_id> --plan <plan.yml> [--autonomy <level>]
 *   [--decision approve_all|approve_selective|abort] [--select n1,n2]
 *   [--scope-type <nodeType> --scope <once|execution|session>]
 *
 * Collects every node in the plan that shouldPause into a single batch
 * (hard-floor ops are listed SEPARATELY and never batched, design §5.3). With
 * a --decision it applies the decision: records the scoped approvals to the
 * ledger and writes a BATCH_APPROVAL audit event plus one AUTONOMY_DECISION per
 * batched node. Without --decision it just prints the pending batch for a
 * caller to resolve.
 */
async function cmdBatchApprove(engine, args, ctx) {
  const executionId = args[0];
  if (!executionId) fail("missing execution_id");

  const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const planPath = flag("--plan");
  if (!planPath || !existsSync(planPath)) fail(`--plan file not found: ${planPath ?? "(none)"}`);

  const plan = engine.loadPlanFromYaml(planPath);
  const autonomy = engine.resolveAutonomyConfig({ cliLevel: flag("--autonomy"), projectPolicyPath: ctx.policyPath });

  const approvalsDir = process.env.AEGIS_APPROVALS_DIR ?? ctx.approvalsDir;
  const ledgerFile = engine.ledgerPath(approvalsDir, executionId);
  const ledger = engine.loadLedger(ledgerFile);

  const request = engine.buildBatchRequest(plan.nodes, autonomy, executionId, {
    isPreApproved: (node, exec) => engine.isPreApproved(ledger, node, exec),
  });
  const hardFloor = engine.collectHardFloorNodes(plan.nodes, autonomy);

  const decisionKind = flag("--decision");
  if (!decisionKind) {
    // No decision supplied — surface the batch for an interactive caller.
    out({ execution_id: executionId, level: autonomy.level, pending_nodes: request.pendingNodes, hard_floor_nodes: hardFloor });
    return;
  }
  if (!["approve_all", "approve_selective", "abort"].includes(decisionKind)) {
    fail(`--decision must be approve_all|approve_selective|abort (got "${decisionKind}")`);
  }

  const select = flag("--select");
  const scopeType = flag("--scope-type");
  const scope = flag("--scope");
  const decision = { decision: decisionKind };
  if (decisionKind === "approve_selective") decision.approvedNodeIds = select ? select.split(",").map((s) => s.trim()).filter(Boolean) : [];
  if (scopeType && scope) decision.scopeGrant = { nodeType: scopeType, scope };

  const nextLedger = engine.applyBatchDecision(request, decision, ledger);
  engine.saveLedger(ledgerFile, nextLedger);

  const logPath = process.env.AEGIS_AUDIT_LOG ?? ctx.auditLogPath;
  const log = new engine.AuditLog(logPath);

  // One AUTONOMY_DECISION per batched node: approved → proceed, otherwise the
  // node stays paused. Every decision is recorded (P1).
  const approvedSet = new Set(
    decisionKind === "approve_all"
      ? request.pendingNodes.map((n) => n.nodeId)
      : (decision.approvedNodeIds ?? [])
  );
  for (const pn of request.pendingNodes) {
    const approved = decisionKind !== "abort" && approvedSet.has(pn.nodeId);
    log.append("AUTONOMY_DECISION", executionId, {
      node_id: pn.nodeId,
      level: autonomy.level,
      paused: !approved,
      reason: approved ? "batch_approved" : pn.pauseReason,
    });
  }

  log.append("BATCH_APPROVAL", executionId, {
    node_ids: request.pendingNodes.map((n) => n.nodeId),
    decision: decisionKind,
    ...(decision.approvedNodeIds ? { approved_ids: decision.approvedNodeIds } : {}),
    scope_grant: decision.scopeGrant ? { node_type: decision.scopeGrant.nodeType, scope: decision.scopeGrant.scope } : null,
  });

  out({
    execution_id: executionId,
    decision: decisionKind,
    approved_node_ids: [...approvedSet],
    scope_grant: decision.scopeGrant ?? null,
    hard_floor_nodes: hardFloor.map((n) => n.nodeId),
    ledger_size: nextLedger.approvals.length,
  });
}

/**
 * autonomy-status <execution_id> — show the current autonomy level plus the
 * nodes still pending approval. Level comes from this project's persisted
 * autonomy snapshot (schedule --autonomy), else the most recent
 * AUTONOMY_DECISION, else the resolved default. Pending = nodes whose latest
 * AUTONOMY_DECISION still has paused:true.
 */
async function cmdAutonomyStatus(engine, args, ctx) {
  const executionId = args[0];
  if (!executionId) fail("missing execution_id");

  const { existsSync: exists, readFileSync: read } = await import("fs");

  let level;
  let alwaysConfirm;
  const statePath = autonomyStatePath(ctx);
  if (exists(statePath)) {
    try {
      const snap = JSON.parse(read(statePath, "utf8"));
      level = snap.level;
      alwaysConfirm = snap.alwaysConfirm;
    } catch { /* ignore */ }
  }

  const logPath = process.env.AEGIS_AUDIT_LOG ?? ctx.auditLogPath;
  const log = new engine.AuditLog(logPath);
  const events = log.read(executionId);

  // Latest AUTONOMY_DECISION per node decides whether it is still pending.
  const latest = new Map();
  for (const e of events) {
    if (e.event === "AUTONOMY_DECISION" && typeof e.node_id === "string" && e.node_id) {
      latest.set(e.node_id, e);
      if (level === undefined && typeof e.level === "string") level = e.level;
    }
  }
  if (level === undefined) {
    const resolved = engine.resolveAutonomyConfig({ projectPolicyPath: ctx.policyPath });
    level = resolved.level;
    alwaysConfirm = alwaysConfirm ?? resolved.alwaysConfirm;
  }

  const pending = [];
  for (const [nodeId, e] of latest) {
    if (e.paused === true) pending.push({ nodeId, reason: typeof e.reason === "string" ? e.reason : "" });
  }

  out({
    execution_id: executionId,
    level,
    ...(alwaysConfirm ? { always_confirm: alwaysConfirm } : {}),
    pending_approvals: pending,
  });
}

/**
 * governance-status <execution_id> — read-only projection of plan approval,
 * cancellation, evaluator acceptance, operator feedback, and owner
 * acknowledgement (v5.1 CLI/dashboard parity).
 *
 * This is the exact same read-only projection the dashboard's
 * `GET /api/execution/:id/governance` serves (`projectGovernanceView`,
 * ADR-007 R1–R7: one core primitive, no dashboard-only authority
 * semantics) — a CLI-only user was previously unable to see acceptance,
 * operator feedback, or owner signoff state without opening the dashboard.
 * It does not write anything; recording an acceptance/feedback/signoff
 * decision itself is still dashboard-only.
 */
async function cmdGovernanceStatus(engine, args, ctx) {
  const executionId = args[0];
  if (!executionId) fail("missing execution_id");
  if (!engine.isValidExecutionId(executionId)) {
    fail(`invalid execution_id ${JSON.stringify(String(executionId))}`);
  }
  out(engine.projectGovernanceView(ctx, executionId));
}

/**
 * resume <execution_id> [--budget N] — list checkpoint evidence; continuation
 * is capability-disabled in Public Alpha (§14).
 *
 * Without --budget, lists every checkpoint for the execution (node, strategy,
 * completed/pending rounds, tokens used, reason, age, staleness). With
 * --budget N, resumes each checkpointed node with N additional tokens of
 * budget via SubAgentBridge.resumeFromCheckpoint, which itself appends the
 * CHECKPOINT_RESUMED audit event and deletes the checkpoint on completion.
 */
async function cmdResume(engine, args, ctx) {
  const executionId = args[0];
  if (!executionId) fail("missing execution_id");

  let budget;
  const budgetIdx = args.indexOf("--budget");
  if (budgetIdx >= 0) {
    budget = Number(args[budgetIdx + 1]);
    if (!Number.isFinite(budget) || budget <= 0) fail("--budget must be a positive number");
  }

  if (budget !== undefined && !engine.isCapabilityEnabled("checkpointResume")) {
    process.stderr.write('aegis: capability "checkpointResume" is disabled in this build\n');
    out({ error: "capability_disabled", capability: "checkpointResume" });
    process.exitCode = 2;
    return;
  }

  const checkpointDir = process.env.AEGIS_CHECKPOINT_DIR ?? ctx.checkpointsDir;
  const store = new engine.CheckpointStore(checkpointDir);
  const checkpoints = store.listCheckpoints(executionId);

  if (checkpoints.length === 0) {
    out({ execution_id: executionId, checkpoints: [], message: "no checkpoints found for this execution" });
    return;
  }

  const summaries = checkpoints.map((cp) => ({
    node_id: cp.nodeId,
    strategy: cp.strategy,
    completed_rounds: cp.completedRounds.length,
    pending_rounds: cp.pendingSubAgents.length,
    tokens_used: cp.tokensUsed,
    tokens_budget: cp.tokensBudget,
    reason: cp.reason,
    saved_at: cp.savedAt,
    stale: store.isStale(cp),
  }));

  if (budget === undefined) {
    out({ execution_id: executionId, checkpoints: summaries });
    return;
  }

  const logPath = process.env.AEGIS_AUDIT_LOG ?? ctx.auditLogPath;
  const log = new engine.AuditLog(logPath);

  // §15.9 activation: route sub-agents through Omnigent only when a server URL
  // is configured. Absent that, bridgeOptions stays exactly as before.
  const bridgeOptions = { auditLog: log, checkpointStore: store };
  const omnigentConfig = engine.omnigentConfigFromEnv();
  if (omnigentConfig) {
    bridgeOptions.omnigentExecutor = engine.createOmnigentExecutor(omnigentConfig);
    bridgeOptions.executorMode = "auto";
  }
  const bridge = new engine.SubAgentBridge(executionId, bridgeOptions);

  const resumed = [];
  for (const cp of checkpoints) {
    const result = await bridge.resumeFromCheckpoint(cp, budget);
    resumed.push({
      node_id: result.nodeId,
      completed: result.completed,
      tokens_used: result.tokensUsed,
      output_preview: result.output.slice(0, 200),
      checkpoint_path: result.checkpointPath ?? null,
    });
  }

  out({ execution_id: executionId, resumed });
}

// ─── Spec refinement (v4.3) ─────────────────────────────────────────────────

/** Read a `--flag <value>` pair from args (returns undefined if absent). */
function flagValue(args, flag) {
  const idx = args.indexOf(flag);
  if (idx < 0) return undefined;
  return args[idx + 1];
}

/**
 * spec <goal> [--exec <id>] [--max-rounds N] [--spec|--no-spec]
 *
 * Decide engagement with the deterministic `shouldRefineSpec` heuristic (P2),
 * then seed the per-execution spec file in the ASK phase and write SPEC_STARTED.
 * On skip, optionally write SPEC_SKIPPED and report the one-line reason. Works
 * standalone and is what orchestrate Step 1.5 calls.
 */
async function cmdSpec(engine, args, ctx) {
  // The goal is the first non-flag token; flags may follow.
  const goal = args.find((a) => !a.startsWith("--"));
  if (!goal) fail("missing goal — usage: aegis spec <goal> [--max-rounds N] [--spec|--no-spec]");

  const executionId = flagValue(args, "--exec") ?? `exec_${randomUUID()}`;
  const maxRoundsArg = flagValue(args, "--max-rounds");
  const maxRounds = maxRoundsArg !== undefined ? Number(maxRoundsArg) : engine.DEFAULT_MAX_ROUNDS;
  const interactive = process.env.AEGIS_NO_INTERACTION === "1" ? false : true;

  const verdict = engine.evaluateSpecTrigger({
    goal,
    forceSpec: args.includes("--spec"),
    noSpec: args.includes("--no-spec"),
    interactive,
  });

  const logPath = process.env.AEGIS_AUDIT_LOG ?? ctx.auditLogPath;
  const log = new engine.AuditLog(logPath);

  if (!verdict.engage) {
    log.append("SPEC_SKIPPED", executionId, { goal, reason: verdict.reason });
    out({ engaged: false, execution_id: executionId, score: verdict.score, reason: verdict.reason });
    return;
  }

  const state = engine.newSpecState(executionId, goal, maxRounds);
  engine.saveSpecState(ctx, state);
  log.append("SPEC_STARTED", executionId, {
    goal,
    trigger_score: verdict.score,
    trigger_reason: verdict.reason,
    max_rounds: state.maxRounds,
  });

  out({
    engaged: true,
    execution_id: executionId,
    phase: state.phase,
    score: verdict.score,
    reason: verdict.reason,
    max_rounds: state.maxRounds,
  });
}

/**
 * spec-advance <exec_id> — recompute the convergence verdict from the persisted
 * state (deterministic, no LLM, design §4.3) and move the phase to ASK (loop) or
 * REFINING (present). Writes SPEC_REFINED when a spec round has landed.
 */
async function cmdSpecAdvance(engine, args, ctx) {
  const executionId = args[0];
  if (!executionId) fail("missing execution_id");

  const state = engine.loadSpecState(ctx, executionId);
  if (!state) fail(`no spec found for execution ${executionId}`);

  const verdict = engine.advanceSpec(state);
  state.phase = verdict.phase;
  engine.saveSpecState(ctx, state);

  if (state.spec) {
    const logPath = process.env.AEGIS_AUDIT_LOG ?? ctx.auditLogPath;
    const log = new engine.AuditLog(logPath);
    log.append("SPEC_REFINED", executionId, {
      round: verdict.round,
      spec_summary: state.spec.refinedGoal,
      open_questions: state.spec.openQuestions.length,
    });
  }

  out({
    execution_id: executionId,
    phase: verdict.phase,
    converged: verdict.converged,
    forced: verdict.forced,
    round: verdict.round,
  });
}

/**
 * spec-status <exec_id> — print the current spec, phase, open questions, and the
 * dialogue transcript. The resume primitive: across a compaction or a new
 * session this reconstructs exactly where the dialogue stood (design §4.4).
 */
async function cmdSpecStatus(engine, args, ctx) {
  const executionId = args[0];
  if (!executionId) fail("missing execution_id");

  const state = engine.loadSpecState(ctx, executionId);
  if (!state) fail(`no spec found for execution ${executionId}`);

  out({
    execution_id: executionId,
    phase: state.phase,
    max_rounds: state.maxRounds,
    ...(state.spec ? { spec: state.spec } : {}),
    open_questions: state.spec?.openQuestions ?? [],
    transcript: state.transcript,
    ...(state.specHash ? { spec_hash: state.specHash } : {}),
  });
}

/**
 * spec-reply <exec_id> [--turn <turn_id>] [--show] — answer the run's pending
 * Spec Agent question (or, before the first question, ask for it).
 *
 * A transport adapter only: the reply goes through `submitSpecReply`, the same
 * runtime writer the Dashboard's spec-reply route uses, which re-derives the
 * current turn under the run's lifecycle lock and refuses a reply bound to any
 * other turn. The answer is read from the terminal (interactive) or from stdin
 * (piped, which then requires `--turn` so the reply names the question the
 * caller actually saw). It is never taken from argv, so it stays out of shell
 * history. A reply never confirms the spec or approves anything.
 */
async function cmdSpecReply(engine, args, ctx) {
  const usage = "usage: aegis spec-reply <execution_id> [--turn <turn_id>] [--show]";
  let executionId;
  let turnArg;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--show") continue;
    if (a === "--turn") {
      turnArg = args[++i];
      if (turnArg === undefined || turnArg.startsWith("--")) fail(`--turn requires a turn id — ${usage}`);
      continue;
    }
    // The answer is read from the terminal or stdin only, never from argv.
    if (a.startsWith("--") || executionId !== undefined) fail(`unexpected argument ${JSON.stringify(a)} — ${usage}`);
    executionId = a;
  }
  if (!executionId) fail(`missing execution_id — ${usage}`);
  // A terminal shows the question before reading the answer, so the reply is
  // bound to the turn it displayed. Piped input has seen nothing: it must name
  // its turn explicitly.
  const tty = process.stdin.isTTY === true;

  const refuse = (err) => {
    if (err instanceof engine.SpecReplyError) fail(`spec reply refused (${err.code}): ${err.message}`);
    if (err instanceof engine.AuditIntegrityError || err?.code === "AUDIT_CHAIN_INVALID") {
      fail("spec reply refused (AUDIT_CHAIN_INVALID): the audit chain could not be verified");
    }
    throw err;
  };
  const project = (fn) => { try { return fn(); } catch (err) { return refuse(err); } };

  let view = project(() => engine.projectSpecRefinement(ctx, executionId));
  if (args.includes("--show")) return out(specReplyJson(view, executionId));

  const submit = async (turnId, answer) => {
    try {
      return await engine.submitSpecReply(ctx, { executionId, turnId, ...(answer !== undefined ? { answer } : {}) });
    } catch (err) {
      return refuse(err);
    }
  };

  let accepted;
  let boundTurn = turnArg;
  if (view.state === "awaiting_first_question") {
    if (turnArg !== undefined && turnArg !== view.turnId) {
      // Let the canonical writer report the exact refusal.
      await submit(turnArg, undefined);
    }
    process.stderr.write("The Spec Agent has not asked a question yet — requesting it now…\n");
    const outcome = await submit(view.turnId, undefined);
    accepted = outcome.accepted;
    view = outcome.view;
    // The new question is displayed below; the answer binds to it.
    boundTurn = undefined;
    if (!tty || view.state !== "question_pending") {
      return out(specReplyJson(view, executionId, accepted));
    }
  }

  if (view.state !== "question_pending") {
    // No answerable turn: the canonical writer names the exact reason.
    await submit(boundTurn ?? view.turnId ?? "0".repeat(64), "");
    return out(specReplyJson(view, executionId));
  }
  if (!tty && boundTurn === undefined) {
    fail(`piped answers must name the question they answer — rerun with --turn ${view.turnId} (see \`aegis spec-reply ${executionId} --show\`)`);
  }

  const turnId = boundTurn ?? view.turnId;
  let answer;
  if (tty) {
    process.stderr.write(`\nSpec refinement · question ${view.questionNumber}\n`);
    for (const q of view.questions) process.stderr.write(`  • ${q}\n`);
    process.stderr.write("\nType one answer covering the question(s) above and press Enter:\n> ");
    answer = await readOneLine();
  } else {
    answer = await readAllStdin();
  }
  const outcome = await submit(turnId, answer);
  out(specReplyJson(outcome.view, executionId, outcome.accepted));
}

function readOneLine() {
  return new Promise((resolve) => {
    let buf = "";
    process.stdin.setEncoding("utf8");
    const onData = (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl >= 0) { process.stdin.off("data", onData); process.stdin.pause(); resolve(buf.slice(0, nl)); }
    };
    process.stdin.on("data", onData);
    process.stdin.once("end", () => resolve(buf));
  });
}

function readAllStdin() {
  return new Promise((resolve) => {
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { buf += chunk; });
    process.stdin.once("end", () => resolve(buf));
  });
}

/** CLI rendering of the canonical SpecRefinementView plus the next supported step. */
function specReplyJson(view, executionId, accepted) {
  const next = {
    awaiting_first_question: `aegis spec-reply ${executionId}   # asks the Spec Agent for its first question`,
    question_pending: `aegis spec-reply ${executionId}   # answer the question(s) above`,
    budget_exhausted: `Spec Agent call budget exhausted. Cancel with aegis run ${view.runId} --cancel, then create a replacement run with a clearer goal.`,
    confirmation_ready: `aegis spec-status ${executionId} to review, aegis spec-confirm ${executionId} to confirm, then aegis run ${view.runId}`,
    not_refining: view.runStatus === "spec_confirmed" ? `aegis run ${view.runId}` : null,
  }[view.state];
  return {
    execution_id: executionId,
    run_id: view.runId,
    run_status: view.runStatus,
    ...(accepted ? { accepted: { turn_id: accepted.turnId, kind: accepted.kind, round: accepted.round } } : {}),
    state: view.state,
    turn_id: view.turnId,
    round: view.round,
    question_number: view.questionNumber,
    max_rounds: view.maxRounds,
    calls_used: view.callsUsed,
    max_calls: view.maxCalls,
    questions: view.questions,
    ...(view.refinedSpec ? { refined_spec: view.refinedSpec, forced: view.forced } : {}),
    ...(view.failure ? { failure: view.failure } : {}),
    next_step: next ?? null,
  };
}

/**
 * spec-confirm <exec_id> — lock the spec: stamp confirmed, compute specHash,
 * write SPEC_CONFIRMED, gate decomposition. Only an explicit confirm reaches
 * here (S5) — the agent never auto-confirms.
 */
async function cmdSpecConfirm(engine, args, ctx) {
  const executionId = args[0];
  if (!executionId) fail("missing execution_id");

  let confirmed;
  try { confirmed = await engine.confirmSpecForExecution(ctx, executionId); }
  catch (err) {
    if (err instanceof engine.SpecReplyError) fail(`spec confirmation refused (${err.code}): ${err.message}`);
    if (err?.code === "AUDIT_CHAIN_INVALID") fail("spec confirmation refused (AUDIT_CHAIN_INVALID)");
    throw err;
  }
  out({ execution_id: executionId, phase: "confirmed", confirmed: true,
    spec_hash: confirmed.specHash, rounds: confirmed.refinementRounds });
}

/**
 * decompose [--goal <text>] [--from-spec <exec_id>] [--plan <path>]
 *
 * Decompose a goal (given directly, or a confirmed spec's refinedGoal) into a
 * DAG plan via the governed Plan adapter, save it to <plan> (default
 * .aegis/current-plan.yml — matching the existing flat-layout convention used
 * by schedule), and print a human-readable planning summary.
 * This command prepares a plan only; it does not approve or execute a run.
 */
async function cmdDecompose(engine, args, ctx) {
  const fromSpecId = flagValue(args, "--from-spec");
  const goalArg = flagValue(args, "--goal");

  let goal;
  let confirmedSpec;
  if (fromSpecId) {
    const state = engine.loadSpecState(ctx, fromSpecId);
    if (!state) fail(`no spec found for execution ${fromSpecId}`);
    if (!state.spec || !state.spec.confirmed) {
      fail(`spec for ${fromSpecId} is not confirmed yet — run \`aegis spec-confirm ${fromSpecId}\` first`);
    }
    goal = state.spec.refinedGoal;
    confirmedSpec = state.spec;
  } else if (goalArg) {
    goal = goalArg;
  } else {
    fail("missing goal — usage: aegis decompose --goal <text> | --from-spec <exec_id> [--plan <path>]");
  }

  const planPath = flagValue(args, "--plan") ?? ".aegis/current-plan.yml";

  let plan;
  try {
    const governed = await engine.invokeGovernedPlan(ctx, {
      goal,
      ...(confirmedSpec !== undefined ? { confirmedSpec } : {}),
    });
    plan = governed.plan;
  } catch (err) {
    fail(`decompose failed: ${err?.message ?? err}`);
  }

  engine.savePlanToYaml(plan, planPath);

  process.stdout.write(`Prepared DAG plan with ${plan.nodes.length} nodes (planning only):\n`);
  process.stdout.write(
    renderTable(
      ["ID", "Name", "Type", "Risk", "Depends"],
      plan.nodes.map((n) => [n.id, n.name, n.type, n.risk_level, n.depends_on.length ? n.depends_on.join(",") : "-"])
    ) + "\n"
  );
  // PA-8: show each implement node's declared artifact scope before approval.
  const declared = plan.nodes.filter((n) => Array.isArray(n.artifacts) && n.artifacts.length > 0);
  if (declared.length > 0) {
    process.stdout.write("\nDeclared artifacts (each implement node's review is bound to these files as captured when it completes):\n");
    for (const n of declared) process.stdout.write(`  ${n.id}: ${n.artifacts.join(", ")}\n`);
  }
  process.stdout.write(`\nSaved plan to ${planPath}\n`);
  process.stdout.write("\nPlanning only: no execution authority, human approval, or full-run provenance was created.\n");
  process.stdout.write(`Next planning step: aegis policy-eval --project ${ctx.name}\n`);
}

// ─── Orchestration runtime (v0.4.1) ────────────────────────────────────────

/**
 * run --goal <text> [--skip-spec] [--spec-max-rounds N]
 * run <run_id>             advance an existing run to its next gate or terminal state
 * run <run_id> --cancel    request cooperative cancellation
 * run <run_id> --reconcile-cancellation  reconcile cancellation evidence
 * run <run_id> --status    print the run's current state without advancing it
 *
 * Thin CLI driver over `OrchestrationRuntime` (design §8.1) — the process
 * boundary the design calls for: the dashboard achieves isolation by
 * spawning this command as a child rather than importing
 * orchestration-runtime.ts directly.
 */
const VALID_RUN_ID_RE = /^run_[A-Za-z0-9_-]+$/;

async function cmdRun(engine, args, ctx) {
  const runIdArg = args.find((a) => !a.startsWith("--"));

  if (args.includes("--cancel")) {
    if (!runIdArg) fail("missing run_id — usage: aegis run <run_id> --cancel");
    // H3-1: validate runId format before any filesystem use.
    if (!VALID_RUN_ID_RE.test(runIdArg)) fail(`invalid run_id: ${runIdArg}`);
    await engine.cancelRun(ctx, runIdArg, "terminal", engine.terminalAttribution());
    return out(engine.getRunState(ctx, runIdArg));
  }

  if (args.includes("--reconcile-cancellation")) {
    if (!runIdArg) fail("missing run_id — usage: aegis run <run_id> --reconcile-cancellation");
    if (!VALID_RUN_ID_RE.test(runIdArg)) fail(`invalid run_id: ${runIdArg}`);
    await engine.reconcileCancellation(ctx, runIdArg, "terminal");
    return out(engine.getRunState(ctx, runIdArg));
  }

  if (args.includes("--status")) {
    if (!runIdArg) fail("missing run_id — usage: aegis run <run_id> --status");
    if (!VALID_RUN_ID_RE.test(runIdArg)) fail(`invalid run_id: ${runIdArg}`);
    return out(engine.getRunState(ctx, runIdArg));
  }

  const rawGoal = flagValue(args, "--goal");
  let goal;
  let runId = runIdArg;

  if (rawGoal !== undefined) {
    if (args.includes("--autonomy") || args.includes("--strategy")) {
      fail("--autonomy/--strategy have no effect on governed execution in Public Pre-Alpha and are not accepted", 2);
    }
    // Same admission rule and defaults as the dashboard's New run.
    try {
      goal = engine.normalizeRunGoal(rawGoal);
    } catch (err) {
      fail(`${err?.code ?? "RUN_GOAL_INVALID"}: ${err?.message ?? err}`);
    }
    const defaults = engine.defaultRunConfig();
    const config = { autonomy: defaults.autonomy, strategy: defaults.strategy };
    if (args.includes("--skip-spec")) config.skipSpec = true;
    const maxRoundsArg = flagValue(args, "--spec-max-rounds");
    if (maxRoundsArg !== undefined) config.specMaxRounds = Number(maxRoundsArg);

    const run = engine.createRun(ctx, null, config, goal);
    runId = run.id;
  } else if (!runId) {
    fail(
      "missing goal or run_id — usage: aegis run --goal <text> [--skip-spec] [--spec-max-rounds N] | aegis run <run_id> [--cancel|--reconcile-cancellation|--status]"
    );
  }

  // H3-1: validate runId from CLI arg before startRun uses it as a path.
  if (runId && !VALID_RUN_ID_RE.test(runId)) fail(`invalid run_id: ${runId}`);

  // CS-03 §6: pass policyConfigPath so orchestration-runtime uses loadPolicyForDecision.
  const runOptions = {};
  if (process.env.AEGIS_POLICY_CONFIG) runOptions.policyConfigPath = process.env.AEGIS_POLICY_CONFIG;
  // PA-9: the CLI never injects a role or executor transport. Every Spec,
  // Plan, worker, and review call goes through the approved local executor.
  await engine.startRun(ctx, runId, runOptions);
  const state = engine.getRunState(ctx, runId);
  out(state);
  // PA-9 (HD-4): the runtime refused the run because its project registers no
  // usable target repository. The refusal is already durable; say how to fix it.
  if (state.run.status === "failed" &&
      String(state.run.failureReason ?? "").includes(engine.TARGET_WORKING_DIRECTORY_REQUIRED)) {
    fail(
      `run ${runId} refused: no usable target working directory is registered for project "${ctx.name}". ` +
        `Register your target repository with: aegis project init ${ctx.name} --working-dir <existing-target-directory>`
    );
  }
  // A run that ended in "failed" exits 1, so a script cannot read it as
  // success. The dashboard runner treats a non-zero exit as a failure only for
  // a non-terminal run, so this adds no second failure record there.
  if (state.run.status === "failed") {
    console.error(`aegis: run ${runId} failed${state.run.failureReason ? `: ${state.run.failureReason}` : ""}.`);
    process.exitCode = engine.runExitCode(state);
    return;
  }
  // A3: "completed" means the execution finished. A completed run whose
  // verification is not VERIFIED (or SKIPPED by policy) exits non-zero so a
  // script cannot read a failed or unconcluded review as success.
  const exitCode = engine.runExitCode(state);
  if (exitCode !== 0) {
    const v = state.outcome.verification;
    console.error(
      `aegis: run ${runId} execution completed, but it is not verified ` +
        `(verification ${v.state}: ${v.reasonCode}; acceptance: ${state.outcome.acceptance}).`
    );
    // exitCode (not exit()) so the JSON already written to a pipe is flushed.
    process.exitCode = exitCode;
  }
}

/**
 * project <init|list|switch|current|delete|migrate> — project lifecycle (v4.0).
 * Operates on the aegis root directly (not the resolved `ctx`) since these
 * commands manage projects, rather than running inside one.
 */
async function cmdProject(engine, args) {
  const [sub, ...rest] = args;
  switch (sub) {
    case "init": {
      const name = rest[0];
      if (!name) fail("missing project name — usage: aegis project init <name> [--description <desc>] [--working-dir <path>]");
      const opts = {};
      const descIdx = rest.indexOf("--description");
      if (descIdx >= 0) opts.description = rest[descIdx + 1];
      const wdIdx = rest.indexOf("--working-dir");
      if (wdIdx >= 0) {
        // PA-4: an explicit --working-dir must name a path. A missing value is
        // refused rather than silently initializing a project with no target.
        const value = rest[wdIdx + 1];
        if (value === undefined || value.startsWith("--")) {
          fail("--working-dir requires the path of an existing directory (your target repository)");
        }
        opts.workingDir = value;
      }
      try {
        engine.cmdProjectInit(name, opts);
      } catch (err) {
        fail(String(err?.message ?? err).replace(/^Aegis: /, ""));
      }
      const ctx = engine.contextForProject(name, engine.getAegisRoot());
      const summary = engine.summarizeProject(ctx);
      out({
        created: true,
        name,
        root: ctx.root,
        workingDirectory: summary.workingDirectory,
        workingDirectoryStatus: summary.workingDirectoryStatus,
        editsInPlace: true,
      });
      return;
    }
    case "list": {
      const aegisRoot = engine.getAegisRoot();
      const projects = engine.cmdProjectList(aegisRoot).map((config) => ({
        ...config,
        ...engine.summarizeProject(engine.contextForProject(config.name, aegisRoot), aegisRoot),
      }));
      out({ projects });
      return;
    }
    case "switch": {
      const name = rest[0];
      if (!name) fail("missing project name — usage: aegis project switch <name>");
      engine.cmdProjectSwitch(name);
      out({ switched: true, active_project: name });
      return;
    }
    case "current": {
      const current = engine.cmdProjectCurrent();
      const summary = engine.summarizeProject(current);
      out({
        ...summary,
        note: summary.workingDirectory === null
          ? "No target working directory is configured: workers run in the current directory of the process that runs the run (`aegis run`, or the dashboard that started it). Use `aegis project init <name> --working-dir <path>` to name your target repository."
          : "Runs edit this directory in place. Inspect the complete change set there: `git diff` (tracked), `git diff --cached` (staged), and `git status --untracked-files=all` (untracked).",
      });
      return;
    }
    case "delete": {
      const name = rest[0];
      if (!name) fail("missing project name — usage: aegis project delete <name> --force");
      engine.cmdProjectDelete(name, { force: rest.includes("--force") });
      out({ deleted: true, name });
      return;
    }
    case "migrate": {
      engine.cmdProjectMigrate();
      out({ migrated: true });
      return;
    }
    default:
      fail(`unknown project subcommand "${sub ?? ""}"\n\nUsage: aegis project <init|list|switch|current|delete|migrate>`);
  }
}

/**
 * workspace <create|list|clean> <execution_id> — manage isolated worktrees for
 * external-project execution (v4.3). `create` makes a git worktree (inside a
 * repo) or a plain dir and logs WORKSPACE_CREATED; `list` reports the path from
 * the audit log; `clean` removes it and logs WORKSPACE_CLEANED.
 */
async function cmdWorkspace(engine, args, ctx) {
  const [sub, ...rest] = args;
  const logPath = process.env.AEGIS_AUDIT_LOG ?? ctx.auditLogPath;

  /** Latest WORKSPACE_CREATED for an execution — the audit log is the source of truth (P4). */
  function latestWorkspace(executionId, log) {
    const events = log.read(executionId).filter((e) => e.event === "WORKSPACE_CREATED");
    return events.length > 0 ? events[events.length - 1] : undefined;
  }

  function decodeWorkspaceIdentity(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    if (!["file", "dir", "symlink", "other"].includes(value.type)) return undefined;
    try {
      const dev = BigInt(value.dev);
      const ino = BigInt(value.ino);
      if (dev < 0n || ino <= 0n) return undefined;
      if (![value.mode, value.uid, value.gid].every(Number.isSafeInteger)) return undefined;
      return { dev, ino, type: value.type, mode: value.mode, uid: value.uid, gid: value.gid };
    } catch {
      return undefined;
    }
  }

  function encodeWorkspaceIdentity(identity) {
    if (!identity) return undefined;
    return {
      dev: String(identity.dev),
      ino: String(identity.ino),
      type: identity.type,
      mode: identity.mode,
      uid: identity.uid,
      gid: identity.gid,
    };
  }

  switch (sub) {
    case "create": {
      const executionId = rest[0];
      if (!executionId) fail("missing execution_id — usage: aegis workspace create <execution_id> [--target <dir>] [--in-place]");
      if (rest.includes("--in-place")) {
        out({ created: false, in_place: true, execution_id: executionId, path: process.cwd() });
        return;
      }
      engine.ensureProjectDirs(ctx);
      const targetIdx = rest.indexOf("--target");
      const targetDir = targetIdx >= 0 ? rest[targetIdx + 1] : process.cwd();
      // The workspace layout is <domain>/<execution>/<node>/checkout (B2-007).
      // An execution-level workspace uses the reserved node id below.
      const nodeIdx = rest.indexOf("--node");
      const nodeId = nodeIdx >= 0 ? rest[nodeIdx + 1] : EXECUTION_SCOPED_NODE_ID;
      const wctx = engine.createWorktree(executionId, nodeId, {
        workspacesRoot: ctx.workspacesDir,
        targetDir,
      });
      const log = new engine.AuditLog(logPath);
      log.append("WORKSPACE_CREATED", executionId, {
        node_id: wctx.nodeId,
        // Both roots are recorded explicitly: the authority root is what Aegis
        // created and owns; the checkout is Git-created and carries no claimed
        // per-descendant provenance.
        workspace_authority_root: wctx.workspaceAuthorityRoot,
        checkout_root: wctx.checkoutRoot,
        is_git_worktree: wctx.isGitWorktree,
        authority_root_identity: encodeWorkspaceIdentity(wctx.authorityRootIdentity),
        authority_parent_identity: encodeWorkspaceIdentity(wctx.authorityParentIdentity),
        platform_capability_record: wctx.platformCapabilityRecord,
        status: wctx.status,
        ...(wctx.contradiction ? { contradiction: wctx.contradiction } : {}),
        ...(wctx.baseBranch ? { base_branch: wctx.baseBranch } : {}),
      });
      out({
        created: wctx.status === "ready",
        status: wctx.status,
        execution_id: executionId,
        node_id: wctx.nodeId,
        workspace_authority_root: wctx.workspaceAuthorityRoot,
        checkout_root: wctx.checkoutRoot,
        is_git_worktree: wctx.isGitWorktree,
        ...(wctx.contradiction ? { contradiction: wctx.contradiction } : {}),
      });
      return;
    }
    case "list": {
      const executionId = rest[0];
      if (!executionId) fail("missing execution_id — usage: aegis workspace list <execution_id>");
      const log = new engine.AuditLog(logPath);
      const ev = latestWorkspace(executionId, log);
      if (!ev) fail(`no workspace found for execution ${executionId}`);
      out({
        execution_id: executionId,
        node_id: ev.node_id ?? null,
        workspace_authority_root: ev.workspace_authority_root ?? null,
        checkout_root: ev.checkout_root ?? null,
        is_git_worktree: !!ev.is_git_worktree,
        exists: ev.workspace_authority_root ? existsSync(ev.workspace_authority_root) : false,
      });
      return;
    }
    case "clean": {
      const executionId = rest[0];
      if (!executionId) fail("missing execution_id — usage: aegis workspace clean <execution_id> [--force] [--accept-unproven-termination]");
      if (!rest.includes("--force")) {
        fail("refusing to remove a workspace without --force (it may hold the deliverable)");
      }
      const log = new engine.AuditLog(logPath);
      const chain = log.verify();
      if (!chain.valid) {
        fail(`refusing workspace cleanup from an unverified audit chain: ${chain.reason ?? "unknown contradiction"}`);
      }
      const ev = latestWorkspace(executionId, log);
      if (!ev) fail(`no workspace found for execution ${executionId}`);
      const cancellation = engine.analyzeCancellation(log.read(), executionId);
      const hasLegacyHumanCancellation = log.read(executionId).some((event) =>
        engine.isHumanCancellation(event)
      );
      const cancellationProtected = cancellation.request !== undefined || hasLegacyHumanCancellation;
      if (cancellationProtected && !rest.includes("--accept-unproven-termination")) {
        fail(
          `refusing workspace cleanup for cancelled execution ${executionId}; ` +
          "provide --accept-unproven-termination to record an explicit operator override"
        );
      }
      if (cancellation.request !== undefined && cancellation.latestSettlement?.outcome !== "confirmed") {
        fail(`refusing workspace cleanup for ${executionId}: cancellation termination is not confirmed`);
      }
      const targetIdx = rest.indexOf("--target");
      const targetDir = targetIdx >= 0 ? rest[targetIdx + 1] : process.cwd();
      if (!ev.workspace_authority_root) {
        fail(`workspace record for ${executionId} predates the authority-root layout and cannot be cleaned safely`);
      }
      const outcome = engine.cleanupWorktree(
        {
          executionId,
          nodeId: ev.node_id ?? EXECUTION_SCOPED_NODE_ID,
          workspaceAuthorityRoot: ev.workspace_authority_root,
          checkoutRoot: ev.checkout_root ?? `${ev.workspace_authority_root}/checkout`,
          isGitWorktree: !!ev.is_git_worktree,
          status: "ready",
          authorityRootIdentity: decodeWorkspaceIdentity(ev.authority_root_identity),
          authorityParentIdentity: decodeWorkspaceIdentity(ev.authority_parent_identity),
          approvedRoot: ctx.workspacesDir,
          ...(ev.base_branch ? { baseBranch: ev.base_branch } : {}),
        },
        { targetDir, approvedRoot: ctx.workspacesDir }
      );
      log.append("WORKSPACE_CLEANED", executionId, {
        node_id: ev.node_id ?? EXECUTION_SCOPED_NODE_ID,
        workspace_authority_root: ev.workspace_authority_root,
        // Truthful outcome: `retained` is NOT a successful-cleanup claim.
        outcome: outcome.status,
        ...(outcome.status === "retained" ? { reason: outcome.reason } : {}),
        ...(outcome.status === "removed" ? { entries_removed: outcome.entriesRemoved } : {}),
        ...(cancellationProtected ? {
          termination_scope: engine.TERMINATION_SCOPE,
          accept_unproven_termination: true,
          termination_proof: "explicit_operator_override",
        } : {}),
      });
      out({
        cleaned: outcome.status === "removed",
        outcome: outcome.status,
        execution_id: executionId,
        workspace_authority_root: ev.workspace_authority_root,
        ...(outcome.status === "retained" ? { reason: outcome.reason } : {}),
      });
      return;
    }
    default:
      fail(`unknown workspace subcommand "${sub ?? ""}"\n\nUsage: aegis workspace <create|list|clean> <execution_id>`);
  }
}

/** Reserved node id for an execution-level (non-node-specific) workspace. */
const EXECUTION_SCOPED_NODE_ID = "_execution";

/** pattern <share> — pattern store maintenance (v4.0). */
async function cmdPattern(engine, args, ctx) {
  const [sub, ...rest] = args;
  switch (sub) {
    case "share": {
      const patternId = rest[0];
      if (!patternId) fail("missing pattern id — usage: aegis pattern share <pattern-id> [--project <name>]");
      const storePath = process.env.AEGIS_PATTERN_STORE ?? ctx.patternsPath;
      const store = new engine.PatternStore(storePath, ctx.sharedPatternsPath);
      store.sharePattern(patternId, ctx);
      out({ shared: true, pattern_id: patternId, project: ctx.name, shared_path: ctx.sharedPatternsPath });
      return;
    }
    default:
      fail(`unknown pattern subcommand "${sub ?? ""}"\n\nUsage: aegis pattern share <pattern-id> [--project <name>]`);
  }
}

/**
 * memory <show|edit|clear|stats|update> — two-layer memory CLI (v4.8).
 * `show`/`edit`/`clear` take `--personal` to target Personal Memory instead
 * of this project's Memory; `update` extracts learnings from a completed
 * execution and merges them in (deterministic merge, P2).
 */
async function cmdMemory(engine, args, ctx) {
  const [sub, ...rest] = args;
  const personal = rest.includes("--personal");

  switch (sub) {
    case "show": {
      if (personal) {
        out(engine.loadPersonalMemory());
      } else {
        out(engine.loadProjectMemory(ctx));
      }
      return;
    }
    case "edit": {
      const { spawnSync } = await import("child_process");
      const path = personal ? engine.personalMemoryPath() : engine.projectMemoryPath(ctx);
      if (personal) engine.savePersonalMemory(engine.loadPersonalMemory());
      else engine.saveProjectMemory(ctx, engine.loadProjectMemory(ctx));
      const editor = process.env.EDITOR || "vi";
      const result = spawnSync(editor, [path], { stdio: "inherit" });
      if (result.error) fail(`could not launch $EDITOR (${editor}): ${result.error.message}`);
      out({ edited: true, path, target: personal ? "personal" : "project" });
      return;
    }
    case "clear": {
      if (!rest.includes("--confirm")) {
        fail(`refusing to clear ${personal ? "personal" : "project"} memory without --confirm`);
      }
      if (personal) {
        engine.savePersonalMemory(engine.blankPersonalMemory(engine.getUserId()));
      } else {
        engine.saveProjectMemory(ctx, engine.blankProjectMemory(ctx.name));
      }
      out({ cleared: true, target: personal ? "personal" : "project" });
      return;
    }
    case "stats": {
      const project = engine.loadProjectMemory(ctx);
      const personalMem = engine.loadPersonalMemory();
      out({
        project: {
          name: project.projectName,
          techStackCount: project.techStack.length,
          conventionCount: project.conventions.length,
          decisionCount: project.pastDecisions.length,
          successPatternCount: project.successPatterns.length,
          acceptanceCriteriaTemplateCount: project.acceptanceCriteriaTemplates.length,
          lastUpdated: project.lastUpdated,
        },
        personal: {
          userId: personalMem.userId,
          shortcutCount: personalMem.shortcuts.length,
          domainExpertiseCount: personalMem.domainExpertise.length,
          lastUpdated: personalMem.lastUpdated,
        },
      });
      return;
    }
    case "update": {
      const executionId = rest[0];
      if (!executionId) fail("missing execution_id — usage: aegis memory update <execution_id> [--plan <plan.yml>]");
      const planIdx = rest.indexOf("--plan");
      const planPath = planIdx >= 0 ? rest[planIdx + 1] : undefined;

      const logPath = process.env.AEGIS_AUDIT_LOG ?? ctx.auditLogPath;
      const log = new engine.AuditLog(logPath);

      let plan;
      if (planPath) {
        if (!existsSync(planPath)) fail(`plan file not found: ${planPath}`);
        plan = engine.loadPlanFromYaml(planPath);
      } else {
        const planCreated = log.read(executionId).find((e) => e.event === "PLAN_CREATED");
        if (!planCreated) fail(`no PLAN_CREATED event found for execution ${executionId} — pass --plan <plan.yml>`);
        plan = { goal: planCreated.goal, risk_level: planCreated.risk_level, nodes: [] };
      }

      const extraction = await engine.extractMemoryFromExecution(executionId, log, plan, ctx);
      const existingProject = engine.loadProjectMemory(ctx);
      const mergedProject = engine.mergeProjectMemory(existingProject, extraction.projectCandidates);
      engine.saveProjectMemory(ctx, mergedProject);

      const existingPersonal = engine.loadPersonalMemory();
      const mergedPersonal = engine.mergePersonalMemory(existingPersonal, extraction.personalCandidates);
      engine.savePersonalMemory(mergedPersonal);

      out({
        updated: true,
        execution_id: executionId,
        project: ctx.name,
        tech_stack_added: extraction.projectCandidates.techStack ?? [],
        conventions_extracted: (extraction.projectCandidates.conventions ?? []).length,
        decisions_extracted: (extraction.projectCandidates.pastDecisions ?? []).length,
      });
      return;
    }
    default:
      fail(`unknown memory subcommand "${sub ?? ""}"\n\nUsage: aegis memory <show|edit|clear|stats|update> [--personal]`);
  }
}

// ─── Dispatch ────────────────────────────────────────────────────────────────

/**
 * The product version, read from this package's own package.json. There is no
 * second version constant; this needs no engine import or project state.
 */
function packageVersion() {
  return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
}

const USAGE = `aegis <command> [args] [--project <name>]
aegis --version

Aegis ${packageVersion()} — Developer Preview / Restricted Research Preview.

Supported workflow:
  project init <name>             create a new project (--working-dir <existing target repo>, --description); a run needs a registered target
  project list                    list all initialized projects with their target working directories
  project switch <name>           set the active project
  project current                 show the resolved project: Aegis storage root + target working directory
  doctor                          read-only first-run readiness check (local Claude Code CLI)
  run --goal <text>               create + drive a run to its next gate or terminal state (--skip-spec, --spec-max-rounds N)
  run <run_id>                    advance an existing run to its next gate or terminal state
  spec-reply <exec_id>            answer the run's pending spec question (stdin/terminal; --turn, --show)
  spec-confirm <exec_id>          lock the spec, write SPEC_CONFIRMED, gate decomposition
  await-approval <exec_id>        review the plan and decide Go/Abort in the terminal
  run <run_id> --cancel           request cooperative cancellation (--reconcile-cancellation to settle it)
  dashboard [--exec <id>]         launch the local dashboard: canvas of all executions, or one

Inspection (read-only):
  governance-status <exec_id>     show plan approval, cancellation, acceptance, feedback, owner ack
  run <run_id> --status           show a run's current state
  spec-status <exec_id>           print the current spec, phase, open questions + transcript
  cost-summary <execution_id>     human-readable per-model/harness cost breakdown (--json)
  quality-score <execution_id>    print badge and quality score (0-100)
  verify-chain                    verify the audit log HMAC chain (repair is unavailable)
  verify-chain --recover-torn-tail  preserve and truncate a torn final line, then chain AUDIT_TAIL_RECOVERED
  replay <execution_id>           reconstruct snapshot + parallel waves

Planning-only (planning state never grants execution authority or approval):
  decompose                       (planning only) decompose a goal into a DAG plan (--goal <text> | --from-spec <exec_id>) (--plan <path>)
  spec <goal>                     (planning only) start spec refinement (--exec, --max-rounds N, --spec/--no-spec)
  spec-advance <exec_id>          (planning only) recompute convergence verdict + next phase
  policy-eval <plan.yml>          (planning only) evaluate policy, print decision + per-node table
  schedule <plan.yml>             (planning only) print waves (--autonomy <level> saves a snapshot)

Legacy / advanced (historical or internal compatibility surfaces; not part of the supported workflow):
  project delete <name> --force   delete a project (irreversible)
  project migrate                 move a flat .aegis/ layout into projects/default/
  workspace create <exec_id>      standalone: create a worktree/dir; \`aegis run\` does not use it (--target, --in-place)
  workspace list <exec_id>        standalone: show a workspace created by \`workspace create\`
  workspace clean <exec_id>       standalone: remove that workspace (--force) [--accept-unproven-termination]
  memory show [--personal]        print Project (default) or Personal Memory as JSON
  memory edit [--personal]        open Project/Personal Memory in $EDITOR
  memory clear [--personal] --confirm   reset Project/Personal Memory to blank
  memory stats                    usage counts + last-updated dates for both layers
  memory update <exec_id>         extract + merge learnings from a completed execution (--plan)
  pattern-lookup <keywords>       query the pattern store (--risk L2)
  pattern share <pattern-id>      promote a project pattern into the shared store
  strategy-status <goal>          show the adapted strategy for a goal (P4)
  capability-record [root]        probe and render the eight-row §7 filesystem record (--json)
  batch-approve <exec_id>         legacy node-approval ledger (--plan, --decision, --scope-type/--scope); plan approval confirms gated tasks
  autonomy-status <exec_id>       show the autonomy level + nodes pending approval
  policy-sign [policy.json]       write policy.json.sig so PolicyGate trusts the file
  resume <exec_id>                list checkpoint evidence only; continuation is disabled (no resume or retry)

Every command accepts --project <name> to operate on a project other than the
resolved default (env AEGIS_PROJECT > cwd match > aegis.json activeProject).

Runs edit the project's target working directory in place (no copy is made);
inspect the complete change set there with \`git status --untracked-files=all\`,
\`git diff\` and \`git diff --cached\`. Aegis state lives in
./.aegis of the directory you run aegis from, or in AEGIS_ROOT when set.`;

/** Pull `--project <name>` out of argv before per-command parsing sees it. */
function extractProjectFlag(args) {
  const idx = args.indexOf("--project");
  if (idx < 0) return { project: undefined, rest: args };
  const project = args[idx + 1];
  return { project, rest: [...args.slice(0, idx), ...args.slice(idx + 2)] };
}

async function main() {
  const [command, ...rawArgs] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h") {
    console.log(USAGE);
    process.exit(command ? 0 : 1);
  }
  if (command === "--version") {
    console.log(packageVersion());
    process.exit(0);
  }

  // Refuse these legacy authority-writing routes before engine imports or
  // project resolution can initialize shared storage, locks, keys, or workers.
  if (command === "audit-append") {
    fail(
      "aegis audit-append is not available in Public Pre-Alpha: audit events are written only by Aegis governance writers (run, spec-reply, spec-confirm, await-approval, dashboard)",
      2,
    );
  }
  if (command === "execute-node") {
    fail("aegis execute-node is not available in Public Pre-Alpha; use `aegis run --goal \"...\"` and `aegis await-approval <exec_id>`", 2);
  }
  if (command === "finalize-cost") {
    fail("aegis finalize-cost is not available in Public Pre-Alpha; use `aegis cost-summary <execution_id>` (the runtime records COST_SUMMARY itself)", 2);
  }

  const { project, rest: args } = extractProjectFlag(rawArgs);
  const engine = await loadEngine();
  const ctx = engine.resolveProject({ project });

  switch (command) {
    case "schedule": return cmdSchedule(engine, args, ctx);
    case "batch-approve": return cmdBatchApprove(engine, args, ctx);
    case "autonomy-status": return cmdAutonomyStatus(engine, args, ctx);
    case "governance-status": return cmdGovernanceStatus(engine, args, ctx);
    case "audit-append": return cmdAuditAppend(engine, args, ctx);
    case "capability-record": return cmdCapabilityRecord(engine, args, ctx);
    case "doctor": return cmdDoctor(engine, args, ctx);
    case "pattern-lookup": return cmdPatternLookup(engine, args, ctx);
    case "pattern": return cmdPattern(engine, args, ctx);
    case "cost-summary": return cmdCostSummary(engine, args, ctx);
    case "finalize-cost": return cmdFinalizeCost(engine, args, ctx);
    case "execute-node": return cmdExecuteNode(engine, args, ctx);
    case "workspace": return cmdWorkspace(engine, args, ctx);
    case "quality-score": return cmdQualityScore(engine, args, ctx);
    case "strategy-status": return cmdStrategyStatus(engine, args, ctx);
    case "replay": return cmdReplay(engine, args, ctx);
    case "verify-chain": return cmdVerifyChain(engine, args, ctx);
    case "policy-eval": return cmdPolicyEval(engine, args, ctx);
    case "policy-sign": return cmdPolicySign(engine, args, ctx);
    case "dashboard": return cmdDashboard(engine, args, ctx);
    // Retained as a fail-closed compatibility command, but deliberately absent
    // from supported help and never reaches the serve listener.
    case "serve": return cmdServe(engine, args, ctx);
    case "await-approval": return cmdAwaitApproval(engine, args, ctx);
    case "resume": return cmdResume(engine, args, ctx);
    case "spec": return cmdSpec(engine, args, ctx);
    case "spec-advance": return cmdSpecAdvance(engine, args, ctx);
    case "spec-status": return cmdSpecStatus(engine, args, ctx);
    case "spec-reply": return cmdSpecReply(engine, args, ctx);
    case "spec-confirm": return cmdSpecConfirm(engine, args, ctx);
    case "decompose": return cmdDecompose(engine, args, ctx);
    case "run": return cmdRun(engine, args, ctx);
    case "project": return cmdProject(engine, args);
    case "memory": return cmdMemory(engine, args, ctx);
    default:
      fail(`unknown command "${command}"\n\n${USAGE}`);
  }
}

main().catch((err) => fail(err?.stack ?? err?.message ?? String(err)));
