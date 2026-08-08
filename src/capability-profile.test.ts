import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  CAPABILITY_DISABLED_CODE,
  CapabilityDisabledError,
  DEMO_CAPABILITIES,
  assertCapabilityEnabled,
  capabilityReport,
  isCapabilityEnabled,
} from "./capability-profile.js";

const CAPABILITY_NAMES = ["moa", "checkpointResume", "executionResume", "learnedPatternReuse"] as const;

describe("DEMO_CAPABILITIES", () => {
  it("contains exactly four literal false capabilities", () => {
    expect(Object.keys(DEMO_CAPABILITIES)).toEqual([...CAPABILITY_NAMES]);
    expect(DEMO_CAPABILITIES).toEqual({
      moa: false,
      checkpointResume: false,
      executionResume: false,
      learnedPatternReuse: false,
    });
    expect(Object.values(DEMO_CAPABILITIES).every(value => value === false)).toBe(true);
  });

  it("is frozen and rejects every known and unknown capability", () => {
    expect(Object.isFrozen(DEMO_CAPABILITIES)).toBe(true);
    for (const name of CAPABILITY_NAMES) {
      expect(isCapabilityEnabled(name)).toBe(false);
    }
    expect(isCapabilityEnabled("unknown-capability")).toBe(false);
    expect(isCapabilityEnabled("toString")).toBe(false);
  });

  it("uses strict true semantics", () => {
    expect(isCapabilityEnabled("constructor")).toBe(false);
    expect(isCapabilityEnabled("valueOf")).toBe(false);
  });

  it("reports a disabled capability with the stable error fields", () => {
    expect(() => assertCapabilityEnabled("moa", "test.site")).toThrowError(CapabilityDisabledError);

    try {
      assertCapabilityEnabled("moa", "test.site");
      throw new Error("expected capability refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(CapabilityDisabledError);
      const refusal = error as CapabilityDisabledError;
      expect(refusal.code).toBe(CAPABILITY_DISABLED_CODE);
      expect(refusal.capability).toBe("moa");
      expect(refusal.site).toBe("test.site");
      expect(refusal.name).toBe("CapabilityDisabledError");
    }
  });

  it("returns a fresh report that cannot mutate the frozen source", () => {
    const first = capabilityReport();
    const second = capabilityReport();

    expect(first).toEqual(DEMO_CAPABILITIES);
    expect(first).not.toBe(DEMO_CAPABILITIES);
    expect(second).not.toBe(first);

    first.moa = true;
    expect(first.moa).toBe(true);
    expect(capabilityReport().moa).toBe(false);
    expect(DEMO_CAPABILITIES.moa).toBe(false);
  });

  it("has no rejected profile or runtime injection mechanism", () => {
    const source = readFileSync(new URL("./capability-profile.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/AEGIS_CAPABILITY_PROFILE|FULL_CAPABILITY_PROFILE|resolveCapabilityProfile|demo-profile/);
    expect(source).not.toMatch(/process\.env|readFileSync|setter|profile.*parameter/i);
    expect(Object.keys(DEMO_CAPABILITIES)).not.toContain("auditRepairEnabled");
    expect(Object.keys(DEMO_CAPABILITIES)).not.toContain("freshExecution");
  });
});
