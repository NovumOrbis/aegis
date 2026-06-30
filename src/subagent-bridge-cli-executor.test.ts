/**
 * BUG 1 (v0.4.1 e2e fix) regression tests for `makeClaudeCliExecutor`.
 *
 * The previous implementation used `execFileAsync` (a promisified
 * `child_process.execFile`), which leaves the child's stdin connected to an
 * open pipe even when no data is ever written to it — `execFile` silently
 * ignores a `stdio` option, so `stdio: ["ignore", ...]` did not actually
 * close stdin. `claude -p` blocks briefly waiting for stdin before giving up,
 * adding a multi-second stall to every node. The fix replaces `execFileAsync`
 * with `spawn`, which *does* honor `stdio: ["ignore", "pipe", "pipe"]` —
 * the child's stdin fd is connected to a closed/empty source, so a process
 * reading stdin-to-EOF (as this test's fake `claude` binary does) returns
 * immediately instead of hanging.
 *
 * These tests stand up a fake `claude` executable on `PATH` (no real Claude
 * CLI or network access needed) so they can run in any environment.
 */

import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { makeClaudeCliExecutor } from "./subagent-bridge.js";

let fakeBinDir: string;
let originalPath: string | undefined;

function writeFakeClaude(script: string): void {
  const path = join(fakeBinDir, "claude");
  writeFileSync(path, `#!/usr/bin/env node\n${script}`, "utf8");
  chmodSync(path, 0o755);
}

beforeEach(() => {
  fakeBinDir = mkdtempSync(join(tmpdir(), "aegis-fake-claude-"));
  originalPath = process.env.PATH;
  process.env.PATH = `${fakeBinDir}:${originalPath ?? ""}`;
});

afterEach(() => {
  process.env.PATH = originalPath;
  rmSync(fakeBinDir, { recursive: true, force: true });
});

describe("makeClaudeCliExecutor (BUG 1: spawn, not execFile)", () => {
  it("1. does not hang waiting on stdin — a fake claude that reads stdin to EOF resolves quickly", async () => {
    // If stdin were left open (the execFile bug), `process.stdin.on('end', ...)`
    // would never fire and this script would hang until the executor's own
    // 5-minute timeout. With spawn + stdio:'ignore', stdin is EOF immediately.
    writeFakeClaude(`
      process.stdin.on('end', () => {
        process.stdout.write(JSON.stringify({ result: "done", usage: { input_tokens: 3, output_tokens: 4 } }));
        process.exit(0);
      });
      process.stdin.resume();
    `);
    const executor = makeClaudeCliExecutor();

    const start = Date.now();
    const result = await executor("do the thing", ["Read"], "claude-sonnet-4-6");
    const elapsedMs = Date.now() - start;

    expect(elapsedMs).toBeLessThan(2000);
    expect((result as { output: string }).output).toBe("done");
  });

  it("2. completes with the prompt passed via argv (-p <prompt>), not via stdin", async () => {
    writeFakeClaude(`
      const args = process.argv.slice(2);
      const promptIdx = args.indexOf('-p');
      const prompt = promptIdx >= 0 ? args[promptIdx + 1] : null;
      process.stdout.write(JSON.stringify({ result: 'echo:' + prompt }));
      process.exit(0);
    `);
    const executor = makeClaudeCliExecutor();

    const result = await executor("fix the bug in foo.ts", ["Read", "Edit"], "claude-sonnet-4-6");
    expect((result as { output: string }).output).toBe("echo:fix the bug in foo.ts");
  });

  it("3. passes --model and one --allowedTools flag per allowed tool", async () => {
    writeFakeClaude(`
      const args = process.argv.slice(2);
      process.stdout.write(JSON.stringify({ result: JSON.stringify(args) }));
      process.exit(0);
    `);
    const executor = makeClaudeCliExecutor();

    const result = await executor("goal", ["Read", "Write"], "claude-sonnet-4-6");
    const args: string[] = JSON.parse((result as { output: string }).output);
    expect(args).toContain("--model");
    expect(args[args.indexOf("--model") + 1]).toBe("claude-sonnet-4-6");
    expect(args.filter((a) => a === "--allowedTools")).toHaveLength(2);
    expect(args).toContain("Read");
    expect(args).toContain("Write");
  });

  it("4. rejects with a clear error when the claude CLI exits non-zero", async () => {
    writeFakeClaude(`
      process.stderr.write("synthetic failure\\n");
      process.exit(1);
    `);
    const executor = makeClaudeCliExecutor();

    await expect(executor("goal", [], "claude-sonnet-4-6")).rejects.toThrow(/synthetic failure|exited with code 1/);
  });

  it("5. falls back to plain-text output when stdout is not valid JSON", async () => {
    writeFakeClaude(`
      process.stdout.write("not json at all");
      process.exit(0);
    `);
    const executor = makeClaudeCliExecutor();

    const result = await executor("goal", [], "claude-sonnet-4-6");
    expect((result as { output: string }).output).toBe("not json at all");
  });
});
