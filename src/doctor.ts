/**
 * Public Alpha first-run readiness doctor.
 *
 * This module is intentionally a read-only projection of existing authority:
 * local executor identity, PolicyGate, and the canonical assignment catalog.
 * It does not select a model, create a decision, invoke a provider, or write
 * any Aegis state.
 */

import { resolveLocalExecutorIdentity, type LocalExecutorIdentity } from "./executor-identity.js";
import { defaultExecutorCommand } from "./decision-store.js";
import {
  evaluatePolicyWithConfig,
  loadPolicyForDecision,
  type PolicyConfig,
  type PolicyDecision,
  type PolicySource,
} from "./policy-gate.js";
import type { ProjectContext } from "./project-context.js";
import { CANONICAL_DEFAULT_MODEL_IDS } from "./model-intelligence/index.js";
import {
  APPROVED_RUNTIME_CLASS,
  enumerateCandidates,
  isApprovedCatalogModelId,
} from "./assignment/index.js";

export type DoctorStatus = "PASS" | "WARN" | "BLOCKED";

export interface DoctorCheck {
  readonly id: string;
  readonly status: DoctorStatus;
  readonly summary: string;
  readonly action?: string;
}

export interface DoctorReport {
  readonly status: DoctorStatus;
  readonly checks: readonly DoctorCheck[];
  readonly localOnly: true;
  readonly l2Required: boolean;
}

export type CredentialEvidenceStatus = "PRESENT" | "ABSENT" | "NOT_PROVABLE" | "INVALID";

export interface CredentialEvidence {
  readonly status: CredentialEvidenceStatus;
  readonly detail: string;
}

/** Test seams only replace observations; production defaults remain authoritative. */
export interface DoctorDependencies {
  readonly resolveRuntimeIdentity?: () => LocalExecutorIdentity;
  readonly credentialProbe?: () => CredentialEvidence;
  readonly loadPolicy?: typeof loadPolicyForDecision;
  readonly evaluatePolicy?: typeof evaluatePolicyWithConfig;
  /**
   * The current Alpha post-wave path owes Layer 2 for an eligible output. This
   * seam lets tests represent the existing verifier's explicit
   * `layer2Required: false` state without adding a new policy field.
   */
  readonly l2Required?: boolean;
  /** In-memory policy input for pure tests; the CLI always reads the real policy path. */
  readonly policyConfig?: PolicyConfig;
  readonly policySource?: PolicySource;
}

const READINESS_NODE_ID = "a2-readiness-writer";
const RISK_LEVEL = "L2" as const;

function statusRank(status: DoctorStatus): number {
  if (status === "BLOCKED") return 2;
  if (status === "WARN") return 1;
  return 0;
}

function overallStatus(checks: readonly DoctorCheck[]): DoctorStatus {
  return checks.reduce<DoctorStatus>(
    (current, check) => statusRank(check.status) > statusRank(current) ? check.status : current,
    "PASS",
  );
}

function readinessPlan() {
  return {
    goal: "Public Alpha first-run readiness",
    risk_level: RISK_LEVEL,
    nodes: [{
      id: READINESS_NODE_ID,
      name: "Public Alpha readiness writer",
      description: "Determine whether the current governed Alpha writer is executable.",
      type: "implement" as const,
      depends_on: [],
      risk_level: RISK_LEVEL,
      estimated_tokens: 1,
    }],
  };
}

function defaultCredentialProbe(): CredentialEvidence {
  const hasSafeEnvSignal = Boolean(
    process.env["ANTHROPIC_API_KEY"] || process.env["ANTHROPIC_AUTH_TOKEN"],
  );
  if (hasSafeEnvSignal) {
    return {
      status: "PRESENT",
      detail: "PRESENT as an environment signal; Claude Code CLI authentication is still NOT_PROVABLE locally.",
    };
  }
  return {
    status: "NOT_PROVABLE",
    detail: "NOT_PROVABLE: Claude Code CLI authentication is delegated to local CLI state; no side-effect-free proof is available.",
  };
}

function runtimeCheck(
  checks: DoctorCheck[],
  resolveRuntime: () => LocalExecutorIdentity,
  selectedCommand: string,
): LocalExecutorIdentity | undefined {
  try {
    const identity = resolveRuntime();
    checks.push({
      id: "runtime-executable",
      status: "PASS",
      summary: `Claude Code CLI discoverable at ${identity.resolvedPath}.`,
    });
    checks.push({
      id: "runtime-identity",
      status: "PASS",
      summary: `Authoritative local identity: sha256=${identity.contentSha256}, size=${identity.sizeBytes} bytes, platform=${identity.platform}.`,
    });
    return identity;
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code)
      : "UNAVAILABLE";
    checks.push({
      id: "runtime-executable",
      status: "BLOCKED",
      summary: `Claude Code CLI is not discoverable or cannot be inspected (${code}).`,
      action: selectedCommand === "claude"
        ? "Install the supported Claude Code CLI and make the `claude` executable available on PATH."
        : "Verify the configured local executor is installed and inspectable, then run `aegis doctor` again.",
    });
    return undefined;
  }
}

function catalogCheck(checks: DoctorCheck[]): void {
  const candidates = enumerateCandidates();
  const supported = candidates.filter((candidate) => candidate.runtimeClasses.includes(APPROVED_RUNTIME_CLASS));
  const defaultsSupported = Object.values(CANONICAL_DEFAULT_MODEL_IDS).every((modelId) =>
    isApprovedCatalogModelId(modelId),
  );

  if (supported.length === 0 || !defaultsSupported) {
    checks.push({
      id: "model-catalog",
      status: "BLOCKED",
      summary: "The canonical catalog has no complete supported local-Claude model set.",
      action: "Restore the approved Alpha model catalog before running Aegis.",
    });
    return;
  }

  const ids = supported.map((candidate) => candidate.modelId).join(", ");
  checks.push({
    id: "model-catalog",
    status: "PASS",
    summary: `Canonical Alpha catalog available: ${ids}.`,
  });
}

function credentialCheck(checks: DoctorCheck[], probe: () => CredentialEvidence): void {
  const evidence = probe();
  if (evidence.status === "ABSENT" || evidence.status === "INVALID") {
    checks.push({
      id: "credential-auth",
      status: "BLOCKED",
      summary: `Credential/auth state: ${evidence.status}. ${evidence.detail}`,
      action: "Authenticate the supported Claude Code CLI, then run `aegis doctor` again.",
    });
    return;
  }
  checks.push({
    id: "credential-auth",
    status: "WARN",
    summary: `Credential/auth state: ${evidence.status}. ${evidence.detail}`,
  });
}

function localOnlyCheck(checks: DoctorCheck[]): void {
  checks.push({
    id: "execution-mode",
    status: "PASS",
    summary: "Execution mode: LOCAL_ONLY (Public Alpha boundary).",
  });
}

function policyCheck(
  checks: DoctorCheck[],
  ctx: ProjectContext,
  dependencies: DoctorDependencies,
): PolicyDecision | undefined {
  const loadPolicy = dependencies.loadPolicy ?? loadPolicyForDecision;
  const evaluatePolicy = dependencies.evaluatePolicy ?? evaluatePolicyWithConfig;

  let config: PolicyConfig;
  let policySource: PolicySource;
  if (dependencies.policyConfig !== undefined) {
    config = dependencies.policyConfig;
    policySource = dependencies.policySource ?? {
      path: ctx.policyPath,
      present: true,
      sha256: null,
      signature: "absent",
    };
  } else {
    const loaded = loadPolicy(ctx.policyPath, ctx.projectIdentity.canonicalRoot);
    if ("error" in loaded) {
      checks.push({
        id: "policy",
        status: "BLOCKED",
        summary: `Policy cannot be trusted (${loaded.code}); readiness is fail-closed.`,
        action: "Repair or remove the invalid policy/signature, then run `aegis doctor` again.",
      });
      return undefined;
    }
    config = loaded.config;
    policySource = loaded.policySource;
  }

  checks.push({
    id: "policy",
    status: "PASS",
    summary: policySource.present
      ? `Policy loaded from ${policySource.path}.`
      : "No project policy file; using the existing built-in policy defaults.",
  });

  try {
    const decision = evaluatePolicy(readinessPlan(), config, undefined, {
      projectIdentity: ctx.projectIdentity,
      policySource,
    });
    return decision;
  } catch {
    checks.push({
      id: "assignment-policy",
      status: "BLOCKED",
      summary: "PolicyGate rejected the current readiness assignment; no executable authority was inferred.",
      action: "Review model, tier, harness, and allow-list constraints in the project policy.",
    });
    return undefined;
  }
}

function assignmentCheck(checks: DoctorCheck[], decision: PolicyDecision): PolicyDecision["nodes"][string] | undefined {
  const policy = decision.nodes[READINESS_NODE_ID];
  if (!policy) {
    checks.push({
      id: "writer-assignment",
      status: "BLOCKED",
      summary: "PolicyGate returned no governed default writer assignment.",
      action: "Inspect the project policy and model catalog; Aegis will not infer a fallback writer.",
    });
    return undefined;
  }

  const supported = policy.harness === "claude" &&
    policy.provider === null &&
    isApprovedCatalogModelId(policy.modelId);
  if (!supported) {
    checks.push({
      id: "writer-assignment",
      status: "BLOCKED",
      summary: "The governed default writer is outside the supported local Claude runtime/catalog.",
      action: "Use a supported Claude harness and approved catalog model; remote/provider execution is not Alpha support.",
    });
    return undefined;
  }

  checks.push({
    id: "writer-assignment",
    status: "PASS",
    summary: `Governed default writer: ${policy.modelId} via ${policy.harness}.`,
  });
  return policy;
}

function reviewerCheck(
  checks: DoctorCheck[],
  writer: PolicyDecision["nodes"][string] | undefined,
  l2Required: boolean,
): void {
  if (!l2Required) {
    checks.push({
      id: "reviewer-assignment",
      status: "PASS",
      summary: "Layer 2 review is not owed by the current verifier policy; reviewer absence is non-blocking.",
    });
    return;
  }
  const reviewer = writer?.reviewerAssignment;
  if (!writer || reviewer === undefined) {
    checks.push({
      id: "reviewer-assignment",
      status: "BLOCKED",
      summary: "Layer 2 review is owed, but no independent executable reviewer survives the current policy/catalog constraints.",
      action: "Relax the relevant allowed-model or model-tier constraint so an independent approved Claude reviewer remains; do not enable self-review.",
    });
    return;
  }

  const independent = reviewer.modelId !== writer.modelId &&
    reviewer.runtimeClass === APPROVED_RUNTIME_CLASS &&
    isApprovedCatalogModelId(reviewer.modelId);
  if (!independent) {
    checks.push({
      id: "reviewer-assignment",
      status: "BLOCKED",
      summary: "Layer 2 review is owed, but the governed reviewer is not independently executable from the writer.",
      action: "Adjust the existing model/tier constraints to leave an independent approved reviewer; self-review is not permitted.",
    });
    return;
  }

  checks.push({
    id: "reviewer-assignment",
    status: "PASS",
    summary: `Independent governed reviewer: ${reviewer.modelId} via ${reviewer.runtimeClass}.`,
  });
}

/** Collect a read-only readiness report for one resolved Aegis project. */
export function runDoctor(ctx: ProjectContext, dependencies: DoctorDependencies = {}): DoctorReport {
  const checks: DoctorCheck[] = [];
  const l2Required = dependencies.l2Required ?? true;
  const selectedCommand = defaultExecutorCommand();

  localOnlyCheck(checks);
  runtimeCheck(checks, dependencies.resolveRuntimeIdentity ?? (() =>
    resolveLocalExecutorIdentity({ command: selectedCommand })), selectedCommand);
  catalogCheck(checks);
  credentialCheck(checks, dependencies.credentialProbe ?? defaultCredentialProbe);

  const decision = policyCheck(checks, ctx, dependencies);
  const writer = decision === undefined ? undefined : assignmentCheck(checks, decision);

  if (decision !== undefined) {
    if (decision.executor !== "claude") {
      checks.push({
        id: "executor-policy",
        status: "BLOCKED",
        summary: `Policy resolves to unsupported executor "${decision.executor}".`,
        action: "Select the local Claude executor; Omnigent and remote execution are outside Public Alpha.",
      });
    } else {
      checks.push({
        id: "executor-policy",
        status: "PASS",
        summary: "Policy resolves to the local Claude executor.",
      });
    }
  }

  reviewerCheck(checks, writer, l2Required);

  return {
    status: overallStatus(checks),
    checks,
    localOnly: true,
    l2Required,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines = [`Aegis Doctor — ${report.status}`, ""];
  for (const check of report.checks) {
    lines.push(`[${check.status}] ${check.id}: ${check.summary}`);
    if (check.action) lines.push(`        Next: ${check.action}`);
  }
  lines.push("");
  lines.push(report.status === "BLOCKED"
    ? "Result: Public Alpha is not ready on this machine."
    : report.status === "WARN"
      ? "Result: Public Alpha runtime is locally inspectable with warnings."
      : "Result: Public Alpha is ready for the locally supported runtime.");
  return lines.join("\n");
}
