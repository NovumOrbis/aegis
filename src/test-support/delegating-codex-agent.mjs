// TEST-ONLY delegating Codex parent. argv: <fixtureDir> <originalCodexFixture> <codex exec args...>.
// Without an mcp_servers override it is the original Codex fixture (a plain or child call).
import { dirname, join } from "node:path";
import { logCall, passthrough, readJson, runDelegations, finalText, writeFileSync } from "./delegation-mcp-client.mjs";

const [dir, original, ...args] = process.argv.slice(2);
const override = args.find((arg, i) => args[i - 1] === "-c" && arg.startsWith("mcp_servers={aegis="));
if (override === undefined) {
  passthrough(original, args);
} else {
  // The override is `mcp_servers={aegis={command="…",args=["…"]}}`; its strings are JSON-compatible.
  const match = /^mcp_servers=\{aegis=\{command=(".*?"),args=(\[[^\]]*\])(?:,[a-z_]+=.*)?\}\}$/.exec(override);
  const server = { command: JSON.parse(match[1]), args: JSON.parse(match[2]) };
  const plan = readJson(join(dir, "delegate.json"), { steps: [] });
  logCall(dirname(original), "codex");
  const { tools, replies } = await runDelegations(server, plan);
  writeFileSync(join(dir, "parent.json"), JSON.stringify({ argv: args, tools, replies }));
  const out = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
  out({ type: "thread.started", thread_id: "0199a213-81c0-7800-8aa1-bbab2a035a53" });
  out({ type: "turn.started" });
  plan.steps.forEach((step, i) => {
    const item = { id: `item_${i}`, type: "mcp_tool_call", server: "aegis", tool: "aegis_delegate", arguments: step, status: "completed" };
    out({ type: "item.started", item: { ...item, status: "in_progress" } });
    out({ type: "item.completed", item: { ...item, result: { content: [{ type: "text", text: replies[i]?.text ?? "" }] } } });
  });
  out({ type: "item.completed", item: { id: "item_final", type: "agent_message", text: finalText("codex", plan, replies) } });
  out({ type: "turn.completed", usage: { input_tokens: 31, cached_input_tokens: 0, output_tokens: 13, reasoning_output_tokens: 0 } });
}
