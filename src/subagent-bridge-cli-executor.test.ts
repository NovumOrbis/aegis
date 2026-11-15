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
 * These tests pass a fake `claude` executable through the explicit `bin` seam
 * (no PATH lookup, real Claude CLI, or network access needed) so they can run
 * in any environment.
 */

import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  makeClaudeCliExecutor,
  buildClaudeCliArgs,
  CLAUDE_SECURITY_TOOLS,
} from "./subagent-bridge.js";
import { PLAN_AGENT_JSON_SCHEMA, PLAN_AGENT_SYSTEM } from "./planner-contract.js";
import { parsePlanAgentOutput } from "./decomposer.js";

let fakeBinDir: string;

function writeFakeClaude(script: string): void {
  const path = join(fakeBinDir, "claude");
  writeFileSync(path, `#!/usr/bin/env node\n${script}`, "utf8");
  chmodSync(path, 0o755);
}

beforeEach(() => {
  fakeBinDir = mkdtempSync(join(tmpdir(), "aegis-fake-claude-"));
});

afterEach(() => {
  rmSync(fakeBinDir, { recursive: true, force: true });
});

function fakeClaudeExecutor() {
  // An explicit executable path cannot fall through to a host `claude` if
  // PATH changes or the temporary fixture is cleaned up unexpectedly.
  return makeClaudeCliExecutor({ bin: join(fakeBinDir, "claude") });
}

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
    const executor = fakeClaudeExecutor();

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
    const executor = fakeClaudeExecutor();

    const result = await executor("fix the bug in foo.ts", ["Read", "Edit"], "claude-sonnet-4-6");
    expect((result as { output: string }).output).toBe("echo:fix the bug in foo.ts");
  });

  it("3. passes --model and one --allowedTools flag per allowed tool", async () => {
    writeFakeClaude(`
      const args = process.argv.slice(2);
      process.stdout.write(JSON.stringify({ result: JSON.stringify(args) }));
      process.exit(0);
    `);
    const executor = fakeClaudeExecutor();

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
    const executor = fakeClaudeExecutor();

    await expect(executor("goal", [], "claude-sonnet-4-6")).rejects.toThrow(/synthetic failure|exited with code 1/);
  });

  it("5. falls back to plain-text output when stdout is not valid JSON", async () => {
    writeFakeClaude(`
      process.stdout.write("not json at all");
      process.exit(0);
    `);
    const executor = fakeClaudeExecutor();

    const result = await executor("goal", [], "claude-sonnet-4-6");
    expect((result as { output: string }).output).toBe("not json at all");
  });
});

// ─── U025 / U027 / U029: argv and tool-boundary contract ────────────────────

describe("claude CLI argv contract (U025)", () => {
  it("passes each granted tool as --allowedTools", () => {
    const args = buildClaudeCliArgs("do it", ["Read", "Grep"], "sonnet");
    expect(args).toContain("-p");
    expect(args).toContain("do it");
    expect(args[args.indexOf("--model") + 1]).toBe("sonnet");
    for (const t of ["Read", "Grep"]) {
      expect(args[args.indexOf(t) - 1]).toBe("--allowedTools");
    }
  });

  it("states an EXPLICIT deny for every security-gated tool not granted", () => {
    const args = buildClaudeCliArgs("x", ["Read"], "sonnet");
    for (const t of CLAUDE_SECURITY_TOOLS) {
      const idx = args.indexOf(t);
      expect(idx, `${t} must appear`).toBeGreaterThan(-1);
      expect(args[idx - 1], `${t} must be denied`).toBe("--disallowedTools");
    }
  });

  it("does not deny a tool it granted", () => {
    const args = buildClaudeCliArgs("x", ["Read", "Write", "Bash"], "sonnet");
    const denied = args.filter((_, i) => args[i - 1] === "--disallowedTools");
    expect(denied).not.toContain("Write");
    expect(denied).not.toContain("Bash");
    expect(denied).toContain("WebSearch");
  });

  it("denies EVERY security-gated tool when nothing is granted", () => {
    const args = buildClaudeCliArgs("x", [], "sonnet");
    const denied = args.filter((_, i) => args[i - 1] === "--disallowedTools");
    expect([...denied].sort()).toEqual([...CLAUDE_SECURITY_TOOLS].sort());
    expect(args).not.toContain("--allowedTools");
  });

  it("disables the settings and extension surfaces", () => {
    const args = buildClaudeCliArgs("x", ["Read"], "sonnet");
    expect(args[args.indexOf("--settings") + 1]).toBe("{}");
    expect(args).toContain("--strict-mcp-config");
  });

  it("reads only user-level settings, so a target repository's own hooks never load (verified against Claude Code 2.1.201: a project SessionStart hook ran with --tools \"\" until --setting-sources user)", () => {
    for (const tools of [[], ["Read"]]) {
      const args = buildClaudeCliArgs("x", tools, "sonnet");
      expect(args[args.indexOf("--setting-sources") + 1]).toBe("user");
    }
  });

  it("passes an unknown tool through as availability without denying it", () => {
    const args = buildClaudeCliArgs("x", ["SomeFutureTool"], "sonnet");
    expect(args[args.indexOf("SomeFutureTool") - 1]).toBe("--allowedTools");
    const denied = args.filter((_, i) => args[i - 1] === "--disallowedTools");
    expect([...denied].sort()).toEqual([...CLAUDE_SECURITY_TOOLS].sort());
  });

  it("never emits a permission-bypass flag", () => {
    const args = buildClaudeCliArgs("x", ["Read", "Write", "Bash"], "opus");
    expect(args.join(" ")).not.toMatch(/dangerously|skip-permissions|bypassPermissions/i);
  });

  it("adds structured planner controls only when explicitly requested", () => {
    const options = { jsonSchema: PLAN_AGENT_JSON_SCHEMA, appendSystemPrompt: PLAN_AGENT_SYSTEM };
    const plannerArgs = buildClaudeCliArgs("do it", [], "sonnet", options);
    expect(plannerArgs[plannerArgs.indexOf("--json-schema") + 1]).toBe(JSON.stringify(PLAN_AGENT_JSON_SCHEMA));
    expect(plannerArgs[plannerArgs.indexOf("--append-system-prompt") + 1]).toBe(PLAN_AGENT_SYSTEM);
    expect(plannerArgs).toContain("--output-format");

    const ordinaryArgs = buildClaudeCliArgs("do it", [], "sonnet");
    expect(ordinaryArgs).not.toContain("--json-schema");
    expect(ordinaryArgs).not.toContain("--append-system-prompt");
  });
});

describe("claude CLI argv at the real spawn seam (U027, U029)", () => {
  let dir: string;
  let fakeBin: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aegis-cliargv-"));
    fakeBin = join(dir, "fake-claude");
    writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
const argv = process.argv.slice(2);
process.stdout.write(JSON.stringify(argv.includes('--json-schema')
  ? { structured_output: argv, usage: { input_tokens: 11, output_tokens: 22 } }
  : { result: JSON.stringify(argv), usage: { input_tokens: 11, output_tokens: 22 } }));
`,
      "utf8"
    );
    chmodSync(fakeBin, 0o700);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function spawnedArgv(tools: string[], model = "sonnet"): Promise<string[]> {
    const exec = makeClaudeCliExecutor({ bin: fakeBin });
    const r = await exec("the prompt", tools, model);
    return JSON.parse(typeof r === "string" ? r : r.output) as string[];
  }

  it("hands the process exactly the built argv", async () => {
    expect(await spawnedArgv(["Read", "Grep"])).toEqual(
      buildClaudeCliArgs("the prompt", ["Read", "Grep"], "sonnet")
    );
  });

  it("the deny flags really reach the process", async () => {
    const argv = await spawnedArgv(["Read"]);
    for (const t of CLAUDE_SECURITY_TOOLS) {
      expect(argv[argv.indexOf(t) - 1]).toBe("--disallowedTools");
    }
  });

  it("the settings and MCP flags really reach the process", async () => {
    const argv = await spawnedArgv([]);
    expect(argv).toContain("--strict-mcp-config");
    expect(argv[argv.indexOf("--settings") + 1]).toBe("{}");
  });

  it("captures measured tokens from the spawned process", async () => {
    const exec = makeClaudeCliExecutor({ bin: fakeBin });
    const r = await exec("p", ["Read"], "sonnet");
    expect(typeof r === "string" ? null : r.inputTokens).toBe(11);
    expect(typeof r === "string" ? null : r.outputTokens).toBe(22);
  });

  /**
   * U027's constraint: the test seam must not be a capability widening. The
   * argv is computed before `bin` is consulted, so a fake binary receives
   * byte-identical arguments to the production one.
   */
  it("the bin seam cannot widen production authority", async () => {
    const viaSeam = await spawnedArgv(["Read"]);
    const production = buildClaudeCliArgs("the prompt", ["Read"], "sonnet");
    expect(viaSeam).toEqual(production);
    expect(viaSeam.length).toBe(production.length);
  });

  it("a cwd-bound executor emits the identical argv", async () => {
    const exec = makeClaudeCliExecutor({ bin: fakeBin, cwd: dir });
    const r = await exec("the prompt", ["Read"], "sonnet");
    expect(JSON.parse(typeof r === "string" ? r : r.output)).toEqual(
      buildClaudeCliArgs("the prompt", ["Read"], "sonnet")
    );
  });

  it("passes planner schema and system instruction to the real spawn seam", async () => {
    const options = { jsonSchema: PLAN_AGENT_JSON_SCHEMA, appendSystemPrompt: PLAN_AGENT_SYSTEM };
    const exec = makeClaudeCliExecutor({ bin: fakeBin });
    const r = await exec("the prompt", ["Read"], "sonnet", options);
    const argv = JSON.parse(typeof r === "string" ? r : r.output) as string[];
    expect(argv).toEqual(buildClaudeCliArgs("the prompt", ["Read"], "sonnet", options));
    expect(JSON.parse(argv[argv.indexOf("--json-schema") + 1]!)).toEqual(PLAN_AGENT_JSON_SCHEMA);
    expect(argv[argv.indexOf("--append-system-prompt") + 1]).toBe(PLAN_AGENT_SYSTEM);
  });

  it("extracts structured_output and ignores conflicting prose result", async () => {
    const validPlan = {
      planVersion: 3,
      goal: "planner goal",
      risk_level: "L1",
      nodes: [
        { id: "n1", name: "Research", description: "research", type: "research", depends_on: [], risk_level: "L1", estimated_tokens: 100, required_capabilities: ["fileRead"] },
        { id: "n2", name: "Deliver", description: "deliver", type: "deliver", depends_on: ["n1"], risk_level: "L1", estimated_tokens: 100, required_capabilities: [] },
      ],
    };
    writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
process.stdout.write(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'conflicting prose with Markdown',
  structured_output: ${JSON.stringify(validPlan)},
}));
`,
      "utf8"
    );
    chmodSync(fakeBin, 0o700);
    const options = { jsonSchema: PLAN_AGENT_JSON_SCHEMA, appendSystemPrompt: PLAN_AGENT_SYSTEM };
    const exec = makeClaudeCliExecutor({ bin: fakeBin });
    const r = await exec("the prompt", [], "sonnet", options);
    expect(parsePlanAgentOutput(typeof r === "string" ? r : r.output).goal).toBe("planner goal");
  });

  it("fails closed when a structured planner envelope omits structured_output", async () => {
    writeFileSync(fakeBin, `#!/usr/bin/env node
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'prose only' }));
      process.exit(0);
    `, "utf8");
    chmodSync(fakeBin, 0o700);
    const options = { jsonSchema: PLAN_AGENT_JSON_SCHEMA, appendSystemPrompt: PLAN_AGENT_SYSTEM };
    const exec = makeClaudeCliExecutor({ bin: fakeBin });
    await expect(exec("the prompt", [], "sonnet", options)).rejects.toThrow(/missing structured_output/);
  });

  it("passes invalid structured_output to the strict local structural boundary", async () => {
    writeFileSync(fakeBin, `#!/usr/bin/env node
      process.stdout.write(JSON.stringify({
        type: 'result', subtype: 'success', is_error: false,
        result: 'ignored prose', structured_output: { goal: 'incomplete' },
      }));
      process.exit(0);
    `, "utf8");
    chmodSync(fakeBin, 0o700);
    const options = { jsonSchema: PLAN_AGENT_JSON_SCHEMA, appendSystemPrompt: PLAN_AGENT_SYSTEM };
    const exec = makeClaudeCliExecutor({ bin: fakeBin });
    const r = await exec("the prompt", [], "sonnet", options);
    expect(() => parsePlanAgentOutput(typeof r === "string" ? r : r.output)).toThrow(/Invalid planner structure/);
  });

  it("preserves Claude error-envelope failure semantics for structured calls", async () => {
    writeFileSync(fakeBin, `#!/usr/bin/env node
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error_max_structured_output_retries', is_error: true }));
      process.exit(0);
    `, "utf8");
    chmodSync(fakeBin, 0o700);
    const options = { jsonSchema: PLAN_AGENT_JSON_SCHEMA, appendSystemPrompt: PLAN_AGENT_SYSTEM };
    const exec = makeClaudeCliExecutor({ bin: fakeBin });
    await expect(exec("the prompt", [], "sonnet", options)).rejects.toThrow(/error_max_structured_output_retries/);
  });
});

// ─── A5 (2026-11-15 remediation): time-out reaps the child before reporting ────
describe("makeClaudeCliExecutor — time-out terminates the child (A5)", () => {
  function alive(pid: number): boolean {
    try { process.kill(pid, 0); return true; } catch { return false; }
  }

  it("a stand-in that ignores SIGTERM is gone when the time-out is reported", async () => {
    const pidFile = join(fakeBinDir, "pid");
    writeFakeClaude(`
      process.on('SIGTERM', () => {});
      require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      setInterval(() => {}, 1000);
    `);
    // The time-out must outlast the stand-in's start-up, or the child is
    // killed before it installs its SIGTERM handler and the case under test
    // never happens. A 400ms budget was observed to lose that race in a full
    // parallel run (the pid file was never written), so the budget is 2000ms.
    const exec = makeClaudeCliExecutor({ bin: join(fakeBinDir, "claude"), timeoutMs: 2000, killGraceMs: 300 });
    let message = "";
    try {
      await exec("p", [], "claude-sonnet-4-6");
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/timed out after 2000ms/);
    expect(existsSync(pidFile), "the stand-in started and installed its SIGTERM handler").toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8"));
    const stillAlive = alive(pid);
    if (stillAlive) process.kill(pid, "SIGKILL"); // never leak the stand-in
    expect(stillAlive).toBe(false);
    expect(message).toMatch(/SIGKILL/);
    expect(message).toMatch(/descendant processes are not tracked/);
  }, 15_000);

  it("a stand-in that honours SIGTERM is reported as terminated by SIGTERM", async () => {
    writeFakeClaude(`setInterval(() => {}, 1000);`);
    const exec = makeClaudeCliExecutor({ bin: join(fakeBinDir, "claude"), timeoutMs: 300, killGraceMs: 2000 });
    await expect(exec("p", [], "claude-sonnet-4-6")).rejects.toThrow(/timed out after 300ms; child exited after SIGTERM/);
  }, 15_000);
});

// ─── A17: stdout is decoded as one UTF-8 stream, not per chunk ────────────────
describe("makeClaudeCliExecutor — split UTF-8 sequences (A17)", () => {
  it("reassembles a multi-byte character split across two writes", async () => {
    // "é" is 0xC3 0xA9; write the two bytes separately with a pause between.
    writeFakeClaude(`
      const out = process.stdout;
      out.write(Buffer.from('{"result":"caf'));
      out.write(Buffer.from([0xC3]));
      setTimeout(() => { out.write(Buffer.from([0xA9])); out.write(Buffer.from('"}')); }, 50);
    `);
    const result = await fakeClaudeExecutor()("p", [], "claude-sonnet-4-6");
    expect(typeof result === "string" ? result : result.output).toBe("café");
  });
});
