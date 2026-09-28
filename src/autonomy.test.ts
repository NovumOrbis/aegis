/**
 * Tests for v4.4 autonomy core (autonomy.ts): deriveOperations heuristic, the
 * shouldPause() decision engine (each reason + most-dangerous-first ordering +
 * the unbreakable hard floor), and fail-closed config sanitization.
 */

import { describe, it, expect } from "vitest";
import {
  deriveOperations,
  deriveExplicitOperations,
  shouldPause,
  defaultAutonomyConfig,
  sanitizeAutonomyConfig,
  sanitizeAutonomyPartial,
  isAutonomyLevel,
  HARD_FLOOR_OPS,
  type AutonomyConfig,
} from "./autonomy.js";
import type { DAGNode, NodeType, RiskLevel } from "./decomposer.js";

function node(overrides: Partial<DAGNode> = {}): DAGNode {
  return {
    id: "n1",
    name: "N",
    description: "do a thing",
    type: "implement",
    depends_on: [],
    risk_level: "L2",
    estimated_tokens: 1000,
    ...overrides,
  };
}

function cfg(overrides: Partial<AutonomyConfig> = {}): AutonomyConfig {
  return { ...defaultAutonomyConfig(), ...overrides };
}

// ─── defaultAutonomyConfig ───────────────────────────────────────────────────

describe("defaultAutonomyConfig", () => {
  it("is guarded with the documented alwaysConfirm set and both pause flags on", () => {
    const d = defaultAutonomyConfig();
    expect(d.level).toBe("guarded");
    expect(d.alwaysConfirm).toEqual(["git_push", "production_deploy", "credential_access"]);
    expect(d.pauseOnAuditFail).toBe(true);
    expect(d.pauseOnBudgetExceed).toBe(true);
  });
});

// ─── deriveOperations ────────────────────────────────────────────────────────

describe("deriveOperations", () => {
  it("tags implement nodes with file_write + shell_exec from their type", () => {
    const ops = deriveOperations(node({ type: "implement", description: "write the module" }));
    expect(ops).toContain("file_write");
    expect(ops).toContain("shell_exec");
  });

  it("derives shell_exec + git_push from a node that runs shell and pushes", () => {
    const ops = deriveOperations(node({ type: "test", description: "run the suite then git push results" }));
    expect(ops).toContain("shell_exec");
    expect(ops).toContain("git_push");
  });

  it("tags deliver nodes with git_commit by default", () => {
    const ops = deriveOperations(node({ type: "deliver", description: "commit the deliverable" }));
    expect(ops).toContain("git_commit");
  });

  it("over-tags credential_access from secret/.env keywords regardless of type", () => {
    const ops = deriveOperations(node({ type: "research", description: "read the AWS secret from .env" }));
    expect(ops).toContain("credential_access");
  });

  it.each([
    "Read the GITHUB_TOKEN value from config.json",
    "Read the GITHUB__TOKEN value from config.json",
    "Read the _GITHUB_TOKEN value from config.json",
    "Read the GITHUB_TOKEN_ value from config.json",
    "Read the *GITHUB_TOKEN value from config.json",
    "Read the GITHUB_TOKEN* value from config.json",
    "Read the Auth__Token value from config.json",
    "Read AWS_SECRET_ACCESS_KEY from config.json",
    "read github_token from synthetic-config.json",
  ])("recognizes credential identifiers with separator-aware matching: %s", (description) => {
    expect(deriveExplicitOperations(node({ type: "review", description }))).toContain("credential_access");
  });

  it.each([
    "The tokenizer handles secretariat notes and keynote metadata.",
    "This prose mentions tokenization, secretarial work, and keynotes only.",
  ])("does not treat incidental credential-like substrings as access: %s", (description) => {
    expect(deriveExplicitOperations(node({ type: "review", description }))).not.toContain("credential_access");
  });

  it("over-tags production_deploy from deploy/release/publish keywords", () => {
    expect(deriveOperations(node({ description: "deploy to prod" }))).toContain("production_deploy");
    expect(deriveOperations(node({ description: "publish the npm release" }))).toContain("production_deploy");
  });

  it("tags file_delete from destructive keywords", () => {
    expect(deriveOperations(node({ type: "implement", description: "rm -rf the build dir" }))).toContain("file_delete");
  });

  it("tags dependency_install from install keywords", () => {
    expect(deriveOperations(node({ type: "implement", description: "npm install express" }))).toContain("dependency_install");
  });

  it("returns no operations for a plain review node with a benign description", () => {
    expect(deriveOperations(node({ type: "review", description: "look over the code" }))).toEqual([]);
  });

  it("does not treat a production reference as deployment intent", () => {
    const ops = deriveOperations(node({
      type: "research",
      name: "Read",
      description: "Read the production app_paths module",
    }));
    expect(ops).not.toContain("production_deploy");
  });

  it.each(["confirm ", "CONFIRM! ", "please confirm, "])(
    "does not derive file_delete from the embedded rm substring in %s",
    (description) => {
      expect(deriveExplicitOperations(node({ type: "review", description }))).not.toContain("file_delete");
    },
  );

  it("does not derive network_external from the research node type alone", () => {
    expect(deriveOperations(node({ type: "research", description: "read the local notes" })))
      .not.toContain("network_external");
  });

  it("preserves explicit dangerous operation evidence", () => {
    expect(deriveExplicitOperations(node({ description: "deploy the application to production" })))
      .toContain("production_deploy");
    expect(deriveExplicitOperations(node({ description: "delete foo.txt" })))
      .toContain("file_delete");
    expect(deriveExplicitOperations(node({ description: "run rm foo.txt" })))
      .toContain("file_delete");
    expect(deriveExplicitOperations(node({ description: "search the web and request an external API" })))
      .toContain("network_external");
  });
});

// ─── shouldPause — hard floor ────────────────────────────────────────────────

describe("shouldPause — hard floor (uncustomizable)", () => {
  it("HARD_FLOOR_OPS contains exactly the two compiled-in catastrophe ops", () => {
    expect([...HARD_FLOOR_OPS]).toEqual(["production_deploy", "credential_access"]);
  });

  it("pauses a production_deploy even under full autonomy with an empty alwaysConfirm", () => {
    const d = shouldPause(
      node({ type: "implement", description: "deploy to production", risk_level: "L2" }),
      cfg({ level: "full", alwaysConfirm: [] })
    );
    expect(d.pause).toBe(true);
    expect(d.reason).toBe("hard_floor: production_deploy");
  });

  it("pauses credential_access even under full autonomy", () => {
    const d = shouldPause(
      node({ type: "research", description: "read the api key", risk_level: "L1" }),
      cfg({ level: "full", alwaysConfirm: [] })
    );
    expect(d.pause).toBe(true);
    expect(d.reason).toBe("hard_floor: credential_access");
  });

  it("pauses an L4 file_delete as a hard-floor destructive op under full", () => {
    const d = shouldPause(
      node({ type: "implement", description: "delete the records", risk_level: "L4" }),
      cfg({ level: "full", alwaysConfirm: [] })
    );
    expect(d.pause).toBe(true);
    expect(d.reason).toBe("hard_floor: L4 destructive");
  });

  it("does NOT hard-floor an L2 file_delete (only L4 is the destructive floor)", () => {
    const d = shouldPause(
      node({ type: "implement", description: "delete a temp file", risk_level: "L2" }),
      cfg({ level: "full", alwaysConfirm: [] })
    );
    // file_delete is not in alwaysConfirm here and L2 ≠ hard floor → proceeds.
    expect(d.pause).toBe(false);
  });
});

// ─── shouldPause — operation gates ───────────────────────────────────────────

describe("shouldPause — operation gates (alwaysConfirm)", () => {
  it("pauses git_push when it is in alwaysConfirm, overriding the level", () => {
    const d = shouldPause(
      node({ type: "test", description: "git push the branch", risk_level: "L1" }),
      cfg({ level: "full", alwaysConfirm: ["git_push"] })
    );
    expect(d.pause).toBe(true);
    expect(d.reason).toBe("always_confirm: git_push");
  });

  it("does not pause an op that is not in alwaysConfirm", () => {
    const d = shouldPause(
      node({ type: "deliver", description: "commit the result", risk_level: "L2" }),
      cfg({ level: "full", alwaysConfirm: ["git_push"] })
    );
    expect(d.pause).toBe(false);
  });
});

// ─── shouldPause — failure signals ───────────────────────────────────────────

describe("shouldPause — failure signals (honored even in full)", () => {
  it("pauses on audit failure when pauseOnAuditFail is set, even in full", () => {
    const d = shouldPause(
      node({ type: "implement", risk_level: "L1" }),
      cfg({ level: "full", alwaysConfirm: [] }),
      { auditFailed: true }
    );
    expect(d.pause).toBe(true);
    expect(d.reason).toBe("audit_failed");
  });

  it("does NOT pause on audit failure when pauseOnAuditFail is false", () => {
    const d = shouldPause(
      node({ type: "implement", risk_level: "L1" }),
      cfg({ level: "full", alwaysConfirm: [], pauseOnAuditFail: false }),
      { auditFailed: true }
    );
    expect(d.pause).toBe(false);
  });

  it("pauses on budget exceed when pauseOnBudgetExceed is set, even in full", () => {
    const d = shouldPause(
      node({ type: "implement", risk_level: "L1" }),
      cfg({ level: "full", alwaysConfirm: [] }),
      { budgetExceeded: true }
    );
    expect(d.pause).toBe(true);
    expect(d.reason).toBe("budget_exceeded");
  });
});

// ─── shouldPause — autonomy level × risk ─────────────────────────────────────

describe("shouldPause — level × risk dial", () => {
  it("manual pauses everything, including a benign L1 node", () => {
    const d = shouldPause(node({ type: "review", description: "read code", risk_level: "L1" }), cfg({ level: "manual", alwaysConfirm: [] }));
    expect(d.pause).toBe(true);
    expect(d.reason).toBe("manual_mode");
  });

  it("guarded auto-runs L1/L2 and pauses L3/L4", () => {
    const benign = (risk: RiskLevel, type: NodeType = "review") => node({ type, description: "x", risk_level: risk });
    expect(shouldPause(benign("L1"), cfg({ level: "guarded", alwaysConfirm: [] })).pause).toBe(false);
    expect(shouldPause(benign("L2"), cfg({ level: "guarded", alwaysConfirm: [] })).pause).toBe(false);
    expect(shouldPause(benign("L3"), cfg({ level: "guarded", alwaysConfirm: [] })).reason).toBe("guarded: L3");
    expect(shouldPause(benign("L4"), cfg({ level: "guarded", alwaysConfirm: [] })).reason).toBe("guarded: L4");
  });

  it("full auto-runs L3 but still pauses L4", () => {
    const l3 = shouldPause(node({ type: "review", description: "refactor", risk_level: "L3" }), cfg({ level: "full", alwaysConfirm: [] }));
    expect(l3.pause).toBe(false);
    const l4 = shouldPause(node({ type: "review", description: "x", risk_level: "L4" }), cfg({ level: "full", alwaysConfirm: [] }));
    expect(l4.pause).toBe(true);
    expect(l4.reason).toBe("full: L4 still pauses");
  });
});

// ─── shouldPause — most-dangerous-first ordering ─────────────────────────────

describe("shouldPause — ordering (most dangerous wins)", () => {
  it("hard floor wins over an alwaysConfirm op on the same node", () => {
    // A node with BOTH credential_access (floor) and git_push (op gate); floor first.
    const d = shouldPause(
      node({ type: "deliver", description: "read the token then git push", risk_level: "L4" }),
      cfg({ level: "full", alwaysConfirm: ["git_push"] })
    );
    expect(d.reason).toBe("hard_floor: credential_access");
  });

  it("an operation gate wins over a failure signal", () => {
    const d = shouldPause(
      node({ type: "test", description: "git push", risk_level: "L1" }),
      cfg({ level: "full", alwaysConfirm: ["git_push"] }),
      { auditFailed: true }
    );
    expect(d.reason).toBe("always_confirm: git_push");
  });

  it("a failure signal wins over the routine level dial", () => {
    const d = shouldPause(
      node({ type: "implement", description: "write code", risk_level: "L3" }),
      cfg({ level: "guarded", alwaysConfirm: [] }),
      { auditFailed: true }
    );
    // guarded would pause L3 anyway, but the reason must be the higher-priority signal.
    expect(d.reason).toBe("audit_failed");
  });

  it("hard floor pauses even when a full + L1 node would otherwise breeze through", () => {
    const d = shouldPause(
      node({ type: "research", description: "fetch credentials from vault", risk_level: "L1" }),
      cfg({ level: "full", alwaysConfirm: [], pauseOnAuditFail: false, pauseOnBudgetExceed: false })
    );
    expect(d.pause).toBe(true);
    expect(d.reason).toContain("hard_floor");
  });
});

// ─── sanitizeAutonomyConfig ──────────────────────────────────────────────────

describe("sanitizeAutonomyConfig (fail-closed)", () => {
  it("returns the full guarded default for a non-object block", () => {
    expect(sanitizeAutonomyConfig("nope")).toEqual(defaultAutonomyConfig());
    expect(sanitizeAutonomyConfig(null)).toEqual(defaultAutonomyConfig());
    expect(sanitizeAutonomyConfig(undefined)).toEqual(defaultAutonomyConfig());
  });

  it("drops an invalid level back to guarded", () => {
    expect(sanitizeAutonomyConfig({ level: "yolo" }).level).toBe("guarded");
  });

  it("keeps a valid level", () => {
    expect(sanitizeAutonomyConfig({ level: "full" }).level).toBe("full");
    expect(sanitizeAutonomyConfig({ level: "manual" }).level).toBe("manual");
  });

  it("drops invalid operation types from alwaysConfirm, keeping valid ones", () => {
    const c = sanitizeAutonomyConfig({ alwaysConfirm: ["git_push", "rm_the_world", "file_delete"] });
    expect(c.alwaysConfirm).toEqual(["git_push", "file_delete"]);
  });

  it("falls back to default alwaysConfirm when every item is invalid", () => {
    const c = sanitizeAutonomyConfig({ alwaysConfirm: ["bogus", "garbage"] });
    expect(c.alwaysConfirm).toEqual(defaultAutonomyConfig().alwaysConfirm);
  });

  it("respects an explicit empty alwaysConfirm (gate nothing but the floor)", () => {
    expect(sanitizeAutonomyConfig({ alwaysConfirm: [] }).alwaysConfirm).toEqual([]);
  });

  it("defaults non-boolean pause flags to true", () => {
    const c = sanitizeAutonomyConfig({ pauseOnAuditFail: "yes", pauseOnBudgetExceed: 0 });
    expect(c.pauseOnAuditFail).toBe(true);
    expect(c.pauseOnBudgetExceed).toBe(true);
  });

  it("honors explicit false pause flags", () => {
    const c = sanitizeAutonomyConfig({ pauseOnAuditFail: false, pauseOnBudgetExceed: false });
    expect(c.pauseOnAuditFail).toBe(false);
    expect(c.pauseOnBudgetExceed).toBe(false);
  });

  it("sanitizeAutonomyPartial returns only present-and-valid fields", () => {
    expect(sanitizeAutonomyPartial({ level: "full" })).toEqual({ level: "full" });
    expect(sanitizeAutonomyPartial({ level: "bad" })).toEqual({});
    expect(sanitizeAutonomyPartial({})).toEqual({});
  });

  it("isAutonomyLevel guards the three valid levels", () => {
    expect(isAutonomyLevel("full")).toBe(true);
    expect(isAutonomyLevel("guarded")).toBe(true);
    expect(isAutonomyLevel("manual")).toBe(true);
    expect(isAutonomyLevel("turbo")).toBe(false);
    expect(isAutonomyLevel(3 as unknown)).toBe(false);
  });
});
