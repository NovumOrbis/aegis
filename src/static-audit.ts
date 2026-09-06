/**
 * Aegis Static Audit — P0
 *
 * Zero-LLM-token structural checks on sub-agent outputs.
 * Fast (<2s), free, runs after every node completes.
 *
 * Three-layer plan (per wshobson pattern):
 *   P0 — Static (this file)        deterministic, free
 *   P1 — LLM Judge                 semantic, ~30s
 *   P2 — Monte Carlo               statistical, ~2min
 */

export type NodeType = "research" | "implement" | "review" | "test" | "deliver";

export interface StaticAuditResult {
  passed: boolean;
  checks_passed: string[];
  checks_failed: string[];
  reason?: string | undefined;
}

// ─── Check registry ────────────────────────────────────────────────────────

type Check = {
  id: string;
  description: string;
  failureDescription?: string;
  fn: (output: string, nodeType: NodeType) => boolean;
};

const UNIVERSAL_CHECKS: Check[] = [
  {
    id: "non_empty",
    description: "Output is not empty",
    failureDescription: "Output is empty",
    fn: (out) => out.trim().length > 0,
  },
  {
    id: "min_length",
    description: "Output length > 50 characters",
    failureDescription: "Output is shorter than the 50-character minimum",
    fn: (out) => out.trim().length > 50,
  },
  {
    id: "no_errors",
    description: 'No raw error strings ("Error:", "Traceback", "undefined", "null")',
    failureDescription: "Output contains a raw error string",
    fn: (out) => {
      const errorPatterns = [
        /^Error:/m,
        /^Traceback \(most recent call last\)/m,
        /\bundefined\b/,
        /^null$/m,
        /ENOENT/,
        /EACCES/,
      ];
      return !errorPatterns.some((p) => p.test(out));
    },
  },
];

const NODE_TYPE_CHECKS: Record<NodeType, Check[]> = {
  implement: [
    {
      id: "mentions_file",
      description: "Implementation output references at least one file path",
      failureDescription: "Implementation output does not reference a relevant file path",
      fn: (out) => /\.(ts|js|py|go|rs|java|cs|rb|php|md|json|yaml|yml)\b/.test(out),
    },
  ],
  test: [
    {
      id: "has_result",
      description: "Test output contains pass/fail indication",
      failureDescription: "Test output contains no pass/fail indication",
      fn: (out) => {
        return (
          /\bpass(ed|ing)?\b/i.test(out) ||
          /\bfail(ed|s|ure)?\b/i.test(out) ||
          /✓|✗/.test(out) ||
          /\bok\b/i.test(out) ||
          /\berror\b/i.test(out)
        );
      },
    },
  ],
  review: [
    {
      id: "has_findings",
      description: "Review output contains findings or explicit all-clear",
      failureDescription: "Review output contains no findings or explicit all-clear",
      fn: (out) => {
        const lower = out.toLowerCase();
        return (
          lower.includes("found") ||
          lower.includes("issue") ||
          lower.includes("concern") ||
          lower.includes("recommend") ||
          lower.includes("no issues") ||
          lower.includes("looks good") ||
          lower.includes("lgtm")
        );
      },
    },
  ],
  research: [],
  deliver: [
    {
      id: "has_summary",
      description: "Delivery output contains a summary or conclusion",
      failureDescription: "Delivery output contains no summary or conclusion",
      fn: (out) => {
        const lower = out.toLowerCase();
        return (
          lower.includes("summary") ||
          lower.includes("conclusion") ||
          lower.includes("result") ||
          lower.includes("complete") ||
          lower.includes("done")
        );
      },
    },
  ],
};

// ─── Main audit function ───────────────────────────────────────────────────

export function runStaticAudit(
  output: string,
  nodeType: NodeType
): StaticAuditResult {
  const checks = [...UNIVERSAL_CHECKS, ...(NODE_TYPE_CHECKS[nodeType] ?? [])];
  const passed: string[] = [];
  const failed: string[] = [];

  for (const check of checks) {
    if (check.fn(output, nodeType)) {
      passed.push(check.id);
    } else {
      failed.push(check.id);   // store id only — description lives in registry
    }
  }

  return {
    passed: failed.length === 0,
    checks_passed: passed,
    checks_failed: failed,
    reason: failed.length > 0
      ? failed.map(id => {
          const check = checks.find(c => c.id === id);
          return check?.failureDescription ?? `Check failed: ${check?.description ?? id}`;
        }).join("; ")
      : undefined,
  };
}

// ─── Quick smoke test (run with: npx ts-node src/static-audit.ts) ─────────

if (process.argv[1]?.endsWith("static-audit.ts")) {
  const tests: Array<{ output: string; type: NodeType; expect: boolean }> = [
    { output: "", type: "research", expect: false },
    { output: "short", type: "research", expect: false },
    { output: "Error: something went wrong", type: "research", expect: false },
    {
      output: "I researched the topic thoroughly and found several important considerations...",
      type: "research",
      expect: true,
    },
    {
      output: "Updated auth.ts to use JWT tokens. Changed 3 files.",
      type: "implement",
      expect: true,
    },
    {
      output: "All tests passing. 42 passed, 0 failed.",
      type: "test",
      expect: true,
    },
    {
      output: "Found 2 security issues in the codebase.",
      type: "review",
      expect: true,
    },
  ];

  console.log("Static Audit Smoke Tests\n" + "─".repeat(40));
  let allPass = true;
  for (const t of tests) {
    const result = runStaticAudit(t.output, t.type);
    const ok = result.passed === t.expect;
    if (!ok) allPass = false;
    console.log(
      `${ok ? "✓" : "✗"} [${t.type}] ${t.output.slice(0, 40)}... → ${result.passed ? "PASS" : "FAIL"}`
    );
    if (!ok) {
      console.log(`  Expected: ${t.expect}, Got: ${result.passed}`);
      console.log(`  Failed checks: ${result.checks_failed.join(", ")}`);
    }
  }
  console.log("\n" + (allPass ? "✓ All tests passed" : "✗ Some tests failed"));
  process.exit(allPass ? 0 : 1);
}
