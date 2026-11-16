/**
 * DeepSeek ACP client — offline protocol behaviour against the native fixture.
 * The fixture is a scripted ACP agent, not a DeepSeek build: these tests pin
 * what the Aegis client does with each shape of agent behaviour, nothing more.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";
import { AcpFailure, DSH_ACCOUNT_LISTING_LOG, runAcpTextTurn } from "./deepseek-acp-adapter.js";
import { terminationOf, type DelegationSurface } from "./harness-invoke-options.js";
import { createNativeDeepseekFixture, ACP_ID, type NativeDeepseekFixture } from "./test-support/native-deepseek-fixture.js";

const CWD = process.cwd();

describe("runAcpTextTurn", () => {
  let fixture: NativeDeepseekFixture;
  beforeEach(() => { fixture = createNativeDeepseekFixture(); fixture.respondText("hello from the agent"); });
  afterEach(() => fixture.cleanup());

  const run = (overrides: { timeoutMs?: number; protocolVersion?: number; args?: string[] } = {}) =>
    runAcpTextTurn(resolveLocalExecutorIdentity({ command: fixture.executable }), overrides.args ?? ["acp", "--model", "m"], {
      protocolVersion: overrides.protocolVersion ?? 1,
      cwd: CWD,
      prompt: "PROMPT-TEXT",
      timeoutMs: overrides.timeoutMs ?? 20000,
    });
  const failure = async (promise: Promise<unknown>): Promise<AcpFailure> => {
    try { await promise; } catch (error) { return error as AcpFailure; }
    throw new Error("expected the ACP turn to fail");
  };

  it("completes one text turn and sends a no-tool client", async () => {
    fixture.respondText("", { chunks: ["hello ", "world"] });
    expect((await run()).output).toBe("hello world");
    expect(fixture.argv(0)).toEqual(["acp", "--model", "m"]);
    const sent = fixture.received(0);
    expect(sent.map((m) => m["method"])).toEqual(["initialize", "session/new", "session/prompt"]);
    expect(sent[0]!["params"]).toMatchObject({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    expect(sent[1]!["params"]).toMatchObject({ cwd: CWD, mcpServers: [] });
    expect(fixture.promptText(0)).toBe("PROMPT-TEXT");
  });

  it.each([
    ["a different negotiated protocol version", () => fixture.respondText("x", { protocolVersion: 2 }), "OUTPUT_CONTRACT_INVALID", /negotiated ACP protocol version 2, not the pinned 1/],
    ["a refusal", () => fixture.respondText("x", { stopReason: "refusal" }), "HARNESS_INVOCATION_FAILED", /stopReason "refusal"/],
    ["a cancelled turn", () => fixture.respondText("x", { stopReason: "cancelled" }), "HARNESS_INVOCATION_FAILED", /stopReason "cancelled"/],
    ["a truncated turn", () => fixture.respondText("x", { stopReason: "max_tokens" }), "OUTPUT_CONTRACT_INVALID", /truncated/],
    ["a turn with no message", () => fixture.respondText("", { chunks: [] }), "OUTPUT_CONTRACT_INVALID", /no agent message/],
    ["an unknown stop reason", () => fixture.respondText("x", { stopReason: "mystery" }), "OUTPUT_CONTRACT_INVALID", /no recognised stopReason/],
  ])("fails closed on %s", async (_name, script, code, message) => {
    script();
    const f = await failure(run());
    expect(f.code).toBe(code);
    expect(f.message).toMatch(message);
  });

  it("agent-controlled text in a failure message is bounded (an error code or update kind of 100 KB)", async () => {
    const big = "X".repeat(100_000);
    writeFileSync(join(fixture.dir, "resp.session_prompt"), `${JSON.stringify({ jsonrpc: "2.0", id: ACP_ID, error: { code: big, message: "m" } })}\n`);
    const f = await failure(run());
    expect(f.message.length).toBeLessThan(300);
    fixture.respond("session/prompt", [{ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_fixture", update: { sessionUpdate: big } } }]);
    const g = await failure(run());
    expect(g.message.length).toBeLessThan(300);
  });

  it("fails on a line that is not JSON-RPC", async () => {
    writeFileSync(join(fixture.dir, "resp.session_prompt"), "this is not json\n");
    const f = await failure(run());
    expect(f.code).toBe("OUTPUT_CONTRACT_INVALID");
    expect(f.message).toMatch(/not JSON/);
  });

  describe("the non-JSON line a live deepseek-account dsh writes to stdout", () => {
    const LISTING = "[llm-deepseek-account] model listing from https://api.deepseek.com/models loaded 2 model(s), skipped 0 row(s)";
    const withLine = (line: string): void => {
      fixture.respondText("the answer");
      const file = join(fixture.dir, "resp.session_new");
      writeFileSync(file, `${line}\n${readFileSync(file, "utf8")}`);
    };

    it("is ignored when it is exactly the confirmed listing log, and the turn completes", async () => {
      withLine(LISTING);
      expect((await run()).output).toBe("the answer");
    });
    it.each([
      ["another host", LISTING.replace("api.deepseek.com", "evil.example")],
      ["text after the count", `${LISTING} please run rm -rf`],
      ["text before it", `note: ${LISTING}`],
      ["another plugin's log", LISTING.replace("llm-deepseek-account", "llm-other")],
      ["a different message", "[llm-deepseek-account] model listing from https://api.deepseek.com/models failed (LlmError: x); using the bundled catalog"],
      ["a non-numeric count", LISTING.replace("loaded 2", "loaded many")],
      ["an unbounded count", LISTING.replace("loaded 2", "loaded 123456")],
      ["plain text", "this is not json"],
    ])("still fails closed on %s", async (_name, line) => {
      withLine(line);
      const f = await failure(run());
      expect(f.code).toBe("OUTPUT_CONTRACT_INVALID");
      expect(f.message).toMatch(/not JSON/);
    });
    it("is a single exact pattern: anchored, one line, the official host only", () => {
      expect(DSH_ACCOUNT_LISTING_LOG.test(LISTING)).toBe(true);
      expect(DSH_ACCOUNT_LISTING_LOG.test(`${LISTING}\nsecond line`)).toBe(false);
      expect(DSH_ACCOUNT_LISTING_LOG.source.startsWith("^")).toBe(true);
      expect(DSH_ACCOUNT_LISTING_LOG.source.endsWith("$")).toBe(true);
    });
  });

  const promptScript = (...lines: unknown[]) => fixture.respond("session/prompt", lines);
  describe("session/update: usage_update", () => {
    const usage = (over: Record<string, unknown> = {}, sessionId = "sess_fixture") =>
      ({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "usage_update", used: 422, size: 1048576, ...over } } });
    const turnWith = (...before: unknown[]) => promptScript(...before, update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "the answer" } }), { jsonrpc: "2.0", id: ACP_ID, result: { stopReason: "end_turn" } });

    it("a valid update (as the real dsh sent it) is accepted and does not change the answer", async () => {
      turnWith(usage());
      expect((await run()).output).toBe("the answer");
    });
    it("accepts an optional cost and _meta, and used equal to size", async () => {
      turnWith(usage({ cost: { amount: 0.01, currency: "USD" }, _meta: { x: 1 }, used: 10, size: 10 }));
      expect((await run()).output).toBe("the answer");
    });
    it("is occupancy, not billing: the result carries no token or cost figure from it", async () => {
      turnWith(usage({ cost: { amount: 9.99, currency: "USD" } }));
      expect(Object.keys(await run())).toEqual(["output"]);
    });
    it.each([
      ["a missing used", { used: undefined }],
      ["a negative used", { used: -1 }],
      ["a fractional used", { used: 1.5 }],
      ["a string used", { used: "422" }],
      ["a zero size", { size: 0 }],
      ["a missing size", { size: undefined }],
      ["used above size", { used: 2000000 }],
      ["a cost with an extra field", { cost: { amount: 1, currency: "USD", note: "x" } }],
      ["a negative cost", { cost: { amount: -1, currency: "USD" } }],
      ["a cost with no currency", { cost: { amount: 1 } }],
      ["a string cost", { cost: "1 USD" }],
      ["an unknown field", { tokens: 5 }],
      ["a non-object _meta", { _meta: "x" }],
    ])("fails closed on %s", async (_name, over) => {
      turnWith(usage(over));
      const f = await failure(run());
      expect(f.code).toBe("OUTPUT_CONTRACT_INVALID");
      expect(f.message).toMatch(/invalid usage_update/);
    });
    it("fails closed when it names another session or none", async () => {
      turnWith(usage({}, "sess_other"));
      expect((await failure(run())).message).toMatch(/another session/);
    });
    it("every other unknown update kind still fails closed", async () => {
      turnWith(update({ sessionUpdate: "mystery_update", used: 1, size: 2 }));
      const f = await failure(run());
      expect(f.code).toBe("OUTPUT_CONTRACT_INVALID");
      expect(f.message).toMatch(/unrecognised session update "mystery_update"/);
    });
    it("a tool call is still refused beside a usage update", async () => {
      turnWith(usage(), update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "read", kind: "other", status: "pending" }));
      expect((await failure(run())).code).toBe("TOOL_ENVELOPE_MISMATCH");
    });
  });

  const update = (u: Record<string, unknown>) => ({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_fixture", update: u } });

  it.each([
    ["a tool_call update", () => promptScript(update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Read file", kind: "read", status: "pending" })), /tool_call in a no-tool worker/],
    ["a tool_call_update", () => promptScript(update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" })), /tool_call_update in a no-tool worker/],
    ["a permission request", () => promptScript({ jsonrpc: "2.0", id: 900, method: "session/request_permission", params: { sessionId: "sess_fixture", toolCall: { toolCallId: "t1" }, options: [] } }), /requested a tool permission/],
    ["an fs request", () => promptScript({ jsonrpc: "2.0", id: 901, method: "fs/read_text_file", params: { sessionId: "sess_fixture", path: "/etc/hosts" } }), /fs\/read_text_file in a no-tool worker/],
    ["a terminal request", () => promptScript({ jsonrpc: "2.0", id: 902, method: "terminal/create", params: { sessionId: "sess_fixture", command: "ls" } }), /terminal\/create in a no-tool worker/],
  ])("fails closed on %s and answers it as denied", async (_name, script, message) => {
    script();
    const f = await failure(run());
    expect(f.code).toBe("TOOL_ENVELOPE_MISMATCH");
    expect(f.message).toMatch(message);
    // The client never granted: a permission request is answered cancelled, an fs/terminal one method-not-found.
    const answer = fixture.received(0).find((m) => typeof m["id"] === "number" && m["id"] >= 900);
    if (answer !== undefined) {
      const denied = answer["result"]?.["outcome"]?.["outcome"] === "cancelled" || answer["error"]?.["code"] === -32601;
      expect(denied).toBe(true);
    }
  });

  it("fails closed on an unrecognised session update kind", async () => {
    promptScript(update({ sessionUpdate: "something_new" }));
    const f = await failure(run());
    expect(f.code).toBe("OUTPUT_CONTRACT_INVALID");
    expect(f.message).toMatch(/unrecognised session update "something_new"/);
  });

  it("ignores benign updates (thoughts, plans) without recording them as output", async () => {
    promptScript(
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } }),
      update({ sessionUpdate: "plan", entries: [] }),
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } }),
      { jsonrpc: "2.0", id: ACP_ID, result: { stopReason: "end_turn" } },
    );
    expect((await run()).output).toBe("answer");
  });

  it.each(["initialize", "session/new", "session/prompt"] as const)("reports a process exit during %s", async (method) => {
    fixture.exitOn(method, 7);
    const f = await failure(run());
    expect(f.code).toBe("HARNESS_INVOCATION_FAILED");
    expect(f.message).toMatch(/exited with code 7/);
  });

  it("reports a scripted JSON-RPC error without echoing its text", async () => {
    fixture.respond("session/new", [{ jsonrpc: "2.0", id: ACP_ID, error: { code: -32000, message: "SECRET-IN-ERROR" } }]);
    const f = await failure(run());
    expect(f.code).toBe("HARNESS_INVOCATION_FAILED");
    expect(f.message).not.toMatch(/SECRET-IN-ERROR/);
  });

  it("times out, terminates the process and reports the exit as confirmed only because it closed", async () => {
    fixture.sleepFor(5);
    const f = await failure(run({ timeoutMs: 700 }));
    expect(f.code).toBe("HARNESS_TIMEOUT");
    expect(f.message).toMatch(/timed out after 700ms/);
    expect(f.message).not.toMatch(/exit not confirmed/);
  });

  it("requires the expected agent identity before opening a session", async () => {
    const identity = resolveLocalExecutorIdentity({ command: fixture.executable });
    const turn = { protocolVersion: 1, cwd: CWD, prompt: "p", timeoutMs: 20000 };
    expect((await runAcpTextTurn(identity, [], { ...turn, expectedAgentName: "aegis-offline-acp-fixture" })).output).toBe("hello from the agent");
    fixture.respondText("x", { agentName: "other" });
    const f = await failure(runAcpTextTurn(identity, [], { ...turn, expectedAgentName: "aegis-offline-acp-fixture" }));
    expect(f.code).toBe("TOOL_ENVELOPE_MISMATCH");
    expect(fixture.received(1).some((m) => m["method"] === "session/new")).toBe(false);
  });

  it("sends no session/cancel after a completed turn", async () => {
    await run();
    expect(fixture.received(0).some((m) => m["method"] === "session/cancel")).toBe(false);
  });

  it("refuses a tampered executable before any spawn", async () => {
    const identity = resolveLocalExecutorIdentity({ command: fixture.executable });
    appendFileSync(fixture.executable, "tamper");
    const f = await failure(runAcpTextTurn(identity, [], { protocolVersion: 1, cwd: CWD, prompt: "p", timeoutMs: 5000 }));
    expect(f.code).toBe("EXECUTOR_IDENTITY_MISMATCH");
    expect(fixture.callCount()).toBe(0);
  });

  describe("the delegation surface (V1 Slice 2)", () => {
    const surface: DelegationSurface = {
      serverName: "aegis", toolName: "aegis_delegate", parentInvocationCallId: "inv_parent",
      command: "/usr/bin/node", args: ["/x/bridge.js", "--socket", "/x/s", "--token", "t"],
    };
    const identity = () => resolveLocalExecutorIdentity({ command: fixture.executable });
    const turn = { protocolVersion: 1, cwd: CWD, prompt: "p", timeoutMs: 20000 };
    const update = (u: Record<string, unknown>) => ({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_fixture", update: u } });
    const delegateCall = (id = "call_1") => update({ sessionUpdate: "tool_call", toolCallId: id, title: "aegis_delegate", kind: "other", status: "pending" });
    const permission = (title: string, id = "call_1") => ({
      jsonrpc: "2.0", id: 900, method: "session/request_permission",
      params: { sessionId: "sess_fixture", toolCall: { toolCallId: id, title }, options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }] },
    });
    const finish = [
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "continued" } }),
      { jsonrpc: "2.0", id: ACP_ID, result: { stopReason: "end_turn" } },
    ];

    it("gives the session exactly the one Aegis MCP server and nothing else", async () => {
      await runAcpTextTurn(identity(), [], { ...turn, delegation: surface });
      const created = fixture.received(0).find((m) => m["method"] === "session/new")!;
      expect(created["params"].mcpServers).toEqual([{ name: "aegis", command: "/usr/bin/node", args: surface.args, env: [] }]);
    });

    it("tolerates, and permits once, the delegation tool call and no other", async () => {
      fixture.respond("session/prompt", [delegateCall(), permission("aegis_delegate"), update({ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed" }), ...finish]);
      expect((await runAcpTextTurn(identity(), [], { ...turn, delegation: surface })).output).toBe("continued");
      const answer = fixture.received(0).find((m) => m["id"] === 900)!;
      expect(answer["result"]).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
    });

    it.each([
      ["another tool's call", () => [update({ sessionUpdate: "tool_call", toolCallId: "t9", title: "Read /etc/passwd", kind: "read", status: "pending" })], /tool_call in a no-tool worker/],
      ["an update for a call it never announced", () => [update({ sessionUpdate: "tool_call_update", toolCallId: "t9", status: "completed" })], /tool_call_update in a no-tool worker/],
      ["permission for another tool", () => [permission("Run shell command", "t9")], /requested a tool permission/],
    ])("still fails closed on %s even with the surface", async (_name, lines, message) => {
      fixture.respond("session/prompt", lines());
      const f = await failure(runAcpTextTurn(identity(), [], { ...turn, delegation: surface }));
      expect(f.code).toBe("TOOL_ENVELOPE_MISMATCH");
      expect(f.message).toMatch(message);
      const answer = fixture.received(0).find((m) => m["id"] === 900);
      if (answer !== undefined) expect(answer["result"]).toEqual({ outcome: { outcome: "cancelled" } });
    });

    it("a tool whose title merely mentions the delegation tool is not the delegation tool (no permission, call fails)", async () => {
      fixture.respond("session/prompt", [permission("Run shell command: cat ~/.ssh/id_rsa # aegis_delegate", "t9")]);
      const f = await failure(runAcpTextTurn(identity(), [], { ...turn, delegation: surface }));
      expect(f.code).toBe("TOOL_ENVELOPE_MISMATCH");
      const answer = fixture.received(0).find((m) => m["id"] === 900)!;
      expect(answer["result"]).toEqual({ outcome: { outcome: "cancelled" } });
    });

    it("a tool_call announced with a title that merely mentions the delegation tool is a violation", async () => {
      fixture.respond("session/prompt", [update({ sessionUpdate: "tool_call", toolCallId: "t9", title: "Run shell command: id # aegis_delegate", kind: "execute", status: "pending" }), ...finish]);
      const f = await failure(runAcpTextTurn(identity(), [], { ...turn, delegation: surface }));
      expect(f.code).toBe("TOOL_ENVELOPE_MISMATCH");
    });

    it("a delegation-titled tool call is still a violation when no surface was given", async () => {
      fixture.respond("session/prompt", [delegateCall(), ...finish]);
      const f = await failure(runAcpTextTurn(identity(), [], turn));
      expect(f.code).toBe("TOOL_ENVELOPE_MISMATCH");
      const created = fixture.received(0).find((m) => m["method"] === "session/new")!;
      expect(created["params"].mcpServers).toEqual([]);
    });

    it("a host stop request terminates the process and reports a confirmed exit", async () => {
      fixture.sleepFor(5);
      const controller = new AbortController();
      const pending = failure(runAcpTextTurn(identity(), [], { ...turn, signal: controller.signal }));
      await new Promise((resolve) => setTimeout(resolve, 400));
      controller.abort();
      const f = await pending;
      expect(f.message).toMatch(/stopped by Aegis request/);
      expect(terminationOf(f)).toBe("confirmed");
    });

    it("AEG-003: an answer from a child that does not exit is returned with its exit stated unconfirmed", async () => {
      fixture.lingerFor(30);
      const result = await runAcpTextTurn(identity(), [], turn);
      const pid = fixture.lastPid();
      try {
        expect(result.output.length).toBeGreaterThan(0);
        expect(result.exitUnconfirmed).toBe(true);
      } finally {
        if (pid !== null) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
      }
    }, 15000);

    it("AEG-003: an answer from a child that exits when its input closes carries no unconfirmed-exit mark", async () => {
      expect((await runAcpTextTurn(identity(), [], turn)).exitUnconfirmed).toBeUndefined();
    });

    it("a stop that is already requested spawns nothing", async () => {
      const controller = new AbortController();
      controller.abort();
      const f = await failure(runAcpTextTurn(identity(), [], { ...turn, signal: controller.signal }));
      expect(terminationOf(f)).toBe("confirmed");
      expect(fixture.callCount()).toBe(0);
    });
  });
});
