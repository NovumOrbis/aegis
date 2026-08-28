import { afterEach, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import {
  clearInvocationCallRegistryForTests,
  type AgentInvocation,
} from "./agent-invocation.js";
import { ClaudeCodeAdapter, createEmptyRoleContext, roleContextManifestDigest } from "./claude-code-adapter.js";
import { HarnessAdapterRegistry } from "./harness-adapter.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";
import { createBoundedContext, createNoToolCapabilityEnvelope, createWorkingDirectoryAuthority, catalogIdentityBinding, sha256Json, sealRoleInvocationDecision, bindInvocationAuthority } from "./agent-invocation.js";

function requestFor(cwd = createEmptyRoleContext()): AgentInvocation {
  const projectRoot = process.cwd();
  const projectDigest = sha256Json({ name: "adapter-test", canonical_root: projectRoot });
  const input = {
    kind: "plan_request" as const,
    goal: "make a plan",
    system_prompt_id: "aegis.plan-agent-dag@v1" as const,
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
    output_contract_id: "aegis.plan-dag-json@v1",
    bounded_context: authority.bounded_context,
    tool_capability_envelope: authority.tool_capability_envelope,
    working_directory_authority: authority.working_directory_authority,
  };
}

describe("D1 Claude harness adapter boundary", () => {
  afterEach(() => clearInvocationCallRegistryForTests());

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
    expect(registry.enabled_harness_ids()).toEqual(["claude"]);
    expect(registry.get("codex")).toBeNull();
    await registry.invoke(request);
    expect(observed?.cwd).toBe(request.authority.working_directory_authority.cwd);
    expect(observed?.args).toContain("--model");
    expect(observed?.args).toContain("claude-sonnet-4-6");
    expect(observed?.args).toContain("--settings");
    expect(observed?.args).toContain("{}");
    for (const tool of ["Write", "Edit", "NotebookEdit", "Bash", "WebSearch", "WebFetch"]) {
      expect(observed?.args).toContain(tool);
    }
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
});
