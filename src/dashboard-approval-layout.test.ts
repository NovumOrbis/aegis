/**
 * The approval surface is intentionally inspection-only in Public Alpha.
 * Keep its CLI instruction readable at desktop and mobile widths without
 * changing the authority or decision semantics.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";

const HTML = readFileSync(new URL("../bin/dashboard.html", import.meta.url), "utf8");

function cssRule(selector: string): string {
  const start = HTML.indexOf(`${selector}{`);
  expect(start, `missing CSS rule ${selector}`).toBeGreaterThanOrEqual(0);
  const end = HTML.indexOf("}", start);
  expect(end, `unterminated CSS rule ${selector}`).toBeGreaterThan(start);
  return HTML.slice(start, end + 1);
}

describe("Public Alpha approval presentation", () => {
  it("renders the approval instruction as a block of readable prose", () => {
    expect(HTML).toContain('class="note agt approval-note"');
    const rule = cssRule(".note.approval-note");
    expect(rule).toContain("display:block");
    expect(rule).toContain("min-width:0");
    expect(rule).toContain("overflow-wrap:anywhere");

    const codeRule = cssRule(".note.approval-note code");
    expect(codeRule).toContain("white-space:normal");
    expect(codeRule).toContain("overflow-wrap:anywhere");
  });

  it("stacks the mobile instruction below the summary without horizontal overflow", () => {
    expect(HTML).toContain('class="dbar-b t-meta approval-instruction"');
    const mobile = HTML.slice(HTML.indexOf("@media(max-width:820px)"));
    const dbar = mobile.slice(mobile.indexOf(".dbar{"), mobile.indexOf("}", mobile.indexOf(".dbar{")) + 1);
    expect(dbar).toContain("grid-template-columns:minmax(0,1fr)");
    const instruction = cssRule(".dbar-b");
    expect(instruction).toContain("display:block");
    expect(instruction).toContain("min-width:0");
    expect(instruction).toContain("white-space:normal");
    expect(instruction).toContain("overflow-wrap:anywhere");
    expect(cssRule(".dbar-b code")).toContain("overflow-wrap:anywhere");
  });

  it("keeps the decision controls bound to the displayed governance context", () => {
    expect(HTML).toContain('data-act="approve"');
    expect(HTML).toContain('data-act="reject"');
    expect(HTML).toContain('data-decision="go"');
    expect(HTML).toContain('data-decision="abort"');
    expect(HTML).toContain("planHash");
    expect(HTML).toContain("decisionId");
    expect(HTML).toContain("requirements ceiling; not an authority grant");
  });

  it("makes terminal ownership and internal review scope explicit", () => {
    for (const stale of [
      "Awaiting your decision",
      "Awaiting your authorisation",
      "Authorise this run?",
      "You are authorising",
      "If you authorise",
      "If you decline",
      "The plan you are authorising",
      "Capabilities the plan requests",
      "Review decision",
    ]) {
      expect(HTML, `stale demo copy remains: ${stale}`).not.toContain(stale);
    }
    expect(HTML).toContain("Awaiting terminal approval");
    expect(HTML).toContain("Plan awaiting terminal approval");
    expect(HTML).toContain("Aegis review standing");
    expect(HTML).toContain("Aegis review evidence");
    expect(HTML).toContain("The exact worker tool envelope is not shown here");
    expect(HTML).not.toContain("<dt>Tools</dt>");
    expect(HTML).toContain("The shared governance core will re-check the plan hash and decision id");
  });
});
