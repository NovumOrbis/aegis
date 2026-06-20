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
    const [decomposer, scheduler, auditLog, patternStore, replay, qualityScorer, strategyAdapter, policyGate, modelSelection, checkpointStore, subagentBridge, omnigentExecutor] = await Promise.all([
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
    ]);
    return {
      ...decomposer, ...scheduler, ...auditLog, ...patternStore, ...replay,
      ...qualityScorer, ...strategyAdapter, ...policyGate, ...modelSelection,
      ...checkpointStore, ...subagentBridge, ...omnigentExecutor,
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

  // §13.4/13.5: a SplitPattern carries a reusable intra-node parallel-split
  // partition, surfaced alongside (not instead of) the whole-DAG reuse above.
  const splitMatch = store.findSplitPattern(engine.extractKeywords(keywords));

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

/** policy-eval <plan.yml> [--exec <id>] — run PolicyGate, print decision + per-node table (v3.0.0). */
async function cmdPolicyEval(engine, args) {
  const planPath = args[0];
  if (!planPath || !existsSync(planPath)) fail(`plan file not found: ${planPath ?? "(none)"}`);

  const plan = engine.loadPlanFromYaml(planPath);
  const validation = engine.validateDAG(plan);
  if (!validation.valid) {
    fail(`invalid DAG:\n  - ${validation.errors.join("\n  - ")}`);
  }

  const patternStorePath = process.env.AEGIS_PATTERN_STORE ?? ".aegis/patterns.jsonl";
  const patternStore = new engine.PatternStore(patternStorePath);
  const policyPath = process.env.AEGIS_POLICY_CONFIG ?? ".aegis/policy.json";

  const decision = engine.evaluatePolicy(plan, patternStore, policyPath);

  const execIdx = args.indexOf("--exec");
  if (execIdx >= 0 && args[execIdx + 1]) decision.executionId = args[execIdx + 1];

  const logPath = process.env.AEGIS_AUDIT_LOG ?? ".aegis/audit-log.jsonl";
  const log = new engine.AuditLog(logPath);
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
async function cmdPolicySign(engine, args) {
  const policyPath = args[0] ?? process.env.AEGIS_POLICY_CONFIG ?? ".aegis/policy.json";
  if (!existsSync(policyPath)) fail(`policy file not found: ${policyPath}`);

  const sigPath = engine.signPolicyFile(policyPath);
  out({ policy_path: policyPath, signature_path: sigPath });
}

/** dashboard --exec <id> [--port <n>] — launch the real-time dashboard server (v3.1.0). */
async function cmdDashboard(_engine, args) {
  // Delegate entirely to aegis-dashboard.js — pass all args through.
  const { default: childProcess } = await import("child_process");
  const { fileURLToPath: fu } = await import("url");
  const { dirname: dn, join: pj } = await import("path");
  const __dir = dn(fu(import.meta.url));
  const server = pj(__dir, "aegis-dashboard.js");

  // Spawn with inherited stdio so the parent terminal sees all output.
  const child = childProcess.spawn(process.execPath, [server, ...args], {
    stdio: "inherit",
  });
  child.on("exit", (code) => process.exit(code ?? 0));
  child.on("error", (err) => fail(`dashboard: ${err.message}`));
  // Keep the parent alive; the child manages its own lifecycle.
  await new Promise(() => {});
}

/**
 * await-approval <execution_id> — block until a Go/Abort decision is made.
 *
 * Resolves via whichever fires first:
 *   (A) stdin: user types "go" or "abort" and presses Enter
 *   (B) file:  .aegis/approvals/<exec>.json appears (written by the dashboard)
 *
 * On resolve: writes the approval file (O_EXCL, first-writer-wins), prints
 * { decision, source } as JSON, exits 0.
 */
async function cmdAwaitApproval(_engine, args) {
  const executionId = args[0];
  if (!executionId) fail("missing execution_id");

  const { mkdirSync, writeFileSync, readFileSync, existsSync, watch: fsWatch, watchFile } = await import("fs");
  const { join } = await import("path");

  const approvalsDir = process.env.AEGIS_APPROVALS_DIR ?? ".aegis/approvals";
  mkdirSync(approvalsDir, { recursive: true });
  const approvalFile = join(approvalsDir, `${executionId}.json`);

  let resolved = false;

  function writeAndExit(decision, source) {
    if (resolved) return;
    resolved = true;
    const record = { decision, source, decidedAt: new Date().toISOString() };
    try {
      writeFileSync(approvalFile, JSON.stringify(record), { flag: "wx" }); // O_EXCL
    } catch (err) {
      if (err.code === "EEXIST") {
        // Someone else won the race; read and report their decision.
        try {
          const existing = JSON.parse(readFileSync(approvalFile, "utf8"));
          out(existing);
          process.exit(0);
        } catch { /* fall through */ }
      }
      // For any other error, still exit with the record we have.
    }
    out(record);
    process.exit(0);
  }

  // (A) Poll/watch the approval file
  function checkFile() {
    if (resolved) return;
    if (existsSync(approvalFile)) {
      try {
        const record = JSON.parse(readFileSync(approvalFile, "utf8"));
        if (record.decision === "go" || record.decision === "abort") {
          if (resolved) return;
          resolved = true;
          out(record);
          process.exit(0);
        }
      } catch { /* ignore parse errors */ }
    }
  }

  checkFile(); // Check immediately in case file already exists
  if (resolved) return;

  let fileWatcher = null;
  try {
    fileWatcher = fsWatch(approvalsDir, (eventType, filename) => {
      if (filename === `${executionId}.json`) checkFile();
    });
  } catch {
    // Fallback: poll every 200ms
    watchFile(approvalFile, { interval: 200 }, checkFile);
  }

  // (B) Read stdin for "go" / "abort"
  if (process.stdin.isTTY || process.env.AEGIS_AWAIT_STDIN !== "0") {
    process.stderr.write(`⏳ Waiting for approval (exec: ${executionId})\n`);
    process.stderr.write(`   Type "go" to proceed or "abort" to cancel, then press Enter.\n`);
    process.stderr.write(`   (Or click Go/Abort in the dashboard if it's open.)\n`);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      const line = chunk.trim().toLowerCase();
      if (line === "go" || line === "abort") {
        if (fileWatcher) try { fileWatcher.close(); } catch { /* ignore */ }
        writeAndExit(line, "terminal");
      }
    });
  }

  // Keep process alive until resolved
  await new Promise(() => {});
}

/**
 * resume <execution_id> [--budget N] — list or continue checkpointed nodes (§14).
 *
 * Without --budget, lists every checkpoint for the execution (node, strategy,
 * completed/pending rounds, tokens used, reason, age, staleness). With
 * --budget N, resumes each checkpointed node with N additional tokens of
 * budget via SubAgentBridge.resumeFromCheckpoint, which itself appends the
 * CHECKPOINT_RESUMED audit event and deletes the checkpoint on completion.
 */
async function cmdResume(engine, args) {
  const executionId = args[0];
  if (!executionId) fail("missing execution_id");

  let budget;
  const budgetIdx = args.indexOf("--budget");
  if (budgetIdx >= 0) {
    budget = Number(args[budgetIdx + 1]);
    if (!Number.isFinite(budget) || budget <= 0) fail("--budget must be a positive number");
  }

  const checkpointDir = process.env.AEGIS_CHECKPOINT_DIR ?? ".aegis/checkpoints";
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

  const logPath = process.env.AEGIS_AUDIT_LOG ?? ".aegis/audit-log.jsonl";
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
  verify-chain                    verify the audit log HMAC chain (P4)
  policy-eval <plan.yml>          run PolicyGate, print decision + per-node table (v3.0.0)
  policy-sign [policy.json]       write policy.json.sig so PolicyGate trusts the file
  dashboard --exec <id>           launch real-time execution dashboard (v3.1.0)
  await-approval <exec_id>        block until Go/Abort decision (terminal or dashboard)
  resume <exec_id> [--budget N]   list, or continue, checkpointed nodes (§14)`;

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
    case "policy-eval": return cmdPolicyEval(engine, args);
    case "policy-sign": return cmdPolicySign(engine, args);
    case "dashboard": return cmdDashboard(engine, args);
    case "await-approval": return cmdAwaitApproval(engine, args);
    case "resume": return cmdResume(engine, args);
    default:
      fail(`unknown command "${command}"\n\n${USAGE}`);
  }
}

main().catch((err) => fail(err?.stack ?? err?.message ?? String(err)));
