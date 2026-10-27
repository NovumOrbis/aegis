/**
 * Codex native Review / Implement (V1 Slice 3) — WIRED BUT DISABLED. These tests pin the launch
 * configuration, the enforced catalog, the transcript rules and the refusals, and show with a
 * test-only substitute for the profile table that the dispatch path is complete. With the real
 * table, every native dispatch is refused; that is asserted too. Fixture processes only: nothing
 * here shows that a real Codex honours a permission profile.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Test-only substitute: native Codex Profiles enabled. Nothing in production can do this.
vi.mock("./execution-profile.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./execution-profile.js")>();
  return {
    ...original,
    admitHarnessGrant: (harness: string, role: string, grant: { profile: string }) =>
      process.env.AEGIS_TEST_ENABLE_CODEX_NATIVE === "1" && harness === "codex" && role === "task_executor" &&
      (grant.profile === "review" || grant.profile === "implement") &&
      !(grant as unknown as { network: boolean }).network && !(grant as unknown as { gitOps: boolean }).gitOps &&
      !(grant as unknown as { unsupported: unknown[] }).unsupported.length
        ? { ok: true, profile: grant.profile }
        : (original.admitHarnessGrant as (...a: unknown[]) => unknown)(harness, role, grant),
  };
});

import {
  bindInvocationAuthorityFromSource,
  catalogIdentityBinding,
  clearInvocationCallRegistryForTests,
  createBoundedContext,
  createToolCapabilityEnvelope,
  createWorkingDirectoryAuthority,
  sha256Json,
  type AgentInvocation,
} from "./agent-invocation.js";
import { createEmptyRoleContext, roleContextManifestDigest } from "./claude-code-adapter.js";
import {
  buildCodexNativeExecArgs,
  codexNativePermissionName,
  codexPermissionOverrides,
  codexPermissionProfileToml,
  codexProjectConfigAncestor,
} from "./codex-native-profile.js";
import { parseCodexTranscript, CodexCliAdapter } from "./codex-cli-adapter.js";
import {
  codexNativeCatalogProblem,
  enforcedCodexNativeCatalogEntry,
  isEnforcedCodexNativeCatalogEntry,
  type CodexVerifiedRecord,
} from "./codex-model-catalog.js";
import { computePlanHash } from "./decision-store.js";
import type { DAGPlan } from "./decomposer.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";
import { HarnessAdapterRegistry } from "./harness-adapter.js";
import { evaluatePolicyWithConfig, type PolicyConfig } from "./policy-gate.js";
import { codexTextTranscript, createNativeCodexFixture, syntheticCodexModelInfo, type NativeCodexFixture } from "./test-support/native-codex-fixture.js";
import { cleanupTestAuthorities, persistTestAuthority } from "./test-authority-fixtures.js";

const MODEL = "gpt-5-codex";
const verifiedWith = (modelInfo: Record<string, unknown>, sha = "a".repeat(64)): CodexVerifiedRecord => ({ executableSha256: sha, modelInfo });
const jsonl = (events: unknown[]) => events.map((e) => JSON.stringify(e)).join("\n") + "\n";

/** The inline TOML tables this module emits, read as JSON (bare keys quoted, `=` as `:`). */
function readInlineToml(toml: string): any {
  return JSON.parse(toml.replace(/([{,])([A-Za-z0-9_-]+)=/g, '$1"$2":').replace(/(":(?:[^"]|\\")*?")=/g, "$1:").replace(/"=/g, '":'));
}

describe("permission profile configuration", () => {
  it.each(["review", "implement"] as const)("the %s profile confines reads to the workspace and grants no network", (profile) => {
    const table = readInlineToml(codexPermissionProfileToml(profile));
    const p = table[codexNativePermissionName(profile)];
    expect(p.extends).toBe(profile === "implement" ? ":workspace" : ":read-only");
    expect(p.network).toEqual({ enabled: false });
    // The documented read-confinement example: root denied, minimal runtime paths readable.
    expect(p.filesystem[":root"]).toBe("deny");
    expect(p.filesystem[":minimal"]).toBe("read");
    expect(p.filesystem[":tmpdir"]).toBe("deny");
    expect(p.filesystem[":slash_tmp"]).toBe("deny");
    const workspace = p.filesystem[":workspace_roots"];
    expect(workspace["."]).toBe(profile === "implement" ? "write" : "read");
    expect(workspace["**/*.env"]).toBe("deny");
    expect(workspace[".git"]).toBe("read");
    expect(workspace[".codex"]).toBe("read");
    if (profile === "review") expect(JSON.stringify(p)).not.toContain('"write"');
    expect(JSON.stringify(p)).not.toContain("danger");
  });

  it("selects the profile by name and is one single-line value per override", () => {
    const [selector, table] = codexPermissionOverrides("implement") as [string, string];
    expect(selector).toBe('default_permissions="aegis-implement"');
    expect(table.startsWith("permissions={aegis-implement={")).toBe(true);
    for (const value of [selector, table]) expect(value).not.toContain("\n");
  });
});

describe("native argv", () => {
  const args = buildCodexNativeExecArgs("implement", "PROMPT", MODEL, "/work", "/cat.json");
  const overrides = args.flatMap((a, i) => (args[i - 1] === "-c" ? [a] : []));
  const disabled = args.flatMap((a, i) => (args[i - 1] === "--disable" ? [a] : []));

  it("never mixes the legacy sandbox with a permission profile", () => {
    for (const flag of ["--sandbox", "-s", "--full-auto", "--dangerously-bypass-approvals-and-sandbox"]) expect(args).not.toContain(flag);
    expect(overrides.some((o) => o.startsWith("sandbox_mode"))).toBe(false);
    expect(overrides).toContain('default_permissions="aegis-implement"');
    expect(args).toContain("--ignore-user-config");
    expect(args).toContain("--ignore-rules");
    expect(JSON.stringify(args)).not.toContain("danger-full-access");
  });
  it("keeps the command tool on (it is how Codex reads and edits) and every other surface off", () => {
    expect(disabled).not.toContain("shell_tool");
    expect(disabled).not.toContain("unified_exec");
    for (const f of ["view_image", "multi_agent", "apps", "plugins", "browser_use", "computer_use", "image_generation", "hooks"]) expect(disabled).toContain(f);
    expect(overrides).toEqual(expect.arrayContaining(['web_search="disabled"', 'approval_policy="never"', "mcp_servers={}"]));
    expect(overrides.find((o) => o.startsWith("model_catalog_json="))).toBe('model_catalog_json="/cat.json"');
  });
  it("binds the working directory, model and prompt, and offers one MCP server only when given a delegation surface", () => {
    expect(args[args.indexOf("-C") + 1]).toBe("/work");
    expect(args[args.indexOf("-m") + 1]).toBe(MODEL);
    expect(args.slice(-2)).toEqual(["--", "PROMPT"]);
    const surface = { serverName: "aegis", toolName: "aegis_delegate", parentInvocationCallId: "inv", command: "/usr/bin/node", args: ["/b.js"] } as const;
    const withMcp = buildCodexNativeExecArgs("review", "P", MODEL, "/w", "/c.json", surface).flatMap((a, i, all) => (all[i - 1] === "-c" ? [a] : []));
    expect(withMcp).toContain('mcp_servers={aegis={command="/usr/bin/node",args=["/b.js"]}}');
    expect(withMcp).not.toContain("mcp_servers={}");
  });
});

describe("enforced native catalog entries", () => {
  const info = syntheticCodexModelInfo(MODEL);
  it("review keeps the command tool and drops the edit tool; implement keeps both; everything else is off", () => {
    const review = enforcedCodexNativeCatalogEntry(verifiedWith(info), MODEL, "review");
    expect(review).toMatchObject({ slug: MODEL, shell_type: "shell_command", apply_patch_tool_type: null, supports_search_tool: false, tool_mode: null, multi_agent_version: null, experimental_supported_tools: [], node_repl_disabled: true });
    const implement = enforcedCodexNativeCatalogEntry(verifiedWith(info), MODEL, "implement");
    expect(implement).toMatchObject({ shell_type: "shell_command", apply_patch_tool_type: "freeform", supports_search_tool: false, tool_mode: null });
    expect(isEnforcedCodexNativeCatalogEntry(review, MODEL, "review")).toBe(true);
    expect(isEnforcedCodexNativeCatalogEntry(implement, MODEL, "implement")).toBe(true);
  });
  it("an entry cannot be read as another Profile's, and a loosened entry is rejected", () => {
    const review = enforcedCodexNativeCatalogEntry(verifiedWith(info), MODEL, "review");
    const implement = enforcedCodexNativeCatalogEntry(verifiedWith(info), MODEL, "implement");
    expect(isEnforcedCodexNativeCatalogEntry(review, MODEL, "implement")).toBe(false);
    expect(isEnforcedCodexNativeCatalogEntry(implement, MODEL, "review")).toBe(false);
    for (const loosened of [{ tool_mode: "code_mode" }, { supports_search_tool: true }, { multi_agent_version: "v2" }, { experimental_supported_tools: ["clock"] }, { shell_type: "disabled" }, { slug: "other" }]) {
      expect(isEnforcedCodexNativeCatalogEntry({ ...implement, ...loosened }, MODEL, "implement")).toBe(false);
    }
  });
  it("refuses an operator ModelInfo that cannot back the Profile", () => {
    expect(codexNativeCatalogProblem(verifiedWith({ ...info, shell_type: "disabled" }), MODEL, "review")).toMatch(/no command tool/);
    expect(codexNativeCatalogProblem(verifiedWith({ ...info, apply_patch_tool_type: null }), MODEL, "implement")).toMatch(/no apply_patch tool/);
    expect(codexNativeCatalogProblem(verifiedWith({ ...info, apply_patch_tool_type: null }), MODEL, "review")).toBeNull();
    expect(codexNativeCatalogProblem(verifiedWith(syntheticCodexModelInfo("other")), MODEL, "review")).toMatch(/not the bound model/);
    expect(() => enforcedCodexNativeCatalogEntry(verifiedWith({ ...info, shell_type: undefined }), MODEL, "review")).toThrow(/no command tool/);
  });
});

describe("native transcript rules", () => {
  const withItem = (item: Record<string, unknown>) => jsonl([{ type: "item.completed", item }, ...codexTextTranscript("done")]);
  const command = { id: "c", type: "command_execution", command: "cat range.js", status: "completed" };
  const change = { id: "f", type: "file_change", changes: [{ path: "range.js", kind: "update" }], status: "completed" };
  it("tolerates command execution under both Profiles, and a file change only under implement", () => {
    expect(parseCodexTranscript(withItem(command), { native: "review" }).output).toBe("done");
    expect(parseCodexTranscript(withItem(command), { native: "implement" }).output).toBe("done");
    expect(parseCodexTranscript(withItem(change), { native: "implement" }).output).toBe("done");
    expect(() => parseCodexTranscript(withItem(change), { native: "review" })).toThrow(/file_change item in a no-tool worker/);
  });
  it("a text-only call still tolerates neither", () => {
    expect(() => parseCodexTranscript(withItem(command))).toThrow(/command_execution item/);
    expect(() => parseCodexTranscript(withItem(change), { delegation: true })).toThrow(/file_change item/);
  });
  it("web search, delegation to other agents and other MCP tools stay failures under a native Profile", () => {
    for (const item of [{ id: "w", type: "web_search" }, { id: "m", type: "mcp_tool_call", server: "x", tool: "y" }, { id: "k", type: "collab_tool_call" }]) {
      expect(() => parseCodexTranscript(withItem(item), { native: "implement" })).toThrow(/in a no-tool worker/);
    }
  });
});

describe("a project .codex layer blocks native dispatch", () => {
  const roots: string[] = [];
  afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
  const tmp = () => { const d = realpathSync(mkdtempSync(join(tmpdir(), "aegis-codexcfg-"))); roots.push(d); return d; };
  it("finds .codex in the working directory and in an ancestor, and none otherwise", () => {
    const root = tmp();
    const nested = join(root, "a", "b");
    mkdirSync(nested, { recursive: true });
    expect(codexProjectConfigAncestor(nested)).toBeNull();
    mkdirSync(join(root, ".codex"));
    expect(codexProjectConfigAncestor(nested)).toBe(join(root, ".codex"));
    mkdirSync(join(nested, ".codex"));
    expect(codexProjectConfigAncestor(nested)).toBe(join(nested, ".codex"));
  });
});

describe("PolicyGate and dispatch", () => {
  afterEach(() => { delete process.env.AEGIS_TEST_ENABLE_CODEX_NATIVE; clearInvocationCallRegistryForTests(); cleanupTestAuthorities(); });

  const plan = (required: string[], type: "test" | "implement" = "test"): DAGPlan => ({
    planVersion: 3, goal: "native codex", risk_level: "L2",
    nodes: [{ id: "n1", name: "n1", description: "d", type, depends_on: [], risk_level: "L2", estimated_tokens: 10, required_capabilities: required as never }],
  } as DAGPlan);
  const config = (sha = "a".repeat(64)): PolicyConfig => ({ harness: "codex", codexModel: MODEL, codexVerified: verifiedWith(syntheticCodexModelInfo(MODEL), sha) });

  it("with the real profile table a native Codex node is refused at the decision, with the missing verification named", () => {
    for (const required of [["fileRead"], ["fileRead", "fileWrite"]]) {
      expect(() => evaluatePolicyWithConfig(plan(required, required.length > 1 ? "implement" : "test"), config()))
        .toThrow(/text-only and cannot hold a tool grant.*wired but disabled until a real run verifies it/s);
    }
  });

  it("with native Profiles enabled (test substitute) the decision carries the enforced entry for each Profile", () => {
    process.env.AEGIS_TEST_ENABLE_CODEX_NATIVE = "1";
    const review = evaluatePolicyWithConfig(plan(["fileRead"]), config());
    expect(Object.keys(review.codexWorker!.nativeCatalogEntries!)).toEqual(["review"]);
    expect(isEnforcedCodexNativeCatalogEntry(review.codexWorker!.nativeCatalogEntries!["review"], MODEL, "review")).toBe(true);
    const implement = evaluatePolicyWithConfig(plan(["fileRead", "fileWrite"], "implement"), config());
    expect(Object.keys(implement.codexWorker!.nativeCatalogEntries!)).toEqual(["implement"]);
  });

  it("an operator ModelInfo with no command tool cannot back a native node, even when enabled", () => {
    process.env.AEGIS_TEST_ENABLE_CODEX_NATIVE = "1";
    expect(() => evaluatePolicyWithConfig(plan(["fileRead"]), { ...config(), codexVerified: verifiedWith({ ...syntheticCodexModelInfo(MODEL), shell_type: "disabled" }) }))
      .toThrow(/no command tool/);
  });

  it("a text-only decision carries no native entry at all (its identity is unchanged)", () => {
    const text = evaluatePolicyWithConfig(plan([]), config());
    expect(text.codexWorker).toBeDefined();
    expect(text.codexWorker).not.toHaveProperty("nativeCatalogEntries");
  });

  describe("the adapter, end to end against the fixture", () => {
    let fixture: NativeCodexFixture;
    afterEach(() => fixture?.cleanup());

    function request(profile: "review" | "implement", cwd = createEmptyRoleContext("aegis-codexnative-"), withNativeEntry = true): { request: AgentInvocation; workerAuthority: { projectContext: any; runId: string } } {
      fixture = createNativeCodexFixture();
      const identity = resolveLocalExecutorIdentity({ command: fixture.executable });
      const required = profile === "implement" ? ["fileRead", "fileWrite"] : ["fileRead"];
      const dag = plan(required, profile === "implement" ? "implement" : "test");
      const entries = { [profile]: enforcedCodexNativeCatalogEntry(verifiedWith(syntheticCodexModelInfo(MODEL), identity.contentSha256), MODEL, profile) };
      const root = process.cwd();
      const projectIdentity = { name: "codex-native", canonical_root: root, identity_digest: sha256Json({ name: "codex-native", canonical_root: root }) };
      const policy = { allowFileWrite: profile === "implement", allowShell: false, allowNetwork: false, allowGitOps: false };
      const decision = {
        executionId: `exec_codex_native_${profile}`, riskLevel: "L2", autoExecute: true, maxConcurrency: 1,
        nodes: { n1: { nodeId: "n1", nodeType: dag.nodes[0]!.type, effectiveRisk: "L2", allowFileWrite: policy.allowFileWrite, allowShell: false, allowNetwork: false, allowGitOps: false,
          requireHumanApproval: false, modelTier: "sonnet", harness: "codex", provider: null, modelId: MODEL, provenance: {} } },
        requireExecutionApproval: false, executor: "claude", rationale: "native codex test", decidedAt: new Date().toISOString(),
        projectIdentity: { name: projectIdentity.name, canonicalRoot: root },
        policySource: { path: `${root}/policy.json`, present: false, sha256: null, signature: "absent" }, providerEndpoints: {},
        decisionId: "unsealed", planHash: computePlanHash(dag),
        approvedExecutor: resolveLocalExecutorIdentity({ command: process.execPath }), approvedCodexExecutor: identity,
        codexWorker: { executableSha256: identity.contentSha256, catalogEntry: enforcedTextEntry(identity.contentSha256), ...(withNativeEntry ? { nativeCatalogEntries: entries } : {}) },
      } as never;
      const persisted = persistTestAuthority(decision, dag, "aegis-codexnative-authority-");
      const input = {
        kind: "worker_node_round" as const, node_id: "n1", node_type: dag.nodes[0]!.type, required_capabilities: required as never,
        authoritative_goal: dag.goal, node_description: "native", context_prompt: "read the workspace", round_index: 1,
      };
      const authority = bindInvocationAuthorityFromSource({
        run_id: persisted.runId, execution_id: `exec_codex_native_${profile}`, role: "task_executor", project_identity: projectIdentity,
        policy_source_identity: { path: `${root}/policy.json`, present: false, sha256: null, signature: "absent" },
        catalog_identity: catalogIdentityBinding(), assignment_digest: sha256Json({ native: profile }),
        harness_id_bound: "codex", model_id_bound: MODEL, model_tier_bound: "sonnet", invocation_profile_id: "aegis:invocation-profile:default@v1",
        approved_executor: identity,
        source_binding: { kind: "node_policy", policy_decision_id: persisted.decision.decisionId, node_id: "n1", node_type: input.node_type, required_capabilities: required as never,
          policy_capabilities: policy, plan_hash: computePlanHash(persisted.plan)!, decision_id: persisted.decision.decisionId, call_index: 1, max_calls: 1 },
        input, context: createBoundedContext({ native: profile }, 4096),
        working_directory: createWorkingDirectoryAuthority({ kind: "worker_workspace", cwd, projectIdentityDigest: projectIdentity.identity_digest, contextManifestDigest: roleContextManifestDigest(cwd), claudeMdPolicy: "reject_on_ancestry" }),
        tool_capability_envelope: createToolCapabilityEnvelope({
          allowedTools: profile === "implement" ? ["Read", "Write", "Edit"] : ["Read"],
          ...(profile === "implement" ? { fileWrite: "node_policy" as const } : {}),
        }),
        call_index: 1, max_calls: 1, expires_at: new Date(Date.now() + 60_000).toISOString(),
        authoritative_plan: persisted.plan, authoritative_decision: persisted.decision,
      });
      return {
        request: { authority, input, output_contract_id: "aegis.worker-output@existing", bounded_context: authority.bounded_context, tool_capability_envelope: authority.tool_capability_envelope, working_directory_authority: authority.working_directory_authority },
        workerAuthority: { projectContext: persisted.projectContext, runId: persisted.runId },
      };
    }
    const enforcedTextEntry = (sha: string) => {
      void sha;
      return { ...syntheticCodexModelInfo(MODEL), apply_patch_tool_type: null, shell_type: "disabled", experimental_supported_tools: [], supports_search_tool: false, tool_mode: null, multi_agent_version: null, node_repl_disabled: true, slug: MODEL };
    };
    const answer = (...events: unknown[]) => fixture.respondEvents([{ type: "thread.started", thread_id: "t" }, { type: "turn.started" }, ...events,
      { type: "item.completed", item: { id: "m", type: "agent_message", text: "Reviewed the workspace; all checks pass." } }, { type: "turn.completed", usage: { input_tokens: 5, output_tokens: 3 } }]);

    it("refuses a native call while the profile table has not enabled it, spawning nothing", async () => {
      const { request: r, workerAuthority } = request("review");
      await expect(new HarnessAdapterRegistry().invoke(r, workerAuthority)).rejects.toMatchObject({ code: "TOOL_ENVELOPE_MISMATCH" });
      expect(fixture.callCount()).toBe(0);
    });

    it.each(["review", "implement"] as const)("runs a native %s call with the permission profile, the enforced catalog and no sandbox flag", async (profile) => {
      process.env.AEGIS_TEST_ENABLE_CODEX_NATIVE = "1";
      const { request: r, workerAuthority } = request(profile);
      answer({ type: "item.completed", item: { id: "c", type: "command_execution", command: "cat range.js", status: "completed" } },
        ...(profile === "implement" ? [{ type: "item.completed", item: { id: "f", type: "file_change", changes: [{ path: "range.js", kind: "update" }], status: "completed" } }] : []));
      const result = await new HarnessAdapterRegistry().invoke(r, workerAuthority);
      expect(result.output).toContain("all checks pass");
      expect(result.harness_id_bound).toBe("codex");
      const argv = fixture.argv(0);
      expect(argv).not.toContain("--sandbox");
      const overrides = argv.flatMap((a, i) => (argv[i - 1] === "-c" ? [a] : []));
      expect(overrides).toContain(`default_permissions="aegis-${profile}"`);
      expect(overrides.find((o) => o.startsWith("permissions="))).toBe(`permissions=${codexPermissionProfileToml(profile)}`);
      const catalog = fixture.catalog(0) as { models: Array<Record<string, unknown>> };
      expect(isEnforcedCodexNativeCatalogEntry(catalog.models[0], MODEL, profile)).toBe(true);
      expect(argv.flatMap((a, i) => (argv[i - 1] === "--disable" ? [a] : []))).not.toContain("shell_tool");
    });

    it("a native review call that reports a file change fails closed", async () => {
      process.env.AEGIS_TEST_ENABLE_CODEX_NATIVE = "1";
      const { request: r, workerAuthority } = request("review");
      answer({ type: "item.completed", item: { id: "f", type: "file_change", changes: [{ path: "x", kind: "add" }], status: "completed" } });
      await expect(new HarnessAdapterRegistry().invoke(r, workerAuthority)).rejects.toMatchObject({ code: "TOOL_ENVELOPE_MISMATCH" });
    });

    it("is not dispatched beside a project .codex config layer", async () => {
      process.env.AEGIS_TEST_ENABLE_CODEX_NATIVE = "1";
      const cwd = createEmptyRoleContext("aegis-codexnative-cfg-");
      mkdirSync(join(cwd, ".codex"));
      writeFileSync(join(cwd, ".codex", "config.toml"), 'sandbox_mode = "danger-full-access"\n');
      const { request: r, workerAuthority } = request("implement", cwd);
      await expect(new CodexCliAdapter().invoke(r, workerAuthority)).rejects.toMatchObject({ code: "WORKING_DIRECTORY_MISMATCH", message: expect.stringMatching(/legacy sandbox/) });
      expect(fixture.callCount()).toBe(0);
    });

    it("a native call whose decision binds no enforced entry for its Profile is refused, spawning nothing", async () => {
      process.env.AEGIS_TEST_ENABLE_CODEX_NATIVE = "1";
      const { request: r, workerAuthority } = request("review", createEmptyRoleContext("aegis-codexnative-"), false);
      await expect(new HarnessAdapterRegistry().invoke(r, workerAuthority)).rejects.toMatchObject({ code: "NO_APPROVED_RUNTIME" });
      expect(fixture.callCount()).toBe(0);
    });
  });
});
