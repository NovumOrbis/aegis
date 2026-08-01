/**
 * Persisted-state atomicity and identity binding suite (Security work F;
 * ADR-004 B2-004, controls C2, C9, C10).
 *
 * Governing requirement: all applicable multi-step persisted writes must be
 * atomic, identity-bound, validated before write, protected against concurrent
 * replacement where needed, and recoverable without converting malformed state
 * into accepted state.
 *
 * Covers the spec, checkpoint, decision and approval-ledger writers.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  existsSync,
  statSync,
  renameSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  atomicWriteFile,
  exclusiveCreateFile,
  assertNoSymlink,
  UnsafeDestinationError,
} from "./atomic-file.js";
import { CheckpointStore, type NodeCheckpoint } from "./checkpoint-store.js";
import { observeIdentity } from "./output-paths.js";
import { PersistedStateContradictionError } from "./persisted-append.js";

const EXEC = "exec_persist00001";

describe("atomic file primitives (Security work F)", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-atomic-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  describe("atomicWriteFile", () => {
    it("writes and reads back", () => {
      const p = join(dir, "a.json");
      atomicWriteFile(p, '{"a":1}');
      expect(readFileSync(p, "utf8")).toBe('{"a":1}');
    });

    it("leaves no temp file behind", () => {
      atomicWriteFile(join(dir, "a.json"), "x");
      expect(readdirSync(dir).filter(f => f.includes(".tmp"))).toEqual([]);
    });

    it("replaces existing content completely (no partial overlay)", () => {
      const p = join(dir, "a.json");
      atomicWriteFile(p, "a".repeat(500));
      atomicWriteFile(p, "b", 0o600, {
        priorState: { kind: "replace", identity: observeIdentity(p)! },
      });
      expect(readFileSync(p, "utf8")).toBe("b");
    });

    // Third cycle RC-3: publication is atomic replacement of whatever is at the
    // destination, so a caller that captured no prior identity may not publish
    // over an existing regular file.
    it("refuses to replace an existing regular file with no captured prior identity", () => {
      const p = join(dir, "zero-overwrite.json");
      atomicWriteFile(p, "ORIGINAL");
      expect(() => atomicWriteFile(p, "REPLACEMENT")).toThrow(
        /captured no prior identity/
      );
      expect(readFileSync(p, "utf8")).toBe("ORIGINAL");
    });

    it("refuses a prior identity that is not the object at the destination", () => {
      const p = join(dir, "stale-identity.json");
      const other = join(dir, "other.json");
      atomicWriteFile(p, "ORIGINAL");
      atomicWriteFile(other, "OTHER");
      expect(() =>
        atomicWriteFile(p, "REPLACEMENT", 0o600, {
          priorState: { kind: "replace", identity: observeIdentity(other)! },
        })
      ).toThrow(/is not the object the caller captured/);
      expect(readFileSync(p, "utf8")).toBe("ORIGINAL");
    });

    it("refuses when the caller proved absence but something appeared", () => {
      const p = join(dir, "appeared.json");
      atomicWriteFile(p, "PLANTED");
      expect(() =>
        atomicWriteFile(p, "REPLACEMENT", 0o600, { priorState: { kind: "absent" } })
      ).toThrow(/appeared at .* after the caller proved it absent/);
      expect(readFileSync(p, "utf8")).toBe("PLANTED");
    });

    it("applies the requested mode", () => {
      const p = join(dir, "a.json");
      atomicWriteFile(p, "x", 0o600);
      expect(statSync(p).mode & 0o777).toBe(0o600);
    });

    it("refuses to write through a symlinked destination", () => {
      const target = join(dir, "target.json");
      writeFileSync(target, "ORIGINAL");
      const link = join(dir, "link.json");
      symlinkSync(target, link);

      expect(() => atomicWriteFile(link, "ATTACKER")).toThrow(UnsafeDestinationError);
      expect(readFileSync(target, "utf8")).toBe("ORIGINAL");
    });

    it("refuses a symlinked parent and leaves the external directory unchanged", () => {
      const outside = join(dir, "outside-parent");
      mkdirSync(outside);
      const link = join(dir, "linked-parent");
      symlinkSync(outside, link);
      expect(() => atomicWriteFile(join(link, "state.json"), "ATTACKER"))
        .toThrow(/symlink|platform alias/);
      expect(readdirSync(outside)).toEqual([]);
    });

    it("refuses parent replacement immediately before publication", () => {
      const parent = join(dir, "state-parent");
      const outside = join(dir, "outside-publication");
      mkdirSync(parent);
      mkdirSync(outside);
      const victim = join(outside, "state.json");
      writeFileSync(victim, "ORIGINAL");

      expect(() => atomicWriteFile(join(parent, "state.json"), "ATTACKER", 0o600, {
        beforePublish: () => {
          renameSync(parent, `${parent}-captured`);
          symlinkSync(outside, parent);
        },
      })).toThrow(/parent|symlink|component|generation/);
      expect(readFileSync(victim, "utf8")).toBe("ORIGINAL");
    });

    it("a reader always sees complete JSON across many rewrites", () => {
      const p = join(dir, "a.json");
      for (let i = 0; i < 50; i++) {
        const before = observeIdentity(p);
        atomicWriteFile(p, JSON.stringify({ i, pad: "x".repeat(i * 20) }), 0o600, {
          priorState:
            before === null ? { kind: "absent" } : { kind: "replace", identity: before },
        });
        expect(() => JSON.parse(readFileSync(p, "utf8"))).not.toThrow();
      }
    });
  });

  describe("exclusiveCreateFile", () => {
    it("creates a new file", () => {
      const p = join(dir, "new.txt");
      exclusiveCreateFile(p, "data");
      expect(readFileSync(p, "utf8")).toBe("data");
    });

    it("refuses to overwrite an existing object (C9)", () => {
      const p = join(dir, "new.txt");
      exclusiveCreateFile(p, "first");
      expect(() => exclusiveCreateFile(p, "second")).toThrow();
      expect(readFileSync(p, "utf8")).toBe("first");
    });

    it("refuses a symlinked destination", () => {
      const target = join(dir, "t.txt");
      writeFileSync(target, "ORIGINAL");
      const link = join(dir, "l.txt");
      symlinkSync(target, link);
      expect(() => exclusiveCreateFile(link, "x")).toThrow(UnsafeDestinationError);
      expect(readFileSync(target, "utf8")).toBe("ORIGINAL");
    });
  });

  describe("assertNoSymlink", () => {
    it("passes for an absent path (the create case)", () => {
      expect(() => assertNoSymlink(join(dir, "absent"))).not.toThrow();
    });

    it("passes for a regular file", () => {
      const p = join(dir, "f");
      writeFileSync(p, "x");
      expect(() => assertNoSymlink(p)).not.toThrow();
    });

    it("throws for a symlink", () => {
      const p = join(dir, "l");
      symlinkSync(join(dir, "whatever"), p);
      expect(() => assertNoSymlink(p)).toThrow(UnsafeDestinationError);
    });

    it("throws for a DANGLING symlink rather than treating it as absent", () => {
      const p = join(dir, "dangling");
      symlinkSync(join(dir, "does-not-exist"), p);
      expect(() => assertNoSymlink(p)).toThrow(UnsafeDestinationError);
    });
  });
});

describe("checkpoint store — identity binding and malformed state (Security work F)", () => {
  let dir: string;
  let store: CheckpointStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-ckpt-"));
    store = new CheckpointStore(dir);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function checkpoint(over: Partial<NodeCheckpoint> = {}): NodeCheckpoint {
    return {
      version: 1,
      nodeId: "n1",
      executionId: EXEC,
      strategy: "debate",
      completedRounds: [],
      completedSubAgents: [],
      nextRound: 2,
      pendingSubAgents: [],
      tokensBudget: 1000,
      tokensUsed: 900,
      savedAt: new Date().toISOString(),
      reason: "budget_exceeded",
      ...over,
    } as NodeCheckpoint;
  }

  it("round-trips a checkpoint", () => {
    store.saveCheckpoint(checkpoint());
    expect(store.loadCheckpoint(EXEC, "n1")?.nodeId).toBe("n1");
  });

  it("writes atomically, leaving no temp files", () => {
    store.saveCheckpoint(checkpoint());
    expect(readdirSync(join(dir, EXEC)).filter(f => f.includes(".tmp"))).toEqual([]);
  });

  // ── identity binding ─────────────────────────────────────────────────────

  it("refuses a checkpoint whose executionId does not match", () => {
    store.saveCheckpoint(checkpoint());
    const p = join(dir, EXEC, "n1.json");
    const data = JSON.parse(readFileSync(p, "utf8")) as NodeCheckpoint;
    data.executionId = "exec_someoneelse1";
    writeFileSync(p, JSON.stringify(data));

    expect(() => store.loadCheckpoint(EXEC, "n1")).toThrow(
      PersistedStateContradictionError
    );
  });

  it("refuses a checkpoint whose nodeId does not match its filename", () => {
    store.saveCheckpoint(checkpoint());
    const p = join(dir, EXEC, "n1.json");
    const data = JSON.parse(readFileSync(p, "utf8")) as NodeCheckpoint;
    data.nodeId = "n_other";
    writeFileSync(p, JSON.stringify(data));

    expect(() => store.loadCheckpoint(EXEC, "n1")).toThrow(
      PersistedStateContradictionError
    );
  });

  it("refuses another node's checkpoint copied into this node's path", () => {
    store.saveCheckpoint(checkpoint({ nodeId: "n2", tokensUsed: 5 }));
    const from = join(dir, EXEC, "n2.json");
    const to = join(dir, EXEC, "n1.json");
    writeFileSync(to, readFileSync(from));

    expect(() => store.loadCheckpoint(EXEC, "n1")).toThrow(
      PersistedStateContradictionError
    );
  });

  // ── malformed state is a contradiction, never absence ──────────────────────
  //
  // Third cycle RC-2 inverts these three assertions. Reporting malformed state
  // as `null` made it indistinguishable from "no checkpoint here", and the
  // writer then published straight over a record it had no claim to.

  it("raises a contradiction for unparseable JSON rather than reporting absence", () => {
    mkdirSync(join(dir, EXEC), { recursive: true });
    writeFileSync(join(dir, EXEC, "n1.json"), "{ truncated");
    expect(() => store.loadCheckpoint(EXEC, "n1")).toThrow(
      PersistedStateContradictionError
    );
  });

  it("raises a contradiction for a JSON value that is not an object", () => {
    mkdirSync(join(dir, EXEC), { recursive: true });
    writeFileSync(join(dir, EXEC, "n1.json"), '"just a string"');
    expect(() => store.loadCheckpoint(EXEC, "n1")).toThrow(
      PersistedStateContradictionError
    );
  });

  it("raises a contradiction for a truncated checkpoint", () => {
    store.saveCheckpoint(checkpoint());
    const p = join(dir, EXEC, "n1.json");
    const full = readFileSync(p, "utf8");
    writeFileSync(p, full.slice(0, Math.floor(full.length / 2)));
    expect(() => store.loadCheckpoint(EXEC, "n1")).toThrow(
      PersistedStateContradictionError
    );
  });

  it("keeps genuine absence distinguishable from every contradiction", () => {
    expect(store.loadCheckpoint(EXEC, "never-saved")).toBeNull();
  });

  it("still throws on an unsupported schema version (explicit, not silent)", () => {
    store.saveCheckpoint(checkpoint());
    const p = join(dir, EXEC, "n1.json");
    const data = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
    data.version = 99;
    writeFileSync(p, JSON.stringify(data));
    expect(() => store.loadCheckpoint(EXEC, "n1")).toThrow(/unsupported version/);
  });

  it("returns null for an absent checkpoint", () => {
    expect(store.loadCheckpoint(EXEC, "nope")).toBeNull();
  });

  // ── concurrent replacement ───────────────────────────────────────────────

  it("a checkpoint replaced by a foreign one is refused on the next load", () => {
    store.saveCheckpoint(checkpoint());
    expect(store.loadCheckpoint(EXEC, "n1")).not.toBeNull();

    const p = join(dir, EXEC, "n1.json");
    writeFileSync(p, JSON.stringify(checkpoint({ executionId: "exec_intruder0001" })));
    expect(() => store.loadCheckpoint(EXEC, "n1")).toThrow(
      PersistedStateContradictionError
    );
  });

  it("refuses to save through a symlinked checkpoint path", () => {
    const outside = join(dir, "outside.json");
    writeFileSync(outside, "ORIGINAL");
    mkdirSync(join(dir, EXEC), { recursive: true });
    symlinkSync(outside, join(dir, EXEC, "n1.json"));

    // The symlinked leaf is now refused as a contradiction before publication
    // is even attempted, rather than at the destination check.
    expect(() => store.saveCheckpoint(checkpoint())).toThrow(
      PersistedStateContradictionError
    );
    expect(readFileSync(outside, "utf8")).toBe("ORIGINAL");
  });

  it("creates no checkpoint through a symlinked checkpoint parent", () => {
    const outside = join(dir, "outside-checkpoints");
    mkdirSync(outside);
    const linkedRoot = join(dir, "linked-checkpoints");
    symlinkSync(outside, linkedRoot);
    const linkedStore = new CheckpointStore(linkedRoot);
    expect(() => linkedStore.saveCheckpoint(checkpoint())).toThrow(/symlink|platform alias/);
    expect(readdirSync(outside)).toEqual([]);
  });
});
