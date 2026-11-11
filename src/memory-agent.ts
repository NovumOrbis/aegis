/**
 * Aegis Memory Agent — extraction + deterministic merge (v4.8, design:
 * private memory-system design document §2-7)
 *
 * The agent never writes memory directly: it emits *candidate* facts
 * (`extractMemoryFromExecution`), and a separate deterministic merge step
 * (`mergeProjectMemory` / `mergePersonalMemory`, P2 — no LLM) decides what's
 * actually stored — mirroring the Spec Agent's opus-proposes /
 * deterministic-advanceSpec-decides split (src/spec-agent.ts).
 *
 * Tech-stack detection and decision/AC-template extraction are pure
 * deterministic keyword scans (no LLM, P2). Convention extraction is the one
 * step that benefits from an LLM (parsing free-text "we use X" / "convention:"
 * phrasing out of node output previews) — it runs on sonnet ("mechanical
 * structuring," not deep reasoning) through an injectable `runner` so unit
 * tests stay pure, mirroring src/spec-agent.ts's `runner` seam.
 */

import { randomUUID } from "crypto";
import type { AuditLog } from "./audit-log.js";
import type { DAGPlan } from "./decomposer.js";
import type { ProjectContext } from "./project-context.js";
import { scoreExecution } from "./quality-scorer.js";
import { isLearningEligible } from "./verification-state.js";
import type { Convention, Decision, PersonalMemory, ProjectMemory, SuccessPattern } from "./memory-types.js";

// ─── Injectable LLM seam (mirrors spec-agent.ts's `runner`) ──────────────────

export interface MemoryRunnerInput {
  text: string;
}

/** Test seam: bypass the API and return raw model JSON for convention extraction. */
export type SpecRunner = (input: MemoryRunnerInput) => Promise<string>;

const QUALITY_GATE_SCORE = 75; // Gold threshold (quality-scorer.ts BADGE_THRESHOLDS.Gold)

// ─── Tech-stack detection (deterministic, no LLM) ────────────────────────────

const KNOWN_STACKS: { name: string; needles: string[] }[] = [
  { name: "TypeScript", needles: ["typescript", ".ts", "tsx"] },
  { name: "JavaScript", needles: ["javascript", ".js"] },
  { name: "React", needles: ["react"] },
  { name: "Vue", needles: ["vue.js", "vuejs", " vue "] },
  { name: "Express", needles: ["express"] },
  { name: "Next.js", needles: ["next.js", "nextjs"] },
  { name: "Python", needles: ["python", ".py "] },
  { name: "Django", needles: ["django"] },
  { name: "Flask", needles: ["flask"] },
  { name: "Node.js", needles: ["node.js", "nodejs"] },
  { name: "PostgreSQL", needles: ["postgres", "postgresql"] },
  { name: "MongoDB", needles: ["mongodb", "mongo"] },
  { name: "Redis", needles: ["redis"] },
  { name: "Docker", needles: ["docker"] },
  { name: "Kubernetes", needles: ["kubernetes", "k8s"] },
  { name: "GraphQL", needles: ["graphql"] },
  { name: "Vitest", needles: ["vitest"] },
  { name: "Jest", needles: ["jest"] },
  { name: "Go", needles: ["golang", " go "] },
  { name: "Rust", needles: ["rust", "cargo"] },
];

/** Scan node descriptions + the plan goal for known stacks (deterministic, P2). */
export function detectTechStack(plan: DAGPlan): string[] {
  const haystacks = [plan.goal, ...plan.nodes.map((n) => `${n.name} ${n.description}`)];
  const text = ` ${haystacks.join(" ").toLowerCase()} `;
  const found = new Set<string>();
  for (const stack of KNOWN_STACKS) {
    if (stack.needles.some((needle) => text.includes(needle))) found.add(stack.name);
  }
  return [...found];
}

// ─── Decision extraction (deterministic, no LLM) ─────────────────────────────

const DECISION_NEEDLES = ["chose", "chosen", "decided", "decision:", "instead of", "rather than", "over sessions", "over "];

function extractDecisionsFromText(
  texts: { text: string; executionId: string }[]
): Decision[] {
  const decisions: Decision[] = [];
  for (const { text, executionId } of texts) {
    const lower = text.toLowerCase();
    if (DECISION_NEEDLES.some((n) => lower.includes(n))) {
      decisions.push({
        id: `dec_${randomUUID()}`,
        description: redactSensitive(text),
        rationale: redactSensitive(text),
        madeAt: new Date().toISOString(),
        executionId,
        confidence: 0.5, // fix H-2: same starting confidence as a fresh Convention — sits exactly at the injection floor.
      });
    }
  }
  return decisions;
}

// ─── Privacy redaction (deterministic, design §7) ────────────────────────────

// Fix M-2: the original list only matched a narrow OpenAI-style "sk-" key
// (no hyphen support, so it missed "sk-ant-..." too) plus a few generic
// patterns. Extracted execution output routinely contains other common
// secret formats — cover them explicitly rather than relying on the
// catch-all generic key/secret/token assignment pattern alone.
const REDACTION_PATTERNS: { pattern: RegExp; replacement: string }[] = [
  { pattern: /sk-(ant-)?[a-zA-Z0-9_-]{8,}/g, replacement: "[REDACTED_KEY]" },
  { pattern: /AKIA[0-9A-Z]{16}/g, replacement: "[REDACTED_AWS_KEY]" },
  { pattern: /gh[pousr]_[A-Za-z0-9]{36,}/g, replacement: "[REDACTED_GITHUB_TOKEN]" },
  { pattern: /github_pat_[A-Za-z0-9_]{20,}/g, replacement: "[REDACTED_GITHUB_TOKEN]" },
  { pattern: /AIza[0-9A-Za-z\-_]{35}/g, replacement: "[REDACTED_GOOGLE_KEY]" },
  { pattern: /xox[baprs]-[A-Za-z0-9-]+/g, replacement: "[REDACTED_SLACK_TOKEN]" },
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, replacement: "[REDACTED_PRIVATE_KEY]" },
  { pattern: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, replacement: "[REDACTED_JWT]" },
  { pattern: /Bearer\s+[a-zA-Z0-9._-]+/gi, replacement: "Bearer [REDACTED_TOKEN]" },
  { pattern: /(password|passwd|pwd)\s*[:=]\s*\S+/gi, replacement: "$1: [REDACTED_PASSWORD]" },
  { pattern: /((?:api[_-]?key|secret|access[_-]?token|client[_-]?secret)\s*[:=]\s*)\S+/gi, replacement: "$1[REDACTED_SECRET]" },
  { pattern: /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, replacement: "[REDACTED_EMAIL]" },
  { pattern: /\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/g, replacement: "[REDACTED_PHONE]" },
];

export function redactSensitive(text: string): string {
  let out = text;
  for (const { pattern, replacement } of REDACTION_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

// ─── Convention extraction (LLM-assisted, sonnet, injectable) ───────────────

const CONVENTION_NEEDLES = ["we use", "convention:"];

/** Default model for convention extraction — "mechanical structuring," not deep reasoning. */
export const MEMORY_AGENT_MODEL = "claude-sonnet-4-6";

interface RawConventionOutput {
  conventions?: { category?: string; description?: string }[];
}

const VALID_CATEGORIES = new Set(["naming", "structure", "style", "testing", "tooling"]);

async function extractConventions(
  outputPreviews: string[],
  runner: SpecRunner | undefined
): Promise<Convention[]> {
  const relevant = outputPreviews.filter((t) => {
    const lower = t.toLowerCase();
    return CONVENTION_NEEDLES.some((n) => lower.includes(n));
  });
  if (relevant.length === 0 || !runner) return [];

  const now = new Date().toISOString();
  let raw: RawConventionOutput;
  try {
    const text = await runner({
      text: `Extract coding conventions from these execution notes. Respond with JSON {"conventions": [{"category": "naming"|"structure"|"style"|"testing"|"tooling", "description": "..."}]}.\n\n${relevant.join("\n")}`,
    });
    raw = JSON.parse(text) as RawConventionOutput;
  } catch {
    return [];
  }

  const conventions: Convention[] = [];
  for (const c of raw.conventions ?? []) {
    if (!c.description || !c.category || !VALID_CATEGORIES.has(c.category)) continue;
    conventions.push({
      id: `conv_${randomUUID()}`,
      category: c.category as Convention["category"],
      description: redactSensitive(c.description),
      confidence: 0.5,
      lastSeen: now,
      seenCount: 1,
    });
  }
  return conventions;
}

// ─── Extraction ───────────────────────────────────────────────────────────────

export interface MemoryExtractionResult {
  projectCandidates: Partial<ProjectMemory>;
  personalCandidates: Partial<PersonalMemory>;
}

/**
 * Extract candidate facts from a single completed execution. Read-only —
 * never writes to disk. Callers should only invoke this on Gold+ executions
 * (mirrors PatternStore.recordSuccess's learning gate, src/pattern-store.ts).
 */
export async function extractMemoryFromExecution(
  executionId: string,
  auditLog: AuditLog,
  plan: DAGPlan,
  projectCtx: ProjectContext,
  runner?: SpecRunner
): Promise<MemoryExtractionResult> {
  const events = auditLog.read(executionId);
  const quality = scoreExecution(executionId, auditLog);

  const techStack = detectTechStack(plan);

  const outputPreviews = events
    .filter((e) => e.event === "NODE_COMPLETED")
    .map((e) => (e as typeof e & { output_preview?: string }).output_preview)
    .filter((p): p is string => typeof p === "string" && p.length > 0);

  const conventions = await extractConventions(outputPreviews, runner);

  const decisionTexts: { text: string; executionId: string }[] = [
    ...plan.nodes.map((n) => ({ text: n.description, executionId })),
  ];
  const specConfirmed = events.find((e) => e.event === "SPEC_CONFIRMED") as
    | (typeof events)[number] & { spec?: { acceptanceCriteria?: unknown } }
    | undefined;
  const acceptanceCriteria = Array.isArray(specConfirmed?.spec?.acceptanceCriteria)
    ? (specConfirmed!.spec!.acceptanceCriteria as unknown[]).filter((x): x is string => typeof x === "string")
    : [];
  for (const ac of acceptanceCriteria) decisionTexts.push({ text: ac, executionId });

  const decisions = extractDecisionsFromText(decisionTexts);

  const successPatterns: SuccessPattern[] =
    quality.score >= QUALITY_GATE_SCORE && isLearningEligible(quality.verificationState)
      ? [{ patternId: `pat_${executionId}`, qualityScore: quality.score, usageCount: 1 }]
      : [];

  const acceptanceCriteriaTemplates = acceptanceCriteria.map(redactSensitive);

  const modelPreferences: Record<string, string> = {};
  for (const e of events) {
    if (e.event !== "NODE_STARTED") continue;
    const fields = e as typeof e & { node_type?: string; model?: string; model_source?: string };
    if (fields.model_source === "hint" && fields.node_type && fields.model) {
      modelPreferences[fields.node_type] = fields.model;
    }
  }

  return {
    projectCandidates: {
      techStack,
      conventions,
      pastDecisions: decisions,
      successPatterns,
      acceptanceCriteriaTemplates,
    },
    personalCandidates: Object.keys(modelPreferences).length > 0 ? { modelPreferences } : {},
  };
}

// ─── Deterministic merge (P2 — no LLM) ───────────────────────────────────────

const CONVENTION_REINFORCE = 0.15;
const CONVENTION_DECAY = 0.1;
const CONVENTION_PRUNE_THRESHOLD = 0.1;

export function mergeProjectMemory(existing: ProjectMemory, candidates: Partial<ProjectMemory>): ProjectMemory {
  const techStack = [...new Set([...existing.techStack, ...(candidates.techStack ?? [])])];

  const candidateConventions = candidates.conventions ?? [];
  const matchedExistingIds = new Set<string>();
  const mergedConventions: Convention[] = existing.conventions.map((conv) => {
    const match = candidateConventions.find(
      (c) => c.category === conv.category && c.description.trim().toLowerCase() === conv.description.trim().toLowerCase()
    );
    if (match) {
      matchedExistingIds.add(conv.id);
      return {
        ...conv,
        confidence: Math.min(1, conv.confidence + CONVENTION_REINFORCE),
        lastSeen: match.lastSeen,
        seenCount: conv.seenCount + 1,
      };
    }
    return { ...conv, confidence: Math.max(0, conv.confidence - CONVENTION_DECAY) };
  });

  const newConventions = candidateConventions.filter(
    (c) => !existing.conventions.some((e) => e.category === c.category && e.description.trim().toLowerCase() === c.description.trim().toLowerCase())
  );

  const conventions = [...mergedConventions, ...newConventions].filter(
    (c) => !(c.confidence < CONVENTION_PRUNE_THRESHOLD && c.seenCount < 2)
  );

  const pastDecisions = [...existing.pastDecisions, ...(candidates.pastDecisions ?? [])];

  const successPatterns = [...existing.successPatterns];
  for (const candidate of candidates.successPatterns ?? []) {
    const idx = successPatterns.findIndex((p) => p.patternId === candidate.patternId);
    if (idx >= 0) {
      successPatterns[idx] = {
        ...successPatterns[idx]!,
        usageCount: successPatterns[idx]!.usageCount + 1,
        qualityScore: Math.max(successPatterns[idx]!.qualityScore, candidate.qualityScore),
      };
    } else {
      successPatterns.push(candidate);
    }
  }

  const acceptanceCriteriaTemplates = [...existing.acceptanceCriteriaTemplates];
  for (const tpl of candidates.acceptanceCriteriaTemplates ?? []) {
    if (!acceptanceCriteriaTemplates.includes(tpl)) acceptanceCriteriaTemplates.push(tpl);
  }

  return {
    ...existing,
    techStack,
    conventions,
    pastDecisions,
    successPatterns,
    acceptanceCriteriaTemplates,
    lastUpdated: new Date().toISOString(),
  };
}

const AUTONOMY_OCCURRENCE_THRESHOLD = 3;

/**
 * Personal Memory merge: explicit candidate fields (communicationStyle,
 * modelPreferences, domainExpertise, shortcuts) overwrite immediately — a
 * Memory Agent candidate is only ever produced from a signal already strong
 * enough to surface (e.g. an explicit model hint), so there's no separate
 * observation-count gate to apply for those.
 *
 * `autonomyPreference` is the exception (fix M-4): it controls how much an
 * execution can do without human approval, so a single extraction (which may
 * be derived from attacker-influenced execution text) must not be able to
 * escalate it on one observation. A candidate value has to repeat across
 * `AUTONOMY_OCCURRENCE_THRESHOLD` separate merge calls before it's adopted;
 * `pendingAutonomyPreference` tracks the in-progress count between calls.
 */
export function mergePersonalMemory(existing: PersonalMemory, candidates: Partial<PersonalMemory>): PersonalMemory {
  const modelPreferences = { ...existing.modelPreferences, ...(candidates.modelPreferences ?? {}) };

  const domainExpertise = [...new Set([...existing.domainExpertise, ...(candidates.domainExpertise ?? [])])];

  const shortcuts = [...existing.shortcuts];
  for (const s of candidates.shortcuts ?? []) {
    if (!shortcuts.some((e) => e.trigger === s.trigger)) shortcuts.push(s);
  }

  let autonomyPreference = existing.autonomyPreference;
  let pendingAutonomyPreference: PersonalMemory["pendingAutonomyPreference"] | undefined = existing.pendingAutonomyPreference;
  const candidateAutonomy = candidates.autonomyPreference;
  if (candidateAutonomy !== undefined && candidateAutonomy !== existing.autonomyPreference) {
    const count = pendingAutonomyPreference?.value === candidateAutonomy ? pendingAutonomyPreference.count + 1 : 1;
    if (count >= AUTONOMY_OCCURRENCE_THRESHOLD) {
      autonomyPreference = candidateAutonomy;
      pendingAutonomyPreference = undefined;
    } else {
      pendingAutonomyPreference = { value: candidateAutonomy, count };
    }
  } else if (candidateAutonomy !== undefined) {
    // Candidate matches what's already stored — nothing pending to track.
    pendingAutonomyPreference = undefined;
  }

  const merged: PersonalMemory = {
    ...existing,
    communicationStyle: candidates.communicationStyle ?? existing.communicationStyle,
    autonomyPreference,
    modelPreferences,
    domainExpertise,
    shortcuts,
    lastUpdated: new Date().toISOString(),
  };
  if (pendingAutonomyPreference) merged.pendingAutonomyPreference = pendingAutonomyPreference;
  else delete merged.pendingAutonomyPreference;
  return merged;
}
