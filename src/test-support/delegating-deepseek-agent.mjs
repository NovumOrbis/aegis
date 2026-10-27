// TEST-ONLY scripted ACP agent (JSON-RPC over stdio) that can act as a delegating parent.
// argv: <fixtureDir> <unused> <launch args...>. Behaviour comes from <fixtureDir>/config.json:
//   { text, sleepSeconds, exitOn, exitCode, agentName, protocolVersion, delegate: { steps, parallel } }
// A session/new carrying an `aegis` MCP server makes session/prompt run the delegation
// plan over real MCP (tool_call + permission request around each call) before answering.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { readJson, runDelegations, finalText } from "./delegation-mcp-client.mjs";

const [dir, , ...launch] = process.argv.slice(2);
const config = readJson(join(dir, "config.json"), {});
// A `--dump-config` launch prints the scripted composition and exits: it boots nothing, like dsh's own.
if (launch.includes("--dump-config")) {
  appendFileSync(join(dir, "dumps.log"), `${launch.join("\0")}\n`);
  process.stdout.write(config.dump ?? "");
  process.exit(config.dumpExit ?? 0);
}
const callsLog = join(dir, "calls.log");
const n = existsSync(callsLog) ? readFileSync(callsLog, "utf8").split("\n").filter(Boolean).length : 0;
appendFileSync(callsLog, "deepseek\n");
writeFileSync(join(dir, `env.${n}.json`), JSON.stringify({ DSH_HOME: process.env.DSH_HOME ?? null, cwd: process.cwd(), names: Object.keys(process.env).filter((k) => /^(AEGIS_|DSH_|ANTHROPIC_|OPENAI_|DEEPSEEK_)/.test(k)) }));
writeFileSync(join(dir, `argv.${n}`), launch.length === 0 ? "" : `${launch.join("\0")}\0`);
const rx = (line) => appendFileSync(join(dir, `rx.${n}`), `${line}\n`);
const out = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const update = (u) => out({ method: "session/update", params: { sessionId: "sess_delegating", update: u } });

let session = { mcpServers: [] };
let nextClientRequest = 900;
const answers = new Map();

async function prompt(id) {
  if (config.sleepSeconds) await new Promise((resolve) => setTimeout(resolve, config.sleepSeconds * 1000));
  const server = session.mcpServers.find((s) => s.name === "aegis");
  let text = config.text ?? "DEEPSEEK plain answer: the delegated question has a short answer and all checks pass.";
  if (server && config.delegate?.steps?.length) {
    const plan = config.delegate;
    const { tools, replies } = await runDelegations({ command: server.command, args: server.args }, plan, {
      async before(i, step) {
        const toolCallId = `call_${i}`;
        update({ sessionUpdate: "tool_call", toolCallId, title: "aegis_delegate", kind: "other", status: "pending", rawInput: step });
        const requestId = nextClientRequest++;
        const answered = new Promise((resolve) => answers.set(requestId, resolve));
        out({ id: requestId, method: "session/request_permission", params: { sessionId: "sess_delegating", toolCall: { toolCallId, title: "aegis_delegate" }, options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }] } });
        await answered;
      },
      async after(i, reply) {
        update({ sessionUpdate: "tool_call_update", toolCallId: `call_${i}`, status: reply.isError ? "failed" : "completed" });
      },
    });
    writeFileSync(join(dir, "parent.json"), JSON.stringify({ launch, mcpServers: session.mcpServers, tools, replies }));
    text = finalText("deepseek", plan, replies);
  }
  // Raw messages a test wants the agent to send first (tool calls, permission requests).
  for (const message of config.beforeAnswer ?? []) {
    if (message.id !== undefined) {
      const answered = new Promise((resolve) => answers.set(message.id, resolve));
      out(message);
      await answered;
    } else {
      out(message);
    }
  }
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  out({ id, result: { stopReason: "end_turn" } });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "") return;
  rx(line);
  const message = JSON.parse(line);
  if (message.method === undefined) { answers.get(message.id)?.(message); answers.delete(message.id); return; }
  if (config.exitOn === message.method) process.exit(config.exitCode ?? 3);
  if (message.id === undefined) return; // notification (session/cancel)
  if (message.method === "initialize") {
    out({ id: message.id, result: { protocolVersion: config.protocolVersion ?? 1, agentCapabilities: {}, authMethods: [], agentInfo: { name: config.agentName ?? "aegis-offline-acp-fixture", version: "1" } } });
  } else if (message.method === "session/new") {
    session = { mcpServers: message.params?.mcpServers ?? [] };
    out({ id: message.id, result: { sessionId: "sess_delegating" } });
  } else if (message.method === "session/prompt") {
    void prompt(message.id);
  } else {
    out({ id: message.id, error: { code: -32601, message: "method not found" } });
  }
});
