import { describe, it, expect } from "vitest";
import { scoreAlignment } from "./alignment-scorer.js";
import type { SubAgentOutput } from "./merge-agent.js";

function output(subId: string, output: string): SubAgentOutput {
  return { subId, output, role: "worker" };
}

describe("scoreAlignment", () => {
  it("handles empty outputs gracefully", () => {
    const result = scoreAlignment([]);
    expect(result.score).toBe(100);
    expect(result.issues).toEqual([]);
  });

  it("scores a perfect, fully-disjoint split at 100", () => {
    const outputs = [
      output("n1.a", "// file: auth/login.ts\nexport function login() { return true; }"),
      output("n1.b", "// file: auth/session.ts\nexport function createSession() { return {}; }"),
    ];
    const result = scoreAlignment(outputs);
    expect(result.score).toBe(100);
    expect(result.issues).toEqual([]);
  });

  it("resolves a valid cross-output import with full interfaceConsistency marks", () => {
    const outputs = [
      output("n1.a", "// file: auth/login.ts\nimport { createSession } from \"./auth/session.ts\";\nexport function login() {}"),
      output("n1.b", "// file: auth/session.ts\nexport function createSession() {}"),
    ];
    const result = scoreAlignment(outputs);
    expect(result.components.interfaceConsistency).toBe(25);
  });

  it("deducts interfaceConsistency for a dangling import reference", () => {
    const outputs = [
      output("n1.a", "import { missingHelper } from \"./auth/session.ts\";\nexport function login() {}"),
      output("n1.b", "export function createSession() {}"),
    ];
    const result = scoreAlignment(outputs);
    expect(result.components.interfaceConsistency).toBeLessThan(25);
    expect(result.issues.some(i => i.includes("missingHelper"))).toBe(true);
  });

  it("deducts noDuplicateSymbols when two outputs define the same name", () => {
    const outputs = [
      output("n1.a", "export function login() {}"),
      output("n1.b", "export function login() {}"),
    ];
    const result = scoreAlignment(outputs);
    expect(result.components.noDuplicateSymbols).toBeLessThan(25);
    expect(result.issues.some(i => i.includes("login"))).toBe(true);
  });

  it("deducts importGraphValid for an import outside any declared scope", () => {
    const outputs = [
      output("n1.a", "// file: auth/login.ts\nimport { x } from \"./auth/unowned.ts\";\nexport function login() {}"),
      output("n1.b", "// file: auth/session.ts\nexport function createSession() {}"),
    ];
    const result = scoreAlignment(outputs);
    expect(result.components.importGraphValid).toBeLessThan(25);
    expect(result.issues.some(i => i.includes("unowned.ts"))).toBe(true);
  });

  it("does not penalize external package imports for importGraphValid", () => {
    const outputs = [
      output("n1.a", "// file: auth/login.ts\nimport { z } from \"zod\";\nexport function login() {}"),
    ];
    const result = scoreAlignment(outputs);
    expect(result.components.importGraphValid).toBe(25);
  });

  it("skips importGraphValid when no output declares a file scope", () => {
    const outputs = [
      output("n1.a", "import { x } from \"./somewhere.ts\";\nexport function login() {}"),
    ];
    const result = scoreAlignment(outputs);
    expect(result.components.importGraphValid).toBe(25);
  });

  it("deducts namingConsistency for mixed camelCase/snake_case exports", () => {
    const outputs = [
      output("n1.a", "export function loginUser() {}"),
      output("n1.b", "export function create_session() {}"),
    ];
    const result = scoreAlignment(outputs);
    expect(result.components.namingConsistency).toBeLessThan(25);
    expect(result.issues.some(i => i.includes("mixed naming"))).toBe(true);
  });

  it("does not penalize a single consistent naming convention", () => {
    const outputs = [
      output("n1.a", "export function loginUser() {}"),
      output("n1.b", "export function createSession() {}"),
    ];
    const result = scoreAlignment(outputs);
    expect(result.components.namingConsistency).toBe(25);
  });

  it("compounds multiple violations into a lower overall score", () => {
    const outputs = [
      output("n1.a", "// file: auth/login.ts\nexport function login() {}\nexport function login() {}"),
      output("n1.b", "// file: auth/session.ts\nimport { x } from \"./outside.ts\";\nexport function create_session() {}"),
    ];
    const result = scoreAlignment(outputs);
    expect(result.score).toBeLessThan(100);
    expect(result.issues.length).toBeGreaterThan(0);
  });
});
