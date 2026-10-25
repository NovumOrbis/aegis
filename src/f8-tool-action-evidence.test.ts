/**
 * F8 — tool action evidence truthfulness (read side).
 *
 * Aegis records which tools a task was permitted to use, the returned response
 * text, text-pattern checks over it and (for planVersion 3 implement nodes) the
 * declared files captured at completion and, for workers since the F8 ledger,
 * the CLI-reported tool calls (see f8-tool-ledger.test.ts). It records no command or
 * result. These tests pin that no first-party surface presents a worker's or
 * reviewer's words, or a text-pattern check, as an observed action. They lift
 * the REAL shipped functions out of bin/dashboard.html and read the exported
 * skill files.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";

const HTML = readFileSync(new URL("../bin/dashboard.html", import.meta.url), "utf8");
const REPLAY = readFileSync(new URL("../skills/replay/SKILL.md", import.meta.url), "utf8");
const REPORT = readFileSync(new URL("../skills/audit-report/SKILL.md", import.meta.url), "utf8");

function fnSource(name: string): string {
  const start = HTML.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found in dashboard.html`);
  const end = HTML.indexOf("\n}\n", start);
  if (end < 0) throw new Error(`could not find the end of ${name}`);
  return HTML.slice(start, end + 2);
}
function constSource(name: string): string {
  const at = HTML.indexOf(`\nconst ${name} =`);
  if (at < 0) throw new Error(`const ${name} not found in dashboard.html`);
  return HTML.slice(at + 1, HTML.indexOf(";\n", at + 1) + 1);
}

type LayerResult = Record<string, unknown>;
const verdict = new Function([
  constSource("esc"), fnSource("issueRow"), fnSource("verdictDetail"), "return verdictDetail;",
].join("\n"))() as (lr: LayerResult) => string;
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&[a-z#0-9]+;/g, " ").replace(/\s+/g, " ");

// A claim that executed something, as a worker or reviewer might write it.
const CLAIM = "Ran npm test: 12 passed. Checked per git status ✓";
const OBSERVED = /\b(observed|executed|ran)\b[^.]*\b(tests?|command)\b[^.]*\b(passed|succeeded)\b/i;

describe("F8-R1 — static checks read as text patterns, never as observed execution", () => {
  for (const id of ["has_result", "mentions_file", "has_findings", "has_summary", "non_empty", "min_length", "no_errors"]) {
    it(`${id} carries what it matched in the response`, () => {
      const t = text(verdict({ layer: "static", passed: true, checksPassed: [id] }));
      expect(t).toContain(id);
      expect(t).toMatch(new RegExp(`${id} \\([^)]*response`));
      expect(t).toContain("Text patterns in the returned response only");
      expect(t).toMatch(/not that any file, command or test it mentions was observed/);
    });
  }
  it("has_result is pass/fail wording, not a test run", () => {
    const t = text(verdict({ layer: "static", passed: true, checksPassed: ["non_empty", "has_result"] }));
    expect(t).toContain("has_result (the response contains a word such as pass, fail, ok or error, or ✓/✗)");
    expect(t).not.toMatch(/tests? (ran|passed|were run)/i);
  });
  it("failed checks are glossed the same way", () => {
    const t = text(verdict({ layer: "static", passed: false, checksFailed: ["has_result"] }));
    expect(t).toContain("Failed");
    expect(t).toContain("has_result (the response contains a word such as pass, fail, ok or error, or ✓/✗)");
  });
  it("glosses state the matched pattern, not a semantic result (F8R1-03)", () => {
    const t = text(verdict({ layer: "static", passed: true, checksPassed: ["mentions_file", "has_findings", "has_summary"] }));
    expect(t).toContain("mentions_file (the response contains a file-extension pattern such as .ts or .js)");
    expect(t).toContain("has_findings (the response contains a word such as found, issue, concern or recommend)");
    expect(t).toContain("has_summary (the response contains a word such as summary, result, complete or done)");
    expect(t).not.toMatch(/names a file path|contains findings|contains a summary/);
  });
  it("an unknown check id is shown as recorded, without an invented gloss", () => {
    const t = text(verdict({ layer: "static", passed: true, checksPassed: ["custom_x"] }));
    expect(t).toContain("custom_x");
    expect(t).not.toContain("custom_x (");
  });
  it("a layer with no checks gets no check note", () => {
    expect(text(verdict({ layer: "consistency", passed: true }))).not.toContain("What these checks read");
  });
});

describe("F8-R3 — review-model findings are its judgment, not an observation", () => {
  it("a judge finding that claims execution is framed as the tool-less model's judgment", () => {
    const t = text(verdict({ layer: "llm_judge", passed: false, reason: CLAIM, reviewerModel: "m" }));
    expect(t).toContain(CLAIM.replace(/✓/, "✓"));
    expect(t).toContain("About this finding");
    expect(t).toContain("runs without tools");
    expect(t).toContain("not an observation of any command or test being run");
  });
  it("judge issues alone also carry the framing", () => {
    const t = text(verdict({ layer: "llm_judge", passed: false, issues: [{ severity: "major", description: CLAIM }] }));
    expect(t).toContain("About this finding");
  });
  it("the note sits with the model's own finding, before any Aegis remediation row (F8R1-02)", () => {
    const t = text(verdict({ layer: "llm_judge", passed: false, reason: CLAIM, remediationAction: "human_required", remediationReason: "r" }));
    expect(t.indexOf("About this finding")).toBeGreaterThan(t.indexOf("Finding"));
    expect(t.indexOf("About this finding")).toBeLessThan(t.indexOf("Recommended remediation"));
  });
  it("a judge pass with no finding adds nothing", () => {
    expect(text(verdict({ layer: "llm_judge", passed: true, overallScore: 95 }))).not.toContain("About this finding");
  });
  it("a deterministic consistency issue is not attributed to the review model", () => {
    const t = text(verdict({ layer: "consistency", passed: false, issues: [{ severity: "minor", description: "x" }] }));
    expect(t).not.toContain("review model");
  });
});

describe("F8R1-02 — a remediation is a recorded recommendation, never an applied fix", () => {
  const AUTO = "Auto-fixed 1 static check(s) and 0 minor LLM issue(s).";
  it("an 'Auto-fixed' note is quoted as the recorded note and qualified", () => {
    const t = text(verdict({ layer: "static", passed: false, checksFailed: ["has_result"], remediationAction: "auto_fix", remediationReason: AUTO }));
    expect(t).toContain("Recommended remediation");
    expect(t).toContain(`auto fix — recorded note: “${AUTO}”`);
    expect(t).toContain("(a recorded recommendation; no applied fix is recorded)");
    expect(t).not.toMatch(/Remediation auto fix — Auto-fixed/);
  });
  it("every remediation carries the qualifier", () => {
    for (const a of ["auto_fix", "re_execute", "human_required"]) {
      expect(text(verdict({ layer: "llm_judge", passed: false, remediationAction: a }))).toContain("no applied fix is recorded");
    }
  });
});

describe("F8R1-01 — recorded capability flags, from the run's own POLICY_DECISION", () => {
  const caps = new Function([fnSource("recordedCapabilities"), "return recordedCapabilities;"].join("\n"))() as
    (events: unknown[], id: string) => Record<string, boolean> | null;
  const pd = (nodes: unknown) => ({ event: "POLICY_DECISION", nodes });
  const flags = (v: boolean) => ({ allowFileWrite: v, allowShell: v, allowNetwork: v, allowGitOps: v });
  it("reads the four flags for the task (C1-R1 n2: all no)", () => {
    expect(caps([pd({ n2: { ...flags(false), nodeType: "review" } })], "n2")).toEqual({ fileWrite: false, shell: false, network: false, gitOps: false });
  });
  it("the latest decision naming the task wins", () => {
    expect(caps([pd({ n1: flags(false) }), pd({ n1: { ...flags(false), allowShell: true } })], "n1")).toMatchObject({ shell: true });
  });
  it("absent, other-task, malformed or partial flags are not recorded (null), never defaulted", () => {
    expect(caps([], "n1")).toBeNull();
    expect(caps([pd({ n2: flags(false) })], "n1")).toBeNull();
    expect(caps([pd([flags(false)])], "0")).toBeNull();
    expect(caps([pd({ n1: { allowFileWrite: false, allowShell: "no", allowNetwork: false, allowGitOps: false } })], "n1")).toBeNull();
    expect(caps([pd({ n1: { allowFileWrite: false } })], "n1")).toBeNull();
    expect(caps([pd({ n1: flags(true) }), pd({ n1: { allowShell: true } })], "n1")).toBeNull();
  });
  it("the task panel shows the flags only from the shown run, else 'not recorded for this task'", () => {
    const ctx = fnSource("ctxPanel");
    expect(ctx).toContain("recordedCapabilities(s && s.executionId===app.runId ? app.events : [], n.nodeId)");
    expect(ctx).toContain("not recorded for this task");
    expect(ctx).toContain("<dt>Permitted</dt>");
  });
});

describe("F8R1-06 — activity narration qualifies static checks", () => {
  it("a static AUDIT_PASS reads as text checks on the response", () => {
    expect(fnSource("narrate")).toContain("e.audit_layer==='static'?' (text checks on the response)':''");
  });
});

describe("F8-R2 — a worker's recorded output is its own report", () => {
  const harness = () => new Function([
    "const app = { outputFor:'n2', output:" + JSON.stringify(CLAIM) + ", outputDone:true };",
    constSource("esc"), fnSource("recordedOutputSection"), "return { app, recordedOutputSection };",
  ].join("\n"))() as { app: Record<string, unknown>; recordedOutputSection: (n: unknown) => string };

  it("the claim is shown verbatim, labelled as the worker's report and as a claim", () => {
    const t = text(harness().recordedOutputSection({ nodeId: "n2" }));
    expect(t).toContain("Recorded output");
    expect(t).toMatch(/the worker\S+s own report/);
    expect(t).toContain("Ran npm test: 12 passed");
    expect(t).toContain("is a claim, not execution evidence");
    expect(t).toMatch(/The Tool use row shows what the worker CLI\S+s own transcript recorded, if anything\./);
    // Aegis's own copy (everything except the quoted claim) never asserts execution.
    expect(t.replace(CLAIM, "")).not.toMatch(OBSERVED);
  });
  it("the label holds while loading and when nothing was recorded", () => {
    const h = harness();
    h.app.output = "";
    expect(text(h.recordedOutputSection({ nodeId: "n2" }))).toContain("is a claim, not execution evidence");
    h.app.outputDone = false;
    expect(text(h.recordedOutputSection({ nodeId: "n2" }))).toContain("Loading the recorded output");
  });
  it("live output for a running task carries the same framing", () => {
    const ctx = fnSource("ctxPanel");
    const live = ctx.slice(ctx.indexOf("Live output"), ctx.indexOf("Live output") + 600);
    expect(live).toContain("is a claim, not execution evidence");
    expect(live).toContain("Tool calls, where recorded, appear in the Tool use row once the task finishes.");
  });
});

describe("F8-R4 — absent tool-use evidence is shown as not recorded", () => {
  const cell = new Function([constSource("esc"), fnSource("toolUseCell"), "return toolUseCell;"].join("\n"))() as (n: unknown) => string;
  it("the task panel's Tool use row is the ledger cell", () => {
    expect(fnSource("ctxPanel")).toContain("<dt>Tool use</dt><dd>${toolUseCell(n)}</dd>");
  });
  it("no ledger (all historical runs) → not recorded, with the unknown tone", () => {
    for (const n of [{}, { toolActivity: { state: "not_recorded" } }, { toolActivity: "x" }, null]) {
      const h = cell(n);
      expect(h).toContain('chip unk">not recorded');
      expect(text(h)).toContain("Aegis records no tool call, shell command or tool result for this task.");
      expect(h).not.toMatch(/permitted to use/);
    }
  });
  const view = (o: Record<string, unknown>) => ({ toolActivity: { reasons: [], totalInvocations: 1, recordedInvocations: 1, callCount: 0, outsideEnvelopeCount: 0, calls: [], ...o } });
  it("recorded → the CLI transcript's calls, each result, and the source line (not an OS trace)", () => {
    const t = text(cell(view({ state: "recorded", callCount: 3, outsideEnvelopeCount: 2, deniedCount: 1, notListedCount: 1,
      calls: [{ tool: "Read", result: "ok", envelope: "allowed", outsideEnvelope: false },
        { tool: "Bash", result: "error", envelope: "denied", outsideEnvelope: true },
        { tool: "Grep", result: "ok", envelope: "not_listed", outsideEnvelope: true }] })));
    expect(t).toContain("3 tool calls in the CLI transcript");
    expect(t).toContain("1 explicitly denied by the envelope the CLI was given");
    expect(t).toContain("1 not on the allow-list given to the CLI");
    expect(t).toContain("Read · returned");
    expect(t).toContain("Bash · returned an error · explicitly denied");
    expect(t).toContain("Grep · returned · not on the allow-list");
    expect(t).toContain("may still be one the CLI permits by default");
    expect(t).toContain("unsalted digests");
    expect(t).toContain("not an OS trace");
    expect(t).toContain("not what they did");
    expect(t).not.toMatch(/\b(passed|succeeded|verified|executed)\b/i);
  });
  it("recorded with zero calls says the transcript lists none (the CLI's account)", () => {
    const t = text(cell(view({ state: "recorded" })));
    expect(t).toContain("0 tool calls in the CLI transcript");
    expect(t).toContain("The transcript lists no tool calls.");
  });
  it("unavailable → transcript not available with the reason, never zero calls", () => {
    const t = text(cell(view({ state: "unavailable", reasons: ["timeout"], recordedInvocations: 0 })));
    expect(t).toContain("transcript not available");
    expect(t).toContain("the worker call timed out — this is not zero tool calls.");
    expect(t).not.toMatch(/0 tool calls/);
  });
  it("tool names and unknown reasons are escaped", () => {
    const h = cell(view({ state: "unavailable", reasons: ["<img src=x onerror=alert(1)>"], recordedInvocations: 1, totalInvocations: 2,
      calls: [{ tool: "<script>x</script>", result: "ok", envelope: "denied", outsideEnvelope: true }], callCount: 1, outsideEnvelopeCount: 1, deniedCount: 1 }));
    expect(h).not.toContain("<script>");
    expect(h).not.toContain("<img");
    expect(h).toContain("&lt;script&gt;");
  });
  it("long lists are capped with a count of the rest", () => {
    const calls = Array.from({ length: 60 }, () => ({ tool: "Read", result: "ok", outsideEnvelope: false }));
    expect(text(cell(view({ state: "recorded", callCount: 60, calls })))).toContain("… 10 more");
  });
  it("the policy envelope sentence is kept (permission, not usage)", () => {
    expect(fnSource("ctxPanel")).toContain("The exact worker tool envelope is not shown here");
  });
});

describe("F8-R5 — /aegis:replay reconstructs only what the log records", () => {
  it("no invented tool list, and every node's tool use is 'not recorded'", () => {
    expect(REPLAY).not.toMatch(/Tools: Read, WebSearch/);
    expect(REPLAY).toContain("Tool use: not recorded");
    expect(REPLAY).toMatch(/never fill a field from\s+what a model said it did/);
    expect(REPLAY).toMatch(/Never print a command or test result as having run because a call is listed/);
    expect(REPLAY).toMatch(/digest only — never describe what a tool did, its arguments or its output/);
    expect(REPLAY).toMatch(/transcript not available\s+\(<reason>\) — not zero calls/);
  });
  it("capability flags are printed as recorded, never as an invented read permission", () => {
    expect(REPLAY).not.toMatch(/file read only/);
    expect(REPLAY).toContain("Permitted: file write no, shell no, network no, git no (POLICY_DECISION)");
    expect(REPLAY).toMatch(/"permissions\s+not recorded" when absent/);
  });
  it("review-model words and remediation notes are not actions", () => {
    expect(REPLAY).toMatch(/the review model runs\s+without tools/);
    expect(REPLAY).toMatch(/no applied fix is recorded/);
  });
  it("output preview is a claim and static checks are text patterns", () => {
    expect(REPLAY).toContain("Worker's report (claim, not execution evidence)");
    expect(REPLAY).toMatch(/`has_result` means the response contains pass\/fail\s+wording, not\s+that tests ran/);
  });
  it("no approval is read from approved_by (WP-3 F1)", () => {
    expect(REPLAY).not.toMatch(/Approved by: human/);
    expect(REPLAY).toMatch(/`PLAN_CREATED\.approved_by` is a legacy marker/);
    expect(REPLAY).toMatch(/whatever its value, is\s+never an approval/);
    expect(REPLAY).toContain('`"automation"` → an\n  automated action');
    expect(REPLAY).toContain("Approver: identity not established");
  });
  it("the description no longer promises a reconstruction of what happened", () => {
    expect(REPLAY).not.toMatch(/reconstruction of what happened/);
  });
});

describe("F8-R6 — /aegis:audit-report never reports a claimed action as having happened", () => {
  it("states the tool-action rule and the artifact-capture boundary", () => {
    expect(REPORT).toMatch(/the tool\s+calls the worker CLI reports in its own transcript/);
    expect(REPORT).toMatch(/not an OS trace, and\s+with no tool output/);
    expect(REPORT).toMatch(/never as zero calls/);
    expect(REPORT).toMatch(/say what a task was permitted, never what it used/);
    expect(REPORT).toMatch(/show the recorded tool calls \(or "tool use not recorded"\) and the claim\s+separately/);
    expect(REPORT).toContain("artifact_capture");
  });
  it("does not invite inventing what a user said on abort", () => {
    expect(REPORT).not.toMatch(/show what the user said/);
    expect(REPORT).toMatch(/Do not attribute words or an action to a person unless the\s+event records them/);
  });
  it("reports remediation as a recorded recommendation and reasons as the layer's words", () => {
    expect(REPORT).toMatch(/no applied fix is recorded,\s+so never report a note such as "Auto-fixed …" as a fix that happened/);
    expect(REPORT).toMatch(/its judgment, not an observation/);
  });
  it("labels static checks as text checks on the response", () => {
    expect(REPORT).toContain("Static text checks passed on the response");
  });
});

describe("F8R2 — wording matches what each record can show", () => {
  it("no_errors names the anchored patterns it actually matches (F8R2-06)", () => {
    const t = text(verdict({ layer: "static", passed: true, checksPassed: ["no_errors"] }));
    expect(t).toContain("no line of the response starts with “Error:” or “Traceback (most recent call last)”, and it does not contain ENOENT or EACCES");
  });
  it("the Permitted row says these are policy flags, not the effective tool set (F8R2-07)", () => {
    expect(fnSource("ctxPanel")).toContain("file read is not among them. When a transcript was recorded, each call under Tool use is checked against the exact tool lists the CLI was given");
  });
  it("artifact capture is the declared files' state, never proof the worker changed them (F8R2-02)", () => {
    for (const doc of [REPLAY, REPORT]) {
      expect(doc).not.toMatch(/only recorded observation of a worker's effect/);
      expect(doc).toMatch(/no before-state is recorded, so it does\s+not\s+show that the worker or any tool changed them/);
    }
  });
  it("mentions_file is a file-extension pattern in both skills (F8R2-03)", () => {
    for (const doc of [REPLAY, REPORT]) expect(doc).not.toMatch(/names a file path/);
    expect(REPLAY).toMatch(/file-extension pattern\s+such as `\.ts`/);
  });
  it("no badge tier describes an applied auto-fix (F8R2-04)", () => {
    expect(REPORT).not.toMatch(/at most one auto-fix remediation/);
    expect(REPORT).toContain("at most one recorded auto-fix recommendation (no applied fix is recorded)");
  });
});

describe("F8R2-01 — released docs do not say model actions are recorded", () => {
  const read = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  it("private-alpha evidence limits", () => {
    const d = read("docs/private-alpha.md");
    expect(d).not.toMatch(/records what Aegis and the models did and\s+said/);
    expect(d).toMatch(/records what Aegis did, an excerpt of\s+what each worker said and each review model's verdict/);
    expect(d).toMatch(/Tool calls are recorded only for workers/);
    expect(d).toMatch(/not an OS-level trace, and without tool output/);
  });
  it("README does not claim every step is recorded", () => {
    const d = read("README.md");
    expect(d).not.toMatch(/recording every step/);
    expect(d).toMatch(/the tool calls the Claude Code CLI reports\s+in its own transcript — not an OS-level trace of what those tools did\./);
  });
  it("known limitations bounds what the tool ledger shows", () => {
    const d = read("docs/known-limitations.md");
    expect(d).toContain("**Tool use is recorded only as the worker CLI's own transcript.**");
    expect(d).toMatch(/not an OS-level trace/);
    expect(d).toMatch(/recorded as "transcript not available", never as zero calls/);
    expect(d).toMatch(/review models have no tool\s+record/);
    expect(d).toMatch(/a worker that failed before its\s+call was admitted/);
    expect(d).not.toMatch(/would fail the worker call/);
  });
});

describe("F8R3 — review-model words are attributed wherever they are surfaced", () => {
  it("attention banner and Needs-you card prefix an llm_judge reason as the review model's finding", () => {
    expect(HTML).toContain("row.lr.layer==='llm_judge'?'Review model\\u2019s finding: ':''");
    expect(HTML).toContain("rej.lr.layer==='llm_judge'?'Review model\\u2019s finding: ':''");
  });
  it("the policy sentence no longer asserts enforcement Aegis cannot observe", () => {
    expect(HTML).not.toContain("execution remains bounded by the recorded policy");
    expect(HTML).toContain("it records only the CLI\\u2019s own transcript of the tools it called, not OS-level enforcement.");
  });
  it("known limitations names what is recorded of model text", () => {
    expect(readFileSync(new URL("../docs/known-limitations.md", import.meta.url), "utf8"))
      .toMatch(/an\s+excerpt and digest of each worker's response, and each review model's\s+parsed verdict/);
  });
});

describe("F8 boundary — no new evidence is invented on the read side", () => {
  it("the dashboard never claims a recorded tool call, command or test run", () => {
    expect(HTML).not.toMatch(/\b(Tools used|Commands run|Tests ran|Ran tests|Executed commands?)\b/);
  });
});
