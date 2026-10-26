/**
 * Codex CLI adapter units: transcript parsing, the exact text-only argv, and
 * the real-process timeout path (a native fixture that sleeps past the limit).
 */
import { describe, it, expect, afterEach } from "vitest";
import { tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import { buildCodexExecArgs, parseCodexTranscript, runCodexCli, CodexTranscriptError } from "./codex-cli-adapter.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";
import { codexTextTranscript, createNativeCodexFixture, type NativeCodexFixture } from "./test-support/native-codex-fixture.js";

const jsonl = (events: unknown[]) => events.map((e) => JSON.stringify(e)).join("\n") + "\n";

describe("parseCodexTranscript", () => {
  it("takes the last completed agent_message and well-typed usage", () => {
    expect(parseCodexTranscript(jsonl(codexTextTranscript("hello")))).toEqual({ output: "hello", inputTokens: 40, outputTokens: 12 });
  });
  it("leaves usage absent (never zero) when missing or malformed", () => {
    expect(parseCodexTranscript(jsonl(codexTextTranscript("x", null)))).toEqual({ output: "x" });
    expect(parseCodexTranscript(jsonl(codexTextTranscript("x", { input_tokens: "40", output_tokens: 1 })))).toEqual({ output: "x" });
  });
  it.each([
    ["non-JSON line", "nope\n", "OUTPUT_CONTRACT_INVALID"],
    ["non-object event", "[1]\n", "OUTPUT_CONTRACT_INVALID"],
    ["turn.failed", jsonl([{ type: "turn.failed", error: { message: "x" } }]), "HARNESS_INVOCATION_FAILED"],
    ["error event", jsonl([{ type: "error", message: "x" }]), "HARNESS_INVOCATION_FAILED"],
    ["no completed turn", jsonl([{ type: "item.completed", item: { id: "a", type: "agent_message", text: "x" } }]), "OUTPUT_CONTRACT_INVALID"],
    ["no agent message", jsonl([{ type: "turn.completed", usage: {} }]), "OUTPUT_CONTRACT_INVALID"],
    ["agent_message without text", jsonl([{ type: "item.completed", item: { id: "a", type: "agent_message" } }, { type: "turn.completed" }]), "OUTPUT_CONTRACT_INVALID"],
    ...["command_execution", "file_change", "mcp_tool_call", "web_search", "collab_tool_call"].map((t) =>
      [`${t} item`, jsonl([{ type: "item.started", item: { id: "a", type: t } }, ...codexTextTranscript("x")]), "TOOL_ENVELOPE_MISMATCH"] as [string, string, string]),
  ])("%s → %s", (_name, stdout, code) => {
    try { parseCodexTranscript(stdout); throw new Error("did not throw"); } catch (error) {
      expect(error).toBeInstanceOf(CodexTranscriptError);
      expect((error as CodexTranscriptError).code).toBe(code);
    }
  });
});

describe("buildCodexExecArgs", () => {
  it("is text-only: read-only sandbox, every tool surface disabled, user config ignored, prompt after --", () => {
    const args = buildCodexExecArgs("--sandbox danger-full-access", "gpt-5-codex", "/tmp/w", "/tmp/c/model-catalog.json");
    expect(args[args.indexOf("-c", args.indexOf("mcp_servers={}")) + 1]).toBe('model_catalog_json="/tmp/c/model-catalog.json"');
    expect(args.slice(0, 2)).toEqual(["exec", "--json"]);
    expect(args[args.indexOf("--sandbox") + 1]).toBe("read-only");
    expect(args.filter((a) => a === "--sandbox")).toHaveLength(1);
    expect(args.slice(-2)).toEqual(["--", "--sandbox danger-full-access"]);
    expect(args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(args).not.toContain("--add-dir");
    expect(args).not.toContain("--full-auto");
  });
});

describe("runCodexCli — real spawn of the approved fixture", () => {
  let fx: NativeCodexFixture | undefined;
  afterEach(() => { fx?.cleanup(); fx = undefined; });
  it("times out and kills a call that runs past the limit", async () => {
    fx = createNativeCodexFixture();
    fx.sleepFor(5);
    fx.respondEvents(codexTextTranscript("late"));
    const identity = resolveLocalExecutorIdentity({ command: fx.executable });
    const started = Date.now();
    await expect(runCodexCli(identity, ["exec"], realpathSync(tmpdir()), 300)).rejects.toThrow(/timed out/);
    expect(Date.now() - started).toBeLessThan(4000);
  });
  it("refuses to spawn an executable whose bytes changed after approval", async () => {
    fx = createNativeCodexFixture();
    const identity = resolveLocalExecutorIdentity({ command: fx.executable });
    const { appendFileSync } = await import("node:fs");
    appendFileSync(fx.executable, "tamper");
    await expect(runCodexCli(identity, ["exec"], realpathSync(tmpdir()), 1000)).rejects.toThrow(/pre-spawn revalidation/);
    expect(fx.callCount()).toBe(0);
  });
});
