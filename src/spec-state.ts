/**
 * Aegis Spec Refinement — state model + persistence (v4.3 "Clarify").
 *
 * Before decomposition, a Spec Agent refines a vague goal into a precise,
 * confirmed spec via Socratic dialogue (design: private spec-refinement design document).
 * A markdown skill cannot block mid-turn to await input, so the *durable* state
 * of the dialogue lives here, on disk — the turn boundary is the "wait", and the
 * skill resumes from the spec file on the user's next message (design §4.1, S4).
 *
 * This module is pure data + I/O + the deterministic convergence verdict (P2):
 * it never calls an LLM. The opus Spec Agent (spec-agent.ts) is a stateless
 * function of the transcript; `advanceSpec` decides ASK-again vs. PRESENT from
 * the open-question count and the round cap, so "when to stop" is auditable and
 * bounded, not pure model judgment (design §4.3, S5).
 *
 * Storage mirrors the existing per-project layout (approvals / checkpoints):
 *   <project-root>/specs/<execution_id>.json             — SpecState (this file)
 *   <project-root>/specs/<execution_id>.transcript.jsonl — full Q&A history
 */

import { createHash } from "crypto";
import { atomicWriteFile } from "./atomic-file.js";
import { assertValidExecutionId } from "./execution-id.js";
import { join } from "path";
import type { ProjectContext } from "./project-context.js";
import type { IdentitySnapshot } from "./output-paths.js";
import {
  inspectPersistedLeaf,
  PersistedStateContradictionError,
  securePersistedAppend,
  securePersistedSnapshot,
  type PersistedAppendHooks,
} from "./persisted-append.js";

// ─── Types ─────────────────────────────────────────────────────────────────

/**
 * Where the dialogue stands. A skill resumes from this on the user's next turn:
 *   asking    — the agent has open questions; awaiting the user's answers
 *   refining  — the agent converged; the spec is presented, awaiting confirm
 *   confirmed — the user locked the spec; decomposition may proceed
 *   skipped   — refinement was not engaged (trivial/precise/--no-spec/CI)
 */
export type SpecPhase = "asking" | "refining" | "confirmed" | "skipped";

/** One turn of the refinement dialogue, persisted to the transcript file. */
export interface TranscriptEntry {
  role: "user" | "spec_agent";
  content: string;
  /** The refinement round this turn belongs to (1-based); 0 before the first ASK. */
  round?: number;
}

/**
 * The structured, confirmable spec (design §3). The first block is the user's
 * task shape; the trailing block is additive provenance/wiring that lets the
 * spec join the audit chain and feed v4.2 model-hint selection.
 */
export interface RefinedSpec {
  goal: string;                    // original, verbatim
  refinedGoal: string;             // clarified one-paragraph statement
  scope: {
    included: string[];
    excluded: string[];            // explicitly OUT of scope (prevents gold-plating)
  };
  acceptanceCriteria: string[];    // how we know it's done — the audit ground truth (§6)
  constraints: string[];           // tech stack, performance, security, compatibility
  edgeCases: string[];
  assumptions: string[];           // reasonable but unconfirmed
  openQuestions: string[];         // unresolved — the user must still answer/accept
  confirmed: boolean;              // true only after explicit user confirmation
  refinementRounds: number;        // how many ASK→REFINE cycles ran
  // ── provenance / wiring (additive) ──
  executionId: string;
  autoAssumed?: boolean;           // produced non-interactively, no dialogue (S8)
  specHash?: string;               // sha256 of the canonical spec — audit-chain ref
  /** Per-criterion complexity tag feeding v4.2 model-hint selection (§5.2). */
  criteriaComplexity?: Record<string, "deep" | "standard" | "mechanical">;
}

export interface SpecState {
  executionId: string;
  phase: SpecPhase;
  spec?: RefinedSpec;
  transcript: TranscriptEntry[];
  specHash?: string;               // mirrors spec.specHash once confirmed
  /** Round cap (design S5); default DEFAULT_MAX_ROUNDS. */
  maxRounds: number;
}

/** Default refinement round cap (design §4.3 / S5; policy `specMaxRounds`). */
export const DEFAULT_MAX_ROUNDS = 5;

// ─── Storage paths ─────────────────────────────────────────────────────────

/** `<project-root>/specs` — the per-project spec directory. */
export function specsDir(ctx: ProjectContext): string {
  return join(ctx.root, "specs");
}

/** Path of an execution's spec-state JSON. */
export function specPath(ctx: ProjectContext, executionId: string): string {
  assertValidExecutionId(executionId, "spec-state path"); // U024: before path use
  return join(specsDir(ctx), `${executionId}.json`);
}

/** Path of an execution's append-only transcript (one JSON entry per line). */
export function transcriptPath(ctx: ProjectContext, executionId: string): string {
  assertValidExecutionId(executionId, "spec transcript path"); // U024
  return join(specsDir(ctx), `${executionId}.transcript.jsonl`);
}

// ─── Construction ──────────────────────────────────────────────────────────

/** A fresh spec-state for a goal, in the ASK phase with an empty transcript. */
export function newSpecState(
  executionId: string,
  goal: string,
  maxRounds: number = DEFAULT_MAX_ROUNDS
): SpecState {
  return {
    executionId,
    phase: "asking",
    transcript: [{ role: "spec_agent", content: `Refining goal: ${goal}`, round: 0 }],
    maxRounds: clampRounds(maxRounds),
  };
}

/** An empty RefinedSpec scaffold (all lists empty, unconfirmed). */
export function emptySpec(goal: string, executionId: string): RefinedSpec {
  return {
    goal,
    refinedGoal: goal,
    scope: { included: [], excluded: [] },
    acceptanceCriteria: [],
    constraints: [],
    edgeCases: [],
    assumptions: [],
    openQuestions: [],
    confirmed: false,
    refinementRounds: 0,
    executionId,
  };
}

function clampRounds(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_MAX_ROUNDS;
  return Math.max(1, Math.min(8, Math.floor(n)));
}

// ─── Spec hashing (tamper-evidence, design §6.2) ───────────────────────────

/** Deterministic key-sorted JSON, so the hash is stable across field order. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`).join(",")}}`;
}

/**
 * sha256 of the canonical spec, excluding the `specHash` field itself (so the
 * hash of a spec never depends on a previously-stored hash). Referenced by
 * SPEC_CONFIRMED and the final audit so the ground truth can't be silently
 * edited after confirmation (P4-consistent).
 */
export function hashSpec(spec: RefinedSpec): string {
  const { specHash: _omit, ...rest } = spec;
  return createHash("sha256").update(canonical(rest)).digest("hex");
}

// ─── Persistence ───────────────────────────────────────────────────────────

/**
 * Persist the full spec-state JSON (creates specs/ as needed).
 *
 * The write is atomic (C10) and refuses to follow a symlink at the
 * destination (C2): a crash mid-write previously left a truncated JSON file
 * that the next load would reject as malformed, silently discarding a
 * confirmed spec.
 */
export function saveSpecState(ctx: ProjectContext, state: SpecState): void {
  const path = specPath(ctx, state.executionId);
  // Zero-overwrite authority: whatever is already at this path must be
  // accounted for before it can be replaced. A malformed or foreign record
  // fails closed here instead of being collapsed into absence and overwritten.
  const record = readSpecStateRecord(path, state.executionId);
  atomicWriteFile(path, JSON.stringify(state, null, 2), 0o600, {
    priorState:
      record.kind === "absent"
        ? { kind: "absent" }
        : { kind: "replace", identity: record.identity },
  });
}

type SpecStateRecord =
  | { kind: "absent" }
  | { kind: "state"; state: SpecState; identity: IdentitySnapshot };

/**
 * Read the spec-state leaf without collapsing a contradiction into absence.
 *
 * Only a genuinely missing leaf is `absent`. A symlink, dangling, malformed or
 * foreign-execution record raises `PersistedStateContradictionError` — it is
 * authority state, and it must stay distinguishable from "nothing here".
 */
function readSpecStateRecord(path: string, executionId: string): SpecStateRecord {
  const leaf = inspectPersistedLeaf(path);
  if (leaf.kind === "absent") return { kind: "absent" };
  if (leaf.kind === "contradiction") {
    throw new PersistedStateContradictionError(
      `spec state for ${executionId}: ${leaf.reason}`,
      path
    );
  }
  const snapshot = securePersistedSnapshot(path, "spec-state-read");
  if (snapshot === null) return { kind: "absent" };
  let parsed: Partial<SpecState>;
  try {
    parsed = JSON.parse(snapshot.toString("utf8")) as Partial<SpecState>;
  } catch (err) {
    throw new PersistedStateContradictionError(
      `spec state at ${path} is malformed: ${err instanceof Error ? err.message : String(err)}`,
      path
    );
  }
  if (!parsed || typeof parsed !== "object" || typeof parsed.executionId !== "string") {
    throw new PersistedStateContradictionError(
      `spec state at ${path} carries no execution identity`,
      path
    );
  }
  // Identity binding: the state must belong to the execution being asked for.
  // Previously whatever executionId the file claimed was returned, so a file
  // placed at this path carrying a different id was adopted wholesale.
  if (parsed.executionId !== executionId) {
    throw new PersistedStateContradictionError(
      `spec state at ${path} belongs to execution ${parsed.executionId}, not ${executionId}`,
      path
    );
  }
  return {
    kind: "state",
    identity: leaf.identity,
    state: {
      executionId: parsed.executionId,
      phase: (parsed.phase ?? "asking") as SpecPhase,
      ...(parsed.spec ? { spec: parsed.spec } : {}),
      transcript: Array.isArray(parsed.transcript) ? parsed.transcript : [],
      ...(parsed.specHash ? { specHash: parsed.specHash } : {}),
      maxRounds: clampRounds(parsed.maxRounds ?? DEFAULT_MAX_ROUNDS),
    },
  };
}

/**
 * Load spec-state from disk; returns null ONLY when no spec exists for this id.
 * A contradictory record raises `PersistedStateContradictionError`.
 */
export function loadSpecState(ctx: ProjectContext, executionId: string): SpecState | null {
  const record = readSpecStateRecord(specPath(ctx, executionId), executionId);
  return record.kind === "absent" ? null : record.state;
}

/** Append one transcript entry to both the in-memory state and the jsonl file. */
export function appendTranscript(
  ctx: ProjectContext,
  state: SpecState,
  entry: TranscriptEntry,
  hooks: PersistedAppendHooks = {}
): void {
  const path = transcriptPath(ctx, state.executionId);
  const line = JSON.stringify(entry) + "\n";
  securePersistedAppend(path, line, 0o600, hooks);
  // Memory changes only after durable append succeeds; a refused filesystem
  // mutation cannot make the process believe an unpersisted turn exists.
  state.transcript.push(entry);
}

// ─── Convergence verdict (deterministic — design §4.3) ─────────────────────

export interface AdvanceVerdict {
  phase: SpecPhase;          // next phase: "asking" (loop) or "refining" (present)
  converged: boolean;        // all open questions resolved (and ≥1 round ran)
  forced: boolean;           // round cap hit — present best-effort spec
  round: number;             // the refinement round now reached
}

/**
 * Decide ASK-again vs. PRESENT without an LLM call (P2):
 *
 *   converged ⇔ openQuestions.length === 0 AND refinementRounds ≥ 1
 *   forced    ⇔ refinementRounds ≥ maxRounds
 *   → converged || forced → phase "refining" (PRESENT); else → "asking" (loop)
 *
 * The opus agent *proposes* openQuestions; this function *decides* loop vs. stop
 * from their count and the round cap, so the loop is bounded and auditable (S5).
 */
export function advanceSpec(state: SpecState): AdvanceVerdict {
  const spec = state.spec;
  const round = spec?.refinementRounds ?? 0;
  const openCount = spec?.openQuestions.length ?? Number.POSITIVE_INFINITY;

  const converged = openCount === 0 && round >= 1;
  const forced = round >= state.maxRounds;

  return {
    phase: converged || forced ? "refining" : "asking",
    converged,
    forced,
    round,
  };
}

/**
 * Lock a spec: stamp `confirmed`, compute and attach `specHash`, advance the
 * state to "confirmed". Returns the confirmed spec (also written onto `state`).
 * Never called automatically — only an explicit user confirm reaches here (S5).
 */
export function confirmSpec(state: SpecState): RefinedSpec {
  const base = state.spec ?? emptySpec("", state.executionId);
  // Hash over the spec *without* a prior hash, then attach it.
  const { specHash: _drop, ...rest } = base;
  const confirmed: RefinedSpec = { ...rest, confirmed: true };
  confirmed.specHash = hashSpec(confirmed);
  state.spec = confirmed;
  state.specHash = confirmed.specHash;
  state.phase = "confirmed";
  return confirmed;
}
