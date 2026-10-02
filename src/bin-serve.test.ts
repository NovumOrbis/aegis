/**
 * G1 entrypoint closure: the OpenAI-compatible serve implementation remains
 * available for compatibility-handler tests, but neither user-facing launcher
 * may present it as a supported Public Alpha execution path or bind a socket.
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const CLI_BIN = join(ROOT, "bin", "aegis.js");
const STANDALONE_BIN = join(ROOT, "bin", "aegis-serve.js");
const LAUNCHERS: Array<readonly [string, readonly string[]]> = [
  ["aegis serve", [CLI_BIN, "serve", "--port", "0"]],
  ["bin/aegis-serve.js", [STANDALONE_BIN, "--port", "0"]],
];

function runEntrypoint(command: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, command, {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, AEGIS_HMAC_SECRET: "g1-serve-entrypoint-test-secret" },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

describe("G1 serve entrypoint closure", () => {
  it.each(LAUNCHERS)("%s fails before opening a listener", (_name, command) => {
    const result = runEntrypoint(command);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/not a supported Public Pre-Alpha execution entrypoint/i);
    expect(`${result.stdout}\n${result.stderr}`).not.toMatch(/listening at/i);
  });
});
