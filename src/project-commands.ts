/**
 * Aegis Project Layer — CLI-level lifecycle commands (v4.0).
 *
 * Thin orchestration over project-context.ts: validates input, mutates
 * aegis.json / project.json, and (for migrate) relocates flat-layout files.
 * Pure functions — no stdin/prompting here; `bin/aegis.js` wires terminal UX
 * (e.g. requiring `--force`) around these.
 */

import { copyFileSync, cpSync, existsSync, readdirSync, renameSync, rmSync } from "fs";
import { join } from "path";
import { AuditLog } from "./audit-log.js";
import {
  type AegisGlobalConfig,
  type ProjectConfig,
  type ProjectContext,
  type TargetDirectoryStatus,
  canonicalTargetWorkingDirectory,
  contextForProject,
  describeTargetDirectory,
  ensureProjectDirs,
  getAegisRoot,
  isLegacyLayout,
  loadGlobalConfig,
  loadProjectConfig,
  resolveProject,
  saveGlobalConfig,
  saveProjectConfig,
  tryLoadProjectConfig,
} from "./project-context.js";

const NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

function assertValidName(name: string): void {
  if (!name || !NAME_PATTERN.test(name)) {
    throw new Error(`Aegis: invalid project name "${name}" — use letters, numbers, hyphens, and underscores only.`);
  }
}

// ─── init ─────────────────────────────────────────────────────────────────────

/**
 * Create `.aegis/projects/<name>/` with its full directory scaffold, write
 * `project.json`, generate the per-project keyfile (design D1 — constructing
 * an `AuditLog` against `ctx.auditLogPath` lazily creates/loads it via the
 * existing `resolveHmacSecret` chain), and set it as the active project.
 *
 * `workingDir` names the target repository runs will edit in place. It must
 * already exist and be a directory; it is stored in its canonical absolute
 * form. An invalid value is refused before anything is written — Aegis state
 * or the target — and is never replaced by the current directory. Init never
 * writes into the target directory.
 */
export function cmdProjectInit(
  name: string,
  opts: { description?: string; workingDir?: string } = {}
): ProjectConfig {
  assertValidName(name);
  const aegisRoot = getAegisRoot();
  const ctx = contextForProject(name, aegisRoot);

  if (existsSync(join(ctx.root, "project.json"))) {
    throw new Error(`Aegis: project "${name}" already exists at ${ctx.root}`);
  }

  const workingDirectory = opts.workingDir !== undefined
    ? canonicalTargetWorkingDirectory(opts.workingDir, aegisRoot)
    : undefined;

  ensureProjectDirs(ctx);

  const config: ProjectConfig = {
    name,
    createdAt: new Date().toISOString(),
    ...(opts.description !== undefined && { description: opts.description }),
    ...(workingDirectory !== undefined && { workingDirectory }),
  };
  saveProjectConfig(ctx, config);

  // Per-project keyfile (D1): AuditLog's constructor resolves/creates
  // ctx.keyfilePath as a side effect when no explicit secret/env is given.
  new AuditLog(ctx.auditLogPath);

  const globalConfig = loadGlobalConfig(aegisRoot);
  const projects = { ...(globalConfig.projects ?? {}) };
  projects[name] = { ...(workingDirectory !== undefined && { workingDirectory }) };
  saveGlobalConfig({ ...globalConfig, projects, activeProject: name }, aegisRoot);
  return config;
}

// ─── summary (current / list) ─────────────────────────────────────────────────

/**
 * What `project current` / `project list` report for one project: where Aegis
 * keeps its own state (`root`) and, separately, the target working directory
 * runs edit in place. Read-only; the target comes from project.json, the same
 * configuration `startRun` binds a run from. No environment or credential
 * state is included.
 */
export interface ProjectSummary {
  name: string;
  /** Aegis project storage (audit log, approvals, decisions, outputs). Never the target. */
  root: string;
  storage: "project" | "legacy-flat";
  /** Configured target working directory, as stored; `null` when none is configured. */
  workingDirectory: string | null;
  workingDirectoryStatus: TargetDirectoryStatus;
  /** Always true: workers edit the target directly; no copy or isolated workspace is made. */
  editsInPlace: true;
  description?: string;
  createdAt?: string;
}

export function summarizeProject(ctx: ProjectContext, aegisRoot: string = getAegisRoot()): ProjectSummary {
  const config = tryLoadProjectConfig(ctx);
  const target = describeTargetDirectory(config?.workingDirectory);
  return {
    name: ctx.name,
    root: ctx.root,
    storage: ctx.root === aegisRoot ? "legacy-flat" : "project",
    workingDirectory: target.path,
    workingDirectoryStatus: target.status,
    editsInPlace: true,
    ...(config?.description !== undefined && { description: config.description }),
    ...(config?.createdAt !== undefined && { createdAt: config.createdAt }),
  };
}

// ─── list ─────────────────────────────────────────────────────────────────────

export function cmdProjectList(aegisRoot: string = getAegisRoot()): ProjectConfig[] {
  const projectsDir = join(aegisRoot, "projects");
  if (!existsSync(projectsDir)) return [];

  const names = readdirSync(projectsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();

  const configs: ProjectConfig[] = [];
  for (const name of names) {
    const ctx = contextForProject(name, aegisRoot);
    if (existsSync(join(ctx.root, "project.json"))) {
      configs.push(loadProjectConfig(ctx));
    }
  }
  return configs;
}

// ─── switch ───────────────────────────────────────────────────────────────────

export function cmdProjectSwitch(name: string, aegisRoot: string = getAegisRoot()): void {
  const ctx = contextForProject(name, aegisRoot);
  if (!existsSync(join(ctx.root, "project.json"))) {
    throw new Error(`Aegis: project "${name}" does not exist — run \`aegis project init ${name}\` first.`);
  }
  const config = loadGlobalConfig(aegisRoot);
  saveGlobalConfig({ ...config, activeProject: name }, aegisRoot);
}

// ─── current ──────────────────────────────────────────────────────────────────

export function cmdProjectCurrent(opts: { project?: string } = {}): ProjectContext {
  return resolveProject(opts);
}

// ─── delete ───────────────────────────────────────────────────────────────────

/** Always requires `opts.force` — delete is destructive and irreversible. */
export function cmdProjectDelete(
  name: string,
  opts: { force?: boolean } = {},
  aegisRoot: string = getAegisRoot()
): void {
  const ctx = contextForProject(name, aegisRoot);
  if (!existsSync(ctx.root)) {
    throw new Error(`Aegis: project "${name}" does not exist.`);
  }
  if (!opts.force) {
    throw new Error(`Aegis: refusing to delete project "${name}" without confirmation — pass { force: true } (or --force).`);
  }

  rmSync(ctx.root, { recursive: true, force: true });

  const config = loadGlobalConfig(aegisRoot);
  const projects = { ...(config.projects ?? {}) };
  delete projects[name];
  const next: AegisGlobalConfig = { ...config, projects };
  if (next.activeProject === name) delete next.activeProject;
  saveGlobalConfig(next, aegisRoot);
}

// ─── migrate ──────────────────────────────────────────────────────────────────

const FLAT_FILES = ["audit-log.jsonl", "patterns.jsonl", "cost-ledger.jsonl", "policy.json", "policy.json.sig", "current-plan.yml", "keyfile"];
const FLAT_DIRS: Array<[string, (ctx: ProjectContext) => string]> = [
  ["checkpoints", (ctx) => ctx.checkpointsDir],
  ["outputs", (ctx) => ctx.outputsDir],
  ["approvals", (ctx) => ctx.approvalsDir],
];

/** Flat-layout state the migration does not relocate; its presence refuses the migration. */
const UNMIGRATED_STATE_DIRS = ["runs", "graphs", "decisions", "specs", "workspaces"];

/**
 * Relocate a flat `.aegis/` layout into `projects/default/`. Each flat file
 * or directory is copied to its new project-scoped path, then the original
 * is renamed to `<name>.bak` — never deleted outright (safety). Idempotent:
 * a no-op once `projects/` already exists.
 */
export function cmdProjectMigrate(aegisRoot: string = getAegisRoot()): void {
  if (!isLegacyLayout(aegisRoot)) return;

  // This migration moves the pre-v4 files only. Run records, their graphs,
  // decisions, specs and workspaces carry absolute bindings to the flat layout
  // and are not relocated; moving the rest would leave them unreachable from the
  // new project. Refuse before anything is copied or renamed.
  const unmigrated = UNMIGRATED_STATE_DIRS.filter((dirName) => {
    const dir = join(aegisRoot, dirName);
    return existsSync(dir) && readdirSync(dir).length > 0;
  });
  if (unmigrated.length > 0) {
    throw new Error(
      `Aegis: this flat .aegis/ layout holds state that \`project migrate\` does not relocate (${unmigrated.join(", ")}). ` +
      "Nothing was changed. Keep using the flat layout for these runs, or start a new project with `aegis project init <name> --working-dir <path>`."
    );
  }

  const ctx = contextForProject("default", aegisRoot);
  ensureProjectDirs(ctx);

  for (const file of FLAT_FILES) {
    const src = join(aegisRoot, file);
    if (!existsSync(src)) continue;
    const dest = join(ctx.root, file);
    copyFileSync(src, dest);
    renameSync(src, `${src}.bak`);
  }

  for (const [dirName, destOf] of FLAT_DIRS) {
    const src = join(aegisRoot, dirName);
    if (!existsSync(src)) continue;
    const dest = destOf(ctx);
    cpSync(src, dest, { recursive: true });
    renameSync(src, `${src}.bak`);
  }

  const config: ProjectConfig = {
    name: "default",
    description: "Migrated from the pre-v4 flat .aegis/ layout",
    createdAt: new Date().toISOString(),
  };
  // Don't clobber a project.json a user may already have for "default".
  if (!existsSync(join(ctx.root, "project.json"))) {
    saveProjectConfig(ctx, config);
  }

  const globalConfig = loadGlobalConfig(aegisRoot);
  const projects = { ...(globalConfig.projects ?? {}), default: globalConfig.projects?.default ?? {} };
  saveGlobalConfig({ ...globalConfig, activeProject: globalConfig.activeProject ?? "default", projects }, aegisRoot);
}
