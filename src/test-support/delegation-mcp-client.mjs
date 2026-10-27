// TEST-ONLY: the MCP client half of a delegating fixture agent. It starts the
// production Aegis delegation bridge exactly as its harness config names it and
// calls `aegis_delegate` over real MCP (newline-delimited JSON-RPC on stdio).
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

export function readJson(path, fallback) {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : fallback;
}

export function startMcp(command, args) {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
  let buffer = "";
  let next = 1;
  const waiters = new Map();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (data) => {
    buffer += data;
    for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (line.trim() === "") continue;
      const message = JSON.parse(line);
      const waiter = waiters.get(message.id);
      if (waiter) { waiters.delete(message.id); waiter(message); }
    }
  });
  return {
    rpc(method, params) {
      return new Promise((resolve) => {
        const id = next++;
        waiters.set(id, resolve);
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    },
    notify(method, params) { child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`); },
    close() { child.stdin.end(); child.kill(); },
  };
}

export async function openAegisMcp(server) {
  const mcp = startMcp(server.command, server.args);
  await mcp.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "fixture-agent", version: "1" } });
  mcp.notify("notifications/initialized", {});
  const listed = await mcp.rpc("tools/list", {});
  const tools = (listed.result?.tools ?? []).map((tool) => tool.name);
  return {
    tools,
    async delegate(step) {
      const reply = await mcp.rpc("tools/call", { name: "aegis_delegate", arguments: step });
      const text = reply.result?.content?.[0]?.text ?? JSON.stringify(reply.error ?? reply);
      return { isError: reply.result?.isError === true || reply.error !== undefined, text };
    },
    close: () => mcp.close(),
  };
}

/** Run the scripted delegations (sequentially, or all at once when `parallel`). */
export async function runDelegations(server, plan, hooks = {}) {
  const session = await openAegisMcp(server);
  const replies = [];
  try {
    if (plan.parallel) {
      replies.push(...await Promise.all(plan.steps.map((step) => session.delegate(step))));
    } else {
      for (let i = 0; i < plan.steps.length; i++) {
        await hooks.before?.(i, plan.steps[i]);
        const reply = await session.delegate(plan.steps[i]);
        replies.push(reply);
        await hooks.after?.(i, reply);
      }
    }
  } finally {
    session.close();
  }
  return { tools: session.tools, replies };
}

/** The parent's own final answer: it embeds each delegated result, so consuming it is visible. */
export function finalText(kind, plan, replies) {
  const lines = plan.steps.map((step, i) => `- delegation ${i + 1} to ${step.target}: ${replies[i]?.isError ? "ERROR" : "OK"} => ${replies[i]?.text}`);
  return `PARENT(${kind}) continued after ${replies.length} delegated result(s); all checks pass.\n${lines.join("\n")}`;
}

export function passthrough(original, args) {
  const child = spawn(original, args, { stdio: "inherit" });
  process.on("SIGTERM", () => child.kill("SIGTERM"));
  child.on("close", (code) => process.exit(code ?? 1));
}

export function logCall(origDir, line) {
  appendFileSync(`${origDir}/calls.log`, `${line}\n`);
}

export { writeFileSync };
