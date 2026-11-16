/**
 * Delegation host — the contract behind `aegis_delegate`, with the registry
 * replaced by a stub so every branch (limits, depth, cancellation, termination)
 * is exercised deterministically and offline. The six-direction behaviour
 * through real adapters and the real MCP bridge is in harness-delegation-e2e.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { createConnection } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog, type AuditEvent } from "./audit-log.js";
import {
  AgentInvocationError,
  clearInvocationCallRegistryForTests,
  sha256Json,
  validateAgentInvocation,
  validateWorkerAuthorityAgainstPlan,
  type AgentInvocation,
  type WorkerDispatchAuthority,
} from "./agent-invocation.js";
import { CANCELLATION_CONTRACT, TERMINATION_SCOPE, analyzeCancellation, ensureCoverageAnchor } from "./cancellation.js";
import { computePlanHash } from "./decision-store.js";
import type { DAGPlan } from "./decomposer.js";
import { createDelegationHost, openDelegation, DELEGATED_TASK_ROLE, type DelegationHost, type DelegationHostContext } from "./delegation.js";
import type { DelegationGrant } from "./delegation-grant.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";
import type { HarnessAdapterRegistry } from "./harness-adapter.js";
import { markTermination, type HarnessInvokeOptions } from "./harness-invoke-options.js";
import { DEFAULT_MODEL_IDS } from "./model-selection.js";
import type { ExecutableDecision } from "./policy-gate.js";

const RUN = "run_delegation_unit";
const EXEC = "exec_delegation_unit";

const plan: DAGPlan = {
  planVersion: 3, goal: "unit goal", risk_level: "L2",
  nodes: [
    { id: "n1", name: "a", description: "a", type: "test", depends_on: [], risk_level: "L2", estimated_tokens: 1, required_capabilities: [] },
    { id: "n2", name: "b", description: "b", type: "research", depends_on: ["n1"], risk_level: "L2", estimated_tokens: 1, required_capabilities: [] },
  ],
};

function grantWith(overrides: Partial<DelegationGrant> = {}): DelegationGrant {
  return {
    maxDepth: 1, maxPerInvocation: 2, maxConcurrent: 1, timeoutMs: 5000,
    nodes: { n1: ["claude", "codex"] },
    targets: {
      claude: { modelId: DEFAULT_MODEL_IDS.sonnet, modelTier: "sonnet" },
      codex: { modelId: "gpt-5-codex", modelTier: "sonnet" },
    },
    ...overrides,
  };
}

type Invoke = (request: AgentInvocation, authority: WorkerDispatchAuthority | undefined, options: HarnessInvokeOptions | undefined) => Promise<{ output: string; process_exit?: "unknown" }>;

describe("delegation host", () => {
  let dir: string;
  let log: AuditLog;
  let invoke: ReturnType<typeof vi.fn<Invoke>>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-delegation-unit-"));
    log = new AuditLog(join(dir, "audit-log.jsonl"), "delegation-unit-secret");
    ensureCoverageAnchor(log, EXEC, { run_id: RUN });
    invoke = vi.fn<Invoke>(async () => ({ output: "CHILD ANSWER from a stub registry" }));
  });
  afterEach(() => {
    clearInvocationCallRegistryForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  function context(overrides: { grant?: DelegationGrant | null; depth?: number; harness?: "claude" | "codex" | "deepseek-acp"; withCodex?: boolean } = {}): DelegationHostContext {
    const identity = resolveLocalExecutorIdentity({ command: process.execPath });
    const grant = overrides.grant === undefined ? grantWith() : overrides.grant;
    const decision = {
      decisionId: "dec_unit",
      decidedAt: new Date().toISOString(),
      approvedExecutor: identity,
      ...(overrides.withCodex === false ? {} : { approvedCodexExecutor: identity }),
      nodes: {},
      ...(grant !== null ? { delegation: grant } : {}),
    } as unknown as ExecutableDecision;
    return {
      runId: RUN, executionId: EXEC,
      projectIdentity: { name: "unit", canonical_root: dir, identity_digest: sha256Json({ name: "unit", canonical_root: dir }) },
      policySourceIdentity: { path: join(dir, "policy.json"), present: false, sha256: null, signature: "absent" },
      workerAuthority: {} as WorkerDispatchAuthority,
      plan, decision, decisionId: "dec_unit", planHash: computePlanHash(plan)!,
      parent: { nodeId: "n1", nodeType: "test", harness: overrides.harness ?? "deepseek-acp", invocationCallId: "inv_parent_unit" },
      ...(overrides.depth !== undefined ? { depth: overrides.depth } : {}),
      auditLog: log,
      registry: { invoke } as unknown as HarnessAdapterRegistry,
    };
  }
  const events = (): AuditEvent[] => log.read(EXEC);
  const named = (name: string): Array<Record<string, any>> => events().filter((e) => e.event === name) as Array<Record<string, any>>;
  const ask = (host: DelegationHost, target = "codex", extra: Record<string, unknown> = {}) =>
    host.handle({ target, task: "Answer one question in a sentence.", ...extra });

  it("admits a granted delegation as a sealed, no-tool, host-bound child and returns its answer", async () => {
    const host = createDelegationHost(context());
    const reply = await ask(host);
    expect(reply).toMatchObject({ ok: true, result: "CHILD ANSWER from a stub registry", child: { harness: "codex", model_id: "gpt-5-codex", delegation_index: 1 } });

    const [request, , options] = invoke.mock.calls[0]!;
    // Sealed as an ordinary governed invocation that the real validators accept.
    expect(validateAgentInvocation(request)).toEqual({ ok: true });
    expect(request.authority.source_binding).toMatchObject({
      kind: "delegated_child", parent_node_id: "n1", parent_invocation_call_id: "inv_parent_unit",
      target_harness: "codex", target_model_id: "gpt-5-codex", depth: 1, delegation_index: 1,
    });
    expect(request.authority.harness_id_bound).toBe("codex");
    expect(request.authority.tool_capability_envelope).toMatchObject({ allowed_tools: [], network: false, file_write: false, shell: false, git_ops: false });
    expect(request.authority.working_directory_authority.kind).toBe("empty_role_context");
    // A child is never offered a delegation surface; only a stop signal.
    expect(options).toEqual({ signal: expect.any(AbortSignal), textChild: true });

    expect(named("DELEGATION_ADMITTED")[0]).toMatchObject({ parent_invocation_call_id: "inv_parent_unit", child_invocation_call_id: request.authority.invocation_call_id });
    expect(named("DELEGATION_SETTLED")[0]).toMatchObject({ outcome: "completed", termination: "not_applicable" });
    // Who asked, for what, under which permission, and how far the model identity can be trusted.
    expect(named("DELEGATION_ADMITTED")[0]).toMatchObject({
      entrypoint: "harness_initiated", profile: "text_consult", source_harness: "deepseek-acp", target_harness: "codex",
      requested_model_id: "gpt-5-codex",
      permission: { decision: "allowed", basis: "policy_delegation_grant", child_tools: "none", requested_by_caller: false },
    });
    expect(named("DELEGATION_SETTLED")[0]).toMatchObject({
      entrypoint: "harness_initiated", profile: "text_consult", source_harness: "deepseek-acp", requested_model_id: "gpt-5-codex",
      model_identity_provable: false, model_identity_basis: expect.stringMatching(/^(request_asserted|not_reported)$/),
    });
    expect(named("INVOCATION_ADMITTED")[0]).toMatchObject({ role: DELEGATED_TASK_ROLE });
    expect(named("INVOCATION_SETTLED")[0]).toMatchObject({ business_outcome: "completed", resource_outcome: "exited_and_closed" });
    expect(analyzeCancellation(events()).computable).toBe(true);
  });

  it("a request cannot name its own parent, run or workspace", async () => {
    const host = createDelegationHost(context());
    for (const extra of [{ parent_invocation_call_id: "inv_x" }, { run_id: "run_other" }, { cwd: "/etc" }, { model: "opus" }]) {
      expect(await ask(host, "codex", extra)).toMatchObject({ ok: false, code: "malformed_request" });
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  it("refuses at depth 1: a child's own host would be at depth >= 1", async () => {
    const host = createDelegationHost(context({ depth: 1 }));
    expect(await ask(host)).toMatchObject({ ok: false, code: "depth_exceeded" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("refuses with no grant at all, and when the harness is the requester", async () => {
    expect(await ask(createDelegationHost(context({ grant: null })))).toMatchObject({ ok: false, code: "target_not_granted" });
    expect(await ask(createDelegationHost(context({ harness: "codex" })), "codex")).toMatchObject({ ok: false, code: "target_is_requester" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("refuses a granted target whose approved executable is not in the decision", async () => {
    const host = createDelegationHost(context({ withCodex: false }));
    expect(await ask(host, "codex")).toMatchObject({ ok: false, code: "target_unavailable" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("counts every admitted attempt, including a failed one: no retry", async () => {
    invoke.mockRejectedValueOnce(new AgentInvocationError("HARNESS_INVOCATION_FAILED", "boom", "", "task_executor", "codex", "gpt-5-codex", "gpt-5-codex", true));
    const host = createDelegationHost(context());
    expect(await ask(host)).toMatchObject({ ok: false, code: "child_failed" });
    expect((await ask(host)).ok).toBe(true);
    expect(await ask(host)).toMatchObject({ ok: false, code: "limit_exceeded" });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(named("INVOCATION_SETTLED").map((e) => [e.business_outcome, e.resource_outcome])).toEqual([["failed", "unknown"], ["completed", "exited_and_closed"]]);
  });

  it("AEG-003: a child answer whose process exit the adapter did not see settles with an unknown resource outcome", async () => {
    invoke.mockResolvedValueOnce({ output: "ANSWER, PROCESS STILL RUNNING", process_exit: "unknown" });
    const host = createDelegationHost(context());
    expect(await ask(host)).toMatchObject({ ok: true, result: "ANSWER, PROCESS STILL RUNNING" });
    expect(named("INVOCATION_SETTLED")[0]).toMatchObject({ business_outcome: "completed", resource_outcome: "unknown" });
  });

  it("a result above the limit is an error to the parent, not a silent truncation", async () => {
    invoke.mockResolvedValueOnce({ output: "x".repeat(70 * 1024) });
    const reply = await ask(createDelegationHost(context()));
    expect(reply).toMatchObject({ ok: false, code: "child_result_too_large" });
    expect(named("DELEGATION_SETTLED")[0]).toMatchObject({ outcome: "failed", error_code: "child_result_too_large" });
  });

  describe("stopping a child", () => {
    /** A child that runs until the host aborts it, then reports what it saw of the process. */
    const hangUntilAborted = (termination: "confirmed" | "unknown" | undefined) => {
      invoke.mockImplementationOnce((_request, _authority, options) => new Promise((_resolve, reject) => {
        options!.signal!.addEventListener("abort", () => {
          const error = new AgentInvocationError("HARNESS_INVOCATION_FAILED", "stopped", "", "task_executor", "codex", "gpt-5-codex", "gpt-5-codex", true);
          reject(termination === undefined ? error : markTermination(error, termination));
        }, { once: true });
      }));
    };
    const requestCancellation = (): void => {
      log.append("CANCELLATION_REQUESTED", EXEC, {
        source: "terminal", cancel_request_id: "cancel_unit", cancellation_contract: CANCELLATION_CONTRACT,
        settle_deadline_ms: Date.now() + 30_000, termination_scope: TERMINATION_SCOPE,
      });
    };

    it("a timeout terminates the child; a confirmed exit is recorded as confirmed", async () => {
      hangUntilAborted("confirmed");
      const host = createDelegationHost(context({ grant: grantWith({ timeoutMs: 1000 }) }));
      const reply = await ask(host);
      expect(reply).toMatchObject({ ok: false, code: "child_timed_out", termination: "confirmed" });
      expect(named("DELEGATION_SETTLED")[0]).toMatchObject({ outcome: "timed_out", termination: "confirmed" });
      expect(named("INVOCATION_SETTLED")[0]).toMatchObject({ business_outcome: "timed_out", resource_outcome: "exited_and_closed" });
    });

    it("an exit the adapter could not confirm is recorded as unknown, and keeps a cancellation unconfirmable", async () => {
      hangUntilAborted("unknown");
      const host = createDelegationHost(context({ grant: grantWith({ timeoutMs: 1000 }) }));
      const reply = await ask(host);
      expect(reply).toMatchObject({ ok: false, code: "child_timed_out", termination: "unknown" });
      expect(named("DELEGATION_SETTLED")[0]).toMatchObject({ outcome: "timed_out", termination: "unknown" });
      expect(named("INVOCATION_SETTLED")[0]).toMatchObject({ business_outcome: "timed_out", resource_outcome: "unknown" });
      requestCancellation();
      expect(analyzeCancellation(events()).confirmable).toBe(false);
    });

    it("a child that reports nothing about its exit is treated as unknown, never as confirmed", async () => {
      hangUntilAborted(undefined);
      const host = createDelegationHost(context({ grant: grantWith({ timeoutMs: 1000 }) }));
      expect(await ask(host)).toMatchObject({ termination: "unknown" });
      expect(named("INVOCATION_SETTLED")[0]).toMatchObject({ resource_outcome: "unknown" });
    });

    it("a cancellation request during a child stops it and propagates the termination", async () => {
      hangUntilAborted("confirmed");
      const host = createDelegationHost(context());
      const pending = ask(host);
      await new Promise((resolve) => setTimeout(resolve, 100));
      requestCancellation();
      const reply = await pending;
      expect(reply).toMatchObject({ ok: false, code: "child_cancelled", termination: "confirmed" });
      expect(named("DELEGATION_SETTLED")[0]).toMatchObject({ outcome: "cancelled", termination: "confirmed" });
      expect(named("INVOCATION_SETTLED")[0]).toMatchObject({ business_outcome: "failed", resource_outcome: "exited_and_closed" });
      // Every admitted invocation is settled with a confirmable outcome.
      expect(analyzeCancellation(events()).confirmable).toBe(true);
    });

    it("no new delegation is admitted once a cancellation is requested", async () => {
      requestCancellation();
      const reply = await ask(createDelegationHost(context()));
      expect(reply).toMatchObject({ ok: false, code: "cancellation_requested" });
      expect(invoke).not.toHaveBeenCalled();
      expect(named("INVOCATION_ADMITTED")).toHaveLength(0);
    });

    it("closing the host (the parent finished) stops a child still running", async () => {
      hangUntilAborted("confirmed");
      const host = createDelegationHost(context());
      const pending = ask(host);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const records = await host.close();
      expect(await pending).toMatchObject({ ok: false, code: "child_parent_finished", termination: "confirmed" });
      expect(records).toHaveLength(1);
      expect(await ask(host)).toMatchObject({ ok: false, code: "parent_closed" });
    });
  });

  describe("DeepSeek parent -> Claude Haiku (experimental grant): the bridge side enforces the limits itself", () => {
    const HAIKU = DEFAULT_MODEL_IDS.haiku;
    const haikuGrant = (): DelegationGrant => grantWith({
      maxPerInvocation: 1, nodes: { n1: ["claude"] },
      targets: { claude: { modelId: HAIKU, modelTier: "haiku" } },
    });
    const parent = () => context({ grant: haikuGrant(), harness: "deepseek-acp" });
    const task = { task: "Answer in one sentence." };

    it("admits the one granted call as a Haiku, tool-less, one-turn child", async () => {
      const host = createDelegationHost(parent());
      expect(await host.handle({ target: "claude", ...task })).toMatchObject({ ok: true, child: { harness: "claude", model_id: HAIKU } });
      const [request, , options] = invoke.mock.calls[0]!;
      expect(request.authority).toMatchObject({ harness_id_bound: "claude", model_id_bound: HAIKU, model_tier_bound: "haiku" });
      expect(request.authority.tool_capability_envelope).toMatchObject({ allowed_tools: [], network: false, file_write: false, shell: false, git_ops: false });
      expect(options).toEqual({ signal: expect.any(AbortSignal), textChild: true });
      expect(named("DELEGATION_ADMITTED")[0]).toMatchObject({
        source_harness: "deepseek-acp", target_harness: "claude", requested_model_id: HAIKU, profile: "text_consult",
        permission: { decision: "allowed", child_tools: "none", requested_by_caller: false },
      });
    });
    it("refuses a second delegation: the grant allows one", async () => {
      const host = createDelegationHost(parent());
      await host.handle({ target: "claude", ...task });
      expect(await host.handle({ target: "claude", ...task })).toMatchObject({ ok: false, code: "limit_exceeded" });
      expect(invoke).toHaveBeenCalledTimes(1);
    });
    it.each([
      ["a target that is not granted (codex)", { target: "codex", ...task }, "target_not_granted"],
      ["a target that is not granted (deepseek-acp, its own harness)", { target: "deepseek-acp", ...task }, "target_is_requester"],
      ["an unknown target", { target: "gpt", ...task }, "target_unknown"],
      ["a request for a stronger Profile", { target: "claude", ...task, profile: "implement" }, "profile_unsupported"],
      ["a request that names tools", { target: "claude", ...task, tools: ["Bash"] }, "malformed_request"],
      ["a request that names a model", { target: "claude", ...task, model: "claude-opus-4-8" }, "malformed_request"],
      ["a request that names a permission", { target: "claude", ...task, allowedTools: ["Write"] }, "malformed_request"],
      ["a task over the size limit", { target: "claude", task: "x".repeat(20000) }, "task_too_large"],
      ["no task", { target: "claude" }, "malformed_request"],
    ])("refuses %s", async (_name, request, code) => {
      const host = createDelegationHost(parent());
      expect(await host.handle(request)).toMatchObject({ ok: false, code });
      expect(invoke).not.toHaveBeenCalled();
    });
    it("a grant that does not name this node authorizes nothing", async () => {
      const host = createDelegationHost(context({ grant: grantWith({ maxPerInvocation: 1, nodes: { n9: ["claude"] }, targets: { claude: { modelId: HAIKU, modelTier: "haiku" } } }), harness: "deepseek-acp" }));
      expect(await host.handle({ target: "claude", ...task })).toMatchObject({ ok: false, code: "target_not_granted" });
    });
    it("a child cannot itself delegate (depth 1)", async () => {
      const host = createDelegationHost({ ...parent(), depth: 1 });
      expect(await host.handle({ target: "claude", ...task })).toMatchObject({ ok: false, code: "depth_exceeded" });
    });
    it("the socket refuses a wrong token even for the granted target", async () => {
      const open = await openDelegation(parent(), { bridgePath: "/nonexistent/bridge.js" });
      try {
        const socketPath = open.surface.args[2]!;
        const reply = await new Promise<Record<string, any>>((resolve, reject) => {
          const socket = createConnection(socketPath);
          let buffer = "";
          socket.setEncoding("utf8");
          socket.on("connect", () => socket.write(`${JSON.stringify({ token: "0".repeat(48), request: { target: "claude", ...task } })}\n`));
          socket.on("data", (chunk: string) => { buffer += chunk; if (buffer.includes("\n")) { socket.end(); resolve(JSON.parse(buffer.split("\n")[0]!)); } });
          socket.on("error", reject);
        });
        expect(reply).toMatchObject({ ok: false, code: "unauthorized" });
        expect(invoke).not.toHaveBeenCalled();
      } finally {
        await open.close();
      }
    });
  });

  describe("the endpoint the bridge talks to", () => {
    const exchange = (socketPath: string, message: unknown): Promise<Record<string, any>> => new Promise((resolve, reject) => {
      const socket = createConnection(socketPath);
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("connect", () => socket.write(`${JSON.stringify(message)}\n`));
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        if (buffer.includes("\n")) { socket.end(); resolve(JSON.parse(buffer.split("\n")[0]!)); }
      });
      socket.on("error", reject);
    });

    it("answers only the token minted for this parent invocation", async () => {
      const open = await openDelegation(context(), { bridgePath: "/nonexistent/bridge.js" });
      try {
        expect(open.surface).toMatchObject({ serverName: "aegis", toolName: "aegis_delegate", parentInvocationCallId: "inv_parent_unit", command: process.execPath });
        const [, socketPath, , token] = [open.surface.args[0], open.surface.args[2], open.surface.args[3], open.surface.args[4]];
        const wrong = await exchange(socketPath!, { token: "0".repeat(48), request: { target: "codex", task: "hi" } });
        expect(wrong).toMatchObject({ ok: false, code: "unauthorized" });
        expect(invoke).not.toHaveBeenCalled();
        expect(named("DELEGATION_REFUSED").at(-1)).toMatchObject({ refusal_code: "unauthorized", parent_invocation_call_id: "inv_parent_unit" });
        const right = await exchange(socketPath!, { token, request: { target: "codex", task: "State one fact." } });
        expect(right).toMatchObject({ ok: true, result: "CHILD ANSWER from a stub registry" });
      } finally {
        await open.close();
      }
    });
  });

  describe("the sealed child authority is only valid where the approved decision says so", () => {
    const binding = (overrides: Record<string, unknown> = {}) => ({
      kind: "delegated_child" as const, policy_decision_id: "dec_unit", decision_id: "dec_unit",
      plan_hash: computePlanHash(plan)!, parent_node_id: "n1", parent_node_type: "test",
      parent_invocation_call_id: "inv_parent_unit", delegation_index: 1, depth: 1,
      target_harness: "codex" as const, target_model_id: "gpt-5-codex", call_index: 1 as const, max_calls: 1 as const,
      ...overrides,
    });
    const noTool = { allowed_tools: [], disallowed_tools: [], network: false, file_write: false, shell: false, git_ops: false } as never;
    const decision = (grant: DelegationGrant | null) => ({ decisionId: "dec_unit", ...(grant ? { delegation: grant } : {}) }) as never;
    const check = (b: Record<string, unknown>, envelope: never = noTool, grant: DelegationGrant | null = grantWith()) =>
      validateWorkerAuthorityAgainstPlan(binding(b) as never, envelope, plan, decision(grant));

    it("accepts the granted child", () => {
      expect(check({})).toEqual({ ok: true });
    });
    it.each([
      ["a node the grant does not name", { parent_node_id: "n2", parent_node_type: "research" }, "AUTHORITY_MISMATCH"],
      ["a target the node is not granted", { target_harness: "deepseek-acp", target_model_id: "m" }, "AUTHORITY_MISMATCH"],
      ["another model than the decision binds", { target_model_id: "gpt-other" }, "MODEL_ID_MISMATCH"],
      ["a depth beyond the limit", { depth: 2 }, "AUTHORITY_MISMATCH"],
      ["a delegation index beyond the per-invocation limit", { delegation_index: 3 }, "AUTHORITY_CALL_CARDINALITY_EXCEEDED"],
      ["another plan", { plan_hash: "0".repeat(64) }, "AUTHORITY_MISMATCH"],
      ["another decision", { decision_id: "dec_other", policy_decision_id: "dec_other" }, "AUTHORITY_MISMATCH"],
    ])("rejects %s", (_name, overrides, code) => {
      expect(check(overrides)).toMatchObject({ ok: false, code });
    });
    it("rejects a child that carries any tool or effect", () => {
      for (const envelope of [
        { allowed_tools: ["Read"], network: false, file_write: false, shell: false, git_ops: false },
        { allowed_tools: [], network: "node_policy", file_write: false, shell: false, git_ops: false },
        { allowed_tools: [], network: false, file_write: "node_policy", shell: false, git_ops: false },
        { allowed_tools: [], network: false, file_write: false, shell: "node_policy", git_ops: false },
      ]) {
        expect(check({}, envelope as never)).toMatchObject({ ok: false, code: "TOOL_ENVELOPE_MISMATCH" });
      }
    });
    it("rejects any child when the decision has no delegation grant", () => {
      expect(check({}, noTool, null)).toMatchObject({ ok: false, code: "AUTHORITY_MISMATCH" });
    });
  });
});

describe("delegation host flood and size bounds", () => {
  it("records a bounded number of refusals and then stops writing them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aegis-delegation-flood-"));
    try {
      const log = new AuditLog(join(dir, "audit-log.jsonl"), "delegation-flood-secret");
      ensureCoverageAnchor(log, EXEC, { run_id: RUN });
      const identity = resolveLocalExecutorIdentity({ command: process.execPath });
      const host = createDelegationHost({
        runId: RUN, executionId: EXEC,
        projectIdentity: { name: "unit", canonical_root: dir, identity_digest: sha256Json({ name: "unit", canonical_root: dir }) },
        policySourceIdentity: { path: join(dir, "policy.json"), present: false, sha256: null, signature: "absent" },
        workerAuthority: {} as WorkerDispatchAuthority, plan,
        decision: { decisionId: "dec_unit", decidedAt: new Date().toISOString(), approvedExecutor: identity, nodes: {}, delegation: grantWith() } as unknown as ExecutableDecision,
        decisionId: "dec_unit", planHash: computePlanHash(plan)!,
        parent: { nodeId: "n1", nodeType: "test", harness: "claude", invocationCallId: "inv_flood" },
        auditLog: log, registry: { invoke: vi.fn() } as unknown as HarnessAdapterRegistry,
      });
      for (let i = 0; i < 30; i++) await host.handle({ target: "gemini", task: "x" });
      expect(log.read(EXEC).filter((e) => e.event === "DELEGATION_REFUSED")).toHaveLength(20);
      expect(await host.handle({ target: "codex", task: "x" })).toMatchObject({ ok: false, code: "limit_exceeded" });
      expect(await host.handle({ target: "x".repeat(10_000), task: "x" })).toMatchObject({ ok: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Codex parent -> Claude Haiku: the same grant, enforced by the bridge", () => {
  let dir: string;
  let log: AuditLog;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-delegation-codex-"));
    log = new AuditLog(join(dir, "audit-log.jsonl"), "delegation-codex-secret");
    ensureCoverageAnchor(log, EXEC, { run_id: RUN });
  });
  afterEach(() => { clearInvocationCallRegistryForTests(); rmSync(dir, { recursive: true, force: true }); });

  it("admits one Haiku call from a Codex parent, records source codex, and refuses codex and a second call", async () => {
    const invoke = vi.fn(async () => ({ output: "HAIKU ANSWER" }));
    const identity = resolveLocalExecutorIdentity({ command: process.execPath });
    const ctx = {
      runId: RUN, executionId: EXEC,
      projectIdentity: { name: "unit", canonical_root: dir, identity_digest: sha256Json({ name: "unit", canonical_root: dir }) },
      policySourceIdentity: { path: join(dir, "policy.json"), present: false, sha256: null, signature: "absent" },
      workerAuthority: {} as WorkerDispatchAuthority, plan, decisionId: "dec_unit", planHash: computePlanHash(plan)!,
      decision: { decisionId: "dec_unit", decidedAt: new Date().toISOString(), approvedExecutor: identity, approvedCodexExecutor: identity, nodes: {},
        delegation: grantWith({ maxPerInvocation: 1, nodes: { n1: ["claude"] }, targets: { claude: { modelId: DEFAULT_MODEL_IDS.haiku, modelTier: "haiku" } } }) } as unknown as ExecutableDecision,
      parent: { nodeId: "n1", nodeType: "test", harness: "codex" as const, invocationCallId: "inv_codex_parent" },
      auditLog: log, registry: { invoke } as unknown as HarnessAdapterRegistry,
    } satisfies DelegationHostContext;
    const host = createDelegationHost(ctx);
    expect(await host.handle({ target: "codex", task: "x" })).toMatchObject({ ok: false, code: "target_is_requester" });
    expect(await host.handle({ target: "claude", task: "Answer once.", model: DEFAULT_MODEL_IDS.opus })).toMatchObject({ ok: false, code: "malformed_request" });
    expect(await host.handle({ target: "claude", task: "Answer once." })).toMatchObject({ ok: true, result: "HAIKU ANSWER", child: { harness: "claude", model_id: DEFAULT_MODEL_IDS.haiku } });
    expect(await host.handle({ target: "claude", task: "Answer twice." })).toMatchObject({ ok: false, code: "limit_exceeded" });
    expect(invoke).toHaveBeenCalledTimes(1);
    const admitted = log.read(EXEC).filter((e) => e.event === "DELEGATION_ADMITTED") as Array<Record<string, any>>;
    expect(admitted).toHaveLength(1);
    expect(admitted[0]).toMatchObject({ source_harness: "codex", target_harness: "claude", requested_model_id: DEFAULT_MODEL_IDS.haiku, profile: "text_consult", permission: { decision: "allowed", child_tools: "none" } });
  });
});

describe("Claude Haiku parent -> Codex text child: the bridge side enforces the limits itself", () => {
  let dir: string;
  let log: AuditLog;
  let invoke: ReturnType<typeof vi.fn<Invoke>>;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-delegation-claude-codex-"));
    log = new AuditLog(join(dir, "audit-log.jsonl"), "delegation-claude-codex-secret");
    ensureCoverageAnchor(log, EXEC, { run_id: RUN });
    invoke = vi.fn<Invoke>(async () => ({ output: "CODEX ANSWER" }));
  });
  afterEach(() => { clearInvocationCallRegistryForTests(); rmSync(dir, { recursive: true, force: true }); });

  const context = (depth?: number): DelegationHostContext => {
    const identity = resolveLocalExecutorIdentity({ command: process.execPath });
    return {
      runId: RUN, executionId: EXEC,
      projectIdentity: { name: "unit", canonical_root: dir, identity_digest: sha256Json({ name: "unit", canonical_root: dir }) },
      policySourceIdentity: { path: join(dir, "policy.json"), present: false, sha256: null, signature: "absent" },
      workerAuthority: {} as WorkerDispatchAuthority, plan, decisionId: "dec_unit", planHash: computePlanHash(plan)!,
      decision: { decisionId: "dec_unit", decidedAt: new Date().toISOString(), approvedExecutor: identity, approvedCodexExecutor: identity, nodes: {},
        delegation: grantWith({ maxPerInvocation: 1, nodes: { n1: ["codex"] }, targets: { codex: { modelId: "gpt-6-luna", modelTier: "sonnet" } } }) } as unknown as ExecutableDecision,
      parent: { nodeId: "n1", nodeType: "test", harness: "claude", invocationCallId: "inv_claude_parent" },
      ...(depth !== undefined ? { depth } : {}),
      auditLog: log, registry: { invoke } as unknown as HarnessAdapterRegistry,
    };
  };
  const task = { task: "Answer in one sentence." };
  const admitted = (): Array<Record<string, any>> => log.read(EXEC).filter((e) => e.event === "DELEGATION_ADMITTED") as Array<Record<string, any>>;

  it("admits the one granted call as a tool-less Codex text child, tagged text-only, and records the result hash", async () => {
    const host = createDelegationHost(context());
    expect(await host.handle({ target: "codex", ...task })).toMatchObject({ ok: true, result: "CODEX ANSWER", child: { harness: "codex", model_id: "gpt-6-luna" } });
    const [request, , options] = invoke.mock.calls[0]!;
    expect(request.authority).toMatchObject({ harness_id_bound: "codex", model_id_bound: "gpt-6-luna" });
    expect(request.authority.tool_capability_envelope).toMatchObject({ allowed_tools: [], network: false, file_write: false, shell: false, git_ops: false });
    expect(options).toEqual({ signal: expect.any(AbortSignal), textChild: true });
    expect(admitted()[0]).toMatchObject({ source_harness: "claude", target_harness: "codex", requested_model_id: "gpt-6-luna", profile: "text_consult", permission: { decision: "allowed", child_tools: "none", requested_by_caller: false } });
    const settled = log.read(EXEC).find((e) => e.event === "DELEGATION_SETTLED") as Record<string, any>;
    expect(settled).toMatchObject({ outcome: "completed", result_sha256: createHash("sha256").update("CODEX ANSWER").digest("hex"), result_bytes: 12 });
  });
  it.each([
    ["an unauthorized model", { target: "codex", ...task, model: "gpt-5-codex" }, "malformed_request"],
    ["an unauthorized Profile", { target: "codex", ...task, profile: "implement" }, "profile_unsupported"],
    ["extra tools", { target: "codex", ...task, tools: ["shell"] }, "malformed_request"],
    ["a sandbox override", { target: "codex", ...task, sandbox: "danger-full-access" }, "malformed_request"],
    ["a target that is not granted (deepseek-acp)", { target: "deepseek-acp", ...task }, "target_not_granted"],
    ["its own harness", { target: "claude", ...task }, "target_is_requester"],
  ])("refuses %s", async (_name, request, code) => {
    expect(await createDelegationHost(context()).handle(request)).toMatchObject({ ok: false, code });
    expect(invoke).not.toHaveBeenCalled();
  });
  it("refuses a second delegation, and a recursive one from the child's depth", async () => {
    const host = createDelegationHost(context());
    await host.handle({ target: "codex", ...task });
    expect(await host.handle({ target: "codex", ...task })).toMatchObject({ ok: false, code: "limit_exceeded" });
    expect(await createDelegationHost(context(1)).handle({ target: "codex", ...task })).toMatchObject({ ok: false, code: "depth_exceeded" });
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});

describe("Codex parent -> DeepSeek text_consult child: the bridge side enforces the limits itself", () => {
  let dir: string;
  let log: AuditLog;
  let invoke: ReturnType<typeof vi.fn<Invoke>>;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-delegation-codex-deepseek-"));
    log = new AuditLog(join(dir, "audit-log.jsonl"), "delegation-codex-deepseek-secret");
    ensureCoverageAnchor(log, EXEC, { run_id: RUN });
    invoke = vi.fn<Invoke>(async () => ({ output: "DEEPSEEK ANSWER" }));
  });
  afterEach(() => { clearInvocationCallRegistryForTests(); rmSync(dir, { recursive: true, force: true }); });

  const context = (depth?: number): DelegationHostContext => {
    const identity = resolveLocalExecutorIdentity({ command: process.execPath });
    return {
      runId: RUN, executionId: EXEC,
      projectIdentity: { name: "unit", canonical_root: dir, identity_digest: sha256Json({ name: "unit", canonical_root: dir }) },
      policySourceIdentity: { path: join(dir, "policy.json"), present: false, sha256: null, signature: "absent" },
      workerAuthority: {} as WorkerDispatchAuthority, plan, decisionId: "dec_unit", planHash: computePlanHash(plan)!,
      decision: { decisionId: "dec_unit", decidedAt: new Date().toISOString(), approvedExecutor: identity, approvedCodexExecutor: identity, approvedDeepseekExecutor: identity, nodes: {},
        delegation: grantWith({ maxPerInvocation: 1, nodes: { n1: ["deepseek-acp"] }, targets: { "deepseek-acp": { modelId: "deepseek-flash", modelTier: "sonnet" } } }) } as unknown as ExecutableDecision,
      parent: { nodeId: "n1", nodeType: "test", harness: "codex", invocationCallId: "inv_codex_parent" },
      ...(depth !== undefined ? { depth } : {}),
      auditLog: log, registry: { invoke } as unknown as HarnessAdapterRegistry,
    };
  };
  const task = { task: "Answer in one sentence." };

  it("admits the one granted call as a tool-less deepseek-flash text child and records source, model, hash", async () => {
    expect(await createDelegationHost(context()).handle({ target: "deepseek-acp", ...task })).toMatchObject({ ok: true, result: "DEEPSEEK ANSWER", child: { harness: "deepseek-acp", model_id: "deepseek-flash" } });
    const [request, , options] = invoke.mock.calls[0]!;
    expect(request.authority).toMatchObject({ harness_id_bound: "deepseek-acp", model_id_bound: "deepseek-flash" });
    expect(request.authority.tool_capability_envelope).toMatchObject({ allowed_tools: [], network: false, file_write: false, shell: false, git_ops: false });
    expect(options).toEqual({ signal: expect.any(AbortSignal), textChild: true });
    const admitted = log.read(EXEC).find((e) => e.event === "DELEGATION_ADMITTED") as Record<string, any>;
    const settled = log.read(EXEC).find((e) => e.event === "DELEGATION_SETTLED") as Record<string, any>;
    expect(admitted).toMatchObject({ source_harness: "codex", target_harness: "deepseek-acp", requested_model_id: "deepseek-flash", profile: "text_consult", permission: { decision: "allowed", child_tools: "none", requested_by_caller: false } });
    expect(settled).toMatchObject({ outcome: "completed", result_sha256: createHash("sha256").update("DEEPSEEK ANSWER").digest("hex"), result_bytes: 15 });
  });
  it.each([
    ["an unauthorized model", { target: "deepseek-acp", ...task, model: "deepseek-v4-pro" }, "malformed_request"],
    ["a stronger Profile", { target: "deepseek-acp", ...task, profile: "implement" }, "profile_unsupported"],
    ["extra tools", { target: "deepseek-acp", ...task, tools: ["read", "write"] }, "malformed_request"],
    ["an MCP server for the child", { target: "deepseek-acp", ...task, mcpServers: [{ name: "x" }] }, "malformed_request"],
    ["a target that is not granted (claude)", { target: "claude", ...task }, "target_not_granted"],
    ["its own harness", { target: "codex", ...task }, "target_is_requester"],
  ])("refuses %s", async (_name, request, code) => {
    expect(await createDelegationHost(context()).handle(request)).toMatchObject({ ok: false, code });
    expect(invoke).not.toHaveBeenCalled();
  });
  it("refuses a second delegation and a recursive one", async () => {
    const host = createDelegationHost(context());
    await host.handle({ target: "deepseek-acp", ...task });
    expect(await host.handle({ target: "deepseek-acp", ...task })).toMatchObject({ ok: false, code: "limit_exceeded" });
    expect(await createDelegationHost(context(1)).handle({ target: "deepseek-acp", ...task })).toMatchObject({ ok: false, code: "depth_exceeded" });
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});

describe("DeepSeek parent -> Codex text child: the bridge side enforces the limits itself", () => {
  let dir: string;
  let log: AuditLog;
  let invoke: ReturnType<typeof vi.fn<Invoke>>;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-delegation-deepseek-codex-"));
    log = new AuditLog(join(dir, "audit-log.jsonl"), "delegation-deepseek-codex-secret");
    ensureCoverageAnchor(log, EXEC, { run_id: RUN });
    invoke = vi.fn<Invoke>(async () => ({ output: "CODEX ANSWER" }));
  });
  afterEach(() => { clearInvocationCallRegistryForTests(); rmSync(dir, { recursive: true, force: true }); });

  const context = (depth?: number): DelegationHostContext => {
    const identity = resolveLocalExecutorIdentity({ command: process.execPath });
    return {
      runId: RUN, executionId: EXEC,
      projectIdentity: { name: "unit", canonical_root: dir, identity_digest: sha256Json({ name: "unit", canonical_root: dir }) },
      policySourceIdentity: { path: join(dir, "policy.json"), present: false, sha256: null, signature: "absent" },
      workerAuthority: {} as WorkerDispatchAuthority, plan, decisionId: "dec_unit", planHash: computePlanHash(plan)!,
      decision: { decisionId: "dec_unit", decidedAt: new Date().toISOString(), approvedExecutor: identity, approvedCodexExecutor: identity, approvedDeepseekExecutor: identity, nodes: {},
        delegation: grantWith({ maxPerInvocation: 1, nodes: { n1: ["codex"] }, targets: { codex: { modelId: "gpt-6-luna", modelTier: "sonnet" } } }) } as unknown as ExecutableDecision,
      parent: { nodeId: "n1", nodeType: "test", harness: "deepseek-acp", invocationCallId: "inv_deepseek_parent" },
      ...(depth !== undefined ? { depth } : {}),
      auditLog: log, registry: { invoke } as unknown as HarnessAdapterRegistry,
    };
  };
  const task = { task: "Answer in one sentence." };

  it("admits the one granted call as a tool-less gpt-6-luna text child and records source, model and hash", async () => {
    expect(await createDelegationHost(context()).handle({ target: "codex", ...task })).toMatchObject({ ok: true, result: "CODEX ANSWER", child: { harness: "codex", model_id: "gpt-6-luna" } });
    const [request, , options] = invoke.mock.calls[0]!;
    expect(request.authority).toMatchObject({ harness_id_bound: "codex", model_id_bound: "gpt-6-luna" });
    expect(request.authority.tool_capability_envelope).toMatchObject({ allowed_tools: [], network: false, file_write: false, shell: false, git_ops: false });
    expect(options).toEqual({ signal: expect.any(AbortSignal), textChild: true });
    const admitted = log.read(EXEC).find((e) => e.event === "DELEGATION_ADMITTED") as Record<string, any>;
    const settled = log.read(EXEC).find((e) => e.event === "DELEGATION_SETTLED") as Record<string, any>;
    expect(admitted).toMatchObject({ source_harness: "deepseek-acp", target_harness: "codex", requested_model_id: "gpt-6-luna", profile: "text_consult", permission: { decision: "allowed", child_tools: "none", requested_by_caller: false } });
    expect(settled).toMatchObject({ outcome: "completed", result_sha256: createHash("sha256").update("CODEX ANSWER").digest("hex") });
  });
  it.each([
    ["an unauthorized model", { target: "codex", ...task, model: "gpt-5-codex" }, "malformed_request"],
    ["a stronger Profile", { target: "codex", ...task, profile: "implement" }, "profile_unsupported"],
    ["extra tools", { target: "codex", ...task, tools: ["shell"] }, "malformed_request"],
    ["a sandbox override", { target: "codex", ...task, sandbox: "danger-full-access" }, "malformed_request"],
    ["a target that is not granted (claude)", { target: "claude", ...task }, "target_not_granted"],
    ["its own harness", { target: "deepseek-acp", ...task }, "target_is_requester"],
  ])("refuses %s", async (_name, request, code) => {
    expect(await createDelegationHost(context()).handle(request)).toMatchObject({ ok: false, code });
    expect(invoke).not.toHaveBeenCalled();
  });
  it("refuses a second delegation and a recursive one", async () => {
    const host = createDelegationHost(context());
    await host.handle({ target: "codex", ...task });
    expect(await host.handle({ target: "codex", ...task })).toMatchObject({ ok: false, code: "limit_exceeded" });
    expect(await createDelegationHost(context(1)).handle({ target: "codex", ...task })).toMatchObject({ ok: false, code: "depth_exceeded" });
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
