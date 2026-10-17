/**
 * Aegis Cost Summary — v4.2 §C
 *
 * Aggregates per-node NODE_COMPLETED events (already measured by execute-node,
 * design §B) into an execution-level CostSummaryFields rollup. Reads the audit
 * log, never the CostLedger — the log is the tamper-evident record execute-node
 * already wrote, so the summary cannot drift from what was actually charged.
 */

import {
  COST_COVERAGE_CONTRACT,
  type AuditEvent,
  type CostCoverage,
  type CostCoverageInvocation,
  type CostCoverageStatus,
  type CostSummaryFields,
} from "./audit-log.js";
import { analyzeCancellation, analyzeInvocationCoverage } from "./cancellation.js";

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
  if (completedNodes.length === 0) return withCoverage(summary, computeCostCoverage(scoped, executionId));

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
  return withCoverage(summary, computeCostCoverage(scoped, executionId));
}

/**
 * WP-2 D5: attach the explicit cost contract. The legacy `total_*` fields
 * keep their historical arithmetic but are marked as a recorded subtotal;
 * the execution-wide totals are separate, nullable fields.
 */
export function withCoverage(summary: CostSummaryFields, coverage: CostCoverage): CostSummaryFields {
  return {
    ...summary,
    total_semantics: "recorded_subtotal",
    recorded_tokens: coverage.recorded_tokens,
    recorded_cost_usd: coverage.recorded_cost_usd,
    execution_total_tokens: coverage.execution_total_tokens,
    execution_total_cost_usd: coverage.execution_total_cost_usd,
    cost_scope: coverage.scope,
    coverage_status: coverage.status,
    cost_coverage: coverage,
  };
}

/** WP-2 D3: a token count is a measurement only as a nonnegative safe integer. */
function validTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** WP-2 D3: a monetary amount is a measurement only when finite and nonnegative. */
function validUsd(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Resource outcomes under which a model process actually ran. */
const EXECUTED_RESOURCE_OUTCOMES = new Set(["exited_and_closed", "exited_pipes_open"]);

/** Roles whose usage the log can record (NODE_COMPLETED). Plan, Spec and Audit Judge cannot. */
const USAGE_RECORDING_ROLES = new Set(["task_executor"]);

/**
 * WP-2 D2: the execution's trustworthy terminal boundary, read from the same
 * lifecycle evidence the run store uses. A cancellation request is terminal
 * only once its settlement is confirmed; anything else fails closed to
 * provisional. A COST_SUMMARY is never a terminal boundary.
 */
function terminalBoundary(
  scoped: readonly AuditEvent[],
  executionId: string,
  closingWith: "EXECUTION_COMPLETED" | undefined,
): CostCoverage["terminal_event"] {
  const cancellation = analyzeCancellation(scoped, executionId);
  if (cancellation.request !== undefined) {
    return cancellation.latestSettlement?.["outcome"] === "confirmed" ? "CANCELLATION_SETTLED" : undefined;
  }
  if (scoped.some(e => e.event === "ABORTED")) return "ABORTED";
  if (scoped.some(e => e.event === "EXECUTION_COMPLETED")) return "EXECUTION_COMPLETED";
  return closingWith;
}

/**
 * WP-2 (F2/F7): how much of an execution's model usage the log records.
 *
 * The invocation inventory is the G2 invocation-coverage set (one
 * INVOCATION_ADMITTED per model call). An invocation is `measured` only when
 * (D4) it was admitted as a task_executor for a node, settled as completed
 * with a process that actually ran, and exactly one NODE_COMPLETED in this
 * execution carries its call id and node id with (D3) valid, adapter-reported
 * (non-estimated) tokens and a valid cost. Plan, Spec and Audit Judge calls
 * carry no usage in the log, so they are `missing` — unknown, never zero. A
 * failed, spawn_failed or unsettled call is `missing` too. Only an explicit
 * `no_process_spawned` settlement without a usage record proves no model ran.
 *
 * (D2) Without a terminal lifecycle boundary the result is provisional: it
 * describes the invocations known so far and claims no execution total.
 */
export function computeCostCoverage(
  events: readonly AuditEvent[],
  executionId: string,
  options: {
    /**
     * Only for the writer appending EXECUTION_COMPLETED itself: evaluate the
     * log as closed by that event (the runtime has stopped admitting calls).
     */
    closingWith?: "EXECUTION_COMPLETED";
  } = {},
): CostCoverage {
  const scoped = events.filter(e => e.execution_id === executionId);
  const completed = scoped.filter(e => e.event === "NODE_COMPLETED");

  let recordedInput = 0;
  let recordedOutput = 0;
  let recordedCost = 0;
  let invalidRecords = 0;
  for (const e of completed) {
    // Absent fields are incomplete (not summed); present-but-malformed values
    // are invalid and never coerced to zero (D3).
    const malformed = (["input_tokens", "output_tokens"] as const).some(k => e[k] !== undefined && !validTokenCount(e[k])) ||
      (e.cost_usd !== undefined && !validUsd(e.cost_usd));
    if (malformed) { invalidRecords += 1; continue; }
    if (validTokenCount(e.input_tokens) && validTokenCount(e.output_tokens)) {
      recordedInput += e.input_tokens;
      recordedOutput += e.output_tokens;
    }
    if (validUsd(e.cost_usd)) recordedCost += e.cost_usd;
  }
  const recordedTokens = recordedInput + recordedOutput;
  const representable = Number.isSafeInteger(recordedInput) && Number.isSafeInteger(recordedOutput) &&
    Number.isSafeInteger(recordedTokens) && validUsd(recordedCost);

  const terminalEvent = terminalBoundary(scoped, executionId, options.closingWith);
  const base = {
    coverage_contract: COST_COVERAGE_CONTRACT,
    scope: terminalEvent !== undefined ? "terminal" as const : "provisional" as const,
    ...(terminalEvent !== undefined ? { terminal_event: terminalEvent } : {}),
    invalid_usage_records: invalidRecords,
    recorded_input_tokens: representable ? recordedInput : null,
    recorded_output_tokens: representable ? recordedOutput : null,
    recorded_tokens: representable ? recordedTokens : null,
    recorded_cost_usd: representable ? recordedCost : null,
    cache_usage: "not_recorded" as const,
    cost_basis: "aegis_price_table" as const,
    evaluated_through_seq: scoped.reduce((max, e) => (typeof e.seq === "number" && e.seq > max ? e.seq : max), 0),
  };
  const incomputable = (reason: string): CostCoverage => ({
    ...base,
    status: "incomputable",
    invocation_set: reason,
    invocations_known: null,
    invocations_measured: 0,
    invocations_estimated: 0,
    invocations_missing: null,
    invocations_without_model_call: 0,
    unmeasured_by_role: {},
    invocations: [],
    execution_total_tokens: null,
    execution_total_cost_usd: null,
  });

  const inventory = analyzeInvocationCoverage(scoped, executionId);
  if (!inventory.computable) return incomputable(inventory.reason);
  if (!representable) return incomputable("recorded_usage_unrepresentable");

  const settlementOf = new Map(inventory.settlements.map(s => [s.invocation_call_id, s]));
  const completedByCall = new Map<string, AuditEvent[]>();
  for (const e of completed) {
    const callId = e["invocation_call_id"];
    if (typeof callId !== "string") continue;
    completedByCall.set(callId, [...(completedByCall.get(callId) ?? []), e]);
  }

  const invocations: CostCoverageInvocation[] = [];
  for (const admission of inventory.admissions) {
    const identity = {
      invocation_call_id: admission.invocation_call_id,
      role: admission.role,
      ...(admission.node_id !== undefined ? { node_id: admission.node_id } : {}),
    };
    const missing = (reason: NonNullable<CostCoverageInvocation["reason"]>) =>
      invocations.push({ ...identity, usage: "missing", reason });
    const settlement = settlementOf.get(admission.invocation_call_id);
    const records = completedByCall.get(admission.invocation_call_id) ?? [];
    if (records.length === 0) {
      if (settlement?.resource_outcome === "no_process_spawned") {
        invocations.push({ ...identity, usage: "no_model_call", reason: "no_process_spawned" });
      } else if (settlement === undefined) missing("invocation_unsettled");
      else if (settlement.business_outcome !== "completed") missing("failed_usage_unknown");
      else missing("usage_not_recorded_for_role");
      continue;
    }
    if (records.length > 1) { missing("duplicate_usage_records"); continue; }
    const record = records[0]!;
    if (!USAGE_RECORDING_ROLES.has(admission.role)) { missing("usage_record_role_mismatch"); continue; }
    if (admission.node_id === undefined || record.node_id !== admission.node_id) {
      missing("node_identity_mismatch");
      continue;
    }
    if (settlement === undefined) { missing("invocation_unsettled"); continue; }
    if (settlement.business_outcome !== "completed") { missing("failed_usage_unknown"); continue; }
    if (!EXECUTED_RESOURCE_OUTCOMES.has(settlement.resource_outcome)) { missing("settlement_not_executed"); continue; }
    if (record.input_tokens === undefined || record.output_tokens === undefined) { missing("usage_fields_incomplete"); continue; }
    if (!validTokenCount(record.input_tokens) || !validTokenCount(record.output_tokens)) { missing("usage_invalid"); continue; }
    if (record.tokens_estimated !== false) {
      invocations.push({ ...identity, usage: "estimated", reason: "tokens_estimated" });
      continue;
    }
    if (record.cost_usd === undefined) { missing("cost_not_recorded"); continue; }
    if (!validUsd(record.cost_usd)) { missing("usage_invalid"); continue; }
    invocations.push({ ...identity, usage: "measured" });
  }

  const count = (usage: CostCoverageInvocation["usage"]) => invocations.filter(i => i.usage === usage).length;
  const measured = count("measured");
  const estimated = count("estimated");
  const missingCount = count("missing");
  const withoutModelCall = count("no_model_call");
  const known = invocations.length - withoutModelCall;
  const unmeasuredByRole: Record<string, number> = {};
  for (const i of invocations) {
    if (i.usage === "missing" || i.usage === "estimated") {
      unmeasuredByRole[i.role] = (unmeasuredByRole[i.role] ?? 0) + 1;
    }
  }

  let status: CostCoverageStatus;
  if (known === 0) status = "no_invocations";
  else if (measured === known) status = "complete";
  else if (measured + estimated === 0) status = "none";
  else status = "partial";
  // A usage record not bound to any measured invocation means the recorded
  // subtotal contains usage the coverage cannot attribute: never "complete".
  const totalsKnown = base.scope === "terminal" && invalidRecords === 0 &&
    (status === "complete" || status === "no_invocations");

  return {
    ...base,
    status,
    invocation_set: "ok",
    invocations_known: known,
    invocations_measured: measured,
    invocations_estimated: estimated,
    invocations_missing: missingCount,
    invocations_without_model_call: withoutModelCall,
    unmeasured_by_role: unmeasuredByRole,
    invocations,
    execution_total_tokens: totalsKnown ? recordedTokens : null,
    execution_total_cost_usd: totalsKnown ? recordedCost : null,
  };
}
