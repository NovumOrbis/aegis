/**
 * Aegis Scope Validator — P1 (Trust Nothing, Verify Everything)
 *
 * For a parallel-split node, every slice-owning sub-agent must write a DISJOINT
 * set of files: two agents must never touch the same path. This module verifies
 * that the file-path scopes of a set of `SubTaskSpec`s do not overlap, returning
 * human-readable conflict descriptions for any pair that does.
 *
 * Overlap is path-prefix aware on segment boundaries: "src/auth" overlaps
 * "src/auth/login.ts" (directory contains file) but NOT "src/au" (mid-segment).
 */

import type { SubTaskSpec } from "./node-execution-plan.js";

export interface ScopeValidationResult {
  valid: boolean;
  /** Human-readable, e.g. 'n3.a ↔ n3.b overlap on "src/auth"'. */
  conflicts: string[];
}

/** Strip a single trailing "/" so "src/auth/" and "src/auth" compare equal. */
function normalize(path: string): string {
  return path.endsWith("/") ? path.slice(0, -1) : path;
}

/**
 * Do two normalized paths overlap on a segment boundary?
 *   - exact match, OR
 *   - one is a path-prefix directory of the other (`a + "/"` prefixes b, or vice versa).
 * "src/au" does NOT overlap "src/auth" because the prefix isn't followed by "/".
 */
function pathsOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  return b.startsWith(a + "/") || a.startsWith(b + "/");
}

/**
 * Verify that the scopes of all sub-tasks are pairwise disjoint (P1).
 *
 * Every pair of sub-tasks is compared; the pair conflicts if any path owned by
 * one overlaps any path owned by the other. An empty `scope` contributes no
 * paths and therefore never conflicts. Each distinct overlapping path pair
 * yields one entry in `conflicts`. `valid` is true iff `conflicts` is empty.
 */
export function verifyDisjointScopes(subTasks: SubTaskSpec[]): ScopeValidationResult {
  const conflicts: string[] = [];

  for (let i = 0; i < subTasks.length; i++) {
    const a = subTasks[i]!;
    const aPaths = a.scope.map(normalize);

    for (let j = i + 1; j < subTasks.length; j++) {
      const b = subTasks[j]!;
      const bPaths = b.scope.map(normalize);

      for (const pa of aPaths) {
        for (const pb of bPaths) {
          if (pathsOverlap(pa, pb)) {
            conflicts.push(
              pa === pb
                ? `${a.subId} ↔ ${b.subId} overlap on "${pa}"`
                : `${a.subId} ↔ ${b.subId} overlap on "${pa}" / "${pb}"`,
            );
          }
        }
      }
    }
  }

  return { valid: conflicts.length === 0, conflicts };
}
