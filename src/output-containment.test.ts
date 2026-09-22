/**
 * Physical output containment suite (Security work C — the U044 guard).
 *
 * This is the FOCUSED suite the mutation harness
 * (`scripts/mutation-output-guard.mjs`) runs against deliberately broken
 * copies of `output-paths.ts`. Every test here must fail when the guard is
 * disabled, deleted, or inverted — that is the evidence the tests actually
 * bind the guard rather than merely exercising it.
 *
 * Required scenarios: containment established before authority is accepted;
 * escaped absolute and relative paths; symlinked ancestors and leaves;
 * cross-execution output reuse; output path and execution identity bound.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
  existsSync,
  statSync,
  readdirSync,
  unlinkSync,
} from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import {
  OutputScope,
  OutputAuthorityError,
  assertContained,
  assertSafeNodeId,
  inspectAnchorChain,
  observeIdentity,
  sameObject,
  EXECUTION_MARKER,
  executionScopedOutputsDir,
} from "./output-paths.js";

const EXEC = "exec_containment01";

describe("output containment guard (Security work C / U044)", () => {
  let dir: string;
  let root: string;
  let outside: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-contain-"));
    root = join(dir, "outputs", EXEC);
    outside = join(dir, "outside");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    writeFileSync(join(root, EXECUTION_MARKER), EXEC, { mode: 0o600 });
    mkdirSync(outside, { recursive: true, mode: 0o700 });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // ── containment established before authority is accepted ─────────────────

  describe("authority is established before it is accepted", () => {
    it("creates a missing execution root without accepting an unscoped path", () => {
      expect(() => OutputScope.open(join(dir, "nope", EXEC), EXEC)).not.toThrow();
      expect(() => inspectAnchorChain(join(dir, "definitely-absent"))).toThrow(
        OutputAuthorityError
      );
      expect(() => OutputScope.open(join(dir, "nope", "shared"), EXEC)).toThrow(/only execution-scoped/);
    });

    it("refuses a root that is a regular file, not a directory", () => {
      const filePath = join(dir, "a-file");
      writeFileSync(filePath, "x");
      expect(() => inspectAnchorChain(filePath)).toThrow(/not a directory/);
    });

    it("captures the root identity at open", () => {
      const scope = OutputScope.open(root, EXEC);
      const observed = observeIdentity(scope.root)!;
      expect(sameObject(scope.rootIdentity, observed)).toBe(true);
    });

    it("creates the root privately (0700)", () => {
      const fresh = join(dir, "fresh-root", EXEC);
      OutputScope.open(fresh, EXEC);
      expect(statSync(fresh).mode & 0o777).toBe(0o700);
    });
  });

  // ── escaped absolute and relative paths ──────────────────────────────────

  describe("escaped paths fail", () => {
    it("rejects a relative traversal in the node id", () => {
      const scope = OutputScope.open(root, EXEC);
      expect(() => scope.leafPath("../escaped")).toThrow(OutputAuthorityError);
      expect(() => scope.leafPath("../../escaped")).toThrow(OutputAuthorityError);
      expect(() => scope.leafPath("a/../../b")).toThrow(OutputAuthorityError);
    });

    it("rejects an absolute node id", () => {
      const scope = OutputScope.open(root, EXEC);
      expect(() => scope.leafPath("/etc/passwd")).toThrow(OutputAuthorityError);
    });

    it("rejects node ids containing separators", () => {
      const scope = OutputScope.open(root, EXEC);
      expect(() => scope.leafPath("sub/dir")).toThrow(OutputAuthorityError);
      expect(() => scope.leafPath("sub\\dir")).toThrow(OutputAuthorityError);
    });

    it("rejects a NUL byte in the node id", () => {
      const scope = OutputScope.open(root, EXEC);
      expect(() => scope.leafPath("a\0b")).toThrow(OutputAuthorityError);
    });

    it("rejects empty, dot and dot-dot node ids", () => {
      for (const bad of ["", ".", ".."]) {
        expect(() => assertSafeNodeId(bad)).toThrow(OutputAuthorityError);
      }
    });

    it("uses the central node-id grammar for flag-like and padded names", () => {
      for (const bad of ["-flag", "node ", " node", "node.name"]) {
        expect(() => assertSafeNodeId(bad)).toThrow(OutputAuthorityError);
      }
    });

    it("assertContained rejects a leaf outside the root", () => {
      expect(() => assertContained(root, join(outside, "x.txt"))).toThrow(/outside the output root/);
    });

    it("assertContained rejects a sibling-prefix path (root-prefix confusion)", () => {
      // `<root>-evil` shares a string prefix with `<root>` but is NOT inside it.
      const sibling = `${root}-evil`;
      mkdirSync(sibling, { recursive: true });
      expect(() => assertContained(root, join(sibling, "x.txt"))).toThrow(/outside the output root/);
    });

    it("accepts a legitimate leaf inside the root", () => {
      expect(() => assertContained(root, join(root, "n1.txt"))).not.toThrow();
    });
  });

  // ── symlinked leaves ─────────────────────────────────────────────────────

  describe("symlinked leaves fail", () => {
    it("refuses to write through a symlinked leaf", () => {
      const target = join(outside, "captured.txt");
      writeFileSync(target, "ORIGINAL");
      mkdirSync(join(root, "n1"), { recursive: true });
      symlinkSync(target, join(root, "n1", "n1.txt"));

      const scope = OutputScope.open(root, EXEC);
      expect(() => scope.writeLeaf("n1", "ATTACKER PAYLOAD")).toThrow(OutputAuthorityError);
      // The link target was not written through.
      expect(readFileSync(target, "utf8")).toBe("ORIGINAL");
    });

    it("refuses to read through a symlinked leaf", () => {
      const target = join(outside, "secret.txt");
      writeFileSync(target, "SECRET");
      mkdirSync(join(root, "n1"), { recursive: true });
      symlinkSync(target, join(root, "n1", "n1.txt"));

      const scope = OutputScope.open(root, EXEC);
      expect(() => scope.readLeaf("n1")).toThrow(OutputAuthorityError);
    });

    it("M9: refuses when a regular leaf becomes a symlink after containment", () => {
      const scope = OutputScope.open(root, EXEC);
      const leaf = scope.writeLeaf("n1", "ORIGINAL");
      const victim = join(outside, "m9-victim.txt");
      writeFileSync(victim, "VICTIM", "utf8");

      let thrown: unknown;
      try {
        scope.readLeaf("n1", {
          afterContainment: (observedLeaf) => {
            expect(observedLeaf.endsWith(join("n1", "n1.txt"))).toBe(true);
            unlinkSync(observedLeaf);
            symlinkSync(victim, observedLeaf);
          },
        });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(OutputAuthorityError);
      expect((thrown as OutputAuthorityError).code).toBe("symlink_component");
      expect((thrown as Error).message).toMatch(/through a symlink/);
      expect(readFileSync(victim, "utf8")).toBe("VICTIM");
    });

    it("refuses a symlinked intermediate directory inside the root", () => {
      symlinkSync(outside, join(root, "sub"));
      expect(() => assertContained(root, join(root, "sub", "x.txt"))).toThrow(
        /is a symlink inside the output root/
      );
    });

    it("refuses a dangling symlinked leaf", () => {
      mkdirSync(join(root, "n1"), { recursive: true });
      symlinkSync(join(outside, "does-not-exist"), join(root, "n1", "n1.txt"));
      const scope = OutputScope.open(root, EXEC);
      expect(() => scope.writeLeaf("n1", "x")).toThrow(OutputAuthorityError);
    });

    it("excludes symlinks from the node listing", () => {
      const scope = OutputScope.open(root, EXEC);
      scope.writeLeaf("real", "data");
      mkdirSync(join(root, "fake"), { recursive: true });
      symlinkSync(join(outside, "elsewhere.txt"), join(root, "fake", "fake.txt"));
      expect(scope.listNodeIds()).toEqual(["real"]);
    });
  });

  // ── substituted / re-pointed ancestors ───────────────────────────────────

  describe("ancestor substitution fails", () => {
    /**
     * A pre-existing platform symlink in an ancestor (e.g. macOS /var) is fine
     * — what must fail is an ancestor being RE-POINTED after authority was
     * captured, which silently moves where the root physically lands.
     */
    it("refuses an UNDECLARED ancestor symlink outright at open", () => {
      // Decision 1: an ad-hoc symlink ancestor is not an expected platform
      // alias, so authority is refused when it is established — stronger than
      // accepting it and only noticing a later retarget.
      const realA = join(dir, "realA");
      mkdirSync(join(realA, EXEC), { recursive: true, mode: 0o700 });
      const link = join(dir, "link");
      symlinkSync(realA, link);

      expect(() => OutputScope.open(join(link, EXEC), EXEC)).toThrow(OutputAuthorityError);
      expect(() => OutputScope.open(join(link, EXEC), EXEC)).toThrow(
        /not a declared platform alias/
      );
    });

    it("states that expected-alias acceptance is not general symlink trust", () => {
      const realA = join(dir, "realA2");
      mkdirSync(join(realA, EXEC), { recursive: true, mode: 0o700 });
      const link = join(dir, "link2");
      symlinkSync(realA, link);
      expect(() => OutputScope.open(join(link, EXEC), EXEC)).toThrow(
        /expected-alias acceptance is not general symlink trust/
      );
    });

    it("detects the root being replaced by a different directory", () => {
      const scope = OutputScope.open(root, EXEC);
      const captured = scope.rootIdentity;

      rmSync(root, { recursive: true, force: true });
      mkdirSync(root, { recursive: true, mode: 0o700 });

      const now = observeIdentity(root)!;
      expect(sameObject(captured, now)).toBe(false);
      expect(() => scope.revalidate()).toThrow(/was replaced mid-operation/);
    });

    it("detects the root being replaced by a symlink", () => {
      const scope = OutputScope.open(root, EXEC);
      rmSync(root, { recursive: true, force: true });
      symlinkSync(outside, root);
      expect(() => scope.revalidate()).toThrow(OutputAuthorityError);
    });

    it("detects the root disappearing mid-operation", () => {
      const scope = OutputScope.open(root, EXEC);
      rmSync(root, { recursive: true, force: true });
      expect(() => scope.revalidate()).toThrow(OutputAuthorityError);
    });

    it("does NOT re-capture a replacement root as fresh authority (C6)", () => {
      const scope = OutputScope.open(root, EXEC);
      const captured = scope.rootIdentity;

      rmSync(root, { recursive: true, force: true });
      mkdirSync(root, { recursive: true, mode: 0o700 });

      expect(() => scope.revalidate()).toThrow();
      // The captured identity is unchanged — the replacement was never adopted.
      expect(scope.rootIdentity).toBe(captured);
      expect(() => scope.revalidate()).toThrow(); // still fails on a retry
    });
  });

  // ── cross-execution output reuse ─────────────────────────────────────────

  describe("cross-execution reuse fails on an execution-exclusive root", () => {
    it("writes an execution marker when the root is exclusive", () => {
      const fresh = join(dir, "marker-create", EXEC);
      OutputScope.open(fresh, EXEC);
      expect(existsSync(join(fresh, EXECUTION_MARKER))).toBe(true);
      expect(readFileSync(join(fresh, EXECUTION_MARKER), "utf8")).toBe(EXEC);
    });

    it("refuses a second execution opening the same exclusive root", () => {
      OutputScope.open(root, EXEC);
      expect(() => OutputScope.open(root, "exec_intruder00001", { exclusiveToExecution: true }))
        .toThrow(/only execution-scoped|belongs to execution/);
    });

    it("allows the SAME execution to reopen its root", () => {
      OutputScope.open(root, EXEC);
      expect(() => OutputScope.open(root, EXEC)).not.toThrow();
    });

    it("refuses an existing execution directory with no ownership marker", () => {
      const unbound = join(dir, "unbound", EXEC);
      mkdirSync(unbound, { recursive: true, mode: 0o700 });
      expect(() => OutputScope.open(unbound, EXEC)).toThrow(/has no execution marker/);
    });

    it("refuses an existing execution directory with a foreign marker", () => {
      const foreign = join(dir, "foreign", EXEC);
      mkdirSync(foreign, { recursive: true, mode: 0o700 });
      writeFileSync(join(foreign, EXECUTION_MARKER), "exec_foreign000001", { mode: 0o600 });
      expect(() => OutputScope.open(foreign, EXEC)).toThrow(/belongs to execution/);
    });

    it("revokes authority if the execution marker is replaced after open", () => {
      const scope = OutputScope.open(root, EXEC);
      unlinkSync(join(root, EXECUTION_MARKER));
      writeFileSync(join(root, EXECUTION_MARKER), EXEC, { mode: 0o600 });
      expect(() => scope.writeLeaf("n1", "must not write")).toThrow(/execution marker.*changed/);
      expect(existsSync(join(root, "n1", "n1.txt"))).toBe(false);
    });

    it("revokes authority if marker content changes in place", () => {
      const scope = OutputScope.open(root, EXEC);
      writeFileSync(join(root, EXECUTION_MARKER), "exec_foreign000001", { mode: 0o600 });
      expect(() => scope.writeLeaf("n1", "must not write")).toThrow(/no longer names/);
      expect(existsSync(join(root, "n1", "n1.txt"))).toBe(false);
    });

    it("refuses a symlinked execution marker", () => {
      const target = join(outside, "marker");
      writeFileSync(target, "exec_intruder00001");
      unlinkSync(join(root, EXECUTION_MARKER));
      symlinkSync(target, join(root, EXECUTION_MARKER));
      expect(() => OutputScope.open(root, EXEC, { exclusiveToExecution: true })).toThrow(
        OutputAuthorityError
      );
    });

    it("binds the scope to its execution id", () => {
      const scope = OutputScope.open(root, EXEC);
      expect(scope.executionId).toBe(EXEC);
      expect(scope.exclusiveToExecution).toBe(true);
    });

    it("rejects an empty execution id", () => {
      expect(() => OutputScope.open(root, "")).toThrow(OutputAuthorityError);
    });
  });

  // ── rejected shared-root API is unavailable ──────────────────────────────

  describe("shared project root", () => {
    it("refuses a root that is not scoped by execution id", () => {
      const shared = join(dir, "project-outputs");
      mkdirSync(shared, { recursive: true, mode: 0o700 });
      expect(() => OutputScope.open(shared, EXEC)).toThrow(/only execution-scoped/);
      expect(existsSync(join(shared, EXECUTION_MARKER))).toBe(false);
    });

    it("refuses every execution on the same shared root", () => {
      const shared = join(dir, "project-outputs2");
      mkdirSync(shared, { recursive: true, mode: 0o700 });
      expect(() => OutputScope.open(shared, "exec_a000000000001")).toThrow(/only execution-scoped/);
      expect(() => OutputScope.open(shared, "exec_b000000000001")).toThrow(/only execution-scoped/);
    });

    it("explicit false cannot restore shared authority at runtime", () => {
      const shared = join(dir, "project-outputs3");
      mkdirSync(shared, { recursive: true, mode: 0o700 });
      expect(() => (OutputScope.open as unknown as (...args: unknown[]) => unknown)(shared, EXEC, { exclusiveToExecution: false }))
        .toThrow(/only execution-scoped/);
    });
  });

  // ── happy path stays intact ──────────────────────────────────────────────

  describe("legitimate writes still work", () => {
    it("round-trips an output", () => {
      const scope = OutputScope.open(root, EXEC);
      const p = scope.writeLeaf("n1", "hello output");
      expect(readFileSync(p, "utf8")).toBe("hello output");
      expect(scope.readLeaf("n1")).toBe("hello output");
    });

    it("returns the path in configured terms", () => {
      const scope = OutputScope.open(root, EXEC);
      expect(scope.writeLeaf("n1", "x")).toBe(join(resolve(root), "n1", "n1.txt"));
    });

    it("writes leaves 0600 and leaves no temp files", () => {
      const scope = OutputScope.open(root, EXEC);
      scope.writeLeaf("n1", "x");
      expect(statSync(join(scope.root, "n1", "n1.txt")).mode & 0o777).toBe(0o600);
      expect(readdirSync(join(scope.root, "n1")).filter(f => f.includes(".tmp"))).toEqual([]);
    });

    it("returns null for an absent output rather than throwing", () => {
      const scope = OutputScope.open(root, EXEC);
      expect(scope.readLeaf("never-written")).toBeNull();
    });

    it("overwrites its own output atomically", () => {
      const scope = OutputScope.open(root, EXEC);
      scope.writeLeaf("n1", "first");
      scope.writeLeaf("n1", "second");
      expect(scope.readLeaf("n1")).toBe("second");
    });
  });
});

describe("identity observability", () => {
  it("never accepts two unusable inode-zero snapshots as the same object", () => {
    const zero = { dev: 1n, ino: 0n, type: "file" as const, mode: 0o600, uid: 1, gid: 1 };
    expect(sameObject(zero, { ...zero })).toBe(false);
  });
});

// ─── Security work G: enforcement happens BEFORE I/O ────────────────────────

describe("pre-I/O enforcement ordering (Security work G)", () => {
  let dir: string;
  let root: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-preio-"));
    root = join(dir, "outputs", "exec_preio00000001");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    writeFileSync(join(root, EXECUTION_MARKER), "exec_preio00000001", { mode: 0o600 });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /**
   * The property: an output-authority failure must stop the run BEFORE the
   * sub-agent process is spawned. Previously containment was only checked in
   * saveOutput, so a node that could never write its output still burned a
   * full model invocation and whatever side effects it had.
   */
  it("does not spawn the executor when output authority is refused", async () => {
    const { SubAgentBridge } = await import("./subagent-bridge.js");
    let spawned = 0;
    const bridge = new SubAgentBridge("exec_preio00000001", {
      outputDir: root,
      executor: async () => {
        spawned++;
        return "should never run";
      },
    });

    // Replace the captured root so authority revalidation fails.
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root, { recursive: true, mode: 0o700 });

    await expect(
      bridge.execute(
        { nodeId: "n1", nodeName: "N", nodeType: "implement", description: "x" },
        "exec_preio00000001"
      )
    ).rejects.toThrow(OutputAuthorityError);

    expect(spawned).toBe(0);
  });

  it("does not spawn the executor for an unsafe node id", async () => {
    const { SubAgentBridge } = await import("./subagent-bridge.js");
    let spawned = 0;
    const bridge = new SubAgentBridge("exec_preio00000001", {
      outputDir: root,
      executor: async () => {
        spawned++;
        return "should never run";
      },
    });

    await expect(
      bridge.execute(
        { nodeId: "../escape", nodeName: "N", nodeType: "implement", description: "x" },
        "exec_preio00000001"
      )
    ).rejects.toThrow(OutputAuthorityError);

    expect(spawned).toBe(0);
  });

  it("spawns normally when authority holds", async () => {
    const { SubAgentBridge } = await import("./subagent-bridge.js");
    let spawned = 0;
    const bridge = new SubAgentBridge("exec_preio00000001", {
      outputDir: root,
      executor: async () => {
        spawned++;
        return "real output";
      },
    });

    const r = await bridge.execute(
      { nodeId: "n1", nodeName: "N", nodeType: "implement", description: "x" },
      "exec_preio00000001"
    );
    expect(spawned).toBe(1);
    expect(r.output).toBe("real output");
  });
});

// ─── Decision 3: execution- and node-scoped layout ──────────────────────────

describe("execution-scoped output layout (U044, decision 3)", () => {
  let dir: string;
  let outputsRoot: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-scoped-"));
    outputsRoot = join(dir, "outputs");
    mkdirSync(outputsRoot, { recursive: true, mode: 0o700 });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const A = "exec_aaaa00000001";
  const B = "exec_bbbb00000001";

  function scopeFor(execId: string): OutputScope {
    return OutputScope.open(executionScopedOutputsDir(outputsRoot, execId), execId);
  }

  it("binds all three levels: domain root, execution, node", () => {
    const scope = scopeFor(A);
    const p = scope.writeLeaf("n1", "data");
    expect(p).toBe(join(resolve(outputsRoot), A, "n1", "n1.txt"));
  });

  /**
   * The defect this layout closes: with a shared root, two executions running
   * a node with the same id wrote to the SAME physical file.
   */
  it("two executions sharing a node id never name the same physical object", () => {
    const a = scopeFor(A);
    const b = scopeFor(B);

    const pa = a.writeLeaf("n1", "OUTPUT FROM A");
    const pb = b.writeLeaf("n1", "OUTPUT FROM B");

    expect(pa).not.toBe(pb);
    expect(readFileSync(pa, "utf8")).toBe("OUTPUT FROM A");
    expect(readFileSync(pb, "utf8")).toBe("OUTPUT FROM B");
    // Neither can read the other's.
    expect(a.readLeaf("n1")).toBe("OUTPUT FROM A");
    expect(b.readLeaf("n1")).toBe("OUTPUT FROM B");
  });

  it("an execution cannot address another execution's output", () => {
    scopeFor(B).writeLeaf("n1", "B's SECRET");
    const a = scopeFor(A);
    // Any attempt to reach sideways is a traversal and is refused.
    expect(() => a.leafPath(`../${B}/n1`)).toThrow(OutputAuthorityError);
    expect(a.readLeaf("n1")).toBeNull();
  });

  it("each execution root is exclusively marked", () => {
    scopeFor(A);
    expect(() =>
      OutputScope.open(executionScopedOutputsDir(outputsRoot, A), B, {
        exclusiveToExecution: true,
      })
    ).toThrow(/only execution-scoped|belongs to execution/);
  });

  it("the execution root is exclusive by construction (basename is the exec id)", () => {
    expect(scopeFor(A).exclusiveToExecution).toBe(true);
  });

  it("executionScopedOutputsDir validates the execution id before building a path", () => {
    expect(() => executionScopedOutputsDir(outputsRoot, "../escape")).toThrow();
    expect(() => executionScopedOutputsDir(outputsRoot, "-flag")).toThrow();
  });

  it("node directories are created privately and contained", () => {
    const scope = scopeFor(A);
    scope.writeLeaf("n1", "x");
    expect(statSync(join(scope.root, "n1")).mode & 0o777).toBe(0o700);
    expect(() => assertContained(scope.root, join(scope.root, "n1"))).not.toThrow();
  });

  it("lists only node directories holding a real output file", () => {
    const scope = scopeFor(A);
    scope.writeLeaf("n1", "a");
    scope.writeLeaf("n2", "b");
    mkdirSync(join(scope.root, "n3"), { recursive: true }); // no output file
    expect(scope.listNodeIds()).toEqual(["n1", "n2"]);
  });

  it("rejects a node id that would escape the execution root", () => {
    const scope = scopeFor(A);
    for (const bad of ["../other", "a/b", "..", "/abs"]) {
      expect(() => scope.nodeDir(bad)).toThrow(OutputAuthorityError);
    }
  });
});
