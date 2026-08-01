/**
 * Central execution-identifier validation (ADR-003 S1 units U015–U017;
 * ADR-004 Rev 6 threat T16; controls C3, C4).
 *
 * ## Why this is one module
 *
 * An execution id is a filesystem-path component: it becomes a directory name
 * under the outputs, workspaces, checkpoints, approvals, decisions and specs
 * roots, and a git branch suffix. Every one of those boundaries previously
 * validated it — or did not — on its own terms. `createWorktree` had a regex,
 * `AuditLog.append` had none, `decisionPath`/`ledgerPath`/`specPath` simply
 * joined the value into a path.
 *
 * Divergent per-call-site validation is how traversal gets in: it only takes
 * one boundary that forgot. Centralizing the allowlist means a new consumer
 * inherits the rule instead of re-deriving it, and a change to the rule
 * applies everywhere at once.
 *
 * ## The rule
 *
 * An execution id is 1–64 characters from `[A-Za-z0-9_-]`. That is an
 * **allowlist**, not a denylist of dangerous sequences: `.`/`..`, `/`, `\`,
 * NUL, absolute paths, URL-encoded traversal, Unicode look-alikes and
 * option-shaped values (`--flag`) are all excluded by construction rather than
 * by enumeration, so there is no "did we think of that encoding?" question.
 *
 * A leading `-` is additionally rejected: such a value is accepted by the
 * character class but would be parsed as an option flag when passed as bare
 * argv to `git` (Review B P2-8 against the rejected tip). Ids are passed to
 * `git worktree`/`git branch`, so this is a real boundary, not a theoretical
 * one.
 *
 * Validation happens BEFORE path construction and before any I/O, so a
 * rejected id creates nothing — no directory, no branch, no audit entry, no
 * lock file (pre-I/O enforcement).
 */

/** Thrown when an execution identifier fails validation. Never caught internally. */
export class InvalidExecutionIdError extends Error {
  constructor(
    readonly value: unknown,
    readonly context: string,
    reason: string
  ) {
    super(
      `Aegis: invalid execution id ${JSON.stringify(String(value))} at ${context}: ${reason}`
    );
    this.name = "InvalidExecutionIdError";
  }
}

/** Maximum length of an execution identifier. */
export const EXECUTION_ID_MAX_LENGTH = 64;

/**
 * The allowlist. Anchored, so a partial match cannot pass.
 * Deliberately excludes `.`, `/`, `\`, whitespace and every non-ASCII codepoint.
 */
export const EXECUTION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * True when `value` is a usable execution identifier.
 *
 * Total over `unknown`: a non-string is simply invalid, so callers holding
 * parsed JSON do not need a separate type guard first.
 */
export function isValidExecutionId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > EXECUTION_ID_MAX_LENGTH) return false;
  if (!EXECUTION_ID_PATTERN.test(value)) return false;
  // Option-shaped ids reach `git` as bare argv and would be parsed as flags.
  if (value.startsWith("-")) return false;
  return true;
}

/**
 * Validate an execution id, throwing with the boundary that rejected it.
 *
 * `context` names the call site so a rejection is actionable — "which boundary
 * refused this, and what was the value" — rather than an anonymous throw.
 */
export function assertValidExecutionId(value: unknown, context: string): asserts value is string {
  if (typeof value !== "string") {
    throw new InvalidExecutionIdError(value, context, `expected a string, got ${typeof value}`);
  }
  if (value.length === 0) {
    throw new InvalidExecutionIdError(value, context, "must not be empty");
  }
  if (value.length > EXECUTION_ID_MAX_LENGTH) {
    throw new InvalidExecutionIdError(
      value,
      context,
      `must be at most ${EXECUTION_ID_MAX_LENGTH} characters (got ${value.length})`
    );
  }
  if (value.startsWith("-")) {
    throw new InvalidExecutionIdError(
      value,
      context,
      "must not start with '-' (would be parsed as an option flag by git)"
    );
  }
  if (!EXECUTION_ID_PATTERN.test(value)) {
    throw new InvalidExecutionIdError(
      value,
      context,
      "must contain only letters, digits, underscore and hyphen"
    );
  }
}

/**
 * Validate a node identifier used as a path component.
 *
 * Node ids come from a decomposed plan rather than from a user, but they reach
 * the same filesystem boundaries, so they get the same allowlist. Kept
 * separate from execution ids so the two can diverge without silently
 * loosening either.
 */
export function isValidNodeId(value: unknown): value is string {
  return isValidExecutionId(value);
}

/** Validate a node identifier, naming the boundary that rejected it. */
export function assertValidNodeId(value: unknown, context: string): asserts value is string {
  assertValidExecutionId(value, context);
}
