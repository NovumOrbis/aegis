/**
 * Codex CLI adapter units: transcript parsing, the exact text-only argv, and
 * the real-process timeout path (a native fixture that sleeps past the limit).
 */
import { describe, it, expect, afterEach } from "vitest";
import { tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import { buildCodexExecArgs, parseCodexTranscript, runCodexCli, CodexTranscriptError } from "./codex-cli-adapter.js";
import { resolveLocalExecutorIdentity } from "./executor-identity.js";
import { terminationOf } from "./harness-invoke-options.js";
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
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  it("AEG-002: a timed-out child that ignores SIGTERM is gone when the failure is reported", async () => {
    fx = createNativeCodexFixture();
    fx.ignoreSigterm();
    fx.sleepFor(30);
    const identity = resolveLocalExecutorIdentity({ command: fx.executable });
    const error = await runCodexCli(identity, ["exec"], realpathSync(tmpdir()), 500).then(() => null, (e: unknown) => e);
    const pid = fx.lastPid();
    try {
      expect(String((error as Error).message)).toMatch(/timed out after 500ms$/);
      expect(terminationOf(error)).toBe("confirmed");
      expect(pid).not.toBeNull();
      expect(alive(pid!)).toBe(false);
    } finally {
      if (pid !== null && alive(pid)) process.kill(pid, "SIGKILL");
    }
  }, 15000);
  it("AEG-002: a child stopped for exceeding the output limit is gone when the failure is reported", async () => {
    fx = createNativeCodexFixture();
    fx.ignoreSigterm();
    fx.respondRaw("x".repeat(2 * 1024 * 1024));
    const identity = resolveLocalExecutorIdentity({ command: fx.executable });
    const error = await runCodexCli(identity, ["exec"], realpathSync(tmpdir()), 20000).then(() => null, (e: unknown) => e);
    expect(String((error as Error).message)).toMatch(/output exceeded maxBuffer$/);
    expect(terminationOf(error)).toBe("confirmed");
    const pid = fx.lastPid();
    expect(pid).not.toBeNull();
    expect(alive(pid!)).toBe(false);
  }, 30000);
  it("AEG-002: a time-out on a child that exits on SIGTERM is still reported promptly, with a confirmed exit", async () => {
    fx = createNativeCodexFixture();
    fx.sleepFor(5);
    const identity = resolveLocalExecutorIdentity({ command: fx.executable });
    const started = Date.now();
    const error = await runCodexCli(identity, ["exec"], realpathSync(tmpdir()), 300).then(() => null, (e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(1200);
    expect(terminationOf(error)).toBe("confirmed");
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

describe("the delegation surface (V1 Slice 2)", () => {
  const surface = {
    serverName: "aegis", toolName: "aegis_delegate", parentInvocationCallId: "inv_parent",
    command: "/usr/bin/node", args: ["/x/bridge.js", "--socket", "/x/s", "--token", "t"],
  } as const;
  const delegateItem = (overrides: Record<string, unknown> = {}) => ({
    id: "i1", type: "mcp_tool_call", server: "aegis", tool: "aegis_delegate", arguments: { target: "claude", task: "t" }, status: "completed", ...overrides,
  });
  const transcript = (item: Record<string, unknown>) => jsonl([{ type: "item.completed", item }, ...codexTextTranscript("done")]);

  it("replaces the empty MCP set with exactly the one Aegis server and swaps the legacy sandbox for the read-only profile", () => {
    const plain = buildCodexExecArgs("p", "m", "/w", "/c.json");
    const withSurface = buildCodexExecArgs("p", "m", "/w", "/c.json", surface);
    const overridesOf = (argv: string[]) => argv.flatMap((a, i) => (argv[i - 1] === "-c" ? [a] : []));
    expect(overridesOf(plain)).toContain("mcp_servers={}");
    const changed = overridesOf(withSurface).filter((o) => !overridesOf(plain).includes(o));
    const server = changed.find((o) => o.startsWith("mcp_servers="))!;
    // The one server: required, only the delegation tool enabled, calls approved by config, nothing else.
    expect(server).toBe('mcp_servers={aegis={command="/usr/bin/node",args=["/x/bridge.js","--socket","/x/s","--token","t"],required=true,enabled_tools=["aegis_delegate"],default_tools_approval_mode="approve",startup_timeout_sec=30}}');
    expect(changed.filter((o) => !o.startsWith("mcp_servers=")).map((o) => o.split("=")[0])).toEqual(["default_permissions", "permissions"]);
    expect(overridesOf(plain).filter((o) => !overridesOf(withSurface).includes(o))).toEqual(["mcp_servers={}"]);
    // The same disabled features and approval policy; the plain worker keeps its legacy sandbox untouched.
    expect(withSurface.filter((a, i) => withSurface[i - 1] === "--disable")).toEqual(plain.filter((a, i) => plain[i - 1] === "--disable"));
    expect(plain[plain.indexOf("--sandbox") + 1]).toBe("read-only");
    expect(overridesOf(withSurface)).toContain('approval_policy="never"');
    // Profiles and the legacy sandbox do not compose: the delegating parent has the profile, never a sandbox flag.
    expect(withSurface).not.toContain("--sandbox");
    expect(withSurface).not.toContain("danger-full-access");
    const profile = overridesOf(withSurface).find((o) => o.startsWith("permissions="))!;
    expect(profile).toContain('":root"="deny"');
    expect(profile).toContain("network={enabled=false}");
    expect(profile).toContain('extends=":read-only"');
    expect(profile).not.toContain('"write"');
  });

  it("a delegated child is confined by the read-only profile, has no MCP server, and no sandbox flag", () => {
    const child = buildCodexExecArgs("p", "m", "/w", "/c.json", undefined, true);
    const overrides = child.flatMap((a, i) => (child[i - 1] === "-c" ? [a] : []));
    expect(child).not.toContain("--sandbox");
    expect(child).not.toContain("danger-full-access");
    expect(overrides).toContain("mcp_servers={}");
    expect(overrides.some((o) => o.startsWith("mcp_servers={aegis"))).toBe(false);
    expect(overrides).toContain('approval_policy="never"');
    expect(overrides).toContain('web_search="disabled"');
    const profile = overrides.find((o) => o.startsWith("permissions="))!;
    expect(profile).toContain('":root"="deny"');
    expect(profile).toContain("network={enabled=false}");
    expect(profile).not.toContain('"write"');
    expect(child.filter((a, i) => child[i - 1] === "--disable")).toEqual(buildCodexExecArgs("p", "m", "/w", "/c.json").filter((a, i, all) => all[i - 1] === "--disable"));
    // An ordinary Codex worker (not a delegated child) keeps its legacy read-only sandbox.
    const plain = buildCodexExecArgs("p", "m", "/w", "/c.json");
    expect(plain[plain.indexOf("--sandbox") + 1]).toBe("read-only");
    expect(plain.some((a) => a.startsWith("default_permissions="))).toBe(false);
  });

  it("tolerates the delegation tool call only when a surface was given, and only by exact server and tool", () => {
    expect(parseCodexTranscript(transcript(delegateItem()), true).output).toBe("done");
    expect(() => parseCodexTranscript(transcript(delegateItem()))).toThrow(/mcp_tool_call item in a no-tool worker/);
    for (const wrong of [{ server: "other" }, { tool: "other_tool" }, { server: "aegis2" }, { tool: "aegis_delegate2" }]) {
      expect(() => parseCodexTranscript(transcript(delegateItem(wrong)), true)).toThrow(/mcp_tool_call item in a no-tool worker/);
    }
    for (const type of ["command_execution", "file_change", "web_search", "collab_tool_call"]) {
      expect(() => parseCodexTranscript(transcript({ id: "i", type }), true)).toThrow(/in a no-tool worker/);
    }
  });

  it("a host stop request kills the process and reports a confirmed exit", async () => {
    const fx = createNativeCodexFixture();
    try {
      fx.sleepFor(5);
      fx.respondEvents(codexTextTranscript("late"));
      const identity = resolveLocalExecutorIdentity({ command: fx.executable });
      const controller = new AbortController();
      const pending = runCodexCli(identity, ["exec"], realpathSync(tmpdir()), 20000, controller.signal).catch((error: unknown) => error);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const started = Date.now();
      controller.abort();
      const error = await pending;
      expect(String((error as Error).message)).toMatch(/stopped by Aegis request/);
      expect(terminationOf(error)).toBe("confirmed");
      expect(Date.now() - started).toBeLessThan(3000);
      // A request that is already made spawns nothing.
      const before = fx.callCount();
      const late = await runCodexCli(identity, ["exec"], realpathSync(tmpdir()), 1000, controller.signal).catch((e: unknown) => e);
      expect(terminationOf(late)).toBe("confirmed");
      expect(fx.callCount()).toBe(before);
    } finally {
      fx.cleanup();
    }
  });
});
