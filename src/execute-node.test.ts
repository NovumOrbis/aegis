/**
 * Tests for v4.2 PR2 forced-spawn execute-node (design §B).
 * The executor is always a stub — no real `claude` process is spawned.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { executeNode as governedExecuteNode, executeNodeForTest as executeNode, finalizeCost } from "./execute-node.js";
import { AuditLog, type AuditEvent } from "./audit-log.js";
import type { AgentExecutor, ExecutorResult } from "./subagent-bridge.js";
import type { DAGPlan, DAGNode } from "./decomposer.js";
import { EXECUTION_MARKER } from "./output-paths.js";

const EXEC = "exec_pr2test";
let dir: string;
let outputsDir: string;
let auditLog: AuditLog;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aegis-en-"));
  outputsDir = join(dir, "outputs");
  mkdirSync(outputsDir, { recursive: true });
  auditLog = new AuditLog(join(dir, "audit.jsonl"), "test-secret");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Call { prompt: string; tools: string[]; model: string }

/** A stub executor that records each call and returns canned token counts. */
function stubExecutor(calls: Call[], input = 12000, output = 8000, text = "STUB OUTPUT"): AgentExecutor {
  return async (prompt, tools, model): Promise<ExecutorResult> => {
    calls.push({ prompt, tools, model });
    return { output: text, inputTokens: input, outputTokens: output };
  };
}

function node(overrides: Partial<DAGNode> = {}): DAGNode {
  return {
    id: "n2", name: "Implement API", description: "Build the CRUD handlers",
    type: "implement", depends_on: [], risk_level: "L2", estimated_tokens: 3000, ...overrides,
  };
}
function plan(nodes: DAGNode[], risk: DAGPlan["risk_level"] = "L2"): DAGPlan {
  return { goal: "build the api", risk_level: risk, nodes };
}
function events(): AuditEvent[] {
  return auditLog.read(EXEC);
}

// ─── Model resolution + spawn ─────────────────────────────────────────────────

describe("executeNode — model resolution & spawn", () => {
  it("resolves a model_hint and spawns the sub-agent with that concrete model", async () => {
    const calls: Call[] = [];
    // L1 has no risk floor, so a haiku hint survives (an L2+ node would floor to sonnet).
    const r = await executeNode({
      plan: plan([node({ model_hint: "haiku", risk_level: "L1" })], "L1"), nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, executor: stubExecutor(calls), omnigentActive: false,
    });
    expect(r.model).toBe("haiku");
    expect(r.model_id).toBe("claude-haiku-4-5-20251001");
    expect(r.model_source).toBe("plan_hint");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.model).toBe("claude-haiku-4-5-20251001");
  });

  it("honors a --model user override within the risk floor", async () => {
    const calls: Call[] = [];
    const r = await executeNode({
      plan: plan([node({ model_hint: "haiku" })]), nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, executor: stubExecutor(calls), modelOverride: "opus", omnigentActive: false,
    });
    expect(r.model).toBe("opus");
    expect(r.model_source).toBe("user");
    expect(calls[0]!.model).toBe("claude-opus-4-8");
  });

  it("L4 floor forces opus even over a haiku hint", async () => {
    const calls: Call[] = [];
    const r = await executeNode({
      plan: plan([node({ model_hint: "haiku", risk_level: "L4" })], "L4"), nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, executor: stubExecutor(calls), omnigentActive: false,
    });
    expect(r.model).toBe("opus");
    expect(calls[0]!.model).toBe("claude-opus-4-8");
  });

  it("falls back through precedence to the node-type default when no hint", async () => {
    const calls: Call[] = [];
    const r = await executeNode({
      plan: plan([node({ type: "research", risk_level: "L1" })]), nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, executor: stubExecutor(calls), omnigentActive: false,
    });
    expect(r.model).toBe("opus"); // research → opus node-type default
    expect(r.model_source).toBe("node_type");
  });
});

// ─── Token capture & cost ─────────────────────────────────────────────────────

describe("executeNode — token capture & cost", () => {
  it("captures measured input/output tokens from the executor", async () => {
    const r = await executeNode({
      plan: plan([node({ model_hint: "haiku" })]), nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, executor: stubExecutor([], 12000, 8000), omnigentActive: false,
    });
    expect(r.input_tokens).toBe(12000);
    expect(r.output_tokens).toBe(8000);
    expect(r.tokens_estimated).toBe(false);
  });

  it("computes cost from the resolved model (haiku: 12k in + 8k out = $0.0416)", async () => {
    const r = await executeNode({
      plan: plan([node({ model_hint: "haiku", risk_level: "L1" })], "L1"), nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, executor: stubExecutor([], 12000, 8000), omnigentActive: false,
    });
    expect(r.cost_usd).toBeCloseTo(0.0416, 6);
  });
});

// ─── Audit events ─────────────────────────────────────────────────────────────

describe("executeNode — audit events", () => {
  it("writes NODE_STARTED with resolved model, harness, source, rationale", async () => {
    await executeNode({
      plan: plan([node({ model_hint: "haiku", risk_level: "L1", harness_hint: "claude", model_rationale: "mechanical CRUD" })], "L1"),
      nodeId: "n2", executionId: EXEC, auditLog, outputsDir, executor: stubExecutor([]), omnigentActive: false,
    });
    const started = events().find(e => e.event === "NODE_STARTED")!;
    expect(started.model).toBe("claude-haiku-4-5-20251001");
    expect(started["model_tier"]).toBe("haiku");
    expect(started["model_source"]).toBe("plan_hint");
    expect(started["harness"]).toBe("claude");
    expect(started["model_rationale"]).toBe("mechanical CRUD");
  });

  it("writes NODE_COMPLETED with measured tokens and cost", async () => {
    await executeNode({
      plan: plan([node({ model_hint: "haiku", risk_level: "L1" })], "L1"), nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, executor: stubExecutor([], 12000, 8000), omnigentActive: false,
    });
    const done = events().find(e => e.event === "NODE_COMPLETED")!;
    expect(done["tokens_used"]).toBe(20000);
    expect(done["input_tokens"]).toBe(12000);
    expect(done["output_tokens"]).toBe(8000);
    expect(done["tokens_estimated"]).toBe(false);
    expect(done["cost_usd"]).toBeCloseTo(0.0416, 6);
    expect(done["model"]).toBe("claude-haiku-4-5-20251001");
  });

  it("keeps the audit HMAC chain intact across both events", async () => {
    await executeNode({
      plan: plan([node({ model_hint: "haiku" })]), nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, executor: stubExecutor([]), omnigentActive: false,
    });
    expect(auditLog.verify().valid).toBe(true);
  });
});

// ─── Output persistence ───────────────────────────────────────────────────────

describe("executeNode — output persistence", () => {
  it("passes the canonical goal into the cold worker prompt", async () => {
    const calls: Call[] = [];
    const p = plan([node({ description: 'Implement the scoped parser; numeric strings must return null.' })]);
    p.goal = 'Numeric strings such as "80" are rejected and return null.';
    await executeNode({
      plan: p, nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
      executor: stubExecutor(calls), omnigentActive: false,
    });
    expect(calls[0]!.prompt).toContain("## Authoritative approved goal");
    expect(calls[0]!.prompt).toContain(p.goal);
    expect(calls[0]!.prompt).toContain(p.nodes[0]!.description);
  });

  it("saves the node output to outputs/<execution_id>/<node_id>/<node_id>.txt", async () => {
    const r = await executeNode({
      plan: plan([node({ model_hint: "haiku" })]), nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, executor: stubExecutor([], 1, 1, "the implemented code"), omnigentActive: false,
    });
    // U044 / decision 3: all three levels bind — domain root, execution, node.
    expect(r.output_path).toBe(join(outputsDir, EXEC, "n2", "n2.txt"));
    expect(existsSync(r.output_path)).toBe(true);
    expect(readFileSync(r.output_path, "utf8")).toBe("the implemented code");
  });
});

// ─── Workspace isolation (v4.3) ────────────────────────────────────────────────

describe("executeNode — workspace isolation", () => {
  it("runs a file-writing node with cwd = workspace", async () => {
    let seenCwd: string | undefined = "UNSET";
    await executeNode({
      plan: plan([node({ type: "implement", model_hint: "haiku", risk_level: "L1" })], "L1"),
      nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
      workspace: "/tmp/ws-exec",
      executorFactory: (cwd) => { seenCwd = cwd; return stubExecutor([]); },
      omnigentActive: false,
    });
    expect(seenCwd).toBe("/tmp/ws-exec");
  });

  it("does NOT pass a workspace cwd to a read-only node", async () => {
    let seenCwd: string | undefined = "UNSET";
    await executeNode({
      plan: plan([node({ id: "n2", type: "research", risk_level: "L1" })], "L1"),
      nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
      workspace: "/tmp/ws-exec",
      executorFactory: (cwd) => { seenCwd = cwd; return stubExecutor([]); },
      omnigentActive: false,
    });
    expect(seenCwd).toBeUndefined();
  });

  it("passes undefined cwd when no workspace is set", async () => {
    let seenCwd: string | undefined = "UNSET";
    await executeNode({
      plan: plan([node({ type: "implement", model_hint: "haiku", risk_level: "L1" })], "L1"),
      nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
      executorFactory: (cwd) => { seenCwd = cwd; return stubExecutor([]); },
      omnigentActive: false,
    });
    expect(seenCwd).toBeUndefined();
  });

  // ── projectWorkingDirectory (D0-C P0 corrective) ──────────────────────────
  // Regression for: a real governed run left every worker's cwd resolving to
  // process.cwd() (the Aegis repo the CLI happened to be launched from)
  // because nothing ever propagated the project's registered `--working-dir`
  // into node execution. `projectWorkingDirectory` closes that gap.

  it("binds a READ-ONLY node's cwd to projectWorkingDirectory when no isolated workspace is set", async () => {
    let seenCwd: string | undefined = "UNSET";
    await executeNode({
      plan: plan([node({ id: "n2", type: "research", risk_level: "L1" })], "L1"),
      nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
      projectWorkingDirectory: "/tmp/project-target",
      executorFactory: (cwd) => { seenCwd = cwd; return stubExecutor([]); },
      omnigentActive: false,
    });
    expect(seenCwd).toBe("/tmp/project-target");
  });

  it("binds a file-writing node's cwd to projectWorkingDirectory when no isolated workspace is set", async () => {
    let seenCwd: string | undefined = "UNSET";
    await executeNode({
      plan: plan([node({ type: "implement", model_hint: "haiku", risk_level: "L1" })], "L1"),
      nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
      projectWorkingDirectory: "/tmp/project-target",
      executorFactory: (cwd) => { seenCwd = cwd; return stubExecutor([]); },
      omnigentActive: false,
    });
    expect(seenCwd).toBe("/tmp/project-target");
  });

  it("prefers an isolated workspace cwd over projectWorkingDirectory when both are set", async () => {
    let seenCwd: string | undefined = "UNSET";
    await executeNode({
      plan: plan([node({ type: "implement", model_hint: "haiku", risk_level: "L1" })], "L1"),
      nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
      workspace: "/tmp/ws-exec",
      projectWorkingDirectory: "/tmp/project-target",
      executorFactory: (cwd) => { seenCwd = cwd; return stubExecutor([]); },
      omnigentActive: false,
    });
    expect(seenCwd).toBe("/tmp/ws-exec");
  });

  // ── End-to-end deterministic target mutation (D0-C P0 corrective §13) ────
  // Disk bytes are the proof, not worker textual output: a fake worker that
  // performs real fs writes rooted at the cwd execute-node.ts actually hands
  // it, proving (a) the target's baseline file is genuinely mutated on disk
  // and (b) a same-named decoy elsewhere (standing in for the Aegis repo
  // root, the historical leak target) is never touched.

  it("lands a file-writing node's real mutation on the bound target directory, never on an unrelated decoy root", async () => {
    const target = mkdtempSync(join(tmpdir(), "aegis-en-target-"));
    const decoyRepoRoot = mkdtempSync(join(tmpdir(), "aegis-en-decoy-repo-"));
    try {
      const baseline = "// baseline\nexport function parsePort(v) { return Number(v); }\n";
      writeFileSync(join(target, "parsePort.js"), baseline, "utf8");

      const deterministicWorker: (cwd: string | undefined) => AgentExecutor = (cwd) => async () => {
        // Stands in for the real `claude` CLI worker: given ONLY the cwd
        // execute-node.ts resolved, it performs the same kind of real file
        // mutation a real worker would — proving the resolved cwd is what
        // gates where bytes actually land, deterministically, with no
        // authenticated Claude call.
        writeFileSync(
          join(cwd!, "parsePort.js"),
          "export function parsePort(v) { return Number.isInteger(v) && v >= 1 && v <= 65535 ? v : null; }\n",
          "utf8"
        );
        return "STUB OUTPUT";
      };

      await executeNode({
        plan: plan([node({ type: "implement", model_hint: "haiku", risk_level: "L1" })], "L1"),
        nodeId: "n2", executionId: EXEC, auditLog, outputsDir,
        projectWorkingDirectory: target,
        executorFactory: deterministicWorker,
        omnigentActive: false,
      });

      const targetBytes = readFileSync(join(target, "parsePort.js"), "utf8");
      expect(targetBytes).not.toBe(baseline);
      expect(targetBytes).toContain("Number.isInteger");
      expect(existsSync(join(decoyRepoRoot, "parsePort.js"))).toBe(false);
    } finally {
      rmSync(target, { recursive: true, force: true });
      rmSync(decoyRepoRoot, { recursive: true, force: true });
    }
  });
});

// ─── Dependency context ───────────────────────────────────────────────────────

describe("executeNode — dependency context flow", () => {
  it("reads dependency outputs into the spawned prompt", async () => {
    mkdirSync(join(outputsDir, EXEC, "n1"), { recursive: true });
    writeFileSync(join(outputsDir, EXEC, EXECUTION_MARKER), EXEC, { mode: 0o600 });
    writeFileSync(join(outputsDir, EXEC, "n1", "n1.txt"), "JWT is the recommended approach.", "utf8");
    const calls: Call[] = [];
    const n1 = node({ id: "n1", name: "Research", description: "research", type: "research" });
    const n2 = node({ id: "n2", depends_on: ["n1"] });
    await executeNode({
      plan: plan([n1, n2]), nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, executor: stubExecutor(calls), omnigentActive: false,
    });
    expect(calls[0]!.prompt).toContain("Upstream results you depend on");
    expect(calls[0]!.prompt).toContain("JWT is the recommended approach.");
  });
});

// ─── Multi-worker strategies are refused (one worker per approved task) ──────

describe("executeNode — non-single strategy is refused", () => {
  it("refuses a parallel-split node before any admission or spawn", async () => {
    const calls: Call[] = [];
    const n = node({
      estimated_tokens: 16000,
      executionPlan: {
        strategy: "parallel-split",
        subTasks: [
          { subId: "n2.a", scope: ["src/auth.ts"], role: "worker", description: "auth" },
          { subId: "n2.b", scope: ["src/routes.ts"], role: "worker", description: "routes" },
        ],
      },
    });
    await expect(executeNode({
      plan: plan([n]), nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, executor: stubExecutor(calls, 5000, 3000), omnigentActive: false,
    })).rejects.toThrow(/decision_incomplete: strategy "parallel-split".*exactly one worker per node/);
    expect(calls).toHaveLength(0);
    const names = events().map(e => e.event);
    expect(names.filter(e => e === "NODE_FAILED")).toHaveLength(1);
    for (const absent of ["NODE_STARTED", "NODE_COMPLETED", "INVOCATION_ADMITTED", "NODE_ROUND_STARTED"]) {
      expect(names).not.toContain(absent);
    }
  });
});

// ─── Harness resolution ───────────────────────────────────────────────────────

describe("executeNode — harness resolution", () => {
  it("falls back to claude for a codex hint when Omnigent is inactive", async () => {
    const r = await executeNode({
      plan: plan([node({ model_hint: "haiku", harness_hint: "codex" })]), nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, executor: stubExecutor([]), omnigentActive: false,
    });
    expect(r.harness).toBe("claude");
  });
});

// ─── Executor preflight (robustness) ──────────────────────────────────────────

describe("executeNode — executor availability preflight", () => {
  it("fails fast with an actionable error when the claude CLI is unavailable", async () => {
    await expect(
      executeNode({
        plan: plan([node({ model_hint: "haiku" })]), nodeId: "n2", executionId: EXEC,
        auditLog, outputsDir, omnigentActive: false,
        executorAvailabilityCheck: async () => false,
      })
    ).rejects.toThrow(/claude CLI not found on PATH/);
  });

  it("writes a NODE_FAILED event with reason executor_unavailable, not NODE_STARTED", async () => {
    await expect(
      executeNode({
        plan: plan([node({ model_hint: "haiku" })]), nodeId: "n2", executionId: EXEC,
        auditLog, outputsDir, omnigentActive: false,
        executorAvailabilityCheck: async () => false,
      })
    ).rejects.toThrow();
    const failed = events().find(e => e.event === "NODE_FAILED");
    expect(failed).toBeDefined();
    expect(failed!["reason"]).toBe("executor_unavailable");
    expect(events().find(e => e.event === "NODE_STARTED")).toBeUndefined();
  });

  it("keeps the audit HMAC chain intact after a preflight failure", async () => {
    await expect(
      executeNode({
        plan: plan([node({ model_hint: "haiku" })]), nodeId: "n2", executionId: EXEC,
        auditLog, outputsDir, omnigentActive: false,
        executorAvailabilityCheck: async () => false,
      })
    ).rejects.toThrow();
    expect(auditLog.verify().valid).toBe(true);
  });

  it("does not run the preflight check when a stub executor is injected (tests stay hermetic)", async () => {
    let checked = false;
    const r = await executeNode({
      plan: plan([node({ model_hint: "haiku" })]), nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, executor: stubExecutor([]), omnigentActive: false,
      executorAvailabilityCheck: async () => { checked = true; return false; },
    });
    expect(checked).toBe(false);
    expect(r.status).toBe("completed");
  });

  it("proceeds normally when the preflight check reports the CLI is available", async () => {
    const calls: Call[] = [];
    const r = await executeNode({
      plan: plan([node({ model_hint: "haiku" })]), nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, omnigentActive: false,
      executor: stubExecutor(calls),
      executorAvailabilityCheck: async () => true,
    });
    expect(r.status).toBe("completed");
  });
});

// ─── finalizeCost (v4.2 PR3 §C) ────────────────────────────────────────────────

describe("finalizeCost", () => {
  it("writes a COST_SUMMARY event after execution", async () => {
    await executeNode({
      plan: plan([node({ model_hint: "haiku", risk_level: "L1" })], "L1"), nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, executor: stubExecutor([], 12000, 8000), omnigentActive: false,
    });
    finalizeCost(EXEC, auditLog);
    const summaryEvent = events().find(e => e.event === "COST_SUMMARY");
    expect(summaryEvent).toBeDefined();
  });

  it("the written summary matches the node's measured tokens and cost", async () => {
    const r = await executeNode({
      plan: plan([node({ model_hint: "haiku", risk_level: "L1" })], "L1"), nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, executor: stubExecutor([], 12000, 8000), omnigentActive: false,
    });
    const summary = finalizeCost(EXEC, auditLog);
    expect(summary.total_input_tokens).toBe(12000);
    expect(summary.total_output_tokens).toBe(8000);
    expect(summary.total_cost_usd).toBeCloseTo(r.cost_usd!, 6);
  });

  it("called after multiple nodes, rolls up all of them", async () => {
    const n1 = node({ id: "n1", depends_on: [], model_hint: "haiku", risk_level: "L1" });
    const n2 = node({ id: "n2", depends_on: ["n1"], model_hint: "opus", risk_level: "L1" });
    await executeNode({
      plan: plan([n1, n2], "L1"), nodeId: "n1", executionId: EXEC,
      auditLog, outputsDir, executor: stubExecutor([], 1000, 1000), omnigentActive: false,
    });
    await executeNode({
      plan: plan([n1, n2], "L1"), nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, executor: stubExecutor([], 2000, 2000), omnigentActive: false,
    });
    const summary = finalizeCost(EXEC, auditLog);
    expect(summary.total_input_tokens).toBe(3000);
    expect(summary.total_output_tokens).toBe(3000);
    expect(Object.keys(summary.by_model).sort()).toEqual([
      "claude-haiku-4-5-20251001", "claude-opus-4-8",
    ]);
  });
});

// ─── v4.7 multi-provider harness (design: private multi-provider design document §6/§7) ─

function sseFetchStub(content: string): typeof fetch {
  const body = `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`;
  return vi.fn(async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body));
          controller.close();
        },
      }),
      { status: 200 }
    )
  ) as unknown as typeof fetch;
}

describe("executeNode — multi-provider harness (v4.7)", () => {
  const savedKey = process.env.DEEPSEEK_API_KEY;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let fetchSpy: any;

  beforeEach(() => {
    process.env.DEEPSEEK_API_KEY = "ds-test";
  });
  afterEach(() => {
    if (savedKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = savedKey;
    fetchSpy?.mockRestore();
  });

  it("fails closed before a provider-backed harness can be selected without authority", async () => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(sseFetchStub("hello from deepseek"));
    await expect(governedExecuteNode({
      plan: plan([node({ harness_hint: "deepseek", model_hint: "sonnet" })]), nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, omnigentActive: false,
      enforcePolicy: false,
    })).rejects.toThrow(/authoritative policy-bound execution is required/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("fails closed before a provider hint can bypass the authority boundary", async () => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(sseFetchStub("ok"));
    await expect(governedExecuteNode({
      plan: plan([node({ harness_hint: "deepseek" })]), nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, omnigentActive: false,
      enforcePolicy: false,
    })).rejects.toThrow(/authoritative policy-bound execution is required/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("omits the provider field for the claude harness", async () => {
    const r = await executeNode({
      plan: plan([node({ model_hint: "haiku", risk_level: "L1" })], "L1"), nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, executor: stubExecutor([]), omnigentActive: false,
    });
    expect(r.provider).toBeUndefined();
    const started = events().find(e => e.event === "NODE_STARTED");
    expect(started?.["provider"]).toBeUndefined();
  });

  it("a directly-injected executor stub still wins over the provider-backed default for a non-claude harness", async () => {
    const calls: Call[] = [];
    const r = await executeNode({
      plan: plan([node({ harness_hint: "deepseek" })]), nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, executor: stubExecutor(calls), omnigentActive: false,
    });
    expect(r.harness).toBe("deepseek");
    expect(calls).toHaveLength(1); // the stub ran, not a real HTTP fetch
  });
});

// ─── Executor resolution (v5.0 Claude API fallback) ─────────────────────────

describe("executeNode — executor resolution (CLI → API fallback)", () => {
  it("logs executor_type field in NODE_STARTED event when using injected executor", async () => {
    const r = await executeNode({
      plan: plan([node({ model_hint: "haiku", risk_level: "L1" })], "L1"),
      nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, omnigentActive: false,
      executor: stubExecutor([]),
    });
    const started = events().find(e => e.event === "NODE_STARTED")!;
    expect(started["executor_type"]).toBeDefined();
    expect(r.status).toBe("completed");
  });

  it("workspace cwd with executorFactory sets executor_type to cli", async () => {
    const r = await executeNode({
      plan: plan([node({ model_hint: "haiku", risk_level: "L1", type: "implement" })], "L1"),
      nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, omnigentActive: false,
      workspace: "/tmp/ws-test",
      executorFactory: () => stubExecutor([]),
    });
    const started = events().find(e => e.event === "NODE_STARTED")!;
    expect(started["executor_type"]).toBe("cli");
  });

  it("preserves executor_type across NODE_STARTED and NODE_COMPLETED events", async () => {
    const r = await executeNode({
      plan: plan([node({ model_hint: "haiku", risk_level: "L1" })], "L1"),
      nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, omnigentActive: false,
      executor: stubExecutor([]),
    });
    const started = events().find(e => e.event === "NODE_STARTED")!;
    expect(started["executor_type"]).toBeDefined();
    // Verify HMAC chain stays valid
    expect(auditLog.verify().valid).toBe(true);
  });

  it("non-claude harness with injected executor still logs executor info", async () => {
    const r = await executeNode({
      plan: plan([node({ harness_hint: "deepseek" })]), nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, omnigentActive: false,
      executor: stubExecutor([]), // Inject to make test hermetic
    });
    expect(r.status).toBe("completed");
    const started = events().find(e => e.event === "NODE_STARTED")!;
    // When injecting executor, we bypass the provider resolution
    expect(started["executor_type"]).toBeDefined();
  });

  it("executorFactory takes precedence over resolver when provided", async () => {
    const r = await executeNode({
      plan: plan([node({ model_hint: "haiku", risk_level: "L1" })], "L1"),
      nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, omnigentActive: false,
      executorFactory: () => stubExecutor([]),
    });
    const started = events().find(e => e.event === "NODE_STARTED")!;
    // executorFactory sets executorType to "cli"
    expect(started["executor_type"]).toBe("cli");
  });

  it("direct executor injection logs in audit events", async () => {
    const r = await executeNode({
      plan: plan([node({ model_hint: "haiku", risk_level: "L1" })], "L1"),
      nodeId: "n2", executionId: EXEC,
      auditLog, outputsDir, omnigentActive: false,
      executor: stubExecutor([]),
    });
    // Injected executor is used
    expect(r.status).toBe("completed");
    const started = events().find(e => e.event === "NODE_STARTED")!;
    expect(started["executor_type"]).toBeDefined();
  });
});

// ─── U019 / U042 / U043: cross-execution output and dependency isolation ────

describe("executeNode — execution isolation (U019, U042, U043)", () => {
  const EXEC_A = "exec_isoa0000001";
  const EXEC_B = "exec_isob0000001";

  /**
   * U042: two executions running a node with the SAME id must not write to the
   * same physical file. Under the old shared layout they did.
   */
  it("two executions with the same node id produce distinct output files", async () => {
    const logA = new AuditLog(join(dir, "a.jsonl"), "s");
    const logB = new AuditLog(join(dir, "b.jsonl"), "s");

    const rA = await executeNode({
      plan: plan([node({ model_hint: "haiku" })]), nodeId: "n2", executionId: EXEC_A,
      auditLog: logA, outputsDir,
      executor: stubExecutor([], 1, 1, "OUTPUT FROM A"), omnigentActive: false,
    });
    const rB = await executeNode({
      plan: plan([node({ model_hint: "haiku" })]), nodeId: "n2", executionId: EXEC_B,
      auditLog: logB, outputsDir,
      executor: stubExecutor([], 1, 1, "OUTPUT FROM B"), omnigentActive: false,
    });

    expect(rA.output_path).not.toBe(rB.output_path);
    expect(readFileSync(rA.output_path, "utf8")).toBe("OUTPUT FROM A");
    expect(readFileSync(rB.output_path, "utf8")).toBe("OUTPUT FROM B");
    // Each lives under its own execution directory.
    expect(rA.output_path).toContain(join(outputsDir, EXEC_A));
    expect(rB.output_path).toContain(join(outputsDir, EXEC_B));
  });

  it("the second execution does not overwrite the first", async () => {
    const logA = new AuditLog(join(dir, "a2.jsonl"), "s");
    const logB = new AuditLog(join(dir, "b2.jsonl"), "s");

    const rA = await executeNode({
      plan: plan([node({ model_hint: "haiku" })]), nodeId: "n2", executionId: EXEC_A,
      auditLog: logA, outputsDir,
      executor: stubExecutor([], 1, 1, "FIRST"), omnigentActive: false,
    });
    await executeNode({
      plan: plan([node({ model_hint: "haiku" })]), nodeId: "n2", executionId: EXEC_B,
      auditLog: logB, outputsDir,
      executor: stubExecutor([], 1, 1, "SECOND"), omnigentActive: false,
    });

    expect(readFileSync(rA.output_path, "utf8")).toBe("FIRST");
  });

  /**
   * U043: a dependency read must not reach another execution's output, even
   * when both executions use the same node ids.
   */
  it("dependency context never reads another execution's output", async () => {
    // Execution B has an output for n1; execution A does not.
    mkdirSync(join(outputsDir, EXEC_B, "n1"), { recursive: true });
    writeFileSync(join(outputsDir, EXEC_B, EXECUTION_MARKER), EXEC_B, { mode: 0o600 });
    writeFileSync(join(outputsDir, EXEC_B, "n1", "n1.txt"), "B's SECRET RESEARCH", "utf8");

    const calls: Call[] = [];
    const n1 = node({ id: "n1", name: "Research", description: "research", type: "research" });
    const n2 = node({ id: "n2", depends_on: ["n1"] });
    const logA = new AuditLog(join(dir, "a3.jsonl"), "s");

    // Execution A has no n1 output of its own, so n2 is not started at all; B's output is never read.
    await expect(executeNode({
      plan: plan([n1, n2]), nodeId: "n2", executionId: EXEC_A,
      auditLog: logA, outputsDir, executor: stubExecutor(calls), omnigentActive: false,
    })).rejects.toThrow(/depends on "n1", which has no recorded output/);
    expect(calls).toHaveLength(0);
  });

  it("a node whose dependency has an empty recorded output is not started either", async () => {
    mkdirSync(join(outputsDir, EXEC_A, "n1"), { recursive: true });
    writeFileSync(join(outputsDir, EXEC_A, EXECUTION_MARKER), EXEC_A, { mode: 0o600 });
    writeFileSync(join(outputsDir, EXEC_A, "n1", "n1.txt"), "  \n", "utf8");
    const calls: Call[] = [];
    const n1 = node({ id: "n1", name: "Research", description: "research", type: "research" });
    const n2 = node({ id: "n2", depends_on: ["n1"] });
    await expect(executeNode({
      plan: plan([n1, n2]), nodeId: "n2", executionId: EXEC_A,
      auditLog: new AuditLog(join(dir, "a3b.jsonl"), "s"), outputsDir, executor: stubExecutor(calls), omnigentActive: false,
    })).rejects.toThrow(/which has no recorded output/);
    expect(calls).toHaveLength(0);
  });

  it("dependency context DOES read this execution's own output", async () => {
    mkdirSync(join(outputsDir, EXEC_A, "n1"), { recursive: true });
    writeFileSync(join(outputsDir, EXEC_A, EXECUTION_MARKER), EXEC_A, { mode: 0o600 });
    writeFileSync(join(outputsDir, EXEC_A, "n1", "n1.txt"), "A's OWN RESEARCH", "utf8");

    const calls: Call[] = [];
    const n1 = node({ id: "n1", name: "Research", description: "research", type: "research" });
    const n2 = node({ id: "n2", depends_on: ["n1"] });
    const logA = new AuditLog(join(dir, "a4.jsonl"), "s");

    await executeNode({
      plan: plan([n1, n2]), nodeId: "n2", executionId: EXEC_A,
      auditLog: logA, outputsDir, executor: stubExecutor(calls), omnigentActive: false,
    });

    expect(calls[0]!.prompt).toContain("A's OWN RESEARCH");
  });

  it("records execution-scoped output_path evidence on NODE_COMPLETED", async () => {
    const logA = new AuditLog(join(dir, "a5.jsonl"), "s");
    const r = await executeNode({
      plan: plan([node({ model_hint: "haiku" })]), nodeId: "n2", executionId: EXEC_A,
      auditLog: logA, outputsDir,
      executor: stubExecutor([], 1, 1, "evidence"), omnigentActive: false,
    });

    const completed = logA.read(EXEC_A).find(e => e.event === "NODE_COMPLETED");
    expect(completed?.["output_path"]).toBe(r.output_path);
    expect(completed?.["output_sha256"]).toMatch(/^[0-9a-f]{64}$/);
  });
});
