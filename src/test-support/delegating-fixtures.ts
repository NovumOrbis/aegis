/**
 * TEST-ONLY delegating harness fixtures (V1 Slice 2).
 *
 * Script executors are not an authorized executor class, so each fixture is a
 * small compiled native wrapper that `execv`s `node` on a script in this
 * directory. The wrapper is what Aegis approves and hashes; the script plays a
 * harness agent: as a PARENT it reads the MCP config its harness adapter handed
 * it, starts the production bridge and calls `aegis_delegate` over real MCP
 * (the same calls a model would make); as a CHILD (no MCP surface offered) it is
 * the existing native fixture, or the scripted ACP agent. Nothing here calls a
 * model, a provider or the network, and passing proves Aegis behaviour offline
 * only — not that any real Claude Code, Codex or DeepSeek build can delegate.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NativeCodexFixture } from "./native-codex-fixture.js";
import type { NativeRoleFixture } from "./native-role-fixture.js";

export interface DelegationStep {
  readonly target: string;
  readonly task: string;
  readonly profile?: string;
  readonly [extra: string]: unknown;
}

export interface DelegationPlan {
  readonly steps: readonly DelegationStep[];
  /** Issue every call at once instead of one after another. */
  readonly parallel?: boolean;
}

export interface ParentRecord {
  readonly argv?: readonly string[];
  readonly launch?: readonly string[];
  readonly mcpServers?: ReadonlyArray<{ name: string; command: string; args: string[] }>;
  readonly tools: readonly string[];
  readonly replies: ReadonlyArray<{ isError: boolean; text: string }>;
}

const SCRIPT_DIR = __dirname;
const WRAPPER_SOURCE = String.raw`#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
int main(int argc, char **argv) {
  char **next = malloc((size_t)(argc + 5) * sizeof(char *));
  next[0] = (char *)NODE_PATH;
  next[1] = (char *)SCRIPT_PATH;
  next[2] = (char *)FIXTURE_DIR;
  next[3] = (char *)ORIGINAL_PATH;
  for (int i = 1; i < argc; i++) next[i + 3] = argv[i];
  next[argc + 3] = NULL;
  execv(NODE_PATH, next);
  perror("aegis delegating fixture: exec node");
  return 127;
}
`;

function compileWrapper(dir: string, name: string, script: string, original: string): string {
  const source = join(dir, `${name}.c`);
  const executable = join(dir, name);
  writeFileSync(source, WRAPPER_SOURCE, "utf8");
  const compiled = spawnSync("cc", [
    "-O0",
    `-DNODE_PATH=${JSON.stringify(process.execPath)}`,
    `-DSCRIPT_PATH=${JSON.stringify(join(SCRIPT_DIR, script))}`,
    `-DFIXTURE_DIR=${JSON.stringify(dir)}`,
    `-DORIGINAL_PATH=${JSON.stringify(original)}`,
    "-o", executable, source,
  ], { encoding: "utf8" });
  if (compiled.status !== 0) throw new Error(`delegating fixture requires a C compiler (cc): ${compiled.stderr ?? compiled.error}`);
  rmSync(source, { force: true });
  chmodSync(executable, 0o755);
  return executable;
}

function readParent(dir: string): ParentRecord | null {
  const file = join(dir, "parent.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as ParentRecord : null;
}

export interface DelegatingFixture {
  /** Approve this path (AEGIS_EXECUTOR / AEGIS_CODEX_EXECUTOR) instead of the wrapped fixture's. */
  readonly executable: string;
  readonly dir: string;
  /** Script what a parent call delegates; a call with no MCP surface ignores it. */
  setDelegation(plan: DelegationPlan): void;
  /** What the latest parent call saw and was told, or null if no call had an MCP surface. */
  parent(): ParentRecord | null;
  cleanup(): void;
}

/** A Claude fixture that also acts as a delegating parent. Wraps `role` (Plan/Judge/worker/child). */
export function createDelegatingClaudeFixture(role: NativeRoleFixture): DelegatingFixture {
  const dir = mkdtempSync(join(tmpdir(), "aegis-delegating-claude-"));
  const executable = compileWrapper(dir, "claude-delegating", "delegating-claude-agent.mjs", role.executable);
  return {
    executable, dir,
    setDelegation: (plan) => writeFileSync(join(dir, "delegate.json"), JSON.stringify(plan), "utf8"),
    parent: () => readParent(dir),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** A Codex fixture that also acts as a delegating parent. Wraps `codex` (plain / child calls). */
export function createDelegatingCodexFixture(codex: NativeCodexFixture): DelegatingFixture {
  const dir = mkdtempSync(join(tmpdir(), "aegis-delegating-codex-"));
  const executable = compileWrapper(dir, "codex-delegating", "delegating-codex-agent.mjs", codex.executable);
  return {
    executable, dir,
    setDelegation: (plan) => writeFileSync(join(dir, "delegate.json"), JSON.stringify(plan), "utf8"),
    parent: () => readParent(dir),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export interface DelegatingDeepseekFixture extends DelegatingFixture {
  /** The plain answer a call without an MCP surface (or without steps) gives. */
  respondText(text: string): void;
  /** Delay `session/prompt` by this many seconds (for the timeout path). */
  sleepFor(seconds: number): void;
  /** Exit with `code` when `method` arrives instead of answering. */
  exitOn(method: string, code?: number): void;
  /** Raw JSON-RPC messages the agent sends before it answers (tool calls, permission requests). */
  sendBeforeAnswer(messages: readonly unknown[]): void;
  /** What a `--dump-config` launch prints (and the exit code it returns). */
  setDump(text: string, exitCode?: number): void;
  /** Every `--dump-config` launch argv so far (NUL-separated per launch). */
  dumpLaunches(): string[][];
  /** The environment facts call `index` saw: its DSH_HOME, cwd and the credential-ish variable NAMES. */
  env(index: number): { DSH_HOME: string | null; cwd: string; names: string[] } | null;
  callCount(): number;
  argv(index: number): string[];
  /** Every JSON-RPC message the client sent in call `index`, parsed. */
  received(index: number): Array<Record<string, any>>;
  promptText(index: number): string | null;
}

/** A scripted ACP agent (offline_fixture_only identity) that can answer plainly or delegate. */
export function createDelegatingDeepseekFixture(): DelegatingDeepseekFixture {
  const dir = mkdtempSync(join(tmpdir(), "aegis-delegating-deepseek-"));
  const executable = compileWrapper(dir, "deepseek-delegating", "delegating-deepseek-agent.mjs", "-");
  const configPath = join(dir, "config.json");
  const config = (): Record<string, unknown> => existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown> : {};
  const update = (patch: Record<string, unknown>): void => writeFileSync(configPath, JSON.stringify({ ...config(), ...patch }), "utf8");
  const received = (index: number): Array<Record<string, any>> => {
    const file = join(dir, `rx.${index}`);
    return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>) : [];
  };
  return {
    executable, dir,
    setDelegation: (plan) => update({ delegate: plan }),
    parent: () => readParent(dir),
    respondText: (text) => update({ text }),
    sendBeforeAnswer: (messages) => update({ beforeAnswer: messages }),
    setDump: (text, exitCode = 0) => update({ dump: text, dumpExit: exitCode }),
    dumpLaunches: () => existsSync(join(dir, "dumps.log"))
      ? readFileSync(join(dir, "dumps.log"), "utf8").split("\n").filter(Boolean).map((line) => line.split("\0"))
      : [],
    env: (index) => {
      const file = join(dir, `env.${index}.json`);
      return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as { DSH_HOME: string | null; cwd: string; names: string[] } : null;
    },
    sleepFor: (seconds) => update({ sleepSeconds: seconds }),
    exitOn: (method, code = 3) => update({ exitOn: method, exitCode: code }),
    callCount: () => existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter(Boolean).length : 0,
    argv: (index) => {
      const file = join(dir, `argv.${index}`);
      if (!existsSync(file)) return [];
      const raw = readFileSync(file, "utf8");
      return raw.length === 0 ? [] : raw.slice(0, -1).split("\0");
    },
    received,
    promptText: (index) => {
      const prompt = received(index).find((m) => m["method"] === "session/prompt");
      const block = prompt?.["params"]?.["prompt"]?.[0];
      return typeof block?.["text"] === "string" ? block["text"] : null;
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

