/**
 * Shared policy-source verification primitive (CS-03 §6, SEC-1B-1 corrective F-3/F-11).
 *
 * The ONLY permitted execution-time policy access. Its only outcomes are
 * continue and reject — it never yields a value consumed by any resolution.
 */

import { createHash } from "crypto";
import { existsSync, readFileSync } from "fs";
import { assertWithinProject, resolveCanonicalRoot, ProjectBoundaryError } from "./project-context.js";
import type { PolicySource } from "./policy-gate.js";

export type PolicyVerifyResult =
  | { ok: true }
  | {
      ok: false;
      code: "policy_replaced" | "policy_outside_project" | "policy_unreadable";
      expectedSha256: string | null;
      observedSha256: string | null;
      path: string;
      reason: string;
    };

/**
 * Verify a persisted policy source against the loading process's canonical root.
 *
 * Reject conditions (in order — first match wins):
 *   1. realpath(path) does not lie inside canonicalRoot → policy_outside_project
 *   2. File exists but cannot be read (EACCES, EISDIR, dangling symlink) → policy_unreadable
 *   3. observed.present !== policySource.present → policy_replaced
 *   4. observed.sha256 !== policySource.sha256 → policy_replaced
 *
 * @param policySource - from a decision that has already passed validateDecision.
 *   policySource.path is guaranteed non-empty and absolute by PS-3.
 * @param canonicalRoot - the LOADING PROCESS's resolved root, never the decision's self-report.
 */
export function verifyPolicySource(
  policySource: PolicySource,
  canonicalRoot: string
): PolicyVerifyResult {
  const { path, present: expectedPresent, sha256: expectedSha256 } = policySource;

  // Condition 1: containment check (realpath/assertWithinProject)
  try {
    assertWithinProject(path, canonicalRoot);
  } catch (err) {
    if (err instanceof ProjectBoundaryError) {
      return {
        ok: false,
        code: "policy_outside_project",
        expectedSha256,
        observedSha256: null,
        path,
        reason: `policy path "${path}" lies outside canonical root "${canonicalRoot}"`,
      };
    }
    return {
      ok: false,
      code: "policy_outside_project",
      expectedSha256,
      observedSha256: null,
      path,
      reason: String(err),
    };
  }

  // Condition 2: attempt to read
  let observedPresent = false;
  let observedSha256: string | null = null;

  try {
    if (existsSync(path)) {
      // File exists — read it
      let bytes: Buffer;
      try {
        bytes = readFileSync(path);
      } catch (readErr) {
        // Exists but unreadable — NOT treated as absent (F-11 close)
        const reason = readErr instanceof Error ? readErr.message : String(readErr);
        return {
          ok: false,
          code: "policy_unreadable",
          expectedSha256,
          observedSha256: null,
          path,
          reason: `policy file exists but cannot be read: ${reason}`,
        };
      }
      observedPresent = true;
      observedSha256 = createHash("sha256").update(bytes).digest("hex");
    }
  } catch (err) {
    // existsSync itself threw — treat as unreadable
    const reason = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: "policy_unreadable",
      expectedSha256,
      observedSha256: null,
      path,
      reason: `policy file cannot be accessed: ${reason}`,
    };
  }

  // Condition 3: present mismatch
  if (observedPresent !== expectedPresent) {
    return {
      ok: false,
      code: "policy_replaced",
      expectedSha256,
      observedSha256,
      path,
      reason: `policy file presence changed: expected ${expectedPresent ? "present" : "absent"}, found ${observedPresent ? "present" : "absent"}`,
    };
  }

  // Condition 4: content mismatch
  if (observedSha256 !== expectedSha256) {
    return {
      ok: false,
      code: "policy_replaced",
      expectedSha256,
      observedSha256,
      path,
      reason: `policy file content changed: expected sha256 ${expectedSha256}, found ${observedSha256}`,
    };
  }

  return { ok: true };
}
