import { describe, expect, it } from "vitest";
import { r3ParkEditContract, r3ParkNodeDescription, R3_PARK_FACILITIES } from "./r3-output-contract.js";

const check = (c: ReturnType<typeof r3ParkEditContract>, k: number, output: string) =>
  c({ nodeId: `n${k}`, nodeName: `step ${k}`, description: r3ParkNodeDescription(k), output });
const D1 = "Willow Bay Park is a quiet lakeside park. Its boardwalk follows the shore.";

describe("r3ParkEditContract", () => {
  it("accepts an accumulating draft and tolerates whitespace differences", () => {
    const c = r3ParkEditContract();
    expect(check(c, 1, D1)).toEqual({ ok: true });
    const d2 = `${D1} The old lighthouse guards the point.`;
    expect(check(c, 2, d2.replace(". ", ".\n\n"))).toEqual({ ok: true });
    expect(check(c, 3, `${d2}  A pavilion hosts summer concerts.`)).toEqual({ ok: true });
  });
  it("treats curly and straight apostrophes as equal, and nothing else", () => {
    const c = r3ParkEditContract();
    expect(check(c, 1, "Willow Bay Park\u2019s boardwalk is lovely.")).toEqual({ ok: true });
    expect(check(c, 2, "Willow Bay Park's boardwalk is lovely. The lighthouse glows.")).toEqual({ ok: true });
    const d = r3ParkEditContract();
    check(d, 1, "Willow Bay Park has a \u201Cboardwalk\u201D.");
    expect(check(d, 2, "Willow Bay Park has a \"boardwalk\". The lighthouse glows.").ok).toBe(false); // double quotes are not relaxed
  });
  it("rejects a refusal, a missing park name, a missing facility, a dropped sentence, an unchanged draft and a skipped node", () => {
    expect(check(r3ParkEditContract(), 1, "I can't help with that.").ok).toBe(false);
    expect(check(r3ParkEditContract(), 1, "A park with a boardwalk.").ok).toBe(false);
    const c = r3ParkEditContract();
    check(c, 1, D1);
    expect(check(c, 2, `${D1} It is lovely.`).ok).toBe(false);
    expect(check(c, 2, "Willow Bay Park has a lighthouse.").ok).toBe(false);
    expect(check(c, 2, D1).ok).toBe(false);
    expect(check(r3ParkEditContract(), 4, `${D1} playground`).ok).toBe(false);
  });
  it("names seven distinct facilities and a description per node", () => {
    expect(new Set(R3_PARK_FACILITIES).size).toBe(7);
    for (let k = 1; k <= 7; k++) expect(r3ParkNodeDescription(k)).toContain(R3_PARK_FACILITIES[k - 1]);
  });
});
