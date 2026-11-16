/**
 * DeepSeek ACP HarnessAdapter — V1 Slice 1, text-only.
 *
 * Scope: the `task_executor` role only; Planner, Spec and Audit Judge stay on
 * Claude Code. The worker runs as a no-tool text_consult: the adapter refuses
 * any envelope that grants a tool.
 *
 * Transport: Agent Client Protocol (https://agentclientprotocol.com), JSON-RPC
 * 2.0 over the agent's stdio, one JSON object per line. One call is one session:
 *   initialize → session/new → session/prompt → (session/update notifications)
 * The agent is launched from the operator-verified record bound in the
 * PolicyDecision (`deepseekWorker`): executable digest, pinned ACP protocol
 * version and launch argv. The negotiated protocol version must equal the pin.
 *
 * What is enforced, and where. The client advertises no `fs` and no `terminal`
 * capability and no MCP server, so a conforming agent has no client-side tool to
 * call. Anything that shows the agent reaching for one fails the call closed:
 * a `session/request_permission` (denied as cancelled), an `fs/*` or
 * `terminal/*` request (answered method-not-found), a `tool_call` update. A tool
 * the agent runs entirely inside its own process, without telling the client, is
 * NOT observable here; keeping that off is the launch argv the operator verified.
 * That is a stated limitation until real qualification, not a claim.
 *
 * ACP reports no token usage and no answering-model id, so none is recorded: the
 * result carries no token_data (absent, never zero) and the F8 tool ledger is
 * `unavailable: not_observed`. The invoked model is a request assertion, and only
 * when the launch argv actually carries it.
 *
 * Process execution keeps the C4 rule: the approved identity is revalidated
 * immediately before `spawn`, the approved absolute path is executed, and the
 * child receives the approved environment only.
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve as resolvePath, sep } from "node:path";
import {
  AgentInvocationError,
  DEEPSEEK_ADAPTER_ID,
  DEEPSEEK_HARNESS_ID,
  isDeepseekModelId,
  validateAgentInvocation,
  validateWorkerAuthorityAgainstPlan,
  type AgentInvocation,
  type AgentInvocationErrorCode,
  type AgentInvocationResult,
  type WorkerDispatchAuthority,
} from "./agent-invocation.js";
import type { HarnessAdapter, HarnessCapabilities, HarnessIdentity } from "./harness-adapter.js";
import { loadAuthoritativeWorkerSource } from "./worker-authority-source.js";
import { buildApprovedChildEnv, claudeCliToolEnvelope } from "./subagent-bridge.js";
import { DELEGATION_TOOL_NAME } from "./delegation-grant.js";
import { markTermination, terminationOf, type DelegationSurface, type HarnessInvokeOptions } from "./harness-invoke-options.js";
import { admitHarnessGrant, grantForEnvelope } from "./execution-profile.js";
import { DSH_ACCOUNT_PROVIDER, DSH_PROFILES, dshPreflight, prepareDshLaunch, verifyDshEntry, type DshEntry, type DshOverlayParams } from "./dsh-profile.js";
import { verifyLocalExecutorIdentity, type LocalExecutorIdentity } from "./executor-identity.js";
import type { ToolActivityInvocation } from "./tool-activity.js";
import {
  deepseekProfileEntry,
  deepseekProfileProblem,
  deepseekRuntimeAgentName,
  isDeepseekWorkerRecord,
  launchArgsBindModel,
  resolveDeepseekLaunchArgs,
  type DeepseekVerifiedRecord,
} from "./deepseek-acp-config.js";

const DEEPSEEK_TIMEOUT_MS = 5 * 60 * 1000;
/** The ACP provider route the pinned dsh Profiles pin (rc.3 base default). */
const DEEPSEEK_MAX_OUTPUT_BYTES = 1024 * 1024;
/** After a kill, how long to wait for the process to actually close before saying its exit is unconfirmed. */
const EXIT_CONFIRM_MS = 3000;

const IDENTITY: HarnessIdentity = Object.freeze({
  harness_id: DEEPSEEK_HARNESS_ID,
  display_label: "DeepSeek Harness",
  product_family: "deepseek-acp",
  adapter_id: DEEPSEEK_ADAPTER_ID,
} as const);

const CAPABILITIES: HarnessCapabilities = Object.freeze({
  harness_id: DEEPSEEK_HARNESS_ID,
  adapter_id: DEEPSEEK_ADAPTER_ID,
  supported_roles: ["task_executor"] as const,
  enabled: true,
  supports_no_tool_profile: true,
  supports_worker_node_policy: false,
  supports_provider_reported_model_id: false,
} as const);

type AcpFailureCode = Extract<
  AgentInvocationErrorCode,
  | "OUTPUT_CONTRACT_INVALID"
  | "HARNESS_INVOCATION_FAILED"
  | "TOOL_ENVELOPE_MISMATCH"
  | "HARNESS_TIMEOUT"
  | "EXECUTOR_IDENTITY_MISMATCH"
  | "EXECUTOR_ENVIRONMENT_MISMATCH"
>;

/** Carries an AgentInvocationError code across the transport promise without an authority context. */
export class AcpFailure extends Error {
  constructor(readonly code: AcpFailureCode, message: string) {
    super(message);
    this.name = "AcpFailure";
  }
}

/** `session/update` kinds that carry no tool, file or command effect. Any other kind fails closed. */
const BENIGN_UPDATES: ReadonlySet<string> = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "user_message_chunk",
  "plan",
  "available_commands_update",
  "current_mode_update",
]);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** Agent-controlled text that is echoed into a failure message (and so into audit records): printable, short. */
const echo = (v: unknown): string => String(v).replace(/[^\x20-\x7e]/g, "?").slice(0, 64);

/**
 * ACP `session/update: usage_update`: `{ sessionUpdate, used, size, cost? }` for this session, where `used` and `size`
 * are non-negative whole numbers, `used <= size`, and `cost` (optional) is `{ amount, currency }`. `_meta` is allowed.
 * Returns why it is invalid, or null.
 */
export function usageUpdateProblem(params: unknown, update: Record<string, unknown>, sessionId: string | undefined): string | null {
  const own = isObject(params) ? params["sessionId"] : undefined;
  if (typeof own !== "string" || own.length === 0) return "no sessionId";
  if (sessionId !== undefined && own !== sessionId) return "it names another session";
  const unknown = Object.keys(update).filter((k) => k !== "sessionUpdate" && k !== "used" && k !== "size" && k !== "cost" && k !== "_meta");
  if (unknown.length > 0) return `unexpected field "${unknown[0]}"`;
  const used = update["used"];
  const size = update["size"];
  if (typeof used !== "number" || !Number.isSafeInteger(used) || used < 0) return "used is not a non-negative whole number";
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) return "size is not a positive whole number";
  if (used > size) return "used exceeds size";
  const cost = update["cost"];
  if (cost !== undefined) {
    if (!isObject(cost) || Object.keys(cost).some((k) => k !== "amount" && k !== "currency")) return "cost is not { amount, currency }";
    if (typeof cost["amount"] !== "number" || !Number.isFinite(cost["amount"]) || cost["amount"] < 0) return "cost.amount is not a non-negative number";
    if (typeof cost["currency"] !== "string" || cost["currency"].length === 0 || cost["currency"].length > 8) return "cost.currency is not a short string";
  }
  if (update["_meta"] !== undefined && !isObject(update["_meta"])) return "_meta is not an object";
  return null;
}

export interface AcpTurnRequest {
  readonly protocolVersion: number;
  readonly cwd: string;
  readonly prompt: string;
  readonly timeoutMs: number;
  /** When set, `initialize` must report this `agentInfo.name`; the call fails closed otherwise. */
  readonly expectedAgentName?: string;
  /**
   * V1 Slice 2: the one Aegis delegation MCP server this session is given. Its
   * tool calls (matched by the delegation tool's name) are the only tool use
   * tolerated; permission is granted for that call alone.
   */
  readonly delegation?: DelegationSurface;
  /** The host asks the call to stop (delegation timeout / cancellation). */
  readonly signal?: AbortSignal;
  /**
   * A native Profile (wired, currently inadmissible): the ACP tool kinds the client lets through
   * and the one workspace their locations must stay inside. Without it every tool is a violation.
   */
  readonly toolPolicy?: AcpToolPolicy;
  /** Environment added to the approved one (a private DSH_HOME); never anything inherited. */
  readonly extraEnv?: Readonly<Record<string, string>>;
  /** Re-checked immediately before spawn (an interpreter's entry script); a string is the refusal reason. */
  readonly preSpawnCheck?: () => string | null;
  /** Diagnostics: every ACP message in either direction. Never changes behaviour. */
  readonly trace?: (direction: "out" | "in", message: unknown) => void;
}

/**
 * `[llm-deepseek-account] model listing from https://api.deepseek.com/models loaded N model(s), skipped M row(s)`:
 * dsh logs this to stdout when it fetches the account catalog. Anything else that is not JSON still fails closed.
 */
export const DSH_ACCOUNT_LISTING_LOG = /^\[llm-deepseek-account\] model listing from https:\/\/api\.deepseek\.com\/models loaded \d{1,4} model\(s\), skipped \d{1,4} row\(s\)$/;

export interface AcpToolPolicy {
  readonly kinds: readonly string[];
  /**
   * The tool names allowed when the agent announces a call the way dsh rc.3 does: `kind: "other"`,
   * the tool's name as `title`, its arguments in `rawInput`, no `locations` and no permission request
   * (observed in a real run). Without this a real dsh call can never match `kinds`.
   */
  readonly tools?: readonly string[];
  readonly workspace: string;
}

const PATH_KEY = /path|file|dir|cwd|root/i;
const PATTERN_KEY = /^(pattern|glob|include|exclude)$/i;
/** Tools that must name the one file they act on. */
const FILE_TOOLS: ReadonlySet<string> = new Set(["read", "write", "edit"]);

/** A dsh-shaped call: an allowed tool name whose every path argument lands inside the workspace. */
function dshToolAllowed(call: Record<string, unknown>, policy: AcpToolPolicy): boolean {
  const name = call["title"];
  const input = call["rawInput"];
  if (typeof name !== "string" || !(policy.tools ?? []).includes(name) || !isObject(input)) return false;
  let root: string;
  try { root = realpathSync(policy.workspace); } catch { return false; }
  const inside = (target: string): boolean => target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);
  if (FILE_TOOLS.has(name) && typeof input["file_path"] !== "string") return false;
  for (const [key, value] of Object.entries(input)) {
    if (PATTERN_KEY.test(key)) {
      if (typeof value !== "string" || isAbsolute(value) || value.startsWith("~") || value.split(/[\\/]/).includes("..")) return false;
    } else if (PATH_KEY.test(key)) {
      if (typeof value !== "string" || value.length === 0 || value.includes("\0")) return false;
      if (!inside(landing(resolvePath(root, value)))) return false;
    }
  }
  return true;
}

/** Realpath of the deepest existing ancestor plus the rest, so a not-yet-created file is judged by where it would land. */
function landing(path: string): string {
  let existing = path;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const parent = resolvePath(existing, "..");
    if (parent === existing) break;
    rest.unshift(existing.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    existing = parent;
  }
  try { return join(realpathSync(existing), ...rest); } catch { return path; }
}

/** Is this ACP tool call one the native policy permits: an allowed kind, every location inside the workspace? */
export function acpToolAllowed(call: Record<string, unknown>, policy: AcpToolPolicy): boolean {
  const kind = call["kind"];
  if (policy.tools !== undefined && kind === "other") return dshToolAllowed(call, policy);
  if (typeof kind !== "string" || !policy.kinds.includes(kind)) return false;
  const locations = call["locations"];
  if (!Array.isArray(locations) || locations.length === 0) return false;
  let root: string;
  try { root = realpathSync(policy.workspace); } catch { return false; }
  return locations.every((location) => {
    if (!isObject(location) || typeof location["path"] !== "string" || !isAbsolute(location["path"])) return false;
    const target = landing(resolvePath(location["path"]));
    return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);
  });
}

export interface AcpTurnResult {
  readonly output: string;
  /** Present when the child's process did not close within the confirmation window after the turn ended. */
  readonly exitUnconfirmed?: true;
}

/**
 * Run one ACP session against the approved executable and return the agent's
 * message text. Rejects with `AcpFailure` on any protocol, policy or process
 * failure; the child is always terminated before the promise settles (or its
 * unconfirmed exit is stated in the message).
 */
export function runAcpTextTurn(
  identity: LocalExecutorIdentity,
  args: readonly string[],
  turn: AcpTurnRequest,
): Promise<AcpTurnResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (turn.signal?.aborted === true) {
      rejectPromise(markTermination(new AcpFailure("HARNESS_INVOCATION_FAILED", "deepseek ACP call was stopped by Aegis before it started"), "confirmed"));
      return;
    }
    const verification = verifyLocalExecutorIdentity(identity, { expectedEnv: identity.approvedEnv });
    if (!verification.ok) {
      rejectPromise(new AcpFailure("EXECUTOR_IDENTITY_MISMATCH", `approved executor failed pre-spawn revalidation: ${verification.reason}`));
      return;
    }
    const extra = turn.preSpawnCheck?.() ?? null;
    if (extra !== null) {
      rejectPromise(new AcpFailure("EXECUTOR_IDENTITY_MISMATCH", `approved launch failed pre-spawn revalidation: ${extra}`));
      return;
    }
    let env: Record<string, string>;
    try { env = { ...buildApprovedChildEnv(identity.approvedEnv), ...(turn.extraEnv ?? {}) }; } catch (error) {
      rejectPromise(new AcpFailure("EXECUTOR_ENVIRONMENT_MISMATCH", error instanceof Error ? error.message : String(error)));
      return;
    }
    const child = spawn(identity.resolvedPath, [...args], {
      cwd: turn.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      ...(identity.approvedArgv0 !== undefined ? { argv0: identity.approvedArgv0 } : {}),
    });

    let buffer = "";
    let bytes = 0;
    let stderrBytes = 0;
    let message = "";
    let sessionId: string | undefined;
    let promptInFlight = false;
    let nextId = 1;
    let settled = false;
    let closed = false;
    let exitCode: number | null = null;
    const delegateCalls = new Set<string>();
    // A title is the tool's own name (possibly server-qualified, e.g. "aegis_delegate" or "mcp__aegis__aegis_delegate"):
    // one whitespace-free token. A command or free-text title that merely mentions the name is not the delegation tool.
    const isDelegateTitle = (value: unknown): boolean => turn.delegation !== undefined && typeof value === "string" && /^\S+$/.test(value) && value.includes(DELEGATION_TOOL_NAME);
    const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: AcpFailure) => void }>();
    const closeWaiters: Array<() => void> = [];

    const write = (value: unknown): void => {
      if (closed || child.stdin === null || child.stdin.destroyed) return;
      turn.trace?.("out", value);
      child.stdin.write(`${JSON.stringify(value)}\n`);
    };
    const rpc = (method: string, params: unknown): Promise<Record<string, unknown>> =>
      new Promise((resolveRpc, rejectRpc) => {
        const id = nextId++;
        pending.set(id, { resolve: resolveRpc, reject: rejectRpc });
        write({ jsonrpc: "2.0", id, method, params });
      });

    /** Terminate the child and report whether its exit was confirmed. */
    const terminate = (): Promise<boolean> => new Promise((done) => {
      if (closed) { done(true); return; }
      // A cancel is a request, not a confirmation: it is only sent while a turn is running, and
      // the exit is confirmed (or stated unconfirmed) from the process closing.
      if (sessionId !== undefined && promptInFlight) write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
      const timer = setTimeout(() => done(closed), EXIT_CONFIRM_MS);
      closeWaiters.push(() => { clearTimeout(timer); done(true); });
      child.stdin?.end();
      child.kill();
    });

    const fail = (failure: AcpFailure): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const waiter of pending.values()) waiter.reject(failure);
      pending.clear();
      void terminate().then((confirmed) => {
        if (failure.code === "HARNESS_TIMEOUT" && !confirmed) {
          rejectPromise(markTermination(new AcpFailure(failure.code, `${failure.message}; process exit not confirmed`), "unknown"));
        } else {
          rejectPromise(markTermination(failure, confirmed ? "confirmed" : "unknown"));
        }
      });
    };
    turn.signal?.addEventListener(
      "abort",
      () => fail(new AcpFailure("HARNESS_INVOCATION_FAILED", "deepseek ACP call was stopped by Aegis request")),
      { once: true },
    );
    const timer = setTimeout(
      () => fail(new AcpFailure("HARNESS_TIMEOUT", `deepseek ACP agent timed out after ${turn.timeoutMs}ms`)),
      turn.timeoutMs,
    );

    const handleAgentRequest = (method: string, id: unknown, params?: unknown): void => {
      if (method === "session/request_permission") {
        // Permission is granted for the delegation tool call and nothing else.
        const permission = isObject(params) ? params : {};
        const call = isObject(permission["toolCall"]) ? permission["toolCall"] : {};
        const callId = typeof call["toolCallId"] === "string" ? call["toolCallId"] : undefined;
        const options = Array.isArray(permission["options"]) ? permission["options"] : [];
        const allow = options.find((option) => isObject(option) && option["kind"] === "allow_once" && typeof option["optionId"] === "string");
        const nativeAllowed = turn.toolPolicy !== undefined && acpToolAllowed(call, turn.toolPolicy);
        if ((isDelegateTitle(call["title"]) || nativeAllowed || (callId !== undefined && delegateCalls.has(callId))) && isObject(allow)) {
          if (callId !== undefined) delegateCalls.add(callId);
          write({ jsonrpc: "2.0", id, result: { outcome: { outcome: "selected", optionId: allow["optionId"] } } });
          return;
        }
        write({ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } });
        fail(new AcpFailure("TOOL_ENVELOPE_MISMATCH", "deepseek requested a tool permission in a no-tool worker"));
        return;
      }
      write({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
      if (method.startsWith("fs/") || method.startsWith("terminal/")) {
        fail(new AcpFailure("TOOL_ENVELOPE_MISMATCH", `deepseek requested ${echo(method)} in a no-tool worker`));
      } else {
        fail(new AcpFailure("OUTPUT_CONTRACT_INVALID", `deepseek sent an unsupported request "${echo(method)}"`));
      }
    };

    const handleNotification = (method: string, params: unknown): void => {
      if (method !== "session/update") return;
      const update = isObject(params) && isObject(params["update"]) ? params["update"] : undefined;
      const kind = update !== undefined ? update["sessionUpdate"] : undefined;
      if (update === undefined || typeof kind !== "string") {
        fail(new AcpFailure("OUTPUT_CONTRACT_INVALID", "deepseek sent a session/update without a typed update"));
        return;
      }
      if ((kind === "tool_call" || kind === "tool_call_update") && typeof update["toolCallId"] === "string") {
        const callId = update["toolCallId"];
        if (kind === "tool_call" && isDelegateTitle(update["title"])) { delegateCalls.add(callId); return; }
        if (kind === "tool_call_update" && delegateCalls.has(callId)) return;
        if (turn.toolPolicy !== undefined) {
          if (kind === "tool_call" && acpToolAllowed(update, turn.toolPolicy)) { delegateCalls.add(callId); return; }
          if (kind === "tool_call_update" && delegateCalls.has(callId)) return;
        }
      }
      if (kind === "tool_call" || kind === "tool_call_update") {
        fail(new AcpFailure("TOOL_ENVELOPE_MISMATCH", `deepseek reported a ${echo(kind)} in a no-tool worker`));
        return;
      }
      if (kind === "usage_update") {
        // Context-window usage (ACP): checked, then dropped. It is occupancy, never billed tokens, and is not recorded as such.
        const problem = usageUpdateProblem(params, update, sessionId);
        if (problem !== null) fail(new AcpFailure("OUTPUT_CONTRACT_INVALID", `deepseek sent an invalid usage_update: ${problem}`));
        return;
      }
      if (!BENIGN_UPDATES.has(kind)) {
        fail(new AcpFailure("OUTPUT_CONTRACT_INVALID", `deepseek sent an unrecognised session update "${echo(kind)}"`));
        return;
      }
      if (kind === "agent_message_chunk") {
        const content = update["content"];
        if (isObject(content) && content["type"] === "text") {
          if (typeof content["text"] !== "string") {
            fail(new AcpFailure("OUTPUT_CONTRACT_INVALID", "deepseek agent_message_chunk has no text"));
            return;
          }
          message += content["text"];
        }
      }
    };

    const handleLine = (line: string): void => {
      if (line.trim() === "") return;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch {
        // The one non-JSON line a live deepseek-account dsh writes to stdout, confirmed in a real run.
        if (DSH_ACCOUNT_LISTING_LOG.test(line)) return;
        fail(new AcpFailure("OUTPUT_CONTRACT_INVALID", "deepseek ACP stream contains a line that is not JSON"));
        return;
      }
      turn.trace?.("in", parsed);
      if (!isObject(parsed) || parsed["jsonrpc"] !== "2.0") {
        fail(new AcpFailure("OUTPUT_CONTRACT_INVALID", "deepseek ACP stream contains a line that is not a JSON-RPC 2.0 message"));
        return;
      }
      const method = parsed["method"];
      if (typeof method === "string") {
        if (parsed["id"] !== undefined) handleAgentRequest(method, parsed["id"], parsed["params"]);
        else handleNotification(method, parsed["params"]);
        return;
      }
      const id = parsed["id"];
      const waiter = typeof id === "number" ? pending.get(id) : undefined;
      if (waiter === undefined || typeof id !== "number") {
        fail(new AcpFailure("OUTPUT_CONTRACT_INVALID", "deepseek ACP stream sent a response that answers no request"));
        return;
      }
      pending.delete(id);
      if (isObject(parsed["error"])) {
        waiter.reject(new AcpFailure("HARNESS_INVOCATION_FAILED", `deepseek ACP request failed (code ${echo(parsed["error"]["code"])})`));
      } else if (isObject(parsed["result"])) {
        waiter.resolve(parsed["result"]);
      } else {
        waiter.reject(new AcpFailure("OUTPUT_CONTRACT_INVALID", "deepseek ACP response has neither result nor error"));
      }
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      bytes += Buffer.byteLength(chunk, "utf8");
      if (bytes + stderrBytes > DEEPSEEK_MAX_OUTPUT_BYTES) {
        fail(new AcpFailure("HARNESS_INVOCATION_FAILED", "deepseek ACP output exceeded maxBuffer"));
        return;
      }
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline !== -1 && !settled) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        handleLine(line);
        newline = buffer.indexOf("\n");
      }
    });
    // stderr may carry prompt or file content; only its size is kept.
    child.stderr?.on("data", (chunk: Buffer) => { stderrBytes += chunk.length; });
    child.stdin?.on("error", () => { /* the exit handler reports the failure */ });
    child.on("error", (error) => fail(new AcpFailure("HARNESS_INVOCATION_FAILED", error.message)));
    child.on("close", (code) => {
      closed = true;
      exitCode = code;
      for (const waiter of closeWaiters.splice(0)) waiter();
      if (!settled) {
        fail(new AcpFailure("HARNESS_INVOCATION_FAILED", `deepseek ACP agent exited with code ${String(exitCode)} before completing: output withheld`));
      }
    });

    const drive = async (): Promise<void> => {
      const init = await rpc("initialize", {
        protocolVersion: turn.protocolVersion,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "aegis", title: "Aegis", version: "1" },
      });
      if (init["protocolVersion"] !== turn.protocolVersion) {
        throw new AcpFailure(
          "OUTPUT_CONTRACT_INVALID",
          `deepseek negotiated ACP protocol version ${echo(JSON.stringify(init["protocolVersion"]))}, not the pinned ${turn.protocolVersion}`,
        );
      }
      if (turn.expectedAgentName !== undefined) {
        const info = init["agentInfo"];
        if (!isObject(info) || info["name"] !== turn.expectedAgentName) {
          throw new AcpFailure(
            "TOOL_ENVELOPE_MISMATCH",
            `deepseek does not identify as the verified Text/Consult configuration "${turn.expectedAgentName}"`,
          );
        }
      }
      const created = await rpc("session/new", {
        cwd: turn.cwd,
        mcpServers: turn.delegation === undefined
          ? []
          : [{ name: turn.delegation.serverName, command: turn.delegation.command, args: [...turn.delegation.args], env: [] }],
      });
      if (typeof created["sessionId"] !== "string" || created["sessionId"].length === 0) {
        throw new AcpFailure("OUTPUT_CONTRACT_INVALID", "deepseek session/new returned no sessionId");
      }
      sessionId = created["sessionId"];
      promptInFlight = true;
      const prompted = await rpc("session/prompt", { sessionId, prompt: [{ type: "text", text: turn.prompt }] });
      promptInFlight = false;
      switch (prompted["stopReason"]) {
        case "end_turn": break;
        case "max_tokens":
        case "max_turn_requests":
          throw new AcpFailure("OUTPUT_CONTRACT_INVALID", `deepseek stopped early (${String(prompted["stopReason"])}): the response is truncated`);
        case "refusal":
        case "cancelled":
          throw new AcpFailure("HARNESS_INVOCATION_FAILED", `deepseek ended the turn with stopReason "${String(prompted["stopReason"])}"`);
        default:
          throw new AcpFailure("OUTPUT_CONTRACT_INVALID", "deepseek session/prompt returned no recognised stopReason");
      }
      if (message.length === 0) throw new AcpFailure("OUTPUT_CONTRACT_INVALID", "deepseek turn ended with no agent message");
    };

    drive().then(
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void terminate().then((exitConfirmed) => resolvePromise(exitConfirmed ? { output: message } : { output: message, exitUnconfirmed: true }));
      },
      (error: unknown) => {
        fail(error instanceof AcpFailure ? error : new AcpFailure("HARNESS_INVOCATION_FAILED", error instanceof Error ? error.message : String(error)));
      },
    );
  });
}

export interface DeepseekAcpAdapterOptions {
  /** Test-only: shorter timeout for the timeout path. Production uses the default. */
  readonly timeoutMs?: number;
  readonly now?: () => Date;
}

function errorFor(
  code: AgentInvocationErrorCode,
  message: string,
  request: AgentInvocation,
  invoked: string | null = null,
  verified = false,
): AgentInvocationError {
  return new AgentInvocationError(
    code, message,
    request.authority.invocation_call_id, request.authority.role,
    request.authority.harness_id_bound, request.authority.model_id_bound,
    invoked, verified,
  );
}

/** F8: ACP updates are not CLI-reported tool_use records; the ledger is never filled from them. */
function toolActivityFor(request: AgentInvocation): ToolActivityInvocation {
  return {
    status: "unavailable",
    reason: "not_observed",
    invocation_call_id: request.authority.invocation_call_id,
    envelope: claudeCliToolEnvelope([...request.authority.tool_capability_envelope.allowed_tools]),
  };
}

function withToolActivity(error: AgentInvocationError, request: AgentInvocation): AgentInvocationError {
  Object.defineProperty(error, "toolActivity", { value: toolActivityFor(request), enumerable: false });
  return error;
}

export class DeepseekAcpAdapter implements HarnessAdapter {
  readonly identity = IDENTITY;
  readonly capabilities = CAPABILITIES;
  private readonly timeoutMs: number;
  private readonly now: () => Date;

  constructor(options: DeepseekAcpAdapterOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEEPSEEK_TIMEOUT_MS;
    this.now = options.now ?? (() => new Date());
  }

  async invoke(request: AgentInvocation, workerAuthority?: WorkerDispatchAuthority, invokeOptions?: HarnessInvokeOptions): Promise<AgentInvocationResult> {
    const validation = validateAgentInvocation(request, this.now());
    if (!validation.ok) throw errorFor(validation.code, validation.reason, request);
    const authority = request.authority;
    if (authority.harness_id_bound !== DEEPSEEK_HARNESS_ID) {
      throw errorFor("HARNESS_ID_MISMATCH", "DeepseekAcpAdapter received a non-DeepSeek authority", request);
    }
    if (authority.role !== "task_executor") {
      throw errorFor("NO_APPROVED_RUNTIME", "the DeepSeek adapter serves the worker role only", request);
    }
    if (!isDeepseekModelId(authority.model_id_bound)) {
      throw errorFor("MODEL_ID_MISMATCH", "bound DeepSeek model id is malformed", request);
    }
    const envelope = authority.tool_capability_envelope;
    // The Profile the sealed envelope asks for must be one DeepSeek is enabled to serve. Today
    // that is text_consult only; review and implement are wired but refused here until enabled.
    const admission = admitHarnessGrant(DEEPSEEK_HARNESS_ID, "task_executor", grantForEnvelope(envelope));
    if (!admission.ok) throw errorFor("TOOL_ENVELOPE_MISMATCH", `the DeepSeek harness refuses the granted profile: ${admission.reason}`, request);
    const profile = admission.profile;
    if (profile !== "text_consult" && profile !== "review" && profile !== "implement") {
      throw errorFor("TOOL_ENVELOPE_MISMATCH", `the DeepSeek adapter has no launch configuration for profile "${profile}"`, request);
    }
    if (profile === "text_consult" && (envelope.allowed_tools.length !== 0 || envelope.network !== false || envelope.file_write !== false ||
        envelope.shell !== false || envelope.git_ops !== false)) {
      throw errorFor("TOOL_ENVELOPE_MISMATCH", "the DeepSeek worker runs only with a no-tool envelope", request);
    }
    if (profile !== "text_consult" && (envelope.network !== false || envelope.shell !== false || envelope.git_ops !== false ||
        (profile === "review" && envelope.file_write !== false))) {
      throw errorFor("TOOL_ENVELOPE_MISMATCH", `a native ${profile} DeepSeek call carries no network, shell or git effect${profile === "review" ? " and no file-write effect" : ""}`, request);
    }
    if (workerAuthority === undefined ||
        workerAuthority.runId !== authority.run_id ||
        workerAuthority.projectContext.name !== authority.project_identity.name ||
        workerAuthority.projectContext.projectIdentity.canonicalRoot !== authority.project_identity.canonical_root) {
      throw errorFor("AUTHORITY_MISMATCH", "worker dispatch has no project-bound persisted authority source", request);
    }
    const source = loadAuthoritativeWorkerSource(workerAuthority, authority.execution_id);
    if (!source.ok) {
      throw errorFor("AUTHORITY_MISMATCH", `worker persisted authority refused (${source.code}): ${source.reason}`, request);
    }
    const workerValidation = validateWorkerAuthorityAgainstPlan(authority.source_binding, envelope, source.source.plan, source.source.decision);
    if (!workerValidation.ok) throw errorFor(workerValidation.code, workerValidation.reason, request);
    // The pinned executable, ACP version and launch argv come from the
    // authoritative decision only; the digest is rechecked before any spawn.
    const record = (source.source.decision as { deepseekWorker?: unknown } | undefined)?.deepseekWorker;
    if (!isDeepseekWorkerRecord(record) || (record as DeepseekVerifiedRecord).executableSha256 !== authority.approved_executor.contentSha256) {
      throw errorFor("NO_APPROVED_RUNTIME", "no verified DeepSeek ACP executable and protocol pin are bound for this worker", request);
    }
    const pinned = record as DeepseekVerifiedRecord;
    // Identity is not a tool boundary: refuse any launch Aegis has not verified for THIS Profile.
    const toolBoundary = deepseekProfileProblem(pinned, profile);
    if (toolBoundary !== null) throw errorFor("NO_APPROVED_RUNTIME", toolBoundary, request);
    const entry = deepseekProfileEntry(pinned, profile);

    const cwd = authority.working_directory_authority.cwd;
    try {
      if (realpathSync(cwd) !== cwd || !statSync(cwd).isDirectory()) {
        throw errorFor("WORKING_DIRECTORY_MISMATCH", "bound worker cwd is not a canonical directory", request);
      }
    } catch (error) {
      if (error instanceof AgentInvocationError) throw error;
      throw errorFor("WORKING_DIRECTORY_MISMATCH", "bound worker cwd is unavailable", request);
    }

    const prompt = JSON.stringify({ input: request.input, context: request.bounded_context.value });
    // A pinned dsh Profile is launched from a freshly rendered overlay and a private DSH_HOME, and its
    // composition is printed and checked BEFORE any session opens; the fixture launch is the pinned argv.
    let launch: ReturnType<typeof prepareDshLaunch> | undefined;
    let launchEntry: DshEntry | undefined;
    let args: string[];
    let invokedModel: string | null;
    if (entry?.kind === "dsh") {
      const params: DshOverlayParams = { provider: DSH_ACCOUNT_PROVIDER, model: authority.model_id_bound, workspace: cwd };
      const spec = DSH_PROFILES[profile];
      // Interpreter plus one hash-pinned script; the script is the first argument, then the argv Aegis builds.
      if (pinned.launchEntry === undefined) throw errorFor("NO_APPROVED_RUNTIME", "the dsh launch names no entry script", request);
      launchEntry = pinned.launchEntry;
      const entryProblem = verifyDshEntry(launchEntry);
      if (!entryProblem.ok) throw errorFor("NO_APPROVED_RUNTIME", entryProblem.reason, request);
      try {
        launch = prepareDshLaunch(spec, params, pinned.dshHome !== undefined ? { dshHome: pinned.dshHome } : {});
      } catch (error) {
        throw errorFor("NO_APPROVED_RUNTIME", error instanceof Error ? error.message : String(error), request);
      }
      const preflight = await dshPreflight(authority.approved_executor, launch, spec, params, undefined, cwd, launchEntry);
      if (!preflight.ok) {
        launch.cleanup();
        throw errorFor("NO_APPROVED_RUNTIME", `the composed dsh configuration does not match the ${profile} Profile: ${preflight.problems.join("; ")}`, request);
      }
      args = [launchEntry.path, ...launch.args];
      invokedModel = authority.model_id_bound; // pinned by the overlay's acp row
    } else {
      args = resolveDeepseekLaunchArgs(pinned, authority.model_id_bound);
      // A process was spawned: the model is a request assertion only when the argv carried it.
      invokedModel = launchArgsBindModel(pinned) ? authority.model_id_bound : null;
    }
    const nativeKinds = profile === "text_consult" ? undefined : DSH_PROFILES[profile].acpToolKinds;
    let turn: AcpTurnResult;
    try {
      turn = await runAcpTextTurn(authority.approved_executor, args, {
        protocolVersion: pinned.acpProtocolVersion,
        cwd,
        prompt,
        timeoutMs: this.timeoutMs,
        ...(deepseekRuntimeAgentName(pinned, profile) !== undefined ? { expectedAgentName: deepseekRuntimeAgentName(pinned, profile)! } : {}),
        ...(invokeOptions?.delegation !== undefined ? { delegation: invokeOptions.delegation } : {}),
        ...(invokeOptions?.signal !== undefined ? { signal: invokeOptions.signal } : {}),
        ...(nativeKinds !== undefined ? { toolPolicy: { kinds: nativeKinds, tools: DSH_PROFILES[profile].acpToolNames, workspace: cwd } } : {}),
        ...(launch !== undefined ? { extraEnv: launch.env } : {}),
        ...(process.env["AEGIS_ACP_TRACE_FILE"] !== undefined && process.env["AEGIS_ACP_TRACE_FILE"] !== ""
          ? { trace: (direction: "out" | "in", message: unknown) => { try { appendFileSync(process.env["AEGIS_ACP_TRACE_FILE"]!, `${JSON.stringify({ direction, message })}\n`); } catch { /* diagnostics only */ } } }
          : {}),
        ...(launchEntry !== undefined ? { preSpawnCheck: () => { const v = verifyDshEntry(launchEntry!); return v.ok ? null : v.reason; } } : {}),
      });
    } catch (error) {
      const failure = error instanceof AcpFailure ? error : new AcpFailure("HARNESS_INVOCATION_FAILED", error instanceof Error ? error.message : String(error));
      if (failure.code === "EXECUTOR_IDENTITY_MISMATCH" || failure.code === "EXECUTOR_ENVIRONMENT_MISMATCH") {
        throw errorFor(failure.code, failure.message, request);
      }
      const thrown = withToolActivity(errorFor(failure.code, failure.message, request, invokedModel, true), request);
      const termination = terminationOf(failure);
      if (termination !== undefined) markTermination(thrown, termination);
      throw thrown;
    } finally {
      launch?.cleanup();
    }
    return {
      invocation_call_id: authority.invocation_call_id,
      role: authority.role,
      invocation_profile_id: authority.invocation_profile_id,
      harness_id_bound: DEEPSEEK_HARNESS_ID,
      harness_adapter_id: DEEPSEEK_ADAPTER_ID,
      executor_identity_verified: true,
      model_id_bound: authority.model_id_bound,
      model_id_attempted: authority.model_id_bound,
      model_id_invoked: invokedModel,
      completion_status: "completed",
      output: turn.output,
      ...(turn.exitUnconfirmed === true ? { process_exit: "unknown" as const } : {}),
      tool_activity: toolActivityFor(request),
    };
  }
}

export { IDENTITY as DEEPSEEK_HARNESS_IDENTITY, CAPABILITIES as DEEPSEEK_HARNESS_CAPABILITIES };
