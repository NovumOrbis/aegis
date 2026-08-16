/**
 * Audit-pipeline wiring tests for the SubAgentBridge.
 *
 * These exercise the full Static → LLM Judge → Consistency sequence that runs
 * after each node completes (P5 — three-layer quality), and verify that a
 * failure at any layer writes AUDIT_FAIL and triggers a remediation decision.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, rmSync, mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  SubAgentBridge,
  type AgentExecutor,
  type AuditJudge,
} from "./subagent-bridge.js";
import { JudgeApiError, type JudgeReport } from "./llm-judge.js";
import { AuditLog } from "./audit-log.js";
import { scoreExecution } from "./quality-scorer.js";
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

// ─── F6: judge unavailability classification ─────────────────────────────────
//
// A 401/403 from the judge call is a deterministic entitlement denial — the
// key cannot use the reviewer model, so the reviewer never saw the output.
// That must remain score-neutral but be recorded as an explicit UNVERIFIED
// state. The decision-optional bridge keeps its no-judge path outside the
// governed producer scope; the post-wave producer owns the required no-key
// event.

function throwingJudge(err: unknown): AuditJudge {
  return (async () => { throw err; }) as AuditJudge;
}

function singleNodePlan(): DAGPlan {
  return {
    goal: "g",
    risk_level: "L2",
    nodes: [
      { id: "n1", name: "R", description: "research", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100 },
    ],
  };
}

describe("audit pipeline — judge unavailability classification (F6)", () => {
  it("HTTP 403 → UNVERIFIED: no AUDIT_FAIL, marker, consistency still runs, node passes", async () => {
    const { events, log } = captureLog();
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: makeExecutor(GOOD_RESEARCH),
      judge: throwingJudge(new JudgeApiError(403, "model access denied")),
      plan: singleNodePlan(),
      auditLog: log,
    });

    const r = await bridge.execute(
      { nodeId: "n1", nodeName: "R", nodeType: "research", description: "research auth" },
      EXEC_ID,
    );

    // The call was attempted but did not conclude a review.
    expect(r.audit.passed).toBe(true);
    expect(r.audit.judge).toBeUndefined();
    expect(r.audit.layersRun).toEqual(["static", "llm_judge", "consistency"]);
    expect(r.audit.remediation).toBeUndefined();

    // No failure recorded; the unverified outcome is marked visibly instead.
    expect(events.some(e => e.event === "AUDIT_FAIL")).toBe(false);
    const unverified = events.find(e => e.event === "AUDIT_UNVERIFIED");
    expect(unverified).toBeDefined();
    expect(unverified!["audit_layer"]).toBe("llm_judge");
    expect(unverified!["verification_state"]).toBe("UNVERIFIED");
    expect(unverified!["reason_code"]).toBe("reviewer_forbidden");
    expect(unverified!["http_status"]).toBe(403);
    expect(String(unverified!["reason"])).toContain("HTTP 403");

    // Consistency layer still ran and passed.
    const consistencyPass = events.find(
      e => e.event === "AUDIT_PASS" && e["audit_layer"] === "consistency",
    );
    expect(consistencyPass).toBeDefined();
  });

  it("HTTP 401 → same UNVERIFIED path as 403", async () => {
    const { events, log } = captureLog();
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: makeExecutor(GOOD_RESEARCH),
      judge: throwingJudge(new JudgeApiError(401, "invalid x-api-key")),
      plan: singleNodePlan(),
      auditLog: log,
    });

    const r = await bridge.execute(
      { nodeId: "n1", nodeName: "R", nodeType: "research", description: "research auth" },
      EXEC_ID,
    );

    expect(r.audit.passed).toBe(true);
    expect(r.audit.judge).toBeUndefined();
    expect(events.some(e => e.event === "AUDIT_FAIL")).toBe(false);
    const unverified = events.find(e => e.event === "AUDIT_UNVERIFIED");
    expect(unverified!["reason_code"]).toBe("reviewer_unauthorized");
    expect(unverified!["http_status"]).toBe(401);
  });

  it("the AUDIT_UNVERIFIED marker distinguishes 403 from the decision-optional no-judge path", async () => {
    // No-key path without a governed decision: no L2 obligation is present.
    const noKey = captureLog();
    const noKeyBridge = new SubAgentBridge(EXEC_ID, {
      executor: makeExecutor(GOOD_RESEARCH),
      plan: singleNodePlan(),
      auditLog: noKey.log,
      // no judge injected; ANTHROPIC_API_KEY absence handled below
    });
    const savedKey = process.env["ANTHROPIC_API_KEY"];
    delete process.env["ANTHROPIC_API_KEY"];
    try {
      await noKeyBridge.execute(
        { nodeId: "n1", nodeName: "R", nodeType: "research", description: "research" },
        EXEC_ID,
      );
    } finally {
      if (savedKey !== undefined) process.env["ANTHROPIC_API_KEY"] = savedKey;
    }
    expect(noKey.events.some(e => e.event === "AUDIT_UNVERIFIED")).toBe(false);

    // 403 path: score-neutral, but WITH the explicit marker.
    const denied = captureLog();
    const deniedBridge = new SubAgentBridge(EXEC_ID, {
      executor: makeExecutor(GOOD_RESEARCH),
      judge: throwingJudge(new JudgeApiError(403, "forbidden")),
      plan: singleNodePlan(),
      auditLog: denied.log,
    });
    await deniedBridge.execute(
      { nodeId: "n1", nodeName: "R", nodeType: "research", description: "research" },
      EXEC_ID,
    );
    expect(denied.events.some(e => e.event === "AUDIT_UNVERIFIED")).toBe(true);
  });

  it("emits a loud stderr operator warning, once per bridge instance across multiple nodes", async () => {
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    try {
      const { log } = captureLog();
      const bridge = new SubAgentBridge(EXEC_ID, {
        executor: makeExecutor(GOOD_RESEARCH),
        judge: throwingJudge(new JudgeApiError(403, "forbidden")),
        auditLog: log,
      });
      await bridge.execute(
        { nodeId: "n1", nodeName: "R", nodeType: "research", description: "research" },
        EXEC_ID,
      );
      await bridge.execute(
        { nodeId: "n2", nodeName: "R2", nodeType: "research", description: "research more" },
        EXEC_ID,
      );
    } finally {
      spy.mockRestore();
    }
    const warnings = writes.filter(w => w.includes("LLM Judge unavailable: HTTP 403"));
    expect(warnings.length).toBe(1);
  });

  it("REGRESSION: a judge parse error stays fail-closed (critical issue → human_required AUDIT_FAIL)", async () => {
    const { events, log } = captureLog();
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: makeExecutor(GOOD_RESEARCH),
      judge: throwingJudge(new Error("LLM Judge returned invalid JSON: not json")),
      plan: singleNodePlan(),
      auditLog: log,
    });

    const r = await bridge.execute(
      { nodeId: "n1", nodeName: "R", nodeType: "research", description: "research" },
      EXEC_ID,
    );

    expect(r.audit.passed).toBe(false);
    expect(r.audit.failedLayer).toBe("llm_judge");
    expect(r.audit.consistency).toBeUndefined(); // short-circuited, unchanged
    expect(r.audit.remediation?.action).toBe("human_required");
    const fail = events.find(e => e.event === "AUDIT_FAIL");
    expect(fail!["audit_layer"]).toBe("llm_judge");
    expect(events.some(e => e.event === "AUDIT_SKIPPED")).toBe(false);
  });

  it("REGRESSION: a judge 5xx stays fail-closed", async () => {
    const { events, log } = captureLog();
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: makeExecutor(GOOD_RESEARCH),
      judge: throwingJudge(new JudgeApiError(500, "internal server error")),
      plan: singleNodePlan(),
      auditLog: log,
    });

    const r = await bridge.execute(
      { nodeId: "n1", nodeName: "R", nodeType: "research", description: "research" },
      EXEC_ID,
    );

    expect(r.audit.passed).toBe(false);
    expect(r.audit.failedLayer).toBe("llm_judge");
    expect(r.audit.remediation?.action).toBe("human_required");
    expect(events.some(e => e.event === "AUDIT_SKIPPED")).toBe(false);
  });

  it("REGRESSION: a timeout/network error stays fail-closed (transient ≠ unavailable)", async () => {
    const { events, log } = captureLog();
    const bridge = new SubAgentBridge(EXEC_ID, {
      executor: makeExecutor(GOOD_RESEARCH),
      judge: throwingJudge(new Error("fetch failed: request timed out")),
      plan: singleNodePlan(),
      auditLog: log,
    });

    const r = await bridge.execute(
      { nodeId: "n1", nodeName: "R", nodeType: "research", description: "research" },
      EXEC_ID,
    );

    expect(r.audit.passed).toBe(false);
    expect(r.audit.failedLayer).toBe("llm_judge");
    expect(events.some(e => e.event === "AUDIT_SKIPPED")).toBe(false);
  });

  it("scoring: a 403-skipped execution scores identically to a no-key-skipped one (AUDIT_SKIPPED is score-neutral)", () => {
    const dir = mkdtempSync(join(tmpdir(), "aegis-f6-score-"));
    const saved = process.env["AEGIS_HMAC_SECRET"];
    process.env["AEGIS_HMAC_SECRET"] = "f6-test";
    try {
      const writeExec = (name: string, withSkipMarker: boolean) => {
        const log = new AuditLog(join(dir, `${name}.jsonl`));
        const ex = `exec_${name}`;
        log.append("PLAN_CREATED", ex, { estimated_tokens: 300 });
        for (const n of ["n1", "n2", "n3"]) {
          log.append("NODE_STARTED", ex, { node_id: n });
          log.append("AUDIT_PASS", ex, { node_id: n, audit_layer: "static" });
          if (withSkipMarker) {
            log.append("AUDIT_SKIPPED", ex, { node_id: n, audit_layer: "llm_judge", http_status: 403 });
          }
          log.append("AUDIT_PASS", ex, { node_id: n, audit_layer: "consistency" });
          log.append("NODE_COMPLETED", ex, { node_id: n, tokens_used: 100 });
        }
        log.append("EXECUTION_COMPLETED", ex, {});
        return scoreExecution(ex, log);
      };

      const noKey = writeExec("nokey", false);
      const denied = writeExec("denied", true);

      expect(denied.score).toBe(noKey.score);
      expect(denied.badge).toBe(noKey.badge);
      expect(denied.auditPassRate).toBe(noKey.auditPassRate);
      expect(denied.remediationCount).toBe(0);
      expect(denied.humanInterventions).toBe(0);
    } finally {
      if (saved !== undefined) process.env["AEGIS_HMAC_SECRET"] = saved;
      else delete process.env["AEGIS_HMAC_SECRET"];
      rmSync(dir, { recursive: true, force: true });
    }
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
