/**
 * Expected-anchor-alias policy suite (human architecture decision 1).
 *
 * Required coverage: expected Darwin `/var` and `/tmp` behavior where
 * applicable; an unexpected anchor symlink; an expected alias with the wrong
 * target; an alias retargeted between checkpoints; a symlink AT the domain
 * root; a symlink BELOW the domain root; and physical containment after alias
 * resolution.
 *
 * The governing property throughout: **expected platform alias acceptance is
 * not general symlink trust.**
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  symlinkSync,
  unlinkSync,
  renameSync,
  lstatSync,
  realpathSync,
} from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import {
  classifyAnchorSymlink,
  captureAlias,
  revalidateAlias,
  resolveThroughAliases,
  platformAnchorAliases,
  DARWIN_ANCHOR_ALIASES,
  NO_ANCHOR_ALIASES,
  type AnchorAlias,
} from "./anchor-alias-policy.js";
import { OutputScope, OutputAuthorityError, assertContained, EXECUTION_MARKER } from "./output-paths.js";

const EXEC = "exec_alias000001";
const isDarwin = process.platform === "darwin";
const markExecutionRoot = (root: string): void => {
  writeFileSync(join(root, EXECUTION_MARKER), EXEC, { mode: 0o600 });
};

describe("expected-anchor-alias policy — the table (decision 1)", () => {
  it("declares Darwin aliases and nothing for other platforms", () => {
    expect(platformAnchorAliases("darwin")).toBe(DARWIN_ANCHOR_ALIASES);
    expect(platformAnchorAliases("linux")).toBe(NO_ANCHOR_ALIASES);
    expect(platformAnchorAliases("win32")).toBe(NO_ANCHOR_ALIASES);
  });

  it("gives an UNKNOWN platform an empty table (fails closed, not open)", () => {
    expect(platformAnchorAliases("sunos" as NodeJS.Platform)).toEqual([]);
    expect(platformAnchorAliases("aix" as NodeJS.Platform)).toEqual([]);
  });

  it("the table is frozen — trust cannot be added at runtime", () => {
    expect(Object.isFrozen(DARWIN_ANCHOR_ALIASES)).toBe(true);
    expect(() => {
      (DARWIN_ANCHOR_ALIASES as AnchorAlias[]).push({
        path: "/evil",
        target: "/tmp",
        rationale: "injected",
      });
    }).toThrow();
  });

  it("every declared alias carries an exact path, exact target and a rationale", () => {
    for (const a of DARWIN_ANCHOR_ALIASES) {
      expect(a.path.startsWith("/")).toBe(true);
      expect(a.target.startsWith("/")).toBe(true);
      expect(a.rationale.length).toBeGreaterThan(0);
      expect(Object.isFrozen(a)).toBe(true);
    }
  });
});

describe("expected Darwin platform aliases", () => {
  // These assert the real OS behavior that made a blanket refusal
  // unimplementable. Skipped off Darwin rather than faked.
  it.skipIf(!isDarwin)("accepts the expected /var alias", () => {
    const v = classifyAnchorSymlink("/var", "/some/domain/root");
    expect(v.accepted).toBe(true);
    if (!v.accepted) return;
    expect(v.alias.path).toBe("/var");
    expect(v.observedTarget).toBe("/private/var");
  });

  it.skipIf(!isDarwin)("accepts the expected /tmp alias", () => {
    const v = classifyAnchorSymlink("/tmp", "/some/domain/root");
    expect(v.accepted).toBe(true);
    if (!v.accepted) return;
    expect(v.observedTarget).toBe("/private/tmp");
  });

  it.skipIf(!isDarwin)("accepts the expected /etc alias", () => {
    const v = classifyAnchorSymlink("/etc", "/some/domain/root");
    expect(v.accepted).toBe(true);
    if (!v.accepted) return;
    expect(v.alias.path).toBe("/etc");
    expect(v.observedTarget).toBe(realpathSync("/etc"));
  });

  it.skipIf(!isDarwin)("an output root under /var opens successfully", () => {
    // Use /var explicitly: a test runner may set TMPDIR to /private/tmp, which
    // is physically equivalent but does not traverse the lexical /var alias.
    const dir = mkdtempSync(join("/var/tmp", "aegis-alias-ok-"));
    try {
      const root = join(dir, "outputs", EXEC);
      mkdirSync(root, { recursive: true, mode: 0o700 });
      markExecutionRoot(root);
      const scope = OutputScope.open(root, EXEC);
      expect(scope.capturedAliases.length).toBeGreaterThan(0);
      expect(scope.capturedAliases.some(a => a.path === "/var")).toBe(true);
      expect(() => scope.revalidate()).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!isDarwin)("captures link, target and parent identity for /var", () => {
    const c = captureAlias("/var", "/private/var");
    expect(c.path).toBe("/var");
    expect(c.target).toBe("/private/var");
    for (const k of ["linkDev", "linkIno", "targetDev", "targetIno", "parentDev", "parentIno"] as const) {
      expect(c[k]).toMatch(/^\d+$/);
    }
    // The link and its target are DIFFERENT objects — proving no-follow capture.
    expect(`${c.linkDev}:${c.linkIno}`).not.toBe(`${c.targetDev}:${c.targetIno}`);
  });

  it.skipIf(!isDarwin)("a live /var alias revalidates clean", () => {
    expect(revalidateAlias(captureAlias("/var", "/private/var"))).toBeNull();
  });
});

describe("unexpected and mismatched aliases fail closed", () => {
  let dir: string;
  let domainRoot: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-alias-"));
    domainRoot = join(dir, "domain");
    mkdirSync(domainRoot, { recursive: true, mode: 0o700 });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("rejects an unexpected anchor symlink", () => {
    const target = join(dir, "elsewhere");
    mkdirSync(target, { recursive: true });
    const link = join(dir, "sneaky");
    symlinkSync(target, link);

    const v = classifyAnchorSymlink(link, domainRoot);
    expect(v.accepted).toBe(false);
    if (v.accepted) return;
    expect(v.code).toBe("not_in_policy");
    expect(v.reason).toMatch(/not general symlink trust/);
  });

  it.skipIf(!isDarwin)("rejects an arbitrary alias to /private/var", () => {
    const link = join(dir, "private-var-alias");
    symlinkSync("/private/var", link);

    const v = classifyAnchorSymlink(link, join(dir, "domain"));
    expect(v.accepted).toBe(false);
    if (v.accepted) return;
    expect(v.code).toBe("not_in_policy");
  });

  it("rejects a DECLARED alias path whose target is wrong", () => {
    // Simulate `/var` pointing somewhere it must not, using an injected policy
    // so the real OS is untouched.
    const link = join(dir, "aliaslike");
    const wrongTarget = join(dir, "attacker");
    mkdirSync(wrongTarget, { recursive: true });
    symlinkSync(wrongTarget, link);

    const policy: AnchorAlias[] = [
      { path: link, target: join(dir, "expected"), rationale: "test alias" },
    ];
    const v = classifyAnchorSymlink(link, domainRoot, policy);
    expect(v.accepted).toBe(false);
    if (v.accepted) return;
    expect(v.code).toBe("target_mismatch");
    expect(v.reason).toMatch(/treating as substitution/);
  });

  it("accepts a declared alias whose target matches exactly", () => {
    const link = join(dir, "aliaslike");
    const target = join(dir, "expected");
    mkdirSync(target, { recursive: true });
    symlinkSync(target, link);

    const policy: AnchorAlias[] = [{ path: link, target, rationale: "test alias" }];
    expect(classifyAnchorSymlink(link, domainRoot, policy).accepted).toBe(true);
  });

  it("rejects a symlink AT the domain root", () => {
    const elsewhere = join(dir, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    const rootLink = join(dir, "rootlink");
    symlinkSync(elsewhere, rootLink);

    // Even if the policy declared it, being at the domain root disqualifies it.
    const policy: AnchorAlias[] = [{ path: rootLink, target: elsewhere, rationale: "x" }];
    const v = classifyAnchorSymlink(rootLink, rootLink, policy);
    expect(v.accepted).toBe(false);
    if (v.accepted) return;
    expect(v.code).toBe("inside_domain_root");
  });

  it("rejects a symlink BELOW the domain root even when declared", () => {
    const below = join(domainRoot, "inner");
    const elsewhere = join(dir, "elsewhere2");
    mkdirSync(elsewhere, { recursive: true });
    symlinkSync(elsewhere, below);

    const policy: AnchorAlias[] = [{ path: below, target: elsewhere, rationale: "x" }];
    const v = classifyAnchorSymlink(below, domainRoot, policy);
    expect(v.accepted).toBe(false);
    if (v.accepted) return;
    expect(v.code).toBe("inside_domain_root");
  });

  it("OutputScope refuses a domain root that is itself a symlink", () => {
    const elsewhere = join(dir, "elsewhere3");
    mkdirSync(elsewhere, { recursive: true, mode: 0o700 });
    const rootLink = join(dir, EXEC);
    symlinkSync(elsewhere, rootLink);

    expect(() => OutputScope.open(rootLink, EXEC)).toThrow(OutputAuthorityError);
  });
});

describe("alias retargeting between checkpoints", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-retarget-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("detects a retarget", () => {
    const a = join(dir, "A");
    const b = join(dir, "B");
    mkdirSync(a, { recursive: true });
    mkdirSync(b, { recursive: true });
    const link = join(dir, "alias");
    symlinkSync(a, link);

    const captured = captureAlias(link, a);
    expect(revalidateAlias(captured)).toBeNull();

    unlinkSync(link);
    symlinkSync(b, link);

    expect(revalidateAlias(captured)).toMatch(/retargeted|was replaced/);
  });

  it("detects the alias becoming a real directory", () => {
    const a = join(dir, "A");
    mkdirSync(a, { recursive: true });
    const link = join(dir, "alias");
    symlinkSync(a, link);
    const captured = captureAlias(link, a);

    unlinkSync(link);
    mkdirSync(link, { recursive: true });

    expect(revalidateAlias(captured)).toMatch(/no longer a symlink/);
  });

  it("detects the alias TARGET being replaced", () => {
    const a = join(dir, "A");
    mkdirSync(a, { recursive: true });
    const link = join(dir, "alias");
    symlinkSync(a, link);
    const captured = captureAlias(link, a);

    rmSync(a, { recursive: true, force: true });
    mkdirSync(a, { recursive: true });

    expect(revalidateAlias(captured)).toMatch(/target of expected alias .* was replaced/);
  });

  it("detects the alias containing parent being replaced", () => {
    const a = join(dir, "A");
    mkdirSync(a, { recursive: true });
    const parent = join(dir, "parent");
    mkdirSync(parent, { recursive: true });
    const link = join(parent, "alias");
    symlinkSync(a, link);
    const captured = captureAlias(link, a);

    const parked = `${parent}-parked`;
    renameSync(parent, parked);
    mkdirSync(parent, { recursive: true });
    // Move the same link object back so only its containing-parent generation
    // changed; link and target identity remain intact.
    renameSync(join(parked, "alias"), link);

    expect(revalidateAlias(captured)).toMatch(/containing directory .* was replaced/);
  });

  it("reports a missing observable as a contradiction, not an absence", () => {
    const a = join(dir, "A");
    mkdirSync(a, { recursive: true });
    const link = join(dir, "alias");
    symlinkSync(a, link);
    const captured = captureAlias(link, a);

    unlinkSync(link);
    expect(revalidateAlias(captured)).toMatch(/cannot re-observe/);
  });
});

describe("physical containment after alias resolution", () => {
  let dir: string;

  beforeEach(() => {
    // Keep Darwin cases under the real lexical alias even when the test runner
    // overrides TMPDIR to a physical /private path.
    const base = isDarwin ? "/var/tmp" : tmpdir();
    dir = mkdtempSync(join(base, "aegis-alias-contain-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("descendants below a resolved alias are still fully checked", () => {
    // Containment is evaluated against the PHYSICAL root, so a link inside it
    // is refused exactly as it would be without any alias in the chain.
    const root = join(dir, "outputs", EXEC);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    markExecutionRoot(root);
    const outside = join(dir, "outside");
    mkdirSync(outside, { recursive: true });

    const scope = OutputScope.open(root, EXEC);
    symlinkSync(outside, join(scope.root, "inner"));

    expect(() => assertContained(scope.root, join(scope.root, "inner", "x.txt"))).toThrow(
      /is a symlink inside the output root/
    );
  });

  it("the captured root is the physical location, not the aliased one", () => {
    const root = join(dir, "outputs", EXEC);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    markExecutionRoot(root);
    const scope = OutputScope.open(root, EXEC);
    expect(scope.root).toBe(realpathSync(root));
    expect(lstatSync(scope.root).isDirectory()).toBe(true);
  });

  it("writes still land inside the physical root", () => {
    const root = join(dir, "outputs", EXEC);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    markExecutionRoot(root);
    const scope = OutputScope.open(root, EXEC);
    scope.writeLeaf("n1", "data");
    expect(assertContained(scope.root, join(scope.root, "n1.txt"))).toBeUndefined();
  });

  it("resolveThroughAliases reports which aliases it traversed", () => {
    const root = join(dir, "outputs", EXEC);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const r = resolveThroughAliases(root, root);
    expect(r.rejected).toBeNull();
    expect(r.physical).toBe(realpathSync(root));
    if (isDarwin) expect(r.traversed.some(a => a.path === "/var")).toBe(true);
  });

  it("resolveThroughAliases reports an undeclared link instead of following it", () => {
    const target = join(dir, "t");
    mkdirSync(target, { recursive: true });
    const link = join(dir, "l");
    symlinkSync(target, link);

    const r = resolveThroughAliases(join(link, "child"), join(dir, "domain"));
    expect(r.rejected).not.toBeNull();
    expect(r.rejected!.accepted).toBe(false);
  });
});
