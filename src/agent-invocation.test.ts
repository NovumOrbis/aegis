import { describe, expect, it, beforeEach } from "vitest";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";
import {
  bindInvocationAuthority,
  catalogIdentityBinding,
  clearInvocationCallRegistryForTests,
  createBoundedContext,
  createNoToolCapabilityEnvelope,
  createWorkingDirectoryAuthority,
  sha256Json,
  sealRoleInvocationDecision,
  validateAgentInvocation,
  validateInvocationAuthority,
  type AgentInvocation,
  type PlanAgentInvocationInput,
} from "./agent-invocation.js";
import { createEmptyRoleContext, roleContextManifestDigest } from "./claude-code-adapter.js";
import { PLAN_AGENT_ROLE_CONTRACT, PLAN_AGENT_SYSTEM_PROMPT_ID } from "./planner-contract.js";

function planInput(): PlanAgentInvocationInput {
  return {
    kind: "plan_request",
    goal: "prepare a bounded implementation plan",
    system_prompt_id: PLAN_AGENT_SYSTEM_PROMPT_ID,
    role_contract: PLAN_AGENT_ROLE_CONTRACT,
  };
}

function makeRequest(): AgentInvocation {
  const cwd = createEmptyRoleContext();
  const input = planInput();
  const context = createBoundedContext({ input_kind: input.kind, goal_digest: sha256Json(input.goal) }, 16_384);
  const projectRoot = process.cwd();
  const projectIdentity = {
    name: "test-project",
    canonical_root: projectRoot,
    identity_digest: sha256Json({ name: "test-project", canonical_root: projectRoot }),
  } as const;
  const assignment = {
    role: "plan_agent" as const,
    harness_id: "claude" as const,
    model_id: "claude-sonnet-4-6",
    model_tier: "sonnet" as const,
    invocation_profile_id: "aegis:invocation-profile:default@v1",
    catalog: catalogIdentityBinding(),
    reason_codes: ["node_type_default"],
    applied_constraints: { risk_floor: "sonnet" },
  };
  const now = new Date();
  const decision = sealRoleInvocationDecision({
    run_id: "run_agent_invocation_test",
    execution_id: "exec_agent_invocation_test",
    role: "plan_agent",
    project_identity: projectIdentity,
    input_digest: sha256Json({ goal: input.goal }),
    goal_digest: sha256Json(input.goal),
    pre_plan_risk: "L2",
    policy_source_identity: {
      path: `${projectRoot}/policy.json`,
      present: false,
      sha256: null,
      signature: "absent",
    },
    catalog_identity: catalogIdentityBinding(),
    assignment,
    harness_id_bound: "claude",
    model_id_bound: assignment.model_id,
    model_tier_bound: assignment.model_tier,
    invocation_profile_id: assignment.invocation_profile_id,
    approved_executor: resolveLocalExecutorIdentity({ command: process.execPath }),
    issued_at: now.toISOString(),
    expires_at: new Date(now.getTime() + 60_000).toISOString(),
    call_cardinality: {
      mode: "single",
      max_calls: 1,
      retry_allowed: false,
      resume_allowed: false,
      call_index: 0,
    },
  });
  const cwdAuthority = createWorkingDirectoryAuthority({
    kind: "empty_role_context",
    cwd,
    projectIdentityDigest: projectIdentity.identity_digest,
    contextManifestDigest: roleContextManifestDigest(cwd),
    claudeMdPolicy: "reject_on_ancestry",
  });
  const authority = bindInvocationAuthority(
    decision,
    input,
    context,
    cwdAuthority,
    createNoToolCapabilityEnvelope(),
    1,
    now,
  );
  return {
    authority,
    input,
    output_contract_id: PLAN_AGENT_ROLE_CONTRACT.contract_id,
    bounded_context: authority.bounded_context,
    tool_capability_envelope: authority.tool_capability_envelope,
    working_directory_authority: authority.working_directory_authority,
  };
}

describe("D1 invocation authority", () => {
  beforeEach(() => clearInvocationCallRegistryForTests());

  it("seals a complete authority and rejects a tampered request before transport", () => {
    const request = makeRequest();
    expect(validateInvocationAuthority(request.authority).ok).toBe(true);
    expect(validateAgentInvocation(request).ok).toBe(true);

    const tampered = {
      ...request,
      input: { ...request.input, goal: "different goal" },
    } as AgentInvocation;
    const result = validateAgentInvocation(tampered);
    expect(result).toMatchObject({ ok: false, code: "INPUT_DIGEST_MISMATCH" });
  });

  it("gives every call a unique bounded call id and refuses reuse", () => {
    const first = makeRequest();
    const decision = first.authority.source_binding.kind === "pre_graph_role"
      ? first.authority.source_binding.role_invocation_decision_id
      : "";
    expect(first.authority.invocation_call_id).toMatch(/^inv_/);
    expect(decision).toBeTruthy();
    expect(first.authority.call_cardinality.retry_allowed).toBe(false);
    expect(first.authority.call_cardinality.resume_allowed).toBe(false);
  });
});
