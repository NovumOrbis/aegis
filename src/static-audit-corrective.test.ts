import { describe, expect, it } from "vitest";
import { runStaticAudit } from "./static-audit.js";

describe("static audit — implement mentions_file corrective", () => {
  it("passes an implement output that names an authored source path", () => {
    const result = runStaticAudit(
      "Implemented the requested widget in src/app.ts and verified its behavior with a focused review.",
      "implement",
    );

    expect(result.passed).toBe(true);
    expect(result.checks_passed).toContain("mentions_file");
    expect(result.checks_failed).not.toContain("mentions_file");
  });

  it("fails an implement output with no relevant file reference", () => {
    const result = runStaticAudit(
      "Implemented the requested widget and verified its behavior against the acceptance criteria without naming a file.",
      "implement",
    );

    expect(result.passed).toBe(false);
    expect(result.checks_failed).toContain("mentions_file");
    expect(result.reason).toContain("does not reference a relevant file path");
    expect(result.reason).not.toContain("references at least one file path");
  });

  it("passes when an implement output names multiple source and test files", () => {
    const result = runStaticAudit(
      "Updated src/app.ts and tests/app.test.ts, then documented the resulting behavior in docs/usage.md for the demo.",
      "implement",
    );

    expect(result.checks_passed).toContain("mentions_file");
    expect(result.checks_failed).not.toContain("mentions_file");
  });

  it("does not let an arbitrary slash-containing string satisfy the check", () => {
    const result = runStaticAudit(
      "Implemented the requested widget and reviewed the unrelated path-like note under feature/without-a-source-extension.",
      "implement",
    );

    expect(result.checks_failed).toContain("mentions_file");
  });

  it("preserves read-only research and review semantics without authored files", () => {
    const research = runStaticAudit(
      "Research found several relevant tradeoffs and recommends the safer approach based on the available evidence.",
      "research",
    );
    const review = runStaticAudit(
      "Review found no issues with the proposed behavior and recommends proceeding with the documented acceptance criteria.",
      "review",
    );

    expect(research.passed).toBe(true);
    expect(review.passed).toBe(true);
    expect(research.checks_failed).not.toContain("mentions_file");
    expect(review.checks_failed).not.toContain("mentions_file");
  });

  it("keeps the boolean, check lists, and reason semantically aligned", () => {
    const valid = runStaticAudit(
      "Implemented the requested change in config.json and confirmed the resulting configuration is valid.",
      "implement",
    );
    const invalid = runStaticAudit(
      "Implemented the requested change and confirmed the resulting configuration is valid without naming a file.",
      "implement",
    );

    expect(valid.passed).toBe(true);
    expect(valid.checks_passed).toContain("mentions_file");
    expect(valid.reason).toBeUndefined();
    expect(invalid.passed).toBe(false);
    expect(invalid.checks_failed).toContain("mentions_file");
    expect(invalid.reason).toContain("does not reference");
  });
});

describe("response checks — error wording precision", () => {
  it.each([
    "Updated src/url-normalizer.ts so invalid URLs return undefined and missing optional input returns null; added tests/url-normalizer.test.ts coverage.",
    "Changed src/config-loader.ts to distinguish a null setting from an undefined setting, and documented both cases in tests/config-loader.test.ts.",
    "Implemented src/request-parser.ts to return null for malformed input and undefined when no value was provided; tests/request-parser.test.ts covers both outcomes.",
  ])("passes an implementation report that describes undefined/null behavior", (report) => {
    const result = runStaticAudit(report, "implement");

    expect(result.passed).toBe(true);
    expect(result.checks_passed).toContain("no_errors");
    expect(result.checks_failed).not.toContain("no_errors");
  });

  it.each([
    "Error: the worker could not read src/input.ts",
    "Traceback (most recent call last):\n  File \"src/input.py\", line 1",
    "ENOENT: no such file or directory, open 'src/input.ts'",
    "EACCES: permission denied, open 'src/input.ts'",
  ])("still rejects the genuine error signal %s", (report) => {
    const result = runStaticAudit(report, "research");

    expect(result.passed).toBe(false);
    expect(result.checks_failed).toContain("no_errors");
  });
});
