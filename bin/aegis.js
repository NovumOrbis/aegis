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
 *   aegis cost-summary <execution_id>    per-node token summary (estimated)
 *
 * Output is JSON on stdout for easy parsing by the skill. Errors go to stderr
 * with a non-zero exit code.
 *
 * The compiled engine lives in ./dist (run `npm run build` once). If it is
 * missing, every command prints a clear remediation hint.
 */

import { existsSync, readFileSync } from "fs";

async function loadEngine() {
  try {
    const [decomposer, scheduler, auditLog, patternStore, replay, qualityScorer, strategyAdapter] = await Promise.all([
      import("../dist/decomposer.js"),
      import("../dist/scheduler.js"),
      import("../dist/audit-log.js"),
      import("../dist/pattern-store.js"),
      import("../dist/replay-engine.js"),
      import("../dist/quality-scorer.js"),
      import("../dist/strategy-adapter.js"),
    ]);
    return { ...decomposer, ...scheduler, ...auditLog, ...patternStore, ...replay, ...qualityScorer, ...strategyAdapter };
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

/** schedule <plan.yml> — compute deterministic execution waves (P2). */
async function cmdSchedule(engine, args) {
  const planPath = args[0];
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

  out({
    goal: plan.goal,
    risk_level: plan.risk_level,
    node_count: plan.nodes.length,
    topological_order: sched.topologicalOrder(),
    execution_waves: waves,
    max_parallelism: waves.reduce((m, w) => Math.max(m, w.length), 0),
  });
}

/** audit-append <event.json> — append one HMAC-chained event (P4). */
async function cmdAuditAppend(engine, args) {
  const payload = readJsonArg(args[0]);
  const { event, execution_id, fields, ...rest } = payload;
  if (!event || !execution_id) fail('event JSON must include "event" and "execution_id"');

  const logPath = process.env.AEGIS_AUDIT_LOG ?? ".aegis/audit-log.jsonl";
  const log = new engine.AuditLog(logPath);
  const entry = log.append(event, execution_id, fields ?? rest ?? {});
  out({ appended: true, seq: entry.seq, hmac: entry.hmac, entry });
}

/** pattern-lookup <keywords...> [--risk L2] — find similar past executions. */
async function cmdPatternLookup(engine, args) {
  let risk = "L2";
  const riskIdx = args.indexOf("--risk");
  if (riskIdx >= 0) {
    risk = args[riskIdx + 1] ?? "L2";
    args.splice(riskIdx, 2);
  }
  const keywords = args.join(" ").trim();
  if (!keywords) fail("missing keywords");

  const storePath = process.env.AEGIS_PATTERN_STORE ?? ".aegis/patterns.jsonl";
  const store = new engine.PatternStore(storePath);
  const matches = store.findSimilar(keywords, risk, 3);
  const failures = store.findRelevantFailures(keywords, 3);

  // P4 learning loop: a learned pattern carries a reusable DAG that lets the
  // orchestrator skip a fresh LLM decomposition for a sufficiently similar task.
  const learned = store.findLearnedPattern(keywords);

  out({
    query: keywords,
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
    risk_warnings: failures.map((f) => ({
      failure_type: f.failureType,
      occurrences: f.occurrences,
      mitigation: f.mitigation,
    })),
  });
}

/** quality-score <execution_id> — print badge and composite score. */
async function cmdQualityScore(engine, args) {
  const executionId = args[0];
  if (!executionId) fail("missing execution_id");

  const logPath = process.env.AEGIS_AUDIT_LOG ?? ".aegis/audit-log.jsonl";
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
    summary: `${icon} ${result.badge} — ${result.score}/100`,
  });
}

/** strategy-status <goal> — show the adapted strategy for a goal, if any (P4). */
async function cmdStrategyStatus(engine, args) {
  const goal = args.join(" ").trim();
  if (!goal) fail("missing goal");

  const storePath = process.env.AEGIS_PATTERN_STORE ?? ".aegis/patterns.jsonl";
  const store = new engine.PatternStore(storePath);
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

/** cost-summary <execution_id> — per-node token summary, labeled measured/estimated. */
async function cmdCostSummary(engine, args) {
  const executionId = args[0];
  if (!executionId) fail("missing execution_id");

  const logPath = process.env.AEGIS_AUDIT_LOG ?? ".aegis/audit-log.jsonl";
  const log = new engine.AuditLog(logPath);
  const snapshot = new engine.ReplayEngine(log).replay(executionId);

  const perNode = [...snapshot.nodeStates.values()].map((s) => ({
    node_id: s.nodeId,
    state: s.state,
    tokens_used: s.tokensUsed,
    // Each node carries its own provenance: real usage from the executor, or a
    // character-count estimate when the executor surfaced no usage metadata.
    token_source: s.tokensEstimated ? "estimated" : "measured",
  }));

  const anyEstimated = perNode.some((n) => n.token_source === "estimated" && n.tokens_used > 0);

  out({
    execution_id: executionId,
    total_tokens: snapshot.totalTokens,
    duration_seconds: snapshot.durationSeconds,
    any_estimated: anyEstimated,
    note: anyEstimated
      ? "some node token counts are character-estimated (no executor usage metadata)"
      : "all node token counts are measured from executor usage",
    per_node: perNode,
  });
}

/** verify-chain — verify the HMAC chain integrity of the audit log (P4). */
async function cmdVerifyChain(engine) {
  const logPath = process.env.AEGIS_AUDIT_LOG ?? ".aegis/audit-log.jsonl";
  const log = new engine.AuditLog(logPath);
  const result = log.verify();
  out(result);
  if (!result.valid) process.exit(1);
}

/** replay <execution_id> — reconstruct the execution snapshot, incl. parallel waves. */
async function cmdReplay(engine, args) {
  const executionId = args[0];
  if (!executionId) fail("missing execution_id");

  const logPath = process.env.AEGIS_AUDIT_LOG ?? ".aegis/audit-log.jsonl";
  const log = new engine.AuditLog(logPath);
  const snapshot = new engine.ReplayEngine(log).replay(executionId);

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
    })),
  });
}

// ─── Dispatch ────────────────────────────────────────────────────────────────

const USAGE = `aegis <command> [args]

Commands:
  schedule <plan.yml>             print deterministic execution waves
  audit-append <event.json>       append one HMAC-chained event to the audit log
  pattern-lookup <keywords>       query the pattern store (--risk L2)
  cost-summary <execution_id>     per-node token summary (measured/estimated)
  quality-score <execution_id>    print badge and quality score (0-100)
  strategy-status <goal>          show the adapted strategy for a goal (P4)
  replay <execution_id>           reconstruct snapshot + parallel waves
  verify-chain                    verify the audit log HMAC chain (P4)`;

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h") {
    console.log(USAGE);
    process.exit(command ? 0 : 1);
  }

  const engine = await loadEngine();
  switch (command) {
    case "schedule": return cmdSchedule(engine, args);
    case "audit-append": return cmdAuditAppend(engine, args);
    case "pattern-lookup": return cmdPatternLookup(engine, args);
    case "cost-summary": return cmdCostSummary(engine, args);
    case "quality-score": return cmdQualityScore(engine, args);
    case "strategy-status": return cmdStrategyStatus(engine, args);
    case "replay": return cmdReplay(engine, args);
    case "verify-chain": return cmdVerifyChain(engine, args);
    default:
      fail(`unknown command "${command}"\n\n${USAGE}`);
  }
}

main().catch((err) => fail(err?.stack ?? err?.message ?? String(err)));
