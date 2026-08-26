import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { buildDashboardState, type DashboardState } from "./dashboard-state.js";
import type { AuditEvent } from "./audit-log.js";

const HTML = readFileSync(new URL("../bin/dashboard.html", import.meta.url), "utf8");

function extractFunction(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  const open = source.indexOf("{", start);
  if (open < 0) throw new Error(`${name} body not found`);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`${name} body is unbalanced`);
}

function event(
  executionId: string,
  seq: number,
  eventName: AuditEvent["event"],
  fields: Record<string, unknown> = {},
): AuditEvent {
  return {
    ts: `2026-08-23T10:00:${String(seq).padStart(2, "0")}Z`,
    event: eventName,
    execution_id: executionId,
    hmac: `h${seq}`,
    seq,
    ...fields,
  };
}

function dashboardState(layer2Event?: "AUDIT_UNVERIFIED" | "AUDIT_SKIPPED"): DashboardState {
  const executionId = layer2Event === "AUDIT_SKIPPED" ? "exec_dash_skipped" : "exec_dash_unverified";
  const events: AuditEvent[] = [
    event(executionId, 1, "PLAN_CREATED", {
      goal: "dashboard truthfulness",
      risk_level: "L2",
      node_count: 1,
      nodes: ["n1"],
    }),
    event(executionId, 2, "NODE_STARTED", { node_id: "n1", node_name: "Implement", node_type: "implement" }),
    event(executionId, 3, "NODE_COMPLETED", { node_id: "n1", status: "success", tokens_used: 100 }),
    event(executionId, 4, "AUDIT_PASS", {
      node_id: "n1",
      audit_layer: "static",
      required_layers: ["static", "llm_judge"],
    }),
  ];
  if (layer2Event !== undefined) {
    events.push(event(executionId, 5, layer2Event, {
      node_id: "n1",
      audit_layer: "llm_judge",
      verification_state: layer2Event === "AUDIT_SKIPPED" ? "SKIPPED" : "UNVERIFIED",
      reason_code: layer2Event === "AUDIT_SKIPPED"
        ? "policy_layer2_not_required"
        : "reviewer_credential_absent",
      required_layers: ["static", "llm_judge"],
      layers_run: ["static", "llm_judge"],
    }));
  }
  events.push(event(executionId, layer2Event === undefined ? 5 : 6, "EXECUTION_COMPLETED", {
    nodes_completed: 1,
    nodes_failed: 0,
  }));

  return buildDashboardState(events, {
    executionId,
    badge: {
      badge: "Gold",
      score: 90,
      auditPassRate: 1,
      remediationCount: 0,
      humanInterventions: 0,
      costVariance: 0,
    },
  });
}

function clientEvidence(node: DashboardState["nodes"][string], view: DashboardState): {
  // `g` is the status glyph class; a skip and an unconcluded review must not
  // share it, so the distinguishability case asserts on it too.
  taskState: { w: string; g: string };
  evidence: { standing: string; unverifiedN: number; waivedN: number };
} {
  const layerTable = JSON.stringify([
    ["static", "Deterministic checks", "Automated structural checks on the output."],
    ["llm_judge", "Independent review", "A different model reviews the output it did not write."],
    ["consistency", "Cross-task consistency", "Whether this output agrees with the tasks it depends on."],
  ]);
  const evidenceSource = extractFunction(HTML, "evidenceOf");
  const taskSource = extractFunction(HTML, "taskState");
  const fn = new Function(
    `const LAYERS = ${layerTable}; ${evidenceSource}; ${taskSource}; return { taskState, evidenceOf };`,
  )() as {
    taskState: (value: unknown, view: unknown) => { w: string; g: string };
    evidenceOf: (value: unknown, view: unknown) => { standing: string; unverifiedN: number; waivedN: number };
  };
  return { taskState: fn.taskState(node, view), evidence: fn.evidenceOf(node, view) };
}

describe("dashboard verification truthfulness", () => {
  it("renders a completed owed-L2 node as unverified in the V2 task surface", () => {
    const state = dashboardState();

    expect(state.badge?.verificationState).toBe("UNVERIFIED");
    const client = clientEvidence(state.nodes.n1!, state);
    expect(client.taskState.w).toMatch(/verification incomplete/i);
    expect(client.evidence).toMatchObject({ standing: "unverified", unverifiedN: 1 });
  });

  /**
   * CORRECTED (final-product-experience): this case previously asserted that a
   * policy SKIP renders EXACTLY as an unconcluded review — same `taskState.w`
   * and the same `standing: "unverified"` as the case above it — so despite its
   * name it locked the two states together rather than keeping them apart.
   *
   * The core handoff requires the opposite: "`SKIPPED` remains distinguishable
   * from `VERIFIED` and `UNVERIFIED`"
   * (docs/evidence/core-runtime-governance/FINAL_CORE_HANDOFF.md, Badge/score).
   * The assertion now checks that distinguishability directly, and additionally
   * that a skip is still never presented as a pass.
   */
  it("keeps an intentional Layer-2 policy skip distinguishable", () => {
    const skipped = dashboardState("AUDIT_SKIPPED");
    const unverified = dashboardState("AUDIT_UNVERIFIED");

    expect(skipped.badge?.verificationState).toBe("SKIPPED");
    expect(unverified.badge?.verificationState).toBe("UNVERIFIED");

    const skippedClient = clientEvidence(skipped.nodes.n1!, skipped);
    const unverifiedClient = clientEvidence(unverified.nodes.n1!, unverified);

    // a skip is its own standing, not an unconcluded review
    expect(skippedClient.evidence).toMatchObject({ standing: "waived", waivedN: 1, unverifiedN: 0 });
    expect(skippedClient.taskState.w).not.toBe(unverifiedClient.taskState.w);
    expect(skippedClient.taskState.g).not.toBe(unverifiedClient.taskState.g);

    // and it is still not a pass
    expect(skippedClient.taskState.w).not.toMatch(/\bverified\b/i);
    expect(skippedClient.evidence.standing).not.toBe("full");
  });
});
