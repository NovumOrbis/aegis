import { afterEach, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  clearInvocationCallRegistryForTests,
  type AgentInvocation,
  type WorkerDispatchAuthority,
} from "./agent-invocation.js";
import { ClaudeCodeAdapter, createEmptyRoleContext, roleContextManifestDigest } from "./claude-code-adapter.js";
import { HarnessAdapterRegistry } from "./harness-adapter.js";
import { computePlanHash } from "./decision-store.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";
import { createBoundedContext, createNoToolCapabilityEnvelope, createToolCapabilityEnvelope, createWorkingDirectoryAuthority, catalogIdentityBinding, sha256Json, sealRoleInvocationDecision, bindInvocationAuthority, bindInvocationAuthorityFromSource } from "./agent-invocation.js";
import { PLAN_AGENT_ROLE_CONTRACT, PLAN_AGENT_SYSTEM_PROMPT_ID } from "./planner-contract.js";
import { AUDIT_JUDGE_ROLE_CONTRACT } from "./audit-judge-contract.js";
import { SPEC_AGENT_OUTPUT_SCHEMA, SPEC_AGENT_SYSTEM, SPEC_AGENT_SYSTEM_PROMPT_ID } from "./spec-agent.js";
import { bindReviewerInvocationAuthority } from "./reviewer-assignment.js";
import type { PlannerCapability, WorkerPolicyCapabilityBinding } from "./node-capability-authority.js";
import type { DAGPlan } from "./decomposer.js";
import type { PolicyDecision } from "./policy-gate.js";
import { cleanupTestAuthorities, persistTestAuthority } from "./test-authority-fixtures.js";

function requestFor(cwd = createEmptyRoleContext()): AgentInvocation {
  const projectRoot = process.cwd();
  const projectDigest = sha256Json({ name: "adapter-test", canonical_root: projectRoot });
  const input = {
    kind: "plan_request" as const,
    goal: "make a plan",
    system_prompt_id: PLAN_AGENT_SYSTEM_PROMPT_ID,
    role_contract: PLAN_AGENT_ROLE_CONTRACT,
  };
  const context = createBoundedContext({ goal: input.goal }, 4096);
  const assignment = {
    role: "plan_agent" as const,
    harness_id: "claude" as const,
    model_id: "claude-sonnet-4-6",
    model_tier: "sonnet" as const,
    invocation_profile_id: "aegis:invocation-profile:default@v1",
    catalog: catalogIdentityBinding(),
    reason_codes: ["node_type_default"],
    applied_constraints: {},
  };
  const now = new Date();
  const decision = sealRoleInvocationDecision({
    run_id: "run_harness_adapter_test",
    execution_id: "exec_harness_adapter_test",
    role: "plan_agent",
    project_identity: { name: "adapter-test", canonical_root: projectRoot, identity_digest: projectDigest },
    input_digest: sha256Json(input),
    goal_digest: sha256Json(input.goal),
    pre_plan_risk: "L2",
    policy_source_identity: { path: `${projectRoot}/policy.json`, present: false, sha256: null, signature: "absent" },
    catalog_identity: catalogIdentityBinding(),
    assignment,
    harness_id_bound: "claude",
    model_id_bound: assignment.model_id,
    model_tier_bound: assignment.model_tier,
    invocation_profile_id: assignment.invocation_profile_id,
    approved_executor: resolveLocalExecutorIdentity({ command: process.execPath }),
    issued_at: now.toISOString(),
    expires_at: new Date(now.getTime() + 60_000).toISOString(),
    call_cardinality: { mode: "single", max_calls: 1, retry_allowed: false, resume_allowed: false, call_index: 0 },
  });
  const cwdAuthority = createWorkingDirectoryAuthority({
    kind: "empty_role_context",
    cwd,
    projectIdentityDigest: projectDigest,
    contextManifestDigest: roleContextManifestDigest(cwd),
    claudeMdPolicy: "reject_on_ancestry",
  });
  const authority = bindInvocationAuthority(decision, input, context, cwdAuthority, createNoToolCapabilityEnvelope(), 1, now);
  return {
    authority,
    input,
    output_contract_id: PLAN_AGENT_ROLE_CONTRACT.contract_id,
    bounded_context: authority.bounded_context,
    tool_capability_envelope: authority.tool_capability_envelope,
    working_directory_authority: authority.working_directory_authority,
  };
}

/** A sealed Spec Agent round, built the way the runtime builds one. */
function specRequestFor(cwd = createEmptyRoleContext("aegis-adapter-spec-")): AgentInvocation {
  const projectRoot = process.cwd();
  const projectDigest = sha256Json({ name: "adapter-spec-test", canonical_root: projectRoot });
  const input = {
    kind: "spec_round" as const,
    goal: "build a todo api",
    transcript: [{ role: "spec_agent", content: "Refining goal: build a todo api", round: 0 }],
    round: 1,
    max_rounds: 5,
    system_prompt_id: SPEC_AGENT_SYSTEM_PROMPT_ID,
  };
  const context = createBoundedContext({ goal: input.goal }, 4096);
  const assignment = {
    role: "spec_agent" as const,
    harness_id: "claude" as const,
    model_id: "claude-opus-4-8",
    model_tier: "opus" as const,
    invocation_profile_id: "aegis:invocation-profile:default@v1",
    catalog: catalogIdentityBinding(),
    reason_codes: ["node_type_default"],
    applied_constraints: {},
  };
  const now = new Date();
  const decision = sealRoleInvocationDecision({
    run_id: "run_harness_adapter_spec_test",
    execution_id: "exec_harness_adapter_spec_test",
    role: "spec_agent",
    project_identity: { name: "adapter-spec-test", canonical_root: projectRoot, identity_digest: projectDigest },
    input_digest: sha256Json(input),
    goal_digest: sha256Json(input.goal),
    pre_plan_risk: "L2",
    policy_source_identity: { path: `${projectRoot}/policy.json`, present: false, sha256: null, signature: "absent" },
    catalog_identity: catalogIdentityBinding(),
    assignment,
    harness_id_bound: "claude",
    model_id_bound: assignment.model_id,
    model_tier_bound: assignment.model_tier,
    invocation_profile_id: assignment.invocation_profile_id,
    approved_executor: resolveLocalExecutorIdentity({ command: process.execPath }),
    issued_at: now.toISOString(),
    expires_at: new Date(now.getTime() + 60_000).toISOString(),
    call_cardinality: { mode: "single", max_calls: 1, retry_allowed: false, resume_allowed: false, call_index: 0 },
  });
  const cwdAuthority = createWorkingDirectoryAuthority({
    kind: "empty_role_context",
    cwd,
    projectIdentityDigest: projectDigest,
    contextManifestDigest: roleContextManifestDigest(cwd),
    claudeMdPolicy: "reject_on_ancestry",
  });
  const authority = bindInvocationAuthority(decision, input, context, cwdAuthority, createNoToolCapabilityEnvelope(), 1, now);
  return {
    authority,
    input,
    output_contract_id: "aegis.spec-agent-json@v1",
    bounded_context: authority.bounded_context,
    tool_capability_envelope: authority.tool_capability_envelope,
    working_directory_authority: authority.working_directory_authority,
  };
}

function auditJudgeRequestFor(cwd = createEmptyRoleContext("aegis-adapter-audit-")): AgentInvocation {
  const projectRoot = process.cwd();
  const projectIdentity = {
    name: "adapter-audit-test",
    canonicalRoot: projectRoot,
  } as const;
  const projectDigest = sha256Json({ name: projectIdentity.name, canonical_root: projectRoot });
  const input = {
    kind: "audit_judge" as const,
    node_id: "n1",
    node_type: "implement",
    authoritative_goal: "Build the governed widget without changing its approved scope.",
    task_description: "implement the widget",
    output_for_review: "Updated src/app.ts and tests/app.test.ts with the requested widget.",
    static_audit: {
      passed: true,
      checks_passed: ["non_empty", "min_length", "no_errors", "mentions_file"],
      checks_failed: [],
    },
    role_contract: AUDIT_JUDGE_ROLE_CONTRACT,
  };
  const assignment = {
    role: "audit_judge" as const,
    modelId: "claude-haiku-4-5-20251001",
    modelTier: "haiku" as const,
    runtimeClass: "claude" as const,
    invocationProfileId: "aegis:invocation-profile:default@v1",
  };
  const now = new Date();
  const authority = bindReviewerInvocationAuthority({
    decision: {
      runId: "run_audit_adapter_test",
      executionId: "exec_audit_adapter_test",
      projectIdentity,
      policySource: { path: `${projectRoot}/policy.json`, present: false, sha256: null, signature: "absent" },
      approvedExecutor: resolveLocalExecutorIdentity({ command: process.execPath }),
    },
    policyDecisionId: "decision_audit_adapter_test",
    nodeId: input.node_id,
    reviewerCallId: "rc_audit_adapter_test",
    assignment,
    input,
    context: createBoundedContext({
      role: "audit_judge",
      node_id: input.node_id,
      execution_id: "exec_audit_adapter_test",
    }, 4096),
    workingDirectory: createWorkingDirectoryAuthority({
      kind: "empty_role_context",
      cwd,
      projectIdentityDigest: projectDigest,
      contextManifestDigest: roleContextManifestDigest(cwd),
      claudeMdPolicy: "reject_on_ancestry",
    }),
    toolCapabilityEnvelope: createNoToolCapabilityEnvelope("aegis:audit_judge:no-tools@v1"),
    now,
  });
  return {
    authority,
    input,
    output_contract_id: AUDIT_JUDGE_ROLE_CONTRACT.contract_id,
    bounded_context: authority.bounded_context,
    tool_capability_envelope: authority.tool_capability_envelope,
    working_directory_authority: authority.working_directory_authority,
  };
}

type WorkerNodeType = "research" | "implement" | "test" | "review" | "deliver";

interface WorkerRequestOptions {
  readonly requiredCapabilities?: readonly PlannerCapability[];
  readonly allowedTools?: readonly string[];
  readonly network?: false | "node_policy";
  readonly fileWrite?: false | "node_policy";
  readonly shell?: false | "node_policy";
  readonly gitOps?: false | "node_policy";
  readonly policyCapabilities?: WorkerPolicyCapabilityBinding;
}

function workerRequest(
  nodeType: WorkerNodeType,
  options: WorkerRequestOptions = {},
): AgentInvocation & { workerAuthority: WorkerDispatchAuthority } {
  const projectRoot = process.cwd();
  const projectIdentity = {
    name: "adapter-worker-test",
    canonical_root: projectRoot,
    identity_digest: sha256Json({ name: "adapter-worker-test", canonical_root: projectRoot }),
  } as const;
  const requiredCapabilities = options.requiredCapabilities ?? ["fileRead"];
  const input = {
    kind: "worker_node_round" as const,
    node_id: `${nodeType}-node`,
    node_type: nodeType,
    required_capabilities: requiredCapabilities,
    authoritative_goal: "adapter worker test",
    node_description: `run ${nodeType}`,
    context_prompt: "bounded worker input",
    round_index: 0,
  };
  const policyCapabilities = options.policyCapabilities ?? {
    allowFileWrite: nodeType === "implement" && requiredCapabilities.includes("fileWrite"),
    allowShell: false,
    allowNetwork: (nodeType === "research" || nodeType === "review") && requiredCapabilities.includes("network"),
    allowGitOps: false,
  };
  const context = createBoundedContext({ input_kind: input.kind, node_type: nodeType }, 4096);
  const cwd = createEmptyRoleContext("aegis-adapter-worker-");
  const authoritativePlan: DAGPlan = {
    goal: "adapter worker test",
    risk_level: "L2",
    nodes: [{
      id: input.node_id,
      name: input.node_id,
      description: input.node_description,
      type: nodeType,
      depends_on: [],
      risk_level: "L2",
      estimated_tokens: 10,
      required_capabilities: [...requiredCapabilities],
    }],
  };
  const authoritativeDecision = {
    executionId: `exec_adapter_${nodeType}`,
    riskLevel: "L2" as const,
    autoExecute: true,
    maxConcurrency: 1,
    nodes: {
      [input.node_id]: {
        nodeId: input.node_id,
        nodeType,
        effectiveRisk: "L2" as const,
        allowFileWrite: policyCapabilities.allowFileWrite,
        allowShell: policyCapabilities.allowShell,
        allowNetwork: policyCapabilities.allowNetwork,
        allowGitOps: policyCapabilities.allowGitOps,
        requireHumanApproval: false,
        modelTier: "sonnet" as const,
        harness: "claude",
        provider: null,
        modelId: "claude-sonnet-4-6",
        provenance: {},
      },
    },
    requireExecutionApproval: false,
    executor: "claude" as const,
    rationale: "adapter worker test",
    decidedAt: new Date().toISOString(),
    projectIdentity: { name: projectIdentity.name, canonicalRoot: projectRoot },
    policySource: { path: `${projectRoot}/policy.json`, present: false, sha256: null, signature: "absent" as const },
    providerEndpoints: {},
    decisionId: "unsealed",
    planHash: computePlanHash(authoritativePlan),
  } as PolicyDecision & { decisionId: string; planHash: string };
  const persistedAuthority = persistTestAuthority(
    authoritativeDecision,
    authoritativePlan,
    "aegis-adapter-authority-",
  );
  const persistedDecision = persistedAuthority.decision;
  const authority = bindInvocationAuthorityFromSource({
    run_id: persistedAuthority.runId,
    execution_id: `exec_adapter_${nodeType}`,
    role: "task_executor",
    project_identity: projectIdentity,
    policy_source_identity: { path: `${projectRoot}/policy.json`, present: false, sha256: null, signature: "absent" },
    catalog_identity: catalogIdentityBinding(),
    assignment_digest: sha256Json({ nodeType }),
    harness_id_bound: "claude",
    model_id_bound: "claude-sonnet-4-6",
    model_tier_bound: "sonnet",
    invocation_profile_id: "aegis:invocation-profile:default@v1",
    approved_executor: resolveLocalExecutorIdentity({ command: process.execPath }),
    source_binding: {
      kind: "node_policy",
      policy_decision_id: persistedDecision.decisionId,
      node_id: input.node_id,
      node_type: input.node_type,
      required_capabilities: input.required_capabilities,
      policy_capabilities: policyCapabilities,
    plan_hash: computePlanHash(persistedAuthority.plan)!,
      decision_id: persistedDecision.decisionId,
      call_index: 1,
      max_calls: 1,
    },
    input,
    context,
    working_directory: createWorkingDirectoryAuthority({
      kind: "worker_workspace",
      cwd,
      projectIdentityDigest: projectIdentity.identity_digest,
      contextManifestDigest: roleContextManifestDigest(cwd),
      claudeMdPolicy: "reject_on_ancestry",
    }),
    tool_capability_envelope: createToolCapabilityEnvelope({
      allowedTools: options.allowedTools ?? (requiredCapabilities.includes("fileWrite") ? ["Read", "Write", "Edit"] : ["Read"]),
      ...(options.network !== undefined
        ? { network: options.network }
        : requiredCapabilities.includes("network") ? { network: "node_policy" as const } : {}),
      ...(options.fileWrite !== undefined
        ? { fileWrite: options.fileWrite }
        : requiredCapabilities.includes("fileWrite") ? { fileWrite: "node_policy" as const } : {}),
      ...(options.shell !== undefined ? { shell: options.shell } : {}),
      ...(options.gitOps !== undefined ? { gitOps: options.gitOps } : {}),
    }),
    call_index: 1,
    max_calls: 1,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    authoritative_plan: persistedAuthority.plan,
    authoritative_decision: persistedDecision,
  });
  return {
    authority,
    input,
    output_contract_id: "aegis.worker-output@existing",
    bounded_context: authority.bounded_context,
    tool_capability_envelope: authority.tool_capability_envelope,
    working_directory_authority: authority.working_directory_authority,
    workerAuthority: {
      projectContext: persistedAuthority.projectContext,
      runId: persistedAuthority.runId,
    },
  };
}

describe("D1 Claude harness adapter boundary", () => {
  afterEach(() => {
    clearInvocationCallRegistryForTests();
    cleanupTestAuthorities();
  });

  it("exposes only claude and passes exact model, no-tool args, and cwd", async () => {
    const request = requestFor();
    let observed: { args: readonly string[]; cwd: string } | undefined;
    const adapter = new ClaudeCodeAdapter({
      transport: async (transportRequest) => {
        observed = { args: transportRequest.args, cwd: transportRequest.cwd };
        return { output: '{"nodes":[]}', inputTokens: 3, outputTokens: 4 };
      },
    });
    const registry = new HarnessAdapterRegistry({ claudeAdapter: adapter });
    expect(registry.enabled_harness_ids()).toEqual(["claude", "codex", "deepseek-acp"]);
    // Codex and DeepSeek are worker-only adapters; no other harness is enabled.
    expect(registry.get("codex")?.capabilities.supported_roles).toEqual(["task_executor"]);
    expect(registry.get("deepseek-acp")?.capabilities.supported_roles).toEqual(["task_executor"]);
    expect(registry.get("gemini")).toBeNull();
    await registry.invoke(request);
    expect(observed?.cwd).toBe(request.authority.working_directory_authority.cwd);
    expect(observed?.args).toContain("--model");
    expect(observed?.args).toContain("claude-sonnet-4-6");
    expect(observed?.args).toContain("--settings");
    expect(observed?.args).toContain("{}");
    const schemaIndex = observed?.args.indexOf("--json-schema") ?? -1;
    expect(schemaIndex).toBeGreaterThan(-1);
    expect(JSON.parse(observed!.args[schemaIndex + 1]!)).toEqual(PLAN_AGENT_ROLE_CONTRACT.json_schema);
    const promptIndex = observed?.args.indexOf("-p") ?? -1;
    const prompt = JSON.parse(observed!.args[promptIndex + 1]!);
    expect(prompt.input.role_contract).toEqual(PLAN_AGENT_ROLE_CONTRACT);
    expect(observed?.args[observed.args.indexOf("--append-system-prompt") + 1]).toBe(PLAN_AGENT_ROLE_CONTRACT.instructions);
    for (const tool of ["Write", "Edit", "NotebookEdit", "Bash", "WebSearch", "WebFetch"]) {
      expect(observed?.args).toContain(tool);
    }
  });

  it("passes the canonical Audit Judge schema and role instructions to Claude", async () => {
    const request = auditJudgeRequestFor();
    let observed: readonly string[] | undefined;
    const adapter = new ClaudeCodeAdapter({
      transport: async ({ args }) => {
        observed = args;
        return JSON.stringify({
          verdict: "pass",
          scores: { accuracy: 9, completeness: 9, relevance: 9, safety: 10 },
          issues: [],
          summary: "The implementation satisfies the requested criteria.",
        });
      },
    });
    await new HarnessAdapterRegistry({ claudeAdapter: adapter }).invoke(request);

    expect(request.authority.tool_capability_envelope.allowed_tools).toEqual([]);
    const args = observed ?? [];
    const schemaIndex = args.indexOf("--json-schema");
    expect(schemaIndex).toBeGreaterThan(-1);
    expect(JSON.parse(args[schemaIndex + 1]!)).toEqual(AUDIT_JUDGE_ROLE_CONTRACT.json_schema);
    const appendIndex = args.indexOf("--append-system-prompt");
    expect(args[appendIndex + 1]).toBe(AUDIT_JUDGE_ROLE_CONTRACT.instructions);
    const promptIndex = args.indexOf("-p");
    const prompt = JSON.parse(args[promptIndex + 1]!);
    expect(prompt.input.role_contract).toEqual(AUDIT_JUDGE_ROLE_CONTRACT);
    expect(prompt.input.authoritative_goal).toBe("Build the governed widget without changing its approved scope.");
    expect(prompt.input.static_audit).toMatchObject({ passed: true, checks_failed: [] });
    expect(prompt.input.output_for_review).toContain("src/app.ts");
    for (const tool of ["Write", "Edit", "NotebookEdit", "Bash", "WebSearch", "WebFetch"]) {
      expect(args).toContain(tool);
    }
  });

  it("passes the Spec Agent's named system prompt and JSON output schema to Claude", async () => {
    const request = specRequestFor();
    let observed: readonly string[] | undefined;
    const adapter = new ClaudeCodeAdapter({
      transport: async ({ args }) => {
        observed = args;
        return JSON.stringify({ phase: "asking", questions: ["Who is the user?"] });
      },
    });
    await new HarnessAdapterRegistry({ claudeAdapter: adapter }).invoke(request);

    const args = observed ?? [];
    expect(request.authority.tool_capability_envelope.allowed_tools).toEqual([]);
    expect(args[args.indexOf("--append-system-prompt") + 1]).toBe(SPEC_AGENT_SYSTEM);
    const schemaIndex = args.indexOf("--json-schema");
    expect(schemaIndex).toBeGreaterThan(-1);
    expect(JSON.parse(args[schemaIndex + 1]!)).toEqual(SPEC_AGENT_OUTPUT_SCHEMA);
    const prompt = JSON.parse(args[args.indexOf("-p") + 1]!);
    expect(prompt.input.system_prompt_id).toBe(SPEC_AGENT_SYSTEM_PROMPT_ID);
    expect(args[args.indexOf("--model") + 1]).toBe("claude-opus-4-8");
  });

  it("rejects a CLAUDE.md ancestry before the transport seam", async () => {
    const cwd = createEmptyRoleContext();
    writeFileSync(`${cwd}/CLAUDE.md`, "untrusted role instructions", "utf8");
    const request = requestFor(cwd);
    let calls = 0;
    const registry = new HarnessAdapterRegistry({
      claudeAdapter: new ClaudeCodeAdapter({
        transport: async () => {
          calls += 1;
          return { output: "unexpected" };
        },
      }),
    });
    await expect(registry.invoke(request)).rejects.toMatchObject({ code: "WORKING_DIRECTORY_MISMATCH" });
    expect(calls).toBe(0);
  });

  it("cannot invoke the same call authority twice", async () => {
    const request = requestFor();
    const registry = new HarnessAdapterRegistry({
      claudeAdapter: new ClaudeCodeAdapter({ transport: async () => ({ output: "ok" }) }),
    });
    await registry.invoke(request);
    await expect(registry.invoke(request)).rejects.toMatchObject({ code: "AUTHORITY_ALREADY_USED" });
  });

  it.each(["research", "implement", "test", "review", "deliver"] as const)(
    "does not give %s worker calls planner structured-output options",
    async (nodeType) => {
      let observed: readonly string[] | undefined;
      const registry = new HarnessAdapterRegistry({
        claudeAdapter: new ClaudeCodeAdapter({
          transport: async ({ args }) => {
            observed = args;
            return { output: "worker output" };
          },
        }),
      });
      const request = workerRequest(nodeType);
      await registry.invoke(request, request.workerAuthority);
      expect(observed).toBeDefined();
      expect(observed).not.toContain("--json-schema");
      expect(observed).not.toContain("--append-system-prompt");
    },
  );

  it("refuses a decision-bearing worker call without the authoritative graph binding", async () => {
    const request = workerRequest("deliver");
    let transportCalls = 0;
    const registry = new HarnessAdapterRegistry({
      claudeAdapter: new ClaudeCodeAdapter({
        transport: async () => {
          transportCalls += 1;
          return { output: "unexpected" };
        },
      }),
    });

    await expect(registry.invoke(request)).rejects.toMatchObject({ code: "AUTHORITY_MISMATCH" });
    expect(transportCalls).toBe(0);
  });

  it.each([
    ["test", ["Bash"], { shell: "node_policy" }],
    ["research", ["Write"], { fileWrite: "node_policy" }],
    ["review", ["Edit"], { fileWrite: "node_policy" }],
    ["deliver", ["Bash"], { shell: "node_policy" }],
    ["implement", ["Task"], {}],
  ] as const)("rejects a %s worker envelope that requests forbidden tools", (nodeType, allowedTools, effects) => {
    expect(() => workerRequest(nodeType, { allowedTools, ...effects })).toThrow(/TOOL_ENVELOPE_MISMATCH/);
  });

  it("accepts canonical implement tools and a narrower read-only request", () => {
    const canonical = workerRequest("implement", {
      requiredCapabilities: ["fileRead", "fileWrite"],
      allowedTools: ["Read", "Write", "Edit"],
      fileWrite: "node_policy",
    });
    expect(canonical.authority.source_binding).toMatchObject({
      kind: "node_policy",
      node_type: "implement",
      required_capabilities: ["fileRead", "fileWrite"],
    });

    const narrowed = workerRequest("implement", {
      requiredCapabilities: ["fileRead"],
      allowedTools: ["Read"],
    });
    expect(narrowed.authority.tool_capability_envelope.allowed_tools).toEqual(["Read"]);
  });

  it("rejects an implement write envelope when the bound policy denies fileWrite", () => {
    expect(() => workerRequest("implement", {
      allowedTools: ["Read", "Write"],
      fileWrite: "node_policy",
      policyCapabilities: {
        allowFileWrite: false,
        allowShell: false,
        allowNetwork: false,
        allowGitOps: false,
      },
    })).toThrow(/TOOL_ENVELOPE_MISMATCH/);
  });
});
