/**
 * V1 Slice 3 — the Dashboard's Profile, delegation and project-check display,
 * exercised through the page's real application script (only DOM and network
 * replaced), from audit events alone. Every statement it makes must be a record
 * or a labelled permission; fixture behaviour never reads as real qualification.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- the page script's state is read untyped. */
import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { runInNewContext } from "node:vm";

const HTML = readFileSync(new URL("../bin/dashboard.html", import.meta.url), "utf8");

function page() {
  const source = [...HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)][1]?.[1];
  if (!source) throw new Error("dashboard application script was not found");
  const element = (id: string): Record<string, unknown> => ({
    id, innerHTML: "", textContent: "",
    classList: { add() {}, remove() {}, contains() { return false; } },
    querySelector() { return null; }, querySelectorAll() { return []; }, setAttribute() {}, focus() {},
  });
  const document = {
    activeElement: null, documentElement: element("document-element"),
    addEventListener() {}, getElementById(id: string) { return element(id); }, querySelector() { return null; }, querySelectorAll() { return []; },
  };
  const location = { href: "http://127.0.0.1:4317/", hash: "#/" };
  const context: Record<string, unknown> = {
    console, document, location, navigator: { maxTouchPoints: 0 },
    window: { location, addEventListener() {}, matchMedia() { return { matches: false }; } },
    URL, Date, Error, JSON, Map, Set, Object, Array, Math, Number, String, RegExp, Promise, Uint8Array,
    crypto: globalThis.crypto, encodeURIComponent, decodeURIComponent, isFinite,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    requestAnimationFrame() { return 1; }, cancelAnimationFrame() {}, setTimeout, clearTimeout,
  };
  const application = source.replace(/\nboot\(\);\s*$/, "\n");
  runInNewContext(`${application}\nthis.__t = { app, delegationRecords, delegationSection, profileRows, projectCheckRecords, projectChecksSection, collaborationPanel, narrate, actorLane, EVENT_TONE, policyGrants };`, context);
  return context.__t as Record<string, any>;
}

const T = page();
const X = "exec_ui";
const text = (html: string): string => html.replace(/<\/?code>/g, "").replace(/<[^>]+>/g, " ").replace(/&[a-z]+;|&#\d+;/g, (m) => ({ "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" } as Record<string, string>)[m] ?? m).replace(/\s+/g, " ");

const grant = {
  maxDepth: 1, maxPerInvocation: 2, maxConcurrent: 1, timeoutMs: 120000,
  nodes: { n1: ["codex", "deepseek-acp"] },
  targets: { codex: { modelId: "gpt-5-codex", modelTier: "sonnet" }, "deepseek-acp": { modelId: "deepseek-chat", modelTier: "sonnet" } },
};
const policy = (extra: Record<string, unknown> = {}) => ({ event: "POLICY_DECISION", execution_id: X, seq: 1, nodes: {}, delegation: grant, ...extra });
const admitted = (over: Record<string, unknown> = {}) => ({
  event: "DELEGATION_ADMITTED", execution_id: X, seq: 10, parent_node_id: "n1", parent_harness: "claude", target_harness: "codex",
  target_model_id: "gpt-5-codex", delegation_index: 1, depth: 1, child_invocation_call_id: "inv_child1", parent_invocation_call_id: "inv_parent1", task_bytes: 64, ...over,
});
const settled = (over: Record<string, unknown> = {}) => ({
  event: "DELEGATION_SETTLED", execution_id: X, seq: 11, parent_node_id: "n1", child_invocation_call_id: "inv_child1",
  target_harness: "codex", outcome: "completed", termination: "not_applicable", result_sha256: "a".repeat(64), result_bytes: 99, ...over,
});

describe("delegation on a task", () => {
  const section = (events: any[], nodeId = "n1") => T.delegationSection(events, X, { nodeId });

  it("shows what the plan permitted, the target model, the outcome and the result digest as a record", () => {
    const html = section([policy(), admitted(), settled()]);
    const t = text(html);
    expect(t).toContain("The approved plan let this task hand a text-only task to: Codex (gpt-5-codex), DeepSeek (ACP) (deepseek-chat)");
    expect(t).toContain("This shows what was permitted, not what happened");
    expect(t).toContain("Claude Code → Codex (gpt-5-codex)");
    expect(t).toContain("answered");
    expect(t).toContain("sha256 aaaaaaaaaaaaaaaa…");
    expect(t).toContain("not a statement that it is correct");
    expect(t).toContain("Child invocation inv_child1 · parent invocation inv_parent1");
    expect(t).toContain("no tools and no access to the workspace");
  });

  it("never reports an unconfirmed stop as an exit", () => {
    const t = text(section([policy(), admitted(), settled({ outcome: "timed_out", termination: "unknown", result_sha256: undefined, error_code: "child_timed_out" })]));
    expect(t).toContain("timed out");
    expect(t).toContain("its exit was NOT confirmed");
    expect(t).not.toContain("seen to exit");
    const ok = text(section([policy(), admitted(), settled({ outcome: "cancelled", termination: "confirmed", result_sha256: undefined })]));
    expect(ok).toContain("stopped by cancellation");
    expect(ok).toContain("the child process was seen to exit");
  });

  it("says plainly when a delegation has no settlement, and refuses to pick between two", () => {
    expect(text(section([policy(), admitted()]))).toContain("no settlement recorded");
    expect(text(section([policy(), admitted(), settled(), settled({ seq: 12 })]))).toContain("none is treated as authoritative");
  });

  it("shows a refusal as nothing run, with its code", () => {
    const t = text(section([policy(), { event: "DELEGATION_REFUSED", execution_id: X, seq: 5, parent_node_id: "n1", parent_harness: "claude", refusal_code: "limit_exceeded", reason: "at most 2 delegations per invocation", requested_target: "codex" }]));
    expect(t).toContain("limit_exceeded");
    expect(t).toContain("at most 2 delegations per invocation");
    expect(t).toContain("nothing was run and nothing was substituted");
  });

  it("has no section for a task with no grant and no records, and never invents authorization", () => {
    expect(section([policy()], "n2")).toBe("");
    expect(section([], "n1")).toBe("");
    const t = text(section([admitted(), settled()]));
    expect(t).toContain("not in the approved plan");
    expect(t).not.toContain("The approved plan let this task");
  });

  it("ignores another execution's and another task's records", () => {
    const html = section([policy(), admitted({ execution_id: "exec_other" }), admitted({ parent_node_id: "n9", child_invocation_call_id: "inv_x" })]);
    expect(text(html)).toContain("none recorded for this task");
  });

  it("escapes everything a record can carry", () => {
    const html = section([policy(), { event: "DELEGATION_REFUSED", execution_id: X, seq: 5, parent_node_id: "n1", refusal_code: "malformed_request", reason: "<img src=x onerror=alert(1)>", requested_target: "<script>x</script>" }]);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script>x");
    expect(html).toContain("&lt;img");
  });
});

describe("Profile, harness and qualification rows", () => {
  const rows = (n: any, events: any[] = []) => Object.fromEntries(T.profileRows(events, X, n).map(([k, v]: [string, string]) => [k, v]));
  it("Codex and DeepSeek are Text/Consult only; neither is shown as qualified", () => {
    const codex = rows({ nodeId: "n1", harness: "codex" });
    expect(codex["Profile"]).toContain("Text/Consult");
    expect(codex["Qualification"]).toContain("No real-harness qualification is recorded");
    const ds = rows({ nodeId: "n1", harness: "deepseek-acp" });
    expect(ds["Qualification"]).toContain("a real DeepSeek Text/Consult configuration is unavailable");
    expect(ds["Harness"]).toContain("DeepSeek (ACP)");
    for (const r of [codex, ds]) expect(JSON.stringify(r)).not.toMatch(/qualified for|is qualified|real-qualified/);
  });
  it("Claude's Profile comes only from the recorded permissions", () => {
    const nodes = (flags: Record<string, boolean>) => [{ event: "POLICY_DECISION", execution_id: X, nodes: { n1: { allowFileWrite: false, allowShell: false, allowNetwork: false, allowGitOps: false, ...flags } } }];
    expect(rows({ nodeId: "n1", harness: "claude" }, nodes({}))["Profile"]).toContain("Text/Consult or Review");
    expect(rows({ nodeId: "n1", harness: "claude" }, nodes({ allowFileWrite: true }))["Profile"]).toContain("Implement-capable");
    expect(rows({ nodeId: "n1", harness: "claude" }, nodes({ allowShell: true }))["Profile"]).toContain("Project Check-capable");
    expect(rows({ nodeId: "n1", harness: "claude" }, [])["Profile"]).toBe("not recorded");
  });
  it("a task with no recorded harness says so", () => {
    const r = rows({ nodeId: "n1" });
    expect(r["Harness"]).toBe("not recorded");
    expect(r["Profile"]).toBe("not recorded");
  });
});

describe("project checks", () => {
  const authorized = (checks: any[]) => ({ event: "POLICY_DECISION", execution_id: X, seq: 1, nodes: {}, project_checks: checks });
  const started = (id: string, over: Record<string, unknown> = {}) => ({ event: "PROJECT_CHECK_STARTED", execution_id: X, seq: 20, check_id: id, argv: ["node", "--test"], ...over });
  const completed = (id: string, over: Record<string, unknown> = {}) => ({ event: "PROJECT_CHECK_COMPLETED", execution_id: X, seq: 21, check_id: id, outcome: "passed", exit_code: 0, duration_ms: 1500, termination: "not_applicable", output_bytes: 12, output_sha256: "b".repeat(64), output_head: "ok 1 - works", ...over });
  const section = (events: any[]) => T.projectChecksSection(events, X);

  it("shows the authorized command, the observed exit status and bounded output, with the limits of the claim", () => {
    const html = section([authorized([{ id: "unit", argv: ["node", "--test"], timeoutMs: 120000 }]), started("unit"), completed("unit")]);
    const t = text(html);
    expect(t).toContain("Authorized by the approved plan as exact programs and arguments — no shell");
    expect(t).toContain("unit passed · exit 0");
    expect(t).toContain("node --test");
    expect(t).toContain("ok 1 - works");
    expect(t).toContain("it does not change any task’s review result");
    expect(t).toContain("a pass does not show the work is correct beyond what the command tests");
  });
  it("a failure, a timeout, an unconfirmed stop and a refused program are each shown as what they are", () => {
    const t = text(section([authorized([{ id: "a", argv: ["x"] }, { id: "b", argv: ["y"] }, { id: "c", argv: ["z"] }]),
      completed("a", { outcome: "failed", exit_code: 2 }),
      completed("b", { outcome: "timed_out", exit_code: null, signal: "SIGTERM", termination: "unknown" }),
      completed("c", { outcome: "identity_mismatch", exit_code: null })]));
    expect(t).toContain("a failed · exit 2");
    expect(t).toContain("b timed out");
    expect(t).toContain("signal SIGTERM");
    expect(t).toContain("exit NOT confirmed");
    expect(t).toContain("c refused: the approved program no longer matches");
  });
  it("an authorized check that never ran is stated, not omitted or shown as passing", () => {
    expect(text(section([authorized([{ id: "unit", argv: ["node"] }])]))).toContain("authorized, not yet run");
    expect(text(section([authorized([{ id: "unit", argv: ["node"] }]), { event: "EXECUTION_COMPLETED", execution_id: X }]))).toContain("authorized, not run");
    expect(text(section([authorized([{ id: "unit", argv: ["node"] }]), { event: "PROJECT_CHECK_SKIPPED", execution_id: X, check_id: "unit", reason: "cancellation_requested" }]))).toContain("skipped");
    expect(text(section([authorized([{ id: "unit", argv: ["node"] }]), started("unit")]))).toContain("started — no result recorded");
  });
  it("records with no recorded authorization say so; nothing at all shows nothing", () => {
    expect(text(section([started("unit"), completed("unit")]))).toContain("the approved plan’s authorization is not recorded");
    expect(section([])).toBe("");
    expect(section([completed("unit", { execution_id: "exec_other" })])).toBe("");
  });
  it("says Aegis ran the check and names the workspace and the tasks that could have written to it", () => {
    const subject = { workspace: "/work/proj", workspace_writers: [{ node_id: "n1", node_type: "implement", harness: "codex", model: "gpt-5-codex" }], basis: "x" };
    const t = text(section([authorized([{ id: "unit", argv: ["node"] }]), started("unit", { executed_by: "aegis", subject }), completed("unit", { executed_by: "aegis", subject })]));
    expect(t).toContain("Run by Aegis, not by a model");
    expect(t).toContain("/work/proj");
    expect(t).toContain("n1 (Codex, gpt-5-codex)");
    expect(t).toContain("the check itself did not come from them");
  });
  it("states when no task could write, and when the writers are not recorded; escapes recorded names", () => {
    const none = text(section([completed("unit", { subject: { workspace: "/w", workspace_writers: [] } })]));
    expect(none).toContain("No completed task was approved to write files.");
    expect(text(section([completed("unit", { subject: { workspace: "/w" } })]))).toContain("Which tasks could have written to it is not recorded.");
    expect(text(section([completed("unit")]))).not.toContain("Run by Aegis");
    const html = section([completed("unit", { subject: { workspace: "<i>w</i>", workspace_writers: [{ node_id: "<b>n</b>", harness: "claude", model: null }] } })]);
    expect(html).not.toContain("<i>w</i>");
    expect(html).not.toContain("<b>n</b>");
  });
  it("escapes the command and the output", () => {
    const html = section([authorized([{ id: "unit", argv: ["<b>x</b>"] }]), completed("unit", { output_head: "<script>alert(1)</script>" })]);
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<b>x</b>");
  });
});

describe("run-level collaboration panel and the activity timeline", () => {
  it("is empty for a run with no delegation or checks", () => {
    T.app.events = [policy({ delegation: undefined })];
    expect(T.collaborationPanel({ executionId: X, nodes: {} })).toBe("");
  });
  it("summarises delegations by what was recorded", () => {
    T.app.events = [policy(), admitted(), settled(), admitted({ seq: 12, delegation_index: 2, child_invocation_call_id: "inv_child2" }),
      settled({ seq: 13, child_invocation_call_id: "inv_child2", outcome: "failed" }),
      { event: "DELEGATION_REFUSED", execution_id: X, seq: 14, parent_node_id: "n1", refusal_code: "limit_exceeded" }];
    const t = text(T.collaborationPanel({ executionId: X, nodes: { n1: { name: "Write summary" } } }));
    expect(t).toContain("lets 1 task hand bounded text tasks to another harness (Write summary)");
    expect(t).toMatch(/Delegated\s+2/);
    expect(t).toMatch(/Answered\s+1/);
    expect(t).toMatch(/Failed, timed out or stopped\s+1/);
    expect(t).toMatch(/Refused\s+1/);
  });
  it("narrates the new events without inventing outcomes", () => {
    const st = { nodes: { n1: { name: "Write summary" } } };
    expect(text(T.narrate(admitted(), st))).toContain("Write summary (Claude Code) delegated a text task to Codex");
    expect(text(T.narrate(settled({ outcome: "timed_out", termination: "unknown" }), st))).toContain("timed out — the child was told to stop, but its exit was NOT confirmed");
    expect(text(T.narrate({ event: "DELEGATION_REFUSED", refusal_code: "target_not_granted", parent_node_id: "n1" }, st))).toContain("Nothing was run");
    expect(text(T.narrate({ event: "PROJECT_CHECK_COMPLETED", check_id: "unit", outcome: "failed", exit_code: 4 }, st))).toContain("Project check unit failed (exit 4)");
    expect(text(T.narrate({ event: "PROJECT_CHECK_COMPLETED", check_id: "unit", outcome: "novel" }, st))).toContain("novel");
    expect(T.actorLane({ event: "PROJECT_CHECK_COMPLETED" })).toBe("check");
    expect(T.actorLane({ event: "DELEGATION_REFUSED" })).toBe("policy");
    expect(T.EVENT_TONE("PROJECT_CHECK_COMPLETED")).toBe("g-check");
  });
});
