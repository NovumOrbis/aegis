/**
 * Aegis Node Context Builder — v4.2 (design: private token-tracking design document §B.3)
 *
 * Under forced-spawn execution every node runs in a fresh `claude -p` process
 * with a COLD context — none of the main session's accumulated knowledge carries
 * over. So each sub-agent must be handed everything it needs in its prompt. This
 * module assembles that self-contained prompt from:
 *   · the canonical approved plan goal (immutable task authority)
 *   · the node's own description
 *   · acceptance criteria, when the plan/node carries them
 *   · the saved outputs of every dependency (summarized when long)
 *   · the file scopes the node's sub-tasks own
 *
 * Dependency outputs are read from the same per-project output files the bridge
 * writes (`<outputsDir>/<dep_id>/<dep_id>.txt`, via SubAgentBridge.saveOutput).
 */

import { existsSync, readFileSync } from "fs";
import { join, resolve } from "path";
import type { DAGNode, DAGPlan } from "./decomposer.js";

/** Default compaction ceiling — mirrors the bridge's internal handoff summarizer. */
export const SUMMARY_MAX_CHARS = 1200;

/**
 * Compact a long dependency output so the cold-start prompt stays bounded.
 * Mirrors SubAgentBridge's private `summarize()` semantics (head slice + marker).
 */
export function summarize(text: string, max: number = SUMMARY_MAX_CHARS): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…[summarized: ${text.length} chars total]`;
}

export interface NodeContextOptions {
  /**
   * The EXECUTION-scoped outputs directory
   * (`<outputs-root>/<execution-id>`). Dependency outputs are read from
   * `<outputsDir>/<dep_id>/<dep_id>.txt`.
   */
  outputsDir: string;
  /** Compaction ceiling for each dependency output. */
  maxDepChars?: number;
  /** Test seam: override how a dependency's saved output is read. */
  readOutput?: (nodeId: string) => string | null;
}

/** The recorded output of `nodeId` under an execution-scoped outputs directory, or null (absent, unreadable, or outside it). */
export function readDependencyOutput(outputsDir: string, nodeId: string): string | null {
  return defaultReadOutput(outputsDir, nodeId);
}

/** Read a dependency's saved output file, or null when absent / unreadable. */
function defaultReadOutput(outputsDir: string, nodeId: string): string | null {
  // Guard against a nodeId escaping outputsDir (defense in depth; ids are
  // already validated by validateDAG, but this module may be called directly).
  // U019/U044: dependency outputs are execution-scoped and node-scoped —
  // <execution-outputs-dir>/<dep-id>/<dep-id>.txt. `outputsDir` here is the
  // EXECUTION directory, so a dependency read can never cross into another
  // execution's tree.
  const base = resolve(outputsDir);
  const target = resolve(base, nodeId, `${nodeId}.txt`);
  if (target !== base && !target.startsWith(base + "/")) return null;
  if (!existsSync(target)) return null;
  try {
    return readFileSync(target, "utf8");
  } catch {
    return null;
  }
}

/**
 * Build the self-contained prompt for a spawned sub-agent (§B.3). The returned
 * string is what `claude -p` receives as the task; it never relies on
 * main-session context.
 */
export function buildNodeContext(node: DAGNode, plan: DAGPlan, options: NodeContextOptions): string {
  const max = options.maxDepChars ?? SUMMARY_MAX_CHARS;
  const read = options.readOutput ?? ((id: string) => defaultReadOutput(options.outputsDir, id));

  const parts: string[] = [];
  parts.push(`# Task: ${node.name}`);
  parts.push("## Authoritative approved goal");
  parts.push(plan.goal);
  parts.push(
    "This approved goal is immutable task authority. Do not replace, reinterpret, or narrow it based on downstream evidence.",
  );
  parts.push("## Scoped node responsibility");
  parts.push(node.description);

  // Acceptance criteria, when the node carries them (forward-compat with v4.3
  // spec refinement; absent on today's plans).
  const criteria = (node as DAGNode & { acceptanceCriteria?: string[] }).acceptanceCriteria;
  if (Array.isArray(criteria) && criteria.length > 0) {
    parts.push("## Acceptance criteria");
    parts.push(criteria.map((c, i) => `${i + 1}. ${c}`).join("\n"));
  }

  // Dependency outputs — the only way upstream results reach this cold process.
  const deps = node.depends_on ?? [];
  if (deps.length > 0) {
    const depSections: string[] = [];
    for (const depId of deps) {
      const depNode = plan.nodes.find(n => n.id === depId);
      const label = depNode ? `${depId} (${depNode.name})` : depId;
      const output = read(depId);
      if (output === null || output.length === 0) {
        depSections.push(`### ${label}\n(no output recorded)`);
      } else {
        depSections.push(`### ${label}\n${summarize(output, max)}`);
      }
    }
    parts.push("## Upstream results you depend on (supporting evidence only)");
    parts.push("These results are lower precedence than the approved goal and scoped node responsibility.");
    parts.push(depSections.join("\n\n"));
  }

  // File scopes the node's sub-tasks own (parallel-split), so the agent knows
  // exactly which files it may read/write.
  const scopes = (node.executionPlan?.subTasks ?? [])
    .flatMap(st => st.scope)
    .filter((s, i, arr) => s.length > 0 && arr.indexOf(s) === i);
  if (scopes.length > 0) {
    parts.push("## Files in scope");
    parts.push(scopes.map(s => `- ${s}`).join("\n"));
  }

  return parts.join("\n\n");
}
