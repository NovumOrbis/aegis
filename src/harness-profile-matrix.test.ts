/**
 * V1 Slice 1 — the harness × role × Profile permission mapping and the
 * registry that enforces it. Offline, no process spawned.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentInvocationError,
  bindInvocationAuthorityFromSource,
  catalogIdentityBinding,
  clearInvocationCallRegistryForTests,
  createBoundedContext,
  createNoToolCapabilityEnvelope,
  createToolCapabilityEnvelope,
  createWorkingDirectoryAuthority,
  sha256Json,
  validateInvocationAuthority,
  type AgentInvocation,
  type AlphaHarnessId,
  type AlphaRole,
} from "./agent-invocation.js";
import { createEmptyRoleContext, roleContextManifestDigest } from "./claude-code-adapter.js";
import { HarnessAdapterRegistry } from "./harness-adapter.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";
import { PLAN_AGENT_ROLE_CONTRACT, PLAN_AGENT_SYSTEM_PROMPT_ID } from "./planner-contract.js";
import {
  HARNESS_PROFILE_SUPPORT,
  HARNESS_QUALIFICATION,
  admitHarnessGrant,
  grantForEnvelope,
  grantForRequiredCapabilities,
} from "./execution-profile.js";

describe("execution profile derivation", () => {
  it.each([
    [[], "text_consult"],
    [["fileRead"], "review"],
    [["fileRead", "fileWrite"], "implement"],
    [["fileWrite"], "implement"],
    [["fileRead", "shell"], "project_check"],
    [["fileWrite", "shell"], "project_check"],
  ] as const)("required capabilities %j are the %s profile", (required, profile) => {
    expect(grantForRequiredCapabilities(required).profile).toBe(profile);
  });

  it("flags network, git and capabilities no profile can express", () => {
    expect(grantForRequiredCapabilities(["network"])).toMatchObject({ profile: "text_consult", network: true });
    expect(grantForRequiredCapabilities(["gitOps"])).toMatchObject({ gitOps: true });
    expect(grantForRequiredCapabilities(["provider", "harness", "delegatedAgent"]).unsupported).toEqual(["provider", "harness", "delegatedAgent"]);
  });

  it("derives the profile from the sealed tool envelope", () => {
    expect(grantForEnvelope(createNoToolCapabilityEnvelope()).profile).toBe("text_consult");
    expect(grantForEnvelope(createToolCapabilityEnvelope({ allowedTools: ["Read", "Grep"] })).profile).toBe("review");
    expect(grantForEnvelope(createToolCapabilityEnvelope({ allowedTools: ["Read", "Edit"], fileWrite: "node_policy" })).profile).toBe("implement");
    expect(grantForEnvelope(createToolCapabilityEnvelope({ allowedTools: ["Bash"], shell: "node_policy" })).profile).toBe("project_check");
    expect(grantForEnvelope(createToolCapabilityEnvelope({ allowedTools: ["WebSearch"], network: "node_policy" }))).toMatchObject({ profile: "text_consult", network: true });
  });
});

describe("harness × role × profile support", () => {
  it("Claude Code serves every role and profile; Codex and DeepSeek only the text worker", () => {
    expect(HARNESS_PROFILE_SUPPORT.claude.profiles).toEqual(["text_consult", "review", "implement", "project_check"]);
    expect(HARNESS_PROFILE_SUPPORT.claude.roles).toEqual(["spec_agent", "plan_agent", "task_executor", "audit_judge"]);
    for (const harness of ["codex", "deepseek-acp"] as const) {
      expect(HARNESS_PROFILE_SUPPORT[harness].roles).toEqual(["task_executor"]);
      expect(HARNESS_PROFILE_SUPPORT[harness].profiles).toEqual(["text_consult"]);
    }
  });

  it.each(["codex", "deepseek-acp"] as const)("%s is admitted for text_consult only and never downgrades", (harness) => {
    expect(admitHarnessGrant(harness, "task_executor", grantForRequiredCapabilities([]))).toEqual({ ok: true, profile: "text_consult" });
    for (const required of [["fileRead"], ["fileWrite"], ["shell"]] as const) {
      const admission = admitHarnessGrant(harness, "task_executor", grantForRequiredCapabilities(required));
      expect(admission.ok).toBe(false);
      if (!admission.ok) expect(admission.reason).toMatch(/text-only and cannot hold a tool grant/);
    }
    for (const required of [["network"], ["gitOps"]] as const) {
      expect(admitHarnessGrant(harness, "task_executor", grantForRequiredCapabilities(required)).ok).toBe(false);
    }
    expect(admitHarnessGrant(harness, "task_executor", grantForRequiredCapabilities(["provider"])).ok).toBe(false);
    for (const role of ["spec_agent", "plan_agent", "audit_judge"] as const) {
      const admission = admitHarnessGrant(harness, role, grantForRequiredCapabilities([]));
      expect(admission).toMatchObject({ ok: false });
    }
  });

  it("Claude Code admits every profile, network and git grants included", () => {
    for (const required of [[], ["fileRead"], ["fileWrite"], ["shell"], ["network"], ["gitOps"]] as const) {
      expect(admitHarnessGrant("claude", "task_executor", grantForRequiredCapabilities(required)).ok).toBe(true);
    }
  });
});

describe("registry refuses a role a harness does not serve", () => {
  afterEach(() => clearInvocationCallRegistryForTests());

  function planAuthorityFor(harness: AlphaHarnessId): AgentInvocation {
    const projectRoot = process.cwd();
    const projectDigest = sha256Json({ name: "profile-matrix", canonical_root: projectRoot });
    const input = {
      kind: "plan_request" as const,
      goal: "make a plan",
      system_prompt_id: PLAN_AGENT_SYSTEM_PROMPT_ID,
      role_contract: PLAN_AGENT_ROLE_CONTRACT,
    };
    const context = createBoundedContext({ goal: input.goal }, 4096);
    const cwd = createEmptyRoleContext("aegis-profile-matrix-");
    const workingDirectory = createWorkingDirectoryAuthority({
      kind: "empty_role_context",
      cwd,
      projectIdentityDigest: projectDigest,
      contextManifestDigest: roleContextManifestDigest(cwd),
      claudeMdPolicy: "reject_on_ancestry",
    });
    const now = new Date();
    const authority = bindInvocationAuthorityFromSource({
      run_id: "run_profile_matrix",
      execution_id: "exec_profile_matrix",
      role: "plan_agent" satisfies AlphaRole,
      project_identity: { name: "profile-matrix", canonical_root: projectRoot, identity_digest: projectDigest },
      policy_source_identity: { path: `${projectRoot}/policy.json`, present: false, sha256: null, signature: "absent" },
      catalog_identity: catalogIdentityBinding(),
      assignment_digest: sha256Json({ harness }),
      harness_id_bound: harness,
      model_id_bound: "some-model",
      model_tier_bound: "sonnet",
      invocation_profile_id: "aegis:invocation-profile:default@v1",
      approved_executor: resolveLocalExecutorIdentity({ command: process.execPath }),
      source_binding: { kind: "pre_graph_role", role_invocation_decision_id: "rid_x", call_index: 1, max_calls: 1 },
      input,
      context,
      working_directory: workingDirectory,
      tool_capability_envelope: createNoToolCapabilityEnvelope(),
      call_index: 1,
      max_calls: 1,
      expires_at: new Date(now.getTime() + 60_000).toISOString(),
      now,
    });
    return {
      authority,
      input,
      output_contract_id: PLAN_AGENT_ROLE_CONTRACT.contract_id,
      bounded_context: authority.bounded_context,
      tool_capability_envelope: authority.tool_capability_envelope,
      working_directory_authority: authority.working_directory_authority,
    };
  }

  it("lists exactly the three harnesses, closed", () => {
    const registry = new HarnessAdapterRegistry();
    expect(registry.enabled_harness_ids()).toEqual(["claude", "codex", "deepseek-acp"]);
    expect(registry.get("deepseek-acp")?.identity.adapter_id).toBe("deepseek-acp-adapter@v1");
    expect(registry.get("deepseek-acp")?.capabilities.supported_roles).toEqual(["task_executor"]);
    expect(registry.get("gemini")).toBeNull();
  });

  it.each(["codex", "deepseek-acp"] as const)("a Planner authority bound to %s is invalid and never dispatched", async (harness) => {
    const request = planAuthorityFor(harness);
    expect(validateInvocationAuthority(request.authority)).toMatchObject({ ok: false, code: "HARNESS_ID_MISMATCH" });
    await expect(new HarnessAdapterRegistry().invoke(request)).rejects.toMatchObject({
      name: "AgentInvocationError", code: "HARNESS_ID_MISMATCH",
    });
  });

  it("an unknown harness id has no adapter", async () => {
    const request = planAuthorityFor("claude");
    const forged = { ...request, authority: { ...request.authority, harness_id_bound: "gemini" as unknown as AlphaHarnessId } };
    await expect(new HarnessAdapterRegistry().invoke(forged)).rejects.toBeInstanceOf(AgentInvocationError);
  });
});


describe("qualification state is stated, never assumed", () => {
  it("no harness is registered as really qualified, and every unserved Profile has a reason", () => {
    for (const harness of ["claude", "codex", "deepseek-acp"] as const) {
      expect(HARNESS_QUALIFICATION[harness].realQualification).toBe("pending");
      const served = HARNESS_PROFILE_SUPPORT[harness].profiles;
      for (const profile of ["text_consult", "review", "implement", "project_check"] as const) {
        const reason = HARNESS_QUALIFICATION[harness].blockedProfiles[profile];
        // A Profile is either served here or carries the reason it is not — except Claude Code's
        // offline-served Profiles, which carry none, and DeepSeek's Text/Consult, which is served
        // only for the offline fixture and says so.
        if (!served.includes(profile)) expect((reason ?? "").length, `${harness}/${profile}`).toBeGreaterThan(40);
        if (served.includes(profile) && harness !== "deepseek-acp") expect(reason).toBeUndefined();
      }
    }
    expect(JSON.stringify(HARNESS_QUALIFICATION)).not.toMatch(/"real"|qualified"/);
  });

  it("a refusal names the missing enforcement, not just the table", () => {
    const codexImplement = admitHarnessGrant("codex", "task_executor", grantForRequiredCapabilities(["fileWrite"]));
    expect(codexImplement).toMatchObject({ ok: false });
    if (!codexImplement.ok) {
      expect(codexImplement.reason).toMatch(/text-only and cannot hold a tool grant/);
      expect(codexImplement.reason).toMatch(/wired but disabled until a real run verifies it/);
      expect(codexImplement.reason).toMatch(/silently reverts Codex to the legacy sandbox/);
    }
    const dsReview = admitHarnessGrant("deepseek-acp", "task_executor", grantForRequiredCapabilities(["fileRead"]));
    if (!dsReview.ok) {
      expect(dsReview.reason).toMatch(/dsh-v0\.2\.1-rc\.3/);
      expect(dsReview.reason).toMatch(/reads and network access are not confined by its sandbox/);
    }
  });
});
