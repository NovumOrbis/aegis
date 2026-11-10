/* eslint-disable @typescript-eslint/no-explicit-any -- the fixture lines are loosely typed JSON that the tests edit in place */
/**
 * A regression built on a real trace: the stream Claude Code 2.1.201 wrote for a parent that called the Aegis
 * delegation tool over MCP (sanitized: paths, long lists and reasoning text trimmed; every session, line, message,
 * request and tool-call identifier replaced by a synthetic placeholder; rate-limit status, session time, cost and
 * timing values neutralized;
 * structure and cross-references unchanged).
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

/**
 * S-01 — the fixture keeps the structure of the recorded stream but none of its provider-side identifiers or
 * account status: every session / line / message / request / tool-call id is a synthetic placeholder, and the
 * rate-limit status carries neutral values. The cross-references the ledger relies on (one session id on every
 * line, the tool result naming the tool call, the summary naming the line it summarizes) are preserved.
 */
describe("the 2.1.201 fixture carries no provider-side identifiers (S-01)", () => {
  const SYNTHETIC_UUID = /^00000000-0000-4000-8000-[0-9]{12}$/;
  const SYNTHETIC_ID = /^(msg|req|toolu)_synthetic[0-9]+$/;
  const idLike = (value: string): boolean =>
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(value) || /\b(msg|req|toolu|srvtoolu)_[A-Za-z0-9]{8,}/.test(value);
  const strings = (value: unknown, out: string[] = []): string[] => {
    if (typeof value === "string") out.push(value);
    else if (Array.isArray(value)) for (const item of value) strings(item, out);
    else if (value !== null && typeof value === "object") for (const item of Object.values(value)) strings(item, out);
    return out;
  };

  it("every id-shaped value is a synthetic placeholder", () => {
    const found = lines().flatMap((l) => strings(l)).filter(idLike);
    expect(found.length).toBeGreaterThan(20);
    for (const value of found) expect(SYNTHETIC_UUID.test(value) || SYNTHETIC_ID.test(value), `non-synthetic identifier of length ${value.length}`).toBe(true);
  });

  it("the rate-limit status line keeps its keys and carries neutral values", () => {
    const info = lines().find((l) => l.type === "rate_limit_event")!.rate_limit_info;
    expect(Object.keys(info).sort()).toEqual(["isUsingOverage", "rateLimitType", "resetsAt", "status", "surpassedThreshold", "utilization"]);
    expect(info).toMatchObject({ resetsAt: 0, utilization: 0, isUsingOverage: false, surpassedThreshold: 0, status: "allowed", rateLimitType: "synthetic" });
  });

  it("carries no session time, cost or timing of the recorded session", () => {
    const iso = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
    const stamps = lines().flatMap((l) => strings(l)).flatMap((value) => value.match(iso) ?? []);
    expect(stamps.length).toBeGreaterThan(0);
    expect(new Set(stamps)).toEqual(new Set(["2026-01-01T00:00:00.000Z"]));
    const numbers = (value: unknown, key: string, out: Array<[string, number]> = []): Array<[string, number]> => {
      if (typeof value === "number") out.push([key, value]);
      else if (Array.isArray(value)) for (const item of value) numbers(item, key, out);
      else if (value !== null && typeof value === "object") for (const [k, item] of Object.entries(value)) numbers(item, k, out);
      return out;
    };
    const sessionSpecific = new Set(["total_cost_usd", "costUSD", "duration_ms", "duration_api_ms", "ttft_ms", "ttft_stream_ms", "time_to_request_ms"]);
    const found = lines().flatMap((l) => numbers(l, "")).filter(([key]) => sessionSpecific.has(key));
    expect(found.length).toBeGreaterThan(0);
    for (const [key, value] of found) expect(value, key).toBe(0);
  });

  it("the cross-references between lines survive", () => {
    const ls = lines();
    expect(new Set(ls.map((l) => l.session_id)).size).toBe(1);
    expect(new Set(ls.map((l) => l.uuid)).size).toBe(ls.length);
    const call = ls.flatMap((l) => (l.type === "assistant" ? l.message.content : [])).find((b: any) => b.type === "tool_use");
    const result = ls.flatMap((l) => (l.type === "user" ? l.message.content : [])).find((b: any) => b.type === "tool_result");
    expect(result.tool_use_id).toBe(call.id);
    const summary = ls.find((l) => l.subtype === "post_turn_summary")!;
    expect(ls.map((l) => l.uuid)).toContain(summary.summarizes_uuid);
  });
});
