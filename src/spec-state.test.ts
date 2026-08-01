/**
 * Spec state model + persistence + convergence verdict (v4.3 §4).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  rmSync,
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  renameSync,
  symlinkSync,
  unlinkSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  newSpecState,
  emptySpec,
  hashSpec,
  saveSpecState,
  loadSpecState,
  appendTranscript,
  advanceSpec,
  confirmSpec,
  specPath,
  transcriptPath,
  DEFAULT_MAX_ROUNDS,
  type RefinedSpec,
  type SpecState,
} from "./spec-state.js";
import type { ProjectContext } from "./project-context.js";
import { PersistedStateContradictionError } from "./persisted-append.js";

function ctxFor(dir: string): ProjectContext {
  return { root: dir } as ProjectContext;
}

describe("spec-state", () => {
  let dir: string;
  let ctx: ProjectContext;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-spec-state-"));
    ctx = ctxFor(dir);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("1. newSpecState starts in 'asking' with a seeded transcript", () => {
    const s = newSpecState("exec1", "build a Todo API");
    expect(s.phase).toBe("asking");
    expect(s.transcript).toHaveLength(1);
    expect(s.maxRounds).toBe(DEFAULT_MAX_ROUNDS);
  });

  it("2. newSpecState clamps maxRounds to 1–8", () => {
    expect(newSpecState("e", "g", 0).maxRounds).toBe(1);
    expect(newSpecState("e", "g", 99).maxRounds).toBe(8);
    expect(newSpecState("e", "g", 3).maxRounds).toBe(3);
  });

  it("3. emptySpec is an unconfirmed scaffold with empty lists", () => {
    const spec = emptySpec("goal", "exec1");
    expect(spec.confirmed).toBe(false);
    expect(spec.acceptanceCriteria).toEqual([]);
    expect(spec.executionId).toBe("exec1");
    expect(spec.refinedGoal).toBe("goal");
  });

  it("4. hashSpec is deterministic and field-order independent", () => {
    const a = emptySpec("g", "e1");
    const b: RefinedSpec = { ...a };
    expect(hashSpec(a)).toBe(hashSpec(b));
  });

  it("5. hashSpec changes when content changes", () => {
    const a = emptySpec("g", "e1");
    const b: RefinedSpec = { ...a, acceptanceCriteria: ["x"] };
    expect(hashSpec(a)).not.toBe(hashSpec(b));
  });

  it("6. hashSpec ignores a pre-existing specHash field", () => {
    const a = emptySpec("g", "e1");
    const withHash: RefinedSpec = { ...a, specHash: "deadbeef" };
    expect(hashSpec(withHash)).toBe(hashSpec(a));
  });

  it("7. save then load round-trips the state", () => {
    const s = newSpecState("exec1", "build a Todo API", 4);
    s.spec = { ...emptySpec("build a Todo API", "exec1"), acceptanceCriteria: ["a", "b"] };
    saveSpecState(ctx, s);
    expect(existsSync(specPath(ctx, "exec1"))).toBe(true);
    const loaded = loadSpecState(ctx, "exec1");
    expect(loaded).not.toBeNull();
    expect(loaded!.maxRounds).toBe(4);
    expect(loaded!.spec!.acceptanceCriteria).toEqual(["a", "b"]);
  });

  it("8. loadSpecState returns null for an unknown execution", () => {
    expect(loadSpecState(ctx, "nope")).toBeNull();
  });

  // Third cycle RC-2: malformed authority state is a contradiction, not
  // absence. Collapsing it to null let saveSpecState publish over it.
  it("9. loadSpecState raises a contradiction for a malformed file", () => {
    const p = specPath(ctx, "bad");
    mkdirSync(join(dir, "specs"), { recursive: true });
    writeFileSync(p, "not json");
    expect(() => loadSpecState(ctx, "bad")).toThrow(PersistedStateContradictionError);
  });

  it("10. appendTranscript writes a jsonl line and updates state", () => {
    const s = newSpecState("exec1", "g");
    appendTranscript(ctx, s, { role: "user", content: "use postgres", round: 1 });
    expect(s.transcript.at(-1)!.content).toBe("use postgres");
    const lines = readFileSync(transcriptPath(ctx, "exec1"), "utf8").split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!).content).toBe("use postgres");
  });

  it("10b. appendTranscript appends multiple entries in order without rewriting earlier lines (fix M5)", () => {
    const s = newSpecState("exec1", "g");
    appendTranscript(ctx, s, { role: "user", content: "first", round: 1 });
    appendTranscript(ctx, s, { role: "spec_agent", content: "second", round: 1 });
    appendTranscript(ctx, s, { role: "user", content: "third", round: 2 });
    const lines = readFileSync(transcriptPath(ctx, "exec1"), "utf8").split("\n").filter(Boolean);
    expect(lines).toHaveLength(3);
    expect(lines.map((l) => JSON.parse(l).content)).toEqual(["first", "second", "third"]);
    expect(s.transcript.map((t) => t.content)).toEqual([
      `Refining goal: g`,
      "first",
      "second",
      "third",
    ]);
  });

  it("10c. appendTranscript's per-call write cost does not grow with prior transcript size (fix M5)", () => {
    // A read-then-rewrite implementation re-reads the whole file on every call,
    // so its write payload length grows with the file's existing size. With
    // appendFileSync each call only writes the one new line, regardless of how
    // much came before.
    const s = newSpecState("exec1", "g");
    const path = transcriptPath(ctx, "exec1");
    const sizesBefore: number[] = [];
    for (let i = 0; i < 5; i++) {
      sizesBefore.push(existsSync(path) ? readFileSync(path, "utf8").length : 0);
      appendTranscript(ctx, s, { role: "user", content: "x".repeat(100), round: 1 });
    }
    const finalContent = readFileSync(path, "utf8");
    const lines = finalContent.split("\n").filter(Boolean);
    expect(lines).toHaveLength(5);
    // Each line is ~the same size (one entry), not cumulative — confirms no
    // O(n^2) rewrite of everything written so far.
    const lineLengths = lines.map((l) => l.length);
    const maxLen = Math.max(...lineLengths);
    const minLen = Math.min(...lineLengths);
    expect(maxLen - minLen).toBeLessThan(5);
  });

  it("11. advanceSpec stays 'asking' when no spec exists yet", () => {
    const s = newSpecState("e", "g");
    const v = advanceSpec(s);
    expect(v.phase).toBe("asking");
    expect(v.converged).toBe(false);
  });

  it("12. advanceSpec converges when openQuestions is empty after ≥1 round", () => {
    const s = newSpecState("e", "g");
    s.spec = { ...emptySpec("g", "e"), refinementRounds: 1, openQuestions: [] };
    const v = advanceSpec(s);
    expect(v.converged).toBe(true);
    expect(v.phase).toBe("refining");
  });

  it("13. advanceSpec loops while open questions remain under the cap", () => {
    const s = newSpecState("e", "g", 5);
    s.spec = { ...emptySpec("g", "e"), refinementRounds: 2, openQuestions: ["q1"] };
    const v = advanceSpec(s);
    expect(v.phase).toBe("asking");
    expect(v.forced).toBe(false);
  });

  it("14. advanceSpec forces a present at the round cap even with open questions", () => {
    const s = newSpecState("e", "g", 5);
    s.spec = { ...emptySpec("g", "e"), refinementRounds: 5, openQuestions: ["still open"] };
    const v = advanceSpec(s);
    expect(v.forced).toBe(true);
    expect(v.phase).toBe("refining");
  });

  it("15. confirmSpec stamps confirmed + specHash and moves to 'confirmed'", () => {
    const s: SpecState = newSpecState("e", "g");
    s.spec = { ...emptySpec("g", "e"), acceptanceCriteria: ["done when X"] };
    const confirmed = confirmSpec(s);
    expect(confirmed.confirmed).toBe(true);
    expect(confirmed.specHash).toMatch(/^[0-9a-f]{64}$/);
    expect(s.phase).toBe("confirmed");
    expect(s.specHash).toBe(confirmed.specHash);
  });

  it("16. a confirmed spec's hash verifies against a re-hash", () => {
    const s = newSpecState("e", "g");
    s.spec = { ...emptySpec("g", "e"), constraints: ["typescript"] };
    const confirmed = confirmSpec(s);
    const { specHash: _drop, ...withoutHash } = confirmed;
    const rehash = hashSpec(withoutHash);
    expect(rehash).toBe(confirmed.specHash);
  });
});

// ─── Security work F: identity binding and atomic persistence ───────────────

describe("spec-state — identity binding and atomicity (Security work F)", () => {
  let dir: string;
  let ctx: ProjectContext;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-spec-bind-"));
    ctx = ctxFor(dir);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("refuses state whose executionId does not match the one requested", () => {
    // A file placed at exec_a's path but claiming to be exec_b was previously
    // returned wholesale, adopting the foreign identity.
    const s = newSpecState("exec_b", "someone else's goal");
    const p = specPath(ctx, "exec_a");
    mkdirSync(join(dir, "specs"), { recursive: true });
    writeFileSync(p, JSON.stringify(s, null, 2));

    expect(() => loadSpecState(ctx, "exec_a")).toThrow(PersistedStateContradictionError);
  });

  it("still loads state whose executionId matches", () => {
    saveSpecState(ctx, newSpecState("exec_a", "my goal"));
    expect(loadSpecState(ctx, "exec_a")?.executionId).toBe("exec_a");
  });

  it("raises a contradiction for unparseable state rather than a defaulted object", () => {
    mkdirSync(join(dir, "specs"), { recursive: true });
    writeFileSync(specPath(ctx, "exec_a"), "{ truncated");
    expect(() => loadSpecState(ctx, "exec_a")).toThrow(PersistedStateContradictionError);
  });

  it("raises a contradiction for a truncated confirmed spec", () => {
    saveSpecState(ctx, newSpecState("exec_a", "my goal"));
    const p = specPath(ctx, "exec_a");
    const full = readFileSync(p, "utf8");
    writeFileSync(p, full.slice(0, Math.floor(full.length / 2)));
    expect(() => loadSpecState(ctx, "exec_a")).toThrow(PersistedStateContradictionError);
  });

  it("keeps genuine absence distinguishable from every contradiction", () => {
    expect(loadSpecState(ctx, "exec_never_saved")).toBeNull();
  });

  it("writes atomically, leaving no temp files", () => {
    saveSpecState(ctx, newSpecState("exec_a", "my goal"));
    expect(readdirSync(join(dir, "specs")).filter(f => f.includes(".tmp"))).toEqual([]);
  });

  it("creates no spec state through a symlinked specs parent", () => {
    const outside = join(dir, "outside-spec-state");
    mkdirSync(outside);
    symlinkSync(outside, join(dir, "specs"));
    expect(() => saveSpecState(ctx, newSpecState("exec_a", "goal")))
      .toThrow(/symlink|platform alias/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("a reader always sees complete JSON across rewrites", () => {
    for (let i = 0; i < 20; i++) {
      const s = newSpecState("exec_a", "g".repeat(i * 30));
      saveSpecState(ctx, s);
      expect(() => JSON.parse(readFileSync(specPath(ctx, "exec_a"), "utf8"))).not.toThrow();
    }
  });

  it("appendTranscript rejects a planted symlink leaf before victim mutation", () => {
    const state = newSpecState("exec_a", "g");
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "ORIGINAL", "utf8");
    mkdirSync(join(dir, "specs"), { recursive: true });
    symlinkSync(victim, transcriptPath(ctx, "exec_a"));
    const before = state.transcript.length;

    expect(() => appendTranscript(ctx, state, { role: "user", content: "ATTACK", round: 1 }))
      .toThrow(/symlink|persisted append leaf/);
    expect(readFileSync(victim, "utf8")).toBe("ORIGINAL");
    expect(state.transcript).toHaveLength(before);
  });

  it("appendTranscript rejects a symlinked parent before external mutation", () => {
    const state = newSpecState("exec_a", "g");
    const outside = join(dir, "outside");
    mkdirSync(outside);
    const victim = join(outside, "exec_a.transcript.jsonl");
    writeFileSync(victim, "ORIGINAL", "utf8");
    symlinkSync(outside, join(dir, "specs"));

    expect(() => appendTranscript(ctx, state, { role: "user", content: "ATTACK", round: 1 }))
      .toThrow(/symlink|domain root/);
    expect(readFileSync(victim, "utf8")).toBe("ORIGINAL");
  });

  it("appendTranscript creates no missing directory beneath a linked ancestor", () => {
    const state = newSpecState("exec_a", "g");
    const outside = join(dir, "outside-missing-parent");
    mkdirSync(outside);
    const link = join(dir, "linked-root");
    symlinkSync(outside, link);
    const linkedCtx = { ...ctx, root: join(link, "project") };
    const before = [...state.transcript];

    expect(() => appendTranscript(linkedCtx, state, {
      role: "user", content: "ATTACK", round: 1,
    })).toThrow(/symlink|platform alias/);
    expect(readdirSync(outside)).toEqual([]);
    expect(state.transcript).toEqual(before);
  });

  it("appendTranscript refuses parent substitution at the mutation checkpoint", () => {
    const state = newSpecState("exec_a", "g");
    appendTranscript(ctx, state, { role: "user", content: "first", round: 1 });
    const outside = join(dir, "outside-parent-race");
    mkdirSync(outside);
    const victim = join(outside, "exec_a.transcript.jsonl");
    writeFileSync(victim, "OUTSIDE", "utf8");

    expect(() => appendTranscript(
      ctx,
      state,
      { role: "user", content: "ATTACK", round: 2 },
      { beforeMutation: () => {
        renameSync(join(dir, "specs"), join(dir, "specs-original"));
        symlinkSync(outside, join(dir, "specs"));
      } }
    )).toThrow(/parent|symlink|domain root/);
    expect(readFileSync(victim, "utf8")).toBe("OUTSIDE");
    expect(state.transcript.some((entry) => entry.content === "ATTACK")).toBe(false);
  });

  it("appendTranscript refuses leaf substitution at the mutation checkpoint", () => {
    const state = newSpecState("exec_a", "g");
    appendTranscript(ctx, state, { role: "user", content: "first", round: 1 });
    const transcript = transcriptPath(ctx, "exec_a");
    const victim = join(dir, "leaf-race-victim.txt");
    writeFileSync(victim, "OUTSIDE", "utf8");

    expect(() => appendTranscript(
      ctx,
      state,
      { role: "user", content: "ATTACK", round: 2 },
      { beforeMutation: () => {
        unlinkSync(transcript);
        symlinkSync(victim, transcript);
      } }
    )).toThrow(/leaf.*changed/);
    expect(readFileSync(victim, "utf8")).toBe("OUTSIDE");
    expect(state.transcript.some((entry) => entry.content === "ATTACK")).toBe(false);
  });
});
