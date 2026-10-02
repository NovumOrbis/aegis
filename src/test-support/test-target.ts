/**
 * TEST-ONLY target registration (PA-9, HD-4).
 *
 * `startRun` refuses a run whose project registers no target working
 * directory. Product users register one with
 * `aegis project init <name> --working-dir <dir>`; tests that build a
 * `ProjectContext` directly (or use the legacy flat `.aegis/` layout) register
 * it in that context's own `project.json` — the same configuration `startRun`
 * binds from. Other fields already in the file are preserved.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { contextForProject, type ProjectContext } from "../project-context.js";

/** Register `target` (created if absent) for the project stored at `projectRoot`; returns its realpath. */
export function registerTestTarget(projectRoot: string, target: string, name = "default"): string {
  mkdirSync(projectRoot, { recursive: true, mode: 0o700 });
  mkdirSync(target, { recursive: true });
  const canonical = realpathSync(target);
  const path = join(projectRoot, "project.json");
  const existing = existsSync(path)
    ? JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
    : { name, createdAt: new Date().toISOString() };
  writeFileSync(path, JSON.stringify({ ...existing, workingDirectory: canonical }, null, 2), "utf8");
  return canonical;
}

/**
 * `contextForProject` plus a registered target. Library tests default the
 * target to the repository root — the directory their in-process workers ran
 * in before unbound runs were refused.
 */
export function boundTestContext(name: string, aegisRoot?: string, target: string = process.cwd()): ProjectContext {
  const ctx = aegisRoot === undefined ? contextForProject(name) : contextForProject(name, aegisRoot);
  registerTestTarget(ctx.root, target, name);
  return ctx;
}
