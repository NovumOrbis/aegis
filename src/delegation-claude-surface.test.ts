/** The Claude Code half of the delegation surface (V1 Slice 2), at the argv and process level. */
import { describe, expect, it } from "vitest";
import { buildClaudeCliArgs, claudeCliToolEnvelope, makeClaudeCliExecutor } from "./subagent-bridge.js";
import { DELEGATION_CLAUDE_TOOL } from "./delegation-grant.js";
import { terminationOf } from "./harness-invoke-options.js";
import { codexTextTranscript, createNativeCodexFixture } from "./test-support/native-codex-fixture.js";

describe("Claude CLI argv with the delegation MCP server", () => {
  const config = JSON.stringify({ mcpServers: { aegis: { command: "/usr/bin/node", args: ["/x/bridge.js"] } } });

  it("adds only the one --mcp-config; every restriction stays", () => {
    const plain = buildClaudeCliArgs("p", [], "m", { toolTranscript: true });
    const withMcp = buildClaudeCliArgs("p", [DELEGATION_CLAUDE_TOOL], "m", { toolTranscript: true, mcpConfig: config });
    expect(withMcp).toContain("--strict-mcp-config");
    expect(withMcp[withMcp.indexOf("--mcp-config") + 1]).toBe(config);
    expect(withMcp.indexOf("--mcp-config")).toBeGreaterThan(withMcp.indexOf("--strict-mcp-config"));
    expect(withMcp.filter((a, i) => withMcp[i - 1] === "--allowedTools")).toEqual([DELEGATION_CLAUDE_TOOL]);
    // Identical but for that one config pair and that one allowed tool.
    const strip = (argv: string[]) => argv.filter((a, i) => a !== "--mcp-config" && argv[i - 1] !== "--mcp-config" && a !== "--allowedTools" && argv[i - 1] !== "--allowedTools");
    expect(strip(withMcp)).toEqual(strip(plain));
    expect(withMcp.filter((a, i) => withMcp[i - 1] === "--disallowedTools"))
      .toEqual(expect.arrayContaining(["Write", "Edit", "NotebookEdit", "Bash", "WebSearch", "WebFetch", "Task", "Agent", "ToolSearch"]));
  });

  it("--tools \"\" is on the argv only when asked for, and is not left to swallow the next flag", () => {
    expect(buildClaudeCliArgs("p", [], "m", {})).not.toContain("--tools");
    const argv = buildClaudeCliArgs("p", [DELEGATION_CLAUDE_TOOL], "m", { toolTranscript: true, mcpConfig: "{}", noBuiltinTools: true, maxTurns: 2 });
    const at = argv.indexOf("--tools");
    expect(argv.slice(at, at + 3)).toEqual(["--tools", "", "--allowedTools"]);
    expect(argv.filter((a, i) => argv[i - 1] === "--allowedTools")).toEqual([DELEGATION_CLAUDE_TOOL]);
    expect(argv).toContain("--strict-mcp-config");
    expect(argv[argv.indexOf("--max-turns") + 1]).toBe("2");
    expect(argv).not.toContain("--bare");
  });

  it("--max-turns is on the argv only when asked for, and --bare never is", () => {
    expect(buildClaudeCliArgs("p", [], "m", {})).not.toContain("--max-turns");
    const argv = buildClaudeCliArgs("p", [DELEGATION_CLAUDE_TOOL], "m", { toolTranscript: true, maxTurns: 2 });
    expect(argv[argv.indexOf("--max-turns") + 1]).toBe("2");
    expect(argv).not.toContain("--bare");
  });

  it("is not on the argv unless asked for", () => {
    expect(buildClaudeCliArgs("p", [], "m", {})).not.toContain("--mcp-config");
  });

  it("puts the delegation tool inside the recorded envelope, so a call to it is not 'outside' it", () => {
    expect(claudeCliToolEnvelope([DELEGATION_CLAUDE_TOOL]).allowed_tools).toEqual([DELEGATION_CLAUDE_TOOL]);
  });
});

describe("stopping a Claude CLI call", () => {
  it("kills the process on a host request and reports a confirmed exit", async () => {
    const fx = createNativeCodexFixture();
    try {
      fx.sleepFor(5);
      fx.respondEvents(codexTextTranscript("late"));
      const controller = new AbortController();
      const executor = makeClaudeCliExecutor({ bin: fx.executable });
      const pending = executor("p", [], "m", { signal: controller.signal }).catch((error: unknown) => error);
      await new Promise((resolve) => setTimeout(resolve, 300));
      controller.abort();
      const error = await pending;
      expect(String((error as Error).message)).toMatch(/stopped by Aegis request/);
      expect(terminationOf(error)).toBe("confirmed");
    } finally {
      fx.cleanup();
    }
  });
});
