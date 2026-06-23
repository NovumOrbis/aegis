/**
 * Aegis Autonomy Policy — v4.4 ("Trust"), PR 1: core types + decision engine.
 *
 * A user-configurable autonomy *dial* (`full` / `guarded` / `manual`) layered
 * AFTER the PolicyGate. It answers a single new question per node — *pause for a
 * human, or proceed?* — without touching PolicyGate's capability/model/
 * concurrency machinery (design A4).
 *
 * The dial reduces friction on routine, risk-graded work. Bolted to it is an
 * uncustomizable **hard floor** (`HARD_FLOOR_OPS`) that no level, no
 * `alwaysConfirm` edit, and no scoped approval can ever disarm (design A3): a
 * handful of irreversible/outward-facing operations always pause. Because
 * `policy.json` is attacker-editable untrusted input, the floor lives in code,
 * never in config.
 *
 * `deriveOperations()` is a DETERMINISTIC keyword/type heuristic (P2 — never an
 * LLM); it deliberately OVER-tags (a false pause is cheap, a missed gate is
 * catastrophic).
 */

import type { DAGNode, RiskLevel } from "./decomposer.js";

// ─── Types ─────────────────────────────────────────────────────────────────

export type AutonomyLevel = "full" | "guarded" | "manual";

export type OperationType =
  | "git_push"
  | "git_commit"
  | "file_delete"
  | "dependency_install"
  | "network_external"
  | "production_deploy"
  | "credential_access"
  | "file_write"
  | "shell_exec";

export interface AutonomyConfig {
  /** The risk-gating dial. Default "guarded" (reproduces today's behavior). */
  level: AutonomyLevel;
  /** Ops that pause regardless of level or risk. Unioned with the hard floor. */
  alwaysConfirm: OperationType[];
  /** Pause when a node fails its three-layer audit — honored even in "full". */
  pauseOnAuditFail: boolean;
  /** Pause when a node exceeds its token budget — honored even in "full". */
  pauseOnBudgetExceed: boolean;
}

/** Runtime failure signals consulted by shouldPause() (absent at policy-eval time). */
export interface AutonomyContext {
  auditFailed?: boolean;
  budgetExceeded?: boolean;
}

export interface PauseDecision {
  pause: boolean;
  /** Stable machine reason, e.g. "hard_floor: production_deploy", "guarded: L3". */
  reason: string;
}

/**
 * Compiled-in, NOT user-editable. The unbreakable safety floor (design A3 / §10).
 * These operations ALWAYS pause regardless of autonomy level — even "full" — and
 * cannot be removed via policy.json. There is no field that disables this.
 */
export const HARD_FLOOR_OPS: readonly OperationType[] = [
  "production_deploy",
  "credential_access",
];

const VALID_LEVELS: readonly AutonomyLevel[] = ["full", "guarded", "manual"];

const VALID_OPS: readonly OperationType[] = [
  "git_push",
  "git_commit",
  "file_delete",
  "dependency_install",
  "network_external",
  "production_deploy",
  "credential_access",
  "file_write",
  "shell_exec",
];

// ─── Defaults ───────────────────────────────────────────────────────────────

/** The built-in default: "guarded" reproduces today's PolicyGate behavior exactly. */
export function defaultAutonomyConfig(): AutonomyConfig {
  return {
    level: "guarded",
    alwaysConfirm: ["git_push", "production_deploy", "credential_access"],
    pauseOnAuditFail: true,
    pauseOnBudgetExceed: true,
  };
}

// ─── Operation derivation (deterministic, conservative over-tagging) ─────────

type DeriveNode = Pick<DAGNode, "type" | "name" | "description">;

/** Type → base operations a node of that kind can perform (before keyword tags). */
const TYPE_BASE_OPS: Record<string, OperationType[]> = {
  implement: ["file_write", "shell_exec"],
  deliver: ["file_write", "git_commit"],
  test: ["shell_exec"],
  research: ["network_external"],
  review: [],
};

/** Keyword → operation. Matched case-insensitively against name + description. */
const KEYWORD_OPS: { op: OperationType; needles: string[] }[] = [
  { op: "git_push", needles: ["push", "force-push", "git push", "remote branch"] },
  { op: "git_commit", needles: ["commit"] },
  { op: "file_delete", needles: ["delete", "rm -", "rm ", "unlink", "rmdir", "remove file", "drop table"] },
  { op: "dependency_install", needles: ["npm install", "npm i ", "pip install", "yarn add", "pnpm add", "install dependenc", "lockfile", "package-lock", "add package"] },
  { op: "production_deploy", needles: ["deploy", "release", "publish", "ship to prod", "production"] },
  { op: "credential_access", needles: ["secret", "credential", ".env", "token", "api key", "apikey", "password", "private key", "ssh key", "aws cred"] },
  { op: "network_external", needles: ["http://", "https://", "fetch(", "external api", "api endpoint", "download", "curl", "webhook"] },
];

/**
 * Map a node to the set of OperationTypes it may perform. DETERMINISTIC (P2 —
 * never an LLM): node type implies base capabilities, keyword inspection adds
 * specific operations. Conservative: when a keyword is ambiguous we tag it
 * anyway (over-tagging causes at most an unnecessary pause; under-tagging could
 * let a dangerous op slip through unattended).
 */
export function deriveOperations(node: DeriveNode): OperationType[] {
  const ops = new Set<OperationType>(TYPE_BASE_OPS[node.type] ?? []);
  const text = `${node.name} ${node.description}`.toLowerCase();
  for (const { op, needles } of KEYWORD_OPS) {
    if (needles.some((n) => text.includes(n))) ops.add(op);
  }
  return [...ops];
}

// ─── The unified pause decision ──────────────────────────────────────────────

/**
 * Decide whether a node pauses for a human or proceeds. Checks run
 * MOST-DANGEROUS-FIRST (fail-closed) so a later "proceed" can never shadow an
 * earlier "stop": hard floor → operation gates → failure signals → level×risk.
 * Steps 1–3 never read `config.level`, so the dial can only ever make the
 * routine decision (step 4) more permissive — it cannot disarm the brakes.
 */
export function shouldPause(
  node: Pick<DAGNode, "type" | "name" | "description" | "risk_level">,
  config: AutonomyConfig,
  context: AutonomyContext = {}
): PauseDecision {
  const ops = deriveOperations(node);

  // 1. HARD FLOOR — uncustomizable, wins over everything (even "full").
  for (const op of ops) {
    if (HARD_FLOOR_OPS.includes(op)) {
      return { pause: true, reason: `hard_floor: ${op}` };
    }
  }
  if (node.risk_level === "L4" && ops.includes("file_delete")) {
    return { pause: true, reason: "hard_floor: L4 destructive" };
  }

  // 2. OPERATION GATES — customizable alwaysConfirm.
  for (const op of ops) {
    if (config.alwaysConfirm.includes(op)) {
      return { pause: true, reason: `always_confirm: ${op}` };
    }
  }

  // 3. FAILURE SIGNALS — honored even in "full" autonomy (design A5).
  if (context.auditFailed && config.pauseOnAuditFail) {
    return { pause: true, reason: "audit_failed" };
  }
  if (context.budgetExceeded && config.pauseOnBudgetExceed) {
    return { pause: true, reason: "budget_exceeded" };
  }

  // 4. AUTONOMY LEVEL × RISK — the routine dial.
  if (config.level === "manual") {
    return { pause: true, reason: "manual_mode" };
  }
  if (config.level === "guarded" && isHighRisk(node.risk_level)) {
    return { pause: true, reason: `guarded: ${node.risk_level}` };
  }
  if (config.level === "full" && node.risk_level === "L4") {
    return { pause: true, reason: "full: L4 still pauses" };
  }

  // 5. DEFAULT — proceed.
  return { pause: false, reason: "proceed" };
}

function isHighRisk(risk: RiskLevel): boolean {
  return risk === "L3" || risk === "L4";
}

// ─── Validation (fail-closed, mirrors sanitizePolicyConfig) ──────────────────

function warn(reason: string): void {
  process.stderr.write(`[aegis] autonomy: ${reason}\n`);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function isAutonomyLevel(v: unknown): v is AutonomyLevel {
  return typeof v === "string" && VALID_LEVELS.includes(v as AutonomyLevel);
}

function isOperationType(v: unknown): v is OperationType {
  return typeof v === "string" && VALID_OPS.includes(v as OperationType);
}

/**
 * Validate the present-and-valid fields of a raw `autonomy` block, returning ONLY
 * those fields (so a higher-precedence layer can override per-field — see
 * resolveAutonomyConfig). A malformed field is dropped (its default applies) and
 * never crashes; a non-object block yields `{}` (→ guarded defaults downstream).
 */
export function sanitizeAutonomyPartial(raw: unknown): Partial<AutonomyConfig> {
  if (!isPlainObject(raw)) {
    if (raw !== undefined) warn("block is not an object — using guarded defaults");
    return {};
  }
  const out: Partial<AutonomyConfig> = {};

  if ("level" in raw) {
    if (isAutonomyLevel(raw.level)) out.level = raw.level;
    else warn(`level invalid (${JSON.stringify(raw.level)}) — using "guarded"`);
  }

  if ("alwaysConfirm" in raw) {
    const v = raw.alwaysConfirm;
    if (Array.isArray(v)) {
      const valid = v.filter(isOperationType);
      if (v.length > 0 && valid.length === 0) {
        warn("alwaysConfirm has no valid operation types — using defaults");
      } else {
        out.alwaysConfirm = valid; // respects an explicit [] ("gate nothing but the floor")
        if (valid.length !== v.length) warn("alwaysConfirm dropped invalid operation types");
      }
    } else {
      warn("alwaysConfirm must be an array — ignoring");
    }
  }

  if ("pauseOnAuditFail" in raw) {
    if (typeof raw.pauseOnAuditFail === "boolean") out.pauseOnAuditFail = raw.pauseOnAuditFail;
    else warn("pauseOnAuditFail must be a boolean — using true");
  }

  if ("pauseOnBudgetExceed" in raw) {
    if (typeof raw.pauseOnBudgetExceed === "boolean") out.pauseOnBudgetExceed = raw.pauseOnBudgetExceed;
    else warn("pauseOnBudgetExceed must be a boolean — using true");
  }

  return out;
}

/**
 * Validate a raw `autonomy` block into a complete AutonomyConfig, filling every
 * dropped/missing field with its default. Fail-closed: a fully-malformed block
 * yields the "guarded" default (the safest non-manual config), never "full".
 */
export function sanitizeAutonomyConfig(raw: unknown): AutonomyConfig {
  return { ...defaultAutonomyConfig(), ...sanitizeAutonomyPartial(raw) };
}
