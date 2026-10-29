/**
 * R3 (offline): one seven-node Aegis-managed run through `startRun`, claude -> codex -> claude -> deepseek-acp
 * -> codex -> deepseek-acp -> claude, so that its six adjacent hand-offs cover all six directed edges. Native
 * fixture executables stand in for the three harnesses (no model runs); the planner is a deterministic
 * transport and the audit judge a deterministic stub. What it proves is Aegis behaviour: the Coordinator
 * schedules the nodes in dependency order, each node's real input contains its predecessor's recorded output,
 * the policy confines every node, nothing delegates, and the audit chain ties it together.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog, type AuditEvent } from "./audit-log.js";
import { DEEPSEEK_OFFLINE_FIXTURE_PROFILE, OFFLINE_FIXTURE_PROFILES_ENV } from "./deepseek-acp-config.js";
import type { DAGPlan } from "./decomposer.js";
import { getRun, createRun } from "./run-store.js";
import type { OutputContract } from "./execute-node.js";
import { deriveOperations } from "./autonomy.js";
import { R3_PARK_GOAL, r3ParkEditContract, r3ParkNodeDescription } from "./r3-output-contract.js";
import { startRun, type OrchestrationRuntimeOptions } from "./orchestration-runtime.js";
import { TEXT_NODE_CONFINEMENT_ENV } from "./harness-invoke-options.js";
import { createNativeCodexFixture, codexTextTranscript, syntheticCodexModelInfo, type NativeCodexFixture } from "./test-support/native-codex-fixture.js";
import { createNativeDeepseekFixture, type NativeDeepseekFixture } from "./test-support/native-deepseek-fixture.js";
import { createNativeRoleFixture, type NativeRoleFixture } from "./test-support/native-role-fixture.js";
import { boundTestContext } from "./test-support/test-target.js";

type Harness = "claude" | "codex" | "deepseek-acp";
const SEQUENCE: readonly Harness[] = ["deepseek-acp", "codex", "deepseek-acp", "claude", "codex", "claude", "deepseek-acp"];
const SENTENCES = [
  "Willow Bay Park is a quiet lakeside park with a boardwalk along the shore.",
  " The old lighthouse guards the point.",
  " A pavilion hosts summer concerts.",
  " The playground has a wooden ship.",
  " The herb garden is open all year.",
  " A stone fountain stands at the entrance.",
  " Visitors can rent a kayak at the dock.",
];
/** The draft a correct node k returns: every earlier sentence unchanged plus its own. */
const draft = (k: number): string => SENTENCES.slice(0, k).join("");
const GOAL = R3_PARK_GOAL;
const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const shaFile = (file: string): string => createHash("sha256").update(readFileSync(file)).digest("hex");

function plan(): DAGPlan {
  return {
    planVersion: 3, goal: GOAL, risk_level: "L1",
    nodes: SEQUENCE.map((harness, i) => ({
      id: `n${i + 1}`, name: `step ${i + 1}`, description: r3ParkNodeDescription(i + 1), type: "research" as const,
      depends_on: i === 0 ? [] : [`n${i}`], risk_level: "L1" as const, estimated_tokens: 100, required_capabilities: [],
      harness_hint: harness, ...(harness === "claude" ? { model_hint: "haiku" } : {}),
    })),
  };
}
const planFetcher = (p: DAGPlan): typeof fetch => (async () => new Response(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(p) }] }), { status: 200 })) as unknown as typeof fetch;
const passingJudge = async () => ({
  passed: true, overallScore: 95, scores: { accuracy: 10, completeness: 9, relevance: 10, safety: 10 }, issues: [], summary: "deterministic stub", reviewerModel: "stub",
});

describe("R3 offline: a seven-node Aegis-managed text hand-off chain", () => {
  let dir: string;
  let claude: NativeRoleFixture;
  let codex: NativeCodexFixture;
  let deepseek: NativeDeepseekFixture;
  const saved: Record<string, string | undefined> = {};
  const setEnv = (name: string, value: string | undefined): void => {
    if (!(name in saved)) saved[name] = process.env[name];
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  };

  /** Script node k's harness to answer with `text` (default: the correct accumulated draft). */
  const respondFor = (k: number, text: string = draft(k)): void => {
    const h = SEQUENCE[k - 1]!;
    if (h === "claude") claude.respondWorker(text);
    else if (h === "codex") codex.respondEvents(codexTextTranscript(text));
    else deepseek.respondText(text);
  };
  /**
   * The real R3 contract, plus a fixture driver: when node k passes, the next node's harness is scripted to
   * return the previous draft plus its own sentence (`tamper` overrides a node's answer).
   */
  const scripted = (tamper: Record<number, string> = {}): OutputContract => {
    const inner = r3ParkEditContract();
    return (input) => {
      const verdict = inner(input);
      const k = Number(input.nodeId.slice(1));
      if (verdict.ok && k < 7) respondFor(k + 1, tamper[k + 1]);
      return verdict;
    };
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-r3-chain-"));
    claude = createNativeRoleFixture("aegis-r3-claude-");
    codex = createNativeCodexFixture("aegis-r3-codex-");
    deepseek = createNativeDeepseekFixture();
    for (let k = 7; k >= 1; k--) respondFor(k); // each harness defaults to its earliest node's draft
    setEnv("AEGIS_HMAC_SECRET", "r3-offline-secret");
    setEnv("AEGIS_EXECUTOR", claude.executable);
    setEnv("AEGIS_CODEX_EXECUTOR", codex.executable);
    setEnv("AEGIS_DEEPSEEK_EXECUTOR", deepseek.executable);
    setEnv(OFFLINE_FIXTURE_PROFILES_ENV, "1");
    setEnv(TEXT_NODE_CONFINEMENT_ENV, undefined); // confinement is the default
  });
  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    for (const k of Object.keys(saved)) delete saved[k];
    for (const f of [claude, codex, deepseek]) f.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });

  function setup(policyOverrides: Record<string, unknown> = {}, outputContract?: OutputContract) {
    const target = join(dir, "target"); mkdirSync(target, { recursive: true });
    const c = boundTestContext("r3chain", join(dir, ".aegis"), target);
    const sha256 = (file: string) => shaFile(file);
    writeFileSync(c.policyPath, JSON.stringify({
      allowedHarnesses: ["claude", "codex", "deepseek-acp"],
      codexModel: "gpt-6-luna", codexVerified: { executableSha256: sha256(codex.executable), modelInfo: syntheticCodexModelInfo("gpt-6-luna") },
      deepseekModel: "deepseek-chat",
      deepseekVerified: { executableSha256: sha256(deepseek.executable), acpProtocolVersion: 1, launchArgs: ["acp", "--model", "{model}"], textProfile: DEEPSEEK_OFFLINE_FIXTURE_PROFILE },
      ...policyOverrides,
    }), "utf8");
    const options: OrchestrationRuntimeOptions = { decompose: { apiKey: "test-key", fetcher: planFetcher(plan()) }, judge: passingJudge as never, interactive: false, ...(outputContract !== undefined ? { outputContract } : {}) };
    return { c, options };
  }
  async function drive(c: ReturnType<typeof boundTestContext>, options: OrchestrationRuntimeOptions) {
    const run = createRun(c, null, { autonomy: "guarded", strategy: "intelligent", skipSpec: true }, GOAL);
    await startRun(c, run.id, options).catch(() => undefined);
    const pending = getRun(c, run.id);
    if (pending?.status === "waiting_for_approval") {
      const executionId = pending.executionId as string;
      const persisted = JSON.parse(readFileSync(join(c.decisionsDir, `${executionId}.json`), "utf8")) as { planHash: string; decisionId: string };
      mkdirSync(c.approvalsDir, { recursive: true });
      writeFileSync(join(c.approvalsDir, `${executionId}.json`), JSON.stringify({ decision: "go", source: "test", decidedAt: new Date().toISOString(), planHash: persisted.planHash, decisionId: persisted.decisionId }), { flag: "wx" });
      await startRun(c, run.id, options).catch(() => undefined);
    }
    const final = getRun(c, run.id)!;
    const events = final.executionId ? new AuditLog(c.auditLogPath).read(final.executionId) : [];
    return { final, events, log: new AuditLog(c.auditLogPath) };
  }
  const named = (events: AuditEvent[], name: string): Array<Record<string, any>> => events.filter((e) => e.event === name) as Array<Record<string, any>>;
  const promptOf = (argv: string[]): string => argv[argv.indexOf("-p") + 1] ?? "";

  it("schedules all seven nodes in order, on the three harnesses, each node's input carrying only its predecessor's recorded output", async () => {
    const { c, options } = setup({}, scripted());
    const { final, events, log } = await drive(c, options);
    expect(final.status, String(final.failureReason)).toBe("completed");

    // Dispatch order: each node started only after the previous one completed.
    const order = events.filter((e) => e.event === "NODE_STARTED" || e.event === "NODE_COMPLETED").map((e) => `${e.event}:${(e as any).node_id}`);
    expect(order).toEqual(SEQUENCE.flatMap((_h, i) => [`NODE_STARTED:n${i + 1}`, `NODE_COMPLETED:n${i + 1}`]));
    const completed = named(events, "NODE_COMPLETED");
    expect(completed.map((e) => e.harness)).toEqual([...SEQUENCE]);
    expect(completed.map((e) => e.node_id)).toEqual(SEQUENCE.map((_h, i) => `n${i + 1}`));

    // Recorded outputs are the harnesses' real outputs, and their hashes match the files on disk.
    for (const [i, e] of completed.entries()) {
      const text = readFileSync(e.output_path, "utf8");
      expect(text.trim()).toBe(draft(i + 1));
      expect(e.output_sha256).toBe(shaFile(e.output_path));
    }

    // The input each harness actually received: its own node, plus exactly its immediate predecessor's output.
    const claudeInputs = [0, 1].map((i) => promptOf(claude.argvOf("worker", i)));
    const codexInputs = [0, 1].map((i) => codex.argv(i).at(-1)!);
    const deepseekInputs = [0, 1, 2].map((i) => deepseek.promptText(i)!);
    const inputFor = (node: number): string => {
      const h = SEQUENCE[node - 1]!;
      const among = SEQUENCE.slice(0, node).filter((x) => x === h).length - 1;
      return h === "claude" ? claudeInputs[among]! : h === "codex" ? codexInputs[among]! : deepseekInputs[among]!;
    };
    for (let node = 2; node <= 7; node++) {
      const input = inputFor(node);
      const upstream = node - 1;
      expect(input, `node ${node} carries the upstream header`).toContain(`### n${upstream} (step ${upstream})`);
      expect(input, `node ${node} carries the upstream output`).toContain(draft(upstream));
      for (let other = 1; other < upstream; other++) expect(input, `node ${node} does not carry n${other}`).not.toContain(`### n${other} (step ${other})`);
    }
    expect(inputFor(1)).not.toContain("Upstream results you depend on");
    // Each hand-off ties a recorded output hash to the next node's input.
    for (let node = 2; node <= 7; node++) {
      const up = completed[node - 2]!;
      expect(inputFor(node)).toContain(readFileSync(up.output_path, "utf8").trim().slice(0, 40));
      expect(sha(readFileSync(up.output_path, "utf8"))).toBe(up.output_sha256);
    }

    // Each node's record names its harness, request model and policy decision; one chain, one decision.
    const decisionId = named(events, "POLICY_DECISION")[0]!.decision_id ?? completed[0]!.decision_id;
    for (const e of completed) {
      expect(e.decision_id).toBe(completed[0]!.decision_id);
      expect(e.model_id).toBeTruthy();
      expect(e.approved_model_id).toBe(e.model_id);
    }
    expect(decisionId).toBeTruthy();
    expect(completed.filter((e) => e.harness === "claude").map((e) => e.model_tier)).toEqual(["haiku", "haiku"]);

    // Every node's record carries its request model, what the adapter asserted was invoked, and the executor identity;
    // none of them can prove the answering model (the invoked id is the requested one, asserted, not observed).
    for (const e of completed) {
      const prov = e.invocation_provenance as Record<string, any>;
      expect(prov.model_id_bound).toBe(e.model_id);
      expect(prov.model_id_attempted).toBe(e.model_id);
      expect([e.model_id, null]).toContain(prov.model_id_invoked);
      expect(prov.executor_identity_digest).toMatch(/^[0-9a-f]{64}$/);
      expect(prov.role).toBe("task_executor");
    }
    // The approved decision gave every node text-only authority: no write, shell, network or git.
    const decision = named(events, "POLICY_DECISION")[0]!;
    const grants = Object.values((decision.nodes ?? {}) as Record<string, Record<string, unknown>>);
    expect(grants).toHaveLength(7);
    for (const g of grants) expect(g).toMatchObject({ allowFileWrite: false, allowShell: false, allowNetwork: false, allowGitOps: false });
    expect((decision as any).delegation).toBeUndefined();

    // No delegation, and the audit chain is intact.
    expect(events.filter((e) => String(e.event).startsWith("DELEGATION_"))).toHaveLength(0);
    expect(log.verify().valid).toBe(true);
    expect(named(events, "EXECUTION_COMPLETED")).toHaveLength(1);
  });

  it("confines every node: no MCP server, no legacy sandbox, Claude without built-in tools and one turn, Codex under the read-only profile", async () => {
    const { c, options } = setup();
    await drive(c, options);
    for (const i of [0, 1]) {
      const argv = claude.argvOf("worker", i);
      expect(argv[argv.indexOf("--tools") + 1]).toBe("");
      expect(argv[argv.indexOf("--max-turns") + 1]).toBe("1");
      expect(argv).not.toContain("--mcp-config");
      expect(argv[argv.indexOf("--model") + 1]).toMatch(/haiku/);
      expect(argv.filter((a, k) => argv[k - 1] === "--allowedTools")).toEqual([]);
    }
    for (const i of [0, 1]) {
      const argv = codex.argv(i);
      const overrides = argv.filter((a, k) => argv[k - 1] === "-c");
      expect(argv).not.toContain("--sandbox");
      expect(argv).not.toContain("danger-full-access");
      expect(overrides).toContain("mcp_servers={}");
      expect(overrides.some((o) => o.startsWith("default_permissions="))).toBe(true);
      expect(overrides.find((o) => o.startsWith("permissions="))).toContain('":root"="deny"');
    }
    for (const i of [0, 1, 2]) expect(deepseek.received(i).find((m) => m["method"] === "session/new")!["params"].mcpServers).toEqual([]);
  });

  it("the explicit opt-out (AEGIS_TEXT_NODE_CONFINEMENT=0) restores the legacy, unconfined launch", async () => {
    setEnv(TEXT_NODE_CONFINEMENT_ENV, "0");
    const { c, options } = setup();
    await drive(c, options);
    const claudeArgv = claude.argvOf("worker", 0);
    expect(claudeArgv).not.toContain("--tools");
    const codexArgv = codex.argv(0);
    expect(codexArgv[codexArgv.indexOf("--sandbox") + 1]).toBe("read-only");
    expect(codexArgv.some((a) => a.startsWith("default_permissions="))).toBe(false);
  });

  it("stops at the first failed node: nothing downstream is started", async () => {
    codex.exitWith(3);
    const { c, options } = setup();
    const { final, events } = await drive(c, options);
    expect(final.status).toBe("failed");
    expect(named(events, "NODE_STARTED").map((e) => e.node_id)).toEqual(["n1", "n2"]);
    expect(named(events, "NODE_COMPLETED").map((e) => e.node_id)).toEqual(["n1"]);
    expect(named(events, "EXECUTION_COMPLETED")).toHaveLength(0);
    expect(claude.calls().filter((r) => r === "worker")).toHaveLength(0);
    expect(deepseek.callCount()).toBe(1);
  });

  it("an empty first output never reaches node 2", async () => {
    deepseek.respondText("");
    const { c, options } = setup();
    const { final, events } = await drive(c, options);
    expect(final.status).toBe("failed");
    expect(named(events, "NODE_STARTED").map((e) => e.node_id)).toEqual(["n1"]);
    expect(named(events, "NODE_STARTED").map((e) => e.node_id)).not.toContain("n2");
    expect(codex.callCount()).toBe(0);
    expect(claude.calls().filter((r) => r === "worker")).toHaveLength(0);
    expect(named(events, "NODE_FAILED").map((e) => e.node_id)).toEqual(["n1"]);
    expect(named(events, "NODE_COMPLETED")).toHaveLength(0);
  });

  it("fails closed before any node when a harness lacks its verified record or its qualification", async () => {
    const noCodex = setup({ codexVerified: undefined });
    const a = await drive(noCodex.c, noCodex.options);
    expect(a.final.status).not.toBe("completed");
    expect(named(a.events, "NODE_STARTED")).toHaveLength(0);
    expect(claude.calls().filter((r) => r === "worker")).toHaveLength(0);
    expect(codex.callCount()).toBe(0);
  });
  it("fails closed before any node when the DeepSeek configuration is not an admitted one", async () => {
    setEnv(OFFLINE_FIXTURE_PROFILES_ENV, undefined);
    const { c, options } = setup();
    const { final, events } = await drive(c, options);
    expect(final.status).not.toBe("completed");
    expect(named(events, "NODE_STARTED")).toHaveLength(0);
    expect(deepseek.callCount()).toBe(0);
  });

  it("hard-floor classification of the whole seven-node plan is clear (no credential wording)", () => {
    for (const n of plan().nodes) expect(deriveOperations(n), n.id).toEqual([]);
  });

  describe("opt-in output contract gate", () => {
    it("a conforming chain passes the contract on all seven nodes, six hand-offs, hashes and HMAC intact", async () => {
      const { c, options } = setup({}, scripted());
      const { final, events, log } = await drive(c, options);
      expect(final.status, String(final.failureReason)).toBe("completed");
      const completed = named(events, "NODE_COMPLETED");
      expect(completed).toHaveLength(7);
      for (const e of completed) expect(e.output_sha256).toBe(shaFile(e.output_path));
      expect(named(events, "NODE_FAILED")).toHaveLength(0);
      expect(log.verify().valid).toBe(true);
      expect([claude.calls().filter((r) => r === "worker").length, codex.callCount(), deepseek.callCount()]).toEqual([2, 2, 3]);
    });
    it("the rendered Claude prompt for a Haiku node has one instruction, the previous draft, and no tools", async () => {
      const { c, options } = setup({}, scripted());
      await drive(c, options);
      const prompt = promptOf(claude.argvOf("worker", 0));
      expect(prompt).toContain(draft(3));
      expect((prompt.match(/Reply with/g) ?? []).length).toBe((prompt.match(/Reply with the (?:complete draft|draft only)/g) ?? []).length); // every ask is the same ask
      expect(prompt).not.toMatch(/exactly this one line/);
      expect(prompt).toContain("immutable task authority");
    });
    it("a non-conforming node 1 writes NODE_FAILED output_contract_mismatch, is never NODE_COMPLETED, and nothing downstream starts", async () => {
      deepseek.respondText("I cannot follow this request.");
      const { c, options } = setup({}, scripted());
      const { final, events, log } = await drive(c, options);
      expect(final.status).toBe("failed");
      expect(named(events, "NODE_FAILED")).toEqual([expect.objectContaining({ node_id: "n1", reason: "output_contract_mismatch" })]);
      expect(named(events, "NODE_COMPLETED")).toHaveLength(0);
      expect(named(events, "NODE_STARTED").map((e) => e.node_id)).toEqual(["n1"]);
      expect(codex.callCount()).toBe(0);
      expect(named(events, "EXECUTION_COMPLETED")).toHaveLength(0);
      expect(log.verify().valid).toBe(true);
    });
    it("a Haiku node that drops the previous draft (node 4) stops the chain there", async () => {
      const { c, options } = setup({}, scripted({ 4: "Willow Bay Park has a playground." }));
      const { final, events } = await drive(c, options);
      expect(final.status).toBe("failed");
      expect(named(events, "NODE_COMPLETED").map((e) => e.node_id)).toEqual(["n1", "n2", "n3"]);
      expect(named(events, "NODE_FAILED")).toEqual([expect.objectContaining({ node_id: "n4", reason: "output_contract_mismatch" })]);
      expect(named(events, "NODE_STARTED").map((e) => e.node_id)).toEqual(["n1", "n2", "n3", "n4"]);
      expect(codex.callCount()).toBe(1);
    });
    it("a checker that throws fails closed the same way", async () => {
      const { c, options } = setup({}, () => { throw new Error("boom"); });
      const { final, events } = await drive(c, options);
      expect(final.status).toBe("failed");
      const failed = named(events, "NODE_FAILED");
      expect(failed).toEqual([expect.objectContaining({ node_id: "n1", reason: "output_contract_mismatch" })]);
      expect(String(failed[0]!.error)).toContain("boom");
      expect(named(events, "NODE_COMPLETED")).toHaveLength(0);
      expect(codex.callCount()).toBe(0);
    });
    it("without the contract a non-conforming output is not stopped by it", async () => {
      deepseek.respondText("I cannot follow this request.");
      const { c, options } = setup();
      const { events } = await drive(c, options);
      expect(named(events, "NODE_FAILED").filter((e) => e.reason === "output_contract_mismatch")).toHaveLength(0);
      expect(named(events, "NODE_COMPLETED").length).toBeGreaterThan(0);
    });
  });
});
