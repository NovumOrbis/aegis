/**
 * Aegis Consistency Checker — P2
 *
 * Deterministic cross-output checks (zero LLM calls).
 * Catches structural issues before the LLM Judge runs.
 */

import type { DAGPlan, DAGNode } from "./decomposer.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export type IssueType =
  | "missing_upstream_output"   // downstream node ran but upstream output absent
  | "contradiction"             // two outputs assert opposing facts about same entity
  | "broken_reference"          // output references an artifact that wasn't produced
  | "empty_dependency"          // upstream output is empty/too short to be useful

export interface ConsistencyIssue {
  type: IssueType;
  nodeIds: [string, ...string[]];
  description: string;
}

export interface ConsistencyResult {
  /** True when no structural issue was found. Advisories never change it. */
  passed: boolean;
  /** Structural findings; any one fails the check. */
  issues: ConsistencyIssue[];
  /**
   * Non-blocking notes for a reader. A `contradiction` is one: it comes from
   * keyword patterns that do not understand negation or quantity ("0 failed"),
   * so it is a prompt to look, never a verdict. Present only when non-empty.
   */
  advisories?: ConsistencyIssue[];
}

export interface NodeOutput {
  nodeId: string;
  output: string;
}

// ─── Checker ─────────────────────────────────────────────────────────────────

export function checkConsistency(
  outputs: NodeOutput[],
  plan: DAGPlan
): ConsistencyResult {
  const outputMap = new Map(outputs.map(o => [o.nodeId, o.output]));
  const issues: ConsistencyIssue[] = [];
  const advisories: ConsistencyIssue[] = [];

  for (const node of plan.nodes) {
    const nodeOutput = outputMap.get(node.id);
    if (nodeOutput === undefined) continue; // node didn't run — skip

    // Check 1: each upstream the node depends on must have produced output
    for (const depId of node.depends_on) {
      const depOutput = outputMap.get(depId);
      if (depOutput === undefined) {
        issues.push({
          type: "missing_upstream_output",
          nodeIds: [node.id, depId],
          description: `Node ${node.id} ran but its upstream dependency ${depId} has no recorded output.`,
        });
      } else if (depOutput.trim().length < 20) {
        issues.push({
          type: "empty_dependency",
          nodeIds: [node.id, depId],
          description: `Node ${node.id} depends on ${depId}, but that output is too short to be useful (${depOutput.trim().length} chars).`,
        });
      }
    }
  }

  // Check 2: keyword contradiction hints among all node pairs (advisory only)
  const outputList = outputs.filter(o => outputMap.has(o.nodeId));
  for (let i = 0; i < outputList.length; i++) {
    for (let j = i + 1; j < outputList.length; j++) {
      const a = outputList[i]!;
      const b = outputList[j]!;
      const contradiction = findContradiction(a.output, b.output);
      if (contradiction !== null) {
        advisories.push({
          type: "contradiction",
          nodeIds: [a.nodeId, b.nodeId],
          description: contradiction,
        });
      }
    }
  }

  // Check 3: broken file references
  for (const item of outputList) {
    const refs = extractFileReferences(item.output);
    for (const ref of refs) {
      const broken = isBrokenReference(ref, plan, item.nodeId, outputMap);
      if (broken !== null) {
        issues.push({
          type: "broken_reference",
          nodeIds: [item.nodeId],
          description: broken,
        });
      }
    }
  }

  return { passed: issues.length === 0, issues, ...(advisories.length > 0 ? { advisories } : {}) };
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

const NEGATION_PAIRS: Array<[RegExp, RegExp]> = [
  [/\bpass(es|ed)?\b/i, /\bfail(s|ed|ure)?\b/i],
  [/\bsuccess(ful)?\b/i, /\bfail(ure|ed)?\b/i],
  [/\bno (errors?|issues?|bugs?)\b/i, /\b\d+ (errors?|issues?|bugs?)\b/i],
  [/\bcompatible\b/i, /\bincompatible\b/i],
  [/\bsecure\b/i, /\bvulner(able|ability)\b/i],
];

function findContradiction(a: string, b: string): string | null {
  for (const [posA, negA] of NEGATION_PAIRS) {
    if (posA.test(a) && negA.test(b)) {
      return `Potential contradiction: one output says "${posA.source}" while another says "${negA.source}".`;
    }
    if (posA.test(b) && negA.test(a)) {
      return `Potential contradiction: one output says "${posA.source}" while another says "${negA.source}".`;
    }
  }
  return null;
}

const FILE_REF_RE = /\b([\w/.-]+\.(ts|js|py|go|rs|java|json|yml|yaml|md|sh|css|html))\b/g;

function extractFileReferences(output: string): string[] {
  const refs = new Set<string>();
  for (const match of output.matchAll(FILE_REF_RE)) {
    refs.add(match[1]!);
  }
  return [...refs];
}

function isBrokenReference(
  ref: string,
  plan: DAGPlan,
  fromNodeId: string,
  outputMap: Map<string, string>
): string | null {
  // A reference is "broken" if this node says it created/wrote a file, but no
  // implement node's output mentions writing/creating that same file.
  const fromNode = plan.nodes.find(n => n.id === fromNodeId);
  if (!fromNode || fromNode.type !== "review") return null;

  // Check if any implement node mentions producing this file
  const implementNodes = plan.nodes.filter(n => n.type === "implement");
  for (const impl of implementNodes) {
    const implOutput = outputMap.get(impl.id) ?? "";
    if (implOutput.includes(ref)) return null; // file is accounted for
  }

  // Only flag if the review output mentions the file as something that should exist
  const reviewOutput = outputMap.get(fromNodeId) ?? "";
  const context = reviewOutput.slice(
    Math.max(0, reviewOutput.indexOf(ref) - 40),
    reviewOutput.indexOf(ref) + ref.length + 40,
  );
  const creationKeywords = /\b(creat|writ|add|implement|generat)\w*/i;
  if (creationKeywords.test(context) && implementNodes.length > 0) {
    return `Review node ${fromNodeId} references "${ref}" but no implement node produced it.`;
  }

  return null;
}

// ─── Utility: build NodeOutput list from the bridge output directory ──────────

export function buildOutputList(
  completedNodeIds: string[],
  readOutput: (nodeId: string) => string | null
): NodeOutput[] {
  const results: NodeOutput[] = [];
  for (const id of completedNodeIds) {
    const output = readOutput(id);
    if (output !== null) results.push({ nodeId: id, output });
  }
  return results;
}
