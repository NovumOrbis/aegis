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
    const good1 = JSON.stringify({
      id: "a", type: "success_pattern", fingerprint: "fp_a", goal: "g1", riskLevel: "L2",
      dag: { nodeCount: 1, nodeTypes: ["research"], parallelRoots: 1 }, qualityScore: 80,
      totalTokens: 100, durationSeconds: 1, createdAt: new Date().toISOString(), tags: ["x"],
    });
    const good2 = JSON.stringify({
      id: "b", type: "learned_pattern", goal: "g2", fingerprint: ["y"],
      dag: { goal: "g2", risk_level: "L2", nodes: [] }, agentAssignments: {},
      approvalStrategy: { humanRequiredNodes: [], remediatedNodes: [] }, qualityScore: 80,
      tokenCost: 100, durationSeconds: 1, riskLevel: "L2", executionId: "exec_b",
      extractedAt: new Date().toISOString(), reuseCount: 1,
    });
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
    const good = JSON.stringify({
      id: "a", type: "learned_pattern", goal: "g", fingerprint: ["x"],
      dag: { goal: "g", risk_level: "L2", nodes: [] }, agentAssignments: {},
      approvalStrategy: { humanRequiredNodes: [], remediatedNodes: [] }, qualityScore: 80,
      tokenCost: 100, durationSeconds: 1, riskLevel: "L2", executionId: "exec_a",
      extractedAt: new Date().toISOString(), reuseCount: 0,
    });
    writeFileSync(storePath, good + "\n", "utf8");
    const store = new PatternStore(storePath);
    expect(store.getAll()).toHaveLength(1);
  });

  it("drops malformed shapes and prototype-pollution fixtures without mutating Object.prototype", () => {
    const good = JSON.stringify({
      id: "safe", type: "learned_pattern", goal: "g", fingerprint: ["x"],
      dag: { goal: "g", risk_level: "L2", nodes: [] }, agentAssignments: {},
      approvalStrategy: { humanRequiredNodes: [], remediatedNodes: [] }, qualityScore: 80,
      tokenCost: 100, durationSeconds: 1, riskLevel: "L2", executionId: "exec_safe",
      extractedAt: new Date().toISOString(), reuseCount: 0,
    });
    const pollution = `{"__proto__":{"polluted":"yes"},"id":"bad","type":"learned_pattern","goal":"g","fingerprint":["x"],"dag":{"goal":"g","risk_level":"L2","nodes":[]},"agentAssignments":{},"approvalStrategy":{"humanRequiredNodes":[],"remediatedNodes":[]},"qualityScore":80,"tokenCost":100,"durationSeconds":1,"riskLevel":"L2","executionId":"exec_bad","extractedAt":"${new Date().toISOString()}","reuseCount":0}`;
    writeFileSync(storePath, `${good}\n${JSON.stringify({ type: "learned_pattern" })}\n${pollution}\n`, "utf8");
    const store = new PatternStore(storePath);
    expect(store.getAll().map(pattern => pattern.id)).toEqual(["safe"]);
    expect((Object.prototype as { polluted?: string }).polluted).toBeUndefined();
  });
});
