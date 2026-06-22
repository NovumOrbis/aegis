/**
 * Tests for v4.2 model pricing (design §3).
 */

import { describe, it, expect } from "vitest";
import { MODEL_PRICING, pricingFor, computeCost } from "./pricing.js";

describe("pricingFor", () => {
  it("matches a concrete model id exactly", () => {
    expect(pricingFor("claude-opus-4-8").inputCostPer1M).toBe(15.0);
    expect(pricingFor("claude-haiku-4-5-20251001").outputCostPer1M).toBe(5.0);
  });

  it("matches a bare tier alias by substring", () => {
    expect(pricingFor("opus").inputCostPer1M).toBe(15.0);
    expect(pricingFor("sonnet").outputCostPer1M).toBe(15.0);
    expect(pricingFor("haiku").inputCostPer1M).toBe(1.0);
  });

  it("falls back to sonnet for an unknown model", () => {
    expect(pricingFor("gpt-5")).toEqual(expect.objectContaining({ inputCostPer1M: 3.0, outputCostPer1M: 15.0 }));
  });

  it("has a pricing row for each declared model", () => {
    expect(MODEL_PRICING).toHaveLength(3);
  });
});

describe("computeCost", () => {
  it("computes haiku cost: 12k in + 8k out", () => {
    // 12000/1e6*1 + 8000/1e6*5 = 0.012 + 0.04 = 0.052
    expect(computeCost(12000, 8000, "haiku")).toBeCloseTo(0.052, 6);
  });

  it("computes opus cost: 8.1k in + 24.3k out", () => {
    // 8100/1e6*15 + 24300/1e6*75 = 0.1215 + 1.8225 = 1.944
    expect(computeCost(8100, 24300, "claude-opus-4-8")).toBeCloseTo(1.944, 6);
  });

  it("is zero for zero tokens", () => {
    expect(computeCost(0, 0, "sonnet")).toBe(0);
  });

  it("treats negative token counts as zero (defensive)", () => {
    expect(computeCost(-100, -50, "opus")).toBe(0);
  });

  it("prices an unknown model at the sonnet default", () => {
    expect(computeCost(1_000_000, 1_000_000, "mystery")).toBeCloseTo(3.0 + 15.0, 6);
  });
});
