/**
 * Aegis Cost Summary — v4.2 §C
 *
 * Aggregates per-node NODE_COMPLETED events (already measured by execute-node,
 * design §B) into an execution-level CostSummaryFields rollup. Reads the audit
 * log, never the CostLedger — the log is the tamper-evident record execute-node
 * already wrote, so the summary cannot drift from what was actually charged.
 */

import type { AuditEvent, CostSummaryFields } from "./audit-log.js";

/** Harness per node, read from NODE_STARTED (NODE_COMPLETED doesn't carry it directly in some paths). */
function harnessByNode(events: AuditEvent[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const e of events) {
    if (e.event === "NODE_STARTED" && typeof e.node_id === "string" && typeof e.harness === "string") {
      map.set(e.node_id, e.harness);
    }
  }
  return map;
}

/** Backing provider per node (v4.7), read from NODE_STARTED's optional `provider` field. */
function providerByNode(events: AuditEvent[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const e of events) {
    if (e.event === "NODE_STARTED" && typeof e.node_id === "string" && typeof e.provider === "string") {
      map.set(e.node_id, e.provider);
    }
  }
  return map;
}

export function computeCostSummary(events: AuditEvent[], executionId: string): CostSummaryFields {
  const scoped = events.filter(e => e.execution_id === executionId);
  const harnessOf = harnessByNode(scoped);
  const providerOf = providerByNode(scoped);

  const summary: CostSummaryFields = {
    execution_id: executionId,
    total_input_tokens: 0,
    total_output_tokens: 0,
    total_cost_usd: 0,
    by_model: {},
    by_harness: {},
    by_provider: {},
    estimated_fraction: 0,
  };

  const completedNodes = scoped.filter(e => e.event === "NODE_COMPLETED");
  if (completedNodes.length === 0) return summary;

  let estimatedCount = 0;

  for (const e of completedNodes) {
    const inputTokens = Number(e.input_tokens ?? 0);
    const outputTokens = Number(e.output_tokens ?? 0);
    const cost = Number(e.cost_usd ?? 0);
    const model = String(e.model ?? "unknown");
    const nodeId = String(e.node_id ?? "");
    const harness = harnessOf.get(nodeId) ?? "unknown";
    const provider = providerOf.get(nodeId);

    summary.total_input_tokens += inputTokens;
    summary.total_output_tokens += outputTokens;
    summary.total_cost_usd += cost;
    if (e.tokens_estimated === true) estimatedCount += 1;

    const byModel = summary.by_model[model] ?? { tokens: 0, cost: 0, node_count: 0 };
    byModel.tokens += inputTokens + outputTokens;
    byModel.cost += cost;
    byModel.node_count += 1;
    summary.by_model[model] = byModel;

    const byHarness = summary.by_harness[harness] ?? { tokens: 0, cost: 0, node_count: 0 };
    byHarness.tokens += inputTokens + outputTokens;
    byHarness.cost += cost;
    byHarness.node_count += 1;
    summary.by_harness[harness] = byHarness;

    if (provider !== undefined) {
      const byProvider = summary.by_provider[provider] ?? { tokens: 0, cost: 0, node_count: 0 };
      byProvider.tokens += inputTokens + outputTokens;
      byProvider.cost += cost;
      byProvider.node_count += 1;
      summary.by_provider[provider] = byProvider;
    }
  }

  summary.estimated_fraction = estimatedCount / completedNodes.length;
  return summary;
}
