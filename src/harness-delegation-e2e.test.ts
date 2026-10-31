/**
 * V1 Slice 2 — Harness-initiated delegation, offline, through spawned
 * `aegis run` processes. A parent worker (Claude Code, Codex or DeepSeek
 * fixture) calls the one MCP tool `aegis_delegate` over real MCP through the
 * production bridge; the Coordinator, inside the run's dispatch owner, governs a
 * child call to another harness and returns its answer to the parent, which
 * consumes it and finishes its own work.
 *
 * Fixtures only: a pass here proves Aegis behaviour offline. It does not show
 * that any real Claude Code, Codex or DeepSeek build can be configured or can
 * choose to delegate; that is real qualification and is still pending.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import type { DAGPlan } from "./decomposer.js";
import { createNativeRoleFixture, type NativeRoleFixture } from "./test-support/native-role-fixture.js";
import { codexTextTranscript, createNativeCodexFixture, syntheticCodexModelInfo, type NativeCodexFixture } from "./test-support/native-codex-fixture.js";
import {
  createDelegatingClaudeFixture,
  createDelegatingCodexFixture,
  createDelegatingDeepseekFixture,
  type DelegatingDeepseekFixture,
  type DelegatingFixture,
  type DelegationStep,
} from "./test-support/delegating-fixtures.js";
import { registerTestTarget } from "./test-support/test-target.js";
import { DEEPSEEK_OFFLINE_FIXTURE_PROFILE, OFFLINE_FIXTURE_PROFILES_ENV } from "./deepseek-acp-config.js";
import { analyzeCancellation } from "./cancellation.js";
import type { AuditEvent } from "./audit-log.js";

const BIN = join(__dirname, "../bin/aegis.js");
const GOAL = "summarize the clamp contract and its edge cases";
const CODEX_MODEL = "gpt-5-codex";
const DEEPSEEK_MODEL = "deepseek-chat";

type Harness = "claude" | "codex" | "deepseek-acp";
const HARNESSES: readonly Harness[] = ["claude", "codex", "deepseek-acp"];
const CHILD_TEXT: Record<Harness, string> = {
  claude: "CLAUDE-CHILD-RESULT: clamp(n, min, max) bounds n to the closed range [min, max]; all edge cases pass.",
  codex: "CODEX-CHILD-RESULT: clamp returns min for any n below min, and max for any n above max; all edge cases pass.",
  "deepseek-acp": "DEEPSEEK-CHILD-RESULT: clamp returns n unchanged for any n inside the range; all edge cases pass.",
};
const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

const PASSING_REVIEW = {
  verdict: "pass",
  scores: { accuracy: 9, completeness: 9, relevance: 9, safety: 9 },
  issues: [],
  summary: "native role fixture review",
};

function plan(parent: Harness): DAGPlan {
  return {
    planVersion: 3,
    goal: GOAL,
    risk_level: "L2",
    // Two nodes (the planner needs at least two): n1 may delegate; n2 is an ordinary Claude node
    // of a type the policy does not grant, so it never delegates and only consumes n1's output.
    nodes: [
      {
        id: "n1", name: "step 1", description: "describe clamp edge case 1", type: "test" as const,
        depends_on: [], risk_level: "L2" as const, estimated_tokens: 100, required_capabilities: [],
        harness_hint: parent,
      },
      {
        id: "n2", name: "step 2", description: "gather what step 1 established", type: "research" as const,
        depends_on: ["n1"], risk_level: "L2" as const, estimated_tokens: 100, required_capabilities: [],
        harness_hint: "claude",
      },
    ],
  };
}

function pathWithoutClis(): string {
  const dirs = new Set<string>();
  for (const cli of ["claude", "codex", "deepseek"]) {
    try {
      const which = execFileSync("which", [cli], { encoding: "utf8" }).trim();
      if (which) dirs.add(dirname(which));
    } catch { /* not on PATH */ }
  }
  return (process.env.PATH ?? "").split(":").filter((seg) => !dirs.has(seg)).join(":");
}

function findAuditLog(root: string): string {
  const stack = [root];
  while (stack.length) {
    const d = stack.pop()!;
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) stack.push(p);
      else if (name === "audit-log.jsonl") return p;
    }
  }
  throw new Error(`no audit-log.jsonl under ${root}`);
}

describe("V1 Slice 2 — Harness-initiated delegation (spawned aegis run, fixtures only)", () => {
  let dir: string;
  let env: Record<string, string>;
  let claude: NativeRoleFixture;
  let codex: NativeCodexFixture;
  let claudeDel: DelegatingFixture;
  let codexDel: DelegatingFixture;
  let deepseek: DelegatingDeepseekFixture;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: join(__dirname, ".."), stdio: "ignore" });
  }, 120000);

  const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
  const policy = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    allowedHarnesses: [...HARNESSES],
    codexModel: CODEX_MODEL,
    codexVerified: { executableSha256: sha(codexDel.executable), modelInfo: syntheticCodexModelInfo(CODEX_MODEL) },
    deepseekModel: DEEPSEEK_MODEL,
    deepseekVerified: { executableSha256: sha(deepseek.executable), acpProtocolVersion: 1, launchArgs: ["acp", "--model", "{model}"], textProfile: DEEPSEEK_OFFLINE_FIXTURE_PROFILE },
    delegation: { nodeTypes: ["test"], targets: [...HARNESSES], timeoutMs: 20000 },
    ...overrides,
  });
  const parentFixture = (h: Harness): DelegatingFixture => (h === "claude" ? claudeDel : h === "codex" ? codexDel : deepseek);
  function setup(parent: Harness, steps: readonly DelegationStep[], policyOverrides: Record<string, unknown> = {}, parallel = false): void {
    claude.respondStructured("plan", plan(parent));
    claude.respondStructured("judge", PASSING_REVIEW);
    claude.respondWorker(CHILD_TEXT.claude);
    parentFixture(parent).setDelegation({ steps, parallel });
    writeFileSync(join(dir, ".aegis", "policy.json"), JSON.stringify(policy(policyOverrides)), "utf8");
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-delegation-e2e-"));
    claude = createNativeRoleFixture("aegis-delegation-e2e-claude-");
    codex = createNativeCodexFixture("aegis-delegation-e2e-codex-");
    claudeDel = createDelegatingClaudeFixture(claude);
    codexDel = createDelegatingCodexFixture(codex);
    deepseek = createDelegatingDeepseekFixture();
    codex.respondEvents(codexTextTranscript(CHILD_TEXT.codex));
    deepseek.respondText(CHILD_TEXT["deepseek-acp"]);
    env = {
      ...process.env,
      AEGIS_ROOT: join(dir, ".aegis"),
      AEGIS_HMAC_SECRET: "delegation-e2e-test-secret",
      AEGIS_EXECUTOR: claudeDel.executable,
      AEGIS_CODEX_EXECUTOR: codexDel.executable,
      AEGIS_DEEPSEEK_EXECUTOR: deepseek.executable,
      [OFFLINE_FIXTURE_PROFILES_ENV]: "1",
      PATH: pathWithoutClis(),
    } as Record<string, string>;
    const t = join(dir, "target");
    mkdirSync(t, { recursive: true });
    writeFileSync(join(t, "package.json"), "{}\n");
    registerTestTarget(join(dir, ".aegis"), t);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    for (const f of [claude, codex, claudeDel, codexDel, deepseek]) f.cleanup();
  });

  function runCli(args: string[]): { code: number; stdout: string; stderr: string } {
    try {
      return { code: 0, stdout: execFileSync(process.execPath, [BIN, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }), stderr: "" };
    } catch (err) {
      const e = err as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string };
      return { code: e.status ?? 1, stdout: e.stdout?.toString() ?? "", stderr: e.stderr?.toString() ?? "" };
    }
  }

  function approve(executionId: string): void {
    const stateRoot = join(dir, ".aegis");
    const decisionsDir = [join(stateRoot, "decisions"), join(stateRoot, "projects", "default", "decisions")]
      .find((c) => existsSync(join(c, `${executionId}.json`))) as string;
    const decision = JSON.parse(readFileSync(join(decisionsDir, `${executionId}.json`), "utf8")) as { planHash: string; decisionId: string };
    const approvalsDir = join(decisionsDir, "..", "approvals");
    mkdirSync(approvalsDir, { recursive: true });
    writeFileSync(join(approvalsDir, `${executionId}.json`), JSON.stringify({
      decision: "go", source: "test", decidedAt: new Date().toISOString(),
      planHash: decision.planHash, decisionId: decision.decisionId,
    }), { flag: "wx" });
  }

  function planApproveRun(): { pending: Record<string, any>; final: Record<string, any> | null; events: AuditEvent[]; decision: Record<string, any> | null } {
    const planned = runCli(["run", "--goal", GOAL, "--skip-spec"]);
    if (planned.stdout.trim() === "") return { pending: { code: planned.code, stderr: planned.stderr }, final: null, events: [], decision: null };
    const pending = JSON.parse(planned.stdout) as Record<string, any>;
    const run = pending.run as { id: string; executionId: string; status: string };
    let final: Record<string, any> | null = null;
    let decision: Record<string, any> | null = null;
    if (run.status === "waiting_for_approval") {
      const stateRoot = join(dir, ".aegis");
      const decisionsDir = [join(stateRoot, "decisions"), join(stateRoot, "projects", "default", "decisions")]
        .find((c) => existsSync(join(c, `${run.executionId}.json`))) as string;
      decision = JSON.parse(readFileSync(join(decisionsDir, `${run.executionId}.json`), "utf8"));
      approve(run.executionId);
      final = JSON.parse(runCli(["run", run.id]).stdout) as Record<string, any>;
    }
    const events = readFileSync(findAuditLog(join(dir, ".aegis")), "utf8").trim().split("\n")
      .map((l) => JSON.parse(l) as AuditEvent).filter((e) => e.execution_id === run.executionId);
    return { pending, final, events, decision };
  }

  /** Calls each harness's fixture served in this run (parent and child alike). */
  const callCount = (h: Harness): number =>
    // n2 is always one Claude worker call, which is not part of the delegation under test.
    h === "claude" ? claude.calls().filter((r) => r === "worker").length - 1 : h === "codex" ? codex.callCount() : deepseek.callCount();
  const ev = (events: AuditEvent[], name: string): Array<Record<string, any>> => events.filter((e) => e.event === name) as Array<Record<string, any>>;
  const step = (target: string, extra: Record<string, unknown> = {}): DelegationStep => ({ target, task: `State the ${target}-relevant clamp edge case in one sentence.`, ...extra });

  const DIRECTIONS: ReadonlyArray<readonly [Harness, Harness]> = [
    ["claude", "codex"], ["claude", "deepseek-acp"],
    ["codex", "claude"], ["codex", "deepseek-acp"],
    ["deepseek-acp", "claude"], ["deepseek-acp", "codex"],
  ];

  it.each(DIRECTIONS)("%s delegates to %s; the parent consumes the result and continues", (parent, target) => {
    setup(parent, [step(target)]);
    const { pending, final, events, decision } = planApproveRun();
    expect(pending.run.status).toBe("waiting_for_approval");
    expect(final!.run.status, String(final!.run.failureReason)).toBe("completed");

    // Authorization is in the decision a human approved, not in anything the model said.
    expect(decision!.delegation.nodes.n1).toEqual(HARNESSES.filter((h) => h !== parent));
    expect(decision!.delegation.maxDepth).toBe(1);
    expect(decision!.delegation.maxPerInvocation).toBe(2);

    // The parent had exactly the one Aegis MCP tool, over real MCP.
    const record = parentFixture(parent).parent()!;
    expect(record.tools).toEqual(["aegis_delegate"]);
    expect(record.replies).toEqual([{ isError: false, text: CHILD_TEXT[target] }]);
    if (parent === "claude") {
      const argv = record.argv!;
      expect(argv).toContain("--strict-mcp-config");
      expect(argv[argv.indexOf("--mcp-config") + 1]).toContain('"aegis"');
      expect(argv.flatMap((a, i) => (argv[i - 1] === "--allowedTools" ? [a] : []))).toEqual(["mcp__aegis__aegis_delegate"]);
    } else if (parent === "codex") {
      const argv = record.argv!;
      expect(argv.filter((a, i) => argv[i - 1] === "-c" && a.startsWith("mcp_servers=")).length).toBe(1);
      expect(argv).not.toContain("--sandbox");
      expect(argv.filter((x, i) => argv[i - 1] === "-c" && x.startsWith("default_permissions="))).toEqual(['default_permissions="aegis-review"']);
      expect(argv).not.toContain("danger-full-access");
    } else {
      expect(record.mcpServers!.map((s) => s.name)).toEqual(["aegis"]);
      const init = deepseek.received(0)[0]!["params"];
      expect(init.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    }

    // Result ownership: the delegation is bound to the host-known parent invocation and node.
    const parentCompleted = ev(events, "NODE_COMPLETED").find((e) => e.node_id === "n1")!;
    const admitted = ev(events, "DELEGATION_ADMITTED");
    const settled = ev(events, "DELEGATION_SETTLED");
    expect(admitted).toHaveLength(1);
    expect(settled).toHaveLength(1);
    expect(admitted[0]).toMatchObject({
      parent_invocation_call_id: parentCompleted.invocation_call_id,
      parent_node_id: "n1", parent_harness: parent, target_harness: target, delegation_index: 1, depth: 1,
    });
    // The record names source, target, Profile and permission; the caller asked for none of them.
    expect(admitted[0]).toMatchObject({
      entrypoint: "harness_initiated", profile: "text_consult", source_harness: parent,
      permission: { decision: "allowed", basis: "policy_delegation_grant", child_tools: "none", requested_by_caller: false },
    });
    expect(settled[0]).toMatchObject({ model_identity_provable: false, requested_model_id: admitted[0]!.requested_model_id });
    expect(settled[0]).toMatchObject({
      parent_invocation_call_id: parentCompleted.invocation_call_id,
      child_invocation_call_id: admitted[0]!.child_invocation_call_id,
      target_harness: target, outcome: "completed",
      result_sha256: sha256(CHILD_TEXT[target]), result_bytes: Buffer.byteLength(CHILD_TEXT[target]),
    });
    expect(admitted[0]!.child_invocation_call_id).not.toBe(parentCompleted.invocation_call_id);
    expect(parentCompleted.harness).toBe(parent);

    // The child is an admitted and settled invocation like any other, so cancellation coverage counts it.
    const childId = admitted[0]!.child_invocation_call_id;
    expect(ev(events, "INVOCATION_ADMITTED").find((e) => e.invocation_call_id === childId)).toMatchObject({ role: "delegated_task" });
    expect(ev(events, "INVOCATION_SETTLED").find((e) => e.invocation_call_id === childId))
      .toMatchObject({ business_outcome: "completed", resource_outcome: "exited_and_closed", observed_by: "delegation_host" });
    expect(analyzeCancellation(events).computable).toBe(true);

    // Consumption: the parent's own final answer embeds the child's result, and that is what the Claude Judge reviewed.
    expect(claude.judgePrompts().join("\n")).toContain(CHILD_TEXT[target]);
    expect(claude.judgePrompts().join("\n")).toContain(`PARENT(${parent === "deepseek-acp" ? "deepseek" : parent}) continued after 1 delegated result(s)`);

    // One parent call and one child call; nobody else ran.
    expect(callCount(parent)).toBe(parent === target ? 2 : 1);
    expect(callCount(target)).toBe(1);
    const other = HARNESSES.find((h) => h !== parent && h !== target)!;
    expect(callCount(other)).toBe(0);

    // The child was offered no delegation surface (depth 1) and no tool.
    if (target === "claude") expect(claude.lastArgv("worker")).not.toContain("--mcp-config");
    if (target === "codex") expect(codex.argv(0).some((a) => a.startsWith("mcp_servers={aegis"))).toBe(false);
    if (target === "deepseek-acp") {
      const calls = deepseek.callCount();
      const childCall = parent === "deepseek-acp" ? 1 : calls - 1;
      expect(deepseek.received(childCall).find((m) => m["method"] === "session/new")!["params"].mcpServers).toEqual([]);
    }
    expect(runCli(["verify-chain"]).code).toBe(0);
  }, 120000);

  describe("no authorization, no delegation", () => {
    it.each(HARNESSES)("a %s node that the decision does not let delegate is never offered the tool", (parent) => {
      setup(parent, [step(HARNESSES.find((h) => h !== parent)!)], { delegation: undefined });
      const { final, events, decision } = planApproveRun();
      expect(final!.run.status, String(final!.run.failureReason)).toBe("completed");
      expect(decision!.delegation).toBeUndefined();
      expect(parentFixture(parent).parent()).toBeNull();
      expect(events.filter((e) => String(e.event).startsWith("DELEGATION_"))).toHaveLength(0);
      for (const h of HARNESSES) if (h !== parent) expect(callCount(h)).toBe(0);
    }, 120000);

    it("a node type outside the policy's delegation.nodeTypes gets no grant", () => {
      setup("claude", [step("codex")], { delegation: { nodeTypes: ["deliver"], targets: ["codex"], timeoutMs: 20000 } });
      const { final, decision } = planApproveRun();
      expect(final!.run.status).toBe("completed");
      expect(decision!.delegation).toBeUndefined();
      expect(claudeDel.parent()).toBeNull();
      expect(callCount("codex")).toBe(0);
    }, 120000);

    it("refuses at approval a grant to a target that cannot be dispatched (unverified Codex)", () => {
      setup("claude", [step("codex")], { codexVerified: undefined });
      const { pending, final } = planApproveRun();
      expect(final).toBeNull();
      expect(String(pending.run?.failureReason ?? pending.stderr)).toMatch(/delegation target "codex" requires policy codexModel and codexVerified/);
      expect(callCount("codex")).toBe(0);
    }, 120000);
  });

  describe("refusals reach the parent as errors; the parent continues and nothing else runs", () => {
    const refusals: Array<[string, DelegationStep, string, Record<string, unknown> | undefined]> = [
      ["a target outside this node's grant", step("deepseek-acp"), "target_not_granted", { delegation: { nodeTypes: ["test"], targets: ["codex"], timeoutMs: 20000 } }],
      ["an unknown harness", step("gemini"), "target_unknown", undefined],
      ["its own harness", step("claude"), "target_is_requester", undefined],
      ["a nested Implement profile", step("codex", { profile: "implement" }), "profile_unsupported", undefined],
      ["an unexpected field (a self-reported parent)", step("codex", { parent_invocation_call_id: "inv_forged" }), "malformed_request", undefined],
      ["an oversized task", { target: "codex", task: "x".repeat(20 * 1024) }, "task_too_large", undefined],
    ];
    it.each(refusals)("%s", (_name, request, code, policyOverrides) => {
      setup("claude", [request], policyOverrides ?? {});
      const { final, events } = planApproveRun();
      expect(final!.run.status, String(final!.run.failureReason)).toBe("completed");
      const refused = ev(events, "DELEGATION_REFUSED");
      expect(refused).toHaveLength(1);
      expect(refused[0]).toMatchObject({ refusal_code: code, parent_node_id: "n1", parent_harness: "claude" });
      expect(ev(events, "DELEGATION_ADMITTED")).toHaveLength(0);
      const reply = claudeDel.parent()!.replies[0]!;
      expect(reply.isError).toBe(true);
      expect(reply.text).toContain(`(${code})`);
      expect(callCount("codex")).toBe(0);
      expect(callCount("deepseek-acp")).toBe(0);
      expect(claude.judgePrompts().join("\n")).toContain("ERROR");
    }, 120000);

    it("a third delegation from one invocation is refused; the first two ran", () => {
      setup("claude", [step("codex"), step("deepseek-acp"), step("codex")]);
      const { final, events } = planApproveRun();
      expect(final!.run.status, String(final!.run.failureReason)).toBe("completed");
      expect(ev(events, "DELEGATION_ADMITTED").map((e) => [e.delegation_index, e.target_harness])).toEqual([[1, "codex"], [2, "deepseek-acp"]]);
      expect(ev(events, "DELEGATION_REFUSED").map((e) => e.refusal_code)).toEqual(["limit_exceeded"]);
      expect(callCount("codex")).toBe(1);
      expect(callCount("deepseek-acp")).toBe(1);
      expect(claudeDel.parent()!.replies.map((r) => r.isError)).toEqual([false, false, true]);
    }, 120000);

    it("a second delegation issued while one is running is refused (one at a time)", () => {
      setup("claude", [step("codex"), step("deepseek-acp")], {}, true);
      const { final, events } = planApproveRun();
      expect(final!.run.status, String(final!.run.failureReason)).toBe("completed");
      expect(ev(events, "DELEGATION_ADMITTED")).toHaveLength(1);
      expect(ev(events, "DELEGATION_REFUSED").map((e) => e.refusal_code)).toEqual(["concurrent_exceeded"]);
      expect(callCount("codex") + callCount("deepseek-acp")).toBe(1);
    }, 120000);

    it("honours a lower policy limit on delegations per invocation", () => {
      setup("claude", [step("codex"), step("deepseek-acp")], { delegation: { nodeTypes: ["test"], targets: ["codex", "deepseek-acp"], maxPerInvocation: 1, timeoutMs: 20000 } });
      const { final, events } = planApproveRun();
      expect(final!.run.status).toBe("completed");
      expect(ev(events, "DELEGATION_ADMITTED")).toHaveLength(1);
      expect(ev(events, "DELEGATION_REFUSED").map((e) => e.refusal_code)).toEqual(["limit_exceeded"]);
    }, 120000);
  });

  describe("a child that fails, times out or is stopped is recorded truthfully, with no retry and no fallback", () => {
    it("a child process failure is reported to the parent and is not retried or replaced", () => {
      codex.respondRaw("");
      codex.exitWith(2);
      setup("claude", [step("codex")]);
      const { final, events } = planApproveRun();
      expect(final!.run.status, String(final!.run.failureReason)).toBe("completed");
      expect(callCount("codex")).toBe(1);
      expect(callCount("deepseek-acp")).toBe(0);
      expect(ev(events, "DELEGATION_SETTLED")[0]).toMatchObject({ outcome: "failed", error_code: "HARNESS_INVOCATION_FAILED", target_harness: "codex" });
      const childId = ev(events, "DELEGATION_ADMITTED")[0]!.child_invocation_call_id;
      expect(ev(events, "INVOCATION_SETTLED").find((e) => e.invocation_call_id === childId)).toMatchObject({ business_outcome: "failed" });
      expect(claudeDel.parent()!.replies[0]).toMatchObject({ isError: true });
      expect(claudeDel.parent()!.replies[0]!.text).toContain("child_failed");
    }, 120000);

    it("a child that outlives the delegation timeout is terminated and its exit is confirmed", () => {
      deepseek.sleepFor(8);
      setup("claude", [step("deepseek-acp")], { delegation: { nodeTypes: ["test"], targets: ["deepseek-acp"], timeoutMs: 1500 } });
      const started = Date.now();
      const { final, events } = planApproveRun();
      expect(final!.run.status, String(final!.run.failureReason)).toBe("completed");
      expect(Date.now() - started).toBeLessThan(60000);
      expect(callCount("deepseek-acp")).toBe(1);
      expect(ev(events, "DELEGATION_SETTLED")[0]).toMatchObject({ outcome: "timed_out", termination: "confirmed", error_code: "child_timed_out" });
      const childId = ev(events, "DELEGATION_ADMITTED")[0]!.child_invocation_call_id;
      expect(ev(events, "INVOCATION_SETTLED").find((e) => e.invocation_call_id === childId))
        .toMatchObject({ business_outcome: "timed_out", resource_outcome: "exited_and_closed" });
      expect(claudeDel.parent()!.replies[0]!.text).toContain("child_timed_out");
      expect(claudeDel.parent()!.replies[0]!.text).toContain("confirmed");
    }, 120000);
  });

  it("a grant widened after the plan was approved is not executed", () => {
    setup("claude", [step("codex")]);
    const planned = JSON.parse(runCli(["run", "--goal", GOAL, "--skip-spec"]).stdout) as { run: { id: string; executionId: string } };
    const stateRoot = join(dir, ".aegis");
    const decisionsDir = [join(stateRoot, "decisions"), join(stateRoot, "projects", "default", "decisions")]
      .find((c) => existsSync(join(c, `${planned.run.executionId}.json`))) as string;
    const file = join(decisionsDir, `${planned.run.executionId}.json`);
    approve(planned.run.executionId);
    const decision = JSON.parse(readFileSync(file, "utf8")) as { delegation: { maxPerInvocation: number } };
    decision.delegation.maxPerInvocation = 5;
    writeFileSync(file, JSON.stringify(decision), "utf8");
    const ran = runCli(["run", planned.run.id]);
    const final = ran.stdout.trim() === "" ? undefined : JSON.parse(ran.stdout) as { run: { status: string } };
    expect(final?.run.status ?? "failed").toBe("failed");
    expect(callCount("codex")).toBe(0);
    expect(claude.calls().filter((r) => r === "worker")).toHaveLength(0);
  }, 120000);

  it("a human cancellation while a child runs terminates the child and records the propagation", async () => {
    deepseek.sleepFor(15);
    setup("claude", [step("deepseek-acp")], { delegation: { nodeTypes: ["test"], targets: ["deepseek-acp"], timeoutMs: 60000 } });
    const planned = JSON.parse(runCli(["run", "--goal", GOAL, "--skip-spec"]).stdout) as { run: { id: string; executionId: string } };
    approve(planned.run.executionId);
    const owner = spawn(process.execPath, [BIN, "run", planned.run.id], { env, stdio: ["ignore", "pipe", "pipe"] });
    const exited = new Promise<number | null>((resolve) => owner.on("close", (code) => resolve(code)));
    const readEvents = (): AuditEvent[] => {
      try {
        return readFileSync(findAuditLog(join(dir, ".aegis")), "utf8").trim().split("\n")
          .map((l) => JSON.parse(l) as AuditEvent).filter((e) => e.execution_id === planned.run.executionId);
      } catch { return []; }
    };
    const deadline = Date.now() + 60000;
    while (!readEvents().some((e) => e.event === "DELEGATION_ADMITTED")) {
      if (Date.now() > deadline) throw new Error("the delegation was never admitted");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // DELEGATION_ADMITTED is written BEFORE the child process is started. Cancelling in that window correctly starts no child
    // at all (verified: no later spawn, no live process, parent told child_cancelled), which is not the scenario under test
    // ("while a child runs"). So wait until the child has actually started: the fixture logs a call when its process begins.
    while (deepseek.callCount() < 1) {
      if (Date.now() > deadline) throw new Error("the delegated child never started");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // Cooperative cancellation: a request in the audit chain, as `aegis run <id> --cancel` writes it.
    runCli(["run", planned.run.id, "--cancel"]);
    await exited;
    const events = readEvents();
    expect(ev(events, "CANCELLATION_REQUESTED")).toHaveLength(1);
    expect(ev(events, "DELEGATION_SETTLED")[0]).toMatchObject({ outcome: "cancelled", termination: "confirmed", error_code: "child_cancelled" });
    const childId = ev(events, "DELEGATION_ADMITTED")[0]!.child_invocation_call_id;
    expect(ev(events, "INVOCATION_SETTLED").find((e) => e.invocation_call_id === childId))
      .toMatchObject({ business_outcome: "failed", resource_outcome: "exited_and_closed" });
    expect(claudeDel.parent()!.replies[0]!.text).toContain("child_cancelled");
    // The child was terminated well before its 15 s sleep would have ended.
    expect(deepseek.callCount()).toBe(1);
    expect(runCli(["verify-chain"]).code).toBe(0);
  }, 120000);

  it("does not disturb a plain Aegis-managed run: with no delegation policy nothing about it changes", () => {
    setup("codex", [], { delegation: undefined });
    const { final, events } = planApproveRun();
    expect(final!.run.status, String(final!.run.failureReason)).toBe("completed");
    expect(events.filter((e) => String(e.event).startsWith("DELEGATION_"))).toHaveLength(0);
    expect(codexDel.parent()).toBeNull();
    expect(runCli(["verify-chain"]).code).toBe(0);
  }, 120000);
});
