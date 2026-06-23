/**
 * Aegis Autonomy config resolution — v4.4 ("Trust"), PR 1.
 *
 * Resolves the effective AutonomyConfig from layered sources, highest
 * precedence first (design Q4):
 *
 *   --autonomy <level>  →  project policy.json  →  global ~/.aegis/policy.json
 *                          →  built-in default
 *
 * Layering is per-field: a project block may override only `level` while
 * inheriting `alwaysConfirm` from the global block, which in turn inherits the
 * remaining fields from the built-in default. The CLI flag (highest priority)
 * overrides `level` alone. Every layer is validated fail-closed
 * (sanitizeAutonomyPartial) so a malformed field falls through to the layer
 * beneath it rather than crashing or silently widening autonomy.
 */

import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import {
  type AutonomyConfig,
  defaultAutonomyConfig,
  isAutonomyLevel,
  sanitizeAutonomyPartial,
} from "./autonomy.js";

export interface ResolveAutonomyOptions {
  /** `--autonomy <level>` CLI flag — highest precedence; overrides `level` only. */
  cliLevel?: string;
  /** Pre-extracted raw `autonomy` block from the project policy.json (test seam). */
  projectAutonomy?: unknown;
  /** Pre-extracted raw `autonomy` block from the global policy.json (test seam). */
  globalAutonomy?: unknown;
  /** Project policy.json path; its `autonomy` block is read when projectAutonomy is absent. */
  projectPolicyPath?: string;
  /** Global policy.json path; defaults to ~/.aegis/policy.json. */
  globalPolicyPath?: string;
}

/** The NEW global config location for cross-project autonomy defaults. */
export function globalPolicyPath(): string {
  return join(homedir(), ".aegis", "policy.json");
}

/** Read just the raw `autonomy` block out of a policy.json; undefined on any error/absence. */
function readAutonomyBlock(path: string | undefined): unknown {
  if (!path || !existsSync(path)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && "autonomy" in parsed) {
      return (parsed as Record<string, unknown>).autonomy;
    }
  } catch {
    // A malformed/unreadable policy file contributes no autonomy block (fail-closed).
  }
  return undefined;
}

/**
 * Resolve the effective AutonomyConfig. Starts from the built-in default and
 * layers global → project → CLI on top, each overriding only the fields it
 * validly supplies.
 */
export function resolveAutonomyConfig(opts: ResolveAutonomyOptions = {}): AutonomyConfig {
  const globalRaw =
    opts.globalAutonomy !== undefined
      ? opts.globalAutonomy
      : readAutonomyBlock(opts.globalPolicyPath ?? globalPolicyPath());
  const projectRaw =
    opts.projectAutonomy !== undefined
      ? opts.projectAutonomy
      : readAutonomyBlock(opts.projectPolicyPath);

  let cfg = defaultAutonomyConfig();
  if (globalRaw !== undefined) cfg = { ...cfg, ...sanitizeAutonomyPartial(globalRaw) };
  if (projectRaw !== undefined) cfg = { ...cfg, ...sanitizeAutonomyPartial(projectRaw) };

  if (opts.cliLevel !== undefined) {
    if (isAutonomyLevel(opts.cliLevel)) cfg = { ...cfg, level: opts.cliLevel };
    else process.stderr.write(`[aegis] autonomy: --autonomy "${opts.cliLevel}" invalid — ignoring\n`);
  }

  return cfg;
}
