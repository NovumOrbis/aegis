/**
 * R3 verification only: the seven-node collaborative-editing task and its explicit per-node output contract.
 * The nodes jointly edit a short brochure introduction to the fictional Willow Bay Park: node 1 writes it with
 * its first facility, and every later node returns the complete previous draft with one new sentence about its
 * own facility. The contract is deterministic (no model, no Judge, no agent): node 1's text must name the park
 * and its facility; node k>1's text must contain the previous accepted output verbatim (whitespace and curly/straight apostrophes are
 * normalised) and its own facility. Passing the upstream text to the next node is Aegis's own work, which the
 * runtime tests verify; a model is never asked for a hash.
 */
import type { OutputContract } from "./execute-node.js";

export const R3_PARK_GOAL = "co-edit a short introduction to the fictional Willow Bay Park, one new facility per step";
export const R3_PARK_FACILITIES = ["boardwalk", "lighthouse", "pavilion", "playground", "garden", "fountain", "kayak dock"] as const;

export function r3ParkNodeDescription(k: number): string {
  const facility = R3_PARK_FACILITIES[k - 1];
  return k === 1
    ? `Write a short two-sentence introduction to the fictional Willow Bay Park for a brochure. It must name Willow Bay Park and mention its ${facility}. Reply with the introduction only.`
    : `The upstream result is the current draft introduction to the fictional Willow Bay Park. Reply with the complete draft, keeping every existing sentence unchanged, followed by one new sentence about the park's ${facility}. Reply with the draft only.`;
}

/** Whitespace collapsed; curly and straight apostrophes treated as equal (R10: Haiku straightened U+2019). Nothing else is relaxed. */
const normalise = (text: string): string => text.replace(/[\u2018\u2019\u201B]/g, "'").replace(/\s+/g, " ").trim();
const NODE_ID = /^n([1-7])$/;

export function r3ParkEditContract(): OutputContract {
  const accepted = new Map<number, string>();
  return ({ nodeId, output }) => {
    const m = NODE_ID.exec(nodeId);
    if (m === null) return { ok: false, reason: `node id ${nodeId} is not part of the R3 task` };
    const k = Number(m[1]);
    const text = normalise(output);
    const facility = R3_PARK_FACILITIES[k - 1]!.split(" ")[0]!;
    if (!text.toLowerCase().includes(facility)) return { ok: false, reason: `output does not mention the "${facility}"` };
    if (k === 1) {
      if (!text.includes("Willow Bay")) return { ok: false, reason: "output does not name Willow Bay Park" };
    } else {
      const previous = accepted.get(k - 1);
      if (previous === undefined) return { ok: false, reason: `no accepted draft from n${k - 1} to preserve` };
      if (!text.includes(previous)) return { ok: false, reason: `output does not preserve the previous node's draft` };
      if (text.length <= previous.length) return { ok: false, reason: "output adds nothing to the previous draft" };
    }
    accepted.set(k, text);
    return { ok: true };
  };
}
