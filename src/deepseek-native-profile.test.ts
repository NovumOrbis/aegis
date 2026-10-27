/**
 * DeepSeek native Review / Implement over ACP (V1 Slice 3) — WIRED BUT DISABLED, like Codex's.
 * Real table and real config: every native or pinned-dsh dispatch is refused (asserted). With a
 * test-only substitute that treats the pinned dsh Profiles as admissible, the complete path runs
 * against a fixture that stands in for dsh: overlay rendered, private DSH_HOME, `--dump-config`
 * preflight checked before any session, ACP tool policy applied. Nothing here shows that a real
 * dsh composes, boots or restricts anything.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ENABLE = "AEGIS_TEST_ENABLE_DSH_NATIVE";
// Test-only substitutes. Nothing in production can do either.
vi.mock("./execution-profile.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./execution-profile.js")>();
  return {
    ...original,
    admitHarnessGrant: (harness: string, role: string, grant: any) =>
      process.env[ENABLE] === "1" && harness === "deepseek-acp" && role === "task_executor" && (grant.profile === "review" || grant.profile === "implement") &&
      !grant.network && !grant.gitOps && !grant.unsupported.length
        ? { ok: true, profile: grant.profile }
        : (original.admitHarnessGrant as (...a: unknown[]) => unknown)(harness, role, grant),
  };
});
const PINNED = /defined from the pinned dsh release/;
vi.mock("./deepseek-acp-config.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./deepseek-acp-config.js")>();
  return {
    ...original,
    deepseekProfileProblem: (...a: Parameters<typeof original.deepseekProfileProblem>) => {
      const problem = original.deepseekProfileProblem(...a);
      return process.env[ENABLE] === "1" && problem !== null && PINNED.test(problem) ? null : problem;
    },
    deepseekRecordProblem: (...a: Parameters<typeof original.deepseekRecordProblem>) => {
      const problem = original.deepseekRecordProblem(...a);
      return process.env[ENABLE] === "1" && problem !== null && PINNED.test(problem) ? null : problem;
    },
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
import { AcpFailure, acpToolAllowed, runAcpTextTurn } from "./deepseek-acp-adapter.js";
import { DEEPSEEK_TEXT_PROFILES } from "./deepseek-acp-config.js";
import { computePlanHash } from "./decision-store.js";
import type { DAGPlan } from "./decomposer.js";
import { DSH_PROFILES, dshProfileId, type DshProfile } from "./dsh-profile.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";
import { HarnessAdapterRegistry } from "./harness-adapter.js";
import { evaluatePolicyWithConfig, type PolicyConfig } from "./policy-gate.js";
import { createDelegatingDeepseekFixture, type DelegatingDeepseekFixture } from "./test-support/delegating-fixtures.js";
import { baseRows, composedDump, createFakeDshPackage, dumpText, type FakeDshPackage } from "./test-support/dsh-dump.js";
import { createNativeDeepseekFixture, ACP_ID } from "./test-support/native-deepseek-fixture.js";
import { cleanupTestAuthorities, persistTestAuthority } from "./test-authority-fixtures.js";

const MODEL = "deepseek-v4-flash";

describe("the ACP tool policy", () => {
  const roots: string[] = [];
  afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
  const workspace = (): string => { const d = realpathSync(mkdtempSync(join(tmpdir(), "aegis-acp-ws-"))); roots.push(d); return d; };
  const call = (kind: unknown, ...paths: unknown[]) => ({ kind, locations: paths.map((path) => ({ path })) });

  it("allows an allowed kind whose every location is inside the workspace, including a file not yet created", () => {
    const ws = workspace();
    mkdirSync(join(ws, "src"));
    const policy = { kinds: ["read", "search", "edit"], workspace: ws };
    expect(acpToolAllowed(call("read", join(ws, "src")), policy)).toBe(true);
    expect(acpToolAllowed(call("edit", join(ws, "src", "new-file.ts")), policy)).toBe(true);
    expect(acpToolAllowed(call("edit", join(ws, "src", "a", "b", "c.ts")), policy)).toBe(true);
    expect(acpToolAllowed(call("search", ws, join(ws, "src")), policy)).toBe(true);
  });
  it.each([
    ["a kind the Profile does not allow", (ws: string) => call("execute", ws)],
    ["fetch", (ws: string) => call("fetch", ws)],
    ["delete", (ws: string) => call("delete", join(ws, "x"))],
    ["an unknown kind", (ws: string) => call("other", ws)],
    ["no kind", (ws: string) => ({ locations: [{ path: ws }] })],
    ["no locations (scope cannot be checked)", () => ({ kind: "read" })],
    ["an empty location list", () => ({ kind: "read", locations: [] })],
    ["a path outside the workspace", () => call("read", "/etc/passwd")],
    ["a .. escape", (ws: string) => call("read", `${ws}/../outside.txt`)],
    ["a sibling directory sharing the prefix", (ws: string) => call("read", `${ws}-evil/x`)],
    ["a relative path", () => call("read", "src/a.ts")],
    ["a non-string path", () => call("read", 3)],
    ["one bad location among good ones", (ws: string) => call("read", join(ws, "ok"), "/etc/hosts")],
  ])("refuses %s", (_name, make) => {
    const ws = workspace();
    expect(acpToolAllowed(make(ws) as Record<string, unknown>, { kinds: ["read", "search", "edit"], workspace: ws })).toBe(false);
  });
  it("a symlink inside the workspace that points out of it is refused", () => {
    const ws = workspace();
    const outside = workspace();
    symlinkSync(outside, join(ws, "escape"));
    expect(acpToolAllowed(call("read", join(ws, "escape", "secret.txt")), { kinds: ["read"], workspace: ws })).toBe(false);
    expect(acpToolAllowed(call("edit", join(ws, "escape", "new.txt")), { kinds: ["edit"], workspace: ws })).toBe(false);
  });
  describe("the shape real dsh rc.3 announced (kind other, name in title, arguments in rawInput)", () => {
    const dsh = (title: string, rawInput: unknown) => ({ kind: "other", title, rawInput, status: "in_progress" });
    const review = (ws: string) => ({ kinds: DSH_PROFILES.review.acpToolKinds, tools: DSH_PROFILES.review.acpToolNames, workspace: ws });
    const implement = (ws: string) => ({ kinds: DSH_PROFILES.implement.acpToolKinds, tools: DSH_PROFILES.implement.acpToolNames, workspace: ws });

    it("allows a read by relative or absolute path inside the workspace", () => {
      const ws = workspace();
      expect(acpToolAllowed(dsh("read", { file_path: "notes.txt" }), review(ws))).toBe(true);
      expect(acpToolAllowed(dsh("read", { file_path: join(ws, "src", "a.ts") }), review(ws))).toBe(true);
      expect(acpToolAllowed(dsh("grep", { pattern: "TODO", path: "src" }), review(ws))).toBe(true);
      expect(acpToolAllowed(dsh("glob", { pattern: "**/*.ts" }), review(ws))).toBe(true);
    });
    it.each([
      ["a read of a file outside the workspace", (ws: string) => dsh("read", { file_path: join(ws, "..", "outside.txt") })],
      ["an absolute path elsewhere", () => dsh("read", { file_path: "/etc/hosts" })],
      ["a read with no file_path", () => dsh("read", {})],
      ["a non-string path", () => dsh("read", { file_path: 3 })],
      ["a path list", () => dsh("read", { file_path: ["a", "b"] })],
      ["a search path outside the workspace", () => dsh("grep", { pattern: "x", path: "/" })],
      ["an absolute glob pattern", () => dsh("glob", { pattern: "/etc/*" })],
      ["a glob that climbs out", () => dsh("glob", { pattern: "../**" })],
      ["a tool that is not allowed (bash)", () => dsh("bash", { command: "id" })],
      ["a tool that is not allowed (web_fetch)", () => dsh("web_fetch", { url: "https://example.com" })],
      ["a call with no rawInput", () => ({ kind: "other", title: "read" })],
      ["a call with no title", () => ({ kind: "other", rawInput: { file_path: "a" } })],
    ])("refuses %s", (_name, make) => {
      const ws = workspace();
      expect(acpToolAllowed(make(ws) as Record<string, unknown>, review(ws))).toBe(false);
    });
    it("a review policy refuses write and edit; an implement policy allows them inside the workspace only", () => {
      const ws = workspace();
      for (const tool of ["write", "edit"]) {
        expect(acpToolAllowed(dsh(tool, { file_path: "hello.txt" }), review(ws))).toBe(false);
        expect(acpToolAllowed(dsh(tool, { file_path: "hello.txt" }), implement(ws))).toBe(true);
        expect(acpToolAllowed(dsh(tool, { file_path: join(ws, "..", "x.txt") }), implement(ws))).toBe(false);
      }
      expect(acpToolAllowed(dsh("read_image", { file_path: "a.png" }), implement(ws))).toBe(false);
    });
    it("a symlink inside the workspace that points out of it is refused", () => {
      const ws = workspace(), outside = workspace();
      symlinkSync(outside, join(ws, "escape"));
      expect(acpToolAllowed(dsh("read", { file_path: "escape/secret.txt" }), review(ws))).toBe(false);
      expect(acpToolAllowed(dsh("write", { file_path: "escape/new.txt" }), implement(ws))).toBe(false);
    });
    it("without tool names the old kind/locations policy still refuses a dsh-shaped call", () => {
      const ws = workspace();
      expect(acpToolAllowed(dsh("read", { file_path: "a" }), { kinds: ["read"], workspace: ws })).toBe(false);
    });
  });
  it("a review policy has no edit kind", () => {
    const ws = workspace();
    expect(acpToolAllowed(call("edit", join(ws, "a")), { kinds: DSH_PROFILES.review.acpToolKinds, workspace: ws })).toBe(false);
    expect(acpToolAllowed(call("edit", join(ws, "a")), { kinds: DSH_PROFILES.implement.acpToolKinds, workspace: ws })).toBe(true);
  });
});

describe("the ACP client under a native tool policy", () => {
  let fixtureDir: ReturnType<typeof createNativeDeepseekFixture> | undefined;
  const roots: string[] = [];
  afterEach(() => { fixtureDir?.cleanup(); fixtureDir = undefined; for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
  const setup = () => {
    fixtureDir = createNativeDeepseekFixture();
    const ws = realpathSync(mkdtempSync(join(tmpdir(), "aegis-acp-native-ws-")));
    roots.push(ws);
    return { fx: fixtureDir, ws, identity: resolveLocalExecutorIdentity({ command: fixtureDir.executable }) };
  };
  const update = (u: Record<string, unknown>) => ({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_fixture", update: u } });
  const toolCall = (id: string, kind: string, path: string) => update({ sessionUpdate: "tool_call", toolCallId: id, title: `${kind} ${path}`, kind, status: "pending", locations: [{ path }] });
  const permission = (id: string, kind: string, path: string) => ({
    jsonrpc: "2.0", id: 900, method: "session/request_permission",
    params: { sessionId: "sess_fixture", toolCall: { toolCallId: id, title: `${kind} ${path}`, kind, locations: [{ path }] },
      options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }] },
  });
  const finish = [update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } }), { jsonrpc: "2.0", id: ACP_ID, result: { stopReason: "end_turn" } }];
  const turn = (ws: string, kinds: readonly string[]) => ({ protocolVersion: 1, cwd: ws, prompt: "p", timeoutMs: 20000, toolPolicy: { kinds, workspace: ws } });
  const failure = async (p: Promise<unknown>): Promise<AcpFailure> => { try { await p; } catch (e) { return e as AcpFailure; } throw new Error("expected a failure"); };

  it("lets an in-workspace read and edit through and grants permission for exactly those calls", async () => {
    const { fx, ws, identity } = setup();
    fx.respondText("x");
    fx.respond("session/prompt", [
      toolCall("r1", "read", join(ws, "a.ts")), permission("r1", "read", join(ws, "a.ts")),
      update({ sessionUpdate: "tool_call_update", toolCallId: "r1", status: "completed" }),
      toolCall("e1", "edit", join(ws, "b.ts")),
      update({ sessionUpdate: "tool_call_update", toolCallId: "e1", status: "completed" }), ...finish,
    ]);
    expect((await runAcpTextTurn(identity, [], turn(ws, DSH_PROFILES.implement.acpToolKinds))).output).toBe("done");
    expect(fx.received(0).find((m) => m["id"] === 900)!["result"]).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
  });
  it.each([
    ["an edit under a review policy", (ws: string) => [toolCall("e1", "edit", join(ws, "b.ts")), ...finish], DSH_PROFILES.review.acpToolKinds, /tool_call in a no-tool worker/],
    ["a command (execute) under any policy", (ws: string) => [toolCall("x1", "execute", ws), ...finish], DSH_PROFILES.implement.acpToolKinds, /tool_call in a no-tool worker/],
    ["a network fetch", (ws: string) => [toolCall("f1", "fetch", ws), ...finish], DSH_PROFILES.implement.acpToolKinds, /tool_call in a no-tool worker/],
    ["a read outside the workspace", () => [toolCall("r1", "read", "/etc/passwd"), ...finish], DSH_PROFILES.review.acpToolKinds, /tool_call in a no-tool worker/],
    ["an update for a call never announced", () => [update({ sessionUpdate: "tool_call_update", toolCallId: "ghost", status: "completed" }), ...finish], DSH_PROFILES.implement.acpToolKinds, /tool_call_update/],
  ])("fails closed on %s", async (_name, script, kinds, message) => {
    const { fx, ws, identity } = setup();
    fx.respondText("x");
    fx.respond("session/prompt", script(ws));
    const f = await failure(runAcpTextTurn(identity, [], turn(ws, kinds)));
    expect(f.code).toBe("TOOL_ENVELOPE_MISMATCH");
    expect(f.message).toMatch(message);
  });
  it("denies permission for an out-of-scope call and fails", async () => {
    const { fx, ws, identity } = setup();
    fx.respondText("x");
    fx.respond("session/prompt", [permission("w1", "edit", "/etc/hosts"), ...finish]);
    const f = await failure(runAcpTextTurn(identity, [], turn(ws, DSH_PROFILES.implement.acpToolKinds)));
    expect(f.code).toBe("TOOL_ENVELOPE_MISMATCH");
    expect(fx.received(0).find((m) => m["id"] === 900)!["result"]).toEqual({ outcome: { outcome: "cancelled" } });
  });
  it("a failing pre-spawn check stops the launch before the process exists", async () => {
    const { fx, ws, identity } = setup();
    fx.respondText("x");
    const f = await failure(runAcpTextTurn(identity, [], { ...turn(ws, []), preSpawnCheck: () => "the dsh entry script does not match the approved SHA-256" }));
    expect(f.code).toBe("EXECUTOR_IDENTITY_MISMATCH");
    expect(f.message).toMatch(/pre-spawn revalidation: the dsh entry script does not match/);
    expect(fx.callCount()).toBe(0);
  });
  it("without a policy the same in-workspace read is still a violation (text-only)", async () => {
    const { fx, ws, identity } = setup();
    fx.respondText("x");
    fx.respond("session/prompt", [toolCall("r1", "read", join(ws, "a.ts")), ...finish]);
    const f = await failure(runAcpTextTurn(identity, [], { protocolVersion: 1, cwd: ws, prompt: "p", timeoutMs: 20000 }));
    expect(f.code).toBe("TOOL_ENVELOPE_MISMATCH");
  });
});

describe("PolicyGate and dispatch", () => {
  afterEach(() => { delete process.env[ENABLE]; clearInvocationCallRegistryForTests(); cleanupTestAuthorities(); });

  const plan = (required: string[], type: "test" | "implement" = "test"): DAGPlan => ({
    planVersion: 3, goal: "native deepseek", risk_level: "L2",
    nodes: [{ id: "n1", name: "n1", description: "d", type, depends_on: [], risk_level: "L2", estimated_tokens: 10, required_capabilities: required as never }],
  } as DAGPlan);
  const verified = (profile: "review" | "implement", sha = "a".repeat(64)) => ({
    executableSha256: sha, acpProtocolVersion: 1,
    launchArgs: [...DEEPSEEK_TEXT_PROFILES[dshProfileId(profile)]!.launchArgs],
    nativeProfiles: { [profile]: dshProfileId(profile) },
    launchEntry: { path: "/opt/aegis/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js", sha256: "c".repeat(64) },
  });
  const config = (profile: "review" | "implement"): PolicyConfig => ({ harness: "deepseek-acp", deepseekModel: MODEL, deepseekVerified: verified(profile) as never });

  it("with the real table and config, a native DeepSeek node is refused at the decision, naming what is unverified", () => {
    expect(() => evaluatePolicyWithConfig(plan(["fileRead"]), config("review")))
      .toThrow(/text-only and cannot hold a tool grant.*wired but disabled until a real run verifies it.*reads and network access are not confined/s);
    expect(() => evaluatePolicyWithConfig(plan(["fileRead", "fileWrite"], "implement"), config("implement")))
      .toThrow(/wired but disabled until a real run verifies it/);
  });
  it("the real config check alone refuses a pinned dsh Profile: it is never admissible", async () => {
    const real = await vi.importActual<typeof import("./deepseek-acp-config.js")>("./deepseek-acp-config.js");
    expect(real.deepseekProfileProblem(verified("review") as never, "review", {})).toMatch(/not a qualification/);
  });
  it("with both substituted the decision admits the node and records the record unchanged", () => {
    process.env[ENABLE] = "1";
    const decision = evaluatePolicyWithConfig(plan(["fileRead"]), config("review"));
    expect(decision.nodes["n1"]).toMatchObject({ harness: "deepseek-acp", provider: null, modelId: MODEL });
    expect(decision.deepseekWorker!.nativeProfiles).toEqual({ review: dshProfileId("review") });
  });

  describe("the adapter against a fixture standing in for dsh", () => {
    let fx: DelegatingDeepseekFixture;
    const dirs: string[] = [];
    const packages: FakeDshPackage[] = [];
    afterEach(() => { fx?.cleanup(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); for (const p of packages.splice(0)) p.cleanup(); });

    function request(profile: DshProfile, over: { omitEntry?: boolean; dshHome?: string } = {}): { request: AgentInvocation; workerAuthority: { projectContext: any; runId: string }; cwd: string; pkg: FakeDshPackage } {
      fx = createDelegatingDeepseekFixture();
      // The executable stands in for the interpreter; this directory stands in for the pinned dsh package.
      const pkg = createFakeDshPackage("// stands in for dsh's lib/bin.js\n");
      packages.push(pkg);
      const identity = resolveLocalExecutorIdentity({ command: fx.executable });
      const cwd = createEmptyRoleContext("aegis-dshnative-");
      dirs.push(cwd);
      const required = profile === "implement" ? ["fileRead", "fileWrite"] : profile === "review" ? ["fileRead"] : [];
      const dag = plan(required, profile === "implement" ? "implement" : "test");
      const entry = DEEPSEEK_TEXT_PROFILES[dshProfileId(profile)]!;
      const record = {
        executableSha256: identity.contentSha256, acpProtocolVersion: 1, launchArgs: [...entry.launchArgs],
        ...(over.omitEntry === true ? {} : { launchEntry: pkg.entry }),
        ...(over.dshHome !== undefined ? { dshHome: over.dshHome } : {}),
        ...(profile === "text_consult" ? { textProfile: dshProfileId(profile) } : { nativeProfiles: { [profile]: dshProfileId(profile) } }),
      };
      const root = process.cwd();
      const projectIdentity = { name: "dsh-native", canonical_root: root, identity_digest: sha256Json({ name: "dsh-native", canonical_root: root }) };
      const policy = { allowFileWrite: profile === "implement", allowShell: false, allowNetwork: false, allowGitOps: false };
      const decision = {
        executionId: `exec_dsh_${profile}`, riskLevel: "L2", autoExecute: true, maxConcurrency: 1,
        nodes: { n1: { nodeId: "n1", nodeType: dag.nodes[0]!.type, effectiveRisk: "L2", allowFileWrite: policy.allowFileWrite, allowShell: false, allowNetwork: false, allowGitOps: false,
          requireHumanApproval: false, modelTier: "sonnet", harness: "deepseek-acp", provider: null, modelId: MODEL, provenance: {} } },
        requireExecutionApproval: false, executor: "claude", rationale: "native dsh test", decidedAt: new Date().toISOString(),
        projectIdentity: { name: projectIdentity.name, canonicalRoot: root },
        policySource: { path: `${root}/policy.json`, present: false, sha256: null, signature: "absent" }, providerEndpoints: {},
        decisionId: "unsealed", planHash: computePlanHash(dag),
        approvedExecutor: resolveLocalExecutorIdentity({ command: process.execPath }), approvedDeepseekExecutor: identity, deepseekWorker: record,
      } as never;
      const persisted = persistTestAuthority(decision, dag, "aegis-dshnative-authority-");
      const input = {
        kind: "worker_node_round" as const, node_id: "n1", node_type: dag.nodes[0]!.type, required_capabilities: required as never,
        authoritative_goal: dag.goal, node_description: "native", context_prompt: "work on the workspace", round_index: 1,
      };
      const authority = bindInvocationAuthorityFromSource({
        run_id: persisted.runId, execution_id: `exec_dsh_${profile}`, role: "task_executor", project_identity: projectIdentity,
        policy_source_identity: { path: `${root}/policy.json`, present: false, sha256: null, signature: "absent" },
        catalog_identity: catalogIdentityBinding(), assignment_digest: sha256Json({ dsh: profile }),
        harness_id_bound: "deepseek-acp", model_id_bound: MODEL, model_tier_bound: "sonnet", invocation_profile_id: "aegis:invocation-profile:default@v1",
        approved_executor: identity,
        source_binding: { kind: "node_policy", policy_decision_id: persisted.decision.decisionId, node_id: "n1", node_type: input.node_type, required_capabilities: required as never,
          policy_capabilities: policy, plan_hash: computePlanHash(persisted.plan)!, decision_id: persisted.decision.decisionId, call_index: 1, max_calls: 1 },
        input, context: createBoundedContext({ dsh: profile }, 4096),
        working_directory: createWorkingDirectoryAuthority({ kind: "worker_workspace", cwd, projectIdentityDigest: projectIdentity.identity_digest, contextManifestDigest: roleContextManifestDigest(cwd), claudeMdPolicy: "reject_on_ancestry" }),
        tool_capability_envelope: createToolCapabilityEnvelope({
          allowedTools: profile === "implement" ? ["Read", "Write", "Edit"] : profile === "review" ? ["Read"] : [],
          ...(profile === "implement" ? { fileWrite: "node_policy" as const } : {}),
        }),
        call_index: 1, max_calls: 1, expires_at: new Date(Date.now() + 60_000).toISOString(),
        authoritative_plan: persisted.plan, authoritative_decision: persisted.decision,
      });
      fx.respondText("Reviewed the workspace; all checks pass.");
      fx.setDump(composedDump(profile, { provider: "deepseek-account", model: MODEL, workspace: cwd }));
      return {
        request: { authority, input, output_contract_id: "aegis.worker-output@existing", bounded_context: authority.bounded_context, tool_capability_envelope: authority.tool_capability_envelope, working_directory_authority: authority.working_directory_authority },
        workerAuthority: { projectContext: persisted.projectContext, runId: persisted.runId }, cwd, pkg,
      };
    }

    it("with the real table and config the released text_consult dsh dispatch runs: entry verified, composition checked, then the session", async () => {
      const { request: r, workerAuthority } = request("text_consult");
      const result = await new HarnessAdapterRegistry().invoke(r, workerAuthority);
      expect(result.output).toContain("all checks pass");
      expect(fx.dumpLaunches()).toHaveLength(1);
      expect(fx.callCount()).toBe(1);
    });

    it.each(["review", "implement"] as const)("with the real table and config a %s dsh dispatch is refused and nothing is spawned", async (profile) => {
      const { request: r, workerAuthority } = request(profile);
      await expect(new HarnessAdapterRegistry().invoke(r, workerAuthority)).rejects.toMatchObject({ code: expect.stringMatching(/TOOL_ENVELOPE_MISMATCH|NO_APPROVED_RUNTIME|AUTHORITY_MISMATCH/) });
      expect(fx.dumpLaunches()).toHaveLength(0);
      expect(fx.callCount()).toBe(0);
    });

    it.each(["text_consult", "review", "implement"] as const)("%s: renders the overlay, runs the --dump-config preflight, then the session in a private DSH_HOME", async (profile) => {
      process.env[ENABLE] = "1";
      const { request: r, workerAuthority, cwd, pkg } = request(profile);
      const result = await new HarnessAdapterRegistry().invoke(r, workerAuthority);
      expect(result.output).toContain("all checks pass");
      expect(result.model_id_invoked).toBe(MODEL);
      // Preflight first, with the dump flag; then the session without it, from the same composition.
      // The hash-pinned entry script comes first in both, then the Aegis-built Profile argv.
      const [dumpArgv] = fx.dumpLaunches();
      expect(dumpArgv![0]).toBe(pkg.entry.path);
      expect(dumpArgv!.slice(1, 5)).toEqual(["--profile", `aegis-${profile.replace("_", "-")}`, "--from-default-profile", "acp"]);
      expect(dumpArgv![5]).toBe("--patch");
      expect(dumpArgv!.at(-1)).toBe("--dump-config");
      expect(fx.argv(0)).toEqual(dumpArgv!.slice(0, -1));
      // A private DSH_HOME (not the process's), no leaked Aegis variables, the bound workspace as cwd.
      const env = fx.env(0)!;
      expect(env.DSH_HOME).toMatch(/aegis-dsh-/);
      expect(env.DSH_HOME).not.toBe(process.env.DSH_HOME ?? null);
      expect(env.names.filter((n) => n.startsWith("AEGIS_"))).toEqual([]);
      expect(realpathSync(env.cwd)).toBe(realpathSync(cwd));
      // Everything it wrote is gone afterwards.
      expect(existsSync(dumpArgv![6]!)).toBe(false);
      expect(existsSync(env.DSH_HOME!)).toBe(false);
    });

    it("refuses, spawning nothing, when the entry script's bytes changed after approval", async () => {
      process.env[ENABLE] = "1";
      const { request: r, workerAuthority, pkg } = request("review");
      appendFileSync(pkg.entry.path, "\n// changed after approval\n");
      await expect(new HarnessAdapterRegistry().invoke(r, workerAuthority)).rejects.toMatchObject({
        code: "NO_APPROVED_RUNTIME", message: expect.stringMatching(/entry script does not match the approved SHA-256/),
      });
      expect(fx.dumpLaunches()).toHaveLength(0);
      expect(fx.callCount()).toBe(0);
    });
    it("refuses a dsh record that names no entry script: approving the interpreter is not approving a script", async () => {
      process.env[ENABLE] = "1";
      const { request: r, workerAuthority } = request("review", { omitEntry: true });
      await expect(new HarnessAdapterRegistry().invoke(r, workerAuthority)).rejects.toMatchObject({ code: expect.stringMatching(/NO_APPROVED_RUNTIME|AUTHORITY_MISMATCH/) });
      expect(fx.dumpLaunches()).toHaveLength(0);
      expect(fx.callCount()).toBe(0);
    });
    it("uses the dedicated DSH_HOME for the preflight and the session, and leaves it in place", async () => {
      process.env[ENABLE] = "1";
      const home = realpathSync(mkdtempSync(join(tmpdir(), "aegis-acct-home-")));
      dirs.push(home);
      writeFileSync(join(home, "sentinel"), "stays");
      const { request: r, workerAuthority } = request("review", { dshHome: home });
      await new HarnessAdapterRegistry().invoke(r, workerAuthority);
      expect(fx.env(0)!.DSH_HOME).toBe(home);
      expect(existsSync(join(home, "sentinel"))).toBe(true);
      expect(existsSync(home)).toBe(true);
    });
    it("refuses an unusable DSH_HOME before spawning anything", async () => {
      process.env[ENABLE] = "1";
      const { request: r, workerAuthority } = request("review", { dshHome: "/nonexistent/aegis-account-home" });
      await expect(new HarnessAdapterRegistry().invoke(r, workerAuthority)).rejects.toMatchObject({ code: "NO_APPROVED_RUNTIME", message: expect.stringMatching(/persistent DSH_HOME/) });
      expect(fx.dumpLaunches()).toHaveLength(0);
      expect(fx.callCount()).toBe(0);
    });
    it("refuses before any session when the composed configuration is not the Profile", async () => {
      process.env[ENABLE] = "1";
      const { request: r, workerAuthority } = request("implement");
      fx.setDump(dumpText(baseRows()));
      await expect(new HarnessAdapterRegistry().invoke(r, workerAuthority)).rejects.toMatchObject({
        code: "NO_APPROVED_RUNTIME", message: expect.stringMatching(/does not match the implement Profile.*tool row "tool-bash" must be disabled/s),
      });
      expect(fx.dumpLaunches()).toHaveLength(1);
      expect(fx.callCount()).toBe(0);
    });
    it("an unreadable or failing preflight is a refusal, never a pass", async () => {
      process.env[ENABLE] = "1";
      for (const [dump, exit] of [["", 0], ["not a dump\n", 0], [composedDump("review", { provider: "deepseek-account", model: MODEL, workspace: "/elsewhere" }), 0], ["", 3]] as const) {
        const { request: r, workerAuthority } = request("review");
        fx.setDump(dump, exit);
        await expect(new HarnessAdapterRegistry().invoke(r, workerAuthority)).rejects.toMatchObject({ code: "NO_APPROVED_RUNTIME" });
        expect(fx.callCount()).toBe(0);
        clearInvocationCallRegistryForTests();
      }
    });
    it("applies the Profile's tool policy to the session", async () => {
      process.env[ENABLE] = "1";
      const { request: r, workerAuthority, cwd } = request("review");
      fx.sendBeforeAnswer([{ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_delegating", update: { sessionUpdate: "tool_call", toolCallId: "e1", title: "edit", kind: "edit", status: "pending", locations: [{ path: join(cwd, "x.ts") }] } } }]);
      await expect(new HarnessAdapterRegistry().invoke(r, workerAuthority)).rejects.toMatchObject({ code: "TOOL_ENVELOPE_MISMATCH" });
    });
    it("a native review that stays inside its read scope succeeds", async () => {
      process.env[ENABLE] = "1";
      const { request: r, workerAuthority, cwd } = request("review");
      fx.sendBeforeAnswer([
        { jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_delegating", update: { sessionUpdate: "tool_call", toolCallId: "r1", title: "read", kind: "read", status: "pending", locations: [{ path: join(cwd, "a.ts") }] } } },
        { jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_delegating", update: { sessionUpdate: "tool_call_update", toolCallId: "r1", status: "completed" } } },
      ]);
      expect((await new HarnessAdapterRegistry().invoke(r, workerAuthority)).output).toContain("all checks pass");
    });
  });
});
