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

function renderAuditDetail(state: DashboardState): string {
  const nodes = {
    "audit-detail": { style: { display: "" }, textContent: "", innerHTML: "" },
    "audit-detail-title": { style: { display: "" }, textContent: "", innerHTML: "" },
    "audit-layers-list": { style: { display: "" }, textContent: "", innerHTML: "" },
  };
  const documentShim = {
    getElementById(id: string) {
      return nodes[id as keyof typeof nodes];
    },
  };
  const esc = (value: unknown): string => String(value);
  const source = extractFunction(HTML, "renderAuditDetail");
  const fn = new Function("state", "document", "esc", `return (${source});`)(state, documentShim, esc) as (nodeId: string) => void;
  fn("n1");
  return nodes["audit-layers-list"].innerHTML;
}

describe("dashboard verification truthfulness", () => {
  it("renders a completed owed-L2 node as unverified, including audit detail", () => {
    const state = dashboardState();
    const source = extractFunction(HTML, "displayStatus");
    const displayStatus = new Function("state", `return (${source});`)(state) as (node: DashboardState["nodes"][string]) => string;

    expect(state.badge?.verificationState).toBe("UNVERIFIED");
    expect(displayStatus(state.nodes.n1!)).toBe("unverified");
    const detail = renderAuditDetail(state);
    const llmRow = detail.split("</div>").find((row) => row.includes("llm_judge")) ?? "";
    expect(llmRow).toContain("unverified");
    expect(llmRow).not.toContain("—");
  });

  it("keeps an intentional Layer-2 policy skip distinguishable", () => {
    const state = dashboardState("AUDIT_SKIPPED");
    const source = extractFunction(HTML, "displayStatus");
    const displayStatus = new Function("state", `return (${source});`)(state) as (node: DashboardState["nodes"][string]) => string;

    expect(state.badge?.verificationState).toBe("SKIPPED");
    expect(displayStatus(state.nodes.n1!)).toBe("skipped");
    expect(renderAuditDetail(state)).toContain("skipped");
  });
});
