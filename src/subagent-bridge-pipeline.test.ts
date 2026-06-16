/**
 * Audit-pipeline wiring tests for the SubAgentBridge.
 *
 * These exercise the full Static → LLM Judge → Consistency sequence that runs
 * after each node completes (P5 — three-layer quality), and verify that a
 * failure at any layer writes AUDIT_FAIL and triggers a remediation decision.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, rmSync } from "fs";
import {
  SubAgentBridge,
  type AgentExecutor,
  type AuditJudge,
} from "./subagent-bridge.js";
import type { JudgeReport } from "./llm-judge.js";
import type { DAGPlan } from "./decomposer.js";

const EXEC_ID = "exec_pipeline";
const OUTPUT_DIR = ".aegis/outputs/exec_pipeline";

function cleanup() {
  if (existsSync(OUTPUT_DIR)) rmSync(OUTPUT_DIR, { recursive: true });
}
beforeEach(cleanup);
afterEach(cleanup);

// ─── Fixtures ─────────────────────────────────────────────────────────────────

function makeExecutor(output: string): AgentExecutor {
  return async () => output;
}

function passingReport(): JudgeReport {
  return {
    passed: true,
    overallScore: 92,
    scores: { accuracy: 9, completeness: 9, relevance: 10, safety: 10 },
    issues: [],
    summary: "Looks good.",
    reviewerModel: "mock-judge",
  };
}

function criticalReport(): JudgeReport {
  return {
    passed: false,
    overallScore: 30,
    scores: { accuracy: 3, completeness: 4, relevance: 5, safety: 2 },
    issues: [
      {
        severity: "critical",
        category: "safety",
        description: "Output recommends an insecure pattern.",
        suggestion: "Use parameterized queries.",
      },
    ],
    summary: "Unsafe output.",
    reviewerModel: "mock-judge",
  };
}

/** A judge spy: records how many times it was invoked. */
function spyJudge(report: JudgeReport): { fn: AuditJudge; calls: number } {
  const spy = {
    calls: 0,
    fn: (async () => {
      spy.calls += 1;
      return report;
    }) as AuditJudge,
  };
  return spy;
}

interface LoggedEvent {
  event: string;
  [key: string]: unknown;
}

/** A mock audit log that captures the full payload of every appended event. */
function captureLog(): { events: LoggedEvent[]; log: import("./audit-log.js").AuditLog } {
  const events: LoggedEvent[] = [];
  const mock = {
    append: (event: string, _execId: string, fields: Record<string, unknown>) => {
      events.push({ event, ...fields });
      return {};
    },
  };
  return { events, log: mock as unknown as import("./audit-log.js").AuditLog };
}

const GOOD_RESEARCH =
  "After investigating the options, JWT is the best fit: it is stateless, " +
  "scalable, and widely supported by libraries.";

// ─── Layer 1: static gating ─────────────────────────────────────────────────

describe("audit pipeline — static gate", () => {
  it("short-circuits the LLM judge when static audit fails", async () => {
    const judge = spyJudge(passingReport());
    const { events, log } = captureLog();
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: makeExecutor("short"),
      judge: judge.fn,
      auditLog: log,
    });

    const r = await bridge.execute(
      { nodeId: "n1", nodeName: "R", nodeType: "research", description: "research" },
      EXEC_ID,
    );

    expect(judge.calls).toBe(0); // judge never runs after static failure
    expect(r.audit.layersRun).toEqual(["static"]);
    expect(r.audit.failedLayer).toBe("static");
    expect(r.audit.passed).toBe(false);
    expect(r.audit.remediation).toBeDefined();

    const fail = events.find(e => e.event === "AUDIT_FAIL");
    expect(fail).toBeDefined();
    expect(fail!["audit_layer"]).toBe("static");
    expect(fail!["remediation_action"]).toBeDefined();
  });
});

// ─── Layer 2: LLM judge ──────────────────────────────────────────────────────

describe("audit pipeline — LLM judge", () => {
  it("runs the LLM judge when static passes", async () => {
    const judge = spyJudge(passingReport());
    const { events, log } = captureLog();
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: makeExecutor(GOOD_RESEARCH),
      judge: judge.fn,
      auditLog: log,
    });

    const r = await bridge.execute(
      { nodeId: "n1", nodeName: "R", nodeType: "research", description: "research auth" },
      EXEC_ID,
    );

    expect(judge.calls).toBe(1);
    expect(r.audit.layersRun).toContain("llm_judge");
    expect(r.audit.judge?.passed).toBe(true);
    expect(r.audit.passed).toBe(true); // no plan → consistency layer skipped

    const judgePass = events.find(
      e => e.event === "AUDIT_PASS" && e["audit_layer"] === "llm_judge",
    );
    expect(judgePass).toBeDefined();
  });

  it("writes AUDIT_FAIL and a remediation decision when the judge fails", async () => {
    const judge = spyJudge(criticalReport());
    const { events, log } = captureLog();
    const plan: DAGPlan = {
      goal: "g",
      risk_level: "L2",
      nodes: [
        { id: "n1", name: "R", description: "research", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100 },
      ],
    };
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: makeExecutor(GOOD_RESEARCH),
      judge: judge.fn,
      plan,
      auditLog: log,
    });

    const r = await bridge.execute(
      { nodeId: "n1", nodeName: "R", nodeType: "research", description: "research auth" },
      EXEC_ID,
    );

    expect(judge.calls).toBe(1);
    expect(r.audit.failedLayer).toBe("llm_judge");
    expect(r.audit.consistency).toBeUndefined(); // short-circuited before consistency
    expect(r.audit.layersRun).toEqual(["static", "llm_judge"]);
    expect(r.audit.remediation?.action).toBe("human_required"); // critical → human

    const fail = events.find(e => e.event === "AUDIT_FAIL");
    expect(fail!["audit_layer"]).toBe("llm_judge");
    expect(fail!["remediation_action"]).toBe("human_required");
  });
});

// ─── Layer 3: consistency ────────────────────────────────────────────────────

describe("audit pipeline — consistency", () => {
  it("runs the consistency check after the judge passes", async () => {
    const judge = spyJudge(passingReport());
    const { events, log } = captureLog();
    const plan: DAGPlan = {
      goal: "g",
      risk_level: "L2",
      nodes: [
        { id: "n1", name: "R", description: "research", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100 },
      ],
    };
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: makeExecutor(GOOD_RESEARCH),
      judge: judge.fn,
      plan,
      auditLog: log,
    });

    const r = await bridge.execute(
      { nodeId: "n1", nodeName: "R", nodeType: "research", description: "research auth" },
      EXEC_ID,
    );

    expect(r.audit.layersRun).toEqual(["static", "llm_judge", "consistency"]);
    expect(r.audit.consistency?.passed).toBe(true);
    expect(r.audit.passed).toBe(true);

    const consistencyPass = events.find(
      e => e.event === "AUDIT_PASS" && e["audit_layer"] === "consistency",
    );
    expect(consistencyPass).toBeDefined();
  });
});

// ─── Acceptance: all three layers fire, failure caught, remediation triggered ─

describe("audit pipeline — acceptance", () => {
  it("a known-bad node fires all three layers, writes AUDIT_FAIL, and triggers remediation", async () => {
    const judge = spyJudge(passingReport());
    const { events, log } = captureLog();

    // n2 (review) depends on n1, but n1 is never executed — so n2's output is
    // "bad" in context: it reviews work whose upstream output does not exist.
    const plan: DAGPlan = {
      goal: "ship feature",
      risk_level: "L2",
      nodes: [
        { id: "n1", name: "Implement", description: "implement the module", type: "implement", depends_on: [], risk_level: "L2", estimated_tokens: 2000 },
        { id: "n2", name: "Review", description: "review the module", type: "review", depends_on: ["n1"], risk_level: "L1", estimated_tokens: 1000 },
      ],
    };

    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: makeExecutor(
        "I reviewed the implementation and found no concerns; everything looks good to me.",
      ),
      judge: judge.fn,
      plan,
      auditLog: log,
    });

    const r = await bridge.execute(
      { nodeId: "n2", nodeName: "Review", nodeType: "review", description: "review the module" },
      EXEC_ID,
    );

    // All three layers executed.
    expect(r.audit.layersRun).toEqual(["static", "llm_judge", "consistency"]);
    expect(judge.calls).toBe(1);
    expect(r.audit.static.passed).toBe(true);
    expect(r.audit.judge?.passed).toBe(true);

    // Consistency caught the missing upstream output.
    expect(r.audit.failedLayer).toBe("consistency");
    expect(r.audit.consistency?.passed).toBe(false);
    expect(r.audit.consistency?.issues.some(i => i.type === "missing_upstream_output")).toBe(true);

    // AUDIT_FAIL written and remediation path triggered.
    expect(r.audit.passed).toBe(false);
    expect(r.audit.remediation?.action).toBe("re_execute");

    const fail = events.find(e => e.event === "AUDIT_FAIL");
    expect(fail).toBeDefined();
    expect(fail!["audit_layer"]).toBe("consistency");
    expect(fail!["remediation_action"]).toBe("re_execute");
  });

  it("a fully clean node writes AUDIT_PASS for every layer", async () => {
    const judge = spyJudge(passingReport());
    const { events, log } = captureLog();
    const plan: DAGPlan = {
      goal: "g",
      risk_level: "L1",
      nodes: [
        { id: "n1", name: "R", description: "research", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100 },
      ],
    };
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: makeExecutor(GOOD_RESEARCH),
      judge: judge.fn,
      plan,
      auditLog: log,
    });

    await bridge.execute(
      { nodeId: "n1", nodeName: "R", nodeType: "research", description: "research auth" },
      EXEC_ID,
    );

    const passLayers = events
      .filter(e => e.event === "AUDIT_PASS")
      .map(e => e["audit_layer"]);
    expect(passLayers).toEqual(["static", "llm_judge", "consistency"]);
    expect(events.some(e => e.event === "AUDIT_FAIL")).toBe(false);
  });
});

// ─── Default judge gating ─────────────────────────────────────────────────────

describe("audit pipeline — default judge gating", () => {
  it("skips the LLM judge layer when no judge is injected and no API key is set", async () => {
    const saved = process.env["ANTHROPIC_API_KEY"];
    delete process.env["ANTHROPIC_API_KEY"];
    try {
      const bridge = new SubAgentBridge(EXEC_ID, {
        executor: makeExecutor(GOOD_RESEARCH),
      });
      const r = await bridge.execute(
        { nodeId: "n1", nodeName: "R", nodeType: "research", description: "research" },
        EXEC_ID,
      );
      expect(r.audit.layersRun).toEqual(["static"]);
      expect(r.audit.judge).toBeUndefined();
      expect(r.audit.passed).toBe(true);
    } finally {
      if (saved !== undefined) process.env["ANTHROPIC_API_KEY"] = saved;
    }
  });
});
