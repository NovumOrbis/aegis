// TEST-ONLY delegating Claude parent. argv: <fixtureDir> <originalRoleFixture> <claude -p args...>.
// Without --mcp-config it is the original role fixture (a Plan/Judge/worker/child call).
import { dirname, join } from "node:path";
import { logCall, passthrough, readJson, runDelegations, finalText, writeFileSync } from "./delegation-mcp-client.mjs";

const [dir, original, ...args] = process.argv.slice(2);
const at = args.indexOf("--mcp-config");
if (at === -1) {
  passthrough(original, args);
} else {
  const server = JSON.parse(args[at + 1]).mcpServers.aegis;
  const plan = readJson(join(dir, "delegate.json"), { steps: [] });
  logCall(dirname(original), "worker");
  const { tools, replies } = await runDelegations(server, plan);
  writeFileSync(join(dir, "parent.json"), JSON.stringify({ argv: args, tools, replies }));
  process.stdout.write(JSON.stringify({ result: finalText("claude", plan, replies), usage: { input_tokens: 21, output_tokens: 9 } }));
}
