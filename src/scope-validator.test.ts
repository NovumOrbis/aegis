import { describe, it, expect } from "vitest";
import { verifyDisjointScopes } from "./scope-validator.js";
import type { SubTaskSpec } from "./node-execution-plan.js";

function task(subId: string, scope: string[]): SubTaskSpec {
  return { subId, scope, role: "worker", description: `task ${subId}` };
}

describe("verifyDisjointScopes", () => {
  it("passes when scopes are fully disjoint", () => {
    const result = verifyDisjointScopes([
      task("n3.a", ["src/auth", "src/db"]),
      task("n3.b", ["src/ui", "src/api"]),
    ]);
    expect(result.valid).toBe(true);
    expect(result.conflicts).toEqual([]);
  });

  it("detects an exact-match overlap", () => {
    const result = verifyDisjointScopes([
      task("n3.a", ["src/auth"]),
      task("n3.b", ["src/auth"]),
    ]);
    expect(result.valid).toBe(false);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]).toContain("n3.a");
    expect(result.conflicts[0]).toContain("n3.b");
    expect(result.conflicts[0]).toContain("src/auth");
  });

  it("detects a directory-prefix overlap (src/auth vs src/auth/login.ts)", () => {
    const result = verifyDisjointScopes([
      task("n3.a", ["src/auth"]),
      task("n3.b", ["src/auth/login.ts"]),
    ]);
    expect(result.valid).toBe(false);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]).toContain("src/auth");
    expect(result.conflicts[0]).toContain("src/auth/login.ts");
  });

  it("detects a reverse-prefix overlap (file listed before its parent dir)", () => {
    const result = verifyDisjointScopes([
      task("n3.a", ["src/auth/login.ts"]),
      task("n3.b", ["src/auth"]),
    ]);
    expect(result.valid).toBe(false);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]).toContain("src/auth");
  });

  it("does NOT flag a non-boundary prefix (src/au vs src/auth)", () => {
    const result = verifyDisjointScopes([
      task("n3.a", ["src/au"]),
      task("n3.b", ["src/auth"]),
    ]);
    expect(result.valid).toBe(true);
    expect(result.conflicts).toEqual([]);
  });

  it("treats a trailing slash as equivalent (src/auth/ overlaps src/auth/login.ts)", () => {
    const result = verifyDisjointScopes([
      task("n3.a", ["src/auth/"]),
      task("n3.b", ["src/auth/login.ts"]),
    ]);
    expect(result.valid).toBe(false);
    expect(result.conflicts).toHaveLength(1);
  });

  it("allows an empty scope on one task (no paths to conflict)", () => {
    const result = verifyDisjointScopes([
      task("n3.a", []),
      task("n3.b", ["src/auth"]),
    ]);
    expect(result.valid).toBe(true);
    expect(result.conflicts).toEqual([]);
  });

  it("treats two empty scopes as valid", () => {
    const result = verifyDisjointScopes([
      task("n3.a", []),
      task("n3.b", []),
    ]);
    expect(result.valid).toBe(true);
    expect(result.conflicts).toEqual([]);
  });

  it("flags only the conflicting pair among three tasks", () => {
    const result = verifyDisjointScopes([
      task("n3.a", ["src/auth"]),
      task("n3.b", ["src/ui"]),
      task("n3.c", ["src/auth/session.ts"]),
    ]);
    expect(result.valid).toBe(false);
    expect(result.conflicts).toHaveLength(1);
    const conflict = result.conflicts[0]!;
    expect(conflict).toContain("n3.a");
    expect(conflict).toContain("n3.c");
    expect(conflict).not.toContain("n3.b");
  });

  it("treats a single task as trivially valid", () => {
    const result = verifyDisjointScopes([task("n3.a", ["src/auth", "src/db"])]);
    expect(result.valid).toBe(true);
    expect(result.conflicts).toEqual([]);
  });

  it("treats an empty task list as valid", () => {
    const result = verifyDisjointScopes([]);
    expect(result.valid).toBe(true);
    expect(result.conflicts).toEqual([]);
  });

  it("reports one conflict per distinct overlapping path pair", () => {
    const result = verifyDisjointScopes([
      task("n3.a", ["src/auth", "src/db"]),
      task("n3.b", ["src/auth/login.ts", "src/db"]),
    ]);
    expect(result.valid).toBe(false);
    // src/auth ↔ src/auth/login.ts, and src/db ↔ src/db.
    expect(result.conflicts).toHaveLength(2);
  });
});
