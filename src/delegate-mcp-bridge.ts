#!/usr/bin/env node
/**
 * Aegis delegation MCP bridge (V1 Slice 2).
 *
 * A harness runs this as a stdio MCP server exposing exactly one tool,
 * `aegis_delegate`. The bridge is a pipe: it forwards `{token, request}` to the
 * Coordinator's per-invocation endpoint and returns the reply. It holds no
 * policy, approves nothing and never names a parent, run or workspace — the
 * token it was started with is bound to one parent invocation by the host, and
 * every decision (grant, limits, target, cancellation) is made on the other side
 * of the socket.
 *
 *   node delegate-mcp-bridge.js --socket <path> --token <hex>
 */
import { createConnection } from "node:net";
import { createInterface } from "node:readline";

const TOOL = "aegis_delegate";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

const socketPath = arg("socket");
const token = arg("token");
if (socketPath === undefined || token === undefined) {
  process.stderr.write("aegis delegate bridge: --socket and --token are required\n");
  process.exit(2);
}

const TOOL_DEFINITION = {
  name: TOOL,
  description:
    "Ask the Aegis Coordinator to have a different harness (claude, codex or deepseek-acp) do one bounded text task " +
    "and return its answer to you. The task is plain text: the other harness gets no tools and no access to your " +
    "files, only the text you send. Aegis decides whether the request is allowed; at most a few requests are " +
    "permitted per task and only one may run at a time.",
  inputSchema: {
    type: "object",
    properties: {
      target: { type: "string", description: "Harness to delegate to: claude, codex or deepseek-acp (not your own harness)." },
      task: { type: "string", description: "The self-contained text task, including every fact the other harness needs." },
    },
    required: ["target", "task"],
    additionalProperties: false,
  },
} as const;

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

/** One request/one reply over a fresh connection; the host enforces every time limit. */
function ask(request: unknown): Promise<{ ok: boolean; text: string }> {
  return new Promise((resolve) => {
    const socket = createConnection(socketPath as string);
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify({ token, request })}\n`));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const nl = buffer.indexOf("\n");
      if (nl === -1) return;
      socket.end();
      try {
        const reply = JSON.parse(buffer.slice(0, nl)) as { ok?: unknown; result?: unknown; code?: unknown; message?: unknown };
        if (reply.ok === true && typeof reply.result === "string") resolve({ ok: true, text: reply.result });
        else resolve({ ok: false, text: `aegis_delegate failed (${String(reply.code)}): ${String(reply.message)}` });
      } catch {
        resolve({ ok: false, text: "aegis_delegate failed: the Coordinator sent an unreadable reply" });
      }
    });
    socket.on("error", () => resolve({ ok: false, text: "aegis_delegate failed: the Coordinator endpoint is unavailable" }));
    socket.on("close", () => resolve({ ok: false, text: "aegis_delegate failed: the Coordinator closed the connection without a reply" }));
  });
}

const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  if (line.trim() === "") return;
  let message: { id?: unknown; method?: unknown; params?: Record<string, unknown> };
  try { message = JSON.parse(line); } catch { return; }
  const { id, method } = message;
  if (id === undefined || typeof method !== "string") return; // notification or noise
  switch (method) {
    case "initialize":
      send({
        jsonrpc: "2.0", id,
        result: {
          protocolVersion: typeof message.params?.["protocolVersion"] === "string" ? message.params["protocolVersion"] : "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "aegis-delegate", version: "1" },
        },
      });
      return;
    case "ping":
      send({ jsonrpc: "2.0", id, result: {} });
      return;
    case "tools/list":
      send({ jsonrpc: "2.0", id, result: { tools: [TOOL_DEFINITION] } });
      return;
    case "tools/call": {
      if (message.params?.["name"] !== TOOL) {
        send({ jsonrpc: "2.0", id, error: { code: -32602, message: `unknown tool` } });
        return;
      }
      void ask(message.params["arguments"]).then(({ ok, text }) => {
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], ...(ok ? {} : { isError: true }) } });
      });
      return;
    }
    default:
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
  }
});
input.on("close", () => process.exit(0));
