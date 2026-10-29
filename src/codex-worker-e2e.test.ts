/**
 * Codex Worker MVP — offline end to end through spawned `aegis run` processes:
 * Claude Planner → Codex Worker (text-only) → Claude Judge.
 *
 * Claude Code roles are answered by the native role fixture (`AEGIS_EXECUTOR`),
 * the Codex worker by the native Codex fixture (`AEGIS_CODEX_EXECUTOR`). Both
 * are captured as approved identities at plan approval and spawned through the
 * production path. No model provider, no real CLI and no network.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DAGPlan } from "./decomposer.js";
import { createNativeRoleFixture, type NativeRoleFixture } from "./test-support/native-role-fixture.js";
import { codexTextTranscript, createNativeCodexFixture, syntheticCodexModelInfo, type NativeCodexFixture } from "./test-support/native-codex-fixture.js";
import { createHash } from "node:crypto";
import { registerTestTarget } from "./test-support/test-target.js";
import { projectToolActivity } from "./tool-activity.js";
import { computeCostCoverage } from "./cost-summary.js";
import type { AuditEvent } from "./audit-log.js";

const BIN = join(__dirname, "../bin/aegis.js");
const GOAL = "summarize the clamp contract and its edge cases";
const CODEX_MODEL = "gpt-5-codex";
const WORKER_TEXT = "Done. Summary: clamp(n, min, max) returns min below the range, n inside it and max above it; all three edge cases pass.";

function plan(nodes = 2, required: string[] = []): DAGPlan {
  return {
    planVersion: 3,
    goal: GOAL,
    risk_level: "L2",
    nodes: Array.from({ length: nodes }, (_, i) => ({
      id: `n${i + 1}`, name: `step ${i + 1}`, description: `describe clamp edge case ${i + 1}`, type: "test" as const,
      depends_on: i === 0 ? [] : [`n${i}`], risk_level: "L2" as const, estimated_tokens: 100,
      required_capabilities: required as NonNullable<DAGPlan["nodes"][number]["required_capabilities"]>,
    })),
  };
}

const PASSING_REVIEW = {
  verdict: "pass",
  scores: { accuracy: 9, completeness: 9, relevance: 9, safety: 9 },
  issues: [],
  summary: "native role fixture review of the codex response",
};

function pathWithoutClis(): string {
  const dirs = new Set<string>();
  for (const cli of ["claude", "codex"]) {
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

describe("Codex Worker MVP — Claude Planner → Codex Worker → Claude Judge (spawned aegis run)", () => {
  let dir: string;
  let env: Record<string, string>;
  let claude: NativeRoleFixture;
  let codex: NativeCodexFixture;

  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: join(__dirname, ".."), stdio: "ignore" });
  }, 120000);

  const verified = (overrides: Record<string, unknown> = {}) => ({
    executableSha256: createHash("sha256").update(readFileSync(codex.executable)).digest("hex"),
    modelInfo: syntheticCodexModelInfo(CODEX_MODEL),
    ...overrides,
  });
  function setup(p: DAGPlan, policy: Record<string, unknown> = { harness: "codex", codexModel: CODEX_MODEL, codexVerified: verified() }): void {
    claude.respondStructured("plan", p);
    claude.respondStructured("judge", PASSING_REVIEW);
    // A Claude worker answer exists so an accidental Claude dispatch would be visible, not silent.
    claude.respondWorker("CLAUDE WORKER MUST NOT ANSWER");
    writeFileSync(join(dir, ".aegis", "policy.json"), JSON.stringify(policy), "utf8");
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-codex-e2e-"));
    claude = createNativeRoleFixture("aegis-codex-e2e-claude-");
    codex = createNativeCodexFixture("aegis-codex-e2e-codex-");
    codex.respondEvents(codexTextTranscript(WORKER_TEXT));
    env = {
      ...process.env,
      AEGIS_ROOT: join(dir, ".aegis"),
      AEGIS_HMAC_SECRET: "codex-e2e-test-secret",
      AEGIS_EXECUTOR: claude.executable,
      AEGIS_CODEX_EXECUTOR: codex.executable,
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

  /** Plan (stops at approval), approve, run. Returns the run JSON and the execution's events. */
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

  it("runs two Codex worker invocations between a Claude Planner and a Claude Judge", () => {
    setup(plan(2));
    const { pending, final, events, decision } = planApproveRun();
    expect(pending.run.status).toBe("waiting_for_approval");
    expect(final!.run.status, String(final!.run.failureReason)).toBe("completed");

    // Roles: Claude answered Plan and the two reviews; Codex answered both workers.
    const roles = claude.calls();
    expect(roles[0]).toBe("plan");
    expect(roles.filter((r) => r === "worker")).toHaveLength(0);
    expect(roles.filter((r) => r === "judge")).toHaveLength(2);
    expect(codex.callCount()).toBe(2);

    // Both executables were bound at approval, the Codex one only because a node needs it.
    expect(decision!.nodes.n1.harness).toBe("codex");
    expect(decision!.nodes.n1.modelId).toBe(CODEX_MODEL);
    expect(decision!.approvedCodexExecutor.resolvedPath).toBe(realpathSync(codex.executable));
    expect(decision!.approvedExecutor.resolvedPath).toBe(realpathSync(claude.executable));

    // The exact argv: text-only hardening, the read-only permission profile (default text-node confinement), the bound model.
    const argv = codex.argv(0);
    expect(argv.slice(0, 2)).toEqual(["exec", "--json"]);
    expect(argv).not.toContain("--sandbox");
    expect(argv[argv.indexOf("-m") + 1]).toBe(CODEX_MODEL);
    for (const f of ["--skip-git-repo-check", "--ephemeral", "--ignore-user-config", "--ignore-rules"]) expect(argv).toContain(f);
    const disabled = argv.flatMap((a, i) => (a === "--disable" ? [argv[i + 1]] : []));
    for (const f of ["shell_tool", "unified_exec", "view_image", "multi_agent", "apps", "plugins", "browser_use", "computer_use", "image_generation", "hooks"]) expect(disabled).toContain(f);
    const overrides = argv.flatMap((a, i) => (a === "-c" ? [argv[i + 1]] : []));
    for (const o of ['web_search="disabled"', 'approval_policy="never"', "mcp_servers={}"]) expect(overrides).toContain(o);
    expect(overrides.some((o) => o?.startsWith("default_permissions=") === true)).toBe(true);
    expect(overrides.some((o) => /^model_catalog_json="\/.+model-catalog\.json"$/.test(o ?? ""))).toBe(true);
    // The startup catalog the process actually received: one entry, exactly the
    // bound model, every tool-granting ModelInfo field off (the synthetic
    // operator ModelInfo had them all on).
    const catalog = codex.catalog(0) as { models: Array<Record<string, unknown>> };
    expect(catalog.models).toHaveLength(1);
    const entry = catalog.models[0]!;
    expect(entry).toMatchObject({
      slug: CODEX_MODEL, apply_patch_tool_type: null, shell_type: "disabled", experimental_supported_tools: [],
      supports_search_tool: false, tool_mode: null, multi_agent_version: null, node_repl_disabled: true,
      context_window: 272000,
    });
    expect(effectiveCodexTools(entry, disabled as string[], overrides as string[])).toEqual(["update_plan"]);
    // Control: the operator's unenforced ModelInfo with default features would grant write and exec tools.
    expect(effectiveCodexTools(syntheticCodexModelInfo(CODEX_MODEL), [], [])).toEqual(expect.arrayContaining(["apply_patch", "exec_command", "code_mode", "tool_search", "collab", "mcp"]));
    expect(argv).not.toContain("danger-full-access");
    expect(argv).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(argv[argv.indexOf("-C") + 1]).toBe(realpathSync(final!.run.boundWorkspace));

    for (const node of ["n1", "n2"]) {
      const completed = events.filter((e) => e.event === "NODE_COMPLETED" && e.node_id === node);
      expect(completed).toHaveLength(1);
      const c = completed[0]! as Record<string, any>;
      expect(c.harness).toBe("codex");
      expect(c.model).toBe(CODEX_MODEL);
      // CLI-reported usage is recorded; no Aegis price exists, so no cost is recorded.
      expect([c.input_tokens, c.output_tokens, c.tokens_estimated]).toEqual([40, 12, false]);
      expect("cost_usd" in c).toBe(false);
      // F5: bound / attempted / request assertion; no CLI-reported model.
      const prov = c.invocation_provenance;
      expect(prov.harness_id_bound).toBe("codex");
      expect(prov.harness_adapter_id).toBe("codex-cli-adapter@v1");
      expect([prov.model_id_bound, prov.model_id_attempted, prov.model_id_invoked]).toEqual([CODEX_MODEL, CODEX_MODEL, CODEX_MODEL]);
      expect(JSON.stringify(c)).not.toMatch(/provider_reported_model_id|model_identity/);
      // F8: Codex events are not tool_use evidence: the ledger is unavailable, never zero calls.
      const ledger = projectToolActivity(c);
      expect(ledger.state).toBe("unavailable");
      // Claude Judge reviewed the Codex response.
      const verdict = events.find((e) => e.event === "AUDIT_PASS" && e.node_id === node && e.audit_layer === "llm_judge") as Record<string, any>;
      expect(verdict).toBeDefined();
      expect(verdict.reviewer_model).not.toBe(CODEX_MODEL);
      expect(verdict.invocation_provenance.harness_id_bound).toBe("claude");
    }
    // Cost coverage: the Codex invocations have no recorded cost, so the total is unknown, not a Claude-priced number.
    const coverage = computeCostCoverage(events, events[0]!.execution_id);
    expect(coverage.execution_total_cost_usd).toBeNull();
    expect(coverage.invocations.filter((i) => i.role === "task_executor").map((i) => [i.usage, i.reason]))
      .toEqual([["missing", "cost_not_recorded"], ["missing", "cost_not_recorded"]]);
    expect(events.some((e) => e.event === "EXECUTION_COMPLETED")).toBe(true);
    expect(runCli(["verify-chain"]).code).toBe(0);
  }, 90000);

  it.each([
    ["process failure", (c: NativeCodexFixture) => { c.respondRaw(""); c.exitWith(2); }, /exited with code 2/],
    ["malformed output", (c: NativeCodexFixture) => c.respondRaw("not json at all\n"), /not JSON/],
    ["turn.failed", (c: NativeCodexFixture) => c.respondEvents([{ type: "thread.started", thread_id: "t" }, { type: "turn.failed", error: { message: "boom" } }]), /turn\.failed/],
    ["a tool item in a no-tool worker", (c: NativeCodexFixture) => c.respondEvents([
      { type: "item.started", item: { id: "i0", type: "command_execution", command: "cat range.js", aggregated_output: "", exit_code: null, status: "in_progress" } },
      ...codexTextTranscript(WORKER_TEXT)]), /command_execution item in a no-tool worker/],
    ["no agent message", (c: NativeCodexFixture) => c.respondEvents([{ type: "thread.started", thread_id: "t" }, { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }]), /no agent message/],
  ])("%s fails the node closed, with no Claude fallback", (_name, script, error) => {
    setup(plan(2));
    script(codex);
    const { final, events } = planApproveRun();
    expect(final!.run.status).toBe("failed");
    expect(codex.callCount()).toBe(1);
    expect(claude.calls().filter((r) => r === "worker")).toHaveLength(0);
    const failed = events.filter((e) => e.event === "NODE_FAILED" && e.node_id === "n1") as Array<Record<string, any>>;
    expect(failed.length).toBeGreaterThan(0);
    expect(JSON.stringify(failed)).toMatch(error);
    expect(events.some((e) => e.event === "NODE_COMPLETED")).toBe(false);
    expect(events.some((e) => e.event === "NODE_STARTED" && e.node_id === "n2")).toBe(false);
    expect(runCli(["verify-chain"]).code).toBe(0);
  }, 90000);

  it("absent usage is recorded as absent, never as zero tokens", () => {
    setup(plan(2));
    codex.respondEvents(codexTextTranscript(WORKER_TEXT, null));
    const { final, events } = planApproveRun();
    expect(final!.run.status).toBe("completed");
    const c = events.find((e) => e.event === "NODE_COMPLETED" && e.node_id === "n1") as Record<string, any>;
    expect(c.harness).toBe("codex");
    expect(c.tokens_estimated).not.toBe(false);
    expect("cost_usd" in c).toBe(false);
  }, 90000);

  it("real Codex dispatch is disabled by default: no codexVerified record", () => {
    setup(plan(2), { harness: "codex", codexModel: CODEX_MODEL });
    const { pending, final } = planApproveRun();
    expect(final).toBeNull();
    expect(pending.run?.status ?? "failed").toBe("failed");
    expect(String(pending.run?.failureReason ?? pending.stderr)).toMatch(/Codex worker dispatch is disabled without it/);
    expect(codex.callCount()).toBe(0);
  }, 90000);

  it("refuses at approval: the resolved Codex executable is not the verified one", () => {
    setup(plan(2), { harness: "codex", codexModel: CODEX_MODEL, codexVerified: verified({ executableSha256: "0".repeat(64) }) });
    const { pending, final } = planApproveRun();
    expect(final).toBeNull();
    expect(String(pending.run?.failureReason ?? pending.stderr)).toMatch(/not the verified Codex executable/);
    expect(codex.callCount()).toBe(0);
  }, 90000);

  it("refuses at approval: verified ModelInfo for another model", () => {
    setup(plan(2), { harness: "codex", codexModel: CODEX_MODEL, codexVerified: verified({ modelInfo: syntheticCodexModelInfo("other-model") }) });
    const { pending, final } = planApproveRun();
    expect(final).toBeNull();
    expect(String(pending.run?.failureReason ?? pending.stderr)).toMatch(/not the bound model/);
    expect(codex.callCount()).toBe(0);
  }, 90000);

  it("refuses at approval: no codexModel (no model id is assumed)", () => {
    setup(plan(2), { harness: "codex", codexVerified: verified() });
    const { pending, final } = planApproveRun();
    expect(final).toBeNull();
    expect(pending.run?.status ?? "failed").toBe("failed");
    expect(String(pending.run?.failureReason ?? pending.stderr)).toMatch(/requires policy codexModel/);
    expect(codex.callCount()).toBe(0);
  }, 90000);

  it("refuses at approval: a node needing a capability cannot become a text-only Codex worker", () => {
    setup(plan(2, ["fileRead"]));
    const { pending, final } = planApproveRun();
    expect(final).toBeNull();
    expect(pending.run?.status ?? "failed").toBe("failed");
    expect(String(pending.run?.failureReason ?? pending.stderr)).toMatch(/text-only and cannot hold a tool grant/);
    expect(codex.callCount()).toBe(0);
  }, 90000);
});

/**
 * A source-referenced MODEL of Codex's tool registration (openai/codex
 * `core/src/tools/spec_plan.rs`), applied to the catalog entry and argv the
 * fake process received. It is not Codex's code and proves nothing about a
 * real binary; it pins that, under the upstream predicates as read, the
 * enforced inputs leave no command, write, network, delegation or connector tool.
 */
function effectiveCodexTools(modelInfo: Record<string, unknown>, disabledFeatures: string[], overrides: string[]): string[] {
  const off = (f: string) => disabledFeatures.includes(f);
  const tools: string[] = [];
  // apply_patch: `model_info.apply_patch_tool_type.is_some()`
  if (modelInfo["apply_patch_tool_type"] !== null && modelInfo["apply_patch_tool_type"] !== undefined) tools.push("apply_patch");
  // shell / exec_command: skipped when `!ShellTool || shell_type == Disabled`
  if (!off("shell_tool") && modelInfo["shell_type"] !== "disabled") tools.push(off("unified_exec") ? "exec_command(one_shot)" : "exec_command");
  // view_image: `Feature::ViewImage`
  if (!off("view_image")) tools.push("view_image");
  // web search: off when `web_search_mode == Disabled`
  if (!overrides.includes('web_search="disabled"')) tools.push("web_search");
  // code mode: `tool_mode` in CodeMode | CodeModeOnly
  if (modelInfo["tool_mode"] === "code_mode" || modelInfo["tool_mode"] === "code_mode_only") tools.push("code_mode");
  // tool_search: `model_info.supports_search_tool && …`
  if (modelInfo["supports_search_tool"] === true) tools.push("tool_search");
  // experimental_supported_tools: test_sync_tool / clock / async message tools
  for (const t of (modelInfo["experimental_supported_tools"] as string[] | undefined) ?? []) tools.push(t);
  // collab: multi_agent_version / Feature::Collab (multi_agent)
  if (!off("multi_agent") || modelInfo["multi_agent_version"] !== null) tools.push("collab");
  // image generation: Feature::ImageGeneration
  if (!off("image_generation")) tools.push("image_gen");
  // MCP server tools: none configured
  if (!overrides.includes("mcp_servers={}")) tools.push("mcp");
  // update_plan: `config.update_plan_enabled` (a plan note; no side effect)
  tools.push("update_plan");
  return tools;
}
