/**
 * Tests for v4.4 batch approval (batch-approval.ts): collecting paused nodes
 * into one prompt, the CRITICAL hard-floor exclusion (never batched, never
 * blanket-approved), pre-approval skipping, and recording decisions into the
 * ledger (approve_all / selective / abort + category scope grants).
 */

import { describe, it, expect } from "vitest";
import {
  buildBatchRequest,
  collectHardFloorNodes,
  applyBatchDecision,
  isHardFloorReason,
  type BatchApprovalRequest,
} from "./batch-approval.js";
import { emptyLedger, isPreApproved, recordApproval } from "./approval-ledger.js";
import { defaultAutonomyConfig, type AutonomyConfig } from "./autonomy.js";
import type { DAGNode } from "./decomposer.js";

function node(o: Partial<DAGNode> = {}): DAGNode {
  return {
    id: "n1", name: "N", description: "do a thing", type: "implement",
    depends_on: [], risk_level: "L3", estimated_tokens: 1000, ...o,
  };
}
function cfg(o: Partial<AutonomyConfig> = {}): AutonomyConfig {
  return { ...defaultAutonomyConfig(), ...o };
}

// ─── buildBatchRequest ───────────────────────────────────────────────────────

describe("buildBatchRequest", () => {
  it("collects nodes that should pause (guarded pauses L3), excluding auto-run L1/L2", () => {
    const nodes = [
      node({ id: "n1", type: "review", description: "read", risk_level: "L1" }), // auto
      node({ id: "n2", type: "implement", description: "build", risk_level: "L3" }), // pause (guarded L3)
      node({ id: "n3", type: "review", description: "refactor", risk_level: "L3" }), // pause
    ];
    const req = buildBatchRequest(nodes, cfg({ level: "guarded", alwaysConfirm: [] }), "exec_1");
    expect(req.pendingNodes.map((n) => n.nodeId)).toEqual(["n2", "n3"]);
    expect(req.pendingNodes[0]!.pauseReason).toBe("guarded: L3");
  });

  it("EXCLUDES hard-floor ops from the batch (production_deploy is never batched)", () => {
    const nodes = [
      node({ id: "n1", type: "implement", description: "refactor", risk_level: "L3" }),
      node({ id: "n2", type: "implement", description: "deploy to production", risk_level: "L3" }),
    ];
    const req = buildBatchRequest(nodes, cfg({ level: "guarded", alwaysConfirm: [] }), "exec_1");
    expect(req.pendingNodes.map((n) => n.nodeId)).toEqual(["n1"]);
    expect(req.pendingNodes.find((n) => n.nodeId === "n2")).toBeUndefined();
  });

  it("excludes a node already covered by a scoped pre-approval", () => {
    const nodes = [
      node({ id: "n1", type: "implement", description: "build a", risk_level: "L3" }),
      node({ id: "n2", type: "implement", description: "build b", risk_level: "L3" }),
    ];
    const ledger = recordApproval(emptyLedger(), {
      executionId: "exec_1", nodeType: "implement", scope: "execution", grantedAt: "t",
    });
    const req = buildBatchRequest(nodes, cfg({ level: "guarded", alwaysConfirm: [] }), "exec_1", {
      isPreApproved: (n, exec) => isPreApproved(ledger, n, exec),
    });
    expect(req.pendingNodes).toHaveLength(0);
  });

  it("an operation gate (git_push) lands in the batch (it is not a hard floor)", () => {
    const nodes = [node({ id: "n1", type: "test", description: "git push the branch", risk_level: "L1" })];
    const req = buildBatchRequest(nodes, cfg({ level: "full", alwaysConfirm: ["git_push"] }), "exec_1");
    expect(req.pendingNodes.map((n) => n.nodeId)).toEqual(["n1"]);
    expect(req.pendingNodes[0]!.pauseReason).toBe("always_confirm: git_push");
  });
});

// ─── collectHardFloorNodes ────────────────────────────────────────────────────

describe("collectHardFloorNodes", () => {
  it("returns exactly the hard-floor nodes, separate from the batch", () => {
    const nodes = [
      node({ id: "n1", type: "implement", description: "refactor", risk_level: "L3" }),
      node({ id: "n2", type: "research", description: "read the api key", risk_level: "L2" }),
      node({ id: "n3", type: "implement", description: "publish the release", risk_level: "L3" }),
    ];
    const hf = collectHardFloorNodes(nodes, cfg({ level: "full", alwaysConfirm: [] }));
    expect(hf.map((n) => n.nodeId).sort()).toEqual(["n2", "n3"]);
    expect(hf.every((n) => isHardFloorReason(n.pauseReason))).toBe(true);
  });

  it("isHardFloorReason recognizes hard-floor reasons only", () => {
    expect(isHardFloorReason("hard_floor: production_deploy")).toBe(true);
    expect(isHardFloorReason("hard_floor: L4 destructive")).toBe(true);
    expect(isHardFloorReason("always_confirm: git_push")).toBe(false);
    expect(isHardFloorReason("guarded: L3")).toBe(false);
  });
});

// ─── applyBatchDecision ───────────────────────────────────────────────────────

const sampleRequest: BatchApprovalRequest = {
  executionId: "exec_1",
  pendingNodes: [
    { nodeId: "n1", nodeType: "implement", riskLevel: "L3", pauseReason: "guarded: L3" },
    { nodeId: "n2", nodeType: "implement", riskLevel: "L3", pauseReason: "guarded: L3" },
    { nodeId: "n3", nodeType: "review", riskLevel: "L3", pauseReason: "guarded: L3" },
  ],
};

describe("applyBatchDecision", () => {
  it("approve_all records a once-grant for every batched node", () => {
    const l = applyBatchDecision(sampleRequest, { decision: "approve_all" }, emptyLedger());
    expect(l.approvals).toHaveLength(3);
    expect(isPreApproved(l, { id: "n1", type: "implement" }, "exec_1")).toBe(true);
    expect(isPreApproved(l, { id: "n3", type: "review" }, "exec_1")).toBe(true);
  });

  it("approve_selective records only the chosen subset", () => {
    const l = applyBatchDecision(sampleRequest, { decision: "approve_selective", approvedNodeIds: ["n1", "n3"] }, emptyLedger());
    expect(isPreApproved(l, { id: "n1", type: "implement" }, "exec_1")).toBe(true);
    expect(isPreApproved(l, { id: "n2", type: "implement" }, "exec_1")).toBe(false);
    expect(isPreApproved(l, { id: "n3", type: "review" }, "exec_1")).toBe(true);
  });

  it("a scopeGrant records a category-wide approval covering future same-type nodes", () => {
    const l = applyBatchDecision(
      sampleRequest,
      { decision: "approve_all", scopeGrant: { nodeType: "implement", scope: "execution" } },
      emptyLedger()
    );
    // A brand-new implement node not in the original batch is now covered.
    expect(isPreApproved(l, { id: "n99", type: "implement" }, "exec_1")).toBe(true);
  });

  it("abort records nothing", () => {
    const l = applyBatchDecision(sampleRequest, { decision: "abort" }, emptyLedger());
    expect(l.approvals).toHaveLength(0);
  });

  it("ignores approvedNodeIds that were not part of the batch", () => {
    const l = applyBatchDecision(sampleRequest, { decision: "approve_selective", approvedNodeIds: ["n1", "ghost"] }, emptyLedger());
    expect(l.approvals).toHaveLength(1);
    expect(l.approvals[0]!.nodeId).toBe("n1");
  });

  it("a category scope grant still cannot bypass the hard floor (it is never in the batch)", () => {
    // A production_deploy node is excluded from the batch by buildBatchRequest,
    // so an "approve all implement" scope grant has no batched deploy to clear —
    // and shouldPause checks the hard floor before any grant anyway.
    const nodes = [node({ id: "d1", type: "implement", description: "deploy to production", risk_level: "L3" })];
    const req = buildBatchRequest(nodes, cfg({ level: "full", alwaysConfirm: [] }), "exec_1");
    expect(req.pendingNodes).toHaveLength(0);
    const hf = collectHardFloorNodes(nodes, cfg({ level: "full", alwaysConfirm: [] }));
    expect(hf.map((n) => n.nodeId)).toEqual(["d1"]);
  });
});
