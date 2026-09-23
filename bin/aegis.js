#!/usr/bin/env node
/**
 * Aegis CLI — thin bridge between the skill runtime and the verified engine.
 *
 * This is what makes P2 (deterministic scheduling) and P4 (HMAC audit chain)
 * real at runtime: the `orchestrate` skill shells out to these commands instead
 * of re-implementing the logic in prose.
 *
 * Commands:
 *   aegis schedule <plan.yml>            print deterministic execution waves
 *   aegis audit-append <event.json>      append one event to the audit log (HMAC)
 *   aegis pattern-lookup <keywords>      query the pattern store for similar runs
 *   aegis cost-summary <execution_id>    human-readable per-model/harness cost breakdown
 *   aegis finalize-cost <execution_id>   roll up NODE_COMPLETED into a COST_SUMMARY event
 *
 * Output is JSON on stdout for easy parsing by the skill. Errors go to stderr
 * with a non-zero exit code.
 *
 * The compiled engine lives in ./dist (run `npm run build` once). If it is
 * missing, every command prints a clear remediation hint.
 */

import { existsSync, readFileSync } from "fs";
import { randomUUID } from "crypto";

async function loadEngine() {
  try {
    const [decomposer, scheduler, auditLog, patternStore, replay, qualityScorer, strategyAdapter, policyGate, modelSelection, checkpointStore, subagentBridge, omnigentExecutor, projectContext, projectCommands, executeNode, costLedger, costSummary, worktreeManager, autonomy, autonomyConfig, approvalLedger, batchApproval, specState, specTrigger, specAgent, decisionStore, memoryStore, memoryAgent, memoryContext, orchestrationRuntime, runStore, planGraph, executionIdMod, platformCapabilities, capabilityProfile, doctor, plannerFeasibility, planApproval, cancellation, operatorAttribution, governanceView, specReply] = await Promise.all([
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
      ...governanceView, ...specReply,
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

function readJsonArg(arg) {
  if (!arg) fail("missing JSON argument (path or inline JSON)");
  const raw = existsSync(arg) ? readFileSync(arg, "utf8") : arg;
  try {
    return JSON.parse(raw);
  } catch (err) {
    fail(`could not parse JSON: ${err?.message ?? err}`);
  }
}

// ─── Commands ────────────────────────────────────────────────────────────────

/** Path of the per-project current-autonomy snapshot (written by schedule --autonomy). */
function autonomyStatePath(ctx) {
  return `${ctx.root}/autonomy.json`;
}

/** schedule <plan.yml> [--autonomy <level>] [--exec <id>] — compute waves (P2) + persist the PolicyDecision (C1). */
async function cmdSchedule(engine, args, ctx) {
  const autonomyIdx = args.indexOf("--autonomy");
  const cliLevel = autonomyIdx >= 0 ? args[autonomyIdx + 1] : undefined;
  let planArgs = autonomyIdx >= 0 ? [...args.slice(0, autonomyIdx), ...args.slice(autonomyIdx + 2)] : args;

  const schedExecIdx = planArgs.indexOf("--exec");
  const schedExecId = schedExecIdx >= 0 ? planArgs[schedExecIdx + 1] : undefined;
  if (schedExecIdx >= 0) planArgs = [...planArgs.slice(0, schedExecIdx), ...planArgs.slice(schedExecIdx + 2)];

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

  // SECURITY (C1 + CS-03): persist the PolicyDecision alongside the waves so the
  // execution path (`execute-node`) can load and ENFORCE the exact per-node
  // capability grants and approval requirements. Keyed by the supplied --exec id
  // (the id execute-node will run under) when given, else the decision's own id.
  let decisionPersisted = false;
  if (ctx) {
    try {
      const patternStore = new engine.PatternStore(
        process.env.AEGIS_PATTERN_STORE ?? ctx.patternsPath,
        ctx.sharedPatternsPath
      );
      // CS-03 §3: AEGIS_POLICY_CONFIG is constrained to be inside canonicalRoot
      const rawPolicyPath = process.env.AEGIS_POLICY_CONFIG ?? ctx.policyPath;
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
      if (schedExecId) decision.executionId = schedExecId;
      const decisionsDir = process.env.AEGIS_DECISIONS_DIR ?? ctx.decisionsDir;
      const planHash = engine.computePlanHash(plan);
      if (!planHash) throw new Error("cannot establish plan identity");
      // P0-B2 / C3: bind the approved executor identity before the decision
      // becomes executable authority. Resolution and inspection happen here, on
      // the approving machine, never at execution time.
      const executableDecision = engine.attachApprovedExecutor(decision);
      engine.saveDecision(
        engine.decisionPath(decisionsDir, decision.executionId),
        executableDecision,
        { planHash }
      );
      decisionPersisted = true;
    } catch (err) {
      fail(`failed to persist bound policy decision: ${err?.message ?? String(err)}`);
    }
  }

  out({
    goal: plan.goal,
    risk_level: plan.risk_level,
    node_count: plan.nodes.length,
    topological_order: sched.topologicalOrder(),
    execution_waves: waves,
    max_parallelism: waves.reduce((m, w) => Math.max(m, w.length), 0),
    autonomy,
    decision_persisted: decisionPersisted,
  });
}

/** audit-append <event.json> — append one HMAC-chained event (P4). */
async function cmdAuditAppend(engine, args, ctx) {
  const payload = readJsonArg(args[0]);
  const { event, execution_id, fields, ...rest } = payload;
  if (!event || !execution_id) fail('event JSON must include "event" and "execution_id"');
  // U065: reject at the CLI boundary with an actionable message. AuditLog.append
  // validates again at the sink (U005), so this is fail-fast, not the only gate.
  if (!engine.isValidExecutionId(execution_id)) {
    fail(`invalid execution_id ${JSON.stringify(String(execution_id))}`);
  }

  const logPath = process.env.AEGIS_AUDIT_LOG ?? ctx.auditLogPath;
  const log = new engine.AuditLog(logPath);
  const entry = log.append(event, execution_id, fields ?? rest ?? {});
  out({ appended: true, seq: entry.seq, hmac: entry.hmac, entry });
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

  out({
    execution_id: executionId,
    badge: result.badge,
    score: result.score,
    icon,
    audit_pass_rate: Math.round(result.auditPassRate * 100) + "%",
    remediation_count: result.remediationCount,
    human_interventions: result.humanInterventions,
    cost_variance: Math.round(result.costVariance * 100) + "%",
    verification_state: result.verificationState,
    reason_code: result.reasonCode,
    summary: `${icon} ${result.badge} — ${result.score}/100`,
  });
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

/** finalize-cost <execution_id> — roll up NODE_COMPLETED into COST_SUMMARY (v4.2 §C). */
async function cmdFinalizeCost(engine, args, ctx) {
  const executionId = args[0];
  if (!executionId || executionId.startsWith("--")) fail("missing execution_id");

  const logPath = process.env.AEGIS_AUDIT_LOG ?? ctx.auditLogPath;
  const auditLog = new engine.AuditLog(logPath);
  const summary = engine.finalizeCost(executionId, auditLog);
  out(summary);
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

  const totalTokens = summary.total_input_tokens + summary.total_output_tokens;
  const lines = [];
  lines.push(`Cost Summary — ${executionId}`, "");
  lines.push(`Total: ${totalTokens.toLocaleString()} tokens · $${summary.total_cost_usd.toFixed(4)}`);
  const measuredPct = Math.round((1 - summary.estimated_fraction) * 100);
  const estimatedPct = Math.round(summary.estimated_fraction * 100);
  lines.push(`Measured: ${measuredPct}% (${estimatedPct}% estimated)`, "");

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
 * execute-node <node_id> --plan <plan.yml> [--model M] [--exec ID] — forced-spawn
 * one node (v4.2 §B). Resolves the node's model
 * (resolveNodeModel precedence) and harness (registry), reads dependency outputs
 * for cold-start context, spawns a sub-agent via:
 * The supported CLI path uses the approved local Claude Code CLI identity.
 * Captures measured tokens, computes cost, writes NODE_STARTED / NODE_COMPLETED.
 * Prints a JSON result the conductor skill reads. Tests inject a stub executor.
 */
async function cmdExecuteNode(engine, args, ctx) {
  const nodeId = args[0];
  if (!nodeId || nodeId.startsWith("--")) {
    fail("missing node_id — usage: aegis execute-node <node_id> --plan <plan.yml> [--project P] [--model M] [--exec ID]");
  }

  const planIdx = args.indexOf("--plan");
  const planPath = planIdx >= 0 ? args[planIdx + 1] : ".aegis/current-plan.yml";
  if (!planPath || !existsSync(planPath)) fail(`plan file not found: ${planPath ?? "(none)"}`);

  const modelIdx = args.indexOf("--model");
  const modelOverride = modelIdx >= 0 ? args[modelIdx + 1] : undefined;

  const execIdx = args.indexOf("--exec");
  const executionId = (execIdx >= 0 ? args[execIdx + 1] : undefined) ?? engine.newExecutionId();

  // Workspace isolation (v4.3): --workspace pins file-writing nodes to an
  // isolated directory; --in-place opts out and runs in Aegis's own cwd.
  const wsIdx = args.indexOf("--workspace");
  const workspace = wsIdx >= 0 ? args[wsIdx + 1] : undefined;

  const plan = engine.loadPlanFromYaml(planPath);

  // Make sure outputs/ (and the project root) exist before reading deps / saving.
  engine.ensureProjectDirs(ctx);

  // The legacy stepwise CLI predates RunRecord/PlanGraph persistence. Materialize
  // that identity here so execute-node can use the same persisted source as the
  // integrated run/resume path. The plan remains only the expected input: the
  // governed engine reloads the graph and bound decision before dispatch and
  // rejects any hash or identity mismatch.
  const decisionsDir = process.env.AEGIS_DECISIONS_DIR ?? ctx.decisionsDir;
  const authorityCtx = decisionsDir === ctx.decisionsDir
    ? ctx
    : { ...ctx, decisionsDir };
  engine.ensureProjectDirs(authorityCtx);
  let authorityRun = engine.listRuns(authorityCtx)
    .find((candidate) => candidate.executionId === executionId && candidate.graphId !== undefined);
  if (!authorityRun) {
    const graph = engine.planGraphFromDAG(plan, { project: authorityCtx.name });
    authorityRun = engine.createRun(
      authorityCtx,
      graph,
      { autonomy: "full", strategy: "fixed" },
      graph.goal,
    );
    engine.patchRun(authorityCtx, authorityRun.id, {
      executionId,
      status: "running",
      graphId: graph.id,
    });
    authorityRun = engine.getRun(authorityCtx, authorityRun.id) ?? authorityRun;
  }

  const auditLog = new engine.AuditLog(process.env.AEGIS_AUDIT_LOG ?? ctx.auditLogPath);
  // CS-03 §6: no execution-time policy reload; decisionsDir carries the authority.
  const ledger = new engine.CostLedger(ctx.costLedgerPath);
  const patternStore = new engine.PatternStore(
    process.env.AEGIS_PATTERN_STORE ?? ctx.patternsPath,
    ctx.sharedPatternsPath
  );

  const result = await engine.executeNode({
    plan,
    nodeId,
    executionId,
    auditLog,
    outputsDir: ctx.outputsDir,
    // CS-03 §6: policyConfig REMOVED from enforcement path — only decisionsDir is the authority.
    ledger,
    // SECURITY (C1/C3): the CLI ALWAYS enforces the PolicyDecision and the hard
    // floor at execution time. The decision is loaded from decisionsDir (written
    // by `schedule`/`policy-eval`); per-node capability grants
    // are applied and unapproved approval-required / hard-floor nodes hard-fail.
    enforcePolicy: true,
    decisionsDir,
    approvalsDir: process.env.AEGIS_APPROVALS_DIR ?? ctx.approvalsDir,
    projectIdentity: ctx.projectIdentity,  // F-3, F-4
    projectCtx: authorityCtx,
    authoritativeRunId: authorityRun.id,
    patternStore,
    ...(modelOverride ? { modelOverride } : {}),
    ...(workspace ? { workspace } : {}),
    // executor omitted → the bridge uses the real claudeCliExecutor (claude -p).
  });

  out({ ...result, ...(workspace ? { workspace } : {}) });
}

/** verify-chain [--repair] — verify the audit chain; repair is unavailable. */
async function cmdVerifyChain(engine, args, ctx) {
  // C1 hard-disable: reject every repair request before loading the audit
  // object, resolving a keyfile, acquiring a lock, or touching repair state.
  if (args.includes("--repair")) {
    fail("audit repair is unavailable in the Initial Demo build", 2);
  }

  const logPath = process.env.AEGIS_AUDIT_LOG ?? ctx.auditLogPath;
  const log = new engine.AuditLog(logPath);

  const result = log.verify();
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
    total_tokens: snapshot.totalTokens,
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

/** policy-eval <plan.yml> [--exec <id>] — run PolicyGate, print decision + per-node table (v3.0.0). */
async function cmdPolicyEval(engine, args, ctx) {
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
  const logPath = process.env.AEGIS_AUDIT_LOG ?? ctx.auditLogPath;
  const log = new engine.AuditLog(logPath);
  const policyResult = engine.loadPolicyForDecision(rawPolicyPath, ctx.projectIdentity.canonicalRoot);
  if (policyResult.error) {
    const execIdx0 = args.indexOf("--exec");
    if (execIdx0 >= 0 && args[execIdx0 + 1]) {
      log.append("AUDIT_FAIL", args[execIdx0 + 1], {
        audit_layer: "policy_decision",
        policy_deny_code: policyResult.code,
        policy_path: rawPolicyPath,
        remediation_action: "human_required",
      });
    }
    fail(`policy load failed (${policyResult.code}): ${policyResult.error}`);
  }
  const decision = engine.evaluatePolicyWithConfig(plan, policyResult.config, patternStore, {
    projectIdentity: ctx.projectIdentity,
    policySource: policyResult.policySource,
  });

  const feasibility = engine.validatePlanCapabilityFeasibility(plan, decision);
  if (!feasibility.feasible) {
    fail(`capability feasibility failed:\n  - ${feasibility.errors.join("\n  - ")}`);
  }

  const execIdx = args.indexOf("--exec");
  if (execIdx >= 0 && args[execIdx + 1]) decision.executionId = args[execIdx + 1];

  // SECURITY (C1): persist the decision so `execute-node` can ENFORCE the exact
  // approved per-node capability grants + approval requirements, keyed by the
  // execution id execute-node will run under.
  const decisionsDir = process.env.AEGIS_DECISIONS_DIR ?? ctx.decisionsDir;
  const planHash = engine.computePlanHash(plan);
  if (!planHash) fail("cannot establish plan identity");
  // P0-B2 / C3: bind the approved executor identity at approval time.
  let executableDecision;
  try {
    executableDecision = engine.attachApprovedExecutor(decision);
  } catch (err) {
    fail(`cannot establish approved executor identity: ${err?.message ?? String(err)}`);
  }
  engine.saveDecision(
    engine.decisionPath(decisionsDir, decision.executionId),
    executableDecision,
    { planHash }
  );

  // log and logPath were constructed before the policy load (F-1).
  log.append("POLICY_DECISION", decision.executionId, {
    risk_level: decision.riskLevel,
    auto_execute: decision.autoExecute,
    max_concurrency: decision.maxConcurrency,
    require_execution_approval: decision.requireExecutionApproval,
    rationale: decision.rationale,
    nodes: decision.nodes,
  });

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
 * execution (v4.1.0). --exec <id> still launches the single-execution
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
 * The implementation remains in src/serve-handler.ts for compatibility and
 * focused handler tests. The supported CLI must never enter that execution
 * path because its approval contract differs from the canonical run flow.
 */
async function cmdServe(_engine, args, ctx) {
  void _engine;
  void args;
  void ctx;
  fail(
    "aegis serve is not a supported Public Alpha execution entrypoint; " +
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
 *       source "terminal", bound to the decision shown in the prompt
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
    process.stderr.write(`   Type "go" to proceed or "abort" to cancel, then press Enter.\n`);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      if (resolved) return;
      const line = chunk.trim().toLowerCase();
      if (line !== "go" && line !== "abort") return;
      if (fileWatcher) try { fileWatcher.close(); } catch { /* ignore */ }
      const result = engine.recordPlanApproval(stores, {
        executionId, decision: line, source: "terminal", expectedBinding: reviewedBinding,
        decidedBy: engine.terminalAttribution(),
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
 * by schedule/execute-node), and print a human-readable planning summary.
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
  process.stdout.write(`\nSaved plan to ${planPath}\n`);
  process.stdout.write("\nPlanning only: no execution authority, human approval, or full-run provenance was created.\n");
  process.stdout.write(`Next planning step: aegis policy-eval --project ${ctx.name}\n`);
}

// ─── Orchestration runtime (v0.4.1) ────────────────────────────────────────

/**
 * run --goal <text> [--autonomy <level>] [--strategy <s>] [--skip-spec] [--spec-max-rounds N]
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
    // Same admission rule and defaults as the dashboard's New run.
    try {
      goal = engine.normalizeRunGoal(rawGoal);
    } catch (err) {
      fail(`${err?.code ?? "RUN_GOAL_INVALID"}: ${err?.message ?? err}`);
    }
    const defaults = engine.defaultRunConfig();
    const config = {
      autonomy: flagValue(args, "--autonomy") ?? defaults.autonomy,
      strategy: flagValue(args, "--strategy") ?? defaults.strategy,
    };
    if (args.includes("--skip-spec")) config.skipSpec = true;
    const maxRoundsArg = flagValue(args, "--spec-max-rounds");
    if (maxRoundsArg !== undefined) config.specMaxRounds = Number(maxRoundsArg);

    const run = engine.createRun(ctx, null, config, goal);
    runId = run.id;
  } else if (!runId) {
    fail(
      "missing goal or run_id — usage: aegis run --goal <text> [--autonomy <level>] [--strategy <s>] [--skip-spec] | aegis run <run_id> [--cancel|--reconcile-cancellation|--status]"
    );
  }

  // H3-1: validate runId from CLI arg before startRun uses it as a path.
  if (runId && !VALID_RUN_ID_RE.test(runId)) fail(`invalid run_id: ${runId}`);

  // CS-03 §6: pass policyConfigPath so orchestration-runtime uses loadPolicyForDecision.
  const runOptions = {};
  // D1-L1: dashboard child context is passed to the runtime; lifecycle
  // transitions remain owned by orchestration-runtime.startRun().
  if (!goal && process.env.AEGIS_DASHBOARD_TOKEN !== undefined) {
    runOptions.dashboardInspectionChild = true;
  }
  if (process.env.AEGIS_POLICY_CONFIG) runOptions.policyConfigPath = process.env.AEGIS_POLICY_CONFIG;
  // Test-only role transport seam. The integrated production path never reads
  // these variables; when a lifecycle fixture supplies them, the bounded
  // HarnessAdapter call receives deterministic role text without restoring a
  // direct HTTP fallback or requiring ANTHROPIC_API_KEY.
  if (process.env.AEGIS_TEST_DECOMPOSE_STUB || process.env.AEGIS_TEST_SPEC_STUB) {
    runOptions.testRoleTransport = async ({ authority }) => {
      const raw = authority.role === "spec_agent"
        ? process.env.AEGIS_TEST_SPEC_STUB
        : process.env.AEGIS_TEST_DECOMPOSE_STUB;
      if (!raw) throw new Error(`missing test stub for ${authority.role}`);
      return raw;
    };
  }
  await engine.startRun(ctx, runId, runOptions);
  out(engine.getRunState(ctx, runId));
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
      if (wdIdx >= 0) opts.workingDir = rest[wdIdx + 1];
      engine.cmdProjectInit(name, opts);
      const ctx = engine.contextForProject(name, engine.getAegisRoot());
      out({ created: true, name, root: ctx.root });
      return;
    }
    case "list": {
      const projects = engine.cmdProjectList();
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
      out({ name: current.name, root: current.root });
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

const USAGE = `aegis <command> [args] [--project <name>]

Commands:
  schedule <plan.yml>             print waves + persist PolicyDecision (--autonomy <level>) (--exec <id>)
  batch-approve <exec_id>         batch-approve paused nodes (--plan, --decision, --scope-type/--scope)
  autonomy-status <exec_id>       show the autonomy level + nodes pending approval
  governance-status <exec_id>     show plan approval, cancellation, acceptance, feedback, owner ack (read-only)
  audit-append <event.json>       append one HMAC-chained event to the audit log
  capability-record [root]       probe and render the eight-row §7 filesystem record (--json)
  doctor                          read-only first-run readiness for Public Alpha (local Claude CLI)
  pattern-lookup <keywords>       query the pattern store (--risk L2)
  pattern share <pattern-id>      promote a project pattern into the shared store
  cost-summary <execution_id>     human-readable per-model/harness cost breakdown (--json)
  finalize-cost <execution_id>    roll up NODE_COMPLETED into a COST_SUMMARY event (v4.2 §C)
  workspace create <exec_id>      create an isolated worktree/dir (--target, --in-place)
  workspace list <exec_id>        show the workspace path for an execution
  workspace clean <exec_id>       remove the workspace (--force) [--accept-unproven-termination]
  quality-score <execution_id>    print badge and quality score (0-100)
  strategy-status <goal>          show the adapted strategy for a goal (P4)
  replay <execution_id>           reconstruct snapshot + parallel waves
  verify-chain [--repair]                 verify the audit log HMAC chain; repair is unavailable (C1)
  policy-eval <plan.yml>          run PolicyGate, print decision + per-node table (v3.0.0)
  policy-sign [policy.json]       write policy.json.sig so PolicyGate trusts the file
  dashboard [--exec <id>]         launch dashboard: canvas of all executions, or one (v4.1.0)
  await-approval <exec_id>        block until Go/Abort decision in terminal
  resume <exec_id>                list checkpoint evidence; continuation disabled in Public Alpha
  spec <goal>                     start spec refinement (--exec, --max-rounds N, --spec/--no-spec)
  spec-advance <exec_id>          recompute convergence verdict + next phase (v4.3)
  spec-status <exec_id>           print the current spec, phase, open questions + transcript
  spec-reply <exec_id>            answer the run's pending spec question (stdin/terminal; --turn, --show)
  spec-confirm <exec_id>          lock the spec, write SPEC_CONFIRMED, gate decomposition
  decompose                       decompose a goal into a DAG plan (--goal <text> | --from-spec <exec_id>) (--plan <path>)
  run --goal <text>               create + drive a run to its next gate or terminal state (v0.4.1)
  run <run_id>                    advance an existing run to its next gate or terminal state (--cancel, --reconcile-cancellation, --status)
  project init <name>             create a new project (--description, --working-dir)
  project list                    list all initialized projects
  project switch <name>           set the active project
  project current                 show the resolved project context
  project delete <name> --force   delete a project (irreversible)
  project migrate                 move a flat .aegis/ layout into projects/default/
  memory show [--personal]        print Project (default) or Personal Memory as JSON
  memory edit [--personal]        open Project/Personal Memory in $EDITOR
  memory clear [--personal] --confirm   reset Project/Personal Memory to blank
  memory stats                    usage counts + last-updated dates for both layers
  memory update <exec_id>         extract + merge learnings from a completed execution (--plan)

Every command accepts --project <name> to operate on a project other than the
resolved default (env AEGIS_PROJECT > cwd match > aegis.json activeProject).`;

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
