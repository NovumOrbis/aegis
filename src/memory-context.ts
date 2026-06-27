/**
 * Aegis Memory Context — injection into agent prompts (v4.8, design:
 * docs/design/memory-system.md §4)
 *
 * Produces a compact context string injected into the Plan Agent prompt
 * (tech stack, conventions, success patterns) and the Spec Agent prompt (AC
 * templates, communication style, shortcuts). Read-only formatting — no
 * mutation, no LLM call.
 */

import type { PersonalMemory, ProjectMemory } from "./memory-types.js";

/** Injection floor (design §4): a convention below this confidence never reaches a prompt. */
const INJECTION_CONFIDENCE_FLOOR = 0.5;

export function buildMemoryContext(projectMemory: ProjectMemory, personalMemory: PersonalMemory): string {
  const sections: string[] = [];

  const projectLines: string[] = [];
  if (projectMemory.techStack.length > 0) {
    projectLines.push(`Tech stack: ${projectMemory.techStack.join(", ")}`);
  }
  const injectableConventions = projectMemory.conventions.filter((c) => c.confidence >= INJECTION_CONFIDENCE_FLOOR);
  if (injectableConventions.length > 0) {
    const formatted = injectableConventions
      .map((c) => `${c.description} (confidence: ${c.confidence})`)
      .join("; ");
    projectLines.push(`Conventions: ${formatted}`);
  }
  if (projectMemory.pastDecisions.length > 0) {
    const formatted = projectMemory.pastDecisions
      .map((d) => `${d.description} (${d.executionId})`)
      .join("; ");
    projectLines.push(`Past decisions: ${formatted}`);
  }
  if (projectMemory.successPatterns.length > 0) {
    const formatted = projectMemory.successPatterns.map((p) => p.patternId).join(", ");
    projectLines.push(`Successful patterns: ${formatted}`);
  }
  if (projectMemory.acceptanceCriteriaTemplates.length > 0) {
    projectLines.push(`Acceptance criteria templates: ${projectMemory.acceptanceCriteriaTemplates.join("; ")}`);
  }

  sections.push(["=== Project Memory ===", ...projectLines].join("\n"));

  const personalLines: string[] = [`Style: ${personalMemory.communicationStyle}`, `Autonomy: ${personalMemory.autonomyPreference}`];
  if (personalMemory.domainExpertise.length > 0) {
    personalLines.push(`Expertise: ${personalMemory.domainExpertise.join(", ")}`);
  }
  if (personalMemory.shortcuts.length > 0) {
    const formatted = personalMemory.shortcuts.map((s) => `"${s.trigger}" means "${s.meaning}"`).join("; ");
    personalLines.push(`Shortcuts: ${formatted}`);
  }

  sections.push(["=== Personal Preferences ===", ...personalLines].join("\n"));

  return sections.join("\n\n");
}
