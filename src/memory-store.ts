/**
 * Aegis Two-Layer Memory — persistence layer (v4.8, design: docs/design/memory-system.md §8)
 *
 * Project Memory is shared, keyed off the existing per-project `ProjectContext`
 * (`.aegis/projects/<name>/memory/project-memory.json`) — computed here from
 * `ctx.root` rather than by extending `ProjectContext` itself, since that
 * interface has an exact-shape test (project-context.test.ts) that a new field
 * would break. Personal Memory is private, always under `~/.aegis/`, never
 * inside any project tree.
 */

import { execSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { homedir, hostname } from "os";
import { dirname, join } from "path";
import type { ProjectContext } from "./project-context.js";
import { MEMORY_SCHEMA_VERSION, type PersonalMemory, type ProjectMemory } from "./memory-types.js";

// ─── Path resolution ──────────────────────────────────────────────────────────

export function projectMemoryPath(ctx: ProjectContext): string {
  return join(ctx.root, "memory", "project-memory.json");
}

export function personalMemoryPath(): string {
  return join(homedir(), ".aegis", "personal-memory.json");
}

// ─── Blank defaults ───────────────────────────────────────────────────────────

export function blankProjectMemory(projectName: string): ProjectMemory {
  return {
    projectName,
    techStack: [],
    conventions: [],
    pastDecisions: [],
    successPatterns: [],
    acceptanceCriteriaTemplates: [],
    lastUpdated: new Date().toISOString(),
    version: MEMORY_SCHEMA_VERSION,
  };
}

export function blankPersonalMemory(userId: string): PersonalMemory {
  return {
    userId,
    communicationStyle: "plain",
    autonomyPreference: "guarded",
    modelPreferences: {},
    domainExpertise: [],
    shortcuts: [],
    lastUpdated: new Date().toISOString(),
    version: MEMORY_SCHEMA_VERSION,
  };
}

// ─── userId resolution ────────────────────────────────────────────────────────

/** git config user.email, falling back to the machine hostname when git is unavailable/unset. */
export function getUserId(): string {
  try {
    const email = execSync("git config user.email", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (email) return email;
  } catch {
    // git not installed, no config, or not a repo — fall through.
  }
  return hostname();
}

// ─── Load / save ──────────────────────────────────────────────────────────────

function readJson<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function writeJson(path: string, value: unknown): void {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
}

export function loadProjectMemory(ctx: ProjectContext): ProjectMemory {
  return readJson<ProjectMemory>(projectMemoryPath(ctx)) ?? blankProjectMemory(ctx.name);
}

export function saveProjectMemory(ctx: ProjectContext, memory: ProjectMemory): void {
  writeJson(projectMemoryPath(ctx), memory);
}

export function loadPersonalMemory(): PersonalMemory {
  return readJson<PersonalMemory>(personalMemoryPath()) ?? blankPersonalMemory(getUserId());
}

export function savePersonalMemory(memory: PersonalMemory): void {
  writeJson(personalMemoryPath(), memory);
}
