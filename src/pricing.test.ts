/**
 * Tests for v4.2 model pricing (design §3).
 */

import { describe, it, expect } from "vitest";
import { MODEL_PRICING, pricingFor, computeCost } from "./pricing.js";

describe("pricingFor", () => {
  it("matches a concrete model id exactly", () => {
    expect(pricingFor("claude-opus-4-8").inputCostPer1M).toBe(15.0);
    expect(pricingFor("claude-haiku-4-5-20251001").outputCostPer1M).toBe(4.0);
  });

  it("matches a bare tier alias by substring", () => {
    expect(pricingFor("opus").inputCostPer1M).toBe(15.0);
    expect(pricingFor("sonnet").outputCostPer1M).toBe(15.0);
    expect(pricingFor("haiku").inputCostPer1M).toBe(0.8);
  });

  it("falls back to sonnet for an unknown model", () => {
    expect(pricingFor("gpt-5")).toEqual(expect.objectContaining({ inputCostPer1M: 3.0, outputCostPer1M: 15.0 }));
  });

  it("prices the opus-4-6 alias identically to opus", () => {
    expect(pricingFor("claude-opus-4-6")).toEqual(
      expect.objectContaining({ inputCostPer1M: 15.0, outputCostPer1M: 75.0 })
    );
  });

  it("has a pricing row for each declared model", () => {
    expect(MODEL_PRICING).toHaveLength(4);
  });
});

// ─── v4.7 provider-aware pricing (design: private multi-provider design document §3) ──

describe("pricingFor (provider-aware)", () => {
  it("prices an exact provider model id from provider-registry.ts, not the anthropic table", () => {
    const p = pricingFor("deepseek-chat", "deepseek");
    expect(p.inputCostPer1M).toBe(0.27);
    expect(p.outputCostPer1M).toBe(1.1);
    expect(p.providerId).toBe("deepseek");
  });

  it("falls back to a tier match within the named provider when the id isn't exact", () => {
    const p = pricingFor("sonnet", "deepseek");
    expect(p.model).toBe("deepseek-chat");
    expect(p.providerId).toBe("deepseek");
  });

  it("a providerId of \"anthropic\" prices identically to omitting providerId", () => {
    expect(pricingFor("claude-opus-4-8", "anthropic")).toEqual(pricingFor("claude-opus-4-8"));
  });

  it("an unrecognized providerId falls through to the anthropic table unscathed", () => {
    expect(pricingFor("opus", "nonexistent-provider").inputCostPer1M).toBe(15.0);
  });
});

describe("computeCost (provider-aware)", () => {
  it("computes deepseek cost from its own published rate, not anthropic's sonnet rate", () => {
    // 100000/1e6*0.27 + 50000/1e6*1.1 = 0.027 + 0.055 = 0.082
    expect(computeCost(100_000, 50_000, "deepseek-chat", "deepseek")).toBeCloseTo(0.082, 6);
  });

  it("is cheaper than the anthropic sonnet rate for the same token counts", () => {
    const deepseekCost = computeCost(100_000, 50_000, "deepseek-chat", "deepseek");
    const sonnetCost = computeCost(100_000, 50_000, "sonnet");
    expect(deepseekCost).toBeLessThan(sonnetCost);
  });
});

describe("computeCost", () => {
  it("computes haiku cost: 12k in + 8k out", () => {
    // 12000/1e6*0.8 + 8000/1e6*4 = 0.0096 + 0.032 = 0.0416
    expect(computeCost(12000, 8000, "haiku")).toBeCloseTo(0.0416, 6);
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
