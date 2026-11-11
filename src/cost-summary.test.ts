/**
 * Tests for v4.2 §C cost summary aggregation (PR3).
 */

import { describe, it, expect } from "vitest";
import { computeCostSummary } from "./cost-summary.js";
import type { AuditEvent } from "./audit-log.js";

const EXEC = "exec_cost1";

function started(nodeId: string, harness = "claude", provider?: string): AuditEvent {
  return {
    ts: "t", event: "NODE_STARTED", execution_id: EXEC, seq: 1, hmac: "h",
    node_id: nodeId, harness,
    ...(provider !== undefined ? { provider } : {}),
  };
}
function completed(
  nodeId: string,
  model: string,
  input: number,
  output: number,
  cost: number,
  estimated = false
): AuditEvent {
  return {
    ts: "t", event: "NODE_COMPLETED", execution_id: EXEC, seq: 2, hmac: "h",
    node_id: nodeId, node_name: nodeId, status: "completed",
    tokens_used: input + output, input_tokens: input, output_tokens: output,
    tokens_estimated: estimated, model, cost_usd: cost,
  };
}

describe("computeCostSummary", () => {
  it("sums total input/output tokens across nodes", () => {
    const events = [
      started("n1"), completed("n1", "claude-haiku-4-5-20251001", 1000, 2000, 0.011),
      started("n2"), completed("n2", "claude-opus-4-8", 3000, 4000, 0.345),
    ];
    const s = computeCostSummary(events, EXEC);
    expect(s.total_input_tokens).toBe(4000);
    expect(s.total_output_tokens).toBe(6000);
  });

  it("groups by model with tokens, cost, and node_count", () => {
    const events = [
      started("n1"), completed("n1", "claude-opus-4-8", 1000, 1000, 0.09),
      started("n2"), completed("n2", "claude-opus-4-8", 2000, 2000, 0.18),
    ];
    const s = computeCostSummary(events, EXEC);
    expect(s.by_model["claude-opus-4-8"]).toEqual({ tokens: 6000, cost: 0.27, node_count: 2 });
  });

  it("groups by harness read from NODE_STARTED", () => {
    const events = [
      started("n1", "claude"), completed("n1", "claude-haiku-4-5-20251001", 1000, 1000, 0.006),
      started("n2", "claude"), completed("n2", "claude-haiku-4-5-20251001", 1000, 1000, 0.006),
    ];
    const s = computeCostSummary(events, EXEC);
    expect(s.by_harness["claude"]).toEqual({ tokens: 4000, cost: 0.012, node_count: 2 });
  });

  it("computes estimated_fraction as 0 when all tokens measured", () => {
    const events = [
      started("n1"), completed("n1", "claude-haiku-4-5-20251001", 1000, 1000, 0.006, false),
    ];
    const s = computeCostSummary(events, EXEC);
    expect(s.estimated_fraction).toBe(0);
  });

  it("computes estimated_fraction as fraction of estimated nodes", () => {
    const events = [
      started("n1"), completed("n1", "claude-haiku-4-5-20251001", 1000, 1000, 0.006, true),
      started("n2"), completed("n2", "claude-haiku-4-5-20251001", 1000, 1000, 0.006, false),
      started("n3"), completed("n3", "claude-haiku-4-5-20251001", 1000, 1000, 0.006, false),
      started("n4"), completed("n4", "claude-haiku-4-5-20251001", 1000, 1000, 0.006, false),
    ];
    const s = computeCostSummary(events, EXEC);
    expect(s.estimated_fraction).toBeCloseTo(0.25, 6);
  });

  it("handles a single model run", () => {
    const events = [
      started("n1"), completed("n1", "claude-sonnet-4-6", 5000, 5000, 0.09),
    ];
    const s = computeCostSummary(events, EXEC);
    expect(Object.keys(s.by_model)).toEqual(["claude-sonnet-4-6"]);
    expect(s.total_cost_usd).toBeCloseTo(0.09, 6);
  });

  it("handles mixed models across multiple nodes", () => {
    const events = [
      started("n1"), completed("n1", "claude-opus-4-8", 1000, 1000, 0.09),
      started("n2"), completed("n2", "claude-sonnet-4-6", 1000, 1000, 0.018),
      started("n3"), completed("n3", "claude-haiku-4-5-20251001", 1000, 1000, 0.006),
    ];
    const s = computeCostSummary(events, EXEC);
    expect(Object.keys(s.by_model).sort()).toEqual([
      "claude-haiku-4-5-20251001", "claude-opus-4-8", "claude-sonnet-4-6",
    ]);
    expect(s.total_cost_usd).toBeCloseTo(0.114, 6);
  });

  it("returns zeroed fields for an execution with no NODE_COMPLETED events", () => {
    const s = computeCostSummary([], EXEC);
    expect(s.total_input_tokens).toBe(0);
    expect(s.total_output_tokens).toBe(0);
    expect(s.total_cost_usd).toBe(0);
    expect(s.estimated_fraction).toBe(0);
    expect(s.by_model).toEqual({});
    expect(s.by_harness).toEqual({});
  });

  // ─── v4.7 by_provider (design: private multi-provider design document §3) ──────────

  it("groups by provider read from NODE_STARTED's provider field", () => {
    const events = [
      started("n1", "deepseek", "deepseek"), completed("n1", "deepseek-chat", 1000, 1000, 0.001),
      started("n2", "deepseek", "deepseek"), completed("n2", "deepseek-chat", 2000, 2000, 0.002),
    ];
    const s = computeCostSummary(events, EXEC);
    expect(s.by_provider["deepseek"]).toEqual({ tokens: 6000, cost: 0.003, node_count: 2 });
  });

  it("excludes claude-harness nodes from by_provider (no provider field on NODE_STARTED)", () => {
    const events = [
      started("n1", "claude"), completed("n1", "claude-haiku-4-5-20251001", 1000, 1000, 0.006),
    ];
    const s = computeCostSummary(events, EXEC);
    expect(s.by_provider).toEqual({});
  });

  it("splits by_provider across multiple providers independently of by_harness", () => {
    const events = [
      started("n1", "deepseek", "deepseek"), completed("n1", "deepseek-chat", 1000, 1000, 0.001),
      started("n2", "openai", "openai"), completed("n2", "gpt-4o", 1000, 1000, 0.02),
      started("n3", "claude"), completed("n3", "claude-opus-4-8", 1000, 1000, 0.09),
    ];
    const s = computeCostSummary(events, EXEC);
    expect(Object.keys(s.by_provider).sort()).toEqual(["deepseek", "openai"]);
    expect(s.by_provider["deepseek"]!.node_count).toBe(1);
    expect(s.by_provider["openai"]!.node_count).toBe(1);
  });

  it("returns an empty by_provider object for an execution with no NODE_COMPLETED events", () => {
    const s = computeCostSummary([], EXEC);
    expect(s.by_provider).toEqual({});
  });

  it("filters events by execution_id, ignoring other executions", () => {
    const events = [
      started("n1"), completed("n1", "claude-opus-4-8", 1000, 1000, 0.09),
      { ts: "t", event: "NODE_COMPLETED", execution_id: "exec_other", seq: 1, hmac: "h",
        node_id: "x", node_name: "x", status: "completed", tokens_used: 100,
        input_tokens: 100, output_tokens: 0, tokens_estimated: false,
        model: "claude-opus-4-8", cost_usd: 99 } as AuditEvent,
    ];
    const s = computeCostSummary(events, EXEC);
    expect(s.total_cost_usd).toBeCloseTo(0.09, 6);
  });
});
