/**
 * Regression: a corrupt line in patterns.jsonl must never crash the store.
 * Before the fix, PatternStore.load() did `lines.map(JSON.parse)`, so one bad
 * line threw during construction and bricked every store-touching command.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { PatternStore } from "./pattern-store.js";

describe("PatternStore resilience (corrupt-line skip)", () => {
  let dir: string;
  let storePath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-store-"));
    storePath = join(dir, "patterns.jsonl");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("skips a corrupt line and keeps the well-formed patterns around it", () => {
    const good1 = JSON.stringify({ id: "a", type: "success_pattern", goal: "g1", tags: ["x"] });
    const good2 = JSON.stringify({ id: "b", type: "learned_pattern", goal: "g2", fingerprint: ["y"], reuseCount: 1 });
    writeFileSync(storePath, `${good1}\nNOT VALID JSON {{{\n${good2}\n`, "utf8");

    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let store: PatternStore | undefined;
    expect(() => { store = new PatternStore(storePath); }).not.toThrow();
    expect(store!.getAll()).toHaveLength(2);
    expect(store!.getAll().map((p) => p.id).sort()).toEqual(["a", "b"]);
    // The corrupt entry is the 2nd non-empty line.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("skipping corrupt line 2"));
    warn.mockRestore();
  });

  it("constructs cleanly when every line is valid", () => {
    const good = JSON.stringify({ id: "a", type: "learned_pattern", goal: "g", fingerprint: ["x"], reuseCount: 0 });
    writeFileSync(storePath, good + "\n", "utf8");
    const store = new PatternStore(storePath);
    expect(store.getAll()).toHaveLength(1);
  });
});
