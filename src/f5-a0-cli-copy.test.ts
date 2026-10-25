/**
 * F5 A0 — CLI / doctor / skill copy, captured offline.
 *
 * Runs the real `runDoctor` + `formatDoctorReport` over a throwaway project
 * (local runtime identity seam, no CLI login probe, no provider), and reads the
 * shipped learn skill. Doctor names configured previews, never run records, and
 * never calls a reviewer independent. Set AEGIS_F5_A0_CAPTURE to a directory to
 * keep the formatted reports as evidence.
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contextForProject } from "./project-context.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";
import { formatDoctorReport, runDoctor } from "./doctor.js";

function report(overrides: Parameters<typeof runDoctor>[1] = {}): string {
  const root = mkdtempSync(join(tmpdir(), "aegis-f5-a0-doctor-"));
  try {
    return formatDoctorReport(runDoctor(contextForProject("f5-a0", root), {
      resolveRuntimeIdentity: () => resolveLocalExecutorIdentity({ command: process.execPath }),
      credentialProbe: () => ({ status: "NOT_PROVABLE", detail: "test seam: local CLI auth is not proven" }),
      policyConfig: {},
      ...overrides,
    }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
function keep(name: string, text: string): void {
  const dir = process.env["AEGIS_F5_A0_CAPTURE"];
  if (dir) writeFileSync(join(dir, name), text);
}
const PROMOTING = /Independent governed reviewer|independently executable|independent executable|independent approved/i;

describe("F5 A0 — doctor copy names configured previews", () => {
  it("L2 owed: the reviewer line is a configured preview whose further independence is not established", () => {
    const out = report({ l2Required: true });
    keep("doctor-l2-owed.txt", out);
    expect(out).toContain("Configured reviewer (configured preview, not a run record):");
    expect(out).toContain("its model id differs from the writer's, and further independence is not established.");
    expect(out).toMatch(/Governed default writer: \S+ via \S+ \(configured preview, not a run record\)\./);
    expect(out).toMatch(/Worker assignment ready: \S+ via \S+ \(configured preview, not a run record\)\./);
    expect(out).not.toMatch(PROMOTING);
  });
  it("L2 not owed", () => {
    const out = report();
    keep("doctor-default.txt", out);
    expect(out).not.toMatch(PROMOTING);
    expect(out).toContain("(configured preview, not a run record)");
  });
  it("L2 owed but no reviewer survives the constraints", () => {
    const out = report({ l2Required: true, policyConfig: { allowedModels: ["claude-opus-4-8"] } as never });
    keep("doctor-l2-blocked.txt", out);
    expect(out).not.toMatch(PROMOTING);
  });
});

describe("F5 A0 — learn skill and runtime warning copy", () => {
  it("learn skill: the preferred model is Aegis's recorded id, not the answering model", () => {
    const skill = readFileSync(new URL("../skills/learn/SKILL.md", import.meta.url), "utf8");
    expect(skill).toContain("is Aegis's recorded id, not evidence of which model answered.");
    expect(skill).not.toContain("assigned the model that produced the");
  });
  it("Judge HTTP refusal is reported as UNVERIFIED, not skipped", () => {
    const src = readFileSync(new URL("./orchestration-runtime.ts", import.meta.url), "utf8");
    expect(src).toContain("The model review is classified UNVERIFIED, not skipped;");
    expect(src).not.toContain("Audit continues without the cross-model layer");
  });
});
