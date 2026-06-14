/**
 * Aegis E2E Acceptance Tests — v1.0.0 Ship
 *
 * Four end-to-end scenarios that exercise the full system without real API
 * calls or Claude CLI. All external I/O is injected.
 *
 * Scenario 1: 3-agent parallel code review (DAG scheduling + full audit)
 * Scenario 2: L4 approval flow (approval gate + timeout behavior)
 * Scenario 3: 5× same task learning loop (pattern store + strategy adapter)
 * Scenario 4: Fault injection → auto-remediation → human fallback
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, rmSync, readFileSync } from "fs";
import { AuditLog } from "./audit-log.js";
import { Scheduler } from "./scheduler.js";
import { runStaticAudit } from "./static-audit.js";
import { checkConsistency } from "./consistency-checker.js";
import { remediate } from "./remediation.js";
import { checkApprovalGate, isApproved } from "./approval-gate.js";
import { PatternStore } from "./pattern-store.js";
import { StrategyAdapter } from "./strategy-adapter.js";
import { QualityScorer } from "./quality-scorer.js";
import { SubAgentBridge } from "./subagent-bridge.js";
import type { DAGPlan } from "./decomposer.js";

// ─── Shared fixtures ─────────────────────────────────────────────────────────

const AUDIT_PATH  = ".aegis/e2e-audit.jsonl";
const PATTERN_PATH = ".aegis/e2e-patterns.jsonl";
const OUTPUT_DIR   = ".aegis/e2e-outputs";

function cleanup() {
  for (const p of [AUDIT_PATH, PATTERN_PATH]) {
    if (existsSync(p)) rmSync(p);
  }
  if (existsSync(OUTPUT_DIR)) rmSync(OUTPUT_DIR, { recursive: true });
}

beforeEach(cleanup);
afterEach(cleanup);

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeAuditLog() {
  return new AuditLog(AUDIT_PATH);
}

function readEvents(logPath: string) {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map(l => JSON.parse(l) as Record<string, unknown>);
}

// ─── Scenario 1: 3-agent parallel code review ────────────────────────────────
//
// Plan:  n1(review), n2(review), n3(review) all independent → n4(deliver)
// Verify:
//   - Scheduler returns [n1,n2,n3] as first ready batch
//   - Static audit passes for well-formed review outputs
//   - Consistency checker finds no issues
//   - AUDIT_PASS events written for all 3 review nodes
//   - All nodes reach COMPLETED state before n4 becomes ready

describe("Scenario 1 — parallel code review", () => {
  const EXEC_ID = "e2e_s1";

  const plan: DAGPlan = {
    goal: "review PR #42 for security, performance, and style",
    risk_level: "L2",
    nodes: [
      { id: "n1", name: "Security review",  description: "Check for security issues", type: "review",  depends_on: [], risk_level: "L2", estimated_tokens: 1500 },
      { id: "n2", name: "Perf review",      description: "Check for performance bottlenecks", type: "review",  depends_on: [], risk_level: "L1", estimated_tokens: 1500 },
      { id: "n3", name: "Style review",     description: "Check code style and conventions", type: "review",  depends_on: [], risk_level: "L1", estimated_tokens: 800  },
      { id: "n4", name: "Aggregate report", description: "Produce final summary", type: "deliver", depends_on: ["n1","n2","n3"], risk_level: "L2", estimated_tokens: 500  },
    ],
  };

  const REVIEW_OUTPUT = [
    "Security analysis of auth.ts:\n1. JWT secret should come from env, not hardcoded — issue found\n2. No SQL injection risk found\n3. CSRF protection is present\nOverall: 1 issue found.",
    "Performance analysis:\n- getUser() is called 3 times in a hot path — recommend caching it\n- No N+1 queries detected\nOverall: 1 optimization opportunity. No major issues found.",
    "Style review:\n- Missing JSDoc on 2 exported functions — minor issue\n- Line 47 exceeds 100 chars — issue found\nNo critical style violations. 2 minor issues found.",
  ];

  it("scheduler identifies 3-node parallel initial batch", () => {
    const sched = new Scheduler(plan.nodes, { maxConcurrency: 3 });
    const ready = sched.getReadyNodes();
    expect(ready).toHaveLength(3);
    expect(ready).toContain("n1");
    expect(ready).toContain("n2");
    expect(ready).toContain("n3");
    expect(ready).not.toContain("n4"); // blocked by deps
  });

  it("n4 becomes ready only after n1/n2/n3 complete", () => {
    const sched = new Scheduler(plan.nodes, { maxConcurrency: 3 });
    sched.markStarted("n1"); sched.markCompleted("n1");
    sched.markStarted("n2"); sched.markCompleted("n2");
    expect(sched.getReadyNodes()).not.toContain("n4"); // n3 still pending
    sched.markStarted("n3"); sched.markCompleted("n3");
    expect(sched.getReadyNodes()).toContain("n4");
  });

  it("static audit passes on well-formed review outputs", () => {
    for (const output of REVIEW_OUTPUT) {
      const result = runStaticAudit(output, "review");
      expect(result.passed).toBe(true);
    }
  });

  it("consistency checker finds no issues on complete outputs", () => {
    const outputs = ["n1","n2","n3"].map((id, i) => ({
      nodeId: id,
      output: REVIEW_OUTPUT[i] ?? "",
    }));
    const result = checkConsistency(outputs, plan);
    expect(result.passed).toBe(true);
    expect(result.issues).toHaveLength(0);
  });

  it("audit log records AUDIT_PASS for all 3 review nodes", () => {
    const log = makeAuditLog();
    log.append("PLAN_CREATED", EXEC_ID, { goal: plan.goal, risk_level: "L2", node_count: 4, nodes: ["n1","n2","n3","n4"], approved_by: "human" });

    for (const [idx, nodeId] of (["n1","n2","n3"] as const).entries()) {
      const output = REVIEW_OUTPUT[idx] ?? "";
      const audit = runStaticAudit(output, "review");
      log.append("NODE_STARTED", EXEC_ID, { node_id: nodeId, node_name: plan.nodes[idx]!.name, node_type: "review", model: "claude-sonnet-4-6" });
      log.append("NODE_COMPLETED", EXEC_ID, { node_id: nodeId, node_name: plan.nodes[idx]!.name, tokens_used: 1200, duration_seconds: 30, output_preview: output.slice(0, 200) });
      log.append(audit.passed ? "AUDIT_PASS" : "AUDIT_FAIL", EXEC_ID, { node_id: nodeId, checks_passed: audit.checks_passed, checks_failed: audit.checks_failed });
    }

    const events = readEvents(AUDIT_PATH);
    const auditPasses = events.filter(e => e["event"] === "AUDIT_PASS");
    expect(auditPasses).toHaveLength(3);
  });

  it("full pipeline: all nodes reach COMPLETED, deliver becomes ready", () => {
    const sched = new Scheduler(plan.nodes, { maxConcurrency: 3 });
    // Execute parallel batch
    for (const id of ["n1","n2","n3"]) {
      sched.markStarted(id);
      sched.markCompleted(id);
    }
    expect(sched.getStatus().completed).toHaveLength(3);
    expect(sched.getReadyNodes()).toContain("n4");
    sched.markStarted("n4");
    sched.markCompleted("n4");
    expect(sched.isComplete()).toBe(true);
  });
});

// ─── Scenario 2: L4 approval flow ────────────────────────────────────────────
//
// Verify:
//   - L1 auto-approves without calling prompter
//   - L2 auto-approves, writes SCHEDULE_DECISION to log
//   - L3 approves on "approve", timeout → downgrade
//   - L4 approves on "CONFIRM L4", timeout → always pause (not degrade)

describe("Scenario 2 — approval flow", () => {
  const EXEC_ID = "e2e_s2";

  it("L1 auto-approves without prompting user", async () => {
    let prompted = false;
    const prompter = async (_: string) => { prompted = true; return ""; };
    const outcome = await checkApprovalGate("L1", "trivial fix", prompter);
    expect(isApproved(outcome)).toBe(true);
    expect(prompted).toBe(false);
  });

  it("L2 auto-approves and logs to audit log", async () => {
    const log = makeAuditLog();
    const outcome = await checkApprovalGate("L2", "add endpoint", async () => "", {
      auditLog: log,
      executionId: EXEC_ID,
    });
    expect(isApproved(outcome)).toBe(true);
    const events = readEvents(AUDIT_PATH);
    expect(events.some(e => e["event"] === "SCHEDULE_DECISION")).toBe(true);
  });

  it("L3 approves when user types 'approve'", async () => {
    const prompter = async (_: string) => "approve";
    const outcome = await checkApprovalGate("L3", "schema migration", prompter, { timeoutMs: 10_000 });
    expect(isApproved(outcome)).toBe(true);
  });

  it("L3 rejects when user types 'reject'", async () => {
    const prompter = async (_: string) => "reject";
    const outcome = await checkApprovalGate("L3", "schema migration", prompter, { timeoutMs: 10_000 });
    expect(outcome).toBe("rejected");
    expect(isApproved(outcome)).toBe(false);
  });

  it("L3 timeout → downgrade (default strategy)", async () => {
    const prompter = async (_: string) => new Promise<string>(res => setTimeout(() => res(""), 200));
    const outcome = await checkApprovalGate("L3", "schema migration", prompter, {
      timeoutMs: 50,
      onL3Timeout: "downgrade",
    });
    expect(outcome).toBe("timeout_degraded");
    expect(isApproved(outcome)).toBe(true); // degraded = still approved
  });

  it("L4 approves only on 'CONFIRM L4'", async () => {
    const prompter = async (_: string) => "CONFIRM L4";
    const outcome = await checkApprovalGate("L4", "prod deployment", prompter, { timeoutMs: 10_000 });
    expect(isApproved(outcome)).toBe(true);
  });

  it("L4 rejected if user types wrong phrase", async () => {
    const prompter = async (_: string) => "confirm";  // wrong — must be exact
    const outcome = await checkApprovalGate("L4", "prod deployment", prompter, { timeoutMs: 10_000 });
    expect(outcome).toBe("rejected");
  });

  it("L4 timeout → always pause, never degrade", async () => {
    const prompter = async (_: string) => new Promise<string>(res => setTimeout(() => res(""), 200));
    const outcome = await checkApprovalGate("L4", "prod deployment", prompter, {
      timeoutMs: 50,
    });
    expect(outcome).toBe("timeout_paused");
    expect(isApproved(outcome)).toBe(false); // L4 never auto-approves
  });
});

// ─── Scenario 3: 5× same task learning loop ──────────────────────────────────
//
// Run the same task 5 times, recording each success.
// Verify:
//   - Pattern store grows and deduplicates on fingerprint
//   - findSimilar returns the pattern with high similarity after repetition
//   - StrategyAdapter downgrades L3→L2 after 5 consecutive passes
//   - Cost calibration converges: applyCalibration scales estimates upward
//     when actuals are consistently higher

describe("Scenario 3 — learning loop", () => {
  const AUTH_PLAN: DAGPlan = {
    goal: "refactor auth module to use JWT tokens",
    risk_level: "L3",
    nodes: [
      { id: "n1", name: "Research",  description: "r", type: "research",  depends_on: [], risk_level: "L1", estimated_tokens: 1000 },
      { id: "n2", name: "Implement", description: "i", type: "implement", depends_on: ["n1"], risk_level: "L3", estimated_tokens: 3000 },
      { id: "n3", name: "Test",      description: "t", type: "test",      depends_on: ["n2"], risk_level: "L1", estimated_tokens: 800  },
    ],
  };

  it("pattern store grows with each unique fingerprint", () => {
    const store = new PatternStore(PATTERN_PATH);
    for (let i = 0; i < 5; i++) {
      store.recordSuccess(`exec_${i}`, AUTH_PLAN, 85 + i, 4800, 120);
    }
    // All have the same fingerprint — should merge into one success record
    // (success patterns are not merged, each is stored; only failures merge)
    expect(store.getSuccessPatterns().length).toBe(5);
  });

  it("findSimilar returns the auth pattern with high similarity for same goal", () => {
    const store = new PatternStore(PATTERN_PATH);
    store.recordSuccess("exec_1", AUTH_PLAN, 88, 4800, 120);

    const matches = store.findSimilar("refactor auth module JWT tokens", "L3");
    expect(matches.length).toBeGreaterThan(0);
    expect(matches[0]!.similarity).toBeGreaterThan(0.5);
  });

  it("strategy adapter downgrades L3→L2 after 5 consecutive passes", () => {
    const store = new PatternStore(PATTERN_PATH);
    const adapter = new StrategyAdapter(store);
    const fp = "fp_auth_L3";

    for (let i = 0; i < 5; i++) {
      adapter.updateApprovalThreshold(fp, "L3", true, 5);
    }
    expect(adapter.getAdaptedRiskLevel(fp, "L3")).toBe("L2");
  });

  it("approval threshold resets after a failure in the learning loop", () => {
    const store = new PatternStore(PATTERN_PATH);
    const adapter = new StrategyAdapter(store);
    const fp = "fp_auth_reset";

    for (let i = 0; i < 3; i++) adapter.updateApprovalThreshold(fp, "L3", true, 5);
    adapter.updateApprovalThreshold(fp, "L3", false, 5); // failure
    for (let i = 0; i < 4; i++) adapter.updateApprovalThreshold(fp, "L3", true, 5);
    // Only 4 passes after reset — not enough to downgrade
    expect(adapter.getAdaptedRiskLevel(fp, "L3")).toBe("L3");

    adapter.updateApprovalThreshold(fp, "L3", true, 5); // 5th pass
    expect(adapter.getAdaptedRiskLevel(fp, "L3")).toBe("L2");
  });

  it("cost calibration scales implement estimates upward after consistently high actuals", () => {
    const store = new PatternStore(PATTERN_PATH);
    const adapter = new StrategyAdapter(store);

    for (let i = 0; i < 5; i++) {
      adapter.calibrateCost("implement", 3000, 4500); // always 50% over estimate
    }
    const adjusted = adapter.applyCalibration("implement", 3000);
    expect(adjusted).toBeGreaterThan(3000); // calibration pushed estimate up
  });

  it("failure patterns are merged on duplicate fingerprint", () => {
    const store = new PatternStore(PATTERN_PATH);
    for (let i = 0; i < 3; i++) {
      store.recordFailure(`exec_f${i}`, "refactor auth module JWT", "L3", "timeout", "Agent stalled", "Break into smaller tasks", ["implement"]);
    }
    expect(store.getFailurePatterns()).toHaveLength(1);
    expect(store.getFailurePatterns()[0]!.occurrences).toBe(3);
  });

  it("quality scorer tracks agent profiles across multiple runs", () => {
    const log = makeAuditLog();
    const scorer = new QualityScorer(log);
    const EXEC_ID = "exec_quality_loop";

    log.append("PLAN_CREATED", EXEC_ID, { goal: "auth refactor", risk_level: "L3", node_count: 3, nodes: ["n1","n2","n3"], approved_by: "human" });
    log.append("NODE_STARTED", EXEC_ID, { node_id: "n1", node_name: "Research", node_type: "research", model: "claude-sonnet-4-6" });
    log.append("NODE_COMPLETED", EXEC_ID, { node_id: "n1", node_name: "Research", tokens_used: 900, duration_seconds: 20, output_preview: "JWT overview..." });
    log.append("AUDIT_PASS", EXEC_ID, { node_id: "n1", checks_passed: ["non_empty","min_length","no_errors"], checks_failed: [] });
    log.append("NODE_STARTED", EXEC_ID, { node_id: "n2", node_name: "Implement", node_type: "implement", model: "claude-sonnet-4-6" });
    log.append("NODE_COMPLETED", EXEC_ID, { node_id: "n2", node_name: "Implement", tokens_used: 3100, duration_seconds: 80, output_preview: "Modified auth.ts..." });
    log.append("AUDIT_PASS", EXEC_ID, { node_id: "n2", checks_passed: ["non_empty","min_length","no_errors","mentions_file"], checks_failed: [] });
    log.append("NODE_STARTED", EXEC_ID, { node_id: "n3", node_name: "Test", node_type: "test", model: "claude-sonnet-4-6" });
    log.append("NODE_COMPLETED", EXEC_ID, { node_id: "n3", node_name: "Test", tokens_used: 820, duration_seconds: 25, output_preview: "All tests pass..." });
    log.append("AUDIT_PASS", EXEC_ID, { node_id: "n3", checks_passed: ["non_empty","min_length","no_errors","has_result"], checks_failed: [] });
    log.append("EXECUTION_COMPLETED", EXEC_ID, { total_tokens: 4820, duration_seconds: 125, quality_score: 88 });

    const profile = scorer.getAgentProfile("claude-sonnet-4-6");
    expect(profile.totalExecutions).toBeGreaterThan(0);
  });
});

// ─── Scenario 4: fault injection → auto-remediation → human fallback ─────────
//
// Verify the three remediation paths:
//   Path A: minor static failure only → auto_fix
//   Path B: missing upstream output (consistency) → re_execute
//   Path C: critical LLM judge issue → human_required

describe("Scenario 4 — fault injection and remediation", () => {
  // ── Path A: minor static failure → auto_fix ──────────────────────────────

  it("Path A: empty output fails static audit", () => {
    const result = runStaticAudit("", "review");
    expect(result.passed).toBe(false);
    expect(result.checks_failed).toContain("non_empty");
  });

  it("Path A: error-string output fails static audit on no_errors check", () => {
    const result = runStaticAudit("Error: cannot read file\nTraceback (most recent call last): ...", "implement");
    expect(result.passed).toBe(false);
    expect(result.checks_failed).toContain("no_errors");
  });

  it("Path A: minor-only issues → auto_fix remediation", () => {
    const decision = remediate(
      "n1", "review",
      "ok output but short", // short but above 50 chars threshold
      [{ severity: "minor", category: "completeness", description: "brief", suggestion: "expand" }],
      ["has_findings"], // static failure — auto-fixable category
      []
    );
    expect(decision.action).toBe("auto_fix");
  });

  it("Path A: auto_fix produces a non-empty fixedOutput", () => {
    const decision = remediate(
      "n1", "review",
      "x".repeat(100),
      [],
      ["has_findings"],
      []
    );
    expect(decision.action).toBe("auto_fix");
    expect(decision.fixedOutput).toBeDefined();
    expect((decision.fixedOutput ?? "").length).toBeGreaterThan(0);
  });

  // ── Path B: missing upstream output → re_execute ──────────────────────────

  it("Path B: consistency checker detects missing upstream", () => {
    const plan: DAGPlan = {
      goal: "test fault injection",
      risk_level: "L2",
      nodes: [
        { id: "n1", name: "Research", description: "r", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 1000 },
        { id: "n2", name: "Implement", description: "i", type: "implement", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 2000 },
      ],
    };
    // n2 ran but n1's output is missing
    const outputs = [{ nodeId: "n2", output: "I implemented the feature based on research." }];
    const result = checkConsistency(outputs, plan);
    expect(result.passed).toBe(false);
    expect(result.issues.some(i => i.type === "missing_upstream_output")).toBe(true);
  });

  it("Path B: missing upstream → re_execute remediation decision", () => {
    const decision = remediate(
      "n2", "implement",
      "Some output",
      [],
      [],
      [{ type: "missing_upstream_output", nodeIds: ["n2", "n1"], description: "n1 output missing" }]
    );
    expect(decision.action).toBe("re_execute");
  });

  // ── Path C: critical LLM Judge issue → human_required ────────────────────

  it("Path C: critical judge issue → human_required remediation", () => {
    const decision = remediate(
      "n2", "implement",
      "some output",
      [{ severity: "critical", category: "safety", description: "output contains unsafe code", suggestion: "remove" }],
      [],
      []
    );
    expect(decision.action).toBe("human_required");
    expect(decision.humanPrompt).toBeDefined();
  });

  it("Path C: human_required decision includes a prompt message for the user", () => {
    const decision = remediate(
      "n2", "implement",
      "output",
      [{ severity: "critical", category: "accuracy", description: "contradicts requirements", suggestion: "rewrite" }],
      [],
      []
    );
    expect(decision.action).toBe("human_required");
    expect(typeof decision.humanPrompt).toBe("string");
    expect(decision.humanPrompt!.length).toBeGreaterThan(10);
  });

  // ── Audit log captures all fault events ──────────────────────────────────

  it("audit log records AUDIT_FAIL on static failure", () => {
    const log = makeAuditLog();
    const EXEC_ID = "e2e_s4_fault";

    log.append("PLAN_CREATED", EXEC_ID, { goal: "test", risk_level: "L2", node_count: 1, nodes: ["n1"], approved_by: "human" });
    log.append("NODE_STARTED", EXEC_ID, { node_id: "n1", node_name: "Research", node_type: "research", model: "claude-sonnet-4-6" });

    const badOutput = "";
    const audit = runStaticAudit(badOutput, "research");
    log.append("NODE_COMPLETED", EXEC_ID, { node_id: "n1", node_name: "Research", tokens_used: 0, duration_seconds: 5, output_preview: "" });
    log.append("AUDIT_FAIL", EXEC_ID, { node_id: "n1", checks_passed: audit.checks_passed, checks_failed: audit.checks_failed, reason: audit.reason });

    const events = readEvents(AUDIT_PATH);
    const fail = events.find(e => e["event"] === "AUDIT_FAIL");
    expect(fail).toBeDefined();
    expect((fail!["checks_failed"] as string[]).length).toBeGreaterThan(0);
  });

  it("SubAgentBridge writes NODE_FAILED on executor error", async () => {
    const log = makeAuditLog();
    const EXEC_ID = "e2e_s4_bridge";
    const bridge = new SubAgentBridge(EXEC_ID, {
      outputDir: OUTPUT_DIR,
      auditLog: log,
      executor: async () => { throw new Error("simulated agent crash"); },
    });

    // Bridge re-throws after writing NODE_FAILED — catch and verify the log
    await expect(bridge.execute({
      nodeId: "n1",
      nodeName: "Research",
      nodeType: "research",
      description: "do some research",
    }, EXEC_ID)).rejects.toThrow("simulated agent crash");

    const events = readEvents(AUDIT_PATH);
    expect(events.some(e => e["event"] === "NODE_FAILED")).toBe(true);
  });
});
