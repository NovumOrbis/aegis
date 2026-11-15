/**
 * Guard: the MoA tier/proposer/aggregator helpers resolve exactly the concrete
 * ids pinned here, and track the canonical catalog (no private literal copy).
 * MoA execution itself stays hard-disabled (see moa-node.test.ts); these
 * helpers are exported only so their pure mapping can be pinned.
 */
import { describe, expect, it } from "vitest";
import { tierOf, resolveProposerModel, resolveAggregatorModel } from "./subagent-bridge.js";
import { CANONICAL_DEFAULT_MODEL_IDS } from "./model-intelligence/index.js";

describe("MoA model tables derive from the canonical catalog", () => {
  it("pins the historical default rotation and aggregator ids", () => {
    expect(resolveProposerModel({ subId: "a", scope: [], role: "proposer", description: "" }, 0, undefined, "x"))
      .toBe("claude-sonnet-4-6");
    expect(resolveProposerModel({ subId: "a", scope: [], role: "proposer", description: "" }, 1, undefined, "x"))
      .toBe("claude-haiku-4-5-20251001");
    expect(resolveAggregatorModel(["claude-sonnet-4-6", "claude-haiku-4-5-20251001"])).toBe("claude-opus-4-8");
    expect(resolveAggregatorModel(["claude-opus-4-8", "claude-haiku-4-5-20251001"])).toBe("claude-sonnet-4-6");
    expect(resolveAggregatorModel(["claude-opus-4-8", "claude-sonnet-4-6"])).toBe("claude-haiku-4-5-20251001");
  });

  it("equals the catalog defaults for every tier and honours tierMap overrides", () => {
    expect(resolveAggregatorModel(["claude-sonnet-4-6", "claude-haiku-4-5-20251001"])).toBe(CANONICAL_DEFAULT_MODEL_IDS.opus);
    expect(resolveAggregatorModel(["claude-opus-4-8", "claude-haiku-4-5-20251001"])).toBe(CANONICAL_DEFAULT_MODEL_IDS.sonnet);
    expect(resolveAggregatorModel(["claude-opus-4-8", "claude-sonnet-4-6"])).toBe(CANONICAL_DEFAULT_MODEL_IDS.haiku);
    expect(resolveAggregatorModel(["claude-sonnet-4-6"], { opus: "custom-opus" })).toBe("custom-opus");
  });

  it("maps ids to tiers and still throws when proposers span every tier", () => {
    expect(tierOf(CANONICAL_DEFAULT_MODEL_IDS.opus)).toBe("opus");
    expect(tierOf(CANONICAL_DEFAULT_MODEL_IDS.sonnet)).toBe("sonnet");
    expect(tierOf(CANONICAL_DEFAULT_MODEL_IDS.haiku)).toBe("haiku");
    expect(tierOf("unknown-model")).toBe("sonnet");
    expect(() => resolveAggregatorModel(Object.values(CANONICAL_DEFAULT_MODEL_IDS))).toThrow(/P6-clean aggregator/);
  });
});
