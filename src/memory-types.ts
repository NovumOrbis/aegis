/**
 * Aegis Two-Layer Memory — shared type definitions (v4.8, design: docs/design/memory-system.md)
 *
 * Project Memory is shared (per-project, lives under the project's `.aegis`
 * tree) and Personal Memory is private (per-user, lives under `~/.aegis/`,
 * never inside a project tree — design §7).
 */

export interface Convention {
  id: string;
  category: "naming" | "structure" | "style" | "testing" | "tooling";
  description: string;
  /** 0-1, decays over time when not reconfirmed. */
  confidence: number;
  /** ISO date of the most recent observation. */
  lastSeen: string;
  seenCount: number;
}

export interface Decision {
  id: string;
  description: string;
  rationale: string;
  madeAt: string;
  executionId: string;
}

export interface SuccessPattern {
  /** Reference into PatternStore (src/pattern-store.ts) — not a copy. */
  patternId: string;
  qualityScore: number;
  usageCount: number;
}

export interface ProjectMemory {
  projectName: string;
  techStack: string[];
  conventions: Convention[];
  pastDecisions: Decision[];
  successPatterns: SuccessPattern[];
  acceptanceCriteriaTemplates: string[];
  lastUpdated: string;
  /** For migration. */
  version: number;
}

export type CommunicationStyle = "terse" | "verbose" | "technical" | "plain";

export interface Shortcut {
  /** "when I say X" */
  trigger: string;
  /** "I mean Y" */
  meaning: string;
}

export interface PersonalMemory {
  /** From git config user.email (fallback: hostname). */
  userId: string;
  communicationStyle: CommunicationStyle;
  autonomyPreference: "full" | "guarded" | "manual";
  /** nodeType → model */
  modelPreferences: Record<string, string>;
  domainExpertise: string[];
  shortcuts: Shortcut[];
  lastUpdated: string;
  version: number;
}

export const MEMORY_SCHEMA_VERSION = 1;
