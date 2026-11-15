/**
 * Model catalog + state-projection parity guards.
 *
 * 1. provider-registry's anthropic entries derive from the static catalog.
 * 2. One tier-inference helper (catalog.inferModelTier) replaces the private
 *    copies in dashboard-state / canvas-state / decomposer; the reference
 *    functions below are verbatim copies of the removed implementations.
 * 3. canvas/dashboard badges come from quality-scorer's badgeFromScore.
 * 4. CLI outcome, canvas card and dashboard badge agree when a planned node
 *    never ran.
 */
import { describe, expect, it, vi } from "vitest";

// MoA is hard-disabled in Public Alpha, which makes decomposer's tier-hint path
// unreachable. This test-only substitution enables just that capability so the
// helper's behaviour is exercised; the production profile is unchanged.
vi.mock("./capability-profile.js", async () => {
  const actual = await vi.importActual<typeof import("./capability-profile.js")>("./capability-profile.js");
  return { ...actual, isCapabilityEnabled: (name: Parameters<typeof actual.isCapabilityEnabled>[0]) => name === "moa" ? true : actual.isCapabilityEnabled(name) };
});
import {
  CANONICAL_DEFAULT_MODEL_IDS,
  CANONICAL_MODEL_PRICING,
  STATIC_CATALOG_SOURCE,
  inferModelTier,
} from "./model-intelligence/catalog.js";
import { PROVIDER_REGISTRY } from "./provider-registry.js";
import { badgeFromScore, BADGE_THRESHOLDS } from "./quality-scorer.js";
import { deriveExecutionVerification, type VerificationEvidence, type VerificationState } from "./verification-state.js";
import { buildCanvasState } from "./canvas-state.js";
import { buildDashboardState, type QualityBadgeState } from "./dashboard-state.js";
import { validateDAG, type DAGPlan } from "./decomposer.js";
import { AUDIT_MAINTENANCE_EXECUTION_ID, type AuditEvent } from "./audit-log.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// ─── 1. provider registry derives from the catalog ───────────────────────────

describe("provider-registry anthropic entries come from the catalog", () => {
  const models = PROVIDER_REGISTRY["anthropic"]!.models;

  it("ids equal the canonical default ids per tier", () => {
    for (const tier of ["opus", "sonnet", "haiku"] as const) {
      expect(models.find((m) => m.tier === tier)?.id).toBe(CANONICAL_DEFAULT_MODEL_IDS[tier]);
    }
    expect(models).toHaveLength(3);
  });

  it("every id is a catalog model and prices match the catalog pricing", () => {
    const catalogIds = new Set(STATIC_CATALOG_SOURCE.models().map((m) => m.modelId));
    for (const m of models) {
      expect(catalogIds.has(m.id)).toBe(true);
      const price = CANONICAL_MODEL_PRICING.find((p) => p.model === m.id)!;
      expect(m.inputCostPer1M).toBe(price.inputCostPer1M);
      expect(m.outputCostPer1M).toBe(price.outputCostPer1M);
    }
  });
});

// ─── 2. tier inference ───────────────────────────────────────────────────────

const refInferTier = (model: string): string => {
  const l = (model ?? "").toLowerCase();
  if (l.includes("opus")) return "opus";
  if (l.includes("sonnet")) return "sonnet";
  if (l.includes("haiku")) return "haiku";
  return "";
};
const refCanvasTierOf = (model: string): string => refInferTier(model) || model || "unknown";

const INPUTS = [
  "claude-opus-4-8", "claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5-20251001", "claude-haiku-4-5",
  "opus", "sonnet", "haiku", "OPUS", "Claude-Sonnet-4-6", "HAIKU", "gpt-4o", "o3", "deepseek-chat", "", "unknown",
  "my-opus-sonnet-mix",
];

describe("inferModelTier is behaviour-identical to the removed helpers", () => {
  for (const input of INPUTS) {
    it(`inferTier/tierOf: ${JSON.stringify(input)}`, () => {
      expect(inferModelTier(input) ?? "").toBe(refInferTier(input));
      expect(inferModelTier(input) ?? (input || "unknown")).toBe(refCanvasTierOf(input));
    });
  }
  it("tolerates undefined/null", () => {
    expect(inferModelTier(undefined)).toBeUndefined();
    expect(inferModelTier(null)).toBeUndefined();
  });
});

function ev(executionId: string, event: string, seq: number, fields: Record<string, unknown> = {}): AuditEvent {
  return { ts: new Date(1790000000000 + seq * 1000).toISOString(), event, execution_id: executionId, hmac: "x", seq, ...fields } as unknown as AuditEvent;
}

describe("canvas/dashboard tier consumers keep their outputs", () => {
  it("canvas modelMix keys by tier, falling back to the raw id", () => {
    const events = [
      ev("e1", "PLAN_CREATED", 1, { goal: "g", risk_level: "L1", node_count: 2, nodes: ["a", "b"] }),
      ev("e1", "NODE_COMPLETED", 2, { node_id: "a", model: "claude-opus-4-8", tokens_used: 100 }),
      ev("e1", "NODE_COMPLETED", 3, { node_id: "b", model: "gpt-4o", tokens_used: 100 }),
    ];
    const mix = buildCanvasState(events, "p").executions[0]!.modelMix;
    expect(Object.keys(mix).sort()).toEqual(["gpt-4o", "opus"]);
  });

  it("dashboard node modelTier is inferred from the model id, default kept when unknown", () => {
    const events = [
      ev("e1", "NODE_STARTED", 1, { node_id: "a", node_name: "A", node_type: "docs", model: "claude-haiku-4-5-20251001" }),
      ev("e1", "NODE_STARTED", 2, { node_id: "b", node_name: "B", node_type: "docs", model: "gpt-4o" }),
    ];
    const nodes = buildDashboardState(events, {}).nodes;
    expect(nodes["a"]!.modelTier).toBe("haiku");
    expect(nodes["b"]!.modelTier).toBe("sonnet"); // unrecognised id keeps the node default
  });

  it("decomposer hint matching stays case-sensitive with MoA rotation fallback", () => {
    const mk = (hints: string[]): DAGPlan => ({
      goal: "g", risk_level: "L1",
      nodes: [{
        id: "m", name: "m", description: "m", type: "implement", depends_on: [], risk_level: "L1", estimated_tokens: 100,
        executionPlan: { strategy: "moa", tokenBudget: 100000,
          subTasks: hints.map((h, i) => ({ id: `s${i}`, description: "d", model_hint: h })) },
      } as unknown as DAGPlan["nodes"][number]],
    });
    const spans = (hints: string[]) =>
      validateDAG(mk(hints)).errors.some((e) => e.includes("no P6-clean aggregator tier"));
    // Three distinct tier hints span all tiers.
    expect(spans(["opus", "sonnet", "haiku"])).toBe(true);
    expect(spans(["claude-opus-4-8", "claude-sonnet-4-6", "claude-haiku-4-5-20251001"])).toBe(true);
    // Mixed-case hints are not tier matches: "Opus" falls to rotation (sonnet at index 0).
    expect(spans(["Opus", "sonnet", "haiku"])).toBe(false);
    // No hints at all: rotation sonnet/haiku/sonnet spans two tiers.
    expect(spans([undefined as unknown as string, undefined as unknown as string, undefined as unknown as string])).toBe(false);
  });
});

// ─── 3. badge parity ─────────────────────────────────────────────────────────

describe("badgeFromScore is the single badge authority", () => {
  const refBadge = (score: number, max: "Platinum" | "Gold" | "Silver" | "Bronze" | string) => {
    if (score >= 90 && max === "Platinum") return "Platinum";
    if (score >= 75 && (max === "Platinum" || max === "Gold")) return "Gold";
    if (score >= 60) return "Silver";
    return "Bronze";
  };
  it("thresholds are the ones the removed canvas/dashboard copies hard-coded", () => {
    expect(BADGE_THRESHOLDS).toEqual({ Platinum: 90, Gold: 75, Silver: 60 });
  });
  it("matches the old inline logic across scores and states", () => {
    const states: VerificationState[] = ["VERIFIED", "UNVERIFIED", "SKIPPED", "UNKNOWN_LEGACY"];
    for (const state of states) {
      const max = badgeFromScore(100, state) === "Platinum" ? "Platinum" : badgeFromScore(89, state) === "Gold" ? "Gold" : "Silver";
      for (const score of [0, 59, 60, 74, 75, 89, 90, 100]) {
        expect(badgeFromScore(score, state)).toBe(refBadge(score, max));
      }
    }
  });
});

// ─── 4. planned-node-never-ran: CLI / canvas / dashboard agree ───────────────

describe("a planned node that never ran is unverified on every surface", () => {
  const X = "exec_parity1";
  const events = [
    ev(X, "PLAN_CREATED", 1, { goal: "g", risk_level: "L1", node_count: 2, nodes: ["n1", "n2"], approved_by: "human" }),
    ev(X, "NODE_STARTED", 2, { node_id: "n1" }),
    ev(X, "NODE_COMPLETED", 3, { node_id: "n1", tokens_used: 0 }),
    ev(X, "AUDIT_PASS", 4, { node_id: "n1", audit_layer: "static", checks_passed: ["non_empty"], checks_failed: [] }),
    ev(X, "EXECUTION_COMPLETED", 5, { total_tokens: 0, duration_seconds: 5, nodes_completed: 1, nodes_failed: 0 }),
  ];

  it("CLI authority (plan graph node ids), canvas and dashboard agree", () => {
    const cli = deriveExecutionVerification({
      events: events as unknown as VerificationEvidence[],
      requiredNodeIds: ["n1", "n2"], // what orchestration-runtime passes from the PlanGraph
    });
    expect(cli.state).not.toBe("VERIFIED");

    const card = buildCanvasState(events, "p").executions[0]!;
    expect(card.verificationState).toBe(cli.state);
    expect(card.reasonCode).toBe(cli.reasonCode);
    expect(card.badge).not.toBe("Platinum");

    const seeded: QualityBadgeState = { score: 100, badge: "Platinum", verificationState: "VERIFIED", reasonCode: "verified_pass" } as QualityBadgeState;
    const withPlan = buildDashboardState(events, {
      badge: seeded,
      plan: { goal: "g", riskLevel: "L1", nodeCount: 2, nodes: [
        { id: "n1", name: "n1", description: "", type: "implement", dependsOn: [], riskLevel: "L1" },
        { id: "n2", name: "n2", description: "", type: "implement", dependsOn: ["n1"], riskLevel: "L1" },
      ] } as never,
    });
    const noPlan = buildDashboardState(events, { badge: seeded });
    for (const dash of [withPlan, noPlan]) {
      expect(dash.badge?.verificationState).toBe(cli.state);
      expect(dash.badge?.reasonCode).toBe(cli.reasonCode);
      expect(dash.badge?.badge).toBe(card.badge === "Platinum" ? "Platinum" : dash.badge?.badge);
      expect(dash.badge?.badge).not.toBe("Platinum");
    }
  });
});

describe("audit-log maintenance records are not a run", () => {
  it("canvas lists no execution for an AUDIT_TAIL_RECOVERED record", () => {
    const X = "exec_parity2";
    const events = [
      ev(X, "PLAN_CREATED", 1, { goal: "g", risk_level: "L1", node_count: 1, nodes: ["n1"], approved_by: "human" }),
      ev(AUDIT_MAINTENANCE_EXECUTION_ID, "AUDIT_TAIL_RECOVERED", 2, {}),
    ];
    const state = buildCanvasState(events, "p");
    expect(state.executions.map(e => e.executionId)).toEqual([X]);
  });

  it("the dashboard canvas server skips maintenance records when grouping", () => {
    const src = readFileSync(join(process.cwd(), "bin", "aegis-dashboard.js"), "utf8");
    expect(src).toMatch(/execId === engine\.AUDIT_MAINTENANCE_EXECUTION_ID\) continue;/);
  });
});

describe("the dashboard feed does not present a failed static check as a waiver (A6)", () => {
  it("AUDIT_SKIPPED with precondition_failed_static reads as unverified, not as not required", () => {
    const html = readFileSync(join(process.cwd(), "bin", "dashboard.html"), "utf8");
    const line = html.split("\n").find(l => l.includes("case 'AUDIT_SKIPPED'"))!;
    expect(line).toContain("e.reason_code==='precondition_failed_static'");
    expect(line).toContain("the task is unverified");
  });
});
