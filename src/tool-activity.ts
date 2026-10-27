/**
 * F8 — worker tool activity ledger (record and display only).
 *
 * The worker CLI is asked for `--output-format stream-json --verbose`; this
 * module reduces that transcript to a bounded ledger of tool calls (tool name,
 * input digest, ok/error/no_result) and projects a recorded ledger for display.
 *
 * HONEST BOUNDARY: the ledger is the third-party CLI's own transcript of its
 * tool loop as observed by the harness adapter — not an OS-level trace. A
 * missing, partial or malformed transcript is `unavailable`, never "zero
 * calls". Nothing in the runtime reads the ledger: it never fails, blocks,
 * retries or re-gates a node (execution authority is unchanged).
 */
import { createHash } from "node:crypto";

export const TOOL_ACTIVITY_CONTRACT = "aegis.tool-activity.v1" as const;
export const TOOL_ACTIVITY_SOURCE = "claude_cli_stream_json_transcript" as const;
export const TOOL_ACTIVITY_OBSERVED_BY = "worker_harness_adapter" as const;
export const TOOL_ACTIVITY_MAX_CALLS = 1000;
/** S1-04: a tool name is an identifier (MCP names like mcp__server__tool included), never free text. */
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,200}$/;

export type ToolCallResult = "ok" | "error" | "no_result";

export interface ToolCallRecord {
  readonly ordinal: number;
  readonly tool: string;
  readonly input_sha256: string;
  readonly result: ToolCallResult;
}

export type ToolActivityUnavailableReason =
  | "malformed_transcript"
  | "no_result_line"
  | "multiple_result_lines"
  | "result_not_last"
  | "malformed_tool_use"
  | "duplicate_tool_use_id"
  | "orphan_tool_result"
  | "too_many_calls"
  | "unrecognized_tool_block"
  | "unrecognized_line_type"
  | "duplicate_tool_result"
  | "transcript_too_large"
  | "not_settled"
  | "unsupported_message_container"
  | "malformed_result_flag"
  | "repeated_init"
  | "session_mismatch"
  | "unsupported_transcript"
  | "not_stream_json"
  | "no_init_line"
  | "non_canonical_line"
  | "context_conflict"
  | "context_not_established"
  | "denial_conflict"
  | "not_observed"
  | "timeout"
  | "invocation_failed";

/** What one worker invocation's transcript yielded (before the envelope is attached). */
export type ToolActivityObservation =
  | { readonly status: "recorded"; readonly call_count: number; readonly calls: readonly ToolCallRecord[] }
  | { readonly status: "unavailable"; readonly reason: ToolActivityUnavailableReason };

export interface ToolEnvelopeRecord {
  readonly allowed_tools: readonly string[];
  readonly disallowed_tools: readonly string[];
}

export type ToolActivityInvocation = ToolActivityObservation & {
  readonly invocation_call_id: string;
  readonly envelope: ToolEnvelopeRecord;
};

export interface ToolActivityRecord {
  readonly contract: typeof TOOL_ACTIVITY_CONTRACT;
  readonly source: typeof TOOL_ACTIVITY_SOURCE;
  readonly observed_by: typeof TOOL_ACTIVITY_OBSERVED_BY;
  readonly invocations: readonly ToolActivityInvocation[];
}

/** X3-02: nesting beyond this is never hashed or compared (no unbounded recursion). */
const CANONICAL_MAX_DEPTH = 256;
class CanonicalDepthError extends Error {}

/** Sorted-key canonical JSON, so equal inputs digest equally. Throws past the depth bound. */
function canonicalJson(value: unknown, depth = 0): string {
  if (depth > CANONICAL_MAX_DEPTH) throw new CanonicalDepthError("nesting too deep");
  if (value === null || typeof value !== "object") {
    const s = JSON.stringify(value);
    return s === undefined ? "null" : s;
  }
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v, depth + 1)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k], depth + 1)}`).join(",")}}`;
}

/** Canonical JSON, or null when the value is too deep to canonicalize. */
function canonicalOrNull(value: unknown): string | null {
  try { return canonicalJson(value); } catch { return null; }
}

function digest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function contentBlocks(line: Record<string, unknown>): unknown[] {
  const message = line["message"];
  if (!isObject(message)) return [];
  const content = message["content"];
  return Array.isArray(content) ? content : [];
}

export interface ParsedStreamTranscript {
  /** The single final `result` envelope, when the transcript has one. */
  readonly final: Record<string, unknown> | null;
  readonly activity: ToolActivityObservation;
  /** True once any line parsed as a JSON object with a `type`. */
  readonly jsonSeen: boolean;
  /**
   * Every non-JSON line and every `result` line, verbatim and in order — never
   * a tool line. It is used only for the output cap and the redacted failure
   * hint; output comes from the single result line or a lone JSON-mode
   * envelope (stream corrective).
   */
  readonly jsonEquivalent: string;
  /** The JSON-equivalent stdout exceeded the cap (JSON mode would overflow). */
  readonly overflow: boolean;
  /**
   * Stream-form gate: a code when the stream is not in the supported Claude
   * CLI stream-json form (or plain text only). The executor then fails the
   * call closed with a generic error that carries no stream content.
   */
  readonly unsupported: string | null;
  /** A line followed the single result line. */
  readonly resultNotLast: boolean;
  /**
   * A JSON-mode envelope (`--output-format json`) instead of a transcript:
   * stdout was exactly one JSON object without a `type` key, and nothing else.
   */
  readonly envelope: Record<string, unknown> | null;
}

/**
 * Incremental reducer for a `claude -p --output-format stream-json --verbose`
 * transcript. It keeps the bounded ledger and the JSON-equivalent stdout
 * (plain text and `result` lines only). Tool inputs and outputs are reduced to
 * digests and never retained, so the output cap applies to exactly what the
 * JSON mode would have buffered (L1-01, L2-01/02, L3-01/02). The ledger fails
 * closed: any structural doubt makes it `unavailable`.
 */
export class StreamTranscriptCollector {
  private buf = "";
  /** In-flight line kind from its leading `{"type":"…"`; `unknown` counts toward the cap. */
  private bufKind: "result" | "other" | "unknown" = "unknown";
  private skipping = false;
  private skippingKind: "result" | "other" | "unknown" = "unknown";
  private readonly equiv: string[] = [];
  private equivBytes = 0;
  private jsonSeen = false;
  private malformed = false;
  private oversizedLine = false;
  private overflowed = false;
  private settled = false;
  private readonly results: Record<string, unknown>[] = [];
  private lineAfterResult = false;
  private problem: ToolActivityUnavailableReason | null = null;
  /** `context`: the sub-agent context the call was made in (its line's parent_tool_use_id; null = root). */
  private readonly calls: { tool: string; input_sha256: string; result: ToolCallResult; context: string | null }[] = [];
  private readonly byId = new Map<string, number>();
  // Stream-form gate (F8 stream corrective).
  private unsupportedCode: string | null = null;
  private sawPlain = false;
  private noInit = false;
  private nonCanonical = false;
  private sawInit = false;
  private sessionId: string | null = null;
  private envelope: Record<string, unknown> | null = null;
  /** X3-01/02: an unexpected exception while reading a line (ledger-only). */
  private faulted = false;
  /** X3-04: assistant message ids that stopped for tool use, and those that carried a tool_use block. */
  // Z1-02: message-id bookkeeping is per context (id → the context it was seen in).
  private readonly toolStopIds = new Map<string, string | null>();
  private readonly toolUseIds = new Map<string, string | null>();
  /** Correction B: an assistant/user line without a parent_tool_use_id field (unknown context, never root). */
  private sawAbsentParent = false;
  /** Correction A: the sub-agent contexts (read Agent/Task call ids) that some line named as its parent. Bounded by the call cap. */
  private readonly namedContexts = new Set<string>();

  constructor(private readonly maxBytes: number) {}

  private unsupported(code: string): void {
    if (this.unsupportedCode === null) this.unsupportedCode = code;
  }



  /** Kind from the line's leading `{"type":"…"` (after leading whitespace, L4-04). */
  private static kindOf(text: string): "result" | "other" | "unknown" {
    const prefix = text.slice(0, 4096).trimStart().slice(0, 256);
    const m = /^\{\s*"type"\s*:\s*"([^"\\]*)"/.exec(prefix);
    return m === null ? "unknown" : m[1] === "result" ? "result" : "other";
  }

  /** Bytes of the JSON-equivalent stdout held so far, including an in-flight line that may belong to it. */
  retainedBytes(): number {
    if (this.overflowed) return this.maxBytes + 1;
    const inFlight = this.skipping || this.bufKind === "other" ? 0 : this.buf.length;
    return this.equivBytes + inFlight;
  }

  push(chunk: string): void {
    if (this.settled) return;
    this.buf += chunk;
    for (;;) {
      const nl = this.buf.indexOf("\n");
      if (nl < 0) {
        if (this.skipping) { this.buf = ""; return; }
        // Re-detect until the leading characters are known (L3-01): a chunk
        // boundary inside `{"ty` must not freeze the kind as unknown.
        if (this.bufKind === "unknown") this.bufKind = StreamTranscriptCollector.kindOf(this.buf);
        if (this.buf.length > this.maxBytes) {
          // A line that may belong to the JSON-equivalent stdout overflows as
          // JSON mode would; a known tool line is only dropped from the ledger.
          if (this.bufKind !== "other") this.overflowed = true;
          this.skippingKind = this.bufKind;
          this.skipping = true;
          this.buf = "";
        }
        return;
      }
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      this.bufKind = "unknown";
      if (this.skipping) {
        this.skipping = false;
        if (this.skippingKind === "other") this.oversizedLine = true;
        else if (this.skippingKind === "unknown") this.unsupported("oversized_unverifiable_line");
        if (this.results.length > 0) this.lineAfterResult = true;
        continue;
      }
      this.safeLine(line, true);
    }
  }

  /**
   * X3-01/X3-02 backstop: the collector runs inside the child's stdout
   * listener. Any unexpected exception while reading one line only makes the
   * ledger unavailable; it never escapes into the listener or the call outcome.
   */
  private safeLine(raw: string, terminated: boolean): void {
    try { this.line(raw, terminated); } catch { this.faulted = true; }
  }

  /**
   * Settle the last, unterminated line (call at process close, before the cap
   * check runs for the last time). Idempotent.
   */
  settle(): void {
    if (this.settled) return;
    this.settled = true;
    if (this.skipping) {
      if (this.skippingKind === "other") this.oversizedLine = true;
      else if (this.skippingKind === "unknown") this.unsupported("oversized_unverifiable_line");
      // S2-03: a skipped line after the result still follows the result.
      if (this.results.length > 0) this.lineAfterResult = true;
      this.skipping = false;
    } else if (this.buf.length > 0) {
      this.safeLine(this.buf, false);
    }
    this.buf = "";
    this.bufKind = "unknown";
  }

  /** The JSON-equivalent stdout (plain text and result lines; no tool data). */
  jsonEquivalent(): string {
    return this.equiv.join("\n");
  }

  end(): ParsedStreamTranscript {
    this.settle();
    // S1-01: in transcript mode, stdout with no transcript line and no lone
    // JSON-mode envelope is never accepted as output — a prefixed or re-encoded
    // transcript would otherwise pass through as "plain text".
    if (this.unsupportedCode === null && this.envelope === null && !this.jsonSeen) {
      this.unsupported(this.sawPlain ? "plain_text_only" : "empty_output");
    }
    const unavailable = (reason: ToolActivityUnavailableReason): ToolActivityObservation => ({ status: "unavailable", reason });
    const final = this.results.length === 1 ? this.results[0]! : null;
    let activity: ToolActivityObservation;
    if (this.unsupportedCode !== null) activity = unavailable("unsupported_transcript");
    else if (this.envelope !== null) activity = unavailable("not_stream_json");
    else if (this.malformed || this.faulted || !this.jsonSeen) activity = unavailable("malformed_transcript");
    else if (this.oversizedLine || this.overflowed) activity = unavailable("transcript_too_large");
    else if (this.results.length === 0) activity = unavailable("no_result_line");
    else if (this.results.length > 1) activity = unavailable("multiple_result_lines");
    else if (this.lineAfterResult) activity = unavailable("result_not_last");
    else if (this.problem !== null) activity = unavailable(this.problem);
    else if (this.toolStopIds.size > 0) activity = unavailable("unrecognized_tool_block");
    // Correction B: every assistant/user line must state its context — explicit
    // null (the main agent) or a read call id. A missing field is unknown
    // context and is never taken as root, with or without sub-agents.
    else if (this.sawAbsentParent) activity = unavailable("context_not_established");
    else if (this.noInit) activity = unavailable("no_init_line");
    else if (this.nonCanonical) activity = unavailable("non_canonical_line");
    else activity = {
      status: "recorded",
      call_count: this.calls.length,
      calls: this.calls.map((c, i) => ({ ordinal: i + 1, tool: c.tool, input_sha256: c.input_sha256, result: c.result })),
    };
    return {
      final,
      activity,
      jsonSeen: this.jsonSeen,
      jsonEquivalent: this.jsonEquivalent(),
      overflow: this.overflowed || this.equivBytes > this.maxBytes,
      unsupported: this.unsupportedCode,
      resultNotLast: this.lineAfterResult,
      envelope: this.unsupportedCode === null ? this.envelope : null,
    };
  }

  /** X3-03: every denial names a tool_use block this ledger read, with the same tool name. */
  private denialsRepeatReadCalls(denials: unknown): boolean {
    if (!Array.isArray(denials)) return false;
    return denials.every((d) => {
      if (!isObject(d) || typeof d["tool_use_id"] !== "string" || typeof d["tool_name"] !== "string") return false;
      // Y2: a denial entry has exactly the CLI's three keys.
      if (!onlyKeys(d, DENIAL_KEYS)) return false;
      const at = this.byId.get(d["tool_use_id"]);
      if (at === undefined || this.calls[at]!.tool !== d["tool_name"]) return false;
      // Y3-02: the denial repeats the call's own input.
      let inputDigest: string;
      try { inputDigest = digest(d["tool_input"] ?? null); } catch { return false; }
      return inputDigest === this.calls[at]!.input_sha256;
    });
  }

  /** `terminated`: the line ended with a newline (JSON mode counted that byte too, L4-05). */
  private keep(raw: string, terminated: boolean): void {
    this.equiv.push(raw);
    this.equivBytes += raw.length + (terminated ? 1 : 0);
  }

  private line(raw: string, terminated = true): void {
    const text = raw.trim();
    if (text.length === 0) { this.keep(raw, terminated); return; }
    // A JSON-mode envelope must be the only line.
    if (this.envelope !== null) { this.unsupported("data_after_json_envelope"); return; }
    let value: unknown;
    try { value = JSON.parse(text); } catch { value = undefined; }
    if (isObject(value) && !("type" in value)) {
      // A JSON-mode envelope (`--output-format json` without `type`): supported
      // only on its own; the executor reads only its result text.
      if (this.jsonSeen || this.sawPlain) { this.unsupported("mixed_plain_and_json"); return; }
      this.envelope = value;
      this.malformed = true;
      this.keep(raw, terminated);
      return;
    }
    if (!isObject(value) || typeof value["type"] !== "string") {
      this.malformed = true;
      // Stream-form gate: a line that opens like JSON but is not a transcript
      // object (cut off, broken, an array) is never kept and fails the stream
      // closed — its bytes may be tool input or output.
      if (/^[{[]/.test(text)) { this.unsupported("unparseable_json_line"); return; }
      // Plain text mixed with JSON is unsupported; plain text alone is refused at end() (S1-01).
      if (this.jsonSeen) { this.unsupported("mixed_plain_and_json"); return; }
      this.sawPlain = true;
      this.keep(raw, terminated);
      return;
    }
    // The supported form writes `type` as the first key. A different key order
    // or conflicting duplicate `type` keys make the line's kind ambiguous.
    const expected = value["type"] === "result" ? "result" : "other";
    if (StreamTranscriptCollector.kindOf(raw) !== expected) { this.unsupported("type_not_first_key"); return; }
    if (this.sawPlain) { this.unsupported("mixed_plain_and_json"); return; }
    if (!this.jsonSeen) {
      // The supported form opens with the CLI's init line; without it the
      // ledger cannot be confirmed (output handling is unaffected).
      if (!(value["type"] === "system" && value["subtype"] === "init")) this.noInit = true;
    }
    // A line that does not re-serialize to itself (duplicate keys, unusual
    // escapes or spacing) is never ledger evidence; output is unaffected.
    // X3-02: a line too deep to re-serialize is non-canonical, never a crash.
    let reserialized: string | null;
    try { reserialized = JSON.stringify(value); } catch { reserialized = null; }
    if (reserialized !== text) this.nonCanonical = true;
    // F8-EXT-02: ledger-only identity checks — one init line, and one session.
    if (value["type"] === "system" && value["subtype"] === "init") {
      if (this.sawInit && this.problem === null) this.problem = "repeated_init";
      this.sawInit = true;
    }
    if ("session_id" in value) {
      const sid = value["session_id"];
      if (typeof sid !== "string" || (this.sessionId !== null && sid !== this.sessionId)) {
        if (this.problem === null) this.problem = "session_mismatch";
      } else if (this.sessionId === null) this.sessionId = sid;
    }
    this.jsonSeen = true;
    if (value["type"] === "result") {
      if (this.results.length > 0) this.lineAfterResult = true;
      this.results.push(value);
      this.keep(raw, terminated);
      // S2-01: a tool block inside a result line is never ledger evidence.
      if (this.problem === null && toolTypeCount(text) > 0) this.problem = "unrecognized_tool_block";
      // F8-EXT-02: the result flags must have their documented types.
      if (this.problem === null && !resultFieldsWellTyped(value)) this.problem = "malformed_result_flag";
      // X2-02: tool-call data under a key the ledger does not read.
      if (this.problem === null && toolishKeyOutsideKnownPlaces(value)) this.problem = "unsupported_message_container";
      // Y1-02: the result line's key set is closed.
      if (this.problem === null && !onlyKeys(value, RESULT_LINE_KEYS)) this.problem = "unsupported_message_container";
      if (this.problem === null && "uuid" in value && typeof value["uuid"] !== "string") this.problem = "unsupported_message_container";
      // Y2-02: every allowed result key's value has its documented shape.
      if (this.problem === null && !allowedValuesWellShaped(value)) this.problem = "unsupported_message_container";
      // X3-03: the denial list may only repeat tool_use blocks already read.
      if (this.problem === null && "permission_denials" in value && !this.denialsRepeatReadCalls(value["permission_denials"])) {
        this.problem = "unrecognized_tool_block";
      }
      // Correction A (ZA-02): a spawning call the transcript lists as denied
      // (already matched on id, tool and input above) never establishes a
      // sub-agent context: if any line named it as its parent, the transcript
      // contradicts itself. A denied leaf, a denied Task with no children, and
      // an unrelated sibling are unaffected.
      if (this.problem === null && Array.isArray(value["permission_denials"]) &&
          value["permission_denials"].some((d) => isObject(d) && typeof d["tool_use_id"] === "string" && this.namedContexts.has(d["tool_use_id"]))) {
        this.problem = "denial_conflict";
      }
      // Z1-02 (denial_ok_result): a call the transcript lists as denied is never
      // shown as returned. This only withholds the ledger; it does not fail the call.
      if (this.problem === null && Array.isArray(value["permission_denials"]) &&
          value["permission_denials"].some((d) => isObject(d) && typeof d["tool_use_id"] === "string" && this.calls[this.byId.get(d["tool_use_id"])!]?.result === "ok")) {
        this.problem = "denial_conflict";
      }
      return;
    }
    if (this.results.length > 0) this.lineAfterResult = true;
    if (this.problem !== null) return;
    // Claude Code 2.1.201 status lines (rate limit, thinking-token estimate, post-turn summary): metadata
    // only. They carry no tool block and change no call, permission or end state, so a well-formed one is
    // skipped; a malformed one, or one with tool-shaped content, is never ledger evidence.
    const auxiliary = auxiliaryStatusLine(value);
    if (auxiliary !== "none") {
      if (auxiliary === "malformed") this.problem = "unsupported_message_container";
      else if (toolTypeCount(text) > 0) this.problem = "unrecognized_tool_block";
      return;
    }
    // S1-02: only the CLI's known line types carry tool blocks, and only under
    // `message.content`. Anything else is never ledger evidence.
    const lineType = value["type"];
    if (lineType !== "system" && lineType !== "assistant" && lineType !== "user") {
      this.problem = /tool/i.test(String(lineType)) ? "unrecognized_tool_block" : "unrecognized_line_type"; return;
    }
    // F8-EXT-02: an assistant or user line must carry a message object whose
    // content is an array of typed blocks; any other container is never read
    // as "no tool calls".
    if (lineType === "assistant" || lineType === "user") {
      const container = value["message"];
      const content = isObject(container) ? container["content"] : undefined;
      if (!Array.isArray(content) || !content.every((b) => isObject(b) && typeof b["type"] === "string" && CONTENT_BLOCK_TYPES.has(b["type"])) ||
          Object.keys(container as Record<string, unknown>).some((k) => /tool/i.test(k))) {
        this.problem = "unsupported_message_container"; return;
      }
    }
    // S4-02: a message role that disagrees with the line type is ambiguous.
    const message = value["message"];
    if (isObject(message) && message["role"] !== undefined && message["role"] !== lineType && lineType !== "system") {
      this.problem = "unrecognized_tool_block"; return;
    }
    let uses = 0;
    let results = 0;
    // Z1-02 / correction B: the line's sub-agent context. Explicit null is the
    // main agent; a string is a sub-agent context (validated below); a missing
    // field makes the ledger unavailable at end (it is never taken as root, and
    // two missing fields never match as "the same" context); any other type is
    // refused below.
    const rawParent = value["parent_tool_use_id"];
    const lineContext: string | null = typeof rawParent === "string" ? rawParent : null;
    if ((lineType === "assistant" || lineType === "user") && !("parent_tool_use_id" in value)) this.sawAbsentParent = true;
    /** Y3-02: tool_use ids registered on this line (a line is never its own parent). */
    const lineToolUseIds = new Set<string>();
    for (const block of contentBlocks(value)) {
      if (!isObject(block)) continue;
      const type = block["type"];
      if (type === "tool_use") {
        uses++;
        // S3-01: the CLI writes tool_use only on assistant lines.
        if (lineType !== "assistant") { this.problem = "unrecognized_tool_block"; return; }
        const id = block["id"];
        const name = block["name"];
        // Y2-01: ids are kept for the whole call, so their length is bounded.
        if (typeof id !== "string" || id.length === 0 || id.length > MESSAGE_ID_MAX_LENGTH || typeof name !== "string" || !TOOL_NAME.test(name)) {
          this.problem = "malformed_tool_use"; return;
        }
        if (this.byId.has(id)) { this.problem = "duplicate_tool_use_id"; return; }
        if (this.calls.length >= TOOL_ACTIVITY_MAX_CALLS) { this.problem = "too_many_calls"; return; }
        let inputDigest: string;
        try { inputDigest = digest(block["input"] ?? null); } catch { this.problem = "malformed_tool_use"; return; }
        this.byId.set(id, this.calls.length);
        lineToolUseIds.add(id);
        this.calls.push({ tool: name, input_sha256: inputDigest, result: "no_result", context: lineContext });
      } else if (type === "tool_result") {
        results++;
        // S3-01: the CLI writes tool_result only on user lines.
        if (lineType !== "user") { this.problem = "unrecognized_tool_block"; return; }
        const ref = block["tool_use_id"];
        const at = typeof ref === "string" ? this.byId.get(ref) : undefined;
        if (at === undefined) { this.problem = "orphan_tool_result"; return; }
        const isError = block["is_error"];
        if (isError !== undefined && typeof isError !== "boolean") { this.problem = "malformed_tool_use"; return; }
        if (this.calls[at]!.result !== "no_result") { this.problem = "duplicate_tool_result"; return; }
        // Z1-02: a result belongs to the context its call was made in. A Task's
        // own result is reported in the context that issued the Task, never
        // inside its own (or a descendant's) sub-agent context.
        if (this.calls[at]!.context !== lineContext) { this.problem = "context_conflict"; return; }
        this.calls[at]!.result = isError === true ? "error" : "ok";
      } else if (typeof type === "string" && /tool/i.test(type)) {
        // A tool-like block this ledger does not understand (e.g. a server or
        // MCP tool block): never record it as zero calls (L3-05).
        this.problem = "unrecognized_tool_block"; return;
      }
    }
    // S1-02: a tool block anywhere else on the line (a top-level `content`, a
    // nested message) would be missed above; on a canonical line every such
    // block appears as an unescaped `"type":"tool_use"` / `"type":"tool_result"`.
    // S2-01: any tool-like block type (tool_use, tool_result, server_tool_use,
    // mcp_tool_use, …) anywhere on the line must be one of the blocks read above.
    if (toolTypeCount(text) !== uses + results) {
      this.problem = "unrecognized_tool_block"; return;
    }
    // X2-02: a key that names tool calls anywhere the ledger does not read is
    // never "no calls". Known places are exempt, and tool input/output data
    // is not descended into. Checked last so the earlier, more specific
    // reasons keep their codes.
    // X3-04: line and message key sets are closed; `parent_tool_use_id` is a
    // string or null; a system line carries no message or content.
    if (lineType === "system" && ("message" in value || "content" in value)) { this.problem = "unsupported_message_container"; return; }
    // Y1-02: system lines have closed key sets per known subtype; an unknown
    // subtype is never read as "no calls". The init tool list is strings.
    if (lineType === "system") {
      const sub = value["subtype"];
      const extra = typeof sub === "string" && Object.hasOwn(SYSTEM_SUBTYPE_KEYS, sub) ? SYSTEM_SUBTYPE_KEYS[sub] : undefined;
      if (extra === undefined || !Object.keys(value).every((k) => SYSTEM_BASE_KEYS.has(k) || extra.has(k))) { this.problem = "unsupported_message_container"; return; }
      if (sub === "init" && "tools" in value && !(Array.isArray(value["tools"]) && value["tools"].every((t) => typeof t === "string"))) {
        this.problem = "unsupported_message_container"; return;
      }
    }
    // Y2-02: every allowed key's value has its documented shape.
    if (!allowedValuesWellShaped(value)) { this.problem = "unsupported_message_container"; return; }
    // Y1-02: allowed scalar keys carry their documented types.
    const typed: Array<[string, "string" | "boolean"]> = [["uuid", "string"], ["error", "string"], ["isSynthetic", "boolean"], ["isReplay", "boolean"]];
    if (typed.some(([k, t]) => k in value && typeof value[k] !== t)) { this.problem = "unsupported_message_container"; return; }
    if (isObject(value["message"]) && "container" in (value["message"] as Record<string, unknown>)) {
      const c = (value["message"] as Record<string, unknown>)["container"];
      if (c !== null && !(isObject(c) && onlyKeys(c, CONTAINER_KEYS) && Object.values(c).every((x) => typeof x === "string"))) {
        this.problem = "unsupported_message_container"; return;
      }
    }
    if ((lineType === "assistant" || lineType === "user") && !onlyKeys(value, lineType === "assistant" ? ASSISTANT_LINE_KEYS : USER_LINE_KEYS)) {
      this.problem = "unsupported_message_container"; return;
    }
    // Y2-03: a parent call must be one this ledger read.
    if ("parent_tool_use_id" in value && value["parent_tool_use_id"] !== null &&
        (typeof value["parent_tool_use_id"] !== "string" || !this.byId.has(value["parent_tool_use_id"]) || lineToolUseIds.has(value["parent_tool_use_id"]))) {
      this.problem = "unsupported_message_container"; return;
    }
    // Z1-02: only a sub-agent tool (Agent, or the older Task) opens a sub-agent context.
    if (lineContext !== null && !SUBAGENT_TOOLS.has(this.calls[this.byId.get(lineContext)!]!.tool)) {
      this.problem = "context_conflict"; return;
    }
    // Correction A: remember which validated sub-agent contexts lines named (≤ the call cap).
    if (lineContext !== null) this.namedContexts.add(lineContext);
    if (lineType === "assistant" || lineType === "user") {
      const msg = value["message"];
      if (isObject(msg) && !onlyKeys(msg, lineType === "assistant" ? ASSISTANT_MESSAGE_KEYS : USER_MESSAGE_KEYS)) {
        this.problem = "unsupported_message_container"; return;
      }
    }
    if (toolishKeyOutsideKnownPlaces(value)) { this.problem = "unsupported_message_container"; return; }
    // X3-04: a message that stopped for tool use must carry a tool_use block
    // (on this line, or on another line of the same message id; checked at end).
    // Y1-01: the bookkeeping is bounded — ids are short and an id leaves the
    // pending set as soon as its tool_use is seen; past either bound the
    // ledger is unavailable and nothing more is kept.
    if (lineType === "assistant" && isObject(message)) {
      const mid = typeof message["id"] === "string" ? message["id"] : null;
      if (mid !== null && mid.length > MESSAGE_ID_MAX_LENGTH) { this.problem = "unrecognized_tool_block"; return; }
      // Z1-02: a message id belongs to one context; a tool block in one
      // context never satisfies a tool-use stop in another.
      const otherContext = (m: Map<string, string | null>) => mid !== null && m.has(mid) && m.get(mid) !== lineContext;
      if (otherContext(this.toolUseIds) || otherContext(this.toolStopIds)) { this.problem = "context_conflict"; return; }
      if (mid !== null && uses > 0) {
        if (!this.toolUseIds.has(mid) && this.toolUseIds.size >= TOOL_ACTIVITY_MAX_CALLS) { this.problem = "too_many_calls"; return; }
        this.toolUseIds.set(mid, lineContext);
        this.toolStopIds.delete(mid);
      }
      if (message["stop_reason"] === "tool_use") {
        if (mid === null) { if (uses === 0) { this.problem = "unrecognized_tool_block"; return; } }
        else if (!this.toolUseIds.has(mid)) {
          if (!this.toolStopIds.has(mid) && this.toolStopIds.size >= TOOL_ACTIVITY_MAX_CALLS) { this.problem = "too_many_calls"; return; }
          this.toolStopIds.set(mid, lineContext);
        }
      }
    }
  }
}

/**
 * Unescaped `"type":"…tool…"` keys on a canonical line. A JSON string value
 * containing that text is escaped (`\"type\"`), so it never matches.
 */
function toolTypeCount(text: string): number {
  // S3-02: case-insensitive and any characters around "tool", matching the
  // content-block check (`/tool/i`).
  // S4-01: escaped characters inside the value are stepped over too.
  return (text.match(/"type":"(?:[^"\\]|\\.)*tool(?:[^"\\]|\\.)*"/gi) ?? []).length;
}

/** Parse a whole transcript (tests and offline use) with the same reducer. */
export function parseClaudeStreamTranscript(stdout: string, maxBytes = Number.MAX_SAFE_INTEGER): ParsedStreamTranscript {
  const c = new StreamTranscriptCollector(maxBytes);
  c.push(stdout);
  return c.end();
}

/**
 * F8 (L2-09): the ledger reason for a failed worker call. Only the runner's
 * own timeout ("claude CLI timed out after <n>ms") is a timeout; CLI stderr
 * that merely mentions a timeout is not.
 */
export function unavailableReasonForFailure(message: string): "timeout" | "invocation_failed" {
  return /^claude CLI timed out after \d+ms$/.test(message) ? "timeout" : "invocation_failed";
}


/**
 * F8-EXT-02: a result envelope's flags have their documented types —
 * `is_error` boolean, `result`/`subtype` strings — or are absent.
 */
export function resultFieldsWellTyped(v: Record<string, unknown>): boolean {
  const ok = (k: string, t: "boolean" | "string") => !(k in v) || typeof v[k] === t;
  return ok("is_error", "boolean") && ok("result", "string") && ok("subtype", "string");
}

// X1-06: the stored record's key sets are closed; anything else is malformed.
const RECORD_KEYS = new Set(["contract", "source", "observed_by", "invocations"]);
const INVOCATION_KEYS = new Set(["status", "reason", "invocation_call_id", "envelope", "call_count", "calls"]);
const ENVELOPE_KEYS = new Set(["allowed_tools", "disallowed_tools"]);
const CALL_KEYS = new Set(["ordinal", "tool", "input_sha256", "result"]);
/**
 * The three status lines the 2.1.201 CLI interleaves (seen in a real run). Closed key sets, scalar values only.
 * "none": not one of them (the normal path decides); "ok": well formed; "malformed": one of them, but not exactly so.
 */
function auxiliaryStatusLine(line: Record<string, unknown>): "none" | "ok" | "malformed" {
  const keysAre = (allowed: readonly string[]): boolean => Object.keys(line).length === allowed.length && allowed.every((k) => Object.hasOwn(line, k));
  const type = line["type"];
  const sub = line["subtype"];
  if (type === "rate_limit_event") {
    const info = line["rate_limit_info"];
    const infoOk = isObject(info) && Object.entries(info).every(([k, v]) => {
      switch (k) {
        case "status": case "rateLimitType": return typeof v === "string";
        case "resetsAt": case "utilization": case "surpassedThreshold": return typeof v === "number" && Number.isFinite(v);
        case "isUsingOverage": return typeof v === "boolean";
        default: return false;
      }
    });
    return keysAre(["type", "rate_limit_info", "uuid", "session_id"]) && infoOk && typeof line["uuid"] === "string" && typeof line["session_id"] === "string" ? "ok" : "malformed";
  }
  if (type !== "system") return "none";
  if (sub === "thinking_tokens") {
    const count = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v) && v >= 0;
    return keysAre(["type", "subtype", "estimated_tokens", "estimated_tokens_delta", "uuid", "session_id"]) &&
      count(line["estimated_tokens"]) && count(line["estimated_tokens_delta"]) && typeof line["uuid"] === "string" && typeof line["session_id"] === "string" ? "ok" : "malformed";
  }
  if (sub === "post_turn_summary") {
    const keys = ["type", "subtype", "summarizes_uuid", "status_category", "status_detail", "needs_action", "uuid", "session_id"];
    return keysAre(keys) && keys.every((k) => typeof line[k] === "string") ? "ok" : "malformed";
  }
  return "none";
}
const isDirectCaller = (v: unknown): boolean => isObject(v) && Object.keys(v).length === 1 && v["type"] === "direct";
function onlyKeys(o: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(o).every((k) => allowed.has(k));
}
/**
 * X2-02: does a transcript line name tool calls under a key the ledger does
 * not read? Exempt: the init line's `tools` list, a line's `parent_tool_use_id`,
 * the result line's `permission_denials`, an all-zero `server_tool_use` counter,
 * a user line's `tool_use_result` (tool output data), a tool_result block's
 * `tool_use_id`. Not descended: tool_use `input`, tool_result `content`,
 * `tool_use_result`, the init `tools` list (all data, not structure).
 */
const TOOLISH_KEY = /tool|^calls?$|function/i;
function zeroCounters(v: unknown): boolean {
  return isObject(v) && Object.values(v).every((n) => n === 0);
}
function toolishKeyOutsideKnownPlaces(line: Record<string, unknown>): boolean {
  const isInit = line["type"] === "system" && line["subtype"] === "init";
  const walk = (v: unknown, depth: number, ctx: "line" | "message" | "block" | "other", blockType?: string): boolean => {
    if (depth > 64) return true;
    if (Array.isArray(v)) return v.some((x) => walk(x, depth + 1, ctx === "message" ? "block" : "other"));
    if (!isObject(v)) return false;
    const bt = ctx === "block" && typeof v["type"] === "string" ? v["type"] : blockType;
    // X3-04: an object naming a tool with its input, anywhere outside a
    // tool_use block, is call-shaped data this ledger does not read.
    if (!(ctx === "block" && bt === "tool_use") && "name" in v && ("input" in v || "arguments" in v)) return true;
    // Each content block type has a closed key set; any other key may carry
    // a call this ledger does not read.
    if (ctx === "block") {
      const base = typeof bt === "string" && Object.hasOwn(BLOCK_KEYS, bt) ? BLOCK_KEYS[bt] : undefined;
      // A real Claude Code 2.1.x tool_use block carries `caller: { type: "direct" }` (a plain call by the
      // model itself). Only that exact value is read as a known key; any other caller stays unsupported.
      const allowed = base !== undefined && bt === "tool_use" && isDirectCaller(v["caller"]) ? new Set([...base, "caller"]) : base;
      if (allowed === undefined || !onlyKeys(v, allowed)) return true;
    }
    for (const [k, child] of Object.entries(v)) {
      // Zero server-tool counters in a usage object say no server tool ran;
      // any non-zero count is a call this ledger does not record.
      if (k === "server_tool_use" && ctx === "other" && zeroCounters(child)) continue;
      if (ctx === "line") {
        if (k === "parent_tool_use_id") continue;
        // Display names for tool_use ids already read from the message (checked for shape in LINE_VALUE_SHAPE).
        if (k === "tool_use_meta" && line["type"] === "assistant") continue;
        // The result line's denial list repeats tool_use blocks already read.
        if (k === "permission_denials" && line["type"] === "result") continue;
        // Tool output data, only alongside the tool_result block it belongs to.
        if (k === "tool_use_result" && line["type"] === "user" && contentBlocks(line).some((b) => isObject(b) && b["type"] === "tool_result")) continue;
        if (k === "tools" && isInit) continue;
      }
      if (ctx === "block" && bt === "tool_result" && (k === "tool_use_id" || k === "content")) continue;
      if (ctx === "block" && bt === "tool_use" && k === "input") continue;
      if (TOOLISH_KEY.test(k)) return true;
      const next = ctx === "line" && k === "message" ? "message" : ctx === "message" && k === "content" ? "message" : "other";
      if (next === "message" && ctx === "message") { if (walk(child, depth + 1, "message")) return true; continue; }
      if (walk(child, depth + 1, next)) return true;
    }
    return false;
  };
  return walk(line, 0, "line");
}

/** Z1-02: the tools that open a sub-agent context (current Agent and historical Task names). */
const SUBAGENT_TOOLS: ReadonlySet<string> = new Set(["Agent", "Task"]);
/** Y1-01: a message id longer than this is never kept. */
const MESSAGE_ID_MAX_LENGTH = 256;
/** Y1-02: the keys the CLI writes on result and system lines. */
const RESULT_LINE_KEYS = new Set(["type", "subtype", "is_error", "duration_ms", "duration_api_ms", "num_turns", "result", "session_id",
  "total_cost_usd", "usage", "modelUsage", "permission_denials", "uuid", "errors", "api_error_status",
  // Claude Code 2.1.201 result line, seen in a real run: timings and end reasons, plain scalars.
  "ttft_ms", "ttft_stream_ms", "time_to_request_ms", "stop_reason", "terminal_reason", "fast_mode_state"]);
const SYSTEM_BASE_KEYS = new Set(["type", "subtype", "session_id", "uuid"]);
const SYSTEM_SUBTYPE_KEYS: Record<string, ReadonlySet<string>> = {
  init: new Set(["cwd", "tools", "mcp_servers", "model", "permissionMode", "slash_commands", "apiKeySource", "claude_code_version",
    "output_style", "agents", "skills", "plugins", "betas",
    // Claude Code 2.1.201 init line, seen in a real run: plain flags/strings, no tool or call data.
    "analytics_disabled", "product_feedback_disabled", "fast_mode_state", "memory_paths"]),
  compact_boundary: new Set(["compact_metadata"]),
};
const CONTAINER_KEYS = new Set(["id", "expires_at"]);
const DENIAL_KEYS = new Set(["tool_name", "tool_use_id", "tool_input"]);

// Y2-02: value shapes for every key the closed key sets allow.
const isPrim = (v: unknown) => v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean";
const isStr = (v: unknown) => typeof v === "string";
const isNum = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const strOrNull = (v: unknown) => v === null || typeof v === "string";
/** Y3-01: a non-negative finite counter. */
const isCount = (v: unknown) => isNum(v) && (v as number) >= 0;
/** Y3-01: an object with exactly these keys, each value of its own shape. */
const closed = (shape: Record<string, (v: unknown) => boolean>) => (v: unknown) =>
  isObject(v) && Object.entries(v).every(([k, x]) => Object.hasOwn(shape, k) && shape[k]!(x));
const zero = (v: unknown) => v === 0;
const arrOf = (p: (v: unknown) => boolean) => (v: unknown) => Array.isArray(v) && v.every(p);
/**
 * Token usage (Y3-01: closed): the API's counters, the cache-creation split,
 * an all-zero server-tool counter (a non-zero one is a call this ledger does
 * not record) and the service tier.
 */
const usageShape = closed({
  input_tokens: isCount, output_tokens: isCount, cache_creation_input_tokens: (v) => v === null || isCount(v), cache_read_input_tokens: (v) => v === null || isCount(v),
  cache_creation: (v) => v === null || closed({ ephemeral_5m_input_tokens: isCount, ephemeral_1h_input_tokens: isCount })(v),
  server_tool_use: (v) => v === null || closed({ web_search_requests: zero, web_fetch_requests: zero })(v),
  service_tier: strOrNull,
  // Claude Code 2.1.201 (seen in a real run): where the request ran, its speed class, and the per-request counters.
  inference_geo: strOrNull, speed: strOrNull,
  iterations: (v) => v === null || arrOf(closed({
    input_tokens: isCount, output_tokens: isCount, cache_creation_input_tokens: (x) => x === null || isCount(x), cache_read_input_tokens: (x) => x === null || isCount(x),
    cache_creation: (x) => x === null || closed({ ephemeral_5m_input_tokens: isCount, ephemeral_1h_input_tokens: isCount })(x), type: isStr,
  }))(v),
});
/** Y3-01: per-model usage as the CLI writes it; a non-zero web-search count is a call this ledger does not record. */
const modelUsageEntry = closed({
  inputTokens: isCount, outputTokens: isCount, cacheReadInputTokens: isCount, cacheCreationInputTokens: isCount,
  webSearchRequests: zero, costUSD: isCount, contextWindow: isCount, maxOutputTokens: isCount,
});
const CITATION_KEYS: Record<string, (v: unknown) => boolean> = Object.fromEntries(["type", "cited_text", "document_index", "document_title", "start_char_index",
  "end_char_index", "start_page_number", "end_page_number", "start_block_index", "end_block_index", "url", "title", "encrypted_index",
  "search_result_index", "source", "file_id"].map((k) => [k, isPrim]));
const LINE_VALUE_SHAPE: Record<string, (v: unknown) => boolean> = {
  type: isStr, subtype: isStr, session_id: isStr, uuid: isStr,
  // system / init
  cwd: isStr, tools: arrOf(isStr), mcp_servers: arrOf(closed({ name: isStr, status: isStr })), model: isStr, permissionMode: isStr, slash_commands: arrOf(isStr),
  apiKeySource: isStr, claude_code_version: isStr, output_style: isStr, agents: arrOf(isStr), skills: arrOf(isStr), plugins: arrOf(closed({ name: isStr, path: isStr })),
  analytics_disabled: (v) => typeof v === "boolean", product_feedback_disabled: (v) => typeof v === "boolean", fast_mode_state: isStr,
  memory_paths: (v) => isObject(v) && Object.values(v).every(isStr),
  betas: arrOf(isStr), compact_metadata: closed({ trigger: isStr, pre_tokens: isCount }),
  // assistant / user (message and content blocks are checked separately)
  error: isStr, isSynthetic: (v) => typeof v === "boolean", isReplay: (v) => typeof v === "boolean",
  // result
  is_error: (v) => typeof v === "boolean", duration_ms: isCount, duration_api_ms: isCount, num_turns: isCount, result: isStr,
  total_cost_usd: isCount, usage: usageShape, modelUsage: (v) => isObject(v) && Object.values(v).every(modelUsageEntry),
  ttft_ms: isCount, ttft_stream_ms: isCount, time_to_request_ms: isCount, stop_reason: strOrNull, terminal_reason: isStr,
  request_id: isStr, timestamp: isStr,
  tool_use_meta: arrOf(closed({ id: isStr, display_name: isStr, server_display_name: isStr })),
  errors: arrOf(isStr), api_error_status: (v) => v === null || isNum(v) || isStr(v),
};
const MESSAGE_VALUE_SHAPE: Record<string, (v: unknown) => boolean> = {
  id: isStr, type: isStr, role: isStr, model: isStr, stop_reason: strOrNull, stop_sequence: strOrNull, usage: usageShape,
  // Context-management edits describe cleared tool uses this ledger does not read.
  // Always null in a supported transcript; anything else is data this ledger does not read.
  stop_details: (v) => v === null, diagnostics: (v) => v === null,
  context_management: (v) => v === null || (isObject(v) && onlyKeys(v, new Set(["applied_edits"])) && Array.isArray(v["applied_edits"]) && v["applied_edits"].length === 0),
};
const BLOCK_VALUE_SHAPE: Record<string, Record<string, (v: unknown) => boolean>> = {
  text: { text: isStr, citations: (v) => v === null || arrOf(closed(CITATION_KEYS))(v) },
  thinking: { thinking: isStr, signature: isStr },
  redacted_thinking: { data: isStr },
  image: { source: closed({ type: isStr, media_type: isStr, data: isStr, url: isStr, file_id: isStr }) },
  tool_use: { id: isStr, name: isStr },
  tool_result: { tool_use_id: isStr, is_error: (v) => typeof v === "boolean" },
};
/**
 * Y2-02: the values of the keys the closed sets allow. Only the places the
 * ledger reads as data — tool_use `input`, tool_result `content`, a user line's
 * `tool_use_result`, the result line's `permission_denials` (cross-checked
 * against read calls) and `message.container`/`parent_tool_use_id` (checked
 * elsewhere) — are not shape-checked here.
 */
function allowedValuesWellShaped(line: Record<string, unknown>): boolean {
  for (const [k, v] of Object.entries(line)) {
    if (k === "message" || k === "tool_use_result" || k === "permission_denials" || k === "parent_tool_use_id") continue;
    const shape = Object.hasOwn(LINE_VALUE_SHAPE, k) ? LINE_VALUE_SHAPE[k] : undefined;
    if (shape !== undefined && !shape(v)) return false;
  }
  const msg = line["message"];
  if (!isObject(msg)) return true;
  for (const [k, v] of Object.entries(msg)) {
    if (k === "content" || k === "container") continue;
    const shape = Object.hasOwn(MESSAGE_VALUE_SHAPE, k) ? MESSAGE_VALUE_SHAPE[k] : undefined;
    if (shape !== undefined && !shape(v)) return false;
  }
  const content = msg["content"];
  if (!Array.isArray(content)) return true;
  for (const b of content) {
    if (!isObject(b) || typeof b["type"] !== "string") continue;
    const shapes = Object.hasOwn(BLOCK_VALUE_SHAPE, b["type"]) ? BLOCK_VALUE_SHAPE[b["type"]] : undefined;
    if (shapes === undefined) continue;
    for (const [k, v] of Object.entries(b)) {
      if (k === "cache_control") { if (!closed({ type: isStr, ttl: isStr })(v)) return false; continue; }
      const shape = Object.hasOwn(shapes, k) ? shapes[k] : undefined;
      if (shape !== undefined && !shape(v)) return false;
    }
  }
  return true;
}

/** X3-04: the keys the CLI writes on assistant and user lines and their messages. */
// 2.1.201 adds `request_id` and `tool_use_meta` (display names of the tool_use ids already in the message) on assistant lines.
const ASSISTANT_LINE_KEYS = new Set(["type", "message", "session_id", "uuid", "parent_tool_use_id", "error", "request_id", "tool_use_meta"]);
const USER_LINE_KEYS = new Set(["type", "message", "session_id", "uuid", "parent_tool_use_id", "tool_use_result", "isSynthetic", "isReplay", "timestamp"]);
const ASSISTANT_MESSAGE_KEYS = new Set(["id", "type", "role", "model", "content", "stop_reason", "stop_sequence", "usage", "container", "context_management", "stop_details", "diagnostics"]);
const USER_MESSAGE_KEYS = new Set(["role", "content"]);

/** X2-02: the keys each content block type carries. */
const BLOCK_KEYS: Record<string, ReadonlySet<string>> = {
  text: new Set(["type", "text", "citations", "cache_control"]),
  thinking: new Set(["type", "thinking", "signature", "cache_control"]),
  redacted_thinking: new Set(["type", "data", "cache_control"]),
  tool_use: new Set(["type", "id", "name", "input", "cache_control"]),
  tool_result: new Set(["type", "tool_use_id", "content", "is_error", "cache_control"]),
  image: new Set(["type", "source", "cache_control"]),
};

/** X1-05: the content block types the CLI's assistant/user messages carry. */
const CONTENT_BLOCK_TYPES = new Set(["text", "thinking", "redacted_thinking", "tool_use", "tool_result", "image"]);

/** Structural check for an observation carried on a thrown error. */
export function isToolActivityObservation(v: unknown): v is ToolActivityObservation {
  if (!isObject(v)) return false;
  if (v["status"] === "unavailable") return typeof v["reason"] === "string";
  return v["status"] === "recorded" && Array.isArray(v["calls"]) && v["call_count"] === v["calls"].length;
}

/** The signed record written on NODE_COMPLETED / NODE_FAILED. */
export function toolActivityRecord(invocations: readonly ToolActivityInvocation[]): ToolActivityRecord {
  return {
    contract: TOOL_ACTIVITY_CONTRACT,
    source: TOOL_ACTIVITY_SOURCE,
    observed_by: TOOL_ACTIVITY_OBSERVED_BY,
    invocations: invocations.map((i) => ({ ...i, envelope: { allowed_tools: [...i.envelope.allowed_tools], disallowed_tools: [...i.envelope.disallowed_tools] } })),
  };
}

// ── Read side ────────────────────────────────────────────────────────────────

export interface ToolCallView {
  readonly tool: string;
  readonly result: ToolCallResult;
  /**
   * Where the call sits against the recorded envelope (L1-06): `denied` — in
   * the deny-list Aegis passed; `not_listed` — in neither list (the CLI may
   * still allow some tools without them being listed); `allowed` otherwise.
   */
  readonly envelope: "allowed" | "denied" | "not_listed";
  /** `envelope !== "allowed"`. */
  readonly outsideEnvelope: boolean;
}

export type ToolActivityView =
  | { readonly state: "not_recorded" }
  | {
      readonly state: "unavailable" | "recorded";
      /** Codes for every unavailable invocation (or "malformed_record"). */
      readonly reasons: readonly string[];
      readonly totalInvocations: number;
      readonly recordedInvocations: number;
      readonly callCount: number;
      readonly outsideEnvelopeCount: number;
      readonly deniedCount: number;
      readonly notListedCount: number;
      readonly calls: readonly ToolCallView[];
    };

const RESULTS: ReadonlySet<string> = new Set(["ok", "error", "no_result"]);
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/**
 * Project a NODE_COMPLETED / NODE_FAILED event's `tool_activity`. Pure. An
 * absent field is `not_recorded`; a malformed one, or any unavailable
 * invocation, makes the whole node `unavailable` (recorded calls of the other
 * invocations are still listed). Never reports zero calls for a transcript it
 * could not read.
 */
export function projectToolActivity(event: Record<string, unknown> | null | undefined): ToolActivityView {
  const raw = event ? event["tool_activity"] : undefined;
  if (raw === undefined) return { state: "not_recorded" };
  const malformed: ToolActivityView = {
    state: "unavailable", reasons: ["malformed_record"], totalInvocations: 0, recordedInvocations: 0,
    callCount: 0, outsideEnvelopeCount: 0, deniedCount: 0, notListedCount: 0, calls: [],
  };
  if (!isObject(raw) || raw["contract"] !== TOOL_ACTIVITY_CONTRACT || raw["source"] !== TOOL_ACTIVITY_SOURCE ||
      raw["observed_by"] !== TOOL_ACTIVITY_OBSERVED_BY || !Array.isArray(raw["invocations"]) || raw["invocations"].length === 0 ||
      !onlyKeys(raw, RECORD_KEYS)) {
    return malformed;
  }
  const reasons: string[] = [];
  const calls: ToolCallView[] = [];
  let recorded = 0;
  for (const inv of raw["invocations"] as unknown[]) {
    if (!isObject(inv) || typeof inv["invocation_call_id"] !== "string" || !onlyKeys(inv, INVOCATION_KEYS)) return malformed;
    const env = inv["envelope"];
    if (!isObject(env) || !isStringArray(env["allowed_tools"]) || !isStringArray(env["disallowed_tools"]) || !onlyKeys(env, ENVELOPE_KEYS)) return malformed;
    if (inv["status"] === "unavailable") {
      if (typeof inv["reason"] !== "string" || inv["reason"].length === 0) return malformed;
      reasons.push(inv["reason"]);
      continue;
    }
    if (inv["status"] !== "recorded" || !Array.isArray(inv["calls"]) || inv["call_count"] !== inv["calls"].length) return malformed;
    const allowed = new Set(env["allowed_tools"]);
    const denied = new Set(env["disallowed_tools"]);
    let ordinal = 0;
    for (const c of inv["calls"] as unknown[]) {
      ordinal++;
      // F8-EXT-01: the stored call contract — sequential ordinal, a sha256
      // input digest, an identifier tool name and a known result.
      if (!isObject(c) || !onlyKeys(c, CALL_KEYS) || c["ordinal"] !== ordinal || typeof c["input_sha256"] !== "string" || !/^[0-9a-f]{64}$/.test(c["input_sha256"]) ||
          typeof c["tool"] !== "string" || !TOOL_NAME.test(c["tool"]) || typeof c["result"] !== "string" || !RESULTS.has(c["result"])) {
        return malformed;
      }
      const tool = c["tool"];
      const place = denied.has(tool) ? "denied" : allowed.has(tool) ? "allowed" : "not_listed";
      calls.push({ tool, result: c["result"] as ToolCallResult, envelope: place, outsideEnvelope: place !== "allowed" });
    }
    recorded++;
  }
  const total = (raw["invocations"] as unknown[]).length;
  // F8-EXT-01 (event-local): ledger ids are unique; the event's own provenance
  // names only ledger ids, and every recorded invocation appears in it.
  const ids = (raw["invocations"] as Row[]).map((i) => i["invocation_call_id"] as string);
  if (new Set(ids).size !== ids.length) return { ...malformed, reasons: ["duplicate_invocation"] };
  const provRaw = event ? event["invocation_provenance"] : undefined;
  if (provRaw !== undefined) {
    const prov = Array.isArray(provRaw) ? provRaw : [provRaw];
    const provIds = new Set<string>();
    for (const p of prov) {
      if (!isObject(p) || typeof p["invocation_call_id"] !== "string" || !ids.includes(p["invocation_call_id"])) {
        return { ...malformed, reasons: ["provenance_conflict"] };
      }
      provIds.add(p["invocation_call_id"]);
    }
    for (const inv of raw["invocations"] as Row[]) {
      if (inv["status"] === "recorded" && !provIds.has(inv["invocation_call_id"] as string)) return { ...malformed, reasons: ["provenance_conflict"] };
    }
  }
  return {
    state: recorded === total ? "recorded" : "unavailable",
    reasons,
    totalInvocations: total,
    recordedInvocations: recorded,
    callCount: calls.length,
    outsideEnvelopeCount: calls.filter((c) => c.outsideEnvelope).length,
    deniedCount: calls.filter((c) => c.envelope === "denied").length,
    notListedCount: calls.filter((c) => c.envelope === "not_listed").length,
    calls,
  };
}

// ── F8-EXT-01: binding and completeness against the signed history ──────────

type Row = Record<string, unknown>;

function canonicalRow(r: Row): string | null {
  return canonicalOrNull(r);
}

/**
 * F8-EXT-01: a ledger is believable only when the same signed history proves
 * which worker calls it covers. For the terminal event `terminal` (node N,
 * execution X) and the events before it (`history`), the current attempt is
 * everything after N's previous terminal event in X. Exact replays of a row
 * collapse; two distinct rows never do.
 *
 * Required, or the view becomes unavailable with the failing reasons and no
 * calls:
 * - X and N are present on the terminal event;
 * - every task_executor admission in the attempt for (X, N) has a unique id,
 *   and no id admitted for N is admitted anywhere else in the history;
 * - the ledger's invocation ids are unique and equal that admitted set;
 * - a recorded invocation has exactly one settlement for (X, N), and a
 *   not_settled one has none; every settlement for an admitted id names (X, N);
 * - the terminal's invocation_call_id and provenance entries name only
 *   admitted ids, and never another execution or node; every recorded
 *   invocation appears in the provenance;
 * - every invocation carries the same envelope.
 *
 * It never infers a missing call and never rewrites history. A history
 * without a ledger stays not_recorded.
 */
export function reconcileToolActivity(view: ToolActivityView, terminal: Row, history: readonly Row[], index?: InvocationIndex): ToolActivityView {
  if (view.state === "not_recorded") return view;
  const reasons = new Set<string>();
  const X = terminal["execution_id"];
  const N = terminal["node_id"];
  const ledger = isObject(terminal["tool_activity"]) && Array.isArray((terminal["tool_activity"] as Row)["invocations"])
    ? ((terminal["tool_activity"] as Row)["invocations"] as unknown[]) : [];
  const fail = (): ToolActivityView => ({
    state: "unavailable", reasons: [...new Set([...view.reasons, ...reasons])].sort(),
    totalInvocations: ledger.length, recordedInvocations: 0, callCount: 0,
    outsideEnvelopeCount: 0, deniedCount: 0, notListedCount: 0, calls: [],
  });
  if (typeof X !== "string" || X.length === 0 || typeof N !== "string" || N.length === 0) {
    reasons.add("binding_not_established");
    return fail();
  }
  // Exact replays collapse; the attempt starts after N's previous terminal in X.
  const seen = new Set<string>();
  const rows: Row[] = [];
  for (const r of history) {
    if (!isObject(r)) continue;
    const k = canonicalRow(r);
    if (k !== null && seen.has(k)) continue;
    if (k !== null) seen.add(k);
    rows.push(r);
  }
  const TERMINAL = new Set(["NODE_COMPLETED", "NODE_FAILED", "NODE_TIMEOUT", "NODE_BLOCKED"]);
  let start = 0;
  rows.forEach((r, i) => {
    if (r["execution_id"] === X && r["node_id"] === N && TERMINAL.has(String(r["event"]))) start = i + 1;
  });
  const attempt = rows.slice(start);
  const isWorkerAdmission = (r: Row) => r["event"] === "INVOCATION_ADMITTED" && r["role"] === "task_executor";
  const admitted = new Map<string, number>();
  const admissionOf = new Map<string, Row>();
  for (const r of attempt) {
    if (!isWorkerAdmission(r) || r["execution_id"] !== X || r["node_id"] !== N) continue;
    const id = r["invocation_call_id"];
    if (typeof id !== "string" || id.length === 0) { reasons.add("admission_malformed"); continue; }
    admitted.set(id, (admitted.get(id) ?? 0) + 1);
    admissionOf.set(id, r);
  }
  for (const n of admitted.values()) if (n > 1) reasons.add("duplicate_admission");
  if (admitted.size === 0) reasons.add("no_admitted_invocation");
  // X1-01: one run and one role for the node's admitted calls.
  const runs = new Set([...admissionOf.values()].map((r) => r["run_id"]));
  if (runs.size > 1 || [...runs].some((v) => typeof v !== "string" || v.length === 0)) reasons.add("run_conflict");
  // X1-03: across the whole execution, each admitted id is admitted once and
  // settled at most once, never before its admission; and the execution's
  // single coverage anchor precedes the admissions.
  const firstAdmissionIdx = rows.findIndex((r) => isWorkerAdmission(r) && r["execution_id"] === X && admitted.has(r["invocation_call_id"] as string));
  const anchors = rows.map((r, i) => [r, i] as const).filter(([r]) => r["event"] === "INVOCATION_COVERAGE_ESTABLISHED" && r["execution_id"] === X);
  if (admitted.size > 0 && (anchors.length !== 1 || anchors[0]![1] > firstAdmissionIdx)) reasons.add("coverage_not_established");
  // X3-07: when the execution's anchor names its run, the admissions name it too.
  // Y1-03: every production anchor names its run; an anchor without one is never agreement.
  if (anchors.length === 1 && admitted.size > 0 &&
      (typeof anchors[0]![0]["run_id"] !== "string" || (anchors[0]![0]["run_id"] as string).length === 0 ||
       [...admissionOf.values()].some((r) => r["run_id"] !== anchors[0]![0]["run_id"]))) {
    reasons.add("run_conflict");
  }
  const execAdmissions = new Map<string, number>();
  const admissionIdx = new Map<string, number>();
  rows.forEach((r, i) => {
    const id = r["invocation_call_id"];
    if (typeof id !== "string" || !admitted.has(id)) return;
    if (r["event"] === "INVOCATION_ADMITTED") {
      execAdmissions.set(id, (execAdmissions.get(id) ?? 0) + 1);
      if (!admissionIdx.has(id)) admissionIdx.set(id, i);
    } else if (r["event"] === "INVOCATION_SETTLED" && (admissionIdx.get(id) ?? Infinity) > i) {
      reasons.add("settlement_mismatch");
    }
  });
  for (const n of execAdmissions.values()) if (n > 1) reasons.add("duplicate_admission");
  // X2-01: uniqueness across executions needs the log-wide index; a caller
  // that holds only one execution's events cannot establish it.
  if (index === undefined) {
    reasons.add("uniqueness_not_established");
  } else {
    for (const id of admitted.keys()) {
      const entries = index.get(id) ?? [];
      if (entries.some((e) => e.execution_id !== X || e.node_id !== N)) reasons.add("foreign_invocation");
      if (entries.filter((e) => e.event === "INVOCATION_ADMITTED").length > 1) reasons.add("duplicate_admission");
      // X3-08: an index that does not hold this attempt's own admission (a
      // wrong-log or stale index) cannot establish uniqueness.
      if (!entries.some((e) => e.event === "INVOCATION_ADMITTED" && e.execution_id === X && e.node_id === N)) reasons.add("uniqueness_not_established");
    }
  }
  // An id admitted for N must not be admitted or settled for another node or execution.
  for (const r of rows) {
    if (!isWorkerAdmission(r) && r["event"] !== "INVOCATION_SETTLED" && r["event"] !== "INVOCATION_ADMITTED") continue;
    const id = r["invocation_call_id"];
    if (typeof id === "string" && admitted.has(id) && (r["execution_id"] !== X || r["node_id"] !== N)) reasons.add("foreign_invocation");
  }
  // Ledger ids: unique and exactly the admitted set.
  const ledgerIds: string[] = [];
  const envelopes = new Set<string>();
  for (const inv of ledger) {
    if (!isObject(inv) || typeof inv["invocation_call_id"] !== "string") { reasons.add("malformed_record"); continue; }
    ledgerIds.push(inv["invocation_call_id"]);
    envelopes.add(canonicalOrNull(inv["envelope"]) ?? `\u0000deep:${envelopes.size}`);
  }
  if (new Set(ledgerIds).size !== ledgerIds.length) reasons.add("duplicate_invocation");
  const ledgerSet = new Set(ledgerIds);
  if (ledgerSet.size !== admitted.size || [...ledgerSet].some((id) => !admitted.has(id))) reasons.add("invocation_set_mismatch");
  if (envelopes.size > 1) reasons.add("envelope_conflict");
  // Settlements in the attempt, per id.
  const settled = new Map<string, number>();
  const settlementOf = new Map<string, Row>();
  for (const r of rows) {
    if (r["event"] !== "INVOCATION_SETTLED") continue;
    const id = r["invocation_call_id"];
    if (typeof id !== "string" || !admitted.has(id)) continue;
    if (r["execution_id"] !== X || r["node_id"] !== N) { reasons.add("foreign_invocation"); continue; }
    settled.set(id, (settled.get(id) ?? 0) + 1);
    settlementOf.set(id, r);
    // X1-01: a settlement names the admission's run and role.
    const adm = admissionOf.get(id)!;
    if (r["run_id"] !== adm["run_id"] || r["role"] !== adm["role"]) reasons.add("settlement_mismatch");
  }
  for (const inv of ledger) {
    if (!isObject(inv) || typeof inv["invocation_call_id"] !== "string") continue;
    const n = settled.get(inv["invocation_call_id"]) ?? 0;
    if (inv["status"] === "recorded" && n !== 1) reasons.add("settlement_mismatch");
    // X1-01: a recorded transcript needs a process that ran.
    const st = settlementOf.get(inv["invocation_call_id"]);
    if (inv["status"] === "recorded" && st !== undefined && !settlementCarriesTranscript(st)) reasons.add("settlement_mismatch");
    if (inv["status"] === "unavailable" && inv["reason"] === "not_settled" && n !== 0) reasons.add("settlement_mismatch");
  }
  // The terminal's own binding and provenance name only admitted ids for (X, N).
  const callId = terminal["invocation_call_id"];
  if (callId !== undefined && callId !== null && (typeof callId !== "string" || !admitted.has(callId))) reasons.add("provenance_conflict");
  const provRaw = terminal["invocation_provenance"];
  const prov = Array.isArray(provRaw) ? provRaw : provRaw === undefined ? [] : [provRaw];
  const provIds = new Set<string>();
  for (const p of prov) {
    if (!isObject(p) || typeof p["invocation_call_id"] !== "string" || !admitted.has(p["invocation_call_id"])) { reasons.add("provenance_conflict"); continue; }
    // X3-06: provenance names its execution, node, run and role; absence is never agreement.
    if (p["execution_id"] !== X || p["node_id"] !== N) reasons.add("provenance_conflict");
    // X1-01: one provenance entry per call, naming the admission's run and role.
    if (provIds.has(p["invocation_call_id"])) reasons.add("provenance_conflict");
    const adm = admissionOf.get(p["invocation_call_id"])!;
    if (p["run_id"] !== adm["run_id"] || p["role"] !== adm["role"]) reasons.add("provenance_conflict");
    provIds.add(p["invocation_call_id"]);
  }
  for (const inv of ledger) {
    if (isObject(inv) && inv["status"] === "recorded" && typeof inv["invocation_call_id"] === "string" && !provIds.has(inv["invocation_call_id"])) {
      reasons.add("provenance_conflict");
    }
  }
  return reasons.size === 0 ? view : fail();
}

/**
 * X3-05: a settlement that a CLI transcript can stand on — written by the
 * worker harness adapter for a process that ran (the two shapes execute-node
 * writes: adapter_returned/completed and adapter_error/failed).
 */
function settlementCarriesTranscript(st: Row): boolean {
  // Y3-03: an allow-list of exactly the two shapes execute-node writes for a
  // worker process that ran (src/execute-node.ts, worker settlement).
  const pr = st["process_result"];
  if (st["observed_by"] !== "worker_harness_adapter" || !isObject(pr)) return false;
  if (st["business_outcome"] === "completed") {
    return st["resource_outcome"] === "exited_and_closed" && pr["kind"] === "adapter_returned" && pr["ok"] === true;
  }
  if (st["business_outcome"] === "failed") {
    // The error shape for a call that reached the model (a spawn failure carries no transcript).
    return st["resource_outcome"] === "unknown" && pr["kind"] === "adapter_error";
  }
  return false;
}

/** X2-01: every distinct admission and settlement row in a whole log, by invocation id. */
export type InvocationIndex = ReadonlyMap<string, ReadonlyArray<{ readonly event: string; readonly execution_id: unknown; readonly node_id: unknown }>>;

/** Build the log-wide invocation index (exact replays collapse). Pure. */
export function buildInvocationIndex(events: readonly unknown[]): InvocationIndex {
  const seen = new Set<string>();
  const index = new Map<string, Array<{ event: string; execution_id: unknown; node_id: unknown }>>();
  for (const r of events) {
    if (!isObject(r) || (r["event"] !== "INVOCATION_ADMITTED" && r["event"] !== "INVOCATION_SETTLED")) continue;
    const id = r["invocation_call_id"];
    if (typeof id !== "string") continue;
    // A row too deep to canonicalize is kept as distinct (fail-safe: it can
    // only add a duplicate, never hide one).
    const key = canonicalOrNull(r);
    if (key !== null && seen.has(key)) continue;
    if (key !== null) seen.add(key);
    const list = index.get(id) ?? [];
    list.push({ event: r["event"] as string, execution_id: r["execution_id"], node_id: r["node_id"] });
    index.set(id, list);
  }
  return index;
}
