/**
 * Controlled Codex model catalog (Codex Worker MVP, apply_patch corrective).
 *
 * Codex derives its tool list from the model's `ModelInfo` (openai/codex
 * `core/src/tools/spec_plan.rs`):
 *   - apply_patch is registered only when `apply_patch_tool_type` is set;
 *   - shell / exec_command are skipped when `shell_type` is `disabled`
 *     (or the `shell_tool` feature is off);
 *   - code mode follows `tool_mode`; tool_search follows `supports_search_tool`;
 *   - `experimental_supported_tools` adds test/clock/async-message tools;
 *   - multi-agent follows `multi_agent_version`.
 * `model_catalog_json` is a startup-only catalog that replaces the bundled one.
 * A slug missing from it silently falls back to default metadata, so the entry
 * must name exactly the bound model.
 *
 * Aegis cannot know a Codex version's full `ModelInfo` offline, and Codex
 * requires a full descriptor. The operator therefore supplies, in policy
 * (`codexVerified`), the SHA-256 of the Codex executable they verified and that
 * version's ModelInfo for the bound model. Without that record no Codex worker
 * is admitted: real Codex dispatch is disabled by default. This module only
 * derives the enforced entry from the supplied record; it verifies nothing
 * about Codex itself.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isCodexModelId } from "./agent-invocation.js";

/** Fields forced on the bound model's entry: every tool-granting knob off. */
export const CODEX_ENFORCED_MODEL_FIELDS = Object.freeze({
  apply_patch_tool_type: null,
  shell_type: "disabled",
  experimental_supported_tools: [] as string[],
  supports_search_tool: false,
  tool_mode: null,
  multi_agent_version: null,
  node_repl_disabled: true,
});

export interface CodexVerifiedRecord {
  /** SHA-256 of the Codex executable the operator verified the catalog behaviour on. */
  readonly executableSha256: string;
  /** That version's full ModelInfo for the bound model (from its bundled models.json). */
  readonly modelInfo: Record<string, unknown>;
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Structural check of a policy `codexVerified` record; null when it is unusable. */
export function parseCodexVerified(value: unknown): CodexVerifiedRecord | null {
  if (!isObject(value) || typeof value["executableSha256"] !== "string" || !SHA256_RE.test(value["executableSha256"]) ||
      !isObject(value["modelInfo"]) || !isCodexModelId(value["modelInfo"]["slug"])) {
    return null;
  }
  return { executableSha256: value["executableSha256"], modelInfo: value["modelInfo"] };
}

/**
 * The enforced catalog entry for `model`: the operator's ModelInfo with every
 * tool-granting field forced off. Refuses a record for another slug.
 */
export function enforcedCodexCatalogEntry(record: CodexVerifiedRecord, model: string): Record<string, unknown> {
  if (record.modelInfo["slug"] !== model) {
    throw new Error(`codex catalog: verified ModelInfo is for "${String(record.modelInfo["slug"])}", not the bound model "${model}"`);
  }
  return { ...record.modelInfo, ...CODEX_ENFORCED_MODEL_FIELDS, slug: model };
}

/** Recheck an entry (e.g. read back from a persisted decision) before it is used. */
export function isEnforcedCodexCatalogEntry(entry: unknown, model: string): entry is Record<string, unknown> {
  if (!isObject(entry) || entry["slug"] !== model) return false;
  for (const [key, value] of Object.entries(CODEX_ENFORCED_MODEL_FIELDS)) {
    if (JSON.stringify(entry[key]) !== JSON.stringify(value)) return false;
  }
  return true;
}

export function codexCatalogDigest(entry: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify({ models: [entry] }), "utf8").digest("hex");
}

/** Write the single-entry startup catalog to a fresh private file; returns its path. */
export function writeCodexCatalogFile(entry: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "aegis-codex-catalog-"));
  const path = join(dir, "model-catalog.json");
  writeFileSync(path, JSON.stringify({ models: [entry] }), { encoding: "utf8", mode: 0o600 });
  return path;
}
