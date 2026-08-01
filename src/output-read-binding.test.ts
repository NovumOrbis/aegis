/**
 * Descriptor-bound output read regressions (third cycle, RC-7 — row RB3-05).
 *
 * `readLeaf` observed the leaf's identity on a pathname and then called
 * `readFileSync(physical)`, which RE-RESOLVES that pathname at open time. A
 * leaf replaced with a symlink between the observation and the read was
 * therefore followed, and the external target read.
 *
 * The existing M9 mutation test (`output-containment.test.ts`) substitutes only
 * via `afterContainment`, which fires BEFORE the observation, so it cannot
 * reach the open-time window at all. This suite drives the new `beforeOpen`
 * seam — the read-side analogue of the write-side mutation runner — and asserts
 * both that the read refuses and that the external target was never opened.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { OutputAuthorityError, OutputScope } from "./output-paths.js";

const EXEC = "exec_readbind00001";

let dir: string;
let root: string;
let outside: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aegis-readbind-"));
  root = join(dir, "outputs", EXEC);
  outside = join(dir, "outside");
  mkdirSync(outside, { recursive: true, mode: 0o700 });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/**
 * atime is the only observable that distinguishes "opened" from "not opened"
 * without a syscall tracer. Recorded before and compared after.
 */
function atimeOf(path: string): number {
  return statSync(path).atimeMs;
}

describe("RB3-05 — the output read is descriptor-bound and no-follow", () => {
  it("refuses a leaf replaced by a symlink between observation and open", () => {
    const scope = OutputScope.open(root, EXEC);
    scope.writeLeaf("n1", "ORIGINAL");
    const victim = join(outside, "victim.txt");
    writeFileSync(victim, "VICTIM SECRET", { mode: 0o600 });
    const victimAtimeBefore = atimeOf(victim);

    let seamFired = false;
    let thrown: unknown = null;
    let returned: unknown = "not-returned";
    try {
      returned = scope.readLeaf("n1", {
        beforeOpen: (observedLeaf) => {
          seamFired = true;
          // The exact window a pathname-based read leaves open: identity has
          // already been observed on a regular file, and the object is swapped
          // for a link to an external target before the open.
          unlinkSync(observedLeaf);
          symlinkSync(victim, observedLeaf);
        },
      });
    } catch (err) {
      thrown = err;
    }

    expect(seamFired).toBe(true);
    expect(returned).toBe("not-returned");
    expect(thrown).toBeInstanceOf(OutputAuthorityError);
    // The refusal comes from the OPEN itself: O_NOFOLLOW makes the kernel
    // return ELOOP at the final component, so no descriptor to the external
    // target is ever obtained. This is stronger than an after-the-fact identity
    // check — the victim cannot have been read.
    expect((thrown as { code?: string }).code).toBe("symlink_component");
    expect((thrown as Error).message).toMatch(/ELOOP/);
    // Corroborating observable: the victim's access time is untouched.
    expect(atimeOf(victim)).toBe(victimAtimeBefore);
    expect(readFileSync(victim, "utf8")).toBe("VICTIM SECRET");
  });

  it("refuses a leaf replaced by a different regular file between observation and open", () => {
    const scope = OutputScope.open(root, EXEC);
    scope.writeLeaf("n1", "ORIGINAL");
    const impostor = join(outside, "impostor.txt");
    writeFileSync(impostor, "IMPOSTOR", { mode: 0o600 });

    expect(() =>
      scope.readLeaf("n1", {
        beforeOpen: (observedLeaf) => {
          // Same pathname, different object — the descriptor must not be
          // accepted just because something readable is there.
          renameSync(impostor, observedLeaf);
        },
      })
    ).toThrow(/opened a different object|changed during the read/);
  });

  it("refuses a leaf whose ownership metadata changes between observation and open", () => {
    const scope = OutputScope.open(root, EXEC);
    scope.writeLeaf("n1", "ORIGINAL");

    expect(() =>
      scope.readLeaf("n1", {
        beforeOpen: (observedLeaf) => chmodSync(observedLeaf, 0o644),
      })
    ).toThrow(/opened a different object|changed during the read/);
  });

  it("refuses a leaf that disappears between observation and open", () => {
    const scope = OutputScope.open(root, EXEC);
    scope.writeLeaf("n1", "ORIGINAL");

    expect(() =>
      scope.readLeaf("n1", {
        beforeOpen: (observedLeaf) => unlinkSync(observedLeaf),
      })
    ).toThrow(/disappeared between observation and open/);
  });

  it("still returns the bytes when nothing changes", () => {
    const scope = OutputScope.open(root, EXEC);
    scope.writeLeaf("n1", "ORIGINAL CONTENT");
    expect(scope.readLeaf("n1")).toBe("ORIGINAL CONTENT");
  });

  it("still returns null for a genuinely absent leaf", () => {
    const scope = OutputScope.open(root, EXEC);
    scope.writeLeaf("n1", "x");
    expect(scope.readLeaf("n2")).toBeNull();
  });

  it("the production consumer reaches the descriptor-bound read", async () => {
    // SubAgentBridge.readOutput is the production entrypoint; consistency
    // checking reads node outputs through it.
    const { SubAgentBridge } = await import("./subagent-bridge.js");
    const bridge = new SubAgentBridge(EXEC, { outputDir: root });
    const scope = OutputScope.open(root, EXEC);
    scope.writeLeaf("n1", "BRIDGE CONTENT");

    expect(bridge.readOutput("n1")).toBe("BRIDGE CONTENT");

    // And the same refusal reaches it: a symlinked leaf is never followed.
    const victim = join(outside, "bridge-victim.txt");
    writeFileSync(victim, "BRIDGE VICTIM", { mode: 0o600 });
    const leaf = scope.physicalLeafPath("n1");
    unlinkSync(leaf);
    symlinkSync(victim, leaf);

    expect(() => bridge.readOutput("n1")).toThrow(OutputAuthorityError);
    expect(readFileSync(victim, "utf8")).toBe("BRIDGE VICTIM");
  });
});
