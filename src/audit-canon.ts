/**
 * Versioned canonicalization for the HMAC-chained audit log (P4).
 *
 * ## Why this module exists
 *
 * The HMAC of an audit entry is computed over a canonical serialization of
 * that entry plus the previous entry's HMAC. That serialization is therefore
 * part of the *format contract*: if the canonicalizer changes, every entry
 * written under the old canonicalizer stops verifying — a false tamper alarm
 * on history that was never touched.
 *
 * A previous S1 attempt changed the canonicalizer in place and classified the
 * resulting verification failures as "intentional, stronger tamper evidence".
 * That is not acceptable: a valid historical entry that fails verification is
 * indistinguishable, to an operator, from a real compromise, and it destroys
 * the signal the chain exists to provide.
 *
 * This module makes the canonicalization an **explicit, deterministic,
 * authenticated version contract** instead:
 *
 * - Every version has a frozen, byte-exact canonicalizer that is never edited
 *   again. `V1` reproduces the historical bytes exactly; `V2` is the complete
 *   canonicalization used for new writes.
 * - New entries carry their version in the `canon_v` field. Because `canon_v`
 *   lives *inside* the entry, it is covered by that entry's own HMAC.
 * - Entries with no `canon_v` are, by definition, `V1` entries — this is the
 *   compatible read path that keeps base-written history verifiable.
 * - An unknown or malformed `canon_v` **fails closed** (C14): there is no
 *   silent fallback to a weaker or guessed canonicalization.
 *
 * ## Why the version field cannot be downgraded
 *
 * Rewriting `canon_v: 2` to `canon_v: 1`, or deleting it to impersonate a
 * legacy entry, changes the bytes the canonicalizer feeds to HMAC. The stored
 * HMAC was computed over the *original* field set, so the recomputed value no
 * longer matches and verification fails. The version selector is therefore
 * self-authenticating: it selects how to verify, but it cannot be used to
 * weaken the verification of an entry that was written at a higher version.
 *
 * ## Honest statement of legacy strength
 *
 * `V1` verification is exactly as strong as `V1` ever was — no more. It
 * inherits two known `V1` weaknesses (see `canonicalizeV1`): payload depth
 * beyond the truncation cap is not authenticated, and a caller-supplied
 * `_prev` field is not authenticated. The compatible read path deliberately
 * does not pretend otherwise; it preserves the ability to verify history at
 * the strength that history was actually written with, while every new entry
 * is written at `V2` where both weaknesses are closed. Reading a legacy entry
 * never downgrades a `V2` entry.
 */

/** Frozen historical canonicalization — the byte contract of canonical `main`. */
export const CANON_V1 = 1;

/** Complete canonicalization: no depth truncation, cycles rejected, collision-free envelope. */
export const CANON_V2 = 2;

/** The version every new entry is written with. */
export const CANON_VERSION_CURRENT = CANON_V2;

/** Field carrying the canonicalization version inside (and thus authenticated by) the entry. */
export const CANON_VERSION_FIELD = "canon_v";

/** Every version this build knows how to verify. */
export const SUPPORTED_CANON_VERSIONS: readonly number[] = [CANON_V1, CANON_V2];

/**
 * Thrown when canonicalization cannot proceed deterministically: an unknown
 * version, a malformed version field, or a value the canonicalizer refuses
 * (cycles under V2). Callers translate this into a fail-closed verification
 * result rather than guessing (C14).
 */
export class CanonicalizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CanonicalizationError";
  }
}

/** Hard cap on V1 recursion. Frozen: changing this changes V1's bytes. */
const V1_MAX_DEPTH = 15;

/**
 * V1 canonicalization — FROZEN. Do not modify: these bytes are the contract
 * that already-written audit chains were signed under.
 *
 * Known, deliberately preserved V1 weaknesses:
 *  1. Values nested deeper than `V1_MAX_DEPTH` serialize to the marker string
 *     `"[truncated]"`, so their real content is not authenticated.
 *  2. A caller-supplied `_prev` field is overwritten by the chain's own
 *     predecessor hash during the object spread, so the caller's value is
 *     persisted but never authenticated.
 *
 * Both are closed in V2. They are reproduced faithfully here only so that
 * entries written under V1 continue to verify exactly as they did before.
 */
function stableStringifyV1(value: unknown, depth = 0): string {
  if (depth > V1_MAX_DEPTH) return JSON.stringify("[truncated]");
  if (value === undefined) return "null";
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return "[" + value.map(v => stableStringifyV1(v, depth + 1)).join(",") + "]";
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter(k => obj[k] !== undefined).sort();
  return "{" + keys.map(k => JSON.stringify(k) + ":" + stableStringifyV1(obj[k], depth + 1)).join(",") + "}";
}

/**
 * V2 canonicalization — complete. No semantic depth is truncated, and cycles
 * are rejected rather than silently flattened into repeated markers.
 *
 * The ancestor stack rejects true cycles while still allowing the same object
 * to appear in two separate non-cyclic branches (a diamond), which is legal
 * JSON and must not be refused.
 */
function stableStringifyV2(value: unknown, ancestors: Set<object>): string {
  if (value === undefined) return "null";
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (ancestors.has(value)) {
    throw new CanonicalizationError("audit canonicalization: circular reference");
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return "[" + value.map(v => stableStringifyV2(v, ancestors)).join(",") + "]";
    }
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter(k => obj[k] !== undefined).sort();
    return "{" + keys.map(k => JSON.stringify(k) + ":" + stableStringifyV2(obj[k], ancestors)).join(",") + "}";
  } finally {
    ancestors.delete(value);
  }
}

/**
 * V1 HMAC payload — FROZEN. Reproduces canonical `main` byte for byte:
 * the entry (minus `hmac`) spread into an object with `_prev`.
 */
function canonicalizeV1(rest: Record<string, unknown>, prev: string): string {
  return stableStringifyV1({ ...rest, _prev: prev });
}

/**
 * V2 HMAC payload. The entry is nested under a dedicated key rather than
 * spread, so no caller-supplied field name — `_prev`, `v`, `entry`, or
 * anything else — can collide with the envelope. Every caller field is
 * therefore authenticated at its real value.
 */
function canonicalizeV2(rest: Record<string, unknown>, prev: string): string {
  return stableStringifyV2({ v: CANON_V2, entry: rest, prev }, new Set<object>());
}

/**
 * Determine which canonicalization version an entry was written under.
 *
 * Absent field → V1 (the compatible read path for base-written history).
 * Present field → must be an integer naming a supported version; anything
 * else fails closed rather than defaulting (C14).
 */
export function resolveCanonVersion(entry: Record<string, unknown>): number {
  if (!Object.prototype.hasOwnProperty.call(entry, CANON_VERSION_FIELD)) {
    return CANON_V1;
  }
  const raw = entry[CANON_VERSION_FIELD];
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    throw new CanonicalizationError(
      `audit canonicalization: malformed ${CANON_VERSION_FIELD} (${JSON.stringify(raw)})`
    );
  }
  if (!SUPPORTED_CANON_VERSIONS.includes(raw)) {
    throw new CanonicalizationError(
      `audit canonicalization: unsupported ${CANON_VERSION_FIELD}=${raw} ` +
        `(this build supports ${SUPPORTED_CANON_VERSIONS.join(", ")})`
    );
  }
  return raw;
}

/**
 * Build the exact HMAC input for `rest` (an entry with `hmac` already removed)
 * chained to `prev`, under the named canonicalization version.
 */
export function canonicalizeForVersion(
  rest: Record<string, unknown>,
  prev: string,
  version: number
): string {
  switch (version) {
    case CANON_V1:
      return canonicalizeV1(rest, prev);
    case CANON_V2:
      return canonicalizeV2(rest, prev);
    default:
      throw new CanonicalizationError(
        `audit canonicalization: no canonicalizer for version ${version}`
      );
  }
}

/**
 * Convert caller fields into the exact JSON value that will be persisted, so
 * the HMAC covers precisely what a later read will see.
 *
 * This runs *before* any lock, sequence increment, or file mutation, so an
 * unpersistable payload (cycle, BigInt) is rejected without side effects (G:
 * pre-I/O enforcement). Native JSON semantics apply for Date/`toJSON`,
 * `undefined`, functions, and non-finite numbers.
 */
export function normalizeAuditFields(fields: Record<string, unknown>): Record<string, unknown> {
  try {
    const serialized = JSON.stringify(fields);
    if (serialized === undefined) throw new TypeError("fields are not JSON-serializable");
    const parsed = JSON.parse(serialized) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new TypeError("fields must serialize to an object");
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new TypeError(`audit append: fields are not persistable: ${reason}`);
  }
}
