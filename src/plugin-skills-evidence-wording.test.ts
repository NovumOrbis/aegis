/**
 * DEVELOPMENT-REPOSITORY ONLY (excluded from the public export by release/public-export.json).
 *
 * These tests pin the wording of the Claude Code plugin skills (skills/replay, skills/audit-report, skills/learn).
 * The skills are internal plugin material that the Developer Preview does not ship, so the assertions have no meaning
 * in the public export. They were moved here unchanged from f5-a0-cli-copy.test.ts, f8-ext-corrective.test.ts and
 * f8-tool-action-evidence.test.ts, whose remaining tests exercise shipped runtime behaviour and stay public.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const REPLAY = readFileSync(new URL("../skills/replay/SKILL.md", import.meta.url), "utf8");
const REPORT = readFileSync(new URL("../skills/audit-report/SKILL.md", import.meta.url), "utf8");

describe("F5 A0 — learn skill copy (moved from f5-a0-cli-copy.test.ts)", () => {
  it("learn skill: the preferred model is Aegis's recorded id, not the answering model", () => {
    const skill = readFileSync(new URL("../skills/learn/SKILL.md", import.meta.url), "utf8");
    expect(skill).toContain("is Aegis's recorded id, not evidence of which model answered.");
    expect(skill).not.toContain("assigned the model that produced the");
  });
});

describe("X1-02 — the exported skills do not report the raw ledger as recorded (moved from f8-ext-corrective.test.ts)", () => {
  const read = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  it("replay and audit-report require reconciliation before reporting recorded calls", () => {
    const replay = read("skills/replay/SKILL.md");
    expect(replay).toMatch(/raw `tool_activity` field is unreconciled/);
    expect(replay).toMatch(/Tool use: not established \(<reason>\)/);
    const report = read("skills/audit-report/SKILL.md");
    expect(report).toMatch(/The raw field is unreconciled/);
    expect(report).toMatch(/tool use not\s+established \(reason\)/);
  });
});

describe("F8 — skill wording (moved from f8-tool-action-evidence.test.ts)", () => {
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
