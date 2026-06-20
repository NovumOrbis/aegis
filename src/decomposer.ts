/**
 * Aegis Task Decomposer — P1
 *
 * Calls Claude once to decompose a natural-language task into a DAG.
 * After that first call, all scheduling is deterministic (P2 principle).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname } from "path";
import type { NodeExecutionPlan } from "./node-execution-plan.js";

// ─── Types ─────────────────────────────────────────────────────────────────

export type NodeType = "research" | "implement" | "review" | "test" | "deliver";
export type RiskLevel = "L1" | "L2" | "L3" | "L4";

/**
 * Optional intra-node execution annotation (v3.2). A user or the decomposer LLM
 * may set just `strategy` (and optionally rounds / split / mergeStrategy); the
 * rule-based `buildNodeExecutionPlan` fills the rest deterministically (P2). It
 * is a Partial because a node hint is inherently partial — naming a strategy
 * must not force the author to specify tokenBudget, handoff, etc.
 */
export type NodeExecutionAnnotation = Partial<NodeExecutionPlan>;

export interface DAGNode {
  id: string;
  name: string;
  description: string;
  type: NodeType;
  depends_on: string[];
  risk_level: RiskLevel;
  estimated_tokens: number;
  /**
   * Preferred model hint set by the P4 strategy adapter from learned patterns.
   * Optional and additive — absent on freshly decomposed plans.
   */
  preferredModel?: string;
  /**
   * Optional intra-node execution plan annotation (v3.2 multi-agent). Absent on
   * legacy plans, which therefore behave exactly as before (strategy "single").
   */
  executionPlan?: NodeExecutionAnnotation;
}

export interface DAGPlan {
  goal: string;
  risk_level: RiskLevel;
  nodes: DAGNode[];
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

export interface DecomposerOptions {
  model?: string;
  apiKey?: string;
  savePath?: string;
  /** Inject a custom fetcher for testing */
  fetcher?: typeof fetch;
}

// ─── System prompt ──────────────────────────────────────────────────────────

const DECOMPOSE_SYSTEM = `You are a task decomposition engine. Given a goal, output a JSON DAG plan.

Rules:
- Between 2 and 12 nodes
- Each node: id (n1, n2...), name (short), description (what it does), type (research|implement|review|test|deliver), depends_on (array of node IDs), risk_level (L1-L4), estimated_tokens (integer)
- No cycles in depends_on
- All depends_on references must be valid node IDs in this plan
- Prefer parallel nodes where possible (depends_on: [])
- risk_level: L1=trivial/single-file, L2=low/<5 files reversible, L3=medium/multi-module, L4=high/deploy/secrets

Respond with ONLY valid JSON, no markdown fences, no explanation:
{"goal":"...","risk_level":"L2","nodes":[{"id":"n1","name":"...","description":"...","type":"research","depends_on":[],"risk_level":"L1","estimated_tokens":2000}]}`;

// ─── Validation ─────────────────────────────────────────────────────────────

const VALID_NODE_TYPES: ReadonlySet<string> = new Set<NodeType>(["research", "implement", "review", "test", "deliver"]);
const VALID_RISK_LEVELS: ReadonlySet<string> = new Set<RiskLevel>(["L1", "L2", "L3", "L4"]);
const VALID_STRATEGIES: ReadonlySet<string> = new Set(["single", "parallel-split", "sequential-pipeline", "debate"]);
const VALID_MERGE_STRATEGIES: ReadonlySet<string> = new Set(["concat", "synthesize", "vote"]);

/**
 * Validate an optional intra-node executionPlan annotation (v3.2). Returns the
 * list of errors (empty when valid or absent). Kept standalone so validateDAG
 * stays readable.
 */
function validateExecutionPlan(nodeId: string, plan: NodeExecutionAnnotation): string[] {
  const errors: string[] = [];
  if (plan.strategy !== undefined && !VALID_STRATEGIES.has(plan.strategy)) {
    errors.push(`Node ${nodeId} executionPlan.strategy is invalid: "${String(plan.strategy)}"`);
  }
  if (plan.mergeStrategy !== undefined && !VALID_MERGE_STRATEGIES.has(plan.mergeStrategy)) {
    errors.push(`Node ${nodeId} executionPlan.mergeStrategy is invalid: "${String(plan.mergeStrategy)}"`);
  }
  if (plan.rounds !== undefined && (!Number.isInteger(plan.rounds) || plan.rounds < 1)) {
    errors.push(`Node ${nodeId} executionPlan.rounds must be an integer >= 1, got ${String(plan.rounds)}`);
  }
  if (plan.maxConcurrency !== undefined && (!Number.isInteger(plan.maxConcurrency) || plan.maxConcurrency < 1)) {
    errors.push(`Node ${nodeId} executionPlan.maxConcurrency must be an integer >= 1, got ${String(plan.maxConcurrency)}`);
  }
  // parallel-split must declare the slices to fan out into.
  if (plan.strategy === "parallel-split" && (!Array.isArray(plan.subTasks) || plan.subTasks.length === 0)) {
    errors.push(`Node ${nodeId} executionPlan: parallel-split requires a non-empty subTasks array`);
  }
  return errors;
}

export function validateDAG(plan: DAGPlan): ValidationResult {
  const errors: string[] = [];

  if (!plan.goal || plan.goal.trim().length === 0) errors.push("Plan must have a non-empty goal");
  if (!Array.isArray(plan.nodes)) return { valid: false, errors: ["Plan must have a nodes array"] };
  if (plan.nodes.length < 2) errors.push("Plan must have at least 2 nodes");
  if (plan.nodes.length > 12) errors.push("Plan must have at most 12 nodes");

  if (plan.risk_level !== undefined && !VALID_RISK_LEVELS.has(plan.risk_level)) {
    errors.push(`Plan risk_level must be one of L1|L2|L3|L4, got: ${String(plan.risk_level)}`);
  }

  const nodeIds = new Set<string>();
  for (const node of plan.nodes) {
    if (!node.id) { errors.push("Every node must have an id"); continue; }
    if (nodeIds.has(node.id)) errors.push(`Duplicate node id: ${node.id}`);
    nodeIds.add(node.id);

    // Node IDs are joined into filesystem paths downstream (sub-agent output
    // files); reject anything that could escape the output directory (SEC-3).
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(node.id)) {
      errors.push(`Node id "${node.id}" contains invalid characters`);
    }

    // Enum validation: a malformed type would yield an undefined tool allowlist
    // in the sub-agent bridge, so reject it here (COR-1).
    if (!VALID_NODE_TYPES.has(node.type)) {
      errors.push(`Node ${node.id} has invalid type "${String(node.type)}" (expected research|implement|review|test|deliver)`);
    }
    if (!VALID_RISK_LEVELS.has(node.risk_level)) {
      errors.push(`Node ${node.id} has invalid risk_level "${String(node.risk_level)}" (expected L1|L2|L3|L4)`);
    }

    // v3.2: validate the optional intra-node execution annotation if present.
    if (node.executionPlan !== undefined) {
      errors.push(...validateExecutionPlan(node.id, node.executionPlan));
    }
  }

  for (const node of plan.nodes) {
    for (const dep of node.depends_on) {
      if (!nodeIds.has(dep)) errors.push(`Node ${node.id} depends_on unknown id: ${dep}`);
    }
  }

  if (nodeIds.size > 0 && hasCycle(plan.nodes)) errors.push("DAG contains a cycle");

  const roots = plan.nodes.filter(n => n.depends_on.length === 0);
  if (roots.length === 0) errors.push("DAG must have at least one root node (depends_on: [])");

  return { valid: errors.length === 0, errors };
}

function hasCycle(nodes: DAGNode[]): boolean {
  const adj = new Map<string, string[]>();
  for (const n of nodes) adj.set(n.id, n.depends_on);

  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color = new Map<string, number>();
  for (const n of nodes) color.set(n.id, WHITE);

  function dfs(id: string): boolean {
    color.set(id, GRAY);
    for (const dep of adj.get(id) ?? []) {
      const c = color.get(dep) ?? WHITE;
      if (c === GRAY) return true;
      if (c === WHITE && dfs(dep)) return true;
    }
    color.set(id, BLACK);
    return false;
  }

  for (const n of nodes) {
    if ((color.get(n.id) ?? WHITE) === WHITE && dfs(n.id)) return true;
  }
  return false;
}

// ─── YAML I/O ───────────────────────────────────────────────────────────────

export function savePlanToYaml(plan: DAGPlan, path: string): void {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

  const q = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const lines: string[] = [
    `goal: ${q(plan.goal)}`,
    `risk_level: ${plan.risk_level}`,
    "nodes:",
  ];
  for (const n of plan.nodes) {
    lines.push(`  - id: ${n.id}`);
    lines.push(`    name: ${q(n.name)}`);
    lines.push(`    description: ${q(n.description)}`);
    lines.push(`    type: ${n.type}`);
    lines.push(`    depends_on: [${n.depends_on.join(", ")}]`);
    lines.push(`    risk_level: ${n.risk_level}`);
    lines.push(`    estimated_tokens: ${n.estimated_tokens}`);
    // v3.2: round-trip the optional intra-node execution annotation.
    if (n.executionPlan?.strategy !== undefined) lines.push(`    strategy: ${n.executionPlan.strategy}`);
    if (n.executionPlan?.rounds !== undefined) lines.push(`    rounds: ${n.executionPlan.rounds}`);
    if (n.executionPlan?.mergeStrategy !== undefined) lines.push(`    merge_strategy: ${n.executionPlan.mergeStrategy}`);
  }
  writeFileSync(path, lines.join("\n") + "\n", "utf8");
}

export function loadPlanFromYaml(path: string): DAGPlan {
  if (!existsSync(path)) throw new Error(`Plan file not found: ${path}`);
  const content = readFileSync(path, "utf8");
  // JSON is a subset of YAML, and callers routinely hand us a `.yml` file that
  // actually holds JSON. Try the strict, lossless JSON path first; fall back to
  // the line parser for genuine YAML.
  const trimmed = content.trim();
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed) as Partial<DAGPlan>;
      if (obj && typeof obj === "object" && Array.isArray(obj.nodes)) {
        return {
          goal: obj.goal ?? "",
          risk_level: (obj.risk_level ?? "L2") as RiskLevel,
          nodes: obj.nodes.map((n) => finishNode(n as Partial<DAGNode>)),
        };
      }
    } catch {
      // Not valid JSON after all — fall through to the YAML line parser.
    }
  }
  return parseYaml(content);
}

function parseYaml(content: string): DAGPlan {
  const lines = content.split("\n");
  let goal = "";
  let planRisk: RiskLevel = "L2";
  const nodes: DAGNode[] = [];
  let cur: Partial<DAGNode> | null = null;

  const unquote = (s: string) => s.trim().replace(/^"(.*)"$/, "$1").replace(/\\"/g, '"');

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;

    if (!raw.startsWith(" ") && !raw.startsWith("\t")) {
      if (line.startsWith("goal:")) {
        goal = unquote(line.slice("goal:".length));
      } else if (line.startsWith("risk_level:")) {
        planRisk = line.slice("risk_level:".length).trim() as RiskLevel;
      }
      continue;
    }

    if (line.startsWith("- id:")) {
      if (cur?.id) nodes.push(finishNode(cur));
      cur = { id: line.slice("- id:".length).trim(), depends_on: [] };
    } else if (cur) {
      if (line.startsWith("name:")) cur.name = unquote(line.slice("name:".length));
      else if (line.startsWith("description:")) cur.description = unquote(line.slice("description:".length));
      else if (line.startsWith("type:")) cur.type = line.slice("type:".length).trim() as NodeType;
      else if (line.startsWith("depends_on:")) {
        const raw2 = line.slice("depends_on:".length).trim();
        cur.depends_on = raw2 === "[]"
          ? []
          : raw2.replace(/^\[/, "").replace(/\]$/, "").split(",").map(s => s.trim()).filter(Boolean);
      } else if (line.startsWith("risk_level:")) {
        cur.risk_level = line.slice("risk_level:".length).trim() as RiskLevel;
      } else if (line.startsWith("estimated_tokens:")) {
        cur.estimated_tokens = parseInt(line.slice("estimated_tokens:".length).trim(), 10);
      } else if (line.startsWith("strategy:")) {
        // v3.2 intra-node execution annotation (additive, optional).
        const v = line.slice("strategy:".length).trim();
        cur.executionPlan = { ...(cur.executionPlan ?? {}), strategy: v as NodeExecutionPlan["strategy"] };
      } else if (line.startsWith("rounds:")) {
        const v = parseInt(line.slice("rounds:".length).trim(), 10);
        cur.executionPlan = { ...(cur.executionPlan ?? {}), rounds: v };
      } else if (line.startsWith("merge_strategy:")) {
        const v = line.slice("merge_strategy:".length).trim();
        cur.executionPlan = { ...(cur.executionPlan ?? {}), mergeStrategy: v as NodeExecutionPlan["mergeStrategy"] };
      }
    }
  }
  if (cur?.id) nodes.push(finishNode(cur));
  return { goal, risk_level: planRisk, nodes };
}

function finishNode(p: Partial<DAGNode>): DAGNode {
  return {
    id: p.id ?? "",
    name: p.name ?? "",
    description: p.description ?? "",
    type: p.type ?? "research",
    depends_on: p.depends_on ?? [],
    risk_level: p.risk_level ?? "L1",
    estimated_tokens: p.estimated_tokens ?? 1000,
    // Preserve an optional v3.2 execution annotation when present (omit the key
    // entirely otherwise — exactOptionalPropertyTypes).
    ...(p.executionPlan !== undefined ? { executionPlan: p.executionPlan } : {}),
    ...(p.preferredModel !== undefined ? { preferredModel: p.preferredModel } : {}),
  };
}

// ─── LLM decomposition ──────────────────────────────────────────────────────

export async function decomposeTask(
  goal: string,
  options: DecomposerOptions = {}
): Promise<DAGPlan> {
  const apiKey = options.apiKey ?? process.env["ANTHROPIC_API_KEY"];
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY not set");

  const model = options.model ?? "claude-sonnet-4-6";
  const doFetch = options.fetcher ?? fetch;

  const response = await doFetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model,
      max_tokens: 2048,
      system: DECOMPOSE_SYSTEM,
      messages: [{ role: "user", content: `Decompose this task into a DAG: ${goal}` }],
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Anthropic API ${response.status}: ${body}`);
  }

  const data = await response.json() as {
    content: Array<{ type: string; text: string }>;
  };
  const text = data.content.find(c => c.type === "text")?.text ?? "";

  let plan: DAGPlan;
  try {
    plan = JSON.parse(text) as DAGPlan;
  } catch {
    throw new Error(`Failed to parse DAG JSON from model response: ${text.slice(0, 300)}`);
  }

  const v = validateDAG(plan);
  if (!v.valid) throw new Error(`Invalid DAG returned by model: ${v.errors.join("; ")}`);

  if (options.savePath) savePlanToYaml(plan, options.savePath);

  return plan;
}
