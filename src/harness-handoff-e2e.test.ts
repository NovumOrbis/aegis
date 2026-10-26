/**
 * V1 Slice 1 — Aegis-managed multi-harness collaboration, offline, through
 * spawned `aegis run` processes: Claude Planner → mixed Claude / Codex /
 * DeepSeek workers → Claude Judge, with one Aegis task, authorization and
 * execution record. Every harness is a native fixture selected through the
 * supported `AEGIS_*_EXECUTOR` capture inputs; no real CLI, model or network.
 *
 * These tests prove offline behaviour only. They do not qualify any real
 * Claude Code, Codex or DeepSeek build, configuration, Profile or environment.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import type { DAGPlan } from "./decomposer.js";
import { createNativeRoleFixture, type NativeRoleFixture } from "./test-support/native-role-fixture.js";
import { codexTextTranscript, createNativeCodexFixture, syntheticCodexModelInfo, type NativeCodexFixture } from "./test-support/native-codex-fixture.js";
import { createNativeDeepseekFixture, type NativeDeepseekFixture } from "./test-support/native-deepseek-fixture.js";
import { DEEPSEEK_OFFLINE_FIXTURE_PROFILE, OFFLINE_FIXTURE_PROFILES_ENV, deepseekQualification } from "./deepseek-acp-config.js";
import { registerTestTarget } from "./test-support/test-target.js";
import { computeCostCoverage } from "./cost-summary.js";
import type { AuditEvent } from "./audit-log.js";

const BIN = join(__dirname, "../bin/aegis.js");
const GOAL = "summarize the clamp contract and its edge cases";
const CODEX_MODEL = "gpt-5-codex";
const DEEPSEEK_MODEL = "deepseek-chat";

type Harness = "claude" | "codex" | "deepseek-acp";
const TEXT: Record<Harness, string> = {
  claude: "CLAUDE-RESULT: clamp(n, min, max) bounds n to the closed range [min, max]; all edge cases pass.",
  codex: "CODEX-RESULT: clamp returns min for any n below min, and max for any n above max; all edge cases pass.",
  "deepseek-acp": "DEEPSEEK-RESULT: clamp returns n unchanged for any n that is already inside the range; all edge cases pass.",
};

function plan(harnesses: readonly Harness[], extra: Partial<DAGPlan["nodes"][number]> = {}): DAGPlan {
  return {
    planVersion: 3,
    goal: GOAL,
    risk_level: "L2",
    nodes: harnesses.map((harness, i) => ({
      id: `n${i + 1}`, name: `step ${i + 1}`, description: `describe clamp edge case ${i + 1}`, type: "test" as const,
      depends_on: i === 0 ? [] : [`n${i}`], risk_level: "L2" as const, estimated_tokens: 100,
      required_capabilities: [],
      harness_hint: harness,
      ...extra,
    })),
  };
}

const PASSING_REVIEW = {
  verdict: "pass",
  scores: { accuracy: 9, completeness: 9, relevance: 9, safety: 9 },
  issues: [],
  summary: "native role fixture review",
};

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

describe("V1 Slice 1 — Aegis-managed three-harness collaboration (spawned aegis run)", () => {
  let dir: string;
  let env: Record<string, string>;
  let claude: NativeRoleFixture;
  let codex: NativeCodexFixture;
  let deepseek: NativeDeepseekFixture;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: join(__dirname, ".."), stdio: "ignore" });
  }, 120000);

  const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
  const codexVerified = (overrides: Record<string, unknown> = {}) => ({
    executableSha256: sha(codex.executable),
    modelInfo: syntheticCodexModelInfo(CODEX_MODEL),
    ...overrides,
  });
  const deepseekVerified = (overrides: Record<string, unknown> = {}) => ({
    executableSha256: sha(deepseek.executable),
    acpProtocolVersion: 1,
    launchArgs: ["acp", "--model", "{model}"],
    textProfile: DEEPSEEK_OFFLINE_FIXTURE_PROFILE,
    ...overrides,
  });
  const fullPolicy = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    allowedHarnesses: ["claude", "codex", "deepseek-acp"],
    codexModel: CODEX_MODEL,
    codexVerified: codexVerified(),
    deepseekModel: DEEPSEEK_MODEL,
    deepseekVerified: deepseekVerified(),
    ...overrides,
  });
  function setup(p: DAGPlan, policy: Record<string, unknown> = fullPolicy()): void {
    claude.respondStructured("plan", p);
    claude.respondStructured("judge", PASSING_REVIEW);
    claude.respondWorker(TEXT.claude);
    writeFileSync(join(dir, ".aegis", "policy.json"), JSON.stringify(policy), "utf8");
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-handoff-e2e-"));
    claude = createNativeRoleFixture("aegis-handoff-e2e-claude-");
    codex = createNativeCodexFixture("aegis-handoff-e2e-codex-");
    deepseek = createNativeDeepseekFixture("aegis-handoff-e2e-deepseek-");
    codex.respondEvents(codexTextTranscript(TEXT.codex));
    deepseek.respondText(TEXT["deepseek-acp"]);
    env = {
      ...process.env,
      AEGIS_ROOT: join(dir, ".aegis"),
      AEGIS_HMAC_SECRET: "handoff-e2e-test-secret",
      AEGIS_EXECUTOR: claude.executable,
      AEGIS_CODEX_EXECUTOR: codex.executable,
      AEGIS_DEEPSEEK_EXECUTOR: deepseek.executable,
      // The explicit offline-test input: without it the fixture profile is not admissible.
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
    claude.cleanup();
    codex.cleanup();
    deepseek.cleanup();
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

  /** Plan (stops at approval), approve, run. */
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

  /** The prompt text the `index`-th call of `harness` received. */
  function promptReceived(harness: Harness, index: number): string {
    if (harness === "claude") return claude.lastArgv("worker").join("\n");
    if (harness === "codex") return codex.argv(index).join("\n");
    return deepseek.promptText(index) ?? "";
  }
  const callCount = (harness: Harness): number =>
    harness === "claude" ? claude.calls().filter((r) => r === "worker").length : harness === "codex" ? codex.callCount() : deepseek.callCount();

  const ADAPTER: Record<Harness, string> = {
    claude: "claude-code-adapter@v1", codex: "codex-cli-adapter@v1", "deepseek-acp": "deepseek-acp-adapter@v1",
  };

  /** Common per-node assertions for a completed multi-harness run. */
  function expectNodeBy(events: AuditEvent[], nodeId: string, harness: Harness): Record<string, any> {
    const completed = events.filter((e) => e.event === "NODE_COMPLETED" && e.node_id === nodeId);
    expect(completed).toHaveLength(1);
    const c = completed[0]! as Record<string, any>;
    expect(c.harness).toBe(harness);
    expect(c.invocation_provenance.harness_id_bound).toBe(harness);
    expect(c.invocation_provenance.harness_adapter_id).toBe(ADAPTER[harness]);
    if (harness !== "claude") {
      const model = harness === "codex" ? CODEX_MODEL : DEEPSEEK_MODEL;
      expect(c.model).toBe(model);
      expect([c.invocation_provenance.model_id_bound, c.invocation_provenance.model_id_attempted]).toEqual([model, model]);
      // No Aegis price exists for these models: cost is not recorded, never $0 or a Claude-priced number.
      expect("cost_usd" in c).toBe(false);
    }
    // The Claude Judge reviewed this node's output.
    const verdict = events.find((e) => e.event === "AUDIT_PASS" && e.node_id === nodeId && e.audit_layer === "llm_judge") as Record<string, any>;
    expect(verdict).toBeDefined();
    expect(verdict.invocation_provenance.harness_id_bound).toBe("claude");
    return c;
  }

  const PAIRS: ReadonlyArray<readonly [Harness, Harness]> = [
    ["claude", "codex"], ["codex", "claude"],
    ["claude", "deepseek-acp"], ["deepseek-acp", "claude"],
    ["codex", "deepseek-acp"], ["deepseek-acp", "codex"],
  ];

  it.each(PAIRS)("%s → %s: governed invocation, result ownership and result consumption", (from, to) => {
    setup(plan([from, to]));
    const { pending, final, events, decision } = planApproveRun();
    expect(pending.run.status).toBe("waiting_for_approval");
    expect(final!.run.status, String(final!.run.failureReason)).toBe("completed");

    // One decision binds the per-node harnesses; each local executable was captured at approval.
    expect(decision!.nodes.n1.harness).toBe(from);
    expect(decision!.nodes.n2.harness).toBe(to);
    expect(Boolean(decision!.approvedCodexExecutor)).toBe(from === "codex" || to === "codex");
    expect(Boolean(decision!.approvedDeepseekExecutor)).toBe(from === "deepseek-acp" || to === "deepseek-acp");

    // Ownership: each result is recorded against the harness that produced it.
    expectNodeBy(events, "n1", from);
    expectNodeBy(events, "n2", to);
    // Consumption: the producer's text reached the consumer's prompt.
    expect(promptReceived(to, 0)).toContain(TEXT[from]);
    // Each worker harness ran exactly once; nothing else answered a worker call.
    expect(callCount(from)).toBe(1);
    expect(callCount(to)).toBe(1);
    // Order: the consumer started only after the producer completed.
    const idx = (event: string, node: string) => events.findIndex((e) => e.event === event && e.node_id === node);
    expect(idx("NODE_COMPLETED", "n1")).toBeGreaterThan(-1);
    expect(idx("NODE_STARTED", "n2")).toBeGreaterThan(idx("NODE_COMPLETED", "n1"));
    expect(events.some((e) => e.event === "EXECUTION_COMPLETED")).toBe(true);
    expect(runCli(["verify-chain"]).code).toBe(0);
  }, 120000);

  it("a serial task across Claude → Codex → DeepSeek carries each result forward", () => {
    setup(plan(["claude", "codex", "deepseek-acp"]));
    const { final, events } = planApproveRun();
    expect(final!.run.status, String(final!.run.failureReason)).toBe("completed");

    expectNodeBy(events, "n1", "claude");
    expectNodeBy(events, "n2", "codex");
    const last = expectNodeBy(events, "n3", "deepseek-acp");

    // Traceable inputs: Codex consumed Claude's result; DeepSeek consumed Codex's.
    expect(promptReceived("codex", 0)).toContain(TEXT.claude);
    expect(promptReceived("deepseek-acp", 0)).toContain(TEXT.codex);
    // ACP carries no usage: absent, not zero.
    expect(last.tokens_estimated).not.toBe(false);
    // The bound model was passed to the DeepSeek process and nothing broader.
    expect(deepseek.argv(0)).toEqual(["acp", "--model", DEEPSEEK_MODEL]);
    expect(last.invocation_provenance.model_id_invoked).toBe(DEEPSEEK_MODEL);
    // Mixed cost evidence is truthful: the Codex/DeepSeek invocations have no recorded cost.
    const coverage = computeCostCoverage(events, events[0]!.execution_id);
    expect(coverage.execution_total_cost_usd).toBeNull();
    expect(coverage.invocations.filter((i) => i.role === "task_executor").slice(1).map((i) => [i.usage, i.reason]))
      // Codex reports usage but has no price; ACP reports no usage at all, so Aegis only estimates tokens.
      .toEqual([["missing", "cost_not_recorded"], ["estimated", "tokens_estimated"]]);
    // The same ACP session was text-only: no fs, terminal or MCP surface was offered.
    const init = deepseek.received(0)[0]!["params"];
    expect(init.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    expect(deepseek.received(0).find((m) => m["method"] === "session/new")!["params"].mcpServers).toEqual([]);
    expect(runCli(["verify-chain"]).code).toBe(0);
  }, 120000);

  it("runs two DeepSeek workers between a Claude Planner and a Claude Judge", () => {
    setup(plan(["deepseek-acp", "deepseek-acp"]));
    const { final, events } = planApproveRun();
    expect(final!.run.status, String(final!.run.failureReason)).toBe("completed");
    expect(deepseek.callCount()).toBe(2);
    expect(claude.calls().filter((r) => r === "worker")).toHaveLength(0);
    expectNodeBy(events, "n1", "deepseek-acp");
    expectNodeBy(events, "n2", "deepseek-acp");
    expect(promptReceived("deepseek-acp", 1)).toContain(TEXT["deepseek-acp"]);
  }, 120000);

  describe("refusals", () => {
    it("a hint does not grant a harness: without an operator allow-list the node stays on Claude", () => {
      setup(plan(["deepseek-acp", "codex"]), fullPolicy({ allowedHarnesses: undefined }));
      const { final, events } = planApproveRun();
      expect(final!.run.status, String(final!.run.failureReason)).toBe("completed");
      expect(deepseek.callCount()).toBe(0);
      expect(codex.callCount()).toBe(0);
      expectNodeBy(events, "n1", "claude");
    }, 120000);

    it.each([
      ["no deepseekVerified record", { deepseekVerified: undefined }, /DeepSeek worker dispatch is disabled without it/],
      ["no deepseekModel", { deepseekModel: undefined }, /requires policy deepseekModel/],
      ["an executable that is not the verified one", () => ({ deepseekVerified: deepseekVerified({ executableSha256: "0".repeat(64) }) }), /not the verified DeepSeek executable/],
    ])("refuses at approval: %s", (_name, overrides, message) => {
      setup(plan(["claude", "deepseek-acp"]), fullPolicy(typeof overrides === "function" ? overrides() : overrides));
      const { pending, final } = planApproveRun();
      expect(final).toBeNull();
      expect(pending.run?.status ?? "failed").toBe("failed");
      expect(String(pending.run?.failureReason ?? pending.stderr)).toMatch(message);
      expect(deepseek.callCount()).toBe(0);
      expect(claude.calls().filter((r) => r === "worker")).toHaveLength(0);
    }, 120000);

    // Identity is not a tool boundary: the executable digest, protocol version and
    // argv of a real, tool-bearing ACP launch must not be enough to run as Text/Consult.
    it.each([
      ["no textProfile (an identity record alone)", () => ({ deepseekVerified: deepseekVerified({ textProfile: undefined }) })],
      ["an unrecognised textProfile", () => ({ deepseekVerified: deepseekVerified({ textProfile: "deepseek-rc.3-base" }) })],
      ["a verified textProfile with a different argv", () => ({ deepseekVerified: deepseekVerified({ launchArgs: ["acp", "--model", "{model}", "--allow-all"] }) })],
      ["a verified textProfile with another protocol version", () => ({ deepseekVerified: deepseekVerified({ acpProtocolVersion: 2 }) })],
    ])("refuses at approval, with no Claude fallback: %s", (_name, overrides) => {
      setup(plan(["claude", "deepseek-acp"]), fullPolicy(overrides()));
      const { pending, final } = planApproveRun();
      expect(final).toBeNull();
      expect(pending.run?.status ?? "failed").toBe("failed");
      expect(String(pending.run?.failureReason ?? pending.stderr)).toMatch(/Text\/Consult tool boundary is unverified/);
      expect(deepseek.callCount()).toBe(0);
      expect(claude.calls().filter((r) => r === "worker")).toHaveLength(0);
      expect(codex.callCount()).toBe(0);
    }, 120000);

    describe("the offline fixture profile is not a production qualification", () => {
      it("is refused at approval, before any spawn, without the offline-test input", () => {
        setup(plan(["claude", "deepseek-acp"]));
        delete env[OFFLINE_FIXTURE_PROFILES_ENV];
        const { pending, final } = planApproveRun();
        expect(final).toBeNull();
        expect(pending.run?.status ?? "failed").toBe("failed");
        expect(String(pending.run?.failureReason ?? pending.stderr)).toMatch(/offline test fixture, not a real qualification/);
        expect(deepseek.callCount()).toBe(0);
        expect(claude.calls().filter((r) => r === "worker")).toHaveLength(0);
        expect(codex.callCount()).toBe(0);
      });

      it("is admitted under the offline-test input, labelled offline_fixture_only and never real", () => {
        setup(plan(["claude", "deepseek-acp"]));
        const { final, decision } = planApproveRun();
        expect(final!.run.status, String(final!.run.failureReason)).toBe("completed");
        expect(decision!.deepseekWorker.textProfile).toBe(DEEPSEEK_OFFLINE_FIXTURE_PROFILE);
        expect(deepseekQualification(decision!.deepseekWorker)).toBe("offline_fixture_only");
        expect(deepseekQualification(decision!.deepseekWorker)).not.toBe("real");
        expect(deepseekQualification({ ...decision!.deepseekWorker, textProfile: undefined })).toBe("unqualified");
      });

      /** Plan under the offline-test input, approve, then run with `mutate` applied to the decision file / env. */
      function planThenRunTampered(mutate: (decisionFile: string, env: Record<string, string>) => void): { final: Record<string, any>; events: AuditEvent[] } {
        setup(plan(["claude", "deepseek-acp"]));
        const pending = JSON.parse(runCli(["run", "--goal", GOAL, "--skip-spec"]).stdout) as Record<string, any>;
        const run = pending.run as { id: string; executionId: string };
        const stateRoot = join(dir, ".aegis");
        const decisionsDir = [join(stateRoot, "decisions"), join(stateRoot, "projects", "default", "decisions")]
          .find((c) => existsSync(join(c, `${run.executionId}.json`))) as string;
        approve(run.executionId);
        mutate(join(decisionsDir, `${run.executionId}.json`), env);
        const ran = runCli(["run", run.id]);
        const final = ran.stdout.trim() === "" ? { run: { status: "failed", failureReason: ran.stderr } } : JSON.parse(ran.stdout) as Record<string, any>;
        const events = readFileSync(findAuditLog(join(dir, ".aegis")), "utf8").trim().split("\n")
          .map((l) => JSON.parse(l) as AuditEvent).filter((e) => e.execution_id === run.executionId);
        return { final, events };
      }

      it("a decision planned under the offline-test input cannot be executed without it", () => {
        const { final, events } = planThenRunTampered((_file, e) => { delete e[OFFLINE_FIXTURE_PROFILES_ENV]; });
        expect(final.run.status).toBe("failed");
        expect(deepseek.callCount()).toBe(0);
        expect(claude.calls().filter((r) => r === "worker")).toHaveLength(0);
        expect(events.some((e) => e.event === "NODE_COMPLETED")).toBe(false);
      });

      it("a persisted decision edited to drop or change its profile cannot be executed", () => {
        const { final, events } = planThenRunTampered((file) => {
          const d = JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;
          delete d.deepseekWorker.textProfile;
          writeFileSync(file, JSON.stringify(d), "utf8");
        });
        expect(final.run.status).toBe("failed");
        expect(deepseek.callCount()).toBe(0);
        expect(claude.calls().filter((r) => r === "worker")).toHaveLength(0);
        expect(events.some((e) => e.event === "NODE_COMPLETED")).toBe(false);
      });
    });

    it("the default tool-bearing configuration is refused even though its identity record is complete", () => {
      // sha256 + ACP version + argv all present and correct for the executable: still not Text/Consult.
      setup(plan(["deepseek-acp", "claude"]), fullPolicy({
        deepseekVerified: { executableSha256: sha(deepseek.executable), acpProtocolVersion: 1, launchArgs: ["acp"] },
      }));
      const { pending, final } = planApproveRun();
      expect(final).toBeNull();
      expect(String(pending.run?.failureReason ?? pending.stderr)).toMatch(/names no recognised textProfile/);
      expect(deepseek.callCount()).toBe(0);
      expect(claude.calls().filter((r) => r === "worker")).toHaveLength(0);
    }, 120000);

    it.each([
      ["fileRead (review)", ["fileRead"]],
      ["fileWrite (implement)", ["fileWrite"]],
      ["shell (project check)", ["shell"]],
      ["network", ["network"]],
    ])("refuses at approval: a DeepSeek node needing %s cannot be a text-only worker", (_name, required) => {
      const p = plan(["claude", "deepseek-acp"]);
      p.nodes[1]!.required_capabilities = required as never;
      setup(p);
      const { pending, final } = planApproveRun();
      expect(final).toBeNull();
      expect(pending.run?.status ?? "failed").toBe("failed");
      expect(String(pending.run?.failureReason ?? pending.stderr)).toMatch(/text-only and cannot hold a tool grant/);
      expect(deepseek.callCount()).toBe(0);
    }, 120000);

    it("refuses a DeepSeek node at L4", () => {
      const p = plan(["claude", "deepseek-acp"]);
      p.risk_level = "L4";
      p.nodes[1]!.risk_level = "L4";
      setup(p);
      const { pending, final } = planApproveRun();
      expect(final).toBeNull();
      expect(String(pending.run?.failureReason ?? pending.stderr)).toMatch(/L4; the deepseek-acp harness is not admitted/);
      expect(deepseek.callCount()).toBe(0);
    }, 120000);
  });

  describe("DeepSeek worker failures fail the node closed with no Claude fallback", () => {
    it.each([
      ["an agent that does not identify as the verified configuration", (d: NativeDeepseekFixture) => d.respondText("x", { agentName: "some-real-agent" }), /does not identify as the verified Text\/Consult configuration/],
      ["a process exit", (d: NativeDeepseekFixture) => d.exitOn("session/prompt", 2), /exited with code 2/],
      ["a tool_call update", (d: NativeDeepseekFixture) => d.respond("session/prompt", [
        { jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_fixture", update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Run", kind: "execute", status: "pending" } } },
      ]), /tool_call in a no-tool worker/],
      ["a permission request", (d: NativeDeepseekFixture) => d.respond("session/prompt", [
        { jsonrpc: "2.0", id: 900, method: "session/request_permission", params: { sessionId: "sess_fixture", toolCall: { toolCallId: "t1" }, options: [] } },
      ]), /requested a tool permission/],
      ["a different ACP protocol version", (d: NativeDeepseekFixture) => d.respondText("x", { protocolVersion: 2 }), /not the pinned 1/],
      ["a refused turn", (d: NativeDeepseekFixture) => d.respondText("x", { stopReason: "refusal" }), /stopReason "refusal"/],
    ])("%s", (_name, script, error) => {
      setup(plan(["deepseek-acp", "claude"]));
      script(deepseek);
      const { final, events } = planApproveRun();
      expect(final!.run.status).toBe("failed");
      expect(deepseek.callCount()).toBe(1);
      expect(claude.calls().filter((r) => r === "worker")).toHaveLength(0);
      const failed = events.filter((e) => e.event === "NODE_FAILED" && e.node_id === "n1") as Array<Record<string, any>>;
      expect(failed.length).toBeGreaterThan(0);
      expect(failed.map((f) => String(f["error"])).join("\n")).toMatch(error);
      expect(events.some((e) => e.event === "NODE_COMPLETED")).toBe(false);
      expect(events.some((e) => e.event === "NODE_STARTED" && e.node_id === "n2")).toBe(false);
      expect(runCli(["verify-chain"]).code).toBe(0);
    }, 120000);
  });
});
