/**
 * Expected platform anchor-alias policy (ADR-004 Rev 6 §6.3, C1, C2; human
 * architecture decision 1 of 2026-08-01).
 *
 * ## The problem this solves, and the one it does NOT
 *
 * ADR-004 §6.3 requires rejecting every **unexpected** symlink or reparse
 * component in the anchor chain. It does not require rejecting every platform
 * alias — and a blanket rejection is not implementable: on Darwin `/var`,
 * `/tmp` and `/etc` are symlinks into `/private`, so `os.tmpdir()` and any
 * deployment rooted under them would be permanently refused.
 *
 * The distinction the ADR draws is *expected* versus *unexpected*. This module
 * makes "expected" a **closed, explicit, per-platform table** rather than a
 * runtime inference. An alias is accepted only when the policy names its exact
 * lexical path AND its exact target. Everything else is unexpected and fails
 * closed.
 *
 * **Expected platform alias acceptance is not general symlink trust.**
 * Specifically, this module never:
 *
 *  - learns trust from whatever symlink happens to exist at runtime;
 *  - accepts an aliased path whose target differs from the policy, even by one
 *    component — a retargeted `/var` is a substitution, not an alias;
 *  - accepts any symlink at or below the configured domain root, which remains
 *    prohibited outright and is handled by `assertContained`;
 *  - exempts anything below an accepted alias from the ordinary chain and
 *    containment checks. Resolution continues through the alias and every
 *    physical descendant is inspected normally.
 *
 * An accepted alias has its link identity, its target identity and its
 * containing-directory generation captured, so a retarget between two
 * checkpoints of the same logical operation is a detected contradiction rather
 * than a silent redirection.
 */

import { lstatSync, readlinkSync, realpathSync } from "fs";
import { isAbsolute, resolve } from "path";

/** One permitted platform alias: an exact lexical path with an exact target. */
export interface AnchorAlias {
  /** Exact absolute lexical path of the link itself, e.g. `/var`. */
  path: string;
  /** Exact absolute path the link must resolve to, e.g. `/private/var`. */
  target: string;
  /** Why this alias exists — carried into evidence so the table is auditable. */
  rationale: string;
}

/**
 * Darwin's firmlink/symlink aliases. This table is CLOSED: adding a row is a
 * reviewed change, never a runtime discovery.
 *
 * These three are created by the OS install and are the reason a blanket
 * ancestor-symlink refusal is unimplementable on macOS.
 */
export const DARWIN_ANCHOR_ALIASES: readonly AnchorAlias[] = Object.freeze([
  Object.freeze({
    path: "/var",
    target: "/private/var",
    rationale: "Darwin OS alias; os.tmpdir() resolves beneath it",
  }),
  Object.freeze({
    path: "/tmp",
    target: "/private/tmp",
    rationale: "Darwin OS alias for the shared temp domain",
  }),
  Object.freeze({
    path: "/etc",
    target: "/private/etc",
    rationale: "Darwin OS alias for system configuration",
  }),
]) as readonly AnchorAlias[];

/** Platforms other than Darwin declare no expected aliases. */
export const NO_ANCHOR_ALIASES: readonly AnchorAlias[] = Object.freeze([]);

/**
 * The expected-alias table for a platform.
 *
 * Unknown platforms get an EMPTY table, not a permissive one: an unrecognized
 * platform means "no alias is expected here", which fails closed.
 */
export function platformAnchorAliases(
  platform: NodeJS.Platform = process.platform
): readonly AnchorAlias[] {
  switch (platform) {
    case "darwin":
      return DARWIN_ANCHOR_ALIASES;
    default:
      return NO_ANCHOR_ALIASES;
  }
}

export type AliasRejectionCode =
  | "not_in_policy"
  | "target_mismatch"
  | "inside_domain_root"
  | "target_unreadable";

export type AliasVerdict =
  | { accepted: true; alias: AnchorAlias; observedTarget: string }
  | { accepted: false; code: AliasRejectionCode; reason: string };

/**
 * Decide whether one anchor-chain symlink is an expected platform alias.
 *
 * `domainRoot` is the configured (lexical) Aegis domain root. A symlink at or
 * below it is never an anchor alias — the anchor chain is by definition the
 * ancestors *above* the domain root, and a link inside the mutable domain is
 * exactly what an attacker controls.
 */
export function classifyAnchorSymlink(
  linkPath: string,
  domainRoot: string,
  aliases: readonly AnchorAlias[] = platformAnchorAliases()
): AliasVerdict {
  const abs = resolve(linkPath);
  const absDomain = resolve(domainRoot);

  // An alias must be strictly ABOVE the domain root. `absDomain` itself and
  // anything under it are the mutable Aegis domain.
  if (abs === absDomain || abs.startsWith(absDomain + "/")) {
    return {
      accepted: false,
      code: "inside_domain_root",
      reason:
        `symlink ${abs} is at or below the configured domain root ${absDomain}; ` +
        `no alias policy applies inside the Aegis domain`,
    };
  }

  const alias = aliases.find(a => a.path === abs);
  if (!alias) {
    return {
      accepted: false,
      code: "not_in_policy",
      reason:
        `symlink ${abs} is not a declared platform alias for ${process.platform}; ` +
        `expected-alias acceptance is not general symlink trust`,
    };
  }

  // The target must match EXACTLY. A retargeted alias is a substitution.
  let observedTarget: string;
  try {
    const raw = readlinkSync(abs);
    observedTarget = isAbsolute(raw) ? resolve(raw) : resolve(abs, "..", raw);
  } catch (err) {
    return {
      accepted: false,
      code: "target_unreadable",
      reason: `cannot read link target of ${abs}: ${(err as NodeJS.ErrnoException).code ?? String(err)}`,
    };
  }

  if (observedTarget !== resolve(alias.target)) {
    return {
      accepted: false,
      code: "target_mismatch",
      reason:
        `alias ${abs} points at ${observedTarget}, not the expected ` +
        `${resolve(alias.target)}; treating as substitution`,
    };
  }

  return { accepted: true, alias, observedTarget };
}

/** A captured alias, held across a logical operation so a retarget is detected. */
export interface CapturedAlias {
  /** Lexical path of the link. */
  path: string;
  /** Target the policy expects and that was observed at capture. */
  target: string;
  /** `dev`/`ino` of the LINK itself, as strings for stable comparison. */
  linkDev: string;
  linkIno: string;
  /** `dev`/`ino` of the link's TARGET at capture. */
  targetDev: string;
  targetIno: string;
  /** `dev`/`ino` of the link's containing directory (parent generation). */
  parentDev: string;
  parentIno: string;
}

/** Capture the full identity set for an accepted alias. */
export function captureAlias(linkPath: string, target: string): CapturedAlias {
  const abs = resolve(linkPath);
  const link = lstatSync(abs, { bigint: true });
  const tgt = lstatSync(resolve(target), { bigint: true });
  const parent = lstatSync(resolve(abs, ".."), { bigint: true });
  return {
    path: abs,
    target: resolve(target),
    linkDev: String(link.dev),
    linkIno: String(link.ino),
    targetDev: String(tgt.dev),
    targetIno: String(tgt.ino),
    parentDev: String(parent.dev),
    parentIno: String(parent.ino),
  };
}

/**
 * Re-observe a captured alias and report any contradiction.
 *
 * Returns null when it still matches; otherwise a human-readable reason. A
 * missing observable is a contradiction, not an absence of one (C14).
 */
export function revalidateAlias(captured: CapturedAlias): string | null {
  try {
    const link = lstatSync(captured.path, { bigint: true });
    if (!link.isSymbolicLink()) {
      return `expected alias ${captured.path} is no longer a symlink`;
    }
    if (String(link.dev) !== captured.linkDev || String(link.ino) !== captured.linkIno) {
      return `expected alias ${captured.path} was replaced (link identity changed)`;
    }

    const raw = readlinkSync(captured.path);
    const observedTarget = isAbsolute(raw) ? resolve(raw) : resolve(captured.path, "..", raw);
    if (observedTarget !== captured.target) {
      return `expected alias ${captured.path} was retargeted to ${observedTarget}`;
    }

    const tgt = lstatSync(captured.target, { bigint: true });
    if (String(tgt.dev) !== captured.targetDev || String(tgt.ino) !== captured.targetIno) {
      return `target of expected alias ${captured.path} was replaced`;
    }

    const parent = lstatSync(resolve(captured.path, ".."), { bigint: true });
    if (String(parent.dev) !== captured.parentDev || String(parent.ino) !== captured.parentIno) {
      return `containing directory of expected alias ${captured.path} was replaced`;
    }
    return null;
  } catch (err) {
    return (
      `cannot re-observe expected alias ${captured.path}: ` +
      `${(err as NodeJS.ErrnoException).code ?? String(err)}`
    );
  }
}

/**
 * Resolve `path` one alias at a time, so acceptance is decided per component
 * rather than by a single `realpath` that hides which links were followed.
 *
 * Returns the physical path plus every alias traversed. Throws nothing — the
 * caller decides what an unexpected link means in its domain.
 */
export function resolveThroughAliases(
  path: string,
  domainRoot: string,
  aliases: readonly AnchorAlias[] = platformAnchorAliases()
): { physical: string; traversed: AnchorAlias[]; rejected: AliasVerdict | null } {
  const traversed: AnchorAlias[] = [];
  const abs = resolve(path);

  // Walk the lexical chain root-first, classifying each symlink component.
  const parts = abs.split("/").filter(Boolean);
  let cursor = "/";
  for (const part of parts) {
    cursor = cursor === "/" ? `/${part}` : `${cursor}/${part}`;
    let st;
    try {
      st = lstatSync(cursor);
    } catch {
      break; // component does not exist yet; nothing below it can either
    }
    if (!st.isSymbolicLink()) continue;

    const verdict = classifyAnchorSymlink(cursor, domainRoot, aliases);
    if (!verdict.accepted) {
      return { physical: abs, traversed, rejected: verdict };
    }
    traversed.push(verdict.alias);
  }

  let physical = abs;
  try {
    physical = realpathSync(abs);
  } catch {
    /* leave lexical when the path does not fully exist */
  }
  return { physical, traversed, rejected: null };
}
