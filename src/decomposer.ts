/**
 * Aegis Task Decomposer — P1
 *
 * Calls Claude once to decompose a natural-language task into a DAG.
 * After that first call, all scheduling is deterministic (P2 principle).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname } from "path";
import type { NodeExecutionPlan, SubTaskSpec, SubAgentRole } from "./node-execution-plan.js";
import { getHarnessProfile } from "./harness-registry.js";
import { resolveAnthropicKey, resolveAnthropicBaseUrl } from "./env-config.js";
import { isCapabilityEnabled } from "./capability-profile.js";
import { isPlannerCapability, type PlannerCapability } from "./node-capability-authority.js";
import { ARTIFACT_PLAN_VERSION, artifactScopeErrors, classifyPlanVersion } from "./artifact-scope.js";
import {
  PLAN_AGENT_API_OUTPUT_CONFIG,
  PLAN_AGENT_ROLE_CONTRACT,
  PLAN_AGENT_SYSTEM,
  PLAN_MODEL_TIERS,
  PLAN_NODE_TYPES,
  PLAN_RISK_LEVELS,
  validatePlanAgentStructure,
} from "./planner-contract.js";

export {
  PLAN_AGENT_API_OUTPUT_CONFIG,
  PLAN_AGENT_JSON_SCHEMA,
  PLAN_AGENT_ROLE_CONTRACT,
  PLAN_AGENT_CONTRACT_ID,
  PLAN_AGENT_SYSTEM_PROMPT_ID,
  PLAN_AGENT_SYSTEM,
} from "./planner-contract.js";

// ─── Types ─────────────────────────────────────────────────────────────────

export type NodeType = typeof PLAN_NODE_TYPES[number];
export type RiskLevel = typeof PLAN_RISK_LEVELS[number];

/**
 * Numeric severity for each risk level, so callers compare risk by magnitude
 * instead of lexical string comparison (fix L1 — `"L1" >= "L3"` only happens
 * to work because the levels are single digits; it breaks the moment a level
 * like "L10" exists).
 */
export const RISK_SEVERITY: Record<RiskLevel, number> = { L1: 1, L2: 2, L3: 3, L4: 4 };

/**
 * Optional intra-node execution annotation (v3.2). A user or the decomposer LLM
 * may set just `strategy` (and optionally rounds / split / mergeStrategy). It
 * is a Partial because a node hint is inherently partial. The planner contract
 * rejects the annotation before approval and execute-node refuses any non-single
 * strategy, so it is read only to validate or refuse historical/hand-written
 * plans; nothing executes it.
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
  /** v2 planner requirements: effects needed by this node, never grants. */
  required_capabilities?: readonly PlannerCapability[];
  /**
   * Internal model hint set by the P4 strategy adapter from learned patterns.
   * It is deliberately not part of the Plan Agent wire contract.
   */
  preferredModel?: string;
  /**
   * v4.2 intelligent selection (design §D.1). Optional Plan Agent advisory
   * suggestions: a model tier, a harness id, and the one-line reasoning that
   * justified them. Resolved (and possibly raised/overridden) downstream by
   * PolicyGate (§D.4); none of these fields grants execution authority.
   */
  model_hint?: string;
  harness_hint?: string;
  model_rationale?: string;
  /**
   * PA-8 (planVersion 3): the exact repository-relative files this implement
   * node declares. Required and canonical for every v3 implement node; absent
   * on every other node and on every historical (v2/absent-version) plan.
   * Independent review of the node is bound to these files' bytes as captured
   * at node completion — and to nothing else.
   */
  artifacts?: readonly string[];
  /**
   * Optional user/editor/runtime execution annotation (v3.2 multi-agent).
   * It is not accepted from the structured Plan Agent wire contract.
   */
  executionPlan?: NodeExecutionAnnotation;
}

export interface DAGPlan {
  /**
   * Explicit planner-format discriminator (PA-8). 3 = artifact-bound implement
   * nodes; 2 or absent = historical response-only semantics; any other value
   * fails closed. Distinct from GraphMetadata.version (an edit counter).
   */
  planVersion?: number;
  goal: string;
  risk_level: RiskLevel;
  nodes: DAGNode[];
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

/**
 * Thrown by `loadPlanFromYaml` (fix M3) when a parsed node is structurally
 * broken in a way that would otherwise crash deep downstream (e.g. an unknown
 * `type` yielding `undefined` from `TOOL_ALLOWLIST[type]` in the sub-agent
 * bridge) instead of failing loudly at the parse boundary.
 */
export class ParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ParseError";
  }
}

export interface DecomposerOptions {
  /**
   * Legacy/test/library compatibility options. Integrated Alpha Plan calls
   * enter through orchestration-runtime's governed adapter boundary instead of
   * using this transport configuration.
   */
  model?: string;
  apiKey?: string;
  savePath?: string;
  /**
   * Override the Anthropic API base URL (default `https://api.anthropic.com`,
   * or `AEGIS_ANTHROPIC_BASE_URL` if set). Primarily for tests that stand in a
   * loopback HTTP server instead of hitting the real API.
   */
  baseUrl?: string;
  /** Inject a custom fetcher for legacy/library tests only. */
  fetcher?: typeof fetch;
}

// ─── System prompt ──────────────────────────────────────────────────────────

// ─── Validation ─────────────────────────────────────────────────────────────

const KNOWN_MODEL_HINTS: ReadonlySet<string> = new Set(PLAN_MODEL_TIERS);

/** A model_hint is canonical only when it names one of Aegis's supported tiers. */
export function isKnownModelHint(model: string): boolean {
  return KNOWN_MODEL_HINTS.has(model);
}

/** A harness_hint is "known" when it is a registered harness id; unknown warns but doesn't fail. */
export function isKnownHarnessHint(harness: string): boolean {
  return getHarnessProfile(harness) !== null;
}

const VALID_NODE_TYPES: ReadonlySet<string> = new Set<NodeType>(PLAN_NODE_TYPES);
const VALID_RISK_LEVELS: ReadonlySet<string> = new Set<RiskLevel>(PLAN_RISK_LEVELS);
const VALID_STRATEGIES: ReadonlySet<string> = new Set(["single", "parallel-split", "sequential-pipeline", "debate", "moa"]);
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
  if (plan.strategy === "moa" && !isCapabilityEnabled("moa")) {
    errors.push(`Node ${nodeId} executionPlan.strategy "moa" is disabled in this build`);
    return errors;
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

/** Emit a non-fatal validation warning (§D.1 — unknown hints warn, don't fail). */
function warnHint(reason: string): void {
  process.stderr.write(`[aegis] decompose: ${reason} — keeping it, but it may not resolve as expected\n`);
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
  const versionClass = classifyPlanVersion(plan.planVersion);
  if (versionClass === "unknown") {
    errors.push(`Plan planVersion ${JSON.stringify(plan.planVersion)} is not supported (expected 3, 2, or absent)`);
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

    // v2: requirements are structured data, not prose to be inferred from the
    // description.  Presence remains optional for legacy in-memory library
    // plans; governed planner output and approval paths enforce presence in
    // validatePlanCapabilityFeasibility().
    if (node.required_capabilities !== undefined) {
      if (!Array.isArray(node.required_capabilities)) {
        errors.push(`Node ${node.id} required_capabilities must be an array`);
      } else {
        const seen = new Set<string>();
        for (const capability of node.required_capabilities) {
          if (!isPlannerCapability(capability)) {
            errors.push(`Node ${node.id} has unsupported required capability "${String(capability)}"`);
          } else if (seen.has(capability)) {
            errors.push(`Node ${node.id} has duplicate required capability "${capability}"`);
          }
          seen.add(String(capability));
        }
      }
    }

    // PA-8: artifact scope is required and canonical on v3 implement nodes and
    // forbidden everywhere else. Nothing is normalized; a malformed v3 plan
    // never falls back to v2 semantics.
    if (versionClass === "v3" && node.type === "implement") {
      for (const error of artifactScopeErrors(node.artifacts)) {
        errors.push(`Node ${node.id} ${error}`);
      }
    } else if (node.artifacts !== undefined) {
      errors.push(versionClass === "v3"
        ? `Node ${node.id} artifacts are only declared by implement nodes`
        : `Node ${node.id} artifacts require planVersion ${ARTIFACT_PLAN_VERSION}`);
    }

    // v3.2: validate the optional intra-node execution annotation if present.
    if (node.executionPlan !== undefined) {
      errors.push(...validateExecutionPlan(node.id, node.executionPlan));
    }

    // Planner model hints have a closed vocabulary so provider-specific IDs
    // cannot drift into later assignment or selection as fallback values.
    if (node.model_hint !== undefined && !isKnownModelHint(node.model_hint)) {
      errors.push(`Node ${node.id} model_hint "${node.model_hint}" must be one of ${PLAN_MODEL_TIERS.join("|")}`);
    }
    if (node.harness_hint !== undefined && !isKnownHarnessHint(node.harness_hint)) {
      warnHint(`Node ${node.id} harness_hint "${node.harness_hint}" is not a known harness`);
    }
    for (const st of node.executionPlan?.subTasks ?? []) {
      if (st.model_hint !== undefined && !isKnownModelHint(st.model_hint)) {
        warnHint(`Node ${node.id} sub-task ${st.subId} model_hint "${st.model_hint}" is not a known tier`);
      }
      if (st.harness_hint !== undefined && !isKnownHarnessHint(st.harness_hint)) {
        warnHint(`Node ${node.id} sub-task ${st.subId} harness_hint "${st.harness_hint}" is not a known harness`);
      }
    }
  }

  for (const node of plan.nodes) {
    for (const dep of node.depends_on) {
      if (!nodeIds.has(dep)) errors.push(`Node ${node.id} depends_on unknown id: ${dep}`);
    }
  }

  const cyclic = nodeIds.size > 0 && hasCycle(plan.nodes);
  if (cyclic) errors.push("DAG contains a cycle");
  if (!cyclic) errors.push(...parallelArtifactConflicts(plan.nodes));

  const roots = plan.nodes.filter(n => n.depends_on.length === 0);
  if (roots.length === 0) errors.push("DAG must have at least one root node (depends_on: [])");

  return { valid: errors.length === 0, errors };
}

/**
 * Two implement nodes with no dependency order between them may run in the
 * same wave, in the same directory. If both declare the same file, the later
 * write replaces the earlier one and both captured subjects hold the last
 * writer's bytes. Such a plan is refused. Nodes ordered by `depends_on`,
 * directly or through other nodes, may declare the same file. Paths are
 * compared as declared (canonical, validated above); undeclared writes are not
 * covered. Requires an acyclic graph.
 */
function parallelArtifactConflicts(nodes: DAGNode[]): string[] {
  const declaring = nodes.filter(n => n.type === "implement" && Array.isArray(n.artifacts) && typeof n.id === "string" && n.id.length > 0);
  if (declaring.length < 2) return [];
  const byId = new Map(nodes.map(n => [n.id, n] as const));
  const ancestorCache = new Map<string, Set<string>>();
  const ancestors = (id: string): Set<string> => {
    const known = ancestorCache.get(id);
    if (known !== undefined) return known;
    const found = new Set<string>();
    ancestorCache.set(id, found);
    for (const dep of byId.get(id)?.depends_on ?? []) {
      if (!byId.has(dep)) continue;
      found.add(dep);
      for (const upstream of ancestors(dep)) found.add(upstream);
    }
    return found;
  };
  const errors: string[] = [];
  for (let i = 0; i < declaring.length; i++) {
    for (let j = i + 1; j < declaring.length; j++) {
      const a = declaring[i]!;
      const b = declaring[j]!;
      if (a.id === b.id || ancestors(a.id).has(b.id) || ancestors(b.id).has(a.id)) continue;
      const declaredByA = new Set(a.artifacts!.filter((path): path is string => typeof path === "string"));
      for (const path of new Set(b.artifacts!)) {
        if (typeof path === "string" && declaredByA.has(path)) {
          errors.push(`Nodes ${a.id} and ${b.id} both declare artifact "${path}" and neither depends on the other; tasks that may run in parallel must not declare the same file`);
        }
      }
    }
  }
  return errors;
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

  // JSON string literals are valid YAML double-quoted scalars and correctly
  // escape newlines/tabs/control chars/unicode (fix H-1) — the old hand-rolled
  // escaper only handled `\` and `"`, so e.g. an embedded newline split the
  // value across lines and corrupted the file on reload.
  const q = (s: string) => JSON.stringify(s);
  const lines: string[] = [
    ...(plan.planVersion !== undefined ? [`planVersion: ${JSON.stringify(plan.planVersion)}`] : []),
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
    if (n.required_capabilities !== undefined) {
      lines.push(`    required_capabilities: [${n.required_capabilities.join(", ")}]`);
    }
    // v4.2: round-trip the optional intelligent-selection hints (design §D.1).
    if (n.model_hint !== undefined) lines.push(`    model_hint: ${n.model_hint}`);
    if (n.harness_hint !== undefined) lines.push(`    harness_hint: ${n.harness_hint}`);
    if (n.model_rationale !== undefined) lines.push(`    model_rationale: ${q(n.model_rationale)}`);
    // PA-8: declared artifacts as a JSON array (lossless for any path text).
    if (n.artifacts !== undefined) lines.push(`    artifacts: ${JSON.stringify(n.artifacts)}`);
    // v3.2: round-trip the optional intra-node execution annotation.
    if (n.executionPlan?.strategy !== undefined) lines.push(`    strategy: ${n.executionPlan.strategy}`);
    if (n.executionPlan?.rounds !== undefined) lines.push(`    rounds: ${n.executionPlan.rounds}`);
    if (n.executionPlan?.mergeStrategy !== undefined) lines.push(`    merge_strategy: ${n.executionPlan.mergeStrategy}`);
    if (n.executionPlan?.maxConcurrency !== undefined) lines.push(`    max_concurrency: ${n.executionPlan.maxConcurrency}`);
    // v4.2: round-trip the sub-task partition, including per-sub-task hints (§D.1).
    if (n.executionPlan?.subTasks && n.executionPlan.subTasks.length > 0) {
      lines.push(`    sub_tasks:`);
      for (const st of n.executionPlan.subTasks) {
        lines.push(`      - sub_id: ${st.subId}`);
        lines.push(`        scope: [${st.scope.join(", ")}]`);
        lines.push(`        role: ${st.role}`);
        lines.push(`        description: ${q(st.description)}`);
        if (st.model_hint !== undefined) lines.push(`        model_hint: ${st.model_hint}`);
        if (st.harness_hint !== undefined) lines.push(`        harness_hint: ${st.harness_hint}`);
      }
    }
  }
  writeFileSync(path, lines.join("\n") + "\n", "utf8");
}

export function loadPlanFromYaml(path: string): DAGPlan {
  if (!existsSync(path)) throw new Error(`Plan file not found: ${path}`);
  const content = readFileSync(path, "utf8");
  try {
    // JSON is a subset of YAML, and callers routinely hand us a `.yml` file
    // that actually holds JSON. Try the strict, lossless JSON path first;
    // fall back to the line parser for genuine YAML.
    const trimmed = content.trim();
    if (trimmed.startsWith("{")) {
      try {
        const obj = JSON.parse(trimmed) as Partial<DAGPlan>;
        if (obj && typeof obj === "object" && Array.isArray(obj.nodes)) {
          return {
            ...(obj.planVersion !== undefined ? { planVersion: obj.planVersion } : {}),
            goal: obj.goal ?? "",
            risk_level: (obj.risk_level ?? "L2") as RiskLevel,
            nodes: obj.nodes.map((n) => finishNode(n as Partial<DAGNode>)),
          };
        }
      } catch (err) {
        if (err instanceof ParseError) throw err;
        // Not valid JSON after all — fall through to the YAML line parser.
      }
    }
    return parseYaml(content);
  } catch (err) {
    if (err instanceof ParseError) {
      throw new ParseError(`Failed to parse plan file ${path}: ${err.message}`);
    }
    throw err;
  }
}

function parseYaml(content: string): DAGPlan {
  const lines = content.split("\n");
  let goal = "";
  let planVersion: number | undefined;
  let planRisk: RiskLevel = "L2";
  const nodes: DAGNode[] = [];
  let cur: Partial<DAGNode> | null = null;
  // v4.2: context for the nested sub_tasks block.
  let inSubTasks = false;
  let curSub: SubTaskSpec | null = null;

  // Strip a single layer of matching surrounding quotes (single or double),
  // unescaping any escaped quotes/backslashes inside. Unquoted values pass
  // through unchanged. Applied to every scalar field so a value like
  // model_hint: "sonnet" yields sonnet, not "sonnet" (which then fails
  // PolicyGate's tier match).
  const unquote = (s: string): string => {
    const t = s.trim();
    if (t.length >= 2 && t[0] === '"' && t[t.length - 1] === '"') {
      // Values are now written via JSON.stringify (fix H-1) — JSON.parse is
      // the exact, correct inverse (handles \n, \t, control chars, \uXXXX),
      // unlike the old narrow \" / \\ unescaping.
      try {
        return JSON.parse(t) as string;
      } catch {
        return t.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
      }
    }
    if (t.length >= 2 && t[0] === "'" && t[t.length - 1] === "'") {
      return t.slice(1, -1).replace(/''/g, "'");
    }
    return t;
  };
  const parseList = (s: string): string[] => {
    const t = s.trim();
    return t === "[]" || t === ""
      ? []
      : t.replace(/^\[/, "").replace(/\]$/, "").split(",").map(x => unquote(x.trim())).filter(Boolean);
  };
  const ensurePlan = (): NodeExecutionAnnotation => (cur!.executionPlan = cur!.executionPlan ?? {});

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;

    // Top-level keys (goal / risk_level / nodes:).
    if (indent === 0) {
      inSubTasks = false; curSub = null;
      if (line.startsWith("planVersion:")) {
        // Parsed exactly: anything but a JSON number is kept as an unsupported
        // (fail-closed) discriminator rather than coerced.
        const raw = line.slice("planVersion:".length).trim();
        const parsedVersion: unknown = (() => { try { return JSON.parse(raw); } catch { return raw; } })();
        planVersion = parsedVersion as number;
      }
      else if (line.startsWith("goal:")) goal = unquote(line.slice("goal:".length));
      else if (line.startsWith("risk_level:")) planRisk = unquote(line.slice("risk_level:".length)) as RiskLevel;
      continue;
    }

    // New node.
    if (line.startsWith("- id:")) {
      if (cur?.id) nodes.push(finishNode(cur));
      cur = { id: line.slice("- id:".length).trim(), depends_on: [] };
      inSubTasks = false; curSub = null;
      continue;
    }
    if (!cur) continue;

    // New sub-task inside a sub_tasks block.
    if (inSubTasks && line.startsWith("- sub_id:")) {
      curSub = { subId: line.slice("- sub_id:".length).trim(), scope: [], role: "worker", description: "" };
      const plan = ensurePlan();
      plan.subTasks = [...(plan.subTasks ?? []), curSub];
      continue;
    }

    // A field deeper than the node level, inside the current sub-task.
    if (inSubTasks && curSub && indent >= 6) {
      if (line.startsWith("scope:")) curSub.scope = parseList(line.slice("scope:".length));
      else if (line.startsWith("role:")) curSub.role = unquote(line.slice("role:".length)) as SubAgentRole;
      else if (line.startsWith("description:")) curSub.description = unquote(line.slice("description:".length));
      else if (line.startsWith("model_hint:")) curSub.model_hint = unquote(line.slice("model_hint:".length));
      else if (line.startsWith("harness_hint:")) curSub.harness_hint = unquote(line.slice("harness_hint:".length));
      continue;
    }

    // Node-level field (indent ~4) — leaving any sub_tasks block.
    inSubTasks = false; curSub = null;
    if (line.startsWith("name:")) cur.name = unquote(line.slice("name:".length));
    else if (line.startsWith("description:")) cur.description = unquote(line.slice("description:".length));
    else if (line.startsWith("type:")) cur.type = unquote(line.slice("type:".length)) as NodeType;
    else if (line.startsWith("depends_on:")) cur.depends_on = parseList(line.slice("depends_on:".length));
    else if (line.startsWith("risk_level:")) cur.risk_level = unquote(line.slice("risk_level:".length)) as RiskLevel;
    else if (line.startsWith("estimated_tokens:")) cur.estimated_tokens = parseInt(unquote(line.slice("estimated_tokens:".length)), 10);
    else if (line.startsWith("required_capabilities:")) {
      cur.required_capabilities = parseList(line.slice("required_capabilities:".length)) as PlannerCapability[];
    }
    else if (line.startsWith("model_hint:")) cur.model_hint = unquote(line.slice("model_hint:".length));
    else if (line.startsWith("harness_hint:")) cur.harness_hint = unquote(line.slice("harness_hint:".length));
    else if (line.startsWith("model_rationale:")) cur.model_rationale = unquote(line.slice("model_rationale:".length));
    else if (line.startsWith("artifacts:")) {
      const raw = line.slice("artifacts:".length).trim();
      try {
        cur.artifacts = JSON.parse(raw) as string[];
      } catch {
        throw new ParseError(`node "${cur.id ?? "(unknown id)"}" artifacts must be a JSON array of strings`);
      }
    }
    else if (line.startsWith("strategy:")) {
      const v = unquote(line.slice("strategy:".length));
      ensurePlan().strategy = v as NonNullable<NodeExecutionAnnotation["strategy"]>;
    } else if (line.startsWith("rounds:")) {
      ensurePlan().rounds = parseInt(unquote(line.slice("rounds:".length)), 10);
    } else if (line.startsWith("merge_strategy:")) {
      const v = unquote(line.slice("merge_strategy:".length));
      ensurePlan().mergeStrategy = v as NonNullable<NodeExecutionAnnotation["mergeStrategy"]>;
    } else if (line.startsWith("max_concurrency:")) {
      ensurePlan().maxConcurrency = parseInt(unquote(line.slice("max_concurrency:".length)), 10);
    } else if (line.startsWith("sub_tasks:")) {
      inSubTasks = true;
      ensurePlan().subTasks = ensurePlan().subTasks ?? [];
    }
  }
  if (cur?.id) nodes.push(finishNode(cur));
  return { ...(planVersion !== undefined ? { planVersion } : {}), goal, risk_level: planRisk, nodes };
}

/**
 * Strict structural validation for a freshly-parsed node (fix M3). A
 * downstream unknown `type` would otherwise yield no authoritative profile
 * deep inside the sub-agent bridge — fail loudly here,
 * at the parse boundary, with an actionable message instead.
 */
function finishNode(p: Partial<DAGNode>): DAGNode {
  const id = p.id ?? "(unknown id)";
  if (!p.id) throw new ParseError(`node missing required field "id"`);
  if (!p.name) throw new ParseError(`node "${id}" missing required field "name"`);
  if (!p.description) throw new ParseError(`node "${id}" missing required field "description"`);
  if (!p.type) {
    throw new ParseError(`node "${id}" missing required field "type"`);
  }
  if (!VALID_NODE_TYPES.has(p.type)) {
    throw new ParseError(
      `node "${id}" has unknown type "${String(p.type)}" (expected one of: ${Array.from(VALID_NODE_TYPES).join(", ")})`
    );
  }
  if (!p.risk_level) {
    throw new ParseError(`node "${id}" missing required field "risk_level"`);
  }
  if (!VALID_RISK_LEVELS.has(p.risk_level)) {
    throw new ParseError(
      `node "${id}" has unknown risk_level "${String(p.risk_level)}" (expected one of: ${Array.from(VALID_RISK_LEVELS).join(", ")})`
    );
  }
  if (p.model_hint !== undefined && !isKnownModelHint(p.model_hint)) {
    throw new ParseError(
      `node "${id}" has unknown model_hint "${String(p.model_hint)}" (expected one of: ${PLAN_MODEL_TIERS.join(", ")})`
    );
  }
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    type: p.type,
    depends_on: p.depends_on ?? [],
    risk_level: p.risk_level,
    estimated_tokens: p.estimated_tokens ?? 1000,
    ...(p.required_capabilities !== undefined ? { required_capabilities: p.required_capabilities } : {}),
    // Preserve an optional v3.2 execution annotation when present (omit the key
    // entirely otherwise — exactOptionalPropertyTypes).
    ...(p.executionPlan !== undefined ? { executionPlan: p.executionPlan } : {}),
    ...(p.preferredModel !== undefined ? { preferredModel: p.preferredModel } : {}),
    // v4.2 intelligent-selection hints (additive, optional).
    ...(p.model_hint !== undefined ? { model_hint: p.model_hint } : {}),
    ...(p.harness_hint !== undefined ? { harness_hint: p.harness_hint } : {}),
    ...(p.model_rationale !== undefined ? { model_rationale: p.model_rationale } : {}),
    // PA-8 declared artifact scope (validated by validateDAG, never normalized).
    ...(p.artifacts !== undefined ? { artifacts: p.artifacts } : {}),
  };
}

// ─── LLM decomposition ──────────────────────────────────────────────────────

/**
 * Parse and validate one Plan Agent text result. The integrated Alpha runtime
 * supplies text from HarnessAdapterRegistry; this function owns only the
 * existing DAG output contract and never performs transport or selection.
 */
export function parsePlanAgentOutput(text: string): DAGPlan {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`Failed to parse DAG JSON from model response: ${text.slice(0, 300)}`);
  }

  const structure = validatePlanAgentStructure(parsed);
  if (!structure.valid) {
    throw new Error(`Invalid planner structure: ${structure.errors.join("; ")}`);
  }

  const plan = parsed as DAGPlan;
  // PA-8: governed Plan Agent output is planVersion 3. The structure schema
  // already requires it; this states the contract at the parse boundary so a
  // v2-shaped or version-less response can never be admitted as legacy.
  if (plan.planVersion !== ARTIFACT_PLAN_VERSION) {
    throw new Error(`Invalid planner structure: planVersion must be ${ARTIFACT_PLAN_VERSION}`);
  }
  const v = validateDAG(plan);
  if (!v.valid) throw new Error(`Invalid DAG returned by model: ${v.errors.join("; ")}`);
  return plan;
}

export async function decomposeTask(
  goal: string,
  options: DecomposerOptions = {}
): Promise<DAGPlan> {
  // LEGACY_TEST_LIBRARY_ONLY: integrated CLI, run, and Serve Plan callers use
  // invokeGovernedPlan() and never reach this direct provider transport.
  const apiKey = options.apiKey ?? resolveAnthropicKey();
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY not set");

  const model = options.model ?? "claude-sonnet-4-6";
  const doFetch = options.fetcher ?? fetch;
  const baseUrl = options.baseUrl ?? resolveAnthropicBaseUrl();

  const response = await doFetch(`${baseUrl}/v1/messages`, {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model,
      max_tokens: 2048,
      system: PLAN_AGENT_ROLE_CONTRACT.instructions,
      output_config: PLAN_AGENT_API_OUTPUT_CONFIG,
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

  const plan = parsePlanAgentOutput(text);

  if (options.savePath) savePlanToYaml(plan, options.savePath);

  return plan;
}
