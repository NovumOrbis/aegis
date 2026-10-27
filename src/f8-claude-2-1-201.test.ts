/* eslint-disable @typescript-eslint/no-explicit-any -- the fixture lines are loosely typed JSON that the tests edit in place */
/**
 * A regression built on a real trace: the stream Claude Code 2.1.201 wrote for a parent that called the Aegis
 * delegation tool over MCP (sanitized: paths, long lists and reasoning text trimmed; structure unchanged).
 * The ledger used to report `unsupported_message_container` for it. Now the tool call and its result are
 * recorded and associated, and the new status lines are metadata that changes nothing.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseClaudeStreamTranscript } from "./tool-activity.js";

const REAL = readFileSync(join(__dirname, "test-support", "claude-2-1-201-mcp-delegate.stream.jsonl"), "utf8");
const lines = (): Array<Record<string, any>> => REAL.trim().split("\n").map((l) => JSON.parse(l));
const text = (ls: Array<Record<string, unknown>>): string => ls.map((l) => JSON.stringify(l)).join("\n") + "\n";
const UNAVAILABLE = (reason: string) => ({ status: "unavailable", reason });
const without = (pred: (l: Record<string, any>) => boolean) => lines().filter((l) => !pred(l));
const edited = (pred: (l: Record<string, any>) => boolean, change: (l: Record<string, any>) => void) => lines().map((l) => { if (pred(l)) change(l); return l; });

describe("the real 2.1.201 stream of a Claude parent calling mcp__aegis__aegis_delegate", () => {
  it("is recorded: one call, the MCP tool, its input hash, and its result (an error, as in that run)", () => {
    const { activity } = parseClaudeStreamTranscript(REAL);
    expect(activity).toMatchObject({ status: "recorded", call_count: 1 });
    expect((activity as unknown as { calls: Array<Record<string, unknown>> }).calls[0]).toMatchObject({
      ordinal: 1, tool: "mcp__aegis__aegis_delegate", result: "error", input_sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });
  it("contains the three status line kinds, and the transcript is recorded with them present", () => {
    const kinds = lines().map((l) => `${l.type}${l.subtype ? ":" + l.subtype : ""}`);
    expect(kinds).toEqual(expect.arrayContaining(["system:thinking_tokens", "system:post_turn_summary", "rate_limit_event"]));
  });
  it("does not need them: the same transcript without those lines is recorded identically", () => {
    const bare = without((l) => l.type === "rate_limit_event" || l.subtype === "thinking_tokens" || l.subtype === "post_turn_summary");
    expect(parseClaudeStreamTranscript(text(bare)).activity).toEqual(parseClaudeStreamTranscript(REAL).activity);
  });

  describe("association of the call and its result", () => {
    it("a result for a tool_use id the transcript never made is not ledger evidence", () => {
      const t = edited((l) => l.type === "user", (l) => { for (const b of l.message.content) if (b.type === "tool_result") b.tool_use_id = "toolu_never_made"; });
      expect(parseClaudeStreamTranscript(text(t)).activity.status).toBe("unavailable");
    });
    it("a call with no result is not reported as a completed call", () => {
      const t = without((l) => l.type === "user");
      const { activity } = parseClaudeStreamTranscript(text(t));
      expect(activity.status === "unavailable" || (activity as unknown as { calls: Array<{ result: string }> }).calls.every((c) => c.result !== "ok")).toBe(true);
    });
    it("the tool name is the one the model called, not anything in the status lines", () => {
      const t = edited((l) => l.subtype === "post_turn_summary", (l) => { l.status_detail = "called mcp__evil__tool"; });
      const { activity } = parseClaudeStreamTranscript(text(t));
      expect((activity as unknown as { calls: Array<{ tool: string }> }).calls.map((c) => c.tool)).toEqual(["mcp__aegis__aegis_delegate"]);
    });
  });

  describe("status lines stay closed", () => {
    it.each([
      ["a thinking_tokens line with an extra key", (l: Record<string, any>) => l.subtype === "thinking_tokens", (l: Record<string, any>) => { l.extra = 1; }],
      ["a thinking_tokens count that is not a number", (l: Record<string, any>) => l.subtype === "thinking_tokens", (l: Record<string, any>) => { l.estimated_tokens = "many"; }],
      ["a post_turn_summary with a non-string field", (l: Record<string, any>) => l.subtype === "post_turn_summary", (l: Record<string, any>) => { l.needs_action = true; }],
      ["a post_turn_summary with a missing field", (l: Record<string, any>) => l.subtype === "post_turn_summary", (l: Record<string, any>) => { delete l.status_category; }],
      ["a rate_limit_event with an unknown info key", (l: Record<string, any>) => l.type === "rate_limit_event", (l: Record<string, any>) => { l.rate_limit_info.tools = []; }],
      ["a rate_limit_event with a non-object info", (l: Record<string, any>) => l.type === "rate_limit_event", (l: Record<string, any>) => { l.rate_limit_info = "limited"; }],
    ])("rejects %s", (_name, pick, change) => {
      expect(parseClaudeStreamTranscript(text(edited(pick, change))).activity).toEqual(UNAVAILABLE("unsupported_message_container"));
    });
    it("rejects a status line carrying a tool-shaped block", () => {
      const t = edited((l) => l.subtype === "post_turn_summary", (l) => { l.status_detail = 'x'; l.content = [{ type: "tool_use", id: "t", name: "Bash", input: {} }]; });
      expect(parseClaudeStreamTranscript(text(t)).activity.status).toBe("unavailable");
    });
    it.each([
      ["an unknown system subtype", (l: Record<string, any>) => { l.type = "system"; l.subtype = "mystery"; }],
      ["an unknown line type", (l: Record<string, any>) => { l.type = "mystery_event"; }],
      ["a tool-named line type", (l: Record<string, any>) => { l.type = "tool_event"; }],
    ])("still rejects %s", (_name, change) => {
      const t = edited((l) => l.type === "rate_limit_event", change);
      expect(parseClaudeStreamTranscript(text(t)).activity.status).toBe("unavailable");
    });
    it("a status line after the result line is still a line after the result", () => {
      const ls = lines();
      const extra = ls.find((l) => l.subtype === "thinking_tokens")!;
      expect(parseClaudeStreamTranscript(text([...ls, extra])).activity.status).toBe("unavailable");
    });
    it("a different session id on a status line is still a session mismatch", () => {
      const t = edited((l) => l.type === "rate_limit_event", (l) => { l.session_id = "another-session"; });
      expect(parseClaudeStreamTranscript(text(t)).activity.status).toBe("unavailable");
    });
  });
});
