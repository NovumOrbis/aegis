/**
 * DeepSeek ACP client — offline protocol behaviour against the native fixture.
 * The fixture is a scripted ACP agent, not a DeepSeek build: these tests pin
 * what the Aegis client does with each shape of agent behaviour, nothing more.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";
import { AcpFailure, runAcpTextTurn } from "./deepseek-acp-adapter.js";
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

  it("fails on a line that is not JSON-RPC", async () => {
    writeFileSync(join(fixture.dir, "resp.session_prompt"), "this is not json\n");
    const f = await failure(run());
    expect(f.code).toBe("OUTPUT_CONTRACT_INVALID");
    expect(f.message).toMatch(/not JSON/);
  });

  const promptScript = (...lines: unknown[]) => fixture.respond("session/prompt", lines);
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
});
