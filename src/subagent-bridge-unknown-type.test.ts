/**
 * Security/robustness test for fix M3: an unrecognized node `type` reaching
 * the sub-agent bridge (e.g. a hand-edited plan that bypassed validateDAG)
 * must fail closed — grant NO tools — instead of crashing on
 * `TOOL_ALLOWLIST[type]` being `undefined`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { SubAgentBridge } from "./subagent-bridge.js";

let dir: string;
let captured: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aegis-unknown-type-"));
  captured = [];
  vi.spyOn(process.stderr, "write").mockImplementation(((msg: unknown) => {
    captured.push(String(msg));
    return true;
  }) as unknown as typeof process.stderr.write);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("M3 — unknown node type fails closed in the sub-agent bridge", () => {
  it("grants an empty tool list (not a crash) and warns", async () => {
    const bridge = new SubAgentBridge("exec_unk", {
      outputDir: dir,
      executor: async (_prompt, tools) => {
        // The bug would have made `tools` `undefined` (TypeError on .filter).
        expect(tools).toEqual([]);
        return { output: "ok", inputTokens: 1, outputTokens: 1 };
      },
    });
    const result = await bridge.execute(
      { nodeId: "n1", nodeName: "weird", nodeType: "bogus_type" as never, description: "d" },
      "exec_unk"
    );
    expect(result.output).toBe("ok");
    expect(captured.some((m) => m.includes("unknown node type"))).toBe(true);
  });
});
