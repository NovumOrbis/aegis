/**
 * Claude Code 2.1.x writes `caller: { type: "direct" }` on a tool_use block (observed in a real
 * Claude → Aegis MCP run, where the ledger reported `unsupported_message_container`). That one exact
 * value is read as a known key; any other caller, or any other extra key, stays unsupported.
 */
import { describe, expect, it } from "vitest";
import { parseClaudeStreamTranscript } from "./tool-activity.js";

const L = (o: unknown): string => JSON.stringify(o);
const init = L({ type: "system", subtype: "init", session_id: "s1", tools: ["mcp__aegis__aegis_delegate"] });
const fin = L({ type: "result", subtype: "success", is_error: false, result: "RESULT: ok", session_id: "s1" });
const use = (block: Record<string, unknown>) => L({
  type: "assistant", parent_tool_use_id: null, session_id: "s1",
  message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "mcp__aegis__aegis_delegate", input: { target: "deepseek-acp", task: "t" }, ...block }] },
});
const toolResult = L({
  type: "user", parent_tool_use_id: null, session_id: "s1",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "CHILD ANSWER" }] },
});
const parse = (block: Record<string, unknown>) => parseClaudeStreamTranscript([init, use(block), toolResult, fin].join("\n") + "\n");

describe("the direct-caller tool_use block", () => {
  it("is recorded: the MCP tool name, the call and its result are kept", () => {
    const { activity } = parse({ caller: { type: "direct" } });
    expect(activity).toMatchObject({ status: "recorded", call_count: 1 });
    expect((activity as unknown as { calls: Array<Record<string, unknown>> }).calls[0]).toMatchObject({ tool: "mcp__aegis__aegis_delegate", result: "ok" });
  });
  it("is unchanged without a caller key", () => {
    expect(parse({}).activity).toMatchObject({ status: "recorded", call_count: 1 });
  });
  it.each([
    ["a programmatic caller", { caller: { type: "code_execution_20250825", tool_id: "srvtoolu_1" } }],
    ["a direct caller with an extra key", { caller: { type: "direct", note: "x" } }],
    ["a string caller", { caller: "direct" }],
    ["a null caller", { caller: null }],
    ["an unknown key beside it", { caller: { type: "direct" }, mystery: 1 }],
    ["an unknown key without it", { mystery: 1 }],
  ])("stays unsupported for %s", (_name, block) => {
    expect(parse(block).activity).toEqual({ status: "unavailable", reason: "unsupported_message_container" });
  });
});

describe("the extra keys Claude Code 2.1.201 writes on its init, assistant, user and result lines", () => {
  const init201 = L({
    type: "system", subtype: "init", session_id: "s1", tools: ["mcp__aegis__aegis_delegate"], mcp_servers: [{ name: "aegis", status: "connected" }],
    analytics_disabled: false, product_feedback_disabled: false, fast_mode_state: "off", memory_paths: { auto: "/p" },
  });
  const assistant = (extra: Record<string, unknown> = {}, message: Record<string, unknown> = {}) => L({
    type: "assistant", parent_tool_use_id: null, session_id: "s1", request_id: "req_1",
    message: { role: "assistant", content: [{ type: "text", text: "ok" }], stop_details: null, diagnostics: null, ...message }, ...extra,
  });
  const user = L({ type: "user", parent_tool_use_id: null, session_id: "s1", timestamp: "2026-10-27T10:42:48.000Z", message: { role: "user", content: [{ type: "text", text: "hi" }] } });
  const result = (extra: Record<string, unknown> = {}) => L({
    type: "result", subtype: "success", is_error: false, result: "ok", session_id: "s1",
    ttft_ms: 1679, ttft_stream_ms: 987, time_to_request_ms: 23, stop_reason: "end_turn", terminal_reason: "completed", fast_mode_state: "off", ...extra,
  });
  const parse = (lines: string[]) => parseClaudeStreamTranscript(lines.join("\n") + "\n").activity;

  it("are read: a transcript with them and no tool call is recorded as zero calls", () => {
    expect(parse([init201, assistant(), user, result()])).toEqual({ status: "recorded", call_count: 0, calls: [] });
  });
  it("tool_use_meta is read only as display names for the tool_use ids", () => {
    const meta = [{ id: "toolu_1", display_name: "Aegis Delegate", server_display_name: "aegis-delegate" }];
    expect(parse([init201, assistant({ tool_use_meta: meta }), result()])).toMatchObject({ status: "recorded" });
    for (const bad of [[{ id: "toolu_1", display_name: "x", server_display_name: "y", extra: 1 }], [{ id: 1, display_name: "x", server_display_name: "y" }], "x"]) {
      expect(parse([init201, assistant({ tool_use_meta: bad }), result()])).toEqual({ status: "unavailable", reason: "unsupported_message_container" });
    }
  });
  it.each([
    ["a non-null stop_details", assistant({}, { stop_details: { x: 1 } })],
    ["a non-null diagnostics", assistant({}, { diagnostics: { x: 1 } })],
    ["a non-string request_id", assistant({ request_id: 5 })],
    ["a result with a non-numeric ttft_ms", result({ ttft_ms: "fast" })],
    ["a result with an unknown key", result({ mystery: 1 })],
  ])("stays unsupported for %s", (_name, line) => {
    expect(parse([init201, line, result()]).status).toBe("unavailable");
  });
  it("a line type the ledger does not know (rate_limit_event, thinking_tokens, post_turn_summary) is still unsupported", () => {
    expect(parse([init201, L({ type: "rate_limit_event", session_id: "s1" }), assistant(), result()]).status).toBe("unavailable");
    expect(parse([init201, L({ type: "system", subtype: "thinking_tokens", session_id: "s1", estimated_tokens: 1 }), assistant(), result()]).status).toBe("unavailable");
  });
});
