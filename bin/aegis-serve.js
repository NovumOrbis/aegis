#!/usr/bin/env node
/**
 * aegis-serve — thin boot for the OpenAI-compatible API server (W2.1).
 *
 *   node bin/aegis-serve.js [--port 8088] [--project <name>]
 *
 * All logic lives in dist/serve-handler.js (createServeHandler /
 * startServeServer); this file only parses flags, resolves the project
 * context, and listens. Binds 127.0.0.1 only. `aegis serve` (bin/aegis.js)
 * drives the exact same boot helper in-process.
 */

async function main() {
  const args = process.argv.slice(2);

  const flagValue = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };

  const rawPort = flagValue("--port") ?? "8088";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    process.stderr.write(`aegis-serve: invalid --port ${rawPort} (expected integer 0-65535)\n`);
    process.exit(1);
  }
  const project = flagValue("--project");

  let projectContext;
  let serveHandler;
  try {
    [projectContext, serveHandler] = await Promise.all([
      import("../dist/project-context.js"),
      import("../dist/serve-handler.js"),
    ]);
  } catch (err) {
    process.stderr.write(`aegis-serve: cannot load dist/ — run \`npm run build\` first (${err?.message ?? err})\n`);
    process.exit(1);
  }

  const ctx = projectContext.resolveProject({ project });
  const { url, port: boundPort } = await serveHandler.startServeServer(ctx, port);

  // Machine-parseable boot line first (same convention as aegis-dashboard).
  process.stdout.write(JSON.stringify({ url, port: boundPort, project: ctx.name }) + "\n");
  process.stdout.write(`aegis serve listening at ${url} (project: ${ctx.name})\n`);
  process.stdout.write(`POST ${url}/v1/chat/completions — model: aegis | aegis-full | aegis-careful\n`);
}

main().catch((err) => {
  process.stderr.write(`aegis-serve: ${err?.stack ?? err?.message ?? String(err)}\n`);
  process.exit(1);
});
