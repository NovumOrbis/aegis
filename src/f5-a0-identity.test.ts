/**
 * F5 A0 — recorded model identity, read side only.
 *
 * Lifts the REAL shipped identity block out of bin/dashboard.html and runs it
 * over the frozen v14 reference fixtures (f5-a0-identity.fixtures.json,
 * generated from the v9/v11/v13 design models and the read-only C1-R1 log):
 * the 88 reviewer cases, the F-01/F-04/R-01 worker pairing cases, SSI-01..15
 * and MR-01..08. Nothing here starts a CLI or a provider, and nothing writes.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";

const HTML = readFileSync(new URL("../bin/dashboard.html", import.meta.url), "utf8");
const FX = JSON.parse(readFileSync(new URL("./f5-a0-identity.fixtures.json", import.meta.url), "utf8"));

type Ev = Record<string, unknown>;
const BLOCK_START = "// ═══ F5 A0 — MODEL IDENTITY";
const BLOCK_END = "/** Where a layer result came from, so a verdict is always attributable. */";
function blockSource(): string {
  const a = HTML.indexOf(BLOCK_START);
  const b = HTML.indexOf(BLOCK_END, a);
  if (a < 0 || b < 0) throw new Error("F5 A0 identity block not found in dashboard.html");
  return HTML.slice(a, b);
}
function constSource(name: string): string {
  const at = HTML.indexOf(`\nconst ${name} =`);
  if (at < 0) throw new Error(`const ${name} not found in dashboard.html`);
  return HTML.slice(at + 1, HTML.indexOf(";\n", at + 1) + 1);
}
interface Api {
  f5ValidId(v: unknown): boolean;
  reviewerIdentityLines(r: unknown): string[];
  reviewerIdentityBlock(lr: Ev, n: Ev | null, view: Ev | null): string;
  f5ReviewerChip(v: unknown): string;
  f5WorkerPolicyLine(rec: Ev, events: Ev[]): string | null;
  f5ModelRowLines(events: Ev[], e: string, n: string): string[];
  f5PolicyLine(events: Ev[], e: string, n: string): string | null;
  f5InvocationLines(events: Ev[], e: string, n: string): Array<{ call: string; lines: string[] }>;
  f5SelectionSourceLines(events: Ev[], e: string, n: string): string[];
  selectionSourceHtml(events: Ev[], e: string, n: Ev): string;
  projectModelIdentity(events: Ev[], e: string, n: string): { model: string[]; policy: string[]; invocations: unknown[]; selection: string[] };
  f5Lines(lines: string[]): string;
  f5ReviewerRecord(events: Ev[], e: string, n: string, lastSeq: unknown, lr: Ev | null): Ev | null;
  f5ProviderLines(events: Ev[], e: string, n: string): string[];
  f5PlannerGroups(events: Ev[], e: string): Array<{ call: string; lines: string[] }>;
  f5Code(l: string): string;
}
const app: { runId: string | null; events: Ev[] } = { runId: null, events: [] };
const api = new Function("app", [
  constSource("esc"), blockSource(),
  "return { f5ValidId, reviewerIdentityLines, reviewerIdentityBlock, f5ReviewerChip, f5WorkerPolicyLine, f5ModelRowLines,",
  "  f5PolicyLine, f5InvocationLines, f5SelectionSourceLines, selectionSourceHtml, projectModelIdentity, f5Lines, f5Code, f5ReviewerRecord, f5ProviderLines, f5PlannerGroups };",
].join("\n"))(app) as Api;
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#39;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

const CLI = "CLI-reported reviewer model: not recorded (this run predates identity recording)";
const POLICY = "Policy assignment not established from available evidence";
const INDEP = "Reviewer independence not established (only an identical model id string is excluded; the CLI login, endpoint and backend may be shared)";
const AFFIRM = /assigned by policy|policy-assigned|policy-bound|selected by policy|verified reviewer|independent reviewer|answering model:/i;

describe("F5 A0 — reviewer identity (contract §2), 88 frozen cases", () => {
  it("covers the 88 frozen reviewer cases", () => { expect(FX.reviewer.length).toBe(88); });
  for (const c of FX.reviewer as Array<{ id: string; event: Ev; expected: string[] }>) {
    it(`${c.id}: exactly the ordered §2 lines`, () => {
      const got = api.reviewerIdentityLines(c.event);
      expect(got).toEqual(c.expected);
      expect(got.slice(-3)).toEqual([CLI, POLICY, INDEP]);
      expect(got.join("\n").replace(/`[^`]*`/g, "")).not.toMatch(AFFIRM);
    });
  }
  it("C1-R1 reviewer records read the recorded/requested/attempted/assertion lines and nothing more", () => {
    const c1 = (FX.reviewer as Array<{ id: string; expected: string[] }>).filter(c => c.id.startsWith("C1-real"));
    expect(c1.length).toBeGreaterThan(0);
    for (const c of c1) expect(c.expected[0]).toBe("Reviewer model recorded: `claude-opus-4-8`");
  });
});

describe("F5 A0 — reviewer value rules and attribution", () => {
  const R = (x: Ev): Ev => ({ event: "AUDIT_PASS", execution_id: "e1", node_id: "n1", audit_layer: "llm_judge", ...x });
  it("sentinel, malformed and missing values are conservative", () => {
    expect(api.reviewerIdentityLines(R({ reviewer_model: "unavailable" }))[0])
      .toBe("Reviewer model recorded: unknown (the bridge recorded the sentinel `unavailable` after a judge error)");
    for (const bad of [7, null, "", "has space", "x".repeat(129), { a: 1 }, ["m"], "mödel"])
      expect(api.reviewerIdentityLines(R({ reviewer_model: bad }))[0]).toBe("Reviewer model recorded: unknown (malformed value)");
    expect(api.reviewerIdentityLines(R({}))[0]).toBe("Reviewer model not recorded");
    expect(api.reviewerIdentityLines(null)[0]).toBe("Reviewer model not recorded");
  });
  it("requested only with request evidence; otherwise named in reviewer provenance", () => {
    expect(api.reviewerIdentityLines(R({ reviewer_provenance: { reviewer_model_id_attempted: "m-a" } })))
      .toContain("Reviewer model named in reviewer provenance: `m-a` (no request recorded)");
    expect(api.reviewerIdentityLines(R({ reviewer_provenance: { reviewer_model_id_attempted: "m-a", reviewer_model_id_invoked: "m-a" } })))
      .toContain("Reviewer model requested: `m-a`");
  });
  it("foreign execution/node invocation provenance is not used and says so", () => {
    const out = api.reviewerIdentityLines(R({ invocation_provenance: { role: "audit_judge", execution_id: "e2", model_id_attempted: "m-x" } }));
    expect(out).toContain("Invocation provenance in this record names a different execution or node; it is not used");
    expect(out.join("\n")).not.toContain("m-x");
  });
  it("distinct ids get the non-authoritative disclosure in row order", () => {
    const out = api.reviewerIdentityLines(R({ reviewer_model: "m-b", invocation_provenance: { role: "audit_judge", model_id_attempted: "m-c", model_id_invoked: "m-b" } }));
    expect(out).toContain("Recorded reviewer ids differ within this record: `m-b`, `m-c` (none is treated as authoritative)");
  });
  // A0-02: a verdict's identity lines come from the record the verdict came from, never another invocation's.
  const J = (seq: number, x: Ev): Ev => R({ seq, ...x });
  const FB = "Other reviewer provenance fields are not shown: the loaded event history does not establish which record this verdict came from";
  const block = (lr: Ev, view: Ev) => text(api.reviewerIdentityBlock({ layer: "llm_judge", ...lr }, { nodeId: "n1" }, { executionId: "e1", ...view }));
  const A = J(4, { event: "AUDIT_FAIL", reviewer_model: "m-a", reviewer_provenance: { reviewer_model_id_attempted: "m-a", reviewer_model_id_invoked: "m-a" } });
  const B = J(5, { event: "AUDIT_PASS", reviewer_model: "m-b", reviewer_provenance: { reviewer_model_id_attempted: "m-b", reviewer_model_id_invoked: "m-b" } });
  it("snapshot ahead of the replay (verdict B, events only up to A): A's identity is never attached to B", () => {
    app.runId = "e1"; app.events = [A];
    const t = block({ passed: true, reviewerModel: "m-b" }, { lastSeq: 5 });
    expect(t).toContain("Reviewer model recorded: m-b");
    expect(t).toContain(FB);
    expect(t).not.toContain("m-a");
    app.runId = null; app.events = [];
  });
  it("events ahead of the snapshot (a newer llm_judge record is loaded): nothing is bound", () => {
    app.runId = "e1"; app.events = [A, B];
    const t = block({ passed: false, reviewerModel: "m-a" }, { lastSeq: 4 });
    expect(t).toContain("Reviewer model recorded: m-a");
    expect(t).toContain(FB);
    expect(t).not.toContain("m-b");
    expect(t).not.toContain("Reviewer model requested");
    app.runId = null; app.events = [];
  });
  it("live patch: lr moves to a newer same-model record while lastSeq stays at the snapshot — no borrowed provenance", () => {
    const A9 = J(4, { event: "AUDIT_UNVERIFIED", reviewer_model: "claude-opus-4-8",
      reviewer_provenance: { reviewer_model_id_attempted: "claude-opus-4-8", reviewer_model_id_invoked: "claude-opus-4-8" },
      invocation_provenance: { role: "audit_judge", model_id_attempted: "claude-opus-4-8", model_id_invoked: "claude-opus-4-8" } });
    const filler = { event: "NODE_STARTED", execution_id: "e1", node_id: "n2", seq: 6 };
    const B9 = J(9, { event: "AUDIT_UNVERIFIED", reviewer_model: "claude-opus-4-8" });
    app.runId = "e1"; app.events = [A9, filler, B9];
    // the patched lr is B9's (same verdict and model as A9); the snapshot lastSeq is still 6
    expect(api.f5ReviewerRecord(app.events, "e1", "n1", 6, { passed: null, reviewerModel: "claude-opus-4-8" })).toBeNull();
    const t = block({ passed: null, reviewerModel: "claude-opus-4-8" }, { lastSeq: 6 });
    expect(t).toContain(FB);
    for (const s of ["Reviewer model requested", "attempted at adapter entry", "request assertion"]) expect(t).not.toContain(s);
    // the same for FAIL -> FAIL with the same model (re_execute)
    const F1 = J(4, { event: "AUDIT_FAIL", reviewer_model: "m", invocation_provenance: { role: "audit_judge", model_id_attempted: "m" } });
    const F2 = J(9, { event: "AUDIT_FAIL", reviewer_model: "m" });
    expect(api.f5ReviewerRecord([F1, filler, F2], "e1", "n1", 6, { passed: false, reviewerModel: "m" })).toBeNull();
    // once the projection catches up (lastSeq 9), B9 itself is bound
    expect(api.f5ReviewerRecord([A9, filler, B9], "e1", "n1", 9, { passed: null, reviewerModel: "claude-opus-4-8" })).toBe(B9);
    app.runId = null; app.events = [];
  });
  it("same model, different calls: bound by seq, not by model string", () => {
    const A2 = J(4, { event: "AUDIT_PASS", reviewer_model: "m", invocation_provenance: { role: "audit_judge", invocation_call_id: "ca", model_id_attempted: "m-attempt-a" } });
    const B2 = J(5, { event: "AUDIT_PASS", reviewer_model: "m", invocation_provenance: { role: "audit_judge", invocation_call_id: "cb", model_id_attempted: "m-attempt-b" } });
    expect(api.f5ReviewerRecord([A2, B2], "e1", "n1", 5, { passed: true, reviewerModel: "m" })).toBe(B2);
    // a newer loaded record means nothing is bound, even though A2 itself is <= lastSeq
    expect(api.f5ReviewerRecord([A2, B2], "e1", "n1", 4, { passed: true, reviewerModel: "m" })).toBeNull();
    expect(api.f5ReviewerRecord([A2], "e1", "n1", 4, { passed: true, reviewerModel: "m" })).toBe(A2);
    expect(api.f5ReviewerRecord([A2], "e1", "n1", 5, { passed: true, reviewerModel: "m" })).toBeNull();
  });
  it("verdict or reviewer_model disagreement, missing lastSeq, foreign records: not bound", () => {
    expect(api.f5ReviewerRecord([A, B], "e1", "n1", 5, { passed: false, reviewerModel: "m-b" })).toBeNull();
    expect(api.f5ReviewerRecord([A, B], "e1", "n1", 5, { passed: true, reviewerModel: "m-x" })).toBeNull();
    expect(api.f5ReviewerRecord([A, B], "e1", "n1", undefined, { passed: true, reviewerModel: "m-b" })).toBeNull();
    const foreign = [J(5, { execution_id: "e2", reviewer_model: "m-b" }), J(6, { node_id: "n2", reviewer_model: "m-b" }), J(7, { audit_layer: "static", reviewer_model: "m-b" })];
    expect(api.f5ReviewerRecord(foreign, "e1", "n1", 7, { passed: true, reviewerModel: "m-b" })).toBeNull();
  });
  it("AUDIT_SKIPPED is part of the record set, as in the projection", () => {
    const S = J(6, { event: "AUDIT_SKIPPED", reviewer_model: "m-s" });
    expect(api.f5ReviewerRecord([A, B, S], "e1", "n1", 6, { passed: null, reviewerModel: "m-s" })).toBe(S);
    expect(api.f5ReviewerRecord([A, B, S], "e1", "n1", 6, { passed: true, reviewerModel: "m-b" })).toBeNull();
  });
  it("complete replay positive control, and another execution's view never reads loaded events", () => {
    app.runId = "e1"; app.events = [A, B];
    expect(block({ passed: true, reviewerModel: "m-b" }, { lastSeq: 5 })).toContain("Aegis recorded a reviewer request assertion (reviewer provenance): m-b");
    const t2 = text(api.reviewerIdentityBlock({ layer: "llm_judge", passed: true, reviewerModel: "m-b" }, { nodeId: "n1" }, { executionId: "e9", lastSeq: 5 }));
    expect(t2).toContain("Reviewer model recorded: m-b");
    expect(t2).toContain(FB);
    app.runId = null; app.events = [];
  });
  it("trust-panel chip value rules", () => {
    expect(api.f5ReviewerChip("claude-x")).toBe("claude-x");
    expect(api.f5ReviewerChip("unavailable")).toBe("unknown (sentinel unavailable)");
    expect(api.f5ReviewerChip("bad id <b>")).toBe("unknown (malformed value)");
  });
  it("ids render inside <code>, escaped text stays escaped", () => {
    const h = api.f5Lines(["Reviewer model recorded: `m-1`", "Reviewer model recorded: unknown (malformed value)"]);
    expect(h).toContain("<code>m-1</code>");
    expect(api.f5Lines(["<script>`x`"])).toBe("<div>&lt;script&gt;<code>x</code></div>");
    expect(api.f5Code("Invocation `c1`")).toBe("Invocation <code>c1</code>");
    expect(HTML).toContain("<dt>${f5Code('Invocation ' + iv.call)}</dt>");
  });
});

describe("F5 A0 — worker policy-binding rule (F-01 / F-04 / R-01)", () => {
  for (const c of FX.worker as Array<{ id: string; subject: Ev; events: Ev[]; expected: string }>) {
    it(`${c.id}: ${c.expected}`, () => {
      const got = api.f5WorkerPolicyLine(c.subject, c.events);
      const m = c.subject.model as string;
      if (!api.f5ValidId(m)) { expect(got).toBeNull(); return; }
      expect(got).toBe(c.expected === "AFFIRM" ? `Assigned by policy: \`${m}\`` : `Aegis-selected model: \`${m}\` (policy binding not established)`);
    });
  }
  it("C1-R1 starts pair under R-01 (frozen reference result)", () => {
    const c1 = (FX.worker as Array<{ id: string }>).filter(c => c.id.startsWith("C1-real"));
    expect(c1.length).toBeGreaterThan(0);
  });
  it("a terminal record is judged on its own F-04 shape", () => {
    const el = { role: "task_executor", model_id_bound: "m-1", invocation_call_id: "c1", execution_id: "e1", node_id: "n1" };
    const t = { event: "NODE_COMPLETED", execution_id: "e1", node_id: "n1", model: "m-1", invocation_provenance: [el] };
    expect(api.f5WorkerPolicyLine(t, [t])).toBe("Assigned by policy: `m-1`");
    expect(api.f5WorkerPolicyLine({ ...t, invocation_provenance: [{ ...el, model_id_bound: "m-2" }] }, [])).toBe("Aegis-selected model: `m-1` (policy binding not established)");
    expect(api.f5WorkerPolicyLine({ ...t, invocation_provenance: [{ ...el, execution_id: "e2" }] }, [])).toBe("Aegis-selected model: `m-1` (policy binding not established)");
  });
});

describe("F5 A0 — Selection source (SSI-01..15)", () => {
  it("covers SSI-01..15", () => { expect(FX.selection.length).toBe(15); });
  for (const c of FX.selection as Array<{ id: string; desc: string; events: Ev[]; expected: string[] }>) {
    it(`${c.id}: ${c.desc}`, () => {
      expect(api.f5SelectionSourceLines(c.events, "e1", "n1")).toEqual(c.expected);
      expect(api.selectionSourceHtml(c.events, "e1", { nodeId: "n1" })).toBe(api.f5Lines(c.expected));
    });
  }
  it("later-round ids come only from this node's worker provenance", () => {
    const evs = [{ event: "NODE_STARTED", execution_id: "e1", node_id: "n1", invocation_call_id: "c1", model_source: "policy" },
      { event: "NODE_COMPLETED", execution_id: "e1", node_id: "n1", invocation_provenance: [
        { role: "task_executor", invocation_call_id: "c2", execution_id: "e1", node_id: "n1" },
        { role: "audit_judge", invocation_call_id: "j1" }, { role: "task_executor", invocation_call_id: "c9", node_id: "n2" }] }];
    expect(api.f5SelectionSourceLines(evs, "e1", "n1").slice(1)).toEqual(["Selection source (invocation `c2`): not recorded"]);
  });
  it("never reads the overlay modelSource or a POLICY_DECISION", () => {
    const evs = [{ event: "POLICY_DECISION", execution_id: "e1", nodes: { n1: { model: "m", modelSource: "policy" } } }];
    expect(api.f5SelectionSourceLines(evs, "e1", "n1")).toEqual(["Selection source: not recorded"]);
  });
});

describe("F5 A0 — Model row (MR-01..08)", () => {
  it("covers MR-01..08", () => { expect(FX.model_row.length).toBe(8); });
  for (const c of FX.model_row as Array<{ id: string; desc: string; events: Ev[]; expected: string[] }>) {
    it(`${c.id}: ${c.desc}`, () => {
      // the implementation is execution-scoped (stricter than the design model); fixtures carry one execution
      const evs = c.events.map(e => ({ execution_id: "e1", ...e }));
      expect(api.f5ModelRowLines(evs, "e1", "n1")).toEqual(c.expected);
    });
  }
  it("another execution's records never fill the row", () => {
    const evs = [{ event: "NODE_STARTED", execution_id: "e2", node_id: "n1", model: "m-x" },
                 { event: "POLICY_DECISION", execution_id: "e2", nodes: { n1: { model: "cfg" } } }];
    expect(api.f5ModelRowLines(evs, "e1", "n1")).toEqual(["Worker model: not recorded (no NODE_STARTED and no terminal record with a valid model)"]);
  });
});

describe("F5 A0 — per-invocation identity stages (S3 / S4 / spawn / CLI)", () => {
  const el = (cid: string, extra: Ev = {}) => ({ role: "task_executor", invocation_call_id: cid, execution_id: "e1", node_id: "n1", model_id_bound: "m-1", ...extra });
  it("single invocation: requested at adapter entry and the legacy assertion, never as the answering model", () => {
    const evs = [{ event: "NODE_COMPLETED", execution_id: "e1", node_id: "n1", model: "m-1", invocation_provenance: el("c1", { model_id_attempted: "m-1", model_id_invoked: "m-1" }) }];
    expect(api.f5InvocationLines(evs, "e1", "n1")).toEqual([{ call: "`c1`", lines: [
      "Requested at adapter entry: `m-1`",
      "Aegis recorded a request assertion: `m-1` (spawn not recorded)",
      "Spawn not recorded",
      "CLI-reported model: not recorded (this run predates identity recording)",
    ] }]);
  });
  it("multi invocation keeps each call id with its own values", () => {
    const evs = [{ event: "NODE_FAILED", execution_id: "e1", node_id: "n1", invocation_provenance: [
      el("c1", { model_id_attempted: "m-1" }), el("c2", { model_id_attempted: "m-2", model_id_invoked: "m-2" })] }];
    const out = api.f5InvocationLines(evs, "e1", "n1");
    expect(out.map(x => x.call)).toEqual(["`c1`", "`c2`"]);
    expect(out[0]!.lines).toContain("Requested at adapter entry: `m-1`");
    expect(out[0]!.lines.join("\n")).not.toContain("m-2");
    expect(out[1]!.lines).toContain("Aegis recorded a request assertion: `m-2` (spawn not recorded)");
  });
  it("pre-spawn failure (attempted, invoked null) states only the attempt", () => {
    const evs = [{ event: "NODE_FAILED", execution_id: "e1", node_id: "n1", invocation_provenance: el("c1", { model_id_attempted: "m-1", model_id_invoked: null }) }];
    expect(api.f5InvocationLines(evs, "e1", "n1")[0]!.lines).toEqual(["Requested at adapter entry: `m-1`", "Spawn not recorded",
      "CLI-reported model: not recorded (this run predates identity recording)"]);
  });
  it("malformed, sentinel, missing call id, foreign and judge elements", () => {
    const evs = [{ event: "NODE_COMPLETED", execution_id: "e1", node_id: "n1", invocation_provenance: [
      el("", { model_id_attempted: 5 }), el("c2", { model_id_invoked: "unavailable" }), el("c3", { node_id: "n2", model_id_attempted: "m-foreign" }),
      { role: "audit_judge", invocation_call_id: "j1", model_id_attempted: "m-judge" }] },
      { event: "NODE_COMPLETED", execution_id: "e2", node_id: "n1", invocation_provenance: el("c9", { execution_id: "e2", model_id_attempted: "m-other-exec" }) }];
    const out = api.f5InvocationLines(evs, "e1", "n1");
    expect(out.map(x => x.call)).toEqual(["not recorded", "`c2`"]);
    expect(out[0]!.lines[0]).toBe("Requested at adapter entry: unknown (malformed value)");
    expect(out[1]!.lines[0]).toBe("Aegis recorded a request assertion: unknown (the bridge recorded the sentinel `unavailable`)");
    const all = JSON.stringify(out);
    for (const s of ["m-foreign", "m-judge", "m-other-exec"]) expect(all).not.toContain(s);
  });
  it("root, child and unknown contexts: only the asked node's records", () => {
    const evs = [{ event: "NODE_STARTED", execution_id: "e1", node_id: "root", model: "m-root", invocation_call_id: "r1" },
                 { event: "NODE_STARTED", execution_id: "e1", node_id: "child", model: "m-child", invocation_call_id: "k1" }];
    expect(api.projectModelIdentity(evs, "e1", "child").model).toEqual(["Worker model recorded on NODE_STARTED: `m-child`"]);
    expect(api.projectModelIdentity(evs, "e1", "unknown-node").model).toEqual(["Worker model: not recorded (no NODE_STARTED and no terminal record with a valid model)"]);
    expect(api.projectModelIdentity(evs, "e1", "unknown-node").policy).toEqual([]);
    // a model shown from the terminal record carries that record's Policy line
    const term = [{ event: "NODE_STARTED", execution_id: "e1", node_id: "t", invocation_call_id: "c1" },
                  { event: "NODE_COMPLETED", execution_id: "e1", node_id: "t", model: "m-t" }];
    expect(api.projectModelIdentity(term, "e1", "t").policy).toEqual(["Aegis-selected model: `m-t` (policy binding not established)"]);
  });
  it("the projection is read only: inputs are not mutated", () => {
    const evs = [{ event: "NODE_STARTED", execution_id: "e1", node_id: "n1", model: "m-1", invocation_call_id: "c1", model_source: "policy" },
                 { event: "NODE_COMPLETED", execution_id: "e1", node_id: "n1", model: "m-1", invocation_provenance: el("c1", { model_id_attempted: "m-1" }) }];
    const before = JSON.stringify(evs);
    const p = api.projectModelIdentity(evs, "e1", "n1");
    expect(JSON.stringify(evs)).toBe(before);
    expect(p.policy).toEqual(["Assigned by policy: `m-1`"]);
    expect(p.selection).toEqual(["Recorded selection source (invocation `c1`): `policy` (Aegis's recorded label; not evidence of a policy binding)"]);
  });
  it("record ids containing banned words never become affirmatives", () => {
    const evs = [{ event: "NODE_STARTED", execution_id: "e1", node_id: "n1", model: "assigned-by-policy", invocation_call_id: "verified-reviewer" }];
    const p = api.projectModelIdentity(evs, "e1", "n1");
    expect(p.model).toEqual(["Worker model recorded on NODE_STARTED: `assigned-by-policy`"]);
    expect(p.policy).toEqual(["Aegis-selected model: `assigned-by-policy` (policy binding not established)"]);
  });
});

describe("F5 A0 — dashboard surfaces no longer promote identity", () => {
  it("no tier-as-actor narration, no 'scored … by', no 'reviewer X' label, no 'Reviewed by' row", () => {
    expect(HTML).not.toContain("is working on <b>");
    expect(HTML).not.toMatch(/by \$\{esc\(e\.reviewer_model\)\}/);
    expect(HTML).not.toContain("· reviewer ${esc(row.lr.reviewerModel)}");
    expect(HTML).not.toContain("kv.push(['Reviewed by'");
    expect(HTML).not.toContain("${who(e.node_id)} started");
    expect(HTML).not.toContain("<span class=\"t-cap\">Who did this</span>");
    // the configured/overlay tier is never shown as the worker (row, Acting card, DAG card)
    expect(HTML).not.toContain("${tierChip(n.model)");
    expect(HTML).not.toContain("tier = rn && tierOf(rn.model)");
  });
  it("task detail renders identity from the projection, not the overlay model", () => {
    expect(HTML).toContain("projectModelIdentity(s && s.executionId===app.runId ? app.events : [], s && s.executionId, n.nodeId)");
    expect(HTML).not.toContain("<dt>Model</dt><dd class=\"mono sm\">${esc(n.model||'not recorded')}</dd>");
    expect(HTML).toContain("f5Lines(f5ProviderLines(s && s.executionId===app.runId ? app.events : [], s && s.executionId, n.nodeId))");
  });
  it("the identity block reads no run aggregation or verification state", () => {
    const b = blockSource();
    for (const s of ["runEvidence", "evidenceOf", "standingOf", "verificationState", "verification_state", "reasonCode", "modelSource", "costOf"])
      expect(b).not.toContain(s);
  });
});

describe("F5 A0 — Provider row (A0-01 / M-01)", () => {
  const st = (x: Ev): Ev => ({ event: "NODE_STARTED", execution_id: "e1", node_id: "n1", ...x });
  const JUDGE_CAUSE = /judge|bridge recorded|sentinel/i;
  it("absent field or no start: the §8 not-recorded string", () => {
    expect(api.f5ProviderLines([], "e1", "n1")).toEqual(["Provider: not recorded — chosen by the CLI’s own login and settings"]);
    expect(api.f5ProviderLines([st({})], "e1", "n1")).toEqual(["Provider: not recorded — chosen by the CLI’s own login and settings"]);
  });
  it("a recorded value is Aegis's recorded route value, named with its invocation; no cause is inferred", () => {
    for (const v of ["openrouter", "unavailable"]) {
      const out = api.f5ProviderLines([st({ provider: v, invocation_call_id: "c1" }), { event: "AUDIT_PASS", execution_id: "e1", node_id: "n1", audit_layer: "llm_judge" }], "e1", "n1");
      expect(out).toEqual([`Provider recorded on NODE_STARTED (invocation \`c1\`): \`${v}\` (Aegis's recorded value; not evidence of the backend that answered)`]);
      expect(out.join(" ").replace(/`[^`]*`/g, "")).not.toMatch(JUDGE_CAUSE);
    }
  });
  it("present but malformed (number, object, null, empty, prose) reads unknown, not 'not recorded'", () => {
    for (const v of [7, { a: 1 }, null, "", "a provider"])
      expect(api.f5ProviderLines([st({ provider: v })], "e1", "n1")).toEqual(["Provider recorded on NODE_STARTED: unknown (malformed value)"]);
  });
  it("multi invocation: the latest start's own value, never an earlier non-empty one", () => {
    const evs = [st({ provider: "provider-a", invocation_call_id: "c1" }), st({ provider: "provider-b", invocation_call_id: "c2" }), st({ provider: null, invocation_call_id: "c3" })];
    expect(api.f5ProviderLines(evs, "e1", "n1")).toEqual(["Provider recorded on NODE_STARTED (invocation `c3`): unknown (malformed value)"]);
    expect(api.f5ProviderLines([st({ provider: "provider-a" }), st({ invocation_call_id: "c2" })], "e1", "n1")).toEqual(["Provider: not recorded — chosen by the CLI’s own login and settings"]);
  });
  it("another execution or node never fills the row", () => {
    expect(api.f5ProviderLines([st({ execution_id: "e2", provider: "x" }), st({ node_id: "n2", provider: "y" })], "e1", "n1"))
      .toEqual(["Provider: not recorded — chosen by the CLI’s own login and settings"]);
  });
});

describe("F5 A0 — Planner identity (A0-03)", () => {
  // the read-only C1-R1 events carried in the frozen fixture (worker C1 cases hold the full log)
  const C1 = (FX.worker as Array<{ id: string; events: Ev[] }>).find(c => c.id.startsWith("C1-real"))!.events;
  const exec = C1.find(e => e.event === "PLAN_CREATED")!.execution_id as string;
  it("C1-R1: the planner's bound, attempted and asserted ids, with the spawn and CLI limits", () => {
    const g = api.f5PlannerGroups(C1, exec);
    expect(g.length).toBe(1);
    expect(g[0]!.call).toBe("`inv_3dd02a62be98529cfe9cd1d678eb50ec`");
    expect(g[0]!.lines).toEqual([
      "Planner model bound (ROLE_INVOCATION_DECISION): `claude-sonnet-4-6`",
      "Planner model bound (invocation provenance): `claude-sonnet-4-6`",
      "Requested at adapter entry: `claude-sonnet-4-6`",
      "Aegis recorded a request assertion: `claude-sonnet-4-6` (spawn not recorded)",
      "Spawn not recorded",
      "CLI-reported model: not recorded (this run predates identity recording)",
    ]);
  });
  const D = (x: Ev = {}): Ev => ({ event: "ROLE_INVOCATION_DECISION", execution_id: "e1", role: "plan_agent", role_invocation_decision_id: "rid1", model_id_bound: "m-p", ...x });
  const P = (x: Ev = {}): Ev => ({ event: "PLAN_CREATED", execution_id: "e1", role_invocation_decision_id: "rid1",
    invocation_provenance: { role: "plan_agent", execution_id: "e1", invocation_call_id: "pc1", model_id_bound: "m-p", model_id_attempted: "m-p", model_id_invoked: "m-p" }, ...x });
  it("missing records", () => {
    expect(api.f5PlannerGroups([], "e1")).toEqual([{ call: "not recorded", lines: ["Planner model: not recorded"] }]);
    const g = api.f5PlannerGroups([P({ role_invocation_decision_id: undefined, invocation_provenance: undefined })], "e1");
    expect(g[0]!.lines).toEqual(["Planner role invocation decision: not linked on PLAN_CREATED", "Planner invocation provenance: not recorded"]);
  });
  it("foreign execution records and provenance are not used", () => {
    expect(api.f5PlannerGroups([D({ execution_id: "e2" }), P({ execution_id: "e2" })], "e1")).toEqual([{ call: "not recorded", lines: ["Planner model: not recorded"] }]);
    const g = api.f5PlannerGroups([D(), P({ invocation_provenance: { role: "plan_agent", execution_id: "e2", model_id_attempted: "m-x" } })], "e1");
    expect(g[0]!.lines).toContain("Invocation provenance in this record names a different execution; it is not used");
    expect(JSON.stringify(g)).not.toContain("m-x");
  });
  it("conflicting or duplicate decisions are conservative; a worker or judge record is never borrowed", () => {
    const g = api.f5PlannerGroups([D(), D({ model_id_bound: "m-q" }), P(),
      { event: "NODE_STARTED", execution_id: "e1", node_id: "n1", model: "m-worker" }, { event: "ROLE_INVOCATION_DECISION", execution_id: "e1", role: "audit_judge", role_invocation_decision_id: "rid1", model_id_bound: "m-judge" }], "e1");
    expect(g[0]!.lines[0]).toBe("Planner role invocation decision: not established (no unique matching record)");
    expect(JSON.stringify(g)).not.toMatch(/m-worker|m-judge/);
  });
  it("ids that differ within a record get the non-authoritative note; malformed values read unknown", () => {
    const g = api.f5PlannerGroups([D({ model_id_bound: "m-p" }), P({ invocation_provenance: { role: "plan_agent", invocation_call_id: "pc1", model_id_attempted: "m-r", model_id_invoked: 5 } })], "e1");
    expect(g[0]!.lines).toContain("Aegis recorded a request assertion: unknown (malformed value)");
    expect(g[0]!.lines).toContain("Recorded planner ids differ within this record: `m-p`, `m-r` (none is treated as authoritative)");
  });
  it("multiple plans keep their own calls; an unlinked decision is shown separately", () => {
    const g = api.f5PlannerGroups([D(), P(), D({ role_invocation_decision_id: "rid2", model_id_bound: "m-z" })], "e1");
    expect(g.map(x => x.call)).toEqual(["`pc1`", "not recorded"]);
    expect(g[1]!.lines).toEqual(["Planner model bound (ROLE_INVOCATION_DECISION): `m-z` (no PLAN_CREATED records this invocation)"]);
  });
  it("the trust panel renders the planner section from the projection", () => {
    expect(HTML).toContain("Planner — recorded model identity");
    expect(HTML).toContain("f5PlannerGroups(s && s.executionId===app.runId ? app.events : [], s && s.executionId)");
  });
});
