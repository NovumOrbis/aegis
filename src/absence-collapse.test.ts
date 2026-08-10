/**
 * Absence-collapse and overwrite-authority regressions
 * (third cycle, RC-2 + RC-3 — rows RA3x-C and RB3-01).
 *
 * These two roots must be fixed together: closing the absence collapse without
 * adding overwrite refusal (or vice versa) leaves the chain exploitable.
 *
 * RA3x-C: a leading `existsSync` guard plus `return null` on parse/binding
 * failure converted symlink, dangling, malformed and foreign states into an
 * indistinguishable "absent". `existsSync` FOLLOWS links, so a dangling symlink
 * at a decision, spec, checkpoint or audit leaf read as "nothing here" —
 * Review A reproduced `loadBoundDecision` returning
 * `{"ok":false,"code":"decision_absent"}` against a dangling symlink, and
 * `AuditLog.repair` returning `null` with no error at all.
 *
 * RB3-01: the writers then published by unconditional atomic replacement, so
 * the state judged "absent" was silently overwritten. Any regular file at a
 * persisted-state path could be replaced by an execution with no claim to it,
 * and the contradiction was never surfaced.
 *
 * Every case asserts the victim's bytes are unchanged afterwards, and that a
 * contradiction is reported distinguishably from genuine absence.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AuditLog } from "./audit-log.js";
import { CheckpointStore, type NodeCheckpoint } from "./checkpoint-store.js";
import {
  decisionPath,
  loadBoundDecision,
  loadDecision,
  saveDecision,
} from "./decision-store.js";
import { loadSpecState, newSpecState, saveSpecState, specPath } from "./spec-state.js";
import { PersistedStateContradictionError } from "./persisted-append.js";
import type { ProjectContext } from "./project-context.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";

const EXEC = "exec_absence00001";

let dir: string;
let ctx: ProjectContext;
let victim: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aegis-absence-"));
  ctx = { root: dir, name: "absence" } as unknown as ProjectContext;
  victim = join(dir, "victim.txt");
  writeFileSync(victim, "VICTIM BYTES\n", { mode: 0o600 });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function checkpoint(overrides: Partial<NodeCheckpoint> = {}): NodeCheckpoint {
  return {
    version: 1,
    nodeId: "n1",
    executionId: EXEC,
    strategy: "sequential-pipeline",
    completedRounds: [],
    completedSubAgents: [],
    nextRound: 1,
    pendingSubAgents: [],
    tokensBudget: 100,
    tokensUsed: 0,
    savedAt: new Date().toISOString(),
    reason: "budget_exhausted",
    ...overrides,
  } as NodeCheckpoint;
}

/** A dangling symlink: `existsSync` reports false, `lstat` reports a symlink. */
function dangle(path: string): void {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  symlinkSync(join(dir, "does-not-exist"), path);
}

describe("RA3x-C — a dangling leaf is a contradiction, never absence", () => {
  it("loadBoundDecision reports a distinguishable contradiction code", () => {
    const p = decisionPath(dir, EXEC);
    dangle(p);
    const result = loadBoundDecision(p, { executionId: EXEC });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("decision_contradiction");
      // The whole point: not the code genuine absence reports.
      expect(result.code).not.toBe("decision_absent");
    }
  });

  it("loadBoundDecision still reports genuine absence as absence", () => {
    const result = loadBoundDecision(decisionPath(dir, EXEC), { executionId: EXEC });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("decision_absent");
  });

  it("loadDecision raises rather than returning null for a dangling leaf", () => {
    const p = decisionPath(dir, EXEC);
    dangle(p);
    expect(() => loadDecision(p)).toThrow(PersistedStateContradictionError);
    expect(loadDecision(decisionPath(dir, "exec_absent00001"))).toBeNull();
  });

  it("loadSpecState raises rather than returning null for a dangling leaf", () => {
    const p = specPath(ctx, EXEC);
    dangle(p);
    expect(() => loadSpecState(ctx, EXEC)).toThrow(PersistedStateContradictionError);
    expect(loadSpecState(ctx, "exec_absent00001")).toBeNull();
  });

  it("loadCheckpoint raises rather than returning null for a dangling leaf", () => {
    const store = new CheckpointStore(join(dir, "checkpoints"));
    dangle(store.pathFor(EXEC, "n1"));
    expect(() => store.loadCheckpoint(EXEC, "n1")).toThrow(
      PersistedStateContradictionError
    );
    expect(store.loadCheckpoint(EXEC, "never-saved")).toBeNull();
  });

  it("AuditLog.repair raises rather than returning null for a dangling leaf", () => {
    const auditDir = join(dir, "audit");
    mkdirSync(auditDir, { recursive: true, mode: 0o700 });
    const logPath = join(auditDir, "audit-log.jsonl");
    symlinkSync(join(dir, "does-not-exist"), logPath);

    let returned: unknown = "not-called";
    expect(() => {
      returned = new AuditLog(logPath, "absence-suite-secret").repair({ operator: "op" });
    }).toThrow();
    expect(returned).toBe("not-called");
  });
});

describe("RB3-01 — a contradictory record is never silently overwritten", () => {
  it("saveSpecState refuses a malformed record and leaves its bytes intact", () => {
    const p = specPath(ctx, EXEC);
    mkdirSync(join(dir, "specs"), { recursive: true, mode: 0o700 });
    writeFileSync(p, "{ malformed", { mode: 0o600 });

    expect(() => saveSpecState(ctx, newSpecState(EXEC, "my goal"))).toThrow(
      PersistedStateContradictionError
    );
    expect(readFileSync(p, "utf8")).toBe("{ malformed");
  });

  it("saveSpecState refuses a foreign-execution record and leaves its bytes intact", () => {
    const p = specPath(ctx, EXEC);
    mkdirSync(join(dir, "specs"), { recursive: true, mode: 0o700 });
    const foreign = JSON.stringify(newSpecState("exec_foreign00001", "not yours"), null, 2);
    writeFileSync(p, foreign, { mode: 0o600 });

    expect(() => saveSpecState(ctx, newSpecState(EXEC, "my goal"))).toThrow(
      PersistedStateContradictionError
    );
    expect(readFileSync(p, "utf8")).toBe(foreign);
  });

  it("saveSpecState refuses a symlinked record without touching the victim", () => {
    const p = specPath(ctx, EXEC);
    mkdirSync(join(dir, "specs"), { recursive: true, mode: 0o700 });
    symlinkSync(victim, p);

    expect(() => saveSpecState(ctx, newSpecState(EXEC, "my goal"))).toThrow(
      PersistedStateContradictionError
    );
    expect(readFileSync(victim, "utf8")).toBe("VICTIM BYTES\n");
  });

  it("saveCheckpoint refuses a malformed record and leaves its bytes intact", () => {
    const store = new CheckpointStore(join(dir, "checkpoints"));
    const p = store.pathFor(EXEC, "n1");
    mkdirSync(join(dir, "checkpoints", EXEC), { recursive: true, mode: 0o700 });
    writeFileSync(p, "{ malformed", { mode: 0o600 });

    expect(() => store.saveCheckpoint(checkpoint())).toThrow(
      PersistedStateContradictionError
    );
    expect(readFileSync(p, "utf8")).toBe("{ malformed");
  });

  it("saveCheckpoint refuses a foreign-execution record and leaves its bytes intact", () => {
    const store = new CheckpointStore(join(dir, "checkpoints"));
    const p = store.pathFor(EXEC, "n1");
    mkdirSync(join(dir, "checkpoints", EXEC), { recursive: true, mode: 0o700 });
    const foreign = JSON.stringify(checkpoint({ executionId: "exec_foreign00001" }), null, 2);
    writeFileSync(p, foreign, { mode: 0o600 });

    expect(() => store.saveCheckpoint(checkpoint())).toThrow(
      PersistedStateContradictionError
    );
    expect(readFileSync(p, "utf8")).toBe(foreign);
  });

  it("saveDecision refuses a symlinked record without touching the victim", () => {
    const p = decisionPath(dir, EXEC);
    symlinkSync(victim, p);

    expect(() =>
      saveDecision(
        // C3: a decision must carry an approved executor identity to be
        // stampable at all, so the fixture supplies one — otherwise this test
        // would stop exercising the symlink-contradiction path it exists for.
        p,
        { nodes: {}, approvedExecutor: resolveLocalExecutorIdentity({ command: process.execPath }) } as never,
        { planHash: "h" }
      )
    ).toThrow(PersistedStateContradictionError);
    expect(readFileSync(victim, "utf8")).toBe("VICTIM BYTES\n");
  });

  it("the ordinary save/load round trip still works", () => {
    saveSpecState(ctx, newSpecState(EXEC, "my goal"));
    expect(loadSpecState(ctx, EXEC)?.executionId).toBe(EXEC);
    // And a legitimate rewrite of the caller's own record still publishes.
    saveSpecState(ctx, newSpecState(EXEC, "revised goal"));
    expect(loadSpecState(ctx, EXEC)?.executionId).toBe(EXEC);

    const store = new CheckpointStore(join(dir, "checkpoints"));
    store.saveCheckpoint(checkpoint());
    expect(store.loadCheckpoint(EXEC, "n1")?.nodeId).toBe("n1");
    store.saveCheckpoint(checkpoint({ tokensUsed: 42 }));
    expect(store.loadCheckpoint(EXEC, "n1")?.tokensUsed).toBe(42);
  });
});
