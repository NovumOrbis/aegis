/**
 * Aegis Project Layer — path resolution (v4.0, design: private project-layer design document)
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

import { accessSync, constants, opendirSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "fs";
import { isAbsolute, join, resolve, sep } from "path";

// ─── Types ──────────────────────────────────────────────────────────────────

/**
 * Stable, realpath'd canonical project identity resolved once per process.
 * After ProjectIdentity is set, no authority path may re-consult cwd.
 */
export interface ProjectIdentity {
  /** Validated project name. */
  name: string;
  /** Absolute, realpath'd canonical project root (CS-03 §2). */
  canonicalRoot: string;
}

/**
 * Thrown when a path escapes the canonical project root boundary.
 * code: "project_boundary_violation" (CS-03 §9).
 */
export class ProjectBoundaryError extends Error {
  readonly code = "project_boundary_violation";
  constructor(message: string) {
    super(message);
    this.name = "ProjectBoundaryError";
  }
}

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
  /** Resolved canonical project identity (stable, realpath'd). CS-03 §2. */
  projectIdentity: ProjectIdentity;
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

let _aegisRootCache: string | undefined;

/**
 * Resolve the Aegis root directory, memoised for the process lifetime (F-2).
 *
 * When no `AEGIS_ROOT` override is set, the default `<cwd>/.aegis` is
 * canonicalised via `resolveCanonicalRoot` — this is the path used in
 * production and returns an absolute, realpath'd string.
 *
 * When `AEGIS_ROOT` is set explicitly (typically in tests), its value is
 * used as-is so that test fixtures that set a relative root keep working.
 * Security boundaries use `canonicalRoot` (always resolved in contextForProject /
 * legacyContext) rather than the raw aegis root, so the guarantee of CS-03 §2
 * still holds even when the raw root is relative.
 */
export function getAegisRoot(): string {
  if (_aegisRootCache === undefined) {
    const fromEnv = process.env.AEGIS_ROOT;
    if (fromEnv && fromEnv.length > 0) {
      // R-3/F-2: AEGIS_ROOT may be given relative by the operator; both legs must pass
      // through resolveCanonicalRoot so the cached value is always absolute (§2/§4).
      _aegisRootCache = resolveCanonicalRoot(fromEnv);
    } else {
      // Default: resolve cwd/.aegis to a canonical absolute path (F-2).
      _aegisRootCache = resolveCanonicalRoot(join(process.cwd(), ".aegis"));
    }
  }
  return _aegisRootCache;
}

/** Reset the memoised root — only for tests that change AEGIS_ROOT between cases. */
export function __resetAegisRootForTests(): void {
  _aegisRootCache = undefined;
}

/**
 * Resolve the canonical form of a root path. If the path exists,
 * returns `realpathSync(rootPath)`. If it does not yet exist, walks up
 * until it finds the deepest existing ancestor, realpaths it, then
 * re-appends the remaining segments. CS-03 §2.
 */
export function resolveCanonicalRoot(rootPath: string): string {
  const abs = resolve(rootPath);
  try {
    return realpathSync(abs);
  } catch {
    // Walk up finding the deepest existing ancestor
    const segments = abs.split(sep);
    let existingAncestor = abs;
    let remaining: string[] = [];
    for (let i = segments.length; i > 0; i--) {
      const candidate = segments.slice(0, i).join(sep) || sep;
      if (existsSync(candidate)) {
        existingAncestor = candidate;
        remaining = segments.slice(i);
        break;
      }
    }
    try {
      const realAncestor = realpathSync(existingAncestor);
      return remaining.length > 0 ? join(realAncestor, ...remaining) : realAncestor;
    } catch {
      // If we can't realpath even the ancestor, return the absolute path
      return remaining.length > 0 ? join(existingAncestor, ...remaining) : existingAncestor;
    }
  }
}

/**
 * Assert that `filePath` lies inside `canonicalRoot`. Throws `ProjectBoundaryError`
 * with `code: "project_boundary_violation"` if not. CS-03 §2/§4.
 */
export function assertWithinProject(filePath: string, canonicalRoot: string): void {
  let canonical: string;
  try {
    canonical = realpathSync(filePath);
  } catch {
    // File doesn't exist yet — use resolveCanonicalRoot to get a stable path
    canonical = resolveCanonicalRoot(filePath);
  }
  const isContained = canonical === canonicalRoot || canonical.startsWith(canonicalRoot + sep);
  if (!isContained) {
    throw new ProjectBoundaryError(
      `path "${filePath}" (resolved: "${canonical}") lies outside project root "${canonicalRoot}"`
    );
  }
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
  const canonicalRoot = resolveCanonicalRoot(root);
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
    projectIdentity: { name, canonicalRoot },
  };
}

/** Storage paths for the unmigrated flat layout, reported as project "default". */
function legacyContext(aegisRoot: string): ProjectContext {
  const canonicalRoot = resolveCanonicalRoot(aegisRoot);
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
    projectIdentity: { name: "default", canonicalRoot },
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

/**
 * `loadProjectConfig` without the throw: `undefined` when `project.json` does
 * not exist (an unmigrated/legacy context, or a test `ProjectContext` built
 * with `contextForProject` but never initialized via `project init` /
 * `saveProjectConfig`). Callers that only need an optional field — e.g. the
 * orchestration runtime resolving a registered `workingDirectory` before
 * dispatching a wave — use this instead of requiring project init as a
 * precondition of every execution.
 */
export function tryLoadProjectConfig(ctx: ProjectContext): ProjectConfig | undefined {
  const path = join(ctx.root, "project.json");
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8")) as ProjectConfig;
}

// ─── Target working directory (PA-4) ─────────────────────────────────────────
//
// A project's `workingDirectory` names the user's real target repository.
// Workers run with that directory as their cwd and edit it IN PLACE: the
// supported `aegis run` path never copies it into an Aegis-owned workspace.
// These helpers only validate and describe the value stored in project.json —
// the single configuration authority `startRun` binds from. They never create,
// copy, or modify the target directory.

/** Why a target working directory was refused at `project init`. */
export type TargetDirectoryRefusal = "missing_value" | "not_found" | "not_a_directory" | "inside_aegis_state" | "unreadable";

export class TargetDirectoryError extends Error {
  readonly code: TargetDirectoryRefusal;
  constructor(code: TargetDirectoryRefusal, message: string) {
    super(message);
    this.name = "TargetDirectoryError";
    this.code = code;
  }
}

/**
 * Validate a user-supplied target working directory and return its canonical,
 * absolute, realpath'd form. Fails closed — it never substitutes
 * `process.cwd()` or any other directory for an invalid value. A target inside
 * the Aegis state root is refused, because workers would then edit Aegis's own
 * audit, approval, and decision records.
 */
export function canonicalTargetWorkingDirectory(input: unknown, aegisRoot: string = getAegisRoot()): string {
  if (typeof input !== "string" || input.trim().length === 0 || input.includes("\0")) {
    throw new TargetDirectoryError(
      "missing_value",
      "Aegis: --working-dir requires the path of an existing directory (your target repository).",
    );
  }
  const absolute = resolve(input);
  let isDirectory: boolean;
  try {
    isDirectory = statSync(absolute).isDirectory();
  } catch {
    throw new TargetDirectoryError(
      "not_found",
      `Aegis: working directory "${absolute}" does not exist — point --working-dir at an existing repository directory.`,
    );
  }
  if (!isDirectory) {
    throw new TargetDirectoryError(
      "not_a_directory",
      `Aegis: working directory "${absolute}" is not a directory — point --working-dir at your repository's root directory.`,
    );
  }
  const canonical = realpathSync(absolute);
  try {
    // Admission checks the root only, not readability of every descendant.
    accessSync(canonical, constants.R_OK | constants.X_OK);
    opendirSync(canonical).closeSync();
  } catch {
    throw new TargetDirectoryError(
      "unreadable",
      `Aegis: working directory "${canonical}" is not readable/searchable by the current runtime user — grant root read/search access or choose an accessible target repository.`,
    );
  }
  const stateRoot = resolveCanonicalRoot(aegisRoot);
  if (canonical === stateRoot || canonical.startsWith(stateRoot + sep)) {
    throw new TargetDirectoryError(
      "inside_aegis_state",
      `Aegis: working directory "${canonical}" is inside the Aegis state directory "${stateRoot}" — choose your target repository instead.`,
    );
  }
  return canonical;
}

/**
 * `ok` — an existing directory; `not_configured` — the project names no target
 * (workers then run in the current directory of the process executing the
 * run); `not_absolute` — a relative value stored by an older `project init`,
 * resolved against that process's current directory when a run starts;
 * `missing` / `not_a_directory` — a run bound to it fails closed
 * (`workspace_missing`) before any worker starts.
 */
export type TargetDirectoryStatus = "ok" | "not_configured" | "not_absolute" | "missing" | "not_a_directory";

export interface TargetDirectoryDescription {
  /** The configured value exactly as stored; `null` when none is configured. */
  path: string | null;
  status: TargetDirectoryStatus;
}

/** Read-only description of a stored target working directory. Never creates anything. */
export function describeTargetDirectory(configured: unknown): TargetDirectoryDescription {
  if (typeof configured !== "string" || configured.length === 0) return { path: null, status: "not_configured" };
  if (!isAbsolute(configured)) return { path: configured, status: "not_absolute" };
  try {
    return { path: configured, status: statSync(configured).isDirectory() ? "ok" : "not_a_directory" };
  } catch {
    return { path: configured, status: "missing" };
  }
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
