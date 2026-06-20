/**
 * Aegis Alignment Scorer — design §13.2.
 *
 * Scores how well a set of independently-produced `parallel-split` sub-agent
 * outputs fit together, as a heuristic 0-100 signal (P2 — zero LLM, fully
 * deterministic). These are pattern-matching heuristics over plain text, not a
 * real parser: false positives are acceptable, the score is a signal that
 * gates whether a split is worth learning from (§13.3), not a guarantee of
 * correctness.
 */

import type { SubAgentOutput } from "./merge-agent.js";

export interface AlignmentComponents {
  /** 0-25: imported names actually exist as an export in another output. */
  interfaceConsistency: number;
  /** 0-25: no two outputs export the same function/class/const/let/var name. */
  noDuplicateSymbols: number;
  /** 0-25: relative imports stay within a declared `// file:` scope. */
  importGraphValid: number;
  /** 0-25: exported identifiers share one casing convention. */
  namingConsistency: number;
}

export interface AlignmentResult {
  score: number; // 0-100
  components: AlignmentComponents;
  issues: string[];
}

const EXPORT_RE = /export\s+(?:function|class|const|let|var)\s+(\w+)/g;
const IMPORT_NAMED_RE = /import\s+\{([^}]*)\}\s+from\s+["']([^"']+)["']/g;
const IMPORT_PATH_RE = /import\s+(?:\{[^}]*\}|\*\s+as\s+\w+|\w+)\s+from\s+["']([^"']+)["']/g;
const FILE_HEADER_RE = /^\s*\/\/\s*file:\s*(\S+)/im;

function extractExportedNames(output: string): string[] {
  const names: string[] = [];
  let m: RegExpExecArray | null;
  const re = new RegExp(EXPORT_RE);
  while ((m = re.exec(output))) names.push(m[1]!);
  return names;
}

function extractNamedImports(output: string): string[] {
  const names: string[] = [];
  let m: RegExpExecArray | null;
  const re = new RegExp(IMPORT_NAMED_RE);
  while ((m = re.exec(output))) {
    for (const part of m[1]!.split(",")) {
      const name = part.trim().split(/\s+as\s+/)[0]!.trim();
      if (name) names.push(name);
    }
  }
  return names;
}

function extractImportPaths(output: string): string[] {
  const paths: string[] = [];
  let m: RegExpExecArray | null;
  const re = new RegExp(IMPORT_PATH_RE);
  while ((m = re.exec(output))) paths.push(m[1]!);
  return paths;
}

function extractFileHeader(output: string): string | null {
  const m = output.match(FILE_HEADER_RE);
  return m ? m[1]! : null;
}

type Casing = "camelCase" | "snake_case" | "PascalCase" | "other";

function classifyCase(name: string): Casing {
  if (/^[A-Z][a-zA-Z0-9]*$/.test(name) && /[a-z]/.test(name)) return "PascalCase";
  if (/[A-Z]/.test(name) && /^[a-z]/.test(name)) return "camelCase";
  if (name.includes("_") && /^[a-z][a-z0-9_]*$/.test(name)) return "snake_case";
  return "other"; // single-word lowercase, ambiguous between styles — ignored
}

function scoreInterfaceConsistency(outputs: SubAgentOutput[], allExports: Set<string>, issues: string[]): number {
  let imported = 0;
  let resolved = 0;
  for (const o of outputs) {
    for (const name of extractNamedImports(o.output)) {
      imported++;
      if (allExports.has(name)) {
        resolved++;
      } else {
        issues.push(`${o.subId}: imports "${name}" which is not exported by any sub-agent output`);
      }
    }
  }
  if (imported === 0) return 25;
  return Math.round((resolved / imported) * 25);
}

function scoreNoDuplicateSymbols(outputs: SubAgentOutput[], issues: string[]): number {
  const seenIn = new Map<string, string>();
  let duplicates = 0;
  for (const o of outputs) {
    for (const name of extractExportedNames(o.output)) {
      const owner = seenIn.get(name);
      if (owner && owner !== o.subId) {
        duplicates++;
        issues.push(`"${name}" is exported by both ${owner} and ${o.subId}`);
      } else if (!owner) {
        seenIn.set(name, o.subId);
      }
    }
  }
  return Math.max(0, 25 - duplicates * 10);
}

function scoreImportGraphValid(outputs: SubAgentOutput[], issues: string[]): number {
  const declaredFiles = new Set<string>();
  for (const o of outputs) {
    const header = extractFileHeader(o.output);
    if (header) declaredFiles.add(header);
  }
  if (declaredFiles.size === 0) return 25; // no declared scope to check against — lenient default

  let violations = 0;
  for (const o of outputs) {
    for (const path of extractImportPaths(o.output)) {
      if (!path.startsWith(".")) continue; // external package — always in-scope
      if (!declaredFiles.has(path)) {
        violations++;
        issues.push(`${o.subId}: imports "${path}" which is outside any declared sub-agent scope`);
      }
    }
  }
  return Math.max(0, 25 - violations * 8);
}

function scoreNamingConsistency(outputs: SubAgentOutput[], issues: string[]): number {
  const conventions = new Set<Casing>();
  for (const o of outputs) {
    for (const name of extractExportedNames(o.output)) {
      const casing = classifyCase(name);
      if (casing !== "other") conventions.add(casing);
    }
  }
  if (conventions.size <= 1) return 25;
  issues.push(`mixed naming conventions across sub-agent outputs: ${[...conventions].join(", ")}`);
  return Math.max(0, 25 - (conventions.size - 1) * 10);
}

/**
 * Score how well a set of `parallel-split` sub-agent outputs align (§13.2).
 * Pure and deterministic — no LLM call (P2). Empty input has nothing to
 * misalign, so it scores a perfect 100 with no issues.
 */
export function scoreAlignment(outputs: SubAgentOutput[]): AlignmentResult {
  if (outputs.length === 0) {
    return {
      score: 100,
      components: { interfaceConsistency: 25, noDuplicateSymbols: 25, importGraphValid: 25, namingConsistency: 25 },
      issues: [],
    };
  }

  const issues: string[] = [];
  const allExports = new Set(outputs.flatMap(o => extractExportedNames(o.output)));

  const components: AlignmentComponents = {
    interfaceConsistency: scoreInterfaceConsistency(outputs, allExports, issues),
    noDuplicateSymbols: scoreNoDuplicateSymbols(outputs, issues),
    importGraphValid: scoreImportGraphValid(outputs, issues),
    namingConsistency: scoreNamingConsistency(outputs, issues),
  };

  const score = components.interfaceConsistency + components.noDuplicateSymbols
    + components.importGraphValid + components.namingConsistency;

  return { score, components, issues };
}
