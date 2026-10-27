/**
 * TEST-ONLY: compose what `dsh --dump-config` would print for the pinned rc.3 acp profile with an
 * Aegis overlay applied, from the pinned row inventory. This models the CLI reference's rules (rows
 * addressed by id, `disabled` and the WHOLE `config` replaced); it is not a recording of real dsh
 * output, which this build has never run.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { DSH_PROFILES, DSH_RC3_ROWS, parseDshDump, renderDshOverlay, type DshOverlayParams, type DshProfile } from "../dsh-profile.js";

export interface DumpRow { id: string; name: string; disabled?: string; config?: string[] }

/** The rc.3 base state of the rows the Profiles touch, as the base + acp-app patches leave them. */
export const BASE_STATE: Record<string, { disabled?: string; config?: string[] }> = {
  "tool-plugin-manager": { disabled: "true" },
  "plugin-manager": { disabled: `!!js "!ctx.get('profileContext')"` },
  hmr: { disabled: "true" },
  "session-title-llm": { disabled: "true" },
  "sandbox-policy": { config: ["    mode: !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'", "    workspaceRoot: !!js process.cwd()"] },
  approval: { config: [`    policy: !!js "(process.env.DSH_PERMISSION_MODE ?? 'workspace-write') === 'danger-full-access' ? 'never' : 'ask'"`] },
  acp: { config: ["    provider: deepseek-account", "    model: deepseek-v4-flash"] },
};

export function baseRows(): DumpRow[] {
  return DSH_RC3_ROWS.map(([id, name]) => ({ id, name, ...(BASE_STATE[id] ?? {}) }));
}

/** What `--dump-config` would print for these rows (comments naming layers, as the reference says). */
export function dumpText(rows: DumpRow[]): string {
  return rows.map((r) => [
    `# row "${r.id}" from the base bundle`,
    `- id: ${r.id}`, `  name: '${r.name}'`,
    ...(r.disabled !== undefined ? [`  disabled: ${r.disabled}`] : []),
    ...(r.config !== undefined ? ["  config:", ...r.config] : []),
  ].join("\n")).join("\n") + "\n";
}

/** Apply an overlay the way the CLI reference describes. */
export function compose(rows: DumpRow[], overlay: string): DumpRow[] {
  const parsed = parseDshDump(overlay);
  if (!parsed.ok) throw new Error(parsed.reason);
  const out = rows.map((r) => ({ ...r }));
  for (const patch of parsed.entries) {
    const target = out.find((r) => r.id === patch.id)!;
    expect(target, `overlay row ${patch.id} matches a base row`).toBeDefined();
    if (patch.disabled !== undefined) target.disabled = String(patch.disabled);
    if (patch.config !== "") target.config = patch.config.split("\n");
  }
  return out;
}

export const composedDump = (profile: DshProfile, params: DshOverlayParams): string =>
  dumpText(compose(baseRows(), renderDshOverlay(DSH_PROFILES[profile], params)));


export interface FakeDshPackage {
  readonly root: string;
  readonly entry: { path: string; sha256: string };
  cleanup(): void;
}

/** TEST-ONLY: a directory shaped like the pinned dsh package (`package.json` + `lib/bin.js`), canonical path. */
export function createFakeDshPackage(script: string, over: { name?: string; version?: string } = {}): FakeDshPackage {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "aegis-fake-dsh-")));
  mkdirSync(join(root, "lib"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: over.name ?? "@deepseek-ai/dsh", version: over.version ?? "0.2.1-rc.3" }));
  const path = join(root, "lib", "bin.js");
  writeFileSync(path, script);
  return { root, entry: { path, sha256: createHash("sha256").update(script).digest("hex") }, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
