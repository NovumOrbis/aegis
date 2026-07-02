/**
 * Aegis Project Layer — path resolution (v4.0, design: docs/design/project-layer.md)
 *
 * Computes per-project storage paths and hands them to the existing
 * path-parameterized stores (AuditLog, PatternStore, CostLedger,
 * CheckpointStore, PolicyGate). The stores themselves never change — this
 * module only decides WHICH paths they should use. On an unmigrated flat
 * `.aegis/` (no `projects/` subdir) the implicit ("no override given")
 * resolution returns the existing flat paths so a pre-v4 install keeps
 * working unchanged; nothing is created or moved until the caller acts on
 * the returned context.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join, resolve, sep } from "path";

// ─── Types ──────────────────────────────────────────────────────────────────

export interface ProjectContext {
  name: string;
  root: string;
  auditLogPath: string;
  patternsPath: string;
  /** Global, NOT under `root` — shared across every project (design §3/§8). */
  sharedPatternsPath: string;
  costLedgerPath: string;
  checkpointsDir: string;
  outputsDir: string;
  approvalsDir: string;
  /** Per-execution persisted PolicyDecision JSON (decision-store, security C1). */
  decisionsDir: string;
  /** Root for per-execution isolated workspaces (worktree-manager). */
  workspacesDir: string;
  policyPath: string;
  keyfilePath: string;
  /** Per-run materialized RunRecord JSON (run-store, orchestration runtime). */
  runsDir: string;
  /** Per-graph PlanGraph JSON (run-store, orchestration runtime). */
  graphsDir: string;
}

export interface AegisGlobalConfig {
  activeProject?: string;
  projects?: Record<string, { workingDirectory?: string }>;
}

export interface ProjectConfig {
  name: string;
  description?: string;
  createdAt: string;
  workingDirectory?: string;
  defaultRiskLevel?: string;
  policyOverrides?: Record<string, unknown>;
  tags?: string[];
}

// ─── Project id validation ───────────────────────────────────────────────────

export const PROJECT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function validateProjectName(name: unknown): { valid: boolean; reason?: string } {
  if (typeof name !== "string") return { valid: false, reason: "project name must be a string" };
  if (name.length === 0) return { valid: false, reason: "project name is required" };
  if (name.includes("/") || name.includes("\\")) return { valid: false, reason: "project name may not contain path separators" };
  if (name.includes("..")) return { valid: false, reason: "project name may not contain traversal segments" };
  if (!PROJECT_NAME_RE.test(name)) {
    return { valid: false, reason: "project name must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$" };
  }
  return { valid: true };
}

export function isValidProjectName(name: unknown): name is string {
  return validateProjectName(name).valid;
}

// ─── Root resolution ──────────────────────────────────────────────────────────

/** `.aegis` relative to cwd. `AEGIS_ROOT` overrides it (test isolation / alt layouts). */
export function getAegisRoot(): string {
  const fromEnv = process.env.AEGIS_ROOT;
  return fromEnv && fromEnv.length > 0 ? fromEnv : ".aegis";
}

/** True when `<aegisRoot>/projects` does not exist — i.e. not yet migrated (design D5). */
export function isLegacyLayout(aegisRoot: string = getAegisRoot()): boolean {
  return !existsSync(join(aegisRoot, "projects"));
}

// ─── Global config (.aegis/aegis.json) ───────────────────────────────────────

export function loadGlobalConfig(aegisRoot: string = getAegisRoot()): AegisGlobalConfig {
  const path = join(aegisRoot, "aegis.json");
  if (!existsSync(path)) return { projects: {} };
  try {
    return JSON.parse(readFileSync(path, "utf8")) as AegisGlobalConfig;
  } catch {
    return { projects: {} };
  }
}

export function saveGlobalConfig(config: AegisGlobalConfig, aegisRoot: string = getAegisRoot()): void {
  if (!existsSync(aegisRoot)) mkdirSync(aegisRoot, { recursive: true, mode: 0o700 });
  writeFileSync(join(aegisRoot, "aegis.json"), JSON.stringify(config, null, 2), "utf8");
}

// ─── cwd-based project matching ──────────────────────────────────────────────

/** Longest-matching `workingDirectory` prefix wins; `undefined` when nothing matches. */
function matchByCwd(config: AegisGlobalConfig, cwd: string): string | undefined {
  const resolvedCwd = resolve(cwd);
  let best: { name: string; len: number } | undefined;
  for (const [name, meta] of Object.entries(config.projects ?? {})) {
    const wd = meta.workingDirectory;
    if (!wd) continue;
    const resolvedWd = resolve(wd);
    const isMatch = resolvedCwd === resolvedWd || resolvedCwd.startsWith(resolvedWd + sep);
    if (isMatch && (!best || resolvedWd.length > best.len)) {
      best = { name, len: resolvedWd.length };
    }
  }
  return best?.name;
}

// ─── Path builders ────────────────────────────────────────────────────────────

/** Storage paths for a named project, regardless of whether it exists yet. */
export function contextForProject(name: string, aegisRoot: string = getAegisRoot()): ProjectContext {
  const validation = validateProjectName(name);
  if (!validation.valid) throw new Error(`invalid project name: ${validation.reason}`);
  const root = join(aegisRoot, "projects", name);
  return {
    name,
    root,
    auditLogPath: join(root, "audit-log.jsonl"),
    patternsPath: join(root, "patterns.jsonl"),
    sharedPatternsPath: join(aegisRoot, "shared-patterns.jsonl"),
    costLedgerPath: join(root, "cost-ledger.jsonl"),
    checkpointsDir: join(root, "checkpoints"),
    outputsDir: join(root, "outputs"),
    approvalsDir: join(root, "approvals"),
    decisionsDir: join(root, "decisions"),
    workspacesDir: join(root, "workspaces"),
    policyPath: join(root, "policy.json"),
    keyfilePath: join(root, "keyfile"),
    runsDir: join(root, "runs"),
    graphsDir: join(root, "graphs"),
  };
}

/** Storage paths for the unmigrated flat layout, reported as project "default". */
function legacyContext(aegisRoot: string): ProjectContext {
  return {
    name: "default",
    root: aegisRoot,
    auditLogPath: join(aegisRoot, "audit-log.jsonl"),
    patternsPath: join(aegisRoot, "patterns.jsonl"),
    sharedPatternsPath: join(aegisRoot, "shared-patterns.jsonl"),
    costLedgerPath: join(aegisRoot, "cost-ledger.jsonl"),
    checkpointsDir: join(aegisRoot, "checkpoints"),
    outputsDir: join(aegisRoot, "outputs"),
    approvalsDir: join(aegisRoot, "approvals"),
    decisionsDir: join(aegisRoot, "decisions"),
    workspacesDir: join(aegisRoot, "workspaces"),
    policyPath: join(aegisRoot, "policy.json"),
    keyfilePath: join(aegisRoot, "keyfile"),
    runsDir: join(aegisRoot, "runs"),
    graphsDir: join(aegisRoot, "graphs"),
  };
}

// ─── Resolution ───────────────────────────────────────────────────────────────

/**
 * Resolve the active project's storage paths. Priority: explicit
 * `opts.project` > `AEGIS_PROJECT` env > cwd inside a registered
 * `workingDirectory` > the persisted `aegis.json` `activeProject` >
 * `"default"`.
 *
 * On an unmigrated flat `.aegis/` (no `projects/` subdir), the *implicit*
 * fallback — reached only when none of the four explicit/heuristic rungs
 * fire — resolves to the existing flat paths rather than
 * `.aegis/projects/default/`. This is what keeps a pre-v4 install working
 * unchanged (design §7, D5): nothing is read from or moved on disk by this
 * function. An explicit `--project <name>` (including `"default"`) always
 * resolves to `.aegis/projects/<name>/`, even on an unmigrated layout — the
 * directory is not created here; only `ensureProjectDirs`/`project init`
 * create it.
 */
export function resolveProject(opts: { project?: string; cwd?: string } = {}): ProjectContext {
  const aegisRoot = getAegisRoot();
  const config = loadGlobalConfig(aegisRoot);

  let name: string;
  let implicitDefault = false;

  if (opts.project) {
    name = opts.project;
  } else if (process.env.AEGIS_PROJECT) {
    name = process.env.AEGIS_PROJECT;
  } else {
    const cwdMatch = matchByCwd(config, opts.cwd ?? process.cwd());
    if (cwdMatch) {
      name = cwdMatch;
    } else if (config.activeProject) {
      name = config.activeProject;
    } else {
      name = "default";
      implicitDefault = true;
    }
  }

  if (implicitDefault && isLegacyLayout(aegisRoot)) {
    return legacyContext(aegisRoot);
  }
  return contextForProject(name, aegisRoot);
}

// ─── Project config (project.json) ───────────────────────────────────────────

export function loadProjectConfig(ctx: ProjectContext): ProjectConfig {
  const path = join(ctx.root, "project.json");
  if (!existsSync(path)) {
    throw new Error(
      `Aegis: project config not found for "${ctx.name}" at ${path} — run \`aegis project init ${ctx.name}\` first.`
    );
  }
  return JSON.parse(readFileSync(path, "utf8")) as ProjectConfig;
}

export function saveProjectConfig(ctx: ProjectContext, config: ProjectConfig): void {
  if (!existsSync(ctx.root)) mkdirSync(ctx.root, { recursive: true, mode: 0o700 });
  writeFileSync(join(ctx.root, "project.json"), JSON.stringify(config, null, 2), "utf8");
}

// ─── Directory scaffolding ────────────────────────────────────────────────────

/** Creates `root`, `checkpointsDir`, `outputsDir`, `approvalsDir`, and `decisionsDir` (idempotent). */
export function ensureProjectDirs(ctx: ProjectContext): void {
  for (const dir of [
    ctx.root,
    ctx.checkpointsDir,
    ctx.outputsDir,
    ctx.approvalsDir,
    ctx.decisionsDir,
    ctx.runsDir,
    ctx.graphsDir,
  ]) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}
